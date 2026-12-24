// What hosting the relayer needs (deploy/cloudflare): a blocked address is let in again when its block ends even
// if nothing else connects meanwhile; reloading the page never uses up the API's request tokens while floods are
// still stopped; revalidations by weak ETag; GET /healthz from memory; the relayer keys from the environment
// (RELAYER_SECRET, REHEARSAL_RELAYER_SECRET); and SIGTERM draining the landings already taken in. Real sockets
// on loopback, the fake testnet (sim.mjs) in real time; nothing reaches a network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { signRecipientEntries } from '../../../packages/sdk/src/land.mjs';
import {
  CONNECT_RATE_PER_CLIENT,
  HTTP_TIMEOUTS,
  REQUEST_RATE_PER_CLIENT,
  ROOT,
  STATIC_RATE_PER_CLIENT,
  Penalties,
  RequestGuard,
  etagMatches,
  makePriceSource,
  openFrontDoor,
  relayerKeyFrom,
  startRelayer,
} from '../server.mjs';
import { DEPLOYMENTS, PASS, circleKp, rehearsalKp, simRelayer } from './sim.mjs';

const realClock = () => ({ now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), every: () => {}, runUntil: async () => {}, idle: async () => {}, stop: () => {}, pending: () => 0 });
const closers = [];
after(async () => {
  for (const c of closers.reverse()) await c();
});
const SERVER = join(ROOT, 'apps/relayer/server.mjs');

async function until(cond, ms = 20_000, what = 'condition') {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** One request over `agent`: { status, headers, text } (or { error } when the connection was closed). */
function get(port, path, { agent, method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, agent, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on('error', (error) => resolve({ error }));
    });
    req.on('error', (error) => resolve({ error }));
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** A relayer on the fake testnet behind its front door, as `npm run relayer` serves it. */
async function served({ trustProxy = 0, ...opts } = {}) {
  const s = simRelayer({ clock: realClock(), paced: false, trustProxy, ...opts });
  const httpServer = http.createServer(s.app.handler);
  const door = openFrontDoor(httpServer, { penalties: s.app.penalties, trustProxy: Boolean(trustProxy) });
  await new Promise((r) => door.server.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => {
    door.server.close(() => r());
    httpServer.closeAllConnections();
  }));
  return { s, door, port: door.server.address().port };
}

/**
 * The local files a page load asks for, as a browser finds them: index.html's src/href, then every module's
 * imports. What a module loads only on a click or a language switch (import('...')) is asked for on the first
 * load. A font, sent with a day of max-age, is asked for once: a browser takes it from its cache on a reload.
 */
