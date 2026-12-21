// What a party with up to 16 IPv4 addresses and four IPv6 /48s (and up to 10 real Circle attestations an
// hour) can do to the public relayer, on the fake testnet in virtual time (sim.mjs): each attack at its
// budget, with honest visitors landing through the page's own flow (a whole simulated day of all of them
// together is day.test.mjs). Also the parts that make it so: the fair scheduler, the slot gate, the
// counters, the send queue (Sender) and the connection caps.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Account, Keypair } from '@stellar/stellar-sdk';
import { FairScheduler, MAX_SESSIONS, Penalties, RateLimiter, RequestGuard, Sender, SessionTable, SlotGate, TOPUP_EVERY_MS, openFrontDoor, rateLimitedLog } from '../server.mjs';
import { CIRCLE_ATT, XLM, circleKp, circleMessageHex, rehearsalKp, simRelayer } from './sim.mjs';
import { TAL_RETRY_MS, talWaitMs } from '../sender.mjs';

const HOUR = 3_600_000;
const V4 = Array.from({ length: 16 }, (_, i) => `198.51.100.${i + 1}`);
const NETS = [0xa1, 0xa2, 0xa3, 0xa4];
let hostN = 0;
/** A fresh /64 of attacking /48 number `net` (each call another /64 of the same /48). */
const v6 = (net) => `2001:db8:${net.toString(16)}:${(++hostN % 65536).toString(16)}::1`;
let honestN = 0;
/** A fresh honest visitor (an IPv4 address nobody else uses). */
const honestIp = () => {
  honestN++;
  return `100.64.${Math.floor(honestN / 250)}.${(honestN % 250) + 1}`;
};
const sims = [];
/**
 * These tests await bursts of requests without moving the virtual clock, so the upstream services' tokens are
 * not counted here (a bucket that never runs dry); everything else of the pace holds (places in flight, turn
 * order, waiting caps). The pace with its tokens runs in the day (day.test.mjs) and in upstream.test.mjs.
 */
const UNMETERED = Object.freeze({ horizon: { burst: 1e9 }, rpc: { burst: 1e9 }, mainnet: { burst: 1e9 } });
const sim = (opts = {}) => {
  const s = simRelayer({ budgets: UNMETERED, ...opts });
  sims.push(s);
  return s;
};
after(() => {
  // the relayer secrets never appear in an answer or a log line
  for (const s of sims) {
    s.clock.stop();
    for (const [, m] of s.logs) for (const k of [circleKp, rehearsalKp]) assert.ok(!String(m).includes(k.secret()), 'a log line carried a relayer secret');
  }
});
const enforced = (s) => s.rpc.calls.simulate.filter((m) => m === 'enforce').length;
const histogram = (list) => {
  const out = {};
  for (const x of list) out[x] = (out[x] ?? 0) + 1;
  return out;
};
const code = (r) => `${r.stage} ${r.status}${r.body?.code ? ` ${r.body.code}` : ''}${r.body?.bucket ? ` ${r.body.bucket}` : ''}`;

// ---------------------------------------------------------------- the parts

test('FairScheduler: one at a time, groups round-robin in the order they joined, no memory of earlier turns', async () => {
  const q = new FairScheduler({ concurrency: 1 });
  const order = [];
  let release;
  const block = new Promise((r) => (release = r));
  const run = (name) => async () => {
    order.push(name);
    if (name === 'a1') await block;
  };
  const all = [q.enqueue('A', run('a1'))]; // starts at once
  for (let i = 2; i <= 5; i++) all.push(q.enqueue('A', run(`a${i}`))); // one group floods: A joins the ring
  all.push(q.enqueue('B', run('b1')), q.enqueue('B', run('b2')));
  all.push(q.enqueue('C', run('c1')));
  all.push(q.enqueue('D', run('d1'))); // joined after C: behind it in the round
  assert.deepEqual([q.groups, q.waiting(), q.waiting('A')], [4, 8, 4]);
  release();
  await Promise.all(all);
  assert.deepEqual(order, ['a1', 'a2', 'b1', 'c1', 'd1', 'a3', 'b2', 'a4', 'a5']);
  // nothing is remembered: A, served five times, joining before a newcomer E goes before it, as any group would
  assert.equal(q.groups, 0);
  const again = [];
  const later = [q.enqueue('X', async () => again.push('x1')), q.enqueue('A', async () => again.push('a6')), q.enqueue('E', async () => again.push('e1')), q.enqueue('A', async () => again.push('a7'))];
  await Promise.all(later);
  assert.deepEqual(again, ['x1', 'a6', 'e1', 'a7']);
});

test('SlotGate: at most one submission per visitor and two per group at once; the rest wait in order, never overtaking their own visitor or group, never refused', async () => {
  const g = new SlotGate({ perClient: 1, perGroup: 2 });
  const got = [];
  const ask = (client, group) => g.acquire(client, group).then(() => got.push(client));
  await ask('a1', 'A');
  await ask('a2', 'A');
  const waiting = [ask('a3', 'A'), ask('a1', 'A'), ask('b1', 'B')];
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got, ['a1', 'a2', 'b1']); // B is not held back by A's queue
  assert.deepEqual([g.waiting('A'), g.load('A'), g.load('B')], [2, 4, 1]);
  g.release('a1', 'A');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got, ['a1', 'a2', 'b1', 'a3']); // a3 came first; a1's second waits for it
  g.release('a2', 'A');
  g.release('a3', 'A');
  await Promise.all(waiting);
  assert.deepEqual(got, ['a1', 'a2', 'b1', 'a3', 'a1']);
});

test('RateLimiter: Retry-After counts from the oldest hit still in the window (R04); pruning looks at a bounded number of keys per request and still drops every old one', () => {
  let t = 0;
  const l = new RateLimiter(() => t);
  const two = [2, HOUR];
  l.hit('land', 'k'); // t = 0
  t = 1_000_000;
  l.hit('land', 'k');
  t = 2_000_000;
  l.hit('land', 'k'); // three in the window, two allowed: one more fits once the second-oldest leaves
  t = 2_500_000;
  assert.throws(() => l.check('land', 'k', two), (e) => e.extra.retryAfterSec === (1_000_000 + HOUR - 2_500_000) / 1000);
  l.hits.clear();
  t = 0;
  l.hit('x', 'k');
  t = 3_000_000;
  l.hit('x', 'k');
  assert.throws(() => l.check('x', 'k', two), (e) => e.extra.retryAfterSec === 600); // the oldest (t = 0) leaves at one hour
  // 10,000 keys: each request looks at 32 of them; after keys / 32 requests every old key is gone
  l.hits.clear();
  t = 0;
  for (let i = 0; i < 10_000; i++) l.hit('read', `v${i}`);
  t = 2 * HOUR;
  l.hit('read', 'fresh');
  let looked = 0;
  for (let i = 0; i < Math.ceil(10_001 / 32) + 1; i++) {
    const before = l.hits.size;
    l.pruneSome(HOUR);
    looked = Math.max(looked, before - l.hits.size);
  }
  assert.ok(looked <= 32);
  assert.deepEqual([...l.hits.keys()], ['read|fresh']);
});

test('SlotGate: the per-visitor cap holds on its own (F16), and a newcomer of a group never overtakes that group\'s waiting submission (F17)', async () => {
  const g = new SlotGate({ perClient: 1, perGroup: 5 });
  const got = [];
  const ask = (client, group) => g.acquire(client, group).then(() => got.push(client));
  await ask('a1', 'A');
  const second = ask('a1', 'A'); // the group has room, the visitor has not
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got, ['a1']);
  const other = ask('a2', 'A'); // fits, but a submission of its group is waiting: it waits behind it
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got, ['a1']);
  g.release('a1', 'A');
  await Promise.all([second, other]);
  assert.deepEqual(got, ['a1', 'a1', 'a2']);
});

test('SessionTable: expired sessions are dropped and never counted (F07); with the table full the oldest idle session of the group holding the most goes, not of another (F10)', () => {
  let t = 0;
  const tbl = new SessionTable({ max: 4, perClient: 5, perGroup: 5, now: () => t });
  const add = (id, client, group, ttl = 1000) => tbl.add(id, { client, group, expiresAt: t + ttl, inFlight: false, used: false });
  add('x1', 'x', 'X');
  add('x2', 'x', 'X');
  t = 500;
  add('y1', 'y', 'Y', 10_000);
  t = 1000; // x1 and x2 expired
  assert.deepEqual(tbl.count('x', 'X'), { client: 0, group: 0, all: 1 });
  assert.equal(tbl.has('x1'), false);
  assert.deepEqual(tbl.waitingOf('x'), []);
  // the table full: Y holds 3 (its oldest is the oldest of all), Z holds 1 older than Y's newest
  add('y2', 'y', 'Y', 10_000);
  add('z1', 'z', 'Z', 10_000);
  add('y3', 'y2', 'Y', 10_000);
  assert.equal(tbl.size, 4);
  tbl.makeRoom('w', 'W');
  assert.deepEqual([...tbl.map.keys()], ['y2', 'z1', 'y3']); // y1, of the group holding the most
  add('w1', 'w', 'W', 10_000);
  // Y's idle ones all being submitted: the next group with the most gives up its oldest idle one
  for (const id of ['y2', 'y3']) tbl.map.get(id).inFlight = true;
  tbl.makeRoom('v', 'V');
  assert.deepEqual([...tbl.map.keys()], ['y2', 'y3', 'w1']);
});

