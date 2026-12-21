// The pace of what the relayer asks upstream (upstream.mjs UpstreamBudget.turn): a token bucket per service,
// places in flight (a visitor group's and all), the turn order (the relayer's own, then landings already signed
// and visitors' requests by turns, the least used group first), how long and how many visitors' requests may
// wait, and one pause per burst of 429s. The last tests drive the relayer on the fake testnet in virtual time
// with a limiter in front of testnet Horizon like public Horizon's own (one a second, bursts of 100), and one
// that allows 100 in any 10 s and answers 429 without Retry-After.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { HORIZON_TESTNET } from '../server.mjs';
import {
  BudgetError,
  HORIZON_BUDGET,
  PER_GROUP_IN_FLIGHT,
  PER_GROUP_WAITING,
  PUBLIC_HORIZON_BURST,
  PUBLIC_HORIZON_PER_HOUR,
  RPC_BUDGET,
  THROTTLE_MS,
  UpstreamBudget,
  VISITOR_WAIT_MS,
} from '../upstream.mjs';
import { CIRCLE_ATT, circleMessageHex, simRelayer, virtualClock } from './sim.mjs';

const HOUR = 3_600_000;
const show = (x) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? String(v) : v));
const clocks = [];
after(() => {
  for (const c of clocks) c.stop();
});
/** A budget on a virtual clock (testnet Horizon's unless `opts` says otherwise). */
function mk(opts = {}) {
  const clock = virtualClock();
  clocks.push(clock);
  const b = new UpstreamBudget({ name: 'horizon', label: 'testnet Horizon', ...HORIZON_BUDGET, now: clock.now, sleep: clock.sleep, ...opts });
  return { clock, b };
}
/** Requests started in the worst window of `ms` (start times, sorted). */
function peakIn(times, ms) {
  let best = 0;
  for (let i = 0, j = 0; i < times.length; i++) {
    while (times[j] <= times[i] - ms) j++;
    best = Math.max(best, i - j + 1);
  }
  return best;
}

test('the budgets are paced: testnet Horizon at 3,000 an hour (0.83 a second) with bursts of 20 and 8 in flight, well inside public Horizon\'s one a second with bursts of 100; the RPC at 4 a second with bursts of 20, 16 in flight', () => {
  const h = new UpstreamBudget({ name: 'horizon', ...HORIZON_BUDGET });
  const r = new UpstreamBudget({ name: 'rpc', ...RPC_BUDGET });
  assert.deepEqual([h.perSec, h.burst, h.maxInFlight, h.perGroupInFlight], [3_000 / 3_600, 20, 8, PER_GROUP_IN_FLIGHT]);
  assert.deepEqual([r.perSec, r.burst, r.maxInFlight], [4, 20, 16]);
  // in any s seconds the relayer starts at most burst + s x perSec requests; public Horizon allows 100 + s
  for (const s of [1, 10, 60, 3_600]) assert.ok(h.burst + s * h.perSec <= PUBLIC_HORIZON_BURST + (s * PUBLIC_HORIZON_PER_HOUR) / 3_600);
  assert.throws(() => new UpstreamBudget({ name: 'x', perHour: 10, burst: 0 }), /burst/);
});

test('the pace: a token bucket at perHour / 3,600 a second holding `burst`: requests asked for at once start `burst` at a time, then one a token', async () => {
  const { clock, b } = mk({ perHour: 3_600, ownReserve: 0, burst: 5, maxInFlight: 100 });
  const t0 = clock.now();
  const starts = [];
  const all = Array.from({ length: 12 }, (_, i) =>
    b.turn(b.ticket(`198.51.100.${i + 1}`).via()).then((slot) => {
      starts.push(clock.now() - t0);
      slot.done();
    }),
  );
  await clock.runUntil(t0 + 20_000);
  await Promise.all(all);
  assert.deepEqual(starts, [0, 0, 0, 0, 0, 1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000]);
  assert.equal(b.used(), 12);
  assert.equal(b.stats.waited, 7);
});

