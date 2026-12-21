// What the relayer asks of testnet Horizon and the RPC (upstream.mjs): every request counted under a budget per
// service and hour, shared fairly between visitor groups with a reserve the attacker's budget cannot reach;
// a 429 pauses the service (never retried at once); refusals come before anything is signed; account and
// transaction reads cached; a visitor asking again for a session it holds gets it without new upstream work;
// prepares paced per group. The last test is an hour of the attacker at its budget driving every upstream
// request it can, beside 300 honest page landings.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { HORIZON_TESTNET, makePriceSource, withReadRetries } from '../server.mjs';
import {
  BudgetError,
  ChargeTicket,
  GROUP_SHARE_DIVISOR,
  HORIZON_BUDGET,
  LANDING_PAUSE_WAIT_MS,
  LANDING_RPC_AFTER,
  PREPARES_IN_PROGRESS_PER_GROUP,
  PUBLIC_HORIZON_PER_HOUR,
  RPC_BUDGET,
  THROTTLE_MAX_MS,
  THROTTLE_MS,
  UpstreamBudget,
  budgetedFetch,
  budgetedRpc,
  retryAfterSecOf,
} from '../upstream.mjs';
import { CIRCLE_ATT, circleMessageHex, simRelayer } from './sim.mjs';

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
const show = (x) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? String(v) : v));
const sims = [];
after(() => {
  for (const s of sims) s.clock.stop();
});
const start = (opts) => {
  const s = simRelayer(opts);
  sims.push(s);
  return s;
};
const run = async (s, promise, ms = 1000) => {
  await s.clock.runUntil(s.clock.now() + ms);
  return promise;
};
/** Counts every call the relayer can make on the fake RPC (the tab's own simulations, peek: true, apart). */
function countRpc(rpc) {
  const counts = { relayer: 0, tab: 0, byMethod: {} };
  for (const k of ['getLatestLedger', 'getAccount', 'simulateTransaction', 'sendTransaction', 'getTransaction']) {
    const f = rpc[k].bind(rpc);
    rpc[k] = (...args) => {
      if (k === 'simulateTransaction' && args[3]?.peek) counts.tab++;
      else {
        counts.relayer++;
        counts.byMethod[k] = (counts.byMethod[k] ?? 0) + 1;
      }
      return f(...args);
    };
  }
  return counts;
}

test('the budgets: testnet Horizon 3,000 an hour (public Horizon allows 3,600 an address), 600 kept for the relayer\'s own, a group 60; the RPC 7,200, 1,200 kept, a group 150; the attacker\'s 20 groups at most half of what visitors may use', () => {
  assert.ok(HORIZON_BUDGET.perHour <= PUBLIC_HORIZON_PER_HOUR - 600);
  const h = new UpstreamBudget({ name: 'horizon', ...HORIZON_BUDGET });
  const r = new UpstreamBudget({ name: 'rpc', ...RPC_BUDGET });
  assert.deepEqual([h.visitorCap, h.perGroup, r.visitorCap, r.perGroup], [2_400, 60, 6_000, 150]);
  assert.equal(GROUP_SHARE_DIVISOR, 40);
  assert.ok((16 + 4) * h.perGroup <= h.visitorCap / 2 && (16 + 4) * r.perGroup <= r.visitorCap / 2);
});

test('UpstreamBudget: a group past its share is told 503 Busy before anything is asked, with when its oldest request leaves the hour; 20 groups at their share leave the other half to everyone else; visitors never reach the own reserve; own requests past perHour are refused', () => {
  let t = 1_766_000_000_000;
  const b = new UpstreamBudget({ name: 'horizon', label: 'testnet Horizon', perHour: 100, ownReserve: 20, groupDivisor: 4, now: () => t });
  assert.deepEqual([b.visitorCap, b.perGroup], [80, 20]);
  // a group uses its share, one request a minute
  for (let i = 0; i < 20; i++) {
    const k = b.admit('198.51.100.1', 1, 'nothing was signed');
    k.call();
    k.done();
    t += 60_000;
  }
  assert.throws(
    () => b.admit('198.51.100.1', 1, 'nothing was signed'),
    (e) => e.status === 503 && e.code === 'Busy' && e.extra.limit === 'upstream' && /this address has used its share/.test(e.message) && /nothing was signed/.test(e.message) && e.extra.retryAfterSec === 2400,
  );
  // its oldest request leaves the hour 40 minutes after the last
  t += 40 * 60_000;
  b.admit('198.51.100.1', 1).done();
  // a reservation counts until done; what is left of it goes back
  const k = b.admit('2001:db8:1::/48', 15);
  assert.throws(() => b.admit('2001:db8:1::/48', 6), (e) => /this network \(2001:db8:1::\/48\)/.test(e.message));
  k.call();
  k.done();
  assert.equal(b.held, 0);
  b.admit('2001:db8:1::/48', 19).done();
  // the pool: what visitors may use is 80, whatever the groups
  for (const g of ['g1', 'g2', 'g3']) {
    const x = b.admit(g, 20);
    for (let i = 0; i < 20; i++) x.call();
  }
  assert.ok(b.visitorUsed() >= 80 - 1);
  assert.throws(() => b.admit('g4', 1), (e) => e.status === 503 && /visitors have used/.test(e.message));
  // the relayer's own reserve is still there, then nothing more
  while (b.used() < 100) b.own();
  assert.equal(b.used(), 100);
  assert.throws(() => b.own(), (e) => e.code === 'UpstreamBudget');
  // a landing already signed is never refused
  b.landing();
  assert.equal(b.used(), 101);
});

test('UpstreamBudget: the relayer\'s own requests within their reserve leave visitors all of theirs; past it they count against visitors', () => {
  let t = 1_766_000_000_000;
  const b = new UpstreamBudget({ name: 'horizon', perHour: 100, ownReserve: 20, groupDivisor: 1, now: () => t });
  for (let i = 0; i < 20; i++) b.own();
  const k = b.admit('g', 80);
  for (let i = 0; i < 80; i++) k.call();
  assert.equal(b.used(), 100);
  t += HOUR + 1;
  for (let i = 0; i < 30; i++) b.own();
  assert.equal(b.visitorUsed(), 10);
  assert.throws(() => b.admit('g', 71));
  b.admit('g', 70).done();
});