test('RateLimiter: memory stays flat under any number of hits: a key keeps at most its limit\'s count of times, and at most maxKeys keys are kept (a new caller past them is told 503, an uncounted refusal is not stored)', () => {
  let t = 0;
  const l = new RateLimiter(() => t, { maxKeys: 3 });
  const twenty = [20, HOUR];
  for (let i = 0; i < 100_000; i++) l.hit('refused', 'v', twenty);
  assert.equal(l.stored(), 20);
  assert.throws(() => l.check('refused', 'v', twenty), (e) => e.status === 429 && e.extra.retryAfterSec === 3600);
  for (let i = 0; i < 10_000; i++) l.hit('nolimit', 'v'); // a hit that names no limit keeps 4,096 at most
  assert.equal(l.hits.get('nolimit|v').length, 4096);
  l.take('a', 'k', twenty);
  assert.equal(l.hits.size, 3);
  assert.throws(() => l.take('b', 'k', twenty), (e) => e.status === 503 && e.code === 'Busy' && e.extra.limit === 'visitors');
  assert.equal(l.hit('c', 'k', twenty), false);
  assert.equal(l.hits.size, 3);
  l.take('a', 'k', twenty); // a caller it has seen is still counted
  assert.equal(l.used('a', 'k', HOUR), 2);
  t = 2 * HOUR;
  l.prune(HOUR);
  assert.equal(l.hits.size, 0);
  l.take('b', 'k', twenty);
});

test('rateLimitedLog: at most N lines a minute; the first line of a later minute says how many were left out', () => {
  let t = 0;
  const lines = [];
  const log = rateLimitedLog((m) => lines.push(m), { perMin: 3, now: () => t });
  for (let i = 0; i < 1000; i++) log(`line ${i}`);
  assert.deepEqual(lines, ['line 0', 'line 1', 'line 2']);
  t = 60_000;
  log('next');
  assert.deepEqual(lines.slice(3), ['(997 log lines left out in the last minute with lines: over 3 a minute)', 'next']);
});

test('front door: past 16 open connections from one address, or 32 from one /48, a new one is closed before anything is read; closing frees the place; past 16 new connections at once (or 0.5 a second) from an address, or 32 (1 a second) from a /48, too; a key blocked has its open connections closed, its new ones closed at once, and is listed in the BlockList', () => {
  let t = 1_766_000_000_000;
  const http = new EventEmitter();
  const handed = [];
  http.on('connection', (s) => handed.push(s));
  const logs = [];
  const penalties = new Penalties({ now: () => t });
  const door = openFrontDoor(http, { penalties, now: () => t, log: (m) => logs.push(m) });
  assert.equal(door.server.maxConnections, 1024);
  const open = (remoteAddress) => {
    const s = Object.assign(new EventEmitter(), { remoteAddress, destroyed: false, resumed: false, destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('close'); } }, resume() { this.resumed = true; } });
    door.server.emit('connection', s);
    return s;
  };
  const one = Array.from({ length: 17 }, () => open('::ffff:198.51.100.7'));
  assert.deepEqual(one.map((s) => s.destroyed), [...Array(16).fill(false), true]);
  assert.ok(one.slice(0, 16).every((s) => s.resumed && handed.includes(s)), 'handed over and resumed');
  assert.ok(!handed.includes(one[16]) && !one[16].resumed, 'closed before a byte was read');
  assert.equal(open('198.51.100.8').destroyed, false); // another address
  // a place frees when one closes, but the address opened 16 at once: the next waits for its rate (0.5 a second)
  one[0].emit('close');
  assert.equal(open('198.51.100.7').destroyed, true);
  assert.match(logs.at(-1), /^connection from 198\.51\.100\.7 closed: more than 16 new connections at once or 0\.5 a second/);
  t += 2_000;
  assert.equal(open('198.51.100.7').destroyed, false);
  // one /48: 32 from many /64s, then closed
  const wide = Array.from({ length: 33 }, (_, i) => open(`2001:db8:a1:${i.toString(16)}::1`));
  assert.deepEqual(wide.map((s) => s.destroyed), [...Array(32).fill(false), true]);
  assert.match(logs.at(-1), /^connection from 2001:db8:a1:20::\/64 closed: 16 open from that address or 32 from its network already$/);
  for (const s of wide) s.emit('close');
  // all closed, but the /48 opened 32 at once: its next new connection waits for the /48's rate (1 a second)
  assert.equal(open('2001:db8:a1:99::1').destroyed, true);
  t += 1_000;
  assert.equal(open('2001:db8:a1:99::1').destroyed, false);
  // a key blocked: its open connections are closed at once, before what they hold is read
  const held = [open('198.51.100.9'), open('198.51.100.9'), open('198.51.100.10')];
  penalties.block('198.51.100.9');
  assert.deepEqual(held.map((s) => s.destroyed), [true, true, false]);
  const wide2 = [open('2001:db8:b2:1::1'), open('2001:db8:b2:2::1')];
  penalties.block('2001:db8:b2::/48');
  assert.deepEqual(wide2.map((s) => s.destroyed), [true, true]);
  // a blocked visitor and a blocked /48: closed at once (nothing logged for them), and in the listening socket's BlockList
  penalties.block('203.0.113.5');
  penalties.block('2001:db8:bad::/48');
  t += 1_000;
  penalties.tick();
  const before = logs.length;
  assert.equal(open('203.0.113.5').destroyed, true);
  assert.equal(open('2001:db8:bad:1234::9').destroyed, true);
  assert.equal(logs.length, before);
  const bl = door.server.blockList;
  assert.deepEqual([bl.check('203.0.113.5', 'ipv4'), bl.check('::ffff:203.0.113.5', 'ipv6'), bl.check('2001:db8:bad:77::1', 'ipv6'), bl.check('2001:db8:bae::1', 'ipv6'), bl.check('203.0.113.6', 'ipv4')], [true, true, true, false, false]);
  // the block ends (30 s): open again, and the BlockList is rebuilt without it
  t += 30_000;
  assert.equal(open('203.0.113.5').destroyed, false);
  assert.equal(door.server.blockList.check('203.0.113.5', 'ipv4'), false);
});

test('request guard: an address gets 120 requests at once and 2 a second, a /48 240 and 4 a second for all its /64s; past that the address (or the /48) is blocked for 30 s, doubled on each repeat within 30 minutes (at most 15 minutes); API requests in progress at most 8 an address, 16 a /48', () => {
  let t = 1_766_000_000_000;
  const penalties = new Penalties({ now: () => t });
  const g = new RequestGuard({ now: () => t, penalties });
  const v = '198.51.100.20';
  for (let i = 0; i < 120; i++) assert.equal(g.request(v, v), null, `request ${i}`);
  const over = g.request(v, v);
  assert.deepEqual([over.key, over.retryAfterSec], [v, 30]);
  assert.equal(penalties.blocked(v), true);
  assert.equal(g.request('198.51.100.21', '198.51.100.21'), null); // another address
  t += 29_000;
  assert.equal(g.request(v, v)?.why, 'blocked');
  t += 1_000;
  // unblocked; 30 s refilled 60 tokens: the 61st request at once is a repeat within 30 minutes: 60 s this time
  for (let i = 0; i < 60; i++) assert.equal(g.request(v, v), null, `after the block, request ${i}`);
  assert.equal(g.request(v, v).retryAfterSec, 60);
  // a sustained 2 a second never runs out
  const w = '198.51.100.22';
  for (let i = 0; i < 2_000; i++) {
    t += 500;
    assert.equal(g.request(w, w), null, `steady ${i}`);
  }
  // one /48: 240 at once from fresh /64s (each with a full bucket of its own), then the /48 is blocked
  const net = (i) => `2001:db8:c0:${i.toString(16)}::/64`;
  for (let i = 0; i < 240; i++) assert.equal(g.request(net(i), '2001:db8:c0::/48'), null, `/64 ${i}`);
  const wide = g.request(net(999), '2001:db8:c0::/48');
  assert.equal(wide.key, '2001:db8:c0::/48');
  assert.equal(penalties.blocked('2001:db8:c0::/48'), true);
  assert.equal(g.request(net(1000), '2001:db8:c0::/48')?.why, 'blocked');
  // in progress: 8 an address, 16 a /48
  const slots = Array.from({ length: 9 }, () => g.enter('198.51.100.30', '198.51.100.30'));
  assert.deepEqual(slots.map(Boolean), [...Array(8).fill(true), false]);
  slots[0].leave();
  slots[0].leave(); // twice is once
  assert.ok(g.enter('198.51.100.30', '198.51.100.30'));
  assert.equal(g.enter('198.51.100.30', '198.51.100.30'), null);
  const v6slots = Array.from({ length: 17 }, (_, i) => g.enter(`2001:db8:d0:${i}::/64`, '2001:db8:d0::/48'));
  assert.deepEqual(v6slots.map(Boolean), [...Array(16).fill(true), false]);
});

