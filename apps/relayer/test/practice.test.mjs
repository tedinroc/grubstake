// The practice wallet (apps/relayer/practice.mjs): its encoders against cast's output, its JSON-RPC client, and its
// burns on a fake chain (fake-base.mjs) whose nodes lose answers, lag, refuse and never mine. No network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { getPublicKey } from '@noble/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { EXPIRATION_OFF, MessageError, buildForwarderHook, hex } from '../../../packages/sdk/src/message.mjs';
import {
  BASE_SEPOLIA_CHAIN_ID,
  BASE_SEPOLIA_USDC,
  BROADCAST_MS,
  BURN_SIGNATURE,
  BURN_TTL_MS,
  FALLBACK_TIP_WEI,
  FAST_FINALITY,
  GAS_CAP,
  IRIS_FAST_MS,
  IRIS_KEPT,
  LOOK_BACK_MS,
  MAX_MAX_FEE_WEI,
  MIN_MAX_FEE_WEI,
  PRACTICE_AMOUNT6,
  PRACTICE_MAX_FEE6,
  PRACTICE_RPCS,
  TOKEN_MESSENGER_V2,
  addressWord,
  burnCalldata,
  checksumAddress,
  circleLookup,
  encodeCall,
  evmKey,
  hexBytes,
  makeEvmAccount,
  makeEvmRpc,
  makePractice,
  practiceKeyFrom,
  practiceRpcsFrom,
  rlpEncode,
} from '../practice.mjs';
import { UpstreamBudget, IRIS_BUDGET } from '../upstream.mjs';
import { burnMessage, decodeBurn, decodeTx, dropped, fakeBase, fakeIris } from './fake-base.mjs';

const ROOT = new URL('../../../', import.meta.url);
const CAST = JSON.parse(readFileSync(new URL('./fixtures/practice-cast.json', import.meta.url), 'utf8'));
const FWD_HEX = hex(StrKey.decodeContract(JSON.parse(readFileSync(new URL('deployments/testnet.json', ROOT), 'utf8')).landing.forwarder));
const G = (n) => Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n)).publicKey();
const [A, B, C, D, E] = [31, 32, 33, 34, 35].map(G);
/** The test wallet's key: a test value, on no network. */
const SECRET = `0x${'5e'.repeat(32)}`;
const KEY = evmKey(SECRET);
const WALLET = KEY.address;
const SIGNER = hex(getPublicKey(hexBytes(SECRET)));
const [H1, H2, H3] = PRACTICE_RPCS.map((u) => new URL(u).host);

// ---------------------------------------------------------------- harness

const benches = [];
/**
 * A practice wallet on a fake chain and a fake Circle. Time moves only when something sleeps; with `auto` (the default)
 * every sleep also mines a block. `said` keeps every answer and error, `logs` every line, for the secret check below.
 */
function bench({ auto = true, base: baseOpts, iris: irisOpts, budget = {}, ...opts } = {}) {
  const clock = { t: 1_800_000_000_000 };
  const base = fakeBase({ wallet: WALLET, ...baseOpts });
  const iris = fakeIris(irisOpts);
  const logs = [];
  const said = [];
  const b = { clock, base, iris, logs, said, auto };
  const now = () => clock.t;
  const sleep = async (ms) => {
    clock.t += ms;
    if (b.auto) base.mine();
    await new Promise((r) => setImmediate(r));
  };
  const fetchImpl = (u, i) => (iris.handles(u) ? iris : base).fetchImpl(u, i);
  b.make = (more = {}) =>
    makePractice({
      key: KEY,
      network: 'testnet',
      forwarderHex: FWD_HEX,
      irisBudget: new UpstreamBudget({ name: 'iris', label: "Circle's attestation API", ...IRIS_BUDGET, pace: false, now, ...budget }),
      fetchImpl,
      now,
      sleep,
      log: (m) => logs.push(m),
      ...opts,
      ...more,
    });
  b.practice = b.make();
  const keep = (p) =>
    p.then(
      (v) => {
        said.push(JSON.stringify(v));
        return v;
      },
      (e) => {
        said.push(`${e.code} ${e.message} ${JSON.stringify(e.extra ?? {})} ${e.stack}`);
        throw e;
      },
    );
  b.burn = (g, o) => keep(b.practice.burn(g, o));
  b.visitor = () => ({ cls: 'visitor', group: '203.0.113.9', count: () => {} });
  b.status = (h, p = b.practice) => keep(p.status(h, b.visitor));
  b.attest = (g, h, more = {}) => iris.attest(h, burnMessage({ recipient: g, sender: WALLET, forwarderHex: FWD_HEX, ...more }));
  benches.push(b);
  return b;
}
const refused = (p, status, code) => assert.rejects(p, (e) => e.status === status && e.code === code && (status === 409 || /nothing was burned/.test(e.message)), `${status} ${code}`);

after(() => {
  const secret = SECRET.slice(2);
  for (const b of benches) {
    for (const line of [...b.logs, ...b.said, JSON.stringify(b.practice.health()), JSON.stringify(b.practice.view({ perHour: 2 }))]) assert.ok(!line.toLowerCase().includes(secret), `the key was printed: ${line.slice(0, 80)}`);
    // whatever the nodes did, no recipient was sent two burns by one process, and none was sent for free
    const per = new Map();
    for (const x of b.base.burns) per.set(x.recipient, (per.get(x.recipient) ?? 0) + 1);
    for (const [g, n] of per) assert.ok(n <= (b.twice ?? 1), `${n} burns for ${g.slice(0, 6)}`);
  }
});

// ---------------------------------------------------------------- encoders

test("the encoders give what cast gives: addresses, keccak, selectors, calldata and signed type 2 transactions", () => {
  for (const { key, address } of CAST.keys) assert.equal(evmKey(key).address, address);
  for (const { text, hash } of CAST.keccak) assert.equal(`0x${hex(keccak_256(new TextEncoder().encode(text)))}`, hash);
  for (const [signature, four] of Object.entries(CAST.selectors)) assert.equal(encodeCall(signature, []), four);
  assert.equal(CAST.selectors[BURN_SIGNATURE], '0x779b432d'); // the selector of the burns on chain
  for (const c of CAST.calldata) {
    assert.equal(burnCalldata({ recipient: c.recipient, forwarderHex: c.forwarderHex, amount6: BigInt(c.amount6), maxFee6: BigInt(c.maxFee6), finality: c.finality }), c.data);
  }
  for (const c of CAST.calls) assert.equal(encodeCall(c.signature, c.args.map((a) => (a.startsWith('0x') ? a : BigInt(a)))), c.data);
  assert.ok(CAST.transactions.length >= 15);
  for (const t of CAST.transactions) {
    const tx = { chainId: BASE_SEPOLIA_CHAIN_ID, nonce: BigInt(t.nonce), gasLimit: BigInt(t.gasLimit), maxFeePerGas: BigInt(t.maxFeePerGas), maxPriorityFeePerGas: BigInt(t.maxPriorityFeePerGas), to: t.to, value: 0n, data: t.data };
    assert.deepEqual(evmKey(t.key).sign(tx), { raw: t.raw, hash: t.hash }, `nonce ${t.nonce}`);
  }
});

test('rlpEncode: the lengths where its form changes', () => {
  const r = (x) => hex(rlpEncode(x));
  assert.equal(r(new TextEncoder().encode('dog')), '83646f67');
  assert.equal(r([]), 'c0');
  assert.equal(r([new TextEncoder().encode('cat'), new TextEncoder().encode('dog')]), 'c88363617483646f67');
  assert.deepEqual([r(0n), r(15n), r(127n), r(128n), r(1024n)], ['80', '0f', '7f', '8180', '820400']);
  assert.equal(r(new Uint8Array(1)), '00');
  assert.equal(r(new Uint8Array(55)), `b7${'00'.repeat(55)}`);
  assert.equal(r(new Uint8Array(56)), `b838${'00'.repeat(56)}`);
  assert.equal(r(new Uint8Array(256)).slice(0, 6), 'b90100');
  assert.equal(r([new Uint8Array(54)]), `f7b6${'00'.repeat(54)}`);
  assert.equal(r([new Uint8Array(55)]), `f838b7${'00'.repeat(55)}`);
  assert.throws(() => rlpEncode(-1n), RangeError);
});

