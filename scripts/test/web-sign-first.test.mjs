// The "Sign first" tab without a browser: what is kept of an offer and when (offer-state.mjs), what the page may say about
// closing the tab, what it says when something fails, and that the page is the old one where the feature is off. The tab
// itself is driven by scripts/ui/sign-first.browser.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as page from '../../packages/sdk/src/page.mjs';
import { EXPOSED_WARNING } from '../../packages/sdk/src/message.mjs';
import { CIRCLE_ERRORS, LAND_ERRORS, OFFER_ERRORS } from '../../packages/sdk/src/land.mjs';
import { offerNetworkFee } from '../../packages/sdk/src/offer.mjs';
import { BASE_RESERVE, parsePrice7 } from '../../packages/sdk/src/quote.mjs';
import { ROOT } from '../extend-ttl.mjs';
import * as I from '../../apps/web/i18n.mjs';
import { OFFER_STORE, closing, earlierUntil, goesOn, handOver, isAnswer, isLive, isOpenOffer, isReason, isToldOnly, isUnclear, ledgerTime, offerKind, offerLines, offerNext, offerStep, offerSteps, offerStore, offerWait, onPublicRecord, putAside, readRecord, takeAnswer } from '../../apps/web/offer-state.mjs';

I.configure({ fmt7: page.fmt7, short: page.short, parsePrice7, neededArrival7: page.neededArrival7, REQUOTE_TITLES: page.REQUOTE_TITLES, REQUOTE_CHOICES: page.REQUOTE_CHOICES, EXPOSED_WARNING, BASE_RESERVE });

const read = (f) => readFileSync(join(ROOT, f), 'utf8');
const MODULE = read('apps/web/sign-first.mjs');
const HTML = read('apps/web/index.html');
const CATALOGS = Object.fromEntries(await Promise.all(I.LOCALES.map(async (l) => [l, (await import(`../../apps/web/i18n-${l}.mjs`)).default])));
const EN = CATALOGS.en;

const SECRET = `S${'A'.repeat(55)}`;
const BURN = `0x${'7'.repeat(64)}`;
const ID = 'ab'.repeat(32);
const record = (more = {}) => ({ v: 1, secret: SECRET, made: '2026-12-24T09:00:00.000Z', log: [['address', '2026-12-24T09:00:00.000Z'], ['signed', '2026-12-24T09:01:00.000Z']], instance: 'circle', id: ID, offer: { entryXdr: 'AAAA', contract: 'C1', relayer: 'G1', recipient: 'G2', fee7: '2420000', minArrival7: '9990000', validUntilLedger: 125_960 }, quote: { arrival7: '9990000', fee7: '2420000', net7: '7570000', xlmAdvance: '16000000', breakdown: {} }, until: '2026-12-31T09:00:00.000Z', earlier: [], state: 'signed', byHand: false, burnTx: null, ...more });

test('the record: a key alone, or a key with a whole offer; anything else in the store is nothing', () => {
  assert.deepEqual(readRecord(JSON.stringify(record())), record());
  for (const bad of [null, '', '{', '7', 'null', '[]', '{}', JSON.stringify({ v: 2, secret: SECRET }), JSON.stringify({ v: 1 }), JSON.stringify({ v: 1, secret: 'S123' }), JSON.stringify({ v: 1, secret: `G${'A'.repeat(55)}` })]) assert.equal(readRecord(bad), null, String(bad));
  // half an offer is no offer: the key in it is not thrown away with it, nor that something was signed
  const { quote, offer } = record();
  const without = (o, k) => Object.fromEntries(Object.entries(o).filter(([x]) => x !== k));
  for (const half of [{ offer: {} }, { id: 'x' }, { log: 'x' }, { log: [['address', 'yesterday']] }, { quote: undefined }, { quote: { ...quote, fee7: '0.24' } }, { until: undefined }, { until: 'soon' }, { instance: 'x' }, { state: 'x' }, { minted7: '0.9998700' }, { burnTx: 'x' }, { landingTx: '0x1' }, { ledger: '7' }, ...Object.keys(quote).map((k) => ({ quote: without(quote, k) })), ...['contract', 'relayer', 'recipient', 'minArrival7', 'validUntilLedger'].map((k) => ({ offer: without(offer, k) }))]) {
    const r = readRecord(JSON.stringify(record(half)));
    assert.deepEqual([r.secret, r.offer, r.earlier.length], [SECRET, undefined, 1], JSON.stringify(half));
  }
  assert.deepEqual(readRecord(JSON.stringify(record({ offer: null }))).earlier, [], 'nothing was signed');
  // a transfer that waits for a new signature is kept with the key
  assert.deepEqual([{ burnTx: BURN, own: true }, { burnTx: 'x' }].map((x) => readRecord(JSON.stringify({ v: 1, secret: SECRET, ...x })).burnTx), [BURN, undefined]);
});