function pageFiles(port, agent, headers) {
  const kept = new Set();
  let first = true;
  return async () => {
    const seen = new Set(['/']);
    const statuses = [];
    const take = async (path) => {
      const r = await get(port, path, { agent, headers });
      statuses.push(r.status ?? r.error?.code);
      if (path.endsWith('.woff2') && /max-age=86400/.test(r.headers?.['cache-control'])) kept.add(path);
      return r.text ?? '';
    };
    const html = await take('/');
    let wave = [...html.matchAll(/(?:src|href)="(\/[^"#?]*\.(?:js|mjs|css|svg|png|ico|woff2))"/g)].map((m) => m[1]);
    while (wave.length) {
      wave = wave.filter((p) => !seen.has(p) && seen.add(p) && !kept.has(p));
      const texts = await Promise.all(wave.map(async (p) => [p, await take(p)]));
      const next = [];
      for (const [p, text] of texts) {
        if (!/\.m?js$/.test(p) || p.startsWith('/vendor/')) continue; // the SDK bundle is a script, not a module
        for (const m of text.matchAll(/\bfrom\s*'([^']+\.m?js)'/g)) next.push(new URL(m[1], `http://x${p}`).pathname);
        if (first) for (const m of text.matchAll(/\bimport\s*\(\s*'([^']+\.m?js)'/g)) next.push(new URL(m[1], `http://x${p}`).pathname);
      }
      wave = next;
    }
    first = false;
    return { files: seen.size, statuses };
  };
}

test('a blocked address is let in again when its block ends, with no other connection meanwhile: a timer rebuilds the BlockList', async () => {
  const penalties = new Penalties({ baseMs: 1_500 });
  const httpServer = http.createServer((req, res) => res.end('ok'));
  const door = openFrontDoor(httpServer, { penalties });
  await new Promise((r) => door.server.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => {
    door.server.close(() => r());
    httpServer.closeAllConnections();
  }));
  const port = door.server.address().port;
  await new Promise((r) => setTimeout(r, 1_100)); // past the once-a-second rebuild limit: the block goes in at once
  assert.equal(penalties.block('127.0.0.1'), 1_500);
  assert.equal(door.server.blockList.check('127.0.0.1', 'ipv4'), true, 'listed while blocked');
  const refused = await get(port, '/', { agent: false });
  assert.ok(refused.error, 'a connection while blocked is closed before anything is read');
  // nothing connects from here on: the list must empty by itself
  await until(() => !door.server.blockList.check('127.0.0.1', 'ipv4'), 10_000, 'the BlockList to drop the expired block');
  const back = await get(port, '/', { agent: false });
  assert.equal(back.status, 200, 'served again');
  assert.equal(penalties.timer, null, 'no timer left once nothing is blocked');
});

test('a block added within a second of the last rebuild reaches the BlockList through the timer too, and leaves it when it ends', async () => {
  const penalties = new Penalties({ baseMs: 2_000 });
  const server = {};
  penalties.attach(server); // rebuilt just now: the next block waits for the once-a-second limit
  penalties.block('198.51.100.7');
  assert.equal(server.blockList.check('198.51.100.7', 'ipv4'), false, 'not yet listed (the JavaScript check covers it)');
  await until(() => server.blockList.check('198.51.100.7', 'ipv4'), 5_000, 'the block to be listed');
  await until(() => !server.blockList.check('198.51.100.7', 'ipv4'), 8_000, 'the block to end');
});

test("behind a trusted proxy no BlockList is kept: a blocked visitor key that is the proxy's own address is answered 429 and shuts out nobody else", async () => {
  // the proxy and the relayer on one host (local-edge, a same-host reverse proxy): the proxy connects from 127.0.0.1
  const { s, door, port } = await served({ trustProxy: 1 });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 6 });
  closers.push(() => agent.destroy());
  const self = { 'x-forwarded-for': '127.0.0.1' };
  const flood = await Promise.all(Array.from({ length: 200 }, () => get(port, '/api/config', { agent, headers: self })));
  assert.equal(s.app.penalties.blocked('127.0.0.1'), true, 'the visitor key 127.0.0.1 is blocked');
  assert.ok(flood.some((r) => r.status === 429) && flood.every((r) => r.status), 'answered 429, no connection closed');
  assert.equal(door.server.blockList, undefined, 'the listening socket has no BlockList');
  await new Promise((r) => setTimeout(r, 1_300)); // past the once-a-second rebuild a BlockList would have had
  const other = await get(port, '/api/config', { agent: false, headers: { 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(other.status, 200, `another visitor on a new connection from the proxy is served (${other.status ?? other.error?.code})`);
  assert.equal((await get(port, '/api/config', { agent: false, headers: self })).status, 429, 'the blocked key itself still gets 429');
});

test(`kept-alive connections stay open ${HTTP_TIMEOUTS.keepAliveTimeout / 1000} s, so reloads seconds apart reuse them; after that the new-connection rate has given back a page load's connections`, async () => {
  const { keepAliveTimeout, headersTimeout } = HTTP_TIMEOUTS;
  // a browser opens about 6 connections a host; refilled at CONNECT_RATE_PER_CLIENT by the time they close
  assert.ok((keepAliveTimeout / 1000) * CONNECT_RATE_PER_CLIENT[1] >= 6, 'six new connections are back by the time the kept-alive ones close');
  assert.ok(keepAliveTimeout < headersTimeout, 'an idle connection is held no longer than one that never finishes its headers');
  const r = await startRelayer({ env: { ...offline, RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret() }, log: () => {} });
  closers.push(() => r.close());
  assert.equal(r.httpServer.keepAliveTimeout, keepAliveTimeout);
  const port = r.server.address().port;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  closers.push(() => agent.destroy());
  const sockets = new Set();
  const once = () =>
    new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/healthz', agent }, (res) => {
        sockets.add(req.socket);
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', (e) => resolve(e.code));
    });
  assert.equal(await once(), 200);
  await new Promise((x) => setTimeout(x, 6_000)); // longer than Node's default keep-alive (5 s)
  assert.equal(await once(), 200);
  assert.equal(sockets.size, 1, 'the second request went over the same connection');
});

test('request guard: the page files have buckets of their own (600 at once, 10 a second); the API keeps 120 and 2; a block stops both', () => {
  let t = 1_766_000_000_000;
  const penalties = new Penalties({ now: () => t });
  const g = new RequestGuard({ now: () => t, penalties });
  const v = '198.51.100.50';
  for (let i = 0; i < STATIC_RATE_PER_CLIENT[0]; i++) assert.equal(g.request(v, v, 'static'), null, `page file ${i}`);
  for (let i = 0; i < REQUEST_RATE_PER_CLIENT[0]; i++) assert.equal(g.request(v, v), null, `API ${i}: the page files spent none of these`);
  const over = g.request(v, v);
  assert.equal(over.key, v);
  assert.equal(g.request(v, v, 'static')?.why, 'blocked', 'blocked for the page files too');
  const w = '198.51.100.51';
  for (let i = 0; i < STATIC_RATE_PER_CLIENT[0]; i++) g.request(w, w, 'static');
  assert.match(g.request(w, w, 'static').why, /more than 600 page-file requests at once or 10 a second/);
  assert.equal(penalties.blocked(w), true, 'a flood of page files is blocked as well');
});

for (const [mode, trustProxy] of [['reached directly', 0], ['behind a trusted proxy', 1]]) {
  test(`20 quick reloads of the page from one visitor (${mode}) are never refused or blocked; an API flood from it still is`, async () => {
    const { s, port } = await served({ trustProxy });
    const visitor = '127.0.0.1';
    const headers = trustProxy ? { 'x-forwarded-for': '203.0.113.60' } : {};
    const key = trustProxy ? '203.0.113.60' : visitor;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 6 }); // as a browser: 6 kept-alive connections a host
    closers.push(() => agent.destroy());
    const load = pageFiles(port, agent, headers);
    const all = [];
    let files = 0;
    for (let i = 0; i < 20; i++) {
      const r = await load();
      files = r.files;
      all.push(...r.statuses);
      // what the page asks the API on a load
      all.push((await get(port, '/api/config', { agent, headers })).status);
      all.push((await get(port, `/api/account/${Keypair.random().publicKey()}`, { agent, headers })).status);
    }
    assert.ok(files >= 20, `a page load asks for ${files} files`);
    assert.deepEqual([...new Set(all)].sort(), [200], `${all.length} requests`);
    assert.equal(s.app.penalties.blocked(key), false);
    // an API flood from the same visitor: blocked (closed when reached directly, 429 behind the proxy)
    const flood = await Promise.all(Array.from({ length: 200 }, () => get(port, '/api/config', { agent, headers })));
    assert.equal(s.app.penalties.blocked(key), true, 'the API flood is blocked');
    if (trustProxy) assert.ok(flood.some((r) => r.status === 429 && /"limit":"requests"/.test(r.text)), 'answered 429');
    else assert.ok(flood.some((r) => r.error), 'its connections closed');
    // and blocked means blocked: the page files too
    const after = await get(port, '/style.css', { agent: false, headers });
    assert.ok(trustProxy ? after.status === 429 : after.error, 'a page file while blocked');
  });
}