test('request guard: blocks escalate 30 s, 60 s, 120 s ... at most 15 minutes for repeats within 30 minutes, and start over after a quiet half hour', () => {
  let t = 1_766_000_000_000;
  const p = new Penalties({ now: () => t });
  const lengths = [];
  for (let i = 0; i < 7; i++) {
    lengths.push(p.block('198.51.100.40') / 1000);
    t += lengths.at(-1) * 1000 + 1000; // the block ends; it strikes again a second later
  }
  assert.deepEqual(lengths, [30, 60, 120, 240, 480, 900, 900]);
  t += 31 * 60_000;
  assert.equal(p.block('198.51.100.40'), 30_000);
  assert.equal(p.block('198.51.100.40'), 0); // blocked already
});

test('Sender: the sequence number is tracked locally (read once), a busy account is retried with the same envelope, a stale sequence number read again, a dropped send looked up first', async () => {
  const s = sim();
  const { clock } = s;
  const lands = [];
  for (let i = 0; i < 6; i++) lands.push(s.scriptVisit(V4[i]));
  await clock.runUntil(clock.now() + 120_000);
  const r = await Promise.all(lands);
  assert.deepEqual(r.map(code), Array(6).fill('submit 200'));
  const sender = s.app.lanes.rehearsal.sender;
  assert.equal(sender.stats.resynced, 1); // read once, then kept locally
  assert.ok(sender.stats.tryAgainLater > 0); // one transaction per ledger: the others were told TRY_AGAIN_LATER and sent again
  // each landing went to the network as one envelope (resent as it was), and one per ledger
  const hashes = s.rpc.calls.send.filter((tx) => tx.source === rehearsalKp.publicKey()).map((tx) => Buffer.from(tx.hash()).toString('hex'));
  assert.equal(new Set(hashes).size, 6);
  assert.equal(new Set(r.map((x) => x.body.ledger)).size, 6);
  // the account used elsewhere (its sequence number moved): txBadSeq, read again, built again, landed
  s.rpc.st.seqs.set(rehearsalKp.publicKey(), s.rpc.st.seqs.get(rehearsalKp.publicKey()) + 1n);
  const bad = s.scriptVisit(V4[7]);
  await clock.runUntil(clock.now() + 60_000);
  assert.equal(code(await bad), 'submit 200');
  assert.equal(sender.stats.resynced, 2);
  // a send dropped on the way: looked up, then the same envelope again
  s.rpc.st.drops = 1;
  const before = s.rpc.calls.send.length;
  const dropped = s.scriptVisit(V4[8]);
  await clock.runUntil(clock.now() + 60_000);
  assert.equal(code(await dropped), 'submit 200');
  const sent = s.rpc.calls.send.slice(before).map((tx) => Buffer.from(tx.hash()).toString('hex'));
  assert.equal(new Set(sent).size, 1);
  assert.ok(sent.length >= 2);
});

test('Sender: a signature that would expire before its turn is never sent (ExpiredInQueue): 503, nothing sent, its landing tokens back; landings resume when the network does', async () => {
  // the network stops closing ledgers for 20 minutes after the first landing: the account's pending transaction
  // blocks the queue, and the next landing's signature (valid 180 ledgers, 15 minutes) runs out waiting: once
  // the last reading of the network's ledger is old, the relayer counts a ledger every 5 s from it (it never
  // assumes the network slower than that)
  let stalled = false;
  const s = sim({ ledgerMs: () => (stalled ? 20 * 60_000 : 5000) });
  const { clock } = s;
  const first = s.scriptVisit(V4[0]);
  await clock.runUntil(clock.now() + 1000);
  stalled = true;
  await clock.runUntil(clock.now() + 6000); // the ledger that closes now is the last for 20 minutes
  const second = s.scriptVisit(V4[1]);
  const third = s.scriptVisit(V4[2]);
  await clock.runUntil(clock.now() + 18 * 60_000);
  assert.equal(code(await first), 'submit 200');
  const [b, c] = [await second, await third];
  // the second was sent (the network took it: it waits for a ledger that does not come; the answer says it may
  // still land); the third waited behind it (the account's one pending transaction) until its signature could
  // no longer apply in time, and was never sent
  assert.deepEqual([b.status, b.body.code], [504, 'Timeout'], JSON.stringify(b.body));
  assert.deepEqual([c.status, c.body.code, c.body.sent], [503, 'ExpiredInQueue', false], JSON.stringify(c.body));
  assert.match(c.body.error, /the recipient's signature expires at ledger \d+ and the network is at about \d+: a transaction sent now might not apply before it; nothing was sent/);
  // its landing tokens went back (V02): only the two sent count
  assert.equal(s.app.limiter.used('land', `rehearsal:${V4[2]}`, HOUR), 0);
  assert.equal(s.app.limiter.used('land:rehearsal', '*', HOUR), 2);
  // the network moves again: the second lands as it was sent (its signature still valid), nothing sent could
  // not apply, and the third visitor's landing tokens went back: it lands now
  stalled = false;
  await clock.runUntil(clock.now() + 10 * 60_000);
  assert.equal(s.rpc.st.txs.has(b.body.hash), true);
  assert.deepEqual([s.rpc.st.landed, s.rpc.st.expiredOnApply, s.rpc.st.droppedByBounds], [2, 0, 0]); // the first and the second; the third never went
  const again = s.scriptVisit(V4[2]);
  await clock.runUntil(clock.now() + 2 * 60_000);
  assert.equal(code(await again), 'submit 200');
});

/** A real landing job (session, signed entry, enforcing simulation, expiry) as the relayer queues it: one landing on a sim, captured. */
async function realJob() {
  const s = sim();
  const sender = s.app.lanes.rehearsal.sender;
  const send = sender.sendNow.bind(sender);
  let job = null;
  sender.sendNow = (j) => {
    job ??= j;
    return send(j);
  };
  const r = s.scriptVisit(V4[15]);
  await s.clock.runUntil(s.clock.now() + 30_000);
  assert.equal(code(await r), 'submit 200');
  return job;
}

/** A Sender on a stub RPC: `answers` are what sendTransaction answers in turn (an Error is thrown); `seen(hash)` what getTransaction knows. */
function stubSender({ answers, seen = () => false, ledger = 0, sleep = async () => {}, talRetryMs = 0 }) {
  const calls = { send: [], getAccount: 0, getTransaction: 0 };
  const server = {
    getAccount: async (g) => (calls.getAccount++, new Account(g, '100')),
    sendTransaction: async (tx) => {
      const hash = Buffer.from(tx.hash()).toString('hex');
      calls.send.push(hash);
      const a = answers.shift() ?? { status: 'PENDING' };
      if (a instanceof Error) throw a;
      return { hash, ...a };
    },
    getTransaction: async (hash) => (calls.getTransaction++, seen(hash) ? { status: 'SUCCESS', ledger: 1 } : { status: 'NOT_FOUND' }),
  };
  const t = 1_766_000_000_000;
  const sender = new Sender({ keypair: rehearsalKp, server, now: () => t, sleep, talRetryMs });
  if (ledger) sender.observeLedger(ledger);
  return { sender, calls };
}

test('Sender edges: sent while the network is two ledgers before the signature\'s expiry (a ledger to spare), never one before it or at it (N02, LOW-2); the transaction carries the signature\'s expiry as its ledger bound; an older ledger reading never moves the estimate back (N09)', async () => {
  const job = await realJob();
  const e = job.expiration;
  assert.equal(job.maxLedger, e + 1); // the relayer queues every landing with its bound
  const before = stubSender({ answers: [], ledger: e - 2 });
  const ok = await before.sender.sendNow(job);
  assert.match(ok.hash, /^[0-9a-f]{64}$/);
  assert.equal(before.calls.send.length, 1);
  // valid only in ledgers up to the signature's expiry: past it the network drops it, and no fee is charged
  assert.deepEqual([Number(ok.tx.ledgerBounds.minLedger), Number(ok.tx.ledgerBounds.maxLedger)], [0, e + 1]);
  for (const ledger of [e - 1, e]) {
    const late = stubSender({ answers: [], ledger });
    await assert.rejects(late.sender.sendNow(job), (err) => err.code === 'ExpiredInQueue' && err.signatureExpirationLedger === e && err.latestLedger === ledger);
    assert.equal(late.calls.send.length, 0);
  }
  // N09
  const at = stubSender({ answers: [], ledger: e });
  at.sender.observeLedger(e - 50);
  assert.equal(at.sender.ledgerNow(), e);
});

test('Sender edges: a send that never reached the network goes again as the very same envelope, not rebuilt (N10); a stale sequence number answered after an earlier copy of the envelope applied is that landing, not a reason to build another (N11)', async () => {
  const job = await realJob();
  // N10: the connection drops; the hash is not on the network; the same envelope again (a second later, when a
  // rebuilt one would carry other time bounds and so another hash)
  const slow = stubSender({ answers: [Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), { status: 'PENDING' }], sleep: (ms) => new Promise((r) => setTimeout(r, Math.max(ms, 1100))) });
  const sent = await slow.sender.sendNow(job);
  assert.equal(slow.calls.send.length, 2);
  assert.equal(slow.calls.send[0], slow.calls.send[1]);
  assert.equal(sent.hash, slow.calls.send[0]);
  // N11: the first copy was told TRY_AGAIN_LATER, the second txBadSeq, because the first applied meanwhile
  let applied = null;
  const twice = stubSender({ answers: [{ status: 'TRY_AGAIN_LATER' }, { status: 'ERROR', errorResult: { result: { type: 'txBadSeq' } } }], seen: (h) => h === applied });
  const send = twice.sender.server.sendTransaction;
  twice.sender.server.sendTransaction = async (tx) => {
    const r = await send(tx);
    applied ??= r.hash;
    return r;
  };
  const r = await twice.sender.sendNow(job);
  assert.equal(r.hash, applied);
  assert.deepEqual([twice.calls.send.length, twice.calls.getAccount, twice.sender.stats.resynced], [2, 1, 1]); // read once, never again
});