test('a signature is not taken back: the ones before are kept with their last day', () => {
  const at = Date.UTC(2026, 11, 25);
  assert.deepEqual(['signed', 'failed', 'attesting', 'arrived'].map((state) => isLive(record({ state }), at)), [true, true, true, false]);
  assert.deepEqual([isLive(record({ state: 'failed', reason: 'Expired' }), at), isLive(record(), Date.UTC(2027, 0, 5)), isLive({ secret: SECRET }, at)], [false, false, false]);
  assert.deepEqual(['SignatureUsed', 'SetUpUnseen'].map((reason) => isLive(record({ state: 'failed', reason }), at)), [true, true], "the relayer's word ends no signature");
  const earlier = putAside(record({ burnTx: BURN }));
  assert.deepEqual(earlier, [{ id: ID, fee7: '2420000', until: '2026-12-31T09:00:00.000Z', burnTx: BURN }]);
  assert.equal(putAside({ earlier, ...record({ earlier }) }).length, 2);
  assert.equal(earlierUntil({ earlier: [...earlier, { until: '2026-12-30T09:00:00.000Z' }, { until: null }] }, at), '2026-12-31T09:00:00.000Z', 'the last day of them');
  assert.deepEqual([earlierUntil({ earlier }, Date.UTC(2027, 0, 5)), earlierUntil({}, at)], [null, null]);
});

test('the store: it says that the key is kept only after reading back what it wrote', () => {
  const fake = (over = {}) => {
    const m = new Map();
    return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k), ...over };
  };
  const good = fake();
  const s = offerStore(() => good);
  assert.equal(s.keeps, false, 'nothing is promised before anything was written');
  assert.equal(s.write(record()), true);
  assert.deepEqual([s.keeps, s.read(), good.getItem(OFFER_STORE) !== null], [true, record(), true]);
  assert.equal(s.forget(), true);
  assert.equal(s.read(), null);
  // a record this page cannot read, of a later version of it, say: there may be a key in it, and it is not written over
  for (const later of ['{"v":2,"secret":"one"}', '{"v":2,"secret":"two"}']) {
    good.setItem(OFFER_STORE, later);
    assert.equal(s.read(), null);
    assert.equal(s.write(record()), true);
    assert.equal(s.write(record()), true);
  }
  assert.deepEqual([1, 2, 3].map((n) => good.getItem(`${OFFER_STORE}.${n}`)), ['{"v":2,"secret":"one"}', '{"v":2,"secret":"two"}', null]);
  const full = fake();
  full.setItem(OFFER_STORE, '{"v":2}');
  full.setItem = () => { throw new Error('QuotaExceededError'); };
  assert.deepEqual([offerStore(() => full).write(record()), full.getItem(OFFER_STORE)], [false, '{"v":2}'], 'no room for the copy: nothing is written');
  const refuses = { setItem: () => { throw new Error('QuotaExceededError'); } };
  const forgets = { setItem: () => {} }; // takes it and keeps nothing
  for (const storage of [() => { throw new Error('SecurityError'); }, () => null, () => fake(refuses), () => fake(forgets)]) {
    const t = offerStore(storage);
    assert.deepEqual([t.write(record()), t.keeps, t.read()], [false, false, null]);
    t.forget();
  }
});

test('what is on offer: the demo\'s own transfer, else the rehearsal, else a deposit of one\'s own, else nothing', () => {
  const on = { contract: 'C1', available: true, oneClick: true };
  const off = { contract: 'C1', available: false, oneClick: false };
  assert.equal(offerKind({ circle: on, rehearsal: on }), 'circle');
  assert.equal(offerKind({ circle: { ...on, oneClick: false }, rehearsal: on }), 'rehearsal');
  assert.equal(offerKind({ circle: { ...on, oneClick: false }, rehearsal: off }), 'own');
  assert.equal(offerKind({ circle: { ...on, available: false }, rehearsal: on }), 'rehearsal', 'the demo could burn, and the relayer could not deliver');
  for (const none of [null, undefined, {}, { circle: off, rehearsal: off }]) assert.equal(offerKind(none), null);
});

test('the four steps: one in play at a time, the receipt last', () => {
  for (const [phase, step, state] of [['start', 2, 'current'], ['quoting', 2, 'working'], ['quoted', 2, 'current'], ['signed', 3, 'current'], ['asking', 3, 'working'], ['sending', 3, 'working'], ['attesting', 3, 'working'], ['delivering', 3, 'working'], ['failed', 3, 'attention'], ['arrived', 4, 'done']]) {
    const s = offerSteps(phase);
    assert.deepEqual([offerStep(s), s[step]], [step, state], phase);
    assert.ok(Object.values(s).filter((x) => ['current', 'working', 'attention'].includes(x)).length <= 1, phase);
  }
  assert.equal(offerSteps('start', true)[2], 'attention');
  assert.equal(offerSteps('signed', true)[3], 'attention');
});