test('the pace: at most maxInFlight requests in flight, a visitor group at most 2; when a place comes back the next turn goes to the group that used the service least this hour (then the earliest)', async () => {
  const { clock, b } = mk({ burst: 100, maxInFlight: 3 });
  const order = [];
  const slots = new Map();
  const ask = (group, tag) =>
    b.turn(b.ticket(group).via()).then((slot) => {
      order.push(tag);
      slots.set(tag, slot);
    });
  const A = '198.51.100.1';
  const B = '198.51.100.2';
  const all = [ask(A, 'a1'), ask(A, 'a2'), ask(A, 'a3'), ask(A, 'a4'), ask(B, 'b1'), ask(B, 'b2')];
  await clock.idle();
  // while there is room, in order of arrival: a1, a2 (then A has its 2 in flight: a3 and a4 wait), b1; three
  // in flight, the most (b2 waits)
  assert.deepEqual(order, ['a1', 'a2', 'b1']);
  assert.deepEqual([b.inFlight, b.waitingCount(), b.stats.maxInFlight], [3, 3, 3]);
  slots.get('a1').done();
  await clock.idle();
  assert.deepEqual(order, ['a1', 'a2', 'b1', 'b2']); // B (used 1, 1 in flight) before A (used 2, 1 in flight)
  slots.get('b1').done();
  await clock.idle();
  // a3 now: A has 1 in flight; B has nothing waiting
  assert.deepEqual(order, ['a1', 'a2', 'b1', 'b2', 'a3']);
  assert.equal(b.flightBy.get(A), 2);
  slots.get('b2').done();
  await clock.idle();
  assert.equal(order.length, 5, 'a4 waits: A has 2 in flight');
  slots.get('a2').done();
  await Promise.all(all);
  assert.deepEqual(order, ['a1', 'a2', 'b1', 'b2', 'a3', 'a4']);
  for (const s of slots.values()) s.done();
  assert.equal(b.inFlight, 0);
});

test("the pace: the relayer's own requests go first; landings already signed and visitors' requests then take turns about, landings the least used group's first, visitors' too", async () => {
  const { clock, b } = mk({ perHour: 3_600, ownReserve: 600, burst: 1, maxInFlight: 100 });
  const heavy = '198.51.100.9';
  for (let i = 0; i < 10; i++) b.charge(heavy);
  b.charge('198.51.100.8', 20);
  // the one token goes; everything else waits for a token, one a second
  (await b.turn(b.ownVia())).done();
  const order = [];
  const ask = (via, tag) => b.turn(via).then((slot) => (order.push(tag), slot.done()));
  const all = [
    ask(b.ticket(heavy).via(), 'visitor heavy'),
    ask(b.landingVia('198.51.100.8'), 'landing of a heavy group'),
    ask(b.ticket('198.51.100.7').via(), 'visitor light'),
    ask(b.landingVia(), 'landing (send queue)'),
    ask(b.landingVia('198.51.100.6'), 'landing of a light group'),
    ask(b.ownVia(), 'own'),
  ];
  await clock.runUntil(clock.now() + 10_000);
  await Promise.all(all);
  assert.deepEqual(order, ['own', 'landing (send queue)', 'visitor light', 'landing of a light group', 'visitor heavy', 'landing of a heavy group']);
});

