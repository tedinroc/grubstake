// Practice transfers: the demo's own Base Sepolia wallet (the "practice wallet", a testnet-only key) burns 1 test
// USDC through Circle's CCTP V2 for a visitor's new address, so the real Circle path can be tried without a Base
// wallet, a faucet or pasted hex. Used by server.mjs (POST /api/practice, GET /api/practice/0x...).
//
// Two parts, no RPC library:
// - the EVM side: the few encodings one kind of transaction needs (RLP, EIP-1559 type 2; the burn's calldata is the
//   SDK's, packages/sdk/src/burn.mjs), checked in the tests against `cast` (test/fixtures/practice-cast.json), and a
//   JSON-RPC client over a list of public nodes (makeEvmRpc);
// - the burns (makePractice): one at a time, at most one per recipient, with everything a lost answer needs: a burn
//   is signed once and remembered, and only its identical bytes are ever sent again, so it can never happen twice.
//
// A nonce holds one transaction. While a signed burn might still be mined, nothing else is signed for its recipient;
// a new burn is signed for the recipient only once that nonce is known to have gone to another transaction (or the
// burn reverted). What is not known stays "burning" and is looked up again; it is never called failed. One node's word
// is not enough for that, nor for skipping a nonce (agreed). In its first minutes a process also looks for a burn that
// the one before it made for the address (LOOK_BACK_BLOCKS), so a request repeated across a restart is not a second burn.
// There one node's answer is enough: were it a node that is behind, the cost is one more test USDC, and asking for two
// would refuse visitors in those minutes whenever only one of them answers log queries.
//
// The key is read once (practiceKeyFrom), held in a closure and never logged, returned or put in an error. What the
// nodes answer is logged by host only: an RPC URL can carry an access key.
import { getPublicKey, hashes, sign, utils } from '@noble/secp256k1';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { readFileSync } from 'node:fs';
import {
  BASE_SEPOLIA_CHAIN_ID,
  BASE_SEPOLIA_DOMAIN,
  BASE_SEPOLIA_USDC,
  TOKEN_MESSENGER_V2,
  burnCalldata as sdkBurnCalldata,
} from '../../packages/sdk/src/burn.mjs';
import { IRIS_SANDBOX, IrisError, lookup, reattest } from '../../packages/sdk/src/iris.mjs';
import { MessageError, buildForwarderHook, hex } from '../../packages/sdk/src/message.mjs';
import { HttpError } from './errors.mjs';
import { retryAfterOf } from './upstream.mjs';

// noble's synchronous sign() (RFC 6979 nonces) takes its hash functions from outside
hashes.sha256 = sha256;
hashes.hmacSha256 = (key, message) => hmac(sha256, key, message);

// ---------------------------------------------------------------- constants (as in scripts/burn.sh)

export { BASE_SEPOLIA_CHAIN_ID, BASE_SEPOLIA_DOMAIN, BASE_SEPOLIA_USDC, BURN_SIGNATURE, FAST_FINALITY, TOKEN_MESSENGER_V2 } from '../../packages/sdk/src/burn.mjs';
export const BASE_SEPOLIA_EXPLORER = 'https://sepolia.basescan.org';
/** 1 USDC (6 decimals). */
export const PRACTICE_AMOUNT6 = 1_000_000n;
/** The most Circle may take of it: 10 bps. It takes what the route costs (1.3 bps on 2026-12-22). */
export const PRACTICE_MAX_FEE6 = 1_000n;
export const PRACTICE_RPCS = Object.freeze(['https://sepolia.base.org', 'https://base-sepolia-rpc.publicnode.com', 'https://base-sepolia.drpc.org']);

/** One request to one node may take this long. */
const EVM_RPC_TIMEOUT_MS = 8_000;
/** A node that did not answer, or answered 429 or 5xx, is asked after the others for this long. */
const EVM_RPC_COOL_MS = 30_000;
/** Once enough nodes have answered, the others are waited for this much longer. */
const GRACE_MS = 1_000;
const IRIS_TIMEOUT_MS = 10_000;

/** Gas limit: the estimate x 1.25, at most this (a burn takes about 125,000). */
const GAS_PERCENT = 125n;
export const GAS_CAP = 400_000n;
/** maxFeePerGas is 2 x the base fee + the tip, at least 0.02 gwei; above 2 gwei nothing is signed. */
export const MIN_MAX_FEE_WEI = 20_000_000n;
export const MAX_MAX_FEE_WEI = 2_000_000_000n;
/** The tip when the nodes do not suggest one (0.001 gwei, what they suggested in December 2026). */
export const FALLBACK_TIP_WEI = 1_000_000n;
/** ETH kept beside gas limit x max fee for Base's L1 data fee, which the gas limit does not cover. */
export const L1_FEE_MARGIN_WEI = 10_000_000_000_000n;
/** What a burn takes of ETH at the fee floor, for saying whether the wallet can pay for one. */
export const BURN_GAS_ABOUT = 160_000n;

/** A burn no node has taken is sent again for this long; one that was taken is sent again and looked up for this long. */
export const BROADCAST_MS = 60_000;
export const REBROADCAST_EVERY_MS = 2_000;
/** Burns waiting behind the one being sent. */
const MAX_WAITING_BURNS = 3;
/** A burn that waited longer than this for its turn is not made (its visitor has long been waiting). */
const MAX_QUEUE_MS = 45_000;
/** A recipient's burn is remembered this long, and at most this many burns are. */
export const BURN_TTL_MS = 24 * 3_600_000;
const MAX_BURNS_KEPT = 1_000;
/** "This nonce went to another transaction" is believed after this many looks in a row over at least this long. */
const DEAD_CHECKS = 3;
const DEAD_AFTER_MS = 10_000;
/** A burn unmined for more than BROADCAST_MS is looked up again this often while pages ask for the settings. */
const STUCK_LOOK_MS = 10_000;
/**
 * How far back a process looks for a burn made before it started: 15 minutes of Base's 2 s blocks. Once it runs that
 * long, it remembers every burn of that time itself. Asked in ranges the public nodes answer (one takes 100 at most).
 */
const LOOK_BACK_BLOCKS = 450n;
export const LOOK_BACK_MS = Number(LOOK_BACK_BLOCKS) * 2_000;
const LOG_RANGE_BLOCKS = 90n;

/** What Circle has attested is kept (bounded); "nothing yet" is asked again after 2 s, 10 s once a burn is old. */
export const IRIS_KEPT = 500;
const IRIS_PENDING_MS = 2_000;
const IRIS_PENDING_OLD_MS = 10_000;
const IRIS_OLD_BURN_MS = 10 * 60_000;
const IRIS_PENDING_KEPT = 2_000;
/** Circle's answer for a Fast Transfer expires and can be made anew: asked for again when what is kept is this old. */
export const IRIS_FAST_MS = 10_000;
/** A burn no node has a receipt for is also looked up at Circle once it is this old. */
const IRIS_WITHOUT_RECEIPT_MS = 15_000;

/** The wallet's balances are read again for /api/config at most this often, and believed at most this long. */
const BALANCE_EVERY_MS = 60_000;
const BALANCE_BELIEVED_MS = 10 * 60_000;
/** An empty wallet read this recently refuses a burn without reading again. */
const EMPTY_FRESH_MS = 15_000;

// ---------------------------------------------------------------- bytes, RLP, ABI

