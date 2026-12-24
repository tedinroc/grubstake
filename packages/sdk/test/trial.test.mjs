// The same deposit tried in other ways before it is accepted (packages/sdk/src/trial.mjs), against the test suite's fake
// testnet, which checks a signature against the call it is used for as the host does, and against answers recorded from
// the public testnet RPC on 24 December 2026.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Address, Keypair, TransactionBuilder, scValToNative } from '@stellar/stellar-sdk';
import { CIRCLE_ATT, PINNED, circleMessageHex, simRelayer } from '../../../apps/relayer/test/sim.mjs';
import { circleMessageFor, rehearsalAmount6, rehearsalMessageFor, signForLanding } from '../src/page.mjs';
import { WalletRefusal } from '../src/wallet.mjs';
import { explainRefusal, forwarderAloneTx, hostSentence, otherRelayer, signQuote, tryForwarderAlone, tryLanding } from '../src/trial.mjs';

const RPC = 'https://soroban-testnet.stellar.org';
/** What the public testnet RPC answered for one attested Circle message of 1 test USDC to an address without an account. */
const RECORDED = {
  address: 'GC5BGFA52ZRTNW7WMSHYWCHQ6W4P6AI6SG2542TT6W2BZXW2WS45WFFI',
  // the forwarder's mint_and_forward on its own
  alone: {
    error: 'HostError: Error(Contract, #13)',
    event: 'AAAAAAAAAAAAAAABUEXNXsBymnaP1a0CUFhS308Cjc6DDlrFIgm6SEg7LwEAAAACAAAAAAAAAAIAAAAPAAAABWVycm9yAAAAAAAAAgAAAAAAAAANAAAAEAAAAAEAAAACAAAADgAAACZ0cnVzdGxpbmUgZW50cnkgaXMgbWlzc2luZyBmb3IgYWNjb3VudAAAAAAAEgAAAAAAAAAAuhMUHdZjNtv2ZI+LCPD1uP8BHpG13mpz9bQc3tq0uds=',
  },
  // the deposit with twice the signed fee
  twice: {
    error: 'HostError: Error(Auth, InvalidAction)',
    event: 'AAAAAAAAAAAAAAABq+4PiH1aDGfuLrb/UAHjrDhxz4xhfev5n03JvIua8dkAAAACAAAAAAAAAAIAAAAPAAAABWVycm9yAAAAAAAAAgAAAAkAAAAGAAAAEAAAAAEAAAACAAAADgAAACZVbmF1dGhvcml6ZWQgZnVuY3Rpb24gY2FsbCBmb3IgYWRkcmVzcwAAAAAAEgAAAAAAAAAAuhMUHdZjNtv2ZI+LCPD1uP8BHpG13mpz9bQc3tq0uds=',
  },
};

/** A JSON-RPC endpoint that answers each simulation with `answer` (a result, or a function of the transaction's XDR). */
function endpoint(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const { method, params } = JSON.parse(init.body);
    calls.push({ url, method, params });
    const r = typeof answer === 'function' ? await answer(params) : answer;
    return r instanceof Response ? r : new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: r }), { status: 200 });
  };
  return { calls, fetchImpl };
}
const callOf = (transaction) => {
  const tx = TransactionBuilder.fromXDR(transaction, PINNED.networkPassphrase);
  const [op] = tx.operations;
  const { functionName, args } = op.func.invokeContract;
  return { tx, op, name: functionName.toString(), args: args.map((a) => scValToNative(a)) };
};

/** A visitor with an attested message of `instance` and the relayer's quote for it, on the fake testnet. */
async function visitor(instance = 'rehearsal') {
  const sim = simRelayer({ paced: false });
  const kp = Keypair.random();
  const api = sim.apiFor('203.0.113.9');
  const config = await api('/api/config');
  const m = instance === 'circle'
    ? circleMessageFor({ messageHex: circleMessageHex(kp.publicKey()), attestationHex: CIRCLE_ATT, recipient: kp.publicKey(), pinned: PINNED })
    : rehearsalMessageFor(await api('/api/rehearsal/message', { recipient: kp.publicKey() }), kp.publicKey(), { amount6: rehearsalAmount6() });
  const prepare = () => api('/api/land/prepare', { instance: m.instance, messageHex: m.messageHex, attestationHex: m.attestationHex });
  const net = { pinned: PINNED, fetchImpl: sim.publicRpc.fetchImpl };
  const quote = (extra = {}) => prepare().then((prep) => signQuote({ m, prep, config, kp, pinned: PINNED, fetchImpl: sim.horizon.fetchImpl, rpcFetch: sim.publicRpc.fetchImpl, ...extra }));
  return { sim, kp, m, config, prepare, net, quote };
}