test('burnCalldata: the constants of scripts/burn.sh; a contract, a muxed or a broken address is refused', () => {
  const sh = readFileSync(new URL('scripts/burn.sh', ROOT), 'utf8');
  assert.ok(sh.includes(`USDC=${BASE_SEPOLIA_USDC}\n`) && sh.includes(`TOKEN_MESSENGER_V2=${TOKEN_MESSENGER_V2}\n`) && sh.includes(`FORWARDER=0x${FWD_HEX}\n`) && sh.includes(`FAST_FINALITY=${FAST_FINALITY}\n`));
  assert.deepEqual([PRACTICE_AMOUNT6, PRACTICE_MAX_FEE6], [1_000_000n, 1_000n]);
  assert.deepEqual(decodeBurn(burnCalldata({ recipient: A, forwarderHex: FWD_HEX })), {
    amount6: 1_000_000n,
    domain: 27,
    mintRecipient: FWD_HEX,
    token: BASE_SEPOLIA_USDC,
    destinationCaller: FWD_HEX,
    maxFee6: 1_000n,
    finality: 1_000,
    recipient: A,
  });
  const contract = StrKey.encodeContract(Buffer.alloc(32, 3));
  assert.throws(() => burnCalldata({ recipient: contract, forwarderHex: FWD_HEX }), (e) => e instanceof MessageError && e.code === 'ContractRecipient');
  for (const recipient of [`${A.slice(0, 55)}A`, A.slice(1), '', undefined, `M${A.slice(1)}`]) assert.throws(() => burnCalldata({ recipient, forwarderHex: FWD_HEX }), MessageError);
  for (const forwarderHex of ['', undefined, '00'.repeat(32), FWD_HEX.slice(2)]) assert.throws(() => burnCalldata({ recipient: A, forwarderHex }), TypeError);
  assert.equal(addressWord(WALLET), `${'0'.repeat(24)}${WALLET.slice(2).toLowerCase()}`);
  assert.throws(() => checksumAddress('0x1234'), TypeError);
});

// ---------------------------------------------------------------- the key and the settings