test('TRY_AGAIN_LATER (the account\'s previous transaction waits for its ledger): the same envelope again after 0.5 s, then 1 s, 2 s and at most 2.5 s (half a ledger), so a send waiting a ledger for its turn asks the network about four times, not ten', async () => {
  const job = await realJob();
  const waits = [];
  const tal = () => ({ status: 'TRY_AGAIN_LATER' });
  const x = stubSender({ answers: [tal(), tal(), tal(), tal(), tal()], sleep: async (ms) => waits.push(ms), talRetryMs: TAL_RETRY_MS });
  const sent = await x.sender.sendNow(job);
  assert.deepEqual(waits, [500, 1000, 2000, 2500, 2500]);
  assert.equal(x.calls.send.length, 6);
  assert.ok(x.calls.send.every((h) => h === sent.hash)); // the same envelope each time
  assert.deepEqual([1, 2, 3, 4, 5].map((k) => talWaitMs(k)), [500, 1000, 2000, 2500, 2500]);
  // the next send starts again at 0.5 s
  waits.length = 0;
  const y = stubSender({ answers: [tal()], sleep: async (ms) => waits.push(ms), talRetryMs: TAL_RETRY_MS });
  await y.sender.sendNow(job);
  assert.deepEqual(waits, [500]);
});

test('submit: a second session of the same message is refused while the first is being sent (V23: AlreadySubmitting, nothing simulated for it); a visitor\'s slot is freed when the network accepts its landing, not when it is confirmed (V24)', async () => {
  const s = sim();
  const { clock } = s;
  // one rehearsal message prepared twice (two sessions, one message): the first submitted, then the second
  const kp = Keypair.random();
  const ip = V4[3];
  const msg = await s.req('/api/rehearsal/message', { body: { recipient: kp.publicKey() }, ip });
  const p1 = await s.req('/api/land/prepare', { body: { instance: 'rehearsal', ...msg.body }, ip });
  const p2 = await s.req('/api/land/prepare', { body: { instance: 'rehearsal', ...msg.body }, ip: V4[4] });
  const first = s.submitPrepared({ ip, kp, prepared: p1.body });
  await clock.runUntil(clock.now() + 1); // the first is in its slot
  const enforcedBefore = enforced(s);
  const second = await s.submitPrepared({ ip: V4[4], kp, prepared: p2.body });
  assert.deepEqual([second.status, second.body.code, second.body.sent], [409, 'AlreadySubmitting', false]);
  assert.equal(enforced(s), enforcedBefore);
  await clock.runUntil(clock.now() + 30_000);
  assert.equal(code(await first), 'submit 200');
  // V24: confirmation held back (getTransaction says NOT_FOUND for a minute); the visitor's next landing is
  // verified and sent meanwhile, since its slot was freed when the network took the first
  const getTransaction = s.rpc.getTransaction.bind(s.rpc);
  const slowUntil = clock.now() + 60_000;
  s.rpc.getTransaction = async (h) => (clock.now() < slowUntil ? { status: 'NOT_FOUND' } : getTransaction(h));
  const a = s.scriptVisit(V4[5]);
  await clock.runUntil(clock.now() + 8_000);
  assert.equal(s.app.lanes.rehearsal.gate.load(V4[5]), 0); // accepted, being confirmed: no slot held
  const sentBefore = s.rpc.calls.send.length;
  const b = s.scriptVisit(V4[5]);
  await clock.runUntil(clock.now() + 20_000);
  assert.ok(s.rpc.calls.send.length > sentBefore, 'the second landing was sent while the first was still being confirmed');
  await clock.runUntil(clock.now() + 2 * 60_000);
  assert.deepEqual([code(await a), code(await b)], ['submit 200', 'submit 200']);
});

// ---------------------------------------------------------------- each attack at its budget

test('submission flood at the budget: 40,000 malformed or unknown-session submissions (every attacking address and /48, from a fresh /64 each time) keep a bounded number of counters (20 a visitor, 40 a /48, then 429 before the body is read) and log nothing for them; an honest visitor lands at once', async () => {
  const s = sim();
  const { clock } = s;
  const bodies = [{ session: 'no-such-session', signedEntryXdr: 'AAAA' }, { session: 7 }, { signedEntryXdr: 'AAAA' }, { session: 'x'.repeat(65), signedEntryXdr: 'AAAA' }];
  const answers = [];
  const logsBefore = s.logs.length;
  for (let i = 0; i < 40_000; i++) {
    const ip = i % 5 === 4 ? v6(NETS[i % 4]) : V4[i % 16];
    const r = await s.req('/api/land/submit', { body: bodies[i % bodies.length], ip });
    answers.push(`${r.status} ${r.body.code}`);
  }
  const h = histogram(answers);
  // each IPv4 address 20 (its own), each /48 40 (shared by all its /64s); everything after: 429, nothing read
  assert.equal(h['429 RateLimited'], 40_000 - 16 * 20 - 4 * 40);
  assert.equal((h['410 SessionExpired'] ?? 0) + (h['400 BadRequest'] ?? 0), 16 * 20 + 4 * 40);
  // the counters: every key at most its limit's count, the keys at most one per address, /48 and /64 that got in
  assert.ok(s.app.limiter.stored() <= 16 * 20 + 4 * 40 * 2, `${s.app.limiter.stored()} times stored`);
  assert.ok(s.app.limiter.hits.size <= 16 + 4 + 4 * 40, `${s.app.limiter.hits.size} keys`);
  assert.ok(s.logs.length - logsBefore < 10, `${s.logs.length - logsBefore} log lines`);
  // an honest visitor beside it: lands without a wait
  const page = s.pageLanding(honestIp());
  await clock.runUntil(clock.now() + 60_000);
  const p = await page;
  assert.ok(p.ok, p.err?.message);
  assert.deepEqual(p.busy, []);
  assert.ok(p.ms <= 30_000, `${p.ms} ms`);
  // another /64 of an attacking /48 shares that /48's budget: told so when it asks to land, before it signs
  const neighbour = s.pageLanding(v6(NETS[0]));
  await clock.runUntil(clock.now() + 60_000);
  const n = await neighbour;
  assert.deepEqual([n.ok, n.err?.status, n.err?.code, n.err?.bucket, Boolean(n.err?.afterRelease)], [false, 429, 'RateLimited', 'badsubmit48', false]);
});

/** Every attacking group's most waiting (2): two prepared rehearsal landings each, held back unsigned. */
async function armAll(s) {
  const ips = [...V4.flatMap((a) => [a, a]), ...NETS.flatMap((net) => [v6(net), v6(net)])];
  return Promise.all(ips.map((ip) => s.scriptVisit(ip, { mode: 'hold' })));
}

test('returning visitor (MEDIUM 1): with every attacking group holding its 2 landings armed (prepared, not sent), an address that already landed 0 to 4 times this hour lands each time through the page without a 503 and within 3 minutes', async () => {
  const s = sim();
  const { clock } = s;
  const ip = honestIp();
  for (let k = 0; k < 5; k++) {
    const armed = await armAll(s); // again each time: earlier ones expired or were replaced
    assert.ok(armed.filter((x) => x.stage === 'held').length >= 30, histogram(armed.map(code)));
    const page = s.pageLanding(ip);
    await clock.runUntil(clock.now() + 4 * 60_000);
    const p = await page;
    assert.ok(p.ok, `landing ${k + 1}: ${p.err?.message}`);
    assert.deepEqual(p.busy, [], `landing ${k + 1}`);
    assert.ok(p.ms <= 180_000, `landing ${k + 1}: ${p.ms} ms`);
  }
  assert.equal(s.app.limiter.used('land', `rehearsal:${ip}`, HOUR), 5);
});