test('a 429 pauses the service: Retry-After when given (seconds or a date), else 30 s doubled for repeats within 10 minutes (at most 10 minutes); visitors are told 503 Busy and own requests are not made meanwhile', () => {
  let t = 1_766_000_000_000;
  const b = new UpstreamBudget({ name: 'horizon', label: 'testnet Horizon', perHour: 3000, ownReserve: 600, now: () => t });
  assert.equal(b.throttled(120), 120_000);
  assert.throws(() => b.admit('g', 1, 'nothing was read'), (e) => e.status === 503 && e.extra.retryAfterSec === 120 && /asked the relayer to slow down: nothing was read/.test(e.message));
  assert.throws(() => b.own(), (e) => e.code === 'UpstreamBudget' && e.retryAfterSec === 120);
  t += 120_000;
  b.admit('g', 1).done();
  b.own();
  // no Retry-After: 30 s, then 60 s, 120 s ... at most 10 minutes
  const waits = [];
  for (let i = 0; i < 7; i++) {
    waits.push(b.throttled(null));
    t += waits.at(-1);
  }
  assert.deepEqual(waits, [THROTTLE_MS * 2, THROTTLE_MS * 4, THROTTLE_MS * 8, THROTTLE_MS * 16, THROTTLE_MAX_MS, THROTTLE_MAX_MS, THROTTLE_MAX_MS]); // the first repeats the 120 s pause's strike
  t += 11 * 60_000;
  assert.equal(b.throttled(null), THROTTLE_MS); // a fresh start after 10 quiet minutes
  assert.equal(retryAfterSecOf('17'), 17);
  assert.equal(retryAfterSecOf(new Date(1_766_000_090_000).toUTCString(), () => 1_766_000_000_000), 90);
  assert.equal(retryAfterSecOf('soon'), null);
});

test('withReadRetries: dropped connections are tried again, a 429 never (the service asked to slow down)', async () => {
  let n = 0;
  const err = (status) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, headers: {} } });
  const server = {
    async getLatestLedger() {
      n++;
      throw err(429);
    },
    async getAccount() {
      n++;
      if (n < 3) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      return { ok: true };
    },
  };
  const wrapped = withReadRetries(server, { sleep: async () => {} });
  await assert.rejects(wrapped.getLatestLedger(), /429/);
  assert.equal(n, 1);
  n = 0;
  assert.deepEqual(await wrapped.getAccount('G'), { ok: true });
  assert.equal(n, 3);
});

/** A relayer on the fake testnet whose Horizon can answer 429 (`h.limited = { retryAfter }`) . */
function withLimitedHorizon(opts = {}) {
  const h = { limited: null, calls: 0, inner: null };
  const fetchImpl = async (url, init) => {
    h.calls++;
    if (h.limited && String(url).startsWith('https://horizon-testnet.stellar.org')) {
      return new Response('{"status":429}', { status: 429, headers: h.limited.retryAfter ? { 'retry-after': String(h.limited.retryAfter) } : {} });
    }
    return h.inner(url, init);
  };
  const s = start({ fetchImpl, ...opts });
  h.inner = s.horizon.fetchImpl;
  return { s, h };
}

test("Horizon's 429: answered 503 Busy at once (Retry-After passed on), asked once, not again until the pause ends (the relayer's own balance reads wait too); then reads go on", async () => {
  const { s, h } = withLimitedHorizon();
  const g = Keypair.random().publicKey();
  await run(s, Promise.resolve(), 61_000); // the first balance reads are done
  h.limited = { retryAfter: 120 };
  h.calls = 0;
  const r = await run(s, s.req(`/api/account/${g}`, { ip: '198.51.100.1' }));
  assert.deepEqual([r.status, r.body.code, r.body.retryAfterSec, r.body.limit], [503, 'Busy', 120, 'upstream']);
  assert.match(r.body.error, /testnet Horizon asked the relayer to slow down: nothing was read; try again in 120s/);
  assert.equal(r.headers['retry-after'], '120');
  assert.equal(h.calls, 1);
  // during the pause: nothing asked, for visitors or for the relayer itself (its balance reads every minute)
  const again = await run(s, s.req(`/api/account/${g}`, { ip: '198.51.100.2' }), 61_000);
  assert.deepEqual([again.status, again.body.code], [503, 'Busy']);
  assert.equal(h.calls, 1);
  h.limited = null;
  await s.clock.runUntil(s.clock.now() + 60_000);
  const ok = await run(s, s.req(`/api/account/${g}`, { ip: '198.51.100.3' }));
  assert.equal(ok.status, 200);
  assert.ok(h.calls >= 1);
});

test("the RPC's 429 at a prepare's simulation: 503 Busy (nothing was signed), simulated once; prepares in the pause ask nothing upstream and take no prepare token", async () => {
  const s = start();
  const rpcCalls = countRpc(s.rpc);
  const simulate = s.rpc.simulateTransaction;
  let limited = true;
  s.rpc.simulateTransaction = async (...args) => {
    if (limited && !args[3]?.peek) {
      await simulate(...args); // counted
      throw Object.assign(new Error('Request failed with status code 429'), { response: { status: 429, headers: { 'retry-after': '60' } } });
    }
    return simulate(...args);
  };
  const ip = '198.51.100.1';
  const prep = (kp = Keypair.random()) => s.req('/api/land/prepare', { body: { instance: 'circle', messageHex: circleMessageHex(kp.publicKey()), attestationHex: CIRCLE_ATT }, ip });
  const r = await run(s, prep());
  assert.deepEqual([r.status, r.body.code, r.body.retryAfterSec], [503, 'Busy', 60], show(r.body));
  assert.match(r.body.error, /testnet RPC asked the relayer to slow down: nothing was signed/);
  assert.equal(rpcCalls.byMethod.simulateTransaction, 1);
  const before = rpcCalls.relayer;
  const horizonBefore = s.horizon.calls.length;
  const r2 = await run(s, prep());
  assert.deepEqual([r2.status, r2.body.code], [503, 'Busy']);
  assert.equal(rpcCalls.relayer, before);
  assert.equal(s.horizon.calls.filter((u) => String(u).startsWith(HORIZON_TESTNET)).length, horizonBefore);
  assert.equal(s.app.limiter.hits.get(`prepare|circle:${ip}`)?.length ?? 0, 0);
  assert.equal(s.app.sessions.size, 0);
  limited = false;
  await s.clock.runUntil(s.clock.now() + 60_000);
  const r3 = await run(s, prep());
  assert.equal(r3.status, 200, show(r3.body));
});

