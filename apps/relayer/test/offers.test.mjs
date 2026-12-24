// "Sign first, send later" through the relayer (offers.mjs): quotes, offers taken in, the demo's own burn and the
// visitor's, and the delivery nobody is there for. One simulated world (Base Sepolia, Circle, Stellar's ledger and Horizon, a
// clock) that outlives the relayer processes on it, so a restart is a real one: memory gone, chains as they were. No network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair, StrKey, xdr } from '@stellar/stellar-sdk';
import { HEADER_LEN, hex, parseMessage } from '../../../packages/sdk/src/message.mjs';
import { OFFER_MAX_LEDGERS, OFFER_VALID_LEDGERS, askOffer, offerId, offerPin, quoteChecks, signOffer } from '../../../packages/sdk/src/offer.mjs';
import { relayerApi } from '../../../packages/sdk/src/page.mjs';
import { MAINNET_USDC_ISSUER } from '../../../packages/sdk/src/quote.mjs';
import { burnCalldata, evmKey } from '../practice.mjs';
import { createRelayer, makePriceSource, startRelayer } from '../server.mjs';
import { fakeHorizon, fakePublicRpc, fakeRpc, horizonAccount, horizonTxRecord, landingRecord } from './fakes.mjs';
import { burnMessage, dropped, fakeBase, fakeIris } from './fake-base.mjs';
import { DEPLOYMENTS, PASS, PINNED as SIM_PINNED, SIGN_FIRST, circleKp, circleMessageHex, corruptSignature, rehearsalKp, signFirstPinned, virtualClock, withSignFirst, withoutSignFirst } from './sim.mjs';

const HOUR = 3_600_000;
const MIN = 60_000;
/** The test wallet's key: a test value, on no network. */
const SECRET = `0x${'6e'.repeat(32)}`;
const KEY = evmKey(SECRET);
const WALLET = KEY.address;
const VISITOR = `0x${'7a'.repeat(20)}`; // somebody's own EVM address
const PINNED = signFirstPinned();
const FWD_HEX = hex(StrKey.decodeContract(DEPLOYMENTS.landing.forwarder));
const LABEL = 'Test token and mock forwarder, not Circle.';
const ASSET = { circle: DEPLOYMENTS.landing.usdc_asset, rehearsal: DEPLOYMENTS.mock_rehearsal.test_token_asset };
const kpOf = (n) => Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const txHash = (n) => `0x${n.toString(16).padStart(64, '0')}`;
const wire = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? String(x) : x)));
const IP = '203.0.113.1';

