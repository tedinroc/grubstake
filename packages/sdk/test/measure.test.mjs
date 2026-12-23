// The wallet's own measurement of a signed landing on the public RPC (packages/sdk/src/measure.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Address, Keypair, Networks, TransactionBuilder, scValToNative, xdr } from '@stellar/stellar-sdk';
import { PINNED } from '../../../apps/web/deployment.mjs';
import {
  LandingWouldFail,
  RPC_BY_NETWORK,
  RPC_TIMEOUT_MS,
  RpcRefused,
  RpcUnreachable,
  measuredLandingTx,
  publicLatestLedger,
  relayerAuthEntry,
  rpcCall,
  rpcFor,
  simulateSignedLanding,
} from '../src/measure.mjs';

const RPC = 'https://soroban-testnet.stellar.org';
const ME = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(21)).publicKey();
const NONCE = 'ab'.repeat(32);
const inst = PINNED.instances.rehearsal;

/** A JSON-RPC endpoint answering `body` (or throwing), recording each request. */
function endpoint(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return typeof answer === 'function' ? answer() : new Response(JSON.stringify(answer), { status: 200 });
  };
  return { calls, fetchImpl };
}

test('the pinned public RPC: testnet only, by name or passphrase; none for mainnet', () => {
  assert.equal(RPC_BY_NETWORK.testnet, RPC);
  assert.equal(rpcFor('testnet'), RPC);
  assert.equal(rpcFor(Networks.TESTNET), RPC);
  assert.equal(rpcFor('mainnet'), null);
  assert.equal(RPC_TIMEOUT_MS, 20_000);
  assert.ok(Object.isFrozen(RPC_BY_NETWORK));
});

test('rpcCall: one JSON-RPC POST with a timeout; no answer is RpcUnreachable, an answer without a result is RpcRefused; getHealth treats both as unreachable', async () => {
  const ok = endpoint({ jsonrpc: '2.0', id: 1, result: { status: 'healthy', latestLedger: 6_338_566 } });
  assert.equal(await publicLatestLedger({ rpcUrl: RPC, fetchImpl: ok.fetchImpl }), 6_338_566);
  assert.equal(ok.calls[0].url, RPC);
  assert.equal(ok.calls[0].init.method, 'POST');
  assert.equal(ok.calls[0].init.headers['content-type'], 'application/json');
  assert.ok(ok.calls[0].init.signal instanceof AbortSignal);
  assert.deepEqual(ok.calls[0].body, { jsonrpc: '2.0', id: 1, method: 'getHealth' });
  const cases = [
    [async () => { throw new TypeError('fetch failed'); }, /^fetch failed$/],
    [async () => { throw new DOMException('t', 'TimeoutError'); }, /^timeout$/],
    [async () => new Response('busy', { status: 503 }), /^the RPC answered 503$/],
    [async () => new Response('<html>', { status: 200 }), /not JSON/],
    [async () => new Response(JSON.stringify({ error: { code: -32600, message: 'invalid request' } })), /^the RPC refused getHealth: invalid request$/],
    [async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1 })), /no result for getHealth/],
    [async () => new Response(JSON.stringify({ result: { latestLedger: 0 } })), /no latest ledger/],
  ];
  for (const [fetchImpl, re] of cases) {
    await assert.rejects(publicLatestLedger({ rpcUrl: RPC, fetchImpl }), (e) => e instanceof RpcUnreachable && re.test(e.message), String(re));
  }
  // the call itself: only no answer at all is unreachable; an answer (a 5xx included) is a refusal
  const kinds = cases.slice(0, 6).map(([fetchImpl]) => rpcCall({ rpcUrl: RPC, method: 'simulateTransaction', fetchImpl }).catch((e) => e.name));
  assert.deepEqual(await Promise.all(kinds), ['RpcUnreachable', 'RpcUnreachable', 'RpcRefused', 'RpcRefused', 'RpcRefused', 'RpcRefused']);
  for (const status of [500, 502, 413]) {
    await assert.rejects(
      rpcCall({ rpcUrl: RPC, method: 'simulateTransaction', fetchImpl: async () => new Response('', { status }) }),
      (e) => e instanceof RpcRefused && !(e instanceof RpcUnreachable) && e.status === status,
    );
  }
  await assert.rejects(rpcCall({ rpcUrl: null, method: 'getHealth', fetchImpl: ok.fetchImpl }), (e) => e instanceof RpcUnreachable && /no public RPC is pinned/.test(e.message));
});

