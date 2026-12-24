// The relayer's HTTP handlers against a fake RPC and a fake Horizon. No network:
// the app listens on an ephemeral loopback port and every upstream call is faked.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Address, Keypair, Networks, StrKey, TransactionBuilder, buildAuthorizationEntryPreimage, buildWithDelegatesEntry, hash, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { DESTINATION_CALLER_OFF, EXPIRATION_OFF, MINT_RECIPIENT_OFF, ZERO32_HEX, buildMessage, hex, parseMessage } from '../../../packages/sdk/src/message.mjs';
import { ENFORCE_FEE_TESTNET, RECORD_FEE_TESTNET, fakeHorizon, fakePublicRpc, fakeRpc, horizonAccount, horizonTxRecord, landingEffects, landingRecord } from './fakes.mjs';
import { LAND_PATHS, circleMessageFor, fmt7, landFlow, neededArrival7, refusalNote, rehearsalAmount6, rehearsalMessageFor, relayerApi } from '../../../packages/sdk/src/page.mjs';
import { signRecipientEntries } from '../../../packages/sdk/src/land.mjs';
import { WalletRefusal, assertConfigPinned } from '../../../packages/sdk/src/wallet.mjs';
import { MAX_DOWN_REQUOTES, MAX_REQUOTES, MAX_TOTAL_REQUOTES } from '../../../packages/sdk/src/quote.mjs';
import { PINNED as REAL_PINNED } from '../../web/deployment.mjs';
import {
  ROOT,
  COST_REFRESH_MS,
  COST_WINDOW_MS,
  MIN_DOMAIN_LANDINGS,
  NETWORK_FEE_FLOOR,
  FEE_BPS,
  FEE_MIN7,
  HORIZON_MAINNET,
  MAINNET_USDC_ISSUER,
  NETWORK_FEE_STROOPS,
  ORDER_BOOK_PATH,
  PRICE_TIMEOUT_MS,
  REHEARSAL_AMOUNT6,
  REHEARSAL_MAX_AMOUNT6,
  REHEARSAL_MIN_AMOUNT6,
  ISSUED_TTL_MS,
  RateLimiter,
  XLM_USD_FALLBACK,
  clientIpFrom,
  createRelayer,
  describeAccount,
  format7,
  makeCostHistory,
  makePriceSource,
  midpointPrice7,
  parseAmount7,
  parseRehearsalAmount6,
  proxyHopsFrom,
  startRelayer,
  quoteLanding,
  recentCostPoint,
  staticTable,
  summarizeEffects,
  withReadRetries,
  MAX_SESSIONS,
  MAX_SESSIONS_PER_CLIENT,
  MAX_SESSIONS_PER_GROUP,
  MAX_WAITING_PER_GROUP,
  TRANSIENT_WORDS,
  clientKeyOf,
  groupOf,
  isTransient,
} from '../server.mjs';

const PASS = Networks.TESTNET;
/** Test relayer keys: the Circle-bound instance's account and the rehearsal instance's own. */
const relayerKp = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(7));
const rehearsalKp = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(8));
const RELAYER = relayerKp.publicKey();
const RELAYER_R = rehearsalKp.publicKey();
const REAL = JSON.parse(readFileSync(join(ROOT, 'deployments/testnet.json'), 'utf8'));
/** Same contracts, test relayer keys (one account per instance, as deployments/testnet.json has); the present flow alone (offers.test.mjs has the other). */
const DEPLOYMENTS = { ...REAL, relayer: RELAYER, landing: { ...REAL.landing, relayer: RELAYER }, mock_rehearsal: { ...REAL.mock_rehearsal, relayer: RELAYER_R }, sign_first: undefined };
/** The page's pinned deployment with the test relayer keys (what a page published with DEPLOYMENTS would pin). */
const PINNED = Object.freeze({
  ...REAL_PINNED,
  relayer: RELAYER,
  instances: Object.freeze({ circle: Object.freeze({ ...REAL_PINNED.instances.circle, relayer: RELAYER }), rehearsal: Object.freeze({ ...REAL_PINNED.instances.rehearsal, relayer: RELAYER_R }) }),
});
/** The relayer account of an instance in these tests. */
const relayerOf = (instance) => (instance === 'circle' ? RELAYER : RELAYER_R);
const REHEARSAL = DEPLOYMENTS.mock_rehearsal;
const CIRCLE = DEPLOYMENTS.landing;
/** Circle's testnet CctpForwarder as 32 bytes, from the deployment (not a constant). */
const FWD_HEX = hex(StrKey.decodeContract(CIRCLE.forwarder));
/**
 * The fake RPC's quote with no landing history, shaped like testnet: the recording simulation's
 * estimate ceil(909,249 x 1.2) + 100 inclusion + 223 for 1 KB of disk-read padding = 1,091,422 is
 * far above the testnet floor, and there is no recent cost: the landing is quoted at 150,000 stroops.
 * The ceiling is what a page with no history accepts (floor x 2).
 */
const QUOTED = 150_000n;
const QUOTED_PARTS = {
  minResourceFee: String(RECORD_FEE_TESTNET),
  bufferPercent: '120',
  bufferedResourceFee: '1091099',
  inclusionFee: '100',
  diskReadPadBytes: '1024',
  diskReadPadFee: '223',
  simulationEstimate: '1091422',
  floor: '150000',
  recentCost: '0',
  recentSource: null,
  recentPercent: '125',
  fromRecent: '0',
  recordingDivisor: '8',
  fromRecording: '136428',
  ceiling: '300000',
  basis: 'floor',
};
/** The relayer's real rehearsal landings of 2026-12-19/20 (Horizon max_fee), newest first. */
const REAL_REHEARSAL = [136_039, 134_526, 134_526, 133_121, 133_021, 132_619, 132_619];

/** A message routed like Circle's: mintRecipient = forwarder, destinationCaller and expirationBlock as given. */
function circleMessage({ recipient, amount6 = 25_000_000n, caller = FWD_HEX, mint = FWD_HEX, expiration = 0n, nonce = newNonce(), sourceDomain = 6 }) {
  const msg = buildMessage({ nonce, recipient, amount6, sourceDomain });
  msg.set(Buffer.from(caller, 'hex'), DESTINATION_CALLER_OFF);
  msg.set(Buffer.from(mint, 'hex'), MINT_RECIPIENT_OFF);
  let e = BigInt(expiration);
  for (let i = EXPIRATION_OFF + 31; i >= EXPIRATION_OFF; i--) {
    msg[i] = Number(e & 0xffn);
    e >>= 8n;
  }
  return msg;
}
const sha256hex = (b) => createHash('sha256').update(b).digest('hex');
const i128 = (v) => nativeToScVal(BigInt(v), { type: 'i128' });
const addr = (a) => new Address(a).toScVal();
const newNonce = (() => {
  let n = 0;
  return () => (++n).toString(16).padStart(64, '0');
})();

// ---------------------------------------------------------------- harness

/** The XLM price every harness uses unless a test passes its own source: 0.12 USD. */
const TEST_PRICE = '0.1200000';

/** The mainnet XLM/USDC order book as Horizon returned it on 2026-12-19 (best bid and ask). */
const BOOK = Object.freeze({
  bids: [{ price_r: { n: 131421880, d: 1109922303 }, price: '0.1184064', amount: '22.6376605' }],
  asks: [{ price_r: { n: 228282637, d: 1924995480 }, price: '0.1185887', amount: '42203.8351908' }],
  base: { asset_type: 'native' },
  counter: { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: MAINNET_USDC_ISSUER },
});

/** Upstream budgets no test here reaches (budget.test.mjs and upstream.test.mjs test them). */
const LIFTED_BUDGETS = Object.freeze(Object.fromEntries(['horizon', 'rpc', 'mainnet'].map((k) => [k, { perHour: 1e9, ownReserve: 0, groupDivisor: 1, pace: false }])));

/** A stand-in for mainnet Horizon's order book endpoint. Records every request; no network. */
function fakeMainnet(book = BOOK) {
  const calls = [];
  let failNext = 0;
  let status = 200;
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body });
    if (failNext > 0) {
      failNext--;
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
    }
    return new Response(JSON.stringify(book), { status, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetchImpl, failTimes: (n) => (failNext = n), answer: (s) => (status = s) };
}

/**
 * A relayer on a fake RPC and a fake Horizon. `history` seeds the relayer's earlier landings on
 * Horizon ({ rehearsal: [max_fee, ...newest first], circle: [...] }; a [max_fee, sourceDomain] pair
 * for a landing from another source chain than Base Sepolia, 6), made just now on the harness clock;
 * each landing the fake RPC accepts is added to Horizon's transaction list too, as testnet would.
 */
function start({ rpcOpts, limits, clock, price, history = {}, ...relayerOpts } = {}) {
  // Horizon's latest ledger follows the fake network's (the page reads it when its RPC is down)
  const horizon = fakeHorizon({ latestLedger: () => rpcServer.st.latestLedger });
  const now = clock ?? (() => Date.now());
  const isoNow = () => new Date(now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  let ledger = 4000;
  for (const [name, fees] of Object.entries(history)) {
    const contract = name === 'circle' ? CIRCLE.contract : REHEARSAL.contract;
    for (const f of [...fees].reverse()) {
      const [fee, sourceDomain] = Array.isArray(f) ? f : [f, 6];
      horizon.addTx(landingRecord({ relayer: relayerOf(name), contract, maxFee: BigInt(fee), ledger: ++ledger, sourceDomain, createdAt: isoNow() }));
    }
  }
  const rpcServer = fakeRpc({
    deployments: DEPLOYMENTS,
    ...rpcOpts,
    onLanded: (hash, landing, tx, at) => {
      horizon.addTx(horizonTxRecord(tx, { ledger: at, createdAt: isoNow() }));
      rpcOpts?.onLanded?.(hash, landing, tx, at);
    },
  });
  const logs = [];
  const app = createRelayer({
    deployments: DEPLOYMENTS,
    relayerKeypair: relayerKp,
    rehearsalRelayerKeypair: rehearsalKp,
    rpcServer,
    fetchImpl: horizon.fetchImpl,
    sleep: async () => {},
    pollIntervalMs: 0,
    now,
    limits,
    log: (m) => logs.push(m),
    priceSource: price ?? makePriceSource({ xlmUsd: TEST_PRICE }),
    // these tests send many requests from one address; the request guard, the upstream budgets, the account
    // cache and the pacing of prepares have tests of their own
    requestRatePerClient: [1e9, 1e9],
    requestRatePerGroup: [1e9, 1e9],
    inProgressPerClient: 1e9,
    inProgressPerGroup: 1e9,
    budgets: LIFTED_BUDGETS,
    accountCacheMs: 0,
    preparesInProgressPerGroup: 1e9,
    ...relayerOpts,
  });
  const server = http.createServer(app.handler);
  const ready = new Promise((r) => server.listen(0, '127.0.0.1', r));
  const bodies = [];
  const base = () => `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method, body, headers = {}, raw } = {}) => {
    await ready;
    const init = { method: method ?? (body === undefined && raw === undefined ? 'GET' : 'POST'), headers: { ...headers } };
    if (raw !== undefined) init.body = raw;
    else if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers['content-type'] ??= 'application/json';
    }
    const res = await fetch(base() + path, init);
    const text = await res.text();
    bodies.push(text);
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, headers: res.headers, json, text };
  };
  const port = () => server.address().port;
  return { app, rpcServer, horizon, logs, bodies, call, port, close: () => new Promise((r) => server.close(r)), ready };
}

/**
 * What the page does, with the page's own flow (page.mjs landFlow, the code app.js runs): ask for a
 * rehearsal message (or take the pasted one), then landFlow against this relayer over HTTP: the config
 * check, prepare, sign (signForLanding: the pinned deployment, the tab's own parse, and its own enforcing
 * simulation of the signed landing on the network's public RPC, which caps the network fee it accepts),
 * a quote above that measurement re-quoted lower (POST /api/land/requote), submit, and on a 409 Requote
 * the released entry measured again and the visitor asked (`ask`, yes by default) only within that cap.
 * `rpc` is the tab's public RPC (fakePublicRpc over the same fake network; `rpc.down()` makes it
 * unreachable, so the tab falls back to its Horizon, `pageFetch`). `flow` passes more options to landFlow.
 * Every relayer call the page made is in `calls` ({ path, body, status, json, text, headers }); a
 * relayer refusal at submit comes back as `sub` (with `err`), a refusal by the tab is thrown.
 */
async function browserLanding(h, kp, { instance = 'rehearsal', message, requotes = 0, down = MAX_DOWN_REQUOTES, pageFetch = h.horizon.fetchImpl, rpc = fakePublicRpc(h.rpcServer), ask = async () => true, amount, flow = {}, headers = {}, onSubmitting = null } = {}) {
  const raw = message ?? (await h.call('/api/rehearsal/message', { body: { recipient: kp.publicKey(), ...(amount ? { amount } : {}) }, headers })).json;
  const m =
    instance === 'rehearsal'
      ? rehearsalMessageFor(raw, kp.publicKey(), { amount6: rehearsalAmount6(amount) })
      : circleMessageFor({ messageHex: raw.messageHex, attestationHex: raw.attestationHex, recipient: kp.publicKey(), pinned: PINNED });
  await h.ready;
  const config = (await h.call('/api/config', { headers })).json;
  const calls = [];
  const recording = async (url, init = {}) => {
    const res = await fetch(url, { ...init, headers: { ...init.headers, ...headers } }); // `headers`: e.g. X-Forwarded-For, another visitor
    const text = await res.clone().text();
    h.bodies.push(text);
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    calls.push({ path: new URL(url).pathname, body: init.body ? JSON.parse(init.body) : undefined, status: res.status, json, text, headers: res.headers });
    return res;
  };
  const released = []; // { prep, feeCheck, price } for each signature that left the tab
  const shown = []; // the one-line notices the page shows for a lower re-quote (ui.lowered)
  const asked = [];
  let out;
  let err = null;
  try {
    out = await landFlow({
      m,
      config,
      kp,
      pinned: PINNED,
      api: relayerApi({ base: `http://127.0.0.1:${h.port()}`, fetchImpl: recording }),
      fetchImpl: pageFetch,
      rpcFetch: rpc.fetchImpl,
      priceCheck: async () => ({ checked: false, market7: null, note: 'XLM price not checked (test).' }),
      maxRequotes: requotes,
      maxDown: down,
      confirm: async (d, e) => {
        asked.push(d);
        return ask(d, e);
      },
      ui: {
        signed: (p, signed, price) => {
          assert.equal(signed.expect.relayer, relayerOf(instance));
          released.push({ prep: p, feeCheck: signed.feeCheck, price });
        },
        submitting: (p, round) => onSubmitting?.(p, round),
        lowered: (d, fresh) => shown.push({ action: d.action, text: d.text, session: fresh.session }),
      },
      ...flow,
    });
  } catch (e) {
    err = e;
  }
  const prep = calls.find((c) => c.path === '/api/land/prepare');
  const submits = calls.filter((c) => c.path === '/api/land/submit');
  const rounds = submits.map((sub, i) => ({ prep: released[i].prep, feeCheck: released[i].feeCheck, price: released[i].price, remeasured: out?.rounds?.filter((r) => r.feeCheck)[i]?.remeasured ?? null, sub }));
  const lowered = calls.filter((c) => c.path === '/api/land/requote').map((c) => ({ measuredResourceFee: BigInt(c.body.measuredResourceFee), res: c }));
  for (const [i, r] of (out?.rounds ?? []).filter((x) => x.lowered).entries()) lowered[i].text = r.lowered.text;
  const result = { message: raw, prep, sub: submits.at(-1), feeCheck: rounds[0]?.feeCheck, rounds, asked, lowered, shown, calls, signatures: out?.rounds.length ?? null, stopped: out?.stopped === true, rpc, out, err };
  if (err) {
    // the relayer refused (an HTTP answer at prepare or submit): returned; a refusal in the tab: thrown
    if (err.status === undefined || (calls.at(-1)?.path !== '/api/land/submit' && calls.at(-1)?.path !== '/api/land/prepare')) throw err;
  }
  return result;
}

const harnesses = [];
const harness = (opts) => {
  const h = start(opts);
  harnesses.push(h);
  return h;
};
after(async () => {
  // the relayer secret never appears in any response body or log line
  const secret = relayerKp.secret();
  for (const h of harnesses) {
    for (const b of h.bodies) assert.ok(!b.includes(secret), 'a response carried the relayer secret');
    for (const l of h.logs) assert.ok(!String(l).includes(secret), 'a log line carried the relayer secret');
    await h.close();
  }
});

// ---------------------------------------------------------------- pure helpers

test('fee policy: XLM advance + network fee at the price, plus a flat 0.05; refused above the arrival', () => {
  assert.equal(FEE_MIN7, 500_000n);
  assert.equal(FEE_BPS, 0n); // no share of the arrival
  assert.equal(NETWORK_FEE_STROOPS, 200_000n); // the legacy estimate scripts/real-run.mjs still uses
  const price = { xlmUsd: TEST_PRICE, source: 'env', fetchedAt: null, label: 'x' };
  // priced here on a network fee of 200,000 stroops; a landing is priced on its own quote
  const at = (arrival7, xlmAdvance7 = 16_000_000n) => quoteLanding({ arrival7, xlmAdvance7, price, networkFeeStroops: 200_000n });
  // a new account at 0.12: 1.6 XLM = 0.192, 0.02 XLM network fee = 0.0024, service fee 0.05 -> 0.2444
  let r = at(10_000_000n);
  assert.deepEqual([r.q.ok, r.q.fee7, r.q.keep7], [true, 2_444_000n, 7_556_000n]);
  assert.deepEqual(
    [r.breakdown.advanceValue7, r.breakdown.networkFee7, r.breakdown.margin7, r.breakdown.networkFeeStroops, r.breakdown.xlmAdvance7, r.breakdown.keep7],
    [1_920_000n, 24_000n, 500_000n, 200_000n, 16_000_000n, 7_556_000n],
  );
  assert.equal(r.breakdown.price.xlmUsd, TEST_PRICE);
  assert.equal(at(1_000_000_000n).q.fee7, 2_444_000n); // 100 costs the same as 1: 0.1944 + 0.05
  // no advance (an account with spare XLM, only the trustline missing): network fee + service fee
  assert.equal(at(250_000_000n, 0n).q.fee7, 524_000n);
  // too small: refused with the shortfall, never capped
  r = at(2_000_000n);
  assert.deepEqual([r.q.ok, r.q.reason, r.breakdown.shortfall7, r.breakdown.keep7, r.breakdown.coversCost], [false, 'ArrivalTooSmall', 444_000n, 0n, true]);
  // the quoted network fee and its parts travel in the breakdown
  r = quoteLanding({ arrival7: 10_000_000n, xlmAdvance7: 16_000_000n, price, networkFeeStroops: 149_999n, networkFeeParts: { minResourceFee: 124_730n } });
  assert.deepEqual([r.q.fee7, r.breakdown.networkFeeStroops, r.breakdown.networkFee7, r.breakdown.networkFeeParts.minResourceFee], [2_438_000n, 149_999n, 18_000n, 124_730n]);
});

test('midpointPrice7: the real mainnet book, rounded up to 7 decimals; bad books refused', () => {
  // (131421880/1109922303 + 228282637/1924995480) / 2 = 0.118497519763... -> 0.1184976
  assert.equal(midpointPrice7(BOOK), 1_184_976n);
  const side = (n, d) => [{ price_r: { n, d } }];
  const book = (bids, asks, extra = {}) => ({ ...BOOK, bids, asks, ...extra });
  assert.equal(midpointPrice7(book(side(12, 100), side(12, 100))), 1_200_000n); // exact: no rounding
  assert.equal(midpointPrice7(book(side(1, 3), side(1, 3))), 3_333_334n); // 0.33333333... -> up
  assert.throws(() => midpointPrice7(book([], side(12, 100))), /no bid/);
  assert.throws(() => midpointPrice7(book(side(12, 100), [])), /no ask/);
  assert.throws(() => midpointPrice7(book(side(13, 100), side(12, 100))), /crossed/);
  assert.equal(midpointPrice7(book(side(100, 1000), side(105, 1000))), 1_025_000n); // spread 4.9%: fine
  assert.throws(() => midpointPrice7(book(side(100, 1000), side(106, 1000))), /too wide/); // 5.8%
  assert.throws(() => midpointPrice7(book(side(0, 1), side(12, 100))), /no bid/);
  assert.throws(() => midpointPrice7(book(side(12, 100), side(12, 100), { counter: { ...BOOK.counter, asset_issuer: RELAYER } })), /Circle USDC/);
  assert.throws(() => midpointPrice7(book(side(12, 100), side(12, 100), { base: { asset_type: 'credit_alphanum4' } })), /Circle USDC/);
  assert.throws(() => midpointPrice7({ type: 'https://stellar.org/horizon-errors/not_found' }), /Circle USDC/);
});

test('price source: XLM_USD wins and never fetches; a bad XLM_USD stops the start', async () => {
  const net = fakeMainnet();
  const p = makePriceSource({ xlmUsd: '0.15', fetchImpl: net.fetchImpl });
  assert.deepEqual({ ...(await p.get()) }, { xlmUsd: '0.1500000', source: 'env', fetchedAt: null, label: 'set by the relayer operator (XLM_USD)' });
  assert.equal(net.calls.length, 0);
  for (const bad of ['abc', '-1', '0', '0.123456789', '1e-1']) assert.throws(() => makePriceSource({ xlmUsd: bad, fetchImpl: net.fetchImpl }), RangeError, bad);
  // unset or empty: the market
  assert.equal((await makePriceSource({ xlmUsd: '', fetchImpl: net.fetchImpl }).get()).source, 'horizon-mainnet');
});

test('price source: one read-only GET of the mainnet order book, cached 5 minutes, shared by concurrent callers', async () => {
  let t = 1_766_000_000_000;
  const net = fakeMainnet();
  const p = makePriceSource({ fetchImpl: net.fetchImpl, now: () => t, sleep: async () => {} });
  const [a, b, c] = await Promise.all([p.get(), p.get(), p.get()]);
  assert.equal(net.calls.length, 1);
  assert.deepEqual(net.calls[0], { url: `${HORIZON_MAINNET}${ORDER_BOOK_PATH}`, method: 'GET', body: undefined });
  assert.equal(net.calls[0].url, `https://horizon.stellar.org/order_book?selling_asset_type=native&buying_asset_type=credit_alphanum4&buying_asset_code=USDC&buying_asset_issuer=${MAINNET_USDC_ISSUER}&limit=1`);
  assert.ok(a === b && b === c);
  assert.deepEqual([a.xlmUsd, a.source, a.fetchedAt], ['0.1184976', 'horizon-mainnet', new Date(t).toISOString()]);
  assert.match(a.label, /mainnet order book/);
  t += 5 * 60_000 - 1;
  await p.get();
  assert.equal(net.calls.length, 1); // still cached
  t += 1;
  const fresh = await p.get();
  assert.equal(net.calls.length, 2); // five minutes on: read again
  assert.equal(fresh.fetchedAt, new Date(t).toISOString());
});

test('price source: a failed read falls back to the labelled fixed price, then tries again after a minute', async () => {
  let t = 1_766_000_000_000;
  const logs = [];
  const net = fakeMainnet();
  // each read may take 20 s (the mainnet link took 8-10 s at times), and one retry follows a failure
  assert.equal(PRICE_TIMEOUT_MS, 20_000);
  const timeouts = [];
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => (timeouts.push(ms), timeout.call(AbortSignal, ms));
  let p;
  try {
    p = makePriceSource({ fetchImpl: net.fetchImpl, now: () => t, sleep: async () => {}, log: (m) => logs.push(m) });
    await makePriceSource({ fetchImpl: net.fetchImpl, sleep: async () => {} }).get();
  } finally {
    AbortSignal.timeout = timeout;
  }
  assert.deepEqual(timeouts, [20_000]);
  net.calls.length = 0;
  net.failTimes(1); // one dropped connection, then an answer: the one retry covers it
  assert.equal((await p.get()).source, 'horizon-mainnet');
  assert.equal(net.calls.length, 2);
  t += 5 * 60_000;
  net.failTimes(2); // both attempts fail
  const fb = await p.get();
  assert.deepEqual([fb.xlmUsd, fb.source, fb.fetchedAt], [XLM_USD_FALLBACK, 'fallback', null]);
  assert.match(fb.label, /not a market price/);
  assert.equal(net.calls.length, 4);
  assert.ok(logs.some((l) => /unreadable.*fallback/.test(l)));
  t += 59_999;
  assert.equal((await p.get()).source, 'fallback'); // no new read within the minute
  assert.equal(net.calls.length, 4);
  t += 1;
  assert.equal((await p.get()).source, 'horizon-mainnet');
  // an error status, a crossed book and a non-JSON answer are failures too
  for (const make of [
    () => {
      const n = fakeMainnet();
      n.answer(503);
      return n;
    },
    () => fakeMainnet({ ...BOOK, bids: BOOK.asks, asks: BOOK.bids }),
    () => ({ fetchImpl: async () => new Response('<html>', { status: 200 }) }),
  ]) {
    const n = make();
    assert.equal((await makePriceSource({ fetchImpl: n.fetchImpl, sleep: async () => {} }).get()).source, 'fallback');
  }
  assert.ok(Number(XLM_USD_FALLBACK) > 0.1184976); // the fallback errs toward a larger fee
});

test('amounts: Horizon strings <-> 7-decimal integers', () => {
  assert.equal(parseAmount7('9856.4150168'), 98_564_150_168n);
  assert.equal(parseAmount7('1.6'), 16_000_000n);
  assert.equal(parseAmount7('0'), 0n);
  assert.throws(() => parseAmount7('1.12345678'));
  assert.throws(() => parseAmount7('-1'));
  assert.equal(format7(16_000_000n), '1.6000000');
  assert.equal(format7(-5n), '-0.0000005');
});

test('describeAccount: 404, bare account, trustline per instance', () => {
  const inst = {
    rehearsal: { name: 'rehearsal', asset: REHEARSAL.test_token_asset },
    circle: { name: 'circle', asset: CIRCLE.usdc_asset },
  };
  const g = Keypair.random().publicKey();
  const none = describeAccount(g, null, inst);
  assert.equal(none.exists, false);
  assert.equal(none.horizonStatus, 404);
  assert.deepEqual(none.trustlines, { TESTUSD: null, USDC: null });
  assert.deepEqual(none.instances.rehearsal, { asset: REHEARSAL.test_token_asset, hasTrustline: false, landingNeeded: true, quoteAdvance: 16_000_000n });
  const bare = describeAccount(g, horizonAccount(g, { xlm: '1.0000000' }), inst);
  assert.equal(bare.instances.circle.quoteAdvance, 6_000_000n); // the bare-1-XLM case from quote.test
  const withTest = describeAccount(g, horizonAccount(g, { xlm: '1.6000000', lines: [[REHEARSAL.test_token_asset, '0.9500000']] }), inst);
  assert.equal(withTest.instances.rehearsal.landingNeeded, false);
  assert.equal(withTest.instances.rehearsal.quoteAdvance, 0n);
  assert.equal(withTest.instances.circle.landingNeeded, true);
  assert.deepEqual(withTest.trustlines.TESTUSD, { balance: '0.9500000', authorized: true });
});

test('summarizeEffects reads the four steps out of a real landing\'s effects', () => {
  // the effects Horizon returned for rehearsal landing 0b73ca3b... (2026-12-19), trimmed
  const recipient = 'GBYY7DNHED5J5TSOU6AXEYZKZX2OBJZ5Y2DEU2X4EKRYNYGIUPTSWLHZ';
  const relayer = REAL.relayer;
  const [code, issuer] = REHEARSAL.test_token_asset.split(':');
  const t = { asset_type: 'credit_alphanum12', asset_code: code, asset_issuer: issuer };
  const records = [
    { account: relayer, type: 'account_debited', asset_type: 'native', amount: '1.6000000' },
    { account: recipient, type: 'account_credited', asset_type: 'native', amount: '1.6000000' },
    { account: relayer, type: 'contract_credited', ...t, contract: REHEARSAL.mock_forwarder, amount: '1.0000000' },
    { account: relayer, type: 'contract_debited', ...t, contract: REHEARSAL.mock_forwarder, amount: '1.0000000' },
    { account: recipient, type: 'account_credited', ...t, amount: '1.0000000' },
    { account: recipient, type: 'account_debited', ...t, amount: '0.2000000' },
    { account: relayer, type: 'account_credited', ...t, amount: '0.2000000' },
    { account: recipient, type: 'trustline_created', ...t, limit: '922337203685.4775807' },
    { account: recipient, type: 'account_created', starting_balance: '1.6000000' },
    { account: recipient, type: 'signer_created', weight: 1 },
  ];
  const s = summarizeEffects(records, { recipient, relayer, asset: REHEARSAL.test_token_asset });
  assert.deepEqual(s.steps.map((x) => [x.key, x.done, x.amount ?? null]), [
    ['account', true, '1.6000000'],
    ['trustline', true, null],
    ['credited', true, '1.0000000'],
    ['fee', true, '0.2000000'],
  ]);
  assert.equal(s.steps[0].title, 'Account created');
  assert.equal(s.effects.length, 10);
  // the same transaction read for another token shows nothing of that token
  const other = summarizeEffects(records, { recipient, relayer, asset: CIRCLE.usdc_asset });
  assert.deepEqual(other.steps.map((x) => x.done), [true, false, false, false]);
});

