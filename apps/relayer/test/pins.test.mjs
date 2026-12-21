// Pins for rules whose loss changes no honest outcome within the attacker's budget, so that no other test would
// notice: who owns a message that several networks prepare (its owner's turn in the queues), what makes a
// message "already waiting", when a transaction past its ledger bound is given up, the IPv4-mapped block rule,
// and the bad-submission check made before a submission's body is read.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { Keypair } from '@stellar/stellar-sdk';
import { Penalties, blockRules } from '../door.mjs';
import { Sender } from '../sender.mjs';
import { CIRCLE_ATT, circleMessageHex, simRelayer } from './sim.mjs';

const realClock = () => ({ now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), every: () => {}, runUntil: async () => {}, idle: async () => {}, stop: () => {}, pending: () => 0 });
const sims = [];
after(() => {
  for (const s of sims) s.clock.stop();
});
const start = (opts) => {
  const s = simRelayer(opts);
  sims.push(s);
  return s;
};
/** `promise`, after the virtual clock has run `ms` (everything it waits on is a timer of that clock). */
const after_ = async (s, promise, ms = 1000) => {
  await s.clock.runUntil(s.clock.now() + ms);
  return promise;
};
const show = (x) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? String(v) : v));
const prepareAs = (s, ip, messageHex, instance = 'circle') => s.req('/api/land/prepare', { body: { instance, messageHex, attestationHex: CIRCLE_ATT }, ip });

test("a message prepared by two networks waits in its first preparer's turn: the other's submission of it takes that network's slot, verification turn and send turn, not its own (the owner stays the first, after later prepares look at the table again)", async () => {
  const s = start();
  const lane = s.app.lanes.circle;
  const kp = Keypair.random();
  const messageHex = circleMessageHex(kp.publicKey());
  const [A, B, C] = ['198.51.100.1', '198.51.100.2', '198.51.100.3'];
  const a = await after_(s, prepareAs(s, A, messageHex));
  assert.equal(a.status, 200, show(a.body));
  const bind = lane.sessions.get(a.body.session).bind;
  assert.equal(lane.owners.get(bind), A);
  // another network prepares the same message (the recipient's key is the party's): admitted, owned by A still
  const b = await after_(s, prepareAs(s, B, messageHex));
  assert.equal(b.status, 200, show(b.body));
  assert.notEqual(b.body.session, a.body.session);
  // a third network's prepare looks at the whole table again, both sessions of the message in it
  const c = await after_(s, s.scriptVisit(C, { instance: 'circle', mode: 'hold' }));
  assert.equal(c.status, 200);
  assert.equal(lane.owners.get(bind), A);
  // B signs and submits its session: every turn it takes is A's
  const seen = { gate: [], verify: [], send: [] };
  const wrap = (obj, name, list, at) => {
    const f = obj[name].bind(obj);
    obj[name] = (...args) => {
      list.push(args[at]);
      return f(...args);
    };
  };
  wrap(lane.gate, 'acquire', seen.gate, 1);
  wrap(lane.verify, 'enqueue', seen.verify, 0);
  wrap(lane.sender, 'send', seen.send, 0);
  const sub = await after_(s, s.submitPrepared({ ip: B, kp, prepared: b.body }), 30_000);
  assert.equal(sub.status, 200, show(sub.body));
  assert.deepEqual(seen, { gate: [A], verify: [A], send: [A] });
});

test('a prepare in progress owns its message from the moment it is admitted (before its simulations end), so a second network preparing it meanwhile is counted for the first', async () => {
  const s = start();
  const lane = s.app.lanes.circle;
  const messageHex = circleMessageHex(Keypair.random().publicKey());
  // the recording simulations wait until released
  let release;
  const gate = new Promise((r) => (release = r));
  const simulate = s.rpc.simulateTransaction.bind(s.rpc);
  let calls = 0;
  s.rpc.simulateTransaction = async (...args) => {
    calls++;
    await gate;
    return simulate(...args);
  };
  const A = '198.51.100.1';
  const B = '2001:db8:77:1::1';
  const pa = prepareAs(s, A, messageHex);
  for (let i = 0; i < 100 && calls === 0; i++) await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1, 'A is simulating');
  assert.equal(lane.preparing.size, 1);
  assert.deepEqual([...lane.owners.values()], [A]); // owned since it was admitted
  const pb = prepareAs(s, B, messageHex);
  for (let i = 0; i < 100 && calls < 2; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual([...lane.owners.values()], [A]);
  release();
  const [ra, rb] = await after_(s, Promise.all([pa, pb]));
  assert.deepEqual([ra.status, rb.status], [200, 200]);
  assert.equal(lane.owners.get(lane.sessions.get(rb.body.session).bind), A);
});

