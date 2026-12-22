// The rehearsal keeper (keeper.mjs): its settings, its decisions with fakes (idle or recent landing, visitor work,
// draining, admission, balance, backoff and its cap, one landing at a time, stop), the ArrivalTooSmall retry and the
// rehearsal-only guard on the fake testnet (sim.mjs), and, on real loopback sockets, that its requests count under
// their own key and never take a visitor's tokens; SIGTERM stops it in the process. Nothing reaches a network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { fmt7, landFlow, neededArrival7 } from '../../../packages/sdk/src/page.mjs';
import { renderPinned } from '../../../scripts/pin-deployment.mjs';
import { suggestRehearsal7 } from '../../web/ui-state.mjs';
import {
  KEEPER_BACKOFF_MAX_MS,
  KEEPER_BACKOFF_MS,
  KEEPER_CHECK_MIN_MAX,
  KEEPER_CLIENT,
  KEEPER_HEADER,
  KEEPER_OPEN_PATIENCE,
  KeeperSkip,
  TIMER_MAX_MS,
  assertRehearsalPin,
  createKeeper,
  keeperBackoffMs,
  keeperDecision,
  keeperErrorText,
  keeperLanding,
  keeperSettings,
} from '../keeper.mjs';
import { CONNECT_RATE_PER_CLIENT, ROOT, clientKeyOf, isLoopback, keeperBaseFor, makePriceSource, openFrontDoor, operatorView, startRelayer } from '../server.mjs';
import { DEPLOYMENTS, PINNED, circleKp, rehearsalKp, simRelayer, virtualClock } from './sim.mjs';

const closers = [];
after(async () => {
  for (const c of closers.reverse()) await c();
});
const realClock = () => ({ now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), every: () => {}, runUntil: async () => {}, idle: async () => {}, stop: () => {}, pending: () => 0 });
const MIN = 60_000;
const show = (x) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
const T0 = Date.parse('2026-12-30T08:00:00Z');
const XLM = 10_000_000n;

// ---------------------------------------------------------------- settings

test('keeperSettings: off unless KEEPER_IDLE_MIN is a positive number (unset by default); KEEPER_CHECK_MIN 10 by default; floors', () => {
  assert.deepEqual(keeperSettings({}), { enabled: false, set: false, idleMin: null, checkMin: null, reason: 'KEEPER_IDLE_MIN is not set', note: null });
  assert.equal(keeperSettings({ KEEPER_IDLE_MIN: '' }).enabled, false);
  assert.equal(keeperSettings({ KEEPER_IDLE_MIN: '  ' }).set, false);
  for (const v of ['0', '-5', 'abc', '1e3', 'Infinity', '150min', '0.0']) {
    const s = keeperSettings({ KEEPER_IDLE_MIN: v });
    assert.deepEqual([s.enabled, s.set], [false, true], v);
    assert.match(s.reason, /^KEEPER_IDLE_MIN is not a positive number of minutes/, v);
  }
  assert.deepEqual(keeperSettings({ KEEPER_IDLE_MIN: '150' }), { enabled: true, set: true, idleMin: 150, checkMin: 10, reason: null, note: null });
  assert.deepEqual(keeperSettings({ KEEPER_IDLE_MIN: 150 }).idleMin, 150);
  assert.deepEqual([keeperSettings({ KEEPER_IDLE_MIN: '1', KEEPER_CHECK_MIN: '0.25' }).idleMin, keeperSettings({ KEEPER_IDLE_MIN: '1', KEEPER_CHECK_MIN: '0.25' }).checkMin], [1, 0.25]);
  assert.equal(keeperSettings({ KEEPER_IDLE_MIN: '0.2' }).idleMin, 1, 'at least a minute');
  assert.equal(keeperSettings({ KEEPER_IDLE_MIN: '5', KEEPER_CHECK_MIN: '0.01' }).checkMin, 0.1, 'at least 6 s between looks');
  const bad = keeperSettings({ KEEPER_IDLE_MIN: '150', KEEPER_CHECK_MIN: 'often' });
  assert.deepEqual([bad.enabled, bad.checkMin], [true, 10]);
  assert.match(bad.note, /^KEEPER_CHECK_MIN is not a positive number of minutes \("often"\): 10 used$/);
  // at most a day between looks: a longer wait would not fit a timer (Node fires one over 2^31-1 ms after 1 ms)
  assert.equal(KEEPER_CHECK_MIN_MAX, 1440);
  assert.deepEqual([keeperSettings({ KEEPER_IDLE_MIN: '150', KEEPER_CHECK_MIN: '1440' }).checkMin, keeperSettings({ KEEPER_IDLE_MIN: '150', KEEPER_CHECK_MIN: '1440' }).note], [1440, null]);
  for (const v of ['1440.5', '40000', '100000', '99999999999999999999']) {
    const big = keeperSettings({ KEEPER_IDLE_MIN: '150', KEEPER_CHECK_MIN: v });
    assert.deepEqual([big.enabled, big.checkMin], [true, 1440], v);
    assert.match(big.note, /^KEEPER_CHECK_MIN is more than a day \(".*"\): 1440 used$/, v);
    assert.ok(big.checkMin * 60_000 * 1.2 <= TIMER_MAX_MS, v);
  }
});

test('keeperBackoffMs: 60 min after the first failure, doubled for each further one, at most 6 h', () => {
  assert.deepEqual([KEEPER_BACKOFF_MS, KEEPER_BACKOFF_MAX_MS], [60 * MIN, 360 * MIN]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 50].map((k) => keeperBackoffMs(k) / MIN), [0, 60, 120, 240, 360, 360, 360]);
});

// ---------------------------------------------------------------- decisions

/** The relayer's state as keeperView gives it: idle, history read, newest landing `ageMin` old (null: none), 10,000 XLM. */
function view({ ageMin = 200, known = true, work = {}, near = null, stroops = 10_000n * XLM, topping = false, draining = false } = {}) {
  const w = { preparing: 0, open: 0, submitted: 0, queued: 0, taking: 0, requests: 0, ...work };
  w.total = w.preparing + w.open + w.submitted + w.queued + w.taking + w.requests;
  return {
    draining,
    work: w,
    near,
    balance: { stroops, warnStroops: 2_000n * XLM, topping },
    newest: { at: ageMin === null ? null : T0 - ageMin * MIN, hash: ageMin === null ? null : 'ab'.repeat(32), ledger: 1, known },
  };
}
const decide = (v, extra = {}) => keeperDecision({ now: T0, idleMs: 150 * MIN, view: v, ...extra });

