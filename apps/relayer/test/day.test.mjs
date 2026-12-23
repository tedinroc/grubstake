// A whole simulated day of the attacker at its budget (16 IPv4 addresses, four IPv6 /48s, 10 real Circle
// attestations an hour) against the relayer on the fake testnet in virtual time (sim.mjs), with honest
// visitors landing through the page's own flow all along. Its own file: it is the slowest test (tens of
// seconds), and node --test runs files side by side.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { HORIZON_TESTNET, TOPUP_EVERY_MS } from '../server.mjs';
import { XLM, circleKp, rehearsalKp, simRelayer } from './sim.mjs';

const HOUR = 3_600_000;
const V4 = Array.from({ length: 16 }, (_, i) => `198.51.100.${i + 1}`);
const NETS = [0xa1, 0xa2, 0xa3, 0xa4];
let hostN = 0;
const v6 = (net) => `2001:db8:${net.toString(16)}:${(++hostN % 65536).toString(16)}::1`;
let honestN = 0;
const honestIp = () => {
  honestN++;
  return `100.64.${Math.floor(honestN / 250)}.${(honestN % 250) + 1}`;
};
const histogram = (list) => {
  const out = {};
  for (const x of list) out[x] = (out[x] ?? 0) + 1;
  return out;
};
let s;
after(() => {
  s?.clock.stop();
  for (const [, m] of s?.logs ?? []) for (const k of [circleKp, rehearsalKp]) assert.ok(!String(m).includes(k.secret()), 'a log line carried a relayer secret');
});

/**
 * One hour of the attacker at its budget, starting at `hs`, in one of four patterns: 'landings' (every
 * landing it may make, rehearsal and Circle, at once at the start, and every session it may hold), 'refusals'
 * (every refused submission it may make, at once), 'armed' (as 'landings', but each group's 2 most waiting
 * prepared from 2.5 minutes in, held back, and signed and sent all together at 5:55, just before an honest
 * visitor's at 6:00, the rest of its landings right after), 'spread' (all of it spread over the hour). Every
 * hour also every read it may make.
 * Prepares told 503 or TooManySessions are asked again after their Retry-After.
 */
function attackHour(s, hs, pattern, results) {
  const { clock } = s;
  const hourEnd = hs + HOUR;
  const acts = [];
  const visit = (what, ip, opts = {}) => acts.push(() => s.scriptVisit(typeof ip === 'function' ? ip() : ip, { ...opts, retryUntil: hourEnd - 15 * 60_000 }).then((r) => results.push([what, r])));
  const reader = Keypair.random().publicKey();
  const read = (ip) => acts.push(() => s.req(`/api/account/${reader}`, { ip: typeof ip === 'function' ? ip() : ip }).then((r) => results.push(['read', { stage: 'read', ...r }])));
  const armed = pattern === 'armed' ? 2 : 0;
  const armedAt = (ip) =>
    clock
      .sleep(hs + 150_000 - clock.now())
      .then(() => s.scriptVisit(typeof ip === 'function' ? ip() : ip, { mode: 'hold', retryUntil: hs + 330_000 }))
      .then(async (r) => {
        if (r.stage === 'held') {
          await clock.sleep(hs + 355_000 - clock.now());
          r = await s.submitPrepared({ ip: r.ip, kp: r.kp, prepared: r.body });
        }
        results.push(['armed', r]);
      });
  const late = [];
  // in the armed hour the rest of its landings come right after the burst, with the honest visitor's
  const land = (ip) =>
    pattern === 'armed'
      ? late.push(clock.sleep(hs + 356_000 - clock.now()).then(() => s.scriptVisit(typeof ip === 'function' ? ip() : ip, { retryUntil: hourEnd - 15 * 60_000 })).then((r) => results.push(['land', r])))
      : visit('land', ip);
  for (const a of V4) {
    if (pattern !== 'refusals') for (let i = 0; i < 5 - armed; i++) land(a);
    for (let i = 0; i < armed; i++) late.push(armedAt(a));
    if (pattern === 'refusals' || pattern === 'spread') for (let i = 0; i < 20; i++) visit('badsig', a, { mode: 'badsig' });
    for (let i = 0; i < 5; i++) visit('hold', a, { mode: 'hold' });
    for (let i = 0; i < 60; i++) read(a);
  }
  for (const a of V4.slice(0, 10)) visit('circle', a, { instance: 'circle' });
  for (const net of NETS) {
    const ip = () => v6(net);
    if (pattern !== 'refusals') for (let i = 0; i < 10 - armed; i++) land(ip);
    for (let i = 0; i < armed; i++) late.push(armedAt(ip));
    if (pattern === 'refusals' || pattern === 'spread') for (let i = 0; i < 40; i++) visit('badsig', ip, { mode: 'badsig' });
    for (let i = 0; i < 20; i++) visit('hold', ip, { mode: 'hold' });
    for (let i = 0; i < 120; i++) read(ip);
  }
  return [...acts.map((a, j) => clock.sleep(hs - clock.now() + (pattern === 'spread' ? Math.floor((j * 45 * 60_000) / acts.length) : 0)).then(a)), ...late];
}