test('late arming (MEDIUM 1): the attacker signs its 40 armed landings and sends them all after an honest visitor\'s prepare, just before its submit: the visitor\'s landing is still sent within 3 minutes of pressing Land (one turn of each group ahead of it, round-robin), and every armed one too (none expires in the queue)', async () => {
  const s = sim();
  const { clock } = s;
  for (const returning of [false, true]) {
    const ip = returning ? V4[0].replace('198.51.100', '100.65.0') : honestIp();
    if (returning) {
      for (let k = 0; k < 3; k++) {
        const pre = s.scriptVisit(ip);
        await clock.runUntil(clock.now() + 30_000);
        assert.equal(code(await pre), 'submit 200');
      }
    }
    const armed = (await armAll(s)).filter((x) => x.stage === 'held');
    assert.equal(armed.length, 40);
    const t0 = clock.now();
    const honest = await s.scriptVisit(ip, { mode: 'hold' });
    assert.equal(code(honest), 'held 200');
    const theirs = armed.map((x) => s.submitPrepared({ ip: x.ip, kp: x.kp, prepared: x.body }));
    await clock.runUntil(clock.now() + 1);
    const mine = s.submitPrepared({ ip, kp: honest.kp, prepared: honest.body });
    let sentAt = null;
    mine.then(() => (sentAt = clock.now()));
    await clock.runUntil(clock.now() + 6 * 60_000);
    assert.equal(code(await mine), 'submit 200');
    assert.ok(sentAt - t0 <= 180_000, `${returning ? 'returning' : 'fresh'}: landed ${(sentAt - t0) / 1000} s after its prepare`);
    assert.deepEqual(histogram((await Promise.all(theirs)).map(code)), { 'submit 200': 40 });
    assert.equal(s.rpc.st.expiredOnApply, 0);
    await clock.runUntil(clock.now() + 60 * 60_000); // the hour's landings forgotten before the next round
  }
});

test('H1 at the budget: 16 IPv4 addresses and four /48s (from thousands of /64s) preparing all they can for minutes hold at most 40 of the 1,000 sessions of an instance (two waiting a network); an honest session is never evicted and lands', async () => {
  const s = sim();
  const { clock } = s;
  const honestKp = Keypair.random();
  const ip = honestIp();
  const msg = await s.req('/api/rehearsal/message', { body: { recipient: honestKp.publicKey() }, ip });
  const prep = await s.req('/api/land/prepare', { body: { instance: 'rehearsal', ...msg.body }, ip });
  assert.equal(prep.status, 200);
  const until = clock.now() + 3 * 60_000;
  const held = [];
  for (const a of V4) for (let i = 0; i < 30; i++) held.push(s.scriptVisit(a, { mode: 'hold', retryUntil: until }));
  for (const net of NETS) for (let i = 0; i < 60; i++) held.push(s.scriptVisit(v6(net), { mode: 'hold', retryUntil: until }));
  let most = 0;
  s.clock.every(1000, () => (most = Math.max(most, s.app.lanes.rehearsal.sessions.size)));
  await clock.runUntil(until);
  const r = await Promise.all(held);
  // every prepare was answered with a session or, before anything was signed, with when to ask again
  assert.deepEqual(Object.keys(histogram(r.map(code))).sort(), ['held 200', 'prepare 503 Busy']);
  assert.ok(most <= 2 * (16 + 4) + 1, `at most ${most} sessions`);
  assert.ok(most < MAX_SESSIONS / 5);
  assert.equal(s.app.sessions.has(prep.body.session), true);
  // the honest visitor signs and lands
  const { signRecipientEntries } = await import('../../../packages/sdk/src/land.mjs');
  const expect = { ...prep.body.expect, fee: BigInt(prep.body.expect.fee), xlm: BigInt(prep.body.expect.xlm) };
  const [entry] = await signRecipientEntries([prep.body.entryXdr], honestKp, prep.body.validUntilLedger, 'Test SDF Network ; September 2015', expect);
  const sub = s.req('/api/land/submit', { body: { session: prep.body.session, signedEntryXdr: entry.toXDR('base64') }, ip });
  await clock.runUntil(clock.now() + 30_000);
  assert.equal((await sub).status, 200);
  // a newcomer while they keep at it: lands through the page without a wait
  const next = [];
  for (const a of V4) for (let i = 0; i < 5; i++) next.push(s.scriptVisit(a, { mode: 'hold' }));
  const page = s.pageLanding(honestIp());
  await clock.runUntil(clock.now() + 120_000);
  await Promise.all(next);
  const p = await page;
  assert.ok(p.ok, p.err?.message);
  assert.deepEqual(p.busy, []);
});

test('H2 at the budget: 480 submissions with signatures that do not verify (16 x 20 + 4 x 40, every attacker at once, as fast as it can) are refused on the relayer\'s own check; none is simulated or queued; an honest landing beside them goes out in the next ledger', async () => {
  const s = sim();
  const { clock } = s;
  const chain = async (n, ip) => {
    const out = [];
    for (let i = 0; i < n; i++) out.push(await s.scriptVisit(typeof ip === 'function' ? ip() : ip, { mode: 'badsig' }));
    return out;
  };
  const bad = [...V4.map((a) => chain(20, a)), ...NETS.map((net) => chain(40, () => v6(net)))];
  const honest = s.pageLanding(honestIp());
  await clock.runUntil(clock.now() + 60_000);
  const r = (await Promise.all(bad)).flat();
  assert.deepEqual(histogram(r.map(code)), { 'submit 400 BadSignature': 480 });
  assert.ok(r.every((x) => x.body.sent === false));
  const h = await honest;
  assert.ok(h.ok, h.err?.message);
  assert.ok(h.ms <= 15_000, `${h.ms} ms`);
  assert.equal(enforced(s), 1); // the honest landing's only
  assert.equal(s.app.lanes.rehearsal.sender.stats.accepted, 1);
  // each of them is now held back at prepare (told before signing), its own budget used
  const more = await s.scriptVisit(V4[0], { mode: 'badsig' });
  assert.equal(code(more), 'prepare 429 RateLimited refused');
  const more48 = await s.scriptVisit(v6(NETS[0]), { mode: 'badsig' });
  assert.equal(code(more48), 'prepare 429 RateLimited refused48');
});

test('H3 at the budget: rehearsal landings from every attacking address queued at once never delay a Circle landing (its own relayer account, its own queue): sent in the next ledger, while the rehearsal queue still sends', async () => {
  const s = sim();
  const { clock } = s;
  // every landing their limits allow, as fast as they can: each address two at a time (its most waiting),
  // each /48 from two /64s at a time
  const chain = async (n, ip) => {
    const out = [];
    for (let i = 0; i < n; i++) out.push(await s.scriptVisit(typeof ip === 'function' ? ip() : ip, { retryUntil: clock.now() + HOUR }));
    return out;
  };
  const flood = [...V4.flatMap((a) => [chain(3, a), chain(2, a)]), ...NETS.flatMap((net) => [chain(5, () => v6(net)), chain(5, () => v6(net))])];
  await clock.runUntil(clock.now() + 20_000);
  const queued = s.app.lanes.rehearsal.sender.queue.size + s.app.lanes.rehearsal.gate.waiters.length;
  assert.ok(queued >= 15, `queued ${queued}`);
  const t0 = clock.now();
  const circle = s.pageLanding(honestIp(), { instance: 'circle' });
  const rehearsal = s.pageLanding(honestIp());
  await clock.runUntil(clock.now() + 20_000);
  const c = await circle;
  assert.ok(c.ok, c.err?.message);
  assert.ok(c.ms <= 12_000, `${c.ms} ms`); // one or two ledgers
  assert.equal(c.out.landed.relayer, circleKp.publicKey());
  assert.ok(s.app.lanes.rehearsal.sender.queue.size > 0, 'the rehearsal queue was still sending');
  await clock.runUntil(t0 + 30 * 60_000);
  const h = await rehearsal;
  assert.ok(h.ok, h.err?.message);
  assert.ok(h.ms <= 180_000, `${h.ms} ms`);
  assert.equal(h.out.landed.relayer, rehearsalKp.publicKey());
  const r = (await Promise.all(flood)).flat();
  assert.deepEqual(histogram(r.map(code)), { 'submit 200': 16 * 5 + 4 * 10 });
  assert.equal(s.rpc.st.expiredOnApply, 0);
});

