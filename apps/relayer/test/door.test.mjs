// The relayer's HTTP front, over real sockets: bad submissions whose bodies arrive after their headers
// (through a trusted proxy that streams them), API requests in progress with their bodies pending, and request
// floods from attacking addresses while an honest visitor lands. The relayer runs on the fake testnet in real
// time (sim.mjs with a real clock). Every connection comes from 127.0.0.1, so where a test needs other
// addresses it maps each connection's local port to the address it stands for (the front door's addressOf).
// These runs wait on what the server has seen, not on timers, and assert no times: npm test runs them while
// other work loads the machine. The heavy versions (1,200 connections at once; a flood of 20 attacking
// addresses from another process, with timing bounds) are in stress/door.stress.mjs: npm run test:stress.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { Keypair } from '@stellar/stellar-sdk';
import { signRecipientEntries } from '../../../packages/sdk/src/land.mjs';
import { REQUEST_RATE_PER_CLIENT, REQUEST_RATE_PER_GROUP, RateLimiter, openFrontDoor } from '../server.mjs';
import { PASS, simRelayer } from './sim.mjs';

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

/** Waits (on events, at most `ms`) until `cond()` holds. */
async function until(cond, ms = 30_000, what = 'condition') {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * Opens `list.length` raw connections to `port`, `batch` at a time (each batch connected before the next, so no
 * listen backlog overflows), writes `list[i]` (request headers) on each, and records each answer's status and
 * code when the connection closes. Returns { socks, done (all closed), answers }.
 */
async function rawRequests(port, list, { batch = 20, key = () => '' } = {}) {
  const socks = [];
  const done = [];
  const answers = {};
  for (let i = 0; i < list.length; i += batch) {
    const opened = [];
    for (let j = i; j < Math.min(i + batch, list.length); j++) {
      const c = net.connect(port, '127.0.0.1');
      c.setEncoding('utf8');
      let buf = '';
      c.on('data', (d) => (buf += d));
      c.on('error', () => {});
      done.push(
        new Promise((r) =>
          c.on('close', () => {
            const k = `${key(j)}${/^HTTP\/1.1 (\d+)/.exec(buf)?.[1]} ${/"limit":"(\w+)"/.exec(buf)?.[1] ?? /"code":"(\w+)"/.exec(buf)?.[1]}`;
            answers[k] = (answers[k] ?? 0) + 1;
            r();
          }),
        ),
      );
      opened.push(new Promise((r) => c.once('connect', r)));
      c.write(list[j]);
      socks.push(c);
    }
    await Promise.all(opened);
  }
  return { socks, done, answers };
}

test('RateLimiter.hitAll (HIGH-1): stores nothing when any of its buckets is at its limit; a new key is stored only while its group is under its own', () => {
  const lim = new RateLimiter(() => 1_766_000_000_000);
  const list = (v) => [['badsubmit', v, [2, 3_600_000]], ['badsubmit48', 'G', [3, 3_600_000]]];
  assert.equal(lim.hitAll(list('a')), true);
  assert.equal(lim.hitAll(list('a')), true);
  assert.equal(lim.hitAll(list('a')), false); // the visitor's full: nothing counted, not even the group's
  assert.equal(lim.used('badsubmit48', 'G', 3_600_000), 2);
  assert.equal(lim.hitAll(list('b')), true); // the group's third
  const keys = lim.hits.size;
  for (const v of ['c', 'd', 'e']) assert.equal(lim.hitAll(list(v)), false); // the group's full: no new visitor key
  assert.equal(lim.hits.size, keys);
});

test('bad submissions whose bodies arrive after their headers (HIGH-1, through a trusted proxy that streams bodies): 120 at once from 120 /64s of two /48s store at most each /48\'s budget of keys (40 visitors and the /48), and a fresh visitor is served', async () => {
  // the request guard's limits are lifted here, so that the bad-submission budget alone is what is tested (with
  // them, at most 16 API requests a /48 are even in progress: the next test)
  const s = simRelayer({ clock: realClock(), paced: false, trustProxy: 1, limiterMaxKeys: 1000, requestRatePerClient: [1e9, 1e9], requestRatePerGroup: [1e9, 1e9], inProgressPerClient: 1e9, inProgressPerGroup: 1e9 });
  let seen = 0; // requests whose headers reached the handler (each past the check made before its body)
  const server = http.createServer((req, res) => {
    seen++;
    return s.app.handler(req, res);
  });
  const port = await listen(server);
  const N = 120;
  const heads = Array.from({ length: N }, (_, i) => {
    const xff = `2001:db8:${(0x77 + Math.floor(i / 60)).toString(16)}:${(i + 1).toString(16)}::1`;
    return `POST /api/land/submit HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 5\r\nX-Forwarded-For: ${xff}\r\nConnection: close\r\n\r\n`;
  });
  const { socks, done, answers } = await rawRequests(port, heads);
  await until(() => seen === N, 30_000, 'every request\'s headers'); // every body is pending
  for (const c of socks) c.write('xxxxx'); // not JSON
  await Promise.all(done);
  // each /48 had 60 of them: its 40 are refused for their body (and counted), the rest 429 without being stored
  assert.deepEqual(answers, { '400 BadJson': 80, '429 RateLimited': 40 });
  const bad = [...s.app.limiter.hits.keys()].filter((k) => k.startsWith('badsubmit'));
  assert.ok(bad.length <= 2 * 41, `${bad.length} bad-submission keys`);
  const honest = await call(port, '/api/rehearsal/message', { body: { recipient: Keypair.random().publicKey() }, headers: { 'x-forwarded-for': '198.51.100.7' } });
  assert.equal(honest.status, 200, JSON.stringify(honest.json));
});

test('API requests in progress (HIGH-1): with bodies pending, a /48 has at most 16 in progress and an address 8; the rest are answered 429 at once and nothing of theirs is stored', async () => {
  const s = simRelayer({ clock: realClock(), paced: false, trustProxy: 1, requestRatePerClient: [1e9, 1e9], requestRatePerGroup: [1e9, 1e9] });
  let seen = 0;
  const server = http.createServer((req, res) => {
    seen++;
    return s.app.handler(req, res);
  });
  const port = await listen(server);
  const from = [...Array.from({ length: 100 }, (_, i) => `2001:db8:99:${(i + 1).toString(16)}::1`), ...Array(20).fill('198.51.100.9')];
  const heads = from.map((xff) => `POST /api/land/submit HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 5\r\nX-Forwarded-For: ${xff}\r\nConnection: close\r\n\r\n`);
  const { socks, done, answers } = await rawRequests(port, heads, { key: (i) => (from[i].includes(':') ? '/48 ' : 'v4 ') });
  await until(() => seen === from.length, 30_000, 'every request\'s headers');
  for (const c of socks) if (!c.destroyed) c.write('xxxxx');
  await Promise.all(done);
  assert.deepEqual(answers, { '/48 400 BadJson': 16, '/48 429 inProgress': 84, 'v4 400 BadJson': 8, 'v4 429 inProgress': 12 });
  assert.ok([...s.app.limiter.hits.keys()].filter((k) => k.startsWith('badsubmit')).length <= 16 + 1 + 1);
});

test('request floods (HIGH-2): an IPv4 address and a /48 (from four /64s) pipelining requests past their budget (120 at once, 2 a second; a /48 240 and 4) are blocked, their connections closed, a new one refused before anything is answered; an honest visitor from a fresh address lands', async () => {
  const s = simRelayer({ clock: realClock(), paced: false, pollIntervalMs: 20 });
  const ports = new Map(); // local port -> the address it stands for
  const addressOf = (socket) => {
    const a = ports.get(socket.remotePort) ?? '203.0.113.250';
    Object.defineProperty(socket, 'remoteAddress', { value: a, configurable: true });
    return a;
  };
  const through = new Map(); // requests the guard let through, by key
  const request = s.app.guard.request.bind(s.app.guard);
  s.app.guard.request = (visitor, group) => {
    const r = request(visitor, group);
    if (!r) for (const k of new Set([visitor, group])) through.set(k, (through.get(k) ?? 0) + 1);
    return r;
  };
  const httpServer = http.createServer(s.app.handler);
  const door = openFrontDoor(httpServer, { penalties: s.app.penalties, addressOf });
  const port = await listen(door.server, httpServer);
  /** A connection from `address` that pipelines `n` requests; resolves when it closes: { bytes, answers }. */
  const pipeline = async (address, n) => {
    for (let attempt = 0; ; attempt++) {
      const localPort = nextPort++;
      ports.set(localPort, address);
      try {
        return await new Promise((resolve, reject) => {
          const c = net.connect({ port, host: '127.0.0.1', localPort });
          let buf = '';
          let connected = false;
          c.setEncoding('utf8');
          c.on('connect', () => {
            connected = true;
            c.write('GET /api/config HTTP/1.1\r\nHost: relayer\r\n\r\n'.repeat(n));
          });
          c.on('data', (d) => (buf += d));
          c.on('error', (e) => {
            if (!connected && (e.code === 'EADDRINUSE' || e.code === 'EADDRNOTAVAIL')) reject(e);
          });
          c.on('close', () => resolve({ bytes: buf.length, answers: buf.split('HTTP/1.1 ').length - 1 }));
        });
      } catch (e) {
        if (attempt >= 5) throw e;
      }
    }
  };
  const t0 = performance.now();
  const v4 = '198.51.100.77';
  const nets = [1, 2, 3, 4].map((i) => `2001:db8:a7:${i}::1`);
  const floods = await Promise.all([pipeline(v4, 400), ...nets.map((a) => pipeline(a, 150))]);
  const secs = (performance.now() - t0) / 1000 + 1;
  assert.equal(s.app.penalties.blocked(v4), true);
  assert.equal(s.app.penalties.blocked('2001:db8:a7::/48'), true);
  assert.ok(through.get(v4) <= REQUEST_RATE_PER_CLIENT[0] + REQUEST_RATE_PER_CLIENT[1] * secs, String(through.get(v4)));
  assert.ok(through.get('2001:db8:a7::/48') <= REQUEST_RATE_PER_GROUP[0] + REQUEST_RATE_PER_GROUP[1] * secs, String(through.get('2001:db8:a7::/48')));
  assert.ok(floods[0].answers <= REQUEST_RATE_PER_CLIENT[0] + 1 && floods[0].answers < 400, JSON.stringify(floods[0]));
  // blocked: a new connection from either is closed before anything is answered
  for (const a of [v4, '2001:db8:a7:9::1']) assert.equal((await pipeline(a, 1)).bytes, 0, a);
  // an honest visitor from a fresh address: three requests, all answered 200
  const h = await honestLanding(port, { ports, address: '100.64.0.1' });
  assert.deepEqual(h.steps.map((x) => x[0]), [200, 200, 200], JSON.stringify(h));
});