test('explainRefusal: what refused it, from the error the host prints', () => {
  const kind = (text, said) => explainRefusal(text, said).reason;
  assert.deepEqual(explainRefusal(RECORDED.alone.error), { reason: 'noTrustline', error: 'Error(Contract, #13)', name: 'TrustlineMissingError' });
  assert.deepEqual(explainRefusal(RECORDED.twice.error), { reason: 'signature', error: 'Error(Auth, InvalidAction)', name: null });
  assert.equal(kind('HostError: Error(Contract, #6)'), 'noAccount');
  // the same auth error for a signature that was for this call, and is too late: only the sentence tells
  assert.equal(kind('HostError: Error(Auth, InvalidInput)', 'signature has expired G… 6414380 6414370'), 'expired');
  assert.equal(kind('HostError: Error(Auth, InvalidInput)\n\n"signature has expired"'), 'expired');
  assert.equal(kind('HostError: Error(Auth, InvalidInput)'), 'signature');
  // Grubstake's own errors and unknown ones: by name, else by number, never as one of the reasons above
  const own = explainRefusal('HostError: Error(Contract, #107)');
  assert.equal(own.reason, 'contract');
  assert.equal(own.error, 'Error(Contract, #107)');
  assert.deepEqual(explainRefusal('HostError: Error(Contract, #424242)'), { reason: 'contract', error: 'Error(Contract, #424242)', name: null });
  // no error it knows: said as such, with whatever was printed
  assert.deepEqual(explainRefusal('HostError: Error(Budget, ExceededLimit)'), { reason: 'other', error: 'Error(Budget, ExceededLimit)', name: null });
  for (const odd of ['', 'something else', null, undefined, {}]) assert.deepEqual(explainRefusal(odd), { reason: 'other', error: null, name: null });
});

test('a quote from a costlier hour: the relayer is asked once for a lower one, and only a lower one is signed', async () => {
  const { prepare, quote } = await visitor();
  const cheap = await prepare();
  const dear = structuredClone(cheap);
  dear.session = 'the costlier quote';
  dear.terms.breakdown.networkFeeStroops = String(BigInt(cheap.terms.breakdown.networkFeeStroops) * 5n);
  dear.terms.fee7 = String(BigInt(cheap.terms.fee7) + 100n);
  const refusal = new WalletRefusal('NetworkFeeAboveCheck', 'the quoted network fee is above the cap', { source: 'public-rpc', resourceFee: 40_000n });
  // the wallet's checks, which refuse the costlier quote for its network fee
  const sign = (a) => (a.prep.session === dear.session ? Promise.reject(refusal) : signForLanding(a));
  const asked = [];
  const requoteDown = async (prep, measured) => (asked.push([prep.session, measured]), cheap);
  const { signed, answer } = await quote({ prep: dear, sign, requoteDown });
  assert.deepEqual([signed.fee7, answer.outcome, asked], [BigInt(cheap.terms.fee7), 'arrives', [[dear.session, 40_000n]]]);
  assert.equal(signed.validUntilLedger, Number(cheap.validUntilLedger));
  // no lower answer, no way to ask, or another refusal: said as it was, and nothing is signed
  await assert.rejects(quote({ prep: dear, sign, requoteDown: async () => dear }), refusal);
  await assert.rejects(quote({ prep: dear, sign }), refusal);
  const other = new WalletRefusal('BadQuote', 'no');
  await assert.rejects(quote({ sign: () => Promise.reject(other), requoteDown: () => assert.fail('not asked') }), other);
});