test('account reads: one Horizon lookup serves the same address for 5 s (concurrent reads of one network share it, and the prepare that follows uses it; another network\'s concurrent read makes its own); a landing for it drops it, so the next read asks again', async () => {
  const s = start();
  const kp = Keypair.random();
  const g = kp.publicKey();
  const lookups = () => s.horizon.calls.filter((c) => c.url?.includes?.(`/accounts/${g}`) ?? String(c).includes(g)).length;
  await run(s, Promise.resolve(), 2_000);
  const net = (i) => `2001:db8:77:${i}::1`;
  const reads = await run(s, Promise.all([1, 2, 3].map((i) => s.req(`/api/account/${g}`, { ip: net(i) }))), 100);
  assert.deepEqual(reads.map((r) => r.status), [200, 200, 200]);
  assert.equal(lookups(), 1);
  assert.equal(s.app.budgets.horizon.usedBy('2001:db8:77::/48'), 1);
  // read now by other networks: from the cache, nothing asked or charged
  const cached = await run(s, Promise.all([1, 2].map((i) => s.req(`/api/account/${g}`, { ip: `198.51.100.${i}` }))), 100);
  assert.deepEqual(cached.map((r) => r.status), [200, 200]);
  assert.equal(lookups(), 1);
  assert.deepEqual([s.app.budgets.horizon.usedBy('198.51.100.1'), s.app.budgets.horizon.usedBy('198.51.100.2')], [0, 0]);
  await s.clock.runUntil(s.clock.now() + 5_000);
  // concurrent reads of two networks once the cache no longer has it: one lookup each, each charged its own
  const two = await run(s, Promise.all([1, 2].map((i) => s.req(`/api/account/${g}`, { ip: `198.51.100.${i}` }))), 100);
  assert.deepEqual(two.map((r) => r.status), [200, 200]);
  assert.equal(lookups(), 3);
  assert.deepEqual([s.app.budgets.horizon.usedBy('198.51.100.1'), s.app.budgets.horizon.usedBy('198.51.100.2')], [1, 1]);
  await s.clock.runUntil(s.clock.now() + 5_000);
  const lookupsBefore = lookups();
  await run(s, s.req(`/api/account/${g}`, { ip: '198.51.100.1' }), 100);
  assert.equal(lookups(), lookupsBefore + 1);
  const p = await run(s, s.req('/api/land/prepare', { body: { instance: 'circle', messageHex: circleMessageHex(g), attestationHex: CIRCLE_ATT }, ip: '198.51.100.1' }), 100);
  assert.equal(p.status, 200, show(p.body));
  assert.equal(lookups(), lookupsBefore + 1);
  await s.clock.runUntil(s.clock.now() + 5_000);
  await run(s, s.req(`/api/account/${g}`, { ip: '198.51.100.1' }), 100);
  assert.equal(lookups(), lookupsBefore + 2);
  // landed: its account changed, the next read asks Horizon (with a cache that would still hold it)
  const s2 = start({ accountCacheMs: 10 * 60_000 });
  const kp2 = Keypair.random();
  const g2 = kp2.publicKey();
  const lookups2 = () => s2.horizon.calls.filter((c) => String(c).includes(`/accounts/${g2}`)).length;
  const p2 = await run(s2, s2.req('/api/land/prepare', { body: { instance: 'circle', messageHex: circleMessageHex(g2), attestationHex: CIRCLE_ATT }, ip: '198.51.100.1' }), 100);
  assert.equal(p2.status, 200, show(p2.body));
  await run(s2, s2.req(`/api/account/${g2}`, { ip: '198.51.100.1' }), 100);
  assert.equal(lookups2(), 1);
  const sub = await run(s2, s2.submitPrepared({ ip: '198.51.100.1', kp: kp2, prepared: p2.body }), 30_000);
  assert.equal(sub.status, 200, show(sub.body));
  const after_ = await run(s2, s2.req(`/api/account/${g2}`, { ip: '198.51.100.1' }), 100);
  assert.equal(lookups2(), 2);
  assert.equal(after_.status, 200);
});

test("transaction reads: a transaction Horizon has is read from it once (its effects never change); one it does not have yet is asked each time", async () => {
  const s = start();
  const hash = randomBytes(32).toString('hex');
  const recipient = Keypair.random().publicKey();
  const effects = () => s.horizon.calls.filter((c) => String(c.url ?? c).includes(`/transactions/${hash}/effects`)).length;
  const read = () => run(s, s.req(`/api/tx/${hash}?recipient=${recipient}`, { ip: '198.51.100.1' }), 100);
  assert.equal((await read()).status, 404);
  assert.equal((await read()).status, 404);
  assert.equal(effects(), 2);
  s.horizon.effects.set(hash, [{ account: recipient, type: 'account_created', starting_balance: '1.6000000' }]);
  for (let i = 0; i < 3; i++) assert.equal((await read()).status, 200);
  assert.equal(effects(), 3);
});

