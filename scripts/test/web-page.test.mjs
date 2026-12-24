// The page itself (apps/web): its HTML works under the relayer's CSP, its static English is the catalog's,
// every transaction it cites is one the repository's evidence or README records, app.js draws visible text
// only through the catalog, the three fixed functions page.test.mjs runs are unchanged, and the guided
// flow's states (ui-state.mjs) move in the order a visitor goes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../extend-ttl.mjs';
import { IRIS_SANDBOX } from '../../packages/sdk/src/iris.mjs';
import { BASE_SEPOLIA_EXPLORER } from '../../apps/relayer/practice.mjs';
import EN from '../../apps/web/i18n-en.mjs';
import { CIRCLE_BURN, CONFIG_RETRY_MAX_SEC, NO_PHASES, activeStep, amountFieldDefault, burnUrl, cents7, configRetry, irisUrl, isTxHash, limitText, normalizeAmount, phaseOf, phasesAfter, practiceLines, practiceOffer, practiceRetry, practiceWait, raisedDefaultNote, readIrisAnswer, stepStates, stroops, suggestRehearsal7 } from '../../apps/web/ui-state.mjs';
import { cleanUrl, publish, repoName, unpublished } from '../ui/set-publish-urls.mjs';
import { REHEARSAL_DEFAULT_AMOUNT, rehearsalAmount6 } from '../../packages/sdk/src/page.mjs';
import { WALLET_CALL } from '../ui/i18n/page.template.mjs';

const WEB = join(ROOT, 'apps/web');
const HTML = readFileSync(join(WEB, 'index.html'), 'utf8');
const APP = readFileSync(join(WEB, 'app.js'), 'utf8');

/** A top-level function's source, from `function name(` to its closing brace (as page.test.mjs takes it). */
function fn(src, name) {
  const start = src.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0, `${name} is in app.js`);
  let i = src.indexOf('{', src.indexOf(')', start));
  for (let depth = 0; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) break;
  }
  return src.slice(start, i + 1);
}

test('index.html works under the CSP: no inline style, script or handler; scripts and styles are files served from apps/web', () => {
  assert.doesNotMatch(HTML, /\sstyle\s*=/i, 'no style= attribute');
  assert.doesNotMatch(HTML, /<style\b/i, 'no <style> element');
  assert.doesNotMatch(HTML, /\son[a-z]+\s*=/i, 'no inline event handler');
  for (const m of HTML.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    assert.match(m[1], /\ssrc="\/[^"]+"/, 'every script has a src');
    assert.equal(m[2].trim(), '', 'no inline script');
  }
  const served = new Set(readdirSync(WEB).filter((f) => statSync(join(WEB, f)).isFile()));
  for (const m of HTML.matchAll(/(?:src|href)="\/([a-z0-9.-]+\.(?:js|mjs|css|svg|png|ico|woff2))"/gi)) assert.ok(served.has(m[1]), `/${m[1]} is a file in apps/web`);
  // the fonts are the page's own files, with their licences next to them; the page is readable before they arrive
  const css = readFileSync(join(WEB, 'style.css'), 'utf8');
  const fonts = [...css.matchAll(/url\("?([^")]+)"?\)/g)].map((m) => m[1]).filter((u) => !u.startsWith('data:'));
  assert.ok(fonts.length >= 5);
  for (const u of fonts) assert.ok(/^\/[a-z0-9-]+\.woff2$/.test(u) && served.has(u.slice(1)), `${u} is a file in apps/web`);
  assert.equal([...css.matchAll(/@font-face/g)].length, [...css.matchAll(/font-display: swap/g)].length);
  for (const f of ['ofl-barlow-condensed.txt', 'ofl-ibm-plex.txt']) assert.ok(served.has(f), f);
  assert.match(HTML, /<meta name="color-scheme" content="only light">/, 'one look, with no theme switch');
  assert.match(HTML, /<html lang="en" dir="ltr"/);
  assert.match(HTML, /<meta name="viewport" content="width=device-width, initial-scale=1/);
  assert.doesNotMatch(HTML, /fonts\.googleapis|@import|<link[^>]+https?:\/\/[^>]+stylesheet/i, 'no remote fonts or styles');
});

test('index.html: every key it names is in the catalog, and its English is the catalog\'s English', () => {
  const keys = [...HTML.matchAll(/data-i18n="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(keys.length > 200, `${keys.length} static texts`);
  for (const k of keys) assert.ok(Object.hasOwn(EN, k), `catalog has ${k}`);
  for (const m of HTML.matchAll(/data-i18n-attr="([^"]+)"/g)) {
    for (const pair of m[1].split(';')) assert.ok(Object.hasOwn(EN, pair.split('=')[1]), `catalog has ${pair}`);
  }
  const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  let checked = 0;
  // plain elements: <tag data-i18n="key" ...>text</tag> with no markup inside
  for (const m of HTML.matchAll(/<([a-z0-9]+)\b(?=[^>]*\sdata-i18n="([^"]+)")(?![^>]*data-i18n-nodes)[^>]*>([^<]*)<\/\1>/g)) {
    const [, , key, text] = m;
    const want = EN[key].replaceAll('{product}', 'Grubstake').replaceAll('{newKey}', EN['recipient.newKey'] ?? '{newKey}').replaceAll('{land}', EN['land.button'] ?? '{land}').replaceAll('{circle}', 'Circle');
    if (/\{[a-zA-Z.]+\}/.test(want)) continue;
    assert.equal(decode(text), want, key);
    checked++;
  }
  assert.ok(checked > 150, `${checked} compared`);
});

test('index.html: every transaction it cites is recorded in the repository (README or docs/evidence)', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const evidence = [];
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else evidence.push(f, readFileSync(p, 'utf8'));
    }
  };
  walk(join(ROOT, 'docs/evidence'));
  const all = `${readme}\n${evidence.join('\n')}`;
  const hashes = [...new Set([...HTML.matchAll(/\b(?:0x)?([0-9a-f]{64})\b/g)].map((m) => m[1]))];
  assert.ok(hashes.length >= 15, `${hashes.length} hashes`);
  for (const h of hashes) assert.ok(all.includes(h), `${h} is in README or docs/evidence`);
});