const all = [];
/** The world: `base`, `rpc` options of the fakes. `closing`, `mining`: whether ledgers close and Base mines. */
function world({ base: baseOpts, rpc: rpcOpts } = {}) {
  const clock = virtualClock(Date.UTC(2026, 11, 24));
  const iso = () => new Date(clock.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const w = { clock, iso, closing: true, mining: true, reattested: [], said: [], logs: [], landed: [] };
  w.base = fakeBase({ wallet: WALLET, ...baseOpts });
  w.iris = fakeIris({ domains: [0, 6], onReattest: (n) => w.reattested.push(n) });
  w.horizon = fakeHorizon({ latestLedger: () => w.rpc.st.latestLedger });
  w.rpc = fakeRpc({
    deployments: withSignFirst(),
    paced: true,
    ...rpcOpts,
    onLanded: (hash, landing, tx, at) => {
      const instance = [SIGN_FIRST.circle, DEPLOYMENTS.landing.contract].includes(landing.contractId) ? 'circle' : 'rehearsal';
      w.landed.push({ hash, ...landing, instance, sequence: BigInt(tx.sequence), source: tx.source });
      w.horizon.addTx(horizonTxRecord(tx, { ledger: at, createdAt: iso() }), [landing.recipient]);
      w.trust(landing.recipient, instance);
    },
  });
  /** `g` has an account with the instance's trustline from now on. */
  w.trust = (g, instance = 'circle') => {
    w.horizon.accounts.set(g, horizonAccount(g, { lines: [[ASSET[instance], '1.0000000']] }));
    w.rpc.st.trustlines.add(g);
    w.rpc.st.accounts.add(g);
  };
  clock.every(5_000, () => w.closing && w.rpc.closeLedger());
  clock.every(2_000, () => w.mining && w.base.mine());
  /** Lets time pass until `p` is settled. */
  w.drive = async (p) => {
    let done = false;
    const mark = () => (done = true);
    p.then(mark, mark);
    for (let i = 0; !done; i++) {
      assert.ok(i < 20_000, 'nothing comes of it');
      await clock.runUntil(clock.now() + 250);
    }
    return p;
  };
  w.pass = (ms) => clock.runUntil(clock.now() + ms);
  /** Circle attests a burn: of the demo's wallet, or a visitor's with `sender`. */
  w.attest = (hash, { recipient, sender = WALLET, expires = 0, nonce = hex(Keypair.random().rawPublicKey()), ...rest }) => {
    const m = burnMessage({ recipient, sender, forwarderHex: FWD_HEX, nonce, ...rest });
    m.set(Buffer.from(BigInt(expires).toString(16).padStart(64, '0'), 'hex'), HEADER_LEN + 196);
    w.iris.attest(hash, m);
    return hex(m);
  };
  all.push(w);
  return w;
}

/** A relayer process on `w`: `call` is one API request, waited for. `w.said`, `w.logs`: everything it ever answered or logged. */
function relayer(w = world(), { practice = { key: KEY }, deployments = withSignFirst(), xlmUsd = '0.12', ...opts } = {}) {
  const h = { w };
  h.app = createRelayer({
    deployments,
    relayerKeypair: circleKp,
    rehearsalRelayerKeypair: rehearsalKp,
    rpcServer: w.rpc,
    fetchImpl: (u, i) => (w.base.handles(u) ? w.base : w.iris.handles(u) ? w.iris : w.horizon).fetchImpl(u, i),
    now: w.clock.now,
    sleep: w.clock.sleep,
    log: (m) => w.logs.push(m),
    priceSource: makePriceSource({ xlmUsd }),
    accountCacheMs: 0,
    autoTopUp: false,
    practice,
    ...opts,
  });
  h.ask = async (path, body, { ip = IP, method = body === undefined ? 'GET' : 'POST' } = {}) => {
    const r = await h.app.request({ method, path, body, ip });
    const out = { status: r.status, headers: r.headers, body: wire(r.body) };
    w.said.push(JSON.stringify(out));
    return out;
  };
  h.call = (...a) => w.drive(h.ask(...a));
  h.quote = (instance, recipient, minArrival7, opts) => h.call('/api/offer/quote', { instance, recipient, ...(minArrival7 === undefined ? {} : { minArrival7: String(minArrival7) }) }, opts);
  /** A signed offer on this relayer's quote, checked as a wallet checks it. `change`: terms the wallet signs instead. */
  h.offer = async (kp, { instance = 'circle', min7, change = {}, ip } = {}) => {
    const q = await h.quote(instance, kp.publicKey(), min7, { ip });
    assert.equal(q.status, 200, JSON.stringify(q.body));
    const { terms } = quoteChecks({ quote: q.body, pinned: PINNED, instance, recipient: kp.publicKey(), latestLedger: w.rpc.st.latestLedger, price: null, caps: { networkFeeStroops: 10_000_000n } });
    return { offer: wire(await signOffer({ terms: { ...terms, ...change }, signer: kp })), quote: q.body };
  };
  h.send = (offer, more = {}, opts) => h.call('/api/offer/send', { instance: offer.instance, offer, ...more }, opts);
  h.deliver = (offer, hash, { sourceDomain = 6, ...opts } = {}) => h.call('/api/offer/deliver', { offer, sourceDomain, txHash: hash }, opts);
  h.see = async (id) => (await h.call(`/api/offer/${id}`)).body;
  /** What becomes of the offer: time passes until it is in one of `states`. */
  h.until = async (id, states = ['arrived', 'failed'], ms = 90 * MIN) => {
    const end = w.clock.now() + ms;
    for (;;) {
      const s = await h.see(id);
      if (states.includes(s.state)) return s;
      assert.ok(w.clock.now() < end, `still ${s.state}`);
      await w.pass(1_000);
    }
  };
  h.used = (bucket, key = IP, ms = HOUR) => h.app.limiter.used(bucket, key, ms);
  return h;
}
/** A send, waited for until its burn is known: { id, burnTx }. */
const burned = async (h, offer, opts) => {
  const r = await h.send(offer, {}, opts);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return h.until(r.body.id, ['attesting']);
};
const deliveries = (w) => w.landed.length;
/** An offer no quote was asked for: whatever terms its signer likes. */
const byHand = async (w, kp, { instance = 'circle', fee7 = '0', xlm7 = '16000000', minArrival7 = '1', life = OFFER_VALID_LEDGERS } = {}) => {
  const { latestLedger } = w.rpc.st;
  return wire(await signOffer({ terms: { ...offerPin(PINNED, instance), recipient: kp.publicKey(), fee7, xlm7, minArrival7, validUntilLedger: latestLedger + life, latestLedger }, signer: kp }));
};
const theirs = (kp, more) => ({ recipient: kp.publicKey(), sender: VISITOR, amount6: 25_010_000n, ...more });

after(() => {
  for (const w of all) {
    w.clock.stop();
    for (const line of [...w.logs, ...w.said]) {
      const low = line.toLowerCase();
      assert.ok(!low.includes(SECRET.slice(2)), 'the practice key was printed');
      for (const kp of [circleKp, rehearsalKp]) assert.ok(!line.includes(kp.secret()), 'a relayer key was printed');
    }
    // an offer's text is nobody's business in a log
    for (const line of w.logs) assert.ok(!/AAAAAg[A-Za-z0-9+/]{200}/.test(line) && !/internal error/.test(line), line.slice(0, 200));
  }
});

// ---------------------------------------------------------------- off

/** Every present route, asked once in a fixed order; what is random in an answer (nonces, sessions, hashes) is masked. */
async function presentAnswers(opts) {
  const h = relayer(world(), opts);
  const [a, b] = [kpOf(81), kpOf(82)];
  h.w.trust(b.publicKey());
  const seen = [];
  const ask = async (path, body, method) => {
    const r = await h.call(path, body, method ? { method } : {});
    seen.push([method ?? (body === undefined ? 'GET' : 'POST'), path.replace(/[0-9a-f]{64}/g, '#'), r.status, r.headers, r.body]);
    return r.body;
  };
  await ask('/api/config');
  for (const g of [a.publicKey(), b.publicKey(), 'G123']) await ask(`/api/account/${g}`);
  const message = await ask('/api/rehearsal/message', { recipient: a.publicKey(), amount: '25' });
  await ask('/api/rehearsal/message', { recipient: a.publicKey(), amount: '0' });
  const p = await ask('/api/land/prepare', { instance: 'rehearsal', messageHex: message.messageHex, attestationHex: message.attestationHex });
  await ask('/api/land/prepare', { instance: 'circle', messageHex: `${'00'.repeat(200)}`, attestationHex: 'aa' });
  await ask('/api/land/requote', { session: p.session, measuredResourceFee: '1' });
  await ask('/api/land/submit', { session: p.session, signedEntryXdr: 'AAAA' });
  await ask(`/api/tx/${'1'.repeat(64)}`);
  await ask('/api/practice', { recipient: a.publicKey() });
  await ask(`/api/practice/0x${'2'.repeat(64)}`);
  for (const path of ['/api/offer/quote', '/api/offer/send', '/api/offer/deliver']) await ask(path, { instance: 'circle', recipient: a.publicKey() });
  for (const path of [`/api/offer/${'3'.repeat(64)}`, '/api/offer', '/api/offer/', '/api/nothing', '/healthz']) await ask(path);
  for (const [path, method] of [['/api/offer/quote', 'GET'], ['/api/config', 'POST'], ['/api/land/prepare', 'GET']]) await ask(path, undefined, method);
  const mask = (s) => s.replace(/"(session|nonce|bind|messageHex|attestationHex|entryXdr|burnTx|explorer|requestId)":"[^"]*"/g, '"$1":"#"').replace(/0x[0-9a-f]{64}|\b[0-9a-f]{64}\b/g, '#');
  return JSON.parse(mask(JSON.stringify(seen)));
}

test('off, by the deployment or by SIGN_FIRST=0: every present route answers the same, /api/offer/... is no endpoint, nothing is kept', async () => {
  const unpinned = await presentAnswers({ deployments: withoutSignFirst() });
  const off = await presentAnswers({ signFirst: false });
  assert.deepEqual(off, unpinned);
  const nulls = await presentAnswers({ deployments: { ...DEPLOYMENTS, sign_first: { wasm_sha256: null, circle: { contract: null }, rehearsal: { contract: null } } } });
  assert.deepEqual(nulls, unpinned);
  const of = (path) => unpinned.filter((x) => x[1].startsWith(path));
  // what /api/config had before the feature, and one key more
  const config = of('/api/config')[0][4];
  assert.equal(config.signFirst, null);
  assert.equal(JSON.stringify(config).includes('offer'), false);
  const nothing = of('/api/nothing')[0];
  assert.deepEqual([nothing[2], nothing[4].code], [404, 'NotFound']);
  for (const x of of('/api/offer')) assert.deepEqual([x[2], x[4]], [404, nothing[4]], `${x[0]} ${x[1]}`);
  const none = relayer(world(), { signFirst: false }).app;
  assert.deepEqual([none.offers, none.healthParts.has('offers')], [null, false]);
  // and on: the same answers to everything that is not the feature's
  const on = await presentAnswers({});
  const words = (list) => list.find((x) => x[1] === '/api/config' && x[2] === 200)[4].limits.text;
  assert.equal(words(on), `${words(unpinned)}. A signature given in advance counts as a landing too when Circle never knew the burn named for it`);
  const rest = (list) => list.filter((x) => !x[1].startsWith('/api/offer')).map((x) => (x[1] === '/api/config' && x[2] === 200 ? [...x.slice(0, 4), { ...x[4], signFirst: null, limits: null }] : x));
  assert.deepEqual(rest(on), rest(unpinned));
});

test('the process: on with the pins, SIGN_FIRST=0 turns it off; its log says which', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-offers-'));
  try {
    writeFileSync(join(dir, 'd.json'), JSON.stringify(withSignFirst()));
    for (const [more, on] of [[{}, true], [{ SIGN_FIRST: '1' }, true], [{ SIGN_FIRST: '0' }, false]]) {
      const lines = [];
      const w = world();
      const env = { PORT: '0', AUTO_TOPUP: '0', KEEPER: '0', DEPLOYMENTS_FILE: join(dir, 'd.json'), PIN_FILE: join(dir, 'pin.mjs'), RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret(), ...more };
      const r = await startRelayer({ env, log: (m) => lines.push(m), overrides: { rpcServer: w.rpc, fetchImpl: w.horizon.fetchImpl, priceSource: makePriceSource({ xlmUsd: '0.12' }) } });
      try {
        const config = await (await fetch(`${r.url}api/config`)).json();
        assert.deepEqual(config.signFirst && Object.fromEntries(Object.entries(config.signFirst).map(([k, v]) => [k, v.contract ?? v])), on ? { ...SIGN_FIRST, validDays: 7, keptHours: 24 } : null);
        const res = await fetch(`${r.url}api/offer/${'1'.repeat(64)}`);
        assert.deepEqual([res.status, (await res.json()).code], [404, on ? 'UnknownOffer' : 'NotFound']);
        assert.equal(lines.some((l) => l.startsWith('sign first: on') && l.includes(SIGN_FIRST.circle)), on);
        assert.ok(!lines.some((l) => l.includes(circleKp.secret())));
      } finally {
        await r.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- POST /api/offer/quote

test('quote: the terms, every line of the fee, seven days; the one-click deposit is 0.999 USDC and the demo pays the network fee', async () => {
  const h = relayer();
  const me = kpOf(41).publicKey();
  assert.equal((await h.call('/api/config')).body.signFirst.circle.oneClick, false); // the wallet's balances are not read yet
  await h.w.pass(2_000);
  const config = (await h.call('/api/config')).body;
  assert.deepEqual(config.signFirst, { circle: { contract: SIGN_FIRST.circle, available: true, oneClick: true }, rehearsal: { contract: SIGN_FIRST.rehearsal, available: true, oneClick: true }, validDays: 7, keptHours: 24 });

  const { status, body: q } = await h.quote('circle', me);
  assert.equal(status, 200);
  assert.deepEqual(
    [q.v, q.network, q.instance, q.contract, q.recipient, q.relayer, q.asset, q.xlm7, q.minArrival7, q.coversNetworkFee, q.accountExists],
    [1, 'testnet', 'circle', SIGN_FIRST.circle, me, circleKp.publicKey(), ASSET.circle, '16000000', '9990000', true, false],
  );
  // 1.6 XLM at 0.12 is 0.192, the service fee 0.05; the network fee is shown and not charged
  assert.deepEqual([q.breakdown.advanceValue7, q.breakdown.margin7, q.breakdown.networkFeeStroops, q.breakdown.networkFeeCovered, q.fee7, q.keep7], ['1920000', '500000', '77399', true, '2420000', '7570000']);
  assert.equal(q.validUntilLedger - q.latestLedger, OFFER_VALID_LEDGERS);
  assert.equal(q.networkFeeBasis, 'floor');
  assert.equal(q.label, undefined);

  const mine = (await h.quote('circle', me, 250_000_000n)).body; // a deposit of the visitor's own
  assert.equal(mine.coversNetworkFee, false);
  assert.equal(BigInt(mine.fee7), 1_920_000n + 500_000n + BigInt(mine.breakdown.networkFee7));
  assert.equal(mine.breakdown.networkFeeCovered, undefined);
  const r = (await h.quote('rehearsal', me)).body;
  assert.deepEqual([r.minArrival7, r.contract, r.relayer, r.label, r.coversNetworkFee], ['1000000000', SIGN_FIRST.rehearsal, rehearsalKp.publicKey(), LABEL, false]);
  assert.equal(h.used('offerquote'), 3);
  assert.equal(h.w.base.burns.length + h.w.rpc.calls.send.length, 0);
});

test('quote: the network fee is 1.25 x the new contract\'s own deliveries, before there are any 1.375 x the landings, never under 77,399', async () => {
  const fee = async (h) => {
    const { body } = await h.quote('circle', kpOf(41).publicKey(), 250_000_000n);
    return [body.breakdown.networkFeeStroops, body.networkFeeBasis];
  };
  const add = (w, fn, maxFee, ledger) => w.horizon.addTx(landingRecord({ relayer: circleKp.publicKey(), contract: fn === 'land' ? DEPLOYMENTS.landing.contract : SIGN_FIRST.circle, fn, maxFee: BigInt(maxFee), ledger, createdAt: w.iso() }));
  const w = world();
  add(w, 'land', 100_000, 4_001);
  assert.deepEqual(await fee(relayer(w)), ['137500', 'land']);
  add(w, 'land_presigned', 90_000, 4_002);
  assert.deepEqual(await fee(relayer(w)), ['112500', 'own']);
  const cheap = world();
  add(cheap, 'land', 20_000, 4_001);
  assert.deepEqual(await fee(relayer(cheap)), ['77399', 'floor']);
});

test('quote: what is refused, before anything is signed: a trustline, too little, an unmarketable price, malformed input', async () => {
  const h = relayer();
  const me = kpOf(41).publicKey();
  h.w.trust(kpOf(42).publicKey());
  h.w.trust(kpOf(43).publicKey(), 'rehearsal');
  const code = async (body) => {
    const r = await h.call('/api/offer/quote', body);
    return [r.status, r.body.code];
  };
  assert.deepEqual(await code({ instance: 'circle', recipient: kpOf(42).publicKey() }), [409, 'AlreadySetUp']);
  assert.deepEqual(await code({ instance: 'rehearsal', recipient: kpOf(43).publicKey() }), [409, 'AlreadySetUp']);
  assert.equal((await h.quote('circle', kpOf(43).publicKey())).status, 200); // the other token's trustline is not this one's
  const small = await h.quote('circle', me, 2_000_000n);
  assert.deepEqual([small.status, small.body.code], [422, 'ArrivalTooSmall']);
  assert.equal((await h.quote('circle', me, small.body.neededArrival7)).status, 200);
  assert.equal((await h.quote('circle', me, BigInt(small.body.neededArrival7) - 10n)).status, 422);
  for (const minArrival7 of ['0', '-1', '1.5', '01', 'lots', '9'.repeat(19), 250_000_000, [], {}]) assert.deepEqual(await code({ instance: 'circle', recipient: me, minArrival7 }), [400, 'BadAmount'], String(minArrival7));
  for (const minArrival7 of ['1000000005', '999990', '10000000010']) assert.deepEqual(await code({ instance: 'rehearsal', recipient: me, minArrival7 }), [400, 'BadAmount'], minArrival7);
  for (const instance of [undefined, null, 'mainnet', '__proto__', ['circle']]) assert.deepEqual(await code({ instance, recipient: me }), [400, 'BadInstance']);
  for (const recipient of ['G123', undefined, null, 7, SIGN_FIRST.circle]) assert.deepEqual(await code({ instance: 'circle', recipient }), [400, 'BadAddress']);
  // the price fallback is a stand-in for test tokens: no Circle quote on it, a rehearsal one is fine
  const dark = relayer(world(), { priceSource: { get: async () => ({ xlmUsd: '0.25', source: 'fallback', fetchedAt: null, label: 'fallback' }), view: () => ({}) } });
  const r = await dark.quote('circle', me);
  assert.deepEqual([r.status, r.body.code, r.body.limit], [503, 'Busy', 'price']);
  assert.equal(dark.used('offerquote'), 0); // nobody's fault: the token went back
  assert.equal((await dark.quote('rehearsal', me)).status, 200);
});

test('quote: what would refuse the offer refuses the quote: the hour\'s landings, its offers, the places; and /api/config says it', async () => {
  const h = relayer(world(), { limits: { landPerIp: [1, HOUR], offerPerIp: [2, HOUR] }, offers: { maxOpen: 3 } });
  const ask = async (ip, ...min7) => {
    const r = await h.quote('circle', kpOf(60).publicKey(), min7[0], { ip });
    if (r.status !== 200) assert.match(r.body.error, /nothing to sign yet/);
    return [r.status, r.body.code ?? null, r.body.limit ?? null];
  };
  assert.deepEqual(await ask(IP, 250_000_000n), [200, null, null]);
  const { offer } = await h.offer(kpOf(51), { min7: 250_000_000n });
  h.w.attest(txHash(1), theirs(kpOf(51)));
  await h.until((await h.deliver(offer, txHash(1))).body.id);
  assert.deepEqual(await ask(IP, 250_000_000n), [429, 'RateLimited', null]); // the landing of this hour is made
  for (let i = 0; i < 2; i++) await h.call('/api/offer/send', { instance: 'circle', offer: {} }, { ip: '198.51.100.7' });
  assert.deepEqual(await ask('198.51.100.7'), [429, 'RateLimited', null]);
  const wait = [];
  for (const n of [61, 62, 63]) wait.push(await h.offer(kpOf(n), { min7: 250_000_000n, ip: `192.0.2.${n}` }));
  const { signFirst } = (await h.call('/api/config')).body;
  assert.equal(signFirst.circle.available, true);
  for (const [i, { offer: o }] of wait.entries()) assert.equal((await h.deliver(o, txHash(10 + i), { ip: `192.0.2.${61 + i}` })).status, 200);
  assert.deepEqual(await ask('198.51.100.9'), [503, 'Busy', 'offers']);
  assert.deepEqual(await ask('198.51.100.9', 250_000_000n), [503, 'Busy', 'offers']);
  const full = (await h.call('/api/config')).body.signFirst;
  assert.deepEqual([full.circle.available, full.circle.oneClick, full.rehearsal.available], [false, false, false]);
});

test('quote: one contract deployed, no practice wallet, an empty one, a relayer out of XLM', async () => {
  const me = kpOf(41).publicKey();
  const only = relayer(world(), { deployments: withSignFirst(DEPLOYMENTS, 'rehearsal') });
  assert.deepEqual((await only.call('/api/config')).body.signFirst.circle, { contract: null, available: false, oneClick: false });
  assert.deepEqual([(await only.quote('circle', me)).status, (await only.quote('rehearsal', me)).status], [404, 200]);

  const none = relayer(world(), { practice: null });
  const { circle } = (await none.call('/api/config')).body.signFirst;
  assert.deepEqual([circle.available, circle.oneClick], [true, false]);
  assert.deepEqual((await none.quote('circle', me)).body.code, 'PracticeOff');
  const { offer } = await none.offer(kpOf(41), { min7: 250_000_000n }); // the visitor's own deposit is still served
  assert.deepEqual([(await none.send(offer)).body.code], ['PracticeOff']);

  const empty = relayer(world({ base: { usdc6: 999_999n } }));
  await empty.call('/api/config');
  await empty.w.pass(2_000);
  const r = await empty.quote('circle', me);
  assert.deepEqual([r.status, r.body.code, r.body.retryAfterSec], [503, 'PracticeEmpty', 600]);
  assert.equal((await empty.call('/api/config')).body.signFirst.circle.oneClick, false);

  const poor = relayer(world({ rpc: { relayerXlm: 0n } }));
  await poor.w.drive(poor.app.balances.refresh().catch(() => {}));
  for (const l of Object.values(poor.app.lanes)) l.sender.balance.stroops = 0n;
  assert.equal((await poor.quote('circle', me)).status, 503);
  assert.equal((await poor.call('/api/config')).body.signFirst.circle.available, false);
});

// ---------------------------------------------------------------- the one-click deposit

test('one click: signed, burned once, delivered by the relayer alone; the wallet\'s own flow (askOffer) from quote to money', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const api = relayerApi({
    base: 'http://relayer.test',
    fetchImpl: async (url, init = {}) => {
      const r = await h.ask(new URL(url).pathname, init.body ? JSON.parse(init.body) : undefined);
      return new Response(JSON.stringify(r.body), { status: r.status, headers: r.headers });
    },
  });
  const config = (await h.call('/api/config')).body;
  const asked = await h.w.drive(
    askOffer({ api, config, pinned: PINNED, instance: 'circle', recipient: kp.publicKey(), fetchImpl: (u, i) => (String(u).includes('/order_book') ? Promise.reject(new TypeError('fetch failed')) : h.w.horizon.fetchImpl(u, i)), rpcFetch: fakePublicRpc(h.w.rpc).fetchImpl }),
  );
  assert.deepEqual([asked.receipt.minArrival7, asked.receipt.fee7, asked.receipt.keep7, asked.receipt.networkFeeCovered], [9_990_000n, 2_420_000n, 7_570_000n, true]);
  const offer = await signOffer({ terms: asked.terms, signer: kp });

  const r = await h.send(offer);
  assert.deepEqual([r.status, r.body.id, r.body.state], [200, offerId(offer), 'sending']); // answered at once
  const { burnTx } = await h.until(r.body.id, ['attesting']);
  assert.match(burnTx, /^0x[0-9a-f]{64}$/);
  await h.w.pass(20_000);
  assert.equal(deliveries(h.w), 0); // Circle has not attested yet
  h.w.attest(burnTx, { recipient: kp.publicKey() });
  // nobody asks: the page is closed. It arrives all the same
  await h.w.pass(60_000);
  assert.equal(deliveries(h.w), 1);
  const s = await h.see(r.body.id);
  assert.deepEqual([s.state, s.burnTx, s.minted7, s.fee7, s.keep7, s.reason, s.again], ['arrived', burnTx, '9998700', '2420000', '7578700', null, false]);
  assert.equal(s.landingTx, h.w.landed[0].hash);
  assert.equal(s.explorer, `https://stellar.expert/explorer/testnet/tx/${s.landingTx}`);
  assert.ok(s.ledger > 5_000);
  assert.deepEqual(h.w.landed.map((l) => [l.contractId, l.recipient, l.xlm]), [[SIGN_FIRST.circle, kp.publicKey(), 16_000_000n]]);
  assert.equal(h.w.base.burns.length, 1);
  // the present routes know the transaction as one of theirs, and the next quote has a history of its own
  assert.equal((await h.call(`/api/account/${kp.publicKey()}`)).body.instances.circle.landingNeeded, false);
  assert.equal((await h.quote('circle', kpOf(52).publicKey(), 250_000_000n)).body.networkFeeBasis, 'own');
  // the memory holds what the answer needs and no more
  assert.deepEqual(['checked', 'got', 'lane', 'seat', 'tokens'].filter((k) => k in h.app.offers.records.get(r.body.id)), []);
});

test('the same offer again, by anyone, at once or later: one id, one burn, one delivery, one place in the limits', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const { offer } = await h.offer(kp);
  const body = { instance: 'circle', offer };
  const both = await h.w.drive(Promise.all(['203.0.113.1', '203.0.113.1', '198.51.100.7'].map((ip) => h.ask('/api/offer/send', body, { ip }))));
  assert.deepEqual(new Set(both.map((r) => `${r.status} ${r.body.id}`)), new Set([`200 ${offerId(offer)}`]));
  const { id, burnTx } = await h.until(both[0].body.id, ['attesting']);
  for (const ip of ['203.0.113.1', '198.51.100.9']) assert.deepEqual([(await h.send(offer, {}, { ip })).body.state], ['attesting']);
  assert.deepEqual([h.used('offer', '*'), h.used('practice:hour', '*'), h.used('land:circle', '*'), h.used('offer', '198.51.100.9')], [1, 1, 1, 0]);
  h.w.attest(burnTx, { recipient: kp.publicKey() });
  assert.equal((await h.until(id)).state, 'arrived');
  assert.equal((await h.send(offer)).body.state, 'arrived');
  assert.deepEqual([h.w.base.burns.length, deliveries(h.w), h.used('offer', '*')], [1, 1, 1]);
});

test('a second offer of the same address gets the same burn: one burn per address, one delivery, and the later offer says why', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const [a, b] = [(await h.offer(kp)).offer, (await h.offer(kp)).offer];
  assert.notEqual(offerId(a), offerId(b));
  const [x, y] = await h.w.drive(Promise.all([h.ask('/api/offer/send', { instance: 'circle', offer: a }), h.ask('/api/offer/send', { instance: 'circle', offer: b }, { ip: '198.51.100.7' })]));
  const { burnTx } = await h.until(x.body.id, ['attesting']);
  h.w.attest(burnTx, { recipient: kp.publicKey() });
  const [s, t] = [await h.until(x.body.id), await h.until(y.body.id)].sort((p, q) => (p.state < q.state ? -1 : 1));
  assert.deepEqual([s.state, t.state, t.reason, t.again], ['arrived', 'failed', 'AlreadySetUp', false]);
  assert.equal(s.burnTx, t.burnTx);
  assert.deepEqual([h.w.base.burns.length, deliveries(h.w), h.w.rpc.st.failedOnApply], [1, 1, 0]);
  assert.deepEqual(h.app.healthParts.get('offers')(), { waiting: 0, kept: 2, arrived: 1, failed: 1, lastReason: 'AlreadySetUp' });
});

test('two offers of one address and two burns, attested at the same moment: one after the other, so none is sent only to fail on the ledger', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const offers = [(await h.offer(kp, { min7: 250_000_000n })).offer, (await h.offer(kp, { min7: 250_000_000n })).offer];
  for (const n of [1, 2]) h.w.attest(txHash(n), { recipient: kp.publicKey(), sender: VISITOR, amount6: 25_010_000n });
  const asked = await h.w.drive(Promise.all(offers.map((offer, i) => h.ask('/api/offer/deliver', { offer, sourceDomain: 6, txHash: txHash(i + 1) }))));
  const ends = [];
  for (const r of asked) ends.push(await h.until(r.body.id));
  assert.deepEqual(ends.map((s) => [s.state, s.reason]).sort(), [['arrived', null], ['failed', 'AlreadySetUp']]);
  assert.deepEqual([h.w.rpc.calls.send.length, h.w.rpc.st.failedOnApply], [1, 0]);
});

test('a visitor who has a burn from the present flow: the offer is delivered with it, no second one is made', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const { body } = await h.call('/api/practice', { recipient: kp.publicKey() });
  await h.w.pass(5_000);
  const { offer } = await h.offer(kp);
  const s = await burned(h, offer);
  assert.equal(s.burnTx, body.burnTx);
  h.w.attest(body.burnTx, { recipient: kp.publicKey() });
  assert.equal((await h.until(s.id)).state, 'arrived');
  assert.deepEqual([h.w.base.burns.length, h.used('practice:hour', '*')], [1, 1]);
});