test('RateLimiter: sliding window per bucket and key', () => {
  let t = 0;
  const l = new RateLimiter(() => t);
  for (let i = 0; i < 3; i++) l.take('land', 'a', [3, 1000]);
  assert.throws(() => l.take('land', 'a', [3, 1000]), (e) => e.status === 429 && e.extra.retryAfterSec === 1);
  l.take('land', 'b', [3, 1000]); // another caller
  t = 1001;
  l.take('land', 'a', [3, 1000]);
  l.prune(1000);
  assert.equal(l.hits.size, 1);
});

test('withReadRetries: retries dropped reads, never retries sends or real errors', async () => {
  let reads = 0;
  let sends = 0;
  let missing = 0;
  const base = {
    async getLatestLedger() {
      if (++reads < 3) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      return { sequence: 42 };
    },
    async getAccount() {
      missing++;
      throw new Error('Account not found: G...');
    },
    async sendTransaction() {
      sends++;
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    },
    serverURL: 'x',
  };
  const s = withReadRetries(base, { sleep: async () => {} });
  assert.deepEqual(await s.getLatestLedger(), { sequence: 42 });
  assert.equal(reads, 3);
  await assert.rejects(s.sendTransaction(), /hang up/);
  assert.equal(sends, 1);
  await assert.rejects(s.getAccount(), /not found/);
  assert.equal(missing, 1);
  assert.equal(s.serverURL, 'x');
  // the relayer's own account (mustExist): a lagging RPC node's "not found" is read again, others are answers
  let lag = 2;
  const lagging = {
    async getAccount(g) {
      if (g === RELAYER && lag-- > 0) throw new Error(`Account not found: ${g}`);
      if (g !== RELAYER) throw new Error(`Account not found: ${g}`);
      return { id: g };
    },
  };
  const logs = [];
  const r = withReadRetries(lagging, { sleep: async () => {}, mustExist: [RELAYER], log: (m) => logs.push(m) });
  assert.deepEqual(await r.getAccount(RELAYER), { id: RELAYER });
  assert.equal(logs.length, 2);
  const other = Keypair.random().publicKey();
  await assert.rejects(r.getAccount(other), /not found/);
  assert.equal(logs.length, 2);
  lag = 99;
  await assert.rejects(r.getAccount(RELAYER), /not found/); // at most `retries` times
  assert.equal(logs.length, 6);
  // an account ID that happens to spell a transport word ("SSL", "TLS") is still an answer, read once
  for (const g of ['GDLEEYXVG3ZZSY6XFCLWLRKI4TTQCG6PPWFSSLIYBV6LOMB5CPAVQ7TE', 'GAB7NU3TX6LP4XHDTJTLS7X4KOKJGJ4UMBM6HKC3WKN53WS5VKHZTBPZ']) {
    await assert.rejects(r.getAccount(g), /not found/);
    assert.equal(logs.length, 6);
  }
  // while the transport's own words still are dropped reads
  for (const m of ['Client network socket disconnected before secure TLS connection was established', 'timeout of 30000ms exceeded', 'This operation was aborted', 'SSL routines:ssl3_read_bytes']) {
    let n = 0;
    const t = withReadRetries({ getNetwork: async () => (n++ ? { ok: true } : Promise.reject(new Error(m))) }, { sleep: async () => {} });
    assert.deepEqual(await t.getNetwork(), { ok: true }, m);
  }
});

// ---------------------------------------------------------------- endpoints

test('GET /api/config: relayer, both instances, network; nothing secret', async () => {
  const h = harness();
  const r = await h.call('/api/config');
  assert.equal(r.status, 200);
  assert.equal(r.json.network, 'testnet');
  assert.equal(r.json.networkPassphrase, PASS);
  assert.equal(r.json.relayer, RELAYER);
  assert.equal(r.json.instances.circle.contract, CIRCLE.contract);
  assert.equal(r.json.instances.circle.forwarderHex, FWD_HEX);
  assert.equal(FWD_HEX, '3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e');
  assert.equal(r.json.instances.circle.token, CIRCLE.usdc_sac);
  assert.equal(r.json.instances.rehearsal.contract, REHEARSAL.contract);
  assert.equal(r.json.instances.rehearsal.token, REHEARSAL.test_token_sac);
  assert.match(r.json.instances.rehearsal.label, /Not Circle/);
  assert.deepEqual(r.json.feePolicy.min7, '500000');
  assert.equal(r.json.feePolicy.bps, '0');
  assert.equal(r.json.feePolicy.networkFeeFloorStroops, '150000'); // the testnet floor
  assert.deepEqual(
    [r.json.feePolicy.recentLandings, r.json.feePolicy.recentCostPercent, r.json.feePolicy.pageCapPercent, r.json.feePolicy.pageMeasurePercent, r.json.feePolicy.maxRequotes],
    [10, '125', '150', '150', 2],
  );
  assert.equal(r.json.feePolicy.recordingDivisor, '8');
  assert.match(r.json.feePolicy.text, /plus a flat 0\.05; refused, never capped/);
  assert.deepEqual(r.json.rehearsal, { defaultAmount6: '100000000', minAmount6: '100000', maxAmount6: '1000000000' });
  assert.equal(r.json.feePolicy.publishedNetworkFeeStroops, undefined); // the fixed 200,000 quote is gone
  assert.equal(r.json.feePolicy.networkFeeStroops, undefined);
  assert.match(r.json.feePolicy.networkFee, /^quoted per landing: max\(floor, an eighth of the estimate, 1\.25 x the upper median of the fees declared by the relayer's last 10 landings/);
  // what the page checks before it signs anything: the config names the pinned deployment
  assert.doesNotThrow(() => assertConfigPinned(r.json, PINNED));
  assert.deepEqual(r.json.price, { xlmUsd: TEST_PRICE, source: 'env', fetchedAt: null, label: 'set by the relayer operator (XLM_USD)' });
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal((await h.call('/api/config', { method: 'POST', body: {} })).status, 405);
  assert.equal((await h.call('/api/nope')).status, 404);
});

test('createRelayer refuses a key that is not the deployed relayer and a forwarder that is not a contract id; the forwarder id comes from the deployment', async () => {
  const base = { rpcServer: fakeRpc({ deployments: DEPLOYMENTS }), fetchImpl: async () => {}, rehearsalRelayerKeypair: rehearsalKp };
  assert.throws(() => createRelayer({ ...base, deployments: DEPLOYMENTS, relayerKeypair: Keypair.random() }), /the relayer key for the circle instance does not match deployments landing\.relayer/);
  // each instance needs the key of its own relayer account
  assert.throws(() => createRelayer({ ...base, deployments: DEPLOYMENTS, relayerKeypair: relayerKp, rehearsalRelayerKeypair: null }), /the relayer key for the rehearsal instance does not match deployments mock_rehearsal\.relayer/);
  assert.throws(() => createRelayer({ ...base, deployments: { ...DEPLOYMENTS, mock_rehearsal: { ...REHEARSAL, relayer: 'GNOPE' } }, relayerKeypair: relayerKp }), /mock_rehearsal\.relayer is not a G\.\.\. account address/);
  // a deployment that names one relayer for both (no per-instance relayer) runs both on that one key and account
  const one = { ...REAL, relayer: RELAYER, landing: { ...REAL.landing, relayer: undefined }, mock_rehearsal: { ...REAL.mock_rehearsal, relayer: undefined } };
  const shared = createRelayer({ ...base, deployments: one, relayerKeypair: relayerKp, rehearsalRelayerKeypair: null, priceSource: makePriceSource({ xlmUsd: TEST_PRICE }) });
  assert.deepEqual([shared.config.instances.circle.relayer, shared.config.instances.rehearsal.relayer], [RELAYER, RELAYER]);
  assert.equal(shared.lanes.circle.sender, shared.lanes.rehearsal.sender); // one sequence number
  const own = createRelayer({ ...base, deployments: DEPLOYMENTS, relayerKeypair: relayerKp, priceSource: makePriceSource({ xlmUsd: TEST_PRICE }) });
  assert.notEqual(own.lanes.circle.sender, own.lanes.rehearsal.sender);
  assert.deepEqual([own.config.relayer, own.config.instances.circle.relayer, own.config.instances.rehearsal.relayer], [RELAYER, RELAYER, RELAYER_R]);
  assert.throws(() => createRelayer({ ...base, deployments: { ...DEPLOYMENTS, network: 'public' }, relayerKeypair: relayerKp }), /testnet only/);
  for (const forwarder of [undefined, RELAYER, `${CIRCLE.forwarder.slice(0, -1)}A`]) {
    const bad = { ...DEPLOYMENTS, landing: { ...CIRCLE, forwarder } };
    assert.throws(() => createRelayer({ ...base, deployments: bad, relayerKeypair: relayerKp }), /landing\.forwarder is not a C\.\.\. contract id/, String(forwarder));
  }
  // an instance bound to another forwarder routes against that forwarder's id
  const other = { ...DEPLOYMENTS, landing: { ...CIRCLE, forwarder: REHEARSAL.mock_forwarder } };
  const app = createRelayer({ ...base, deployments: other, relayerKeypair: relayerKp, priceSource: makePriceSource({ xlmUsd: TEST_PRICE }) });
  assert.equal(app.config.instances.circle.forwarderHex, hex(StrKey.decodeContract(REHEARSAL.mock_forwarder)));
  assert.throws(() => assertConfigPinned(app.config, PINNED), /circle\.forwarder/); // and the page would refuse it
});

test('GET /api/account/:G: Horizon 404, existing account, bad address, flaky Horizon', async () => {
  const h = harness();
  const g = Keypair.random().publicKey();
  let r = await h.call(`/api/account/${g}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.exists, false);
  assert.equal(r.json.horizonStatus, 404);
  assert.equal(r.json.xlm, null);
  assert.equal(r.json.instances.rehearsal.landingNeeded, true);
  assert.equal(r.json.instances.rehearsal.quoteAdvance, '16000000');
  assert.equal(r.json.instances.circle.quoteAdvance, '16000000');

  h.horizon.accounts.set(g, horizonAccount(g, { lines: [[REHEARSAL.test_token_asset, '0.9500000']] }));
  r = await h.call(`/api/account/${g}`);
  assert.equal(r.json.exists, true);
  assert.equal(r.json.xlm, '1.6000000');
  assert.deepEqual(r.json.trustlines.TESTUSD, { balance: '0.9500000', authorized: true });
  assert.equal(r.json.trustlines.USDC, null);
  assert.equal(r.json.instances.rehearsal.landingNeeded, false);
  assert.equal(r.json.instances.circle.landingNeeded, true);

  assert.equal((await h.call('/api/account/GABC')).status, 400);
  assert.equal((await h.call(`/api/account/${g.slice(0, -1)}${g.endsWith('A') ? 'B' : 'A'}`)).status, 400); // a bad checksum

  h.horizon.failTimes(2); // two dropped connections, then an answer
  r = await h.call(`/api/account/${g}`);
  assert.equal(r.status, 200);
  h.horizon.failTimes(10);
  r = await h.call(`/api/account/${g}`);
  assert.equal(r.status, 502);
  assert.equal(r.json.code, 'Upstream');
  h.horizon.failTimes(0);
});

test('POST /api/rehearsal/message: a CCTP V2-shaped message to that G, attestation sha256(message), labelled rehearsal', async () => {
  const h = harness();
  const kp = Keypair.random();
  const r = await h.call('/api/rehearsal/message', { body: { recipient: kp.publicKey() } });
  assert.equal(r.status, 200);
  assert.equal(r.json.rehearsal, true);
  assert.equal(r.json.instance, 'rehearsal');
  assert.match(r.json.label, /Not Circle/);
  const p = parseMessage(r.json.messageHex);
  assert.equal(p.recipient, kp.publicKey());
  assert.equal(p.nonce, r.json.nonce);
  assert.equal(p.destinationDomain, 27);
  assert.equal(p.arrival7, 1_000_000_000n); // 100 TESTUSD unless the visitor chooses
  assert.equal(REHEARSAL_AMOUNT6, 100_000_000n);
  assert.equal(r.json.attestationHex, sha256hex(Buffer.from(r.json.messageHex, 'hex')));
  const again = await h.call('/api/rehearsal/message', { body: { recipient: kp.publicKey() } });
  assert.notEqual(again.json.nonce, r.json.nonce);
  // the visitor's amount, as a decimal string, within 0.10 .. 1,000
  for (const [amount, arrival7] of [['12.5', 125_000_000n], ['0.1', 1_000_000n], ['1000', 10_000_000_000n], [' 7 ', 70_000_000n], ['', 1_000_000_000n]]) {
    const c = await h.call('/api/rehearsal/message', { body: { recipient: kp.publicKey(), amount } });
    assert.equal(c.status, 200, amount);
    assert.equal(parseMessage(c.json.messageHex).arrival7, arrival7, amount);
  }
  for (const amount of ['0.09', '1000.000001', '-1', '1e3', '1.2345678', 'five', 5, '0x10']) {
    const c = await h.call('/api/rehearsal/message', { body: { recipient: kp.publicKey(), amount } });
    assert.deepEqual([c.status, c.json.code], [400, 'BadAmount'], String(amount));
  }
  assert.deepEqual([parseRehearsalAmount6(undefined), REHEARSAL_MIN_AMOUNT6, REHEARSAL_MAX_AMOUNT6], [100_000_000n, 100_000n, 1_000_000_000n]);
  assert.equal((await h.call('/api/rehearsal/message', { body: { recipient: 'GBAD' } })).status, 400);
  assert.equal((await h.call('/api/rehearsal/message', { body: { recipient: REHEARSAL.contract } })).status, 400);
});

test('rehearsal landing end to end: prepare -> sign like the browser -> submit -> effects', async () => {
  const h = harness();
  const kp = Keypair.random();
  const { message, prep, sub, rpc, feeCheck } = await browserLanding(h, kp);
  assert.equal(prep.status, 200);
  const p = prep.json;
  assert.equal(p.instance, 'rehearsal');
  assert.equal(p.contract, REHEARSAL.contract);
  assert.equal(p.recipient, kp.publicKey());
  assert.equal(p.bind, message.nonce);
  // 1.6 XLM at 0.12 = 0.192, quoted network fee 0.015 XLM (the floor: no landings yet) = 0.0018, and the flat 0.05
  assert.equal(p.terms.fee7, '2438000');
  assert.equal(p.terms.xlmAdvance, '16000000');
  assert.equal(p.terms.net7, '997562000');
  assert.equal(p.exposed, false); // rehearsal: no Circle routing
  assert.equal(p.terms.accountExists, false);
  assert.deepEqual(p.terms.breakdown, {
    price: { xlmUsd: TEST_PRICE, source: 'env', fetchedAt: null, label: 'set by the relayer operator (XLM_USD)' },
    xlmAdvance7: '16000000',
    advanceValue7: '1920000',
    networkFeeStroops: String(QUOTED),
    networkFeeParts: QUOTED_PARTS,
    networkFee7: '18000',
    margin7: '500000',
    marginBps: '0',
    minFee7: '500000',
    coversCost: true,
    keep7: '997562000',
    shortfall7: '0',
  });
  assert.equal(p.expect.usdc, REHEARSAL.test_token_sac);
  assert.equal(p.validUntilLedger - p.latestLedger, 180); // VALID_FOR_LEDGERS: room to wait for the send queue
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(p.entryXdr, 'base64');
  assert.equal(entry.credentials.address.signature.type, 'scvVoid');
  assert.ok(!('prep' in p) && JSON.stringify(p).length < 6000); // the session itself stays server-side

  assert.equal(sub.status, 200, sub.text);
  const r = sub.json;
  assert.match(r.hash, /^[0-9a-f]{64}$/);
  assert.equal(r.explorer, `https://stellar.expert/explorer/testnet/tx/${r.hash}`);
  assert.deepEqual(r.landed, { account_created: true, fee: '2438000', minted: '1000000000', recipient: kp.publicKey(), xlm: '16000000' });
  assert.equal(r.instance, 'rehearsal');

  // the quote simulation, the recording with the final fee, then the enforcing one; one transaction sent:
  // the relayer's, on the rehearsal contract, its declared disk reads padded by 1 KB
  assert.deepEqual(h.rpcServer.calls.simulate, ['record', 'record', 'enforce']);
  // and before the signature left the tab, the tab's own enforcing simulation of the same landing on the public RPC
  assert.deepEqual(rpc.calls.map((c) => [c.method, c.mode]), [['getHealth', null], ['simulateTransaction', 'enforce']]);
  assert.deepEqual([feeCheck.source, feeCheck.measured, feeCheck.cap], ['public-rpc', BigInt(ENFORCE_FEE_TESTNET + 323), 203_167n]);
  assert.equal(TransactionBuilder.fromXDR(rpc.calls[1].tx, PASS).operations[0].auth.at(-1).toXDR('base64'), h.rpcServer.calls.send[0].operations[0].auth.at(-1).toXDR('base64')); // the same signed entry
  assert.equal(h.rpcServer.calls.send.length, 1);
  const tx = h.rpcServer.calls.send[0];
  assert.equal(tx.source, RELAYER_R); // the rehearsal instance's own relayer account
  assert.equal(tx.fee, String(ENFORCE_FEE_TESTNET + 223 + 100)); // 135,552: the signed landing, within the quote of 150,000
  assert.equal(tx.toEnvelope().value.tx.ext.sorobanData.resources.diskReadBytes, 412 + 1024);
  assert.equal(Address.fromScAddress(tx.operations[0].func.invokeContract.contractAddress).toString(), REHEARSAL.contract);
  const sig = tx.signatures[0].signature;
  assert.ok(rehearsalKp.verify(tx.hash(), sig.toBytes?.() ?? sig));

  // the session is single use
  const replay = await h.call('/api/land/submit', { body: { session: p.session, signedEntryXdr: p.entryXdr } });
  assert.equal(replay.status, 410);

  // effects, once Horizon has them
  let fx = await h.call(`/api/tx/${r.hash}`);
  assert.equal(fx.status, 404);
  h.horizon.effects.set(
    r.hash,
    landingEffects({ recipient: kp.publicKey(), relayer: RELAYER_R, asset: REHEARSAL.test_token_asset, xlm: 16_000_000n, minted: 1_000_000_000n, fee: 2_438_000n }),
  );
  fx = await h.call(`/api/tx/${r.hash}`); // recipient and instance remembered from the submission
  assert.equal(fx.status, 200);
  assert.deepEqual(fx.json.steps.map((s) => s.done), [true, true, true, true]);
  assert.equal(fx.json.steps[3].amount, '0.2438000');
  assert.equal((await h.call('/api/tx/xyz')).status, 400);
  assert.equal((await h.call(`/api/tx/${'0'.repeat(64)}`)).status, 400); // unknown hash and no recipient given
});

test('prepare refusals: instance, hex, routing, attestation, domain, nothing to land', async () => {
  const h = harness();
  const kp = Keypair.random();
  const me = kp.publicKey();
  const prepare = (body) => h.call('/api/land/prepare', { body });
  const rehearsal = (opts = {}) => {
    const msg = buildMessage({ nonce: newNonce(), recipient: me, ...opts });
    return { messageHex: hex(msg), attestationHex: sha256hex(msg) };
  };
  let r = await prepare({ instance: 'mainnet', ...rehearsal() });
  assert.deepEqual([r.status, r.json.code], [400, 'BadInstance']);
  r = await prepare({ instance: 'rehearsal', messageHex: 'zz', attestationHex: '00' });
  assert.deepEqual([r.status, r.json.code], [400, 'BadHex']);
  r = await prepare({ instance: 'rehearsal', messageHex: 'ab'.repeat(5000), attestationHex: '00' });
  assert.deepEqual([r.status, r.json.code], [400, 'TooLarge']);
  r = await prepare({ instance: 'rehearsal', ...rehearsal(), attestationHex: '00'.repeat(32) });
  assert.deepEqual([r.status, r.json.code], [400, 'BadAttestation']);
  // a C forward recipient is never quoted; the landing contract itself is named, with what that means
  const toContract = buildMessage({ nonce: newNonce(), recipient: REHEARSAL.contract });
  r = await prepare({ instance: 'rehearsal', messageHex: hex(toContract), attestationHex: sha256hex(toContract) });
  assert.deepEqual([r.status, r.json.code], [400, 'ContractRecipient']);
  assert.match(r.json.error, new RegExp(`${REHEARSAL.contract} is the landing contract, not a deposit address.*unrecoverable`));
  const toCircleLanding = circleMessage({ recipient: CIRCLE.contract });
  r = await prepare({ instance: 'circle', messageHex: hex(toCircleLanding), attestationHex: 'aa'.repeat(65) });
  assert.deepEqual([r.status, r.json.code], [400, 'ContractRecipient']);
  assert.match(r.json.error, new RegExp(`${CIRCLE.contract} is the landing contract`));
  // messages the contract itself would refuse, refused by the SDK parser with the contract's name
  const badHook = buildMessage({ nonce: newNonce(), recipient: me, hookVersion: 1 });
  r = await prepare({ instance: 'rehearsal', messageHex: hex(badHook), attestationHex: sha256hex(badHook) });
  assert.deepEqual([r.status, r.json.code], [400, 'BadHookVersion']);
  const zero = buildMessage({ nonce: newNonce(), recipient: me, amount6: 0n });
  r = await prepare({ instance: 'rehearsal', messageHex: hex(zero), attestationHex: sha256hex(zero) });
  assert.deepEqual([r.status, r.json.code], [400, 'NothingArrives']);
  const wrongDomain = buildMessage({ nonce: newNonce(), recipient: me });
  new DataView(wrongDomain.buffer).setUint32(8, 5);
  r = await prepare({ instance: 'rehearsal', messageHex: hex(wrongDomain), attestationHex: sha256hex(wrongDomain) });
  assert.deepEqual([r.status, r.json.code], [400, 'WrongDomain']);
  // Circle-bound: a message not routed through Circle's forwarder is refused
  r = await prepare({ instance: 'circle', ...rehearsal() });
  assert.deepEqual([r.status, r.json.code], [400, 'NotForwarded']);
  for (const [caller, mint] of [['22'.repeat(32), FWD_HEX], [FWD_HEX, ZERO32_HEX], [ZERO32_HEX, ZERO32_HEX]]) {
    r = await prepare({ instance: 'circle', messageHex: hex(circleMessage({ recipient: me, caller, mint })), attestationHex: 'aa'.repeat(65) });
    assert.deepEqual([r.status, r.json.code], [400, 'NotForwarded'], `${caller.slice(0, 4)} ${mint.slice(0, 4)}`);
  }
  // the rehearsal instance lands only what this relayer issued, in the rehearsal layout (464 bytes)
  r = await prepare({ instance: 'rehearsal', ...rehearsal() });
  assert.deepEqual([r.status, r.json.code], [400, 'NotIssued']);
  const fat = Buffer.concat([buildMessage({ nonce: newNonce(), recipient: me }), Buffer.alloc(100, 7)]);
  r = await prepare({ instance: 'rehearsal', messageHex: hex(fat), attestationHex: sha256hex(fat) });
  assert.deepEqual([r.status, r.json.code], [400, 'NotCanonical']);
  assert.match(r.json.error, /564 bytes/);
  // a Circle message forwarded to a G account is 464 bytes: longer ones are refused before any simulation
  const fatCircle = Buffer.concat([circleMessage({ recipient: me }), Buffer.alloc(36, 7)]);
  r = await prepare({ instance: 'circle', messageHex: hex(fatCircle), attestationHex: 'aa'.repeat(65) });
  assert.deepEqual([r.status, r.json.code], [400, 'MessageLength']);
  // already has the trustline: nothing for a relayer to do
  h.horizon.accounts.set(me, horizonAccount(me, { lines: [[REHEARSAL.test_token_asset, '0.0000000']] }));
  const mine = (await h.call('/api/rehearsal/message', { body: { recipient: me } })).json;
  r = await prepare({ instance: 'rehearsal', messageHex: mine.messageHex, attestationHex: mine.attestationHex });
  assert.deepEqual([r.status, r.json.code], [409, 'NotNeeded']);
  assert.equal(h.rpcServer.calls.simulate.length, 0); // none of these reached the RPC
  assert.equal(h.rpcServer.calls.send.length, 0);
});

test('Circle-bound instance: a forwarder-routed message prepares against Circle USDC (simulation only)', async () => {
  const h = harness();
  const kp = Keypair.random();
  const msg = circleMessage({ recipient: kp.publicKey() });
  const r = await h.call('/api/land/prepare', { body: { instance: 'circle', messageHex: hex(msg), attestationHex: 'aa'.repeat(65) } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.contract, CIRCLE.contract);
  assert.equal(r.json.expect.usdc, CIRCLE.usdc_sac);
  assert.equal(r.json.terms.fee7, '2438000'); // 0.192 + 0.0018 at 0.12, plus the flat 0.05
  assert.equal(r.json.exposed, false);
  assert.equal(r.json.warning, undefined);
  assert.equal(h.rpcServer.calls.send.length, 0);
});

test('Circle-bound instance: a message with an open destinationCaller (zero) is prepared, flagged exposed', async () => {
  const h = harness();
  const kp = Keypair.random();
  const msg = circleMessage({ recipient: kp.publicKey(), caller: ZERO32_HEX });
  const { prep, sub } = await browserLanding(h, kp, { instance: 'circle', message: { messageHex: hex(msg), attestationHex: 'aa'.repeat(65) } });
  assert.equal(prep.status, 200, prep.text);
  assert.equal(prep.json.exposed, true);
  assert.equal(prep.json.warning, 'anyone can submit this message; land it now');
  assert.equal(sub.status, 200, sub.text); // and it lands like any other
  assert.equal(sub.json.landed.recipient, kp.publicKey());
});

test('prepare: a Fast message at or near its expirationBlock is refused as MessageExpired, with the re-attest call, before any simulation', async () => {
  const h = harness();
  const kp = Keypair.random();
  // the fake network is at ledger 5000 and a signature lives 180 ledgers (VALID_FOR_LEDGERS): 5180 is too close
  const nonce = newNonce();
  const r = await h.call('/api/land/prepare', { body: { instance: 'circle', messageHex: hex(circleMessage({ recipient: kp.publicKey(), expiration: 5180n, nonce })), attestationHex: 'aa'.repeat(65) } });
  assert.deepEqual([r.status, r.json.code, r.json.stage], [422, 'MessageExpired', 'check']);
  assert.deepEqual([r.json.expirationBlock, r.json.latestLedger, r.json.nonce], ['5180', 5000, nonce]);
  assert.deepEqual(r.json.reattest, { method: 'POST', path: `/v2/reattest/0x${nonce}` });
  assert.equal(h.rpcServer.calls.simulate.length, 0);
  assert.equal(h.app.sessions.size, 0);
  // still 181 ledgers to go: prepared
  const ok = await h.call('/api/land/prepare', { body: { instance: 'circle', messageHex: hex(circleMessage({ recipient: kp.publicKey(), expiration: 5181n })), attestationHex: 'aa'.repeat(65) } });
  assert.equal(ok.status, 200, ok.text);
});

test("network fee, testnet shape: quoted at 1.25 x the median of the relayer's recent landings on Horizon (the floor without any), lands at ~135,000", async () => {
  // the shape measured on testnet: record 909,249, enforce 135,229 (the fake's defaults); the relayer's
  // real rehearsal landings declared up to 136,039, their upper median is 133,121
  const h = harness({ history: { rehearsal: REAL_REHEARSAL } });
  assert.deepEqual([h.rpcServer.st.recordFee, h.rpcServer.st.enforceFee], [909_249, 135_229]);
  const kp = Keypair.random();
  const { prep, sub, feeCheck } = await browserLanding(h, kp);
  assert.equal(prep.status, 200, prep.text);
  const parts = prep.json.terms.breakdown.networkFeeParts;
  assert.equal(prep.json.terms.breakdown.networkFeeStroops, '166402'); // ceil(1.25 x 133,121), the 4th highest of 7
  assert.deepEqual([parts.basis, parts.recentCost, parts.floor, parts.ceiling, parts.simulationEstimate], ['recent', '133121', '150000', '204058', '1091422']);
  // the page's own cap, from its own enforcing simulation of the signed landing: ceil(1.5 x 135,229) + 323
  assert.deepEqual([feeCheck.cap, feeCheck.basis, feeCheck.source, feeCheck.measured], [203_167n, 'measured', 'public-rpc', 135_552n]);
  assert.equal(sub.status, 200, sub.text);
  assert.deepEqual(h.rpcServer.calls.simulate, ['record', 'record', 'enforce']);
  assert.equal(h.rpcServer.calls.send[0].fee, '135552'); // what the signed landing asks, under the quote, as the tab measured
  // the relayer read its landings from testnet Horizon, for each instance's own account only; the tab did not need them
  const reads = h.horizon.calls.filter((u) => u.includes('/transactions'));
  assert.ok(reads.length >= 1);
  for (const u of reads) assert.ok(u.startsWith(`https://horizon-testnet.stellar.org/accounts/${RELAYER_R}/transactions?order=desc&limit=100`), u);
  // with the public RPC unreachable, the tab's cap falls back to the same public landings: 1.5 x 136,039
  const down = fakePublicRpc(h.rpcServer);
  down.down();
  const fb = await browserLanding(h, Keypair.random(), { rpc: down });
  assert.deepEqual([fb.feeCheck.cap, fb.feeCheck.basis, fb.feeCheck.source, fb.feeCheck.landings], [204_058n, 'history', 'horizon-history', 8]);
  assert.match(fb.feeCheck.note, /^the public RPC could not be reached in this tab \(fetch failed\), so the network cost was not measured; quoted: /);
  assert.equal(fb.sub.status, 200, fb.sub.text);
  assert.ok(h.logs.some((l) => /^quote G.{5} on rehearsal: network fee 166402 \(recent; recent cost 133121 from 7 landings from domain 6, floor 150000, page cap 204058\)$/.test(l)), h.logs.join('\n'));
  assert.deepEqual(prep.json.networkFeeHistory, { landings: 7, highestDeclared: '136039', sourceDomain: 6, scope: 'domain', domainLandings: 7, instanceLandings: 7, windowSec: 21600, readAt: prep.json.networkFeeHistory.readAt });
  // no history at all: the floor
  const fresh = harness();
  const f = await browserLanding(fresh, Keypair.random());
  assert.deepEqual([f.prep.json.terms.breakdown.networkFeeStroops, f.prep.json.terms.breakdown.networkFeeParts.basis, f.feeCheck.basis, f.feeCheck.cap], ['150000', 'floor', 'measured', 203_167n]);
  assert.equal(f.sub.status, 200, f.sub.text);
  // a cheaper network (recording below the floor) is quoted from the simulation itself
  const cheap = harness({ rpcOpts: { recordFee: 100_000, enforceFee: 99_000 } });
  const c = await browserLanding(cheap, Keypair.random());
  assert.equal(c.prep.json.terms.breakdown.networkFeeStroops, '120323'); // ceil(100,000 x 1.2) + 100 + 223
  assert.equal(c.prep.json.terms.breakdown.networkFeeParts.basis, 'simulation');
  assert.deepEqual([c.feeCheck.cap, c.feeCheck.basis], [150_000n, 'floor']); // ceil(1.5 x 99,000) + 323 is below the floor
  assert.equal(c.sub.status, 200, c.sub.text);
});

test('network costs rose: never signed above the quote; 409 Requote with fresh terms, signed again in the tab, lands', async () => {
  // the last landing declared 140,000: quoted at 175,000 (page cap 210,000). The network now asks 190,000.
  // One landing an hour per visitor: the re-quoted submission is not a second landing.
  const h = harness({ history: { rehearsal: [140_000] }, limits: { landPerIp: [1, 3_600_000] }, trustProxy: 1 });
  h.rpcServer.st.enforceFee = 190_000 - 323;
  const kp = Keypair.random();
  const { prep, sub, rounds, asked } = await browserLanding(h, kp, { requotes: 2 });
  assert.equal(prep.json.terms.breakdown.networkFeeStroops, '175000');
  assert.equal(rounds.length, 2, JSON.stringify(rounds.map((r) => r.sub.json)));
  assert.deepEqual(asked.map((d) => [d.action, d.quoted, d.cap]), [['ask', 210_000n, 284_839n]]);
  // the first submission: refused before signing, re-quoted from what the network asked
  const rq = rounds[0].sub;
  assert.deepEqual([rq.status, rq.json.code, rq.json.stage], [409, 'Requote', 'sign']);
  assert.deepEqual(rq.json.requote, { attempt: 1, max: 2, asked: '190000', askedResourceFee: '189677', was: { networkFeeStroops: '175000', fee7: prep.json.terms.fee7 } });
  assert.match(rq.json.error, /^network costs rose: the network asks 190000 stroops for this landing, above the quoted 175000; the network fee is now 210000 stroops \(was 175000\)/);
  assert.match(rq.json.error, /The relayer did not sign or submit a transaction\. Review the new terms before signing again\.$/);
  // the fresh terms, priced on this landing's own ask (resource fee 189,677), never on the recent cost:
  // ceil(1.25 x 189,677) + 323 = 237,420 would be above what a page checking the history accepts
  // (1.5 x 140,000 = 210,000), which still covers what the network asked: quoted at 210,000
  const nf = rq.json.terms.breakdown;
  assert.deepEqual(
    [nf.networkFeeStroops, nf.networkFeeParts.basis, nf.networkFeeParts.asked, nf.networkFeeParts.fromAsked, nf.networkFeeParts.ceiling, nf.networkFeeParts.recentCost],
    ['210000', 'ceiling', '189677', '237420', '210000', '140000'],
  );
  assert.equal(rq.json.networkFeeHistory.scope, 'this-landing');
  assert.ok(BigInt(rq.json.terms.fee7) > BigInt(prep.json.terms.fee7)); // the visitor pays for the rise, after signing for it
  assert.notEqual(rq.json.session, prep.json.session);
  // the tab's own cap, from its own measurement (ceil(1.5 x 189,677) + 323), not the relayer's word; on the
  // 409 it measured the released entry again (the same cost) and asked once, before signing again
  assert.deepEqual([rounds[0].feeCheck.cap, rounds[1].feeCheck.cap, rounds[1].feeCheck.basis], [284_839n, 284_839n, 'measured']);
  assert.deepEqual([rounds[0].remeasured.cap, rounds[0].remeasured.remeasured, rounds[1].remeasured], [284_839n, true, null]);
  assert.match(asked[0].text, /This tab measured the landing again at 0\.019 XLM, so it accepts up to 0\.0284839 XLM\.$/);
  // the second signature lands (the re-quoted submission is not a second landing for the rate limit)
  assert.equal(sub.status, 200, sub.text);
  assert.deepEqual(h.rpcServer.calls.send.map((t) => t.fee), ['190000']);
  assert.equal(sub.json.landed.fee, rq.json.terms.fee7);
  assert.deepEqual(h.rpcServer.calls.simulate, ['record', 'record', 'enforce', 'record', 'record', 'enforce']);
  // the first session is gone
  const old = await h.call('/api/land/submit', { body: { session: prep.json.session, signedEntryXdr: rounds[0].prep.entryXdr } });
  assert.equal(old.status, 410);
  // the relayer keeps what it measured: the next landing is quoted from it (1.25 x 190,000), and the
  // page, reading the new landing on Horizon, accepts up to 285,000. This visitor has landed once this hour:
  // told so at prepare, before anything is offered for signing; another visitor is quoted.
  const next = await h.call('/api/rehearsal/message', { body: { recipient: Keypair.random().publicKey() } });
  const again = await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: next.json.messageHex, attestationHex: next.json.attestationHex } });
  assert.deepEqual([again.status, again.json.code, again.json.bucket], [429, 'RateLimited', 'land']);
  assert.match(again.json.error, /^this address has had 1 landings in the last hour, the most per visitor \(an IPv4 address or an IPv6 \/64\): nothing to sign yet; try again in \d+s$/);
  const other = { 'x-forwarded-for': '198.51.100.7' };
  const p2 = await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: next.json.messageHex, attestationHex: next.json.attestationHex }, headers: other });
  assert.deepEqual([p2.json.terms.breakdown.networkFeeStroops, p2.json.terms.breakdown.networkFeeParts.basis, p2.json.terms.breakdown.networkFeeParts.ceiling], ['237500', 'recent', '285000']);
  // the 190,000 is the landing's own declared fee now (it landed at it): labelled as a landing
  assert.equal(p2.json.terms.breakdown.networkFeeParts.recentSource, 'landing');
  assert.ok(h.logs.some((l) => /the network asks 190000 stroops, above the quoted 175000; re-quote 1\/2$/.test(l)));
});

