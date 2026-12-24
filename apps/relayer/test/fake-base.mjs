// A fake Base Sepolia (one chain behind several JSON-RPC nodes) and a fake of Circle's attestation API, for the
// practice wallet's tests. No network. The chain reads what it is sent: it decodes the signed transaction itself
// (its own RLP reader), recovers the sender from the signature and moves the wallet's balances when it mines.
import { recoverPublicKey } from '@noble/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { HEADER_LEN, DESTINATION_CALLER_OFF, MESSAGE_SENDER_OFF, MINT_RECIPIENT_OFF, buildMessage, hex } from '../../../packages/sdk/src/message.mjs';
import { BASE_SEPOLIA_USDC, BURN_SIGNATURE, PRACTICE_RPCS, TOKEN_MESSENGER_V2, checksumAddress } from '../practice.mjs';

const bytes = (h) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ''), 'hex'));
const keccak = (b) => `0x${hex(keccak_256(b))}`;
const q = (v) => `0x${BigInt(v).toString(16)}`;
const num = (b) => (b.length ? BigInt(`0x${hex(b)}`) : 0n);
const selectorOf = (sig) => keccak(new TextEncoder().encode(sig)).slice(0, 10);
const BURN = selectorOf(BURN_SIGNATURE);
/** topics[0] of TokenMessengerV2's DepositForBurn, copied from a real burn's log on Base Sepolia. */
const BURN_TOPIC = '0x0c8c1cbdc5190613ebd485511d4e2812cfa45eecb79d845893331fedad5130a5';
/** The widest eth_getLogs range one of the public nodes answers. */
const LOG_RANGE = 100n;

/** One RLP item at `at`: { value (bytes or a list), next }. */
function rlpItem(b, at) {
  const p = b[at];
  if (p < 0x80) return { value: b.subarray(at, at + 1), next: at + 1 };
  const long = (base) => {
    const n = p - base;
    const len = Number(num(b.subarray(at + 1, at + 1 + n)));
    return [at + 1 + n, len];
  };
  if (p < 0xc0) {
    const [from, len] = p < 0xb8 ? [at + 1, p - 0x80] : long(0xb7);
    return { value: b.subarray(from, from + len), next: from + len };
  }
  const [from, len] = p < 0xf8 ? [at + 1, p - 0xc0] : long(0xf7);
  const list = [];
  for (let i = from; i < from + len; ) {
    const x = rlpItem(b, i);
    list.push(x.value);
    i = x.next;
  }
  return { value: list, next: from + len };
}

/** A raw type 2 transaction, decoded: its fields, its hash and the (compressed) public key its signature is from. */
export function decodeTx(raw) {
  const b = bytes(raw);
  if (b[0] !== 2) throw new Error('not a type 2 transaction');
  const { value: f, next } = rlpItem(b, 1);
  if (next !== b.length || f.length !== 12) throw new Error('not one list of twelve fields');
  // the signed part: the same fields without the signature. Re-encoded here with the lengths of the original
  const enc = (x) => {
    if (Array.isArray(x)) {
      const body = Buffer.concat(x.map(enc));
      return Buffer.concat([lengthOf(body.length, 0xc0), body]);
    }
    return x.length === 1 && x[0] < 0x80 ? Buffer.from(x) : Buffer.concat([lengthOf(x.length, 0x80), Buffer.from(x)]);
  };
  const lengthOf = (n, base) => {
    if (n < 56) return Buffer.from([base + n]);
    const l = Buffer.from(n.toString(16).padStart(n > 0xff ? 4 : 2, '0'), 'hex');
    return Buffer.concat([Buffer.from([base + 55 + l.length]), l]);
  };
  const digest = keccak_256(Buffer.concat([Buffer.from([2]), enc(f.slice(0, 9))]));
  const word = (x) => Buffer.concat([Buffer.alloc(32 - x.length), Buffer.from(x)]);
  const pub = recoverPublicKey(Uint8Array.from(Buffer.concat([Buffer.from([Number(num(f[9]))]), word(f[10]), word(f[11])])), digest, { prehash: false });
  return {
    hash: keccak(b),
    raw,
    chainId: num(f[0]),
    nonce: num(f[1]),
    maxPriorityFeePerGas: num(f[2]),
    maxFeePerGas: num(f[3]),
    gasLimit: num(f[4]),
    to: checksumAddress(hex(f[5])),
    value: num(f[6]),
    data: `0x${hex(f[7])}`,
    signer: hex(pub),
  };
}