const strip0x = (s) => String(s).replace(/^0x/i, '');
/** Hex (with or without 0x, whole bytes) to bytes. */
export function hexBytes(s) {
  const h = strip0x(s);
  if (h.length % 2 || /[^0-9a-fA-F]/.test(h)) throw new TypeError('not hex');
  return Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
}
const hex0x = (b) => `0x${hex(b)}`;
function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
/** A whole number as big-endian bytes without leading zeros (zero: no bytes), as RLP takes numbers. */
function numberBytes(v) {
  const n = BigInt(v);
  if (n < 0n) throw new RangeError('a negative number has no RLP');
  if (n === 0n) return new Uint8Array(0);
  const h = n.toString(16);
  return hexBytes(h.length % 2 ? `0${h}` : h);
}
/** RLP of a byte string (Uint8Array), a whole number (bigint or number) or a list of them (array). */
export function rlpEncode(x) {
  const head = (length, short, long) => {
    if (length < 56) return Uint8Array.of(short + length);
    const l = numberBytes(length);
    return concat([Uint8Array.of(long + l.length), l]);
  };
  if (Array.isArray(x)) {
    const body = concat(x.map(rlpEncode));
    return concat([head(body.length, 0xc0, 0xf7), body]);
  }
  const b = x instanceof Uint8Array ? x : numberBytes(x);
  if (b.length === 1 && b[0] < 0x80) return b;
  return concat([head(b.length, 0x80, 0xb7), b]);
}

/** A 20-byte EVM address (hex) with its EIP-55 capitals. */
export function checksumAddress(address) {
  const a = strip0x(address).toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(a)) throw new TypeError('not an EVM address');
  const sum = hex(keccak_256(new TextEncoder().encode(a)));
  return `0x${[...a].map((c, i) => (parseInt(sum[i], 16) >= 8 ? c.toUpperCase() : c)).join('')}`;
}
/** An EVM address as the 32 bytes of hex CCTP messages carry (left-padded with zeros, no 0x). */
export const addressWord = (address) => strip0x(checksumAddress(address)).toLowerCase().padStart(64, '0');

/** One 32-byte ABI word: a whole number, or 32 bytes of hex, or an address. */
function word(v) {
  if (typeof v === 'string') {
    const h = strip0x(v);
    if (h.length > 64) throw new RangeError('longer than a word');
    return hexBytes(h.padStart(64, '0'));
  }
  const h = BigInt(v).toString(16);
  if (BigInt(v) < 0n || h.length > 64) throw new RangeError('not a uint256');
  return hexBytes(h.padStart(64, '0'));
}
const selector = (signature) => keccak_256(new TextEncoder().encode(signature)).subarray(0, 4);
/** Calldata of a function whose arguments are all one word long. */
export const encodeCall = (signature, args) => hex0x(concat([selector(signature), ...args.map(word)]));

/** topics[0] of what TokenMessengerV2 logs for a burn; topics[2] is who burned, and the hook is in the data. */
const BURN_EVENT = hex0x(keccak_256(new TextEncoder().encode('DepositForBurn(address,uint256,address,bytes32,uint32,bytes32,bytes32,uint256,uint32,bytes)')));
/** Calldata of the wallet's burn (the SDK's burnCalldata): test USDC on Base Sepolia, 1 USDC for a fee of at most 10 bps. */
export const burnCalldata = ({ amount6 = PRACTICE_AMOUNT6, maxFee6 = PRACTICE_MAX_FEE6, ...burn }) => sdkBurnCalldata({ token: BASE_SEPOLIA_USDC, amount6, maxFee6, ...burn });

/** The unsigned fields of an EIP-1559 (type 2) transaction, in order; no access list. */
const txFields = (tx) => [tx.chainId, tx.nonce, tx.maxPriorityFeePerGas, tx.maxFeePerGas, tx.gasLimit, hexBytes(tx.to), tx.value ?? 0n, hexBytes(tx.data ?? '0x'), []];
const typed = (fields) => concat([Uint8Array.of(2), rlpEncode(fields)]);

// ---------------------------------------------------------------- the key

/**
 * An EVM key from its 32 bytes of hex: { address, sign(tx) -> { raw, hash } }. The secret stays in this closure: the
 * object has nothing else to print. `what` names where the key came from in the error of a malformed one, which never
 * holds the value.
 */
export function evmKey(secret, what = 'the practice wallet key') {
  const text = String(secret).trim();
  const bytes = /^(0x)?[0-9a-fA-F]{64}$/.test(text) ? hexBytes(text) : null;
  if (!bytes || !utils.isValidSecretKey(bytes)) throw new Error(`${what} does not hold a valid EVM private key (32 bytes of hex)`);
  const address = checksumAddress(hex(keccak_256(getPublicKey(bytes, false).subarray(1)).subarray(12)));
  return Object.freeze({
    address,
    sign(tx) {
      const fields = txFields(tx);
      // recovered form: the y parity, then r and s (low s, as Ethereum requires)
      const sig = sign(keccak_256(typed(fields)), bytes, { prehash: false, format: 'recovered' });
      const number = (from, to) => BigInt(hex0x(sig.subarray(from, to)));
      const raw = typed([...fields, sig[0], number(1, 33), number(33, 65)]);
      return { raw: hex0x(raw), hash: hex0x(keccak_256(raw)) };
    },
  });
}

/**
 * The practice wallet's key from the environment: PRACTICE_EVM_SECRET (the key itself) or PRACTICE_EVM_SECRET_FILE (a
 * file holding it), never both. Null when neither is set (or empty): the feature is off. The value is deleted from
 * `env` as soon as it is seen, also when it is refused; no error holds it, or the file's name (a key put in the wrong
 * variable would be that name).
 */
export function practiceKeyFrom(env, fromRoot = (p) => p) {
  const inline = String(env.PRACTICE_EVM_SECRET ?? '').trim();
  delete env.PRACTICE_EVM_SECRET;
  const file = String(env.PRACTICE_EVM_SECRET_FILE ?? '').trim();
  if (inline && file) throw new Error('set PRACTICE_EVM_SECRET or PRACTICE_EVM_SECRET_FILE, not both');
  if (inline) return evmKey(inline, 'PRACTICE_EVM_SECRET');
  if (!file) return null;
  let text;
  try {
    text = readFileSync(fromRoot(file), 'utf8');
  } catch (e) {
    throw new Error(`cannot read the practice wallet key file, PRACTICE_EVM_SECRET_FILE (${/^E[A-Z]+$/.test(e?.code ?? '') ? e.code : 'error'})`);
  }
  return evmKey(text, 'the file PRACTICE_EVM_SECRET_FILE names');
}

/** The Base Sepolia nodes to ask: PRACTICE_EVM_RPC (comma separated), else PRACTICE_RPCS. */
export function practiceRpcsFrom(env) {
  const list = String(env.PRACTICE_EVM_RPC ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!list.length) return PRACTICE_RPCS;
  for (const [i, u] of list.entries()) {
    let ok = false;
    try {
      ok = /^https?:$/.test(new URL(u).protocol);
    } catch {
      ok = false;
    }
    if (!ok) throw new Error(`PRACTICE_EVM_RPC: entry ${i + 1} is not an http(s) URL`); // not echoed: a URL can hold an access key
  }
  return list;
}

// ---------------------------------------------------------------- JSON-RPC

/** What a node said, for a log line: no URL and nothing long (a hash, a token). */
const scrub = (m) =>
  String(m ?? '')
    .replace(/https?:\/\/\S+/g, '…')
    .replace(/[A-Za-z0-9_-]{24,}/g, '…')
    .replace(/\s+/g, ' ')
    .slice(0, 140);

