// Stress tests of the relayer's HTTP front over real sockets (npm run test:stress; not in npm test, whose runs
// must not depend on how loaded the machine is): 1,200 bad submissions whose bodies arrive after their
// headers, and an HTTP flood from a party at the budget (16 IPv4 addresses, four IPv6 /48s, unlimited CPU and
// bandwidth from them) while an honest visitor lands. They open thousands of connections at once and assert
// times, so a machine busy with other work can fail them (a connection reset by a full listen backlog, a slow
// event loop): run them alone. door.test.mjs has lighter versions of both that npm test runs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Keypair } from '@stellar/stellar-sdk';
import { signRecipientEntries } from '../../../../packages/sdk/src/land.mjs';
import { CONNECT_RATE_PER_CLIENT, REQUEST_RATE_PER_CLIENT, REQUEST_RATE_PER_GROUP, openFrontDoor } from '../../server.mjs';
import { PASS, simRelayer } from '../sim.mjs';

const realClock = () => ({ now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), every: () => {}, runUntil: async () => {}, idle: async () => {}, stop: () => {}, pending: () => 0 });
const closers = [];
after(async () => {
  for (const c of closers) await c();
});

/** Listens with `server`; returns its port, and closes it (and `http`'s connections) after the tests. */
async function listen(server, httpServer = server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => {
    server.close(() => r());
    httpServer.closeAllConnections?.();
  }));
  return server.address().port;
}

let nextPort = 41_000 + Math.floor(Math.random() * 4000);
/** One HTTP request from a local port of its own (`ports` maps it to an address): { status, json, ms }. Retried only when its port could not be bound (nothing was sent). */
async function call(port, path, { body, headers = {}, ports = null, address = null } = {}) {
  for (let attempt = 0; ; attempt++) {
    const localPort = nextPort++;
    if (ports && address) ports.set(localPort, address);
    try {
      return await new Promise((resolve, reject) => {
        const t0 = performance.now();
        const req = http.request(
          { method: body === undefined ? 'GET' : 'POST', path, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, createConnection: () => net.connect({ port, host: '127.0.0.1', localPort }) },
          (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (d) => (text += d));
            res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text || 'null'), ms: performance.now() - t0 }));
          },
        );
        req.on('error', reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
      });
    } catch (e) {
      if (attempt < 5 && (e.code === 'EADDRINUSE' || e.code === 'EADDRNOTAVAIL')) continue;
      throw e;
    }
  }
}

/** An honest rehearsal landing over HTTP: message, prepare, sign, submit. Returns { ms, steps: [[status, ms, code]] }. */
async function honestLanding(port, opts) {
  const t0 = performance.now();
  const kp = Keypair.random();
  const steps = [];
  const m = await call(port, '/api/rehearsal/message', { ...opts, body: { recipient: kp.publicKey() } });
  steps.push([m.status, Math.round(m.ms), m.json?.code]);
  if (m.status !== 200) return { ms: performance.now() - t0, steps };
  const p = await call(port, '/api/land/prepare', { ...opts, body: { instance: 'rehearsal', messageHex: m.json.messageHex, attestationHex: m.json.attestationHex } });
  steps.push([p.status, Math.round(p.ms), p.json?.code]);
  if (p.status !== 200) return { ms: performance.now() - t0, steps };
  const expect = { ...p.json.expect, fee: BigInt(p.json.expect.fee), xlm: BigInt(p.json.expect.xlm) };
  const [entry] = await signRecipientEntries([p.json.entryXdr], kp, p.json.validUntilLedger, PASS, expect);
  const sub = await call(port, '/api/land/submit', { ...opts, body: { session: p.json.session, signedEntryXdr: entry.toXDR('base64') } });
  steps.push([sub.status, Math.round(sub.ms), sub.json?.code]);
  return { ms: performance.now() - t0, steps };
}