test('asking again for a session one holds: the same visitor preparing the same message gets its open session back (no new simulation, lookup or prepare token); another visitor gets its own, counted for its own network', async () => {
  const s = start();
  const rpcCalls = countRpc(s.rpc);
  const kp = Keypair.random();
  const body = { instance: 'circle', messageHex: circleMessageHex(kp.publicKey()), attestationHex: CIRCLE_ATT };
  const ip = '198.51.100.1';
  const first = await run(s, s.req('/api/land/prepare', { body, ip }), 100);
  assert.equal(first.status, 200);
  const [rpc0, hz0, tokens0] = [rpcCalls.relayer, s.horizon.calls.length, s.app.limiter.hits.get(`prepare|circle:${ip}`).length];
  await s.clock.runUntil(s.clock.now() + 30_000);
  const again = await run(s, s.req('/api/land/prepare', { body, ip }), 100);
  assert.equal(again.status, 200);
  assert.equal(again.body.session, first.body.session);
  assert.equal(again.body.replayed, true);
  assert.ok(again.body.expiresInSec >= first.body.expiresInSec - 31 && again.body.expiresInSec <= first.body.expiresInSec - 30, `${again.body.expiresInSec}`);
  assert.deepEqual(again.body.terms, first.body.terms);
  assert.deepEqual([rpcCalls.relayer, s.horizon.calls.length, s.app.limiter.hits.get(`prepare|circle:${ip}`).length], [rpc0, hz0, tokens0]);
  const other = await run(s, s.req('/api/land/prepare', { body, ip: '198.51.100.2' }), 100);
  assert.equal(other.status, 200);
  assert.notEqual(other.body.session, first.body.session);
  assert.equal(other.body.replayed, undefined);
  assert.ok(s.app.budgets.rpc.usedBy('198.51.100.2') >= 2);
  // the first visitor signs the session it was given twice and lands
  const sub = await run(s, s.submitPrepared({ ip, kp, prepared: again.body }), 30_000);
  assert.equal(sub.status, 200, show(sub.body));
});

test('a prepared landing keeps room for what it may ask the RPC once signed: its open session counts for its network and for all; submitted with a signature that verifies, that is charged to its network (one that does not verify is charged nothing)', async () => {
  const s = start();
  const rpc = s.app.budgets.rpc;
  const ip = '198.51.100.1';
  const prep = async (kp) => {
    const r = await run(s, s.req('/api/land/prepare', { body: { instance: 'circle', messageHex: circleMessageHex(kp.publicKey()), attestationHex: CIRCLE_ATT }, ip }), 100);
    assert.equal(r.status, 200, show(r.body));
    return r.body;
  };
  const kp = Keypair.random();
  const p = await prep(kp);
  assert.deepEqual([rpc.outstanding(), rpc.outstandingOf(ip), rpc.usedBy(ip)], [LANDING_RPC_AFTER, LANDING_RPC_AFTER, 2]); // its two recording simulations
  assert.equal(s.app.budgets.horizon.usedBy(ip), 1); // the recipient's lookup, charged to its network
  const sub = await run(s, s.submitPrepared({ ip, kp, prepared: p }), 30_000);
  assert.equal(sub.status, 200, show(sub.body));
  assert.deepEqual([rpc.outstanding(), rpc.outstandingOf(ip), rpc.usedBy(ip)], [0, 0, 2 + LANDING_RPC_AFTER]);
  const kp2 = Keypair.random();
  const p2 = await prep(kp2);
  const bad = await run(s, s.submitPrepared({ ip, kp: kp2, prepared: p2, badsig: true }), 100);
  assert.deepEqual([bad.status, bad.body.code], [400, 'BadSignature']);
  assert.equal(rpc.usedBy(ip), 2 + LANDING_RPC_AFTER + 2);
});

