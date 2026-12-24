// deploy/cloudflare and deposits signed in advance (/api/offer/...): the whole way of a request on the hosted demo, with
// the code that is deployed at each step (the Pages Function, the Worker, its Durable Object, then the relayer started with
// the container's environment), and check.mjs on a site that has the feature, one that has it switched off and one whose
// deployment pins no contract for it. The networks are fakes; no key here is on any network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { ROOT } from '../extend-ttl.mjs';
import { renderPinned } from '../pin-deployment.mjs';
import { onRequest } from '../../deploy/cloudflare/pages/functions/[[path]].js';
import { configView, configWarnings, containerEnv, unavailable } from '../../deploy/cloudflare/worker/src/edge.js';
import { loadSdk, signFirstChecks } from '../../deploy/cloudflare/check-offers.mjs';
import { asker, offersNote } from '../../deploy/cloudflare/check.mjs';
import { makePriceSource, startRelayer } from '../../apps/relayer/server.mjs';
import { evmKey } from '../../apps/relayer/practice.mjs';
import { burnMessage, fakeBase, fakeIris } from '../../apps/relayer/test/fake-base.mjs';
import { fakeHorizon, fakePublicRpc, fakeRpc, horizonAccount, horizonTxRecord } from '../../apps/relayer/test/fakes.mjs';
import { DEPLOYMENTS, SIGN_FIRST, circleKp, rehearsalKp, withSignFirst } from '../../apps/relayer/test/sim.mjs';
import { hex } from '../../packages/sdk/src/message.mjs';

const DEPLOY = join(ROOT, 'deploy/cloudflare');
const SITE = 'https://demo.example';
/** The test wallet's key: a test value, on no network. */
const PRACTICE = `0x${'6d'.repeat(32)}`;
const WALLET = evmKey(PRACTICE).address;
const TOKEN = 'ab'.repeat(32);
const FWD_HEX = hex(StrKey.decodeContract(DEPLOYMENTS.landing.forwarder));
const xlm7 = (v) => `${v / 10_000_000n}.${String(v % 10_000_000n).padStart(7, '0')}`;
const cleanups = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

/** worker/src/index.js as Node can load it: the runtime's DurableObject is a class with ctx and env. */
const worker = await (async () => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const src = readFileSync(join(DEPLOY, 'worker/src/index.js'), 'utf8');
  const text = src
    .replace("import { DurableObject } from 'cloudflare:workers';", 'class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }')
    .replace("from './edge.js'", `from ${JSON.stringify(pathToFileURL(join(DEPLOY, 'worker/src/edge.js')).href)}`);
  assert.notEqual(text, src);
  writeFileSync(join(dir, 'index.mjs'), text);
  return import(pathToFileURL(join(dir, 'index.mjs')).href);
})();

/**
 * One hosted demo on fake networks: the relayer as the container runs it (containerEnv of `secrets`, on a free port), the
 * Durable Object and the Worker in front of it, and the Pages Function in front of them. `site(path, init, ip)` is a
 * visitor's request. The demo's burns are mined and attested by themselves; a delivery shows on Horizon.
 */
