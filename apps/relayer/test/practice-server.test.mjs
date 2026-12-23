// Practice transfers through the relayer (server.mjs): the routes, their limits and what they give back, the config
// and /healthz, the key from the environment, and the landing of such a transfer, whose network fee the relayer pays:
// quoted, re-quoted and signed with the page's own checks (landFlow). A fake Base, Circle, RPC and Horizon; no network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { hex } from '../../../packages/sdk/src/message.mjs';
import { circleMessageFor, landFlow } from '../../../packages/sdk/src/page.mjs';
import { createRelayer, makePriceSource, startRelayer } from '../server.mjs';
import { evmKey } from '../practice.mjs';
import { fakeHorizon, fakePublicRpc, fakeRpc, horizonAccount, horizonTxRecord, landingRecord } from './fakes.mjs';
import { burnMessage, dropped, fakeBase, fakeIris } from './fake-base.mjs';
import { DEPLOYMENTS, PINNED, circleKp, rehearsalKp } from './sim.mjs';

const HOUR = 3_600_000;
/** The test wallet's key: a test value, on no network. */
const SECRET = `0x${'6d'.repeat(32)}`;
const KEY = evmKey(SECRET);
const WALLET = KEY.address;
const FWD_HEX = hex(StrKey.decodeContract(DEPLOYMENTS.landing.forwarder));
const CIRCLE = DEPLOYMENTS.landing;
const kpOf = (n) => Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const g = (n) => kpOf(n).publicKey();
const ATT = 'ab'.repeat(130);