/**
 * A request a node did not answer with a result. kind: 'network' (no answer), 'http' (an HTTP error or an unreadable
 * answer), 'rpc' (a JSON-RPC error; `revert` when the call itself reverts), 'chain' (a node of another chain), 'none'
 * (no node of the list answered). `maybe`: a transaction sent with it may have been taken all the same.
 */
class EvmRpcError extends Error {
  constructor(kind, message, { status = null, rpcCode = null, said = '' } = {}) {
    super(message);
    this.name = 'EvmRpcError';
    this.kind = kind;
    this.status = status;
    this.rpcCode = rpcCode;
    this.said = String(said);
    this.revert = kind === 'rpc' && (rpcCode === 3 || /revert/i.test(this.said));
    this.maybe = kind === 'network' || (kind === 'http' && (status === null || status === 408 || status >= 500)) || (kind === 'rpc' && !REFUSED.test(this.said));
  }
}
const KNOWN = /already known|already imported|known transaction|already in (the )?(mem)?pool|already exists/i;
const TAKEN = /nonce too low|nonce is too low|replacement transaction underpriced|replacement fee too low/i;
const FUNDS = /insufficient funds|insufficient balance/i;
const LIMITED = /rate limit|too many requests|request limit|exceeded .*(quota|limit)/i;
/** JSON-RPC errors that say the node did not take the transaction. Anything else may have been taken. */
const REFUSED = new RegExp([TAKEN, FUNDS, LIMITED, /underpriced|intrinsic gas|gas (limit|too)|base fee|fee cap|failed to decode|invalid (sender|transaction|params)|not supported|max fee|chain id/i].map((r) => r.source).join('|'), 'i');

/** A JSON-RPC quantity ("0x1a") as a bigint. */
function quantity(v) {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new EvmRpcError('http', 'an answer that is not a number');
  return BigInt(v);
}

/**
 * Asks a list of nodes in order, the next when one does not answer (network error, timeout, 429, 5xx, or an error of
 * the node's own), nodes that just failed last. Each node is asked its chain id once and never used when it is another
 * chain's. ask() returns the first answer (a revert is an answer: it throws); all() every node's; some() those of the
 * nodes that answer in time; each() what every node says to several requests, each node's from that node alone;
 * firstOf() the first answer that is not null; send() offers a signed transaction. quorum(): how many nodes must say a
 * thing that one alone is not believed about.
 */