test('hostSentence: the network\'s own sentence, from the events the public RPC recorded with the failure', () => {
  assert.equal(hostSentence([RECORDED.alone.event]), `trustline entry is missing for account ${RECORDED.address}`);
  assert.equal(hostSentence([RECORDED.twice.event]), `Unauthorized function call for address ${RECORDED.address}`);
  // the first failure is the cause: what comes before it (calls, returns) and after it (the same error on its way out) is not
  assert.equal(hostSentence(['not xdr', RECORDED.alone.event, RECORDED.twice.event]), `trustline entry is missing for account ${RECORDED.address}`);
  for (const none of [undefined, null, 'AAAA', [], ['AAAA'], [7]]) assert.equal(hostSentence(none), null);
});

test('the forwarder on its own: one mint_and_forward of the pinned forwarder with this message, asked of the pinned RPC, and its refusal as recorded', async () => {
  for (const instance of ['circle', 'rehearsal']) {
    const { m } = await visitor(instance);
    const rpc = endpoint({ latestLedger: 6_414_385, error: RECORDED.alone.error, events: [RECORDED.alone.event] });
    const a = await tryForwarderAlone({ m, pinned: PINNED, fetchImpl: rpc.fetchImpl });
    assert.deepEqual(a, { outcome: 'refused', reason: 'noTrustline', error: 'Error(Contract, #13)', name: 'TrustlineMissingError', said: `trustline entry is missing for account ${RECORDED.address}`, ledger: 6_414_385 });
    assert.equal(rpc.calls.length, 1);
    assert.equal(rpc.calls[0].url, RPC);
    assert.equal(rpc.calls[0].method, 'simulateTransaction');
    assert.equal(rpc.calls[0].params.authMode, 'record');
    assert.equal(rpc.calls[0].params.transaction, forwarderAloneTx({ m, pinned: PINNED }).toXDR());
    const { tx, op, name, args } = callOf(rpc.calls[0].params.transaction);
    assert.equal(tx.source, PINNED.instances[instance].relayer);
    assert.equal(tx.signatures.length, 0, 'nothing that could be sent');
    assert.equal(tx.operations.length, 1);
    assert.equal(name, 'mint_and_forward');
    assert.equal(Address.fromScAddress(op.func.invokeContract.contractAddress).toString(), PINNED.instances[instance].forwarder);
    assert.deepEqual(args.map((b) => Buffer.from(b).toString('hex')), [m.messageHex, m.attestationHex].map((h) => h.replace(/^0x/, '').toLowerCase()));
  }
});

test('being the relayer: the signed fee would arrive, and any other number or another relayer is refused by the check of the signature', async () => {
  for (const instance of ['rehearsal', 'circle']) {
    const { sim, kp, m, prepare, net, quote } = await visitor(instance);
    const { signed, answer } = await quote();
    const prep = await prepare();
    assert.equal(prep.replayed, true, 'the deposit itself is answered with the same quote');
    assert.equal(signed.fee7, BigInt(prep.terms.fee7));
    assert.equal(signed.recipient, kp.publicKey());
    assert.equal(signed.relayer, PINNED.instances[instance].relayer);
    // the control: the same code with the signed number
    assert.deepEqual([answer.outcome, answer.reason, answer.error], ['arrives', null, null]);
    const before = sim.publicRpc.calls.length;
    const same = await tryLanding({ m, signed, ...net });
    assert.deepEqual([same.outcome, same.ledger], ['arrives', sim.rpc.st.latestLedger]);
    for (const fee7 of [signed.fee7 * 2n, signed.fee7 + 1n, signed.fee7 - 1n, 0n, (1n << 127n) - 1n]) {
      const a = await tryLanding({ m, signed, fee7, ...net });
      assert.deepEqual([a.outcome, a.reason, a.error], ['refused', 'signature', 'Error(Auth, InvalidAction)'], String(fee7));
      const { tx, name, args, op } = callOf(sim.publicRpc.calls.at(-1).tx);
      assert.equal(name, 'land');
      assert.equal(args[2], fee7, 'the transaction carries the number that was tried');
      assert.ok(op.auth.some((e) => e.toXDR('base64') === signed.entryXdr), 'with the signature for the quoted one');
      assert.equal(tx.signatures.length, 0);
    }
    const other = otherRelayer(PINNED, instance);
    assert.notEqual(other, signed.relayer);
    assert.ok(Object.values(PINNED.instances).some((i) => i.relayer === other), 'an account that exists: another failure would say nothing about the signature');
    const elsewhere = await tryLanding({ m, signed, relayer: other, ...net });
    assert.deepEqual([elsewhere.outcome, elsewhere.reason], ['refused', 'signature']);
    const sent = callOf(sim.publicRpc.calls.at(-1).tx);
    assert.deepEqual([sent.tx.source, sent.args[0], sent.args[2]], [other, other, signed.fee7]);
    // every one of them was a simulation in enforcing mode, and the relayer was sent nothing to submit
    const asked = sim.publicRpc.calls.slice(before);
    assert.equal(asked.length, 7);
    assert.ok(asked.every((c) => c.method === 'simulateTransaction' && c.mode === 'enforce'));
    assert.equal(sim.rpc.calls.send.length, 0);
    assert.equal(sim.rpc.st.txs.size, 0);
    sim.clock.stop();
  }
});