test('page files: a revalidation by weak ETag, by a list or by * is a 304; another ETag is the file', async () => {
  assert.equal(etagMatches('W/"abc"', '"abc"'), true);
  assert.equal(etagMatches('"x", W/"abc"', '"abc"'), true);
  assert.equal(etagMatches('*', '"abc"'), true);
  assert.equal(etagMatches('"abcd"', '"abc"'), false);
  assert.equal(etagMatches(undefined, '"abc"'), false);
  const { port } = await served();
  const first = await get(port, '/app.js', { agent: false });
  assert.equal(first.status, 200);
  const etag = first.headers.etag;
  assert.match(etag, /^"[0-9a-f]{20}"$/);
  for (const inm of [etag, `W/${etag}`, `"zzz", ${etag}`, '*']) assert.equal((await get(port, '/app.js', { agent: false, headers: { 'if-none-match': inm } })).status, 304, inm);
  assert.equal((await get(port, '/app.js', { agent: false, headers: { 'if-none-match': '"0000"' } })).status, 200);
  const html = await get(port, '/', { agent: false });
  assert.match(html.headers['content-security-policy'], /^default-src 'self'; script-src 'self'; style-src 'self';/, 'the CSP is unchanged');
});

test('GET /healthz: answered from memory (no upstream request, no API token); HEAD too; 405 for other methods', async () => {
  const { s, port } = await served();
  const before = { rpc: s.rpc.calls.simulate.length + s.rpc.calls.send.length + s.rpc.calls.getAccount + s.rpc.calls.latest };
  const r = await get(port, '/healthz', { agent: false });
  assert.equal(r.status, 200);
  const body = JSON.parse(r.text);
  assert.deepEqual(Object.keys(body).sort(), ['draining', 'ok', 'uptimeSec']);
  assert.deepEqual([body.ok, body.draining], [true, false]);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal((await get(port, '/healthz', { agent: false, method: 'HEAD' })).status, 200);
  assert.equal(s.rpc.calls.simulate.length + s.rpc.calls.send.length + s.rpc.calls.getAccount + s.rpc.calls.latest, before.rpc);
  assert.equal(s.app.guard.buckets.map.has('127.0.0.1'), false, 'no API token taken');
  assert.equal(s.app.guard.staticBuckets.map.has('127.0.0.1'), true);
  assert.equal((await get(port, '/healthz', { agent: false, method: 'POST', body: {} })).status, 405);
});

// ---------------------------------------------------------------- relayer keys from the environment