test('keeperDecision: lands only when the newest landing is older than the threshold (or there is none) and nothing else holds it back', () => {
  assert.deepEqual(decide(view({ ageMin: 151 })), { land: true });
  assert.deepEqual(decide(view({ ageMin: null })), { land: true }, 'no landing on the contract at all: idle');
  assert.deepEqual(decide(view({ ageMin: 150 })), { land: true }, 'exactly the threshold');
  const recent = decide(view({ ageMin: 149 }));
  assert.deepEqual([recent.land, recent.reason, recent.detail], [false, 'recent-landing', 'the newest landing is 149 min old, under 150 min']);
  assert.equal(decide(view({ ageMin: 0 })).reason, 'recent-landing');
  // the history never read: not known whether anyone landed lately
  assert.equal(decide(view({ known: false })).reason, 'history-unknown');
  assert.equal(decide({ ...view(), newest: null }).reason, 'history-unknown');
  assert.equal(decide(null).reason, 'history-unknown');
});

test('keeperDecision: lowest priority: visitor work, draining, admission near its limit, low or unknown balance, backoff, its own landing, the daily fuse', () => {
  for (const k of ['preparing', 'open', 'submitted', 'queued', 'taking', 'requests']) {
    const d = decide(view({ work: { [k]: 1 } }));
    assert.deepEqual([d.land, d.reason], [false, 'visitor-busy'], k);
  }
  assert.match(decide(view({ work: { submitted: 1, queued: 2 } })).detail, /^visitor work in progress or queued \(1 landings submitted, 2 queued\)$/);
  // open sessions alone (quotes being read, nothing signed) hold it back only while the newest landing is younger than
  // twice the threshold: sessions held open one after another never keep it from landing for good
  assert.equal(KEEPER_OPEN_PATIENCE, 2);
  assert.equal(decide(view({ ageMin: 299, work: { open: 3 } })).reason, 'visitor-busy');
  assert.deepEqual(decide(view({ ageMin: 300, work: { open: 3 } })), { land: true });
  assert.deepEqual(decide(view({ ageMin: null, work: { open: 1 } })), { land: true }, 'no landing on the contract at all');
  for (const k of ['preparing', 'submitted', 'queued', 'taking', 'requests']) {
    assert.equal(decide(view({ ageMin: 10_000, work: { open: 1, [k]: 1 } })).reason, 'visitor-busy', `${k}: always first, whatever the age`);
    assert.equal(decide(view({ ageMin: null, work: { [k]: 1 } })).reason, 'visitor-busy', k);
  }
  assert.equal(decide({ ...view(), work: undefined }).reason, 'visitor-busy', 'no word on the work: not idle');
  assert.equal(decide(view({ draining: true })).reason, 'draining');
  assert.equal(decide(view(), { draining: true }).reason, 'draining');
  const near = decide(view({ near: 'testnet Horizon asked the relayer to slow down' }));
  assert.deepEqual([near.reason, near.detail], ['admission', 'testnet Horizon asked the relayer to slow down']);
  const low = decide(view({ stroops: 1_999n * XLM, topping: true }));
  assert.deepEqual([low.reason, low.detail], ['low-balance', 'the rehearsal relayer holds 1999 XLM, under the top-up threshold of 2000 (a top-up is running)']);
  assert.equal(decide(view({ stroops: 2_000n * XLM })).land, true, 'at the threshold: the top-up caught up');
  assert.equal(decide(view({ stroops: null })).reason, 'balance-unknown');
  assert.equal(decide(view({ stroops: null })).detail, "the rehearsal relayer's XLM is not known (not read yet)");
  // read, but no balance (Horizon has no such account, or the read failed): it says so, without the address
  const noAccount = view({ stroops: null });
  noAccount.balance.error = 'no account on Horizon';
  assert.equal(decide(noAccount).detail, "the rehearsal relayer's XLM is not known (its last read: no account on Horizon)");
  noAccount.balance.error = `Horizon answered 503 for /accounts/${rehearsalKp.publicKey()}`;
  assert.equal(decide(noAccount).detail, "the rehearsal relayer's XLM is not known (its last read: Horizon answered 503 for /accounts/G…)");
  assert.equal(decide(view(), { backoffUntil: T0 + 1 }).reason, 'backoff');
  assert.equal(decide(view(), { backoffUntil: T0 }).land, true);
  assert.equal(decide(view(), { running: true }).reason, 'running');
  assert.equal(decide(view(), { stopped: true }).reason, 'stopped');
  assert.equal(decide(view(), { landedToday: 24 }).reason, 'daily-cap');
  assert.equal(decide(view(), { landedToday: 23 }).land, true);
  // the order: a stopped or draining relayer is said first, then its own state, then the newest landing
  assert.equal(decide(view({ ageMin: 1, work: { open: 1 }, draining: true }), { stopped: true }).reason, 'stopped');
  assert.equal(decide(view({ ageMin: 1, work: { open: 1 } })).reason, 'recent-landing');
});

// ---------------------------------------------------------------- the keeper with fakes

/** A keeper on fake timers: tick() fires the scheduled look; `v` is what the relayer shows; `lands` what it was asked. */
function fakeKeeper({ v = view(), land, settings = { idleMin: 150, checkMin: 10 }, random = () => 0.5 } = {}) {
  const st = { now: T0, timers: [], cleared: 0, lands: 0, logs: [], v };
  const k = createKeeper({
    settings,
    view: async () => (typeof st.v === 'function' ? st.v() : structuredClone(st.v)),
    land: async (x) => {
      st.lands++;
      return land ? land(x, st) : { hash: 'cd'.repeat(32), ledger: 4242, amount: '10', attempts: 1, signatures: 1 };
    },
    now: () => st.now,
    random,
    setTimer: (fn, ms) => {
      const t = { fn, ms, at: st.now + ms };
      st.timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      const i = st.timers.indexOf(t);
      if (i >= 0) st.timers.splice(i, 1);
      st.cleared++;
    },
    log: (m) => st.logs.push(m),
  });
  /** Moves the clock to the next look and runs it. */
  st.tick = async () => {
    const t = st.timers.shift();
    assert.ok(t, 'a look is scheduled');
    st.now = t.at;
    await t.fn();
    return t.ms;
  };
  return { k, st };
}