test('network costs kept rising: at most 2 re-quotes, then 503 NetworkFeeAboveQuote; nothing was ever signed or sent', async () => {
  // no landings anywhere: the relayer quotes from the floor and the page caps at floor x 2 (300,000)
  const h = harness({ rpcOpts: { enforceFee: (i) => [160_000, 210_000, 270_000][i] - 323 } });
  const { prep, sub, rounds } = await browserLanding(h, Keypair.random(), { requotes: 5 });
  assert.equal(prep.json.terms.breakdown.networkFeeStroops, '150000');
  // each re-quote on that landing's own ask: ceil(1.25 x 159,677) + 323, then ceil(1.25 x 209,677) + 323
  assert.deepEqual(rounds.map((r) => r.prep.terms.breakdown.networkFeeStroops), ['150000', '199920', '262420']);
  assert.deepEqual(rounds.slice(1).map((r) => [r.prep.terms.breakdown.networkFeeParts.basis, r.prep.terms.breakdown.networkFeeParts.asked]), [['asked', '159677'], ['asked', '209677']]);
  assert.deepEqual(rounds.map((r) => [r.sub.status, r.sub.json.code]), [[409, 'Requote'], [409, 'Requote'], [503, 'NetworkFeeAboveQuote']]);
  assert.deepEqual(rounds.map((r) => [r.feeCheck.basis, r.feeCheck.cap]), [['measured', 239_839n], ['measured', 314_839n], ['measured', 404_839n]]);
  assert.deepEqual([sub.json.asked, sub.json.quoted, sub.json.requotes, sub.json.stage], ['270000', '262420', 2, 'sign']);
  assert.match(sub.json.error, /^network costs kept rising: after 2 re-quotes the network asks 270000 stroops, above the quoted 262420\. The relayer did not sign or submit a transaction\. Try again in a few minutes$/);
  assert.equal(h.rpcServer.calls.send.length, 0);
  assert.equal(h.app.sessions.size, 0);
});

test('network costs rose more than half above the last landing: the tab measures it and is asked once; without its RPC it refuses (history cap)', async () => {
  // last landing 140,000 (history cap 210,000); the network asks 220,000 (resource fee 219,677): the relayer
  // re-quotes at ceil(1.25 x 219,677) + 323 = 274,920
  const h = harness({ history: { rehearsal: [140_000] } });
  h.rpcServer.st.enforceFee = 220_000 - 323;
  // the tab measured 220,000 itself: it accepts up to ceil(1.5 x 219,677) + 323 = 329,839, asks, signs again, lands
  const ok = await browserLanding(h, Keypair.random(), { requotes: 2 });
  assert.deepEqual(ok.asked.map((d) => [d.action, d.quoted, d.cap]), [['ask', 274_920n, 329_839n]]);
  assert.equal(ok.sub.status, 200, ok.sub.text);
  assert.deepEqual(h.rpcServer.calls.send.map((t) => t.fee), ['220000']);
  // the visitor says no: nothing is signed for the new terms
  const h2 = harness({ history: { rehearsal: [140_000] } });
  h2.rpcServer.st.enforceFee = 220_000 - 323;
  const no = await browserLanding(h2, Keypair.random(), { requotes: 2, ask: async () => false });
  assert.equal(no.stopped, true);
  assert.equal(no.rounds.length, 1);
  assert.equal(h2.rpcServer.calls.send.length, 0);
  // the public RPC unreachable: the history cap (210,000) refuses the re-quote, without asking
  const h3 = harness({ history: { rehearsal: [140_000] } });
  h3.rpcServer.st.enforceFee = 220_000 - 323;
  const rpc = fakePublicRpc(h3.rpcServer);
  rpc.down();
  let asked = 0;
  await assert.rejects(
    browserLanding(h3, Keypair.random(), { requotes: 2, rpc, ask: async () => (asked++, true) }),
    (e) => e.code === 'NetworkFeeAboveCheck' && e.quoted === 274_920n && e.cap === 210_000n && /Not asking you to sign/.test(e.message),
  );
  assert.equal(asked, 0);
  assert.equal(h3.rpcServer.calls.send.length, 0);
});

test('a network whose cost rose 30x since the last landings: quoted from this landing\'s own recording simulation, landed on the first signature', async () => {
  // the relayer's real landings declared up to 136,039; testnet past its state target now asks 30 x that
  const h = harness({ history: { rehearsal: REAL_REHEARSAL }, rpcOpts: { recordFee: 909_249 * 30, enforceFee: 135_229 * 30 }, limits: { landPerIp: [100, 3_600_000] } });
  const r = await browserLanding(h, Keypair.random(), { requotes: 0 });
  const b = r.prep.json.terms.breakdown;
  // 1.25 x the median of the history is 166,402; an eighth of (1.2 x 27,277,470 + 323) is 4,091,661: above the 4,057,193 asked,
  // and under the 6,085,628 the tab accepts on its own measurement
  assert.deepEqual([b.networkFeeStroops, b.networkFeeParts.basis, b.networkFeeParts.fromRecent, b.networkFeeParts.fromRecording], ['4091661', 'recording', '166402', '4091661']);
  assert.deepEqual([r.rounds.length, r.rounds[0].feeCheck.measured, r.rounds[0].feeCheck.cap], [1, 4_057_193n, 6_085_628n]);
  assert.deepEqual([r.sub.status, r.asked], [200, []]);
  assert.deepEqual(h.rpcServer.calls.send.map((t) => t.fee), ['4057193']);
});

test('a network whose cost rises 30x between the quote and the signature: the tab measures it, one re-quote, landed', async () => {
  // both recording simulations of the first prepare still see the old rent; everything after them the new one
  let recorded = 0;
  const h = harness({ history: { rehearsal: REAL_REHEARSAL }, rpcOpts: { recordFee: () => (++recorded <= 2 ? 909_249 : 909_249 * 30), enforceFee: 135_229 * 30 }, limits: { landPerIp: [100, 3_600_000] } });
  const r = await browserLanding(h, Keypair.random(), { requotes: 2 });
  assert.equal(r.prep.json.terms.breakdown.networkFeeStroops, '166402'); // what the history says (its median)
  // the tab measured 4,056,870 + 323 before releasing the first signature: it accepts up to 6,085,628
  assert.deepEqual([r.rounds[0].feeCheck.measured, r.rounds[0].feeCheck.cap], [4_057_193n, 6_085_628n]);
  assert.match(r.rounds[0].feeCheck.note, /^network cost measured in this tab via the public RPC: 0\.4057193 XLM; quoted: 0\.0166402 XLM/);
  // the relayer's enforcing simulation asked 4,057,193 > 166,402: re-quoted on that very ask at
  // ceil(1.25 x 4,056,870) + 323 = 5,071,411, within the tab's cap: asked once, signed again, landed at what the network asks
  assert.deepEqual(r.rounds.map((x) => [x.sub.status, x.prep.terms.breakdown.networkFeeStroops]), [[409, '166402'], [200, '5071411']]);
  assert.deepEqual([r.rounds[1].prep.terms.breakdown.networkFeeParts.basis, r.rounds[1].prep.terms.breakdown.networkFeeParts.asked], ['asked', '4056870']);
  assert.deepEqual(r.asked.map((d) => [d.quoted, d.cap]), [[5_071_411n, 6_085_628n]]);
  assert.deepEqual(h.rpcServer.calls.send.map((t) => t.fee), ['4057193']);
  // the rehearsal covers it at 0.12 USD/XLM: 0.192 + 0.0608570 + 0.05
  assert.equal(r.sub.json.landed.fee, '3028570');
  // only landings enter the history (the refused ask never does) and the recent cost is their upper
  // median: the costly landings join the seven cheap ones one by one, and until they are half of the
  // newest 10 (after the fifth) the recording simulation carries the quote; no other landing is re-quoted
  const after = [];
  for (let i = 0; i < 5; i++) {
    const x = await browserLanding(h, Keypair.random(), { requotes: 2 });
    after.push([x.prep.json.terms.breakdown.networkFeeStroops, x.rounds.length, x.sub.status]);
  }
  assert.deepEqual(after, [...Array(4).fill(['4091661', 1, 200]), ['5071492', 1, 200]]);
});

test('a far signature expiry (rent on the nonce until then) is refused at submit, before any enforcing simulation, and never moves the recent cost', async () => {
  const h = harness({ history: { rehearsal: [140_000] } });
  const prepOne = async (kp) => {
    const raw = (await h.call('/api/rehearsal/message', { body: { recipient: kp.publicKey() } })).json;
    const prep = await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: raw.messageHex, attestationHex: raw.attestationHex } });
    assert.equal(prep.status, 200, prep.text);
    const p = prep.json;
    return { p, expect: { ...p.expect, fee: BigInt(p.expect.fee), xlm: BigInt(p.expect.xlm) } };
  };
  const before = await h.app.costs.quoteInputs(REHEARSAL.contract);
  assert.deepEqual([before.recentCost, before.recentSource], [140_000n, 'landing']);
  // signed with the right terms but an expiry past the session's validUntilLedger (one ledger; a month)
  for (const extra of [1, 535_680]) {
    const kp = Keypair.random();
    const { p, expect } = await prepOne(kp);
    const until = p.validUntilLedger + extra;
    const [entry] = await signRecipientEntries([p.entryXdr], kp, until, PASS, expect);
    const sub = await h.call('/api/land/submit', { body: { session: p.session, signedEntryXdr: entry.toXDR('base64') } });
    assert.deepEqual([sub.status, sub.json.code, sub.json.stage], [400, 'ExpiryTooLong', 'sign'], sub.text);
    assert.deepEqual([sub.json.signatureExpirationLedger, sub.json.validUntilLedger], [until, p.validUntilLedger]);
    assert.match(sub.json.error, new RegExp(`expires at ledger ${until}, after the ${p.validUntilLedger} this landing was prepared for`));
  }
  assert.deepEqual(h.rpcServer.calls.simulate, ['record', 'record', 'record', 'record']); // no enforcing simulation, nothing asked
  assert.equal(h.rpcServer.calls.send.length, 0);
  const after = await h.app.costs.quoteInputs(REHEARSAL.contract);
  assert.deepEqual([after.recentCost, after.recentSource], [140_000n, 'landing']);
  // the next quote is the same 175,000, from the landing
  const { p: next } = await prepOne(Keypair.random());
  assert.deepEqual([next.terms.breakdown.networkFeeStroops, next.terms.breakdown.networkFeeParts.recentSource], ['175000', 'landing']);
  // at the session's own expiry it is accepted and lands
  const kp = Keypair.random();
  const { p, expect } = await prepOne(kp);
  const [ok] = await signRecipientEntries([p.entryXdr], kp, p.validUntilLedger, PASS, expect);
  const sub = await h.call('/api/land/submit', { body: { session: p.session, signedEntryXdr: ok.toXDR('base64') } });
  assert.equal(sub.status, 200, sub.text);
});

test('makeCostHistory: Horizon read at start and every few minutes, failures keep what was read, its own landings join (refused asks never), window of 10, ceiling from landings only', async () => {
  let t = 1_766_000_000_000;
  const iso = () => new Date(t).toISOString();
  const horizon = fakeHorizon();
  let ledger = 100;
  const add = (f, contract = REHEARSAL.contract, extra = {}) => horizon.addTx(landingRecord({ relayer: RELAYER, contract, maxFee: BigInt(f), ledger: ++ledger, createdAt: iso(), ...extra }));
  add(130_000);
  add(140_000);
  add(999_999, CIRCLE.contract);
  add(900_000, REHEARSAL.contract, { successful: false });
  const logs = [];
  const costs = makeCostHistory({
    horizonUrl: 'https://horizon-testnet.stellar.org',
    relayer: RELAYER,
    contracts: [REHEARSAL.contract, CIRCLE.contract],
    networkPassphrase: PASS,
    floor: NETWORK_FEE_FLOOR,
    fetchImpl: horizon.fetchImpl,
    now: () => t,
    log: (m) => logs.push(m),
  });
  let q = await costs.quoteInputs(REHEARSAL.contract, 6);
  assert.deepEqual([q.recentCost, q.recentSource, q.ceiling, q.ceilingBasis, q.landings, q.highestLanded], [140_000n, 'landing', 210_000n, 'history', 2, 140_000n]);
  assert.equal((await costs.quoteInputs(CIRCLE.contract, 6)).recentCost, 999_999n);
  assert.equal(horizon.calls.length, 1); // one read serves both contracts until the refresh
  // it reads 4 x 10 landings per contract, so each source domain has its own window to draw on
  assert.match(horizon.calls[0], /\/accounts\/G[A-Z2-7]{55}\/transactions\?order=desc&limit=100$/);
  // a refused ask has no way in: there is no call for it, and a point without a transaction hash or
  // with no declared fee is not a landing
  assert.equal(costs.observe, undefined);
  assert.equal(costs.landed(REHEARSAL.contract, { ledger: 200, maxFee: 190_000n }), false);
  assert.equal(costs.landed(REHEARSAL.contract, { ledger: 200, maxFee: 190_000n, hash: 'not a hash' }), false);
  assert.equal(costs.landed(REHEARSAL.contract, { ledger: 200, maxFee: 0n, hash: 'ab'.repeat(32) }), false);
  assert.equal(costs.landed('CAT4IP7YP2AKAH53VOOO33OGTHSYSJ6OLZB5GPMIZ63W5FVSHUX6WQ6B', { ledger: 200, maxFee: 190_000n, hash: 'ab'.repeat(32) }), false);
  q = await costs.quoteInputs(REHEARSAL.contract, 6);
  assert.deepEqual([q.recentCost, q.ceiling, q.landings], [140_000n, 210_000n, 2]);
  // its own landing counts once, even after Horizon lists it too: 130, 140, 185 -> the 2nd highest
  const rec = landingRecord({ relayer: RELAYER, contract: REHEARSAL.contract, maxFee: 185_000n, ledger: 201, createdAt: iso() });
  assert.equal(costs.landed(REHEARSAL.contract, { ledger: 201, maxFee: 185_000n, hash: rec.hash, sourceDomain: 6 }), true);
  q = await costs.quoteInputs(REHEARSAL.contract, 6);
  assert.deepEqual([q.recentCost, q.scope, q.ceiling, q.landings], [140_000n, 'domain', 277_500n, 3]);
  horizon.addTx(rec);
  t += COST_REFRESH_MS;
  q = await costs.quoteInputs(REHEARSAL.contract, 6);
  assert.equal(horizon.calls.length, 2);
  assert.deepEqual([q.landings, q.highestLanded, q.domainLandings], [3, 185_000n, 3]);
  // Horizon down: what was read stays, tried again after a minute, not on every quote
  horizon.failTransactions();
  t += COST_REFRESH_MS;
  q = await costs.quoteInputs(REHEARSAL.contract, 6);
  assert.deepEqual([q.landings, q.recentCost], [3, 140_000n]);
  assert.match(q.readError, /fetch failed/);
  assert.ok(logs.some((l) => /could not be read from Horizon .*using what was read before/.test(l)));
  const before = horizon.calls.length;
  await costs.quoteInputs(REHEARSAL.contract, 6);
  assert.equal(horizon.calls.length, before);
  t += 60_000;
  horizon.failTransactions(false);
  q = await costs.quoteInputs(REHEARSAL.contract, 6);
  assert.equal(horizon.calls.length, before + 1);
  assert.equal(q.readError, null);
  // the newest 10 points only: ten cheap landings push the expensive ones out
  ledger = 300; // newer than everything above
  for (let i = 0; i < 10; i++) add(120_000);
  t += COST_REFRESH_MS;
  q = await costs.quoteInputs(REHEARSAL.contract, 6);
  assert.deepEqual([q.recentCost, q.highestLanded, q.ceiling], [120_000n, 120_000n, 180_000n]);
  // concurrent quotes share one read
  t += COST_REFRESH_MS;
  const n0 = horizon.calls.length;
  await Promise.all([costs.quoteInputs(REHEARSAL.contract, 6), costs.quoteInputs(CIRCLE.contract, 6), costs.quoteInputs(REHEARSAL.contract, 6)]);
  assert.equal(horizon.calls.length, n0 + 1);
  // never read and Horizon down: no recent cost, the fallback ceiling
  const down = fakeHorizon();
  down.failTransactions();
  const empty = makeCostHistory({ horizonUrl: 'https://horizon-testnet.stellar.org', relayer: RELAYER, contracts: [REHEARSAL.contract], networkPassphrase: PASS, floor: NETWORK_FEE_FLOOR, fetchImpl: down.fetchImpl, now: () => t });
  q = await empty.quoteInputs(REHEARSAL.contract, 6);
  assert.deepEqual([q.recentCost, q.recentSource, q.scope, q.ceiling, q.ceilingBasis, q.readAt], [0n, null, null, 300_000n, 'fallback', null]);
});

test('makeCostHistory: keyed by source domain (a costly chain prices only its own landings), with the contract-wide median for a chain without any and as a cap for one with 1-2; points expire after 6 hours', async () => {
  let t = 1_766_000_000_000;
  const iso = (ms = t) => new Date(ms).toISOString();
  const horizon = fakeHorizon();
  let ledger = 100;
  const add = (f, sourceDomain, at = t) => horizon.addTx(landingRecord({ relayer: RELAYER, contract: CIRCLE.contract, maxFee: BigInt(f), ledger: ++ledger, sourceDomain, createdAt: iso(at) }));
  const mk = () =>
    makeCostHistory({ horizonUrl: 'https://horizon-testnet.stellar.org', relayer: RELAYER, contracts: [CIRCLE.contract], networkPassphrase: PASS, floor: NETWORK_FEE_FLOOR, fetchImpl: horizon.fetchImpl, now: () => t });
  const pick = (q) => [q.recentCost, q.scope, q.domainLandings, q.instanceLandings];
  assert.deepEqual([COST_WINDOW_MS, MIN_DOMAIN_LANDINGS], [6 * 3_600_000, 3]);
  // three real Base Sepolia (6) landings, then five from Avalanche Fuji (1), each ~4x
  for (const f of [154_365, 156_269, 161_831]) add(f, 6);
  for (let i = 0; i < 5; i++) add(646_355, 1);
  let costs = mk();
  assert.deepEqual(pick(await costs.quoteInputs(CIRCLE.contract, 6)), [156_269n, 'domain', 3, 8]); // its own three: the 2nd highest
  assert.deepEqual(pick(await costs.quoteInputs(CIRCLE.contract, 1)), [646_355n, 'domain', 5, 8]);
  // a chain with no landing in the window: the contract-wide upper median (the 4th highest of 8; the
  // quote is then the higher of 1.25 x that and the floor, and a re-quote covers the rest)
  assert.deepEqual(pick(await costs.quoteInputs(CIRCLE.contract, 3)), [646_355n, 'instance', 0, 8]);
  assert.deepEqual(pick(await costs.quoteInputs(CIRCLE.contract, null)), [646_355n, 'instance', 0, 8]); // no domain given: contract-wide
  // the ceiling follows the newest 10 landings of any chain, as the page reads them: 1.5 x 646,355
  assert.equal((await costs.quoteInputs(CIRCLE.contract, 6)).ceiling, 969_532n);
  // a busy chain does not hide a quiet one: it reads 4 x 10 landings, so Base Sepolia's three stay in
  // view under eleven newer Fuji landings (the instance-wide window is still the newest 10)
  for (let i = 0; i < 11; i++) add(646_355, 1);
  t += COST_REFRESH_MS;
  assert.deepEqual(pick(await costs.quoteInputs(CIRCLE.contract, 6)), [156_269n, 'domain', 3, 10]);
  assert.deepEqual(pick(await costs.quoteInputs(CIRCLE.contract, 1)), [646_355n, 'domain', 10, 10]);

  // 1-2 landings from a chain: the lower of their median and the contract-wide one, so one landing that
  // paid Circle's extension of that chain's entries cannot price its next visitor above what the tab accepts
  const h2 = fakeHorizon();
  const add2 = (f, sourceDomain) => h2.addTx(landingRecord({ relayer: RELAYER, contract: CIRCLE.contract, maxFee: BigInt(f), ledger: ++ledger, sourceDomain, createdAt: iso() }));
  for (const f of [154_365, 156_269, 161_831, 161_831]) add2(f, 6);
  add2(646_355, 1);
  costs = makeCostHistory({ horizonUrl: 'https://horizon-testnet.stellar.org', relayer: RELAYER, contracts: [CIRCLE.contract], networkPassphrase: PASS, floor: NETWORK_FEE_FLOOR, fetchImpl: h2.fetchImpl, now: () => t });
  assert.deepEqual(pick(await costs.quoteInputs(CIRCLE.contract, 1)), [161_831n, 'domain-capped', 1, 5]);
  add2(150_000, 1); // the next Fuji landing cost the ordinary amount: 2 points, still capped
  t += COST_REFRESH_MS;
  assert.deepEqual(pick(await costs.quoteInputs(CIRCLE.contract, 1)), [161_831n, 'domain-capped', 2, 6]);
  add2(152_000, 1); // three: its own upper median (one costly landing among three cannot lift it)
  t += COST_REFRESH_MS;
  assert.deepEqual(pick(await costs.quoteInputs(CIRCLE.contract, 1)), [152_000n, 'domain', 3, 7]);
  // ...and a cheap chain with 1-2 points below the contract-wide median keeps its own
  add2(140_000, 3);
  t += COST_REFRESH_MS;
  assert.deepEqual(pick(await costs.quoteInputs(CIRCLE.contract, 3)), [140_000n, 'domain-capped', 1, 8]);

  // the time window: a point older than 6 hours does not count (at exactly 6 hours it is out; one
  // millisecond younger, in); the ceiling still reads them, as the page does
  const h3 = fakeHorizon();
  const t0 = t;
  h3.addTx(landingRecord({ relayer: RELAYER, contract: CIRCLE.contract, maxFee: 160_000n, ledger: 1, sourceDomain: 6, createdAt: iso(t0 - COST_WINDOW_MS + 1000) }));
  h3.addTx(landingRecord({ relayer: RELAYER, contract: CIRCLE.contract, maxFee: 900_000n, ledger: 2, sourceDomain: 6, createdAt: iso(t0 - COST_WINDOW_MS) }));
  const rec = landingRecord({ relayer: RELAYER, contract: CIRCLE.contract, maxFee: 1n, ledger: 3, sourceDomain: 6 });
  h3.addTx({ ...rec, created_at: undefined }); // no time: never counts
  costs = makeCostHistory({ horizonUrl: 'https://horizon-testnet.stellar.org', relayer: RELAYER, contracts: [CIRCLE.contract], networkPassphrase: PASS, floor: NETWORK_FEE_FLOOR, fetchImpl: h3.fetchImpl, now: () => t });
  let q = await costs.quoteInputs(CIRCLE.contract, 6);
  assert.deepEqual([...pick(q), q.highestLanded, q.landings], [160_000n, 'domain-capped', 1, 1, 900_000n, 3]);
  t += 1000; // the 160,000 is now exactly 6 hours old (the refresh interval has not passed: no new read)
  q = await costs.quoteInputs(CIRCLE.contract, 6);
  assert.deepEqual([...pick(q), q.ceiling], [0n, null, 0, 0, 1_350_000n]);
  // its own confirmed landing counts from when it was made, and expires the same way
  costs.landed(CIRCLE.contract, { ledger: 9, maxFee: 158_000n, hash: 'cd'.repeat(32), sourceDomain: 6 });
  assert.deepEqual(pick(await costs.quoteInputs(CIRCLE.contract, 6)), [158_000n, 'domain-capped', 1, 1]);
  assert.deepEqual(pick(await costs.quoteInputs(CIRCLE.contract, 1)), [158_000n, 'instance', 0, 1]);
  t += COST_WINDOW_MS - 1;
  h3.failTransactions(); // (a refresh is due; a failed read keeps what was read)
  assert.equal((await costs.quoteInputs(CIRCLE.contract, 6)).recentCost, 158_000n);
  t += 1;
  assert.equal((await costs.quoteInputs(CIRCLE.contract, 6)).recentCost, 0n);
});

