// Testnet's state passed its target size on 2026-12-22, and the network's rent rate, most of what a landing costs,
// then climbs by the hour. These tests run the relayer and the page's own flow on a fake testnet with that cost
// model, from 0.02 XLM a landing to the most a transaction can declare: the visitor signs once, is asked nothing, and
// the relayer still covers what it pays.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_TX_FEE_STROOPS, measuredNetworkFeeCap } from '../../../packages/sdk/src/quote.mjs';
import { TOPUP_FAIL_XLM, TOPUP_WARN_XLM, topUpLevels } from '../../../scripts/topup.mjs';
import { keeperLanding } from '../keeper.mjs';
import { PINNED, XLM, circleKp, rehearsalKp, simRelayer } from './sim.mjs';

const MINUTE = 60_000;
/**
 * Resource fees (stroops) at a rent rate, fitted on testnet on 2026-12-22 (rates 7,012 to 9,885): what is not rent,
 * then stroops per unit of the rate for the signed landing and for the recording simulation, which charges the
 * recipient's nonce entry to the maximum lifetime (109.2 more).
 */
const MODEL = {
  rehearsal: { fixed: 33_900, landing: 14.3, recording: 123.5 },
  circle: { fixed: 50_000, landing: 15.8, recording: 125 },
};
const declared = (name, rate) => Math.ceil(MODEL[name].landing * rate) + MODEL[name].fixed;
const recorded = (name, rate) => Math.ceil(MODEL[name].recording * rate) + MODEL[name].fixed;
/** The rate at which a landing on `name` declares `xlm` in all (with its 323 stroops of inclusion fee and padding). */
const rateFor = (name, xlm) => (xlm * 1e7 - 323 - MODEL[name].fixed) / MODEL[name].landing;
const isCircle = (parsed) => parsed.sourceDomain === 6 && parsed.destinationCaller !== '0'.repeat(64);

const sims = [];
after(() => sims.forEach((s) => s.clock.stop()));
/** A relayer on a fake testnet whose costs follow `net.rate`. */
async function network(rate, opts = {}) {
  const net = { rate };
  const s = simRelayer(opts);
  sims.push(s);
  const nameOf = (parsed) => (isCircle(parsed) ? 'circle' : 'rehearsal');
  s.rpc.st.recordFee = (parsed) => recorded(nameOf(parsed), net.rate);
  s.rpc.st.enforceFee = (_n, parsed) => declared(nameOf(parsed), net.rate);
  await s.clock.runUntil(s.clock.now() + 1000);
  return { s, net };
}
let ips = 0;
const newIp = () => `203.0.${113 + Math.floor(ips / 250)}.${(ips++ % 250) + 1}`;
/** One visitor's landing through the page's flow, the clock moved on until it is answered. */
async function visit(s, instance, opts = {}) {
  const p = s.pageLanding(newIp(), { instance, ...opts });
  await s.clock.runUntil(s.clock.now() + MINUTE);
  return p;
}
/**
 * Three landings at a low rent, so the relayer has its own to go by. (The very first may be re-quoted once: with no
 * landing behind it and little rent, neither the median nor an eighth of the recording simulation says enough.)
 */
async function history(s, net, instance) {
  net.rate = rateFor(instance, 0.0176);
  for (let i = 0; i < 3; i++) {
    assert.equal((await visit(s, instance)).ok, true);
    await s.clock.runUntil(s.clock.now() + 20 * MINUTE);
  }
}
const landingsSent = (s) => s.rpc.calls.send.filter((tx) => tx.operations[0].type === 'invokeHostFunction');
/** What the page and the relayer agreed on: signed once, asked nothing, quoted over the cost and under the page's cap. */
function assertOneSignature(s, r, label) {
  assert.equal(r.ok, true, `${label}: ${r.err?.code} ${r.err?.message}`);
  assert.deepEqual([r.asked.length, r.out.rounds.length], [0, 1], label);
  const { networkFeeStroops, networkFeeParts } = r.out.rounds[0].prep.terms.breakdown;
  const fee = BigInt(landingsSent(s).at(-1).fee);
  assert.ok(BigInt(networkFeeStroops) >= fee, `${label}: quoted ${networkFeeStroops}, declared ${fee}`);
  assert.ok(BigInt(networkFeeStroops) <= measuredNetworkFeeCap({ measuredResourceFee: fee - 323n, floor: 150_000n }).cap, label);
  return { quoted: BigInt(networkFeeStroops), fee, basis: networkFeeParts.basis };
}