test('H4 at the budget: 16 IPv4 addresses and four /48s using up every hourly limit they have (rehearsal messages, prepares, landings, refusals, reads) leave every global valve open: an honest visitor lands at once, rehearsal and Circle', async () => {
  const s = sim();
  const { clock } = s;
  const until = clock.now() + HOUR;
  const jobs = [];
  const reader = Keypair.random().publicKey();
  for (const a of V4) {
    jobs.push(
      (async () => {
        const out = [];
        for (let i = 0; i < 6; i++) out.push(code(await s.scriptVisit(a, { retryUntil: until }))); // the sixth is over the limit
        for (let i = 0; i < 20; i++) out.push(code({ stage: 'garbage', ...(await s.req('/api/land/submit', { body: { session: `nope${i}`, signedEntryXdr: 'AAAA' }, ip: a })) }));
        for (let i = 0; i < 61; i++) out.push(code({ stage: 'read', ...(await s.req(`/api/account/${reader}`, { ip: a })) }));
        for (let i = 0; i < 31; i++) out.push(code({ stage: 'message', ...(await s.req('/api/rehearsal/message', { body: { recipient: reader }, ip: a })) }));
        return out;
      })(),
    );
  }
  for (const net of NETS) {
    jobs.push(
      (async () => {
        const out = [];
        for (let i = 0; i < 11; i++) out.push(code(await s.scriptVisit(v6(net), { retryUntil: until })));
        for (let i = 0; i < 40; i++) out.push(code({ stage: 'garbage', ...(await s.req('/api/land/submit', { body: { session: `nope${i}`, signedEntryXdr: 'AAAA' }, ip: v6(net) })) }));
        for (let i = 0; i < 121; i++) out.push(code({ stage: 'read', ...(await s.req(`/api/account/${reader}`, { ip: v6(net) })) }));
        for (let i = 0; i < 61; i++) out.push(code({ stage: 'message', ...(await s.req('/api/rehearsal/message', { body: { recipient: reader }, ip: v6(net) })) }));
        return out;
      })(),
    );
  }
  for (let i = 0; i < 10; i++) jobs.push(s.scriptVisit(V4[i], { instance: 'circle', retryUntil: until }).then((r) => [code(r)]));
  await clock.runUntil(clock.now() + 30 * 60_000);
  const per = await Promise.all(jobs);
  const v4 = histogram(per.slice(0, 16).flat());
  assert.deepEqual(v4, {
    'submit 200': 16 * 5,
    'prepare 429 RateLimited land': 16,
    'garbage 410 SessionExpired': 16 * 20, // its refusal budget: now held back at prepare
    'read 200': 16 * 60,
    'read 429 RateLimited read': 16,
    'message 200': 16 * 24, // 30 an hour, 6 used above
    'message 429 RateLimited rehearsal': 16 * 7,
  });
  const v48 = histogram(per.slice(16, 20).flat());
  assert.deepEqual(v48, {
    'submit 200': 4 * 10,
    'prepare 429 RateLimited land48': 4,
    'garbage 410 SessionExpired': 4 * 40,
    'read 200': 4 * 120,
    'read 429 RateLimited read48': 4,
    'message 200': 4 * 49, // 60 an hour, 11 used above
    'message 429 RateLimited rehearsal48': 4 * 12,
  });
  assert.deepEqual(histogram(per.slice(20).flat()), { 'submit 200': 10 });
  // honest visitors, rehearsal and Circle, from an IPv4 address and from a /64 of another /48: landed
  for (const [ip, instance] of [[honestIp(), 'rehearsal'], ['2001:db8:beef:1::1', 'rehearsal'], [honestIp(), 'circle']]) {
    const p = s.pageLanding(ip, { instance });
    await clock.runUntil(clock.now() + 30_000);
    const h = await p;
    assert.ok(h.ok, `${instance}: ${h.err?.message}`);
    assert.deepEqual(h.busy, []);
  }
  // what the global valves counted: far from their limits (their reads of one account came from the cache)
  const count = (k) => s.app.limiter.hits.get(k)?.length ?? 0;
  assert.equal(count('land:rehearsal|*'), 16 * 5 + 4 * 10 + 2);
  const h = s.app.budgets.horizon.state();
  assert.ok(h.visitorUsed < h.visitors / 4, JSON.stringify(h));
});

test('capacity: the groups that may have landings waiting are what two rounds of the queue (one send a ledger, verification 6 at a time) can send after 4 minutes to sign and a minute\'s margin within the 180-ledger signature window', () => {
  const s = sim();
  const lane = s.app.lanes.rehearsal;
  // nothing measured yet: a send is a ledger (5 s), a verification 1 s: ((900 - 240 - 60) / 2 - 1) / (5 + 1/6) = 57
  assert.deepEqual(lane.capacity(), { groups: 57, send: 5000, verify: 1000 });
  lane.sender.serviceMs = 6000;
  lane.verifyMs = 3000;
  assert.equal(lane.capacity().groups, Math.floor((300_000 - 3000) / (6000 + 3000 / 6))); // 45
  assert.ok(16 + 4 < 45); // the budget's groups leave room for at least 25 more
});

test('admission control: only as many groups may have landings waiting as the queue is sure to send in time, and a group at most 2; past either, prepare says 503 Busy with when to ask again (nothing signed, no session, no prepare taken, no simulation); the page asks once more after that wait and lands', async () => {
  // a shorter signature window (72 ledgers, 360 s): room for 5 groups (((360 - 240 - 60) / 2 - 1) / (5 + 1/6))
  const s = sim({ validForLedgers: 72 });
  const { clock } = s;
  assert.equal(s.app.lanes.rehearsal.capacity().groups, 5);
  // five visitors prepared (each admitted: room for five), not yet signed
  const held = await Promise.all(V4.slice(0, 5).map((a) => s.scriptVisit(a, { mode: 'hold' })));
  assert.deepEqual(held.map(code), Array(5).fill('held 200'));
  const before = s.app.lanes.rehearsal.sessions.size;
  const sims = s.rpc.calls.simulate.length;
  const ip = honestIp();
  const kp = Keypair.random();
  const msg = await s.req('/api/rehearsal/message', { body: { recipient: kp.publicKey() }, ip });
  const busy = await s.req('/api/land/prepare', { body: { instance: 'rehearsal', ...msg.body }, ip });
  assert.deepEqual([busy.status, busy.body.code, busy.body.limit, busy.body.networks, busy.body.most], [503, 'Busy', 'queue', 5, 5]);
  assert.match(busy.body.error, /^the rehearsal relayer has landings waiting from 5 networks, as many as it can be sure of sending before a signature made now expires \(one landing a ledger, networks in turn\): nothing to sign yet; try again in 5s$/);
  assert.equal(busy.headers['retry-after'], '5'); // a round of an empty queue: one send
  assert.equal(s.app.lanes.rehearsal.sessions.size, before);
  assert.equal(s.rpc.calls.simulate.length, sims);
  assert.equal(s.app.limiter.used('prepare', `rehearsal:${ip}`, HOUR), 0);
  // a group already waiting may add its second, not a third
  const second = await s.scriptVisit(V4[0], { mode: 'hold' });
  assert.equal(code(second), 'held 200');
  const third = await s.scriptVisit(V4[0], { mode: 'hold' });
  assert.deepEqual([third.status, third.body.code, third.body.limit, third.body.waiting], [503, 'Busy', 'group', 2]);
  assert.match(third.body.error, /^this address already has 2 landings waiting on the rehearsal instance, the most at once: nothing to sign yet; try again in \d+s$/);
  // the five sign and submit; a round of the queue is then the Retry-After: the page waits it once and lands
  const queued = held.map((x) => s.submitPrepared({ ip: x.ip, kp: x.kp, prepared: x.body }));
  await clock.runUntil(clock.now() + 1000);
  const waitingGroups = s.app.lanes.rehearsal.sender.queue.groups;
  assert.ok(waitingGroups >= 3, String(waitingGroups));
  const again = await s.req('/api/land/prepare', { body: { instance: 'rehearsal', ...msg.body }, ip });
  assert.deepEqual([again.status, again.body.limit, again.body.retryAfterSec], [503, 'queue', (waitingGroups + 1) * 5]); // V08: the round, not a constant
  const page = s.pageLanding(honestIp());
  await clock.runUntil(clock.now() + 5 * 60_000);
  const p = await page;
  assert.ok(p.ok, p.err?.message);
  assert.equal(p.busy.length, 1);
  assert.ok(p.ms <= 180_000, `${p.ms} ms`);
  assert.deepEqual((await Promise.all(queued)).map(code), Array(5).fill('submit 200'));
  assert.equal(s.rpc.st.expiredOnApply, 0);
  // a Circle visitor meanwhile: another queue, never told to wait for this one
  const c = s.pageLanding(honestIp(), { instance: 'circle' });
  await clock.runUntil(clock.now() + 30_000);
  assert.deepEqual((await c).busy, []);
});