test('the keeper: idle -> one landing; then recent -> skipped; the status object (no key, no recipient, no secret)', async () => {
  const { k, st } = fakeKeeper();
  k.start();
  assert.equal(st.timers.length, 1);
  assert.equal(st.timers[0].ms, 10 * MIN, 'a look every 10 min (random 0.5: no jitter)');
  assert.match(st.logs[0], /^keeper: on: one test-token rehearsal of its own after 150 min without a landing on the rehearsal contract; a look every 10 min$/);
  await st.tick();
  assert.equal(st.lands, 1);
  const s = k.status();
  assert.deepEqual(Object.keys(s).sort(), ['backoffUntil', 'checkMin', 'consecutiveFailures', 'enabled', 'idleMin', 'instance', 'landedLast24h', 'lastLanded', 'lastResult', 'lastRunAt', 'newestLandingAt', 'nextCheckAt', 'running', 'stopped']);
  assert.deepEqual(
    { ...s, nextCheckAt: typeof s.nextCheckAt },
    {
      enabled: true,
      instance: 'rehearsal',
      idleMin: 150,
      checkMin: 10,
      stopped: false,
      running: false,
      lastRunAt: new Date(T0 + 10 * MIN).toISOString(),
      lastResult: { outcome: 'landed', hash: 'cd'.repeat(32), ledger: 4242, amount: '10', attempts: 1, signatures: 1, at: new Date(T0 + 10 * MIN).toISOString() },
      lastLanded: { at: new Date(T0 + 10 * MIN).toISOString(), hash: 'cd'.repeat(32), ledger: 4242, amount: '10' },
      newestLandingAt: new Date(T0 + 10 * MIN).toISOString(),
      nextCheckAt: 'string',
      consecutiveFailures: 0,
      backoffUntil: null,
      landedLast24h: 1,
    },
  );
  assert.doesNotMatch(JSON.stringify(s), /\b[GS][A-Z2-7]{55}\b/);
  assert.ok(st.logs.some((m) => m === 'keeper: the newest landing on the rehearsal contract is 210 min old: landing one test-token rehearsal of its own'), st.logs.join('\n'));
  assert.ok(st.logs.some((m) => m === `keeper: landed ${'cd'.repeat(32)} in ledger 4242 (10 TESTUSD; 1 signature)`), st.logs.join('\n'));
  // the relayer's history has not listed it yet (still 200 min old): its own landing counts, so the next look skips
  await st.tick();
  assert.equal(st.lands, 1);
  assert.deepEqual([k.status().lastResult.outcome, k.status().lastResult.reason], ['skipped', 'recent-landing']);
  // a skip is logged once per reason, not every look
  await st.tick();
  assert.equal(st.logs.filter((m) => /skipped \(recent-landing\)/.test(m)).length, 1);
});

test('the keeper: a recent landing (a visitor\'s) -> nothing landed; no landing at all on the contract -> one', async () => {
  const { k, st } = fakeKeeper({ v: view({ ageMin: 30 }) });
  k.start();
  for (let i = 0; i < 5; i++) await st.tick();
  assert.equal(st.lands, 0);
  assert.equal(k.status().lastResult.reason, 'recent-landing');
  assert.equal(k.status().newestLandingAt, new Date(T0 - 30 * MIN).toISOString());
  const none = fakeKeeper({ v: view({ ageMin: null }) });
  none.k.start();
  await none.st.tick();
  assert.equal(none.st.lands, 1);
  assert.ok(none.st.logs.some((m) => /no landing on the rehearsal contract yet: landing one/.test(m)));
});

test('the keeper: visitor work in flight or queued, draining, near admission limits, low balance -> skipped, nothing landed, no failure', async () => {
  for (const [v, reason] of [
    [view({ work: { submitted: 1 } }), 'visitor-busy'],
    [view({ work: { queued: 1 } }), 'visitor-busy'],
    [view({ work: { preparing: 1 } }), 'visitor-busy'],
    [view({ draining: true }), 'draining'],
    [view({ near: 'rehearsal: 28 groups have landings waiting, of the 57 it can send in time' }), 'admission'],
    [view({ stroops: 150n * XLM }), 'low-balance'],
    [view({ stroops: null }), 'balance-unknown'],
  ]) {
    const { k, st } = fakeKeeper({ v });
    k.start();
    await st.tick();
    assert.equal(st.lands, 0, reason);
    assert.deepEqual([k.status().lastResult.outcome, k.status().lastResult.reason, k.status().consecutiveFailures], ['skipped', reason, 0], reason);
    assert.equal(st.timers[0].ms, 10 * MIN, `${reason}: the next look in the usual interval`);
  }
});

test('the keeper: a visitor who arrives while it asks for its message goes first (the last look before signing); nothing signed, no failure', async () => {
  let arrived = false;
  const { k, st } = fakeKeeper({
    land: async ({ beforeSign }) => {
      arrived = true; // a visitor prepares meanwhile
      const stop = await beforeSign();
      if (stop) throw new KeeperSkip(stop[0], stop[1]);
      throw new Error('signed although a visitor came');
    },
  });
  st.v = () => view({ work: arrived ? { preparing: 1 } : {} });
  k.start();
  await st.tick();
  assert.equal(st.lands, 1);
  assert.deepEqual([k.status().lastResult.outcome, k.status().lastResult.reason, k.status().consecutiveFailures, k.status().backoffUntil], ['skipped', 'visitor-arrived', 0, null]);
  assert.equal(st.timers[0].ms, 10 * MIN);
  // the relayer draining (503 restarting: no relayer transaction signed or submitted) is a skip too
  const busy = fakeKeeper({ land: async () => Promise.reject(Object.assign(new Error('the relayer is restarting and did not sign or submit a transaction. Try again in 5s'), { status: 503, code: 'Busy', limit: 'restarting', sent: false })) });
  busy.k.start();
  await busy.st.tick();
  assert.deepEqual([busy.k.status().lastResult.reason, busy.k.status().consecutiveFailures, busy.st.timers[0].ms], ['draining', 0, 10 * MIN]);
});

test('the keeper: a landing confirmed meanwhile (a visitor\'s, between its look and its signature) makes its own unneeded: stopped before signing, no failure', async () => {
  let confirmed = false;
  const { k, st } = fakeKeeper({
    land: async ({ beforeSign }) => {
      confirmed = true; // a visitor's landing is confirmed while the keeper asks for its message
      const stop = await beforeSign();
      if (stop) throw new KeeperSkip(stop[0], stop[1]);
      throw new Error('signed although a landing was just confirmed');
    },
  });
  st.v = () => view({ ageMin: confirmed ? 0 : 200 });
  k.start();
  await st.tick();
  assert.equal(st.lands, 1);
  const s = k.status();
  assert.deepEqual([s.lastResult.outcome, s.lastResult.reason, s.consecutiveFailures, s.backoffUntil], ['skipped', 'recent-landing', 0, null]);
  assert.ok(st.logs.some((m) => /^keeper: stopped, nothing sent \(recent-landing\): the newest landing is \d+ min old, under 150 min$/.test(m)), st.logs.join('\n'));
});

