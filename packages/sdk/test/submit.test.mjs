// submitLanding after every check has passed: what is sent carries the signature's expiry as a ledger bound, and it is
// polled for as long as it can still get into a ledger. On the repository's fake testnet, where a ledger closes only
// when the test says so and an expired signature costs the relayer its fee.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { fakeRpc } from '../../../apps/relayer/test/fakes.mjs';
import { CIRCLE_ATT, DEPLOYMENTS, PASS, circleKp, circleMessageHex } from '../../../apps/relayer/test/sim.mjs';
import { confirmLanding, prepareLanding, signRecipientEntries, submitLanding } from '../src/land.mjs';

const L = DEPLOYMENTS.landing;

/** A signed landing on a paced fake testnet; `onPoll(n, rpc)` runs in the n-th pause of submitLanding. */
async function signedLanding({ validForLedgers = 60 } = {}) {
  const rpc = fakeRpc({ deployments: DEPLOYMENTS, paced: true });
  const kp = Keypair.random();
  const p = await prepareLanding({
    server: rpc,
    networkPassphrase: PASS,
    contractId: L.contract,
    relayer: circleKp,
    usdc: L.usdc_sac,
    messageHex: circleMessageHex(kp.publicKey()),
    attestationHex: CIRCLE_ATT,
    fee: 2_300_000n,
    xlm: 16_000_000n,
    validForLedgers,
  });
  const [signed] = await signRecipientEntries([p.recipientEntryXdr], kp, p.validUntilLedger, PASS, p.expect);
  const submit = (onPoll, extra = {}) => {
    let n = 0;
    return submitLanding({
      server: rpc,
      relayerKeypair: circleKp,
      session: p.session,
      signedEntryXdr: signed.toXDR('base64'),
      sleep: async () => onPoll(++n, rpc),
      ...extra,
    });
  };
  return { rpc, p, submit, spent: () => 10_000_0000000n - rpc.st.xlm.get(circleKp.publicKey()) };
}

test('submitLanding: a signature that expires before the transaction gets into a ledger costs no fee: the network drops it, and the answer says so', async () => {
  const l = await signedLanding({ validForLedgers: 10 });
  const asked = l.submit((n, rpc) => {
    if (n !== 3) return;
    rpc.st.latestLedger += 20; // the ledgers closed without it
    rpc.closeLedger();
  });
  await assert.rejects(asked, (e) => e.stage === 'poll' && e.code === 'NotApplied' && /no fee was charged/.test(e.message) && /^[0-9a-f]{64}$/.test(e.hash));
  assert.deepEqual([l.rpc.st.expiredOnApply, l.rpc.st.droppedByBounds, l.rpc.st.landed], [0, 1, 0]);
  assert.equal(l.spent(), 0n);
  // both the simulated and the sent transaction carry the bound: valid up to the ledger the signature expires in
  assert.equal(Number(l.rpc.calls.send[0].ledgerBounds.maxLedger), l.p.validUntilLedger + 1);
});

test('submitLanding: a slow ledger is waited for while the transaction is still valid, through dropped polls', async () => {
  const l = await signedLanding();
  const get = l.rpc.getTransaction;
  let polls = 0;
  l.rpc.getTransaction = async (hash) => {
    if (++polls % 5 === 0) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    return get(hash);
  };
  // 45 polls of 2 s: past the 60 s it used to give up after, well inside the 180 s the transaction is valid for
  const r = await l.submit((n, rpc) => {
    if (n === 45) rpc.closeLedger();
  });
  assert.equal(r.landed.recipient, l.p.recipient);
  assert.deepEqual([l.rpc.st.landed, l.rpc.calls.send.length], [1, 1]);
});

test('submitLanding: past its time bound the transaction is NotApplied; an RPC that never gets there is a Timeout, which says to look; pollAttempts caps the wait', async () => {
  const closeTime = (l, value) => {
    const get = l.rpc.getTransaction;
    l.rpc.getTransaction = async (hash) => ({ ...(await get(hash)), latestLedgerCloseTime: value() });
  };
  const l = await signedLanding();
  let polls = 0;
  const maxTime = () => Number(l.rpc.calls.send[0].timeBounds.maxTime);
  closeTime(l, () => String(maxTime() + (polls >= 7 ? 1 : 0))); // the RPC sends seconds as a string
  await assert.rejects(l.submit(() => polls++), (e) => e.code === 'NotApplied' && /time bound/.test(e.message));
  assert.equal(polls, 7, 'a ledger closed at the bound itself may still hold it');

  const stuck = await signedLanding();
  let waited = 0;
  await assert.rejects(stuck.submit(() => waited++), (e) => e.code === 'Timeout' && /not seen after 120 polls/.test(e.message));
  assert.equal(waited * 2, 240, 'the 180 s the transaction is valid for, and a minute more');

  const capped = await signedLanding();
  await assert.rejects(capped.submit(() => {}, { pollAttempts: 3 }), (e) => e.code === 'Timeout' && /after 3 polls/.test(e.message));
});

test('confirmLanding: the ledger before the bound is still open, the bound itself is not; every latest ledger is reported', async () => {
  let latestLedger = 99;
  const seen = [];
  const server = { getTransaction: async () => ({ status: 'NOT_FOUND', latestLedger }) };
  const ask = (pollAttempts) => confirmLanding({ server, hash: 'ab'.repeat(32), maxLedger: 100, pollAttempts, sleep: async () => {}, onLedger: (x) => seen.push(x) });
  await assert.rejects(ask(4), { code: 'Timeout' });
  latestLedger = 100;
  await assert.rejects(ask(4), { code: 'NotApplied' });
  assert.deepEqual(seen, [99, 99, 99, 99, 100]);
});