test('a rehearsal: the relayer issues its own message and delivers it; everything it says carries the label', async () => {
  const h = relayer(world(), { practice: null });
  const kp = kpOf(51);
  const { offer } = await h.offer(kp, { instance: 'rehearsal', min7: 250_000_000n });
  const r = await h.send(offer);
  assert.deepEqual([r.status, r.body.state, r.body.label], [200, 'delivering', LABEL]);
  const s = await h.until(r.body.id);
  assert.deepEqual([s.state, s.minted7, s.burnTx, s.label], ['arrived', '250000000', null, LABEL]);
  assert.deepEqual(h.w.landed.map((l) => [l.contractId, l.source]), [[SIGN_FIRST.rehearsal, rehearsalKp.publicKey()]]);
  assert.equal(h.w.iris.calls.length, 0);
  // no burn to look up
  assert.deepEqual([(await h.deliver(offer, txHash(1))).status, (await h.call('/api/offer/send', { instance: 'circle', offer })).body.code], [400, 'PracticeOff']);
});

test('send and deliver at once with the same offer: the second one is judged by what became of the first', async () => {
  for (const order of ['send', 'deliver']) {
    const h = relayer();
    const kp = kpOf(51);
    const { offer } = await h.offer(kp);
    const calls = [() => h.ask('/api/offer/send', { instance: 'circle', offer }), () => h.ask('/api/offer/deliver', { offer, sourceDomain: 6, txHash: txHash(7) })];
    if (order === 'deliver') calls.reverse();
    const [first, second] = await h.w.drive(Promise.all(calls.map((c) => c())));
    assert.equal(first.status, 200);
    if (order === 'send') assert.deepEqual([second.status, second.body.code], [409, 'OfferBusy']); // the hash is not lost without a word
    else assert.deepEqual([second.status, second.body.burnTx], [200, txHash(7)]);
    await h.w.pass(10_000);
    assert.equal(h.w.base.burns.length, order === 'send' ? 1 : 0);
  }
});

test('an offer whose XLM cannot open the address now: the demo burns nothing and issues nothing for it', async () => {
  const h = relayer();
  for (const instance of ['circle', 'rehearsal']) {
    const kp = kpOf(51);
    const short = await byHand(h.w, kp, { instance, fee7: '3000000', xlm7: '14000000', minArrival7: '9990000' });
    const r = await h.send(short);
    assert.deepEqual([r.status, r.body.code], [409, 'AdvanceTooSmall'], instance);
    assert.match(r.body.error, /the signature is unused/);
    assert.equal(h.app.offers.records.size, 0);
  }
  assert.deepEqual([h.w.base.delivered.length, h.used('practice:hour', '*'), h.used('land:circle', '*'), h.w.rpc.calls.simulate.length], [0, 0, 0, 0]);
  // the 0.1 XLM a quote leaves free is no reason to refuse
  assert.equal((await h.send(await byHand(h.w, kpOf(52), { fee7: '3000000', xlm7: '15000000', minArrival7: '9990000' }))).status, 200);
});

// ---------------------------------------------------------------- restarts

test('a restart between the burn and the delivery: the page asks again with the same offer; the burn is found, not made again', async () => {
  const w = world();
  const kp = kpOf(51);
  const first = relayer(w);
  const { offer } = await first.offer(kp);
  const { id, burnTx } = await burned(first, offer);
  await w.drive(first.app.drain());
  first.app.offers.stop();
  await w.drive(first.app.offers.idle()); // the old process ends without waiting for Circle
  await w.pass(20_000);

  const second = relayer(w);
  assert.deepEqual([(await second.call(`/api/offer/${id}`)).body.code], ['UnknownOffer']);
  const r = await second.send(offer);
  assert.deepEqual([r.status, r.body.id], [200, id]);
  assert.equal((await second.until(id, ['attesting'])).burnTx, burnTx); // from the chain's logs
  w.attest(burnTx, { recipient: kp.publicKey() });
  assert.equal((await second.until(id)).state, 'arrived');
  assert.deepEqual([w.base.burns.length, deliveries(w)], [1, 1]);

  // and once more after it arrived: found in the address's own transactions
  const third = relayer(w);
  const again = await third.send(offer);
  assert.deepEqual([again.body.state, again.body.landingTx, again.body.minted7], ['arrived', w.landed[0].hash, '9998700']);
  assert.deepEqual([w.base.burns.length, deliveries(w), third.used('land:circle', '*')], [1, 1, 0]);
});

test('delivered, then forgotten, and the seven days are over: still "arrived"; "expired" only when the address has no such delivery', async () => {
  const w = world();
  const kp = kpOf(51);
  const first = relayer(w);
  const { offer } = await first.offer(kp, { min7: 250_000_000n });
  const unused = (await first.offer(kpOf(52), { min7: 250_000_000n })).offer;
  w.attest(txHash(7), theirs(kp));
  assert.equal((await first.until((await first.deliver(offer, txHash(7))).body.id)).state, 'arrived');
  first.app.offers.stop();
  w.rpc.st.latestLedger = offer.validUntilLedger + 10;

  const second = relayer(w);
  const r = await second.deliver(offer, txHash(7));
  assert.deepEqual([r.status, r.body.state, r.body.landingTx, r.body.minted7], [200, 'arrived', w.landed[0].hash, '250098700']);
  assert.equal((await second.see(r.body.id)).state, 'arrived');
  const send = await relayer(w).send(offer);
  assert.deepEqual([send.status, send.body.state], [200, 'arrived']);
  assert.deepEqual([(await second.deliver(unused, txHash(8))).body.code], ['Expired']);
  // not "expired" while nobody can tell
  const third = relayer(w);
  const real = w.horizon.fetchImpl;
  w.horizon.fetchImpl = async () => new Response('{}', { status: 503 });
  const none = await third.deliver(offer, txHash(7));
  w.horizon.fetchImpl = real;
  assert.deepEqual([none.status, none.body.code], [502, 'Upstream']);
  // an offer that was never good is not searched for
  const asked = w.horizon.calls.length;
  assert.equal((await third.deliver({ ...offer, fee7: '1' }, txHash(7))).status, 410);
  assert.equal(w.horizon.calls.length, asked);
  assert.equal(deliveries(w), 1);
});

test('a restart a day later: with the burn the page kept it is delivered; without it nothing is burned on a guess', async () => {
  const w = world();
  const kp = kpOf(51);
  const first = relayer(w);
  const { offer } = await first.offer(kp);
  const { id, burnTx } = await burned(first, offer);
  first.app.offers.stop();
  await w.pass(3 * HOUR);

  const second = relayer(w);
  const r = await second.send(offer);
  assert.deepEqual([r.status, r.body.code], [409, 'SendUnsure']);
  assert.equal(second.used('practice:hour', '*'), 0);
  w.attest(burnTx, { recipient: kp.publicKey() });
  const known = await second.send(offer, { burnTx });
  assert.deepEqual([known.status, known.body.id, known.body.burnTx], [200, id, burnTx]);
  assert.equal((await second.until(id)).state, 'arrived');
  assert.equal(w.base.burns.length, 1);
  for (const bad of ['0x12', 7, `${burnTx}00`]) assert.deepEqual([(await second.send(offer, { burnTx: bad })).body.code], ['BadHash']);
});

test('a process that was there when the offer was quoted knows: an offer sent hours later is burned for', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const { offer } = await h.offer(kp);
  await h.w.pass(3 * HOUR);
  const s = await burned(h, offer);
  assert.equal(h.w.base.burns.length, 1);
  h.w.attest(s.burnTx, { recipient: kp.publicKey() });
  assert.equal((await h.until(s.id)).state, 'arrived');
});

test('a delivery that went out just before the process died: the next one finds it, and never pays twice', async () => {
  const w = world();
  const kp = kpOf(51);
  const first = relayer(w);
  const { offer } = await first.offer(kp);
  const { id, burnTx } = await burned(first, offer);
  w.closing = false; // the transaction waits for its ledger
  w.attest(burnTx, { recipient: kp.publicKey() });
  await w.pass(10_000);
  assert.equal(w.rpc.calls.send.length, 1);
  assert.equal((await first.see(id)).state, 'delivering');
  const second = relayer(w);
  const r = await second.send(offer, { burnTx });
  assert.equal(r.status, 200);
  await w.pass(4_000);
  w.closing = true;
  const s = await second.until(id);
  assert.deepEqual([s.state, s.landingTx], ['arrived', w.landed[0].hash]);
  assert.equal(deliveries(w), 1);
});

test('draining: nothing new is taken in, a delivery on its way is finished, one still waiting for Circle is left to the next process', async () => {
  const w = world();
  const h = relayer(w);
  const [a, b] = [kpOf(51), kpOf(52)];
  const going = (await h.offer(a)).offer;
  const waiting = (await h.offer(b, { min7: 250_000_000n })).offer;
  const { id, burnTx } = await burned(h, going);
  await h.deliver(waiting, txHash(9));
  w.closing = false;
  w.attest(burnTx, { recipient: a.publicKey() });
  await w.pass(10_000);
  assert.equal(w.rpc.calls.send.length, 1);
  assert.equal(h.app.landingsInProgress, 1);
  const end = h.app.drain();
  for (const path of ['/api/offer/quote', '/api/offer/send', '/api/offer/deliver']) {
    const r = await h.call(path, { instance: 'circle', offer: waiting, recipient: b.publicKey(), sourceDomain: 6, txHash: txHash(9) });
    assert.deepEqual([r.status, r.body.code, r.body.limit], [503, 'Busy', 'restarting'], path);
  }
  assert.equal((await h.call('/api/config')).body.signFirst.circle.available, false);
  w.closing = true;
  await w.drive(end);
  assert.equal((await h.see(id)).state, 'arrived');
  await w.drive(h.app.offers.idle());
  assert.equal((await h.see(offerId(waiting))).state, 'attesting');
  const polls = w.iris.calls.length;
  await w.pass(5 * MIN);
  assert.equal(w.iris.calls.length, polls);
});

test('a drain that begins while the network is asked about an offer: it is not taken in, and counted for nobody', async () => {
  for (const [instance, min7] of [['circle', 250_000_000n], ['rehearsal'], ['circle']]) {
    const w = world();
    const h = relayer(w);
    const { offer } = await h.offer(kpOf(51), { instance, min7 });
    if (min7) w.attest(txHash(7), theirs(kpOf(51)));
    const { fetchImpl } = w.horizon;
    let drained;
    w.horizon.fetchImpl = async (u, i) => {
      if (String(u).includes(`/accounts/${kpOf(51).publicKey()}`)) drained ??= h.app.drain();
      return fetchImpl(u, i);
    };
    const r = await (min7 ? h.deliver(offer, txHash(7)) : h.send(offer));
    assert.ok(drained, 'it began while the account was read');
    assert.deepEqual([r.status, r.body.code, r.body.limit], [503, 'Busy', 'restarting'], instance);
    assert.deepEqual([h.app.offers.records.size, h.app.offers.health().waiting, h.used('offer'), h.used('offer', '*')], [0, 0, 0, 0]);
    await w.pass(MIN);
    assert.deepEqual([deliveries(w), w.base.delivered.length], [0, 0]);
  }
});