const dir = mkdtempSync(join(tmpdir(), 'relayer-hosting-'));
closers.push(() => rmSync(dir, { recursive: true, force: true }));
const deploymentsFile = join(dir, 'deployments.json');
writeFileSync(deploymentsFile, JSON.stringify(DEPLOYMENTS));
const offline = { PORT: '0', HOST: '127.0.0.1', XLM_USD: '0.12', RPC_URL: 'http://127.0.0.1:9', HORIZON_URL: 'http://127.0.0.1:9', AUTO_TOPUP: '0', DEPLOYMENTS_FILE: deploymentsFile };
const keyFile = (name, kp) => {
  const f = join(dir, name);
  writeFileSync(f, `${kp.secret()}\n`, { mode: 0o600 });
  return f;
};

test('RELAYER_SECRET and REHEARSAL_RELAYER_SECRET: the keys themselves are used (no file is read) and are gone from the environment once read', async () => {
  const empty = mkdtempSync(join(dir, 'root-')); // no .testnet/ here: reading a key file would fail
  const env = { ...offline, RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: ` ${rehearsalKp.secret()}\n` };
  const lines = [];
  const r = await startRelayer({ env, root: empty, log: (m) => lines.push(m) });
  closers.push(() => r.close());
  assert.equal(Object.hasOwn(env, 'RELAYER_SECRET'), false);
  assert.equal(Object.hasOwn(env, 'REHEARSAL_RELAYER_SECRET'), false);
  const config = await (await fetch(`${r.url}api/config`)).json();
  assert.deepEqual([config.instances.circle.relayer, config.instances.rehearsal.relayer], [circleKp.publicKey(), rehearsalKp.publicKey()]);
  for (const l of lines) assert.ok(!l.includes(circleKp.secret()) && !l.includes(rehearsalKp.secret()), 'never logged');
});

test('RELAYER_SECRET: refused with its *_FILE set too, refused when it is not a secret (its value never in the message), and the account check still applies', async () => {
  const circleFile = keyFile('circle.secret', circleKp);
  const rehearsalFile = keyFile('rehearsal.secret', rehearsalKp);
  const bad = 'SNOTAKEY-do-not-echo-me';
  const cases = [
    [{ RELAYER_SECRET: circleKp.secret(), RELAYER_SECRET_FILE: circleFile, REHEARSAL_RELAYER_SECRET_FILE: rehearsalFile }, /^set RELAYER_SECRET or RELAYER_SECRET_FILE, not both$/],
    [{ RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret(), REHEARSAL_RELAYER_SECRET_FILE: rehearsalFile }, /^set REHEARSAL_RELAYER_SECRET or REHEARSAL_RELAYER_SECRET_FILE, not both$/],
    [{ RELAYER_SECRET: bad, REHEARSAL_RELAYER_SECRET: rehearsalKp.secret() }, /^RELAYER_SECRET does not hold a valid S\.\.\. secret$/],
    [{ RELAYER_SECRET: '', REHEARSAL_RELAYER_SECRET: rehearsalKp.secret() }, /^RELAYER_SECRET does not hold a valid S\.\.\. secret$/],
    // a valid key of another account: the deployment's relayer check refuses it, naming only public addresses
    [{ RELAYER_SECRET: Keypair.random().secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret() }, /^the relayer key for the circle instance does not match deployments landing\.relayer G[A-Z2-7]{55}$/],
    [{ RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: circleKp.secret() }, /^the relayer key for the rehearsal instance does not match deployments mock_rehearsal\.relayer G[A-Z2-7]{55}$/],
  ];
  for (const [extra, want] of cases) {
    const env = { ...offline, ...extra };
    let message = '';
    await assert.rejects(startRelayer({ env, log: () => {} }), (e) => {
      message = e.message;
      return want.test(e.message);
    });
    for (const v of [circleKp.secret(), rehearsalKp.secret(), bad]) assert.ok(!message.includes(v), `${message} names a secret`);
    assert.equal(Object.hasOwn(env, 'RELAYER_SECRET') || Object.hasOwn(env, 'REHEARSAL_RELAYER_SECRET'), false, 'removed even when refused');
  }
  // one account for both instances: the rehearsal key is not read, and not kept either
  const shared = join(dir, 'shared.json');
  writeFileSync(shared, JSON.stringify({ ...DEPLOYMENTS, mock_rehearsal: { ...DEPLOYMENTS.mock_rehearsal, relayer: circleKp.publicKey() } }));
  const env = { ...offline, DEPLOYMENTS_FILE: shared, RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: 'unused' };
  const r = await startRelayer({ env, log: () => {} });
  await r.close();
  assert.equal(Object.hasOwn(env, 'REHEARSAL_RELAYER_SECRET'), false);
});

/** `node apps/relayer/server.mjs` with `env` (no inherited variables but PATH): { child, out (stdout+stderr so far), exited }. */
function runServer(env) {
  const child = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const run = { child, out: '' };
  child.stdout.on('data', (d) => (run.out += d));
  child.stderr.on('data', (d) => (run.out += d));
  run.exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  closers.push(() => child.kill('SIGKILL'));
  return run;
}