/** What a burn's calldata asks: { amount6, domain, forwarder, token, maxFee6, finality, recipient }. */
export function decodeBurn(data) {
  if (data.slice(0, 10) !== BURN) return null;
  const w = (i) => data.slice(10 + 64 * i, 74 + 64 * i);
  const at = 10 + Number(BigInt(`0x${w(7)}`)) * 2;
  const len = Number(BigInt(`0x${data.slice(at, at + 64)}`));
  const hook = Buffer.from(data.slice(at + 64, at + 64 + len * 2), 'hex');
  return {
    amount6: BigInt(`0x${w(0)}`),
    domain: Number(BigInt(`0x${w(1)}`)),
    mintRecipient: w(2),
    token: checksumAddress(w(3).slice(24)),
    destinationCaller: w(4),
    maxFee6: BigInt(`0x${w(5)}`),
    finality: Number(BigInt(`0x${w(6)}`)),
    recipient: hook.subarray(32).toString('latin1'),
  };
}

/**
 * The chain and its nodes. `wallet`: the practice wallet's address (the only account with money). A transaction sent
 * to any node waits in the shared pool until the test calls mine(). on(host, fn): what a node does before answering,
 * fn({ method, params, deliver }) -> a Response, a throw, or undefined for the usual answer (`deliver()` gives the
 * request to the chain and returns the usual Response: a lost answer is deliver() and a throw).
 */