test(`prepares are paced: a network has at most ${PREPARES_IN_PROGRESS_PER_GROUP} in progress (both instances); the next is told 503 Busy before anything is asked or taken, another network is not held up`, async () => {
  const s = start();
  let release;
  const gate = new Promise((r) => (release = r));
  const simulate = s.rpc.simulateTransaction.bind(s.rpc);
  let simulations = 0;
  s.rpc.simulateTransaction = async (...args) => {
    simulations++;
    await gate;
    return simulate(...args);
  };
  const prep = (ip) => s.req('/api/land/prepare', { body: { instance: 'circle', messageHex: circleMessageHex(Keypair.random().publicKey()), attestationHex: CIRCLE_ATT }, ip });
  const net = (i) => `2001:db8:55:${i}::1`;
  const slow = [prep(net(1)), prep(net(2))];
  for (let i = 0; i < 200 && simulations < 2; i++) await new Promise((r) => setImmediate(r));
  assert.equal(simulations, 2);
  // the third, on the other instance (the most a network may have waiting on one instance is 2 as well)
  const m = await s.req('/api/rehearsal/message', { body: { recipient: Keypair.random().publicKey() }, ip: net(3) });
  const third = await s.req('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: m.body.messageHex, attestationHex: m.body.attestationHex }, ip: net(3) });
  assert.deepEqual([third.status, third.body.code, third.body.limit], [503, 'Busy', 'pace']);
  assert.match(third.body.error, /this network \(2001:db8:55::\/48\) has 2 landings being prepared already, the most at once: nothing was signed/);
  assert.equal(simulations, 2);
  assert.equal(s.app.limiter.hits.get('prepare48|circle:2001:db8:55::/48').length, 2);
  assert.equal(s.app.limiter.hits.get('prepare48|rehearsal:2001:db8:55::/48')?.length ?? 0, 0);
  const elsewhere = prep('198.51.100.9');
  for (let i = 0; i < 200 && simulations < 3; i++) await new Promise((r) => setImmediate(r));
  assert.equal(simulations, 3);
  release();
  const done = await run(s, Promise.all([...slow, elsewhere]));
  assert.deepEqual(done.map((r) => r.status), [200, 200, 200]);
  const fourth = await run(s, s.req('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: m.body.messageHex, attestationHex: m.body.attestationHex }, ip: net(3) }));
  assert.equal(fourth.status, 200, show(fourth.body));
});

test("a network past its share: prepare told 503 Busy before anything is simulated, taken or signed; a read told 503 Busy gives its read token back", async () => {
  const s = start({ budgets: { horizon: { perHour: 3_000, ownReserve: 600, groupDivisor: 600 } } }); // a group: 4 Horizon requests an hour
  const ip = '198.51.100.1';
  for (let i = 0; i < 4; i++) assert.equal((await run(s, s.req(`/api/account/${Keypair.random().publicKey()}`, { ip }), 100)).status, 200);
  const read = await run(s, s.req(`/api/account/${Keypair.random().publicKey()}`, { ip }), 100);
  assert.deepEqual([read.status, read.body.code, read.body.share], [503, 'Busy', 4]);
  assert.match(read.body.error, /this address has used its share of the relayer's testnet Horizon requests for visitors \(4 an hour\): nothing was read/);
  assert.equal(s.app.limiter.hits.get(`read|${ip}`).length, 4);
  const p = await run(s, s.req('/api/land/prepare', { body: { instance: 'circle', messageHex: circleMessageHex(Keypair.random().publicKey()), attestationHex: CIRCLE_ATT }, ip }), 100);
  assert.deepEqual([p.status, p.body.code], [503, 'Busy']);
  assert.match(p.body.error, /nothing was signed/);
  assert.equal(s.app.limiter.hits.get(`prepare|circle:${ip}`)?.length ?? 0, 0);
  assert.equal(s.app.sessions.size, 0);
  // a read the cache answers costs no Horizon request
  const g = Keypair.random().publicKey();
  assert.equal((await run(s, s.req(`/api/account/${g}`, { ip: '198.51.100.2' }), 100)).status, 200);
  assert.equal((await run(s, s.req(`/api/account/${g}`, { ip }), 100)).status, 200);
});

test('the relayer\'s own requests are on the budgets too: balances and recent costs on testnet Horizon, the price on mainnet Horizon, top-ups; every request the fake services saw was counted', async () => {
  const s = start({ priceSource: undefined, xlmUsd: null });
  const rpcCalls = countRpc(s.rpc);
  await s.clock.runUntil(s.clock.now() + 10 * 60_000);
  const { horizon, rpc } = s.app.budgets;
  assert.ok(horizon.stats.own >= 20, show(horizon.stats));
  assert.equal(s.horizon.calls.filter((u) => String(u).startsWith(HORIZON_TESTNET)).length, horizon.stats.own + horizon.stats.visitor);
  assert.equal(rpcCalls.relayer, rpc.stats.own + rpc.stats.visitor + rpc.stats.landing);
});

test('an hour of the attacker at its budget driving every upstream request it can (reads of fresh accounts and unknown transactions, prepares of fresh recipients, every landing), beside 300 honest page landings (each with its account read and transaction read): every honest one lands, none told to wait; the relayer never asks Horizon more than 3,000 or the RPC more than 7,200 in an hour; the attacker gets at most its 20 shares', async () => {
  const s = start();
  const rpcCalls = countRpc(s.rpc);
  const { clock } = s;
  const t0 = clock.now();
  const until = t0 + HOUR;
  const hist = {};
  const bump = (k) => (hist[k] = (hist[k] ?? 0) + 1);
  const retry = async (fn) => {
    for (;;) {
      const r = await fn();
      const wait = (r.body.retryAfterSec ?? 10) * 1000;
      if (r.status === 503 && clock.now() + wait < until) {
        await clock.sleep(wait);
        continue;
      }
      return r;
    }
  };
  const attacker = (ipf, reads, holds, lands) =>
    (async () => {
      for (let i = 0; i < holds; i++) bump(`hold ${(await s.scriptVisit(ipf(), { mode: 'hold', retryUntil: until })).status}`);
      for (let i = 0; i < lands; i++) bump(`land ${(await s.scriptVisit(ipf(), { retryUntil: until })).status}`);
      for (let i = 0; i < reads; i++) {
        const path = i % 2 ? `/api/account/${Keypair.random().publicKey()}` : `/api/tx/${randomBytes(32).toString('hex')}?recipient=${Keypair.random().publicKey()}`;
        bump(`read ${(await retry(() => s.req(path, { ip: ipf() }))).status}`);
      }
    })();
  const jobs = [];
  for (const a of V4) jobs.push(attacker(() => a, 61, 26, 5));
  for (const n of NETS) jobs.push(attacker(() => v6(n), 121, 51, 10));
  const HONEST = 300;
  const honest = [];
  for (let j = 0; j < HONEST; j++) {
    jobs.push(
      clock.sleep(Math.floor((j * HOUR * 0.9) / HONEST)).then(async () => {
        const ip = honestIp();
        const read = await s.req(`/api/account/${Keypair.random().publicKey()}`, { ip });
        const p = await s.pageLanding(ip);
        const tx = p.ok ? await s.req(`/api/tx/${p.out.landed.hash}`, { ip }) : null;
        honest.push({ ok: p.ok, ms: p.ms, busy: p.busy, read: read.status, tx: tx?.status, err: p.err?.message });
      }),
    );
  }
  const peak = { horizon: 0, horizonVisitors: 0, rpc: 0, rpcVisitors: 0 };
  clock.every(60_000, () => {
    const h = s.app.budgets.horizon.state();
    const r = s.app.budgets.rpc.state();
    peak.horizon = Math.max(peak.horizon, h.used);
    peak.horizonVisitors = Math.max(peak.horizonVisitors, h.visitorUsed);
    peak.rpc = Math.max(peak.rpc, r.used);
    peak.rpcVisitors = Math.max(peak.rpcVisitors, r.visitorUsed);
  });
  await clock.runUntil(t0 + HOUR + 10 * 60_000);
  await Promise.all(jobs);
  // honest visitors: every one landed, never told to wait, its reads answered
  assert.equal(honest.length, HONEST);
  assert.deepEqual(honest.filter((x) => !x.ok).map((x) => x.err), []);
  assert.ok(honest.every((x) => x.busy.length === 0 && x.read === 200 && x.tx === 404), show(honest.find((x) => x.busy.length || x.read !== 200)));
  assert.ok(Math.max(...honest.map((x) => x.ms)) <= 180_000);
  // the attacker was held to its shares (its reads and prepares told 503 Busy once they were used)
  assert.ok(hist['read 503'] > 0 && hist['land 200'] > 0, show(hist));
  const attackers = (b) => [...b.groups].filter(([g]) => g.startsWith('198.51.100.') || g.startsWith('2001:db8:a')).reduce((a, [, w]) => a + w.count(clock.now() - 10 * 60_000), 0);
  assert.ok(attackers(s.app.budgets.horizon) <= 20 * 60, String(attackers(s.app.budgets.horizon)));
  assert.ok(attackers(s.app.budgets.rpc) <= 20 * 150, String(attackers(s.app.budgets.rpc)));
  // what the relayer asked in any hour (sampled each minute): within the budgets; every request counted
  assert.ok(peak.horizon <= HORIZON_BUDGET.perHour && peak.horizonVisitors <= 2_400, show(peak));
  assert.ok(peak.rpc <= RPC_BUDGET.perHour && peak.rpcVisitors <= 6_000 + LANDING_RPC_AFTER * 20, show(peak));
  assert.equal(s.horizon.calls.filter((u) => String(u).startsWith(HORIZON_TESTNET)).length, s.app.budgets.horizon.stats.own + s.app.budgets.horizon.stats.visitor);
  const { stats } = s.app.budgets.rpc;
  assert.equal(rpcCalls.relayer, stats.own + stats.visitor + stats.landing);
  if (process.env.UPSTREAM_REPORT) console.log(show({ peak, hist, attackers: [attackers(s.app.budgets.horizon), attackers(s.app.budgets.rpc)], horizon: s.app.budgets.horizon.stats, rpc: stats }));
});

test('the share and the pool count what is reserved and kept, not only what was asked: a group\'s open sessions (outstandingOf) and reservations count for its share; every landing prepared (outstanding) and every reservation count for the pool', () => {
  let t = 1_766_000_000_000;
  let out = 0;
  let outOf = 0;
  const b = new UpstreamBudget({ name: 'rpc', label: 'testnet RPC', perHour: 100, ownReserve: 20, groupDivisor: 4, now: () => t, outstanding: () => out, outstandingOf: () => outOf, pace: false });
  assert.deepEqual([b.visitorCap, b.perGroup], [80, 20]);
  // a group with 16 kept for its open sessions has 4 left
  outOf = 16;
  b.admit('198.51.100.1', 4).done();
  assert.throws(() => b.admit('198.51.100.1', 5), (e) => e.status === 503 && e.extra.share === 20);
  outOf = 0;
  // landings prepared (all groups) keep 70 of the pool's 80: 10 left
  out = 70;
  b.admit('198.51.100.2', 10).done();
  assert.throws(() => b.admit('198.51.100.3', 11), (e) => e.status === 503 && /70 more are kept for landings already prepared/.test(e.message));
  out = 0;
  // reservations of work in progress count for the pool until done
  const held = [1, 2, 3, 4].map((i) => b.admit(`g${i}`, 20));
  assert.throws(() => b.admit('g5', 1), (e) => e.status === 503 && /visitors have used/.test(e.message));
  held[0].done();
  b.admit('g5', 20).done();
  for (const k of held) k.done();
  assert.equal(b.held, 0);
  void t;
});

test('a ticket past what it reserved (a retry) is admitted again like a new request: refused (503, nothing asked) once its group has used its share', () => {
  const t = 1_766_000_000_000;
  const b = new UpstreamBudget({ name: 'horizon', label: 'testnet Horizon', perHour: 100, ownReserve: 0, groupDivisor: 50, now: () => t, pace: false }); // a group: 2
  const k = b.admit('198.51.100.1', 1, 'nothing was read');
  k.call();
  k.call(); // a retry: its group has room for one more
  assert.throws(() => k.call(), (e) => e.status === 503 && /this address has used its share/.test(e.message) && /nothing was read/.test(e.message));
  assert.equal(b.usedBy('198.51.100.1'), 2);
  assert.equal(b.used(), 2);
  k.done();
});

test("the relayer's own fetch: a 429 pauses the service (Retry-After when given), and its next own request is refused (nothing asked) until the pause ends; an upward re-quote's request (charge only) is refused in a pause too", async () => {
  let t = 1_766_000_000_000;
  const b = new UpstreamBudget({ name: 'horizon', label: 'testnet Horizon', ...HORIZON_BUDGET, now: () => t, pace: false });
  const asked = [];
  let status = 429;
  const fetchImpl = async (url) => {
    asked.push(url);
    return new Response('{}', { status, headers: status === 429 ? { 'retry-after': '90' } : {} });
  };
  const own = budgetedFetch(fetchImpl, [['https://horizon-testnet.stellar.org', b]]);
  assert.equal((await own('https://horizon-testnet.stellar.org/accounts/G')).status, 429);
  assert.equal(b.pausedMs(), 90_000);
  await assert.rejects(own('https://horizon-testnet.stellar.org/accounts/G'), (e) => e instanceof BudgetError && e.retryAfterSec === 90);
  assert.equal(asked.length, 1);
  // other hosts (Friendbot) are not on the budget
  status = 200;
  assert.equal((await own('https://friendbot.stellar.org/?addr=G')).status, 200);
  assert.throws(() => new ChargeTicket(b, '198.51.100.1', 'nothing was sent').call(), (e) => e.status === 503 && /slow down: nothing was sent/.test(e.message));
  t += 90_000;
  assert.equal((await own('https://horizon-testnet.stellar.org/accounts/G')).status, 200);
  new ChargeTicket(b, '198.51.100.1', 'nothing was sent').call();
  assert.equal(b.usedBy('198.51.100.1'), 1);
});

test(`a landing already signed waits out a pause (at most ${LANDING_PAUSE_WAIT_MS / 1000} s a request) and is then sent, never refused; a visitor's request in a pause is refused before anything is asked`, async () => {
  let t = 1_766_000_000_000;
  const b = new UpstreamBudget({ name: 'rpc', label: 'testnet RPC', ...RPC_BUDGET, now: () => t, pace: false });
  const slept = [];
  const sleep = async (ms) => {
    slept.push(ms);
    t += ms;
  };
  let calls = 0;
  const server = { getTransaction: async () => (calls++, { status: 'NOT_FOUND' }) };
  const landing = budgetedRpc(server, { budget: b, via: () => b.landingVia(), wait: true, sleep });
  b.throttled(120, t);
  assert.deepEqual(await landing.getTransaction('h'), { status: 'NOT_FOUND' });
  assert.deepEqual(slept, [LANDING_PAUSE_WAIT_MS]);
  assert.equal(calls, 1);
  t += 120_000; // that pause is over; a new one of 10 s
  b.throttled(10, t);
  await landing.getTransaction('h');
  assert.deepEqual(slept, [LANDING_PAUSE_WAIT_MS, 10_000]);
  const visitor = budgetedRpc(server, { budget: b, via: () => b.ticket('198.51.100.1', 'nothing was signed').via(), visitor: true, sleep });
  b.throttled(60, t);
  await assert.rejects(visitor.getTransaction('h'), (e) => e.status === 503 && /slow down: nothing was signed/.test(e.message));
  assert.equal(calls, 2);
});

test(`what a landing may ask the RPC once signed (LANDING_RPC_AFTER = ${LANDING_RPC_AFTER}) covers what one asks: its enforcing simulation, its send and its polls; while it is in flight it is kept for in the pool`, async () => {
  const s = start();
  const ip = '198.51.100.1';
  const kp = Keypair.random();
  const p = await run(s, s.req('/api/land/prepare', { body: { instance: 'circle', messageHex: circleMessageHex(kp.publicKey()), attestationHex: CIRCLE_ATT }, ip }), 100);
  assert.equal(p.status, 200, show(p.body));
  const rpc = s.app.budgets.rpc;
  const before = rpc.stats.landing;
  const sub = s.submitPrepared({ ip, kp, prepared: p.body });
  // in flight (submitted, not yet confirmed): no longer an open session, still kept for in the pool
  let seen = false;
  for (let i = 0; i < 200 && !seen; i++) {
    await s.clock.runUntil(s.clock.now() + 50);
    if (s.app.lanes.circle.inflight.size === 1) {
      seen = true;
      assert.deepEqual([rpc.outstanding(), rpc.outstandingOf(ip)], [LANDING_RPC_AFTER, 0]);
    }
  }
  assert.ok(seen);
  const r = await run(s, sub, 30_000);
  assert.equal(r.status, 200, show(r.body));
  const asked = rpc.stats.landing - before;
  assert.ok(asked >= 3 && asked <= LANDING_RPC_AFTER, `a landing asked ${asked}`);
  assert.equal(rpc.outstanding(), 0);
});

test('asking again replays only the very same message and attestation, with 2 minutes or more of the session left: another attestation, or a session nearly over, is prepared afresh', async () => {
  const s = start();
  const ip = '198.51.100.1';
  const kp = Keypair.random();
  const messageHex = circleMessageHex(kp.publicKey());
  const first = await run(s, s.req('/api/land/prepare', { body: { instance: 'circle', messageHex, attestationHex: CIRCLE_ATT }, ip }), 100);
  assert.equal(first.status, 200, show(first.body));
  const other = await run(s, s.req('/api/land/prepare', { body: { instance: 'circle', messageHex, attestationHex: 'bb'.repeat(65) }, ip }), 100);
  assert.equal(other.status, 200, show(other.body));
  assert.equal(other.body.replayed, undefined);
  assert.notEqual(other.body.session, first.body.session);
  // the newest session of the message, 2 minutes and a second before its end: prepared afresh
  await s.clock.runUntil(s.clock.now() + (other.body.expiresInSec - 119) * 1000);
  const late = await run(s, s.req('/api/land/prepare', { body: { instance: 'circle', messageHex, attestationHex: 'bb'.repeat(65) }, ip }), 100);
  assert.equal(late.status, 200, show(late.body));
  assert.equal(late.body.replayed, undefined);
  assert.notEqual(late.body.session, other.body.session);
});

test('a transaction read the cache answers is answered even past its network\'s share (it asks nothing); kept records hold only what the summary reads, and the cache is bounded in transactions and in records', async () => {
  const s = start({ budgets: { horizon: { perHour: 3_000, ownReserve: 600, groupDivisor: 1_200 } }, txCacheMax: 3, txCacheRecords: 5 }); // a group: 2 an hour
  const ip = '198.51.100.1';
  const recipient = Keypair.random().publicKey();
  const hashes = Array.from({ length: 4 }, () => randomBytes(32).toString('hex'));
  const rec = (type) => ({ type, account: recipient, starting_balance: '1.6000000', _links: { self: { href: 'https://example.invalid/'.padEnd(400, 'x') } }, paging_token: '1', created_at: 'x' });
  s.horizon.effects.set(hashes[0], [rec('account_created'), rec('account_credited')]);
  s.horizon.effects.set(hashes[1], [rec('account_created')]);
  const read = (h, from = ip) => run(s, s.req(`/api/tx/${h}?recipient=${recipient}`, { ip: from }), 100);
  assert.equal((await read(hashes[0])).status, 200);
  assert.equal((await read(hashes[1])).status, 200);
  const past = await read(randomBytes(32).toString('hex'));
  assert.deepEqual([past.status, past.body.code], [503, 'Busy']);
  const cached = await read(hashes[0]);
  assert.equal(cached.status, 200);
  assert.equal(cached.body.steps[0].done, true);
  assert.deepEqual(Object.keys(s.app.txCache.get(hashes[0])[0]).sort(), ['account', 'starting_balance', 'type']);
  // the records bound: 2 + 1 + 3 > 5 drops the least recently read (hashes[1])
  s.horizon.effects.set(hashes[2], [rec('a'), rec('b'), rec('c')]);
  assert.equal((await read(hashes[2], '198.51.100.2')).status, 200);
  assert.deepEqual([...s.app.txCache.keys()], [hashes[0], hashes[2]]);
  s.horizon.effects.set(hashes[3], [rec('a')]);
  assert.equal((await read(hashes[3], '198.51.100.3')).status, 200);
  assert.deepEqual([...s.app.txCache.keys()], [hashes[2], hashes[3]]);
});

test('an account lookup of one network is not shared with another: a party at the edge of its share whose lookup of an honest recipient fails and is refused on retry does not fail the honest visitor reading it at the same time', async () => {
  const s = start({ budgets: { horizon: { perHour: 3_000, ownReserve: 600, groupDivisor: 600 } } }); // a group: 4 an hour
  const party = '198.51.100.7';
  for (let i = 0; i < 3; i++) assert.equal((await run(s, s.req(`/api/account/${Keypair.random().publicKey()}`, { ip: party }), 100)).status, 200);
  const g = Keypair.random().publicKey();
  s.horizon.failTimes(1); // the party's lookup is dropped; its retry is past its share
  const a = s.req(`/api/account/${g}`, { ip: party });
  const h = s.req(`/api/account/${g}`, { ip: '100.64.9.9' });
  await s.clock.runUntil(s.clock.now() + 10_000);
  const [ra, rh] = await Promise.all([a, h]);
  assert.deepEqual([ra.status, ra.body.share], [503, 4], show(ra.body));
  assert.equal(rh.status, 200, show(rh.body));
  assert.equal(s.app.budgets.horizon.usedBy('100.64.9.9'), 1);
});

test("a refusal of the relayer's own request that reaches a visitor (the price, during a pause) is 503 Busy with when to ask again, never an internal error", async () => {
  const s = start({
    priceSource: {
      get: async () => {
        throw new BudgetError('mainnet Horizon asked the relayer to slow down; not asked again for 40s', 40);
      },
    },
  });
  const r = await run(s, s.req('/api/config', { ip: '198.51.100.1' }), 100);
  assert.deepEqual([r.status, r.body.code, r.body.retryAfterSec, r.headers['retry-after']], [503, 'Busy', 40, '40']);
  assert.ok(!s.logs.some(([, m]) => /internal error/.test(m)));
  void makePriceSource;
});

test('a 429 from Horizon to a request sent before a pause ended belongs to that pause even when answered after it: 30 s, not doubled', async () => {
  let armed = false;
  let n = 0;
  let clock = null;
  let inner = null;
  const fetchImpl = async (url, init) => {
    if (armed && String(url).startsWith(`${HORIZON_TESTNET}/accounts/G`)) {
      const k = ++n;
      if (k === 1) return new Response('{}', { status: 429, headers: { 'retry-after': '2' } });
      if (k === 2) {
        await clock.sleep(3_000);
        return new Response('{}', { status: 429 });
      }
    }
    return inner(url, init);
  };
  const s = start({ fetchImpl });
  clock = s.clock;
  inner = s.horizon.fetchImpl;
  await run(s, Promise.resolve(), 2_000);
  armed = true;
  const reads = [s.req(`/api/account/${Keypair.random().publicKey()}`, { ip: '198.51.100.1' }), s.req(`/api/account/${Keypair.random().publicKey()}`, { ip: '198.51.100.2' })];
  await s.clock.runUntil(s.clock.now() + 5_000);
  const r = await Promise.all(reads);
  assert.deepEqual(r.map((x) => x.status), [503, 503]);
  const b = s.app.budgets.horizon;
  assert.deepEqual([n, b.stats.throttled, b.stats.pauses], [2, 2, 1]);
  assert.ok(b.pausedMs() > 25_000 && b.pausedMs() <= THROTTLE_MS, String(b.pausedMs()));
});

test("a landing's enforcing simulation waits for its turn as its owner's group (the least used group's landings first), the send queue's sends and polls as the relayer's", async () => {
  const s = start();
  const ip = '198.51.100.1';
  const kp = Keypair.random();
  const p = await run(s, s.req('/api/land/prepare', { body: { instance: 'circle', messageHex: circleMessageHex(kp.publicKey()), attestationHex: CIRCLE_ATT }, ip }), 100);
  assert.equal(p.status, 200, show(p.body));
  const rpc = s.app.budgets.rpc;
  const turn = rpc.turn.bind(rpc);
  const groups = [];
  rpc.turn = (via) => (via.cls === 'landing' && groups.push(via.group), turn(via));
  const r = await run(s, s.submitPrepared({ ip, kp, prepared: p.body }), 30_000);
  assert.equal(r.status, 200, show(r.body));
  assert.equal(groups[0], ip, show(groups));
  assert.ok(groups.slice(1).length >= 2 && groups.slice(1).every((g) => g === '(signed)'), show(groups));
});

test("a prepare for a recipient read in the last 5 s asks Horizon nothing and needs nothing of its group's Horizon share: it is admitted with that share used up", async () => {
  const s = start({ budgets: { horizon: { perHour: 3_000, ownReserve: 600, groupDivisor: 600 } } }); // a group: 4 an hour
  const ip = '198.51.100.1';
  for (let i = 0; i < 3; i++) assert.equal((await run(s, s.req(`/api/account/${Keypair.random().publicKey()}`, { ip }), 100)).status, 200);
  const kp = Keypair.random();
  assert.equal((await run(s, s.req(`/api/account/${kp.publicKey()}`, { ip }), 100)).status, 200);
  assert.equal(s.app.budgets.horizon.usedBy(ip), 4);
  const fresh = await run(s, s.req(`/api/account/${Keypair.random().publicKey()}`, { ip }), 100);
  assert.deepEqual([fresh.status, fresh.body.share], [503, 4]);
  const p = await run(s, s.req('/api/land/prepare', { body: { instance: 'circle', messageHex: circleMessageHex(kp.publicKey()), attestationHex: CIRCLE_ATT }, ip }), 100);
  assert.equal(p.status, 200, show(p.body));
  assert.equal(s.app.budgets.horizon.usedBy(ip), 4);
});
