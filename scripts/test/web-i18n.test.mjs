// The page's five languages (apps/web/i18n*.mjs): every catalog has every key with the same placeholders,
// the rehearsal says it is not Circle in each language, nothing in any language talks to judges or about
// scores, no English is left in the translations, and the English the fixed SDK-facing functions write is
// rendered through the catalog (localizeText) rather than shown untranslated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as page from '../../packages/sdk/src/page.mjs';
import { EXPOSED_WARNING } from '../../packages/sdk/src/message.mjs';
import { BASE_RESERVE, parsePrice7 } from '../../packages/sdk/src/quote.mjs';
import { WalletRefusal } from '../../packages/sdk/src/wallet.mjs';
import { ROOT } from '../extend-ttl.mjs';
import * as I from '../../apps/web/i18n.mjs';

I.configure({ fmt7: page.fmt7, short: page.short, parsePrice7, neededArrival7: page.neededArrival7, REQUOTE_TITLES: page.REQUOTE_TITLES, REQUOTE_CHOICES: page.REQUOTE_CHOICES, EXPOSED_WARNING, BASE_RESERVE });

const WEB = join(ROOT, 'apps/web');
const CATALOGS = Object.fromEntries(await Promise.all(I.LOCALES.map(async (l) => [l, (await import(`../../apps/web/i18n-${l}.mjs`)).default])));
const EN = CATALOGS.en;
const placeholders = (s) => [...s.matchAll(/\{([a-zA-Z0-9_.]+)\}/g)].map((m) => m[1]).sort();

test('the five locales: en is the default and each has a catalog module served from apps/web', () => {
  assert.deepEqual(I.LOCALES, ['en', 'zh-TW', 'zh-CN', 'es', 'pt-BR']);
  assert.equal(I.DEFAULT_LOCALE, 'en');
  assert.equal(I.EN_CATALOG, EN);
  for (const l of I.LOCALES) assert.ok(Object.isFrozen(CATALOGS[l]), `${l} is frozen`);
});

test('catalogs: every locale has exactly the English keys, each a non-empty string with the same placeholders', () => {
  const keys = Object.keys(EN).sort();
  assert.ok(keys.length > 600, `${keys.length} keys`);
  for (const l of I.LOCALES) {
    const c = CATALOGS[l];
    assert.deepEqual(Object.keys(c).sort(), keys, `${l}: same keys as en`);
    for (const k of keys) {
      assert.equal(typeof c[k], 'string', `${l} ${k}`);
      assert.ok(c[k].trim().length > 0, `${l} ${k} is empty`);
      assert.deepEqual(placeholders(c[k]), placeholders(EN[k]), `${l} ${k}: placeholders`);
      assert.doesNotMatch(c[k], /\{\s|\s\}|\{\{|\}\}/, `${l} ${k}: a broken placeholder`);
    }
  }
});

test('catalogs: plurals come in pairs, and each language names itself', () => {
  for (const k of Object.keys(EN)) {
    if (k.endsWith('.one')) assert.ok(Object.hasOwn(EN, `${k.slice(0, -4)}.other`), `${k} has an .other`);
  }
  const names = new Set();
  for (const l of I.LOCALES) {
    const c = CATALOGS[l];
    assert.equal(c['meta.htmlLang'], l, `${l}: html lang`);
    assert.equal(c['meta.dir'], 'ltr');
    names.add(c['meta.name']);
  }
  assert.equal(names.size, I.LOCALES.length, 'each language has its own native name');
});

test('public text: nothing in any language is addressed to judges, reviewers or evaluators, or talks about scoring', () => {
  const FORBIDDEN = /\b(judges?|judging|reviewers?|evaluators?|scor(e|es|ed|ing))\b|評審|评审|評分|评分|評委|评委|jurado|juez|jueces|evaluador|puntuaci|jurad[oa]s?\b|juiz|ju[ií]zes|avaliador|pontua/i;
  for (const l of I.LOCALES) {
    for (const [k, v] of Object.entries(CATALOGS[l])) assert.doesNotMatch(v, FORBIDDEN, `${l} ${k}`);
  }
  const html = readFileSync(join(WEB, 'index.html'), 'utf8');
  assert.doesNotMatch(html.replace(/<[^>]+>/g, ' '), FORBIDDEN, 'index.html');
});