// ---------------------------------------------------------------- a burn the visitor made

test('the visitor\'s own burn: looked up by its hash on any chain, delivered when Circle attests it, twenty minutes later too', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const { offer } = await h.offer(kp, { min7: 250_000_000n });
  const r = await h.deliver(offer, txHash(7), { sourceDomain: 0 });
  assert.deepEqual([r.status, r.body.state, r.body.burnTx, r.body.sourceDomain, r.body.waitsUpToSec], [200, 'attesting', txHash(7), 0, 1_800]);
  assert.match(r.body.note, /up to 30 minutes.*about 20 minutes/);
  h.w.iris.pending(txHash(7));
  await h.w.pass(20 * MIN);
  assert.equal((await h.see(r.body.id)).state, 'attesting');
  assert.ok(h.w.iris.calls.length < 60, `${h.w.iris.calls.length} lookups in 20 minutes`);
  h.w.attest(txHash(7), { recipient: kp.publicKey(), sender: VISITOR, amount6: 30_000_000n, sourceDomain: 0 });
  const s = await h.until(r.body.id);
  assert.deepEqual([s.state, s.minted7, s.fee7], ['arrived', '299998700', offer.fee7]); // more than the minimum: the rest is the recipient's
  assert.equal(h.w.base.delivered.length, 0);
});

test('a transfer that does not fit: dust, somebody else\'s, not through Circle\'s forwarder; the signature stays good for the right one', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const { offer } = await h.offer(kp, { min7: 250_000_000n });
  const burn = { recipient: kp.publicKey(), sender: VISITOR, amount6: 25_010_000n };
  h.w.attest(txHash(1), { ...burn, amount6: 10n }); // dust, sent by anybody, attested first
  h.w.attest(txHash(2), { ...burn, recipient: kpOf(52).publicKey() });
  h.w.attest(txHash(3), { ...burn, forwarderHex: '11'.repeat(32) });
  h.w.attest(txHash(4), burn);
  for (const [n, reason] of [[1, 'ArrivalBelowMinimum'], [2, 'AnotherTransfer'], [3, 'AnotherTransfer']]) {
    const s = await h.until((await h.deliver(offer, txHash(n))).body.id);
    assert.deepEqual([s.state, s.reason, s.again, s.landingTx], ['failed', reason, true, null]);
  }
  assert.equal(h.w.rpc.calls.send.length + h.w.rpc.calls.simulate.length, 0);
  assert.deepEqual([h.used('land:circle', '*'), h.used('land', `circle:${IP}`)], [0, 0]); // nothing was sent: the landing's place went back
  const s = await h.until((await h.deliver(offer, txHash(4))).body.id);
  assert.deepEqual([s.state, s.burnTx, s.minted7], ['arrived', txHash(4), '250098700']);
});

test('a mistyped hash holds nothing up: another one takes its place; a burn of the demo\'s own is not swapped', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const { offer } = await h.offer(kp, { min7: 250_000_000n });
  const { body } = await h.deliver(offer, txHash(1));
  await h.w.pass(30_000);
  assert.equal((await h.deliver(offer, txHash(1))).body.state, 'attesting');
  h.w.attest(txHash(2), { recipient: kp.publicKey(), sender: VISITOR, amount6: 25_010_000n });
  const r = await h.deliver(offer, txHash(2));
  assert.deepEqual([r.body.id, r.body.burnTx], [body.id, txHash(2)]);
  assert.equal((await h.until(body.id)).state, 'arrived');
  await h.w.drive(h.app.offers.idle());
  assert.equal((await h.see(body.id)).state, 'arrived'); // the first one's wait ended without a word
  // also when Circle answers for the first one just after the second took its place
  const two = (await h.offer(kpOf(53), { min7: 250_000_000n })).offer;
  let answer;
  h.w.iris.on((hash) => (hash === txHash(11) ? new Promise((r) => (answer = () => r(undefined))) : undefined));
  const first = (await h.deliver(two, txHash(11))).body;
  await h.w.pass(500);
  h.w.attest(txHash(11), { recipient: kpOf(53).publicKey(), sender: VISITOR, amount6: 10n });
  h.w.attest(txHash(12), { recipient: kpOf(53).publicKey(), sender: VISITOR, amount6: 25_010_000n });
  assert.equal((await h.deliver(two, txHash(12))).body.burnTx, txHash(12));
  answer();
  h.w.iris.on(null);
  assert.equal((await h.until(first.id)).state, 'arrived');

  const mine = (await h.offer(kpOf(52))).offer;
  await burned(h, mine);
  const no = await h.deliver(mine, txHash(3));
  assert.deepEqual([no.status, no.body.code, no.body.id], [409, 'OfferBusy', offerId(mine)]);
});

test('a mistyped hash is corrected with two offers waiting as well: the place it has is its own', async () => {
  const h = relayer();
  const offers = [];
  for (const n of [51, 52]) offers.push((await h.offer(kpOf(n), { min7: 250_000_000n })).offer);
  for (const [i, offer] of offers.entries()) assert.equal((await h.deliver(offer, txHash(i + 1))).status, 200);
  const r = await h.deliver(offers[1], txHash(3));
  assert.deepEqual([r.status, r.body.burnTx], [200, txHash(3)]);
  assert.equal(h.app.offers.health().waiting, 2);
});

test('somebody else with a copy of the offer: a burn Circle has seen keeps its place, an unknown hash does not', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const { offer } = await h.offer(kp, { min7: 250_000_000n });
  const { id } = (await h.deliver(offer, txHash(7))).body;
  h.w.iris.pending(txHash(7));
  await h.w.pass(MIN);
  const other = await h.deliver(offer, txHash(666), { ip: '198.51.100.66' });
  assert.deepEqual([other.status, other.body.code], [409, 'OfferBusy']);
  h.w.attest(txHash(7), theirs(kp));
  assert.deepEqual([(await h.until(id)).state, deliveries(h.w)], ['arrived', 1]);
  // the other way round: an invented hash came first
  const two = (await h.offer(kpOf(52), { min7: 250_000_000n })).offer;
  await h.deliver(two, txHash(667), { ip: '198.51.100.66' });
  await h.w.pass(MIN);
  assert.equal((await h.deliver(two, txHash(8))).body.burnTx, txHash(8));
});

test('a hash Circle knows nothing of is given up after ten minutes, asked for ever more slowly; one it has seen is waited for', async () => {
  const h = relayer();
  const [a, b] = [(await h.offer(kpOf(51), { min7: 250_000_000n })).offer, (await h.offer(kpOf(52), { min7: 250_000_000n })).offer];
  const from = h.w.clock.now();
  const { id } = (await h.deliver(a, txHash(1))).body;
  const s = await h.until(id);
  assert.deepEqual([s.state, s.reason, s.again], ['failed', 'BurnUnknown', true]);
  assert.match(s.detail, /10 minutes.*signature is unused/);
  assert.ok(h.w.clock.now() - from < 12 * MIN);
  assert.ok(h.w.iris.calls.length <= 20, `${h.w.iris.calls.length} lookups`);
  // Circle not answering is not Circle knowing nothing
  h.w.iris.on(() => h.w.iris.reply(500, {}));
  const down = (await h.deliver(a, txHash(1))).body.id;
  await h.w.pass(15 * MIN);
  assert.equal((await h.see(down)).state, 'attesting');
  h.w.iris.on(null);
  h.w.iris.pending(txHash(2));
  const seen = (await h.deliver(b, txHash(2))).body.id;
  await h.w.pass(15 * MIN);
  assert.equal((await h.see(seen)).state, 'attesting');
});

test('one transaction with two burns: the one that pays this address is taken; somebody else\'s alone is another transfer', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const message = (g, nonce, status = 'complete') => ({ status, message: `0x${hex(burnMessage({ recipient: g, sender: VISITOR, forwarderHex: FWD_HEX, amount6: 25_010_000n, nonce }))}`, attestation: status === 'complete' ? `0x${'ab'.repeat(130)}` : 'PENDING' });
  const [other, mine] = [kpOf(52).publicKey(), kp.publicKey()];
  let messages = [message(other, '01'.repeat(32)), message(mine, '02'.repeat(32), 'pending_confirmations')];
  h.w.iris.on(() => h.w.iris.reply(200, { messages }));
  const { offer } = await h.offer(kp, { min7: 250_000_000n });
  const { id } = (await h.deliver(offer, txHash(7))).body;
  await h.w.pass(MIN);
  assert.equal((await h.see(id)).state, 'attesting'); // the other one is attested; this one may still come
  messages = [message(other, '01'.repeat(32)), message(mine, '02'.repeat(32))];
  assert.equal((await h.until(id)).state, 'arrived');
  assert.deepEqual(h.w.landed.map((l) => l.recipient), [mine]);
  messages = [message(other, '03'.repeat(32)), message(other, '04'.repeat(32))];
  const two = (await h.offer(kpOf(53), { min7: 250_000_000n })).offer;
  assert.equal((await h.until((await h.deliver(two, txHash(8))).body.id)).reason, 'AnotherTransfer');
});

test('Circle or the network not answering for minutes is waited out; after half an hour the offer says so and can be asked for again', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const { offer } = await h.offer(kp, { min7: 250_000_000n });
  const down = [() => { throw dropped(); }, () => h.w.iris.reply(500, {}), () => h.w.iris.reply(429, {}, { 'retry-after': '20' }), () => new Response('<html>', { status: 200 })];
  let n = 0;
  h.w.iris.on(() => down[n++ % down.length]());
  const { id } = (await h.deliver(offer, txHash(7))).body;
  await h.w.pass(8 * MIN);
  assert.equal((await h.see(id)).state, 'attesting');
  assert.ok(n > 5);
  const s = await h.until(id);
  assert.deepEqual([s.state, s.reason, s.again], ['failed', 'NotAttested', true]);
  h.w.iris.on(null);
  h.w.attest(txHash(7), { recipient: kp.publicKey(), sender: VISITOR, amount6: 25_010_000n });
  // the RPC drops a connection too
  h.w.rpc.st.drops = 1;
  assert.equal((await h.until((await h.deliver(offer, txHash(7))).body.id)).state, 'arrived');
  assert.equal(deliveries(h.w), 1);
});

test('an attestation that has expired is asked for anew, once, and the new one is delivered', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const { offer } = await h.offer(kp, { min7: 250_000_000n });
  const nonce = '4d'.repeat(32);
  const burn = { recipient: kp.publicKey(), sender: VISITOR, amount6: 25_010_000n, nonce };
  h.w.attest(txHash(7), { ...burn, expires: 4_000 });
  const { id } = (await h.deliver(offer, txHash(7))).body;
  await h.w.pass(3 * MIN);
  assert.deepEqual(h.w.reattested.map((x) => x.replace(/^0x/, '')), [nonce]);
  assert.deepEqual([(await h.see(id)).state, h.w.rpc.calls.simulate.length], ['attesting', 0]);
  h.w.attest(txHash(7), { ...burn, expires: h.w.rpc.st.latestLedger + 17_280 });
  assert.equal((await h.until(id)).state, 'arrived');
});

// ---------------------------------------------------------------- the delivery

test('the network fee rose above what the offer pays: nothing is sent, FeeTooLow; a new signature delivers the same burn', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const { offer, quote } = await h.offer(kp, { min7: 250_000_000n });
  const pays = BigInt(quote.breakdown.networkFeeStroops) + (BigInt(quote.breakdown.margin7) * 100n) / 12n; // the service fee takes the first of it
  h.w.rpc.st.enforceFee = Number(pays) + 50_000;
  h.w.attest(txHash(7), { recipient: kp.publicKey(), sender: VISITOR, amount6: 25_010_000n });
  const s = await h.until((await h.deliver(offer, txHash(7))).body.id);
  assert.deepEqual([s.state, s.reason, s.again, s.landingTx], ['failed', 'FeeTooLow', true, null]);
  assert.match(s.detail, /nothing was sent.*signature is unused/);
  assert.equal(h.w.rpc.calls.send.length, 0);
  // just inside: a small rise comes out of the relayer's margin, not out of the recipient's signature
  h.w.rpc.st.enforceFee = Number(pays) - 50_000;
  const t = await h.until((await h.deliver(offer, txHash(7))).body.id);
  assert.deepEqual([t.state, t.fee7], ['arrived', offer.fee7]);
});

test('the demo\'s own burn: the network fee is the demo\'s even when it rises; the XLM price rising past the fee is seen before the burn', async () => {
  const h = relayer();
  const { offer } = await h.offer(kpOf(51));
  h.w.rpc.st.enforceFee = 6_000_000;
  const s = await burned(h, offer);
  h.w.attest(s.burnTx, { recipient: kpOf(51).publicKey() });
  assert.equal((await h.until(s.id)).state, 'arrived');

  const w = world();
  const cheap = relayer(w);
  const signed = (await cheap.offer(kpOf(52))).offer;
  const dear = relayer(w, { xlmUsd: '0.20' }); // 1.6 XLM are now 0.32, the fee signed 0.242
  const r = await dear.send(signed);
  assert.deepEqual([r.status, r.body.code], [409, 'FeeTooLow']);
  assert.match(r.body.error, /nothing was burned/);
  assert.deepEqual([w.base.delivered.length, dear.used('practice:hour', '*'), dear.used('land:circle', '*')], [0, 0, 0]);
});

test('the trustline came meanwhile: before the burn 409; after it the delivery is refused in simulation, nothing sent', async () => {
  const h = relayer();
  const [a, b] = [kpOf(51), kpOf(52)];
  const one = (await h.offer(a)).offer;
  h.w.trust(a.publicKey());
  const r = await h.send(one);
  assert.deepEqual([r.status, r.body.code], [409, 'AlreadySetUp']);
  assert.equal(h.w.base.delivered.length, 0);
  const two = (await h.offer(b)).offer;
  const s = await burned(h, two);
  h.w.trust(b.publicKey());
  h.w.attest(s.burnTx, { recipient: b.publicKey() });
  const t = await h.until(s.id);
  assert.deepEqual([t.state, t.reason, t.again], ['failed', 'AlreadySetUp', false]);
  assert.equal(h.w.rpc.calls.send.length, 0);
  assert.equal(h.used('offer', '*'), 1); // the first one's place went back, this one's not: the demo's money is gone
});