export function makeEvmRpc({ urls = PRACTICE_RPCS, chainId = BASE_SEPOLIA_CHAIN_ID, fetchImpl = globalThis.fetch, now = Date.now, log = () => {}, timeoutMs = EVM_RPC_TIMEOUT_MS, coolMs = EVM_RPC_COOL_MS } = {}) {
  const nodes = urls.map((url) => ({ url, host: new URL(url).host, chain: null, asking: null, coolUntil: 0 }));
  if (!nodes.length) throw new TypeError('urls: at least one node');
  let id = 0;

  async function post(node, method, params) {
    let res;
    let text;
    try {
      res = await fetchImpl(node.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch {
      throw new EvmRpcError('network', `${node.host} did not answer ${method}`);
    }
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    if (res.status === 429 || res.status >= 500) throw new EvmRpcError('http', `${node.host} answered ${method} with HTTP ${res.status}`, { status: res.status });
    if (body?.error) {
      const said = typeof body.error === 'string' ? body.error : (body.error.message ?? '');
      throw new EvmRpcError('rpc', `${node.host} answered ${method}: ${scrub(said)}`, { rpcCode: body.error.code ?? null, said });
    }
    if (!res.ok) throw new EvmRpcError('http', `${node.host} answered ${method} with HTTP ${res.status}`, { status: res.status });
    if (!body || typeof body !== 'object' || !('result' in body)) throw new EvmRpcError('http', `${node.host} answered ${method} with something that is not JSON-RPC`);
    return body.result;
  }

  async function one(node, method, params, read = (x) => x) {
    try {
      if (node.chain === null) {
        node.asking ??= post(node, 'eth_chainId', [])
          .then(quantity)
          .catch((e) => {
            e.maybe = false; // the request itself was never made
            throw e;
          })
          .finally(() => {
            node.asking = null;
          });
        const chain = await node.asking;
        if (node.chain === null && chain !== chainId) log(`practice: ${node.host} is a node of chain ${chain}, not ${chainId}: not used`);
        node.chain = chain;
      }
      if (node.chain !== chainId) throw new EvmRpcError('chain', `${node.host} is a node of another chain`);
      const got = await post(node, method, params);
      let out;
      try {
        out = read(got);
      } catch {
        throw new EvmRpcError('http', `${node.host} answered ${method} with something else than it should`);
      }
      node.coolUntil = 0;
      return out;
    } catch (e) {
      if (e?.kind === 'network' || e?.kind === 'http' || LIMITED.test(e?.said ?? '')) node.coolUntil = now() + coolMs;
      throw e;
    }
  }

  /** The nodes to ask, in order: from the `offset`-th of the list, those that just failed last. */
  function order(offset = 0) {
    const t = now();
    const usable = nodes.map((_, i) => nodes[(i + offset) % nodes.length]).filter((n) => n.chain === null || n.chain === chainId);
    return [...usable.filter((n) => n.coolUntil <= t), ...usable.filter((n) => n.coolUntil > t)];
  }
  const none = (method, last) => new EvmRpcError('none', `no Base Sepolia node answered ${method}${last ? ` (last: ${last.message})` : ''}`);

  async function ask(method, params, read) {
    let last = null;
    for (const node of order()) {
      try {
        return await one(node, method, params, read);
      } catch (e) {
        if (!(e instanceof EvmRpcError) || e.revert) throw e;
        last = e;
      }
    }
    throw none(method, last);
  }
  async function each(work) {
    const out = await Promise.allSettled(order().map((node) => work((method, params, read) => one(node, method, params, read))));
    return out.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  }
  const all = (method, params, read) => each((askNode) => askNode(method, params, read));
  /**
   * What the nodes say, all asked at once, without waiting for one that hangs: over when every one has answered or
   * failed, when `enough` holds of an answer, or GRACE_MS after quorum() of them have answered.
   */
  function some(method, params, read, enough = () => false) {
    const list = order();
    const need = quorum();
    const out = [];
    return new Promise((resolve) => {
      let left = list.length;
      let timer = null;
      const over = () => {
        clearTimeout(timer);
        resolve([...out]);
      };
      if (!left) over();
      for (const node of list) {
        one(node, method, params, read)
          .then(
            (answer) => {
              out.push(answer);
              if (enough(answer)) over();
              else if (out.length >= need) timer ??= setTimeout(over, GRACE_MS);
            },
            () => {},
          )
          .finally(() => {
            if (--left === 0) over();
          });
      }
    });
  }
  const quorum = () => Math.min(2, order().length);
  async function firstOf(method, params, read) {
    let last = null;
    let answered = false;
    for (const node of order()) {
      try {
        const r = await one(node, method, params, read);
        if (r !== null && r !== undefined) return r;
        answered = true;
      } catch (e) {
        if (!(e instanceof EvmRpcError)) throw e;
        last = e;
      }
    }
    if (answered) return null;
    throw none(method, last);
  }
  /**
   * Offers a signed transaction to the nodes until one takes it ("already known" is taken). Returns { accepted, taken
   * (a node says its nonce is used), funds (a node says the account cannot pay), maybe (a node may have it: no answer,
   * or an error that does not say), last }.
   */
  async function send(raw, hash, offset = 0) {
    const out = { accepted: false, taken: false, funds: false, maybe: false, last: null };
    for (const node of order(offset)) {
      try {
        const got = await one(node, 'eth_sendRawTransaction', [raw]);
        if (String(got).toLowerCase() === hash) return { ...out, accepted: true };
        out.maybe = true;
        out.last = `${node.host} answered another hash`;
      } catch (e) {
        if (!(e instanceof EvmRpcError)) throw e;
        if (e.kind === 'rpc' && KNOWN.test(e.said)) return { ...out, accepted: true };
        if (e.kind === 'rpc' && TAKEN.test(e.said)) out.taken = true;
        else if (e.kind === 'rpc' && FUNDS.test(e.said)) out.funds = true;
        else if (e.kind !== 'chain' && e.maybe) out.maybe = true;
        out.last = e.message;
      }
    }
    return out;
  }
  return { ask, all, some, each, quorum, firstOf, send };
}

/** eth_getTransactionReceipt's answer for `hash`: 'success', 'reverted', or null for none. Throws on anything else. */
function outcomeOf(r, hash) {
  if (r === null) return null;
  if (String(r.transactionHash).toLowerCase() !== hash) throw new TypeError('the receipt of another transaction');
  return quantity(r.status) === 1n ? 'success' : 'reverted';
}

/** The reads one account's transactions need, over makeEvmRpc: balances, fees, gas, nonce, receipt, earlier burns. */
export function makeEvmAccount({ address, rpc }) {
  const pad = addressWord(address);
  const hexOf = (n) => `0x${n.toString(16)}`;
  const read = (to, data) => rpc.ask('eth_call', [{ to, data }, 'latest'], quantity);
  /** The burns in the transaction `hash`, whoever made them, by its receipt: [{ from (a word), data (the hook is in it) }], or null. */
  const burnsOf = (hash) =>
    rpc.firstOf('eth_getTransactionReceipt', [hash], (r) => {
      if (outcomeOf(r, hash) === null) return null;
      return r.logs.filter((l) => l.address.toLowerCase() === TOKEN_MESSENGER_V2.toLowerCase() && l.topics[0] === BURN_EVENT).map((l) => ({ from: l.topics[2], data: l.data.toLowerCase() }));
    });
  return {
    /** { usdc6, ethWei, allowance6 (of USDC to TokenMessengerV2) } */
    async balances() {
      const [usdc6, ethWei, allowance6] = await Promise.all([
        read(BASE_SEPOLIA_USDC, encodeCall('balanceOf(address)', [pad])),
        rpc.ask('eth_getBalance', [address, 'latest'], quantity),
        read(BASE_SEPOLIA_USDC, encodeCall('allowance(address,address)', [pad, addressWord(TOKEN_MESSENGER_V2)])),
      ]);
      return { usdc6, ethWei, allowance6 };
    },
    /** { baseFee, maxPriorityFeePerGas, maxFeePerGas }: 2 x the base fee + the tip, at least MIN_MAX_FEE_WEI. */
    async fees() {
      const [baseFee, tip] = await Promise.all([
        rpc.ask('eth_getBlockByNumber', ['latest', false], (b) => quantity(b?.baseFeePerGas)),
        rpc.ask('eth_maxPriorityFeePerGas', [], quantity).catch(() => FALLBACK_TIP_WEI),
      ]);
      const wanted = 2n * baseFee + tip;
      return { baseFee, maxPriorityFeePerGas: tip, maxFeePerGas: wanted > MIN_MAX_FEE_WEI ? wanted : MIN_MAX_FEE_WEI };
    },
    /** The gas limit of a call: its estimate x 1.25, at most GAS_CAP. An estimate above the cap is refused. */
    async gas(to, data) {
      const estimate = await rpc.ask('eth_estimateGas', [{ from: address, to, data }], quantity);
      if (estimate > GAS_CAP) throw new EvmRpcError('rpc', `the call needs ${estimate} gas, above the cap of ${GAS_CAP}`);
      const padded = (estimate * GAS_PERCENT + 99n) / 100n;
      return padded > GAS_CAP ? GAS_CAP : padded;
    },
    nonce: () => rpc.ask('eth_getTransactionCount', [address, 'pending'], quantity),
    nonces: (tag) => rpc.all('eth_getTransactionCount', [address, tag], quantity),
    /** 'success', 'reverted', or null when no node has a receipt. */
    receipt: (hash) => rpc.firstOf('eth_getTransactionReceipt', [hash], (r) => outcomeOf(r, hash)),
    /**
     * What each node knows of a transaction of this account: { next (its count of mined ones), receipt }. The receipt is
     * asked for after the count, and only where `nonce` is used: the same node then has it, if it was this transaction.
     */
    looks: (hash, nonce) =>
      rpc.each(async (askNode) => {
        const next = await askNode('eth_getTransactionCount', [address, 'latest'], quantity);
        return { next, receipt: next > nonce ? await askNode('eth_getTransactionReceipt', [hash], (r) => outcomeOf(r, hash)) : null };
      }),
    /**
     * Whether `hash` is a burn this account made with `hook` (hex), by its receipt: the log recentBurn looks for, for one
     * hash of any age. Null when no node has a receipt.
     */
    async burned(hash, hook) {
      const burns = await burnsOf(hash);
      return burns && burns.some((b) => b.from === `0x${pad}` && b.data.includes(hook));
    },
    burnsOf,
    /**
     * The hash of a burn this account made with `hook` (hex) in the last LOOK_BACK_BLOCKS that a node knows of, or null.
     * The ranges are read side by side, and none waits long for the last node: a visitor waits for this, and a free
     * node that times out on a log query would cost seconds for each of them.
     */
    async recentBurn(hook) {
      const head = await rpc.ask('eth_blockNumber', [], quantity);
      const ranges = [];
      for (let back = 0n; back < LOOK_BACK_BLOCKS && back <= head; back += LOG_RANGE_BLOCKS) {
        const to = head - back;
        const from = to < LOG_RANGE_BLOCKS ? 0n : to - LOG_RANGE_BLOCKS + 1n;
        ranges.push({ address: TOKEN_MESSENGER_V2, fromBlock: hexOf(from), toBlock: back === 0n ? 'latest' : hexOf(to), topics: [BURN_EVENT, null, `0x${pad}`] });
      }
      const read = (logs) => logs.map((l) => ({ hash: hex0x(hexBytes(l.transactionHash)), data: l.data.toLowerCase() }));
      const found = await Promise.all(
        ranges.map(async (filter) => {
          const answers = await rpc.some('eth_getLogs', [filter], read, (logs) => logs.some((l) => l.data.includes(hook)));
          if (!answers.length) throw new EvmRpcError('none', 'no Base Sepolia node answered eth_getLogs');
          return answers.flat().find((l) => l.data.includes(hook))?.hash ?? null;
        }),
      );
      return found.find(Boolean) ?? null;
    },
  };
}

// ---------------------------------------------------------------- Circle's attestation API

const seconds = (ms) => Math.max(1, Math.ceil(ms / 1000));
/**
 * One lookup of a burn at Circle (iris.mjs lookup) under the relayer's budget: it waits for its turn as `via` says, takes
 * at most IRIS_TIMEOUT_MS, and a 429 pauses the budget (503 Busy). What Circle
 * attested that is not a message in this format throws its MessageError; anything unreadable is 502 Upstream. `fits`: as
 * lookup takes it.
 *
 * A 400 is Circle's answer for a chain it does not have: 400 BadDomain, and final. Base it has, so there one is an outage
 * like any other.
 */
export async function circleLookup({ budget, base = IRIS_SANDBOX, fetchImpl, sourceDomain, txHash, fits, via }) {
  const slot = await budget.turn(via);
  try {
    return await lookup({ sourceDomain, txHash, base, fits, fetchImpl: budgetedIris(budget, fetchImpl, slot) });
  } catch (e) {
    if (e instanceof MessageError || e instanceof HttpError || e?.code === 'UpstreamBudget') throw e;
    if (e instanceof IrisError && e.status === 400 && sourceDomain !== BASE_SEPOLIA_DOMAIN) throw new HttpError(400, 'BadDomain', 'Circle has no chain with this sourceDomain');
    throw new HttpError(502, 'Upstream', "Circle's attestation service could not be read: try again in a moment");
  } finally {
    slot.done();
  }
}
/** fetch for one request to Circle in `slot`: its timeout, and what a 429 means for everybody's next one. */
const budgetedIris = (budget, fetchImpl, slot) => async (url, init) => {
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(IRIS_TIMEOUT_MS) });
  if (res.status === 429) {
    const sec = seconds(budget.throttled(retryAfterOf(res), slot.startedAt));
    throw new HttpError(503, 'Busy', `Circle asked the relayer to slow down: nothing was read; try again in ${sec}s`, { retryAfterSec: sec, limit: 'upstream', upstream: budget.name });
  }
  return res;
};
/** Asks Circle, under the same budget, to attest a burn's expired message anew (iris.mjs reattest); the lookup then finds it. */
export async function circleReattest({ budget, base = IRIS_SANDBOX, fetchImpl, nonce, via }) {
  const slot = await budget.turn(via);
  try {
    return await reattest({ nonce, base, fetchImpl: budgetedIris(budget, fetchImpl, slot) });
  } finally {
    slot.done();
  }
}