test('the keeper: a refusal by its own relayer that lasts (429, 503 Busy, NetworkFeeAboveQuote) is a failure: it waits 60 min, doubled, and never reruns the flow at every look', async () => {
  const refusals = [
    { status: 429, code: 'RateLimited', limit: 'requests', retryAfterSec: 2 },
    { status: 503, code: 'Busy', limit: 'upstream', retryAfterSec: 30, sent: false },
    { status: 503, code: 'NetworkFeeAboveQuote', sent: false },
  ];
  for (const r of refusals) {
    const { k, st } = fakeKeeper({ land: async () => Promise.reject(Object.assign(new Error(`refused (${r.code}): nothing was sent`), r)) });
    k.start();
    const waits = [];
    for (let i = 0; i < 4; i++) waits.push((await st.tick()) / MIN);
    assert.deepEqual(waits, [10, 60, 120, 240], r.code);
    assert.equal(st.lands, 4, r.code);
    const s = k.status();
    assert.deepEqual([s.lastResult.outcome, s.lastResult.code, s.consecutiveFailures], ['failed', r.code, 4], r.code);
    assert.equal(st.timers[0].ms, 360 * MIN, `${r.code}: the next try after 6 h`);
  }
});

test('the keeper: its looks are never further apart than a timer keeps (a too long interval never turns into a 1 ms loop)', async () => {
  for (const checkMin of [1440, 40_000, 100_000, Number.MAX_SAFE_INTEGER]) {
    const { k, st } = fakeKeeper({ settings: { idleMin: 150, checkMin }, random: () => 0.999999 });
    st.v = () => {
      const v = view();
      v.newest.at = st.now - MIN; // always a landing a minute ago: it only looks
      return v;
    };
    k.start();
    for (let i = 0; i < 3; i++) {
      const ms = await st.tick();
      assert.ok(ms >= 1000 && ms <= TIMER_MAX_MS, `${checkMin}: ${ms}`);
    }
    assert.ok(st.timers[0].ms <= TIMER_MAX_MS && st.timers[0].ms >= 1000);
    assert.equal(st.lands, 0);
  }
});

test('the keeper: after a failure it waits 60 min, doubled per failure in a row, at most 6 h; a landing resets it; never a tight loop', async () => {
  let fail = true;
  const { k, st } = fakeKeeper({
    land: async () => {
      if (fail) throw Object.assign(new Error(`not signing: NetworkFeeAboveCheck for ${Keypair.random().publicKey()}`), { code: 'NetworkFeeAboveCheck' });
      return { hash: 'ef'.repeat(32), ledger: 9, amount: '15', attempts: 1, signatures: 2 };
    },
  });
  k.start();
  const waits = [];
  for (let i = 0; i < 6; i++) waits.push((await st.tick()) / MIN);
  // the first look is the usual one; each later one waits out the backoff of the failures before it
  assert.deepEqual(waits, [10, 60, 120, 240, 360, 360]);
  assert.equal(st.lands, 6);
  const s = k.status();
  assert.equal(s.consecutiveFailures, 6);
  assert.equal(s.lastResult.outcome, 'failed');
  assert.equal(s.lastResult.code, 'NetworkFeeAboveCheck');
  assert.match(s.lastResult.error, /^not signing: NetworkFeeAboveCheck for G…$/, 'no account address in the status');
  assert.equal(s.backoffUntil, new Date(st.now + 360 * MIN).toISOString());
  assert.equal(st.timers[0].ms, 360 * MIN, 'capped at 6 h');
  // a look before the backoff is over (check() by hand) lands nothing
  const before = st.lands;
  await k.check();
  assert.deepEqual([st.lands, k.status().lastResult.reason], [before, 'backoff']);
  fail = false;
  await st.tick();
  assert.deepEqual([k.status().consecutiveFailures, k.status().backoffUntil, k.status().lastResult.outcome], [0, null, 'landed']);
  assert.equal(st.timers[0].ms, 10 * MIN, 'back to the usual interval');
});

test('the keeper: one landing at a time; nothing thrown out of its timer (a view, a landing or a log that throws)', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { k, st } = fakeKeeper({ land: async () => (await gate, { hash: 'aa'.repeat(32), ledger: 1, amount: '5', attempts: 1, signatures: 1 }) });
  const a = k.check();
  const b = k.check();
  await new Promise((r) => setImmediate(r));
  assert.equal(k.status().running, true);
  release();
  await Promise.all([a, b]);
  assert.equal(st.lands, 1, 'two looks at once: one landing');

  const broken = fakeKeeper({ land: async () => Promise.reject('not even an Error') });
  broken.st.v = () => {
    throw new Error('view failed');
  };
  broken.k.start();
  await broken.st.tick();
  assert.deepEqual([broken.k.status().lastResult.outcome, broken.k.status().lastResult.reason], ['skipped', 'view-failed']);
  assert.equal(broken.st.timers.length, 1, 'scheduled again');
  broken.st.v = view();
  await broken.st.tick();
  assert.deepEqual([broken.k.status().lastResult.outcome, broken.k.status().lastResult.error], ['failed', 'not even an Error']);
  const noisy = createKeeper({ settings: { idleMin: 150, checkMin: 10 }, view: async () => view(), land: async () => ({ hash: 'bb'.repeat(32), ledger: 2, amount: '5', attempts: 1, signatures: 1 }), now: () => T0, setTimer: () => ({}), clearTimer: () => {}, log: () => {
    throw new Error('log down');
  } });
  noisy.start();
  await noisy.check();
  assert.equal(noisy.status().lastResult.outcome, 'landed');
});

test('the keeper: the looks are jittered by up to 20%; stop() clears its timer and no look follows (SIGTERM)', async () => {
  const low = fakeKeeper({ random: () => 0 });
  low.k.start();
  const high = fakeKeeper({ random: () => 0.999999 });
  high.k.start();
  assert.deepEqual([low.st.timers[0].ms, Math.round(high.st.timers[0].ms / 1000)], [8 * MIN, 720]);
  const { k, st } = fakeKeeper();
  k.start();
  k.start(); // once
  assert.equal(st.timers.length, 1);
  await k.stop();
  assert.equal(st.timers.length, 0);
  assert.equal(st.cleared, 1);
  const s = k.status();
  assert.deepEqual([s.stopped, s.nextCheckAt, s.running], [true, null, false]);
  assert.ok(st.logs.includes('keeper: stopped'));
  await k.check();
  assert.deepEqual([st.lands, k.status().lastResult.reason], [0, 'stopped']);
  k.start();
  assert.equal(st.timers.length, 0, 'a stopped keeper does not start again');
});

test('keeperErrorText: no account address, at most 200 characters', () => {
  assert.equal(keeperErrorText(new Error(`for ${Keypair.random().publicKey()} and ${Keypair.random().publicKey()}`)), 'for G… and G…');
  assert.equal(keeperErrorText(new Error('x'.repeat(500))).length, 200);
  assert.equal(keeperErrorText(undefined), 'error');
});

// ---------------------------------------------------------------- the relayer's own view of real visitor work