test('it passes the simulation and fails on the ledger: seen, and the cause named by the next look, not paid for again and again', async () => {
  const w = world();
  const h = relayer(w);
  const kp = kpOf(51);
  const { offer } = await h.offer(kp);
  const s = await burned(h, offer);
  w.closing = false;
  w.attest(s.burnTx, { recipient: kp.publicKey() });
  await w.pass(10_000);
  assert.equal(w.rpc.calls.send.length, 1);
  w.trust(kp.publicKey()); // between the simulation and the ledger
  w.closing = true;
  const t = await h.until(s.id);
  assert.deepEqual([t.state, t.reason], ['failed', 'AlreadySetUp']);
  assert.deepEqual([w.rpc.st.failedOnApply, w.rpc.calls.send.length], [1, 1]);
  assert.match(t.landingTx, /^[0-9a-f]{64}$/); // the one that failed
});

test('failures on the ledger the simulation does not explain: one more try, then it stops paying for them', async () => {
  for (const [times, state, sends] of [[1, 'arrived', 2], [9, 'failed', 2]]) {
    const h = relayer();
    const kp = kpOf(51);
    const { offer } = await h.offer(kp, { min7: 250_000_000n });
    h.w.rpc.st.failNext = times;
    h.w.attest(txHash(7), { recipient: kp.publicKey(), sender: VISITOR, amount6: 25_010_000n });
    const s = await h.until((await h.deliver(offer, txHash(7))).body.id);
    assert.deepEqual([s.state, s.reason, h.w.rpc.calls.send.length], [state, state === 'failed' ? 'txFailed' : null, sends]);
    assert.equal(s.again, state === 'failed');
  }
});

test('no market price when it is to be delivered: the last one read counts, not the fallback, which is twice the market', async () => {
  let price = { xlmUsd: '0.12', source: 'market', fetchedAt: null, label: 'x' };
  const h = relayer(world(), { priceSource: { get: async () => price, view: () => price } });
  const kp = kpOf(51);
  const { offer } = await h.offer(kp, { min7: 250_000_000n });
  price = { xlmUsd: '0.25', source: 'fallback', fetchedAt: null, label: 'x' };
  h.w.attest(txHash(7), { recipient: kp.publicKey(), sender: VISITOR, amount6: 25_010_000n });
  assert.equal((await h.until((await h.deliver(offer, txHash(7))).body.id)).state, 'arrived');
});

test('no market price was ever read: no Circle delivery and no burn on it, whatever fee was signed; with one it is judged', async () => {
  const market = { xlmUsd: '0.12', source: 'horizon-mainnet', fetchedAt: null, label: 'x' };
  const fallback = { ...market, xlmUsd: '0.25', source: 'fallback' };
  let price = fallback;
  const h = relayer(world(), { priceSource: { get: async () => price } });
  const free = await byHand(h.w, kpOf(51)); // fee 0: the relayer would pay the advance and the network fee
  h.w.attest(txHash(7), theirs(kpOf(51), { amount6: 1n, feeExecuted6: 0n }));
  const s = await h.until((await h.deliver(free, txHash(7))).body.id);
  assert.deepEqual([s.state, s.reason, s.again, s.landingTx], ['failed', 'Busy', true, null]);
  assert.deepEqual([h.w.rpc.calls.simulate.length, h.w.rpc.calls.send.length], [0, 0]);
  const before = h.used('offer');
  const send = await h.send(await byHand(h.w, kpOf(52), { fee7: '3000000', minArrival7: '9990000' }));
  assert.deepEqual([send.status, send.body.code, send.body.limit], [503, 'Busy', 'price']);
  assert.deepEqual([h.used('offer'), h.used('offer', '*'), h.used('land:circle', '*')], [before, 0, 0]); // the relayer's own trouble counts for nobody
  assert.match(send.body.error, /nothing was burned/);
  assert.equal(h.w.base.delivered.length, 0);
  price = market;
  assert.equal((await h.until((await h.deliver(free, txHash(7))).body.id)).reason, 'FeeTooLow');
});

test('the price source keeps the last price it read: a page that asked before the order book went away is enough', async () => {
  const book = { base: { asset_type: 'native' }, counter: { asset_code: 'USDC', asset_issuer: MAINNET_USDC_ISSUER }, bids: [{ price_r: { n: 1199, d: 10_000 } }], asks: [{ price_r: { n: 1201, d: 10_000 } }] };
  let up = true;
  const w = world();
  const priceSource = makePriceSource({ now: w.clock.now, sleep: async () => {}, fetchImpl: async () => (up ? new Response(JSON.stringify(book), { status: 200 }) : new Response('', { status: 503 })) });
  const h = relayer(w, { priceSource });
  assert.equal((await h.call('/api/config')).body.price.source, 'horizon-mainnet');
  up = false;
  await w.pass(10 * MIN);
  assert.equal((await h.call('/api/config')).body.price.source, 'fallback');
  const offer = await byHand(w, kpOf(51), { fee7: '3000000', minArrival7: '250000000' });
  w.attest(txHash(7), theirs(kpOf(51)));
  assert.equal((await h.until((await h.deliver(offer, txHash(7))).body.id)).state, 'arrived');
});

test('the order book is down: an offer is judged by the last price anybody read, not by an older one of the offers\' own', async () => {
  let cents = 12;
  const book = () => ({ base: { asset_type: 'native' }, counter: { asset_code: 'USDC', asset_issuer: MAINNET_USDC_ISSUER }, bids: [{ price_r: { n: cents * 100 - 1, d: 10_000 } }], asks: [{ price_r: { n: cents * 100 + 1, d: 10_000 } }] });
  const w = world();
  const priceSource = makePriceSource({ now: w.clock.now, sleep: async () => {}, fetchImpl: async () => (cents ? new Response(JSON.stringify(book()), { status: 200 }) : new Response('', { status: 503 })) });
  const h = relayer(w, { priceSource });
  const { offer } = await h.offer(kpOf(51), { min7: 250_000_000n }); // quoted at 0.12
  cents = 36; // three times as dear, and a page asked for the settings then
  await w.pass(10 * MIN);
  assert.match((await h.call('/api/config')).body.price.xlmUsd, /^0\.36/);
  cents = 0;
  await w.pass(10 * MIN);
  w.attest(txHash(7), theirs(kpOf(51)));
  const s = await h.until((await h.deliver(offer, txHash(7))).body.id);
  assert.deepEqual([s.state, s.reason, deliveries(w)], ['failed', 'FeeTooLow', 0]);
});

test('the relayer account has no XLM left for the advance: nothing is sent until it has, then it is delivered', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const { offer } = await h.offer(kp, { min7: 250_000_000n });
  const { id } = (await h.deliver(offer, txHash(7))).body;
  const { balance } = h.app.lanes.circle.sender;
  balance.stroops = 0n;
  h.w.attest(txHash(7), { recipient: kp.publicKey(), sender: VISITOR, amount6: 25_010_000n });
  await h.w.pass(MIN);
  assert.deepEqual([(await h.see(id)).state, h.w.rpc.calls.send.length], ['delivering', 0]);
  balance.stroops = 1_000_0000000n;
  const s = await h.until(id);
  assert.equal(s.state, 'arrived');
  assert.ok(balance.stroops < 1_000_0000000n - 16_000_000n); // the advance and the fee are off it
});

test('a ledger too busy to take it: past its bound it is known not to have applied, and it goes out again', async () => {
  const w = world();
  const h = relayer(w);
  const kp = kpOf(51);
  const { offer } = await h.offer(kp);
  const s = await burned(h, offer);
  const { balance } = h.app.lanes.circle.sender;
  balance.stroops = 1_000_0000000n;
  w.rpc.st.exclude = true;
  w.attest(s.burnTx, { recipient: kp.publicKey() });
  await w.pass(10_000);
  assert.match((await h.see(s.id)).landingTx, /^[0-9a-f]{64}$/);
  assert.ok(balance.stroops < 1_000_0000000n);
  for (let i = 0; (await h.see(s.id)).landingTx; i++) {
    assert.ok(i < 400, 'the transaction that never applied is still named');
    await w.pass(1_000);
  }
  assert.equal(balance.stroops, 1_000_0000000n); // nothing was spent
  await w.pass(30_000);
  assert.equal(w.rpc.st.droppedByBounds, 1);
  assert.equal((await h.see(s.id)).state, 'delivering');
  w.rpc.st.exclude = false;
  assert.equal((await h.until(s.id)).state, 'arrived');
  assert.equal(deliveries(w), 1);
});

test('a transfer that expires soon: the transaction is good no longer than it, and close to its end it is attested anew instead', async () => {
  const w = world();
  const h = relayer(w);
  const { latestLedger } = w.rpc.st;
  const soon = (await h.offer(kpOf(51), { min7: 250_000_000n })).offer;
  w.attest(txHash(7), theirs(kpOf(51), { expires: latestLedger + 25 }));
  assert.equal((await h.until((await h.deliver(soon, txHash(7))).body.id)).state, 'arrived');
  assert.equal(w.rpc.calls.send[0].ledgerBounds.maxLedger, latestLedger + 25);

  // the relayer's account is empty for a minute, and the attestation runs out meanwhile
  const { offer } = await h.offer(kpOf(52), { min7: 250_000_000n });
  const { id } = (await h.deliver(offer, txHash(8))).body;
  const { balance } = h.app.lanes.circle.sender;
  balance.stroops = 0n;
  const nonce = '4e'.repeat(32);
  w.attest(txHash(8), theirs(kpOf(52), { nonce, expires: w.rpc.st.latestLedger + 20 }));
  await w.pass(MIN);
  w.attest(txHash(8), theirs(kpOf(52), { nonce, expires: w.rpc.st.latestLedger + 17_280 }));
  balance.stroops = 1_000_0000000n;
  assert.equal((await h.until(id)).state, 'arrived');
  assert.equal(w.rpc.st.failedOnApply, 0);
});

test('sent and never seen again: looked up in the address\'s own transactions; not there either, it says so and can be asked again', async () => {
  for (const landed of [true, false]) {
    const w = world();
    const h = relayer(w);
    const { offer } = await h.offer(kpOf(51), { min7: 250_000_000n });
    w.attest(txHash(7), theirs(kpOf(51)));
    w.rpc.getTransaction = async () => { throw dropped(); };
    w.closing = landed;
    const s = await h.until((await h.deliver(offer, txHash(7))).body.id);
    assert.deepEqual([s.state, s.reason, s.again, s.landingTx !== null], landed ? ['arrived', null, false, true] : ['failed', 'Unconfirmed', true, true]);
    assert.deepEqual([w.rpc.calls.send.length, w.landed.length], [1, landed ? 1 : 0]);
  }
});

test('sent into a broken connection: it may have gone out, so its ledger bound decides before another one is made', async () => {
  const w = world();
  const h = relayer(w);
  const kp = kpOf(51);
  const { offer } = await h.offer(kp);
  const s = await burned(h, offer);
  w.rpc.st.drops = 1_000;
  w.attest(s.burnTx, { recipient: kp.publicKey() });
  await w.pass(2 * MIN);
  const tried = new Set(w.rpc.calls.send.map((tx) => hex(tx.hash())));
  assert.equal(tried.size, 1); // one envelope, again and again
  assert.deepEqual([(await h.see(s.id)).state, (await h.see(s.id)).landingTx], ['delivering', [...tried][0]]);
  w.rpc.st.drops = 0;
  assert.equal((await h.until(s.id)).state, 'arrived');
  assert.equal(deliveries(w), 1);
});

test('one send queue per account: deliveries and landings side by side use each sequence number once, in order', async () => {
  const w = world();
  const h = relayer(w);
  const { signRecipientEntries } = await import('../../../packages/sdk/src/land.mjs');
  const landing = async (n) => {
    const kp = kpOf(n);
    const p = await h.ask('/api/land/prepare', { instance: 'circle', messageHex: circleMessageHex(kp.publicKey()), attestationHex: 'aa'.repeat(65) }, { ip: `198.51.100.${n}` });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    const expect = { ...p.body.expect, fee: BigInt(p.body.expect.fee), xlm: BigInt(p.body.expect.xlm) };
    const [entry] = await signRecipientEntries([p.body.entryXdr], kp, p.body.validUntilLedger, PASS, expect);
    return h.ask('/api/land/submit', { session: p.body.session, signedEntryXdr: entry.toXDR('base64') }, { ip: `198.51.100.${n}` });
  };
  const offers = [];
  for (const n of [61, 62, 63]) {
    const kp = kpOf(n);
    const { offer } = await h.offer(kp, { min7: 250_000_000n, ip: `192.0.2.${n}` });
    w.attest(txHash(n), { recipient: kp.publicKey(), sender: VISITOR, amount6: 25_010_000n });
    offers.push([offer, txHash(n), n]);
  }
  const done = await w.drive(Promise.all([...offers.map(([offer, hash, n]) => h.ask('/api/offer/deliver', { offer, sourceDomain: 6, txHash: hash }, { ip: `192.0.2.${n}` })), landing(71), landing(72), landing(73)]));
  assert.deepEqual(done.map((r) => r.status), Array(6).fill(200), JSON.stringify(done.map((r) => r.body.error)));
  for (const r of done.slice(0, 3)) assert.equal((await h.until(r.body.id)).state, 'arrived');
  assert.equal(w.landed.length, 6);
  const seqs = w.landed.map((l) => l.sequence);
  assert.deepEqual(seqs, seqs.map((_, i) => 9_001n + BigInt(i)));
  assert.ok(w.landed.every((l) => l.source === circleKp.publicKey()));
  assert.deepEqual([w.rpc.st.failedOnApply, w.rpc.st.expiredOnApply], [0, 0]);
});