test('practiceKeyFrom: a key or a file, never both; dropped from the environment; no error, print or JSON holds it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'practice-'));
  try {
    const at = (name, text) => {
      writeFileSync(join(dir, name), text, { mode: 0o600 });
      return name;
    };
    const root = (p) => join(dir, p);
    // absent or empty: the feature is off
    for (const env of [{}, { PRACTICE_EVM_SECRET: '' }, { PRACTICE_EVM_SECRET: ' ', PRACTICE_EVM_SECRET_FILE: '' }]) assert.equal(practiceKeyFrom(env, root), null);
    for (const text of [SECRET, SECRET.slice(2), `${SECRET}\n`]) {
      const env = { PRACTICE_EVM_SECRET: text, OTHER: '1' };
      const key = practiceKeyFrom(env, root);
      assert.equal(key.address, WALLET);
      assert.deepEqual(env, { OTHER: '1' });
      for (const shown of [inspect(key, { depth: 9, showHidden: true }), JSON.stringify(key), String(key.sign)]) assert.ok(!shown.toLowerCase().includes('5e5e5e'), shown);
    }
    assert.equal(practiceKeyFrom({ PRACTICE_EVM_SECRET_FILE: at('ok', `${SECRET}\n`) }, root).address, WALLET);
    const bad = [
      { PRACTICE_EVM_SECRET: `${SECRET}5e` },
      { PRACTICE_EVM_SECRET: `${SECRET.slice(0, 60)}` },
      { PRACTICE_EVM_SECRET: '0x5e5e5e-not-hex' },
      { PRACTICE_EVM_SECRET: `0x${'00'.repeat(32)}` },
      { PRACTICE_EVM_SECRET: `0x${'ff'.repeat(32)}` }, // past the curve's order
      { PRACTICE_EVM_SECRET: SECRET, PRACTICE_EVM_SECRET_FILE: 'ok' },
      { PRACTICE_EVM_SECRET_FILE: at('short', '0x5e5e5e') },
      { PRACTICE_EVM_SECRET_FILE: 'missing' },
      { PRACTICE_EVM_SECRET_FILE: SECRET }, // the key in the file's variable: not echoed as a path either
    ];
    for (const env of bad) {
      assert.throws(
        () => practiceKeyFrom(env, root),
        (e) => /PRACTICE_EVM_SECRET/.test(e.message) && !/5e5e5e|ffffff|000000/.test(`${e.message} ${e.stack} ${inspect(e)}`),
      );
      assert.equal('PRACTICE_EVM_SECRET' in env, false);
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('practiceRpcsFrom: the public nodes unless PRACTICE_EVM_RPC lists others; a bad entry is named by its place only', () => {
  assert.deepEqual(practiceRpcsFrom({}), ['https://sepolia.base.org', 'https://base-sepolia-rpc.publicnode.com', 'https://base-sepolia.drpc.org']);
  assert.deepEqual(practiceRpcsFrom({ PRACTICE_EVM_RPC: ' https://a.example/v2/key , http://127.0.0.1:8545,' }), ['https://a.example/v2/key', 'http://127.0.0.1:8545']);
  for (const v of ['https://a.example,ftp://secret-host/x', 'https://a.example,secret-host']) assert.throws(() => practiceRpcsFrom({ PRACTICE_EVM_RPC: v }), (e) => /entry 2 is not/.test(e.message) && !e.message.includes('secret'));
});

test('testnet only, and never without what it needs', () => {
  const ok = { key: KEY, network: 'testnet', forwarderHex: FWD_HEX, irisBudget: {} };
  for (const network of ['public', 'mainnet', undefined]) assert.throws(() => makePractice({ ...ok, network }), /testnet only/);
  assert.throws(() => makePractice({ ...ok, key: null }), TypeError);
  assert.throws(() => makePractice({ ...ok, irisBudget: null }), TypeError);
  assert.throws(() => makePractice({ ...ok, forwarderHex: undefined }), TypeError);
});

// ---------------------------------------------------------------- the JSON-RPC client

test('makeEvmRpc: the next node on a broken connection, 429, 5xx or an error of the node; the ones that failed go last; the chain id once each', async () => {
  const base = fakeBase({ wallet: WALLET });
  let t = 0;
  const rpc = makeEvmRpc({ fetchImpl: base.fetchImpl, now: () => t });
  const asked = () => base.calls.splice(0).map((c) => `${c.host.split('.')[0]} ${c.method.slice(4)}`);
  assert.equal(await rpc.ask('eth_getBalance', [WALLET, 'latest']), '0x16345785d8a0000');
  assert.deepEqual(asked(), ['sepolia chainId', 'sepolia getBalance']);
  await rpc.ask('eth_getBalance', [WALLET, 'latest']);
  assert.deepEqual(asked(), ['sepolia getBalance']); // the chain id is asked once
  const ways = [
    () => {
      throw dropped();
    },
    () => new Response('slow down', { status: 429 }),
    () => new Response('<html>', { status: 503 }),
    () => new Response('<html>not json', { status: 200 }),
    () => base.reply({ result: 'not a number' }),
  ];
  for (const way of ways) {
    t += 60_000;
    base.on(H1, ({ method }) => (method === 'eth_getBalance' ? way() : undefined));
    assert.equal(await rpc.ask('eth_getBalance', [WALLET, 'latest'], BigInt), 10n ** 17n);
    assert.deepEqual(asked().filter((x) => !x.endsWith('chainId')), ['sepolia getBalance', 'base-sepolia-rpc getBalance']);
    // for 30 s the node that failed is asked after the others
    await rpc.ask('eth_getBalance', [WALLET, 'latest'], BigInt);
    assert.deepEqual(asked(), ['base-sepolia-rpc getBalance']);
  }
  // an error of the node's own (a free plan's timeout) is not an answer; a revert is
  t += 60_000;
  base.on(H1, ({ method }) => (method === 'eth_getBlockByNumber' ? base.error('Request timeout on the free plan', 30) : undefined));
  assert.equal((await rpc.ask('eth_getBlockByNumber', ['latest', false])).number, '0x1');
  base.st.estimateReverts = true;
  asked();
  await assert.rejects(rpc.ask('eth_estimateGas', [{ data: '0x' }]), (e) => e.revert === true && e.kind === 'rpc');
  assert.equal(asked().length, 1);
  // none answers
  base.everywhere(() => {
    throw dropped();
  });
  await assert.rejects(rpc.ask('eth_getBalance', [WALLET, 'latest']), (e) => e.kind === 'none' && /no Base Sepolia node answered eth_getBalance/.test(e.message));
  await assert.rejects(rpc.firstOf('eth_getTransactionReceipt', ['0x']), (e) => e.kind === 'none');
  assert.deepEqual(await rpc.all('eth_getBalance', [WALLET, 'latest']), []);
});

test('makeEvmRpc: a node of another chain is never used; a silent one is left after its timeout; its URL is in no message', async () => {
  const urls = ['https://node.example/v2/ACCESSKEY-0123456789abcdef', PRACTICE_RPCS[1]];
  const base = fakeBase({ wallet: WALLET, urls });
  const logs = [];
  base.on('node.example', ({ method }) => (method === 'eth_chainId' ? base.reply({ result: '0x2105' }) : undefined)); // Base mainnet
  const rpc = makeEvmRpc({ urls, fetchImpl: base.fetchImpl, log: (m) => logs.push(m) });
  for (let i = 0; i < 3; i++) await rpc.ask('eth_getBalance', [WALLET, 'latest']);
  assert.deepEqual(base.calls.filter((c) => c.host === 'node.example').map((c) => c.method), ['eth_chainId']);
  assert.deepEqual(logs, ['practice: node.example is a node of chain 8453, not 84532: not used']);
  // a node that never answers: given up after the timeout, for a send too (which it may have taken: maybe)
  const silent = async (u, init) => (String(u) === urls[0] ? new Promise((_, no) => init.signal.addEventListener('abort', () => no(init.signal.reason))) : base.fetchImpl(u, init));
  const slow = makeEvmRpc({ urls, fetchImpl: silent, timeoutMs: 15 });
  const awake = setInterval(() => {}, 1_000); // the timeout's own timer does not keep the process alive (a socket would)
  assert.equal(await slow.ask('eth_getBalance', [WALLET, 'latest'], BigInt), 10n ** 17n);
  clearInterval(awake);
  // whatever a node says, no key of its URL is repeated
  base.everywhere(({ method }) => (method === 'eth_chainId' ? undefined : base.error('unauthorized: https://node.example/v2/ACCESSKEY-0123456789abcdef is over its plan, token ACCESSKEY-0123456789abcdef')));
  base.on('node.example', () => base.error('bad token ACCESSKEY-0123456789abcdef'));
  await assert.rejects(makeEvmRpc({ urls, fetchImpl: base.fetchImpl }).ask('eth_getBalance', []), (e) => !/ACCESSKEY/.test(e.message));
});

// ---------------------------------------------------------------- burns

test('a burn: one signed transaction of 1 USDC for that address, answered when a node has it, then mined; asked again, the same one', async () => {
  const b = bench({ auto: false });
  const out = await b.burn(A);
  assert.deepEqual(Object.keys(out), ['burnTx', 'amount6', 'wallet', 'explorer']);
  assert.deepEqual([out.amount6, out.wallet, out.explorer], ['1000000', WALLET, `https://sepolia.basescan.org/tx/${out.burnTx}`]);
  assert.match(out.burnTx, /^0x[0-9a-f]{64}$/);
  assert.equal(b.base.burns.length, 0); // answered before it is mined
  const tx = decodeTx(b.base.delivered[0].raw);
  assert.equal(tx.hash, out.burnTx);
  assert.equal(tx.signer, SIGNER);
  assert.deepEqual([tx.chainId, tx.nonce, tx.to, tx.value, tx.gasLimit, tx.maxFeePerGas, tx.maxPriorityFeePerGas], [84_532n, 5n, TOKEN_MESSENGER_V2, 0n, 154_134n, MIN_MAX_FEE_WEI, 1_000_000n]);
  assert.equal(decodeBurn(tx.data).recipient, A);
  assert.deepEqual(await b.status(out.burnTx), { status: 'burning', burnTx: out.burnTx });
  assert.deepEqual(await b.practice.joined(A), out);
  assert.deepEqual(await b.burn(A, { before: () => assert.fail('nothing is read for a burn that exists') }), out);
  b.base.mine();
  await b.practice.idle();
  assert.deepEqual(b.base.burns, [{ recipient: A, hash: out.burnTx, nonce: 5n, amount6: 1_000_000n }]);
  assert.deepEqual(await b.status(out.burnTx), { status: 'attesting', burnTx: out.burnTx });
  assert.deepEqual(await b.burn(A), out);
  // Circle signs it
  b.clock.t += 5_000;
  b.attest(A, out.burnTx);
  const done = await b.status(out.burnTx);
  assert.equal(done.status, 'complete');
  assert.equal(done.message, hex(burnMessage({ recipient: A, sender: WALLET, forwarderHex: FWD_HEX })));
  assert.match(done.attestation, /^(ab)+$/);
  assert.equal(new Set(b.base.delivered.map((d) => d.raw)).size, 1);
});

test('a lost answer: the burn is taken but its answer is not heard, on one node or on all; one burn, the same bytes', async () => {
  // the first node takes it and the connection breaks: the next one has it already
  let b = bench();
  b.base.on(H1, async ({ method, deliver }) => {
    if (method !== 'eth_sendRawTransaction') return undefined;
    deliver();
    throw dropped();
  });
  let out = await b.burn(A);
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => x.hash), [out.burnTx]);
  assert.ok(b.base.delivered.length >= 2);
  // every answer lost for two rounds, then "already known"
  b = bench({ auto: false });
  let rounds = 0;
  b.base.everywhere(async ({ host, method, deliver }) => {
    if (method !== 'eth_sendRawTransaction' || rounds >= 2) return undefined;
    if (host === H1) deliver();
    if (host === H3) rounds++;
    throw dropped();
  });
  out = await b.burn(A);
  assert.equal(b.base.pool.size, 1);
  b.base.mine();
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => x.hash), [out.burnTx]);
  // lost, and mined before anyone is asked again: "nonce too low" is its own, its receipt says
  b = bench();
  let lost = 0;
  b.base.everywhere(async ({ host, method, deliver }) => {
    if (method !== 'eth_sendRawTransaction' || lost >= 3) return undefined;
    lost++;
    if (host === H1) deliver();
    throw dropped();
  });
  out = await b.burn(A);
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => x.hash), [out.burnTx]);
  assert.equal((await b.status(out.burnTx)).status, 'attesting');
  assert.equal(new Set(b.base.delivered.map((d) => d.hash)).size, 1);
});

test('429 and 5xx from every node for a while: the same bytes again until one takes them', async () => {
  const b = bench();
  let n = 0;
  b.base.everywhere(({ method }) => (method === 'eth_sendRawTransaction' && n++ < 12 ? new Response('', { status: n % 2 ? 429 : 502 }) : undefined));
  const out = await b.burn(A);
  assert.ok(n >= 12);
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => x.hash), [out.burnTx]);
  assert.equal(new Set(b.base.delivered.map((d) => d.raw)).size, 1);
});

test('after the broadcast the identical bytes go out again until there is a receipt, at most a minute, to other nodes too', async () => {
  const b = bench({ auto: false });
  const out = await b.burn(A);
  // the pool loses it (a node restarted): only our copies bring it back
  b.base.pool.clear();
  b.base.on(H1, ({ method }) => (method === 'eth_sendRawTransaction' ? new Response('', { status: 429 }) : undefined));
  await b.practice.idle(); // the watch ends after a minute, nothing mined
  assert.equal(b.base.pool.size, 1);
  const raws = b.base.delivered.map((d) => d.raw);
  assert.equal(new Set(raws).size, 1);
  assert.ok(raws.length > 20 && raws.length < 40, `${raws.length} sends`);
  assert.ok(new Set(b.base.delivered.map((d) => d.host)).size >= 2);
  assert.equal((await b.status(out.burnTx)).status, 'burning');
});