test('index.html: no local paths, no other names or handles, and the publish-time placeholders are marked', () => {
  assert.doesNotMatch(HTML, /\/Users\/|\/home\/|file:\/\//);
  assert.doesNotMatch(HTML, /(?:href|src|content)="https?:\/\/(?:127\.0\.0\.1|localhost)/, 'no link to a local server (the run instructions may name 127.0.0.1 in text)');
  for (const m of HTML.matchAll(/github\.com\/([A-Za-z0-9-]+)/g)) assert.equal(m[1], 'tedinroc');
  for (const m of HTML.matchAll(/(?:REPO_URL|LIVE_URL)/g)) assert.ok(HTML.slice(Math.max(0, m.index - 400), m.index + 400).includes('set at publish'), 'placeholder is marked');
  assert.match(HTML, /Ted Chen/);
});

test('app.js: the three functions page.test.mjs runs are the published ones, byte for byte', () => {
  // These write the English that i18n.mjs (localizeText) renders in each language: if one changes, check its
  // sentences against i18n.mjs's patterns and the corpus in web-i18n.test.mjs, then update the hash here.
  const want = { landMessage: '61050fb2f51c0515', askToSignAgain: 'aa21dbf252673bcf', footer: 'fbf18f7e5defa65f' };
  for (const [name, h] of Object.entries(want)) assert.equal(createHash('sha256').update(fn(APP, name)).digest('hex').slice(0, 16), h, name);
});

test("app.js landMessage: the visitor's own stop (in the review or in the wallet) is a step of its own and a quiet status; anything else is a failure", async () => {
  const run = async (e, before = []) => {
    const drawn = [];
    const statuses = [];
    // page.mjs landFlow draws the quote, then stops
    const landFlow = async ({ ui }) => {
      for (const name of before) await ui[name]({ terms: {} });
      throw e;
    };
    const step = (title, detail, kind = 'wait') => {
      const own = { title, kind, detail };
      drawn.push(own);
      const update = (k, newTitle, ...rest) => {
        Object.assign(own, { kind: k, title: newTitle ?? own.title, detail: rest.join('') });
        update.settled = k !== 'wait';
      };
      update.settled = kind !== 'wait';
      return update;
    };
    const scope = {
      state: { busy: false, kp: null, config: {} }, updateButtons() {}, setStatus: (...a) => statuses.push(a), assetCode: () => 'TESTUSD', PINNED: { instances: { rehearsal: { asset: 'TESTUSD:G' } } },
      step, landFlow, api() {}, askToSignAgain() {}, termsView: () => ['terms'], EXPOSED_WARNING: '', short: String, fmt7: String, link: () => '', $: () => ({}), showEffects() {}, neededArrival7: () => null,
      refusalNote: () => '. Nothing was signed or released', refreshAccount: async () => {},
    };
    await new Function(...Object.keys(scope), `return (${fn(APP, 'landMessage')});`)(...Object.values(scope))({ instance: 'rehearsal' });
    return { drawn, statuses };
  };
  for (const code of ['ReviewCancelled', 'WalletDeclined']) {
    const { drawn, statuses } = await run(Object.assign(new Error('You said no'), { code }), ['quoting', 'quoted']);
    assert.deepEqual(drawn.map((d) => [d.title, d.kind]), [['Relayer quotes the terms', 'ok'], ['Stopped before signing', 'skip']], 'the quote stays as it was');
    assert.equal(drawn[1].detail, 'You said no. Nothing was signed or released');
    assert.deepEqual(statuses.at(-1), ['You said no', 'muted']);
    // the wallet is asked while its own step is open: that step says it
    assert.deepEqual((await run(Object.assign(new Error('x'), { code }), ['quoting', 'quoted', 'signing'])).drawn.map((d) => d.title), ['Relayer quotes the terms', 'Stopped before signing']);
  }
  const { drawn, statuses } = await run(Object.assign(new Error('too much'), { code: 'AboveFeeLimit' }), ['quoting']);
  assert.deepEqual([drawn.map((d) => d.kind), statuses.at(-1)], [['fail'], ['too much', 'bad']]);
  assert.equal(phaseOf('Stopped before signing'), 2);
  assert.equal(phasesAfter(phasesAfter(NO_PHASES, 1, 'ok'), 2, 'skip')[2], 'stopped');
});

test('app.js: what the demo works without is wired last and cannot stop it: the review, the limits, the wallet', () => {
  assert.match(fn(APP, 'start'), /wire\(\);\s*try \{\s*wireExtras\(\);\s*\} catch/);
  assert.doesNotMatch(fn(APP, 'wire'), /review-|use-wallet|receipt-limits/);
  // the wallet's client is only looked at in the click that asks for it, and no key of its is kept
  assert.equal(APP.match(/freighterApi/g).length, 1);
  assert.match(fn(APP, 'useWallet'), /globalThis\.freighterApi/);
  assert.doesNotMatch(fn(APP, 'useWallet'), /tabStore|sessionStorage|localStorage|secret/);
});

test('app.js: visible text comes from the catalog; no English literal is drawn outside the fixed functions', () => {
  let rest = APP;
  for (const n of ['landMessage', 'askToSignAgain', 'footer']) rest = rest.replace(fn(APP, n), '');
  rest = rest.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const words = (s) => /[A-Za-z]{2,}/.test(s.replace(/\$\{[^}]*\}/g, ''));
  const patterns = [
    /\bel\(\s*'[a-z0-9]+'\s*,\s*(?:\{[^{}]*\}|null|undefined)\s*,\s*(['`"])((?:(?!\1).)*)\1/g,
    /\.(?:textContent|innerText|innerHTML|title|placeholder)\s*=\s*(['`"])((?:(?!\1).)*)\1/g,
    /setAttribute\(\s*'(?:aria-label|title|placeholder|alt)'\s*,\s*(['`"])((?:(?!\1).)*)\1/g,
    /'(?:aria-label|title|placeholder|alt)'\s*:\s*(['`"])((?:(?!\1).)*)\1/g,
    /\b(?:append|prepend|replaceChildren|after|before)\(\s*(['`"])((?:(?!\1).)*)\1/g,
    /\b(?:toast)\(\s*(['`"])((?:(?!\1).)*)\1/g,
  ];
  const found = [];
  for (const re of patterns) for (const m of rest.matchAll(re)) if (words(m[2])) found.push(m[2]);
  assert.deepEqual(found, []);
  assert.doesNotMatch(rest, /\binnerHTML\b/, 'no innerHTML');
});

test('ui-state: the four steps follow the visitor: address, transfer, landing, result', () => {
  const s = (o) => stepStates({ accountKnown: true, notNeeded: false, hasMessage: false, landing: false, failed: false, landed: false, refused: false, ...o });
  // no answer about the account: being asked, no relayer to ask, or a lookup that failed (Refresh is the visitor's to press)
  assert.deepEqual(stepStates({ accountKnown: false, checking: true }), { 1: 'working', 2: 'upcoming', 3: 'upcoming', 4: 'upcoming' });
  assert.equal(stepStates({ accountKnown: false, checking: true, unavailable: true })[1], 'attention');
  assert.equal(stepStates({ accountKnown: false })[1], 'current');
  assert.deepEqual(s({}), { 1: 'done', 2: 'current', 3: 'upcoming', 4: 'upcoming' });
  assert.deepEqual(s({ hasMessage: true }), { 1: 'done', 2: 'done', 3: 'current', 4: 'upcoming' });
  assert.deepEqual(s({ hasMessage: true, landing: true }), { 1: 'done', 2: 'done', 3: 'working', 4: 'upcoming' });
  assert.deepEqual(s({ hasMessage: true, failed: true }), { 1: 'done', 2: 'done', 3: 'attention', 4: 'upcoming' });
  // too small: a larger rehearsal (step 2) is the fix, said there; step 3 waits for it
  assert.deepEqual(s({ hasMessage: true, refused: true }), { 1: 'done', 2: 'attention', 3: 'upcoming', 4: 'upcoming' });
  assert.deepEqual(s({ hasMessage: true, refused: true, failed: true }), { 1: 'done', 2: 'attention', 3: 'upcoming', 4: 'upcoming' });
  assert.deepEqual(s({ landed: true }), { 1: 'done', 2: 'done', 3: 'done', 4: 'done' });
  // an address that already has the trustline: nothing to land, a new address starts over
  assert.deepEqual(s({ notNeeded: true, hasMessage: true }), { 1: 'attention', 2: 'done', 3: 'blocked', 4: 'upcoming' });
  assert.equal(activeStep(s({})), 2);
  assert.equal(activeStep(s({ hasMessage: true, refused: true })), 2);
  assert.equal(activeStep(s({ hasMessage: true })), 3);
  assert.equal(activeStep(s({ landed: true })), 4);
});

test('ui-state: the landing\'s progress follows the fixed step titles; a stop or a refusal marks where it ended', () => {
  assert.equal(phaseOf('Landing'), 1);
  assert.equal(phaseOf('Relayer quotes the terms'), 1);
  assert.equal(phaseOf('Too small to land'), 1);
  assert.equal(phaseOf('Recipient signs in this browser'), 2);
  assert.equal(phaseOf('One transaction submitted'), 3);
  assert.equal(phaseOf('Effects'), null);
  let p = phasesAfter(NO_PHASES, 1, 'wait');
  assert.equal(p[1], 'active');
  p = phasesAfter(p, 1, 'ok');
  p = phasesAfter(p, 2, 'wait');
  assert.equal(p[1], 'done');
  assert.equal(p[2], 'active');
  p = phasesAfter(p, 2, 'ok');
  p = phasesAfter(p, 3, 'ok', { landed: true });
  assert.deepEqual([p[1], p[2], p[3], p[4]], ['done', 'done', 'done', 'done']);
  const refused = phasesAfter(phasesAfter(NO_PHASES, 1, 'wait'), 1, 'fail');
  assert.equal(refused[1], 'failed');
  assert.equal(refused[2], 'todo');
  const asked = phasesAfter(phasesAfter(NO_PHASES, 1, 'ok'), 2, 'wait', { asking: true });
  assert.equal(asked[2], 'waiting');
});

test('ui-state: the Circle burn values and the attestation link are the sandbox\'s, and a pasted answer is read without trusting it', () => {
  assert.equal(CIRCLE_BURN.iris, IRIS_SANDBOX);
  assert.equal(CIRCLE_BURN.sourceDomain, 6);
  assert.equal(CIRCLE_BURN.destinationDomain, 27);
  assert.match(CIRCLE_BURN.usdc, /^0x[0-9a-fA-F]{40}$/);
  assert.match(CIRCLE_BURN.tokenMessenger, /^0x[0-9a-fA-F]{40}$/);
  assert.equal(CIRCLE_BURN.standard.minFinalityThreshold, 2000);
  assert.equal(CIRCLE_BURN.fast.minFinalityThreshold, 1000);
  const h = `0x${'ab'.repeat(32)}`;
  assert.equal(isTxHash(h), true);
  assert.equal(isTxHash('ab'.repeat(32)), false);
  assert.equal(isTxHash(`${h}0`), false);
  assert.equal(irisUrl(h), `${IRIS_SANDBOX}/v2/messages/6?transactionHash=${h}`);
  assert.deepEqual(readIrisAnswer(JSON.stringify({ messages: [{ status: 'complete', message: '0x0aa1', attestation: '0xbb' }] })), { message: '0x0aa1', attestation: '0xbb' });
  assert.ok(readIrisAnswer(JSON.stringify({ messages: [{ status: 'pending_confirmations', message: '0x', attestation: 'PENDING' }] })).pending);
  assert.ok(readIrisAnswer('not json').invalid);
  assert.ok(readIrisAnswer(JSON.stringify({ hello: 1 })).invalid);
});

test('ui-state: a decimal comma is the network\'s point (es, pt-BR keypads); a thousands comma in English is left for the SDK to refuse', () => {
  assert.equal(normalizeAmount(' 2,5 ', 'es'), '2.5');
  assert.equal(normalizeAmount('2,5', 'pt-BR'), '2.5');
  assert.equal(normalizeAmount('2,5', 'en'), '2.5');
  assert.equal(normalizeAmount('1,000', 'es'), '1.000');
  assert.equal(normalizeAmount('1,000', 'en'), '1,000');
  assert.equal(normalizeAmount('2.5', 'es'), '2.5');
  assert.equal(normalizeAmount('1.000,5', 'es'), '1.000,5', 'grouped amounts are not guessed at');
  assert.equal(rehearsalAmount6(normalizeAmount('2,5', 'es')), 2_500_000n);
  assert.throws(() => rehearsalAmount6(normalizeAmount('1,000', 'en')));
});

test('ui-state limitText: a decimal comma is read in es and pt-BR; "1.000" there is asked again, never guessed', () => {
  for (const l of ['es', 'pt-BR']) {
    assert.deepEqual(limitText(' 4,5 ', l), { value: '4.5' });
    assert.deepEqual(limitText('4.5', l), { value: '4.5' });
    assert.deepEqual(limitText('0.244', l), { value: '0.244' }, 'a leading zero can only be a decimal');
    for (const v of ['1.000', '12.500', '1.000.000']) assert.deepEqual(limitText(v, l), { ambiguous: v });
    assert.deepEqual(limitText('1000', l), { value: '1000' });
    assert.deepEqual(limitText('', l), { value: '' });
  }
  for (const l of ['en', 'zh-TW', 'zh-CN']) {
    assert.deepEqual(limitText('1.000', l), { value: '1.000' });
    assert.deepEqual(limitText('4,5', l), { value: '4,5' }, 'left for the SDK to refuse');
  }
});

test('ui-state: after a too-small refusal the page suggests a comfortable amount and what it would leave, by the published formula', () => {
  // need 0.42 -> 1 (at least one token); need 0.8 -> 2 (twice, rounded up); capped at the relayer's maximum
  assert.equal(suggestRehearsal7(4_200_000n).amount7, 10_000_000n);
  assert.equal(suggestRehearsal7(8_000_000n).amount7, 20_000_000n);
  assert.equal(suggestRehearsal7(80_000_000n, null, 100_000_000n).amount7, 100_000_000n);
  assert.equal(suggestRehearsal7(120_000_000n, null, 100_000_000n), null, 'nothing to suggest above the maximum');
  // fee = advance value + network fee + the flat 0.05: at 0.2 + 0.01 + 0.05, 2 tokens keep 1.74 and 10 keep 9.74
  const b = { margin7: 500_000n, marginBps: 0, minFee7: 500_000n, fee7: 2_600_000n };
  assert.equal(suggestRehearsal7(8_000_000n, b).keep7, 20_000_000n - 2_600_000n);
  assert.equal(suggestRehearsal7(50_000_000n, b).keep7, 100_000_000n - 2_600_000n);
  // a relayer that takes a share: the larger amount pays the larger share (2% of 10 is 0.2, over the 0.05)
  assert.equal(suggestRehearsal7(50_000_000n, { ...b, marginBps: 200 }).keep7, 100_000_000n - (2_100_000n + 2_000_000n));
  assert.equal(cents7(17_400_000n), '1.74');
  assert.equal(cents7(19_997_400n), '2.00');
  assert.equal(stroops('2.5000000'), 25_000_000n);
  assert.equal(stroops('1.6'), 16_000_000n);
});

test('ui-state amountFieldDefault: the default from current costs replaces only the page\'s own untouched default; a typed amount is never overwritten', () => {
  const f = (o) => amountFieldDefault({ value: '100', shown: '100', typed: false, asked: false, suggested: '130', ...o });
  assert.equal(f({}), '130', 'an untouched field takes the raised default');
  assert.equal(f({ value: ' 100 ' }), '130');
  assert.equal(f({ suggested: '100' }), null, 'today: nothing to change');
  // whatever the visitor typed, even the same 100, stays
  assert.equal(f({ typed: true }), null);
  assert.equal(f({ value: '7', typed: true }), null);
  assert.equal(f({ value: '', typed: true }), null, 'an emptied field stays empty (Send then asks for the default)');
  assert.equal(f({ value: '2,5', typed: true }), null);
  // a value the page did not put there (the one-click "Send … instead" amount): kept
  assert.equal(f({ value: '20' }), null);
  // a rehearsal already asked with the field's amount: kept, so the field and "Amount asked for" agree
  assert.equal(f({ asked: true }), null);
  // nothing usable to suggest
  for (const suggested of [null, undefined, '', '  ', 10]) assert.equal(f({ suggested }), null);
  // once applied, the page's own default is the new 'shown': a later, higher one may replace it while untouched
  assert.equal(f({ value: '130', shown: '130', suggested: '200' }), '200');
  // never while the cursor is in the field: the next key would land in the new value (100 -> 130, one Backspace, 5 -> 135);
  // the same untouched field takes it once the cursor has left
  assert.equal(f({ focused: true }), null);
  assert.equal(f({ focused: false }), '130');
  assert.equal(f({ focused: true, value: '130', shown: '130', suggested: '200' }), null);
});

test('ui-state raisedDefaultNote: the note says why only for a raised default the field shows untouched, and never at a cap below the need', () => {
  const base7 = 1_000_000_000n;
  // page.mjs rehearsalDefaultAmount's answers: today (100), a landing that needs more than 50 (130), a cost past the relayer's maximum
  const today = { amount: '100', amount7: 1_000_000_000n, basis: 'cost', need7: 2_352_150n };
  const up = { amount: '130', amount7: 1_300_000_000n, basis: 'cost', need7: 644_787_938n };
  const capped = { amount: '1000', amount7: 10_000_000_000n, basis: 'cost', need7: 15_000_000_000n };
  const none = { amount: '100', amount7: 1_000_000_000n, basis: 'none', need7: null };
  const n = (o) => raisedDefaultNote({ base7, value: '130', typed: false, d: up, ...o });
  assert.equal(n({}), true, 'raised and shown: the note says why');
  assert.equal(n({ value: ' 130 ' }), true);
  assert.equal(n({ d: today, value: '100' }), false, 'today: nothing raised, no note');
  assert.equal(n({ d: none, value: '100' }), false, 'no data: no note');
  assert.equal(n({ typed: true }), false, 'the visitor typed: the note no longer fits');
  assert.equal(n({ value: '250' }), false, 'another amount in the field ("Send 250 instead"): no note');
  assert.equal(n({ d: capped, value: '1000' }), false, 'capped below the need: no self-contradicting note');
  assert.equal(n({ d: { ...capped, need7: 6_000_000_000n }, value: '1000' }), true, 'capped but still above the need: the note is true');
  for (const d of [null, undefined, { ...up, amount7: 1_300_000_000 }, { ...up, need7: '1' }]) assert.equal(n({ d }), false);
});

test('app.js: typing marks the amount as the visitor\'s; the cost default goes through amountFieldDefault, waits for an untouched field, and falls back to its own default', () => {
  const wire = fn(APP, 'wire');
  assert.match(wire, /\$\('rehearsal-amount'\)\.addEventListener\('input', \(\) => \{\s*state\.amount\.typed = true;[^\n]*\n\s*hideAmountDefault\(\);/);
  const follow = fn(APP, 'followCosts');
  assert.match(follow, /rehearsalDefaultFromNetwork\(\{ pinned: PINNED, config: state\.config, fetchImpl: [^}]*landings: state\.amount\.landings \}\)/);
  assert.match(follow, /finally \{\s*state\.amount\.settled = true;/);
  const apply = fn(APP, 'applyCostDefault');
  assert.match(apply, /const focused = !atSend && document\.activeElement === input;/);
  assert.match(apply, /amountFieldDefault\(\{ value: input\.value, shown: state\.amount\.shown, typed: state\.amount\.typed, asked: state\.amount\.asked, focused, suggested: d\.amount \}\)/);
  assert.doesNotMatch(apply.replace(/if \(next !== null\) \{\s*input\.value = next;/, ''), /input\.value\s*=[^=]/, 'the field is set only with what amountFieldDefault returned');
  assert.match(apply, /if \(!raisedDefaultNote\(\{ d, value: input\.value, typed: state\.amount\.typed, base7: [^}]*\}\)\) return hideAmountDefault\(\);/);
  const send = fn(APP, 'sendRehearsal');
  // the wait only while the answer is not in, saying what it waits for; then the untouched field takes the default
  assert.match(send, /if \(state\.amount\.pending && !state\.amount\.settled && !state\.amount\.typed && !state\.amount\.asked\) \{\s*setStatus\(\{ key: 'rehearsal\.checkingCosts' \}\);\s*await Promise\.race\(\[state\.amount\.pending, sleep\(DEFAULT_WAIT_MS\)\]\);\s*setStatus\(\{ key: 'rehearsal\.asking' \}\);\s*\}/);
  assert.match(send, /if \(!state\.amount\.typed && !state\.amount\.asked\) applyCostDefault\(\{ atSend: true \}\);\s*state\.amount\.asked = true;/);
  assert.match(send, /normalizeAmount\(input\.value, i18n\.locale\) \|\| state\.amount\.fallback/);
  const wait = Number(APP.match(/const DEFAULT_WAIT_MS = (\d+);/)?.[1]);
  assert.ok(wait > 0 && wait <= 3000, `a quick first click waits at most 3 s for Horizon, not ${wait} ms`);
  assert.match(APP, /amount: \{ typed: false, asked: false, shown: REHEARSAL_DEFAULT_AMOUNT, fallback: REHEARSAL_DEFAULT_AMOUNT, landings: null, cost: null, pending: null, settled: false \}/);
  // a default that came while the cursor was in the field goes in when the cursor leaves it (not on a window switch)
  assert.match(wire, /\$\('rehearsal-amount'\)\.addEventListener\('blur', \(\) => \{\s*if \(document\.hasFocus\(\)\) applyCostDefault\(\);\s*\}\);/);
  // the note is hidden only together with emptying it: a hidden element named in aria-describedby is still read
  assert.match(fn(APP, 'hideAmountDefault'), /\$\('amount-default'\)\.hidden = true;\s*paint\(\$\('amount-default'\), null\);/);
  assert.deepEqual(APP.match(/\$\('amount-default'\)\.hidden = true/g), ["$('amount-default').hidden = true"], 'only hideAmountDefault hides it');
  assert.deepEqual(APP.match(/\$\('amount-default'\)\.hidden = (?!true)/g), ["$('amount-default').hidden = "], 'shown only in applyCostDefault, right after its text is painted');
  const start = fn(APP, 'start');
  // the Horizon read starts with the page (it needs only the pin), before the config is asked for
  assert.match(start, /state\.amount\.landings = readRehearsalLandings\(\{ pinned: PINNED, fetchImpl: [^}]*\}\);\s*state\.amount\.landings\.catch\(\(\) => \{\}\);[^\n]*\n\s*state\.config = await loadConfig\(\);/);
  // only for a relayer whose config names the pinned deployment and is current
  assert.match(start, /if \(!state\.untrusted && !state\.stale\) state\.amount\.pending = followCosts\(\)\.catch\(\(\) => \{\}\);/);
  // the field's HTML default is the SDK's
  const field = HTML.match(/<input id="rehearsal-amount"[^>]*>/)[0];
  assert.equal(field.match(/\svalue="([^"]*)"/)[1], REHEARSAL_DEFAULT_AMOUNT);
  assert.match(field, /aria-describedby="amount-error amount-range amount-default"/);
  assert.match(HTML, /<p id="amount-default" class="hint" hidden><\/p>/);
});

test('set-publish-urls: fills the links, drops the pending text, shows the linked variants, and refuses odd addresses', () => {
  assert.ok(unpublished(HTML), 'the page in the repository waits for its publish-time links');
  for (const m of HTML.matchAll(/<a\b[^>]*href="REPO_URL[^>]*>/g)) assert.match(m[0], /\shidden[\s>]/, 'no visible link to a placeholder');
  const out = publish(HTML, { repo: 'https://github.com/tedinroc/grubstake/', live: 'https://grubstake-demo.pages.dev' });
  assert.equal(unpublished(out), false);
  assert.match(out, /git clone https:\/\/github\.com\/tedinroc\/grubstake\ncd grubstake\n/);
  assert.match(out, /href="https:\/\/github\.com\/tedinroc\/grubstake\/blob\/main\/docs\/market\/README\.md"/);
  assert.match(out, /<meta property="og:url" content="https:\/\/grubstake-demo\.pages\.dev\/">/);
  assert.doesNotMatch(out, /data-publish="ready"[^>]*\shidden[\s>]/);
  assert.doesNotMatch(out, /run\.pending|why\.sourcePending/);
  assert.equal((out.match(/<div\b/g) ?? []).length, (out.match(/<\/div>/g) ?? []).length, 'the markup stays balanced');
  assert.equal(repoName('https://github.com/tedinroc/cctp-landing.git'), 'cctp-landing');
  assert.throws(() => cleanUrl('http://example.com', '--repo'));
  assert.throws(() => cleanUrl('https://example.com/?a=1', '--repo'));
});

test('index.html: step 4 says what each mode does before it is pressed; the terms are words in the sentences that open their meaning', () => {
  // the last of the five boxes is the only one that differs: a mock forwarder in the rehearsal, Circle's own otherwise
  const step4 = HTML.slice(HTML.indexOf('id="step-4"'), HTML.indexOf('</article>', HTML.indexOf('id="step-4"')));
  assert.match(step4, /<span data-i18n="did\.mock" class="mode-only" data-only="rehearsal">[^<]+<\/span><span data-i18n="did\.usdc" class="mode-only" data-only="circle" hidden>[^<]+<\/span>/);
  assert.match(EN['did.mock'], /test token/i); // the mock forwarder is named in the label above it (web-i18n.test.mjs)
  const step3 = HTML.slice(HTML.indexOf('id="step-3"'), HTML.indexOf('id="step-4"'));
  assert.match(step3, /class="mode-only" data-only="circle" hidden>[^<]*<?/);
  // no row of chips: every term is a button inside its sentence, and each has its popover with the glossary's own words
  assert.doesNotMatch(HTML, /data-terms|class="chip/);
  const words = [...HTML.matchAll(/<button type="button" class="word"[^>]*popovertarget="([^"]+)"[^>]*><span data-i18n="(word\.[A-Za-z0-9]+)">([^<]+)<\/span><\/button>/g)];
  assert.ok(words.length >= 6, `${words.length} words`);
  assert.equal(words.length, [...HTML.matchAll(/class="word"/g)].length, 'every word button has a target and a text');
  assert.deepEqual([...new Set(words.map((m) => m[1]))].sort(), [...HTML.matchAll(/<div id="(tip-[^"]+)" class="tip" popover>/g)].map((m) => m[1]).sort(), 'no popover without a word that opens it');
  for (const [, target] of words) {
    const tip = HTML.match(new RegExp(`<div id="${target}" class="tip" popover><p data-i18n="(gl\\.[A-Za-z0-9]+)"[^>]*>[^<]+</p><p data-i18n="(gl\\.[A-Za-z0-9]+\\.def)"`));
    assert.ok(tip, `${target} is a popover`);
    assert.equal(tip[2], `${tip[1]}.def`);
    assert.equal([...HTML.matchAll(new RegExp(`data-i18n="${tip[2].replaceAll('.', '\\.')}"`, 'g'))].length, 2, `${tip[2]}: the glossary says the same`);
  }
});

test('app.js: step 2\'s errors go next to the button pressed or under the amount, never before a node outside the card', () => {
  const show = fn(APP, 'showAlert');
  assert.doesNotMatch(show, /insertBefore\(/, 'no insertBefore against a node that may sit inside another element');
  const place = fn(APP, 'placeAlert');
  assert.match(place, /\.step-actions/);
  assert.match(place, /\.sub-steps/);
  assert.match(fn(APP, 'showError'), /isAmountError\(e\)/);
  assert.match(fn(APP, 'sendRehearsal'), /normalizeAmount\(input\.value, i18n\.locale\)/);
});

test('ui-state configRetry: a failed /api/config is asked again after its Retry-After (at least the backoff 1, 2, 4… 30 s, at most 15 minutes) when the relayer or the edge said to wait, is starting or restarting, or could not be reached; never for anything else', () => {
  assert.equal(configRetry({ status: 429, code: 'RateLimited', limit: 'inProgress', retryAfterSec: 5 }, 0), 5);
  assert.equal(configRetry({ status: 429, code: 'RateLimited', limit: 'edge', retryAfterSec: 60 }, 0), 60);
  assert.equal(configRetry({ status: 503, code: 'Starting', retryAfterSec: 30 }, 0), 30);
  assert.equal(configRetry({ status: 503, code: 'Busy', retryAfterSec: 2 }, 0), 2);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 40].map((n) => configRetry({ status: 502, code: 'RelayerUnavailable' }, n)), [1, 2, 4, 8, 16, 30, 30, 30]);
  assert.equal(configRetry({ status: 504 }, 1), 2);
  assert.equal(configRetry({ code: 'Offline' }, 2), 4);
  assert.equal(configRetry({ status: 429, retryAfterSec: 5 }, 4), 16, 'the backoff when it is longer than the Retry-After');
  assert.equal(configRetry({ status: 429, retryAfterSec: 3313 }, 0), CONFIG_RETRY_MAX_SEC);
  for (const e of [{ status: 404, code: 'NotFound' }, { status: 500, code: 'Internal' }, { status: 400 }, {}, null]) assert.equal(configRetry(e, 0), null, JSON.stringify(e));
});

test('app.js: the footer says the relayer does not match only after it answered and the comparison failed; a failed /api/config says it is not checked yet and is asked again', () => {
  const uses = [...APP.matchAll(/'dep\.untrusted'/g)];
  assert.equal(uses.length, 1, 'one place draws dep.untrusted');
  assert.match(fn(APP, 'drawDeployment'), /if \(state\.untrusted\) \{\s*paint\(\$\('footer'\), \{ key: 'dep\.untrusted' \}\);/);
  const load = fn(APP, 'loadConfig');
  assert.match(load, /paint\(\$\('footer'\), \{ key: 'dep\.unchecked' \}\)/);
  assert.match(load, /configRetry\(e, attempt\)/);
  assert.match(load, /await sleep\(wait \* 1000\)/);
  assert.match(fn(APP, 'start'), /state\.config = await loadConfig\(\);\s*if \(!state\.config\) return;/);
  for (const k of ['dep.unchecked', 'app.relayerRetry']) assert.ok(EN[k], k);
});

test('index.html: one button in the hero; the limits are optional and below the button; long reference parts are folded', () => {
  const start = HTML.indexOf('<section class="hero');
  assert.ok(start > 0, 'the hero');
  const hero = HTML.slice(start, HTML.indexOf('</section>', start));
  assert.deepEqual([...hero.matchAll(/<(?:a|button)\b[^>]*class="btn [^>]*>/g)].length, 1);
  assert.match(hero, /<a\b(?=[^>]*\sid="hero-try")(?=[^>]*\shref="#try")[^>]*>/);
  assert.match(HTML, /REPO_URL\/blob\/main\/packages\/sdk\/README\.md"[^>]*data-publish="ready" hidden/);
  for (const mode of ['rehearsal', 'circle']) {
    const at = HTML.indexOf(`id="${mode}-limits"`);
    assert.ok(at > HTML.indexOf('class="land-row"'), `${mode}: below the button`);
    assert.doesNotMatch(HTML.slice(HTML.lastIndexOf('<details', at), HTML.indexOf('>', at)), / open/);
    for (const id of ['min-net', 'max-fee']) assert.ok(HTML.includes(`id="${mode}-${id}"`), `${mode}-${id}`);
  }
  assert.doesNotMatch(HTML, /max-percent/);
  assert.match(HTML, /<details class="fold" data-fold="deployment">/, 'the live settings start folded');
  // so does the glossary: every term a sentence needs opens in place, and a link into it opens the fold (chrome.mjs unfold)
  assert.match(HTML, /<details class="fold" data-fold="glossary">/);
  for (const id of ['glossary', 'deployment']) assert.match(HTML, new RegExp(`<(?:section|div|details)[^>]* id="${id}"|id="${id}"`));
  // links the page itself makes to a part of it: each has its target
  for (const m of HTML.matchAll(/href="#([^"]+)"/g)) assert.ok(HTML.includes(`id="${m[1]}"`), `#${m[1]}`);
});

test('index.html: the example slip says what of its fee bought XLM and what it cost, in the evidence\'s own numbers', () => {
  const { quote, steps } = JSON.parse(readFileSync(join(ROOT, 'docs/evidence/circle-testnet-flat/evidence.json'), 'utf8'));
  const amount = (v7) => (Number(v7) / 1e7).toFixed(7);
  const [paid, bought, cost] = [quote.fee7, quote.advanceValue7, BigInt(quote.networkFee7) + BigInt(quote.service7)];
  assert.equal(BigInt(bought) + cost, BigInt(paid));
  const at = HTML.indexOf(steps.ok.hash);
  const split = HTML.indexOf('data-i18n="rec.split"');
  assert.ok(at > 0 && split > at && split - at < 1500, 'said under the transaction it is about');
  for (const v of [paid, bought, cost]) assert.ok(EN['rec.split'].includes(amount(v)), amount(v));
});

test('index.html: the code sample imports what the SDK really exports, and leads to its README', async () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'packages/sdk/package.json'), 'utf8'));
  const imports = [...WALLET_CALL.matchAll(/^import \{ ([^}]+) \} from '([^']+)';$/gm)];
  assert.equal(imports.length, 3);
  for (const [, names, from] of imports) {
    assert.ok(from === pkg.name || from.startsWith(`${pkg.name}/`), from);
    const entry = pkg.exports[from === pkg.name ? '.' : `.${from.slice(pkg.name.length)}`];
    assert.ok(entry, `${from} is exported`);
    const module = await import(new URL(entry.default ?? entry, new URL('../../packages/sdk/package.json', import.meta.url)));
    for (const name of names.split(',').map((x) => x.trim())) assert.ok(name in module, `${from} has ${name}`);
  }
  // and every option it passes is one that receiveWithWallet reads
  const source = readFileSync(join(ROOT, 'packages/sdk/src/deposit-wallet.mjs'), 'utf8');
  for (const option of ['pinned', 'recipient', 'wallet', 'messageHex', 'attestationHex', 'api', 'checkProvider', 'review']) {
    assert.match(WALLET_CALL, new RegExp(`\\b${option}\\b`));
    assert.match(source.slice(source.indexOf('function receiveWithWallet')).slice(0, 600), new RegExp(`\\b${option}\\b`), option);
  }
});

test('/third-party-licenses.txt: linked from the page, and it names the versions of the two libraries that are served', () => {
  assert.match(HTML, /<a [^>]*href="\/third-party-licenses\.txt"/);
  const notice = readFileSync(join(WEB, 'third-party-licenses.txt'), 'utf8');
  for (const name of ['@stellar/stellar-sdk', '@stellar/varial-sdk']) {
    const { version, license } = JSON.parse(readFileSync(join(ROOT, 'node_modules', name, 'package.json'), 'utf8'));
    assert.equal(license, 'Apache-2.0');
    assert.ok(notice.includes(`${name} ${version}`), `${name} ${version}: run the notice again for a new version`);
  }
  // the licence itself, whole, as the library ships it
  const words = (s) => s.replace(/\s+/g, ' ').trim();
  assert.ok(words(notice).includes(words(readFileSync(join(ROOT, 'node_modules/@stellar/stellar-sdk/LICENSE'), 'utf8'))));
  assert.doesNotMatch(notice, /[\w.+-]+@[\w-]+\.\w{2,}/, 'no e-mail address');
});

test('index.html and app.js: the tries come after the button of step 3, never as the main button, and app.js loads them only when there is something to try', () => {
  const step3 = HTML.slice(HTML.indexOf('id="step-3"'), HTML.indexOf('id="step-4"'));
  const at = step3.indexOf('<section id="trial"');
  assert.ok(at > step3.indexOf('id="land"') && at > step3.indexOf('id="circle-land"'), 'below both main buttons');
  const trial = step3.slice(at, step3.indexOf('</section>', at));
  assert.match(trial, /^<section id="trial" class="trial" aria-labelledby="trial-title" hidden>/, 'hidden until a deposit is ready');
  assert.doesNotMatch(trial, /btn-primary/);
  assert.match(trial, /<label data-i18n="trial\.field" for="trial-fee"/);
  assert.match(trial, /id="trial-live"[^>]*aria-live="polite"/);
  assert.match(trial, /<button id="trial-back" class="btn btn-ghost" type="button" hidden><\/button>/, 'the way back up, once there is something tried');
  // said before anything is tried, in every language: simulated, on testnet, nothing written
  assert.match(trial, /data-i18n="trial\.lede"/);
  assert.match(EN['trial.lede'], /simulates[^.]*public testnet\. Nothing is written to the ledger/);
  assert.doesNotMatch(APP, /^import[^;]*trial\.mjs/m);
  // the tab's own key only, and never while a deposit is on its way
  assert.match(fn(APP, 'drawTrial'), /!state\.busy && !state\.landed && !state\.wallet && !state\.untrusted/);
  // what the page says follows from an answer: without one it is "Not checked"
  assert.match(fn(APP, 'askTrial'), /catch \(e\) \{\s*return \{ outcome: 'unknown'/);
  for (const name of ['drawTrial', 'askAlone', 'askTrial', 'signForTrial', 'beRelayer']) assert.doesNotMatch(fn(APP, name), /LAND_PATHS\.submit|landMessage/, `${name} submits nothing`);
});

// ---------------------------------------------------------------- a Circle transfer from the demo's own wallet (practice)

test('ui-state practiceWait: every 2 s for a minute, then every 5 s, never sooner than a Retry-After, and no more after 10 minutes', () => {
  let looks = 0;
  let inFirst = 0;
  let at = 0;
  for (let wait = practiceWait(0); wait !== null; wait = practiceWait(at)) {
    assert.equal(wait, at < 60 ? 2 : 5, `after ${at} s`);
    at += wait;
    looks++;
    if (at <= 60) inFirst++;
  }
  assert.deepEqual([inFirst, looks, at], [30, 30 + 108, 600]);
  assert.equal(practiceWait(10, 7.2), 8);
  assert.equal(practiceWait(10, 1), 2);
  for (const junk of [undefined, null, NaN, 'x', -5]) assert.equal(practiceWait(10, junk), 2);
  assert.equal(practiceWait(300, 120), 120);
  assert.equal(practiceWait(300, 301), null, 'a wait past the end of the round ends it');
  assert.equal(practiceWait(600), null);
  assert.equal(practiceWait(NaN), null, 'never a tight loop');
});

test('ui-state practiceRetry: asked again by itself only while the answer may have been lost, a few times, further and further apart', () => {
  const waits = (e) => Array.from({ length: 7 }, (_, i) => practiceRetry(e, i));
  assert.deepEqual(waits({ code: 'Offline' }), [2, 4, 8, 15, 30, null, null]);
  for (const e of [{ code: 'RelayerUnavailable', status: 502 }, { code: 'Starting', status: 503 }, { status: 502 }, { status: 504 }, { status: 520 }]) assert.equal(practiceRetry(e), 2, JSON.stringify(e));
  assert.equal(practiceRetry({ code: 'Starting', status: 503, retryAfterSec: 10 }), 10);
  assert.equal(practiceRetry({ code: 'Starting', status: 503, retryAfterSec: 900 }), 60, 'bounded');
  // an answer: the visitor decides. Each of these says that nothing was burned
  for (const [code, status] of [['PracticeEmpty', 503], ['PracticeOff', 503], ['Busy', 503], ['RateLimited', 429], ['Upstream', 502], ['NotNeeded', 409], ['InvalidStrkey', 400], ['BadRequest', 400], ['Internal', 500], ['PracticeAnswer', undefined]]) {
    assert.equal(practiceRetry({ code, status, retryAfterSec: 5 }), null, code);
  }
  assert.equal(practiceRetry({ status: 404 }), null);
  assert.equal(practiceRetry(new TypeError('a bug of the page')), null);
});

test('ui-state: the card\'s lines, and what it offers', () => {
  assert.deepEqual(practiceLines('asking'), ['active', 'todo', 'todo']);
  assert.deepEqual(practiceLines('burning'), ['active', 'todo', 'todo']);
  assert.deepEqual(practiceLines('attesting'), ['done', 'active', 'todo']);
  assert.deepEqual(practiceLines('complete'), ['done', 'done', 'done']);
  assert.deepEqual(practiceLines('failed'), ['failed', 'todo', 'todo']);
  assert.deepEqual(practiceLines('attesting', true), ['done', 'stopped', 'todo'], 'a page that stopped looking shows nothing in motion');
  assert.deepEqual(practiceLines('something new'), ['todo', 'todo', 'todo']);
  const lines = practiceLines('complete');
  lines[0] = 'x';
  assert.equal(practiceLines('complete')[0], 'done');
  for (const s of ['todo', 'active', 'done', 'stopped', 'failed']) assert.ok(EN[`phase.state.${s}`], s);
  const on = { available: true, reason: null };
  assert.equal(practiceOffer(on, undefined), 'send');
  assert.equal(practiceOffer(on, true), 'send', 'an account without the USDC trustline: after a rehearsal, say');
  assert.equal(practiceOffer(on, false), 'notNeeded');
  for (const reason of ['empty', 'limit', 'busy', 'unread']) {
    assert.equal(practiceOffer({ available: false, reason }), reason);
    assert.ok(EN[`practice.${reason}`], reason);
  }
  assert.equal(practiceOffer({ available: false, reason: 'low' }), 'low', 'said with err.RelayerLow');
  assert.equal(practiceOffer({ available: false, reason: 'new' }), 'unread');
  assert.equal(practiceOffer({ available: 'yes' }), 'unread', 'only true is yes');
  assert.equal(burnUrl(`0x${'a'.repeat(64)}`), `https://sepolia.basescan.org/tx/0x${'a'.repeat(64)}`);
  assert.equal(CIRCLE_BURN.explorer, BASE_SEPOLIA_EXPLORER, 'the explorer the relayer names');
  for (const bad of ['', '0x12', `0x${'a'.repeat(63)}"`, null, undefined, 'javascript:alert(1)']) assert.equal(burnUrl(bad), null);
});

test('index.html: on the Circle tab the card comes first, then the manual steps in a fold that is open until the page knows better', () => {
  const at = (s) => {
    const i = HTML.indexOf(s);
    assert.ok(i > 0, s);
    return i;
  };
  const order = ['id="practice"', 'id="manual-steps"', 'id="keep-open"', 'class="sub-steps"', 'id="burn-hash"', 'id="circle-message"', 'id="circle-attestation"', 'id="message-box"'].map(at);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.match(HTML, /<section id="practice"[^>]* aria-labelledby="practice-title" hidden>/, 'no card before the relayer said it has a wallet');
  assert.match(HTML, /<details id="manual-steps" class="fold manual" open>\s*<summary[^>]* hidden>Use your own test USDC<\/summary>/);
  const card = HTML.slice(at('id="practice"'), at('id="manual-steps"'));
  assert.equal([...card.matchAll(/<li class="phase" data-line="\d" data-state="todo">/g)].length, 3);
  assert.deepEqual([...card.matchAll(/class="phase-name">([^<]+)</g)].map((m) => m[1]), ['1 USDC burn on Base Sepolia', 'Circle’s signature', 'Ready to receive']);
  assert.match(card, /id="practice-live" class="vh" aria-live="polite"/);
  assert.match(card, /<button[^>]*id="practice-send"[^>]*>Send me 1 test USDC<\/button>/);
  assert.match(card, /id="practice-alert"[^>]*role="alert"/);
  // a real transfer: nothing on the card calls it a rehearsal, in any language
  for (const [k, v] of Object.entries(EN)) if (k.startsWith('practice.')) assert.doesNotMatch(v, /rehears|practice/i, k);
});

test('app.js: one click asks for one burn: only a lost answer is asked for again, for the same address, and a known burn is only looked at', () => {
  assert.equal(APP.match(/pi\('\/api\/practice',/g).length, 1, 'one place asks for a burn');
  const ask = fn(APP, 'askForBurn');
  assert.match(ask, /askApi\('\/api\/practice', \{ recipient: run\.address \}\)/);
  assert.match(ask, /practiceRetry\(e, attempt\)/);
  assert.equal(APP.match(/askForBurn\(run\)/g).length, 2, 'its definition and one caller');
  assert.match(fn(APP, 'runPractice'), /if \(!burnTx\) \{[\s\S]*?askForBurn\(run\)/);
  assert.doesNotMatch(fn(APP, 'watchBurn'), /recipient|sendPractice|askForBurn/);
  assert.doesNotMatch(fn(APP, 'resumePractice'), /sendPractice|askForBurn/);
  // the button and the panel's "Try again": nothing else starts one
  assert.equal(APP.match(/\bsendPractice\b/g).length, 3);
  assert.match(fn(APP, 'wire'), /\$\('practice-send'\)\.addEventListener\('click', sendPractice\)/);
});

test('app.js: Circle\'s answer is checked like a pasted one before the fields are filled; nothing is signed or landed without the visitor', () => {
  const ready = fn(APP, 'practiceReady');
  assert.match(ready, /circleMessageFor\(\{ messageHex: message, attestationHex: attestation, recipient: run\.address, pinned: PINNED \}\)/);
  const [checked, filled] = [ready.indexOf('circleMessageFor('), ready.indexOf('fillFields(run,')];
  assert.ok(checked > 0 && filled > checked, 'the check comes first');
  assert.doesNotMatch(APP.slice(APP.indexOf('(practice)\n'), APP.indexOf('// ---------------------------------------------------------------- Circle helpers')), /landCircle|landMessage|startWithLimits/);
});

test('app.js: a new key or a reload while such a burn is under way asks first; the page keeps only its hash, next to the key', () => {
  const ask = fn(APP, 'askNewKey');
  assert.match(ask, /practiceUnderWay\(\)/);
  assert.match(ask, /const own = loadKey\(\)\.publicKey\(\);\s*const burned = lost && !!savedBurn\(own\);/);
  assert.match(ask, /showModal\(\)/);
  const draw = fn(APP, 'drawPractice');
  assert.match(draw, /const keyNeeded = practiceUnderWay\(\) \|\| [^\n]*savedBurn\(loadKey\(\)\.publicKey\(\)\)/, 'also while a wallet is connected');
  assert.match(draw, /keyNeeded \? 'addEventListener' : 'removeEventListener'\]\('beforeunload', askBeforeLeaving\)/);
  assert.match(fn(APP, 'saveBurn'), /tabStore\.setItem\(burnStore\(address\), burnTx\)/);
  assert.doesNotMatch(APP, /localStorage\.setItem\(burnStore/);
  assert.match(fn(APP, 'savedBurn'), /isTxHash\(v\) \? v : null/);
});