test("the verifier's poisoning attack (4 KB message, a 5,300-byte delegate on the signed entry) is refused before any enforcing simulation and never moves the next honest quote", async () => {
  const h = harness({ history: { rehearsal: REAL_REHEARSAL }, replaceAfterMs: 0 }); // quotes in a row from one visitor: each replaces its oldest
  const quoteNow = async () => {
    const m = (await h.call('/api/rehearsal/message', { body: { recipient: Keypair.random().publicKey() } })).json;
    const p = await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: m.messageHex, attestationHex: m.attestationHex } });
    assert.equal(p.status, 200, p.text);
    return p.json.terms.breakdown.networkFeeStroops;
  };
  assert.equal(await quoteNow(), '166402');
  const before = await h.app.costs.quoteInputs(REHEARSAL.contract);
  const attacker = Keypair.random();
  // 1. its own 4 KB message (the issued layout plus 3,632 bytes), with the attestation the mock accepts
  const fat = Buffer.concat([buildMessage({ nonce: newNonce(), recipient: attacker.publicKey(), amount6: 1_000_000n }), Buffer.alloc(4096 - 464, 7)]);
  let r = await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: hex(fat), attestationHex: sha256hex(fat) } });
  assert.deepEqual([r.status, r.json.code], [400, 'NotCanonical']);
  // ...or an issued message with bytes appended (its sha256 changes: neither canonical nor issued)
  const issued = (await h.call('/api/rehearsal/message', { body: { recipient: attacker.publicKey(), amount: '1' } })).json;
  const grown = Buffer.concat([Buffer.from(issued.messageHex, 'hex'), Buffer.alloc(100, 7)]);
  r = await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: hex(grown), attestationHex: sha256hex(grown) } });
  assert.deepEqual([r.status, r.json.code], [400, 'NotCanonical']);
  // 2. the issued message, prepared honestly, then signed with an unused CAP-71 delegate carrying 5,300 bytes
  const prep = await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: issued.messageHex, attestationHex: issued.attestationHex } });
  assert.equal(prep.status, 200, prep.text);
  const unsigned = xdr.SorobanAuthorizationEntry.fromXDR(prep.json.entryXdr, 'base64');
  const until = prep.json.validUntilLedger;
  const junk = [{ address: Keypair.random().publicKey(), signature: xdr.ScVal.scvBytes(Buffer.alloc(5300, 9)) }];
  const pre = buildAuthorizationEntryPreimage(buildWithDelegatesEntry({ entry: unsigned, validUntilLedgerSeq: until, delegates: junk }), until, PASS);
  const sig = nativeToScVal({ public_key: StrKey.decodeEd25519PublicKey(attacker.publicKey()), signature: attacker.sign(hash(pre.toXDR())) }, { type: { public_key: ['symbol', null], signature: ['symbol', null] } });
  const padded = buildWithDelegatesEntry({ entry: unsigned, validUntilLedgerSeq: until, delegates: junk, signature: xdr.ScVal.scvVec([sig]) });
  const sub = await h.call('/api/land/submit', { body: { session: prep.json.session, signedEntryXdr: padded.toXDR('base64') } });
  assert.deepEqual([sub.status, sub.json.code, sub.json.stage], [400, 'NonStandardEntry', 'sign'], sub.text);
  assert.match(sub.json.error, /not in the standard signed form \(credentials: /);
  // nothing reached the enforcing simulation or the network; the recent cost and the next quote are unchanged
  assert.ok(!h.rpcServer.calls.simulate.includes('enforce'));
  assert.equal(h.rpcServer.calls.send.length, 0);
  const afterInputs = await h.app.costs.quoteInputs(REHEARSAL.contract);
  assert.equal(afterInputs.recentCost, before.recentCost);
  assert.equal(await quoteNow(), '166402');
  // an issued message is landed for an hour after it was issued, and only by the process that issued it
  let t = Date.now();
  const timed = harness({ clock: () => t });
  const old = (await timed.call('/api/rehearsal/message', { body: { recipient: attacker.publicKey() } })).json;
  r = await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: old.messageHex, attestationHex: old.attestationHex } });
  assert.deepEqual([r.status, r.json.code], [400, 'NotIssued']); // issued by another relayer process
  t += ISSUED_TTL_MS + 1;
  r = await timed.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: old.messageHex, attestationHex: old.attestationHex } });
  assert.deepEqual([r.status, r.json.code], [400, 'NotIssued']);
  assert.match(r.json.error, /more than an hour ago/);
});

test('issued rehearsal messages (L4): landed until exactly an hour after issue (not at the hour); nothing is remembered per message, so a flood of them pushes no one out; a forged, altered or restarted-relayer message is NotIssued', async () => {
  assert.equal(ISSUED_TTL_MS, 3_600_000);
  let t = Date.now();
  const h = harness({ clock: () => t, trustProxy: 1, replaceAfterMs: 0, limits: { rehearsalPerIp: [100_000, 3_600_000], rehearsalPer48: [100_000, 3_600_000], preparePerIp: [100, 3_600_000] } });
  const issue = async (headers = {}) => (await h.call('/api/rehearsal/message', { body: { recipient: Keypair.random().publicKey() }, headers })).json;
  const prepare = async (m) => h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: m.messageHex, attestationHex: m.attestationHex }, headers: v4(1) });
  const first = await issue();
  t += ISSUED_TTL_MS - 1; // one millisecond before the hour: still landed
  assert.equal((await prepare(first)).status, 200);
  t += 1; // at the hour: no longer
  const r = await prepare(first);
  assert.deepEqual([r.status, r.json.code], [400, 'NotIssued']);
  assert.match(r.json.error, /more than an hour ago/);
  // an honest visitor's message, then 3,000 more from many /64s of four /48s (the verifier's L4 used 300
  // against a registry of 300): the honest one still lands, since nothing is kept per message
  const honest = await issue(v4(2));
  for (let i = 0; i < 3000; i++) await issue(v6(0x40 + (i % 4), i + 1));
  assert.equal((await prepare(honest)).status, 200);
  // the nonce carries when it was issued and a MAC over that, the recipient and the amount: any change is NotIssued
  const m = await issue();
  const flip = (hexs, at) => hexs.slice(0, at * 2) + ((parseInt(hexs.slice(at * 2, at * 2 + 2), 16) ^ 1).toString(16).padStart(2, '0')) + hexs.slice(at * 2 + 2);
  const nonceAt = m.messageHex.indexOf(m.nonce) / 2;
  for (const at of [nonceAt, nonceAt + 5, nonceAt + 31]) {
    const msg = flip(m.messageHex, at);
    const x = await prepare({ messageHex: msg, attestationHex: sha256hex(Buffer.from(msg, 'hex')) });
    assert.deepEqual([x.status, x.json.code], [400, 'NotIssued'], `byte ${at}`);
  }
  // the same message for another recipient or amount (rebuilt with the issued nonce): NotIssued
  for (const other of [{ recipient: Keypair.random().publicKey(), amount6: REHEARSAL_AMOUNT6 }, { recipient: m.recipient, amount6: REHEARSAL_AMOUNT6 + 1n }]) {
    const msg = buildMessage({ nonce: m.nonce, ...other });
    const x = await prepare({ messageHex: hex(msg), attestationHex: sha256hex(msg) });
    assert.deepEqual([x.status, x.json.code], [400, 'NotIssued']);
  }
  // another relayer process (or this one after a restart) has another key: NotIssued
  const h2 = harness({ clock: () => t });
  const x = await h2.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: m.messageHex, attestationHex: m.attestationHex } });
  assert.deepEqual([x.status, x.json.code], [400, 'NotIssued']);
  assert.equal((await prepare(m)).status, 200);
});

test('the recent cost is the upper median of the last 10 points: 4 costly landings cannot lift the next honest quote above the honest landings, 5 can', async () => {
  // recentCostPoint itself: the ceil(n/2)-th highest
  const pts = (fees) => fees.map((f, i) => ({ maxFee: BigInt(f), ledger: 100 + i, landed: true }));
  assert.equal(recentCostPoint([]), null);
  assert.equal(recentCostPoint(pts([7])).maxFee, 7n);
  assert.equal(recentCostPoint(pts([1, 9])).maxFee, 9n);
  assert.equal(recentCostPoint(pts([1, 2, 9])).maxFee, 2n);
  assert.equal(recentCostPoint(pts([5, 1, 9, 2, 8, 3, 7, 4, 6, 0])).maxFee, 5n);
  // a point of the same declared fee that landed is returned in place of one that did not (the relayer
  // itself now passes only landings; health and other callers may not)
  const tie = [{ maxFee: 5n, ledger: 3, landed: false }, { maxFee: 5n, ledger: 2, landed: true }];
  assert.deepEqual([recentCostPoint(tie).ledger, recentCostPoint(tie).landed], [2, true]);
  assert.equal(recentCostPoint([{ maxFee: 5n, ledger: 3 }, { maxFee: 4n, ledger: 2, landed: true }]).ledger, 3);
  // the last 10 landings: 6 at the real ~133,000-136,000, 4 at 5,000,000 (what padded landings would declare)
  const honest = [136_039, 134_526, 134_526, 133_121, 133_021, 132_619];
  const poisoned = harness({ history: { rehearsal: [5_000_000, 5_000_000, 5_000_000, 5_000_000, ...honest] } });
  const quote = async (hh) => {
    const m = (await hh.call('/api/rehearsal/message', { body: { recipient: Keypair.random().publicKey() } })).json;
    return (await hh.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: m.messageHex, attestationHex: m.attestationHex } })).json.terms.breakdown;
  };
  let b = await quote(poisoned);
  // the 5th highest of 10 is an honest one (here the highest honest, 136,039): ceil(1.25 x 136,039) = 170,049.
  // Four outliers shift which honest landing is picked, never above the honest ones (the old highest-fee
  // rule would have quoted 6,250,000)
  assert.deepEqual([b.networkFeeStroops, b.networkFeeParts.recentCost], ['170049', '136039']);
  const clean = harness({ history: { rehearsal: honest } });
  assert.equal((await quote(clean)).networkFeeParts.recentCost, '134526'); // the same six alone: the 3rd highest
  for (const k of [1, 2, 3, 4]) {
    const some = harness({ history: { rehearsal: [...Array(k).fill(5_000_000), ...honest] } });
    assert.ok(BigInt((await quote(some)).networkFeeParts.recentCost) <= 136_039n, String(k));
  }
  // ...and the honest landing at that quote still lands (the network asks 135,552)
  const landed = await browserLanding(poisoned, Keypair.random());
  assert.equal(landed.sub.status, 200, landed.sub.text);
  // half of the window can move it (a real rise in what the network asks)
  const risen = harness({ history: { rehearsal: [5_000_000, 5_000_000, 5_000_000, 5_000_000, 5_000_000, ...honest.slice(0, 5)] } });
  b = await quote(risen);
  assert.equal(b.networkFeeParts.recentCost, '5000000');
});

/** The relayer's real Circle landings on testnet (Horizon max_fee), newest first: all from Base Sepolia (6). */
const REAL_CIRCLE = [161_831, 154_365, 156_269];