test('a landing of the same transfer and its delivery are never both sent: the second one waits, or is refused', async () => {
  const { signRecipientEntries } = await import('../../../packages/sdk/src/land.mjs');
  for (const first of ['landing', 'delivery']) {
    const w = world();
    const h = relayer(w);
    const kp = kpOf(51);
    const { offer } = await h.offer(kp, { min7: 250_000_000n });
    const messageHex = w.attest(txHash(7), theirs(kp));
    const p = (await h.call('/api/land/prepare', { instance: 'circle', messageHex, attestationHex: 'ab'.repeat(130) })).body;
    const expect = { ...p.expect, fee: BigInt(p.expect.fee), xlm: BigInt(p.expect.xlm) };
    const [entry] = await signRecipientEntries([p.entryXdr], kp, p.validUntilLedger, PASS, expect);
    const land = () => h.ask('/api/land/submit', { session: p.session, signedEntryXdr: entry.toXDR('base64') });
    const { inflight } = h.app.lanes.circle;
    w.closing = false; // what is sent first waits for its ledger
    if (first === 'landing') {
      const landing = land();
      await w.pass(5_000);
      assert.deepEqual([w.rpc.calls.send.length, inflight.has(parseMessage(Buffer.from(messageHex, 'hex')).nonce)], [1, true]);
      const { id } = (await h.deliver(offer, txHash(7))).body;
      await w.pass(MIN);
      assert.deepEqual([(await h.see(id)).state, w.rpc.calls.send.length], ['delivering', 1]);
      w.closing = true;
      assert.equal((await w.drive(landing)).status, 200);
      const s = await h.until(id);
      assert.deepEqual([s.state, s.reason], ['failed', 'AlreadySetUp']);
    } else {
      const { id } = (await h.deliver(offer, txHash(7))).body;
      await w.pass(10_000);
      assert.deepEqual([w.rpc.calls.send.length, inflight.size], [1, 1]);
      const refused = await w.drive(land());
      assert.notEqual(refused.status, 200);
      assert.equal(w.rpc.calls.send.length, 1);
      w.closing = true;
      assert.equal((await h.until(id)).state, 'arrived');
    }
    assert.deepEqual([w.landed.length, w.rpc.calls.send.length, w.rpc.st.failedOnApply, inflight.size], [1, 1, 0, 0]);
  }
});

// ---------------------------------------------------------------- what is not an offer for this relayer

test('an offer signed for another relayer, contract, network or a longer life, or changed after signing, is refused and nothing is burned', async () => {
  const h = relayer();
  const kp = kpOf(51);
  const { offer, quote } = await h.offer(kp);
  const other = kpOf(99).publicKey();
  const signedFor = async (change) => {
    const pin = offerPin(PINNED, 'circle');
    return wire(await signOffer({ terms: { ...pin, recipient: kp.publicKey(), fee7: quote.fee7, xlm7: quote.xlm7, minArrival7: quote.minArrival7, validUntilLedger: quote.validUntilLedger, latestLedger: quote.latestLedger, ...change }, signer: kp }));
  };
  const cases = [
    [await signedFor({ relayer: other }), 400, 'AnotherRelayer', 'relayer'],
    [await signedFor({ contract: DEPLOYMENTS.landing.contract }), 400, 'AnotherContract', 'contract'],
    [{ ...offer, network: 'mainnet' }, 400, 'AnotherNetwork', 'network'],
    [{ ...offer, validUntilLedger: offer.validUntilLedger + 1 }, 400, 'EntryMismatch', 'validUntilLedger'],
    [{ ...offer, validUntilLedger: h.w.rpc.st.latestLedger + OFFER_MAX_LEDGERS + 100 }, 400, 'ExpiryTooLong'],
    [{ ...offer, fee7: '1' }, 400, 'EntryMismatch', 'rootInvocation'],
    [{ ...offer, minArrival7: '9980000' }, 400, 'EntryMismatch', 'rootInvocation'],
    [{ ...offer, recipient: other }, 400, 'EntryMismatch', 'rootInvocation'],
    [{ ...offer, entryXdr: corruptSignature(xdr.SorobanAuthorizationEntry.fromXDR((await signedFor({})).entryXdr, 'base64')) }, 400, 'BadSignature'],
    [{ ...offer, more: 1 }, 400, 'BadOffer'],
    [null, 400, 'BadOffer'],
    ['x'.repeat(5_000), 400, 'BadOffer'],
    [{ ...offer, entryXdr: 'A'.repeat(9_000) }, 400, 'BadOffer', 'entryXdr'],
    [{ ...offer, entryXdr: { length: 3 } }, 400, 'BadOffer', 'entryXdr'],
  ].map(([o, status, code, field]) => ({ o, status, code, field }));
  let n = 0;
  for (const { o, status, code, field } of cases) {
    const r = await h.call('/api/offer/send', { instance: 'circle', offer: o }, { ip: `198.51.100.${++n}` });
    assert.deepEqual([r.status, r.body.code, r.body.field], [status, code, field], JSON.stringify(o).slice(0, 60));
    assert.equal(h.used('offer', `198.51.100.${n}`), 1); // counted: checking one costs work
  }
  // a longer life than the demo quotes is a good offer for a burn of one's own, and no reason for the demo to burn
  const long = await signedFor({ validUntilLedger: h.w.rpc.st.latestLedger + OFFER_MAX_LEDGERS - 1_000 });
  assert.deepEqual([(await h.send(long)).body.code], ['ExpiryTooLong']);
  assert.equal((await h.deliver(long, txHash(5))).status, 200);
  // more than the demo sends
  const more = (await h.offer(kpOf(52), { min7: 250_000_000n })).offer;
  assert.deepEqual([(await h.send(more)).body.code], ['ArrivalBelowMinimum']);
  assert.deepEqual([(await h.call('/api/offer/send', { instance: 'rehearsal', offer })).body.code], ['BadInstance']);
  assert.equal(h.w.base.delivered.length, 0);
  for (const [sourceDomain, hash, code] of [[27, txHash(1), 'BadDomain'], ['6', txHash(1), 'BadDomain'], [-1, txHash(1), 'BadDomain'], [6, 'abc', 'BadHash'], [6, undefined, 'BadHash'], [6, `0x${'g'.repeat(64)}`, 'BadHash']]) {
    assert.deepEqual([(await h.call('/api/offer/deliver', { offer, sourceDomain, txHash: hash })).body.code], [code]);
  }
});

test('an expired offer is refused before anything is burned, one that expires while Circle takes its time is not sent', async () => {
  const w = world();
  const h = relayer(w);
  const kp = kpOf(51);
  const soon = (await h.offer(kp, { min7: 250_000_000n, change: { validUntilLedger: w.rpc.st.latestLedger + 400 } })).offer;
  const { id } = (await h.deliver(soon, txHash(7))).body;
  w.rpc.st.latestLedger = soon.validUntilLedger - 1;
  await w.pass(MIN);
  w.attest(txHash(7), { recipient: kp.publicKey(), sender: VISITOR, amount6: 25_010_000n });
  const s = await h.until(id);
  assert.deepEqual([s.state, s.reason, s.again, w.rpc.calls.send.length], ['failed', 'Expired', false, 0]);
  await w.pass(MIN);
  const r = await h.deliver(soon, txHash(7));
  assert.deepEqual([r.status, r.body.code], [410, 'Expired']);
});

test('over HTTP: an oversized body is 413 before it is read, a broken one 400; ids are 64 hex digits; the methods are fixed', async () => {
  const w = world();
  const h = relayer(w);
  const server = (await import('node:http')).createServer(h.app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const post = async (path, body) => {
      const r = await fetch(url + path, { method: 'POST', body, headers: { 'content-type': 'application/json' } });
      return [r.status, (await r.json()).code];
    };
    for (const path of ['/api/offer/quote', '/api/offer/send', '/api/offer/deliver']) {
      assert.equal((await post(path, JSON.stringify({ offer: 'x'.repeat(200_000) })))[0], 413, path);
      assert.equal((await post(path, '{"offer":'))[0], 400, path);
      assert.equal((await fetch(url + path)).status, 405, path);
    }
    for (const [path, status] of [['abc', 400], ['A'.repeat(64), 400], [`${'1'.repeat(64)}/x`, 404], ['1'.repeat(64), 404]]) assert.equal((await fetch(`${url}/api/offer/${path}`)).status, status, path);
    assert.equal((await post(`/api/offer/${'1'.repeat(64)}`, '{}'))[0], 405);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test("the SDK README's snippet runs: signed, burned by whoever pays, delivered", async () => {
  const { readFileSync } = await import('node:fs');
  const code = [...readFileSync(new URL('../../../packages/sdk/README.md', import.meta.url), 'utf8').matchAll(/^```js\n([\s\S]*?)^```$/gm)][1][1];
  const h = relayer();
  const kp = kpOf(51);
  const saved = [];
  const scope = {
    RELAYER_URL: 'https://relayer.example',
    recipient: kp.publicKey(),
    signer: kp,
    showAndConfirm: async (receipt) => receipt.minArrival7 === 240_000_000n && receipt.keep7 === 240_000_000n - receipt.fee7,
    save: async (o) => saved.push(o),
    burnFor: async (g) => (h.w.attest(txHash(77), { recipient: g, sender: VISITOR, amount6: 25_000_000n }), txHash(77)),
  };
  for (const [, names, from] of code.matchAll(/^import \{ ([^}]+) \} from '([^']+)';$/gm)) {
    const module = await import(from.replace(/^grubstake-sdk\/(.+)$/, '../../../packages/sdk/src/$1.mjs')); // outside the package its name does not resolve
    for (const name of names.split(', ')) scope[name] = module[name];
  }
  scope.PINNED = PINNED; // the published contracts, or made-up ones while there are none, with the test's relayers
  const real = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    const url = new URL(u);
    if (url.host === 'relayer.example') {
      const r = await h.ask(url.pathname, init?.body ? JSON.parse(init.body) : undefined);
      return new Response(JSON.stringify(r.body), { status: r.status, headers: r.headers });
    }
    if (url.pathname.endsWith('/order_book')) throw new TypeError('fetch failed');
    return url.host.startsWith('soroban') ? fakePublicRpc(h.w.rpc).fetchImpl(u, init) : h.w.horizon.fetchImpl(u, init);
  };
  try {
    const run = new ((async () => {}).constructor)(...Object.keys(scope), `${code.replace(/^import .*$/gm, '')}\nreturn { id, state };`);
    const { id, state } = await h.w.drive(run(...Object.values(scope)));
    assert.deepEqual([id, ['attesting', 'delivering'].includes(state)], [offerId(saved[0]), true]);
    const s = await h.until(id);
    assert.deepEqual([s.state, s.minted7], ['arrived', '249998700']);
  } finally {
    globalThis.fetch = real;
  }
});

// ---------------------------------------------------------------- limits and memory

test('limits: quotes, offers and offers at once, per visitor and for everyone; told with when to come back, nothing burned', async () => {
  const h = relayer(world(), { limits: { offerQuotePerIp: [2, HOUR], offerPerIp: [3, HOUR] } });
  const me = kpOf(41).publicKey();
  for (const want of [200, 200, 429]) assert.equal((await h.quote('circle', me, 250_000_000n)).status, want);
  assert.equal((await h.quote('circle', me, 250_000_000n, { ip: '198.51.100.7' })).status, 200);

  // two at once for one visitor
  const offers = [];
  for (const n of [51, 52, 53, 54]) offers.push((await h.offer(kpOf(n), { min7: 250_000_000n, ip: `192.0.2.${n}` })).offer);
  for (const i of [0, 1]) assert.equal((await h.deliver(offers[i], txHash(i + 1))).status, 200);
  const third = await h.deliver(offers[2], txHash(3));
  assert.deepEqual([third.status, third.body.code, third.body.limit, third.body.retryAfterSec], [503, 'Busy', 'client', 60]);
  assert.equal(third.headers['retry-after'] ?? third.headers['Retry-After'], '60');
  assert.equal((await h.deliver(offers[2], txHash(3), { ip: '198.51.100.7' })).status, 200);
  // three in an hour: the two above and one that could not be used, whatever became of it
  assert.equal((await h.call('/api/offer/send', { instance: 'circle', offer: { v: 1 } })).status, 400);
  const over = await h.deliver(offers[3], txHash(4));
  assert.deepEqual([over.status, over.body.code], [429, 'RateLimited']);
  assert.match(over.body.error, /nothing was sent/);
  assert.equal((await h.deliver(offers[0], txHash(1))).status, 200); // its own offer, asked again, takes nothing
});

test('offers at once: an IPv6 /48 and everybody together have a most, and a finished one makes room', async () => {
  const h = relayer(world(), { offers: { maxOpen: 3, maxOpenPerGroup: 2 } });
  const offers = [];
  for (const n of [51, 52, 53, 54]) offers.push((await h.offer(kpOf(n), { min7: 250_000_000n, ip: `192.0.2.${n}` })).offer);
  const from = (i, ip) => h.deliver(offers[i], txHash(i + 1), { ip });
  assert.equal((await from(0, '2001:db8:1:1::')).status, 200);
  assert.equal((await from(1, '2001:db8:1:2::')).status, 200);
  assert.equal((await from(2, '2001:db8:1:3::')).body.limit, 'client');
  assert.equal((await from(2, '198.51.100.7')).status, 200);
  assert.equal((await from(3, '198.51.100.8')).body.limit, 'offers');
  h.w.attest(txHash(1), { recipient: kpOf(51).publicKey(), sender: VISITOR, amount6: 25_010_000n });
  assert.equal((await h.until(offerId(offers[0]))).state, 'arrived');
  assert.equal((await from(3, '198.51.100.8')).status, 200);
});

test('invented offers and hashes cost only who sends them: everybody else still sends, delivers and quotes', async () => {
  const w = world();
  const h = relayer(w);
  const { offer: good } = await h.offer(kpOf(51));
  const own = (await h.offer(kpOf(52), { min7: 250_000_000n })).offer;
  // 240 posts of nothing from 12 addresses, and as many hashes named for offers signed by hand
  for (let a = 1; a <= 12; a++) for (let i = 0; i < 20; i++) assert.equal((await h.call('/api/offer/send', { instance: 'rehearsal', offer: {} }, { ip: `198.51.100.${a}` })).status, 400);
  assert.equal((await h.call('/api/offer/send', { instance: 'rehearsal', offer: {} }, { ip: '198.51.100.1' })).status, 429);
  assert.equal(h.used('offer', '*'), 0);
  for (let a = 1; a <= 12; a++) {
    const junk = await byHand(w, kpOf(100 + a), { xlm7: '0' });
    for (let i = 0; i < 20; i++) assert.equal((await h.deliver(junk, txHash(a * 100 + i), { ip: `192.0.2.${a}` })).status, 200);
  }
  assert.equal(h.used('offer', '*'), 12); // those waiting now
  const { id, burnTx } = await burned(h, good);
  w.attest(burnTx, { recipient: kpOf(51).publicKey() });
  assert.equal((await h.until(id)).state, 'arrived');
  assert.equal((await h.deliver(own, txHash(7))).status, 200);
});

