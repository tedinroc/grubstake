#!/usr/bin/env node
// npm run test:ui: the page in a real headless browser, in every language and at phone, tablet and desktop
// widths. Opt-in (not part of npm test): it needs a running page and a browser.
//
//   npm run demo                      # in another terminal: the relayer and the page on 127.0.0.1:8787
//   npm run test:ui                   # or UI_URL=http://127.0.0.1:8811/ npm run test:ui
//
// Browser: playwright-core (npm i --no-save playwright-core, or PLAYWRIGHT_CORE=/path/to/playwright-core)
// driving CHROME_PATH, or Google Chrome where it usually is. UI_LAND=1 also lands one rehearsal transfer
// on Stellar testnet through the page (it sends testnet transactions; nothing else is sent anywhere).
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const URL_ = process.env.UI_URL ?? 'http://127.0.0.1:8787/';
const LOCALES = ['en', 'zh-TW', 'zh-CN', 'es', 'pt-BR'];
const WIDTHS = [[320, 700], [768, 1024], [1440, 900]];
const PHONES = [[320, 700], [360, 780]];
// an optional pause between page loads (UI_PACE_MS): the page's own files take tokens from a larger allowance
// than the API's (600 at once, then 10 a second, against 120 and 2), so quick reloads need none
const PACE_MS = Number(process.env.UI_PACE_MS ?? 0);

function loadPlaywright() {
  for (const id of [process.env.PLAYWRIGHT_CORE, 'playwright-core', 'playwright'].filter(Boolean)) {
    try {
      return require(id);
    } catch {
      /* next */
    }
  }
  return null;
}
function chromePath() {
  const known = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return known.find((p) => p && existsSync(p));
}