const all = [];
/** A relayer with a practice wallet (`practice: null`: without) on fakes; its clock moves when something sleeps. */
function relayer({ base: baseOpts, practice = { key: KEY }, rpcOpts, history = [], ...opts } = {}) {
  const clock = { t: Date.UTC(2026, 11, 22) };
  const now = () => clock.t;
  const iso = () => new Date(now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const base = fakeBase({ wallet: WALLET, ...baseOpts });
  const iris = fakeIris();
  const horizon = fakeHorizon({ latestLedger: () => rpcServer.st.latestLedger });
  let ledger = 4_000;
  for (const maxFee of history) horizon.addTx(landingRecord({ relayer: circleKp.publicKey(), contract: CIRCLE.contract, maxFee: BigInt(maxFee), ledger: ++ledger, createdAt: iso() }));
  const rpcServer = fakeRpc({ deployments: DEPLOYMENTS, relayerXlm: 100_000_0000000n, ...rpcOpts, onLanded: (hash, landing, tx, at) => horizon.addTx(horizonTxRecord(tx, { ledger: at, createdAt: iso() })) });
  const h = { clock, base, iris, horizon, rpcServer, logs: [], said: [], auto: true };
  h.app = createRelayer({
    deployments: DEPLOYMENTS,
    relayerKeypair: circleKp,
    rehearsalRelayerKeypair: rehearsalKp,
    rpcServer,
    fetchImpl: (u, i) => (base.handles(u) ? base : iris.handles(u) ? iris : horizon).fetchImpl(u, i),
    now,
    sleep: async (ms) => {
      clock.t += ms;
      if (h.auto) base.mine();
      await new Promise((r) => setImmediate(r));
    },
    pollIntervalMs: 0,
    log: (m) => h.logs.push(m),
    priceSource: makePriceSource({ xlmUsd: '0.12' }),
    accountCacheMs: 0,
    autoTopUp: false,
    practice,
    ...opts,
  });
  /** One API call from `ip`: { status, body, headers }. */
  h.call = async (path, body, { ip = '203.0.113.1', method = body === undefined ? 'GET' : 'POST' } = {}) => {
    const r = await h.app.request({ method, path, body, ip });
    const out = { status: r.status, headers: r.headers, body: JSON.parse(JSON.stringify(r.body, (_, v) => (typeof v === 'bigint' ? String(v) : v))) };
    h.said.push(JSON.stringify(out));
    return out;
  };
  h.burn = (recipient, ip) => h.call('/api/practice', { recipient }, { ip });
  h.used = (bucket, key, ms = HOUR) => h.app.limiter.used(bucket, key, ms);
  /** Burned, mined and attested: { burnTx, message, attestation }. */
  h.transfer = async (recipient, ip) => {
    const { body } = await h.burn(recipient, ip);
    await h.app.practice.idle();
    iris.attest(body.burnTx, burnMessage({ recipient, sender: WALLET, forwarderHex: FWD_HEX, nonce: hex(Keypair.random().rawPublicKey()) }), `0x${ATT}`);
    clock.t += 2_000;
    return (await h.call(`/api/practice/${body.burnTx}`)).body;
  };
  /**
   * The page's landing of a Circle message (landFlow with every check of the tab) against this relayer. `during` runs
   * when a signed entry leaves the tab; `tamper` edits a relayer answer on its way to the page.
   */
  h.land = async (kp, { message, attestation = ATT }, { during, tamper = (path, x) => x, ip = '203.0.113.1' } = {}) => {
    const m = circleMessageFor({ messageHex: message, attestationHex: attestation, recipient: kp.publicKey(), pinned: PINNED });
    const seen = { asked: [], notices: [], reviews: [], preps: [] };
    const api = async (path, body) => {
      const r = await h.call(path, body, { ip });
      const x = tamper(path, r.body);
      if (x?.terms) seen.preps.push(x);
      if (r.status >= 400) throw Object.assign(new Error(x.error), x, { status: r.status });
      return x;
    };
    const flow = landFlow({
      m,
      config: (await h.call('/api/config')).body,
      kp,
      pinned: PINNED,
      api,
      fetchImpl: horizon.fetchImpl,
      rpcFetch: fakePublicRpc(rpcServer).fetchImpl,
      priceCheck: async () => ({ checked: false, market7: null, note: '' }),
      confirm: async (d) => {
        seen.asked.push(d);
        return true;
      },
      reviewFirst: async (r, exposed, why) => {
        seen.reviews.push({ ...r, why });
        return true;
      },
      ui: { submitting: (p, round) => during?.(round), lowered: (d) => seen.notices.push(d) },
    });
    return { ...seen, out: await flow };
  };
  all.push(h);
  return h;
}
after(() => {
  for (const h of all) for (const line of [...h.logs, ...h.said]) assert.ok(!line.toLowerCase().includes(SECRET.slice(2)), 'the practice key was printed');
});

// ---------------------------------------------------------------- off

test('without a key the feature is off and nothing else changes', async () => {
  const h = relayer({ practice: null });
  const { body: config } = await h.call('/api/config');
  assert.equal(config.practice, null);
  assert.doesNotMatch(config.limits.text, /Circle transfers/);
  assert.equal(config.upstream.iris, undefined);
  assert.equal(h.app.practice, null);
  assert.equal(h.app.healthParts.has('practice'), false);
  for (const r of [await h.burn(g(41)), await h.call('/api/practice', {}), await h.call(`/api/practice/0x${'1'.repeat(64)}`)]) assert.deepEqual([r.status, r.body.code], [503, 'PracticeOff']);
  assert.equal(h.base.calls.length + h.iris.calls.length, 0);
  await h.app.drain();
  // a burn of that wallet is a transfer like any other: its landing pays its network fee
  const off = relayer({ practice: null });
  const message = hex(burnMessage({ recipient: g(41), sender: WALLET, forwarderHex: FWD_HEX }));
  const { body } = await off.call('/api/land/prepare', { instance: 'circle', messageHex: message, attestationHex: ATT });
  assert.equal(body.terms.breakdown.networkFeeCovered, undefined);
  assert.equal(body.terms.fee7, '2438000');
});

// ---------------------------------------------------------------- POST /api/practice

test('POST /api/practice: the burn of an address; asked again by anyone, the same one, and no limit used', async () => {
  const h = relayer();
  const first = await h.burn(g(41));
  assert.equal(first.status, 200);
  const { burnTx } = first.body;
  assert.deepEqual(first.body, { burnTx, amount6: '1000000', wallet: WALLET, explorer: `https://sepolia.basescan.org/tx/${burnTx}`, replayed: false });
  assert.deepEqual([h.used('practice', '203.0.113.1'), h.used('practice:hour', '*'), h.used('practice:day', '*', 24 * HOUR)], [1, 1, 1]);
  const accounts = () => h.horizon.calls.filter((u) => u.includes(`/accounts/${g(41)}`)).length;
  assert.equal(accounts(), 1);
  for (const ip of ['203.0.113.1', '203.0.113.1', '203.0.113.1', '198.51.100.7']) assert.deepEqual((await h.burn(g(41), ip)).body, { ...first.body, replayed: true });
  assert.deepEqual([h.used('practice', '203.0.113.1'), h.used('practice', '198.51.100.7'), h.used('practice:hour', '*')], [1, 0, 1]);
  assert.equal(accounts(), 1);
  await h.app.practice.idle();
  assert.equal(h.base.burns.length, 1);
  // and while it is being made: both requests get the one burn, one token taken
  const [a, b] = await Promise.all([h.burn(g(42), '198.51.100.7'), h.burn(g(42), '198.51.100.8')]);
  assert.equal(a.body.burnTx, b.body.burnTx);
  assert.deepEqual([a.body.replayed, b.body.replayed], [false, true]);
  assert.deepEqual([h.used('practice', '198.51.100.7'), h.used('practice', '198.51.100.8')], [1, 0]);
  await h.app.practice.idle();
  assert.deepEqual(h.base.burns.map((x) => x.recipient), [g(41), g(42)]);
});

test('POST /api/practice: what is not a G address is refused before anything is read or counted', async () => {
  const h = relayer();
  for (const recipient of [undefined, null, '', 7, ['x']]) {
    const r = await h.call('/api/practice', { recipient });
    assert.deepEqual([r.status, r.body.code], [400, 'BadRequest']);
  }
  for (const recipient of ['G123', `${g(41).slice(0, 55)}A`, g(41).toLowerCase(), ` ${g(41)}`, CIRCLE.contract, StrKey.encodeMed25519PublicKey(Buffer.alloc(40, 1))]) {
    const r = await h.call('/api/practice', { recipient });
    assert.deepEqual([r.status, r.body.code], [400, 'InvalidStrkey'], recipient);
  }
  assert.equal((await h.call('/api/practice')).status, 405);
  assert.equal(h.used('practice', '203.0.113.1'), 0);
  assert.equal(h.base.calls.length + h.horizon.calls.length, 0);
});

test('POST /api/practice: an address with the USDC trustline needs no landing (409, limit given back); an account without it is served', async () => {
  const h = relayer();
  h.horizon.accounts.set(g(41), horizonAccount(g(41), { lines: [[CIRCLE.usdc_asset, '1.0000000']] }));
  let r = await h.burn(g(41));
  assert.deepEqual([r.status, r.body.code], [409, 'NotNeeded']);
  assert.deepEqual([h.used('practice', '203.0.113.1'), h.used('practice:hour', '*'), h.used('practice:day', '*', 24 * HOUR)], [0, 0, 0]);
  assert.equal(h.base.calls.length, 0); // the account is read before the wallet
  // it landed a rehearsal before: an account and the test token's trustline, no USDC
  h.horizon.accounts.set(g(42), horizonAccount(g(42), { xlm: '1.6000000', lines: [[DEPLOYMENTS.mock_rehearsal.test_token_asset, '4.0000000']] }));
  r = await h.burn(g(42));
  assert.equal(r.status, 200);
  await h.app.practice.idle();
  assert.deepEqual(h.base.burns.map((x) => x.recipient), [g(42)]);
});

test('limits: 2 an hour a visitor, 4 an IPv6 /48, 10 an hour and 40 a day for everyone; told with when to come back', async () => {
  const h = relayer();
  const at = async (ip, n) => {
    const r = await h.burn(kpOf(100 + n).publicKey(), ip);
    await h.app.practice.idle();
    return r;
  };
  let n = 0;
  assert.equal((await at('203.0.113.1', n++)).status, 200);
  assert.equal((await at('203.0.113.1', n++)).status, 200);
  const third = await at('203.0.113.1', n);
  assert.deepEqual([third.status, third.body.code, third.body.bucket], [429, 'RateLimited', 'practice']);
  assert.match(third.body.error, /2 practice transfers in the last hour, the most per visitor/);
  assert.ok(third.body.retryAfterSec > 3_000 && third.body.retryAfterSec <= 3_600);
  assert.equal(third.headers['retry-after'], String(third.body.retryAfterSec));
  // it took nothing of anyone else's, and read nothing
  assert.equal(h.used('practice:hour', '*'), 2);
  assert.ok(!h.horizon.calls.some((u) => u.includes(kpOf(100 + n).publicKey())));
  // four of one /48, from different /64s
  for (let i = 1; i <= 4; i++) assert.equal((await at(`2001:db8:7:${i}::1`, n++)).status, 200);
  const fifth = await at('2001:db8:7:5::1', n);
  assert.deepEqual([fifth.status, fifth.body.bucket], [429, 'practice48']);
  // ten for everyone
  for (let i = 1; i <= 4; i++) assert.equal((await at(`198.51.100.${i}`, n++)).status, 200);
  let r = await at('198.51.100.9', n);
  assert.deepEqual([n, r.status, r.body.bucket], [10, 429, 'practice:hour']);
  let { practice } = (await h.call('/api/config')).body;
  assert.deepEqual([practice.available, practice.reason], [false, 'limit']);
  assert.equal(h.app.healthParts.get('practice')().available, false);
  // hours later: the hour's limits are free again and the day's fills up at 40
  while (n < 40) {
    h.clock.t += HOUR + 1_000;
    for (let i = 0; i < 10; i++) assert.equal((await at(`198.51.100.${10 + i}`, n++)).status, 200, `burn ${n}`);
  }
  h.clock.t += HOUR + 1_000;
  // pruning keeps the day's times (and only them) longer than an hour
  for (let i = 0; i < 40; i++) await h.call('/api/config');
  assert.equal(h.used('practice:day', '*', 24 * HOUR), 40);
  assert.ok(![...h.app.limiter.hits.keys()].some((k) => k.startsWith('practice|')), 'a visitor\'s own counters go after their hour');
  r = await at('198.51.100.99', n);
  assert.deepEqual([r.status, r.body.bucket], [429, 'practice:day']);
  assert.ok(r.body.retryAfterSec > 18 * 3_600, `${r.body.retryAfterSec}`);
  ({ practice } = (await h.call('/api/config')).body);
  assert.equal(practice.reason, 'limit');
  h.clock.t += 21 * HOUR;
  assert.equal((await at('198.51.100.99', n)).status, 200);
});

test('limits: 4 a day a visitor and 8 an IPv6 /48, so that one address cannot take the day of everyone; kept for the day', async () => {
  const h = relayer();
  let n = 100;
  const at = async (ip) => {
    const r = await h.burn(kpOf(n++).publicKey(), ip);
    await h.app.practice.idle();
    return r;
  };
  const later = async (hours) => {
    h.clock.t += hours * HOUR + 1_000;
    for (let i = 0; i < 40; i++) await h.call('/api/config'); // pruning passes over every counter
  };
  for (const _ of [1, 2]) {
    for (const ip of ['203.0.113.1', '203.0.113.1', '2001:db8:7:1::1', '2001:db8:7:2::1', '2001:db8:7:3::1', '2001:db8:7:4::1']) assert.equal((await at(ip)).status, 200, ip);
    await later(1);
  }
  let r = await at('203.0.113.1');
  assert.deepEqual([r.status, r.body.code, r.body.bucket], [429, 'RateLimited', 'practice:dayOwn']);
  assert.match(r.body.error, /4 practice transfers in the last day, the most per visitor/);
  assert.ok(r.body.retryAfterSec > 21 * 3_600 && r.body.retryAfterSec <= 24 * 3_600, `${r.body.retryAfterSec}`);
  r = await at('2001:db8:7:5::1');
  assert.deepEqual([r.status, r.body.bucket], [429, 'practice:dayOwn48']);
  assert.equal((await at('198.51.100.1')).status, 200, 'anyone else is served');
  await later(20);
  assert.equal((await at('203.0.113.1')).body.bucket, 'practice:dayOwn');
  await later(3);
  assert.equal((await at('203.0.113.1')).status, 200);
});

test('the Circle relayer is out of XLM: nothing is burned that could not be landed, and the config says so', async () => {
  const h = relayer();
  h.app.practice.start();
  await h.app.practice.idle();
  const { burnTx } = (await h.burn(g(41))).body;
  await h.app.practice.idle();
  const calls = h.base.calls.length;
  // under what two landings cost now
  h.app.lanes.circle.sender.balance.stroops = 400_0000000n;
  h.app.lanes.circle.sender.balance.perLanding = 227_0000000n;
  const r = await h.burn(g(42));
  assert.deepEqual([r.status, r.body.code, r.body.retryAfterSec], [503, 'RelayerLow', 600]);
  assert.match(r.body.error, /nothing was burned/);
  assert.deepEqual([h.used('practice', '203.0.113.1'), h.base.calls.length], [1, calls]);
  let { practice } = (await h.call('/api/config')).body;
  assert.deepEqual([practice.available, practice.reason, h.app.healthParts.get('practice')().available], [false, 'low', false]);
  assert.equal((await h.burn(g(41))).body.burnTx, burnTx, 'a burn that was made is still answered');
  h.app.lanes.circle.sender.balance.stroops = 10_000_0000000n;
  ({ practice } = (await h.call('/api/config')).body);
  assert.deepEqual([practice.available, practice.reason], [true, null]);
  assert.equal((await h.burn(g(42))).status, 200);
});

test('a limit is given back whenever nothing was burned: an empty wallet, no Base node, a busy or unreachable Horizon, a burn no node took', async () => {
  const none = (h, ip = '203.0.113.1') => assert.deepEqual([h.used('practice', ip), h.used('practice:hour', '*'), h.used('practice:day', '*', 24 * HOUR)], [0, 0, 0]);
  let h = relayer({ base: { usdc6: 500_000n } });
  let r = await h.burn(g(41));
  assert.deepEqual([r.status, r.body.code], [503, 'PracticeEmpty']);
  assert.ok(h.horizon.calls.length > 0); // after the account
  none(h);
  assert.equal((await h.burn(g(42))).body.code, 'PracticeEmpty');
  none(h);
  h = relayer();
  h.base.everywhere(() => {
    throw dropped();
  });
  r = await h.burn(g(41));
  assert.deepEqual([r.status, r.body.code], [502, 'Upstream']);
  none(h);
  // Horizon asked the relayer to slow down: nothing is read, nothing burned
  h = relayer();
  h.app.budgets.horizon.throttled(20);
  r = await h.burn(g(41));
  assert.deepEqual([r.status, r.body.code, r.body.limit, r.body.retryAfterSec], [503, 'Busy', 'upstream', 20]);
  none(h);
  assert.equal(h.base.calls.length, 0);
  // Horizon unreachable
  h = relayer();
  h.horizon.failTimes(20);
  r = await h.burn(g(41));
  assert.deepEqual([r.status, r.body.code], [502, 'Upstream']);
  none(h);
  // a burn no node took within the minute: its nonce is unused, so nothing was burned
  h = relayer();
  h.base.everywhere(({ method }) => (method === 'eth_sendRawTransaction' ? new Response('', { status: 429 }) : undefined));
  r = await h.burn(g(41));
  assert.deepEqual([r.status, r.body.code], [502, 'Upstream']);
  none(h);
  // one that may be out is answered, and counts
  h = relayer();
  let sent = false;
  h.base.everywhere(({ method }) => {
    if (method === 'eth_sendRawTransaction') sent = true;
    if (sent && method !== 'eth_chainId') throw dropped();
    return undefined;
  });
  r = await h.burn(g(41));
  assert.equal(r.status, 200);
  assert.equal(h.used('practice', '203.0.113.1'), 1);
});

test('SIGTERM: a new practice transfer is told to come back, a status is still answered', async () => {
  const h = relayer();
  const { body } = await h.burn(g(41));
  await h.app.practice.idle();
  await h.app.drain();
  const r = await h.burn(g(42));
  assert.deepEqual([r.status, r.body.code, r.body.limit], [503, 'Busy', 'restarting']);
  assert.equal((await h.call(`/api/practice/${body.burnTx}`)).body.status, 'attesting');
});

// ---------------------------------------------------------------- GET /api/practice/0x...

test('GET /api/practice/0x...: from burning to complete, with Circle\'s message and attestation as hex without 0x', async () => {
  const h = relayer();
  h.auto = false;
  const { burnTx } = (await h.burn(g(41))).body;
  const status = async (ip) => (await h.call(`/api/practice/${burnTx}`, undefined, { ip })).body;
  assert.deepEqual(await status(), { status: 'burning', burnTx });
  h.auto = true;
  await h.app.practice.idle();
  assert.deepEqual(await status(), { status: 'attesting', burnTx });
  const message = burnMessage({ recipient: g(41), sender: WALLET, forwarderHex: FWD_HEX });
  h.iris.attest(burnTx, message, `0x${ATT}`);
  h.clock.t += 2_000;
  assert.deepEqual(await status(), { status: 'complete', burnTx, message: hex(message), attestation: ATT });
  assert.equal((await h.call(`/api/practice/${burnTx.toUpperCase().replace('0X', '0x')}`)).body.status, 'complete');
  // many tabs polling: no more requests to Circle, no read limit in the way
  const asked = h.iris.calls.length;
  for (let i = 0; i < 100; i++) assert.equal((await status(`198.51.100.${i % 5}`)).status, 'complete');
  assert.equal(h.iris.calls.length, asked);
  assert.equal(h.used('read', '198.51.100.1'), 0);
  for (const bad of ['0x12', burnTx.slice(2), `${burnTx}00`, 'x']) {
    const r = await h.call(`/api/practice/${bad}`);
    assert.deepEqual([r.status, r.body.code], [400, 'BadHash'], bad);
  }
  assert.equal((await h.call(`/api/practice/${burnTx}`, {}, { method: 'POST' })).status, 405);
});

test('GET of a hash this process does not know: looked up at Circle on the visitor\'s share; 404 for somebody else\'s', async () => {
  const h = relayer({ budgets: { iris: { perHour: 40, ownReserve: 0, groupDivisor: 10, pace: false } } });
  const hash = (n) => `0x${n.toString(16).padStart(64, '0')}`;
  const get = (n, ip) => h.call(`/api/practice/${hash(n)}`, undefined, { ip });
  const message = burnMessage({ recipient: g(41), sender: WALLET, forwarderHex: FWD_HEX });
  h.iris.attest(hash(1), message, `0x${ATT}`);
  assert.deepEqual((await get(1)).body, { status: 'complete', burnTx: hash(1), message: hex(message), attestation: ATT });
  h.iris.attest(hash(2), burnMessage({ recipient: g(41), sender: `0x${'11'.repeat(20)}`, forwarderHex: FWD_HEX }));
  assert.deepEqual([(await get(2)).status, (await get(2)).body.code], [404, 'NotFound']);
  assert.equal((await get(3)).body.status, 'attesting');
  assert.equal((await get(4)).body.status, 'attesting');
  // four requests an hour a network here: the fifth hash waits, what is remembered does not, and others go on
  const over = await get(5);
  assert.deepEqual([over.status, over.body.code, over.body.limit, over.body.upstream], [503, 'Busy', 'upstream', 'iris']);
  assert.equal((await get(1)).body.status, 'complete');
  assert.equal((await get(5, '198.51.100.1')).body.status, 'attesting');
});

// ---------------------------------------------------------------- config and /healthz

test('/api/config practice: from memory, with why it is unavailable; the limits are in the text', async () => {
  const h = relayer({ base: { usdc6: 1_000_000n } });
  const first = (await h.call('/api/config')).body;
  assert.deepEqual(first.practice, { amount6: '1000000', sourceDomain: 6, wallet: WALLET, available: false, reason: 'unread', coversNetworkFee: true, perHour: 2, perDay: 4 });
  assert.match(first.limits.text, /Real Circle transfers from this demo's wallet: 2 an hour and 4 a day per visitor, 4 an hour and 8 a day per IPv6 \/48, 10 an hour and 40 a day for everyone together, counted only for transfers made$/);
  assert.equal(first.upstream.iris.perHour, 3_600);
  await h.app.practice.idle();
  assert.deepEqual([(await h.call('/api/config')).body.practice.available, h.base.count('eth_getBalance')], [true, 1]);
  await h.burn(g(41));
  await h.app.practice.idle();
  const after = (await h.call('/api/config')).body.practice;
  assert.deepEqual([after.available, after.reason], [false, 'empty']);
  assert.deepEqual(h.app.healthParts.get('practice')(), { available: false, usdc6: '0', ethWei: String(h.base.st.ethWei), burnsLastHour: 1, burnsToday: 1, unminedSec: null, lastError: null });
});

test('the process: the key from the environment, gone once read and in no log, answer or error; the operator\'s /healthz only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'practice-start-'));
  const deploymentsFile = join(dir, 'deployments.json');
  writeFileSync(deploymentsFile, JSON.stringify(DEPLOYMENTS));
  const env = (more) => ({ PORT: '0', HOST: '127.0.0.1', XLM_USD: '0.12', RPC_URL: 'http://127.0.0.1:9', HORIZON_URL: 'http://127.0.0.1:9', AUTO_TOPUP: '0', DEPLOYMENTS_FILE: deploymentsFile, RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret(), ...more });
  const shown = (s) => /6d6d6d/i.test(s);
  try {
    const base = fakeBase({ wallet: WALLET, urls: ['http://127.0.0.1:9/key-in-the-path'] });
    const fetchImpl = async (u, i) => {
      if (base.handles(u)) return base.fetchImpl(u, i);
      throw dropped();
    };
    const file = join(dir, 'practice.secret');
    writeFileSync(file, `${SECRET}\n`, { mode: 0o600 });
    for (const more of [{ PRACTICE_EVM_SECRET: SECRET }, { PRACTICE_EVM_SECRET_FILE: file }]) {
      const e = env({ ...more, TRUST_PROXY: '1', PRACTICE_EVM_RPC: 'http://127.0.0.1:9/key-in-the-path' });
      const lines = [];
      const r = await startRelayer({ env: e, log: (m) => lines.push(m), overrides: { fetchImpl } });
      try {
        assert.equal(Object.hasOwn(e, 'PRACTICE_EVM_SECRET'), false);
        await r.app.practice.idle();
        const visitor = { headers: { 'x-forwarded-for': '203.0.113.5' } };
        const config = await (await fetch(`${r.url}api/config`, visitor)).text();
        assert.deepEqual([JSON.parse(config).practice.wallet, JSON.parse(config).practice.available], [WALLET, true]);
        const operator = await (await fetch(`${r.url}healthz`)).text();
        assert.deepEqual(JSON.parse(operator).practice, { available: true, usdc6: '100000000', ethWei: '100000000000000000', burnsLastHour: 0, burnsToday: 0, unminedSec: null, lastError: null });
        const public_ = await (await fetch(`${r.url}healthz`, visitor)).text();
        assert.equal(JSON.parse(public_).practice, undefined);
        assert.ok(lines.some((l) => l === `practice transfers: on, from ${WALLET} on Base Sepolia`));
        for (const s of [config, operator, public_, ...lines]) assert.ok(!shown(s) && !s.includes('key-in-the-path'), s);
      } finally {
        await r.close();
      }
    }
    // malformed, or given twice: the start stops, the message does not hold it, nothing is left behind
    for (const more of [{ PRACTICE_EVM_SECRET: SECRET.slice(0, 50) }, { PRACTICE_EVM_SECRET: SECRET, PRACTICE_EVM_SECRET_FILE: 'x' }, { PRACTICE_EVM_SECRET_FILE: SECRET }]) {
      const e = env(more);
      await assert.rejects(startRelayer({ env: e, log: () => {} }), (err) => /PRACTICE_EVM_SECRET/.test(err.message) && !shown(`${err.message}${err.stack}`));
      for (const name of ['PRACTICE_EVM_SECRET', 'RELAYER_SECRET', 'REHEARSAL_RELAYER_SECRET']) assert.equal(Object.hasOwn(e, name), false, name);
    }
    // absent: as before
    const off = await startRelayer({ env: env({ PRACTICE_EVM_SECRET: '' }), log: () => {}, overrides: { fetchImpl } });
    assert.equal(off.app.practice, null);
    await off.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- landing one: the demo pays its network fee

const covered = (t) => [t.breakdown.networkFeeCovered, BigInt(t.fee7) === BigInt(t.breakdown.advanceValue7) + BigInt(t.breakdown.margin7)];

test('landing a practice transfer: the network fee is quoted and shown but not charged, and the page signs it', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const done = await h.transfer(kp.publicKey());
  assert.equal(done.status, 'complete');
  const r = await h.land(kp, done);
  assert.ok(r.out.landed.hash);
  const t = r.preps[0].terms;
  assert.deepEqual(covered(t), [true, true]);
  // the real quote, as without it: the floor of 150,000 stroops at 0.12 is 0.0018
  assert.deepEqual([t.breakdown.networkFeeStroops, t.breakdown.networkFee7, t.fee7, t.arrival7, t.net7], ['150000', '18000', '2420000', '9998700', '7578700']);
  assert.equal(t.breakdown.networkFeeParts.basis, 'floor');
  assert.equal(r.reviews.length, 1);
  assert.deepEqual([r.reviews[0].networkFeeCovered, r.reviews[0].fee7, r.reviews[0].networkFee7, r.reviews[0].net7], [true, 2_420_000n, 18_000n, 7_578_700n]);
  // it is a landing like any other in the relayer's cost history
  const next = await h.app.costs.quoteInputs(CIRCLE.contract, 6);
  assert.ok(next.recentCost > 0n);
  // somebody else's transfer of the same amount pays its network fee
  const other = hex(burnMessage({ recipient: g(52), sender: `0x${'11'.repeat(20)}`, forwarderHex: FWD_HEX, nonce: '5d'.repeat(32) }));
  const { terms } = (await h.call('/api/land/prepare', { instance: 'circle', messageHex: other, attestationHex: ATT })).body;
  assert.equal(terms.breakdown.networkFeeCovered, undefined);
  assert.equal(BigInt(terms.fee7), BigInt(terms.breakdown.advanceValue7) + BigInt(terms.breakdown.networkFee7) + BigInt(terms.breakdown.margin7));
  assert.ok(BigInt(terms.breakdown.networkFee7) > 0n);
  // nor is the same sender's burn on another chain covered
  const elsewhere = hex(burnMessage({ recipient: g(53), sender: WALLET, forwarderHex: FWD_HEX, sourceDomain: 0, nonce: '5e'.repeat(32) }));
  const far = await h.call('/api/land/prepare', { instance: 'circle', messageHex: elsewhere, attestationHex: ATT }, { ip: '198.51.100.3' });
  assert.equal(far.body.terms.breakdown.networkFeeCovered, undefined);
});

test('with rent at 117 XLM a landing, 1 USDC from the practice wallet lands; anybody else\'s is too small and says what is needed', async () => {
  const RENT = 1_170_000_000;
  const h = relayer({ history: [RENT, RENT, RENT, RENT], rpcOpts: { recordFee: 4_000_000_000, enforceFee: RENT } });
  await h.app.costs.refresh();
  const kp = kpOf(51);
  const r = await h.land(kp, await h.transfer(kp.publicKey()));
  assert.ok(r.out.landed.hash);
  const t = r.preps[0].terms;
  assert.deepEqual([...covered(t), t.fee7], [true, true, '2420000']);
  assert.equal(t.breakdown.networkFeeStroops, String((BigInt(RENT) * 125n) / 100n)); // about 146 XLM quoted, about 117 paid
  assert.ok(BigInt(t.breakdown.networkFee7) > 170_000_000n);
  const other = hex(burnMessage({ recipient: g(52), sender: `0x${'11'.repeat(20)}`, forwarderHex: FWD_HEX, nonce: '5d'.repeat(32) }));
  const no = await h.call('/api/land/prepare', { instance: 'circle', messageHex: other, attestationHex: ATT });
  assert.deepEqual([no.status, no.body.code], [422, 'ArrivalTooSmall']);
  assert.ok(BigInt(no.body.neededArrival7) > 170_000_000n);
});

test('ArrivalTooSmall of a covered transfer leaves the network fee out too, in the fee and in what is needed', async () => {
  const h = relayer({ priceSource: makePriceSource({ xlmUsd: '0.7' }) }); // 1.6 XLM is then 1.12 USDC
  const kp = kpOf(51);
  const { message, attestation } = await h.transfer(kp.publicKey());
  const no = await h.call('/api/land/prepare', { instance: 'circle', messageHex: message, attestationHex: attestation });
  assert.deepEqual([no.status, no.body.code], [422, 'ArrivalTooSmall']);
  assert.deepEqual([...covered(no.body.terms), no.body.terms.fee7, no.body.neededArrival7], [true, true, '11700000', '11700010']);
  assert.match(no.body.error, /costs 1\.1700000 USDC; it is not landed\. At current prices at least 1\.1700010 USDC must arrive/);
});

test('a re-quote keeps the flag: the network asks more, the fee does not move, nobody is asked to approve a "higher" one', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const done = await h.transfer(kp.publicKey());
  // rent rises between the tab's measurement and the relayer's
  const r = await h.land(kp, done, { during: (round) => (round === 0 ? (h.rpcServer.st.enforceFee = 200_000) : null) });
  assert.ok(r.out.landed.hash);
  assert.equal(r.out.requotes, 1);
  assert.deepEqual(r.preps.map((p) => [...covered(p.terms), p.terms.fee7]), [[true, true, '2420000'], [true, true, '2420000']]);
  assert.ok(BigInt(r.preps[1].terms.breakdown.networkFeeStroops) > BigInt(r.preps[0].terms.breakdown.networkFeeStroops));
  assert.deepEqual(r.asked, []);
  assert.equal(r.reviews.length, 1); // nor to look at the receipt again: it is the same
  assert.equal(r.notices.length, 1);
  assert.match(r.notices[0].text, /^Network costs rose: the network fee is now 0\.0250323 XLM \(was 0\.015 XLM\), which the relayer pays; the fee stays 0\.242 USDC\.$/);
});

test('a re-quote on the tab\'s own lower measurement keeps the flag, and says the fee stays', async () => {
  const h = relayer({ history: [646_355, 646_355, 646_355] });
  await h.app.costs.refresh();
  const kp = kpOf(51);
  const r = await h.land(kp, await h.transfer(kp.publicKey()));
  assert.ok(r.out.landed.hash);
  assert.equal(r.out.down, 1);
  assert.deepEqual(r.preps.map((p) => [...covered(p.terms), p.terms.fee7]), [[true, true, '2420000'], [true, true, '2420000']]);
  assert.ok(BigInt(r.preps[1].terms.breakdown.networkFeeStroops) < BigInt(r.preps[0].terms.breakdown.networkFeeStroops));
  assert.deepEqual([r.asked.length, r.reviews.length], [0, 1]);
  assert.deepEqual(r.notices.map((d) => d.text), ['The network costs less right now; the fee stays 0.242 USDC.']);
});

test('a relayer that lies about who pays is refused in the tab, both ways', async () => {
  const kp = kpOf(51);
  const more = (terms, by) => {
    terms.fee7 = String(BigInt(terms.fee7) + by);
    terms.net7 = String(BigInt(terms.net7) - by);
  };
  // says it pays, and charges the network fee all the same
  let h = relayer();
  let done = await h.transfer(kp.publicKey());
  await assert.rejects(h.land(kp, done, { tamper: (p, x) => (x.terms && more(x.terms, BigInt(x.terms.breakdown.networkFee7)), x) }), (e) => ['ReceiptMismatch', 'FeeNotPublished'].includes(e.code) && e.released === 0);
  // charges nothing for the network and does not say that it pays
  h = relayer();
  done = await h.transfer(kp.publicKey());
  await assert.rejects(h.land(kp, done, { tamper: (p, x) => (x.terms && delete x.terms.breakdown.networkFeeCovered, x) }), (e) => ['ReceiptMismatch', 'FeeNotPublished'].includes(e.code) && e.released === 0);
  assert.equal(h.rpcServer.calls.send.length, 0);
});