test('a connection lost once is tried once more; a timeout, and an error answer to a simulation, are not', async () => {
  const lost = () => { throw new TypeError('fetch failed'); };
  const good = () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { status: 'healthy', latestLedger: 7 } }));
  const inTurn = (...answers) => endpoint(() => (answers.length > 1 ? answers.shift() : answers[0])());
  const sim = (e) => rpcCall({ rpcUrl: RPC, method: 'simulateTransaction', params: { transaction: 'AAAA' }, fetchImpl: e.fetchImpl, retryMs: 1 });
  const health = (e) => publicLatestLedger({ rpcUrl: RPC, fetchImpl: e.fetchImpl, retryMs: 1 });

  const once = inTurn(lost, good);
  assert.equal((await sim(once)).latestLedger, 7);
  assert.equal(once.calls.length, 2);
  assert.deepEqual(once.calls[1].body, once.calls[0].body);
  assert.equal(once.calls[1].init.signal, once.calls[0].init.signal); // one time limit for both tries

  const gone = inTurn(lost);
  await assert.rejects(sim(gone), (e) => e instanceof RpcUnreachable && e.message === 'fetch failed');
  assert.equal(gone.calls.length, 2);

  const slow = inTurn(() => { throw new DOMException('t', 'TimeoutError'); }, good);
  await assert.rejects(sim(slow), (e) => e instanceof RpcUnreachable && e.message === 'timeout');
  assert.equal(slow.calls.length, 1);

  const busy = () => new Response('busy', { status: 503 });
  const refused = inTurn(busy, good);
  await assert.rejects(sim(refused), (e) => e instanceof RpcRefused && e.status === 503);
  assert.equal(refused.calls.length, 1);

  // getHealth carries nothing from the relayer: an error answer is asked again too
  const back = inTurn(busy, good);
  assert.equal(await health(back), 7);
  assert.equal(back.calls.length, 2);
  const down = inTurn(busy);
  await assert.rejects(health(down), (e) => e instanceof RpcUnreachable && e.status === 503);
  assert.equal(down.calls.length, 2);
});

test('relayerAuthEntry: source-account credentials over land(all six args), with the XLM advance under it only when there is one', () => {
  const call = { contractId: inst.contract, xlmSac: inst.xlmSac, relayer: PINNED.relayer, recipient: ME, bindHex: NONCE, fee: 2_938_000n, xlm: 16_000_000n, messageHex: 'c0ffee', attestationHex: '0xab' };
  const e = relayerAuthEntry(call);
  assert.equal(e.credentials.type, 'sorobanCredentialsSourceAccount');
  const root = e.rootInvocation.function.contractFn;
  assert.equal(Address.fromScAddress(root.contractAddress).toString(), inst.contract);
  assert.equal(root.functionName.toString(), 'land');
  const native = root.args.map((a) => scValToNative(a));
  assert.deepEqual([native[0], native[2], native[3]], [PINNED.relayer, 2_938_000n, 16_000_000n]);
  assert.deepEqual([native[1], native[4], native[5]].map((b) => Buffer.from(b).toString('hex')), [NONCE, 'c0ffee', 'ab']);
  const [sub] = e.rootInvocation.subInvocations;
  const t = sub.function.contractFn;
  assert.equal(Address.fromScAddress(t.contractAddress).toString(), inst.xlmSac);
  assert.equal(t.functionName.toString(), 'transfer');
  assert.deepEqual(t.args.map((a) => scValToNative(a)), [PINNED.relayer, ME, 16_000_000n]);
  assert.equal(relayerAuthEntry({ ...call, xlm: 0n }).rootInvocation.subInvocations.length, 0); // an existing account: no advance
});