test(`the pace: a visitor's request waits at most ${VISITOR_WAIT_MS / 1000} s (then 503 Busy, nothing asked), a group may have ${PER_GROUP_WAITING} waiting and all visitors maxWaiting; the relayer's own and landings wait as long as it takes`, async () => {
  const { clock, b } = mk({ burst: 100, maxInFlight: 1, maxWaiting: 6 });
  const hold = await b.turn(b.ticket('198.51.100.1').via()); // the only place in flight, held
  const results = [];
  const ask = (via, tag) =>
    b.turn(via).then(
      (slot) => (results.push(`${tag} ok`), slot.done()),
      (e) => results.push(`${tag} ${e.status ?? e.code} ${e.extra?.retryAfterSec ?? ''}`.trim()),
    );
  const all = [];
  for (let i = 0; i < PER_GROUP_WAITING; i++) all.push(ask(b.ticket('198.51.100.2').via(), `g2.${i}`));
  await clock.idle();
  const fifth = await b.turn(b.ticket('198.51.100.2', 'nothing was read').via()).catch((e) => e);
  assert.deepEqual([fifth.status, fifth.code, fifth.extra.limit, fifth.extra.turn, fifth.extra.retryAfterSec], [503, 'Busy', 'upstream', true, 2]);
  assert.match(fifth.message, /this address has 4 requests to testnet Horizon waiting for their turn already: nothing was read; try again in 2s/);
  all.push(ask(b.ticket('198.51.100.3').via(), 'g3'), ask(b.ticket('198.51.100.4').via(), 'g4'));
  await clock.idle();
  const full = await b.turn(b.ticket('198.51.100.5').via()).catch((e) => e);
  assert.deepEqual([full.status, full.extra.retryAfterSec], [503, 30]);
  assert.match(full.message, /6 visitors' requests to testnet Horizon are waiting for their turn/);
  all.push(ask(b.ownVia(), 'own'), ask(b.landingVia(), 'landing'));
  // 25 s later the place in flight comes back: every visitor's request that waited past 20 s is refused,
  // the relayer's own and the landing go
  await clock.runUntil(clock.now() + 25_000);
  hold.done();
  await Promise.all(all);
  assert.deepEqual(results.sort(), ['g2.0 503 5', 'g2.1 503 5', 'g2.2 503 5', 'g2.3 503 5', 'g3 503 5', 'g4 503 5', 'landing ok', 'own ok']);
  assert.equal(b.waitingCount(), 0);
  assert.equal(b.used(), 3); // the held one, own and the landing: nothing asked for the refused ones
});

test('the pace: a request refused at its turn (its group past its share) asks nothing and gives its token back', async () => {
  const { clock, b } = mk({ perHour: 400, ownReserve: 0, groupDivisor: 100, burst: 2, maxInFlight: 10 }); // a group: 4 an hour
  const g = '198.51.100.1';
  const k = b.admit(g, 4);
  for (let i = 0; i < 4; i++) k.call();
  k.done();
  const refused = await b.turn(b.ticket(g, 'nothing was read').via()).catch((e) => e);
  assert.deepEqual([refused.status, refused.extra.share], [503, 4]);
  assert.equal(b.tokens, 2);
  assert.equal(b.used(), 4);
  void clock;
});

test("the pace: a clock that does not move (a test's: now() fixed, sleep() at once) never leaves a request waiting", { timeout: 10_000 }, async () => {
  let t = 1_766_000_000_000;
  const frozen = new UpstreamBudget({ name: 'rpc', perHour: 1e6, burst: 2, maxInFlight: 4, now: () => t, sleep: async () => {} });
  const done = await Promise.all(Array.from({ length: 30 }, (_, i) => frozen.turn(frozen.ticket(`g${i}`).via()).then((s) => (s.done(), 1))));
  assert.equal(done.length, 30);
  t += 1;
});

test('the pace: a place held longer than 60 s (a request that never ended) is given back at the next turn asked for', async () => {
  const { clock, b } = mk({ burst: 100, maxInFlight: 1 });
  await b.turn(b.ownVia()); // never done
  let got = false;
  const waiting = b.turn(b.ownVia()).then((slot) => ((got = true), slot));
  await clock.runUntil(clock.now() + 59_000);
  assert.equal(got, false);
  await clock.runUntil(clock.now() + 2_000);
  const next = b.turn(b.ownVia());
  (await waiting).done();
  (await next).done();
  assert.equal(b.inFlight, 0);
});

test('a pause per burst of 429s: answers to requests sent together (or sent during the pause) make one pause, 30 s without Retry-After; only a 429 to a request sent after it ended doubles the next; Retry-After when given', async () => {
  let t = 1_766_000_000_000;
  const b = new UpstreamBudget({ name: 'horizon', label: 'testnet Horizon', ...HORIZON_BUDGET, now: () => t, pace: false });
  const sentAt = t - 300;
  // six requests sent together, all answered 429 (no Retry-After)
  const waits = Array.from({ length: 6 }, () => b.throttled(null, sentAt));
  assert.deepEqual(waits, Array(6).fill(THROTTLE_MS));
  assert.deepEqual([b.pausedMs(), b.stats.pauses, b.stats.throttled], [THROTTLE_MS, 1, 6]);
  // a landing's request sent during the pause, answered 429 just after it ended: the same pause (as long again,
  // not twice as long)
  t += THROTTLE_MS + 500;
  assert.equal(b.throttled(null, t - 1_000), THROTTLE_MS);
  assert.equal(b.stats.pauses, 1);
  // sent after the pause ended: a new one, twice as long
  t += THROTTLE_MS + 100;
  assert.equal(b.throttled(null, t - 10), 2 * THROTTLE_MS);
  assert.equal(b.stats.pauses, 2);
  // a Retry-After in an answer of the same burst is kept when longer
  assert.equal(b.throttled(300, t - 10), 300_000);
  assert.equal(b.pausedMs(), 300_000);
  assert.equal(b.stats.pauses, 2);
});

test('the pace during a pause: a visitor is told 503 Busy at once and the relayer\'s own requests are refused (nothing asked); requests already waiting are told so when it starts; a landing already signed still gets its turn', async () => {
  const { clock, b } = mk({ burst: 100, maxInFlight: 1 });
  const hold = await b.turn(b.ticket('198.51.100.1').via());
  const waiting = b.turn(b.ticket('198.51.100.2', 'nothing was read').via()).catch((e) => e);
  const own = b.turn(b.ownVia()).catch((e) => e);
  const landing = b.turn(b.landingVia());
  await clock.idle();
  assert.equal(b.waitingCount(), 3);
  b.throttled(null, clock.now() - 100);
  const [w, o] = await Promise.all([waiting, own]);
  assert.deepEqual([w.status, w.extra.retryAfterSec], [503, 30]);
  assert.match(w.message, /testnet Horizon asked the relayer to slow down: nothing was read; try again in 30s/);
  assert.ok(o instanceof BudgetError);
  assert.equal((await b.turn(b.ticket('198.51.100.3').via()).catch((e) => e)).status, 503);
  hold.done();
  (await landing).done();
  assert.equal(b.used(), 2);
});

/**
 * The relayer on the fake testnet, testnet Horizon behind `mode`: 'gcra', public Horizon's own limiter (one a second,
 * bursts of 100, 429 with Retry-After), or 'window', at most 100 in any 10 s (429 without Retry-After).
 */
function behindLimiter(mode) {
  const seen = [];
  const st = { n429: 0 };
  let tat = 0;
  const win = [];
  let clock = null;
  let inner = null;
  const fetchImpl = async (url, init) => {
    if (String(url).startsWith(HORIZON_TESTNET)) {
      const t = clock.now();
      seen.push(t);
      let limited = null;
      if (mode === 'gcra') {
        const base = Math.max(tat, t);
        if (base - t > PUBLIC_HORIZON_BURST * 1_000) limited = String(Math.ceil((base - t - PUBLIC_HORIZON_BURST * 1_000) / 1_000));
        else tat = base + 1_000;
      } else {
        while (win.length && win[0] <= t - 10_000) win.shift();
        if (win.length >= 100) limited = '';
        else win.push(t);
      }
      if (limited !== null) {
        st.n429++;
        return new Response('{"status":429}', { status: 429, headers: limited ? { 'retry-after': limited } : {} });
      }
    }
    return inner(url, init);
  };
  const s = simRelayer({ fetchImpl });
  clocks.push(s.clock);
  clock = s.clock;
  inner = s.horizon.fetchImpl;
  return { s, seen, st };
}

for (const mode of ['gcra', 'window']) {
  test(`bursts at the budget against a limiter like public Horizon's (${mode === 'gcra' ? 'one a second, bursts of 100, Retry-After' : '100 in any 10 s, no Retry-After'}): 16 IPv4 addresses and four /48s each reading 10 fresh accounts at once, 8 times an hour; the relayer asks testnet Horizon at most 20 + 0.83 s requests in any s seconds, is never answered 429, and every honest read (one every 30 s, from a network asking for one) is answered within 2 s`, async () => {
    const { s, seen, st } = behindLimiter(mode);
    const { clock } = s;
    await clock.runUntil(clock.now() + 60_000);
    const t0 = clock.now();
    const V4 = Array.from({ length: 16 }, (_, i) => `198.51.100.${i + 1}`);
    let host = 0;
    const party = [...V4.map((a) => () => a), ...[0xa1, 0xa2, 0xa3, 0xa4].map((n) => () => `2001:db8:${n.toString(16)}:${++host}::1`)];
    const answers = {};
    const jobs = [];
    for (let k = 0; k < 8; k++) {
      jobs.push(
        clock.sleep(t0 + (k * HOUR) / 8 + 20_000 - clock.now()).then(() =>
          Promise.all(
            party.flatMap((ip) =>
              Array.from({ length: 10 }, () =>
                s.req(`/api/account/${Keypair.random().publicKey()}`, { ip: ip() }).then((r) => {
                  const key = `${r.status}${r.body.turn ? ' turn' : ''}`;
                  answers[key] = (answers[key] ?? 0) + 1;
                }),
              ),
            ),
          ),
        ),
      );
    }
    const honest = [];
    for (let j = 0; j < HOUR / 30_000; j++) {
      jobs.push(
        clock.sleep(t0 + j * 30_000 + 21_000 - clock.now()).then(async () => {
          const at = clock.now();
          const r = await s.req(`/api/account/${Keypair.random().publicKey()}`, { ip: `100.64.1.${j + 1}` });
          honest.push({ status: r.status, ms: clock.now() - at });
        }),
      );
    }
    await clock.runUntil(t0 + HOUR + 60_000);
    await Promise.all(jobs);
    const times = seen.filter((t) => t >= t0);
    const report = { mode, asked: times.length, per1s: peakIn(times, 1_000), per10s: peakIn(times, 10_000), per100s: peakIn(times, 100_000), n429: st.n429, answers, honestWorstMs: Math.max(...honest.map((x) => x.ms)), stats: s.app.budgets.horizon.stats };
    assert.equal(st.n429, 0, show(report));
    assert.equal(s.app.budgets.horizon.stats.throttled, 0);
    assert.ok(report.per1s <= 21 && report.per10s <= 29 && report.per100s <= 104, show(report));
    assert.equal(honest.length, 120);
    assert.deepEqual(honest.filter((x) => x.status !== 200), []);
    assert.ok(report.honestWorstMs <= 2_000, show(report)); // a token is 1.2 s; the honest network goes first
    // the party's requests past its turns were told 503 Busy (nothing read), and its share held
    assert.ok(answers['503 turn'] > 0 && answers['200'] > 0, show(answers));
    for (const ip of V4) assert.ok(s.app.budgets.horizon.usedBy(ip) <= s.app.budgets.horizon.perGroup);
    if (process.env.UPSTREAM_REPORT) console.log(show(report));
  });
}

test('a burst of 429s without Retry-After (Horizon answering every request sent together) pauses testnet Horizon for 30 s, not 10 minutes; reads go on after it', async () => {
  const h = { limited: false };
  let inner = null;
  let clock = null;
  const fetchImpl = async (url, init) => {
    if (h.limited && String(url).startsWith(`${HORIZON_TESTNET}/accounts/G`) && !url.includes('/transactions')) {
      await clock.sleep(250); // answered a little later: the six are in flight together
      return new Response('{"status":429}', { status: 429 });
    }
    return inner(url, init);
  };
  const s = simRelayer({ fetchImpl, autoTopUp: false });
  clocks.push(s.clock);
  clock = s.clock;
  inner = s.horizon.fetchImpl;
  await s.clock.runUntil(s.clock.now() + 1_000);
  h.limited = true;
  const reads = Promise.all(Array.from({ length: 6 }, (_, i) => s.req(`/api/account/${Keypair.random().publicKey()}`, { ip: `198.51.100.${i + 1}` })));
  await s.clock.runUntil(s.clock.now() + 1_000);
  const r = await reads;
  assert.deepEqual(r.map((x) => x.status), Array(6).fill(503));
  const b = s.app.budgets.horizon;
  assert.deepEqual([b.stats.throttled, b.stats.pauses], [6, 1]);
  assert.ok(b.pausedMs() <= THROTTLE_MS && b.pausedMs() >= THROTTLE_MS - 2_000, String(b.pausedMs()));
  assert.ok(r.every((x) => x.body.retryAfterSec <= 30));
  h.limited = false;
  await s.clock.runUntil(s.clock.now() + THROTTLE_MS);
  const ok = await (async () => {
    const p = s.req(`/api/account/${Keypair.random().publicKey()}`, { ip: '198.51.100.9' });
    await s.clock.runUntil(s.clock.now() + 1_000);
    return p;
  })();
  assert.equal(ok.status, 200);
});

test('a burst of prepares at the budget (16 IPv4 addresses and four /48s, two at once each, for fresh recipients): the relayer asks the RPC at most 20 + 4 s requests in any s seconds', async () => {
  const s = simRelayer();
  clocks.push(s.clock);
  const { clock } = s;
  const times = [];
  for (const m of ['simulateTransaction', 'getAccount', 'sendTransaction', 'getTransaction', 'getLatestLedger']) {
    const f = s.rpc[m].bind(s.rpc);
    s.rpc[m] = (...a) => {
      if (!(m === 'simulateTransaction' && a[3]?.peek)) times.push(clock.now());
      return f(...a);
    };
  }
  await clock.runUntil(clock.now() + 60_000);
  const t0 = clock.now();
  const ips = [...Array.from({ length: 16 }, (_, i) => `198.51.100.${i + 1}`), ...[1, 2, 3, 4].map((n) => `2001:db8:a${n}:1::1`)];
  const answers = {};
  const jobs = ips.flatMap((ip) =>
    [0, 1].map(async () => {
      for (let i = 0; i < 4; i++) {
        const r = await s.req('/api/land/prepare', { body: { instance: 'circle', messageHex: circleMessageHex(Keypair.random().publicKey()), attestationHex: CIRCLE_ATT }, ip });
        answers[r.status] = (answers[r.status] ?? 0) + 1;
      }
    }),
  );
  await clock.runUntil(t0 + 5 * 60_000);
  await Promise.all(jobs);
  const ts = times.filter((t) => t >= t0);
  assert.ok(answers[200] >= 40, show(answers));
  assert.ok(peakIn(ts, 1_000) <= 24 && peakIn(ts, 10_000) <= 60, show({ per1s: peakIn(ts, 1_000), per10s: peakIn(ts, 10_000), n: ts.length }));
});