test("the relayer's keeperView and nearLimit on real visitor work: an open session, a landing in flight, a paused upstream budget, a full session table -> the keeper skips; the visitor's confirmed landing is then the newest", async () => {
  const s = simRelayer(); // virtual clock, ledgers every 5-6 s
  closers.push(() => s.clock.stop());
  const step = (ms) => s.clock.runUntil(s.clock.now() + ms);
  const viewNow = async () => {
    const p = s.app.keeperView(); // reads Horizon when the cost history is due, through the paced budget
    await step(2000);
    return p;
  };
  const decideNow = async (v, now = s.clock.now()) => keeperDecision({ now, idleMs: 150 * MIN, view: v ?? (await viewNow()) });
  const hold = async (ip) => {
    const p = s.scriptVisit(ip, { mode: 'hold' });
    await step(2000);
    const h = await p;
    assert.equal(h.stage, 'held', show(h.body));
    return h;
  };
  await step(1000); // the relayer accounts' XLM, read every minute (the first at once)
  // nobody there: the history read, no landing on the contract yet, 10,000 XLM: it would land
  const idle = await viewNow();
  assert.deepEqual([idle.work.total, idle.near, idle.draining, idle.newest.known, idle.newest.at, idle.balance.stroops], [0, null, false, true, null, 10_000n * XLM]);
  assert.deepEqual(await decideNow(idle), { land: true });

  // a visitor holds a prepared session (signing in the tab), then submits: in flight (submitted, not yet confirmed)
  const first = await hold('198.51.100.40');
  const open = await viewNow();
  assert.deepEqual([open.work.open, open.work.total], [1, 1]);
  const sub = s.submitPrepared({ ip: first.ip, kp: first.kp, prepared: first.body });
  let inFlight = null;
  for (let i = 0; i < 400 && !inFlight; i++) {
    await step(20);
    if (s.app.lanes.rehearsal.inflight.size === 1) inFlight = await s.app.keeperView(); // the history is fresh: no read, no timer
  }
  assert.ok(inFlight, 'seen in flight');
  assert.ok(inFlight.work.submitted === 1 && inFlight.work.open === 0 && inFlight.work.total >= 1, show(inFlight.work));
  // a landing in flight holds it back whatever the newest landing's age
  const busy = await decideNow(inFlight, s.clock.now() + 1000 * MIN);
  assert.deepEqual([busy.land, busy.reason], [false, 'visitor-busy']);
  assert.match(busy.detail, /1 landings submitted/);
  await step(30_000);
  const landed = await sub;
  assert.equal(landed.status, 200, show(landed.body));
  // confirmed: no visitor work left, and that landing is the newest on the contract: recent, nothing to do
  const after = await viewNow();
  assert.equal(after.work.total, 0, show(after.work));
  assert.match(after.newest.hash, /^[0-9a-f]{64}$/);
  assert.ok(s.clock.now() - after.newest.at < MIN);
  assert.equal((await decideNow(after)).reason, 'recent-landing');

  // 200 min later (past the 150 min threshold): a visitor's open session holds the keeper back
  await step(200 * MIN);
  await hold('198.51.100.43');
  const held = await viewNow();
  assert.deepEqual([held.work.open, held.work.total], [1, 1]);
  assert.deepEqual(await decideNow(held), { land: false, reason: 'visitor-busy', detail: 'visitor work in progress or queued (1 open sessions)' });
  let lands = 0;
  const k = createKeeper({ settings: { idleMin: 150, checkMin: 10 }, view: () => s.app.keeperView(), land: async () => (lands++, { hash: 'ab'.repeat(32), ledger: 1, amount: '5', attempts: 1, signatures: 1 }), now: s.clock.now, setTimer: () => ({}), clearTimer: () => {} });
  const look = k.check();
  await step(2000);
  await look;
  assert.deepEqual([lands, k.status().lastResult.reason], [0, 'visitor-busy']);
  // ...but sessions held open one after another keep it back only until the newest landing is 300 min old
  await step(101 * MIN);
  await hold('198.51.100.44');
  const late = await viewNow();
  assert.deepEqual([late.work.open, late.work.total - late.work.open], [1, 0]);
  assert.deepEqual(await decideNow(late), { land: true });

  // an upstream budget paused after a 429: admission near its limit
  s.app.budgets.horizon.pausedUntil = s.clock.now() + 60_000;
  const paused = await viewNow();
  assert.match(paused.near, /asked the relayer to slow down$/);
  assert.equal((await decideNow(paused)).reason, 'admission');
  s.app.budgets.horizon.pausedUntil = 0;
  assert.equal((await viewNow()).near, null);

  // a session table at 90% of its size
  const t = simRelayer({ maxSessions: 2 });
  closers.push(() => t.clock.stop());
  const holds = [t.scriptVisit('198.51.100.41', { mode: 'hold' }), t.scriptVisit('198.51.100.42', { mode: 'hold' })];
  await t.clock.runUntil(t.clock.now() + 3000);
  assert.deepEqual((await Promise.all(holds)).map((h) => h.stage), ['held', 'held']);
  const full = t.app.keeperView();
  await t.clock.runUntil(t.clock.now() + 10);
  assert.equal((await full).near, 'rehearsal: 2 open sessions, of at most 2');

  // the rehearsal relayer's account unknown to Horizon: no balance, and the view says why
  const u = simRelayer({ clock: realClock(), paced: false });
  u.rpc.st.xlm.delete(rehearsalKp.publicKey());
  await u.app.balances.refresh();
  const unknown = await u.app.keeperView();
  assert.deepEqual([unknown.balance.stroops, unknown.balance.error], [null, 'no account on Horizon']);
  assert.deepEqual(await decideNow(unknown, Date.now()), { land: false, reason: 'balance-unknown', detail: "the rehearsal relayer's XLM is not known (its last read: no account on Horizon)" });
});

// ---------------------------------------------------------------- one landing, on the fake testnet

/** fetch for the page's own upstream reads in the sim: the public RPC fake, else the fake Horizon. */
const upstreamOf = (s) => async (url, init) => (String(url) === 'https://soroban-testnet.stellar.org' ? s.publicRpc.fetchImpl(url, init) : s.horizon.fetchImpl(url, init));