export function fakeBase({ wallet, usdc6 = 100_000_000n, ethWei = 10n ** 17n, allowance6 = 10n ** 10n, nonce = 5n, baseFee = 5_000_000n, tip = 1_000_000n, chainId = 84_532n, gas = 123_307n, urls = PRACTICE_RPCS } = {}) {
  const st = { usdc6, ethWei, allowance6, nonce, baseFee, tip, chainId, gas, block: 5_000n, revertBurns: false, estimateReverts: false };
  const pool = new Map(); // nonce -> transaction
  const receipts = new Map(); // hash -> '0x1' | '0x0'
  const burns = []; // mined, successful burns: { recipient, hash, nonce, amount6 }
  const burnLogs = []; // what TokenMessengerV2 logged for them: { block, log }
  const delivered = []; // every raw transaction a node was given: { host, raw, hash, nonce }
  const calls = []; // { host, method, params }
  const hooks = new Map();
  const reply = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }), { status, headers: { 'content-type': 'application/json' } });
  const error = (message, code = -32_000) => reply({ error: { code, message } });

  function submit(host, raw) {
    const tx = decodeTx(raw);
    delivered.push({ host, raw, hash: tx.hash, nonce: tx.nonce });
    if (tx.chainId !== st.chainId) return error('invalid chain id for signer');
    if (receipts.has(tx.hash) || tx.nonce < st.nonce) return error(`nonce too low: next nonce ${st.nonce}, tx nonce ${tx.nonce}`);
    const there = pool.get(tx.nonce);
    if (there?.hash === tx.hash) return error('already known');
    if (there) return error('replacement transaction underpriced');
    if (st.ethWei < tx.gasLimit * tx.maxFeePerGas + tx.value) return error('insufficient funds for gas * price + value: have less than it needs');
    pool.set(tx.nonce, tx);
    return reply({ result: tx.hash });
  }
  function answer(host, method, params) {
    if (method === 'eth_chainId') return reply({ result: q(st.chainId) });
    if (method === 'eth_getTransactionCount') {
      let n = st.nonce;
      if (params[1] === 'pending') while (pool.has(n)) n++;
      return reply({ result: q(n) });
    }
    if (method === 'eth_getBalance') return reply({ result: q(st.ethWei) });
    if (method === 'eth_getBlockByNumber') return reply({ result: { number: '0x1', baseFeePerGas: q(st.baseFee) } });
    if (method === 'eth_maxPriorityFeePerGas') return reply({ result: q(st.tip) });
    if (method === 'eth_blockNumber') return reply({ result: q(st.block) });
    if (method === 'eth_getLogs') {
      const f = params[0];
      const [from, to] = [BigInt(f.fromBlock), f.toBlock === 'latest' ? st.block : BigInt(f.toBlock)];
      if (to - from >= LOG_RANGE) return error('ranges over 100 blocks are not supported', 35);
      const found = burnLogs.filter(({ block, log }) => block >= from && block <= to && log.address === f.address.toLowerCase() && f.topics.every((t, i) => t === null || t === log.topics[i]));
      return reply({ result: found.map((x) => x.log) });
    }
    if (method === 'eth_getTransactionReceipt') {
      const logs = burnLogs.filter((x) => x.log.transactionHash === params[0]).map((x) => x.log);
      return reply({ result: receipts.has(params[0]) ? { transactionHash: params[0], status: receipts.get(params[0]), logs } : null });
    }
    if (method === 'eth_sendRawTransaction') return submit(host, params[0]);
    if (method === 'eth_estimateGas') return st.estimateReverts || (decodeBurn(params[0].data) && st.usdc6 < 1_000_000n) ? error('execution reverted: ERC20: transfer amount exceeds balance', 3) : reply({ result: q(st.gas) });
    if (method === 'eth_call') {
      const data = params[0].data;
      const who = data.slice(34, 74).toLowerCase() === wallet.slice(2).toLowerCase();
      if (params[0].to !== BASE_SEPOLIA_USDC) return error('execution reverted', 3);
      const v = data.startsWith(selectorOf('balanceOf(address)')) ? st.usdc6 : data.startsWith(selectorOf('allowance(address,address)')) ? st.allowance6 : null;
      if (v === null) return error('execution reverted', 3);
      return reply({ result: `0x${(who ? v : 0n).toString(16).padStart(64, '0')}` });
    }
    return error('the method does not exist', -32_601);
  }
  /** What TokenMessengerV2 logs for a burn: the hook is in the data, as in the calldata; the other fields are not read. */
  function logBurn(hash, sender, calldata) {
    const topics = [BURN_TOPIC, ...[BASE_SEPOLIA_USDC, sender, '0x3e8'].map((x) => `0x${x.slice(2).toLowerCase().padStart(64, '0')}`)];
    burnLogs.push({ block: st.block, log: { address: TOKEN_MESSENGER_V2.toLowerCase(), transactionHash: hash, topics, data: `0x${calldata.slice(10)}` } });
  }
  const byUrl = new Map(urls.map((u) => [u, new URL(u).host]));
  /** Mines one block: every transaction whose turn it is (consecutive nonces). */
  function mine() {
    let n = 0;
    st.block++;
    for (let tx = pool.get(st.nonce); tx; tx = pool.get(st.nonce)) {
      pool.delete(st.nonce);
      st.nonce++;
      n++;
      st.ethWei -= st.gas * (st.baseFee + tx.maxPriorityFeePerGas);
      const b = decodeBurn(tx.data);
      const ok = !b || (!st.revertBurns && tx.to === TOKEN_MESSENGER_V2 && st.usdc6 >= b.amount6 && st.allowance6 >= b.amount6);
      receipts.set(tx.hash, ok ? '0x1' : '0x0');
      if (ok && b) {
        st.usdc6 -= b.amount6;
        st.allowance6 -= b.amount6;
        burns.push({ recipient: b.recipient, hash: tx.hash, nonce: tx.nonce, amount6: b.amount6 });
        logBurn(tx.hash, wallet, tx.data);
      } else if (ok && tx.data.startsWith(selectorOf('approve(address,uint256)'))) st.allowance6 = BigInt(`0x${tx.data.slice(74)}`);
    }
    return n;
  }
  return {
    st,
    pool,
    receipts,
    burns,
    delivered,
    calls,
    mine,
    hosts: [...byUrl.values()],
    handles: (url) => byUrl.has(String(url)),
    on: (host, fn) => (fn ? hooks.set(host, fn) : hooks.delete(host)),
    everywhere: (fn) => {
      for (const host of byUrl.values()) if (fn) hooks.set(host, fn);
      else hooks.delete(host);
    },
    /** Someone else with the same key: a transaction of another kind takes the next nonce and is mined. */
    otherTx() {
      st.nonce++;
    },
    /** Somebody else's transaction `hash`, mined: a burn by `sender` for each of `calldata`. */
    theirs(hash, sender, ...calldata) {
      receipts.set(hash, '0x1');
      for (const data of calldata) logBurn(hash, sender, data);
    },
    reply,
    error,
    count: (method) => calls.filter((c) => c.method === method).length,
    async fetchImpl(url, init) {
      const host = byUrl.get(String(url));
      if (!host) throw new TypeError(`fakeBase: unexpected URL ${url}`);
      const { method, params } = JSON.parse(init.body);
      calls.push({ host, method, params });
      const deliver = () => answer(host, method, params);
      const special = await hooks.get(host)?.({ host, method, params, deliver });
      return special ?? deliver();
    },
  };
}
/** What a hook throws for a connection that broke. */
export const dropped = () => new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });

/** Circle's message for a burn by `sender` (an EVM address) for `recipient`, routed through `forwarderHex`. */
export function burnMessage({ recipient, sender, forwarderHex, amount6 = 1_000_000n, feeExecuted6 = 130n, sourceDomain = 6, nonce = '3c'.repeat(32) }) {
  const m = buildMessage({ nonce, recipient, amount6, sourceDomain });
  m.set(Buffer.from(forwarderHex, 'hex'), DESTINATION_CALLER_OFF);
  m.set(Buffer.from(forwarderHex, 'hex'), MINT_RECIPIENT_OFF);
  m.set(Buffer.from(sender.slice(2).padStart(64, '0'), 'hex'), MESSAGE_SENDER_OFF);
  m.set(Buffer.from(feeExecuted6.toString(16).padStart(64, '0'), 'hex'), HEADER_LEN + 164);
  return m;
}

/**
 * Circle's sandbox attestation API: GET /v2/messages/6?transactionHash=0x... as it answers (`domains`: other source
 * domains it knows; a burn's hash is looked up whatever its domain). POST /v2/reattest/<nonce> only with `onReattest(nonce)`.
 */
export function fakeIris({ url = 'https://iris-api-sandbox.circle.com', domains = [6], onReattest = null } = {}) {
  const messages = new Map(); // hash -> the answer's message
  const calls = [];
  let hook = null;
  const reply = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  return {
    calls,
    handles: (u) => String(u).startsWith(url),
    attest: (hash, message, attestation = `0x${'ab'.repeat(130)}`) => messages.set(hash, { status: 'complete', message: `0x${hex(message)}`, attestation, eventNonce: '0x01', cctpVersion: 2 }),
    pending: (hash) => messages.set(hash, { status: 'pending_confirmations', message: '0x', attestation: 'PENDING' }),
    on: (fn) => (hook = fn),
    reply,
    async fetchImpl(u, init) {
      const x = new URL(u);
      const again = /^\/v2\/reattest\/(.+)$/.exec(x.pathname);
      if (again && onReattest && init?.method === 'POST') {
        onReattest(again[1]);
        return reply(200, { message: 'Re-attestation successfully requested', nonce: again[1] });
      }
      const hash = x.searchParams.get('transactionHash');
      calls.push(hash);
      if (init?.method && init.method !== 'GET') throw new Error('fakeIris: a read only');
      const special = await hook?.(hash);
      if (special) return special;
      if (!domains.some((d) => x.pathname === `/v2/messages/${d}`)) return Number(x.pathname.split('/').at(-1)) <= 33 ? reply(404, { error: 'not found' }) : reply(400, { error: 'Invalid source domain id' }); // as the sandbox answered in December 2026: 0 to 33 with 404, from 40 on with 400
      const m = messages.get(hash);
      return m ? reply(200, { messages: [m] }) : reply(404, { error: 'Message not found for provided parameters' });
    },
  };
}