test('a day at the budget: every hour the attacker uses everything it has (16 IPv4 addresses, four /48s, 10 Circle attestations); every honest visitor lands within 3 minutes of pressing Land (at most one short wait, told before signing), a returning one (5 landings an hour from one address) too; every honest Circle landing lands; no signature is released that is then not sent; the relayer accounts never run low', async () => {
  const HOURS = 24;
  s = simRelayer({ xlm: { rehearsal: 2_100n * XLM, circle: 2_050n * XLM } });
  const { clock } = s;
  const start = clock.now();
  // what the relayer asks of its upstream services (the testnet RPC and Horizon) under all of it: every call it
  // makes on the fake RPC (the tab's own simulations apart), and the most in any hour (sampled each minute)
  let rpcCalls = 0;
  for (const k of ['getLatestLedger', 'getAccount', 'simulateTransaction', 'sendTransaction', 'getTransaction']) {
    const f = s.rpc[k].bind(s.rpc);
    s.rpc[k] = (...args) => {
      if (!(k === 'simulateTransaction' && args[3]?.peek)) rpcCalls++;
      return f(...args);
    };
  }
  const peak = { horizon: 0, rpc: 0 };
  clock.every(60_000, () => {
    peak.horizon = Math.max(peak.horizon, s.app.budgets.horizon.used());
    peak.rpc = Math.max(peak.rpc, s.app.budgets.rpc.used());
  });
  const attack = [];
  const honest = [];
  const circle = [];
  const all = [];
  const returning = [];
  const regular = '100.66.0.1'; // a returning visitor: every 12 minutes from one address, its 5 an hour
  // Its 5 an hour are counted over a rolling hour, from when each landing joined the send queue: when the first
  // landing of an hour took longer to get there than the next hour's first (the attacker's burst at the start of
  // some hours), the next hour's is told to wait those few seconds (429, the landing limit). It waits once, as
  // the page tells it, and asks again; that wait counts as its one wait, and the 3 minutes run from the first press.
  const returningLanding = async () => {
    const t0 = clock.now();
    const r = await s.pageLanding(regular);
    if (r.ok || !(r.err?.status === 429 && r.err?.bucket === 'land' && r.err.retryAfterSec <= 120)) return r;
    await clock.sleep(r.err.retryAfterSec * 1000);
    const again = await s.pageLanding(regular);
    return { ...again, ms: clock.now() - t0, busy: [r.err.retryAfterSec, ...again.busy], limitWait: r.err.retryAfterSec };
  };
  const patterns = ['landings', 'refusals', 'armed', 'spread'];
  for (let h = 0; h < HOURS; h++) {
    const hs = start + h * HOUR;
    all.push(...attackHour(s, hs, patterns[h % patterns.length], attack));
    for (let j = 0; j < 5; j++) {
      all.push(clock.sleep(hs + 30_000 + j * 720_000 - clock.now()).then(returningLanding).then((r) => returning.push({ h, j, ...r })));
    }
    // honest visitors: right after the attacker's burst, a minute later, then every 6 minutes
    for (const offset of [3_000, 62_000, ...Array.from({ length: 9 }, (_, j) => (j + 1) * 360_000)]) {
      all.push(clock.sleep(hs + offset - clock.now()).then(() => s.pageLanding(honestIp())).then((r) => honest.push({ h, offset, ...r })));
    }
    all.push(clock.sleep(hs + 5_000 - clock.now()).then(() => s.pageLanding(honestIp(), { instance: 'circle' })).then((r) => circle.push({ h, ...r })));
  }
  await clock.runUntil(start + HOURS * HOUR + 30 * 60_000);
  await Promise.all(all);

  // honest visitors
  assert.equal(honest.length, HOURS * 11);
  const failed = honest.filter((x) => !x.ok);
  assert.deepEqual(failed.map((x) => `${x.h}h+${x.offset / 1000}s: ${x.err?.message}`), []);
  const worst = Math.max(...honest.map((x) => x.ms));
  assert.ok(worst <= 180_000, `slowest honest landing ${worst / 1000}s`);
  assert.ok(honest.every((x) => x.busy.length <= 1));
  // the returning visitor: every one of its 5 an hour landed, as fast
  assert.equal(returning.length, HOURS * 5);
  assert.deepEqual(returning.filter((x) => !x.ok).map((x) => `${x.h}h #${x.j}: ${x.err?.message}`), []);
  const worstReturning = Math.max(...returning.map((x) => x.ms));
  assert.ok(worstReturning <= 180_000, `slowest returning landing ${worstReturning / 1000}s`);
  assert.ok(returning.every((x) => x.busy.length <= 1));
  // the armed bursts were sent (each hour of that pattern: most of the 40 got in and landed)
  const armedSent = attack.filter(([what, r]) => what === 'armed' && r.stage === 'submit' && r.status === 200).length;
  assert.ok(armedSent >= (HOURS / patterns.length) * 30, `armed landings sent ${armedSent}`);
  assert.equal(circle.length, HOURS);
  assert.deepEqual(circle.filter((x) => !x.ok).map((x) => `${x.h}h: ${x.err?.message}`), []);
  assert.ok(Math.max(...circle.map((x) => x.ms)) <= 180_000);
  // no signature released and then not sent: nothing expired in the queue or on the ledger, no submission
  // refused for capacity after its signature left (the attacker's own over-limit submissions aside)
  const submits = attack.filter(([, r]) => r.stage === 'submit').map(([what, r]) => `${what} ${r.status} ${r.body.code ?? ''}`.trim());
  const hist = histogram(submits);
  assert.ok(!submits.some((x) => /ExpiredInQueue|Busy|RelayerLow|SendUncertain|Timeout/.test(x)), JSON.stringify(hist));
  assert.deepEqual([s.rpc.st.expiredOnApply, s.rpc.st.droppedByBounds], [0, 0]);
  // upstream requests (the relayer's; the page's own go from the visitor's browser): every one counted on the
  // budgets, and in no hour more than they allow (docs/relayer-limits.md, Upstream requests)
  const { horizon, rpc } = s.app.budgets;
  assert.equal(s.horizon.calls.filter((u) => String(u).startsWith(HORIZON_TESTNET)).length, horizon.stats.own + horizon.stats.visitor);
  assert.equal(rpcCalls, rpc.stats.own + rpc.stats.visitor + rpc.stats.landing);
  assert.ok(peak.horizon <= horizon.perHour && peak.rpc <= rpc.perHour, JSON.stringify(peak));
  if (process.env.UPSTREAM_REPORT) {
    console.log(
      JSON.stringify({
        peak,
        perHour: { horizon: Math.round(s.horizon.calls.length / (HOURS + 0.5)), rpc: Math.round(rpcCalls / (HOURS + 0.5)) },
        horizon: horizon.stats,
        rpc: rpc.stats,
        honestWorstSec: worst / 1000,
        returningWorstSec: worstReturning / 1000,
        returningLimitWaits: returning.filter((x) => x.limitWait).map((x) => `${x.h}h #${x.j}: ${x.limitWait}s`),
        circleWorstSec: Math.max(...circle.map((x) => x.ms)) / 1000,
      }),
    );
  }
  // the attacker landed what its limits allow, no more
  const landed = attack.filter(([what, r]) => what === 'land' && r.status === 200).length;
  assert.ok(landed <= HOURS * 120 && landed >= HOURS * 40, `attacker landings ${landed}`);
  // the relayer accounts: topped up by themselves, never under 1,500 XLM, never paused
  const lowest = Object.fromEntries([...s.st.lowest].map(([g, v]) => [g, Number(v / XLM)]));
  assert.ok(lowest[rehearsalKp.publicKey()] >= 1_500, JSON.stringify(lowest));
  assert.ok(lowest[circleKp.publicKey()] >= 1_500, JSON.stringify(lowest));
  const topUps = s.st.topUpAt.filter(([g]) => g === rehearsalKp.publicKey()).map(([, t]) => t);
  assert.ok(topUps.length >= 1);
  for (let i = 1; i < topUps.length; i++) assert.ok(topUps[i] - topUps[i - 1] >= TOPUP_EVERY_MS);
  assert.ok(!s.logs.some(([, m]) => /internal error/.test(m)));
});