test('a nonce that was used already ("nonce too low", nobody can have the burn): signed again with the next one, one burn', async () => {
  const b = bench();
  // the first node is behind: it does not know of a transaction made elsewhere with this key
  b.base.otherTx();
  b.base.everywhere(({ method }) => (method === 'eth_getTransactionCount' && b.base.count('eth_sendRawTransaction') === 0 ? b.base.reply({ result: '0x5' }) : undefined));
  const out = await b.burn(A);
  await b.practice.idle();
  assert.deepEqual(b.base.burns, [{ recipient: A, hash: out.burnTx, nonce: 6n, amount6: 1_000_000n }]);
  const hashes = [...new Set(b.base.delivered.map((d) => d.hash))];
  assert.equal(hashes.length, 2);
  assert.equal((await b.status(hashes[0])).status, 'failed');
});

test('a burn that may be out while its nonce went to another transaction: not signed again until that is certain', async () => {
  const b = bench();
  // the first answer is lost (nothing was taken), then the nonce goes to a transaction made elsewhere
  let first = true;
  b.base.everywhere(({ host, method }) => {
    if (method !== 'eth_sendRawTransaction' || !first) return undefined;
    if (host === H3) {
      first = false;
      b.base.otherTx();
    }
    throw dropped();
  });
  const t0 = b.clock.t;
  const out = await b.burn(A);
  await b.practice.idle();
  assert.ok(b.clock.t - t0 >= 10_000, 'believed only after 10 s of looks');
  assert.deepEqual(b.base.burns, [{ recipient: A, hash: out.burnTx, nonce: 6n, amount6: 1_000_000n }]);
});

test('a node whose receipts are behind its nonces: the burn is not taken for lost', async () => {
  const b = bench();
  let hidden = 2;
  b.base.everywhere(({ host, method }) => {
    if (method === 'eth_getTransactionReceipt' && hidden > 0) {
      if (host === H3) hidden--;
      return b.base.reply({ result: null });
    }
    return undefined;
  });
  const out = await b.burn(A);
  await b.practice.idle();
  assert.equal((await b.status(out.burnTx)).status, 'attesting');
  assert.equal(b.base.burns.length, 1);
  assert.equal(new Set(b.base.delivered.map((d) => d.hash)).size, 1);
});

test('a mined burn is not taken for lost on the word of nodes that cannot show its receipt', async () => {
  // the first node has the block but answers 429 to receipts; the other two are behind it for 20 s
  let b = bench({ auto: false });
  const { burnTx } = await b.burn(A);
  b.base.mine();
  const until = b.clock.t + 20_000;
  b.base.everywhere(({ host, method }) => {
    if (host === H1) return method === 'eth_getTransactionReceipt' ? new Response('', { status: 429 }) : undefined;
    if (b.clock.t >= until) return undefined;
    if (method === 'eth_getTransactionCount') return b.base.reply({ result: '0x5' });
    return method === 'eth_getTransactionReceipt' ? b.base.reply({ result: null }) : undefined;
  });
  while (b.clock.t < until) {
    assert.equal((await b.status(burnTx)).status, 'burning');
    b.clock.t += 2_000;
    await new Promise((r) => setImmediate(r));
  }
  await b.practice.idle();
  assert.equal((await b.burn(A)).burnTx, burnTx);
  await b.practice.idle();
  assert.equal(b.base.burns.length, 1);
  // one node says that its nonce is used while it still waits to be mined
  b = bench({ auto: false });
  const waiting = await b.burn(A);
  b.base.on(H2, ({ method }) => (method === 'eth_getTransactionCount' ? b.base.reply({ result: '0x6' }) : undefined));
  await b.practice.idle(); // a minute of looks
  assert.equal((await b.status(waiting.burnTx)).status, 'burning');
  b.base.mine();
  assert.equal((await b.burn(A)).burnTx, waiting.burnTx);
  await b.practice.idle();
  assert.equal(b.base.burns.length, 1);
});

test('a burn taken for lost that was mined after all: found before another is signed, and by who still asks for it', async () => {
  for (const seenBy of ['a node', 'Circle']) {
    const b = bench({ auto: false });
    const { burnTx } = await b.burn(A);
    b.base.mine();
    // every node counts it and none has its receipt, for longer than such a gap lasts
    b.base.everywhere(({ method }) => (method === 'eth_getTransactionReceipt' ? b.base.reply({ result: null }) : undefined));
    await b.practice.idle();
    assert.equal((await b.status(burnTx)).status, 'failed');
    if (seenBy === 'a node') b.base.everywhere(null);
    else b.attest(A, burnTx);
    b.clock.t += 10_000;
    if (seenBy === 'a node') assert.equal((await b.status(burnTx)).status, 'attesting');
    assert.equal((await b.burn(A)).burnTx, burnTx);
    await b.practice.idle();
    assert.equal(b.base.burns.length, 1);
  }
});

test("a malformed receipt is that node's failure: the others are asked, and burns go on", async () => {
  const b = bench({ auto: false });
  const receipts = (result) => b.base.on(H1, ({ method }) => (method === 'eth_getTransactionReceipt' ? b.base.reply({ result }) : undefined));
  // another transaction's receipt says nothing about this one
  receipts({ transactionHash: `0x${'77'.repeat(32)}`, status: '0x1' });
  const { burnTx } = await b.burn(A);
  await b.practice.idle();
  assert.equal((await b.status(burnTx)).status, 'burning');
  // mined, and this node leaves the status out
  receipts({ transactionHash: burnTx });
  b.base.mine();
  b.auto = true;
  await b.burn(B);
  await b.practice.idle();
  assert.equal((await b.status(burnTx)).status, 'attesting');
  assert.deepEqual(b.base.burns.map((x) => x.recipient), [A, B]);
});

test('taken by a node, then its nonce went elsewhere (another process with this key): failed, and a new request burns anew', async () => {
  const b = bench({ auto: false });
  const lost = await b.burn(A);
  b.base.pool.clear();
  b.base.otherTx();
  await b.practice.idle();
  assert.deepEqual(await b.status(lost.burnTx), { status: 'failed', burnTx: lost.burnTx });
  assert.equal(b.practice.joined(A), null);
  assert.equal(b.practice.health().lastError, 'NonceTaken');
  b.auto = true;
  const again = await b.burn(A);
  assert.notEqual(again.burnTx, lost.burnTx);
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => x.hash), [again.burnTx]);
  assert.equal(b.practice.health().lastError, null);
});

test('a burn that reverted: failed; asked again, a new one', async () => {
  const b = bench();
  b.base.st.revertBurns = true;
  const bad = await b.burn(A);
  await b.practice.idle();
  assert.deepEqual(await b.status(bad.burnTx), { status: 'failed', burnTx: bad.burnTx });
  assert.equal(b.practice.health().lastError, 'Reverted');
  assert.equal(b.practice.health().burnsLastHour, 0);
  assert.equal(b.practice.joined(A), null);
  b.base.st.revertBurns = false;
  const good = await b.burn(A);
  await b.practice.idle();
  assert.notEqual(good.burnTx, bad.burnTx);
  assert.deepEqual(b.base.burns.map((x) => x.hash), [good.burnTx]);
});

test('never mined: it stays burning, nothing is signed behind it, and it is still found when it is mined later', async () => {
  const b = bench({ auto: false });
  const out = await b.burn(A);
  await b.practice.idle();
  b.clock.t += BROADCAST_MS;
  for (let i = 0; i < 3; i++) {
    assert.equal((await b.status(out.burnTx)).status, 'burning');
    await b.practice.idle();
    b.clock.t += 5_000;
  }
  assert.deepEqual(await b.burn(A), out);
  const sent = b.base.delivered.length;
  await refused(b.burn(B), 503, 'Busy');
  assert.ok(b.base.delivered.length <= sent + 1); // the stuck one again at most
  // and the page is told so instead of being offered what would be refused
  const view = () => b.practice.view({ perHour: 2 });
  assert.deepEqual([view().available, view().reason, b.practice.health().available], [false, 'busy', false]);
  assert.ok(b.practice.health().unminedSec > 60);
  assert.equal(new Set(b.base.delivered.map((d) => d.hash)).size, 1);
  // mined at last: whoever asks for the settings finds it, and burns go on with the next nonce
  b.base.mine();
  b.clock.t += 10_000;
  view();
  await b.practice.idle();
  assert.deepEqual([view().available, view().reason, b.practice.health().unminedSec], [true, null, null]);
  assert.equal((await b.status(out.burnTx)).status, 'attesting');
  b.auto = true;
  await b.burn(B);
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => [x.recipient, x.nonce]), [[A, 5n], [B, 6n]]);
});