test('the rehearsal says plainly, in every language, that it is a test token and a mock forwarder, not Circle', () => {
  const NOT_CIRCLE = { en: /not Circle/i, 'zh-TW': /(不是|非) ?Circle/, 'zh-CN': /(不是|非) ?Circle/, es: /no (es )?(de )?Circle/i, 'pt-BR': /não (é )?(da |a )?Circle/i };
  const MOCK = { en: /mock forwarder/, 'zh-TW': /模擬轉發合約/, 'zh-CN': /模拟转发合约/, es: /reenviador simulado/, 'pt-BR': /encaminhador simulado/ };
  const keys = ['guide.step2', 'term.rehearsal', 'instance.rehearsal.label', 'tl.rehearsal.detail', 'message.tag.rehearsal', 'result.disclosure', 'step2.disclosure'];
  for (const l of I.LOCALES) {
    for (const k of keys) assert.match(CATALOGS[l][k], NOT_CIRCLE[l], `${l} ${k}`);
    for (const k of ['guide.step2', 'term.rehearsal', 'instance.rehearsal.label', 'tl.rehearsal.detail', 'result.disclosure', 'step2.disclosure']) assert.match(CATALOGS[l][k], MOCK[l], `${l} ${k}`);
  }
});

test('no English left in the translations (proper names, codes and the documented same-word entries aside)', () => {
  const KEEP = /\b(TESTUSD|USDC|XLM|CCTP|Circle|Stellar|Horizon|Base Sepolia|Sepolia|Iris|RPC|Wasm|CI|MIT|Friendbot|Node|npm|ci|run|demo|verify|git|clone|stellar-cli|Rust|MessageTransmitter|CctpForwarder|TokenMessengerV2|depositForBurnWithHook|mintAndForward|nonce|bind|land|relayer|ledger|hook|message|attestation|status|complete|destinationCaller|maxFee|minFinalityThreshold|approve|sha256|Fast Transfer|Cross-Chain Transfer Protocol|Ted Chen|tedinroc|Grubstake|stellar\.expert|sepolia\.basescan\.org|GitHub|Auth|InvalidAction|ExistingValue|AuthenticationError|SignerNotAttester|FeeExceedsArrival|BindMismatch|NonceAlreadyUsed|trustline entry is missing|signature has expired|local pin|UTC|USD|ETH)\b/g;
  const SAME_OK = new Set(['how.exNetwork', 'how.exMargin', 'tl.submit.done', 'footer.relayer', 'gl.relayer', 'ev.colLedger', 'ev.colId', 'ev.colItem', 'how.realLabel', 'term.cctp', 'gl.cctp']);
  const ENGLISH = /\b(the|and|of|to|is|are|was|your|you|with|this|that|from|which|what|when|nothing|signed|sent|arrives|landing|account|address|transfer)\b/gi;
  for (const l of I.LOCALES.filter((x) => x !== 'en')) {
    const c = CATALOGS[l];
    for (const [k, v] of Object.entries(c)) {
      if (k.startsWith('meta.') || k.startsWith('lang.') || SAME_OK.has(k)) continue;
      const rest = v.replace(/\{[a-zA-Z0-9_.]+\}/g, ' ').replace(KEEP, ' ').replace(/`[^`]*`/g, ' ');
      if (l.startsWith('zh')) assert.doesNotMatch(rest, /[A-Za-z]{2,}\s+[A-Za-z]{2,}/, `${l} ${k}: ${v}`);
      else assert.ok(v !== EN[k] || /^[\s\p{P}\p{S}\d]*$/u.test(rest), `${l} ${k} is the English text`);
      if (!l.startsWith('zh')) assert.ok((rest.match(ENGLISH) ?? []).filter((w) => !/^(a|no|of|to|is)$/i.test(w)).length < 2, `${l} ${k}: ${v}`);
    }
  }
});

test('detectLocale: ?lang= first (not stored), then the stored choice, then the browser languages with aliases, then English', () => {
  const d = (search, stored, languages) => I.detectLocale({ search, stored, languages });
  assert.deepEqual(d('?lang=es', 'zh-TW', ['pt-BR']), { locale: 'es', source: 'query' });
  assert.deepEqual(d('?lang=xx', 'zh-TW', ['pt-BR']), { locale: 'zh-TW', source: 'stored' });
  assert.equal(d('', null, ['zh-HK']).locale, 'zh-TW');
  assert.equal(d('', null, ['zh-Hant']).locale, 'zh-TW');
  assert.equal(d('', null, ['zh']).locale, 'zh-CN');
  assert.equal(d('', null, ['zh-Hans-SG']).locale, 'zh-CN');
  assert.equal(d('', null, ['es-MX']).locale, 'es');
  assert.equal(d('', null, ['pt-PT']).locale, 'pt-BR');
  assert.equal(d('', null, ['en-GB']).locale, 'en');
  assert.deepEqual(d('', null, ['fr', 'de']), { locale: 'en', source: 'default' });
  assert.equal(d('', 'nonsense', []).locale, 'en');
});

test('createT: placeholders, plurals, amounts kept as written, the default variables, and a missing key falls back to English', () => {
  const zh = I.createT(CATALOGS['zh-TW'], 'zh-TW');
  const en = I.createT(EN, 'en');
  assert.equal(en('step.of', { n: 2, name: 'X' }), 'Step 2 of 4: X');
  assert.match(zh('step.of', { n: 2, name: 'X' }), /2.*X/);
  assert.match(I.flatten(en.describe({ plural: 'step3.limit', count: 1 })), /up to 1 time an hour/);
  assert.match(I.flatten(en.describe({ plural: 'step3.limit', count: 5 })), /up to 5 times an hour/);
  assert.equal(I.flatten(en.describe({ amount: '0.2944253 TESTUSD' })), '0.2944253 TESTUSD');
  assert.equal(I.flatten(en.describe({ count: 12469 })), '12\u202F469');
  assert.match(en('step1.callout'), /Grubstake/);
  const gap = { ...CATALOGS.es };
  delete gap['hero.try'];
  const partial = I.createT(gap, 'es');
  assert.equal(partial('hero.try'), EN['hero.try']);
});

test('localizeText: the English the fixed functions write (step titles, statuses, SDK choices and notes) is matched in every language', () => {
  const src = readFileSync(join(WEB, 'app.js'), 'utf8');
  const titles = [...new Set([...src.matchAll(/\bstep\('([^']+)'/g)].map((m) => m[1]))];
  assert.ok(titles.length >= 6, titles.join(', '));
  const refusal = (extra) => new WalletRefusal('NetworkFeeAboveCheck', 'x', extra);
  const corpus = [
    ...titles,
    'Landing…',
    'Landed. Reading the effects back from Horizon…',
    'Not landed: you stopped at the new terms. Nothing was signed for them or sent.',
    'simulating the landing on testnet…',
    'Too small to land',
    ...Object.values(page.REQUOTE_TITLES),
    ...page.REQUOTE_CHOICES.map((c) => c.label),
    'Landed in ledger 6350631. "New key" starts over with an address that has no account.',
    'Busy now. Nothing was signed; asking again in 5s…',
  ];
  // what a refusal left behind is drawn on its own (refusalNoteParts), never shown as the SDK's English
  for (const extra of [{}, { released: 1 }, { released: 2 }]) {
    const d = I.refusalNoteParts(page.refusalNote(refusal(extra)));
    assert.ok(d && !Object.hasOwn(d, 'en'), `refusal note ${JSON.stringify(extra)}`);
  }
  for (const s of corpus) {
    const r = I.localizeText(s);
    assert.ok(r.matched, `not matched: ${s}`);
    for (const l of ['zh-TW', 'zh-CN']) {
      const t = I.createT(CATALOGS[l], l);
      const out = I.flatten(t.describe(r.parts));
      assert.doesNotMatch(out.replace(/\b(XLM|TESTUSD|USDC|Horizon|RPC|Circle|Stellar|land|relayer|nonce|fee|xlm)\b/g, ''), /[A-Za-z]{3,}\s+[A-Za-z]{3,}/, `${l}: ${s} -> ${out}`);
    }
  }
});

test('termsRows: the same numbers as the SDK\'s termsLines, in the order a visitor reads them', () => {
  const terms = { asset: 'TESTUSD:G', accountExists: false, arrival7: '50000000', fee7: '2944253', net7: '47055747', xlmAdvance: '16000000', breakdown: { advanceValue7: '1923736', networkFeeStroops: '170640', networkFee7: '20517', margin7: '1000000', marginBps: '200', minFee7: '500000', shortfall7: '0', price: { xlmUsd: '0.1202335', source: 'horizon-mainnet', fetchedAt: '2026-12-20T05:10:00Z' }, networkFeeParts: { basis: 'recent', recentCost: '136512' } } };
  const sdk = page.termsLines(terms, 'TESTUSD', { floor: 100000n });
  const mine = I.termsRows(terms, 'TESTUSD', { floor: 100000n });
  const en = I.createT(EN, 'en');
  const nums = (s) => (s.match(/\d+(?:\.\d+)?/g) ?? []).filter((n) => n !== '2026').sort();
  assert.equal(mine.rows.length, sdk.rows.length);
  for (let i = 0; i < sdk.rows.length; i++) {
    const [, text] = sdk.rows[i];
    const [, desc] = mine.rows[i];
    const out = I.flatten(en.describe(desc));
    for (const n of nums(text)) assert.ok(nums(out).includes(n), `row ${i}: ${n} missing from "${out}" (SDK: "${text}")`);
  }
  assert.equal(mine.covered, true);
});

test("termsRows: every basis of a network fee is worded in the page's own languages, and a flat service fee is not shown as 0%", () => {
  const breakdown = { advanceValue7: '1920000', networkFeeStroops: '150000', networkFee7: '18000', margin7: '500000', marginBps: '0', minFee7: '500000', shortfall7: '0', price: { xlmUsd: '0.1200000', source: 'horizon-mainnet', fetchedAt: '2026-12-22T09:00:00Z' } };
  const terms = { asset: 'TESTUSD:G', accountExists: false, arrival7: '1000000000', fee7: '2438000', net7: '997562000', xlmAdvance: '16000000', breakdown };
  const parts = { recentCost: '136512', ceiling: '200000', simulationEstimate: '1091422', recordingDivisor: '8', fromRecording: '136428', hint: '140000', asked: '140000', inclusionFee: '100', diskReadPadFee: '223' };
  for (const basis of ['recent', 'recording', 'limit', 'ceiling', 'simulation', 'hint', 'asked', 'floor']) {
    const t = { ...terms, breakdown: { ...breakdown, networkFeeParts: { ...parts, basis } } };
    const { rows } = I.termsRows(t, 'TESTUSD', { floor: 100000n, english: page.termsLines(t, 'TESTUSD', { floor: 100000n }) });
    assert.ok(!JSON.stringify(rows.find(([key]) => key === 'terms.networkFee')).includes('"en"'), `basis ${basis} falls back to the SDK's English`);
    for (const l of I.LOCALES) {
      const tr = I.createT(CATALOGS[l], l);
      const text = rows.map(([, d]) => I.flatten(tr.describe(d))).join(' | ');
      assert.doesNotMatch(text, /(?<![\d.])0\s?%|\{[a-zA-Z.]+\}/, `${l} ${basis}: ${text}`);
    }
  }
});

test('termsRows: the fee in three parts that add up exactly, and the rent note only above 1 XLM of network fee', () => {
  const b = { advanceValue7: '1920000', networkFeeStroops: '150000', networkFee7: '18000', margin7: '500000', marginBps: '0', minFee7: '500000', shortfall7: '0', price: { xlmUsd: '0.1200000', source: 'horizon-mainnet', fetchedAt: '2026-12-22T09:00:00Z' }, networkFeeParts: { basis: 'recent', recentCost: '120000' } };
  const terms = { asset: 'TESTUSD:G', accountExists: false, arrival7: '1000000000', fee7: '2438000', net7: '997562000', xlmAdvance: '16000000', breakdown: b };
  const r = I.termsRows(terms, 'TESTUSD', { floor: 100000n });
  assert.deepEqual(r.split, [
    [{ key: 'receipt.part.xlm', vars: { xlm: '1.6 XLM' } }, { amount: '0.192 TESTUSD' }],
    [{ key: 'terms.networkFee', vars: undefined }, { key: 'receipt.part.network', vars: { value: '0.0018 TESTUSD', xlm: '0.015 XLM' } }],
    [{ key: 'terms.margin', vars: undefined }, { amount: '0.05 TESTUSD' }],
  ]);
  assert.equal(BigInt(b.advanceValue7) + BigInt(b.margin7) + BigInt(b.networkFee7), BigInt(terms.fee7));
  assert.equal(r.rent, null);
  const fee = (stroops) => I.termsRows({ ...terms, breakdown: { ...b, networkFeeStroops: String(stroops) } }, 'TESTUSD', { floor: 100000n }).rent;
  assert.equal(fee(10_000_000n), null);
  assert.equal(fee(10_000_001n)?.key, 'receipt.rent');
  // an address that has its account already gets no XLM: nothing to split
  assert.equal(I.termsRows({ ...terms, accountExists: true, xlmAdvance: '0', fee7: '518000', net7: '999482000', breakdown: { ...b, advanceValue7: '0' } }, 'TESTUSD', { floor: 100000n }).split, null);
});

test('errors: a missed limit is said with both numbers and leads to its field; an open message is told to land now, or as soon as it can when it cannot; a stop and a timeout differ', () => {
  const receipt = { net7: 997_562_000n, fee7: 2_438_000n, minNet7: 999_000_000n, limit7: 1_000_000n };
  const make = (code, extra) => Object.assign(new Error(code), { code, released: 0, ...extra });
  for (const l of I.LOCALES) {
    const t = I.createT(CATALOGS[l], l);
    const say = (e, ctx = {}) => {
      const v = I.errorView(e, { t, instance: 'rehearsal', ...ctx });
      return { ...v, text: I.flatten(t.describe(v.headline)), more: I.flatten(t.describe(v.next)) };
    };
    const low = say(make('BelowMinimum', { receipt }));
    assert.match(low.text, /99\.7562 TESTUSD[\s\S]*99\.90 TESTUSD/, l);
    const high = say(make('AboveFeeLimit', { receipt }));
    assert.match(high.text, /0\.2438 TESTUSD[\s\S]*0\.10 TESTUSD/, l);
    assert.deepEqual([low.action, high.action, low.more], ['changeLimit', 'changeLimit', '']);
    const later = CATALOGS[l]['err.limitLater'];
    assert.ok(low.text.endsWith(later), l);
    const open = say(make('BelowMinimum', { receipt, exposed: true }));
    assert.ok(!open.text.includes(later) && open.more === CATALOGS[l]['err.exposedNow'], l);
    // what would meet the same refusal again says so, instead of "land it now"
    for (const [code, extra] of [['NetworkFeeTooHigh'], ['ArrivalTooSmall'], ['RelayerLow'], ['Busy'], ['RateLimited'], ['LandingWouldFail', { retryAfterSec: 20 }]]) {
      assert.equal(say(make(code, { ...extra, exposed: true })).more, CATALOGS[l]['err.exposedWait'], `${l} ${code}`);
      assert.equal(say(make(code, extra)).more, '', `${l} ${code}: only for an open message`);
    }
    assert.notEqual(say(make('ReviewCancelled')).text, say(make('ReviewCancelled'), { reviewExpired: true }).text, l);
    assert.match(say(make('LimitAmbiguous', { value: '1.000' })).text, /1\.000/);
  }
});

test('errors: every code the relayer, the hosted demo\'s Worker and the SDK raise has a plain explanation, in every language, with nothing left in braces', () => {
  const files = [
    ...['server.mjs', 'upstream.mjs'].map((f) => join(ROOT, 'apps/relayer', f)),
    ...['index.js', 'edge.js'].map((f) => join(ROOT, 'deploy/cloudflare/worker/src', f)),
    ...['page.mjs', 'wallet.mjs', 'land.mjs', 'measure.mjs', 'quote.mjs', 'message.mjs', 'circle.mjs', 'history.mjs', 'wallet-signer.mjs'].map((f) => join(ROOT, 'packages/sdk/src', f)),
  ];
  // never shown: mapped to another code, a re-quote question, the operator endpoints' own (BadIp), or a caller that
  // names a limit the SDK does not know (Integration)
  const INTERNAL = new Set(['UpstreamBudget', 'RpcRefused', 'Requote', 'BadIp', 'Integration']);
  const seen = new Set();
  for (const f of files) {
    let s;
    try {
      s = readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    for (const m of s.matchAll(/(?:code\b[^\n;]{0,40}?|Error\(\s*|Refusal\(\s*|\bstop\(\s*)'([A-Z][a-z]+(?:[A-Z][a-z0-9]*)*)'/g)) seen.add(m[1]);
  }
  for (const c of seen) if (!INTERNAL.has(c)) assert.ok(Object.hasOwn(I.ERROR_TABLE, c), `ERROR_TABLE has ${c}`);
  for (const l of I.LOCALES) {
    const t = I.createT(CATALOGS[l], l);
    for (const code of Object.keys(I.ERROR_TABLE)) {
      const e = Object.assign(new Error(`${code} happened`), { code, status: 409 });
      const v = I.errorView(e, { t, instance: 'rehearsal', asset: 'TESTUSD' });
      const text = I.flatten(t.describe(v.headline));
      assert.ok(text.length > 0, `${l} ${code}`);
      assert.doesNotMatch(text, /\{[a-zA-Z.]+\}/, `${l} ${code}: ${text}`);
      assert.ok(['safe', 'check'].includes(v.tone), `${code} tone`);
    }
  }
  // every limit the relayer names on a 503 Busy has its own sentence (a draining relayer: 'restarting')
  const limits = new Set();
  for (const f of ['server.mjs', 'upstream.mjs', 'fair.mjs'].map((x) => join(ROOT, 'apps/relayer', x))) {
    for (const m of readFileSync(f, 'utf8').matchAll(/HttpError\(503, 'Busy',[^\n]*?limit: '([a-z]+)'/g)) limits.add(m[1]);
  }
  for (const want of ['restarting', 'pace', 'upstream', 'sessions', 'visitors']) assert.ok(limits.has(want), `${want} in ${[...limits].join(', ')}`);
  for (const l of I.LOCALES) {
    const t = I.createT(CATALOGS[l], l);
    for (const limit of limits) assert.ok(Object.hasOwn(CATALOGS[l], `err.Busy.${limit}`), `${l} err.Busy.${limit}`);
    for (const limit of ['requests', 'inProgress', 'edge']) assert.ok(Object.hasOwn(CATALOGS[l], `err.RateLimited.${limit}`), `${l} err.RateLimited.${limit}`);
    const v = I.errorView(Object.assign(new Error('x'), { code: 'Busy', limit: 'restarting', retryAfterSec: 30, sent: false }), { t, instance: 'rehearsal', asset: 'TESTUSD' });
    assert.equal(I.flatten(t.describe(v.headline)), CATALOGS[l]['err.Busy.restarting']);
    assert.equal(v.tone, 'safe');
  }
});

test('the catalogs and index.html are what scripts/ui/i18n/build.mjs makes of them (node scripts/ui/i18n/build.mjs rewrites them)', async () => {
  const { drift } = await import('../ui/i18n/build.mjs');
  assert.deepEqual((await drift()).map(([f]) => f.slice(ROOT.length + 1)), []);
});

test('keepTogether: amounts with their unit, short ids, quoted button names and a word with its gloss stay on one line', async () => {
  const { keepTogether } = await import('../../apps/web/i18n-dom.mjs');
  const glued = (s) => keepTogether(s).filter((p) => typeof p !== 'string').map((p) => p.nw);
  assert.deepEqual(glued('Fee 0.29 TESTUSD; you keep 4.71 TESTUSD and the 1.6 XLM.'), ['0.29 TESTUSD', '4.71 TESTUSD', '1.6 XLM']);
  assert.deepEqual(glued('a landing usually takes 15 to 30 s'), ['30 s']);
  assert.deepEqual(glued('to GB6N…WVZL, CCTP nonce 01a29515…93a5bfcb.'), ['GB6N…WVZL', '01a29515…93a5bfcb']);
  assert.deepEqual(glued('然後按「立即入帳」。'), ['「立即入帳」']);
  assert.deepEqual(glued('Press “Land it” then wait.'), ['“Land it”']);
  assert.deepEqual(glued('用 TESTUSD（測試代幣）演練'), ['TESTUSD（測試代幣）']);
  assert.deepEqual(glued('USDC（進階）'), ['USDC（進階）']);
  // nothing else: plain words, long text in quotes, and the text itself is unchanged
  assert.deepEqual(glued('Land a rehearsal transfer in a brand-new Stellar address.'), []);
  assert.deepEqual(glued('「這是一段很長很長而且不該整段黏在一起的引號文字」'), []);
  assert.deepEqual(glued('the rehearsal relayer since 2026-12-20.'), ['2026-12-20']);
  for (const l of I.LOCALES) {
    for (const v of Object.values(CATALOGS[l])) assert.equal(keepTogether(v).map((p) => (typeof p === 'string' ? p : p.nw)).join(''), v);
  }
});

test('a button name put in by a var stays inside its quotes on one line, and a " · " never starts a line, in every language', async () => {
  const { keepTogether, mergeText, drawnText } = await import('../../apps/web/i18n-dom.mjs');
  // the DOM's text pieces for a key: the segments, adjacent text joined (nodesOf), then keepTogether(drawnText())
  const pieces = (t, key, vars) => mergeText(t.segments(key, vars)).flatMap((s) => (typeof s === 'string' ? keepTogether(drawnText(s)) : [s]));
  const NAMES = { land: 'land.button', newKey: 'recipient.newKey', circle: 'try.tab.circle' };
  const QUOTED = /([“「])\{(land|newKey|circle)\}([”」])/g;
  const quoted = Object.keys(EN).filter((k) => I.LOCALES.some((l) => [...CATALOGS[l][k].matchAll(QUOTED)].length));
  assert.ok(quoted.length >= 10, `${quoted.length} keys quote a button name through a var`);
  let checked = 0;
  for (const l of I.LOCALES) {
    const t = I.createT(CATALOGS[l], l);
    for (const k of quoted) {
      const vars = Object.fromEntries(placeholders(EN[k]).filter((v) => !NAMES[v]).map((v) => [v, '7']));
      const glued = pieces(t, k, vars).filter((p) => p && p.nw).map((p) => p.nw);
      for (const m of CATALOGS[l][k].matchAll(QUOTED)) {
        const w = `${m[1]}${t(NAMES[m[2]])}${m[3]}`;
        if (w.length > 20) continue; // a longer name may wrap (keepTogether glues at most 18 characters in quotes)
        assert.ok(glued.includes(w), `${l} ${k}: ${w} is one piece (${JSON.stringify(glued)})`);
        checked++;
      }
    }
  }
  assert.ok(checked >= 40, `${checked} quoted names checked`);
  // the separator: a no-break space before the dot, an ordinary space after it; the text is otherwise unchanged
  assert.equal(drawnText('Ledger 6355 · abc'), 'Ledger 6355\u00a0· abc');
  assert.equal(drawnText('5.00 TESTUSD  ·  '), '5.00 TESTUSD\u00a0·  ');
  assert.equal(drawnText('a·b and 1 ·x'), 'a·b and 1 ·x');
  assert.deepEqual(mergeText(['a', ' · ', { code: 'GD…WY' }, 'b', 'c']), ['a · ', { code: 'GD…WY' }, 'bc']);
});