test('the visitor cannot sign for the tries what the deposit itself would refuse', async () => {
  const { sim, kp, m, config, prepare } = await visitor();
  const prep = await prepare();
  const rpcFetch = sim.publicRpc.fetchImpl;
  const sign = (change) => signQuote({ m, prep: { ...prep, ...change }, config, kp, pinned: PINNED, fetchImpl: sim.horizon.fetchImpl, rpcFetch });
  await assert.rejects(sign({ contract: PINNED.instances.circle.contract }));
  await assert.rejects(sign({ terms: { ...prep.terms, fee7: String(BigInt(prep.terms.fee7) + 1n) } }));
  sim.clock.stop();
});

test('nobody answered: "unknown", never a verdict; a slow RPC is left after its time', async () => {
  const { sim, m, quote } = await visitor();
  const { signed } = await quote();
  const ask = (answer, extra = {}) => tryLanding({ m, pinned: PINNED, signed, fee7: 1n, fetchImpl: endpoint(answer).fetchImpl, ...extra });
  const down = await ask(() => { throw new TypeError('fetch failed'); });
  assert.deepEqual([down.outcome, down.reason, down.error, down.ledger], ['unknown', 'noAnswer', null, null]);
  for (const [answer, why] of [
    [new Response('busy', { status: 503 }), '503'],
    [{ latestLedger: 7 }, 'no resource fee'],
    [{ latestLedger: 7, minResourceFee: '1', restorePreamble: { minResourceFee: '5', transactionData: 'AAAA' } }, 'archived'],
  ]) {
    const a = await ask(() => answer);
    assert.deepEqual([a.outcome, a.reason], ['unknown', 'noResult'], why);
  }
  const t0 = performance.now();
  const slow = endpoint(() => null);
  const never = (url, init) => new Promise((_, reject) => { slow.calls.push(url); init.signal.addEventListener('abort', () => reject(init.signal.reason)); });
  // Node's own clock keeps nothing alive for an AbortSignal.timeout: something else has to be running
  const alive = setInterval(() => {}, 50);
  const late = await tryForwarderAlone({ m, pinned: PINNED, fetchImpl: never, timeoutMs: 60 });
  clearInterval(alive);
  assert.deepEqual([late.outcome, late.reason], ['unknown', 'noAnswer']);
  assert.ok(performance.now() - t0 < 5_000);
  sim.clock.stop();
});

test('without the public RPC the quote can still be signed, and the control run says that nobody has checked it', async () => {
  const { sim, quote } = await visitor();
  sim.publicRpc.down();
  const r = await quote();
  assert.ok(r.signed.entryXdr);
  assert.deepEqual([r.answer.outcome, r.answer.reason], ['unknown', 'noAnswer']);
  sim.clock.stop();
});

test('a fee no transaction can carry is not tried; with one relayer for both instances there is no other address to send from', async () => {
  const { sim, m, net } = await visitor();
  const signed = { fee7: 1n, relayer: PINNED.instances.rehearsal.relayer, recipient: RECORDED.address, expect: { bindHex: 'ab'.repeat(32), fee: 1n, xlm: 0n }, entryXdr: '' };
  for (const fee7 of [-1n, 1n << 127n]) await assert.rejects(tryLanding({ m, signed, fee7, ...net }), RangeError);
  const one = PINNED.instances.circle.relayer;
  const single = { ...PINNED, instances: Object.fromEntries(Object.entries(PINNED.instances).map(([k, v]) => [k, { ...v, relayer: one }])) };
  assert.equal(otherRelayer(single, 'circle'), null);
  sim.clock.stop();
});