test('the process: a bad RELAYER_SECRET exits 1 without echoing it; SIGTERM stops a running relayer cleanly (exit 0) and says so', async () => {
  const bad = runServer({ ...offline, RELAYER_SECRET: 'SBAD-value-not-to-print', REHEARSAL_RELAYER_SECRET: rehearsalKp.secret() });
  assert.deepEqual(await bad.exited, { code: 1, signal: null });
  assert.match(bad.out, /relayer: RELAYER_SECRET does not hold a valid S\.\.\. secret/);
  assert.doesNotMatch(bad.out, /SBAD-value|S[A-Z2-7]{55}/);

  const ok = runServer({ ...offline, RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret() });
  await until(() => /relayer on testnet: .* (http:\/\/127\.0\.0\.1:\d+\/)/.test(ok.out), 20_000, 'the relayer to listen');
  const url = /(http:\/\/127\.0\.0\.1:\d+\/)/.exec(ok.out)[1];
  assert.equal((await fetch(`${url}healthz`)).status, 200);
  ok.child.kill('SIGTERM');
  assert.deepEqual(await ok.exited, { code: 0, signal: null });
  assert.match(ok.out, /stopping: taking in nothing new; waiting for 0 landing\(s\) in progress/);
  assert.match(ok.out, /stopped after \d+\.\d s: 0 landing\(s\) finished/);
  assert.doesNotMatch(ok.out, /S[A-Z2-7]{55}/, 'no secret in the output');
});