// ---------------------------------------------------------------- the burns

/**
 * The highest count that two nodes reach; one node's when no other answered. A node that is behind says too little and
 * is outvoted by two that are not; one that says too much is not followed into a nonce the chain would wait behind.
 */
const agreed = (counts) => [...counts].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))[Math.min(1, counts.length - 1)];
const usd = (v6) => `${v6 / 1_000_000n}${v6 % 1_000_000n ? `.${String(v6 % 1_000_000n).padStart(6, '0').replace(/0+$/, '')}` : ''}`;

/**
 * The practice wallet of one relayer process. `key`: practiceKeyFrom's. `forwarderHex`: Circle's Stellar testnet
 * forwarder, from the deployment. `irisBudget`: the UpstreamBudget its lookups at Circle are made under.
 * Returns { wallet, senderHex (the burn's messageSender), joined, made, paid, assertOpen, burn, status, view, health,
 * start, drain, stop, idle (tests) }.
 */
export function makePractice({
  key,
  network,
  forwarderHex,
  irisBudget,
  landingContracts = [],
  rpcUrls = PRACTICE_RPCS,
  irisUrl = IRIS_SANDBOX,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = () => {},
  maxWaiting = MAX_WAITING_BURNS,
  maxKept = MAX_BURNS_KEPT,
}) {
  if (network !== 'testnet') throw new Error('practice transfers are testnet only');
  if (!key?.address || typeof key.sign !== 'function') throw new TypeError('key is required (practiceKeyFrom)');
  if (!irisBudget) throw new TypeError('irisBudget is required');
  const wallet = key.address;
  const senderHex = addressWord(wallet);
  const rpc = makeEvmRpc({ urls: rpcUrls, fetchImpl, now, log });
  const account = makeEvmAccount({ address: wallet, rpc });
  // a forwarder this module cannot encode stops the start, not a visitor's burn
  burnCalldata({ recipient: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', forwarderHex, landingContracts });

  /**
   * Signed burns, oldest first. state: 'pending' (signed; taken by a node or perhaps so; no receipt yet), 'mined',
   * 'reverted', 'unsent' (no node took it and its nonce was unused: its bytes are kept, and are what its recipient's
   * next request sends), 'dead' (its nonce went to another transaction, as far as the nodes could tell: looked up again
   * before its recipient gets another burn, and when it is asked about). A burn from before this process started has no
   * bytes and no nonce here: it is mined.
   */
  const byHash = new Map(); // hash -> { hash, raw, nonce, recipient, cost, at, state, maybe, usedChecks, usedSince, settling, checkedAt }
  const byRecipient = new Map(); // recipient -> its latest burn
  const going = new Map(); // recipient -> the promise of the request being answered for it
  const background = new Set(); // watches and balance reads in progress
  const born = now();
  let chainNext = null; // the chain's next nonce, when it was last read
  let lastError = null; // a code, for the operator
  let stopped = false;
  let draining = false;

  // -------------------------------------------------------------- answers

  const busy = (why, sec, limit = 'practice') => new HttpError(503, 'Busy', `${why}: nothing was burned; try again in ${sec}s`, { retryAfterSec: sec, limit });
  const restarting = () => busy('the relayer is restarting', 30, 'restarting');
  const empty = () => new HttpError(503, 'PracticeEmpty', 'the practice wallet has too little test USDC or test ETH on Base Sepolia for another transfer: nothing was burned', { retryAfterSec: 600 });
  const upstream = (what) => new HttpError(502, 'Upstream', `${what}: nothing was burned; try again in a moment`);
  const answerOf = (rec) => ({ burnTx: rec.hash, amount6: String(PRACTICE_AMOUNT6), wallet, explorer: `${BASE_SEPOLIA_EXPLORER}/tx/${rec.hash}` });
  /** Runs `work` without anyone waiting for it. */
  function later(work) {
    const p = work()
      .catch((e) => log(`practice: ${e instanceof EvmRpcError ? e.message : (e?.code ?? 'error')}`))
      .finally(() => background.delete(p));
    background.add(p);
  }

  // -------------------------------------------------------------- balances

  let balance = null; // the last good read: { usdc6, ethWei, allowance6, at }
  let triedAt = -Infinity;
  let readFailed = false;
  let reading = null;
  function readBalances() {
    triedAt = now();
    reading ??= account
      .balances()
      .then(
        (b) => {
          balance = { ...b, at: now() };
          readFailed = false;
          return balance;
        },
        (e) => {
          readFailed = true;
          throw e;
        },
      )
      .finally(() => {
        reading = null;
      });
    return reading;
  }
  /** Whether the balances `b` pay for `n` more burns whose gas costs at most `costWei` each. */
  const pays = (b, n = 1n, costWei = BURN_GAS_ABOUT * MIN_MAX_FEE_WEI) => b.usdc6 >= PRACTICE_AMOUNT6 * n && b.allowance6 >= PRACTICE_AMOUNT6 * n && b.ethWei >= costWei * n + L1_FEE_MARGIN_WEI;
  const pendingBurns = () => [...byHash.values()].filter((r) => r.state === 'pending');
  /** Whether a burn of this process has nonce `n`, or may have it. */
  const held = (n) => [...byHash.values()].some((r) => r.nonce === n && ['pending', 'mined', 'reverted'].includes(r.state));
  /** A burn unmined for over a minute that one with nonce `n` would only wait behind, or undefined. */
  const stuckBefore = (n) => pendingBurns().find((r) => r.nonce < n && now() - r.at > BROADCAST_MS);
  /** The first nonce from the chain's next that no burn here holds, passing those in `gone` if a node says they are used. */
  async function freeNonce(gone) {
    const counts = await account.nonces('latest');
    if (!counts.length) throw new EvmRpcError('none', 'no Base Sepolia node answered eth_getTransactionCount');
    chainNext = agreed(counts);
    let n = chainNext;
    while (held(n) || (gone.has(n) && counts.some((c) => c > n))) n++;
    return n;
  }

  // -------------------------------------------------------------- one burn

  function prune() {
    const old = now() - BURN_TTL_MS;
    for (const [h, r] of byHash) {
      if (r.at > old) break; // oldest first
      if (r.state === 'pending') continue;
      byHash.delete(h);
      if (byRecipient.get(r.recipient) === r) byRecipient.delete(r.recipient);
    }
  }
  /** The recipient's burn that is under way or done (never a second one is signed beside it), or null. */
  function liveBurn(recipient) {
    prune();
    const r = byRecipient.get(recipient);
    return r && (r.state === 'pending' || r.state === 'mined') ? r : null;
  }
  function resolved(rec, state) {
    if (rec.state === state) return;
    rec.state = state;
    log(`practice: burn ${rec.hash} for ${rec.recipient.slice(0, 6)} ${{ mined: 'is mined', reverted: 'reverted', dead: 'can no longer be mined (its nonce went to another transaction)' }[state]}`);
    if (state === 'mined') lastError = null;
    else lastError = state === 'reverted' ? 'Reverted' : 'NonceTaken';
    later(readBalances);
  }

  /**
   * Looks a signed burn up and moves it on: its receipt decides; a nonce that went to another transaction makes it
   * dead, but only when another burn of this process has it, or after DEAD_CHECKS looks over DEAD_AFTER_MS in each of
   * which two nodes said that the nonce is used and that they have no receipt (one node's receipts can be behind its
   * nonces, and one node can be wrong); otherwise its identical bytes are sent again. Concurrent callers share one look.
   * Throws when no node answers.
   */
  function settle(rec, { resend = true } = {}) {
    rec.settling ??= (async () => {
      const got = await account.receipt(rec.hash);
      if (got) return resolved(rec, got === 'success' ? 'mined' : 'reverted');
      if ([...byHash.values()].some((r) => r !== rec && r.nonce === rec.nonce && (r.state === 'mined' || r.state === 'reverted'))) return resolved(rec, 'dead');
      const looks = await account.looks(rec.hash, rec.nonce);
      const seen = looks.find((l) => l.receipt);
      if (seen) return resolved(rec, seen.receipt === 'success' ? 'mined' : 'reverted');
      if (looks.length) chainNext = agreed(looks.map((l) => l.next));
      if (looks.filter((l) => l.next > rec.nonce).length >= rpc.quorum()) {
        rec.usedSince ??= now();
        rec.usedChecks++;
        if (rec.usedChecks >= DEAD_CHECKS && now() - rec.usedSince >= DEAD_AFTER_MS) resolved(rec, 'dead');
        return undefined;
      }
      rec.usedSince = null;
      rec.usedChecks = 0;
      if (resend) {
        const r = await rpc.send(rec.raw, rec.hash, rec.sends++);
        if (r.maybe || r.accepted) rec.maybe = true;
      }
      return undefined;
    })().finally(() => {
      rec.checkedAt = now();
      rec.settling = null;
    });
    return rec.settling;
  }

  /** Looks an unmined burn that nobody watches any more up again, in the background, at most every `everyMs`. */
  function look(rec, everyMs) {
    if (rec.state === 'pending' && !rec.watched && !rec.settling && now() - rec.checkedAt >= everyMs && !stopped) later(() => settle(rec));
  }
  /** Whether a burn taken for dead was mined after all: its receipt at any node, or Circle's word. Throws when no node answers. */
  async function minedAfterAll(rec) {
    rec.checkedAt = now();
    const got = await account.receipt(rec.hash);
    if (got) resolved(rec, got === 'success' ? 'mined' : 'reverted');
    else if ((await circleOf(rec.hash, irisBudget.ownVia()).catch(() => null))?.mine) resolved(rec, 'mined');
    return rec.state === 'mined';
  }

  /** After a node took the burn: its bytes again and its receipt, every 2 s until it is mined, at most a minute. */
  function watch(rec) {
    rec.watched = true;
    later(async () => {
      const from = now();
      try {
        // bounded in rounds too, should the clock stand still
        for (let i = 0; i < BROADCAST_MS / REBROADCAST_EVERY_MS && !stopped && rec.state === 'pending' && now() - from < BROADCAST_MS; i++) {
          await sleep(REBROADCAST_EVERY_MS);
          try {
            await settle(rec);
          } catch (e) {
            if (!(e instanceof EvmRpcError)) throw e;
            lastError = 'Upstream';
          }
        }
      } finally {
        rec.watched = false;
      }
    });
  }

  /**
   * Sends a signed burn until a node takes it, at most BROADCAST_MS. Returns
   * - 'sent': taken, or perhaps taken and not known to be lost: it stays pending (and is watched);
   * - 'dead': every node that answered says its nonce is used, and none can have it: another transaction's nonce;
   * - 'empty': every node says the account cannot pay for it; 'unsent': nobody took it and its nonce is unused.
   */
  async function broadcast(rec) {
    rec.state = 'pending';
    const from = now();
    for (let i = 0; i < BROADCAST_MS / REBROADCAST_EVERY_MS; i++) {
      const r = await rpc.send(rec.raw, rec.hash, rec.sends++);
      if (r.accepted) {
        rec.maybe = true;
        return 'sent';
      }
      if (r.maybe) rec.maybe = true;
      log(`practice: burn ${rec.hash} not taken yet (${r.last})`);
      if (!rec.maybe) {
        if (r.taken) {
          resolved(rec, 'dead');
          return 'dead';
        }
        if (r.funds) {
          rec.state = 'unsent';
          return 'empty';
        }
      } else if (r.taken) {
        // a request that got no answer may have delivered it: its receipt, or a nonce another transaction used, says
        await settle(rec, { resend: false }).catch(() => {});
        if (rec.state === 'dead') return 'dead';
        if (rec.state !== 'pending') return 'sent';
      }
      if (now() - from >= BROADCAST_MS || stopped) break;
      await sleep(REBROADCAST_EVERY_MS);
    }
    // failed only when the nonce is known to be unused: every node that answers says so
    const counts = await account.nonces('pending');
    if (counts.length && counts.every((n) => n <= rec.nonce)) {
      rec.state = 'unsent';
      return 'unsent';
    }
    return 'sent';
  }

  /** The end of a broadcast for the visitor: the burn, or the error that says nothing was burned. Null: dead. */
  function outcome(rec, verdict) {
    if (verdict === 'dead') return null;
    if (verdict === 'empty') throw empty();
    if (verdict === 'unsent') throw upstream('no Base Sepolia node took the burn');
    if (rec.state === 'pending' && !rec.watched) watch(rec);
    return rec;
  }

  async function funded(costWei) {
    const b = await readBalances();
    // what earlier burns still under way will take is not off these balances yet
    if (!pays(b, BigInt(pendingBurns().length) + 1n, costWei)) throw empty();
  }

  const notMinedYet = () => busy('an earlier transfer from this wallet is not mined yet', 30);
  function remember({ hash, raw = null, nonce = null, recipient, cost = 0n, state }) {
    const rec = { hash, raw, nonce, recipient, cost, at: now(), state, maybe: false, sends: 0, usedChecks: 0, usedSince: null, settling: null, checkedAt: -Infinity, watched: false };
    byHash.delete(hash); // signed again after a refusal, the same bytes: last in the order of `at`
    byHash.set(hash, rec);
    byRecipient.set(recipient, rec);
    return rec;
  }

  async function burnOnce(recipient) {
    prune();
    // earlier burns first: a lost one goes out again before anything is signed behind it
    for (const rec of pendingBurns()) await settle(rec);
    const earlier = byRecipient.get(recipient);
    if (earlier?.state === 'pending' || earlier?.state === 'mined') return earlier;
    if (earlier?.state === 'dead' && (await minedAfterAll(earlier))) return earlier;
    if (earlier?.state === 'unsent') {
      // signed before and taken by nobody: the same bytes, unless their nonce is gone
      if (pendingBurns().some((r) => r.nonce === earlier.nonce) || stuckBefore(earlier.nonce)) throw notMinedYet();
      await settle(earlier, { resend: false });
      if (earlier.state === 'mined') return earlier;
      if (earlier.state === 'unsent') {
        await funded(earlier.cost);
        earlier.at = now();
        // in the order of `at` again (prune)
        byHash.delete(earlier.hash);
        byHash.set(earlier.hash, earlier);
        const done = outcome(earlier, await broadcast(earlier));
        if (done) return done;
      }
    }
    if (byHash.size >= maxKept) throw busy(`the relayer remembers ${byHash.size} transfers of the last day, the most it keeps`, 3_600);
    const data = burnCalldata({ recipient, forwarderHex, landingContracts });
    const gone = new Set(); // nonces a node refused as used
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(REBROADCAST_EVERY_MS); // the nodes' counts can be a block behind that refusal
      const nonce = await freeNonce(gone);
      // while one has been stuck for a minute nothing is signed that would only wait behind it. In front of it, yes: a
      // nonce nobody holds there (a node had said too much) is what it is waiting for
      if (stuckBefore(nonce)) throw notMinedYet();
      // read after the nonce: a burn of the process before this one that is not in the logs yet still has its nonce, so
      // it and this one could not both be mined
      if (now() - born < LOOK_BACK_MS) {
        const hash = await account.recentBurn(hex(buildForwarderHook(recipient, { landingContracts })));
        if (hash) return remember({ hash, recipient, state: 'mined' });
      }
      await funded(0n);
      const [fees, gasLimit] = await Promise.all([account.fees(), account.gas(TOKEN_MESSENGER_V2, data)]);
      if (fees.maxFeePerGas > MAX_MAX_FEE_WEI) throw busy("Base Sepolia's gas price is above what this demo pays", 60, 'gasPrice');
      const cost = gasLimit * fees.maxFeePerGas;
      if (!pays(balance, BigInt(pendingBurns().length) + 1n, cost)) throw empty();
      const tx = { chainId: BASE_SEPOLIA_CHAIN_ID, nonce, maxPriorityFeePerGas: fees.maxPriorityFeePerGas, maxFeePerGas: fees.maxFeePerGas, gasLimit, to: TOKEN_MESSENGER_V2, value: 0n, data };
      const { raw, hash } = key.sign(tx);
      const rec = remember({ hash, raw, nonce, recipient, cost, state: 'pending' });
      log(`practice: burning ${usd(PRACTICE_AMOUNT6)} USDC for ${recipient.slice(0, 6)}: ${hash} (nonce ${nonce}, gas ${gasLimit} at most ${fees.maxFeePerGas} wei)`);
      const done = outcome(rec, await broadcast(rec));
      if (done) return done;
      // a node says the nonce is another transaction's (this key used elsewhere): read again, and the next one if so
      gone.add(nonce);
    }
    throw busy('another transaction of this wallet is in the way', 30);
  }

  // -------------------------------------------------------------- one at a time

  const queue = [];
  let active = null;
  function enqueue(run) {
    if (active && queue.length >= maxWaiting) throw busy(`${queue.length} transfers are waiting to be sent already`, 20);
    return new Promise((resolve, reject) => {
      queue.push({ run, resolve, reject, at: now() });
      pump();
    });
  }
  function pump() {
    if (active || !queue.length) return;
    const q = queue.shift();
    active = (async () => {
      if (draining || stopped) throw restarting();
      if (now() - q.at > MAX_QUEUE_MS) throw busy('this transfer waited too long for its turn', 20);
      return q.run();
    })()
      .then(q.resolve, q.reject)
      .finally(() => {
        active = null;
        pump();
      });
  }

  /** What went wrong, as the visitor is told: an HttpError; a node's own error is never passed on. */
  function told(e) {
    const err =
      e instanceof HttpError
        ? e
        : e instanceof EvmRpcError
          ? upstream(e.revert ? 'Base Sepolia refused the burn when it was simulated' : e.kind === 'none' ? 'no Base Sepolia node answered' : 'the burn could not be prepared')
          : null;
    if (e instanceof EvmRpcError) log(`practice: ${e.message}`);
    if (err && err.extra?.limit !== 'restarting') lastError = err.code;
    return err ?? e;
  }

  // -------------------------------------------------------------- Circle's attestation

  const attested = new Map(); // hash -> { mine, message, attestation, expires, at }, least recently used first
  const notYet = new Map(); // hash -> when Circle last had nothing (or was not readable)
  const lookups = new Map(); // hash -> the lookup in progress
  function keep(hash, entry) {
    attested.delete(hash);
    attested.set(hash, entry);
    while (attested.size > IRIS_KEPT) attested.delete(attested.keys().next().value);
    notYet.delete(hash);
    return entry;
  }
  function none(hash) {
    notYet.delete(hash);
    notYet.set(hash, now());
    while (notYet.size > IRIS_PENDING_KEPT) notYet.delete(notYet.keys().next().value);
    return null;
  }
  async function askCircle(hash, via) {
    try {
      const out = await circleLookup({ budget: irisBudget, base: irisUrl, fetchImpl, sourceDomain: BASE_SEPOLIA_DOMAIN, txHash: hash, via });
      if (out.status !== 'complete') return none(hash);
      const mine = out.parsed.messageSender === senderHex && out.parsed.sourceDomain === BASE_SEPOLIA_DOMAIN;
      return keep(hash, mine ? { mine, message: strip0x(out.message).toLowerCase(), attestation: strip0x(out.attestation).toLowerCase(), expires: out.parsed.expirationBlock !== 0n, at: now() } : { mine });
    } catch (e) {
      if (e instanceof MessageError) return keep(hash, { mine: false }); // a burn toward another chain, or without the forwarder's hook
      throw e;
    }
  }
  /**
   * What Circle says of a burn: { mine, message, attestation }, or null for nothing yet. Remembered (attested: kept;
   * nothing: `pendingMs`) and one lookup at a time per burn, however many tabs ask. `via`: whose request it is.
   */
  async function circleOf(hash, via, pendingMs = IRIS_PENDING_MS) {
    for (let own = false; ; ) {
      const known = attested.get(hash);
      if (known) return keep(hash, known);
      if (now() - (notYet.get(hash) ?? -Infinity) < pendingMs) return null;
      const shared = lookups.get(hash);
      if (!shared) {
        own = true;
        const p = askCircle(hash, via).finally(() => lookups.delete(hash));
        lookups.set(hash, p);
        return p;
      }
      try {
        return await shared;
      } catch (e) {
        // refused for the asking network's share, not for this one's: it asks itself
        if (own || e?.extra?.limit !== 'upstream') throw e;
        own = true;
      }
    }
  }

  /**
   * The answer `c` to give now: one that expires is asked for again once it is IRIS_FAST_MS old, in case Circle made it
   * anew since, under the visitor's share (`via()`). When that is not possible, or gives nothing, `c` is still the answer.
   */
  async function current(hash, c, via) {
    if (!c?.mine || !c.expires) return c;
    try {
      if (!lookups.has(hash)) {
        if (now() - c.at < IRIS_FAST_MS) return c;
        c.at = now(); // whatever comes of it, not again before the same pause
        lookups.set(hash, askCircle(hash, via()).finally(() => lookups.delete(hash)));
      }
      return (await lookups.get(hash)) ?? c;
    } catch {
      return c;
    }
  }

  // -------------------------------------------------------------- what server.mjs uses

  /** The burn of `recipient` that is being made or was made, as POST answers it (a promise), or null. */
  function joined(recipient) {
    const inProgress = going.get(recipient);
    if (inProgress) return inProgress;
    const rec = liveBurn(recipient);
    return rec ? Promise.resolve(answerOf(rec)) : null;
  }

  /** Whether `hash` is a burn of this wallet for `recipient`, as Base's own record shows it. No receipt, or no node: false. */
  async function made(hash, recipient) {
    try {
      return (await account.burned(hash, hex(buildForwarderHook(recipient, { landingContracts })))) === true;
    } catch (e) {
      if (e instanceof EvmRpcError) return false;
      throw e;
    }
  }

  /**
   * Which of `recipients` the burns in the Base Sepolia transaction `hash` pay, whoever made them: their hooks name them, which
   * Circle says only once it has attested. One read; null when no node that answers has a receipt.
   */
  async function paid(hash, recipients) {
    try {
      const burns = await account.burnsOf(hash);
      return burns && recipients.filter((g) => burns.some((b) => b.data.includes(hex(buildForwarderHook(g, { landingContracts })))));
    } catch (e) {
      if (e instanceof EvmRpcError) return null;
      throw e;
    }
  }

  /** The refusals known without asking anyone: a full queue, a wallet just read empty (503). */
  function assertOpen() {
    if (draining || stopped) throw restarting();
    if (active && queue.length >= maxWaiting) throw busy(`${queue.length} transfers are waiting to be sent already`, 20);
    if (balance && now() - balance.at < EMPTY_FRESH_MS && !pays(balance)) throw told(empty());
  }

  /**
   * Burns 1 USDC for `recipient`, or answers with the burn it has. `before()` runs first (the account read) and may
   * refuse. Every error means nothing was burned; a burn that may have gone out is answered, never an error.
   */
  function burn(recipient, { before = async () => {} } = {}) {
    const have = joined(recipient);
    if (have) return have;
    const p = (async () => {
      await before();
      try {
        return answerOf(await enqueue(() => burnOnce(recipient)));
      } catch (e) {
        throw told(e);
      }
    })().finally(() => going.delete(recipient));
    going.set(recipient, p);
    return p;
  }

  /**
   * GET's answer for a burn's hash (0x + 64 lower-case hex). A burn of this process: from memory, its lookups the
   * relayer's own. Any other hash (a restart forgot it, or it is not ours): Circle says, the lookup made as `via` says
   * (the visitor's): attested and from the practice wallet, complete; attested and somebody else's, 404; else nothing
   * is known yet, "attesting".
   */
  async function status(hash, via) {
    const rec = byHash.get(hash);
    const out = (s, more = {}) => ({ status: s, burnTx: hash, ...more });
    const complete = (c) => out('complete', { message: c.message, attestation: c.attestation });
    if (!rec) {
      const c = attested.has(hash) ? await current(hash, attested.get(hash), via) : await circleOf(hash, via());
      if (!c) return out('attesting');
      if (!c.mine) throw new HttpError(404, 'NotFound', "this burn is not the practice wallet's");
      return complete(c);
    }
    // taken for lost: who still asks is told as soon as a node or Circle has it after all
    if (rec.state === 'dead' && now() - rec.checkedAt >= IRIS_PENDING_OLD_MS) await minedAfterAll(rec).catch(() => {});
    if (rec.state === 'reverted' || rec.state === 'dead' || rec.state === 'unsent') return out('failed');
    const age = now() - rec.at;
    if (rec.state === 'pending') {
      // still watched: the watch looks it up. Afterwards a poll does, without waiting for it
      look(rec, REBROADCAST_EVERY_MS);
      if (age < IRIS_WITHOUT_RECEIPT_MS) return out('burning');
    }
    let c = null;
    try {
      c = await circleOf(hash, irisBudget.ownVia(), age > IRIS_OLD_BURN_MS ? IRIS_PENDING_OLD_MS : IRIS_PENDING_MS);
    } catch {
      lastError = 'Iris';
      none(hash); // asked again after the usual pause
    }
    if (c?.mine) {
      if (rec.state === 'pending') resolved(rec, 'mined'); // Circle saw it mined; the nodes' receipts are behind
      return complete(await current(hash, c, via));
    }
    return out(rec.state === 'pending' ? 'burning' : 'attesting');
  }

  /** Whether another burn could be made, from memory: null, or why not ('unread', 'empty', or 'busy': it would wait behind a stuck one). */
  function closed() {
    if (!balance || (readFailed && now() - balance.at > BALANCE_BELIEVED_MS)) return 'unread';
    if (!pays(balance, BigInt(pendingBurns().length) + 1n)) return 'empty';
    let n = chainNext;
    while (n !== null && held(n)) n++;
    return n !== null && stuckBefore(n) ? 'busy' : null;
  }
  /**
   * /api/config's part. `outside`: why nobody gets one now that the wallet knows nothing of (server.mjs), or null. In the
   * background it reads the balances again, at most once a minute, and looks up what is still unmined, so that an answer
   * of 'busy' ends by itself.
   */
  function view({ outside = null, perHour, perDay }) {
    if (now() - triedAt >= BALANCE_EVERY_MS && !stopped) later(readBalances);
    for (const rec of pendingBurns()) look(rec, STUCK_LOOK_MS);
    const reason = closed() ?? outside;
    return { amount6: String(PRACTICE_AMOUNT6), sourceDomain: BASE_SEPOLIA_DOMAIN, wallet, available: reason === null, reason, coversNetworkFee: true, perHour, ...(perDay ? { perDay } : {}) };
  }
  /** /healthz's operator part: from memory. */
  function health({ outside = null } = {}) {
    const unmined = pendingBurns();
    const since = (ms) => [...byHash.values()].filter((r) => (r.state === 'pending' || r.state === 'mined') && now() - r.at < ms).length;
    return {
      available: (closed() ?? outside) === null,
      usdc6: balance ? String(balance.usdc6) : null,
      ethWei: balance ? String(balance.ethWei) : null,
      burnsLastHour: since(3_600_000),
      burnsToday: since(BURN_TTL_MS),
      unminedSec: unmined.length ? Math.round((now() - unmined[0].at) / 1000) : null, // the oldest burn without a receipt
      lastError,
    };
  }

  return {
    wallet,
    senderHex,
    joined,
    made,
    paid,
    assertOpen,
    burn,
    status,
    view,
    health,
    /** At start: the balances, tried a few times. */
    start() {
      later(async () => {
        for (let i = 0; i < 3 && !stopped; i++) {
          try {
            return void (await readBalances());
          } catch (e) {
            if (i === 2) throw e;
            await sleep(5_000);
          }
        }
        return undefined;
      });
    },
    /** SIGTERM: no new burn; resolves once the one being sent has its answer. */
    async drain() {
      draining = true;
      await active;
    },
    /** Ends the background work (its loops stop at their next look). */
    stop() {
      stopped = true;
    },
    /** Resolves when nothing runs in the background (tests). */
    async idle() {
      while (background.size || active) await Promise.allSettled([...background, active]);
    },
  };
}