test('no node takes it and its nonce is unused: 502, nothing burned; asked again, the same bytes go out', async () => {
  const b = bench({ auto: false });
  b.base.everywhere(({ method }) => (method === 'eth_sendRawTransaction' ? new Response('', { status: 429 }) : undefined));
  const t0 = b.clock.t;
  await refused(b.burn(A), 502, 'Upstream');
  assert.ok(b.clock.t - t0 >= BROADCAST_MS - 2_000 && b.clock.t - t0 <= BROADCAST_MS + 4_000, `${b.clock.t - t0} ms`);
  assert.equal(b.practice.joined(A), null);
  assert.equal(b.practice.health().lastError, 'Upstream');
  assert.equal(b.practice.health().burnsToday, 0);
  const hash = b.logs.find((l) => /burning 1 USDC/.test(l)).match(/0x[0-9a-f]{64}/)[0];
  assert.equal((await b.status(hash)).status, 'failed');
  b.base.everywhere(null);
  b.auto = true;
  b.clock.t += 600_000;
  assert.equal((await b.burn(A)).burnTx, hash);
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => x.hash), [hash]);
});

test('a burn nobody took, then another address\'s burn in its nonce: the first is signed anew when asked again; one each', async () => {
  const b = bench();
  let down = true;
  b.base.everywhere(({ method }) => {
    if (method === 'eth_sendRawTransaction' && down) throw dropped(); // it may be out: nobody can tell
    return undefined;
  });
  await refused(b.burn(A), 502, 'Upstream');
  down = false;
  const second = await b.burn(B);
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => [x.recipient, x.nonce]), [[B, 5n]]);
  const first = await b.burn(A);
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => [x.recipient, x.hash]), [[B, second.burnTx], [A, first.burnTx]]);
  // and the other way: the "lost" burn was out after all, and its address gets that one
  const c = bench({ auto: false });
  down = true;
  c.base.everywhere(({ host, method, deliver }) => {
    if (method === 'eth_sendRawTransaction' && down) {
      if (host === H2) deliver();
      throw dropped();
    }
    if (method === 'eth_getTransactionCount' && down) return c.base.reply({ result: '0x5' }); // no node shows its pool
    return undefined;
  });
  await refused(c.burn(A), 502, 'Upstream');
  down = false;
  c.auto = true;
  const other = await c.burn(B);
  await c.practice.idle();
  assert.equal(c.base.burns.length, 2);
  const mine = await c.burn(A);
  await c.practice.idle();
  assert.deepEqual(new Set(c.base.burns.map((x) => `${x.recipient} ${x.hash}`)), new Set([`${A} ${mine.burnTx}`, `${B} ${other.burnTx}`]));
});

test('no node takes it and nobody can say whether its nonce is used: it stays pending, never called failed', async () => {
  const b = bench({ auto: false });
  let down = false;
  b.base.everywhere(({ host, method, deliver }) => {
    if (method === 'eth_sendRawTransaction') {
      down = true;
      if (host === H2) deliver();
      throw dropped();
    }
    if (down && method !== 'eth_chainId') throw dropped();
    return undefined;
  });
  const out = await b.burn(A);
  assert.equal((await b.status(out.burnTx)).status, 'burning');
  await b.practice.idle();
  assert.equal((await b.status(out.burnTx)).status, 'burning');
  assert.deepEqual(await b.burn(A), out);
  b.base.everywhere(null);
  b.base.mine();
  b.clock.t += 60_000;
  await b.status(out.burnTx);
  await b.practice.idle();
  assert.equal((await b.status(out.burnTx)).status, 'attesting');
  assert.equal(b.base.burns.length, 1);
});

test('no node answers at all: 502, nothing signed', async () => {
  const b = bench();
  b.base.everywhere(() => {
    throw dropped();
  });
  await refused(b.burn(A), 502, 'Upstream');
  assert.equal(b.base.delivered.length, 0);
  assert.ok(!b.logs.some((l) => /burning/.test(l)));
});

test('nonces: the next one while the last is unmined, whatever a lagging node says', async () => {
  const b = bench({ auto: false });
  b.base.everywhere(({ method }) => (method === 'eth_getTransactionCount' ? b.base.reply({ result: '0x5' }) : undefined));
  await b.burn(A);
  await b.burn(B);
  await b.burn(C);
  assert.deepEqual([...b.base.pool.keys()], [5n, 6n, 7n]);
  b.base.mine();
  await b.practice.idle();
  await b.burn(D); // the nodes still say 5
  assert.deepEqual([...b.base.pool.keys()], [8n]);
  b.base.mine();
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => x.recipient), [A, B, C, D]);
});

test('one node that counts too far leaves no gap; with one node only, the next visitor\'s burn fills it', async () => {
  let b = bench();
  let lies = 1;
  const far = ({ method }) => (method === 'eth_getTransactionCount' && lies-- > 0 ? b.base.reply({ result: '0x9' }) : undefined);
  b.base.on(H1, far);
  await b.burn(A);
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => x.nonce), [5n]);
  // the only node: believed, and the burn waits behind four nonces nobody holds
  b = bench({ base: { urls: PRACTICE_RPCS.slice(0, 1) }, rpcUrls: PRACTICE_RPCS.slice(0, 1) });
  lies = 1;
  b.base.on(H1, far);
  const out = await b.burn(A);
  await b.practice.idle();
  b.clock.t += BROADCAST_MS;
  assert.deepEqual([(await b.status(out.burnTx)).status, [...b.base.pool.keys()]], ['burning', [9n]]);
  await b.practice.idle();
  assert.equal(b.practice.view({ perHour: 2 }).available, true); // another burn is what it waits for
  for (const g of [B, C, D, E]) {
    await b.burn(g);
    await b.practice.idle();
  }
  assert.deepEqual(b.base.burns.map((x) => [x.recipient, x.nonce]), [[B, 5n], [C, 6n], [D, 7n], [E, 8n], [A, 9n]]);
});

test('one false "nonce too low" leaves no gap: the nonce is passed only when a node counts past it', async () => {
  const b = bench();
  let lies = 1;
  b.base.everywhere(({ host, method }) => {
    if (method !== 'eth_sendRawTransaction' || lies <= 0) return undefined;
    if (host === H3) lies--;
    return host === H1 ? b.base.error('nonce too low') : new Response('', { status: 429 });
  });
  const out = await b.burn(A);
  await b.practice.idle();
  assert.deepEqual(b.base.burns, [{ recipient: A, hash: out.burnTx, nonce: 5n, amount6: 1_000_000n }]);
});

test('a transaction of the process before is dropped by the nodes: its nonce is filled, not waited for', async () => {
  const b = bench({ auto: false });
  await b.burn(A);
  b.practice.stop();
  b.practice = b.make();
  b.base.st.baseFee = 30_000_000n;
  await refused(b.burn(B), 503, 'Busy');
  b.base.pool.clear(); // evicted
  b.auto = true;
  await b.burn(B);
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => [x.recipient, x.nonce]), [[B, 5n]]);
});

test('one at a time, three waiting, a fifth is told to come back; two requests for one address are one burn', async () => {
  const b = bench();
  let inFlight = 0;
  let most = 0;
  let hold;
  const held = new Promise((r) => (hold = r));
  b.base.everywhere(async ({ method, deliver }) => {
    if (method !== 'eth_sendRawTransaction') return undefined;
    most = Math.max(most, ++inFlight);
    await held;
    inFlight--;
    return deliver();
  });
  const first = b.burn(A);
  const twin = b.burn(A);
  await new Promise((r) => setTimeout(r, 20));
  const waiting = [B, C, D].map((g) => b.burn(g));
  await new Promise((r) => setTimeout(r, 20));
  assert.throws(() => b.practice.assertOpen(), (e) => e.status === 503 && e.code === 'Busy' && e.extra.retryAfterSec > 0 && e.extra.limit === 'practice');
  await refused(b.burn(E), 503, 'Busy');
  hold();
  const outs = await Promise.all([first, ...waiting]);
  assert.deepEqual(await twin, outs[0]);
  assert.equal(most, 1);
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => x.recipient), [A, B, C, D]);
  assert.equal(new Set(outs.map((o) => o.burnTx)).size, 4);
  b.practice.assertOpen();
});