async function hosted({ deployments = withSignFirst(), secrets = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hosted-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const deploymentsFile = join(dir, 'deployments.json');
  writeFileSync(deploymentsFile, JSON.stringify(deployments));
  const pinFile = join(dir, 'pin.mjs');
  writeFileSync(pinFile, renderPinned(deployments));
  const { PINNED } = await import(pathToFileURL(pinFile).href);
  const base = fakeBase({ wallet: WALLET });
  const iris = fakeIris();
  const landed = [];
  let rpc;
  const horizon = fakeHorizon({ latestLedger: () => rpc.st.latestLedger });
  rpc = fakeRpc({
    deployments,
    onLanded: (hash, landing, tx, ledger) => {
      const instance = [SIGN_FIRST.circle, DEPLOYMENTS.landing.contract].includes(landing.contractId) ? 'circle' : 'rehearsal';
      landed.push({ hash, instance, ...landing });
      horizon.addTx(horizonTxRecord(tx, { ledger }), [landing.recipient]);
      horizon.accounts.set(landing.recipient, horizonAccount(landing.recipient, { lines: [[PINNED.instances[instance].asset, xlm7(landing.minted - landing.fee)]] }));
    },
  });
  let attested = 0;
  const chain = setInterval(() => {
    base.mine();
    for (const b of base.burns.slice(attested)) iris.attest(b.hash, burnMessage({ recipient: b.recipient, sender: WALLET, forwarderHex: FWD_HEX, nonce: hex(Keypair.random().rawPublicKey()) }));
    attested = base.burns.length;
  }, 20);
  cleanups.push(() => clearInterval(chain));
  const logs = [];
  const env = { ...containerEnv({ RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret(), PRACTICE_EVM_SECRET: PRACTICE, OPS_TOKEN: TOKEN, ...secrets }), PORT: '0', HOST: '127.0.0.1', AUTO_TOPUP: '0', DEPLOYMENTS_FILE: deploymentsFile, PIN_FILE: pinFile };
  const r = await startRelayer({
    env,
    log: (m) => logs.push(m),
    overrides: {
      rpcServer: rpc,
      fetchImpl: (u, init) => (base.handles(u) ? base : iris.handles(u) ? iris : horizon).fetchImpl(u, init),
      priceSource: makePriceSource({ xlmUsd: '0.1200000' }),
      rpcRetries: null,
      autoTopUp: false,
      sleep: (ms) => new Promise((ok) => setTimeout(ok, Math.min(ms, 10))), // the work between requests, sooner
    },
  });
  cleanups.push(() => r.close());
  // the container: a running one whose port is the relayer's
  const container = { up: true };
  const ctx = {
    blockConcurrencyWhile: (f) => f(),
    storage: { get: async () => 0, put: async () => {} },
    container: {
      running: true,
      setInactivityTimeout: async () => {},
      getTcpPort: (port) => {
        assert.equal(port, 8787);
        return {
          fetch: async (input, init) => {
            if (!container.up) throw new Error('The container is not listening');
            const q = new Request(input, init);
            const { pathname, search } = new URL(q.url);
            return fetch(new Request(`${r.url.replace(/\/$/, '')}${pathname}${search}`, q));
          },
        };
      },
    },
  };
  const counted = [];
  const workerEnv = { OPS_TOKEN: TOKEN, EDGE_LIMIT: { limit: async ({ key }) => (counted.push(key), { success: true }) } };
  const object = new worker.GrubstakeRelayer(ctx, workerEnv);
  workerEnv.RELAYER = { getByName: () => object };
  const site = (path, init = {}, ip = '203.0.113.20') => onRequest({ request: new Request(SITE + path, { ...init, headers: { ...init.headers, 'cf-connecting-ip': ip } }), env: { RELAYER: { fetch: (q) => worker.default.fetch(q, workerEnv) } } });
  const publicRpc = fakePublicRpc(rpc);
  /** Public Horizon and RPC as the visitor's side reads them. */
  const network = (u, init) => (String(u) === publicRpc.url ? publicRpc : horizon).fetchImpl(u, init);
  return { r, dir, pinFile, PINNED, base, iris, horizon, rpc, landed, logs, env, site, object, container, counted, network };
}
const post = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const sdk = await loadSdk(ROOT);
/** signFirstChecks on a hosted demo: { lines ('ok ...' | 'FAIL ...' | 'note ...'), asked (the requests it made) }. */
async function checked(h, { ip, ...opts } = {}) {
  const lines = [];
  const asked = [];
  const get = (path, init) => (asked.push(`${init?.method ?? 'GET'} ${path.replace(/[0-9a-f]{64}/, '#')}`), h.site(path, init, ip));
  const config = await (await h.site('/api/config', {}, ip)).json();
  await signFirstChecks({
    get, config, pinned: h.PINNED, sdk, fetchImpl: h.network,
    check: (ok, what, detail = '') => lines.push(`${ok ? 'ok' : 'FAIL'} ${what}${detail ? `  (${detail})` : ''}`),
    note: (what) => lines.push(`note ${what}`),
    sleep: () => new Promise((ok) => setTimeout(ok, 20)),
    ...opts,
  });
  return { lines, asked, config, text: lines.join('\n') };
}
const failures = (lines) => lines.filter((l) => l.startsWith('FAIL'));

test('containerEnv passes SIGN_FIRST on when the Worker has it, and nothing when it does not', () => {
  const keys = { RELAYER_SECRET: 'S1', REHEARSAL_RELAYER_SECRET: 'S2' };
  const without = containerEnv(keys);
  assert.equal(Object.hasOwn(without, 'SIGN_FIRST'), false);
  assert.deepEqual(containerEnv({ ...keys, SIGN_FIRST: '0' }), { ...without, SIGN_FIRST: '0' });
  assert.equal(containerEnv({ ...keys, SIGN_FIRST: '0\n' }).SIGN_FIRST, '0'); // as `echo 0 |` gives it
  assert.equal(containerEnv({ ...keys, SIGN_FIRST: '1' }).SIGN_FIRST, '1');
  for (const unset of ['', ' \n', null, undefined]) assert.deepEqual(containerEnv({ ...keys, SIGN_FIRST: unset }), without);
  assert.equal(containerEnv({ ...keys, SIGN_FIRST: 0 }).SIGN_FIRST, '0'); // a JSON variable, not a secret: the switch still switches off
});

test('the four routes through every hop: an offer of its real size, the status asked again and again, and the relayer\'s own limits on the visitor\'s address', async () => {
  const h = await hosted();
  assert.equal(h.env.SIGN_FIRST, undefined); // on by itself
  const kp = Keypair.random();
  const ip = '203.0.113.21';
  const ask = async (path, init) => {
    const res = await h.site(path, init, ip);
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  // quote -> sign -> deliver (a visitor's own burn) and send (the demo's), as the page asks
  const { site, PINNED } = h;
  const config = (await ask('/api/config')).body;
  assert.deepEqual([config.signFirst.circle.contract, config.signFirst.rehearsal.contract], [SIGN_FIRST.circle, SIGN_FIRST.rehearsal]);
  const api = sdk.relayerApi({ fetchImpl: (p, init) => site(p, init, ip) });
  const { terms } = await sdk.askOffer({ api, config, pinned: PINNED, instance: 'rehearsal', recipient: kp.publicKey(), fetchImpl: h.network });
  const offer = await sdk.signOffer({ terms, signer: kp });
  const body = { instance: 'rehearsal', offer };
  const size = JSON.stringify(body).length;
  assert.ok(size > 1_000 && size < 3_000, `an offer is ${size} bytes`);
  const sent = await ask('/api/offer/send', post(body));
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.headers.get('cache-control'), 'no-store');
  assert.equal(sent.headers.get('strict-transport-security'), 'max-age=31536000');
  // a page waiting: every 2 seconds for a minute, then every 5; here 60 at once, within the visitor's 120 requests
  const looks = await Promise.all(Array.from({ length: 60 }, () => ask(`/api/offer/${sent.body.id}`)));
  assert.deepEqual([...new Set(looks.map((l) => (l.status === 429 && l.body.limit === 'inProgress' ? 'wait' : l.status)))].filter((x) => x !== 'wait'), [200]);
  let s = looks.at(-1).body;
  for (let i = 0; i < 200 && s.state !== 'arrived'; i++) {
    await new Promise((ok) => setTimeout(ok, 20));
    s = (await ask(`/api/offer/${sent.body.id}`)).body;
  }
  assert.equal(s.state, 'arrived', JSON.stringify(s));
  assert.equal(h.landed.length, 1);
  assert.equal(h.landed[0].recipient, kp.publicKey());
  // a visitor's own burn, not known at Circle yet: taken in and waited for
  const mine = Keypair.random();
  const own = await sdk.askOffer({ api, config, pinned: PINNED, instance: 'circle', recipient: mine.publicKey(), minArrival7: 250_000_000n, fetchImpl: h.network });
  const delivered = await ask('/api/offer/deliver', post({ offer: await sdk.signOffer({ terms: own.terms, signer: mine }), sourceDomain: 6, txHash: `0x${'5'.repeat(64)}` }));
  assert.deepEqual([delivered.status, delivered.body.state], [200, 'attesting'], JSON.stringify(delivered.body));
  // the operator's view of it, and none of it for a visitor
  const status = await h.object.status();
  assert.deepEqual([status.config.signFirst, status.health.offers.waiting, status.health.offers.arrived], [{ circle: { available: true, oneClick: true }, rehearsal: { available: true, oneClick: true } }, 1, 1]);
  assert.equal(Object.hasOwn((await ask('/healthz')).body, 'offers'), false);
  // limits by body, method and address are the relayer's, and they come back through every hop
  const big = await ask('/api/offer/send', post({ instance: 'rehearsal', offer: { ...offer, entryXdr: 'A'.repeat(20_000) } }));
  assert.deepEqual([big.status, big.body.code !== undefined], [413, true]);
  assert.equal((await ask('/api/offer/send')).status, 405);
  assert.deepEqual([...new Set(h.counted)], [ip]);
  assert.ok(h.r.app.limiter.used('offer', ip, 3_600_000) === 2 && h.r.app.limiter.used('offerquote', ip, 3_600_000) === 2, 'counted on the visitor');
});

test('the page\'s files of the new tab: served and revalidated like the others, and the CSP lets the page read the network itself', async () => {
  const h = await hosted();
  for (const [path, file] of [['/sign-first.mjs', 'apps/web/sign-first.mjs'], ['/offer-state.mjs', 'apps/web/offer-state.mjs'], ['/sdk/offer.mjs', 'packages/sdk/src/offer.mjs']]) {
    const res = await h.site(path);
    assert.deepEqual([res.status, res.headers.get('content-type'), res.headers.get('cache-control')], [200, 'text/javascript; charset=utf-8', 'no-cache'], path);
    assert.equal(await res.text(), readFileSync(join(ROOT, file), 'utf8').replaceAll("from '@stellar/stellar-sdk'", "from './stellar-sdk.mjs'"), path);
    assert.equal((await h.site(path, { headers: { 'if-none-match': res.headers.get('etag') } })).status, 304, path);
  }
  const csp = (await h.site('/')).headers.get('content-security-policy');
  assert.match(csp, /connect-src 'self' [^;]*https:\/\/horizon-testnet\.stellar\.org [^;]*https:\/\/soroban-testnet\.stellar\.org/);
});

test('the connection to the container breaks: an offer can be sent again as it is, a landing has to be looked up; neither answer says nothing was sent', async (t) => {
  t.mock.method(console, 'error', () => {}); // the Worker's own log line
  const h = await hosted();
  h.container.up = false;
  const offer = await h.site('/api/offer/send', post({}));
  const landing = await h.site('/api/land/submit', post({}));
  assert.deepEqual([offer.status, landing.status], [502, 502]);
  const [a, b] = [await offer.json(), await landing.json()];
  assert.deepEqual([a.code, b.code, a.sent, b.sent], ['RelayerUnavailable', 'RelayerUnavailable', undefined, undefined]);
  assert.match(a.error, /ask again with the same offer: it is delivered once at most$/);
  assert.match(b.error, /look the landing up before trying again$/);
  assert.equal((await unavailable('/api/offers').json()).error, b.error);
  assert.match((await unavailable('/api/offer/quote').json()).error, /nothing was signed or sent: ask for the quote again$/); // there is no offer yet
});

test('the operator: SIGN_FIRST=0 shows as signFirst null in /__ops/status; the cron\'s log names an instance that takes no offers', () => {
  const inst = { circle: { relayer: 'G1', contract: 'C1' }, rehearsal: { relayer: 'G2', contract: 'C2' } };
  const body = { relayer: 'G1', instances: inst, price: { source: 'market' }, signFirst: null, practice: null };
  assert.deepEqual(configView(200, body), { status: 200, relayer: 'G1', instances: { circle: 'G1', rehearsal: 'G2' }, price: 'market', signFirst: null });
  assert.deepEqual(configView(503, null), { status: 503, relayer: null, instances: null, price: null, signFirst: null });
  assert.deepEqual(configWarnings(body), []);
  const signFirst = { circle: { contract: 'C3', available: false, oneClick: false }, rehearsal: { contract: 'C4', available: true, oneClick: true }, validDays: 7, keptHours: 24 };
  assert.deepEqual(configView(200, { ...body, signFirst }).signFirst, { circle: { available: false, oneClick: false }, rehearsal: { available: true, oneClick: true } });
  assert.deepEqual(configWarnings({ ...body, signFirst }), ['no deposits signed in advance on the circle instance now (its relayer account is low on XLM, or the relayer is stopping)']);
  assert.deepEqual(configWarnings({ ...body, signFirst: { ...signFirst, circle: { contract: null, available: false, oneClick: false } } }), []); // not deployed: nothing to say
  assert.equal(configWarnings({ price: { source: 'fallback' }, practice: { available: false, reason: 'empty' } }).length, 2);
  assert.equal(offersNote({ waiting: 0, kept: 3, arrived: 2, failed: 1, lastReason: 'FeeTooLow' }), '0 being worked on; since the relayer started, a day back at most: 2 arrived, 1 failed, the last because of FeeTooLow');
  assert.match(offersNote({ waiting: 2, kept: 2, arrived: 0, failed: 0, lastReason: null }), /^2 being worked on \(a restart drops these until their page asks again\); /);
});

test('check-offers.mjs on a site with the feature: quotes, their amounts and every refusal; nothing is burned or delivered; five runs in an hour fit the relayer\'s limits', async () => {
  const h = await hosted();
  const c = await checked(h);
  assert.deepEqual(failures(c.lines), [], c.text);
  assert.deepEqual(c.lines.filter((l) => l.startsWith('note')), []);
  for (const want of [
    '/api/config: the contracts for deposits signed in advance match the pin',
    '/api/config: a signed deposit is good for 7 days',
    'an unknown offer id is 404 UnknownOffer',
    'a body of 20 KB is 413',
    'a quote for the one-click test deposit  (at least 100 TESTUSD arrives, fee ',
    "a quote for 25 USDC of the visitor's own  (at least 25 USDC arrives, fee ",
    'a quote for the one-click Circle deposit  (at least 0.999 USDC arrives, fee ',
    'a malformed offer is refused (BadOffer)',
    'an offer signed for another relayer is refused (AnotherRelayer)',
    'an offer signed for another contract is refused (AnotherContract)',
    'an offer whose fee was changed after signing is refused (EntryMismatch)',
  ]) assert.ok(c.lines.some((l) => l.startsWith(`ok ${want}`)), `${want}\n${c.text}`);
  assert.match(c.lines.find((l) => /one-click Circle deposit/.test(l)), /1\.6 XLM, the demo pays the network fee\)$/);
  assert.equal(c.asked.length, 11);
  assert.deepEqual([h.base.delivered.length, h.landed.length, h.iris.calls.length], [0, 0, 0]);
  const used = (bucket) => h.r.app.limiter.used(bucket, '203.0.113.20', 3_600_000);
  assert.deepEqual([used('offerquote'), used('offer')], [3, 4]);
  for (let i = 2; i <= 5; i++) assert.deepEqual(failures((await checked(h)).lines), [], `run ${i}`);
  // a sixth: the hour's offers are used up, which is a note and no failure
  const sixth = await checked(h);
  assert.deepEqual(failures(sixth.lines), [], sixth.text);
  assert.ok(sixth.lines.some((l) => /^note a malformed offer: not checked, this address has asked too often \(/.test(l)), sixth.text);
});

test('check-offers.mjs finds what is wrong: other contracts than the pinned, a quote with another fee, an accepted bad offer, a low relayer account', async () => {
  const h = await hosted();
  const { config } = await checked(h, { ip: '203.0.113.30' });
  const tamper = (path, change) => async (p, init) => {
    const res = await h.site(p, init, '203.0.113.31');
    if (!p.startsWith(path)) return res;
    return new Response(JSON.stringify(change(await res.json())), { status: res.status === 400 ? 200 : res.status });
  };
  const run = async (opts) => {
    const lines = [];
    await signFirstChecks({ get: (p, init) => h.site(p, init, '203.0.113.31'), config, pinned: h.PINNED, sdk, check: (ok, what, detail = '') => lines.push(`${ok ? 'ok' : 'FAIL'} ${what}  (${detail})`), note: (w) => lines.push(`note ${w}`), fetchImpl: h.network, ...opts });
    return failures(lines);
  };
  const other = { ...config, signFirst: { ...config.signFirst, circle: { ...config.signFirst.circle, contract: SIGN_FIRST.rehearsal } } };
  assert.match((await run({ config: other }))[0], /match the pin/);
  assert.match((await run({ pinned: { ...h.PINNED, signFirst: null } }))[0], /match the pin {2}\(the pin names none\)/);
  const low = { ...config, signFirst: { ...config.signFirst, rehearsal: { ...config.signFirst.rehearsal, available: false } } };
  assert.match((await run({ config: low }))[0], /taken on the rehearsal instance/);
  const dear = await run({ get: tamper('/api/offer/quote', (q) => (q.fee7 ? { ...q, fee7: String(BigInt(q.fee7) + 1n), keep7: String(BigInt(q.keep7) - 1n) } : q)) });
  assert.equal(dear.filter((l) => /a quote for .*refused by the wallet's checks/.test(l)).length, 3, dear.join('\n'));
  const loose = await run({ get: tamper('/api/offer/send', () => ({ id: 'x', state: 'delivering' })) });
  assert.ok(loose.some((l) => /changed after signing is refused/.test(l)), loose.join('\n'));
});

test('check-offers.mjs --sign-first: one whole deposit, Circle and rehearsal, signed first, sent twice as one, and read back from the recipient\'s account', async () => {
  const h = await hosted();
  for (const [deposit, burns] of [['circle', 1], ['rehearsal', 1]]) {
    const c = await checked(h, { deposit, ip: `203.0.113.${deposit === 'circle' ? 40 : 41}` });
    assert.deepEqual(failures(c.lines), [], c.text);
    const what = deposit === 'circle' ? 'a real Circle deposit signed first' : 'a rehearsal deposit signed first';
    assert.match(c.text, new RegExp(`^ok ${what} is taken in`, 'm'));
    assert.match(c.text, /^ok the same offer handed over twice is one offer/m);
    assert.equal(/^ok one burn was named for it, however often it was handed over {2}\(0x[0-9a-f]{64}\)$/m.test(c.text), deposit === 'circle');
    assert.match(c.text, new RegExp(`^ok ${what} arrives, with at least what was signed  \\([\\d.]+; .*arrived; ${deposit === 'circle' ? 'burn 0x[0-9a-f]{64}, ' : ''}delivery [0-9a-f]{64} in ledger \\d+\\)$`, 'm'));
    assert.match(c.text, /^ok the recipient holds what arrived less the signed fee \(public Horizon\)/m);
    assert.equal(h.base.burns.length, burns);
  }
  assert.deepEqual(h.landed.map((l) => l.instance), ['circle', 'rehearsal']);
  assert.ok(!h.logs.join('\n').includes(PRACTICE.slice(2)));
});

test('check-offers.mjs --sign-first: a relayer that forgot the offer gets it again, with its burn; when it does not arrive, it says why and does not wait for ever', async () => {
  const h = await hosted();
  // the first look finds a relayer that knows nothing of it (as after a restart): the same offer again, one burn in all
  let forgot = 0;
  const again = [];
  const back = await checked(h, {
    deposit: 'circle',
    get: async (p, init) => {
      if (init?.method === 'POST' && p === '/api/offer/send') again.push(JSON.parse(init.body));
      if (/^\/api\/offer\/[0-9a-f]{64}$/.test(p) && !/0{64}/.test(p) && forgot++ === 0) return new Response(JSON.stringify({ error: 'unknown', code: 'UnknownOffer' }), { status: 404 });
      return h.site(p, init, '203.0.113.51');
    },
  });
  assert.deepEqual(failures(back.lines), [], back.text);
  assert.ok(back.lines.includes('note the relayer no longer knows the offer (a restart?): sent again'), back.text);
  assert.equal(new Set(again.filter((b) => b.instance === 'circle').map((b) => b.offer.entryXdr)).size, 1);
  assert.deepEqual([h.base.burns.length, h.landed.length], [1, 1]);
  // never delivered: the wait ends
  let t = 0;
  const stuck = await checked(h, {
    deposit: 'rehearsal', now: () => (t += 60_000), waitMs: 180_000,
    get: async (p, init) => {
      const res = await h.site(p, init, '203.0.113.50');
      if (init?.method === 'POST' || !/^\/api\/offer\/[0-9a-f]{64}$/.test(p) || res.status !== 200) return res;
      return new Response(JSON.stringify({ ...(await res.json()), state: 'delivering' }), { status: 200 });
    },
  });
  assert.match(failures(stuck.lines).join('\n'), /^FAIL a rehearsal deposit signed first arrives {2}\(still delivering after 3 minutes \(GET \/api\/offer\/[0-9a-f]{64} has the rest\)\)$/);
  const none = await hosted({ secrets: { PRACTICE_EVM_SECRET: undefined } });
  const off = await checked(none, { deposit: 'circle' });
  assert.deepEqual(failures(off.lines), ['FAIL a real Circle deposit signed first goes through  (the site does not offer it in one click now)'], off.text);
  assert.ok(off.lines.includes('note the one-click Circle deposit is not offered now (no practice wallet); a visitor can send from a wallet of their own'));
});

test('a site with the feature off passes: SIGN_FIRST=0 at the Worker, or no contract pinned; only --sign-first fails there', async () => {
  for (const [opts, first] of [
    [{ secrets: { SIGN_FIRST: '0' } }, 'ok deposits signed in advance are switched off (SIGN_FIRST=0)'],
    [{ deployments: DEPLOYMENTS }, 'ok deposits signed in advance: this deployment pins no contract for them'],
  ]) {
    const h = await hosted(opts);
    const c = await checked(h);
    assert.deepEqual(c.lines, [first, 'ok and /api/offer/... is no endpoint  (404 NotFound, 404 NotFound)']);
    assert.equal((await h.object.status()).config.signFirst, null);
    assert.deepEqual(failures((await checked(h, { deposit: 'circle' })).lines), ['FAIL --sign-first: a deposit signed in advance goes through  (the feature is off on this site)']);
    // everything else the site offers is as before
    assert.equal(c.config.practice.available, true);
  }
});

test('check-offers.mjs without the SDK\'s packages (a staged copy elsewhere): what needs no signature is checked, the rest is a note, and --sign-first fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'no-sdk-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(ROOT, 'packages/sdk/src'), join(dir, 'packages/sdk/src'), { recursive: true });
  assert.equal(await loadSdk(dir), null);
  const h = await hosted();
  const c = await checked(h, { sdk: null });
  assert.deepEqual(failures(c.lines), [], c.text);
  assert.ok(c.lines.some((l) => l.startsWith('ok an unknown offer id is 404')));
  assert.match(c.lines.at(-1), /^note the quotes and the refusals of signed offers are not checked: they need the SDK \(npm ci\)/);
  assert.equal(c.asked.length, 4);
  assert.match(failures((await checked(h, { sdk: null, deposit: 'circle' })).lines).join(), /needs the SDK \(npm ci\): run this check in the repository/);
});

test('check.mjs asks once more when a connection is dropped before an answer, says so, and gives up the second time', async () => {
  let drops = 0;
  let cut = 0;
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push(`${req.method} ${req.url} ${body}`.trim());
      if (drops > 0) {
        drops--;
        return req.socket.resetAndDestroy();
      }
      if (cut > 0) {
        cut--;
        res.writeHead(200, { 'content-length': 4 });
        return res.write('he', () => setTimeout(() => req.socket.resetAndDestroy(), 20));
      }
      if (req.url === '/304') return res.writeHead(304).end();
      res.end('here');
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  cleanups.push(() => server.close());
  const notes = [];
  const get = asker(`http://127.0.0.1:${server.address().port}`, { note: (n) => notes.push(n) });
  assert.equal(await (await get('/healthz')).text(), 'here');
  assert.deepEqual(notes, []);
  drops = 1;
  assert.equal(await (await get('/api/offer/quote', { method: 'POST', body: '{"a":1}' })).text(), 'here');
  assert.deepEqual(seen.splice(0), ['GET /healthz', 'POST /api/offer/quote {"a":1}', 'POST /api/offer/quote {"a":1}']);
  assert.match(notes.splice(0).join('|'), /^the connection was dropped \((ECONNRESET|UND_ERR_SOCKET)\) at POST \/api\/offer\/quote; asked once more$/);
  drops = 2;
  await assert.rejects(get('/healthz'), /fetch failed/);
  assert.equal(seen.splice(0).length, 2);
  // the headers came and the connection went within the body: the same, not half an answer
  cut = 1;
  assert.equal(await (await get('/api/config')).text(), 'here');
  assert.deepEqual([seen.splice(0).length, /at GET \/api\/config; asked once more$/.test(notes.splice(0).at(-1))], [2, true]);
  // answers without a body stay what they are
  const head = await get('/vendor/x.js', { method: 'HEAD' });
  assert.deepEqual([head.status, await head.text()], [200, '']);
  assert.equal((await get('/304')).status, 304);
  // a site that cannot be reached, or that does not answer in time, is not asked again
  let asked = 0;
  for (const e of [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), new DOMException('timeout', 'TimeoutError')]) {
    await assert.rejects(asker('http://x', { fetchImpl: async () => (asked++, Promise.reject(e)) })('/'), e);
  }
  assert.equal(asked, 2);
});