test('keeperLanding: lands a rehearsal with the page\'s own flow; refused for a too small arrival, once more at the amount the page offers then', async () => {
  const s = simRelayer({ clock: realClock(), paced: false });
  await s.app.balances.refresh();
  const flows = [];
  const flow = async (x) => {
    flows.push({ instance: x.m.instance, arrival7: x.m.parsed.arrival7, pinned: x.pinned === PINNED });
    return landFlow(x);
  };
  const logs = [];
  const r = await keeperLanding({
    api: s.apiFor('198.51.100.20'),
    pinned: PINNED,
    fetchImpl: upstreamOf(s),
    flow,
    defaultAmount: async () => ({ amount: '0.1', basis: 'cost' }), // too little to cover the landing at 0.12 USD/XLM
    log: (m) => logs.push(m),
  });
  assert.equal(flows.length, 2);
  assert.ok(flows.every((f) => f.instance === 'rehearsal' && f.pinned));
  assert.equal(flows[0].arrival7, 1_000_000n);
  // the second amount is the page's "Send ... instead": twice what must arrive, whole tokens
  const cfg = (await s.req('/api/config')).body;
  assert.ok(Number(r.amount) >= 1 && Number.isInteger(Number(r.amount)), r.amount);
  assert.equal(flows[1].arrival7, BigInt(r.amount) * 10_000_000n);
  assert.ok(BigInt(r.amount) * 6n <= BigInt(cfg.rehearsal.maxAmount6));
  assert.deepEqual([r.attempts, r.basis, typeof r.hash, r.ledger > 0], [2, 'cost', 'string', true]);
  assert.match(r.hash, /^[0-9a-f]{64}$/);
  assert.match(logs[0], new RegExp(`^0\\.1 TESTUSD refused before signing \\(ArrivalTooSmall: at least [0-9.]+ must arrive\\); once more at ${r.amount}$`));
  // the same amount the page's panel offers for that refusal
  const refusal = await s.req('/api/land/prepare', { body: { instance: 'rehearsal', ...(await (async () => {
    const kp = Keypair.random();
    const m = (await s.req('/api/rehearsal/message', { body: { recipient: kp.publicKey(), amount: '0.1' } })).body;
    return { messageHex: m.messageHex, attestationHex: m.attestationHex };
  })()) } });
  assert.equal(refusal.body.code, 'ArrivalTooSmall');
  const t = refusal.body.terms;
  const want = suggestRehearsal7(neededArrival7(t), { ...t.breakdown, fee7: t.fee7 }, BigInt(cfg.rehearsal.maxAmount6) * 10n);
  assert.equal(r.amount, fmt7(want.amount7, 0));
});