test('a landing at 0.02, 1, 10, 50, 115, 225 and 400 XLM of network fee, the relayer\'s own landings all from before the climb: one signature each, rehearsal and Circle', async () => {
  for (const xlm of [0.02, 1, 10, 50, 115, 225, 400]) {
    const { s, net } = await network(rateFor('rehearsal', 0.0176));
    for (const instance of ['rehearsal', 'circle']) await history(s, net, instance);
    for (const instance of ['rehearsal', 'circle']) {
      net.rate = rateFor(instance, xlm);
      // 100 USDC on the Circle side, near the median first arrival on mainnet, and the rehearsal's own 100 TESTUSD
      const { quoted, fee } = assertOneSignature(s, await visit(s, instance, { amount6: 100_000_000n }), `${xlm} XLM, ${instance}`);
      assert.ok(Math.abs(Number(fee) / 1e7 - xlm) < 1e-3, `${instance} declared ${fee}`);
      assert.ok(quoted <= MAX_TX_FEE_STROOPS);
    }
  }
});

test('a climb that doubles the cost between consecutive landings, from 0.0176 XLM to over 400: nobody is asked to sign twice', async () => {
  for (const instance of ['rehearsal', 'circle']) {
    const { s, net } = await network(rateFor(instance, 0.0176));
    await history(s, net, instance);
    for (let i = 0; i < 7; i++) {
      assertOneSignature(s, await visit(s, instance), `steady ${i}`);
      await s.clock.runUntil(s.clock.now() + 14 * MINUTE);
    }
    const bases = new Set();
    let landings = 0;
    for (let xlm = 0.0352; xlm < 429; xlm *= 2) {
      net.rate = rateFor(instance, xlm);
      bases.add(assertOneSignature(s, await visit(s, instance, { amount6: 100_000_000n }), `${instance} at ${xlm} XLM`).basis);
      landings++;
      await s.clock.runUntil(s.clock.now() + 14 * MINUTE);
    }
    assert.equal(landings, 14);
    assert.ok(bases.has('recording')); // the median of the last ten landings would have been far too low
  }
});

test('the network\'s own first step, about 3.7 times the cost in one five-minute window: the landings on both sides of it go through; one signed across it is asked once, for what the network asks', async () => {
  const { s, net } = await network(rateFor('rehearsal', 0.0176));
  await history(s, net, 'rehearsal');
  net.rate *= 4.6; // 0.0176 -> 0.065 XLM
  assertOneSignature(s, await visit(s, 'rehearsal'), 'after the step');
  // quoted before a second such step and signed after it (the step falls between the two recording simulations and the signature)
  const old = net.rate;
  let records = 0;
  s.rpc.st.recordFee = () => recorded('rehearsal', ++records <= 2 ? old : old * 3.7);
  net.rate = old * 3.7;
  const r = await visit(s, 'rehearsal');
  assert.equal(r.ok, true, r.err?.message);
  assert.deepEqual([r.asked.length, r.out.rounds.length], [1, 2]);
});

test('an hour of visitors at 225 and at 400 XLM a landing: the account is topped up while it can still pay for 20 landings, and never runs dry', async () => {
  for (const xlm of [225, 400]) {
    const { s } = await network(rateFor('rehearsal', xlm), { xlm: { rehearsal: 2_100n * XLM } }); // just over the usual top-up threshold
    const me = rehearsalKp.publicKey();
    for (let i = 0; i < 30; i++) {
      assertOneSignature(s, await visit(s, 'rehearsal'), `${xlm} XLM, visitor ${i}`);
      await s.clock.runUntil(s.clock.now() + MINUTE);
    }
    assert.ok(s.st.friendbot.length >= 1);
    assert.ok(s.st.lowest.get(me) > BigInt(xlm) * XLM, `lowest ${s.st.lowest.get(me)}`);
    assert.equal(s.rpc.st.expiredOnApply + s.rpc.st.droppedByBounds, 0);
  }
});