test('bad submissions whose bodies arrive after their headers (HIGH-1, through a trusted proxy that streams bodies): 1,200 at once from 1,200 /64s of two /48s store at most each /48\'s budget of keys (40 visitors and the /48), and a fresh visitor is served', async () => {
  // the request guard's limits are lifted here, so that the bad-submission budget alone is what is tested (with
  // them, at most 16 API requests a /48 are even in progress: the next test)
  const s = simRelayer({ clock: realClock(), paced: false, trustProxy: 1, limiterMaxKeys: 1000, requestRatePerClient: [1e9, 1e9], requestRatePerGroup: [1e9, 1e9], inProgressPerClient: 1e9, inProgressPerGroup: 1e9 });
  const server = http.createServer(s.app.handler);
  server.maxConnections = 4000;
  const port = await listen(server);
  const socks = [];
  const answers = {};
  const done = [];
  for (let i = 0; i < 1200; i++) {
    if (i % 100 === 99) await new Promise((r) => setTimeout(r, 50));
    const c = net.connect(port, '127.0.0.1');
    c.setEncoding('utf8');
    let buf = '';
    c.on('data', (d) => (buf += d));
    c.on('error', () => {});
    done.push(new Promise((r) => c.on('close', () => {
      const k = `${/^HTTP\/1.1 (\d+)/.exec(buf)?.[1]} ${/"code":"(\w+)"/.exec(buf)?.[1]}`;
      answers[k] = (answers[k] ?? 0) + 1;
      r();
    })));
    socks.push(c);
    const xff = `2001:db8:${(0x77 + Math.floor(i / 600)).toString(16)}:${(i + 1).toString(16)}::1`;
    c.write(`POST /api/land/submit HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 5\r\nX-Forwarded-For: ${xff}\r\nConnection: close\r\n\r\n`);
  }
  await new Promise((r) => setTimeout(r, 500)); // every header passed the first check; every body is pending
  for (const c of socks) c.write('xxxxx'); // not JSON
  await Promise.all(done);
  assert.equal((answers['400 BadJson'] ?? 0) + (answers['429 RateLimited'] ?? 0), 1200, JSON.stringify(answers));
  assert.equal(answers['400 BadJson'], 80, JSON.stringify(answers)); // each /48's 40
  const bad = [...s.app.limiter.hits.keys()].filter((k) => k.startsWith('badsubmit'));
  assert.ok(bad.length <= 2 * 41, `${bad.length} bad-submission keys`);
  const honest = await call(port, '/api/rehearsal/message', { body: { recipient: Keypair.random().publicKey() }, headers: { 'x-forwarded-for': '198.51.100.7' } });
  assert.equal(honest.status, 200, JSON.stringify(honest.json));
});