test('check-offers.mjs --sign-first where the answer to the offer is lost, or the relayer restarts just then: the same offer again, one burn, one delivery', async () => {
  const h = await hosted();
  // the relayer has it, and the line, or the Worker in front of a container that stops, answers instead: once each way
  let n = 0;
  const ip = '203.0.113.60';
  const c = await checked(h, {
    deposit: 'circle', ip,
    get: async (p, init) => {
      const res = await h.site(p, init, ip);
      if (p !== '/api/offer/send' || JSON.parse(init.body).instance !== 'circle') return res;
      if (++n === 1) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
      return n === 2 ? unavailable(p) : res;
    },
  });
  assert.deepEqual(failures(c.lines), [], c.text);
  assert.deepEqual(c.lines.filter((l) => /^note no answer to the offer/.test(l)).map((l) => /\((\w+)/.exec(l)[1]), ['Offline', 'RelayerUnavailable']);
  assert.deepEqual([h.base.burns.length, h.landed.length], [1, 1]);

  // no answer at all: a failure that says where the deposit can still be looked up, since a burn may have been made
  const gone = await checked(h, { deposit: 'rehearsal', get: async (p, init) => (p === '/api/offer/send' && !JSON.parse(init.body).offer?.entryXdr ? h.site(p, init, ip) : p === '/api/offer/send' ? unavailable(p) : h.site(p, init, ip)) });
  assert.match(failures(gone.lines).at(-1), /^FAIL a rehearsal deposit signed first goes through {2}\(RelayerUnavailable .*; the relayer may have the offer: GET \/api\/offer\/[0-9a-f]{64}, recipient G[A-Z2-7]{55}\)$/);

  // a restarted relayer that refuses the offer for good: said at once, not asked for again until the time is up
  let posts = 0;
  const refused = await checked(h, {
    deposit: 'rehearsal', ip,
    get: async (p, init) => {
      if (/^\/api\/offer\/[0-9a-f]{64}$/.test(p) && !/0{64}/.test(p)) return new Response(JSON.stringify({ error: 'unknown', code: 'UnknownOffer' }), { status: 404 });
      if (p === '/api/offer/send' && JSON.parse(init.body).offer?.entryXdr && ++posts > 5) return new Response(JSON.stringify({ error: 'cannot tell', code: 'SendUnsure' }), { status: 409 });
      return h.site(p, init, ip);
    },
  });
  assert.match(failures(refused.lines).join('\n'), /^FAIL a rehearsal deposit signed first arrives {2}\(SendUnsure: cannot tell; offer [0-9a-f]{64}, recipient G[A-Z2-7]{55}\)$/, refused.text);
  assert.ok(posts < 12, `${posts} offers handed over`);
});

test('check-offers.mjs against a site that answers nonsense: failures, never a crash', async () => {
  const h = await hosted();
  const { config } = await checked(h);
  const lines = [];
  let visitor = 70;
  const run = async (opts) => {
    visitor++; // the offers the relayer refuses count for who sends them, and a check sends some
    lines.length = 0;
    let t = 0;
    await signFirstChecks({ config, pinned: h.PINNED, sdk, fetchImpl: h.network, now: () => (t += 60_000), sleep: async () => {}, check: (ok, what, detail = '') => lines.push(`${ok ? 'ok' : 'FAIL'} ${what}  (${detail})`), note: (w) => lines.push(`note ${w}`), ...opts });
    return failures(lines);
  };
  const site = (p, init) => h.site(p, init, `203.0.113.${visitor}`);
  for (const signFirst of [{}, true, 'on', { circle: null, rehearsal: null }, { ...config.signFirst, circle: 7 }]) assert.ok((await run({ get: site, config: { ...config, signFirst } })).length >= 1, JSON.stringify(signFirst));
  for (const answer of ['null', '[]', '7', '<html>', '', '{"asset":5,"fee7":{},"keep7":[],"minArrival7":1}']) {
    const bad = await run({ get: async (p) => new Response(answer, { status: 200, headers: { 'x-path': p } }), deposit: 'rehearsal' });
    assert.ok(bad.length >= 8, `${answer}: ${lines.join('\n')}`);
  }
  // it takes the offer in and then lies about where it is
  for (const last of [{ state: 'arrived', minted7: 'lots' }, { state: 'arrived', minted7: '1000000000' }, { state: 'arrived' }, null, 'x']) {
    const bad = await run({
      deposit: 'rehearsal',
      get: async (p, init) => {
        if (p === '/api/offer/send' && JSON.parse(init.body).offer?.entryXdr && JSON.parse(init.body).offer.relayer === h.PINNED.instances.rehearsal.relayer) {
          const id = sdk.offerId(JSON.parse(init.body).offer);
          return new Response(JSON.stringify({ id, state: 'delivering' }), { status: 200 });
        }
        return /^\/api\/offer\/[0-9a-f]{64}$/.test(p) && !/0{64}/.test(p) ? new Response(JSON.stringify(last), { status: 200 }) : site(p, init);
      },
    });
    assert.match(bad.at(-1), last?.state ? /the recipient holds what arrived less the signed fee \(public Horizon\) {2}\(the account or its trustline could not be read\)$/ : /arrives {2}\(still /, `${JSON.stringify(last)}: ${lines.join('\n')}`);
  }
});

test('check.mjs, the command: a site that cannot be reached is one FAIL line; an option it does not know, or a file not named, is refused before anything is asked', async () => {
  const run = (...args) => {
    const r = spawnSync(process.execPath, [join(DEPLOY, 'check.mjs'), ...args], { encoding: 'utf8' });
    return [r.status, r.stdout, r.stderr];
  };
  const server = http.createServer(() => {});
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}`;
  await new Promise((ok) => server.close(ok)); // nobody listens there now
  const [status, out, err] = run(url);
  assert.deepEqual([status, err], [1, '']);
  assert.match(out, /^FAIL the check could not go on: what follows was not checked {2}\(fetch failed, ECONNREFUSED\)\n1 check\(s\) failed\n$/);
  for (const [args, why] of [[['--sign-first=rehearsal'], /^unknown option --sign-first=rehearsal\n/], [['--sign-frist'], /^unknown option --sign-frist\n/], [['--ops'], /^--ops needs a file\n/], [['--pin', '--limits'], /^--pin needs a file\n/], [['--sign-first', 'both'], /--sign-first takes circle .* or rehearsal/]]) {
    const r = run(url, ...args);
    assert.deepEqual([r[0], r[1]], [2, ''], args.join(' '));
    assert.match(r[2], why);
  }
});

test('check.mjs, the command, through local-edge.mjs on a site with the feature and one that has it switched off', async () => {
  for (const secrets of [{}, { SIGN_FIRST: '0' }]) {
    const h = await hosted({ secrets });
    const run = (args) =>
      new Promise((ok) => {
        const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (out += d));
        cleanups.push(() => child.kill('SIGKILL'));
        ok({ child, out: () => out, exited: new Promise((e) => child.on('exit', e)) });
      });
    const opsFile = join(h.dir, 'ops.header');
    const edge = await run([join(DEPLOY, 'local-edge.mjs'), '--to', h.r.url, '--port', '0', '--ops', opsFile]);
    const t0 = Date.now();
    while (!/local edge on /.test(edge.out())) {
      assert.ok(Date.now() - t0 < 20_000, edge.out());
      await new Promise((x) => setTimeout(x, 20));
    }
    const url = /local edge on (http:\/\/127\.0\.0\.1:\d+)\//.exec(edge.out())[1];
    const check = await run([join(DEPLOY, 'check.mjs'), url, '--ops', opsFile, '--pin', h.pinFile]);
    await check.exited;
    const lines = check.out().split('\n').filter(Boolean);
    // the repository's page has no address of its own (stage.mjs sets it in the copy)
    assert.deepEqual(lines.filter((l) => l.startsWith('FAIL')).map((l) => l.replace(/:.*/, '')), ["FAIL the page's own address is set"], check.out());
    const want = secrets.SIGN_FIRST
      ? ['ok   deposits signed in advance are switched off (SIGN_FIRST=0)', 'ok   operator: the container says the same about deposits signed in advance  (off)']
      : ['ok   a quote for the one-click Circle deposit', 'ok   an offer whose fee was changed after signing is refused (EntryMismatch)', 'ok   operator: the container says the same about deposits signed in advance  (on)', 'note deposits signed in advance: 0 being worked on; since the relayer started, a day back at most: 0 arrived, 0 failed'];
    for (const w of ["ok   /sdk/offer.mjs is this repository's packages/sdk/src/offer.mjs, revalidated on each visit", 'ok   the CSP lets the page read the network itself (connect-src)', ...want]) assert.ok(lines.some((l) => l.startsWith(w)), `${w}\n${check.out()}`);
    assert.deepEqual([h.base.delivered.length, h.landed.length], [0, 0]);
    edge.child.kill('SIGTERM');
  }
});