test('measuredLandingTx + simulateSignedLanding: the instance\'s pinned relayer as source, one land call, enforcing mode; failures named', async () => {
  const signed = relayerAuthEntry({ contractId: inst.contract, xlmSac: inst.xlmSac, relayer: inst.relayer, recipient: ME, bindHex: NONCE, fee: 1n, xlm: 0n, messageHex: '00', attestationHex: '00' }); // any entry, as a stand-in
  const tx = measuredLandingTx({ pinned: PINNED, instance: 'rehearsal', expect: { bindHex: NONCE, fee: 2_938_000n, xlm: 16_000_000n }, recipient: ME, messageHex: 'c0ffee', attestationHex: 'ab', signedEntry: signed.toXDR('base64') });
  // each instance sends from its own relayer account: the rehearsal instance's, not the top-level (Circle) one
  assert.equal(tx.source, inst.relayer);
  assert.notEqual(inst.relayer, PINNED.relayer);
  assert.equal(scValToNative(tx.operations[0].func.invokeContract.args[0]), inst.relayer);
  const circleTx = measuredLandingTx({ pinned: PINNED, instance: 'circle', expect: { bindHex: NONCE, fee: 1n, xlm: 0n }, recipient: ME, messageHex: 'c0ffee', attestationHex: 'ab', signedEntry: signed.toXDR('base64') });
  assert.equal(circleTx.source, PINNED.instances.circle.relayer);
  // a pin from before per-instance relayers: the one relayer
  const old = { ...PINNED, instances: { rehearsal: { ...inst, relayer: undefined } } };
  assert.equal(measuredLandingTx({ pinned: old, instance: 'rehearsal', expect: { bindHex: NONCE, fee: 1n, xlm: 0n }, recipient: ME, messageHex: 'c0ffee', attestationHex: 'ab', signedEntry: signed.toXDR('base64') }).source, PINNED.relayer);
  assert.equal(tx.networkPassphrase, PINNED.networkPassphrase);
  assert.equal(tx.operations.length, 1);
  assert.equal(tx.operations[0].auth.length, 2);
  assert.equal(tx.operations[0].auth[1].toXDR('base64'), signed.toXDR('base64'));
  assert.throws(() => measuredLandingTx({ pinned: { ...PINNED, instances: { rehearsal: { ...inst, xlmSac: undefined } } }, instance: 'rehearsal', expect: { bindHex: NONCE, fee: 1n, xlm: 0n }, recipient: ME, messageHex: '00', attestationHex: '00', signedEntry: signed }), /names no XLM SAC/);

  const ok = endpoint({ jsonrpc: '2.0', id: 1, result: { latestLedger: 6_338_600, minResourceFee: '136447', transactionData: 'AAAA', events: [] } });
  assert.deepEqual(await simulateSignedLanding({ tx, rpcUrl: RPC, fetchImpl: ok.fetchImpl }), { resourceFee: 136_447n, latestLedger: 6_338_600 });
  const req = ok.calls[0].body;
  assert.deepEqual([req.method, req.params.authMode], ['simulateTransaction', 'enforce']);
  assert.equal(TransactionBuilder.fromXDR(req.params.transaction, PINNED.networkPassphrase).hash().toString('hex'), tx.hash().toString('hex'));

  const failing = endpoint({ result: { latestLedger: 7, error: 'HostError: Error(Contract, #107)\n\nEvent log ...' } });
  await assert.rejects(simulateSignedLanding({ tx, rpcUrl: RPC, fetchImpl: failing.fetchImpl }), (e) => e instanceof LandingWouldFail && e.code === 'LandingWouldFail' && /#107\)$/.test(e.message) && /Event log/.test(e.detail));
  const archived = endpoint({ result: { latestLedger: 7, minResourceFee: '1', restorePreamble: { minResourceFee: '5', transactionData: 'AAAA' } } });
  await assert.rejects(simulateSignedLanding({ tx, rpcUrl: RPC, fetchImpl: archived.fetchImpl }), (e) => e instanceof LandingWouldFail && /archived/.test(e.message));
  const empty = endpoint({ result: { latestLedger: 7 } });
  await assert.rejects(simulateSignedLanding({ tx, rpcUrl: RPC, fetchImpl: empty.fetchImpl }), (e) => e instanceof RpcRefused && /no resource fee/.test(e.message));
  // an oversized or odd transaction: the RPC answers 500; that is a refusal, not an outage
  const choked = endpoint(() => new Response('internal error', { status: 500 }));
  await assert.rejects(simulateSignedLanding({ tx, rpcUrl: RPC, fetchImpl: choked.fetchImpl }), (e) => e instanceof RpcRefused && e.status === 500);
  const gone = endpoint(() => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(simulateSignedLanding({ tx, rpcUrl: RPC, fetchImpl: gone.fetchImpl }), (e) => e instanceof RpcUnreachable);
  // the transaction carries only what the wallet built: no relayer signature, nothing it could send
  assert.equal(tx.signatures.length, 0);
  assert.ok(xdr.TransactionEnvelope.fromXDR(tx.toXDR(), 'base64'));
});