test('Friendbot down while a landing costs 400 XLM: the instance stops before anything is signed, with enough left for what it already accepted; the other goes on', async () => {
  const { s, net } = await network(rateFor('rehearsal', 400), { xlm: { rehearsal: 2_100n * XLM }, friendbotDown: true });
  const results = [];
  for (let i = 0; i < 6; i++) results.push(await visit(s, 'rehearsal'));
  const landed = results.filter((r) => r.ok).length;
  assert.equal(landed, 4); // 401.6 each: 1,698.4, 1,296.8, 895.2, then 493.6, under twice what a landing costs
  for (const r of results.slice(landed)) assert.deepEqual([r.err.status, r.err.code, r.err.released], [503, 'RelayerLow', undefined]);
  assert.ok(s.rpc.st.xlm.get(rehearsalKp.publicKey()) > 0n);
  net.rate = rateFor('circle', 400);
  assertOneSignature(s, await visit(s, 'circle', { amount6: 100_000_000n }), 'circle');
  assert.ok(s.rpc.st.xlm.get(circleKp.publicKey()) > 9_000n * XLM);
});

test('Friendbot down and 12 landings at 400 XLM submitted at once: only those the account can pay for are sent, and it never goes below zero', async () => {
  const { s } = await network(rateFor('rehearsal', 400), { xlm: { rehearsal: 2_100n * XLM }, friendbotDown: true });
  const all = Promise.all(Array.from({ length: 12 }, () => s.pageLanding(newIp(), { instance: 'rehearsal' })));
  await s.clock.runUntil(s.clock.now() + 3 * MINUTE);
  const results = await all;
  const landed = results.filter((r) => r.ok).length;
  assert.equal(landed, 5); // 401.6 each: 2,008 of the 2,100
  // the rest signed, passed every check, and were told that nothing was sent
  for (const r of results.filter((x) => !x.ok)) assert.deepEqual([r.err.status, r.err.code, r.err.sent], [503, 'RelayerLow', false]);
  assert.equal(new Set(landingsSent(s).map((tx) => tx.hash().toString('hex'))).size, landed); // each may be sent again until it is in a ledger
  assert.ok(s.st.lowest.get(rehearsalKp.publicKey()) >= 0n, `lowest ${s.st.lowest.get(rehearsalKp.publicKey())}`);
});

test('past what a transaction can declare (429.4967295 XLM) nothing can land: refused before the relayer signs, and nothing is sent', async () => {
  const { s } = await network(rateFor('rehearsal', 431));
  const r = await visit(s, 'rehearsal');
  assert.equal(r.ok, false);
  assert.deepEqual([r.err.status, r.err.code, r.err.sent ?? false], [503, 'NetworkFeeTooHigh', false]);
  assert.equal(s.rpc.calls.send.length, 0);
});

test("the keeper's own landing covers its cost at every step of the climb, on its first try", async () => {
  const { s, net } = await network(rateFor('rehearsal', 0.0176), { paced: false });
  const upstream = async (url, init) => (String(url) === 'https://soroban-testnet.stellar.org' ? s.publicRpc.fetchImpl(url, init) : s.horizon.fetchImpl(url, init));
  for (const xlm of [0.0176, 1, 10, 50, 115, 225, 400]) {
    net.rate = rateFor('rehearsal', xlm);
    const p = keeperLanding({ api: s.apiFor(newIp()), pinned: PINNED, fetchImpl: upstream });
    await s.clock.runUntil(s.clock.now() + MINUTE);
    const r = await p;
    assert.deepEqual([r.amount, r.attempts, r.signatures], ['100', 1, 1], `${xlm} XLM`);
  }
});

test('topUpLevels: the two fixed thresholds until 20 (or 2) landings cost more, then those', () => {
  const at = (xlm) => topUpLevels(BigInt(Math.round(xlm * 1e7)));
  const levels = (warn, fail) => ({ warn: BigInt(warn) * XLM, fail: BigInt(fail) * XLM });
  assert.deepEqual(topUpLevels(), levels(TOPUP_WARN_XLM, TOPUP_FAIL_XLM));
  assert.deepEqual(at(1.62), levels(2_000, 200));
  assert.deepEqual(at(100), levels(2_000, 200));
  assert.deepEqual(at(101), levels(2_020, 202));
  assert.deepEqual(at(401.6), { warn: 80_320_000_000n, fail: 8_032_000_000n });
  // one Friendbot account (10,000 XLM) lifts an empty one over the threshold at any fee a transaction can declare
  assert.ok(topUpLevels(MAX_TX_FEE_STROOPS + 16_000_000n).warn < 10_000n * XLM);
});