test('a message already waiting adds nothing to send: another network preparing it is admitted even when the queue has as many networks as it can be sure of sending, while that network\'s own new message is told 503 Busy', async () => {
  const s = start();
  const lane = s.app.lanes.circle;
  lane.sender.serviceMs = 100_000; // sends measured slow: room for 2 networks
  assert.equal(lane.capacity().groups, 2);
  const held = [];
  for (const ip of ['198.51.100.1', '198.51.100.2']) {
    const kp = Keypair.random();
    const messageHex = circleMessageHex(kp.publicKey());
    const r = await after_(s, prepareAs(s, ip, messageHex));
    assert.equal(r.status, 200, show(r.body));
    held.push({ messageHex, r });
  }
  const third = '198.51.100.3';
  const fresh = await after_(s, prepareAs(s, third, circleMessageHex(Keypair.random().publicKey())));
  assert.deepEqual([fresh.status, fresh.body.code, fresh.body.limit], [503, 'Busy', 'queue']);
  const same = await after_(s, prepareAs(s, third, held[0].messageHex));
  assert.equal(same.status, 200, show(same.body));
  // the same message prepared twice is one message waiting, for its first network
  assert.equal(lane.sessions.get(same.body.session).bind, lane.sessions.get(held[0].r.body.session).bind);
  assert.equal(lane.owners.size, 2);
  assert.equal(lane.owners.get(lane.sessions.get(same.body.session).bind), '198.51.100.1');
});

test('NotApplied at the ledger bound itself: a transaction in no ledger once the network reaches the ledger its bound excludes is given up at that poll (one ledger earlier it is polled on)', async () => {
  let latest = 100;
  let polls = 0;
  const server = {
    getTransaction: async () => {
      polls++;
      return { status: 'NOT_FOUND', latestLedger: latest };
    },
  };
  const sender = new Sender({ keypair: Keypair.random(), server, sleep: async () => {}, pollAttempts: 4 });
  sender.seq = 7n;
  await assert.rejects(sender.confirm('ab'.repeat(32), { maxLedger: 100 }), (e) => e.code === 'NotApplied');
  assert.equal(polls, 1);
  assert.equal(sender.seq, null); // read again: that transaction did not use it
  polls = 0;
  latest = 99;
  await assert.rejects(sender.confirm('ab'.repeat(32), { maxLedger: 100 }), (e) => e.code === 'Timeout');
  assert.equal(polls, 4);
});

test('a blocked IPv4 address is blocked in its IPv4-mapped IPv6 form too (a dual-stack listener sees ::ffff:a.b.c.d), in the BlockList the listening socket is given', () => {
  assert.deepEqual(blockRules('198.51.100.7'), [
    ['addAddress', '198.51.100.7', 'ipv4'],
    ['addSubnet', '::ffff:198.51.100.7', 128, 'ipv6'],
  ]);
  const penalties = new Penalties();
  const server = {};
  penalties.attach(server);
  penalties.block('198.51.100.7');
  penalties.rebuild();
  assert.ok(server.blockList instanceof net.BlockList);
  for (const [a, family] of [['198.51.100.7', 'ipv4'], ['::ffff:198.51.100.7', 'ipv6'], ['::ffff:c633:6407', 'ipv6']]) assert.equal(server.blockList.check(a, family), true, a);
  for (const [a, family] of [['198.51.100.8', 'ipv4'], ['::ffff:198.51.100.8', 'ipv6'], ['2001:db8::1', 'ipv6']]) assert.equal(server.blockList.check(a, family), false, a);
});

test('a submission from a visitor past its bad-submission budget is answered 429 from its headers alone: its body is never waited for', async () => {
  const s = start({ clock: realClock(), paced: false });
  const server = http.createServer(s.app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    const post = () => fetch(`http://127.0.0.1:${port}/api/land/submit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 'nope', signedEntryXdr: 'AAAA' }) }).then((r) => r.status);
    const statuses = [];
    for (let i = 0; i < 21; i++) statuses.push(await post());
    assert.deepEqual([statuses.slice(0, 20).every((x) => x === 410), statuses[20]], [true, 429]);
    // headers only, a body announced and never sent: answered at once
    const answer = await new Promise((resolve, reject) => {
      const c = net.connect(port, '127.0.0.1');
      let buf = '';
      const timer = setTimeout(() => {
        c.destroy();
        reject(new Error(`no answer before the body (got ${JSON.stringify(buf)})`));
      }, 10_000);
      c.setEncoding('utf8');
      c.on('data', (d) => {
        buf += d;
        if (buf.includes('\r\n\r\n')) {
          clearTimeout(timer);
          c.destroy();
          resolve(buf);
        }
      });
      c.on('error', () => {});
      c.write(`POST /api/land/submit HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n`);
    });
    assert.match(answer, /^HTTP\/1\.1 429 /);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});