test('what the caller checks first may refuse: nothing is signed, and the address can ask again', async () => {
  const b = bench();
  const no = Object.assign(new Error('no'), { status: 409, code: 'NotNeeded' });
  await assert.rejects(b.burn(A, { before: async () => { throw no; } }), (e) => e === no);
  assert.equal(b.base.calls.length, 0);
  assert.equal(b.practice.joined(A), null);
  await b.burn(A);
  await b.practice.idle();
  assert.equal(b.base.burns.length, 1);
});

test('fees and gas: 2 x the base fee and the tip, at least 0.02 gwei; above 2 gwei nothing is signed; the gas limit is capped', async () => {
  const at = async (base, prepare = () => {}) => {
    const b = bench({ base });
    prepare(b);
    await b.burn(A);
    const tx = decodeTx(b.base.delivered[0].raw);
    return [tx.maxFeePerGas, tx.maxPriorityFeePerGas, tx.gasLimit];
  };
  assert.deepEqual(await at({ baseFee: 100_000_000n, tip: 3_000_000n }), [203_000_000n, 3_000_000n, 154_134n]);
  assert.deepEqual(await at({ gas: 390_000n }), [MIN_MAX_FEE_WEI, 1_000_000n, GAS_CAP]);
  // no node suggests a tip
  assert.deepEqual(await at({ baseFee: 100_000_000n }, (b) => b.base.everywhere(({ method }) => (method === 'eth_maxPriorityFeePerGas' ? b.base.error('not supported', -32_601) : undefined))), [201_000_000n, FALLBACK_TIP_WEI, 154_134n]);
  // exactly the cap is paid, one wei more is not
  assert.equal((await at({ baseFee: (MAX_MAX_FEE_WEI - 1_000_000n) / 2n }))[0], MAX_MAX_FEE_WEI);
  let b = bench({ base: { baseFee: MAX_MAX_FEE_WEI / 2n } });
  await refused(b.burn(A), 503, 'Busy');
  assert.equal(b.base.delivered.length, 0);
  b = bench({ base: { gas: GAS_CAP + 1n } });
  await refused(b.burn(A), 502, 'Upstream');
  b = bench();
  b.base.st.estimateReverts = true;
  await refused(b.burn(A), 502, 'Upstream');
  assert.equal(b.base.delivered.length, 0);
});

test('an empty wallet: too little USDC, allowance or ETH, counting the burns still under way', async () => {
  for (const base of [{ usdc6: 999_999n }, { allowance6: 999_999n }, { ethWei: 1_000_000_000_000n }]) {
    const b = bench({ base });
    await refused(b.burn(A), 503, 'PracticeEmpty');
    assert.equal(b.base.delivered.length, 0);
    assert.equal(b.practice.health().lastError, 'PracticeEmpty');
    assert.deepEqual([b.practice.view({ perHour: 2 }).available, b.practice.view({ perHour: 2 }).reason], [false, 'empty']);
    // just read: the next one is told without asking the nodes
    const asked = b.base.calls.length;
    assert.throws(() => b.practice.assertOpen(), (e) => e.status === 503 && e.code === 'PracticeEmpty');
    assert.equal(b.base.calls.length, asked);
    b.clock.t += 60_000;
    b.practice.assertOpen(); // later it is read again
  }
  // one USDC, one burn unmined: the second would revert
  const b = bench({ auto: false, base: { usdc6: 1_500_000n } });
  await b.burn(A);
  await refused(b.burn(B), 503, 'PracticeEmpty');
  assert.equal(new Set(b.base.delivered.map((d) => d.hash)).size, 1);
  b.base.mine();
  await b.practice.idle();
  await refused(b.burn(B), 503, 'PracticeEmpty');
  b.base.st.usdc6 += 5_000_000n; // topped up
  b.auto = true;
  await b.burn(B);
  await b.practice.idle();
  assert.equal(b.base.burns.length, 2);
  // gas dear enough that the ETH left does not pay for it (the nodes would refuse it: insufficient funds)
  const c = bench({ base: { ethWei: 20_000_000_000_000n, baseFee: 900_000_000n } });
  await refused(c.burn(A), 503, 'PracticeEmpty');
  assert.equal(c.base.delivered.length, 0);
});

test('insufficient funds said by the nodes: PracticeEmpty, and the same bytes once there is money', async () => {
  const b = bench();
  let poor = true;
  b.base.everywhere(({ method }) => (method === 'eth_sendRawTransaction' && poor ? b.base.error('insufficient funds for gas * price + value') : undefined));
  await refused(b.burn(A), 503, 'PracticeEmpty');
  poor = false;
  await b.burn(A);
  await b.practice.idle();
  assert.equal(b.base.burns.length, 1);
  assert.equal(new Set(b.base.delivered.map((d) => d.hash)).size, 1);
});

test('remembered for a day and at most so many', async () => {
  const b = bench({ maxKept: 2 });
  b.twice = 2; // the test asks for the same address a day later
  const one = await b.burn(A);
  await b.practice.idle();
  b.clock.t += BURN_TTL_MS / 2;
  await b.burn(B);
  await b.practice.idle();
  await refused(b.burn(C), 503, 'Busy');
  assert.deepEqual(await b.burn(A), one);
  assert.deepEqual([b.practice.health().burnsLastHour, b.practice.health().burnsToday], [1, 2]);
  b.clock.t += BURN_TTL_MS / 2;
  assert.equal(b.practice.joined(A), null);
  await b.burn(C);
  await b.practice.idle();
  assert.equal(b.base.burns.length, 3);
});

test('SIGTERM: the burn being sent is answered, the ones waiting and any new one are told to come back', async () => {
  const b = bench();
  let hold;
  const held = new Promise((r) => (hold = r));
  b.base.on(H1, async ({ method, deliver }) => {
    if (method !== 'eth_sendRawTransaction') return undefined;
    await held;
    return deliver();
  });
  const sending = b.burn(A);
  await new Promise((r) => setTimeout(r, 20));
  const waiting = b.burn(B);
  const drained = b.practice.drain();
  let done = false;
  drained.then(() => (done = true));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(done, false);
  hold();
  assert.match((await sending).burnTx, /^0x/);
  await assert.rejects(waiting, (e) => e.status === 503 && e.code === 'Busy' && e.extra.limit === 'restarting');
  await drained;
  await assert.rejects(b.burn(C), (e) => e.extra.limit === 'restarting');
  assert.throws(() => b.practice.assertOpen(), (e) => e.extra.limit === 'restarting');
  b.practice.stop();
  await b.practice.idle();
});

// ---------------------------------------------------------------- Circle's attestation

test('status: polls never multiply requests to Circle: nothing yet is asked again after 2 s, a complete one never', async () => {
  const b = bench();
  const { burnTx } = await b.burn(A);
  await b.practice.idle();
  b.iris.calls.length = 0;
  const polls = await Promise.all(Array.from({ length: 25 }, () => b.status(burnTx)));
  assert.ok(polls.every((p) => p.status === 'attesting'));
  assert.equal(b.iris.calls.length, 1);
  b.clock.t += 1_999;
  await b.status(burnTx);
  assert.equal(b.iris.calls.length, 1);
  b.clock.t += 1;
  b.iris.pending(burnTx); // Circle has seen it and is waiting for its finality
  assert.deepEqual(await b.status(burnTx), { status: 'attesting', burnTx });
  assert.equal(b.iris.calls.length, 2);
  b.attest(A, burnTx);
  b.clock.t += 2_000;
  const all = await Promise.all(Array.from({ length: 25 }, () => b.status(burnTx)));
  assert.ok(all.every((p) => p.status === 'complete'));
  b.clock.t += 3_600_000;
  await b.status(burnTx);
  assert.equal(b.iris.calls.length, 3);
});