test("the verifier's costly-domain scenario: refused asks from a Fuji message never move the honest Base Sepolia quote; an honest Fuji visitor lands with one re-quote, and the next one from there is not priced out", async () => {
  // testnet, 2026-12-20: an honest Base Sepolia Circle landing asks a 161,508 resource fee; one from
  // Avalanche Fuji (domain 1) asked ~3.8x as much while Circle extended its stale RemoteTokenToLocal(1)
  // entry (a one-off: the next landing from there reads it extended)
  const HONEST = 161_508;
  let fujiCost = 4 * HONEST;
  const h = harness({ history: { circle: REAL_CIRCLE }, rpcOpts: { enforceFee: (_, m) => (m.sourceDomain === 1 ? fujiCost : HONEST) }, limits: { landPerIp: [100, 3_600_000] }, replaceAfterMs: 0 });
  const att = 'aa'.repeat(65);
  const quoteFor = async (sourceDomain) => {
    const r = await h.call('/api/land/prepare', { body: { instance: 'circle', messageHex: hex(circleMessage({ recipient: Keypair.random().publicKey(), sourceDomain })), attestationHex: att } });
    assert.equal(r.status, 200, r.text);
    return r.json;
  };
  const visit = async (sourceDomain) => {
    const kp = Keypair.random();
    return browserLanding(h, kp, { instance: 'circle', message: { messageHex: hex(circleMessage({ recipient: kp.publicKey(), sourceDomain })), attestationHex: att }, requotes: 2 });
  };
  // before: the three real Base Sepolia landings, upper median 156,269 -> quoted 195,337
  const before = await quoteFor(6);
  assert.deepEqual([before.terms.breakdown.networkFeeStroops, before.networkFeeHistory.scope, before.networkFeeHistory.domainLandings], ['195337', 'domain', 3]);

  // the attack: one Fuji message, never landed, prepared and signed in three sessions (each gets 409
  // Requote, priced on its own ask; the attacker walks away)
  const attacker = Keypair.random();
  const msg = circleMessage({ recipient: attacker.publicKey(), sourceDomain: 1 });
  for (let i = 0; i < 3; i++) {
    const p = (await h.call('/api/land/prepare', { body: { instance: 'circle', messageHex: hex(msg), attestationHex: att } })).json;
    assert.deepEqual([p.networkFeeHistory.sourceDomain, p.networkFeeHistory.scope, p.terms.breakdown.networkFeeStroops], [1, 'instance', '195337']); // no Fuji landing: the contract-wide median
    const expect = { ...p.expect, fee: BigInt(p.expect.fee), xlm: BigInt(p.expect.xlm) };
    const [entry] = await signRecipientEntries([p.entryXdr], attacker, p.validUntilLedger, PASS, expect);
    const sub = await h.call('/api/land/submit', { body: { session: p.session, signedEntryXdr: entry.toXDR('base64') } });
    assert.deepEqual([sub.status, sub.json.code, sub.json.requote.asked], [409, 'Requote', String(fujiCost + 323)], sub.text);
    const parts = sub.json.terms.breakdown.networkFeeParts;
    assert.deepEqual([parts.basis, parts.asked, sub.json.networkFeeHistory.scope], ['asked', String(fujiCost), 'this-landing']);
  }
  assert.equal(h.rpcServer.calls.send.length, 0);
  // the asks never entered the history: the same inputs, the same quote for an honest Base Sepolia visitor
  const after = await h.app.costs.quoteInputs(CIRCLE.contract, 6);
  assert.deepEqual([after.recentCost, after.scope, after.domainLandings, after.instanceLandings], [156_269n, 'domain', 3, 3]);
  const base = await visit(6);
  assert.equal(base.prep.json.terms.breakdown.networkFeeStroops, '195337');
  assert.deepEqual([base.feeCheck.measured, base.feeCheck.cap], [161_831n, 242_585n]); // the tab's own measurement
  assert.deepEqual([base.rounds.length, base.sub.status, base.asked.length], [1, 200, 0], base.sub.text);

  // an honest Fuji visitor at 4x: no Fuji landing yet, so quoted from the contract-wide median (now
  // 161,831 of four), re-quoted once on its own ask (ceil(1.25 x 646,032) + 323), within the tab's own cap, lands
  const fuji = await visit(1);
  assert.deepEqual(fuji.rounds.map((r) => [r.sub.status, r.prep.terms.breakdown.networkFeeStroops]), [[409, '202289'], [200, '807863']]);
  assert.deepEqual(fuji.asked.map((d) => [d.quoted, d.cap]), [[807_863n, 969_371n]]);
  assert.deepEqual(h.rpcServer.calls.send.map((t) => t.fee), ['161831', '646355']);
  // ...and only it moved Fuji's history: the next Base Sepolia visitor is quoted as before
  assert.equal((await quoteFor(6)).terms.breakdown.networkFeeStroops, '202289'); // 1.25 x 161,831, its own four landings' median
  // the next Fuji visitor, now at the ordinary cost (Circle's entries are extended): one Fuji landing is
  // capped by the contract-wide median, so it is quoted 202,289, not 807,944 (which its tab, measuring
  // 161,831, would refuse), and lands without a re-quote
  fujiCost = HONEST;
  const next = await visit(1);
  assert.deepEqual([next.prep.json.networkFeeHistory.scope, next.prep.json.terms.breakdown.networkFeeStroops, next.rounds.length, next.sub.status], ['domain-capped', '202289', 1, 200]);
  assert.ok(h.logs.some((l) => /^quote G.{5} on circle: network fee 202289 \(recent; recent cost 161831 from 1 landing from domain 1 \(at most the median of 5 on the contract\), /.test(l)), h.logs.join('\n'));
  assert.ok(h.logs.some((l) => /^quote G.{5} on circle: network fee 195337 \(recent; recent cost 156269 from 3 landings on the contract, none from domain 1, /.test(l)));
});

test('per-IP limits behind a trusted proxy: the client is the entry the proxy appended (the rightmost, or hops-th from the right), never what the client wrote', async () => {
  // the pure rule
  assert.equal(clientIpFrom('10.0.0.1', undefined, 0), '10.0.0.1');
  assert.equal(clientIpFrom('10.0.0.1', '1.1.1.1', 0), '10.0.0.1'); // no trusted proxy: the header is ignored
  assert.equal(clientIpFrom('10.0.0.1', '1.1.1.1', 1), '1.1.1.1');
  assert.equal(clientIpFrom('10.0.0.1', 'spoofed, 9.9.9.9, 1.1.1.1', 1), '1.1.1.1'); // what the client sent is to the left
  assert.equal(clientIpFrom('10.0.0.1', 'spoofed, 9.9.9.9 ,1.1.1.1', 2), '9.9.9.9'); // two proxies: the outer one appended 9.9.9.9
  assert.equal(clientIpFrom('10.0.0.1', '1.1.1.1', 2), '10.0.0.1'); // shorter than the trusted chain: did not pass through both
  assert.equal(clientIpFrom('10.0.0.1', '', 1), '10.0.0.1');
  assert.equal(clientIpFrom('10.0.0.1', 'a, ', 1), '10.0.0.1'); // an empty rightmost entry is not an address
  assert.equal(clientIpFrom(undefined, undefined, 1), 'unknown');
  assert.equal(clientIpFrom('10.0.0.1', ['spoofed', '1.1.1.1'], 1), '1.1.1.1'); // repeated headers, as an array
  // TRUST_PROXY as configured: unset or 0 -> none, a count of proxies; anything else stops the start
  assert.deepEqual([undefined, '', '0', 0, false, true, '1', 1, '2', '5'].map(proxyHopsFrom), [0, 0, 0, 0, 0, 1, 1, 1, 2, 5]);
  for (const bad of ['yes', 'true', '-1', '1.5', '6', ' 1', 'one', 7, -1, 1.5]) assert.throws(() => proxyHopsFrom(bad), /TRUST_PROXY must be the number of trusted proxies/, String(bad));
  // through the relayer: a client behind one proxy cannot dodge its limit by writing X-Forwarded-For
  const limited = (trustProxy) => {
    const h = harness({ limits: { readPerIp: [2, 3_600_000] } });
    // createRelayer's trustProxy, rebuilt on the same fakes
    const app = createRelayer({ deployments: DEPLOYMENTS, relayerKeypair: relayerKp, rehearsalRelayerKeypair: rehearsalKp, rpcServer: h.rpcServer, fetchImpl: h.horizon.fetchImpl, limits: { readPerIp: [2, 3_600_000] }, trustProxy, priceSource: makePriceSource({ xlmUsd: TEST_PRICE }) });
    const server = http.createServer(app.handler);
    const ready = new Promise((r) => server.listen(0, '127.0.0.1', r));
    const get = async (xff) => {
      await ready;
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/account/${Keypair.random().publicKey()}`, { headers: xff === undefined ? {} : { 'x-forwarded-for': xff } });
      await res.text();
      return res.status;
    };
    return { get, close: () => new Promise((r) => server.close(r)) };
  };
  const one = limited(1);
  // the proxy appends the client's real address (203.0.113.7); the client writes a new address in front each time
  assert.deepEqual([await one.get('1.0.0.1, 203.0.113.7'), await one.get('1.0.0.2, 203.0.113.7'), await one.get('1.0.0.3, 203.0.113.7')], [200, 200, 429]);
  assert.equal(await one.get('203.0.113.8'), 200); // another client behind the same proxy has its own count
  await one.close();
  // two trusted proxies: the outer one appended the client's address, the inner one the outer's
  const two = limited('2');
  assert.deepEqual([await two.get('x, 203.0.113.7, 10.1.1.1'), await two.get('y, 203.0.113.7, 10.1.1.1'), await two.get('z, 203.0.113.7, 10.1.1.1')], [200, 200, 429]);
  await two.close();
  // no proxy trusted: the socket address, whatever the header says
  const none = limited(0);
  assert.deepEqual([await none.get('1.0.0.1'), await none.get('1.0.0.2'), await none.get('1.0.0.3')], [200, 200, 429]);
  await none.close();
  assert.throws(() => createRelayer({ deployments: DEPLOYMENTS, relayerKeypair: relayerKp, rehearsalRelayerKeypair: rehearsalKp, rpcServer: fakeRpc({ deployments: DEPLOYMENTS }), trustProxy: 'yes' }), /TRUST_PROXY must be/);
});

test('prepare: a relayer that cannot read the latest ledger for a Fast message answers 502 LedgerUnknown, nothing simulated', async () => {
  const h = harness();
  h.rpcServer.getLatestLedger = async () => {
    throw new Error('socket hang up');
  };
  const kp = Keypair.random();
  const r = await h.call('/api/land/prepare', { body: { instance: 'circle', messageHex: hex(circleMessage({ recipient: kp.publicKey(), expiration: 9_000n })), attestationHex: 'aa'.repeat(65) } });
  assert.deepEqual([r.status, r.json.code, r.json.stage], [502, 'LedgerUnknown', 'check']);
  assert.match(r.json.error, /cannot read the latest ledger/);
  assert.equal(h.rpcServer.calls.simulate.length, 0);
  assert.equal(h.app.sessions.size, 0);
});

test('submit refusals: unsigned, signed for other terms, unknown and expired sessions', async () => {
  let t = 1_000_000;
  const h = harness({ clock: () => t });
  const kp = Keypair.random();
  const m = (await h.call('/api/rehearsal/message', { body: { recipient: kp.publicKey() } })).json;
  const prep = async () => (await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: m.messageHex, attestationHex: m.attestationHex } })).json;

  let p = await prep();
  let r = await h.call('/api/land/submit', { body: { session: p.session, signedEntryXdr: p.entryXdr } });
  assert.deepEqual([r.status, r.json.code, r.json.stage], [400, 'NotSigned', 'sign']);

  // a valid signature, but over a tree with a smaller fee than the session's: not the recorded entry
  p = await prep();
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(p.entryXdr, 'base64');
  const args = entry.rootInvocation.function.contractFn.args;
  args[2] = i128(1n);
  const { authorizeEntry } = await import('@stellar/stellar-sdk');
  const forged = await authorizeEntry(entry, kp, p.validUntilLedger, PASS);
  r = await h.call('/api/land/submit', { body: { session: p.session, signedEntryXdr: forged.toXDR('base64') } });
  assert.deepEqual([r.status, r.json.code], [400, 'SignerChangedEntries']);

  r = await h.call('/api/land/submit', { body: { session: 'nope', signedEntryXdr: 'AAAA' } });
  assert.deepEqual([r.status, r.json.code], [410, 'SessionExpired']);
  r = await h.call('/api/land/submit', { body: { session: p.session } });
  assert.equal(r.status, 400);

  p = await prep();
  t += 4 * 60_000 + 1; // the session outlives its 4 minutes
  r = await h.call('/api/land/submit', { body: { session: p.session, signedEntryXdr: p.entryXdr } });
  assert.deepEqual([r.status, r.json.code], [410, 'SessionExpired']);
  assert.equal(h.rpcServer.calls.send.length, 0);
});

test('a contract refusal in the enforcing simulation comes back with its name, nothing is sent', async () => {
  const h = harness({ rpcOpts: { enforceError: 'HostError: Error(Contract, #107)\n\nEvent log (newest first): ...' } });
  // the tab sees it first, in its own simulation, and keeps the signature
  await assert.rejects(browserLanding(h, Keypair.random()), (e) => e.code === 'LandingWouldFail' && e.contractCode === 107);
  assert.deepEqual(h.rpcServer.calls.simulate, ['record', 'record']);
  // a tab that cannot reach its RPC releases it; the relayer's enforcing simulation refuses it the same way
  const rpc = fakePublicRpc(h.rpcServer);
  rpc.down();
  const { sub } = await browserLanding(h, Keypair.random(), { rpc });
  assert.deepEqual([sub.status, sub.json.code, sub.json.stage, sub.json.contractCode], [422, 'FeeExceedsArrival', 'simulate-enforce', 107]);
  assert.ok(!sub.text.includes('Event log')); // only the first line of the host error
  assert.equal(h.rpcServer.calls.send.length, 0);
});

test('a dropped connection on send is looked up, then the same envelope goes again', async () => {
  const h = harness({ rpcOpts: { sendDrops: 1 } });
  const { sub } = await browserLanding(h, Keypair.random());
  assert.equal(sub.status, 200, sub.text);
  const sent = h.rpcServer.calls.send;
  assert.equal(sent.length, 2);
  assert.equal(sent[0].toXDR(), sent[1].toXDR());
  assert.equal(h.rpcServer.st.txs.size, 1);
});

test('concurrent landings are serialised and each reloads the relayer sequence', async () => {
  const h = harness();
  const a = Keypair.random();
  const b = Keypair.random();
  const ma = (await h.call('/api/rehearsal/message', { body: { recipient: a.publicKey() } })).json;
  const mb = (await h.call('/api/rehearsal/message', { body: { recipient: b.publicKey() } })).json;
  // both prepared at the same sequence number, before either is sent
  const [ra, rb] = await Promise.all([browserLanding(h, a, { message: ma }), browserLanding(h, b, { message: mb })]);
  assert.equal(ra.sub.status, 200, ra.sub.text);
  assert.equal(rb.sub.status, 200, rb.sub.text);
  assert.deepEqual(h.rpcServer.calls.send.map((tx) => tx.sequence).sort(), ['9001', '9002']);
});

test('rate limit: the sixth landing from one address within the hour is refused at prepare, before anything is signed', async () => {
  const h = harness();
  for (let i = 0; i < 5; i++) {
    const { sub } = await browserLanding(h, Keypair.random());
    assert.equal(sub.status, 200, sub.text);
  }
  const r = await browserLanding(h, Keypair.random());
  assert.deepEqual([r.prep.status, r.prep.json.code, r.prep.json.bucket], [429, 'RateLimited', 'land']);
  assert.ok(Number(r.prep.headers.get('retry-after')) > 3000);
  assert.deepEqual([r.sub, r.signatures, r.err?.status], [undefined, null, 429]); // nothing signed, nothing released
  assert.equal(h.rpcServer.calls.send.length, 5);
});

test('prepare: an arrival smaller than the fee is refused with the breakdown, after the quote simulation only', async () => {
  const h = harness();
  const kp = Keypair.random();
  const small = (await h.call('/api/rehearsal/message', { body: { recipient: kp.publicKey(), amount: '0.2' } })).json; // 0.20 arrives
  const r = await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: small.messageHex, attestationHex: small.attestationHex } });
  assert.deepEqual([r.status, r.json.code], [422, 'ArrivalTooSmall']);
  assert.match(r.json.error, /^0\.2000000 TESTUSD arrives, but this landing costs 0\.2438000 TESTUSD/);
  assert.equal(r.json.terms.arrival7, '2000000');
  assert.equal(r.json.terms.fee7, '2438000');
  assert.equal(r.json.terms.net7, '0');
  assert.deepEqual(
    [r.json.terms.breakdown.advanceValue7, r.json.terms.breakdown.networkFeeStroops, r.json.terms.breakdown.networkFee7, r.json.terms.breakdown.margin7, r.json.terms.breakdown.shortfall7, r.json.terms.breakdown.coversCost],
    ['1920000', String(QUOTED), '18000', '500000', '438000', true],
  );
  assert.ok(!('session' in r.json) && !('entryXdr' in r.json));
  // how much would land at these prices, in the refusal and as a number the page re-derives itself
  assert.match(r.json.error, /it is not landed\. At current prices at least 0\.2438010 TESTUSD must arrive$/);
  assert.equal(r.json.neededArrival7, '2438010');
  assert.equal(neededArrival7(r.json.terms), 2_438_010n);
  assert.deepEqual(h.rpcServer.calls.simulate, ['record']); // the quote, nothing recorded to sign
  assert.equal(h.app.sessions.size, 0);
  // exactly the fee arrives: the relayer prepares it, with nothing left (the wallet's own check refuses that, so the
  // refusal above names the next amount)
  const enough = (await h.call('/api/rehearsal/message', { body: { recipient: kp.publicKey(), amount: '0.2438' } })).json;
  const ok = await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: enough.messageHex, attestationHex: enough.attestationHex } });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual([ok.json.terms.fee7, ok.json.terms.net7], ['2438000', '0']);
});

test('the live price path: /api/config and prepare quote the mainnet midpoint, or the labelled fallback', async () => {
  let t = 1_766_000_000_000;
  const net = fakeMainnet();
  const h = harness({ clock: () => t, price: makePriceSource({ fetchImpl: net.fetchImpl, now: () => t, sleep: async () => {} }) });
  let c = await h.call('/api/config');
  assert.deepEqual([c.json.price.xlmUsd, c.json.price.source, c.json.price.fetchedAt], ['0.1184976', 'horizon-mainnet', new Date(t).toISOString()]);
  const kp = Keypair.random();
  const m = (await h.call('/api/rehearsal/message', { body: { recipient: kp.publicKey() } })).json;
  const p = await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: m.messageHex, attestationHex: m.attestationHex } });
  assert.equal(p.status, 200, p.text);
  assert.equal(p.json.terms.fee7, '2413737'); // 1.6 XLM at 0.1184976 = 0.1895962 (up), 0.0017775 network (150,000 stroops, up), and 0.05
  assert.equal(p.json.terms.breakdown.price.source, 'horizon-mainnet');
  assert.equal(net.calls.length, 1); // config and prepare shared one read
  assert.ok(net.calls.every((x) => x.method === 'GET' && x.body === undefined && x.url.startsWith('https://horizon.stellar.org/order_book?')));

  t += 5 * 60_000;
  net.failTimes(10);
  c = await h.call('/api/config');
  assert.deepEqual([c.json.price.xlmUsd, c.json.price.source, c.json.price.fetchedAt], [XLM_USD_FALLBACK, 'fallback', null]);
  assert.match(c.json.price.label, /fixed fallback, not a market price/);
  const m2 = (await h.call('/api/rehearsal/message', { body: { recipient: Keypair.random().publicKey() } })).json;
  const p2 = await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: m2.messageHex, attestationHex: m2.attestationHex } });
  assert.equal(p2.status, 200, p2.text);
  assert.equal(p2.json.terms.breakdown.price.source, 'fallback');
  assert.equal(p2.json.terms.fee7, '4537500'); // 1.6 XLM at 0.25 = 0.40, 0.015 XLM network = 0.00375, and 0.05
});

test('no market price: a Circle deposit is not quoted on the fixed fallback, and is again once the order book is back', async () => {
  let t = 1_766_000_000_000;
  const net = fakeMainnet();
  const h = harness({ clock: () => t, price: makePriceSource({ fetchImpl: net.fetchImpl, now: () => t, sleep: async () => {} }) });
  const kp = Keypair.random();
  const body = { instance: 'circle', messageHex: hex(circleMessage({ recipient: kp.publicKey() })), attestationHex: 'aa'.repeat(65) };
  net.failTimes(2); // the read and its one retry
  const no = await h.call('/api/land/prepare', { body });
  assert.deepEqual([no.status, no.json.code, no.json.limit, no.json.retryAfterSec, no.headers.get('retry-after')], [503, 'Busy', 'price', 60, '60']);
  assert.match(no.json.error, /price could not be read .* nothing to sign yet; try again in 60s$/);
  assert.ok(!('entryXdr' in no.json) && !('terms' in no.json));
  assert.deepEqual(h.rpcServer.calls.simulate, []); // refused before the network was asked for a quote
  // it costs the visitor nothing: more tries than their quotes for an hour, and the next one after the outage is answered
  for (let i = 0; i < 31; i++) {
    t += 60_000;
    net.failTimes(2);
    const again = await h.call('/api/land/prepare', { body });
    assert.deepEqual([again.status, again.json.limit], [503, 'price'], `try ${i + 2}`);
  }
  t += 60_000;
  const yes = await h.call('/api/land/prepare', { body });
  assert.equal(yes.status, 200, yes.text);
  assert.equal(yes.json.terms.breakdown.price.source, 'horizon-mainnet');
});

test('a path that cannot be read is a refused request, never an internal error', async () => {
  const h = harness();
  for (const [path, code] of [['/api/account/%E0', 'BadAddress'], ['/api/account/%', 'BadAddress'], ['/api/account/%47', 'BadAddress'], ['/api/tx/%E0', 'BadHash'], ['/api/practice/%E0', 'PracticeOff'], ['//', 'BadRequest']]) {
    const r = await rawRequest(h, { path });
    const body = JSON.parse(r.body);
    assert.ok(r.status < 500 || body.code === 'PracticeOff', `${path}: ${r.status} ${r.body}`);
    assert.equal(body.code, code, path);
  }
  assert.equal(h.logs.filter((l) => /internal error/.test(l)).length, 0);
});

test('body limits: size, media type, JSON', async () => {
  const h = harness();
  let r = await h.call('/api/land/prepare', { raw: JSON.stringify({ instance: 'rehearsal', messageHex: 'ab'.repeat(20_000) }), headers: { 'content-type': 'application/json' } });
  assert.deepEqual([r.status, r.json.code], [413, 'TooLarge']);
  r = await h.call('/api/land/prepare', { raw: 'instance=rehearsal', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(r.status, 415);
  r = await h.call('/api/land/prepare', { raw: '{"instance":', headers: { 'content-type': 'application/json' } });
  assert.deepEqual([r.status, r.json.code], [400, 'BadJson']);
  r = await h.call('/api/land/prepare', { raw: '[1,2]', headers: { 'content-type': 'application/json' } });
  assert.deepEqual([r.status, r.json.code], [400, 'BadJson']);
  // a chunked body that grows past the limit without announcing its length
  const chunked = await rawRequest(h, { method: 'POST', path: '/api/land/prepare', headers: { 'content-type': 'application/json' }, chunks: Array(40).fill('x'.repeat(1024)) });
  assert.equal(chunked.status, 413);
});

test('static files: page, app, SDK bundle (compressed), shared SDK modules; nothing else', async () => {
  const h = harness();
  let r = await h.call('/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  // the page reads the mainnet price and the relayer's testnet landings from public Horizon itself, and
  // measures the signed landing on the public testnet RPC (nothing else is reachable from the page)
  assert.match(r.headers.get('content-security-policy'), /connect-src 'self' https:\/\/horizon\.stellar\.org https:\/\/horizon-testnet\.stellar\.org https:\/\/soroban-testnet\.stellar\.org;/);
  assert.match(r.text, /\/vendor\/stellar-sdk\.min\.js/);
  for (const p of ['/app.js', '/style.css', '/index.html', '/stellar-sdk-shim.mjs']) assert.equal((await h.call(p)).status, 200, p);
  const etag = r.headers.get('etag');
  assert.equal((await h.call('/', { headers: { 'if-none-match': etag } })).status, 304);
  r = await h.call('/vendor/stellar-sdk.min.js', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /javascript/);
  assert.match(r.headers.get('cache-control'), /max-age/);

  // the page's own fonts, with their licence texts beside them: self-hosted (the policy above names no font origin),
  // kept by the browser, and sent as they are (they are compressed already)
  for (const f of ['barlow-condensed-800', 'ibm-plex-sans-latin', 'ibm-plex-sans-latin-ext', 'ibm-plex-mono-500', 'ibm-plex-mono-600']) {
    r = await h.call(`/${f}.woff2`, { headers: { 'accept-encoding': 'gzip, br' } });
    assert.equal(r.status, 200, f);
    assert.equal(r.headers.get('content-type'), 'font/woff2', f);
    assert.match(r.headers.get('cache-control'), /max-age/, f);
    assert.equal(r.headers.get('content-encoding'), null, f);
    assert.equal(r.text.slice(0, 4), 'wOF2', f);
  }
  for (const f of ['ofl-barlow-condensed.txt', 'ofl-ibm-plex.txt']) assert.match((await h.call(`/${f}`)).text, /SIL OPEN FONT LICENSE Version 1\.1/, f);

  // the connected wallet's client, as published on npm (the content security policy allows no other origin)
  r = await h.call('/vendor/varial-sdk.min.js');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /javascript/);
  assert.match(r.headers.get('cache-control'), /max-age/);
  assert.equal(createHash('sha256').update(r.text).digest('hex'), '13b83ece9af439c4cd8eef69e6a0ce41ca3ec386ef588312aa433a897a2dc73c');

  r = await h.call('/sdk/land.mjs');
  assert.equal(r.status, 200);
  assert.ok(!r.text.includes("'@stellar/stellar-sdk'"));
  assert.match(r.text, /from '\.\/stellar-sdk\.mjs'/);
  assert.match(r.text, /export async function submitLanding/);
  r = await h.call('/sdk/stellar-sdk.mjs');
  assert.match(r.text, /globalThis\.StellarSdk/);
  // the page's own checks and the deployment pinned with it
  for (const [p, text] of [
    ['/sdk/circle.mjs', /export const CIRCLE_ERRORS/],
    ['/sdk/deposit-wallet.mjs', /export async function receiveWithWallet/],
    ['/sdk/wallet-signer.mjs', /export function walletSigner/],
    ['/sdk/receipt.mjs', /export function receiptRoute/],
    ['/sdk/wallet.mjs', /export function walletExpect/],
    ['/sdk/page.mjs', /export async function signForLanding/],
    ['/sdk/history.mjs', /export async function readRecentLandings/],
    ['/sdk/measure.mjs', /export async function simulateSignedLanding/],
    ['/deployment.mjs', /export const PINNED/],
  ]) {
    r = await h.call(p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type'), /javascript/, p);
    assert.match(r.text, text, p);
    assert.ok(!r.text.includes("'@stellar/stellar-sdk'"), p);
  }

  for (const p of [
    '/.testnet/gw-relayer.secret',
    '/../.testnet/gw-relayer.secret',
    '/%2e%2e/.testnet/gw-relayer.secret',
    '/..%2f.testnet%2fgw-relayer.secret',
    '/apps/relayer/server.mjs',
    '/deployments/testnet.json',
    '/package.json',
    '/sdk/../../.testnet/gw-relayer.secret',
    '/sdk/iris.mjs',
    '/vendor/stellar-sdk.js.map',
    '/vendor/index.min.js.map',
  ]) {
    const x = await h.call(p);
    assert.equal(x.status, 404, p);
  }
});

test('the served SDK modules find what they import: each other, and every name in the browser shim and the bundle', () => {
  const table = staticTable();
  const shim = readFileSync(table.get('/sdk/stellar-sdk.mjs').file, 'utf8');
  const exported = new Set(/export const \{([^}]+)\}/.exec(shim)[1].split(',').map((s) => s.trim()).filter(Boolean));
  const bundle = readFileSync(table.get('/vendor/stellar-sdk.min.js').file, 'utf8');
  for (const [path, entry] of table) {
    if (!path.startsWith('/sdk/') || path === '/sdk/stellar-sdk.mjs') continue;
    const src = readFileSync(entry.file, 'utf8');
    for (const [, name] of src.matchAll(/ from '\.\/([a-z-]+\.mjs)'/g)) assert.ok(table.has(`/sdk/${name}`), `${path} imports ${name}, which is not served`);
    const m = /import \{([^}]+)\} from '@stellar\/stellar-sdk'/.exec(src);
    if (!m) continue;
    for (const name of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      assert.ok(exported.has(name), `${path} imports ${name}, the shim does not export it`);
    }
  }
  for (const name of exported) assert.ok(bundle.includes(`e.${name}=`), `the browser bundle has no ${name}`);
});

test('every name the page (app.js) imports is exported by the module served at that path', async () => {
  const table = staticTable();
  const app = readFileSync(table.get('/app.js').file, 'utf8');
  const imports = [...app.matchAll(/import \{([^}]+)\} from '([^']+)'/g)];
  assert.ok(imports.length >= 3);
  const paths = imports.map((m) => m[2]);
  for (const p of ['/deployment.mjs', '/sdk/message.mjs', '/sdk/page.mjs']) assert.ok(paths.includes(p), p);
  for (const [, names, path] of imports) {
    const entry = table.get(path);
    assert.ok(entry, `${path} is not served`);
    const mod = await import(entry.file);
    for (const name of names.split(',').map((x) => x.trim()).filter(Boolean)) assert.ok(name in mod, `${path} does not export ${name}`);
  }
});

test('the gzip copy of the bundle is the bundle', async () => {
  const h = harness();
  await h.ready;
  const original = readFileSync(staticTable().get('/vendor/stellar-sdk.min.js').file);
  // fetch() decodes transparently; node:http shows the bytes on the wire
  const raw = await rawRequest(h, { path: '/vendor/stellar-sdk.min.js', headers: { 'accept-encoding': 'gzip' } });
  assert.equal(raw.status, 200);
  assert.equal(raw.headers['content-encoding'], 'gzip');
  assert.ok(raw.body.length < original.length / 3);
  assert.ok(gunzipSync(raw.body).equals(original));
});

/** A request through node:http (no transparent decoding; chunked bodies on demand). */
async function rawRequest(h, { method = 'GET', path, headers = {}, chunks = [] }) {
  await h.ready;
  return new Promise((resolveRes, reject) => {
    const req = http.request({ host: '127.0.0.1', port: h.port(), method, path, headers }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => resolveRes({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on('error', (e) => (e.code === 'ECONNRESET' || e.code === 'EPIPE' ? resolveRes({ status: 413, headers: {}, body: Buffer.alloc(0), reset: true }) : reject(e)));
    for (const c of chunks) req.write(c);
    req.end();
  });
}

// ================================================================ quoted above the tab's own measurement: re-quoted lower
// A quiet 6-hour window let one costly landing set every quote above what honest tabs accept (the
// verifier's ADV2, ADV3b, ADV4b, ADV5, ADV8). Now the tab drops that signature (it never leaves the tab)
// and the relayer re-quotes on the tab's own measurement: every honest visitor lands with at most two
// signatures, at a network fee within 1.5 x what its own tab measured.

const HONEST_FEE = 161_508; // an honest Base Sepolia Circle landing's resource fee (testnet, 2026-12-20)
const CIRCLE_ATT = 'aa'.repeat(65);

/** A page visit with a Circle message from `sourceDomain` (browserLanding, up to MAX_REQUOTES upward). */
async function circleVisit(h, sourceDomain, opts = {}) {
  const kp = Keypair.random();
  return browserLanding(h, kp, { instance: 'circle', message: { messageHex: hex(circleMessage({ recipient: kp.publicKey(), sourceDomain })), attestationHex: CIRCLE_ATT }, requotes: MAX_REQUOTES, ...opts });
}

/**
 * What an honest visitor gets: landed, at most two signatures (dropped ones included), and the network fee
 * the landed terms were priced on within the cap of its own tab's measurement of that landing:
 * max(floor, ceil(1.5 x measured resource fee) + 100 + 223). Returns a summary.
 */
function assertHonest(r, what) {
  assert.equal(r.sub?.status, 200, `${what}: ${r.sub?.text}`);
  assert.ok(r.signatures <= 2, `${what}: ${r.signatures} signatures`);
  const last = r.rounds.at(-1);
  const quoted = BigInt(last.prep.terms.breakdown.networkFeeStroops);
  assert.equal(last.feeCheck.source, 'public-rpc', what);
  const m = last.feeCheck.resourceFee;
  const cap = (m * 150n + 99n) / 100n + 323n;
  assert.ok(quoted <= (cap > 150_000n ? cap : 150_000n), `${what}: quoted ${quoted} above 1.5 x the measured ${m}`);
  assert.equal(r.sub.json.landed.fee, last.prep.terms.fee7, what); // the fee priced on that quote is what was paid
  return { quoted, measured: m, signatures: r.signatures, lowered: r.lowered.length, up: r.asked.length };
}

/** A landing through the relayer's API by a script with no page cap (the SDK path): accepts every upward re-quote. */
async function scriptLanding(h, sourceDomain) {
  const kp = Keypair.random();
  let p = (await h.call('/api/land/prepare', { body: { instance: 'circle', messageHex: hex(circleMessage({ recipient: kp.publicKey(), sourceDomain })), attestationHex: CIRCLE_ATT } })).json;
  for (let i = 0; i <= MAX_REQUOTES; i++) {
    const expect = { ...p.expect, fee: BigInt(p.expect.fee), xlm: BigInt(p.expect.xlm) };
    const [entry] = await signRecipientEntries([p.entryXdr], kp, p.validUntilLedger, PASS, expect);
    const sub = await h.call('/api/land/submit', { body: { session: p.session, signedEntryXdr: entry.toXDR('base64') } });
    if (sub.status === 409 && sub.json.code === 'Requote') {
      p = sub.json;
      continue;
    }
    assert.equal(sub.status, 200, sub.text);
    return sub.json;
  }
  assert.fail('script landing: too many re-quotes');
}

test('re-quoted lower (ADV2, a quiet window): one costly landing alone in the window no longer locks out visitors from any chain', async () => {
  let t = 1_766_200_000_000;
  let fuji = 4 * HONEST_FEE;
  const h = harness({ clock: () => t, history: { circle: REAL_CIRCLE }, rpcOpts: { enforceFee: (_, m) => (m.sourceDomain === 1 ? fuji : HONEST_FEE) }, limits: { landPerIp: [100, 3_600_000] } });
  t += COST_WINDOW_MS + 1000; // the real landings are older than the window, as for the Circle instance on testnet
  // an honest Fuji visitor while Circle extends its entries: quoted at the floor, one upward re-quote on its ask
  const first = await circleVisit(h, 1);
  assertHonest(first, 'first Fuji');
  assert.deepEqual(first.rounds.map((r) => [r.sub.status, r.prep.terms.breakdown.networkFeeStroops]), [[409, '150000'], [200, '807863']]);
  fuji = HONEST_FEE; // Circle's entries are extended: every later landing costs the ordinary amount
  t += COST_REFRESH_MS;
  // the next Base Sepolia visitor is quoted 807,944 from that one landing; its tab measures 161,508 (cap 242,585):
  // the signature is dropped, re-quoted at ceil(1.25 x 161,508) + 323 = 202,208, signed again, landed
  const base = await circleVisit(h, 6);
  assert.equal(base.prep.json.terms.breakdown.networkFeeStroops, '807944');
  assert.deepEqual(assertHonest(base, 'Base Sepolia'), { quoted: 202_208n, measured: 161_508n, signatures: 2, lowered: 1, up: 0 });
  const l = base.lowered[0];
  assert.equal(l.res.status, 200, l.res.text);
  assert.equal(l.measuredResourceFee, 161_508n);
  // the page shows the one line (ui.lowered) with the new terms, and signs them without asking
  assert.deepEqual(base.shown, [{ action: 'sign', text: l.text, session: l.res.json.session }]);
  assert.match(l.text, /^The network costs less right now; new fee \d+\.\d+ USDC, was \d+\.\d+ USDC\.$/);
  const nf = l.res.json.terms.breakdown;
  assert.deepEqual([nf.networkFeeStroops, nf.networkFeeParts.basis, nf.networkFeeParts.hint, nf.networkFeeParts.fromHint], ['202208', 'hint', '161508', '202208']);
  assert.deepEqual(l.res.json.requote, { direction: 'down', attempt: 1, max: MAX_DOWN_REQUOTES, measuredResourceFee: '161508', was: { networkFeeStroops: '807944', fee7: base.prep.json.terms.fee7 } });
  assert.equal(l.res.json.networkFeeHistory.scope, 'wallet-measurement');
  assert.ok(BigInt(l.res.json.terms.fee7) < BigInt(base.prep.json.terms.fee7));
  assert.equal(l.text, `The network costs less right now; new fee ${fmt7(l.res.json.terms.fee7)} USDC, was ${fmt7(base.prep.json.terms.fee7)} USDC.`);
  // the dropped signature never reached the relayer: one submission, one send, at what the network asked
  assert.deepEqual(base.rounds.map((r) => [r.sub.status, r.prep.terms.breakdown.networkFeeStroops]), [[200, '202208']]);
  assert.equal(h.rpcServer.calls.send.at(-1).fee, '161831');
  // the old session is gone
  assert.equal((await h.call('/api/land/submit', { body: { session: base.prep.json.session, signedEntryXdr: l.res.json.entryXdr } })).status, 410);
  // the verifier's other visitors, and 5 h 59 min and 6 h after the costly landing: all land the same way
  const out = {};
  for (const [k, d] of [['fuji1', 1], ['arb3', 3]]) out[k] = assertHonest(await circleVisit(h, d), k);
  t += COST_WINDOW_MS - COST_REFRESH_MS - 2000;
  out.base6_5h59 = assertHonest(await circleVisit(h, 6), '5h59');
  t += 3000;
  out.base6_6h = assertHonest(await circleVisit(h, 6), '6h');
  assert.ok(Object.values(out).every((x) => x.quoted <= 202_289n), JSON.stringify(out, (_, v) => (typeof v === 'bigint' ? String(v) : v)));
  assert.equal(h.rpcServer.calls.send.length, 6);
  assert.ok(h.logs.some((x) => /the wallet measured a resource fee of 161508 stroops; quoted 807944, re-quoted lower$/.test(x)), h.logs.join('\n'));
  // the log says what a hinted quote was priced on, not a recent cost it did not use
  assert.ok(h.logs.some((x) => /network fee 202208 \(hint; 1\.25 x the resource fee 161508 the wallet measured for this landing; the recent cost does not count, floor 150000,/.test(x)), h.logs.join('\n'));
  assert.ok(!h.logs.some((x) => /hint; recent cost/.test(x)));
  assert.ok(h.logs.some((x) => /network fee 807863 \(asked; 1\.25 x the resource fee 646032 the network asked for this landing at submit; the recent cost does not count,/.test(x)));
});

test('re-quoted lower (ADV3b, ADV4b): two points in the window, and the window edge three minutes after the ordinary landings expire', async () => {
  // ADV3b: an empty history; one ordinary Base Sepolia landing, one costly Fuji landing; then visitors
  // from chains with no landing come first
  let t = 1_766_300_000_000;
  let fuji = 4 * HONEST_FEE;
  let h = harness({ clock: () => t, rpcOpts: { enforceFee: (_, m) => (m.sourceDomain === 1 ? fuji : HONEST_FEE) }, limits: { landPerIp: [100, 3_600_000] } });
  const a = assertHonest(await circleVisit(h, 6), 'a');
  const b = assertHonest(await circleVisit(h, 1), 'b');
  assert.deepEqual([a.up, a.lowered, b.up, b.lowered], [1, 0, 1, 0]); // each quoted low first: one upward re-quote
  fuji = HONEST_FEE;
  t += COST_REFRESH_MS;
  const r = {};
  for (const [k, d] of [['arb3', 3], ['eth0', 0], ['fuji1', 1], ['base6', 6], ['arb3_after', 3]]) r[k] = assertHonest(await circleVisit(h, d), `ADV3b ${k}`);
  // arb3, eth0 and fuji1 were all refused at 807,944 (cap 242,585). Now arb3 is re-quoted lower once and
  // lands; its landing is the window's third point, so the median, and every later quote, is ordinary again
  assert.deepEqual([r.arb3.lowered, r.arb3.quoted], [1, 202_208n]);
  assert.ok([r.eth0, r.fuji1, r.base6, r.arb3_after].every((x) => x.lowered === 0 && x.up === 0 && x.signatures === 1 && x.quoted === 202_289n));

  // ADV4b: three ordinary landings, a costly one 1 h before they leave the window, an ordinary visitor;
  // three minutes after the three expire the window is [costly, ordinary]: quoted 807,944, re-quoted lower
  t = 1_766_400_000_000;
  fuji = 4 * HONEST_FEE;
  h = harness({ clock: () => t, rpcOpts: { enforceFee: (_, m) => (m.sourceDomain === 1 ? fuji : HONEST_FEE) }, limits: { landPerIp: [100, 3_600_000] } });
  for (let i = 0; i < 3; i++) await scriptLanding(h, 6);
  t += 4 * 3_600_000 + 58 * 60_000;
  await scriptLanding(h, 1);
  fuji = HONEST_FEE;
  t += 3_600_000;
  const now3 = assertHonest(await circleVisit(h, 3), 'ADV4b now3');
  assert.equal(now3.lowered, 0);
  t += 3 * 60_000;
  // the verifier saw domains 0, 2 and 6 all refused here; now the first is re-quoted lower and lands, and its
  // landing makes the window's median ordinary again for the next ones
  const later0 = await circleVisit(h, 0);
  assert.equal(later0.prep.json.terms.breakdown.networkFeeStroops, '807944');
  assert.deepEqual(assertHonest(later0, 'ADV4b later 0'), { quoted: 202_208n, measured: 161_508n, signatures: 2, lowered: 1, up: 0 });
  for (const d of [2, 6]) assert.deepEqual(assertHonest(await circleVisit(h, d), `ADV4b later ${d}`), { quoted: 202_289n, measured: 161_508n, signatures: 1, lowered: 0, up: 0 });
});

test('re-quoted lower (ADV5, ADV8): an attacker landing for real at 1.2-4x, or one landing 21% above the rest, prices no honest visitor out', async () => {
  for (const honestInWindow of [0, 1, 3, 5]) {
    for (const factor of [1.2, 1.5, 4]) {
      let t = 1_766_500_000_000;
      let cost = HONEST_FEE;
      const h = harness({ clock: () => t, rpcOpts: { enforceFee: () => cost }, limits: { landPerIp: [100, 3_600_000] } });
      for (let i = 0; i < honestInWindow; i++) await scriptLanding(h, 6);
      for (let k = 1; k <= 3; k++) {
        cost = Math.round(HONEST_FEE * factor);
        await scriptLanding(h, 6); // the attacker's landing, paid at its own re-quoted price
        cost = HONEST_FEE;
        t += COST_REFRESH_MS;
        assertHonest(await circleVisit(h, 6), `ADV5 honest ${honestInWindow}, x${factor}, attacker landing ${k}`);
      }
    }
  }
  // ADV8: an empty window, one script landing 21% above the next ones (a rent step, a costlier path)
  let t = 1_766_700_000_000;
  let cost = HONEST_FEE;
  const h = harness({ clock: () => t, history: { circle: REAL_CIRCLE }, rpcOpts: { enforceFee: () => cost }, limits: { landPerIp: [100, 3_600_000] } });
  t += COST_WINDOW_MS + 1;
  cost = Math.round(1.21 * HONEST_FEE);
  await scriptLanding(h, 6);
  cost = HONEST_FEE;
  t += COST_REFRESH_MS;
  const v6 = await circleVisit(h, 6);
  assert.equal(v6.prep.json.terms.breakdown.networkFeeStroops, '244685'); // was refused against a cap of 242,585
  assert.deepEqual(assertHonest(v6, 'ADV8 v6'), { quoted: 202_208n, measured: 161_508n, signatures: 2, lowered: 1, up: 0 });
  assertHonest(await circleVisit(h, 1), 'ADV8 v1');
});

test('POST /api/land/requote: once per landing, only lower, at the session price, 3 re-quotes in all; a low measurement only brings an upward re-quote', async () => {
  // the relayer quotes 175,000 from its last landing (140,000); the network asks 135,552
  let price = '0.1200000';
  const h = harness({ history: { rehearsal: [140_000] }, price: { get: async () => ({ xlmUsd: price, source: 'env', fetchedAt: null, label: 'test' }) }, limits: { landPerIp: [1, 3_600_000] } });
  const prepOne = async (kp = Keypair.random()) => {
    const raw = (await h.call('/api/rehearsal/message', { body: { recipient: kp.publicKey() } })).json;
    const p = await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: raw.messageHex, attestationHex: raw.attestationHex } });
    assert.equal(p.status, 200, p.text);
    return { kp, p: p.json };
  };
  const requote = (session, measuredResourceFee) => h.call('/api/land/requote', { body: { session, measuredResourceFee } });
  const signAndSubmit = async (kp, p) => {
    const expect = { ...p.expect, fee: BigInt(p.expect.fee), xlm: BigInt(p.expect.xlm) };
    const [entry] = await signRecipientEntries([p.entryXdr], kp, p.validUntilLedger, PASS, expect);
    return h.call('/api/land/submit', { body: { session: p.session, signedEntryXdr: entry.toXDR('base64') } });
  };
  const { kp, p } = await prepOne();
  assert.equal(p.terms.breakdown.networkFeeStroops, '175000');
  // malformed measurements and unknown sessions
  for (const bad of ['0', '-1', 'abc', '1.5', '1e5', '0100', 1.5, -3, 0, null, '1'.repeat(16)]) {
    const r = await requote(p.session, bad);
    assert.deepEqual([r.status, r.json.code], [400, 'BadMeasurement'], String(bad));
  }
  assert.equal((await requote('nope', '135229')).status, 410);
  // not lower: ceil(1.25 x 150,000) + 323 = 187,823 is above 175,000: refused, the session stays usable
  let r = await requote(p.session, '150000');
  assert.deepEqual([r.status, r.json.code, r.json.quoted, r.json.fromMeasurement], [409, 'NotLower', '175000', '187823']);
  // the XLM price moves between prepare and the re-quote: the re-quote keeps the session's price, so only
  // the network fee and the fee go down
  price = '0.2000000';
  r = await requote(p.session, '135229');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.terms.breakdown.networkFeeStroops, r.json.terms.breakdown.price.xlmUsd, r.json.requote.attempt], ['169360', '0.1200000', 1]); // ceil(1.25 x 135,229) + 323
  assert.ok(BigInt(r.json.terms.fee7) < BigInt(p.terms.fee7));
  // once per landing: the new session cannot be re-quoted lower again, the old one is gone
  assert.deepEqual([(await requote(r.json.session, '1000')).json.code, (await requote(p.session, '1000')).status], ['NoMoreRequotes', 410]);
  // the landing counts once for the rate limit (1 an hour here), when it is sent
  const sub = await signAndSubmit(kp, r.json);
  assert.equal(sub.status, 200, sub.text);
  assert.equal(h.rpcServer.calls.send.at(-1).fee, '135552');
  const nextRaw = (await h.call('/api/rehearsal/message', { body: { recipient: Keypair.random().publicKey() } })).json;
  const second = await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: nextRaw.messageHex, attestationHex: nextRaw.attestationHex } });
  assert.deepEqual([second.status, second.json.code], [429, 'RateLimited']); // told before signing
  // a landed session is gone
  assert.equal((await requote(r.json.session, '1000')).json.code, 'SessionExpired');

  // re-quoted upward at submit (the landing counted then), then lower on a new measurement: not counted again
  const h2 = harness({ history: { rehearsal: [140_000] }, rpcOpts: { enforceFee: (i) => [200_000, 150_000][i] }, limits: { landPerIp: [1, 3_600_000] } });
  const kp2 = Keypair.random();
  const raw2 = (await h2.call('/api/rehearsal/message', { body: { recipient: kp2.publicKey() } })).json;
  let p2 = (await h2.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: raw2.messageHex, attestationHex: raw2.attestationHex } })).json;
  const sign2 = async (pp) => {
    const expect = { ...pp.expect, fee: BigInt(pp.expect.fee), xlm: BigInt(pp.expect.xlm) };
    const [entry] = await signRecipientEntries([pp.entryXdr], kp2, pp.validUntilLedger, PASS, expect);
    return h2.call('/api/land/submit', { body: { session: pp.session, signedEntryXdr: entry.toXDR('base64') } });
  };
  const up = await sign2(p2);
  assert.deepEqual([up.status, up.json.code], [409, 'Requote']);
  p2 = up.json;
  const down = await h2.call('/api/land/requote', { body: { session: p2.session, measuredResourceFee: '150000' } });
  assert.deepEqual([down.status, down.json.terms.breakdown.networkFeeStroops, down.json.requote.attempt], [200, '187823', 1], down.text);
  const landed2 = await sign2(down.json);
  assert.equal(landed2.status, 200, landed2.text);
  assert.equal(h2.rpcServer.calls.send.at(-1).fee, '150323');
});

test('a measurement given too low: quoted with no floor, then re-quoted upward on what the network asks; at most 3 re-quotes in all', async () => {
  // the network asks 160,000, then 210,000, 270,000: the hinted quote (1,573) is far too low
  const h = harness({ history: { rehearsal: [140_000] }, rpcOpts: { enforceFee: (i) => [160_000, 210_000, 270_000][i] - 323 } });
  const kp = Keypair.random();
  const raw = (await h.call('/api/rehearsal/message', { body: { recipient: kp.publicKey() } })).json;
  let p = (await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: raw.messageHex, attestationHex: raw.attestationHex } })).json;
  const r = await h.call('/api/land/requote', { body: { session: p.session, measuredResourceFee: '1000' } });
  assert.deepEqual([r.status, r.json.terms.breakdown.networkFeeStroops, r.json.terms.breakdown.networkFeeParts.basis], [200, '1573', 'hint']); // no floor on a hinted quote
  p = r.json;
  const subs = [];
  for (let i = 0; i < 4; i++) {
    const expect = { ...p.expect, fee: BigInt(p.expect.fee), xlm: BigInt(p.expect.xlm) };
    const [entry] = await signRecipientEntries([p.entryXdr], kp, p.validUntilLedger, PASS, expect);
    const sub = await h.call('/api/land/submit', { body: { session: p.session, signedEntryXdr: entry.toXDR('base64') } });
    subs.push([sub.status, sub.json.code, p.terms.breakdown.networkFeeStroops]);
    if (sub.status !== 409) break;
    p = sub.json;
  }
  // one downward and two upward re-quotes, each on its own ask (ceil(1.25 x 159,677) + 323; then 262,420 lowered
  // to the history ceiling, 1.5 x 140,000, which covers the ask of 210,000), then the third upward ask is
  // refused: 3 in all, nothing sent
  assert.deepEqual(subs, [[409, 'Requote', '1573'], [409, 'Requote', '199920'], [503, 'NetworkFeeAboveQuote', '210000']]);
  assert.equal(MAX_TOTAL_REQUOTES, 3);
  assert.equal(h.rpcServer.calls.send.length, 0);
  // the page: an upward re-quote never comes back down, and a history cap (its RPC down) gives no measurement
  // to re-quote on: that refusal stands, as before
  const h2 = harness({ history: { rehearsal: [140_000] }, rpcOpts: { enforceFee: 100_000 } });
  const rpc = fakePublicRpc(h2.rpcServer);
  rpc.down();
  const down = await browserLanding(h2, Keypair.random(), { rpc, requotes: 2 }).catch((e) => e);
  assert.equal(down.sub?.status, 200); // 175,000 is within the history cap 210,000: landed, nothing lowered
});

/** The tab's own RPC measures `costs[n]` for its n-th measurement (the last one from then on); returns the list measured. */
function tabCosts(rpc, costs) {
  const seen = [];
  rpc.cost(() => {
    const v = costs[seen.length] ?? costs.at(-1);
    seen.push(v);
    return v;
  });
  return seen;
}
const capFor = (m) => {
  const c = (BigInt(m) * 150n + 99n) / 100n + 323n;
  return c > 150_000n ? c : 150_000n;
};

test('re-quoted upward after a lower re-quote (the verifier F1): priced on this landing\'s own ask, never on the costly recent cost; lands', async () => {
  // one costly chain's landings set the window (807,944 x 3): quoted 1,009,930, lowered on the tab's measurement
  // to 202,208; the network then asks 1.3 x that measurement at submit. The upward re-quote used to come out at
  // 1.25 x the recent cost again (1,009,930), which the tab refuses without asking: the landing never landed.
  const M = HONEST_FEE;
  const h = harness({ history: { circle: [807_944, 807_944, 807_944] }, limits: { landPerIp: [100, 3_600_000] } });
  h.rpcServer.st.enforceFee = 209_960; // round(1.3 x 161,508)
  const rpc = fakePublicRpc(h.rpcServer);
  const seen = tabCosts(rpc, [M, 177_659, 209_960]); // the tab: M at first, 1.1 M, then 1.3 M from the 409 on
  const r = await circleVisit(h, 6, { rpc });
  assert.equal(r.sub.status, 200, r.sub.text);
  // quoted from history, lowered on the tab's measurement, re-quoted upward on the network's own ask:
  // ceil(1.25 x 209,960) + 323 = 262,773 (the ceiling, 1.5 x 807,944, does not come into it)
  assert.equal(r.prep.json.terms.breakdown.networkFeeStroops, '1009930');
  assert.deepEqual(r.lowered.map((x) => [x.measuredResourceFee, x.res.json.terms.breakdown.networkFeeStroops]), [[161_508n, '202208']]);
  assert.deepEqual(r.rounds.map((x) => [x.sub.status, x.prep.terms.breakdown.networkFeeStroops]), [[409, '202208'], [200, '262773']]);
  const up = r.rounds[1].prep.terms.breakdown.networkFeeParts;
  assert.deepEqual([up.basis, up.asked, up.recentCost], ['asked', '209960', '807944']);
  assert.equal(r.rounds[0].sub.json.networkFeeHistory.scope, 'this-landing');
  // the tab measured the released entry again on the 409 (209,960: cap 315,263) and asked once
  assert.deepEqual(seen, [M, 177_659, 209_960, 209_960]);
  assert.deepEqual(r.asked.map((d) => [d.quoted, d.cap]), [[262_773n, 315_263n]]);
  assert.match(r.asked[0].text, /measured the landing again at 0\.0210283 XLM/);
  // three signatures in all (one dropped in the tab, two submitted); sent once, at what the network asks
  assert.equal(r.signatures, 3);
  assert.deepEqual(h.rpcServer.calls.send.map((t) => t.fee), ['210283']);
  assert.ok(h.logs.some((x) => /network fee 262773 \(asked; 1\.25 x the resource fee 209960 the network asked for this landing at submit; the recent cost does not count,/.test(x)));
  // the control (a window of ordinary landings) lands the same way at the same upward quote
  const c = harness({ history: { circle: [205_000, 205_000, 205_000] }, limits: { landPerIp: [100, 3_600_000] } });
  c.rpcServer.st.enforceFee = 209_960;
  const crpc = fakePublicRpc(c.rpcServer);
  tabCosts(crpc, [M, 177_659, 209_960]);
  const cr = await circleVisit(c, 6, { rpc: crpc });
  assert.deepEqual(cr.rounds.map((x) => [x.sub.status, x.prep.terms.breakdown.networkFeeStroops]), [[409, '202208'], [200, '262773']]);
});

test('on a 409 the tab measures the released entry again: a cost that rose since it signed is asked about, not refused; the nodes-apart limit (1.25x) holds', async () => {
  // no landings: quoted at the floor (150,000). The tab measured 150,000 when it signed (cap 225,323), and the
  // network asks 200,000 at submit: re-quoted at ceil(1.25 x 200,000) + 323 = 250,323, above that old cap
  const h = harness({ rpcOpts: { enforceFee: 200_000 } });
  const rpc = fakePublicRpc(h.rpcServer);
  const seen = tabCosts(rpc, [150_000, 200_000]);
  const r = await browserLanding(h, Keypair.random(), { rpc, requotes: 2 });
  assert.equal(r.sub.status, 200, r.sub.text);
  assert.deepEqual(seen, [150_000, 200_000, 200_000]); // signed, measured again on the 409, signed again
  assert.deepEqual([r.rounds[0].feeCheck.cap, r.rounds[0].remeasured.cap, r.rounds[0].remeasured.measured], [225_323n, 300_323n, 200_323n]);
  assert.deepEqual(r.asked.map((d) => [d.action, d.quoted, d.cap]), [['ask', 250_323n, 300_323n]]);
  // without a fresh measurement (the re-measure finds the RPC unreachable: getHealth and the signing simulation
  // answered, the third call and its one retry do not) the signing measurement's cap stands: refused without asking, nothing
  // sent, and nothing asked for a lower quote either (that needs a fresh measurement)
  const h2 = harness({ rpcOpts: { enforceFee: 200_000 } });
  const rpc2 = fakePublicRpc(h2.rpcServer);
  tabCosts(rpc2, [150_000, 200_000]);
  let n = 0;
  const off = async (url, init) => (n++ >= 2 ? Promise.reject(new TypeError('fetch failed')) : rpc2.fetchImpl(url, init));
  const refused = await browserLanding(h2, Keypair.random(), { rpc: { ...rpc2, fetchImpl: off }, requotes: 2 }).catch((e) => e);
  assert.deepEqual([refused.code, refused.quoted, refused.cap, refused.requote, refused.released], ['NetworkFeeAboveCheck', 250_323n, 225_323n, true, 1]);
  assert.match(refused.message, /but this tab could not measure the landing again and falls back to its measurement from signing, 0\.0150323 XLM and accepts up to 0\.0225323 XLM\. Not asking you to sign/);
  assert.equal(n, 4);
  assert.equal(h2.rpcServer.calls.send.length, 0);
  assert.equal(h2.bodies.filter((b) => b.includes('"direction":"down"')).length, 0);
  // the relayer's node and the tab's read the same landing apart: an upward re-quote (1.25 x the relayer's
  // reading) is asked about while it is within 1.5 x the tab's own, i.e. up to 1.2 x apart; above that the tab
  // has the 409's terms re-quoted on its fresh measurement (1.25 x it: one more signature, asked about since it
  // costs more than the floor quote signed first), which covers what the relayer's node asks up to 1.25 x
  // apart; above that the next 409 is refused (one lower re-quote per landing), nothing sent
  const apart = async (relayerReads) => {
    const x = harness({ rpcOpts: { enforceFee: relayerReads } });
    const xr = fakePublicRpc(x.rpcServer);
    tabCosts(xr, [150_000]);
    const out = await browserLanding(x, Keypair.random(), { rpc: xr, requotes: 2 }).catch((e) => e);
    return [out.sub?.status ?? out.code, x.rpcServer.calls.send.length, out.rounds?.length ?? out.released, x.bodies.filter((b) => b.includes('"direction":"down"')).length];
  };
  assert.deepEqual(await apart(180_000), [200, 1, 2, 0]); // ceil(1.25 x 180,000) + 323 = 225,323 = the tab's cap
  assert.deepEqual(await apart(180_001), [200, 1, 2, 1]); // 225,325: re-quoted on 150,000 at 187,823, which covers 180,324
  assert.deepEqual(await apart(187_500), [200, 1, 2, 1]); // 187,823 covers 187,500 + 323 exactly
  assert.deepEqual(await apart(187_501), ['NetworkFeeAboveCheck', 0, 2, 1]); // the second 409 (234,700) is refused
});

test('a lower re-quote after an upward one is refused by the relayer (once per landing), even from a page that would ask twice', async () => {
  // quoted from a costly window, lowered once, re-quoted upward at submit; the tab then measures far less
  // and (allowed 2 here) asks for a second lower re-quote: the relayer refuses it (NoMoreRequotes), so the
  // page refuses the landing without sending anything
  const M = HONEST_FEE;
  const h = harness({ history: { circle: [807_944, 807_944, 807_944] } });
  h.rpcServer.st.enforceFee = 209_960;
  const rpc = fakePublicRpc(h.rpcServer);
  tabCosts(rpc, [M, 177_659, 209_960, 129_206]);
  await assert.rejects(circleVisit(h, 6, { rpc, down: 2 }), (e) => e.code === 'NetworkFeeAboveCheck' && /asked for a lower quote, the relayer did not give one \(this landing was already re-quoted lower/.test(e.message));
  assert.equal(h.rpcServer.calls.send.length, 0);
  const lower = h.bodies.map((b) => JSON.parse(b)).filter((b) => b.code === 'NoMoreRequotes');
  assert.deepEqual(lower.map((b) => [b.requotes, b.down]), [[1, 1]]);
});

test('landFlow refuses a relayer whose config is too old for its checks (no lower re-quote) before asking it anything', async () => {
  const h = harness({});
  await h.ready;
  const config = (await h.call('/api/config')).json;
  assert.equal(config.feePolicy.maxDownRequotes, MAX_DOWN_REQUOTES);
  const kp = Keypair.random();
  const raw = (await h.call('/api/rehearsal/message', { body: { recipient: kp.publicKey() } })).json;
  const m = rehearsalMessageFor(raw, kp.publicKey(), { amount6: rehearsalAmount6() });
  const calls = [];
  const api = async (path, body) => (calls.push(path), relayerApi({ base: `http://127.0.0.1:${h.port()}` })(path, body));
  const { maxDownRequotes, ...old } = config.feePolicy;
  for (const stale of [{ ...config, feePolicy: old }, { ...config, price: undefined }]) {
    await assert.rejects(
      landFlow({ m, config: stale, kp, pinned: PINNED, api, confirm: async () => true, fetchImpl: h.horizon.fetchImpl }),
      (e) => e.code === 'StaleRelayer' && /restart it to land; nothing was signed/.test(e.message),
    );
  }
  await assert.rejects(landFlow({ m, config: { ...config, relayer: Keypair.random().publicKey() }, kp, pinned: PINNED, api, confirm: async () => true }), (e) => e.code === 'ConfigMismatch');
  assert.deepEqual(calls, []);
  // what the page sends where: prepare, then submit, through the relayer's API (LAND_PATHS)
  const ok = await landFlow({ m, config, kp, pinned: PINNED, api, confirm: async () => true, fetchImpl: h.horizon.fetchImpl, rpcFetch: fakePublicRpc(h.rpcServer).fetchImpl, priceCheck: async () => ({ note: '' }) });
  assert.deepEqual([calls, ok.rounds.length, typeof ok.landed.hash], [['/api/land/prepare', '/api/land/submit'], 1, 'string']);
});

test('POST /api/land/requote boundaries: NotLower at exactly the quote, the prepare limit, a used session', async () => {
  // 1.25 x 139,741 + 323 rounds up to exactly the quote (175,000): not lower; 139,740 gives 174,998
  const h = harness({ history: { rehearsal: [140_000] }, limits: { preparePerIp: [3, 3_600_000] } });
  const prep = async (hh) => {
    const kp = Keypair.random();
    const raw = (await hh.call('/api/rehearsal/message', { body: { recipient: kp.publicKey() } })).json;
    return (await hh.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: raw.messageHex, attestationHex: raw.attestationHex } })).json;
  };
  const p = await prep(h);
  assert.equal(p.terms.breakdown.networkFeeStroops, '175000');
  const at = await h.call('/api/land/requote', { body: { session: p.session, measuredResourceFee: '139741' } });
  assert.deepEqual([at.status, at.json.code, at.json.fromMeasurement], [409, 'NotLower', '175000']);
  const below = await h.call('/api/land/requote', { body: { session: p.session, measuredResourceFee: '139740' } });
  assert.deepEqual([below.status, below.json.terms.breakdown.networkFeeStroops], [200, '174998']);
  // a lower re-quote is a prepare: it takes a prepare slot (3 an hour here: two prepares and one re-quote)
  const p2 = await prep(h);
  const limited = await h.call('/api/land/requote', { body: { session: p2.session, measuredResourceFee: '100000' } });
  assert.deepEqual([limited.status, limited.json.code], [429, 'RateLimited']);
  // ... and the page's refusal stands when it gets none
  const h3 = harness({ history: { rehearsal: [807_944] }, limits: { preparePerIp: [1, 3_600_000] } });
  await assert.rejects(browserLanding(h3, Keypair.random(), { requotes: 2 }), (e) => e.code === 'NetworkFeeAboveCheck' && /the relayer did not give one \(too many landings prepared from this address \(1 an hour\)/.test(e.message));
  assert.equal(h3.rpcServer.calls.send.length, 0);
  // a session already submitted (its enforcing simulation failed, so it is kept, used) is never re-quoted
  const h4 = harness({ rpcOpts: { enforceError: 'HostError: Error(Contract, #107)' } });
  const p4 = await prep(h4);
  const s4 = h4.app.sessions.get(p4.session);
  s4.used = true; // as submit leaves it once the enforcing simulation refused it
  const used = await h4.call('/api/land/requote', { body: { session: p4.session, measuredResourceFee: '1000' } });
  assert.deepEqual([used.status, used.json.code], [409, 'SessionUsed']);
});

test('the public RPC unreachable end to end: the history cap refuses an over-quote and nothing asks for a lower one (there is no measurement)', async () => {
  // the relayer quotes 1,009,930 from a costly window; the page's own Horizon shows none of its landings, so
  // without its RPC the tab accepts up to the floor x 2 (300,000): refused in the tab, never re-quoted lower
  const h = harness({ history: { circle: [807_944, 807_944, 807_944] } });
  const rpc = fakePublicRpc(h.rpcServer);
  rpc.down();
  const pageHorizon = fakeHorizon({ latestLedger: () => h.rpcServer.st.latestLedger });
  const kp = Keypair.random();
  const message = { messageHex: hex(circleMessage({ recipient: kp.publicKey(), sourceDomain: 6 })), attestationHex: CIRCLE_ATT };
  await h.ready;
  const calls = [];
  const api = relayerApi({ base: `http://127.0.0.1:${h.port()}`, fetchImpl: async (u, i) => (calls.push(new URL(u).pathname), fetch(u, i)) });
  const config = (await h.call('/api/config')).json;
  const m = circleMessageFor({ ...message, recipient: kp.publicKey(), pinned: PINNED });
  await assert.rejects(
    landFlow({ m, config, kp, pinned: PINNED, api, confirm: async () => true, fetchImpl: pageHorizon.fetchImpl, rpcFetch: rpc.fetchImpl, priceCheck: async () => ({ note: '' }) }),
    (e) => e.code === 'NetworkFeeAboveCheck' && e.quoted === 1_009_930n && e.cap === 300_000n && e.source === 'horizon-history' && e.resourceFee === null && /could not be reached/.test(e.message),
  );
  assert.deepEqual(calls, ['/api/land/prepare']);
  assert.equal(h.rpcServer.calls.send.length, 0);
});

test('startRelayer: an "Account not found" for the relayer\'s own account is read again (a lagging RPC node); for any other account it is the answer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relayer-lag-'));
  const reads = new Map();
  const entry = (kp) =>
    xdr.LedgerEntryData.account(
      new xdr.AccountEntry({ accountId: kp.xdrAccountId(), balance: 100_000_000n, seqNum: 42n, numSubEntries: 0, inflationDest: null, flags: 0, homeDomain: '', thresholds: Buffer.from([1, 0, 0, 0]), signers: [], ext: xdr.AccountEntryExt.v0() }),
    );
  // one RPC node lags: the first read of any account finds nothing, later ones find the relayer's
  const stub = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const q = JSON.parse(body);
    const key = q.params?.keys?.[0];
    const n = (reads.get(key) ?? 0) + 1;
    reads.set(key, n);
    let result;
    try {
      result = q.method === 'getLedgerEntries' ? { latestLedger: 5000, entries: n > 1 ? [{ key, xdr: entry(relayerKp).toXdr('base64'), lastModifiedLedgerSeq: 4000 }] : [] } : undefined;
    } catch (e) {
      result = undefined;
      q.method = String(e.message);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result ? { jsonrpc: '2.0', id: q.id, result } : { jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'method not found' } }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  let r;
  try {
    const secretFile = join(dir, 'relayer.secret');
    writeFileSync(secretFile, `${relayerKp.secret()}\n`, { mode: 0o600 });
    const rehearsalFile = join(dir, 'relayer2.secret');
    writeFileSync(rehearsalFile, `${rehearsalKp.secret()}\n`, { mode: 0o600 });
    const deploymentsFile = join(dir, 'deployments.json');
    writeFileSync(deploymentsFile, JSON.stringify(DEPLOYMENTS));
    r = await startRelayer({ env: { PORT: '0', HOST: '127.0.0.1', XLM_USD: '0.12', RPC_URL: `http://127.0.0.1:${stub.address().port}`, HORIZON_URL: 'http://127.0.0.1:9', AUTO_TOPUP: '0', RELAYER_SECRET_FILE: secretFile, REHEARSAL_RELAYER_SECRET_FILE: rehearsalFile, DEPLOYMENTS_FILE: deploymentsFile }, log: () => {} });
    const acct = await r.rpcServer.getAccount(RELAYER);
    assert.equal(acct.sequenceNumber(), '42');
    const other = Keypair.random().publicKey();
    await assert.rejects(r.rpcServer.getAccount(other), /Account not found/);
    assert.deepEqual([...reads.values()].sort(), [1, 2]); // the relayer's read twice, the other once
  } finally {
    await r?.close();
    await new Promise((ok) => stub.close(ok));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("makeCostHistory: the relayer's own landings are kept newest first, 4 x 10 of them per contract (older ones drop out)", async () => {
  const t = 1_766_000_000_000;
  const empty = fakeHorizon();
  empty.accounts.set(RELAYER, horizonAccount(RELAYER)); // an account with no transactions on Horizon
  const costs = makeCostHistory({ horizonUrl: 'https://horizon-testnet.stellar.org', relayer: RELAYER, contracts: [CIRCLE.contract], networkPassphrase: PASS, floor: NETWORK_FEE_FLOOR, fetchImpl: empty.fetchImpl, now: () => t });
  const hash = (i) => i.toString(16).padStart(64, '0');
  // 3 landings from Fuji (domain 1), then 37 from Base Sepolia: all 40 kept, Fuji's three still count
  for (let i = 1; i <= 3; i++) assert.equal(costs.landed(CIRCLE.contract, { ledger: i, maxFee: 600_000n, hash: hash(i), sourceDomain: 1 }), true);
  for (let i = 4; i <= 40; i++) costs.landed(CIRCLE.contract, { ledger: i, maxFee: 160_000n, hash: hash(i), sourceDomain: 6 });
  let q = await costs.quoteInputs(CIRCLE.contract, 1);
  assert.deepEqual([q.scope, q.domainLandings, q.recentCost], ['domain', 3, 600_000n]);
  // 5 more, each dearer: the oldest five (Fuji's three among them) drop out; the newest 10 decide
  for (let i = 41; i <= 45; i++) costs.landed(CIRCLE.contract, { ledger: i, maxFee: 160_000n + BigInt(i - 40) * 10_000n, hash: hash(i), sourceDomain: 6 });
  q = await costs.quoteInputs(CIRCLE.contract, 1);
  assert.deepEqual([q.scope, q.domainLandings, q.instanceLandings], ['instance', 0, 10]);
  // newest 10: 210,000 200,000 190,000 180,000 170,000 and five at 160,000: upper median (5th highest) 170,000
  assert.deepEqual([q.recentCost, q.highestLanded, q.landings], [170_000n, 210_000n, 10]);
  // a landing reported late (a lower ledger) still takes its place by ledger, not by arrival
  costs.landed(CIRCLE.contract, { ledger: 2, maxFee: 900_000n, hash: hash(99), sourceDomain: 6 });
  assert.equal((await costs.quoteInputs(CIRCLE.contract, 6)).highestLanded, 210_000n);
});

test('startRelayer: the settings come from the environment (TRUST_PROXY, the deployment, the key, the page pin)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relayer-env-'));
  const started = [];
  try {
    const secretFile = join(dir, 'relayer.secret');
    writeFileSync(secretFile, `${relayerKp.secret()}\n`, { mode: 0o600 });
    const rehearsalFile = join(dir, 'relayer2.secret');
    writeFileSync(rehearsalFile, `${rehearsalKp.secret()}\n`, { mode: 0o600 });
    const deploymentsFile = join(dir, 'deployments.json');
    writeFileSync(deploymentsFile, JSON.stringify(DEPLOYMENTS));
    const pinFile = join(dir, 'pin.mjs');
    writeFileSync(pinFile, 'export const PINNED = Object.freeze({ local: Object.freeze({ note: "a local pin" }) });\n');
    const env = (extra) => ({ PORT: '0', HOST: '127.0.0.1', XLM_USD: '0.12', RPC_URL: 'http://127.0.0.1:9', HORIZON_URL: 'http://127.0.0.1:9', AUTO_TOPUP: '0', RELAYER_SECRET_FILE: secretFile, REHEARSAL_RELAYER_SECRET_FILE: rehearsalFile, DEPLOYMENTS_FILE: deploymentsFile, ...extra });
    const run = async (extra) => {
      const r = await startRelayer({ env: env(extra), log: () => {}, overrides: { limits: { rehearsalPerIp: [1, 3_600_000] } } });
      started.push(r);
      const ask = (xff) => fetch(`${r.url}api/rehearsal/message`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': xff }, body: JSON.stringify({ recipient: Keypair.random().publicKey() }) }).then((x) => x.status);
      return { r, statuses: [await ask('1.1.1.1'), await ask('2.2.2.2'), await ask('9.9.9.9, 1.1.1.1')] };
    };
    // TRUST_PROXY=1: each address the proxy appended has its own limit (1 here); what a client wrote to its left is ignored
    const behind = await run({ TRUST_PROXY: '1', PIN_FILE: pinFile });
    assert.deepEqual(behind.statuses, [200, 200, 429]);
    assert.match(behind.r.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const config = await (await fetch(`${behind.r.url}api/config`)).json();
    assert.deepEqual([config.relayer, config.instances.circle.relayer, config.instances.rehearsal.relayer, config.price.xlmUsd, config.price.source], [RELAYER, RELAYER, RELAYER_R, '0.1200000', 'env']);
    // PIN_FILE: the page's /deployment.mjs is that file; without it, the published apps/web/deployment.mjs
    assert.equal(await (await fetch(`${behind.r.url}deployment.mjs`)).text(), readFileSync(pinFile, 'utf8'));
    // unset: the socket address for everyone, whatever X-Forwarded-For says
    const direct = await run({});
    assert.deepEqual(direct.statuses, [200, 429, 429]);
    assert.equal(await (await fetch(`${direct.r.url}deployment.mjs`)).text(), readFileSync(join(ROOT, 'apps/web/deployment.mjs'), 'utf8'));
    // a TRUST_PROXY that is not a count of proxies, or a key that is not an instance's relayer, stops the start
    await assert.rejects(startRelayer({ env: env({ TRUST_PROXY: 'yes' }), log: () => {} }), /TRUST_PROXY must be the number of trusted proxies/);
    writeFileSync(deploymentsFile, JSON.stringify({ ...DEPLOYMENTS, landing: { ...CIRCLE, relayer: Keypair.random().publicKey() } }));
    await assert.rejects(startRelayer({ env: env({}), log: () => {} }), /the relayer key for the circle instance does not match deployments landing\.relayer/);
    // the rehearsal instance's key is its own file: a missing one stops the start without naming its content
    writeFileSync(deploymentsFile, JSON.stringify(DEPLOYMENTS));
    await assert.rejects(startRelayer({ env: env({ REHEARSAL_RELAYER_SECRET_FILE: join(dir, 'missing.secret') }), log: () => {} }), /cannot read the relayer secret file \(ENOENT\)/);
    writeFileSync(rehearsalFile, `${relayerKp.secret()}\n`, { mode: 0o600 }); // the other instance's key
    await assert.rejects(startRelayer({ env: env({}), log: () => {} }), /the relayer key for the rehearsal instance does not match deployments mock_rehearsal\.relayer/);
  } finally {
    for (const r of started) await r.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ================================================================ a 409 above the tab's fresh measurement (the verifier's D3, N3), the
// RPC-down fallback after a measurement (N4), the price check in the flow, the open-destination warning,
// and the upward re-quote's price

/** Every signature the tab released: none above the cap of the tab's latest own measurement before it. */
function assertWithinOwn(r, what) {
  for (const x of r.rounds) {
    assert.equal(x.feeCheck.source, 'public-rpc', what);
    assert.ok(BigInt(x.prep.terms.breakdown.networkFeeStroops) <= capFor(x.feeCheck.resourceFee), `${what}: ${x.prep.terms.breakdown.networkFeeStroops} above the cap of ${x.feeCheck.resourceFee}`);
  }
}

test('D3: the cost falls after an upward re-quote: the 409 is re-quoted on the fresh measurement, signed without asking (cheaper than what was signed), landed', async () => {
  // quoted 175,000 from one landing of 140,000; the tab measures 1.6 x 135,229 when it signs and so does the
  // relayer's node at submit (409 at 270,781); then the landing costs 0.6 x: the tab measures 81,137 again
  // (cap: the floor, 150,000). Refused after release before this change; now re-quoted at 101,745 and landed.
  const M = ENFORCE_FEE_TESTNET;
  const h = harness({ history: { rehearsal: [140_000] }, rpcOpts: { enforceFee: (i) => [Math.round(1.6 * M), Math.round(0.6 * M)][i] ?? Math.round(0.6 * M) } });
  const rpc = fakePublicRpc(h.rpcServer);
  const seen = tabCosts(rpc, [216_366, 81_137]);
  const r = await browserLanding(h, Keypair.random(), { rpc, requotes: MAX_REQUOTES });
  assert.equal(r.sub.status, 200, r.sub.text);
  assert.deepEqual(seen, [216_366, 81_137, 81_137]); // signed, measured again on the 409, signed again
  assert.deepEqual(r.rounds.map((x) => [x.sub.status, x.prep.terms.breakdown.networkFeeStroops]), [[409, '175000'], [200, '101745']]);
  assert.equal(r.rounds[0].sub.json.terms.breakdown.networkFeeStroops, '270781');
  // the lower re-quote went to the 409's session with the fresh measurement; nothing was asked
  assert.deepEqual(r.lowered.map((x) => [x.measuredResourceFee, x.res.body.session === r.rounds[0].sub.json.session, x.res.json.terms.breakdown.networkFeeParts.basis]), [[81_137n, true, 'hint']]);
  assert.deepEqual(r.asked, []);
  assert.equal(r.shown.length, 1);
  assert.match(r.shown[0].text, /^The relayer re-quoted the network fee at 0\.0270781 XLM on what its node asked, but this tab measured the landing again at 0\.008146 XLM and accepts up to 0\.015 XLM; re-quoted on that measurement, the network fee is 0\.0101745 XLM \(was 0\.0175 XLM\); new fee /);
  assert.deepEqual([r.out.requotes, r.out.down, r.signatures], [1, 1, 2]);
  assertWithinOwn(r, 'D3');
  assert.deepEqual(h.rpcServer.calls.send.map((t) => t.fee), ['81460']);
  assert.ok(BigInt(r.sub.json.landed.fee) < BigInt(r.prep.json.terms.fee7)); // cheaper than the terms first signed
});

test('N3: a re-measure lower than the signing one: re-quoted on it and asked (it costs more than the floor quote), then once more upward; landed with 3 signatures', async () => {
  // no landings: quoted at the floor (150,000). The tab measures 150,000 (cap 225,323), the relayer's node asks
  // 160,000 (409 at 200,323); the tab measures 120,000 again (cap 180,323): refused after release before this
  // change. Now: re-quoted on 120,000 at 150,323 (asked: dearer than the 150,000 first signed), signed at
  // 150,000; the relayer's node still asks 160,000: 409 at 200,323, within the cap of 150,000; asked, landed.
  const h = harness({ rpcOpts: { enforceFee: 160_000 } });
  const rpc = fakePublicRpc(h.rpcServer);
  const seen = tabCosts(rpc, [150_000, 120_000, 150_000]);
  const r = await browserLanding(h, Keypair.random(), { rpc, requotes: MAX_REQUOTES });
  assert.equal(r.sub.status, 200, r.sub.text);
  assert.deepEqual(seen, [150_000, 120_000, 150_000, 150_000, 150_000]);
  assert.deepEqual(r.rounds.map((x) => [x.sub.status, x.prep.terms.breakdown.networkFeeStroops]), [[409, '150000'], [409, '150323'], [200, '200323']]);
  assert.deepEqual(r.lowered.map((x) => [x.measuredResourceFee, x.res.json.terms.breakdown.networkFeeStroops]), [[120_000n, '150323']]);
  assert.deepEqual(r.asked.map((d) => [d.action, d.quoted, d.cap]), [['ask', 150_323n, 180_323n], ['ask', 200_323n, 225_323n]]);
  assert.match(r.asked[0].text, /^The relayer re-quoted the network fee at 0\.0200323 XLM on what its node asked, but this tab measured the landing again at 0\.0120323 XLM and accepts up to 0\.0180323 XLM; re-quoted on that measurement, the network fee is 0\.0150323 XLM \(was 0\.015 XLM\), so the fee is now /);
  assert.deepEqual(r.shown, []);
  assert.deepEqual([r.out.requotes, r.out.down, r.signatures], [2, 1, 3]);
  assertWithinOwn(r, 'N3');
  assert.deepEqual(h.rpcServer.calls.send.map((t) => t.fee), ['160323']);
  // a no to the re-quote on the fresh measurement: stopped, nothing signed for it, nothing sent
  const h2 = harness({ rpcOpts: { enforceFee: 160_000 } });
  const rpc2 = fakePublicRpc(h2.rpcServer);
  tabCosts(rpc2, [150_000, 120_000]);
  const no = await browserLanding(h2, Keypair.random(), { rpc: rpc2, requotes: MAX_REQUOTES, ask: async () => false });
  assert.deepEqual([no.stopped, no.signatures, no.asked.length, h2.rpcServer.calls.send.length], [true, 1, 1, 0]);
});

test("N4: the tab's RPC goes down after it measured the landing: the fallback cap is 1.5 x that measurement, not the relayer's history; a re-quote above it is refused and says why", async () => {
  // a costly window (807,944 x 3): quoted 1,009,930; the tab measures 161,508 (cap 242,585) and has it re-quoted
  // at 202,208; then its RPC goes down. The relayer's node asks 900,000: re-quoted at 1,091,422, which the history
  // cap (1,211,916) would accept (4.5 x the cap of the tab's own measurement): now refused, nothing sent
  const h = harness({ history: { circle: [807_944, 807_944, 807_944] }, rpcOpts: { enforceFee: 900_000 } });
  const rpc = fakePublicRpc(h.rpcServer);
  rpc.cost(() => {
    rpc.down(); // every call after this first measurement fails like an unreachable host
    return HONEST_FEE;
  });
  const e = await circleVisit(h, 6, { rpc }).catch((x) => x);
  assert.ok(e instanceof WalletRefusal, String(e));
  assert.deepEqual([e.code, e.quoted, e.cap, e.requote, e.released], ['NetworkFeeAboveCheck', 1_091_422n, 242_585n, true, 1]);
  assert.equal(e.message, 'Network costs rose: the relayer re-quoted the network fee at 0.1091422 XLM (was 0.0202208 XLM), but this tab could not reach the public RPC and falls back to its earlier measurement of this landing, 0.0161831 XLM and accepts up to 0.0242585 XLM. Not asking you to sign: nothing was signed for the new terms.');
  assert.equal(refusalNote(e), '');
  assert.equal(h.rpcServer.calls.send.length, 0);
  // the released signature was capped by that earlier measurement too, and said so
  const lowered = h.bodies.map((b) => JSON.parse(b)).filter((b) => b.requote?.direction === 'down');
  assert.deepEqual(lowered.map((b) => b.terms.breakdown.networkFeeStroops), ['202208']);
});

test("landFlow's own price check: the mainnet order book read in the tab before every signature; a relayer price more than 5% above it signs nothing", async () => {
  const book = (b) => async (u, init) => (String(u).startsWith('https://horizon.stellar.org/') ? new Response(JSON.stringify(b), { status: 200 }) : null);
  const run = async (b) => {
    const h = harness({ history: { rehearsal: REAL_REHEARSAL } });
    const rpc = fakePublicRpc(h.rpcServer);
    const mainnet = [];
    const pageFetch = async (u, init) => {
      const hit = await book(b)(u, init);
      if (hit) return mainnet.push(String(u)), hit;
      return h.horizon.fetchImpl(u, init);
    };
    // landFlow's default priceCheck (checkMarketPrice), not the test's stub
    const r = await browserLanding(h, Keypair.random(), { rpc, pageFetch, flow: { priceCheck: undefined } }).catch((e) => e);
    return { r, h, rpc, mainnet };
  };
  // the real book (midpoint 0.1184976) against the relayer's 0.12: checked, within 5%, landed
  let { r, mainnet } = await run(BOOK);
  assert.equal(r.sub.status, 200, r.sub?.text);
  assert.deepEqual([r.rounds[0].price.checked, r.rounds[0].price.market7], [true, 1_184_976n]);
  assert.equal(mainnet.length, 1);
  // a book at 0.10: the relayer's 0.12 is 20% above it: refused before anything is signed, measured or sent
  const low = { ...BOOK, bids: [{ price_r: { n: 999, d: 10_000 }, price: '0.0999000', amount: '100.0000000' }], asks: [{ price_r: { n: 1001, d: 10_000 }, price: '0.1001000', amount: '100.0000000' }] };
  let h;
  let rpc;
  ({ r, h, rpc, mainnet } = await run(low));
  assert.ok(r instanceof WalletRefusal);
  assert.deepEqual([r.code, r.released, r.market7], ['PriceAboveMarket', 0, 1_000_000n]);
  assert.equal(rpc.calls.length, 0); // nothing signed, so nothing measured
  assert.equal(h.rpcServer.calls.send.length, 0);
  assert.equal(mainnet.length, 1);
});

test('the open-destination-caller warning comes from the message bytes in the tab; the relayer cannot hide it, only add it', async () => {
  const h = harness({});
  await h.ready;
  const config = (await h.call('/api/config')).json;
  const visit = async ({ caller, rewrite }) => {
    const kp = Keypair.random();
    const raw = { messageHex: hex(circleMessage({ recipient: kp.publicKey(), caller })), attestationHex: CIRCLE_ATT };
    const m = circleMessageFor({ ...raw, recipient: kp.publicKey(), pinned: PINNED });
    const base = relayerApi({ base: `http://127.0.0.1:${h.port()}` });
    const api = async (path, body) => {
      const r = await base(path, body);
      return path === LAND_PATHS.prepare ? rewrite(r) : r;
    };
    const warned = [];
    const out = await landFlow({ m: { ...m, exposed: undefined }, config, kp, pinned: PINNED, api, confirm: async () => true, fetchImpl: h.horizon.fetchImpl, rpcFetch: fakePublicRpc(h.rpcServer).fetchImpl, priceCheck: async () => ({ note: '' }), ui: { exposed: (p) => warned.push(p.session) } });
    return { landed: Boolean(out.landed), warned: warned.length };
  };
  // destination caller 0: the relayer flags it; a relayer that drops the flag does not hide it
  assert.deepEqual(await visit({ caller: ZERO32_HEX, rewrite: (r) => r }), { landed: true, warned: 1 });
  assert.deepEqual(await visit({ caller: ZERO32_HEX, rewrite: (r) => ({ ...r, exposed: false, warning: undefined }) }), { landed: true, warned: 1 });
  // the forwarder as destination caller: no warning, unless the relayer adds one
  assert.deepEqual(await visit({ caller: FWD_HEX, rewrite: (r) => r }), { landed: true, warned: 0 });
  assert.deepEqual(await visit({ caller: FWD_HEX, rewrite: (r) => ({ ...r, exposed: true }) }), { landed: true, warned: 1 });
});

test("an upward re-quote keeps the session's XLM price (the price moved between prepare and submit): only the network fee and the fee move", async () => {
  let price = '0.1200000';
  const h = harness({ history: { rehearsal: [140_000] }, rpcOpts: { enforceFee: 200_000 }, price: { get: async () => ({ xlmUsd: price, source: 'env', fetchedAt: null, label: 'test' }) } });
  const kp = Keypair.random();
  const raw = (await h.call('/api/rehearsal/message', { body: { recipient: kp.publicKey() } })).json;
  const p = (await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: raw.messageHex, attestationHex: raw.attestationHex } })).json;
  assert.equal(p.terms.breakdown.price.xlmUsd, '0.1200000');
  price = '0.2000000'; // the market moved after the visitor saw the terms
  const expect = { ...p.expect, fee: BigInt(p.expect.fee), xlm: BigInt(p.expect.xlm) };
  const [entry] = await signRecipientEntries([p.entryXdr], kp, p.validUntilLedger, PASS, expect);
  const up = await h.call('/api/land/submit', { body: { session: p.session, signedEntryXdr: entry.toXDR('base64') } });
  // 1.25 x 200,000 + 323 = 250,323, lowered to the history ceiling 210,000 (1.5 x 140,000), which covers the ask
  assert.deepEqual([up.status, up.json.code, up.json.terms.breakdown.networkFeeStroops, up.json.terms.breakdown.networkFeeParts.basis], [409, 'Requote', '210000', 'ceiling']);
  assert.equal(up.json.terms.breakdown.price.xlmUsd, '0.1200000');
  // the fee moved by exactly the network fee's worth at that price
  const at = (nf) => quoteLanding({ arrival7: BigInt(p.terms.arrival7), xlmAdvance7: BigInt(p.terms.xlmAdvance), price: { xlmUsd: '0.1200000', source: 'env' }, networkFeeStroops: nf }).q.fee7;
  assert.deepEqual([BigInt(p.terms.fee7), BigInt(up.json.terms.fee7)], [at(175_000n), at(210_000n)]);
  // ...and so does a lower re-quote of those terms (the session's price, carried on)
  const down = await h.call('/api/land/requote', { body: { session: up.json.session, measuredResourceFee: '150000' } });
  assert.deepEqual([down.status, down.json.terms.breakdown.price.xlmUsd], [200, '0.1200000']);
  // a new prepare takes the new price
  const raw2 = (await h.call('/api/rehearsal/message', { body: { recipient: Keypair.random().publicKey() } })).json;
  const p2 = (await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: raw2.messageHex, attestationHex: raw2.attestationHex } })).json;
  assert.equal(p2.terms.breakdown.price.xlmUsd, '0.2000000');
});