test('landings waiting include submitted ones: a visitor whose two landings are both submitted (one in the send queue, one waiting behind it for its slot) cannot add a third until one is sent; nothing of theirs is replaced', async () => {
  const s = sim();
  const { clock } = s;
  const ip = V4[6];
  const [a, b, c] = await Promise.all([s.scriptVisit(ip, { mode: 'hold' }), s.scriptVisit(ip, { mode: 'hold' }), s.scriptVisit(V4[7], { mode: 'hold' })]);
  await clock.runUntil(clock.now() + 31_000); // old enough to be replaced, were they not submitted
  // another visitor's landing goes first: the account's one pending transaction until the next ledger
  const other = s.submitPrepared({ ip: V4[7], kp: c.kp, prepared: c.body });
  for (let i = 0; i < 1000 && s.rpc.calls.send.length === 0; i++) await new Promise((r) => setTimeout(r, 1));
  const sent = [a, b].map((x) => s.submitPrepared({ ip, kp: x.kp, prepared: x.body }));
  const gate = s.app.lanes.rehearsal.gate;
  for (let i = 0; i < 1000 && gate.waiters.length === 0; i++) await new Promise((r) => setTimeout(r, 1)); // signing takes real time
  assert.deepEqual([gate.load(ip), gate.waiters.length], [2, 1]); // one holds the visitor's slot, the second waits for it
  const third = await s.scriptVisit(ip, { mode: 'hold' });
  assert.deepEqual([third.status, third.body.code, third.body.limit, third.body.waiting], [503, 'Busy', 'group', 2]);
  await clock.runUntil(clock.now() + 60_000);
  assert.deepEqual((await Promise.all([...sent, other])).map(code), ['submit 200', 'submit 200', 'submit 200']);
  assert.equal(code(await s.scriptVisit(ip, { mode: 'hold' })), 'held 200');
});

test('a lower re-quote is refused before it takes a prepare or replaces the session at the landing limit (429); it keeps its group\'s place, so a full queue never refuses it', async () => {
  const s = sim({ limits: { landPerIp: [1, HOUR] } });
  const { clock } = s;
  const ip = '203.0.113.9';
  const [a, b] = await Promise.all([s.scriptVisit(ip, { mode: 'hold' }), s.scriptVisit(ip, { mode: 'hold' })]);
  const sent = s.submitPrepared({ ip, kp: a.kp, prepared: a.body });
  await clock.runUntil(clock.now() + 15_000);
  assert.equal((await sent).status, 200);
  const prepares = s.app.limiter.used('prepare', `rehearsal:${ip}`, HOUR);
  assert.equal(prepares, 2);
  const r = await s.req('/api/land/requote', { body: { session: b.body.session, measuredResourceFee: '1' }, ip });
  assert.deepEqual([r.status, r.body.code, r.body.bucket], [429, 'RateLimited', 'land']);
  assert.equal(s.app.limiter.used('prepare', `rehearsal:${ip}`, HOUR), prepares); // V20: no prepare taken
  assert.equal(s.app.sessions.has(b.body.session), true);
  // every place taken (room for 5 groups, 5 waiting): a lower re-quote of one of them is still answered
  const t = sim({ validForLedgers: 72 });
  const held = await Promise.all(V4.slice(0, 5).map((x) => t.scriptVisit(x, { mode: 'hold' })));
  assert.equal(code(await t.scriptVisit(honestIp(), { mode: 'hold' })), 'prepare 503 Busy');
  const lower = await t.req('/api/land/requote', { body: { session: held[0].body.session, measuredResourceFee: '1' }, ip: V4[0] });
  assert.equal(lower.status, 200, lower.body.error);
  assert.equal(t.app.limiter.used('prepare', `rehearsal:${V4[0]}`, HOUR), 2);
  assert.equal(t.app.sessions.has(held[0].body.session), false);
  assert.equal(t.app.sessions.has(lower.body.session), true);
});

test('drain: an account under 2,000 XLM is topped up by itself (a fresh Friendbot account merged in, at most once in 10 minutes, nothing secret printed); under 200 XLM its instance says 503 before anything is signed, the other instance lands', async () => {
  const s = sim({ xlm: { rehearsal: 150n * XLM }, friendbotDown: true });
  const { clock } = s;
  await clock.runUntil(clock.now() + 1000);
  const ip = honestIp();
  const low = await s.scriptVisit(ip);
  assert.deepEqual([low.status, low.body.code, low.body.limit], [503, 'RelayerLow', 'balance']);
  assert.match(low.body.error, /nothing to sign yet/);
  const c = s.pageLanding(honestIp(), { instance: 'circle' });
  await clock.runUntil(clock.now() + 30_000);
  assert.ok((await c).ok);
  // Friendbot down: tried once, then not again for 10 minutes; up again: merged in, the instance lands
  const tries = () => s.logs.filter(([, m]) => /topping up with a fresh Friendbot account/.test(m) && m.includes(rehearsalKp.publicKey())).map(([at]) => at);
  await clock.runUntil(clock.now() + 9 * 60_000);
  assert.equal(tries().length, 1);
  s.st.friendbotDown = false;
  await clock.runUntil(clock.now() + 3 * 60_000);
  assert.equal(tries().length, 2);
  assert.ok(tries()[1] - tries()[0] >= TOPUP_EVERY_MS);
  assert.ok(s.rpc.st.xlm.get(rehearsalKp.publicKey()) > 10_000n * XLM);
  assert.equal(s.st.friendbot.length, 1);
  const h = s.pageLanding(honestIp());
  await clock.runUntil(clock.now() + 60_000);
  assert.ok((await h).ok);
  // the fresh account's key never left the process: only its address is logged
  assert.ok(s.logs.some(([, m]) => m.includes(`fresh account ${s.st.friendbot[0].g}`)));
  assert.ok(s.logs.every(([, m]) => !/\bS[A-Z2-7]{55}\b/.test(m)));
});

// ---------------------------------------------------------------- round 3: whose a landing is, and what it costs

test('sessions belong to the visitor that prepared them (MEDIUM-1): beyond the budget, 56 groups (the queue\'s room, less one) hand their signed sessions to fresh addresses and keep preparing for 10 minutes; each landing is gated, queued and counted as its preparer\'s, so the send queue never holds more groups than admission let in, nothing expires in the queue or on the network, and an honest visitor lands within 3 minutes', async () => {
  const s = sim();
  const { clock } = s;
  const lane = s.app.lanes.rehearsal;
  const most = lane.capacity().groups;
  const setIps = Array.from({ length: most - 1 }, (_, i) => `10.1.${Math.floor(i / 250)}.${(i % 250) + 1}`);
  const freshIps = new Set();
  const freshIp = () => {
    const ip = `10.200.${Math.floor(freshIps.size / 250)}.${(freshIps.size % 250) + 1}`;
    freshIps.add(ip);
    return ip;
  };
  let maxRing = 0;
  let freshTurns = 0;
  clock.every(1000, () => {
    maxRing = Math.max(maxRing, lane.sender.queue.groups);
    for (const g of lane.sender.queue.queues.keys()) if (freshIps.has(g)) freshTurns++;
  });
  const answers = [];
  const handOff = (x) => s.submitPrepared({ ip: freshIp(), kp: x.kp, prepared: x.body }).then((r) => answers.push(code(r)));
  const held = new Map();
  await Promise.all(setIps.map(async (ip) => held.set(ip, [await s.scriptVisit(ip, { mode: 'hold' }), await s.scriptVisit(ip, { mode: 'hold' })].filter((x) => x.status === 200))));
  assert.equal([...held.values()].flat().length, 2 * setIps.length);
  const page = s.pageLanding(honestIp());
  await clock.runUntil(clock.now() + 2000);
  for (const list of held.values()) for (const x of list.splice(0, list.length - 1)) handOff(x);
  const until = clock.now() + 10 * 60_000;
  const minting = Promise.all(
    setIps.map(async (ip) => {
      while (clock.now() < until) {
        const n = await s.scriptVisit(ip, { mode: 'hold' });
        if (n.status !== 200) {
          await clock.sleep(Math.min((n.body?.retryAfterSec ?? 10) * 1000, Math.max(1, until - clock.now())));
          continue;
        }
        const old = held.get(ip).pop();
        held.set(ip, [n]);
        if (old) handOff(old);
      }
    }),
  );
  await clock.runUntil(until + 20 * 60_000);
  await minting;
  const p = await page;
  assert.ok(p.ok, p.err?.message);
  assert.ok(p.ms <= 180_000 && p.busy.length <= 1, JSON.stringify({ ms: p.ms, busy: p.busy }));
  const hist = histogram(answers);
  assert.ok(hist['submit 200'] > 2 * setIps.length - 10, JSON.stringify(hist)); // the party landed plenty (a session it held past 30 s was replaced by its own newer one: 410)
  for (const bad of ['submit 503 ExpiredInQueue', 'submit 503 NotApplied']) assert.equal(hist[bad], undefined, JSON.stringify(hist));
  assert.ok(maxRing <= most, `${maxRing} groups in the send queue, room for ${most}`);
  assert.equal(freshTurns, 0); // a fresh submitter never had a turn of its own
  assert.deepEqual([s.rpc.st.expiredOnApply, s.rpc.st.droppedByBounds], [0, 0]);
  // what the fresh addresses submitted was counted as the preparers' landings, not theirs
  for (const ip of [...freshIps].slice(0, 20)) assert.equal(s.app.limiter.used('land', `rehearsal:${ip}`, HOUR), 0, ip);
});