test('hashes given by visitors have 25 of the 40 places: the demo\'s own transfers and the rehearsals go on beside them', async () => {
  const w = world();
  const h = relayer(w);
  const { offer: good } = await h.offer(kpOf(51));
  const practice = (await h.offer(kpOf(53), { instance: 'rehearsal' })).offer;
  const taken = [];
  for (let n = 0; n < 40; n++) taken.push((await h.deliver(await byHand(w, kpOf(100 + n), { xlm7: '0' }), txHash(1_000 + n), { ip: `198.51.100.${1 + Math.floor(n / 2)}` })).status);
  assert.deepEqual([taken.filter((x) => x === 200).length, taken.at(-1)], [25, 503]);
  // the hash of a burn it is said to have made is the visitor's word as well
  const named = await h.send(await byHand(w, kpOf(150), { fee7: '3000000', minArrival7: '9990000' }), { burnTx: txHash(9_999) }, { ip: '192.0.2.9' });
  assert.deepEqual([named.status, named.body.limit], [503, 'offers']);
  const { id, burnTx } = await burned(h, good);
  w.attest(burnTx, { recipient: kpOf(51).publicKey() });
  assert.equal((await h.until(id)).state, 'arrived');
  assert.equal((await h.until((await h.send(practice)).body.id)).state, 'arrived');
  await w.pass(12 * MIN);
  assert.equal(h.app.offers.health().waiting, 0); // and they hold their places for ten minutes
});