test("the tab's own measurement as the fallback cap comes from the latest round: from signing when the re-measure fails, from the re-measure when it worked", async () => {
  // no landings: quoted at the floor (150,000). The relayer's node asks more at submit; the tab's RPC goes down
  // after its last measurement, so the next signature is capped by that measurement (not the history)
  const run = async ({ ask, tab }) => {
    const h = harness({ rpcOpts: { enforceFee: ask } });
    const rpc = fakePublicRpc(h.rpcServer);
    let n = 0;
    rpc.cost(() => {
      const c = tab[n++];
      if (n === tab.length) rpc.down(); // every call after this one fails like an unreachable host
      return c;
    });
    return { h, r: await browserLanding(h, Keypair.random(), { rpc, requotes: MAX_REQUOTES }) };
  };
  // the re-measure fails: asked on the signing measurement (150,000; cap 225,323), signed again on it
  let { h, r } = await run({ ask: 160_000, tab: [150_000] });
  assert.equal(r.sub.status, 200, r.sub.text);
  assert.deepEqual(r.rounds.map((x) => [x.feeCheck.source, x.feeCheck.resourceFee, x.feeCheck.cap]), [['public-rpc', 150_000n, 225_323n], ['earlier-measurement', 150_000n, 225_323n]]);
  assert.match(r.asked[0].text, /could not measure the landing again and falls back to its measurement from signing, 0\.0150323 XLM, so it accepts up to 0\.0225323 XLM/);
  assert.match(r.rounds[1].feeCheck.note, /Fallback: this tab's earlier measurement of this landing, 0\.0150323 XLM/);
  assert.deepEqual(h.rpcServer.calls.send.map((t) => t.fee), ['160323']);
  // the re-measure worked (170,000; cap 255,323), then the RPC went down: the re-quote at 237,823 is within 1.5 x
  // the re-measure, not 1.5 x the signing measurement (225,323)
  ({ h, r } = await run({ ask: 190_000, tab: [150_000, 170_000] }));
  assert.equal(r.sub.status, 200, r.sub.text);
  assert.deepEqual(r.rounds.map((x) => [x.feeCheck.source, x.feeCheck.resourceFee, x.prep.terms.breakdown.networkFeeStroops]), [['public-rpc', 150_000n, '150000'], ['earlier-measurement', 170_000n, '237823']]);
  assert.deepEqual(h.rpcServer.calls.send.map((t) => t.fee), ['190323']);
});

// ---------------------------------------------------------------- limits: taken only for a landing sent

/** Prepares one rehearsal landing as visitor `headers`; returns the prepare answer (and the key). */
async function prepareAs(h, headers = {}) {
  const kp = Keypair.random();
  const raw = (await h.call('/api/rehearsal/message', { body: { recipient: kp.publicKey() }, headers })).json;
  const p = await h.call('/api/land/prepare', { body: { instance: 'rehearsal', messageHex: raw.messageHex, attestationHex: raw.attestationHex }, headers });
  return { kp, p };
}
/** Signs a prepare answer as the page would and submits it as visitor `headers`. */
async function signAndSubmitAs(h, kp, p, headers = {}) {
  const expect = { ...p.expect, fee: BigInt(p.expect.fee), xlm: BigInt(p.expect.xlm) };
  const [entry] = await signRecipientEntries([p.entryXdr], kp, p.validUntilLedger, PASS, expect);
  return h.call('/api/land/submit', { body: { session: p.session, signedEntryXdr: entry.toXDR('base64') }, headers });
}
const v6 = (net, host = 1) => ({ 'x-forwarded-for': `2001:db8:${net.toString(16)}:7::${host.toString(16)}` });
const v4 = (i) => ({ 'x-forwarded-for': `198.51.100.${i}` });
const until = async (cond, what) => {
  for (let i = 0; i < 2000; i++) {
    if (cond()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`never: ${what}`);
};

test('R7: refused submissions take no landing token: garbage from 12 IPv6 /64s (60 in all, the global limit) leaves landings to honest visitors; refusals count only against their own /64', async () => {
  const h = harness({ trustProxy: 1, limits: { landPerIp: [5, 3_600_000], landGlobal: [60, 3_600_000] } });
  await h.ready;
  const garbage = async (headers) => {
    const { p } = await prepareAs(h, headers);
    if (p.status !== 200) return p;
    return h.call('/api/land/submit', { body: { session: p.json.session, signedEntryXdr: 'AAAA' }, headers });
  };
  const refused = [];
  for (let a = 0; a < 12; a++) for (let k = 0; k < 5; k++) refused.push(await garbage(v6(a, k + 1)));
  assert.deepEqual([...new Set(refused.map((x) => `${x.status} ${x.json.code}`))], ['400 BadEntry']);
  assert.equal(refused[0].json.sent, false); // a submission that sent nothing says so
  assert.equal(h.rpcServer.calls.send.length, 0);
  // an honest visitor from another address lands through the page's own flow; so does one from an attacking
  // /64 (its five refusals took none of its five landings)
  const r = await browserLanding(h, Keypair.random());
  assert.equal(r.sub.status, 200, r.sub.text);
  const same = await browserLanding(h, Keypair.random(), { headers: v6(0, 0x99) });
  assert.equal(same.sub.status, 200, same.sub.text);
  // the refusal limit (20 an hour) holds back that /64 alone, from prepare on (told before signing)
  const one = [];
  for (let k = 0; k < 25; k++) {
    const x = await garbage(v6(0xbad, k + 1));
    one.push(`${x.status} ${x.json.code}${x.json.bucket ? ` ${x.json.bucket}` : ''}`);
  }
  assert.deepEqual(one, [...Array(20).fill('400 BadEntry'), ...Array(5).fill('429 RateLimited refused')]);
  const held = await prepareAs(h, v6(0xbad, 0x77));
  assert.match(held.p.json.error, /^this address had 20 submissions refused or re-quoted in the last hour, the most per visitor: nothing to sign yet; try again in \d+s$/);
  const next = await browserLanding(h, Keypair.random(), { headers: v6(0xcafe) });
  assert.equal(next.sub.status, 200, next.sub.text);
  assert.equal(h.rpcServer.calls.send.length, 3);
});

test('per-instance landing limits: rehearsal landings use up only the rehearsal bucket (the next rehearsal visitor is told at prepare); a Circle visitor still lands', async () => {
  const h = harness({ trustProxy: 1, limits: { landGlobal: [2, 3_600_000] } });
  for (const i of [1, 2]) assert.equal((await browserLanding(h, Keypair.random(), { headers: v4(i) })).sub.status, 200);
  const third = await browserLanding(h, Keypair.random(), { headers: v4(3) });
  assert.deepEqual([third.prep.status, third.prep.json.code, third.prep.json.bucket, third.signatures, third.sub], [429, 'RateLimited', 'land:rehearsal', null, undefined]);
  assert.match(third.prep.json.error, /^the relayer has sent 2 rehearsal landings in the last hour for all visitors together, its limit for that instance: nothing to sign yet; try again in \d+s$/);
  const c = await circleVisit(h, 6, { headers: v4(4) });
  assert.equal(c.sub.status, 200, c.sub.text);
  assert.equal(h.rpcServer.calls.send.length, 3);
  // what /api/config publishes (the page's footer shows the text)
  const { limits } = (await h.call('/api/config')).json;
  assert.deepEqual(
    { ...limits, text: undefined },
    { landingsPerHourPerIp: 5, landingsPerHourPer48: 10, landingsPerHourPerInstance: 2, refusalsPerHourPerIp: 20, refusalsPerHourPer48: 40, openSessionsPerIp: MAX_SESSIONS_PER_CLIENT, openSessionsPer48: MAX_SESSIONS_PER_GROUP, waitingPerGroup: MAX_WAITING_PER_GROUP, ipv6Prefix: 64, groupPrefix: 48, text: undefined },
  );
  assert.equal(
    limits.text,
    '5 landings an hour per visitor (an IPv4 address, or an IPv6 /64), 10 per IPv6 /48, and 2 an hour per instance for everyone together, counted only for landings sent: a refused submission costs no landing. At most 2 landings waiting per network at once. Each instance sends from its own relayer account, one transaction per ledger, taking networks in turn',
  );
  assert.deepEqual([MAX_SESSIONS, MAX_SESSIONS_PER_CLIENT, MAX_SESSIONS_PER_GROUP, MAX_WAITING_PER_GROUP], [1000, 5, 20, 2]);
});

test('the limit reached after release: at submit (nothing simulated) or at the send itself (every check passed); nothing sent, the answer and the page say so', async () => {
  // one rehearsal landing an hour in all. Visitor A has signed and released its entry when B lands first:
  // A's submission is refused before any simulation, and the page says the entry went out but nothing was sent
  const h = harness({ trustProxy: 1, limits: { landGlobal: [1, 3_600_000] } });
  let b = null;
  const a = await browserLanding(h, Keypair.random(), {
    headers: v4(1),
    onSubmitting: async () => {
      b ??= await browserLanding(h, Keypair.random(), { headers: v4(2) });
    },
  });
  assert.equal(b.sub.status, 200, b.sub.text);
  assert.deepEqual([a.sub.status, a.sub.json.code, a.sub.json.bucket, a.sub.json.sent], [429, 'RateLimited', 'land:rehearsal', false]);
  assert.match(a.sub.json.error, /its limit for that instance: the signed entry was not simulated or sent; try again in \d+s$/);
  assert.deepEqual([a.err.afterRelease, a.err.released], [true, 1]);
  assert.equal(refusalNote(a.err), ' The signed entry was released to the relayer, but nothing was sent: no transaction, so nothing moved and no fee was paid.');
  assert.deepEqual(h.rpcServer.calls.simulate.filter((m) => m === 'enforce').length, 1); // B's only
  // two submissions in flight together when one landing is left: both pass the check at submit; the one whose
  // enforcing simulation ends first joins the send queue (and takes the landing); the other passed every check
  // (its simulation fits the quote) and is refused when it would join the queue, without a transaction
  const h2 = harness({ trustProxy: 1, limits: { landGlobal: [1, 3_600_000] } });
  const [x, y] = [await prepareAs(h2, v4(1)), await prepareAs(h2, v4(2))];
  let open;
  const gate = new Promise((r) => (open = r));
  const simulate = h2.rpcServer.simulateTransaction.bind(h2.rpcServer);
  let held = false;
  h2.rpcServer.simulateTransaction = async (tx, addl, mode, opts) => {
    if (mode === 'enforce' && !held) {
      held = true;
      await gate; // x waits here, in its enforcing simulation, while y is simulated and sent
    }
    return simulate(tx, addl, mode, opts);
  };
  const px = signAndSubmitAs(h2, x.kp, x.p.json, v4(1));
  await until(() => held, 'x in its enforcing simulation');
  const ry = await signAndSubmitAs(h2, y.kp, y.p.json, v4(2));
  open();
  const rx = await px;
  assert.equal(ry.status, 200, ry.text);
  assert.deepEqual([rx.status, rx.json.code, rx.json.bucket, rx.json.sent], [429, 'RateLimited', 'land:rehearsal', false]);
  assert.match(rx.json.error, /: the signed entry passed every check but was not sent; try again in \d+s$/);
  assert.deepEqual([h2.rpcServer.calls.simulate.filter((m) => m === 'enforce').length, h2.rpcServer.calls.send.length], [2, 1]);
});

test('submission flood over HTTP (HIGH 1): past 20 bad submissions an address is answered 429 before its body is read (a body that is not JSON counts as one), its counters stop growing, and the request log keeps to its lines a minute', async () => {
  let t = 1_766_000_000_000;
  const h = harness({ clock: () => t, trustProxy: 1, logLinesPerMin: 50 });
  const answers = [];
  for (let i = 0; i < 300; i++) {
    const r = i % 3 === 0 ? await h.call('/api/land/submit', { raw: '{not json', headers: { ...v4(7), 'content-type': 'application/json' } }) : await h.call('/api/land/submit', { body: { session: `nope-${i}`, signedEntryXdr: 'AAAA' }, headers: v4(7) });
    answers.push(`${r.status} ${r.json?.code}`);
  }
  assert.deepEqual(Object.fromEntries(Object.entries(Object.groupBy(answers, (x) => x)).map(([k, v]) => [k, v.length])), { '400 BadJson': 7, '410 SessionExpired': 13, '429 RateLimited': 280 });
  const after = await h.call('/api/land/submit', { raw: '{not json', headers: { ...v4(7), 'content-type': 'application/json' } });
  assert.equal(after.status, 429);
  assert.match(after.json.error, /^this address sent 20 submissions in the last hour that named no open landing or were malformed, the most per visitor: nothing was read; try again in \d+s$/);
  assert.equal(h.app.limiter.used('badsubmit', '198.51.100.7', 3_600_000), 20);
  assert.equal(h.app.limiter.hits.get('badsubmit|198.51.100.7').length, 20);
  const lines = h.logs.filter((l) => /^POST \/api\/land\/submit/.test(l));
  assert.equal(lines.length, 50);
  t += 60_000;
  await h.call('/api/config');
  assert.ok(h.logs.some((l) => /^\(251 log lines left out in the last minute/.test(l)), h.logs.slice(-3).join(' | '));
  // another visitor is not touched by it
  const other = await prepareAs(h, v4(8));
  assert.equal(other.p.status, 200);
});

test('waiting cap (H1): one /64 has at most 2 landings waiting (a newer prepare replaces its own oldest once that is 30 s old, 410 when submitted; a younger one is not replaced: 503 Busy until then); a /48 at most 2 from all its /64s (the third /64 is told 503 Busy for its network only, before anything is signed, and evicts nothing)', async () => {
  const many = { preparePerIp: [100_000, 3_600_000], preparePer48: [100_000, 3_600_000], rehearsalPerIp: [100_000, 3_600_000], rehearsalPer48: [100_000, 3_600_000] };
  let t = 1_766_000_000_000;
  const h = harness({ clock: () => t, trustProxy: 1, limits: many });
  const visits = [];
  for (let k = 0; k < 40; k++) {
    if (k) t += 31_000;
    visits.push(await prepareAs(h, v6(1, k + 1)));
  }
  const flood = visits.map((x) => x.p);
  assert.deepEqual([...new Set(flood.map((p) => p.status))], [200]);
  assert.deepEqual([...h.app.sessions.keys()], flood.slice(-MAX_WAITING_PER_GROUP).map((p) => p.json.session));
  assert.ok(h.logs.some((m) => /session of 2001:db8:1:7::\/64 replaced by its newer prepare \(at most 2 landings waiting per network\)/.test(m)));
  const replaced = await h.call('/api/land/submit', { body: { session: flood[0].json.session, signedEntryXdr: 'AAAA' }, headers: v6(1, 1) });
  assert.equal(replaced.status, 410);
  // its two are 31 s and a moment old: one more replaces the older; another at once finds both younger than 30 s
  const fresh = await prepareAs(h, v6(1, 99));
  assert.equal(fresh.p.status, 200);
  const tooSoon = (await prepareAs(h, v6(1, 98))).p;
  assert.deepEqual([tooSoon.status, tooSoon.json.code, tooSoon.json.limit], [503, 'Busy', 'group']);
  assert.match(tooSoon.json.error, /^this network \(2001:db8:1::\/48\) already has 2 landings waiting/);
  assert.equal(tooSoon.json.retryAfterSec, 30); // when the older of the two may be replaced
  visits.splice(-2, 2, visits.at(-1), fresh);
  flood.splice(-2, 2, flood.at(-1), fresh.p);
  // another /64 of the same /48: its network has 2 waiting already
  const sims = h.rpcServer.calls.simulate.length;
  const third = (await prepareAs(h, { 'x-forwarded-for': '2001:db8:1:8::1' })).p;
  assert.deepEqual([third.status, third.json.code, third.json.limit, third.json.waiting], [503, 'Busy', 'group', 2]);
  assert.match(third.json.error, /^this network \(2001:db8:1::\/48\) already has 2 landings waiting on the rehearsal instance, the most at once: nothing to sign yet; try again in \d+s$/);
  assert.equal(third.headers.get('retry-after'), String(third.json.retryAfterSec));
  assert.ok(third.json.retryAfterSec >= 5 && third.json.retryAfterSec <= 240, String(third.json.retryAfterSec));
  assert.equal(h.rpcServer.calls.simulate.length, sims); // refused before any simulation
  assert.equal(h.app.limiter.used('prepare', 'rehearsal:2001:db8:1:8::/64', 3_600_000), 0); // and no prepare taken
  assert.deepEqual([...h.app.sessions.keys()], flood.slice(-MAX_WAITING_PER_GROUP).map((p) => p.json.session));
  // another network is untouched, and lands
  const r = await browserLanding(h, Keypair.random(), { headers: v4(4) });
  assert.equal(r.sub.status, 200, r.sub.text);
  // the /64's two land; then the third /64 of that /48 is admitted
  for (const [i, x] of visits.slice(-MAX_WAITING_PER_GROUP).entries()) assert.equal((await signAndSubmitAs(h, x.kp, x.p.json, v6(1, 39 + i))).status, 200, String(i));
  assert.equal((await prepareAs(h, { 'x-forwarded-for': '2001:db8:1:8::1' })).p.status, 200);
});

/** Admission lifted (a waiting cap and a margin no prepare reaches): only the session table's own caps act. */
const NO_ADMISSION = { maxWaitingPerGroup: 1000, admissionMarginMs: -100 * 3_600_000 };

test('session table (with admission lifted): one /64 holds at most 5 open sessions and one /48 at most 20 (their own oldest go); with the table full a newcomer evicts the oldest session of the network holding the most; 503 only when every session is being submitted', async () => {
  const many = { preparePerIp: [100_000, 3_600_000], preparePer48: [100_000, 3_600_000], rehearsalPerIp: [100_000, 3_600_000], rehearsalPer48: [100_000, 3_600_000] };
  const h = harness({ trustProxy: 1, maxSessions: 12, limits: many, ...NO_ADMISSION });
  // one host with 40 addresses in one /64: still 5 sessions, the oldest evicted (410 when submitted)
  const flood = [];
  for (let k = 0; k < 40; k++) flood.push((await prepareAs(h, v6(1, k + 1))).p);
  assert.deepEqual([...new Set(flood.map((p) => p.status))], [200]);
  assert.deepEqual([...h.app.sessions.values()].map((x) => x.client), Array(5).fill('2001:db8:1:7::/64'));
  assert.deepEqual([...h.app.sessions.keys()], flood.slice(-5).map((p) => p.json.session));
  const evicted = await h.call('/api/land/submit', { body: { session: flood[0].json.session, signedEntryXdr: 'AAAA' }, headers: v6(1, 1) });
  assert.equal(evicted.status, 410);
  const r = await browserLanding(h, Keypair.random());
  assert.equal(r.sub.status, 200, r.sub.text);
  // the table full (12): /48 2001:db8:2 holds 7 (from 7 /64s), 2001:db8:1 its 5. A newcomer is never refused:
  // the network holding the most gives up its oldest idle session, and only it
  const net2 = [];
  for (let k = 0; k < 7; k++) net2.push(await prepareAs(h, { 'x-forwarded-for': `2001:db8:2:${(k + 1).toString(16)}::1` }));
  assert.equal(h.app.sessions.size, 12);
  const sims = h.rpcServer.calls.simulate.length;
  const newcomer = await prepareAs(h, v4(9));
  assert.equal(newcomer.p.status, 200, newcomer.p.text);
  assert.equal(h.app.sessions.size, 12);
  assert.equal(h.app.sessions.has(net2[0].p.json.session), false); // the oldest of the network with the most
  for (const x of net2.slice(1)) assert.equal(h.app.sessions.has(x.p.json.session), true);
  for (const x of flood.slice(-5)) assert.equal(h.app.sessions.has(x.json.session), true);
  assert.ok(h.rpcServer.calls.simulate.length > sims);
  // the newcomer's session lands
  assert.equal((await signAndSubmitAs(h, newcomer.kp, newcomer.p.json, v4(9))).status, 200);
  // one /48 from 30 /64s, 2 prepares each (default table): at most 20 of its sessions open, its own oldest go
  const g = harness({ trustProxy: 1, limits: many, ...NO_ADMISSION });
  const wide = [];
  for (let k = 0; k < 30; k++) for (let j = 0; j < 2; j++) wide.push(await prepareAs(g, { 'x-forwarded-for': `2001:db8:5:${(k + 1).toString(16)}::${j + 1}` }));
  assert.equal(g.app.sessions.size, MAX_SESSIONS_PER_GROUP);
  assert.deepEqual([...g.app.sessions.keys()], wide.slice(-20).map((x) => x.p.json.session));
  assert.equal((await prepareAs(g, v4(3))).p.status, 200); // another network is untouched
  assert.equal(g.app.sessions.size, MAX_SESSIONS_PER_GROUP + 1);
  // 503 only when every session in the table is being submitted (nothing can go): before any simulation
  const h3 = harness({ trustProxy: 1, maxSessions: 2, ...NO_ADMISSION });
  for (const i of [1, 2]) h3.app.sessions.get((await prepareAs(h3, v4(i))).p.json.session).inFlight = true;
  const s3 = h3.rpcServer.calls.simulate.length;
  const busy = (await prepareAs(h3, v4(3))).p;
  assert.deepEqual([busy.status, busy.json.code, busy.json.limit], [503, 'Busy', 'sessions']);
  assert.match(busy.json.error, /^every one of the 2 open landings of this instance is being submitted; nothing to sign yet: try again in 10s$/);
  assert.equal(busy.headers.get('retry-after'), '10');
  assert.equal(h3.rpcServer.calls.simulate.length, s3);
  // a client whose sessions are all being submitted cannot open another (only that client)
  const h2 = harness({ trustProxy: 1, maxSessionsPerClient: 1, ...NO_ADMISSION });
  const only = await prepareAs(h2, v4(5));
  h2.app.sessions.get(only.p.json.session).inFlight = true;
  const sixth = (await prepareAs(h2, v4(5))).p;
  assert.deepEqual([sixth.status, sixth.json.code], [429, 'TooManySessions']);
  assert.equal((await prepareAs(h2, v4(6))).p.status, 200);
  // sessions last 4 minutes: an expired one is gone whatever the caps
  let t = 1_766_000_000_000;
  const h4 = harness({ clock: () => t, trustProxy: 1 });
  const old = await prepareAs(h4, v4(1));
  t += 4 * 60_000;
  assert.equal(h4.app.sessions.has(old.p.json.session), false);
  assert.equal((await signAndSubmitAs(h4, old.kp, old.p.json, v4(1))).status, 410);
});

test('clientKeyOf and groupOf: IPv4 in dotted decimal however spelled, IPv6 by its /64 (group: its /48), IPv6 carrying an IPv4 address as that address (mapped, translated, compatible, 6to4, Teredo); brackets, ports and zones dropped; anything else one "?" group', () => {
  const cases = [
    ['192.0.2.1', '192.0.2.1'],
    ['192.0.2.1:5678', '192.0.2.1'],
    ['::ffff:192.0.2.1', '192.0.2.1'],
    ['::ffff:c000:201', '192.0.2.1'],
    ['::ffff:0:192.0.2.1', '192.0.2.1'], // IPv4-translated
    ['::192.0.2.1', '192.0.2.1'], // IPv4-compatible
    ['::c000:201', '192.0.2.1'],
    ['[::ffff:192.0.2.1]:443', '192.0.2.1'],
    ['192.000.002.001', '192.0.2.1'], // leading zeros: octal parts, as inet_aton reads them (0 and 2 either way)
    ['0300.0.2.1', '192.0.2.1'],
    ['0xc0.0.2.1', '192.0.2.1'],
    ['3221225985', '192.0.2.1'],
    ['192.0.513', '192.0.2.1'],
    ['192.11010305', '192.168.1.1'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['2001:DB8:0:0:ffff:1:2:3', '2001:db8:0:0::/64'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['[2001:db8:1:2::9]:443', '2001:db8:1:2::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['::ffff:198.51.100.7%eth0', '198.51.100.7'],
    ['2001:db8:1:2:3:4:192.0.2.1', '2001:db8:1:2::/64'],
    // 6to4 (2002::/16): the IPv4 address in bits 16-47, whatever the rest (L1)
    ['2002:c000:201::1', '192.0.2.1'],
    ['2002:c000:0201:abcd:1:2:3:4', '192.0.2.1'],
    ['[2002:c633:6407::5]:443', '198.51.100.7'],
    // Teredo (2001:0::/32): the client's IPv4 address in the last 32 bits, each bit flipped
    ['2001:0:4136:e378:8000:63bf:3fff:fdd2', '192.0.2.45'],
    ['2001::ffff:ffff:3fff:fdd2', '192.0.2.45'],
    ['2001:0:1:2:3:4:39cc:9bf8', '198.51.100.7'],
    // the neighbours of those prefixes are ordinary IPv6
    ['2003:c000:201::1', '2003:c000:201:0::/64'],
    ['2001:1:4136:e378:8000:63bf:3fff:fdd2', '2001:1:4136:e378::/64'],
    ['::1', '0:0:0:0::/64'],
    ['::', '0:0:0:0::/64'],
    ['', '?unknown'],
    [undefined, '?unknown'],
    ['not an address', '?not an address'],
    ['256.0.0.1', '?256.0.0.1'],
    ['1.2.3.4.5', '?1.2.3.4.5'],
    ['x'.repeat(300), `?${'x'.repeat(60)}`],
  ];
  for (const [a, k] of cases) assert.equal(clientKeyOf(a), k, String(a));
  // every address of one /64 is one client; the next /64 is another; every /64 of a /48 one group
  assert.equal(new Set(Array.from({ length: 50 }, (_, i) => clientKeyOf(`2001:db8:a:b:${i.toString(16)}::1`))).size, 1);
  assert.notEqual(clientKeyOf('2001:db8:a:b::1'), clientKeyOf('2001:db8:a:c::1'));
  assert.equal(new Set(Array.from({ length: 300 }, (_, i) => groupOf(clientKeyOf(`2001:db8:a:${i.toString(16)}::1`)))).size, 1);
  assert.equal(groupOf(clientKeyOf('2001:db8:a:b::1')), '2001:db8:a::/48');
  assert.notEqual(groupOf(clientKeyOf('2001:db8:a:b::1')), groupOf(clientKeyOf('2001:db8:b:b::1')));
  assert.equal(groupOf('192.0.2.1'), '192.0.2.1'); // an IPv4 address is its own group
  assert.deepEqual([groupOf('?x'), groupOf('?unknown')], ['?', '?']);
  // one IPv4 client spelled many ways is one visitor (L5)
  assert.equal(new Set(['198.51.100.7', '::ffff:198.51.100.7', '::198.51.100.7', '::ffff:0:198.51.100.7', '0xc6.0x33.100.7', '3325256711', '[::ffff:c633:6407]:80', '2002:c633:6407:1::1', '2002:c633:6407:2::1', '2001:0:9d38:6ab8:1:2:39cc:9bf8'].map(clientKeyOf)).size, 1);
});

test('RateLimiter: check takes nothing, takeAll takes from every bucket or none, hit counts past the limit', () => {
  let t = 0;
  const l = new RateLimiter(() => t);
  const two = [2, 1000];
  l.check('a', 'k', two);
  l.check('a', 'k', two);
  l.take('a', 'k', two);
  l.take('a', 'k', two);
  assert.throws(() => l.check('a', 'k', two, 'all used'), (e) => e.status === 429 && e.code === 'RateLimited' && e.extra.bucket === 'a' && /^all used; try again in 1s$/.test(e.message));
  // b is full: takeAll takes nothing from c either
  assert.throws(() => l.takeAll([['c', 'k', two], ['a', 'k', two]]), /too many requests \(a\)/);
  l.take('c', 'k', two);
  l.take('c', 'k', two);
  assert.throws(() => l.take('c', 'k', two));
  l.hit('c', 'k'); // counted whatever the limit
  t = 1001;
  l.take('a', 'k', two);
  l.check('c', 'k', two); // the window moved on: all three of c's are old
});

test('isTransient: whole words only (an account ID or base64 holding "ssl"/"tls" is an answer); real network errors and timeouts are retried', async () => {
  const transient = [
    Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) }),
    new Error('Client network socket disconnected before secure TLS connection was established'),
    new Error('write EPROTO 8:error:0A00010B:SSL routines:ssl3_get_record:wrong version number'),
    new Error('timeout of 20000ms exceeded'),
    new Error('Network Error'),
    new Error('socket hang up'),
    new Error('The operation was aborted due to timeout'),
    Object.assign(new Error('signal timed out'), { name: 'TimeoutError' }),
    Object.assign(new Error('x'), { cause: Object.assign(new Error('y'), { name: 'TimeoutError' }) }),
    Object.assign(new Error('Service Unavailable'), { status: 503 }),
  ];
  const answers = [
    new Error('Account not found: GSSLABCDEFTLS2345SOCKETNETWORKTIMEOUT234567ABCDEFGHIJKLMNOPQ'),
    new Error('Account not found: GABC'),
    new Error('simulation failed: AAAAAgAAAAA+tlsQ/ssl='),
    new Error('result AAAA/tls+AAAA'),
    new Error('entry: tls/AAAAAgAAAA=='),
    new Error('entry (ssl+AAAAAgAAAA==)'),
    new Error('HostError: Error(Contract, #107)'),
    new Error('TimeoutError'), // a message only, not the name
  ];
  for (const e of transient) assert.equal(isTransient(e), true, e.message);
  for (const e of answers) assert.equal(isTransient(e), false, e.message);
  assert.ok(TRANSIENT_WORDS.test('ssl') && !TRANSIENT_WORDS.test('=ssl') && !TRANSIENT_WORDS.test('sslx'));
  // through withReadRetries: an answer is never read again
  for (const [e, want] of [[answers[0], 1], [answers[2], 1], [transient[0], 5]]) {
    let n = 0;
    const srv = withReadRetries({ getLatestLedger: async () => (n++, Promise.reject(e)) }, { retries: 4, sleep: async () => {} });
    await assert.rejects(srv.getLatestLedger());
    assert.equal(n, want, e.message);
  }
});

// ---------------------------------------------------------------- re-quote bounds (the last verifier's V07, V10/V16, V12)

test('the relayer bounds a landing at 3 re-quotes in all, also up -> down -> up: the next ask is 503, never a third upward re-quote', async () => {
  // quoted 175,000 (one landing of 140,000); the network asks 200,000, then 260,000, then 400,000 (resource fees)
  const h = harness({ history: { rehearsal: [140_000] }, rpcOpts: { enforceFee: (i) => [200_000, 260_000, 400_000][i] ?? 400_000 } });
  const { kp, p } = await prepareAs(h);
  assert.equal(p.json.terms.breakdown.networkFeeStroops, '175000');
  const up1 = await signAndSubmitAs(h, kp, p.json);
  // 1.25 x 200,000 + 323 lowered to the page's history cap (1.5 x 140,000), which covers the ask
  assert.deepEqual([up1.status, up1.json.code, up1.json.requote.attempt, up1.json.terms.breakdown.networkFeeStroops], [409, 'Requote', 1, '210000']);
  const down = await h.call('/api/land/requote', { body: { session: up1.json.session, measuredResourceFee: '150000' } });
  assert.deepEqual([down.status, down.json.requote.attempt, down.json.terms.breakdown.networkFeeStroops], [200, 1, '187823'], down.text);
  const up2 = await signAndSubmitAs(h, kp, down.json);
  assert.deepEqual([up2.status, up2.json.code, up2.json.requote.attempt, up2.json.terms.breakdown.networkFeeStroops], [409, 'Requote', 2, '325323']);
  const last = await signAndSubmitAs(h, kp, up2.json);
  assert.deepEqual([last.status, last.json.code, last.json.requotes, last.json.sent], [503, 'NetworkFeeAboveQuote', 2, false]);
  assert.equal(h.rpcServer.calls.send.length, 0);
});

test('after one upward yes, the 409 above the fresh measurement is re-quoted on it and asked about ("Network costs changed"); landed with 3 signatures', async () => {
  // no landings: quoted at the floor, 150,000. The tab measures 150,000; the relayer's node asks 170,000: 409 at
  // 212,823, the tab measures 170,000 again and asks (yes). Signed at 212,823 (measured 170,000); the node asks
  // 260,000: 409 at 325,323, above the tab's fresh 180,000 (cap 270,323): re-quoted on it at 225,323, dearer than
  // the 212,823 signed before, so asked again (yes). Signed at 225,323; the node asks 180,000: landed.
  const h = harness({ rpcOpts: { enforceFee: (i) => [170_000, 260_000, 180_000][i] ?? 180_000 } });
  const rpc = fakePublicRpc(h.rpcServer);
  const seen = tabCosts(rpc, [150_000, 170_000, 170_000, 180_000, 180_000]);
  const r = await browserLanding(h, Keypair.random(), { rpc, requotes: MAX_REQUOTES });
  assert.equal(r.sub.status, 200, r.sub.text);
  assert.deepEqual(seen, [150_000, 170_000, 170_000, 180_000, 180_000]);
  assert.deepEqual(r.rounds.map((x) => [x.sub.status, x.prep.terms.breakdown.networkFeeStroops]), [[409, '150000'], [409, '212823'], [200, '225323']]);
  assert.deepEqual(r.asked.map((d) => [d.action, d.quoted, d.cap, d.title]), [['ask', 212_823n, 255_323n, 'Network costs rose'], ['ask', 225_323n, 270_323n, 'Network costs changed']]);
  assert.deepEqual(r.lowered.map((x) => [x.measuredResourceFee, x.res.json.terms.breakdown.networkFeeStroops]), [[180_000n, '225323']]);
  assert.deepEqual([r.out.requotes, r.out.down, r.signatures], [2, 1, 3]);
  assertWithinOwn(r, 'up, then the measurement path');
  assert.deepEqual(h.rpcServer.calls.send.map((t) => t.fee), ['180323']);
  // a no at the second question stops it: nothing sent
  const h2 = harness({ rpcOpts: { enforceFee: (i) => [170_000, 260_000, 180_000][i] ?? 180_000 } });
  const rpc2 = fakePublicRpc(h2.rpcServer);
  tabCosts(rpc2, [150_000, 170_000, 170_000, 180_000]);
  let n = 0;
  const no = await browserLanding(h2, Keypair.random(), { rpc: rpc2, requotes: MAX_REQUOTES, ask: async () => ++n === 1 });
  assert.deepEqual([no.stopped, no.out.title, no.asked.length, h2.rpcServer.calls.send.length], [true, 'Network costs changed', 2, 0]);
});

test("the fallback cap is the tab's latest own measurement, also when it is lower than an earlier one: a re-quote above it is refused", async () => {
  // quoted 175,000 (one landing of 140,000). The tab measures 216,366; the relayer's node asks the same (409 at
  // 270,781); the tab measures 81,137 again (cap: the floor, 150,000) and has it re-quoted at 101,745; then its RPC
  // goes down. Signing falls back to the latest own measurement, 81,137 (cap 150,000), not the 216,366 from signing.
  const run = async (second) => {
    const h = harness({ history: { rehearsal: [140_000] }, rpcOpts: { enforceFee: (i) => [216_366, second][i] ?? second } });
    const rpc = fakePublicRpc(h.rpcServer);
    const tab = [216_366, 81_137];
    let n = 0;
    rpc.cost(() => {
      const c = tab[n++];
      if (n === tab.length) rpc.down(); // every call after the re-measure fails like an unreachable host
      return c;
    });
    return { h, r: await browserLanding(h, Keypair.random(), { rpc, requotes: MAX_REQUOTES }).catch((e) => e) };
  };
  // the node then asks 81,137: landed, the last signature capped by the latest measurement
  let { h, r } = await run(81_137);
  assert.equal(r.sub.status, 200, r.sub.text);
  assert.deepEqual(r.rounds.map((x) => [x.feeCheck.source, x.feeCheck.resourceFee, x.feeCheck.cap, x.prep.terms.breakdown.networkFeeStroops]), [
    ['public-rpc', 216_366n, 324_872n, '175000'],
    ['earlier-measurement', 81_137n, 150_000n, '101745'],
  ]);
  assert.deepEqual(h.rpcServer.calls.send.map((t) => t.fee), ['81460']);
  // the node asks 120,000: re-quoted at 150,323, above 1.5 x the latest 81,137 (the floor, 150,000): refused
  // without asking, nothing sent (from the earlier 216,366 the cap would have been 324,872)
  ({ h, r } = await run(120_000));
  assert.ok(r instanceof WalletRefusal, String(r));
  assert.deepEqual([r.code, r.quoted, r.cap, r.released, r.requote, r.title], ['NetworkFeeAboveCheck', 150_323n, 150_000n, 2, true, 'Network costs rose']);
  assert.equal(h.rpcServer.calls.send.length, 0);
});

test('the landing limits are checked before anything is offered for signing: prepare (without spending a prepare) and a lower re-quote; failures of the relayer itself never count as refusals', async () => {
  // a prepare refused for the landing limit takes no prepare: one prepare an hour here, one landing an hour in all
  let t = 1_766_000_000_000;
  const h = harness({ clock: () => t, trustProxy: 1, limits: { landGlobal: [1, 3_600_000], preparePerIp: [1, 7_200_000] } });
  assert.equal((await browserLanding(h, Keypair.random(), { headers: v4(1) })).sub.status, 200);
  const refused = await prepareAs(h, v4(2));
  assert.deepEqual([refused.p.status, refused.p.json.bucket], [429, 'land:rehearsal']);
  t += 3_600_000 + 1; // the landing limit rolls over; the prepare limit (2 h here) would not have
  const later = await browserLanding(h, Keypair.random(), { headers: v4(2) });
  assert.equal(later.sub.status, 200, later.sub.text);
  // a lower re-quote is answered with terms to sign only while a landing could still be sent
  const h2 = harness({ trustProxy: 1, history: { rehearsal: [140_000] }, limits: { landGlobal: [1, 3_600_000] } });
  const a = await prepareAs(h2, v4(1));
  assert.equal((await browserLanding(h2, Keypair.random(), { headers: v4(2) })).sub.status, 200);
  const lower = await h2.call('/api/land/requote', { body: { session: a.p.json.session, measuredResourceFee: '100000' }, headers: v4(1) });
  assert.deepEqual([lower.status, lower.json.code, lower.json.bucket], [429, 'RateLimited', 'land:rehearsal']);
  // the relayer's own trouble (its account unreadable: 503) is not the visitor's refusal: never held back for it
  const h3 = harness({ trustProxy: 1, limits: { refusedPerIp: [2, 3_600_000] } });
  const getAccount = h3.rpcServer.getAccount.bind(h3.rpcServer);
  for (let i = 0; i < 3; i++) {
    const { kp, p } = await prepareAs(h3, v4(7));
    h3.rpcServer.getAccount = async () => Promise.reject(new Error('Account not found'));
    const sub = await signAndSubmitAs(h3, kp, p.json, v4(7));
    h3.rpcServer.getAccount = getAccount;
    assert.deepEqual([sub.status, sub.json.code, sub.json.sent], [503, 'RelayerMissing', false]);
  }
  const after3 = await browserLanding(h3, Keypair.random(), { headers: v4(7) });
  assert.equal(after3.sub.status, 200, after3.sub.text);
  // nor are its limits: submissions refused at the landing limit (429) are not counted either (the refusal
  // window is 2 h here, so a count would still hold this visitor back once the landing limit rolls over)
  let t4 = 1_766_000_000_000;
  const h4 = harness({ clock: () => t4, trustProxy: 1, limits: { landGlobal: [1, 3_600_000], refusedPerIp: [2, 7_200_000] } });
  const held = [];
  for (let i = 0; i < MAX_WAITING_PER_GROUP; i++) held.push(await prepareAs(h4, v4(8)));
  assert.equal((await browserLanding(h4, Keypair.random(), { headers: v4(9) })).sub.status, 200);
  for (const x of held) assert.deepEqual([(await signAndSubmitAs(h4, x.kp, x.p.json, v4(8))).status], [429]);
  t4 += 3_600_000 + 1;
  const after4 = await browserLanding(h4, Keypair.random(), { headers: v4(8) });
  assert.equal(after4.sub.status, 200, after4.sub.text);
});

test('a landing sent that then fails on the ledger is an answer about a transaction: no `sent: false`, no refusal counted, its landing counted', async () => {
  const h = harness({ trustProxy: 1, limits: { refusedPerIp: [1, 3_600_000], landPerIp: [2, 3_600_000] } });
  const getTransaction = h.rpcServer.getTransaction.bind(h.rpcServer);
  h.rpcServer.getTransaction = async (hash) => ((await getTransaction(hash)).status === 'SUCCESS' ? { status: 'FAILED', ledger: h.rpcServer.st.latestLedger } : { status: 'NOT_FOUND' });
  const { kp, p } = await prepareAs(h, v4(5));
  const sub = await signAndSubmitAs(h, kp, p.json, v4(5));
  h.rpcServer.getTransaction = getTransaction;
  assert.equal(sub.status, 422, sub.text);
  assert.equal(sub.json.stage, 'failed');
  assert.match(sub.json.hash, /^[0-9a-f]{64}$/);
  assert.equal('sent' in sub.json, false);
  // not a refusal (one more would hold this visitor back), but a landing sent: one left of two
  const next = await browserLanding(h, Keypair.random(), { headers: v4(5) });
  assert.equal(next.sub.status, 200, next.sub.text);
  const third = await prepareAs(h, v4(5));
  assert.deepEqual([third.p.status, third.p.json.bucket], [429, 'land']);
});

test("a prepare that fails after the session check evicts none of the visitor's open sessions (a newer one that succeeds replaces the oldest)", async () => {
  let t = 1_766_000_000_000;
  const h = harness({ clock: () => t, trustProxy: 1 });
  const open = [];
  for (let i = 0; i < MAX_WAITING_PER_GROUP; i++) open.push(await prepareAs(h, v6(0x77, i + 1)));
  t += 31_000; // old enough to be replaced by a newer prepare that succeeds
  const simulate = h.rpcServer.simulateTransaction.bind(h.rpcServer);
  h.rpcServer.simulateTransaction = async () => {
    throw new Error('simulation unavailable');
  };
  const failed = await prepareAs(h, v6(0x77, 99));
  h.rpcServer.simulateTransaction = simulate;
  assert.ok(failed.p.status >= 500 && failed.p.json.code !== 'Busy', failed.p.text);
  for (const [i, x] of open.entries()) assert.equal((await signAndSubmitAs(h, x.kp, x.p.json, v6(0x77, i + 1))).status, 200, `session ${i}`);
});

test('a limit with a window longer than an hour holds for its whole window, whatever requests come between', async () => {
  let t = 1_766_000_000_000;
  const h = harness({ clock: () => t, trustProxy: 1, limits: { preparePerIp: [1, 7_200_000] } });
  assert.equal((await prepareAs(h, v4(3))).p.status, 200);
  t += 3_600_000 + 1;
  assert.equal((await h.call('/api/config')).status, 200); // any request prunes the limiter
  const again = await prepareAs(h, v4(3));
  assert.deepEqual([again.p.status, again.p.json.bucket], [429, 'prepare']);
  t += 3_600_000;
  assert.equal((await prepareAs(h, v4(3))).p.status, 200);
});
