// The page's five languages (apps/web/i18n*.mjs): every catalog has every key with the same placeholders,
// the rehearsal says it is not Circle in each language, the text in every language is about
// the product only, no English is left in the translations, and the English the fixed SDK-facing functions write is
// rendered through the catalog (localizeText) rather than shown untranslated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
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

test('public text: every language keeps to the product', () => {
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
  // one wording, word for word, wherever a rehearsal is shown: step 2, the quote of step 3, the review and the re-quote
  // dialogs in the HTML; the log and the filled receipt from app.js
  assert.equal(EN['step2.disclosure'], 'Test token and mock forwarder, not Circle.');
  const html = readFileSync(join(WEB, 'index.html'), 'utf8');
  const app = readFileSync(join(WEB, 'app.js'), 'utf8');
  const part = (from, to) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));
  const places = [['id="step-2"', '</article>'], ['id="receipt"', '</section>'], ['id="review-dialog"', '</dialog>'], ['id="requote-dialog"', '</dialog>']];
  for (const [from, to] of places) assert.match(part(from, to), /data-i18n="step2\.disclosure"[^>]*>Test token and mock forwarder, not Circle\.</, from);
  // hidden in the HTML, shown whenever the quote there is a rehearsal's
  assert.equal(html.match(/data-disclosure hidden/g).length, 3);
  assert.match(app, /querySelector\('\[data-disclosure\]'\)\.hidden = \(state\.message\?\.instance \?\? state\.mode\) !== 'rehearsal';/);
  assert.equal(app.match(/^\s*sayRehearsal\(/gm).length, 3, 'the quote, the review, the re-quote');
  assert.equal(app.match(/\{ key: 'step2\.disclosure' \}/g).length, 2, 'the log and the receipt');
  for (const l of I.LOCALES) {
    assert.match(CATALOGS[l]['step2.disclosure'], NOT_CIRCLE[l], l);
    for (const k of ['step2.disclosure', 'gl.rehearsal.def']) assert.match(CATALOGS[l][k], MOCK[l], `${l} ${k}`);
  }
});