test('closing the tab: "you can" only with the key kept and the relayer at work on the offer, by an answer to this page', () => {
  const states = ['signed', 'asking', 'sending', 'attesting', 'delivering', 'failed', 'arrived'];
  const both = [true, false];
  for (const keeps of both) for (const heard of both) for (const lost of both) for (const unseen of both) for (const error of both) for (const state of states) {
    const says = closing({ keeps, state, heard, lost, unseen, error });
    assert.equal(says === 'close', keeps && heard && !lost && !unseen && !error && isOpenOffer(state), JSON.stringify({ state, keeps, heard, lost, unseen, error }));
    if (!keeps) assert.equal(says, 'stay');
    else if (error) assert.equal(says, null, 'the panel says what to do');
  }
  assert.deepEqual(['attesting', 'asking'].map((state) => closing({ keeps: true, state })), ['looking', 'asking'], 'opened again: the relayer had it at the last visit');
  assert.equal(closing({ keeps: true, state: 'delivering', heard: true, unseen: true }), 'unseen', 'its word that it has arrived is not the receipt');
  // and in every language that sentence comes with what it depends on
  assert.match(MODULE, /return say\('sign\.close',[\s\S]{0,400}'sign\.close\.restart'/);
  const [must, again] = [{ en: /relayer has to be running/, 'zh-TW': /中繼服務必須開著/, 'zh-CN': /中继服务必须在运行/, es: /relayer tiene que estar/, 'pt-BR': /relayer precisa estar/ }, { en: /open this page again/, 'zh-TW': /再打開本頁/, 'zh-CN': /再打开本页/, es: /abre (de nuevo )?esta página/, 'pt-BR': /abra esta página/ }];
  for (const l of I.LOCALES) {
    assert.match(CATALOGS[l]['sign.close.restart'], must[l], l);
    assert.match(CATALOGS[l]['sign.close.restart'], again[l], l);
  }
});

test('the lines of a delivery: nothing is ticked that was not seen, nothing moves while nobody looks', () => {
  const at = (more, looking) => offerLines(record(more), looking);
  assert.equal(at({ state: 'signed' }), null);
  assert.deepEqual(at({ state: 'asking' }), ['active', 'todo', 'todo']);
  assert.deepEqual(at({ state: 'sending' }), ['active', 'todo', 'todo']);
  assert.deepEqual(at({ state: 'attesting', burnTx: BURN }), ['done', 'active', 'todo']);
  assert.deepEqual(at({ state: 'attesting', burnTx: BURN }, false), ['done', 'stopped', 'todo']);
  assert.deepEqual(at({ state: 'delivering', burnTx: BURN }), ['done', 'done', 'active']);
  assert.deepEqual(at({ state: 'arrived', burnTx: BURN }), ['done', 'done', 'done']);
  assert.deepEqual(at({ state: 'arrived', instance: 'rehearsal' }), ['done', 'done'], 'a rehearsal has no line for Circle');
  const failed = (reason, more = {}) => at({ state: 'failed', reason, burnTx: BURN, ...more });
  assert.deepEqual(failed('BurnFailed'), ['failed', 'todo', 'todo']);
  assert.deepEqual(failed('PracticeEmpty', { burnTx: null }), ['failed', 'todo', 'todo']);
  assert.deepEqual(failed('NotAttested'), ['done', 'stopped', 'todo']);
  assert.deepEqual(failed('AnotherTransfer'), ['done', 'failed', 'todo']);
  assert.deepEqual(failed('BurnUnknown'), ['done', 'stopped', 'todo'], 'Circle does not know the hash');
  for (const reason of ['MessageExpired', 'BadDomain']) assert.deepEqual(failed(reason), ['done', 'failed', 'todo'], `${reason}: Circle signed nothing`);
  assert.deepEqual(failed('ArrivalBelowMinimum'), ['done', 'done', 'failed'], 'Circle did sign it');
  assert.deepEqual(failed('NotDelivered'), ['done', 'done', 'failed']);
  assert.deepEqual(failed('Upstream', { log: [['attested', null]] }), ['done', 'done', 'stopped'], 'it stopped after what was seen');
  assert.deepEqual(failed('Upstream', { instance: 'rehearsal', burnTx: null }), ['done', 'stopped']);
  assert.deepEqual(failed('Upstream'), ['done', 'stopped', 'todo'], 'the network did not answer: not known to have failed');
  // refused before anything was tried: no line failed
  assert.equal(at({ state: 'failed', reason: 'AlreadySetUp', refused: true }), null);
  assert.deepEqual(failed('FeeTooLow', { refused: true }), ['done', 'todo', 'todo']);
});

test('the next look: soon at first, then rarely, never before a Retry-After, and an end', () => {
  assert.deepEqual([0, 59, 60, 599, 600, 2_699].map((s) => offerWait(s)), [2, 2, 5, 5, 30, 30]);
  assert.deepEqual([offerWait(2_700), offerWait(NaN)], [null, null]);
  assert.deepEqual([offerWait(0, 12.2), offerWait(700, 12), offerWait(0, 9_999), offerWait(0, 'x')], [13, 30, 300, 2]);
});

test('an error of a look: hand the offer over again, wait, or tell; a relayer without a memory of it is no failure', () => {
  assert.equal(offerNext({ code: 'UnknownOffer', status: 404 }), 'give');
  // a look that fails on the relayer's side says nothing of the deposit: the page goes on looking
  for (const e of [{ code: 'Internal', status: 500 }, { status: 500 }, { code: 'Upstream', status: 502 }, { code: 'Busy', status: 503, limit: 'client' }, { code: 'RateLimited', status: 429, limit: 'read' }]) assert.deepEqual([offerNext(e, false), offerNext(e, true)], ['wait', 'tell'], JSON.stringify(e));
  assert.equal(offerNext({ status: 404 }, false), 'tell', 'switched off');
  for (const e of [{ code: 'Offline' }, { code: 'RelayerUnavailable' }, { code: 'Starting', status: 503 }, { code: 'Busy', status: 503, limit: 'restarting' }, { status: 502 }, { status: 504 }, { code: 'RateLimited', status: 429, limit: 'requests' }]) assert.equal(offerNext(e), 'wait', JSON.stringify(e));
  for (const e of [{ code: 'AlreadySetUp', status: 409 }, { code: 'Expired', status: 410 }, { code: 'Busy', status: 503, limit: 'client' }, { code: 'RateLimited', status: 429, limit: 'offer' }, { code: 'Internal', status: 500 }, {}]) assert.equal(offerNext(e), 'tell', JSON.stringify(e));
});

test('handing over: the same offer, with the burn that is known, so that none is made twice', () => {
  const { offer } = record();
  assert.deepEqual(handOver(record()), { path: 'send', body: { instance: 'circle', offer } });
  assert.deepEqual(handOver(record({ burnTx: BURN })), { path: 'send', body: { instance: 'circle', offer, burnTx: BURN } });
  assert.deepEqual(handOver(record({ burnTx: BURN, byHand: true })), { path: 'deliver', body: { offer, sourceDomain: 6, txHash: BURN } });
  assert.deepEqual(handOver(record({ burnTx: BURN }), true), { path: 'deliver', body: { offer, sourceDomain: 6, txHash: BURN } }, 'the demo has no wallet any more');
  assert.deepEqual(handOver(record({ burnTx: BURN, reason: 'BurnFailed' })), { path: 'send', body: { instance: 'circle', offer } }, 'a burn that failed is not named again');
  assert.equal(JSON.stringify([handOver(record()), handOver(record({ burnTx: BURN, byHand: true }))]).includes(SECRET), false, 'never the key');
});

test('opened again: it goes on by itself when it was handed over; what was only signed waits for a click, so nothing is ever sent unasked', () => {
  assert.equal(goesOn(record()), false);
  for (const state of ['asking', 'sending', 'attesting', 'delivering']) assert.equal(goesOn(record({ state })), true, state);
  assert.equal(goesOn(record({ state: 'arrived' })), false);
  assert.equal(goesOn(record({ state: 'failed', again: true, burnTx: BURN, reason: 'NotAttested' })), true, 'its transfer still waits');
  assert.equal(goesOn(record({ state: 'failed', again: true, burnTx: null, reason: 'PracticeEmpty' })), false, 'that would be a new burn');
  assert.equal(goesOn(record({ state: 'failed', again: true, burnTx: BURN, reason: 'BurnFailed' })), false, 'and so would that');
  assert.equal(goesOn(record({ state: 'failed', again: false, burnTx: BURN, reason: 'AlreadySetUp' })), false);
});

test("the relayer's answer: into the record, with a line in the log for each thing seen for the first time", () => {
  const answer = (state, more = {}) => ({ id: ID, state, instance: 'circle', burnTx: null, landingTx: null, ledger: null, minted7: null, reason: null, detail: null, again: false, ...more });
  const T = '2026-12-24T09:02:00.000Z';
  let [r, news] = takeAnswer(record({ state: 'asking', refused: true }), answer('sending'), T);
  assert.deepEqual([r.state, r.refused, r.secret, news], ['sending', false, SECRET, []]);
  [r, news] = takeAnswer(r, answer('attesting', { burnTx: BURN }), T);
  assert.deepEqual([r.burnTx, news], [BURN, ['burned']]);
  assert.deepEqual(takeAnswer(r, answer('attesting', { burnTx: BURN }), T)[1], [], 'said once');
  assert.equal(takeAnswer(r, answer('sending'), T)[0].burnTx, BURN, 'a burn that is known is not forgotten');
  [r, news] = takeAnswer(r, answer('arrived', { burnTx: BURN, landingTx: 'cd'.repeat(32), ledger: 7, minted7: '9998700' }), null);
  assert.deepEqual([news, r.log.at(-1), r.ledger, r.minted7], [['attested', 'arrived'], ['arrived', null], 7, '9998700'], 'no time for what nobody saw');
  // the public record knows when its ledger closed: that is the time of a delivery nobody watched, and only of the delivery
  const away = (more, at) => takeAnswer(record({ state: 'delivering', burnTx: BURN }), answer('arrived', { burnTx: BURN, ...more }), at)[0].log.slice(-2);
  assert.deepEqual(away({ arrivedAt: '2026-12-24T09:01:30Z' }, null), [['attested', null], ['arrived', '2026-12-24T09:01:30Z']]);
  assert.deepEqual(away({ arrivedAt: '2026-12-24T09:01:30Z' }, T).at(-1), ['arrived', T], 'seen here: when it was seen');
  for (const none of [null, undefined, '', 'soon', 7]) assert.deepEqual(away({ arrivedAt: none }, null).at(-1), ['arrived', null], String(none));
  const LATER = '2026-12-24T09:45:00.000Z'; // the page had stopped looking, or the computer slept
  assert.deepEqual(away({ arrivedAt: '2026-12-24T09:01:30Z' }, LATER), [['attested', null], ['arrived', '2026-12-24T09:01:30Z']], 'when it came, not when the page looked');
  assert.deepEqual([null, LATER].map((at) => away({ arrivedAt: '2026-12-24T09:00:30Z' }, at)), [null, LATER].map((at) => [['attested', at], ['arrived', at]]), 'never before the signature: the two clocks differ');
  assert.deepEqual(takeAnswer(record({ byHand: true, own: true, burnTx: BURN, state: 'asking' }), answer('attesting', { burnTx: BURN }), T)[1], [], "a visitor's own hash is no burn seen");
  const [f, said] = takeAnswer(record({ state: 'sending' }), answer('failed', { reason: 'BurnFailed', detail: 'it was reverted', burnTx: BURN, again: true }), T);
  assert.deepEqual([f.state, f.again, f.detail, said], ['failed', true, 'it was reverted', ['failed']]);
  assert.equal(takeAnswer(f, answer('sending'), T)[0].detail, null, 'of an earlier try');
  assert.deepEqual(takeAnswer(record({ state: 'sending', instance: 'rehearsal' }), answer('arrived', { instance: 'rehearsal', landingTx: 'cd'.repeat(32) }), T)[1], ['arrived'], 'nothing is burned and nothing signed by Circle in a rehearsal');
  assert.deepEqual(takeAnswer(record({ state: 'attesting', burnTx: BURN }), answer('failed', { reason: 'NotAttested' }), T)[1], ['burned', 'failed'], 'the burn was seen, whatever failed after it');
  for (const reason of ['SignatureUsed', 'SetUpUnseen', 'NotOver', 'ExpiredUnread', 'Unconfirmed']) { // the relayer's word that the page could not check
    assert.deepEqual(takeAnswer(record({ state: 'delivering', burnTx: BURN }), answer('failed', { reason }), T)[1], ['burned'], `${reason}: "Not delivered" is not known`);
    assert.deepEqual(offerLines(record({ state: 'failed', reason, burnTx: BURN })), ['done', 'done', 'stopped'], reason);
  }
  assert.deepEqual(offerLines(record({ state: 'failed', reason: 'AlreadySetUp', burnTx: BURN })), ['done', 'done', 'failed']);
});

test('the banner over a kept offer: "has not arrived" only where that is known', () => {
  const unclear = (reason, refused = false) => isUnclear(record({ state: 'failed', reason, refused, burnTx: BURN }));
  for (const reason of ['SignatureUsed', 'SetUpUnseen', 'NotOver', 'ExpiredUnread', 'Unconfirmed']) assert.deepEqual([unclear(reason), unclear(reason, true)], [true, true], reason);
  for (const reason of ['Busy', 'RateLimited', 'RelayerLow', 'Internal', 'Upstream']) assert.equal(unclear(reason, true), true, `${reason}: turned away, and nobody has looked`);
  for (const reason of ['Expired', 'AlreadySetUp', 'FeeTooLow', 'NotAttested', 'BurnFailed', 'NotDelivered', 'BadDomain']) assert.deepEqual([unclear(reason), unclear(reason, true)], [false, false], reason);
  assert.match(MODULE, /isUnclear\(s\.rec\) \? 'unclear' : 'failed'/);
  const open = { en: /not clear yet whether/, 'zh-TW': /還不確定/, 'zh-CN': /还不确定/, es: /no está claro si/, 'pt-BR': /não está claro se/ };
  for (const l of I.LOCALES) assert.match(CATALOGS[l]['sign.banner.unclear'], open[l], l);
});

test('an answer that is not about this offer, or that the page could not draw, is none', () => {
  const answer = (more = {}) => ({ id: ID, state: 'arrived', instance: 'circle', burnTx: BURN, landingTx: 'cd'.repeat(32), ledger: 7, minted7: '9998700', reason: null, detail: null, again: false, ...more });
  for (const state of ['sending', 'attesting', 'delivering', 'arrived', 'failed']) assert.equal(isAnswer(answer({ state }), record()), true, state);
  assert.equal(isAnswer({ id: ID, state: 'sending' }, record()), true);
  for (const bad of [{ id: 'cd'.repeat(32) }, { id: undefined }, { state: 'signed' }, { state: 'done' }, { burnTx: 'x' }, { landingTx: `0x${'c'.repeat(64)}` }, { ledger: '7' }, { minted7: '0.9998700' }, { minted7: 9998700 }, { reason: {} }, { detail: 7 }, { again: 'yes' }]) assert.equal(isAnswer(answer(bad), record()), false, JSON.stringify(bad));
  for (const none of [null, undefined, '', [], 'arrived']) assert.equal(isAnswer(none, record()), false);
});

test('a reason is any code the relayer passes on, the contracts\' numbers and Circle\'s names included; anything else is none', () => {
  const codes = [LAND_ERRORS, OFFER_ERRORS, CIRCLE_ERRORS].flatMap((table) => Object.values(table));
  assert.ok(codes.includes('InvalidBurnMessageV2Format') && codes.length > 40, `${codes.length} names`);
  for (const reason of [...codes, 'Contract#14', 'Contract#10', 'Contract#4294967295', 'txFailed', 'txBadMinSeqAgeOrGap', 'NotDelivered']) {
    assert.ok(isReason(reason), reason);
    assert.equal(isAnswer({ id: ID, state: 'failed', burnTx: BURN, reason, detail: 'x', again: true }, record()), true, reason);
    assert.equal(readRecord(JSON.stringify(record({ state: 'failed', reason }))).reason, reason, `${reason}: kept with its offer`);
    const v = I.errorView(Object.assign(new Error('x'), { code: reason }), { t: I.createT(EN, 'en'), instance: 'circle', asset: 'USDC', offer: 'send' });
    assert.ok(v.action, reason);
  }
  for (const none of ['', '<b>x</b>', 'a b', 'a-b', 'x'.repeat(41), ['Expired'], {}, 14, null, undefined]) assert.equal(isReason(none), false, JSON.stringify(none));
});

test('arrived, over, used and set up: the page believes what it reads in the public record, and calls the rest the relayer\'s word', () => {
  const T = 125_960; // the last ledger signed for
  const failed = (reason) => ({ id: ID, state: 'failed', reason, detail: 'x', burnTx: BURN, again: false });
  for (const [answer, told] of [[{ state: 'arrived' }, true], [failed('Expired'), true], [failed('SignatureUsed'), true], [failed('AlreadySetUp'), true], [failed('Unconfirmed'), true], [failed('NotAttested'), false], [{ state: 'attesting', reason: 'Expired' }, false]]) assert.equal(isToldOnly(answer), told, JSON.stringify(answer));
  const found = { hash: 'cd'.repeat(32), ledger: 7, minted7: 9_998_700n, createdAt: '2026-12-24T09:01:30Z' };
  for (const answer of [{ id: ID, state: 'arrived', burnTx: BURN }, failed('Expired'), failed('SignatureUsed'), failed('AlreadySetUp'), failed('Unconfirmed')]) {
    const r = onPublicRecord(answer, { found, latest: T + 1, setUp: true }, T);
    assert.deepEqual([r.state, r.landingTx, r.ledger, r.minted7, r.reason, r.burnTx, isAnswer(r, record())], ['arrived', found.hash, 7, '9998700', null, BURN, true], 'its delivery is there, whatever it is called');
    assert.equal(r.arrivedAt, found.createdAt, 'the time is the ledger’s, never the relayer’s');
  }
  for (const none of [null, undefined]) assert.equal(onPublicRecord({ id: ID, state: 'arrived' }, { found: none }, T), null, 'no receipt');
  const says = (reason, read) => {
    const r = onPublicRecord(failed(reason), read, T);
    return [r.state, r.reason, r.again];
  };
  // nothing on the ledger shows that a signature was used but its delivery
  assert.deepEqual([says('SignatureUsed', { found: null }), says('SignatureUsed', { found: undefined })], Array(2).fill(['failed', 'SignatureUsed', true]));
  assert.deepEqual([null, undefined].map((found) => says('Unconfirmed', { found })), Array(2).fill(['failed', 'Unconfirmed', true]), 'sent, and not seen yet');
  assert.deepEqual([true, false, null].map((setUp) => says('AlreadySetUp', { found: null, setUp })), [['failed', 'AlreadySetUp', false], ['failed', 'SetUpUnseen', true], ['failed', 'SetUpUnseen', true]]);
  assert.deepEqual([[null, T + 1], [null, T], [undefined, T], [undefined, T + 1], [null, null]].map(([f, latest]) => says('Expired', { found: f, latest })[1]), ['Expired', 'NotOver', 'NotOver', 'ExpiredUnread', 'ExpiredUnread']);
  for (const l of I.LOCALES) for (const k of ['err.SignatureUsed', 'err.SetUpUnseen', 'err.offer.NotOver', 'err.offer.ExpiredUnread', 'sign.unseen']) {
    assert.match(CATALOGS[l][k], { en: /^The relayer says/, 'zh-TW': /^中繼服務說/, 'zh-CN': /^中继服务说/, es: /^El relayer dice/, 'pt-BR': /^O relayer diz/ }[l], `${l} ${k}: whose word it is`);
  }
  for (const l of I.LOCALES) assert.doesNotMatch(CATALOGS[l]['err.BurnUnknown'], /\d/, `${l}: the relayer stops after 10 minutes, or sooner when another offer needs the place`);
});

test('the fee rule the page gives for signing first is the one quotes are made with', () => {
  const least = page.fmt7(offerNetworkFee().networkFeeStroops, 0);
  assert.equal(offerNetworkFee({ landCost: 1_000_000n }).networkFeeStroops, 1_375_000n, '10% more while there are none of its own');
  for (const l of I.LOCALES) {
    const said = CATALOGS[l]['footer.feeSign'];
    assert.ok(said.includes(`${least} XLM`) && said.includes('{factor}') && said.includes('10%'), `${l}: ${said}`);
  }
});

test('until when: the day the ledger closes, by 5 s a ledger', () => {
  const now = Date.UTC(2026, 11, 24, 9);
  assert.equal(ledgerTime(5_000 + 120_960, 5_000, now), '2026-12-31T09:00:00.000Z');
  assert.equal(ledgerTime(4_000, 5_000, now), new Date(now).toISOString());
});

test('errors: every reason the relayer has for an offer is said for that offer, in every language, with a step that helps', () => {
  const source = read('apps/relayer/offers.mjs');
  const reasons = new Set([...source.matchAll(/(?:HttpError\(\d+, |OfferEnd\(|OfferError\(|reason: )'([A-Z][A-Za-z]+)'/g)].map((m) => m[1]));
  for (const want of ['AlreadySetUp', 'SignatureUsed', 'Expired', 'SendUnsure', 'OfferBusy', 'FeeTooLow', 'BurnFailed', 'NotAttested', 'BurnUnknown', 'AdvanceTooSmall', 'NotDelivered', 'Unconfirmed', 'AnotherTransfer', 'PracticeEmpty', 'Upstream', 'Internal']) assert.ok(reasons.has(want) || source.includes(`'${want}'`), want);
  const codes = [...reasons, 'NotOver', 'ExpiredUnread', 'SetUpUnseen', 'ArrivalBelowMinimum', 'BadSignature', 'AnotherContract', 'AnotherRelayer', 'PracticeOff', 'RelayerLow', 'RateLimited', 'Offline', 'BurnFailed'];
  for (const l of I.LOCALES) {
    const t = I.createT(CATALOGS[l], l);
    for (const offer of ['quote', 'send']) for (const code of codes) {
      const v = I.errorView(Object.assign(new Error('x'), { code, status: 409, limit: code === 'RateLimited' ? 'offer' : null }), { t, instance: 'circle', asset: 'USDC', offer });
      const text = I.flatten(t.describe(v.headline));
      assert.ok(text.length > 5, `${l} ${offer} ${code}`);
      assert.doesNotMatch(text, /[{}]|undefined/, `${l} ${offer} ${code}: ${text}`);
      assert.equal(v.funds, null, `${l} ${offer} ${code}: the headline has it`);
      assert.ok(['tryAgain', 'newKey', 'newQuote', 'otherHash'].includes(v.action), `${offer} ${code}: ${v.action}`);
      assert.equal(v.tone, code === 'Unconfirmed' ? 'check' : 'safe', `${offer} ${code}`);
    }
  }
  const action = (code) => I.errorView(Object.assign(new Error('x'), { code }), { t: I.createT(EN, 'en'), instance: 'circle', asset: 'USDC', offer: 'send' }).action;
  assert.deepEqual(['Expired', 'FeeTooLow', 'AdvanceTooSmall', 'SendUnsure', 'BadSignature'].map(action), Array(5).fill('newQuote'));
  assert.deepEqual(['BurnUnknown', 'NotOver', 'ExpiredUnread', 'OfferBusy', 'SignatureUsed', 'SetUpUnseen', 'Contract#14'].map(action), ['otherHash', ...Array(6).fill('tryAgain')]);
  assert.deepEqual([action('AlreadySetUp'), action('AnotherTransfer'), action('Unconfirmed'), action('Offline')], ['newKey', 'otherHash', 'tryAgain', 'tryAgain']);
});

test('the texts: the least that arrives, who may use the signature, that it cannot be taken back, what a private window does; in every language', () => {
  for (const l of I.LOCALES) {
    const c = CATALOGS[l];
    for (const k of ['sign.statement', 'sign.statement.noXlm']) for (const p of ['min', 'relayer', 'fee']) assert.ok(c[k].includes(`{${p}}`), `${l} ${k} {${p}}`);
    const least = { en: /at least/i, 'zh-TW': /至少/, 'zh-CN': /至少/, es: /al menos|como mínimo/i, 'pt-BR': /pelo menos|no mínimo/i }[l];
    for (const k of ['sign.statement', 'sign.arrives', 'sign.keep', 'sign.keepOnly', 'sign.yourself.text']) assert.match(c[k], least, `${l} ${k}`);
    const alone = { en: /private window/, 'zh-TW': /私密視窗/, 'zh-CN': /无痕窗口/, es: /ventana privada/, 'pt-BR': /janela anônima/ }[l];
    for (const k of ['sign.kept', 'sign.close.private']) assert.match(c[k], alone, `${l} ${k}`);
    // a signature may outlive a delivery: nothing says that it ends with one
    assert.doesNotMatch(c['sign.final'], /arrived|到帳之後|到账之后|haya llegado|tiver chegado/, l);
    assert.match(c['sign.earlier'], /\{day\}/, l);
    assert.match(c['sign.final'], { en: /cannot take a signature back/, 'zh-TW': /收不回來/, 'zh-CN': /收不回来/, es: /no (se )?pued/i, 'pt-BR': /não (dá|é|pode)/i }[l], l);
    for (const k of Object.keys(c).filter((x) => x.startsWith('sign.'))) assert.doesNotMatch(c[k], /!|！|mainnet|safe\b/i, `${l} ${k}`);
    // the relayer may take any deposit that is large enough, not the earliest
    for (const k of ['sign.statement', 'sign.statement.noXlm']) assert.doesNotMatch(c[k], /first|第一|primer|primeiro/i, `${l} ${k}`);
    // signed is not handed over yet: no link promises that signing is all, and step 2 names the step whose button does it
    assert.doesNotMatch(c['sign.hint.link'], /clos|tab\b|關|关|cerra|cierr|fech/i, l);
    assert.match(c['sign.signed.here'], /3/, l);
    assert.notEqual(c['sign.signed.here'], c['sign.signed']);
    // who leaves is told that a rise in costs stops the delivery
    const costs = { en: /If costs rise above the fee you signed/, 'zh-TW': /成本漲到超過你簽的費用/, 'zh-CN': /成本涨到超过你签的费用/, es: /Si los costos superan la comisión que firmaste/, 'pt-BR': /Se os custos passarem da taxa que você assinou/ }[l];
    for (const k of ['sign.close.own', 'how.limit5']) assert.match(c[k], costs, `${l} ${k}`);
  }
});

test('sign-first.mjs: every text it names is in the catalog, none is written in it, and it draws no HTML', () => {
  const code = MODULE.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const keys = new Set([...code.matchAll(/'((?:sign|step\d|terms|rec|practice|circle|recipient|result|account|activity|tl|three|a11y|word|newkey|rehearsal|action|did)\.[A-Za-z0-9.]+)'/g)].map((m) => m[1]));
  assert.ok(keys.size > 80, `${keys.size} keys`);
  for (const k of keys) assert.ok(Object.hasOwn(EN, k) || Object.hasOwn(EN, `${k}.other`), k);
  const used = [code, HTML, read('apps/web/app.js'), read('apps/web/i18n.mjs')].join('\n');
  for (const k of Object.keys(EN).filter((x) => x.startsWith('sign.'))) assert.ok(used.includes(k) || /^sign\.banner\./.test(k), `${k} is used`);
  for (const [f, text] of [['sign-first.mjs', code], ['i18n-dom.mjs', read('apps/web/i18n-dom.mjs')], ['app.js', read('apps/web/app.js')]]) assert.doesNotMatch(text, /innerHTML|insertAdjacentHTML|outerHTML|document\.write/, f);
  for (const m of code.matchAll(/\bel\(\s*'[a-z0-9]+'\s*,\s*(?:\{[^{}]*\}|null)\s*,\s*(['`])((?:(?!\1).)*)\1/g)) assert.doesNotMatch(m[2].replace(/\$\{[^}]*\}/g, ''), /[A-Za-z]{2,}/, m[2]);
  // the key is read where it is kept, copied and shown, and nowhere near a request
  for (const line of code.split('\n').filter((x) => /\b(ask|api)\(/.test(x))) assert.doesNotMatch(line, /secret|\.kp\b/, line);
});

test('switched off, the page is the old one: the tab, its panel and its banner are hidden and empty, and nothing of it is loaded with the page', () => {
  assert.match(HTML, /<button data-i18n="sign\.tab" role="tab"[^>]* id="tab-sign"[^>]* aria-selected="false" tabindex="-1" hidden>/);
  assert.match(HTML, /<div id="sign-panel"[^>]* role="tabpanel" aria-labelledby="tab-sign" hidden><\/div>/);
  assert.match(HTML, /<p id="sign-banner"[^>]* hidden><\/p>/);
  assert.match(HTML, /id="sign-lede"[^>]* hidden/);
  assert.match(HTML, /id="sign-hint"[^>]* hidden/);
  assert.doesNotMatch(HTML, /sign-first\.mjs|offer-state\.mjs|offer\.mjs/, 'no preload either');
  // what the page says of it elsewhere is hidden until app.js finds it on, and then takes the place of the text it differs from
  const [on, off] = ['on', 'off'].map((x) => [...HTML.matchAll(new RegExp(`<[^>]* data-sign="${x}"[^>]*>`, 'g'))].map((m) => m[0]));
  assert.ok(on.length >= 9 && off.length >= 3, `${on.length} and ${off.length}`);
  assert.ok(on.every((tag) => / hidden[ >]/.test(tag)) && off.every((tag) => !/ hidden/.test(tag)));
  assert.match(HTML, /<p data-i18n="why\.sponsor" data-sign="off">/);
  const { circle, rehearsal, wasm_sha256: wasm } = JSON.parse(read('deployments/testnet.json')).sign_first;
  for (const id of [circle.contract, rehearsal.contract, wasm]) assert.ok(HTML.includes(id), id);
  const app = read('apps/web/app.js');
  assert.deepEqual([...app.matchAll(/(?:import\(|from )'[^']*(?:sign-first|offer)[^']*'/g)].map((m) => m[0]), ["import('/sign-first.mjs'"], 'only when it is asked for');
  assert.match(app, /async function startSign\(busy\) \{\n  if \(!signOn\(\)\) return showKept\(\);/, 'before anything else');
  assert.match(app, /function showKept\(\) \{\n  if \(!keptOffer\(\)\) return;/, 'only for who keeps a signature here');
  assert.ok(app.includes(`localStorage.getItem('${OFFER_STORE}')`), 'the name offer-state.mjs keeps it under');
  assert.match(app, /const signOn = \(\) => !state\.untrusted && !state\.stale && /);
});