test('SIGTERM drains: a landing already in the send queue still gets its Landed answer; meanwhile prepares, messages and submissions get 503 restarting (sent: false), /healthz 503, reads 200; then the relayer closes', async () => {
  const s = simRelayer({ clock: realClock(), paced: true }); // its fakes only: ledgers close when the test says
  const lines = [];
  const r = await startRelayer({
    env: { ...offline, RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret() },
    log: (m) => lines.push(m),
    overrides: { rpcServer: s.rpc, fetchImpl: s.horizon.fetchImpl, priceSource: makePriceSource({ xlmUsd: '0.1200000' }), rpcRetries: null, autoTopUp: false, pollIntervalMs: 20 },
  });
  closers.push(() => r.close());
  const post = (path, body) => fetch(`${r.url}${path.slice(1)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (x) => ({ status: x.status, body: await x.json() }));
  const kp = Keypair.random();
  const m = await post('/api/rehearsal/message', { recipient: kp.publicKey() });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  const p = await post('/api/land/prepare', { instance: 'rehearsal', messageHex: m.body.messageHex, attestationHex: m.body.attestationHex });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const other = Keypair.random();
  const m2 = await post('/api/rehearsal/message', { recipient: other.publicKey() });
  const p2 = await post('/api/land/prepare', { instance: 'rehearsal', messageHex: m2.body.messageHex, attestationHex: m2.body.attestationHex });
  assert.equal(p2.status, 200);
  const sign = async (prepared, who) => {
    const expect = { ...prepared.expect, fee: BigInt(prepared.expect.fee), xlm: BigInt(prepared.expect.xlm) };
    const [entry] = await signRecipientEntries([prepared.entryXdr], who, prepared.validUntilLedger, PASS, expect);
    return entry.toXDR('base64');
  };
  const landing = post('/api/land/submit', { session: p.body.session, signedEntryXdr: await sign(p.body, kp) });
  await until(() => s.rpc.calls.send.length === 1, 20_000, 'the landing to be sent');
  assert.equal(r.app.landingsInProgress, 1);

  const stopped = r.stop({ drainMs: 30_000 }); // what SIGTERM does
  const restarting = (x) => x.status === 503 && x.body.code === 'Busy' && x.body.limit === 'restarting' && x.body.sent === false && x.body.retryAfterSec === 30;
  const refusedPrepare = await post('/api/land/prepare', { instance: 'rehearsal', messageHex: m2.body.messageHex, attestationHex: m2.body.attestationHex });
  assert.ok(restarting(refusedPrepare), JSON.stringify(refusedPrepare));
  assert.match(refusedPrepare.body.error, /^the relayer is restarting and did not sign or submit a transaction\. Try again in 30s$/);
  assert.ok(restarting(await post('/api/rehearsal/message', { recipient: Keypair.random().publicKey() })));
  // a submission not yet taken in: refused before its entry is looked at (nothing sent)
  assert.ok(restarting(await post('/api/land/submit', { session: p2.body.session, signedEntryXdr: await sign(p2.body, other) })));
  assert.ok(restarting(await post('/api/land/requote', { session: p2.body.session, measuredResourceFee: '1000' })));
  const health = await fetch(`${r.url}healthz`);
  assert.equal(health.status, 503);
  assert.deepEqual((await health.json()).draining, true);
  const read = await fetch(`${r.url}api/config`);
  assert.equal(read.status, 200, 'reads are still answered');
  assert.equal(read.headers.get('connection'), 'close', 'and close their connections: none is kept alive into the close');
  assert.equal(health.headers.get('connection'), 'close');
  assert.equal(s.rpc.calls.send.length, 1, 'nothing else was sent');

  s.rpc.closeLedger(); // the ledger with the landing in it
  const landed = await landing;
  assert.equal(landed.status, 200, JSON.stringify(landed.body));
  assert.match(landed.body.hash, /^[0-9a-f]{64}$/);
  await stopped;
  assert.equal(r.server.listening, false, 'closed after the drain');
  const stopLines = lines.filter((l) => /^stop/.test(l));
  assert.equal(stopLines.length, 2);
  assert.match(stopLines[0], /^stopping: taking in nothing new; waiting for 1 landing\(s\) in progress \(at most 30 s\)$/);
  assert.match(stopLines[1], /^stopped after \d+\.\d s: 1 landing\(s\) finished$/);
  for (const l of stopLines) assert.doesNotMatch(l, /G[A-Z2-7]{55}|\d+\.\d+\.\d+\.\d+/, 'no addresses');
});

test('SIGTERM drain is bounded: a landing that does not finish in time is left, the relayer closes anyway and says how many were left', async () => {
  const s = simRelayer({ clock: realClock(), paced: true });
  const lines = [];
  const r = await startRelayer({
    env: { ...offline, RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret() },
    log: (m) => lines.push(m),
    overrides: { rpcServer: s.rpc, fetchImpl: s.horizon.fetchImpl, priceSource: makePriceSource({ xlmUsd: '0.1200000' }), rpcRetries: null, autoTopUp: false, pollIntervalMs: 20 },
  });
  closers.push(() => r.close());
  const post = (path, body) => fetch(`${r.url}${path.slice(1)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (x) => ({ status: x.status, body: await x.json() }));
  const kp = Keypair.random();
  const m = await post('/api/rehearsal/message', { recipient: kp.publicKey() });
  const p = await post('/api/land/prepare', { instance: 'rehearsal', messageHex: m.body.messageHex, attestationHex: m.body.attestationHex });
  const expect = { ...p.body.expect, fee: BigInt(p.body.expect.fee), xlm: BigInt(p.body.expect.xlm) };
  const [entry] = await signRecipientEntries([p.body.entryXdr], kp, p.body.validUntilLedger, PASS, expect);
  const landing = post('/api/land/submit', { session: p.body.session, signedEntryXdr: entry.toXDR('base64') }).catch((e) => ({ error: e }));
  await until(() => s.rpc.calls.send.length === 1, 20_000, 'the landing to be sent');
  await r.stop({ drainMs: 300, graceMs: 100 });
  assert.equal(r.server.listening, false);
  assert.match(lines.find((l) => l.startsWith('stopped')), /: 0 landing\(s\) finished, 1 still in progress when the 0\.3 s ran out$/);
  const answer = await landing;
  assert.ok(answer.error, 'its connection was closed');
});

test('behind the front door the HTTP server still enforces its header timeout (a request whose headers never end gets 408 and is closed)', { timeout: 15_000 }, async () => {
  const defaults = await startRelayer({ env: { ...offline, RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret() }, log: () => {} });
  assert.deepEqual([defaults.httpServer.headersTimeout, defaults.httpServer.requestTimeout], [20_000, 120_000]);
  await defaults.close();
  // the same tracking (started by startRelayer itself), checked more often and with short timeouts so the test is quick
  const r = await startRelayer({
    env: { ...offline, RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret() },
    log: () => {},
    timeouts: { headersTimeout: 300, requestTimeout: 600, keepAliveTimeout: 200, connectionsCheckingInterval: 100 },
  });
  closers.push(() => r.close());
  const port = r.server.address().port;
  const answer = await new Promise((resolve) => {
    const c = net.connect(port, '127.0.0.1');
    let buf = '';
    c.setEncoding('utf8');
    c.on('data', (d) => (buf += d));
    c.on('error', () => {});
    c.on('close', () => resolve(buf));
    c.write('GET /healthz HTTP/1.1\r\nHost: x\r\n'); // never ends its headers
  });
  assert.match(answer, /^HTTP\/1\.1 408 /);
});

test('relayerKeyFrom: the variable is deleted from the environment it was read from, whether it is used or refused', () => {
  const fromRoot = () => join(dir, 'never-read.secret');
  const env = { A: circleKp.secret() };
  assert.equal(relayerKeyFrom(env, 'A', 'A_FILE', 'x', fromRoot).publicKey(), circleKp.publicKey());
  assert.deepEqual(env, {});
  const both = { A: circleKp.secret(), A_FILE: 'some/file' };
  assert.throws(() => relayerKeyFrom(both, 'A', 'A_FILE', 'x', fromRoot), /^Error: set A or A_FILE, not both$/);
  assert.deepEqual(both, { A_FILE: 'some/file' });
  const bad = { A: 'nope' };
  assert.throws(() => relayerKeyFrom(bad, 'A', 'A_FILE', 'x', fromRoot), /^Error: A does not hold a valid S\.\.\. secret$/);
  assert.deepEqual(bad, {});
  // unset: the file (here missing), named by the error code only
  assert.throws(() => relayerKeyFrom({}, 'A', 'A_FILE', 'x', fromRoot), /^Error: cannot read the relayer secret file \(ENOENT\)$/);
});

test('a submission whose body was still being read when the drain began is refused too (nothing taken in, nothing sent)', async () => {
  const s = simRelayer({ clock: realClock(), paced: false });
  const kp = Keypair.random();
  const m = await s.req('/api/rehearsal/message', { body: { recipient: kp.publicKey() } });
  const p = await s.req('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: m.body.messageHex, attestationHex: m.body.attestationHex } });
  assert.equal(p.status, 200);
  const expect = { ...p.body.expect, fee: BigInt(p.body.expect.fee), xlm: BigInt(p.body.expect.xlm) };
  const [entry] = await signRecipientEntries([p.body.entryXdr], kp, p.body.validUntilLedger, PASS, expect);
  // past the first check (its headers), its body not yet read: then the drain starts
  const pending = s.req('/api/land/submit', { body: { session: p.body.session, signedEntryXdr: entry.toXDR('base64') } });
  const drained = s.app.drain();
  const r = await pending;
  assert.deepEqual([r.status, r.body.code, r.body.limit, r.body.sent], [503, 'Busy', 'restarting', false]);
  assert.equal(s.rpc.calls.send.length, 0);
  assert.equal(s.app.landingsInProgress, 0);
  await drained;
});

test('a landing taken in whose network fee rose is not re-quoted while draining: 503 restarting, its session dropped, nothing sent', async () => {
  const s = simRelayer({ clock: realClock(), paced: false });
  const kp = Keypair.random();
  const m = await s.req('/api/rehearsal/message', { body: { recipient: kp.publicKey() } });
  const p = await s.req('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: m.body.messageHex, attestationHex: m.body.attestationHex } });
  assert.equal(p.status, 200);
  const expect = { ...p.body.expect, fee: BigInt(p.body.expect.fee), xlm: BigInt(p.body.expect.xlm) };
  const [entry] = await signRecipientEntries([p.body.entryXdr], kp, p.body.validUntilLedger, PASS, expect);
  s.rpc.st.enforceFee = 900_000; // the network now asks more than the quote: a re-quote would follow
  const simulate = s.rpc.simulateTransaction;
  let drained = null;
  s.rpc.simulateTransaction = (tx, addl, mode, opts) => {
    drained ??= s.app.drain(); // SIGTERM arrives while the landing taken in is being simulated
    return simulate.call(s.rpc, tx, addl, mode, opts);
  };
  const r = await s.req('/api/land/submit', { body: { session: p.body.session, signedEntryXdr: entry.toXDR('base64') } });
  assert.deepEqual([r.status, r.body.code, r.body.limit, r.body.sent], [503, 'Busy', 'restarting', false], JSON.stringify(r.body));
  assert.equal(s.app.sessions.has(p.body.session), false);
  assert.equal(s.rpc.calls.send.length, 0);
  await drained;
});

test('a prepare whose simulations were under way when the drain began gets 503 restarting and leaves no session (the visitor is not asked to sign)', async () => {
  const s = simRelayer({ clock: realClock(), paced: false });
  const kp = Keypair.random();
  const m = await s.req('/api/rehearsal/message', { body: { recipient: kp.publicKey() } });
  assert.equal(m.status, 200);
  const simulate = s.rpc.simulateTransaction;
  let drained = null;
  s.rpc.simulateTransaction = (tx, addl, mode, opts) => {
    drained ??= s.app.drain(); // SIGTERM arrives while the prepare is being simulated
    return simulate.call(s.rpc, tx, addl, mode, opts);
  };
  const r = await s.req('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: m.body.messageHex, attestationHex: m.body.attestationHex } });
  assert.ok(drained, 'the drain began during the prepare');
  assert.deepEqual([r.status, r.body.code, r.body.limit, r.body.sent], [503, 'Busy', 'restarting', false], JSON.stringify(r.body));
  assert.equal(r.body.entryXdr, undefined, 'nothing to sign');
  assert.equal(s.app.sessions.size, 0, 'no session was opened');
  assert.equal(s.rpc.calls.send.length, 0);
  await drained;
});

/** A slow Horizon for the accounts in `slow` (each request to one waits for release()); `asked` counts them. */
function slowHorizon() {
  const slow = new Set();
  let release;
  const gate = new Promise((r) => (release = r));
  const h = {
    slow,
    asked: 0,
    release: () => release(),
    horizonGate: async (u) => {
      const m = /\/accounts\/(G[A-Z2-7]{55})/.exec(u);
      if (m && slow.has(m[1])) {
        h.asked++;
        await gate;
      }
    },
    /** A new account whose reads wait. */
    account: () => {
      const g = Keypair.random().publicKey();
      slow.add(g);
      return g;
    },
  };
  return h;
}

test('reloads while Horizon is slow: reads of one account by one visitor share one in-progress slot and one upstream request; /api/config takes no slot, so it is answered while the slots are all taken', async () => {
  const h = slowHorizon();
  const { s, port } = await served({ trustProxy: 1, inProgressPerClient: 3, inProgressPerGroup: 6, horizonGate: h.horizonGate });
  closers.push(() => h.release()); // first, should an assertion fail: nothing is left waiting on the gate
  const visitor = { 'x-forwarded-for': '203.0.113.7' };
  const a = h.account();
  const same = Array.from({ length: 12 }, () => get(port, `/api/account/${a}`, { headers: visitor }));
  await until(() => h.asked === 1 && s.app.guard.busy.get('203.0.113.7') === 1, 5_000, 'one read in progress');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.app.guard.busy.get('203.0.113.7'), 1, 'twelve reads of one account hold one slot');
  // two other accounts take the visitor's other two slots; a fourth account is refused, /api/config is not
  const others = [h.account(), h.account()].map((g) => get(port, `/api/account/${g}`, { headers: visitor }));
  await until(() => s.app.guard.busy.get('203.0.113.7') === 3, 5_000, 'three slots taken');
  const fourth = await get(port, `/api/account/${h.account()}`, { headers: visitor });
  assert.equal(fourth.status, 429);
  assert.equal(JSON.parse(fourth.text).limit, 'inProgress');
  const again = get(port, `/api/account/${a}`, { headers: visitor });
  const cfg = await get(port, '/api/config', { headers: visitor });
  assert.equal(cfg.status, 200, "the page's settings come from memory: no in-progress slot");
  h.release();
  const answers = await Promise.all([...same, again, ...others]);
  assert.deepEqual(answers.map((r) => r.status), Array(15).fill(200));
  assert.equal(new Set(answers.slice(0, 13).map((r) => r.text)).size, 1, 'one answer for the shared read');
  assert.equal(JSON.parse(answers[0].text).exists, false);
  await until(() => !s.app.guard.busy.has('203.0.113.7'), 5_000, 'every slot given back');
});

test('a read whose visitor left (a reload) gives its in-progress slot back at once; the read still finishes and fills the cache', async () => {
  const h = slowHorizon();
  const { s, port } = await served({ trustProxy: 0, inProgressPerClient: 3, inProgressPerGroup: 6, horizonGate: h.horizonGate });
  closers.push(() => h.release());
  const open = (path) => {
    const req = http.request({ host: '127.0.0.1', port, path, agent: false });
    req.on('error', () => {});
    req.end();
    return req;
  };
  const accounts = [h.account(), h.account(), h.account()];
  const reqs = accounts.map((g) => open(`/api/account/${g}`));
  await until(() => s.app.guard.busy.get('127.0.0.1') === 3, 5_000, 'three slots taken');
  const refused = await get(port, `/api/account/${h.account()}`, { agent: false });
  assert.equal(refused.status, 429, 'all three slots are taken');
  for (const r of reqs) r.destroy();
  await until(() => !s.app.guard.busy.has('127.0.0.1'), 5_000, 'the slots given back when the visitors left');
  // Horizon is still slow and the reads left behind are still under way: the same read asked again joins its
  // read (no slot, no new upstream request); a read of another account is admitted with a slot of its own
  assert.ok(h.asked <= 3);
  const rejoin = get(port, `/api/account/${accounts[0]}`, { agent: false });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.app.guard.busy.has('127.0.0.1'), false, 'a read joined takes no slot');
  const fresh = get(port, `/api/account/${h.account()}`, { agent: false });
  await until(() => s.app.guard.busy.get('127.0.0.1') === 1, 5_000, 'the new read in progress');
  h.release();
  assert.deepEqual([(await rejoin).status, (await fresh).status], [200, 200]);
  await until(() => h.asked === 4, 5_000, 'one upstream request for each account (the reads left behind finish too)');
  await new Promise((r) => setTimeout(r, 50));
  const asked = h.asked;
  const cached = await get(port, `/api/account/${accounts[1]}`, { agent: false });
  assert.equal(cached.status, 200);
  assert.equal(h.asked, asked, 'a read whose visitor left still filled the cache');
  await until(() => !s.app.guard.busy.has('127.0.0.1'), 5_000, 'every slot given back');
});