test('the tries before a deposit are called simulated, on testnet, written nowhere, in every language; the mock forwarder is never called Circle\'s', () => {
  const SIMULATED = { en: /simulate/i, 'zh-TW': /模擬/, 'zh-CN': /模拟/, es: /simula/i, 'pt-BR': /simula/i };
  const NOTHING = { en: /Nothing is written to the ledger/, 'zh-TW': /不會寫進帳本/, 'zh-CN': /不会写进账本/, es: /No se escribe nada en el ledger/, 'pt-BR': /Nada é gravado no ledger/ };
  for (const l of I.LOCALES) {
    const c = CATALOGS[l];
    for (const k of ['trial.lede', 'trial.before', 'trial.atLedger']) assert.match(c[k], SIMULATED[l], `${l} ${k}`);
    assert.match(c['trial.lede'], NOTHING[l], l);
    assert.doesNotMatch(c['trial.aloneMock'], /Circle/, l);
    assert.match(c['trial.alone'], /Circle/, l);
    assert.notEqual(c['trial.arrives'], c['three.refused'], l);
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
  assert.equal(en('rehearsal.range', { min: '2', max: 'X' }), 'From 2 to X.');
  assert.match(zh('rehearsal.range', { min: '2', max: 'X' }), /2.*X/);
  assert.match(I.flatten(en.describe({ plural: 'step3.limit', count: 1 })), /up to 1 time an hour/);
  assert.match(I.flatten(en.describe({ plural: 'step3.limit', count: 5 })), /up to 5 times an hour/);
  assert.equal(I.flatten(en.describe({ amount: '0.2944253 TESTUSD' })), '0.2944253 TESTUSD');
  assert.equal(I.flatten(en.describe({ count: 12469 })), '12\u202F469');
  assert.deepEqual([45, 90, 5_400, 5_401, 63_720].map((s) => I.formatters('en').wait(s)), ['in 45 seconds', 'in 2 minutes', 'in 90 minutes', 'in 2 hours', 'in 18 hours']);
  assert.match(en('a11y.home'), /Grubstake/);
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

test('localizeText: new terms whose network fee the relayer pays keep every amount in every language, signed without a question or asked about', () => {
  const at = (networkFeeStroops, { fee7 = '2420000', covered = true, xlmAdvance = '16000000' } = {}) => ({
    session: `s${networkFeeStroops}`,
    entryXdr: 'AAAA',
    terms: { fee7, xlmAdvance, breakdown: { networkFeeStroops: String(networkFeeStroops), ...(covered ? { networkFeeCovered: true } : {}) } },
  });
  const was = at(175_000);
  const lastCheck = { cap: 203_167n, basis: 'measured', source: 'public-rpc', measured: 135_552n, note: 'measured' };
  const up = (fresh) => page.requoteDecision({ e: Object.assign(new Error('Network costs rose'), { code: 'Requote', ...fresh }), was, requotes: 0, lastCheck, asset: 'USDC' });
  const said = [
    up(at(200_000)),
    up(at(200_000, { fee7: '2400000' })),
    up(at(200_000, { fee7: '2430000' })),
    up(at(200_000, { xlmAdvance: '15000000' })),
    page.lowerDecision({ fresh: at(125_000), was, asset: 'USDC' }),
    page.requoteOnMeasurement({ e: { ...at(270_458), code: 'Requote' }, fresh: at(125_323), was, lastCheck: { ...lastCheck, cap: 150_000n, measured: 100_323n }, asset: 'USDC' }),
  ];
  assert.deepEqual(said.map((d) => d.action), ['sign', 'sign', 'ask', 'ask', 'sign', 'sign']);
  // the offer to pay it withdrawn: a sentence and a title of their own
  const withdrawn = up(at(200_000, { covered: false }));
  assert.deepEqual([withdrawn.action, I.localizeText(withdrawn.text).parts[0].key, I.localizeText(withdrawn.title).parts[0].key], ['refuse', 'requote.notCovered', 'requote.title.refused']);
  for (const d of said) {
    assert.match(d.text, /the fee stays 0\.242 USDC|new fee 0\.24(?:3)? USDC, was 0\.242 USDC/);
    const { matched, parts } = I.localizeText(d.text);
    assert.ok(matched, `not matched: ${d.text}`);
    assert.ok(!JSON.stringify(parts).includes('"en"'), `partly English: ${d.text}`);
    for (const l of I.LOCALES) {
      const t = I.createT(CATALOGS[l], l);
      const out = I.flatten(t.describe(parts));
      for (const n of d.text.match(/\d+(?:\.\d+)? (?:XLM|USDC)/g)) assert.ok(out.replace(/\u00a0/g, ' ').includes(n), `${l}: ${n} missing from "${out}"`);
      assert.doesNotMatch(out, /\{[a-zA-Z.]+\}/);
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
    [{ key: 'receipt.part.xlm', vars: { xlm: '1.6 XLM' } }, { amount: '0.1920000' }],
    [{ key: 'receipt.part.network', vars: { xlm: '0.015 XLM' } }, { amount: '0.0018000' }],
    [{ key: 'terms.margin', vars: undefined }, { amount: '0.0500000' }],
  ]);
  assert.equal(r.asset, 'TESTUSD', 'the unit is named once, above them');
  // how much of the XLM the network keeps as the account's reserve: 1.5 of a new account's 1.6, a trustline's 0.5 of an existing one's
  assert.deepEqual(r.locked, { key: 'receipt.part.locked', vars: { locked: '1.5 XLM' } });
  const locked = (accountExists, xlmAdvance) => I.termsRows({ ...terms, accountExists, xlmAdvance }, 'TESTUSD', { floor: 100000n }).locked;
  assert.deepEqual(locked(true, '6000000')?.vars, { locked: '0.5 XLM' });
  assert.deepEqual(locked(true, '3000000')?.vars, { locked: '0.3 XLM' }, 'never more than was sent');
  assert.equal(locked(true, '0'), null);
  assert.equal(r.split.reduce((sum, [, v]) => sum + BigInt(v.amount.replace('.', '')), 0n), BigInt(terms.fee7), 'they add up as printed');
  assert.equal(BigInt(b.advanceValue7) + BigInt(b.margin7) + BigInt(b.networkFee7), BigInt(terms.fee7));
  // the last two are what the deposit costs; the first is XLM the visitor keeps, and is never called a cost
  assert.deepEqual(r.cost, [{ key: 'receipt.part.cost', vars: undefined }, { amount: '0.0518000' }]);
  assert.equal(BigInt(r.cost[1].amount.replace('.', '')), BigInt(terms.fee7) - BigInt(b.advanceValue7));
  assert.equal(I.termsRows({ ...terms, breakdown: { ...b, networkFeeCovered: true } }, 'TESTUSD', { floor: 100000n }).cost[1].amount, '0.0500000', 'a network fee the relayer pays is not in it');
  assert.equal(r.rent, null);
  const fee = (stroops) => I.termsRows({ ...terms, breakdown: { ...b, networkFeeStroops: String(stroops) } }, 'TESTUSD', { floor: 100000n }).rent;
  assert.equal(fee(10_000_000n), null);
  assert.equal(fee(10_000_001n)?.key, 'receipt.rent');
  // an address that has its account already gets no XLM: nothing to split
  assert.equal(I.termsRows({ ...terms, accountExists: true, xlmAdvance: '0', fee7: '518000', net7: '999482000', breakdown: { ...b, advanceValue7: '0' } }, 'TESTUSD', { floor: 100000n }).split, null);
  assert.equal(I.termsRows({ ...terms, accountExists: true, xlmAdvance: '0', fee7: '518000', net7: '999482000', breakdown: { ...b, advanceValue7: '0' } }, 'TESTUSD', { floor: 100000n }).cost, null);
});

test('termsRows: a network fee the relayer pays is 0 for the visitor, with who pays and the real number next to it, in every language', () => {
  const b = { advanceValue7: '1920000', networkFeeStroops: '49500000', networkFee7: '5940000', networkFeeCovered: true, margin7: '500000', marginBps: '0', minFee7: '500000', shortfall7: '0', price: { xlmUsd: '0.1200000', source: 'horizon-mainnet', fetchedAt: '2026-12-22T09:00:00Z' }, networkFeeParts: { basis: 'recent', recentCost: '39600000' } };
  const terms = { asset: 'USDC:G', accountExists: false, arrival7: '9998700', fee7: '2420000', net7: '7578700', xlmAdvance: '16000000', breakdown: b };
  const r = I.termsRows(terms, 'USDC', { floor: 100000n });
  const sdk = page.termsLines(terms, 'USDC', { floor: 100000n });
  assert.equal(r.rows.length, sdk.rows.length);
  assert.deepEqual(r.split, [
    [{ key: 'receipt.part.xlm', vars: { xlm: '1.6 XLM' } }, { amount: '0.1920000' }],
    [{ key: 'terms.networkFee.covered', vars: undefined }, { amount: '0.0000000' }],
    [{ key: 'terms.margin', vars: undefined }, { amount: '0.0500000' }],
  ]);
  assert.equal(BigInt(b.advanceValue7) + BigInt(b.margin7), BigInt(terms.fee7), 'the parts add up without the network fee');
  assert.deepEqual(r.rent, { key: 'receipt.coveredRent', vars: { xlm: '4.95 XLM' } });
  for (const l of I.LOCALES) {
    const t = I.createT(CATALOGS[l], l);
    const text = (d) => I.flatten(t.describe(d)).replace(/\u00a0/g, ' ');
    const network = text(r.rows.find(([key]) => key === 'terms.networkFee.covered')[1]);
    assert.match(network, /(?<![\d.])0(?![\d.])/, l);
    for (const n of ['4.95 XLM', '0.594 USDC']) assert.ok(network.includes(n), `${l}: ${n} in "${network}"`);
    assert.doesNotMatch(text(r.rows.find(([key]) => key === 'terms.fee')[1]), new RegExp(text({ key: 'terms.networkFee' }), 'i'), `${l}: the fee is not said to contain it`);
    assert.ok(text(r.rent).includes('4.95 XLM'), l);
  }
  const at = (stroops) => I.termsRows({ ...terms, breakdown: { ...b, networkFeeStroops: String(stroops) } }, 'USDC', { floor: 100000n }).rent;
  // "about": two decimals from 1 XLM, three below; never 0, and never "unusually high" when it is not
  assert.deepEqual(at(210_000_041n), { key: 'receipt.coveredRent', vars: { xlm: '21 XLM' } });
  assert.deepEqual(at(169_360n), { key: 'receipt.covered', vars: { xlm: '0.017 XLM' } });
  assert.deepEqual(at(900n), { key: 'receipt.covered', vars: { xlm: '0.001 XLM' } });
  // an address that needs no XLM still sees who pays the network fee
  const none = I.termsRows({ ...terms, accountExists: true, xlmAdvance: '0', fee7: '500000', net7: '9498700', breakdown: { ...b, advanceValue7: '0' } }, 'USDC', { floor: 100000n });
  assert.deepEqual(none.split.map(([label]) => label.key), ['terms.networkFee.covered', 'terms.margin']);
});

test('errors: a missed limit is said with both numbers and leads to its field; an open message is told to land now, or as soon as it can when it cannot; a stop and a timeout differ', () => {
  const receipt = { net7: 997_562_000n, fee7: 2_438_000n, minNet7: 999_000_000n, limit7: 1_000_000n };
  const make = (code, extra) => Object.assign(new Error(code), { code, released: 0, ...extra });
  for (const l of I.LOCALES) {
    const t = I.createT(CATALOGS[l], l);
    const say = (e, ctx = {}) => {
      const v = I.errorView(e, { t, instance: 'rehearsal', ...ctx });
      return { ...v, text: I.flatten(t.describe(v.headline)), more: I.flatten(t.describe(v.next)), figures: v.rows?.map((row) => row.map((d) => I.flatten(t.describe(d)).replace(/\u00a0/g, ' '))) };
    };
    // the title says which limit; both numbers stand under it, each with its name, whoever may submit the message
    const c = CATALOGS[l];
    const low = say(make('BelowMinimum', { receipt }));
    assert.equal(low.text, c['err.BelowMinimum']);
    assert.deepEqual(low.figures, [[c['err.row.keep'], '99.7562 TESTUSD'], [c['err.row.minimum'], '99.90 TESTUSD']], l);
    const high = say(make('AboveFeeLimit', { receipt }));
    assert.equal(high.text, c['err.AboveFeeLimit']);
    assert.deepEqual(high.figures, [[c['err.row.fee'], '0.2438 TESTUSD'], [c['err.row.limit'], '0.10 TESTUSD']], l);
    assert.deepEqual(say(make('BelowMinimum', { receipt, exposed: true })).figures, low.figures, l);
    assert.equal(say(make('BelowMinimum')).figures, undefined, 'no figures, no rows');
    const later = c['err.limitLater'];
    assert.deepEqual([low.action, high.action, low.more, high.more], ['changeLimit', 'changeLimit', later, later]);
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

/** Every module of the relayer service, so that a new file is read as well. */
const RELAYER_FILES = readdirSync(join(ROOT, 'apps/relayer')).filter((f) => f.endsWith('.mjs')).map((f) => join(ROOT, 'apps/relayer', f));

test('errors: every code the relayer, the hosted demo\'s Worker and the SDK raise has a plain explanation, in every language, with nothing left in braces', () => {
  const files = [
    ...RELAYER_FILES,
    ...['index.js', 'edge.js'].map((f) => join(ROOT, 'deploy/cloudflare/worker/src', f)),
    ...['page.mjs', 'wallet.mjs', 'land.mjs', 'measure.mjs', 'quote.mjs', 'message.mjs', 'circle.mjs', 'history.mjs', 'wallet-signer.mjs', 'offer.mjs'].map((f) => join(ROOT, 'packages/sdk/src', f)),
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
  for (const f of RELAYER_FILES) {
    const s = readFileSync(f, 'utf8');
    // one line or several: from the call to its own limit, never past the next HttpError
    for (const m of s.matchAll(/HttpError\(\s*503,\s*'Busy',(?:(?!HttpError)[\s\S])*?\blimit: '([a-zA-Z]+)'/g)) limits.add(m[1]);
    // practice.mjs: busy(why, sec, limit = 'practice')
    for (const m of s.matchAll(/\bbusy(?:\(|\s*=\s*\()[^\n]*?, (?:limit = )?'([a-zA-Z]+)'\)/g)) limits.add(m[1]);
  }
  for (const want of ['restarting', 'pace', 'group', 'queue', 'price', 'upstream', 'sessions', 'visitors', 'practice', 'gasPrice']) assert.ok(limits.has(want), `${want} in ${[...limits].join(', ')}`);
  for (const l of I.LOCALES) {
    const t = I.createT(CATALOGS[l], l);
    for (const limit of limits) assert.ok(Object.hasOwn(CATALOGS[l], `err.Busy.${limit}`), `${l} err.Busy.${limit}`);
    for (const limit of ['requests', 'inProgress', 'edge']) assert.ok(Object.hasOwn(CATALOGS[l], `err.RateLimited.${limit}`), `${l} err.RateLimited.${limit}`);
    const v = I.errorView(Object.assign(new Error('x'), { code: 'Busy', limit: 'restarting', retryAfterSec: 30, sent: false }), { t, instance: 'rehearsal', asset: 'TESTUSD' });
    assert.equal(I.flatten(t.describe(v.headline)), CATALOGS[l]['err.Busy.restarting']);
    assert.equal(v.tone, 'safe');
  }
});

test('errors: every answer POST and GET /api/practice can give is said for that request, in every language: nothing was burned, or what to do about the burn', () => {
  const POST = [
    ['PracticeOff', { status: 503 }],
    ['PracticeEmpty', { status: 503, retryAfterSec: 600 }],
    ['Busy', { status: 503, limit: 'practice', retryAfterSec: 20 }],
    ['Busy', { status: 503, limit: 'gasPrice', retryAfterSec: 60 }],
    ['InvalidStrkey', { status: 400 }],
    ['Upstream', { status: 502 }],
  ];
  const others = [
    ['Busy', { status: 503, limit: 'restarting', retryAfterSec: 30 }],
    ['Busy', { status: 503, limit: 'upstream', upstream: 'iris', retryAfterSec: 5 }],
    ['Busy', { status: 503, limit: 'upstream', upstream: 'horizon', retryAfterSec: 5 }],
    ...['practice', 'practice48', 'practice:hour', 'practice:day'].map((bucket) => ['RateLimited', { status: 429, bucket, retryAfterSec: 900 }]),
    ['BadRequest', { status: 400 }],
    ['BadHash', { status: 400 }],
    ['NotNeeded', { status: 409 }],
    ['NotFound', { status: 404 }],
    ['Offline', {}],
    ['RelayerUnavailable', { status: 502 }],
    ['Starting', { status: 503, retryAfterSec: 5 }],
    ['BurnFailed', {}],
    ['PracticeAnswer', {}],
  ];
  const nothing = { en: /Nothing was burned/, 'zh-TW': /沒有銷毀任何東西/, 'zh-CN': /没有销毁任何东西/, es: /No se quemó nada/, 'pt-BR': /Nada foi queimado/ };
  for (const l of I.LOCALES) {
    const t = I.createT(CATALOGS[l], l);
    const said = new Map();
    const headline = ([code, extra]) => {
      const v = I.errorView(Object.assign(new Error('the relayer\'s English'), { code, ...extra }), { t, practice: true, instance: 'circle', asset: 'USDC' });
      const text = I.flatten(t.describe(v.headline));
      const name = [code, extra.limit ?? extra.bucket ?? '', extra.upstream ?? ''].join(' ');
      assert.doesNotMatch(text, /\{[a-zA-Z.]+\}|the relayer's English|\bland(?:ing)?\b.*network fee/, `${l} ${name}: ${text}`);
      assert.equal(v.tone, 'safe', `${name}: nobody's funds are in question`);
      if (/^(?:Practice|BurnFailed|Busy (?:practice|gasPrice)|Upstream|Offline|RelayerUnavailable|NotFound|InvalidStrkey)/.test(name)) assert.equal(v.funds, null, `${name}: the sentence says it already`);
      said.set(name, text);
      return text;
    };
    for (const e of POST) assert.match(headline(e), nothing[l], `${l} ${e[0]}`);
    for (const e of others) headline(e);
    // a network's own share (/48) reads like the address's; every other answer has its own words
    assert.equal(said.get('RateLimited practice48 '), said.get('RateLimited practice '));
    assert.equal(said.get('Offline  '), said.get('RelayerUnavailable  '));
    assert.equal(new Set(said.values()).size, said.size - 2 - (said.get('BadRequest  ') === said.get('BadHash  ') ? 1 : 0), `${l}: ${[...said].map((x) => x.join(': ')).join('\n')}`);
    assert.match(said.get('Busy upstream iris'), /Circle/);
    if (l !== 'en') continue;
    // a node that was reached and refused the burn answers Upstream too; a restarted relayer finds only a recent burn
    assert.match(said.get('Upstream  '), /did not answer, or did not accept the request/);
    assert.match(said.get('Offline  '), /made to this address moments ago is picked up, not repeated/);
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
  assert.ok(quoted.length >= 9, `${quoted.length} keys quote a button name through a var`);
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