test('one Circle message prepared by 60 groups (MEDIUM-2, beyond the budget: one attestation, never landed, its sessions renewed before they expire) holds one place in the Circle queue, not 60: an honest Circle visitor every 5 minutes for an hour lands without being told to wait', async () => {
  const s = sim();
  const { clock } = s;
  const lane = s.app.lanes.circle;
  const t0 = clock.now();
  const messageHex = circleMessageHex(Keypair.random().publicKey());
  const attacker = [];
  let maxOwners = 0;
  clock.every(1000, () => {
    maxOwners = Math.max(maxOwners, new Set(lane.owners.values()).size);
  });
  const hold = async (ip) => {
    while (clock.now() < t0 + 75 * 60_000) {
      const p = await s.req('/api/land/prepare', { body: { instance: 'circle', messageHex, attestationHex: CIRCLE_ATT }, ip });
      attacker.push(`${p.status} ${p.body.code ?? ''}`);
      await clock.sleep(p.status === 200 ? 225_000 : (p.body.retryAfterSec ?? 10) * 1000);
    }
  };
  const holders = Array.from({ length: 60 }, (_, i) => clock.sleep(i * 200).then(() => hold(`203.0.113.${i + 1}`)));
  const honest = [];
  const honestLoop = (async () => {
    await clock.sleep(60_000);
    for (let i = 0; i < 12; i++) {
      honest.push(await s.pageLanding(honestIp(), { instance: 'circle' }));
      await clock.sleep(5 * 60_000);
    }
  })();
  await clock.runUntil(t0 + 80 * 60_000);
  await Promise.all([...holders, honestLoop]);
  assert.ok(histogram(attacker)['200 '] >= 60, JSON.stringify(histogram(attacker))); // the party holds its sessions
  assert.equal(honest.length, 12);
  for (const h of honest) {
    assert.ok(h.ok, h.err?.message);
    assert.deepEqual(h.busy, []);
    assert.ok(h.ms <= 180_000, `${h.ms} ms`);
  }
  assert.ok(maxOwners <= 2, `${maxOwners} groups owned waiting Circle messages at once`); // the party's one, and an honest one
});

test('a lower re-quote with both of its group\'s places taken (W09, W19): the message is waiting already, so admission has nothing to add; answered at once, whoever asks, and the group\'s other landing is untouched', async () => {
  const s = sim();
  const { clock } = s;
  const ip = V4[10];
  const [a, b] = await Promise.all([s.scriptVisit(ip, { mode: 'hold' }), s.scriptVisit(ip, { mode: 'hold' })]);
  await clock.runUntil(clock.now() + 31_000); // both old enough to be replaced by a newer prepare of the visitor's
  // the newer of the two re-quoted: the older (which a new prepare of the visitor's would replace) stays
  const [older, newer] = [a, b];
  assert.ok(s.app.sessions.get(older.body.session).createdAt <= s.app.sessions.get(newer.body.session).createdAt);
  const lower = await s.req('/api/land/requote', { body: { session: newer.body.session, measuredResourceFee: '1' }, ip: V4[11] });
  assert.equal(lower.status, 200, lower.body.error);
  assert.equal(s.app.sessions.has(newer.body.session), false);
  assert.equal(s.app.sessions.has(older.body.session), true); // its other place is not taken from it
  const fresh = s.app.sessions.get(lower.body.session);
  assert.deepEqual([fresh.client, fresh.group], [ip, ip]); // still the preparer's, not the asker's
  assert.equal(s.app.limiter.used('prepare', `rehearsal:${V4[11]}`, HOUR), 0);
  assert.equal(s.app.limiter.used('prepare', `rehearsal:${ip}`, HOUR), 3);
  // the group still owns two waiting messages: the re-quoted one and b
  const third = await s.req('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: (await s.req('/api/rehearsal/message', { body: { recipient: Keypair.random().publicKey() }, ip: V4[12] })).body.messageHex, attestationHex: 'aa'.repeat(65) }, ip: V4[12] });
  assert.notEqual(third.status, 503, 'another address is not affected');
  assert.equal(new Set([...s.app.lanes.rehearsal.owners.entries()].filter(([, g]) => g === ip).map(([bind]) => bind)).size, 2);
});

test('what a landing costs comes off the relayer\'s local balance as soon as it is sent (X12): it matches the account to the stroop before the next read, and an account that falls under 2,000 XLM starts its top-up at once, not at the next minute\'s read', async () => {
  const s = sim({ xlm: { rehearsal: 2_001n * XLM } });
  const { clock } = s;
  await clock.runUntil(clock.now() + 1000); // the first read (the relayer reads its accounts every minute)
  const b = s.app.lanes.rehearsal.sender.balance;
  assert.equal(b.stroops, 2_001n * XLM);
  const at = clock.now();
  const r = s.scriptVisit(V4[13]);
  await clock.runUntil(clock.now() + 15_000);
  assert.equal(code(await r), 'submit 200');
  // the landing's cost (its fee and the XLM it advanced) came off the local balance at once: the top-up started
  // from that figure, to the stroop, seconds after the landing and long before the next read
  const tx = s.rpc.calls.send.find((t) => t.source === rehearsalKp.publicKey() && t.operations[0].type === 'invokeHostFunction');
  const after = 2_001n * XLM - BigInt(tx.fee) - 16_000_000n;
  const started = s.logs.filter(([, m]) => m.includes(`relayer ${rehearsalKp.publicKey()} holds`));
  assert.equal(started.length, 1);
  assert.ok(started[0][0] - at < 15_000, `top-up started ${started[0][0] - at} ms after the landing`);
  assert.ok(started[0][1].includes(`holds ${after / XLM}.${(after % XLM).toString().padStart(7, '0')} XLM, under 2000`), started[0][1]);
  await clock.runUntil(clock.now() + 60_000);
  assert.equal(b.stroops, s.rpc.st.xlm.get(rehearsalKp.publicKey())); // and the next read agrees
});

test('verification and send times are measured (X14, Y03): slower simulations and slower ledgers shrink the groups admission lets wait, so that what it admits is still sent in time', async () => {
  // enforcing simulations take 4 s: the verification estimate follows
  const s = sim();
  const { clock } = s;
  const simulate = s.rpc.simulateTransaction.bind(s.rpc);
  s.rpc.simulateTransaction = async (...args) => {
    if (args[2] === 'enforce') await clock.sleep(4000);
    return simulate(...args);
  };
  const lane = s.app.lanes.rehearsal;
  assert.equal(lane.capacity().groups, 57);
  const r = s.scriptVisit(V4[14]);
  await clock.runUntil(clock.now() + 60_000);
  assert.equal(code(await r), 'submit 200');
  assert.ok(lane.verifyMs >= 4000, String(lane.verifyMs));
  assert.equal(lane.capacity().verify, Math.round(lane.verifyMs));
  assert.ok(lane.capacity().groups <= 52, JSON.stringify(lane.capacity()));
  // ledgers every 10 s and six landings at once: each waits for the account's previous one, so a send holds the
  // queue for about a ledger; the send estimate follows
  const t = sim({ ledgerMs: () => 10_000 });
  const lands = V4.slice(0, 6).map((ip) => t.scriptVisit(ip));
  await t.clock.runUntil(t.clock.now() + 3 * 60_000);
  assert.deepEqual((await Promise.all(lands)).map(code), Array(6).fill('submit 200'));
  const tl = t.app.lanes.rehearsal;
  assert.ok(tl.sender.serviceMs > 5000, String(tl.sender.serviceMs));
  assert.equal(tl.capacity().send, Math.round(tl.sender.serviceMs));
  assert.ok(tl.capacity().groups < 57, JSON.stringify(tl.capacity()));
});

test('a landing the network does not include before its signature expires (LOW-2) is dropped by its ledger bounds, never applied: no fee is charged, the visitor is told nothing landed (503 NotApplied, sent false), its landing tokens go back, and the relayer\'s next landing goes out', async () => {
  const s = sim({ pollAttempts: 2000 });
  const { clock } = s;
  await clock.runUntil(clock.now() + 1000);
  const relayer = rehearsalKp.publicKey();
  const before = s.rpc.st.xlm.get(relayer);
  const ip = V4[15];
  s.rpc.st.exclude = true; // accepted, then left out of every ledger
  const r = s.scriptVisit(ip);
  await clock.runUntil(clock.now() + 20 * 60_000);
  const x = await r;
  assert.deepEqual([x.status, x.body.code, x.body.sent], [503, 'NotApplied', false], JSON.stringify(x.body));
  assert.match(x.body.error, /is in no ledger up to \d+, and its ledger bound \(the recipient's signature\) let it apply only before \d+: nothing landed and no fee was charged/);
  assert.deepEqual([s.rpc.st.droppedByBounds, s.rpc.st.expiredOnApply, s.rpc.st.landed], [1, 0, 0]);
  assert.equal(s.rpc.st.xlm.get(relayer), before); // no fee
  assert.equal(s.app.lanes.rehearsal.sender.balance.stroops, before);
  assert.equal(s.app.limiter.used('land', `rehearsal:${ip}`, HOUR), 0);
  s.rpc.st.exclude = false;
  const next = s.scriptVisit(V4[15]);
  await clock.runUntil(clock.now() + 60_000);
  assert.equal(code(await next), 'submit 200');
});