test('status: an answer that expires is asked for again, in case Circle made it anew; one that does not, never', async () => {
  const b = bench();
  const { burnTx } = await b.burn(A);
  await b.practice.idle();
  const expiring = (expiration, attestation) => {
    const m = burnMessage({ recipient: A, sender: WALLET, forwarderHex: FWD_HEX });
    m.set(Buffer.from(expiration.toString(16).padStart(64, '0'), 'hex'), EXPIRATION_OFF);
    b.iris.attest(burnTx, m, attestation);
    return hex(m);
  };
  for (const practice of [b.practice, b.make()]) {
    const old = expiring(5_000n, `0x${'ab'.repeat(130)}`);
    b.clock.t += 60_000;
    assert.equal((await b.status(burnTx, practice)).message, old);
    const anew = expiring(9_000n, `0x${'cd'.repeat(130)}`);
    assert.equal((await b.status(burnTx, practice)).message, old);
    // Circle unreadable, or without an answer while it makes it anew: what is known stays the answer
    b.clock.t += IRIS_FAST_MS;
    b.iris.on(() => b.iris.reply(500, {}));
    assert.equal((await b.status(burnTx, practice)).message, old);
    b.clock.t += IRIS_FAST_MS;
    b.iris.on(() => b.iris.reply(404, {}));
    assert.equal((await b.status(burnTx, practice)).message, old);
    b.iris.on(null);
    const before = b.iris.calls.length;
    b.clock.t += IRIS_FAST_MS;
    const all = await Promise.all([1, 2, 3].map(() => b.status(burnTx, practice)));
    for (const r of all) assert.deepEqual([r.message, r.attestation], [anew, 'cd'.repeat(130)]);
    assert.equal(b.iris.calls.length, before + 1);
  }
});

test('status: Circle unreadable for a burn of ours is "attesting" (and asked again), never an error', async () => {
  const b = bench();
  const { burnTx } = await b.burn(A);
  await b.practice.idle();
  for (const way of [() => b.iris.reply(500, {}), () => { throw dropped(); }, () => new Response('<html>', { status: 200 }), () => b.iris.reply(429, {}, { 'retry-after': '7' })]) {
    b.iris.on(way);
    b.clock.t += 2_000;
    assert.deepEqual(await b.status(burnTx), { status: 'attesting', burnTx });
    assert.equal(b.practice.health().lastError, 'Iris');
  }
  b.iris.on(null);
  b.attest(A, burnTx);
  const asked = b.iris.calls.length;
  b.clock.t += 2_000;
  assert.equal((await b.status(burnTx)).status, 'attesting'); // Circle asked for 7 s
  assert.equal(b.iris.calls.length, asked);
  b.clock.t += 5_000;
  assert.equal((await b.status(burnTx)).status, 'complete');
});

test('status: Circle has a burn whose receipt no node gives: complete all the same', async () => {
  const b = bench();
  b.base.everywhere(({ method }) => (method === 'eth_getTransactionReceipt' ? new Response('', { status: 503 }) : undefined));
  const { burnTx } = await b.burn(A);
  assert.equal((await b.status(burnTx)).status, 'burning');
  await b.practice.idle();
  b.attest(A, burnTx);
  assert.equal((await b.status(burnTx)).status, 'complete');
  assert.equal(b.practice.health().burnsLastHour, 1);
});

test('after a restart: Circle says whose a burn is', async () => {
  const b = bench();
  const { burnTx } = await b.burn(A);
  await b.practice.idle();
  const fresh = b.make(); // another process with the same key
  assert.deepEqual(await b.status(burnTx, fresh), { status: 'attesting', burnTx }); // nothing at Circle yet
  b.attest(A, burnTx);
  b.clock.t += 2_000;
  const done = await b.status(burnTx, fresh);
  assert.equal(done.status, 'complete');
  assert.equal(done.message, hex(burnMessage({ recipient: A, sender: WALLET, forwarderHex: FWD_HEX })));
  // somebody else's burn: 404, asked at Circle once
  const h = (n) => `0x${n.toString(16).padStart(64, '0')}`;
  const notOurs = async (hash) => assert.rejects(b.status(hash, fresh), (e) => e.status === 404 && e.code === 'NotFound');
  b.iris.attest(h(1), burnMessage({ recipient: A, sender: checksumAddress('11'.repeat(20)), forwarderHex: FWD_HEX }));
  b.iris.attest(h(2), burnMessage({ recipient: A, sender: WALLET, forwarderHex: FWD_HEX, sourceDomain: 0 })); // the same address on another chain
  const elsewhere = burnMessage({ recipient: A, sender: WALLET, forwarderHex: FWD_HEX }).slice(0, 376); // no forwarder hook
  b.iris.attest(h(3), elsewhere);
  for (const n of [1, 2, 3]) {
    const before = b.iris.calls.length;
    await notOurs(h(n));
    await notOurs(h(n));
    assert.equal(b.iris.calls.length, before + 1);
  }
  // an unreadable Circle is an error here: nothing is known. A 400 for Base as well, a chain Circle has
  for (const status of [500, 400]) {
    b.iris.on(() => b.iris.reply(status, {}));
    await assert.rejects(b.status(h(4), fresh), (e) => e.status === 502 && e.code === 'Upstream', `${status}`);
  }
  b.iris.on(() => b.iris.reply(429, {}, { 'retry-after': '9' }));
  await assert.rejects(b.status(h(4), fresh), (e) => e.status === 503 && e.code === 'Busy' && e.extra.retryAfterSec === 9 && e.extra.limit === 'upstream');
});

test('after a restart: an address that asks again gets the burn of the process before, found on chain, not a second one', async () => {
  const b = bench();
  await b.burn(B);
  const { burnTx } = await b.burn(A);
  await b.practice.idle();
  b.practice = b.make(); // another process with the same key
  // no node says what was burned: nothing is signed on a guess
  b.base.everywhere(({ method }) => (method === 'eth_getLogs' ? b.base.error('query timeout') : undefined));
  await refused(b.burn(A), 502, 'Upstream');
  // one node has it, the others do not yet
  b.base.everywhere(({ host, method }) => (method === 'eth_getLogs' && host !== H3 ? b.base.reply({ result: [] }) : undefined));
  assert.equal((await b.burn(A)).burnTx, burnTx);
  b.base.everywhere(null);
  assert.deepEqual([(await b.status(burnTx)).status, (await b.burn(A)).burnTx], ['attesting', burnTx]);
  assert.equal(b.base.burns.length, 2);
  // an address without one gets its own
  await b.burn(C);
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => x.recipient), [B, A, C]);
  // a process looks back only while it is new, and only so far
  b.twice = 2;
  b.practice = b.make();
  const asked = b.base.count('eth_getLogs');
  b.clock.t += LOOK_BACK_MS;
  await b.burn(A);
  await b.practice.idle();
  assert.equal(b.base.count('eth_getLogs'), asked);
  b.practice = b.make();
  b.base.st.block += BigInt(LOOK_BACK_MS / 2_000);
  await b.burn(B);
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => x.recipient), [B, A, C, A, B]);
});

test('whether a hash is the wallet\'s burn for an address, from its receipt: also a real one, as Base Sepolia gave it', async () => {
  const b = bench({ auto: false });
  const { burnTx } = await b.burn(A);
  assert.equal(await b.practice.made(burnTx, A), false); // not mined: nothing shows it yet
  b.auto = true;
  await b.practice.idle();
  b.practice = b.make(); // a process that has never heard of it
  assert.equal(await b.practice.made(burnTx, A), true);
  assert.equal(await b.practice.made(burnTx, B), false);
  assert.equal(await b.practice.made(`0x${'12'.repeat(32)}`, A), false);
  // one node is behind, another answers something else: the third one shows it
  b.base.on(H1, ({ method }) => (method === 'eth_getTransactionReceipt' ? b.base.reply({ result: null }) : undefined));
  b.base.on(H2, ({ method }) => (method === 'eth_getTransactionReceipt' ? b.base.reply({ result: { transactionHash: burnTx, status: '0x1' } }) : undefined));
  assert.equal(await b.practice.made(burnTx, A), true);
  b.base.everywhere(() => { throw dropped(); });
  assert.equal(await b.practice.made(burnTx, A), false);

  const hash = '0x05d585c1138773f3acf6c0a6a5a1ee5cebddcc5f82445b5f29745ce6d82b0242';
  const { transaction, receipt } = JSON.parse(readFileSync(new URL(`docs/evidence/circle-testnet-sign-first/burn-${hash}.json`, ROOT), 'utf8'));
  const [recipient] = Buffer.from(transaction.input.slice(2), 'hex').toString('latin1').match(/G[A-Z2-7]{55}/);
  const seen = (address, g, change = {}) => makeEvmAccount({ address, rpc: { firstOf: async (_method, [h], read) => read({ transactionHash: h, ...receipt, ...change }) } }).burned(hash, hex(buildForwarderHook(g)));
  assert.equal(await seen(transaction.from, recipient), true);
  assert.equal(await seen(WALLET, recipient), false); // somebody else's wallet
  assert.equal(await seen(transaction.from, A), false); // for another address
  assert.equal(await seen(transaction.from, recipient, { logs: receipt.logs.map((l) => ({ ...l, address: BASE_SEPOLIA_USDC })) }), false); // logged by another contract
});