/** `n` offers signed by hand (keys from `key` on), each handed over from its own address for the hash txHash(hash + i): their ids. */
const strangers = async (h, n, { key = 100, hash = 1_000, ip = (i) => `198.51.100.${1 + i}` } = {}) => {
  const ids = [];
  for (let i = 0; i < n; i++) {
    const r = await h.deliver(await byHand(h.w, kpOf(key + i), { xlm7: '0' }), txHash(hash + i), { ip: ip(i) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    ids.push(r.body.id);
  }
  return ids;
};

test('13 addresses that go on inventing hashes hold no place longer than two minutes: a real burn is delivered, and a quote given', async () => {
  const w = world();
  const h = relayer(w);
  const { offer: real } = await h.offer(kpOf(51), { min7: 250_000_000n });
  w.attest(txHash(7), theirs(kpOf(51)));
  const junk = [];
  for (let n = 0; n < 26; n++) junk.push(await byHand(w, kpOf(100 + n), { xlm7: '0' }));
  let hash = 1_000;
  const attack = async () => {
    for (const [n, offer] of junk.entries()) if (h.app.offers.records.get(offerId(offer))?.state !== 'attesting') await h.deliver(offer, txHash(hash++), { ip: `198.51.100.${1 + Math.floor(n / 2)}` });
  };
  const quoted = async () => (await h.quote('circle', kpOf(52).publicKey(), 250_000_000n, { ip: '192.0.2.52' })).status;
  await attack();
  await w.pass(MIN);
  assert.deepEqual([(await h.deliver(real, txHash(7))).body.limit, await quoted()], ['offers', 503]);
  await w.pass(MIN);
  await attack();
  assert.equal(await quoted(), 200);
  const { status, body } = await h.deliver(real, txHash(7));
  assert.equal(status, 200);
  assert.equal((await h.until(body.id)).state, 'arrived');
  assert.equal(w.iris.calls.filter((x) => x === txHash(7)).length, 1); // attested: it needed the place for one look
});

test('a source chain Circle does not have: the offer ends at its first look and holds no place, however many name one', async () => {
  const w = world();
  const h = relayer(w);
  const { offer: real } = await h.offer(kpOf(51), { min7: 250_000_000n });
  w.attest(txHash(7), theirs(kpOf(51)));
  const ids = [];
  for (let n = 0; n < 26; n++) {
    const r = await h.deliver(await byHand(w, kpOf(100 + n), { xlm7: '0' }), txHash(1_000 + n), { ip: `198.51.100.${1 + Math.floor(n / 2)}`, sourceDomain: 99 });
    if (r.status === 200) ids.push(r.body.id);
  }
  assert.ok(ids.length > 0);
  await w.pass(15_000);
  for (const id of ids) {
    const s = await h.see(id);
    assert.deepEqual([s.state, s.reason, s.again, s.landingTx], ['failed', 'BadDomain', true, null]); // the signature is unused
  }
  assert.equal(h.app.offers.health().waiting, 0);
  assert.equal((await h.quote('circle', kpOf(52).publicKey(), 250_000_000n)).status, 200);
  const { status, body } = await h.deliver(real, txHash(7));
  assert.deepEqual([status, (await h.until(body.id)).state], [200, 'arrived']);
});

/** `ip` uses up its share of the lookups at Circle, as anybody can: GET /api/practice/<any hash>. */
const spendLookups = async (h, ip) => {
  for (let n = 0; ; n++) {
    const r = await h.call(`/api/practice/${txHash(5_000_000 + n)}`, undefined, { ip });
    if (r.status !== 200) return assert.match(r.body.error, /has used its share/);
  }
};

test('a source chain Circle does not have, from an address with no lookups left: it gives way after two minutes, and shields nobody', async () => {
  const h = relayer(world(), { offers: { maxNamed: 4 } });
  await spendLookups(h, '198.51.100.1');
  const ids = [];
  for (let n = 0; n < 4; n++) {
    const { status, body } = await h.deliver(await byHand(h.w, kpOf(100 + n), { xlm7: '0' }), txHash(1_000 + n), { ip: `198.51.100.${n < 2 ? 1 : 2}`, sourceDomain: n < 2 ? 99 : 6 });
    assert.equal(status, 200);
    ids.push(body.id);
  }
  await h.w.pass(2 * MIN);
  assert.equal(h.app.offers.health().waiting, 4); // its own looks are refused, so it does not end by itself
  for (const n of [51, 52, 53]) {
    h.w.iris.pending(txHash(n));
    assert.equal((await h.deliver(await byHand(h.w, kpOf(n), { xlm7: '0' }), txHash(n), { ip: `192.0.2.${n}` })).status, 200);
  }
  for (const id of ids.slice(0, 3)) assert.deepEqual([(await h.see(id)).state, (await h.see(id)).reason], ['failed', 'BurnUnknown']);
});

test('one pending burn of anybody\'s named by 26 offers for an hour: two of them wait, and a real burn is delivered within minutes', async () => {
  const w = world();
  const h = relayer(w);
  const { offer: real } = await h.offer(kpOf(51), { min7: 250_000_000n });
  const junk = [];
  for (let n = 0; n < 26; n++) junk.push(await byHand(w, kpOf(100 + n), { xlm7: '0' }));
  const said = new Set();
  let done = null;
  for (let m = 0; m < 60; m++) {
    const hash = txHash(1_000 + Math.floor(m / 19));
    if (m % 19 === 0) {
      if (m) w.attest(txHash(999 + m / 19), theirs(kpOf(99))); // finality took 19 minutes; the next stranger's burn is there
      w.iris.pending(hash);
    }
    for (const [n, offer] of junk.entries()) {
      if (h.app.offers.records.get(offerId(offer))?.state === 'attesting') continue;
      const r = await h.deliver(offer, hash, { ip: `198.51.100.${1 + Math.floor(n / 2)}` });
      if (r.status === 503) said.add(`${r.body.limit} ${r.body.retryAfterSec} ${r.body.error}`);
    }
    assert.ok(h.app.offers.health().waiting <= 3, `${h.app.offers.health().waiting} waiting`);
    if (m === 20) w.attest(txHash(7), theirs(kpOf(51)));
    if (m === 20) done = (await h.deliver(real, txHash(7))).body.id;
    await w.pass(MIN);
    if (m === 22) assert.equal((await h.see(done)).state, 'arrived');
  }
  assert.deepEqual([...said], ['burn 180 this transfer is named by 2 waiting offers already: nothing was sent; try again in 180s']);
  assert.equal(deliveries(w), 1);
});

/** Two strangers' offers, each from its own address, for the hash txHash(7) of the burn that pays kpOf(51). */
const squatted = async (h, opts) => {
  h.w.iris.pending(txHash(7));
  const ids = [];
  for (const n of [100, 101]) {
    const r = await h.deliver(await byHand(h.w, kpOf(n), { xlm7: '0' }), txHash(7), { ip: `198.51.100.${n}`, ...opts });
    assert.equal(r.status, 200);
    ids.push(r.body.id);
  }
  return ids;
};

test('two strangers named a visitor\'s own burn: Base says whom it pays, so the visitor gets in at once and nobody gets its place', async () => {
  const w = world();
  const h = relayer(w);
  const { offer: mine } = await h.offer(kpOf(51), { min7: 250_000_000n });
  w.base.theirs(txHash(7), VISITOR, burnCalldata({ recipient: kpOf(51).publicKey(), forwarderHex: FWD_HEX }));
  const [a, b] = await squatted(h);
  const reads = () => w.base.count('eth_getTransactionReceipt');
  assert.equal(reads(), 0); // only when there is no place
  const { status, body } = await h.deliver(mine, txHash(7));
  assert.deepEqual([status, body.state, reads()], [200, 'attesting', 1]);
  const gone = await h.see(a);
  assert.deepEqual([gone.state, gone.reason, gone.again, gone.landingTx], ['failed', 'AnotherTransfer', true, null]);
  assert.match(gone.detail, /does not pay this address.*signature is unused/);
  assert.deepEqual([(await h.see(b)).state, h.app.offers.health().waiting], ['attesting', 2]);
  // the stranger again, and others: refused, and counted for who sent it, because Base was asked
  for (const n of [100, 102]) {
    const r = await h.deliver(await byHand(w, kpOf(n), { xlm7: '0' }), txHash(7), { ip: `198.51.100.${n}` });
    assert.deepEqual([r.status, r.body.code, r.body.limit, r.body.retryAfterSec], [503, 'Busy', 'burn', 180]);
    assert.deepEqual([h.used('offer', `198.51.100.${n}`), h.used('land', `circle:198.51.100.${n}`)], [n === 100 ? 2 : 1, 0]);
  }
  assert.equal(h.used('offer', '*'), 2);
  // the same hash on another chain is another burn
  assert.equal((await h.deliver(await byHand(w, kpOf(103), { xlm7: '0' }), txHash(7), { ip: '198.51.100.103', sourceDomain: 0 })).status, 200);
  w.attest(txHash(7), theirs(kpOf(51)));
  assert.equal((await h.until(body.id)).state, 'arrived');
  assert.equal((await h.until(b)).reason, 'AnotherTransfer');
  assert.deepEqual(w.landed.map((l) => l.recipient), [kpOf(51).publicKey()]);
});

for (const [name, opts, sourceDomain] of [['Base does not answer', {}, 6], ['there is no practice wallet', { practice: null }, 6], ['the burn is on another chain', {}, 0]]) {
  test(`two strangers named a visitor's own burn, and ${name}: Circle's attestation lets the visitor in, however few lookups the strangers have left`, async () => {
    const w = world();
    const h = relayer(w, opts);
    const { offer: mine } = await h.offer(kpOf(51), { min7: 250_000_000n });
    if (opts.practice === undefined) for (const n of [100, 101]) await spendLookups(h, `198.51.100.${n}`);
    else for (const n of [100, 101]) h.app.budgets.iris.charge(`198.51.100.${n}`, 150);
    w.base.everywhere(() => { throw dropped(); });
    const ids = await squatted(h, { sourceDomain });
    const early = await h.deliver(mine, txHash(7), { sourceDomain });
    assert.deepEqual([early.status, early.body.limit], [503, 'burn']);
    assert.equal(h.used('offer'), sourceDomain === 6 && opts.practice === undefined ? 1 : 0); // counted where Base was asked
    w.attest(txHash(7), theirs(kpOf(51), { sourceDomain }));
    await h.w.pass(5 * MIN);
    for (const id of ids) assert.equal((await h.see(id)).state, 'attesting'); // they cannot look, and stay
    const { status, body } = await h.deliver(mine, txHash(7), { sourceDomain });
    assert.deepEqual([status, (await h.see(ids[0])).reason, (await h.see(ids[1])).state], [200, 'AnotherTransfer', 'attesting']);
    assert.equal((await h.until(body.id)).state, 'arrived');
  });
}

test('one transaction that pays three addresses: two wait for it, the third is told to, and none of them loses its place', async () => {
  const w = world();
  const h = relayer(w);
  const kps = [51, 52, 53].map(kpOf);
  w.base.theirs(txHash(7), VISITOR, ...kps.map((kp) => burnCalldata({ recipient: kp.publicKey(), forwarderHex: FWD_HEX })));
  w.iris.pending(txHash(7));
  const offers = [];
  for (const kp of kps) offers.push((await h.offer(kp, { min7: 250_000_000n })).offer);
  const give = (i) => h.deliver(offers[i], txHash(7), { ip: `192.0.2.${i}` });
  assert.deepEqual([(await give(0)).status, (await give(1)).status, (await give(2)).body.limit], [200, 200, 'burn']);
  for (const i of [0, 1]) assert.equal((await h.see(offerId(offers[i]))).state, 'attesting');
  w.iris.on((hash) => (hash === txHash(7) ? w.iris.reply(200, { messages: kps.map((kp, i) => ({ status: 'complete', message: `0x${hex(burnMessage({ ...theirs(kp), forwarderHex: FWD_HEX, nonce: `0${i + 1}`.repeat(32) }))}`, attestation: `0x${'ab'.repeat(130)}` })) }) : undefined));
  for (const i of [0, 1]) assert.equal((await h.until(offerId(offers[i]))).state, 'arrived');
  assert.equal((await give(2)).status, 200);
  assert.equal((await h.until(offerId(offers[2]))).state, 'arrived');
});

test('Circle answers 400 once for a burn on Base it already knew: waited out like any outage, and delivered', async () => {
  const h = relayer();
  const { offer } = await h.offer(kpOf(51), { min7: 250_000_000n });
  h.w.iris.pending(txHash(7));
  const { id } = (await h.deliver(offer, txHash(7))).body;
  await h.w.pass(5 * MIN);
  let n = 0;
  h.w.iris.on(() => (n++ ? undefined : h.w.iris.reply(400, { error: 'Invalid source domain id' })));
  await h.w.pass(3 * MIN);
  assert.ok(n > 1);
  assert.equal((await h.see(id)).state, 'attesting');
  h.w.attest(txHash(7), theirs(kpOf(51)));
  assert.equal((await h.until(id)).state, 'arrived');
  assert.equal(deliveries(h.w), 1);
});

test('a place taken from a hash Circle does not know: the longest-waiting one first, asked for again at that moment, and it can be tried again', async () => {
  const h = relayer(world(), { offers: { maxNamed: 3 } });
  const { iris } = h.w;
  const mine = (await h.offer(kpOf(51), { min7: 250_000_000n })).offer;
  const come = async (n, hash) => h.deliver(await byHand(h.w, kpOf(n), { xlm7: '0' }), txHash(hash), { ip: `192.0.2.${n}` });
  const [a, b, c] = await strangers(h, 3);
  await h.w.pass(119_000);
  assert.equal((await h.deliver(mine, txHash(7))).body.limit, 'offers');
  assert.deepEqual([h.used('offer'), h.used('land', `circle:${IP}`)], [0, 0]); // told to wait: counted for nobody
  await h.w.pass(5_000);
  // Circle does not answer: nobody gives way
  iris.on(() => iris.reply(500, {}));
  assert.equal((await h.deliver(mine, txHash(7))).body.limit, 'offers');
  iris.on(null);
  // nor to an offer that is refused for something else
  const ready = await byHand(h.w, kpOf(53), { xlm7: '0' });
  h.w.trust(kpOf(53).publicKey());
  assert.equal((await h.deliver(ready, txHash(8), { ip: '192.0.2.53' })).body.code, 'AlreadySetUp');
  for (const id of [a, b, c]) assert.equal((await h.see(id)).state, 'attesting');
  // Circle has come to know the first one since the relayer asked last: it stays, and the second one gives way
  iris.pending(txHash(1_000));
  const looks = iris.calls.length;
  assert.equal((await h.deliver(mine, txHash(7))).status, 200);
  assert.deepEqual(iris.calls.slice(looks, looks + 2), [txHash(1_000), txHash(1_001)]);
  const gone = await h.see(b);
  assert.deepEqual([gone.state, gone.reason, gone.again, gone.landingTx], ['failed', 'BurnUnknown', true, null]);
  assert.match(gone.detail, /needed the place: the signature is unused.*ask again with the same offer/);
  for (const id of [a, c]) assert.equal((await h.see(id)).state, 'attesting');
  assert.equal(h.app.offers.health().waiting, 3);
  // the one that gave way asks again, and takes the place of the next
  assert.equal((await h.deliver(await byHand(h.w, kpOf(101), { xlm7: '0' }), txHash(1_001), { ip: '198.51.100.2' })).status, 200);
  assert.deepEqual([(await h.see(a)).state, (await h.see(c)).reason], ['attesting', 'BurnUnknown']);
  // burns Circle knows are never displaced, however long they take
  for (const n of [7, 1_001]) iris.pending(txHash(n));
  await h.w.pass(20 * MIN);
  assert.equal((await come(120, 2_000)).body.limit, 'offers');
  assert.equal((await h.quote('circle', kpOf(52).publicKey(), 250_000_000n)).status, 503);
  h.w.attest(txHash(7), theirs(kpOf(51)));
  assert.equal((await h.until(offerId(mine))).state, 'arrived');
  assert.equal((await come(120, 2_000)).status, 200);
});

test('two newcomers at once: each takes a place of its own, and there are never more than there may be', async () => {
  const h = relayer(world(), { offers: { maxNamed: 3 } });
  const ids = await strangers(h, 3);
  await h.w.pass(3 * MIN);
  const offers = [];
  for (const n of [51, 52, 53, 54]) offers.push(await byHand(h.w, kpOf(n), { xlm7: '0' }));
  const got = await h.w.drive(Promise.all(offers.map((offer, i) => h.ask('/api/offer/deliver', { offer, sourceDomain: 6, txHash: txHash(10 + i) }, { ip: `192.0.2.${i}` }))));
  assert.deepEqual(got.map((r) => r.status).sort(), [200, 200, 200, 503]);
  assert.equal(h.app.offers.health().waiting, 3);
  // the work on the three that gave way is over: Circle is not asked about them any more, whatever becomes of their hashes
  const looks = () => h.w.iris.calls.filter((x) => [0, 1, 2].some((i) => x === txHash(1_000 + i))).length;
  const before = looks();
  for (const i of [0, 1, 2]) h.w.attest(txHash(1_000 + i), theirs(kpOf(100 + i)));
  await h.w.pass(5 * MIN);
  assert.equal(looks(), before);
  for (const id of ids) assert.deepEqual([(await h.see(id)).state, (await h.see(id)).reason], ['failed', 'BurnUnknown']);
});

test('naming one hash after another does not renew an offer\'s two minutes, and it is still the one that has waited longest', async () => {
  const h = relayer(world(), { offers: { maxNamed: 2 } });
  const junk = [await byHand(h.w, kpOf(100), { xlm7: '0' }), await byHand(h.w, kpOf(101), { xlm7: '0' })];
  const name = async (n, hash) => assert.equal((await h.deliver(junk[n], txHash(hash), { ip: '198.51.100.1' })).status, 200);
  await name(0, 1_000);
  await h.w.pass(10_000);
  await name(1, 2_000);
  for (let i = 1; i <= 4; i++) {
    await h.w.pass(30_000);
    await name(0, 1_000 + i);
  }
  await h.w.pass(10_000); // more than two minutes each, and the first one's last hash is half a minute old at most
  assert.equal((await h.deliver(await byHand(h.w, kpOf(51), { xlm7: '0' }), txHash(7))).status, 200);
  assert.deepEqual([(await h.see(offerId(junk[0]))).reason, (await h.see(offerId(junk[1]))).state], ['BurnUnknown', 'attesting']);
});

test('a burn Circle has attested that is no transfer to a Stellar account: it is known, so it ends for that, not for want of a place', async () => {
  const h = relayer(world(), { offers: { maxNamed: 1 } });
  const [id] = await strangers(h, 1);
  await h.w.pass(125_000);
  h.w.iris.attest(txHash(1_000), burnMessage({ recipient: kpOf(100).publicKey(), sender: VISITOR, forwarderHex: FWD_HEX }).slice(0, 376));
  assert.equal((await h.deliver(await byHand(h.w, kpOf(51), { xlm7: '0' }), txHash(7))).body.limit, 'offers');
  assert.equal((await h.until(id)).reason, 'AnotherTransfer');
});

test('a hash Circle never knew costs who named it one of the hour\'s landings, and everybody else nothing; a mistyped one can be corrected again and again', async () => {
  const h = relayer();
  const { offer } = await h.offer(kpOf(51), { min7: 250_000_000n });
  const land = () => [h.used('land', `circle:${IP}`), h.used('land:circle', '*'), h.used('offer', '*')];
  // corrected while it waits: eight times, for one landing
  for (let n = 1; n <= 9; n++) {
    assert.equal((await h.deliver(offer, txHash(n))).status, 200, `${n}`);
    await h.w.pass(20_000);
  }
  assert.deepEqual(land(), [1, 1, 1]);
  // left alone until the relayer gives up: that one stays counted, for its visitor alone
  assert.equal((await h.until(offerId(offer))).reason, 'BurnUnknown');
  assert.deepEqual(land(), [1, 0, 0]);
  // and three times more, then the right one
  for (let n = 11; n <= 13; n++) {
    await h.deliver(offer, txHash(n));
    assert.equal((await h.until(offerId(offer))).reason, 'BurnUnknown');
  }
  assert.deepEqual(land(), [4, 0, 0]);
  h.w.attest(txHash(7), theirs(kpOf(51)));
  assert.equal((await h.until((await h.deliver(offer, txHash(7))).body.id)).state, 'arrived');
  assert.deepEqual(land(), [5, 1, 1]);
  // whoever goes on inventing them is told to stop
  const junk = await byHand(h.w, kpOf(100), { xlm7: '0' });
  const over = await h.deliver(junk, txHash(99));
  assert.deepEqual([over.status, over.body.bucket], [429, 'land']);
});

test('the demo\'s own burn, named by the page after a restart, takes none of the places for hashes visitors gave: Base says whose it is', async () => {
  const w = world();
  let h = relayer(w);
  const { offer } = await h.offer(kpOf(51));
  const { id, burnTx } = await burned(h, offer);
  const other = (await h.offer(kpOf(52), { ip: '192.0.2.52' })).offer;
  await burned(h, other, { ip: '192.0.2.52' });
  const again = async (opts) => {
    h.app.offers.stop();
    h = relayer(w, { offers: { maxNamed: 2 }, ...opts });
    await strangers(h, 2);
  };
  await again();
  const asked = w.base.count('eth_getTransactionReceipt');
  const r = await h.send(offer, { burnTx });
  assert.deepEqual([r.status, r.body.id, r.body.burnTx], [200, id, burnTx]);
  assert.equal(w.base.count('eth_getTransactionReceipt') - asked, 1);
  w.attest(burnTx, { recipient: kpOf(51).publicKey() });
  assert.equal((await h.until(id)).state, 'arrived');
  assert.equal(w.base.burns.length, 2);
  // somebody else's burn of the demo, an invented hash, and Base not answering: the visitor's word, like any other hash
  await again();
  for (const hash of [burnTx, txHash(9_999)]) assert.equal((await h.send(other, { burnTx: hash }, { ip: '192.0.2.52' })).body.limit, 'offers', hash);
  w.base.everywhere(() => { throw dropped(); });
  assert.equal((await h.send(other, { burnTx: w.base.burns[1].hash }, { ip: '192.0.2.52' })).body.limit, 'offers');
  w.base.everywhere(null);
  assert.equal(h.used('offer', '192.0.2.52'), 3); // each asked Base something: counted
  await w.pass(3 * MIN);
  const { body } = await h.send(other, { burnTx: txHash(9_999) }, { ip: '192.0.2.52' });
  assert.deepEqual([body.state, body.burnTx], ['attesting', txHash(9_999)]);
  const from = w.clock.now();
  assert.equal((await h.until(body.id)).reason, 'BurnUnknown'); // not waited for longer than any other
  assert.ok(w.clock.now() - from < 12 * MIN);
  // with the right one it is delivered
  const right = w.base.burns[1].hash;
  w.attest(right, { recipient: kpOf(52).publicKey() });
  assert.equal((await h.until((await h.send(other, { burnTx: right }, { ip: '192.0.2.52' })).body.id)).state, 'arrived');
  assert.equal(w.base.burns.length, 2);
});

test('with the places for visitors\' hashes taken, a quote for one\'s own transfer says so before anything is signed; one for the demo\'s is given', async () => {
  const h = relayer(world(), { offers: { maxNamed: 2 } });
  await strangers(h, 2);
  const ask = async (...min7) => {
    const r = await h.quote('circle', kpOf(51).publicKey(), min7[0]);
    return [r.status, r.body.limit ?? null];
  };
  assert.deepEqual(await ask(250_000_000n), [503, 'offers']);
  assert.deepEqual(await ask(), [200, null]);
  assert.equal((await h.quote('rehearsal', kpOf(51).publicKey())).status, 200);
});

test('the practice wallet\'s limits hold for one-click offers: 2 an hour a visitor, and a refusal burns nothing and keeps nothing', async () => {
  const h = relayer();
  const good = [];
  for (const n of [51, 52]) {
    const { offer } = await h.offer(kpOf(n));
    good.push(await burned(h, offer));
    h.w.attest(good.at(-1).burnTx, { recipient: kpOf(n).publicKey() });
    await h.until(good.at(-1).id);
  }
  const q = await h.quote('circle', kpOf(53).publicKey());
  assert.equal(q.status, 429);
  assert.match(q.body.error, /nothing to sign yet/);
  assert.equal((await h.quote('circle', kpOf(53).publicKey(), 9_990_000n)).status, 200, 'one for a transfer of their own is given');
  const { offer } = await h.offer(kpOf(53), { ip: '198.51.100.7' });
  const r = await h.send(offer);
  assert.equal(r.status, 429);
  assert.equal(h.app.offers.records.has(offerId(offer)), false);
  assert.equal(h.used('land:circle', '*'), 2);
  assert.equal((await h.call(`/api/offer/${offerId(offer)}`)).status, 404);
  assert.equal(h.w.base.burns.length, 2);
  assert.equal((await h.send(offer, {}, { ip: '198.51.100.7' })).status, 200);
});

test('the wallet is empty, or no node of Base answers, when the burn is to be made: failed with the reason, nothing burned, all places given back', async () => {
  const h = relayer(world(), { practice: { key: KEY } });
  const { offer } = await h.offer(kpOf(51));
  h.w.base.st.usdc6 = 10n;
  const s = await h.until((await h.send(offer)).body.id);
  assert.deepEqual([s.state, s.reason, s.again, s.burnTx], ['failed', 'PracticeEmpty', true, null]);
  assert.deepEqual([h.used('practice:hour', '*'), h.used('land:circle', '*'), h.used('land', `circle:${IP}`)], [0, 0, 0]);
  h.w.base.st.usdc6 = 5_000_000n;
  await h.w.pass(2 * MIN);
  await h.call('/api/config'); // the page's own: it has the balances read again
  await h.w.pass(2_000);
  h.w.base.everywhere(() => { throw dropped(); });
  const t = await h.until((await h.send(offer)).body.id);
  assert.deepEqual([t.state, t.again], ['failed', true]);
  h.w.base.everywhere(null);
  await h.w.pass(2 * MIN);
  const u = await burned(h, offer); // the same signature
  h.w.attest(u.burnTx, { recipient: kpOf(51).publicKey() });
  assert.equal((await h.until(u.id)).state, 'arrived');
  assert.equal(h.w.base.burns.length, 1);
});

test('memory: at most so many offers, for a day; those being worked on stay', async () => {
  const h = relayer(world(), { practice: null, limits: { offerPerIp: [1_000, HOUR], offerPer48: [1_000, HOUR], offerGlobal: [1_000, HOUR], landPerIp: [1_000, HOUR] }, offers: { maxOffers: 4, keptMs: 2 * HOUR } });
  const { records } = h.app.offers;
  const waiting = (await h.offer(kpOf(50), { min7: 250_000_000n })).offer;
  const { id } = (await h.deliver(waiting, txHash(1))).body;
  const ids = [];
  for (let n = 101; n < 108; n++) {
    const { offer } = await h.offer(kpOf(n), { instance: 'rehearsal', ip: `192.0.2.${n}` });
    ids.push((await h.send(offer, {}, { ip: `192.0.2.${n}` })).body.id);
    assert.equal((await h.until(ids.at(-1))).state, 'arrived');
    assert.ok(records.size <= 4, `${records.size}`);
  }
  assert.ok(records.has(id) && records.has(ids.at(-1)) && !records.has(ids[0]));
  await h.w.pass(3 * HOUR);
  const { offer } = await h.offer(kpOf(120), { instance: 'rehearsal' });
  await h.send(offer);
  assert.deepEqual([...records.keys()], [offerId(offer)]); // the wait ended long ago too
});

test('admission: where offers are taken, one place in each round of the queue is theirs', () => {
  const on = relayer().app;
  const off = relayer(world(), { signFirst: false }).app;
  for (const name of ['circle', 'rehearsal']) assert.equal(on.lanes[name].capacity().groups, off.lanes[name].capacity().groups - 1);
  assert.equal(SIM_PINNED.relayer, circleKp.publicKey());
});