test('keeperLanding: ArrivalTooSmall is retried once only; a pin or config that is not the rehearsal instance is refused before anything is asked', async () => {
  const s = simRelayer({ clock: realClock(), paced: false });
  let n = 0;
  const tooSmall = async () => {
    n++;
    const terms = { arrival7: '1', fee7: '2000000', xlmAdvance: '16000000', breakdown: { price: { xlmUsd: '0.1200000' }, networkFeeStroops: '100000', marginBps: '100', minFee7: '100000', margin7: '100000' } };
    throw Object.assign(new Error('too small'), { status: 422, code: 'ArrivalTooSmall', terms });
  };
  await assert.rejects(keeperLanding({ api: s.apiFor('198.51.100.21'), pinned: PINNED, fetchImpl: upstreamOf(s), flow: tooSmall, defaultAmount: async () => ({ amount: '5', basis: 'cost' }) }), { code: 'ArrivalTooSmall' });
  assert.equal(n, 2);

  // never the Circle-bound instance: a pin whose "rehearsal" is Circle's contract, token or forwarder is refused
  const asked = [];
  const api = async (path, body) => (asked.push(path), s.apiFor('198.51.100.22')(path, body));
  for (const field of ['contract', 'token', 'forwarder']) {
    const bad = { ...PINNED, instances: { ...PINNED.instances, rehearsal: { ...PINNED.instances.rehearsal, [field]: PINNED.instances.circle[field] } } };
    assert.throws(() => assertRehearsalPin(bad), /shares a contract, token or forwarder with the Circle-bound one/);
    await assert.rejects(keeperLanding({ api, pinned: bad, fetchImpl: upstreamOf(s), flow: async () => assert.fail('landed') }), /Circle-bound/);
  }
  assert.throws(() => assertRehearsalPin({ ...PINNED, instances: { circle: PINNED.instances.circle } }), /no rehearsal instance/);
  assert.throws(() => assertRehearsalPin({ ...PINNED, network: 'mainnet' }), /testnet only/);
  assert.deepEqual(asked, [], 'nothing asked of the relayer');
  // a relayer whose config names another rehearsal contract: refused before any message is asked for
  const other = { ...PINNED, instances: { ...PINNED.instances, rehearsal: { ...PINNED.instances.rehearsal, contract: 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526' } } };
  await assert.rejects(keeperLanding({ api, pinned: other, fetchImpl: upstreamOf(s), flow: async () => assert.fail('landed') }), /not landing: the relayer's configuration does not match/);
  assert.deepEqual(asked, ['/api/config']);
});

// ---------------------------------------------------------------- the relayer process: its own key, never a visitor's tokens

const dir = mkdtempSync(join(tmpdir(), 'keeper-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const deploymentsFile = join(dir, 'deployments.json');
writeFileSync(deploymentsFile, JSON.stringify(DEPLOYMENTS));
const pinFile = join(dir, 'pin.mjs');
writeFileSync(pinFile, renderPinned(DEPLOYMENTS));

/** One request to `port` from this machine: { status, body }. */
function call(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, agent: false, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** startRelayer on the fake testnet with the keeper on (looks only when the test asks: check()); `landing`: keeperLanding options. */
async function relayerWithKeeper(trustProxy, landing = {}) {
  const s = simRelayer({ clock: realClock(), paced: false });
  const logs = [];
  const r = await startRelayer({
    env: { PORT: '0', HOST: '127.0.0.1', TRUST_PROXY: trustProxy, AUTO_TOPUP: '0', DEPLOYMENTS_FILE: deploymentsFile, PIN_FILE: pinFile, RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret(), KEEPER_IDLE_MIN: '150' },
    log: (m) => logs.push(m),
    overrides: { rpcServer: s.rpc, fetchImpl: s.horizon.fetchImpl, priceSource: makePriceSource({ xlmUsd: '0.1200000' }), rpcRetries: null, autoTopUp: false },
    keeper: { fetchImpl: upstreamOf(s), setTimer: () => ({}), clearTimer: () => {}, landing },
  });
  closers.push(() => r.close());
  await Promise.all([r.app.balances.refresh(), r.app.costs.refresh()]);
  return { s, r, logs, port: r.server.address().port };
}
const keysWith = (map, needle) => [...map.keys()].filter((k) => k.includes(needle));

for (const trustProxy of ['0', '1']) {
  test(`the relayer (TRUST_PROXY=${trustProxy}): the keeper's landing counts under its own key; the page visitor from this machine (127.0.0.1) keeps every token; a copied header is a visitor's`, async () => {
    const { r, port, logs } = await relayerWithKeeper(trustProxy);
    const app = r.app;
    assert.ok(r.keeper);
    const visitor = '127.0.0.1'; // the page in a browser on this machine (npm run demo), or a request without X-Forwarded-For
    const tokens = () => ({
      api: app.guard.buckets.map.has(visitor),
      page: app.guard.staticBuckets.map.has(visitor),
      limits: keysWith(app.limiter.hits, visitor),
      horizon: app.budgets.horizon.usedBy(visitor),
      rpc: app.budgets.rpc.usedBy(visitor),
    });
    const none = { api: false, page: false, limits: [], horizon: 0, rpc: 0 };
    assert.deepEqual(tokens(), none);
    await r.keeper.check();
    const s = r.keeper.status();
    assert.equal(s.lastResult.outcome, 'landed', JSON.stringify(s.lastResult) + logs.join('\n'));
    assert.match(s.lastResult.hash, /^[0-9a-f]{64}$/);
    assert.deepEqual(tokens(), none, "the keeper took none of the visitor's tokens");
    // with no proxy in front, the front door counts connections by socket address before any header is read: the
    // keeper's (kept alive, a few a landing) come out of this machine's new-connection allowance (16 at once, one
    // more every 2 s), and nothing else of the visitor's
    if (trustProxy === '0') assert.ok(r.door.buckets.level(visitor, CONNECT_RATE_PER_CLIENT) >= CONNECT_RATE_PER_CLIENT[0] - 4);
    // ...it took its own
    assert.equal(app.guard.buckets.map.has(KEEPER_CLIENT), true);
    assert.equal(app.guard.staticBuckets.map.has(KEEPER_CLIENT), true, '/deployment.mjs, as the page loads it');
    for (const k of ['rehearsal|keeper', 'prepare|rehearsal:keeper', 'land|rehearsal:keeper', 'read|keeper']) assert.equal(app.limiter.used(k.split('|')[0], k.split('|')[1], 3_600_000), 1, k);
    assert.equal(app.limiter.used('land:rehearsal', '*', 3_600_000), 1, 'one landing of the instance in the hour');
    assert.ok(app.budgets.horizon.usedBy(KEEPER_CLIENT) >= 1);
    // its landing is the cost history quotes read: the newest landing now
    const newest = await app.lanes.rehearsal.costs.newest(app.lanes.rehearsal.inst.contract);
    assert.equal(newest.hash, s.lastResult.hash);
    // a visitor's request carrying the header (any value but this process's token) counts as that visitor
    const forged = await call(port, '/api/config', { headers: { [KEEPER_HEADER]: 'guess' } });
    assert.equal(forged.status, 200);
    assert.deepEqual([app.guard.buckets.map.has(visitor), tokens().api], [true, true]);
    if (trustProxy === '1') {
      await call(port, '/api/config', { headers: { [KEEPER_HEADER]: 'guess', 'x-forwarded-for': '203.0.113.9' } });
      assert.equal(app.guard.buckets.map.has('203.0.113.9'), true);
    }
    // the operator's /healthz shows it (this machine, or behind the proxy a request without X-Forwarded-For: the
    // Durable Object's own): no key, no recipient
    const h = await call(port, '/healthz');
    assert.deepEqual(Object.keys(h.body).sort(), ['draining', 'keeper', 'ok', 'uptimeSec']);
    if (trustProxy === '1') {
      // a visitor's (through the proxy, with its address) never: not what the keeper did or waited for, not when it looks next
      const pub = await call(port, '/healthz', { headers: { 'x-forwarded-for': '203.0.113.7' } });
      assert.deepEqual([pub.status, Object.keys(pub.body).sort()], [200, ['draining', 'ok', 'uptimeSec']]);
      assert.deepEqual(Object.keys((await call(port, '/healthz', { headers: { 'x-forwarded-for': '127.0.0.1' } })).body).sort(), ['draining', 'ok', 'uptimeSec'], 'a forwarded loopback address is a visitor too');
    }
    assert.deepEqual([h.body.keeper.enabled, h.body.keeper.idleMin, h.body.keeper.lastResult.outcome, h.body.keeper.lastResult.hash], [true, 150, 'landed', s.lastResult.hash]);
    assert.doesNotMatch(JSON.stringify(h.body), /\b[GS][A-Z2-7]{55}\b/);
    assert.ok(logs.some((m) => /^keeper: landed [0-9a-f]{64} in ledger \d+ \(100 TESTUSD; 1 signature\)$/.test(m)), logs.join('\n'));
    assert.ok(!logs.some((m) => /\bS[A-Z2-7]{55}\b/.test(m)), 'no secret in the log');
    // its requests are tagged in the request log, without the throwaway recipient's address
    assert.ok(logs.some((m) => /^keeper GET \/api\/account\/G… 200 \d+ms$/.test(m)), logs.join('\n'));
    assert.ok(logs.some((m) => /^keeper POST \/api\/land\/submit 200 \d+ms$/.test(m)), logs.join('\n'));
    assert.ok(!logs.some((m) => /\/api\/account\/G[A-Z2-7]{55}/.test(m)), 'no recipient address in the request log');
    // stop (what SIGTERM does): no further look
    await r.stop({ drainMs: 1000, graceMs: 50 });
    assert.deepEqual([r.keeper.status().stopped, r.keeper.status().nextCheckAt], [true, null]);
  });
}

test("the relayer: a session left by a failed landing of the keeper's own is not visitor work (it only expires); a visitor's open session is", async () => {
  const { r } = await relayerWithKeeper('0', {
    // the keeper's flow fails after its prepare (as a tab that closes would): its session stays open until it expires
    flow: async (x) => {
      await x.api('/api/land/prepare', { instance: x.m.instance, messageHex: x.m.messageHex, attestationHex: x.m.attestationHex });
      throw new Error('stopped after the prepare');
    },
  });
  await r.keeper.check();
  assert.deepEqual([r.keeper.status().lastResult.outcome, r.keeper.status().consecutiveFailures], ['failed', 1]);
  const lane = r.app.lanes.rehearsal;
  assert.deepEqual([...lane.sessions.map.values()].map((x) => x.client), [KEEPER_CLIENT]);
  const mine = await r.app.keeperView();
  assert.deepEqual([mine.work.open, mine.work.total], [0, 0]);
  // a visitor's prepared session (not submitted yet) is visitor work
  const kp = Keypair.random();
  const ip = '198.51.100.50';
  const m = await r.app.request({ method: 'POST', path: '/api/rehearsal/message', body: { recipient: kp.publicKey() }, ip });
  assert.equal(m.status, 200, show(m.body));
  const p = await r.app.request({ method: 'POST', path: '/api/land/prepare', body: { instance: 'rehearsal', messageHex: m.body.messageHex, attestationHex: m.body.attestationHex }, ip });
  assert.equal(p.status, 200, show(p.body));
  const theirs = await r.app.keeperView();
  assert.deepEqual([theirs.work.open, theirs.work.total], [1, 1]);
});

test('operatorView: who sees /healthz beyond { ok, draining, uptimeSec } (the rehearsal keeper\'s status)', () => {
  // behind the proxy (TRUST_PROXY 1): only a request without X-Forwarded-For, which only the proxy itself sends
  assert.equal(operatorView('10.1.2.3', undefined, 1), true, "the Durable Object's status request");
  assert.equal(operatorView('10.1.2.3', '203.0.113.7', 1), false, "a visitor's, through the Pages Function");
  assert.equal(operatorView('127.0.0.1', '203.0.113.7', 1), false);
  assert.equal(operatorView('127.0.0.1', '127.0.0.1', 1), false, 'a forwarded loopback address is still a visitor');
  assert.equal(operatorView('127.0.0.1', '', 1), false, 'an empty header is a header');
  assert.equal(operatorView('127.0.0.1', ['203.0.113.7'], 2), false);
  // no proxy: this machine only
  assert.equal(operatorView('127.0.0.1', undefined, 0), true);
  assert.equal(operatorView('::1', '203.0.113.7', 0), true, 'with no proxy the header means nothing');
  assert.equal(operatorView('::ffff:127.0.0.1', undefined, 0), true);
  for (const a of ['192.0.2.5', '::ffff:192.0.2.5', '2001:db8::1', '10.0.0.1', '', undefined]) assert.equal(operatorView(a, undefined, 0), false, String(a));
});

test('the relayer: the keeper is off unless KEEPER_IDLE_MIN is a positive number; /healthz then has no keeper (or says why it is off); a keeper request for the Circle instance is refused', async () => {
  const s = simRelayer({ clock: realClock(), paced: false });
  const base = { PORT: '0', HOST: '127.0.0.1', AUTO_TOPUP: '0', DEPLOYMENTS_FILE: deploymentsFile, PIN_FILE: pinFile };
  const opts = { log: () => {}, overrides: { rpcServer: s.rpc, fetchImpl: s.horizon.fetchImpl, priceSource: makePriceSource({ xlmUsd: '0.1200000' }), rpcRetries: null, autoTopUp: false } };
  const off = await startRelayer({ env: { ...base, RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret() }, ...opts });
  closers.push(() => off.close());
  assert.equal(off.keeper, null);
  assert.deepEqual(Object.keys((await call(off.server.address().port, '/healthz')).body).sort(), ['draining', 'ok', 'uptimeSec']);
  const logs = [];
  const zero = await startRelayer({ env: { ...base, RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret(), KEEPER_IDLE_MIN: '0' }, ...opts, log: (m) => logs.push(m) });
  closers.push(() => zero.close());
  assert.equal(zero.keeper, null);
  assert.deepEqual((await call(zero.server.address().port, '/healthz')).body.keeper, { enabled: false, instance: 'rehearsal', reason: 'KEEPER_IDLE_MIN is not a positive number of minutes ("0")' });
  assert.ok(logs.includes('keeper: off (KEEPER_IDLE_MIN is not a positive number of minutes ("0"))'));

  // where the keeper reaches its relayer: loopback only
  assert.deepEqual(['0.0.0.0', '127.0.0.1', 'localhost', '::', '::1', '[::1]', '192.0.2.5', '2001:db8::1'].map(keeperBaseFor), ['http://127.0.0.1', 'http://127.0.0.1', 'http://localhost', 'http://[::1]', 'http://[::1]', 'http://[::1]', null, null]);
  assert.deepEqual(['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1', '10.0.0.1', '::ffff:10.0.0.1', '', undefined, '2001:db8::1'].map(isLoopback), [true, true, true, true, false, false, false, false, false]);
  // KEEPER_CLIENT is no visitor's key: clientKeyOf never gives it, whatever the address says
  for (const a of ['keeper', ' keeper', 'KEEPER', 'keeper:1']) assert.notEqual(clientKeyOf(a), KEEPER_CLIENT, a);

  // the relayer refuses the keeper anything on the Circle-bound instance (a known token, served on loopback)
  const k = simRelayer({ clock: realClock(), paced: false, keeperToken: 'test-token' });
  const httpServer = http.createServer(k.app.handler);
  const door = openFrontDoor(httpServer, { penalties: k.app.penalties });
  await new Promise((r) => door.server.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => {
    door.server.close(() => r());
    httpServer.closeAllConnections();
  }));
  const port = door.server.address().port;
  const body = { instance: 'circle', messageHex: '00'.repeat(248), attestationHex: '00'.repeat(65) };
  const refused = await call(port, '/api/land/prepare', { method: 'POST', headers: { [KEEPER_HEADER]: 'test-token' }, body });
  assert.deepEqual([refused.status, refused.body.code], [403, 'RehearsalOnly']);
  // the same request from a visitor goes on to the usual checks (here: not a Circle message)
  const visitor = await call(port, '/api/land/prepare', { method: 'POST', body });
  assert.notEqual(visitor.body.code, 'RehearsalOnly');
});

test('the process: KEEPER_IDLE_MIN starts the keeper; it looks on its own timer; SIGTERM stops it and the relayer exits 0', async () => {
  const offline = { PORT: '0', HOST: '127.0.0.1', XLM_USD: '0.12', RPC_URL: 'http://127.0.0.1:9', HORIZON_URL: 'http://127.0.0.1:9', AUTO_TOPUP: '0', DEPLOYMENTS_FILE: deploymentsFile, PIN_FILE: pinFile };
  const child = spawn(process.execPath, [join(ROOT, 'apps/relayer/server.mjs')], {
    env: { PATH: process.env.PATH, ...offline, RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret(), KEEPER_IDLE_MIN: '150', KEEPER_CHECK_MIN: '0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  closers.push(() => child.kill('SIGKILL'));
  const t0 = Date.now();
  // its first look (6 s, +-20%): the history cannot be read here (offline), so it does not know whether anyone landed
  while (!/keeper: skipped \(history-unknown\)/.test(out)) {
    if (Date.now() - t0 > 30_000) throw new Error(`no look: ${out}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.match(out, /keeper: on: one test-token rehearsal of its own after 150 min without a landing on the rehearsal contract; a look every 0\.1 min/);
  const url = /(http:\/\/127\.0\.0\.1:\d+\/)/.exec(out)[1];
  const h = await (await fetch(`${url}healthz`)).json();
  assert.deepEqual([h.keeper.enabled, h.keeper.lastResult.outcome, h.keeper.lastResult.reason, typeof h.keeper.nextCheckAt], [true, 'skipped', 'history-unknown', 'string']);
  child.kill('SIGTERM');
  assert.deepEqual(await exited, { code: 0, signal: null });
  assert.match(out, /keeper: stopped\n.*stopping: taking in nothing new/);
  assert.doesNotMatch(out, /\bS[A-Z2-7]{55}\b/, 'no secret in the output');
});