test('HTTP flood at the budget (HIGH-2): 16 IPv4 addresses (16 connections each) and four /48s (32 each, every one from a fresh /64) pipelining requests as fast as they can; each is blocked once past its request budget (120 at once, 2 a second; a /48 240 and 4), its connections closed and new ones refused; an honest visitor from a fresh address lands throughout', async () => {
  const s = simRelayer({ clock: realClock(), paced: false, pollIntervalMs: 20 });
  const ports = new Map(); // local port -> the address it stands for (honest calls)
  const BASE = 20_000;
  const addressOf = (socket) => {
    const p = socket.remotePort;
    let a = ports.get(p);
    if (!a) {
      const i = Math.floor((p - BASE) / 1000);
      a = i < 16 ? `198.51.100.${i + 1}` : `2001:db8:a${i - 15}:${(p % 1000).toString(16)}::1`;
    }
    Object.defineProperty(socket, 'remoteAddress', { value: a, configurable: true });
    return a;
  };
  // every request the guard let through, by its key (the visitor; an IPv6 visitor also counts for its /48)
  const through = new Map();
  const request = s.app.guard.request.bind(s.app.guard);
  s.app.guard.request = (visitor, group) => {
    const r = request(visitor, group);
    if (!r) for (const k of new Set([visitor, group])) through.set(k, (through.get(k) ?? 0) + 1);
    return r;
  };
  let parsed = 0; // requests Node parsed and handed to the relayer's handler
  const httpServer = http.createServer((req, res) => {
    parsed++;
    return s.app.handler(req, res);
  });
  const door = openFrontDoor(httpServer, { penalties: s.app.penalties, addressOf });
  const port = await listen(door.server, httpServer);
  const offset = Math.floor(Math.random() * 400);
  const attackers = Array.from({ length: 20 }, (_, i) => ({ from: BASE + i * 1000 + offset, to: BASE + i * 1000 + 999, conns: i < 16 ? 16 : 32 }));
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  const t0 = performance.now();
  const MS = 5000;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../flood-client.mjs', import.meta.url)), JSON.stringify({ port, ms: MS, attackers })], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  const exited = new Promise((r) => child.on('exit', r));
  closers.push(() => child.kill());
  await new Promise((r) => setTimeout(r, 300)); // the flood is under way
  const honest = [];
  for (let i = 0; i < 3; i++) {
    honest.push(await honestLanding(port, { ports, address: `100.64.0.${i + 1}` }));
    honest.at(-1).doneAt = performance.now() - t0;
    await new Promise((r) => setTimeout(r, 200));
  }
  await exited;
  loop.disable();
  const flood = JSON.parse(out);
  const secs = (performance.now() - t0) / 1000;
  // the flood was real: thousands of connections, and over a hundred thousand requests parsed before each was closed
  assert.ok(flood.connects > 1000, JSON.stringify(flood));
  // every honest landing, from a fresh address each time, landed: three requests each, all answered 200; the
  // first, pressed while every attacker's first requests arrived at once, before the flood ended
  for (const h of honest) assert.deepEqual(h.steps.map((x) => x[0]), [200, 200, 200], JSON.stringify(h));
  assert.ok(honest[0].doneAt < MS, JSON.stringify(honest[0]));
  // every attacking key is blocked, and got no more requests through than its budget
  for (let i = 0; i < 16; i++) {
    const k = `198.51.100.${i + 1}`;
    assert.equal(s.app.penalties.blocked(k), true, k);
    assert.ok((through.get(k) ?? 0) <= REQUEST_RATE_PER_CLIENT[0] + REQUEST_RATE_PER_CLIENT[1] * secs, `${k}: ${through.get(k)}`);
  }
  for (let i = 1; i <= 4; i++) {
    const k = `2001:db8:a${i}::/48`;
    assert.equal(s.app.penalties.blocked(k), true, k);
    assert.ok((through.get(k) ?? 0) <= REQUEST_RATE_PER_GROUP[0] + REQUEST_RATE_PER_GROUP[1] * secs, `${k}: ${through.get(k)}`);
  }
  // a blocked address's new connections are closed before anything is read: the flood got no answer at all
  assert.equal(flood.responses, 0, JSON.stringify(flood));
  assert.ok(flood.refused >= flood.connects - 20 * CONNECT_RATE_PER_CLIENT[0] * 2, JSON.stringify(flood));
  // what Node parses is about one read (64 KB, some 2,400 pipelined requests) per blocked key: a block closes
  // every open connection of that key before what they hold is read (measured about 43,000 of the flood's
  // requests parsed, against about 460,000 when only the connection that ran out was closed)
  assert.ok(parsed < 150_000, `${parsed} requests parsed`);
  // so the event loop is never held for long (measured at most about 0.15 s, the attackers' first reads
  // arriving at once; about 11 s with no request limits)
  const maxMs = loop.max / 1e6;
  assert.ok(maxMs < 2000, `event loop held ${Math.round(maxMs)} ms`);
  assert.ok(honest.at(-1).ms < 2000, JSON.stringify(honest.at(-1)));
});