test('whom the burns in a transaction pay, from its receipt: anybody\'s burns, a real one too; null when Base does not show it', async () => {
  const b = bench();
  const hash = `0x${'12'.repeat(32)}`;
  assert.equal(await b.practice.paid(hash, [A, B]), null);
  const sender = checksumAddress('11'.repeat(20));
  b.base.theirs(hash, sender, ...[A, C].map((recipient) => burnCalldata({ recipient, forwarderHex: FWD_HEX })));
  assert.deepEqual(await b.practice.paid(hash, [A, B, C]), [A, C]);
  assert.equal(await b.practice.made(hash, A), false); // it is not the wallet's
  assert.deepEqual(await b.practice.paid(hash, [B]), []);
  b.base.theirs(`0x${'13'.repeat(32)}`, sender); // a transaction without a burn
  assert.deepEqual(await b.practice.paid(`0x${'13'.repeat(32)}`, [A]), []);
  b.base.everywhere(() => { throw dropped(); });
  assert.equal(await b.practice.paid(hash, [A]), null);

  const real = '0x05d585c1138773f3acf6c0a6a5a1ee5cebddcc5f82445b5f29745ce6d82b0242';
  const { transaction, receipt } = JSON.parse(readFileSync(new URL(`docs/evidence/circle-testnet-sign-first/burn-${real}.json`, ROOT), 'utf8'));
  const [recipient] = Buffer.from(transaction.input.slice(2), 'hex').toString('latin1').match(/G[A-Z2-7]{55}/);
  b.base.everywhere(({ method }) => (method === 'eth_getTransactionReceipt' ? b.base.reply({ result: { transactionHash: real, ...receipt } }) : undefined));
  assert.deepEqual(await b.practice.paid(real, [A, recipient]), [recipient]);
});

test('a 400 from Circle: final for a chain it does not have, an outage for Base; a chain it has and a hash it does not know wait', async () => {
  const iris = fakeIris();
  const budget = new UpstreamBudget({ name: 'iris', label: "Circle's attestation API", ...IRIS_BUDGET, pace: false });
  const ask = (sourceDomain) => circleLookup({ budget, fetchImpl: iris.fetchImpl, sourceDomain, txHash: `0x${'12'.repeat(32)}`, via: { cls: 'visitor', group: '203.0.113.9', count: () => {} } });
  for (const sourceDomain of [0, 6, 33]) assert.deepEqual(await ask(sourceDomain), { status: 'pending', unknown: true }, `${sourceDomain}`);
  for (const sourceDomain of [40, 99, 255]) await assert.rejects(ask(sourceDomain), { status: 400, code: 'BadDomain' }, `${sourceDomain}`);
  iris.on(() => iris.reply(400, { error: 'Invalid source domain id' }));
  await assert.rejects(ask(6), { status: 502, code: 'Upstream' });
});

test('after a restart: a node that hangs on the log queries holds a visitor up for about a second, not once per range', async () => {
  const b = bench();
  await b.burn(A);
  await b.practice.idle();
  b.practice = b.make();
  b.base.everywhere(({ host, method }) => (method === 'eth_getLogs' && host === H3 ? new Promise(() => {}) : undefined));
  const from = performance.now();
  await b.burn(C);
  assert.ok(performance.now() - from < 2_500, `${Math.round(performance.now() - from)} ms`);
  assert.equal(b.base.count('eth_getLogs') >= 15, true, 'five ranges, each at every node');
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => x.recipient), [A, C]);
});

test('after a restart with the burn of the process before still unmined: the new one takes the same nonce, so only one is mined', async () => {
  const b = bench({ auto: false });
  const { burnTx } = await b.burn(A);
  b.practice.stop();
  b.practice = b.make();
  b.base.st.baseFee = 30_000_000n; // the same burn, signed again, would be other bytes now
  await refused(b.burn(A), 503, 'Busy'); // its nonce is in use by one not mined yet
  assert.equal(b.base.pool.size, 1);
  b.base.mine();
  assert.equal((await b.burn(A)).burnTx, burnTx);
  await b.practice.idle();
  assert.deepEqual(b.base.burns.map((x) => x.hash), [burnTx]);
});

test('status: many different hashes: what is kept stays bounded', async () => {
  const b = bench();
  const h = (n) => `0x${n.toString(16).padStart(64, '0')}`;
  const alien = burnMessage({ recipient: A, sender: checksumAddress('22'.repeat(20)), forwarderHex: FWD_HEX });
  b.iris.on(() => b.iris.reply(200, { messages: [{ status: 'complete', message: `0x${hex(alien)}`, attestation: '0xab' }] }));
  for (let i = 0; i <= IRIS_KEPT; i++) await assert.rejects(b.status(h(i)), { code: 'NotFound' });
  const n = b.iris.calls.length;
  await assert.rejects(b.status(h(IRIS_KEPT)), { code: 'NotFound' });
  assert.equal(b.iris.calls.length, n); // the newest is kept
  await assert.rejects(b.status(h(0)), { code: 'NotFound' });
  assert.equal(b.iris.calls.length, n + 1); // the oldest went
});

// ---------------------------------------------------------------- what the page and the operator are shown

test('view and health: from memory; the balances are read at start, after a burn and at most once a minute', async () => {
  const b = bench({ base: { usdc6: 3_000_000n } });
  const view = (outside = null) => b.practice.view({ outside, perHour: 2 });
  const reads = () => b.base.calls.filter((c) => c.method === 'eth_getBalance').length;
  // not read yet: the first look asks in the background
  assert.deepEqual(view(), { amount6: '1000000', sourceDomain: 6, wallet: WALLET, available: false, reason: 'unread', coversNetworkFee: true, perHour: 2 });
  assert.deepEqual(b.practice.health(), { available: false, usdc6: null, ethWei: null, burnsLastHour: 0, burnsToday: 0, unminedSec: null, lastError: null });
  await b.practice.idle();
  assert.deepEqual([view().available, view().reason, reads()], [true, null, 1]);
  assert.deepEqual([view('limit').available, view('limit').reason], [false, 'limit']);
  assert.deepEqual(b.practice.health(), { available: true, usdc6: '3000000', ethWei: '100000000000000000', burnsLastHour: 0, burnsToday: 0, unminedSec: null, lastError: null });
  for (let i = 0; i < 50; i++) view();
  await b.practice.idle();
  assert.equal(reads(), 1);
  b.clock.t += 60_000;
  for (let i = 0; i < 50; i++) view();
  await b.practice.idle();
  assert.equal(reads(), 2);
  // after a burn: read again once it is mined
  await b.burn(A);
  await b.practice.idle();
  assert.equal(b.practice.health().usdc6, '2000000');
  assert.equal(b.practice.health().burnsLastHour, 1);
  // the nodes gone: the last reading is believed for ten minutes, then nothing is known
  b.base.everywhere(() => {
    throw dropped();
  });
  b.clock.t += 60_000;
  view();
  await b.practice.idle();
  assert.equal(view().available, true);
  b.clock.t += 10 * 60_000;
  assert.equal(view().reason, 'unread');
  await b.practice.idle();
  // at start: tried three times
  const c = bench();
  let fail = 2;
  c.base.everywhere(({ host, method }) => {
    if (method !== 'eth_getBalance' || fail <= 0) return undefined;
    if (host === H3) fail--;
    throw dropped();
  });
  c.practice.start();
  await c.practice.idle();
  assert.equal(c.practice.view({ perHour: 2 }).available, true);
});