const pw = loadPlaywright();
if (!pw) {
  console.log('test:ui skipped: playwright-core is not installed (npm i --no-save playwright-core, or set PLAYWRIGHT_CORE).');
  process.exit(0);
}
try {
  const r = await fetch(new URL('/api/config', URL_), { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
} catch (e) {
  console.error(`test:ui: no page at ${URL_} (${e.message}). Start one with npm run demo, or set UI_URL.`);
  process.exit(1);
}

const results = [];
const check = async (name, fn) => {
  try {
    await fn();
    results.push(['ok', name]);
    console.log(`ok - ${name}`);
  } catch (e) {
    results.push(['not ok', name]);
    console.log(`not ok - ${name}\n  ${String(e.message).split('\n').join('\n  ')}`);
  }
};

const executablePath = chromePath();
const browser = await pw.chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
try {
  // one context for every language: the relayer closes an address's connections when too many new ones
  // open at once, and a browser reuses its kept-alive connections only within a context. locale: the page
  // follows the browser's language, and Chrome on macOS takes the system's whatever LANG says
  const ctx0 = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', locale: 'en-US' });
  const page0 = await ctx0.newPage();
  const errors = [];
  page0.on('pageerror', (e) => errors.push(e.message));
  page0.on('console', (m) => {
    // "Failed to load resource" is the browser's line for any 4xx or 5xx answer: the responses are checked below
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  // every load of the page's own files must succeed; the API may answer the 4xx refusals the page is shown here
  // (a refused amount, a request this test aborts), never 429 (a limit tripped by loading the page) and never a 5xx
  // or a dropped connection
  const failedLoads = [];
  // requests this test aborts itself (page.route ... route.abort): their failure is the point, not a fault
  const ownAborts = new WeakSet();
  const origin = new URL(URL_).origin;
  page0.on('response', (r) => {
    const u = new URL(r.url());
    if (u.origin !== origin) return;
    const api = u.pathname.startsWith('/api/');
    if ((!api && r.status() >= 400) || (api && (r.status() === 429 || r.status() >= 500))) failedLoads.push(`${r.status()} ${u.pathname.replace(/G[A-Z2-7]{55}/, 'G…')}`);
  });
  page0.on('requestfailed', (r) => {
    const u = new URL(r.url());
    const why = r.failure()?.errorText ?? '?';
    if (u.origin === origin && !/ERR_ABORTED/.test(why) && !ownAborts.has(r)) failedLoads.push(`${why} ${u.pathname}`);
  });
  for (const locale of LOCALES) {
    const page = page0;
    errors.length = 0;
    failedLoads.length = 0;
    try {
      await page.goto(new URL(`/?lang=${locale}`, URL_).href, { waitUntil: 'networkidle' });
      await page.waitForFunction(() => !document.documentElement.hasAttribute('data-i18n-pending') && /\S/.test(document.getElementById('badge')?.textContent ?? ''), null, { timeout: 30000 });
      await check(`${locale}: html lang, no raw keys or placeholders, no script errors`, async () => {
        const r = await page.evaluate(() => ({ lang: document.documentElement.lang, text: document.body.innerText }));
        assert.equal(r.lang, locale);
        assert.doesNotMatch(r.text, /\{[a-zA-Z.]+\}/, 'a placeholder is showing');
        assert.doesNotMatch(r.text, /\b(?:hero|step[1-4]?|try|how|ev|gl|err|tl|dep|circle|result|receipt|checks)\.[a-zA-Z0-9.]+[a-z]\b(?!\.)/, 'a catalog key is showing');
        assert.deepEqual(errors, []);
        assert.deepEqual(failedLoads, [], 'a page file failed to load, or the API answered 429 or 5xx or dropped the connection');
      });
      await check(`${locale}: no sideways scrolling at 320, 768 and 1440 px`, async () => {
        for (const [w, h] of WIDTHS) {
          await page.setViewportSize({ width: w, height: h });
          await page.waitForTimeout(150);
          const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
          assert.ok(over <= 1, `${w} px: ${over} px too wide`);
        }
        await page.setViewportSize({ width: 1440, height: 900 });
      });
    } finally {
      await page.waitForTimeout(PACE_MS);
    }
  }

  const ctx = ctx0;
  const page = page0;
  try {
    await page.setViewportSize({ width: 1024, height: 800 });
    let requests = 0;
    const count = () => requests++;
    page.on('request', count);
    await page.goto(URL_, { waitUntil: 'networkidle' });
    page.off('request', count);
    console.log(`# one page load: ${requests} requests`);
    await page.waitForFunction(() => /\S/.test(document.getElementById('badge')?.textContent ?? ''), null, { timeout: 30000 });
    await check('the language menu switches without a reload and is remembered', async () => {
      assert.equal(await page.evaluate(() => document.documentElement.lang), 'en', 'a page with no ?lang= and nothing stored follows the browser (en-US)');
      const before = await page.evaluate(() => document.getElementById('hero-title').textContent);
      await page.selectOption('#lang-select', 'zh-TW');
      await page.waitForFunction(() => document.documentElement.lang === 'zh-TW');
      const after = await page.evaluate(() => ({ title: document.getElementById('hero-title').textContent, stored: localStorage.getItem('grubstake.lang'), badge: document.getElementById('badge').textContent }));
      assert.notEqual(after.title, before);
      assert.equal(after.stored, 'zh-TW');
      assert.doesNotMatch(after.badge, /[A-Za-z]{3,} [A-Za-z]{3,}/, 'the account badge was redrawn');
      await page.selectOption('#lang-select', 'en');
      await page.waitForFunction(() => document.documentElement.lang === 'en');
    });
    await check('the theme button cycles system, light and dark', async () => {
      const seen = [];
      for (let i = 0; i < 3; i++) {
        await page.click('#theme-toggle');
        seen.push(await page.evaluate(() => document.documentElement.dataset.theme ?? 'system'));
      }
      assert.deepEqual(new Set(seen).size, 3, seen.join(','));
    });
    await check('keyboard: the first Tab reaches the skip link, and every visible control has a name', async () => {
      await page.waitForTimeout(PACE_MS);
      await page.reload({ waitUntil: 'networkidle' });
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement?.className), 'skip-link');
      const named = await page.evaluate(() => [...document.querySelectorAll('button, a[href], select, input, textarea')].filter((e) => e.offsetParent && !(e.textContent.trim() || e.getAttribute('aria-label') || e.getAttribute('title') || e.labels?.length)).map((e) => e.outerHTML.slice(0, 80)));
      assert.deepEqual(named, [], 'every visible control has a name');
    });
    await check('the hero button brings the visitor to the first thing to press; no other button competes with it', async () => {
      await page.click('#tab-circle');
      await page.click('#hero-try');
      await page.waitForTimeout(300);
      const r = await page.evaluate(() => {
        const b = document.getElementById('send-rehearsal').getBoundingClientRect();
        return { focus: document.activeElement?.id, seen: b.top >= 0 && b.bottom <= innerHeight, circle: document.getElementById('circle-land').offsetParent !== null, buttons: document.querySelectorAll('#top .btn').length };
      });
      assert.deepEqual(r, { focus: 'send-rehearsal', seen: true, circle: false, buttons: 2 });
    });
    await check('what is folded away opens for a link to it: the glossary, a term, the deployment, by click and by address', async () => {
      const open = (id) => page.evaluate((k) => [...document.querySelectorAll('details[data-fold]')].find((d) => d.dataset.fold === k).open, id);
      assert.deepEqual([await open('glossary'), await open('deployment')], [false, false]);
      await page.evaluate(() => { location.hash = '#deployment'; });
      await page.waitForTimeout(100);
      assert.deepEqual([await open('glossary'), await open('deployment')], [false, true]);
      const term = await page.evaluate(() => document.querySelector('.glossary [id^="g-"]').id);
      await page.waitForTimeout(PACE_MS);
      await page.goto(new URL('/#' + term, URL_).href, { waitUntil: 'networkidle' });
      await page.reload({ waitUntil: 'networkidle' });
      assert.equal(await open('glossary'), true);
      // the scroll follows the fold's opening: a slow machine may still be on its way there
      const inView = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return b.height > 0 && b.top < innerHeight && b.bottom > 0; };
      await page.waitForFunction(inView, term, { timeout: 5000 }).catch(() => assert.fail('the term is in view'));
      await page.goto(URL_, { waitUntil: 'networkidle' });
    });
    /** The page is no wider than a phone at 320 and 360 px, in whatever state it is in. */
    const fitsPhones = async (what) => {
      for (const [w, h] of PHONES) {
        await page.setViewportSize({ width: w, height: h });
        await page.waitForTimeout(150);
        const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        assert.ok(over <= 1, `${what}, ${w} px: ${over} px too wide`);
      }
      await page.setViewportSize({ width: 1024, height: 800 });
    };
    await check('step 2: a refused amount is said under the field; a failed request gets a panel under the button; no script error', async () => {
      errors.length = 0;
      await page.fill('#rehearsal-amount', 'abc');
      await page.click('#send-rehearsal');
      await page.waitForFunction(() => !document.getElementById('amount-error').hidden, null, { timeout: 10000 });
      const field = await page.evaluate(() => ({ invalid: document.getElementById('rehearsal-amount').getAttribute('aria-invalid'), focus: document.activeElement?.id, panel: document.getElementById('alert').hidden }));
      assert.deepEqual(field, { invalid: 'true', focus: 'rehearsal-amount', panel: true });
      await fitsPhones('the amount error');
      await page.fill('#rehearsal-amount', '5');
      assert.equal(await page.evaluate(() => document.getElementById('amount-error').hidden), true, 'typing clears the error');
      await page.route('**/api/rehearsal/message', (route) => {
        ownAborts.add(route.request());
        return route.abort('failed');
      });
      await page.click('#send-rehearsal');
      await page.waitForFunction(() => !document.getElementById('alert').hidden, null, { timeout: 10000 });
      await page.unroute('**/api/rehearsal/message');
      const panel = await page.evaluate(() => {
        const a = document.getElementById('alert');
        return { inStep2: !!a.closest('#step-2'), afterButton: !!a.previousElementSibling?.classList.contains('step-actions'), focused: !!document.activeElement?.classList.contains('alert-title') };
      });
      assert.deepEqual(panel, { inStep2: true, afterButton: true, focused: true });
      await fitsPhones('the step 2 panel');
      assert.deepEqual(errors, []);
    });
    await check('es: a decimal comma is read as the point (2,5 asks for 2.5 TESTUSD, echoed as 2.50 TESTUSD)', async () => {
      await page.waitForTimeout(PACE_MS);
      await page.selectOption('#lang-select', 'es');
      await page.waitForFunction(() => document.documentElement.lang === 'es');
      await page.fill('#rehearsal-amount', '2,5');
      await page.click('#send-rehearsal');
      await page.waitForFunction(() => !document.getElementById('message-box').hidden && !document.getElementById('land').disabled, null, { timeout: 60000 });
      const r = await page.evaluate(() => ({ value: document.getElementById('rehearsal-amount').value, echo: document.getElementById('amount-echo').textContent, error: document.getElementById('amount-error').hidden }));
      assert.equal(r.value, '2.5');
      assert.match(r.echo, /(?<![\d.])2\.50\s?TESTUSD/, 'the echo shows the canonical amount, as every other amount on the page');
      assert.equal(r.error, true);
      await page.selectOption('#lang-select', 'en');
      await page.waitForFunction(() => document.documentElement.lang === 'en');
    });
    await check('the Circle tab has its own steps (no test token in them); the rehearsal is back on return', async () => {
      await page.click('#tab-circle');
      const circle = await page.evaluate(() => ({ text: ['step-2', 'step-3'].map((id) => document.getElementById(id).innerText).join('\n'), box: document.getElementById('message-box').hidden, receipt: document.getElementById('receipt').hidden }));
      assert.doesNotMatch(circle.text, /TESTUSD|mock forwarder/i);
      assert.deepEqual([circle.box, circle.receipt], [true, true]);
      await page.click('#tab-rehearsal');
      assert.equal(await page.evaluate(() => document.getElementById('message-box').hidden), false, 'the rehearsal message is shown again');
    });
    await check('the rehearsal amount follows current costs: raised, with why, when the relayer\'s landings say costs are up; a typed amount is kept', async () => {
      // the rehearsal relayer's landings as the tab reads them from public Horizon, answered here in the browser only:
      // one landing that declared 24.49 XLM (quoted 1.25 x that), and XLM at 2 USD in the config the tab reads: it
      // needs 64.48 TESTUSD to arrive, and twice that, rounded up to a multiple of 5, is 130. (At XLM's price in
      // December 2026 the field's own 100 covers twice the most a transaction can declare, so nothing raises it.)
      const { landingRecord } = await import('../../apps/relayer/test/fakes.mjs');
      const reh = (await (await fetch(new URL('/api/config', URL_), { signal: AbortSignal.timeout(10000) })).json()).instances.rehearsal;
      const body = JSON.stringify({ _embedded: { records: [landingRecord({ relayer: reh.relayer, contract: reh.contract, maxFee: 244_915_175n, ledger: 6_400_000 })] } });
      let delayMs = 0;
      let served = 0;
      // the field's accessible description, as Chrome gives it to a screen reader (aria-describedby: a hidden element
      // named there is still read, so a hidden note must also be empty)
      const cdp = await ctx.newCDPSession(page);
      const description = async () => {
        const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
        const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#rehearsal-amount' });
        const { node } = await cdp.send('DOM.describeNode', { nodeId });
        const { nodes } = await cdp.send('Accessibility.getFullAXTree', {});
        const ax = nodes.find((n) => n.backendDOMNodeId === node.backendNodeId);
        assert.ok(ax, 'the field is in the accessibility tree');
        return ax.description?.value ?? '';
      };
      const field = () => page.evaluate(() => ({ value: document.getElementById('rehearsal-amount').value, note: document.getElementById('amount-default').hidden, text: document.getElementById('amount-default').textContent }));
      /** A reload whose Horizon answer comes `ms` late; resolves once the field can be used. */
      const reloadSlow = async (ms) => {
        delayMs = ms;
        const before = served;
        await page.waitForTimeout(PACE_MS);
        await page.reload({ waitUntil: 'domcontentloaded' });
        // the config is in (its range is drawn) and the field is enabled: the page's own start-up no longer moves focus
        await page.waitForFunction(() => /\S/.test(document.getElementById('amount-range-text').textContent) && !document.getElementById('rehearsal-amount').disabled, null, { timeout: 30000 });
        return async () => {
          for (let i = 0; i < 300 && served === before; i++) await page.waitForTimeout(100);
          assert.ok(served > before, 'the page read the landings');
          await page.waitForTimeout(500);
        };
      };
      const horizon = `https://horizon-testnet.stellar.org/accounts/${reh.relayer}/transactions**`;
      await page.route(horizon, async (route) => {
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        served++;
        return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body });
      });
      await page.route('**/api/config', async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        return route.fulfill({ response, json: { ...json, price: { ...json.price, xlmUsd: '2.0000000' } } });
      });
      try {
        await page.waitForTimeout(PACE_MS);
        await page.reload({ waitUntil: 'networkidle' });
        await page.waitForFunction(() => document.getElementById('rehearsal-amount').value === '130' && !document.getElementById('amount-default').hidden, null, { timeout: 30000 });
        assert.match(await page.evaluate(() => document.getElementById('amount-default').textContent), /^Set to 130 TESTUSD because testnet costs are up: by the relayer's recent landings, at least 64\.48 TESTUSD must arrive for a landing\.$/);
        assert.match(await description(), /Set to 130 TESTUSD because testnet costs are up/, 'the note describes the field');
        await page.selectOption('#lang-select', 'zh-TW');
        await page.waitForFunction(() => document.documentElement.lang === 'zh-TW');
        const zh = await page.evaluate(() => document.getElementById('amount-default').textContent);
        assert.match(zh, /130 TESTUSD/);
        assert.doesNotMatch(zh, /\{|[A-Za-z]{3,} [A-Za-z]{3,}/, 'the note is redrawn in the new language');
        await page.selectOption('#lang-select', 'en');
        await page.waitForFunction(() => document.documentElement.lang === 'en');
        await fitsPhones('the raised default and its note');
        // the first try asks for the raised amount
        await page.click('#send-rehearsal');
        await page.waitForFunction(() => !document.getElementById('message-box').hidden && !document.getElementById('amount-echo').hidden, null, { timeout: 60000 });
        assert.match(await page.evaluate(() => document.getElementById('amount-echo').textContent), /(?<![\d.])130\.00\s?TESTUSD/);
        // typing after the raise: the note goes, and a screen reader no longer hears it in the field's description
        delayMs = 0;
        await page.waitForTimeout(PACE_MS);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.getElementById('rehearsal-amount').value === '130' && !document.getElementById('amount-default').hidden, null, { timeout: 30000 });
        await page.fill('#rehearsal-amount', '7');
        assert.doesNotMatch(await description(), /Set to|TESTUSD because/, 'the hidden note is not read as the field\'s description');
        assert.deepEqual(await field(), { value: '7', note: true, text: '' });
        // the cursor is in the untouched field when the landings arrive: the field is not changed under it (three
        // Backspaces and 20 give 20, not what is left of 130 and 20)
        let answered = await reloadSlow(3000);
        await page.click('#rehearsal-amount'); // the cursor after the 100 (a click right of the text)
        await answered();
        assert.deepEqual(await field(), { value: '100', note: true, text: '' });
        for (let i = 0; i < 3; i++) await page.keyboard.press('Backspace');
        await page.keyboard.type('20');
        assert.deepEqual(await field(), { value: '20', note: true, text: '' });
        // ...and once the cursor leaves the field untouched, the raised default goes in, with its note
        answered = await reloadSlow(3000);
        await page.focus('#rehearsal-amount');
        await answered();
        assert.equal((await field()).value, '100', 'not while the cursor is in it');
        await page.focus('#send-rehearsal');
        await page.waitForFunction(() => document.getElementById('rehearsal-amount').value === '130' && !document.getElementById('amount-default').hidden, null, { timeout: 5000 });
        // the visitor types before the landings arrive: the typed amount stays, and no note claims otherwise
        answered = await reloadSlow(6000);
        await page.fill('#rehearsal-amount', '7');
        await answered();
        const typed = await page.evaluate(() => ({ value: document.getElementById('rehearsal-amount').value, note: document.getElementById('amount-default').hidden }));
        assert.deepEqual(typed, { value: '7', note: true });
        // a quick first click while Horizon is slow: the status says what it waits for, and it waits at most 3 s, then
        // asks for the field's amount (the too-small refusal and its one-click amount are the fallback)
        answered = await reloadSlow(9000);
        await page.waitForFunction(() => !document.getElementById('send-rehearsal').disabled, null, { timeout: 30000 });
        const asked = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/rehearsal/message', { timeout: 20000 });
        const t0 = Date.now();
        await page.click('#send-rehearsal');
        const waiting = await page.evaluate(() => document.getElementById('status').textContent);
        await asked;
        const waited = Date.now() - t0;
        assert.match(waiting, /^Checking current testnet costs for the amount…$/);
        assert.ok(waited >= 2500 && waited < 5000, `the message was asked for ${waited} ms after the click`);
        await page.waitForFunction(() => !document.getElementById('amount-echo').hidden, null, { timeout: 60000 });
        assert.match(await page.evaluate(() => document.getElementById('amount-echo').textContent), /(?<![\d.])100\.00\s?TESTUSD/);
        await answered();
        assert.deepEqual(await field(), { value: '100', note: true, text: '' }, 'an answer after the ask changes nothing');
      } finally {
        await page.unroute(horizon);
        await page.unroute('**/api/config');
      }
      // back to what the network says (today: 100), for the checks after this one
      await page.waitForTimeout(PACE_MS);
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForFunction(() => /\S/.test(document.getElementById('badge')?.textContent ?? ''), null, { timeout: 30000 });
    });
    if (process.env.UI_LAND === '1') {
      await check('a rehearsal transfer lands through the page (Stellar testnet)', async () => {
        await page.click('#send-rehearsal');
        await page.waitForFunction(() => !document.getElementById('land').disabled, null, { timeout: 60000 });
        await page.click('#land');
        await page.waitForFunction(() => {
          const d = document.getElementById('requote-dialog');
          if (d?.open) d.querySelector('.btn-primary')?.click();
          return !document.getElementById('result').hidden || !document.getElementById('alert').hidden;
        }, null, { timeout: 240000, polling: 500 });
        await page.waitForFunction(() => document.querySelectorAll('#result .result-fx li').length > 0 || /Horizon/.test(document.getElementById('result').textContent), null, { timeout: 60000 }).catch(() => {});
        const tx = await page.evaluate(() => [...document.querySelectorAll('#result a')].map((a) => a.href).find((h) => /\/tx\/[0-9a-f]{64}/.test(h)));
        assert.ok(tx, 'the result links the transaction');
        console.log(`  landed: ${tx}`);
        const head = await page.evaluate(() => document.querySelector('#result .result-title')?.textContent ?? '');
        assert.match(head, /^Done: .+TESTUSD/, 'the result leads with what arrived');
        await fitsPhones('the result');
      });
    }
    await check('no page file failed to load and no API request was refused 429 after the language checks', async () => {
      assert.deepEqual(failedLoads, []);
    });
  } finally {
    await ctx.close();
  }
} finally {
  await browser.close();
}
const failed = results.filter(([s]) => s !== 'ok').length;
console.log(`# ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
