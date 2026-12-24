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
const WIDTHS = [[320, 700], [360, 780], [768, 1024], [1440, 900]];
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
        assert.doesNotMatch(r.text, /\b(?:hero|step[1-4]?|try|how|ev|gl|err|tl|dep|circle|result|receipt|checks|trial|why|rec|run|foot)\.[a-zA-Z0-9.]+[a-z]\b(?!\.)/, 'a catalog key is showing');
        assert.deepEqual(errors, []);
        assert.deepEqual(failedLoads, [], 'a page file failed to load, or the API answered 429 or 5xx or dropped the connection');
      });
      await check(`${locale}: no sideways scrolling at 320, 360, 768 and 1440 px`, async () => {
        for (const [w, h] of WIDTHS) {
          await page.setViewportSize({ width: w, height: h });
          await page.waitForTimeout(150);
          const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
          assert.ok(over <= 1, `${w} px: ${over} px too wide`);
          // and no table that has to be scrolled inside the page to be read
          const cut = await page.evaluate(() => [...document.querySelectorAll('.table-wrap')].filter((t) => t.scrollWidth > t.clientWidth + 1).map((t) => t.getAttribute('aria-labelledby') ?? t.getAttribute('aria-label')));
          assert.deepEqual(cut, [], `${w} px: a table is cut off`);
        }
        await page.setViewportSize({ width: 1440, height: 900 });
      });
    } finally {
      await page.waitForTimeout(PACE_MS);
    }
  }

  await check('the header as it is once the links to the repository and the video are in: one tidy bar at 320, 360 and 375 px, in every language', async () => {
    // those links are hidden until the page is published (data-publish); here they are shown, whatever the page has
    for (const locale of LOCALES) {
      await page0.setViewportSize({ width: 1440, height: 900 });
      await page0.waitForTimeout(PACE_MS);
      await page0.goto(new URL(`/?lang=${locale}`, URL_).href, { waitUntil: 'networkidle' });
      await page0.evaluate(() => { for (const e of document.querySelectorAll('[data-publish]')) e.hidden = false; });
      for (const width of [320, 360, 375]) {
        await page0.setViewportSize({ width, height: 700 });
        await page0.waitForFunction((w) => innerWidth === w, width);
        await page0.waitForTimeout(100);
        const r = await page0.evaluate(() => {
          const head = document.querySelector('header');
          const items = [...head.querySelectorAll('a, select, button')].filter((e) => e.offsetParent).map((e) => ({ name: e.id || e.textContent.trim(), b: e.getBoundingClientRect() }));
          const overlaps = items.flatMap((a, i) => items.slice(i + 1).filter((c) => a.b.left < c.b.right - 1 && c.b.left < a.b.right - 1 && a.b.top < c.b.bottom - 1 && c.b.top < a.b.bottom - 1).map((c) => a.name + ' / ' + c.name));
          const line = (e) => { const range = document.createRange(); range.selectNodeContents(e); return new Set([...range.getClientRects()].map((c) => Math.round(c.top))).size; };
          return { over: document.documentElement.scrollWidth - innerWidth, height: head.getBoundingClientRect().height, overlaps, outside: items.filter((i) => i.b.right > innerWidth + 1 || i.b.left < -1).map((i) => i.name), wrapped: [...head.querySelectorAll('nav a')].filter((e) => e.offsetParent && line(e) > 1).map((e) => e.textContent.trim()) };
        });
        assert.ok(r.over <= 1 && r.height <= 112, `${locale} ${width} px: ${JSON.stringify(r)}`);
        assert.deepEqual([r.overlaps, r.outside, r.wrapped], [[], [], []], `${locale} ${width} px`);
      }
    }
    await page0.setViewportSize({ width: 1440, height: 900 });
  });
  const ctx = ctx0;
  const page = page0;
  /** To the rehearsal's tab: the page opens on Circle's when the demo's wallet can send (which it knows with the config). */
  const toRehearsal = async () => {
    await page.waitForFunction(() => /\S/.test(document.getElementById('amount-range-text').textContent), null, { timeout: 30000 });
    await page.click('#tab-rehearsal');
  };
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
    await check('one look, light, whatever colour scheme the system asks for; the fonts are the page\'s own files', async () => {
      const look = async (colorScheme) => {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        return page.evaluate(() => {
          const of = (e) => { const c = getComputedStyle(e); return [c.backgroundColor, c.color, c.colorScheme].join(' '); };
          return ['html', 'body', '.hero', '#hero-title', '#try', '#rehearsal-amount'].map((q) => of(document.querySelector(q)));
        });
      };
      const light = await look('light');
      assert.deepEqual(await look('dark'), light);
      assert.match(light[0], /only light|light only/);
      await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
      const fonts = await page.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family.replace(/"/g, ''));
      });
      for (const family of ['Barlow C', 'Plex', 'Plex Mono']) assert.ok(fonts.includes(family), `${family} is loaded (${fonts.join(', ')})`);
    });
    await check('a comb is one amount: a screen reader hears it whole, and selecting it gives the plain number', async () => {
      const r = await page.evaluate(() => {
        const amt = document.querySelector('.hero .sum .amt');
        const selection = getSelection();
        selection.selectAllChildren(amt);
        const copied = selection.toString().replace(/\s+/g, '');
        selection.removeAllRanges();
        return { copied, label: amt.getAttribute('aria-label'), role: amt.getAttribute('role') };
      });
      assert.match(r.copied, /^\d+\.\d{7}$/, 'the selected text');
      assert.equal(r.role, 'img');
      assert.ok(r.label.startsWith(r.copied), `named ${r.label}`);
    });
    await check('keyboard: the first Tab reaches the skip link, and every visible control has a name', async () => {
      await page.waitForTimeout(PACE_MS);
      await page.reload({ waitUntil: 'networkidle' });
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement?.className), 'skip-link');
      assert.equal(await page.evaluate(() => { const b = document.activeElement.getBoundingClientRect(); return b.top >= 0 && b.height > 0; }), true, 'and shows it');
      const named = await page.evaluate(() => [...document.querySelectorAll('button, a[href], select, input, textarea')].filter((e) => e.offsetParent && !(e.textContent.trim() || e.getAttribute('aria-label') || e.getAttribute('title') || e.labels?.length)).map((e) => e.outerHTML.slice(0, 80)));
      assert.deepEqual(named, [], 'every visible control has a name');
    });
    await check('the hero button brings the visitor to the button to press, in view with what comes before it; no other button competes with it', async () => {
      for (const [width, height] of [[1440, 900], [1440, 789], [1280, 720], [768, 1024], [390, 844], [1024, 800]]) {
        await page.setViewportSize({ width, height });
        await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
        await page.click('#hero-try');
        // where the smooth scroll ends
        let was = null;
        for (let y = await page.evaluate(() => scrollY); y !== was; y = await page.evaluate(() => scrollY)) {
          was = y;
          await page.waitForTimeout(250);
        }
        const r = await page.evaluate(() => {
          const inView = (e) => {
            const b = e.getBoundingClientRect();
            return b.top >= 0 && b.bottom <= innerHeight;
          };
          const button = [...document.querySelectorAll('#send-rehearsal, #practice-send, #practice-rehearse')].find((b) => b.offsetParent && !b.disabled);
          return { focus: document.activeElement?.id, hash: location.hash, button: inView(button), buttons: document.querySelectorAll('#top .btn').length };
        });
        assert.deepEqual(r, { focus: 'try', hash: '#try', button: true, buttons: 1 }, `${width} x ${height}`);
      }
    });
    await check('what is folded away opens for a link to it: the glossary, a term, the deployment, by click and by address', async () => {
      const open = (id) => page.evaluate((k) => [...document.querySelectorAll('details[data-fold]')].find((d) => d.dataset.fold === k).open, id);
      assert.deepEqual([await open('glossary'), await open('deployment')], [false, false], 'both start folded');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(PACE_MS);
      await page.reload({ waitUntil: 'networkidle' });
      assert.deepEqual([await open('glossary'), await open('deployment')], [false, false]);
      await page.evaluate(() => { location.hash = '#deployment'; });
      await page.waitForTimeout(100);
      assert.deepEqual([await open('glossary'), await open('deployment')], [false, true]);
      const term = await page.evaluate(() => document.querySelector('.glossary [id^="g-"]').id);
      await page.waitForTimeout(PACE_MS);
      await page.goto(new URL('/#' + term, URL_).href, { waitUntil: 'networkidle' });
      await page.reload({ waitUntil: 'networkidle' });
      assert.equal(await open('glossary'), true);
      // the page goes to the term again once everything has loaded (chrome.mjs)
      const inView = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return b.height > 0 && b.top < innerHeight && b.bottom > 0; };
      await page.waitForFunction(inView, term, { timeout: 5000 }).catch(() => assert.fail('the term is in view'));
      await page.setViewportSize({ width: 1024, height: 800 });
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
      await toRehearsal();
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
    await check('step 3, before the deposit: public testnet refuses the forwarder alone and a fee that was not signed, and would accept the signed one; every control has its name', async () => {
      const outcomes = () => page.evaluate(() => [...document.querySelectorAll('#trial .tries > li')].map((li) => [li.querySelector('.outcome')?.textContent, li.querySelector('.trial-raw code')?.textContent ?? null]));
      await page.waitForFunction(() => document.querySelector('#trial-alone > li:not(.asking)'), null, { timeout: 20000 });
      assert.deepEqual(await outcomes(), [['Refused', 'Error(Contract, #13)']], 'asked by the page itself');
      await page.focus('#trial-twice');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.getElementById('trial-more').hidden && !document.getElementById('trial-try').disabled, null, { timeout: 60000 });
      assert.deepEqual(await outcomes(), [['Refused', 'Error(Contract, #13)'], ['Would arrive', null], ['Refused', 'Error(Auth, InvalidAction)']]);
      const cdp = await ctx.newCDPSession(page);
      const { nodes } = await cdp.send('Accessibility.getFullAXTree', {});
      const named = (role, name) => nodes.some((n) => !n.ignored && n.role?.value === role && n.name?.value === name);
      for (const [role, name] of [['region', 'Try it the wrong way first'], ['heading', 'Now be the relayer'], ['textbox', 'Another fee to try'], ['button', 'Try this fee'], ['button', 'Send it from another address'], ['list', 'Now be the relayer']]) assert.ok(named(role, name), `${role} "${name}"`);
      // on with the keyboard: from the answers back to the field and its buttons
      for (const id of ['trial-elsewhere', 'trial-try', 'trial-fee']) {
        await page.keyboard.press('Shift+Tab');
        assert.equal(await page.evaluate(() => document.activeElement.id), id);
      }
      await fitsPhones('the tries');
      assert.deepEqual(errors, []);
    });
    await check('step 3, before the deposit: when the public RPC does not answer, the tries say so and can be asked again, and the deposit can be made meanwhile', async () => {
      const rpc = 'https://soroban-testnet.stellar.org/**';
      const held = [];
      await page.route(rpc, (route) => void held.push(route));
      await page.click('#send-rehearsal');
      await page.waitForSelector('#trial-alone > li.asking', { timeout: 60000 });
      assert.equal(await page.evaluate(() => document.getElementById('land').disabled), false, 'the main button waits for nothing');
      await page.waitForFunction(() => document.querySelector('#trial-alone > li.unknown'), null, { timeout: 20000 }); // 12 s without an answer
      assert.match(await page.evaluate(() => document.getElementById('trial-alone').innerText), /Not checked[\s\S]*gave no usable answer[\s\S]*Check again/i);
      assert.ok(held.length > 0);
      await page.unroute(rpc);
      await page.click('#trial-alone .btn');
      await page.waitForFunction(() => document.querySelector('#trial-alone > li.refused'), null, { timeout: 20000 });
      errors.length = 0; // the requests held above were given up by the page
    });
    await check('step 3, before the deposit: a relayer that does not answer a try is said to be out of reach, with no word of a transfer; a late answer leaves the page where the visitor is', async () => {
      const prepare = '**/api/land/prepare';
      await page.route(prepare, (route) => {
        ownAborts.add(route.request());
        return route.abort();
      });
      const pressed = await page.evaluate(() => (document.getElementById('trial-more').hidden ? '#trial-twice' : '#trial-elsewhere'));
      assert.equal(pressed, '#trial-twice', 'a new message has no signature yet');
      await page.click(pressed);
      await page.waitForFunction(() => !document.getElementById('trial-say').hidden && !document.getElementById('trial-twice').disabled, null, { timeout: 20000 });
      assert.equal(await page.evaluate(() => document.getElementById('trial-say').textContent), 'Cannot reach the relayer. Check your connection and try again.');
      await page.unroute(prepare);
      await page.route(prepare, async (route) => {
        await new Promise((r) => setTimeout(r, 1500));
        await route.continue();
      });
      await page.click(pressed);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForFunction(() => document.querySelectorAll('#trial-tries > li:not(.asking)').length === 2 && !document.getElementById('trial-try').disabled, null, { timeout: 60000 });
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => window.scrollY), 0);
      await page.unroute(prepare);
      errors.length = 0; // the request this check dropped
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
        await toRehearsal();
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
        await toRehearsal();
        await page.waitForFunction(() => document.getElementById('rehearsal-amount').value === '130' && !document.getElementById('amount-default').hidden, null, { timeout: 30000 });
        assert.match(await page.evaluate(() => document.getElementById('amount-default').textContent), /^Set to 130 TESTUSD because testnet costs are up: by the relayer’s recent deposits, at least 64\.48 TESTUSD must arrive\.$/);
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
        const raised = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/rehearsal/message', { timeout: 20000 });
        await page.click('#send-rehearsal');
        assert.equal((await raised).postDataJSON().amount, '130');
        await page.waitForFunction(() => !document.getElementById('message-box').hidden, null, { timeout: 60000 });
        assert.match(await page.evaluate(() => document.querySelector('#timeline > li:last-child .detail').textContent), /(?<![\d.])130\.00\s?TESTUSD/);
        assert.equal(await page.evaluate(() => document.getElementById('amount-echo').hidden), true, 'it is what the field says: no echo');
        // a wrong amount after a transfer that was fine is step 2's to put right, not step 3's
        const badges = () => page.evaluate(() => [2, 3].map((i) => document.getElementById(`step-${i}`).dataset.state));
        assert.deepEqual(await badges(), ['done', 'current']);
        await page.fill('#rehearsal-amount', 'abc');
        await page.click('#send-rehearsal');
        await page.waitForFunction(() => !document.getElementById('amount-error').hidden);
        assert.deepEqual(await badges(), ['attention', 'upcoming']);
        await page.fill('#rehearsal-amount', '5');
        assert.deepEqual(await badges(), ['done', 'current']);
        // typing after the raise: the note goes, and a screen reader no longer hears it in the field's description
        delayMs = 0;
        await page.waitForTimeout(PACE_MS);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await toRehearsal();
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
        assert.equal((await asked).postDataJSON().amount, '100');
        const waited = Date.now() - t0;
        assert.match(waiting, /^Checking current testnet costs for the amount…$/);
        assert.ok(waited >= 2500 && waited < 5000, `the message was asked for ${waited} ms after the click`);
        await page.waitForFunction(() => !document.getElementById('message-box').hidden, null, { timeout: 60000 });
        assert.match(await page.evaluate(() => document.querySelector('#timeline > li:last-child .detail').textContent), /(?<![\d.])100\.00\s?TESTUSD/);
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
    // A Circle transfer from the demo's own wallet (POST /api/practice). The relayer's answers about it are given here,
    // in the browser only: nothing is burned, whatever the relayer under this test has. Everything else is its own.
    {
      const { burnMessage } = await import('../../apps/relayer/test/fake-base.mjs');
      const { hex } = await import('../../packages/sdk/src/message.mjs');
      const HASH = `0x${'5a'.repeat(32)}`;
      const WALLET = `0x${'c1'.repeat(20)}`;
      const ATT = 'ab'.repeat(130);
      const ON = { amount6: '1000000', sourceDomain: 6, wallet: WALLET, available: true, reason: null, coversNetworkFee: true, perHour: 2, perDay: 4 };
      const cfg = await (await fetch(new URL('/api/config', URL_), { signal: AbortSignal.timeout(10000) })).json();
      const messageFor = (recipient) => hex(burnMessage({ recipient, sender: WALLET, forwarderHex: cfg.instances.circle.forwarderHex }));
      const PHONE = { viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', locale: 'en-US' };
      const shared = await browser.newContext(PHONE);
      /** /api/account's answer for an address without an account. */
      const FRESH = (address) => ({
        address,
        exists: false,
        horizonStatus: 404,
        xlm: null,
        trustlines: {},
        instances: Object.fromEntries(Object.entries(cfg.instances).map(([k, v]) => [k, { asset: v.asset, hasTrustline: false, landingNeeded: true, quoteAdvance: '16000000' }])),
      });
      /**
       * A tab of its own whose relayer says `practice` in its config and answers the two routes from `post` and `get`:
       * each a function of the request's count (from 1) giving { status, json }, 'lost' for a connection that broke, or
       * 'silent' for an answer that never comes.
       */
      const tab = async ({ practice = ON, post = () => ({ json: { burnTx: HASH } }), get = () => ({ json: { status: 'burning', burnTx: HASH } }), fakeClock = false, circle = true } = {}) => {
        // one context for all of these too (its connections are reused); a fake clock is a whole context's, so its tab
        // opens new connections: time for the relayer to allow as many again (1 every 2 s)
        await page.waitForTimeout(fakeClock ? Math.max(PACE_MS, 12_000) : PACE_MS);
        const own = fakeClock ? await browser.newContext(PHONE) : shared;
        const t = await own.newPage();
        t.setDefaultTimeout(15000);
        const seen = { asked: [], looked: 0, practice, get, post, close: () => (fakeClock ? own : t).close() };
        const give = (route, a) => (a === 'silent' ? undefined : a === 'lost' ? route.abort() : route.fulfill({ status: a.status ?? 200, json: a.json }));
        // the config read once, and a new address's account: these tabs take nothing from the relayer's hourly share
        await t.route('**/api/config', (route) => route.fulfill({ json: { ...cfg, practice: seen.practice } }));
        await t.route('**/api/account/*', (route) => route.fulfill({ json: FRESH(new URL(route.request().url()).pathname.split('/').pop()) }));
        await t.route('**/api/practice', (route) => give(route, (seen.asked.push(route.request().postDataJSON().recipient), seen.post(seen.asked.length))));
        await t.route('**/api/practice/*', async (route) => {
          assert.equal(new URL(route.request().url()).pathname, `/api/practice/${HASH}`);
          return give(route, await seen.get(++seen.looked));
        });
        if (fakeClock) await t.clock.install();
        await t.goto(`${URL_}?lang=en`, { waitUntil: 'domcontentloaded' });
        // the config is in (its range is drawn)
        await t.waitForFunction(() => /\S/.test(document.getElementById('amount-range-text').textContent), null, { timeout: 30000 });
        if (circle) await t.click('#tab-circle');
        seen.key = await t.textContent('#pubkey');
        return [t, seen];
      };
      const selected = (t) => t.$eval('[role="tab"][aria-selected="true"]', (x) => x.id);
      await check('the page opens on the Circle tab when the demo\'s wallet can send, else on the rehearsal; a tab the visitor picked stays', async () => {
        for (const [practice, expected] of [[ON, 'tab-circle'], [{ ...ON, available: false, reason: 'empty' }, 'tab-rehearsal'], [null, 'tab-rehearsal']]) {
          const [t, seen] = await tab({ practice, circle: false });
          try {
            assert.equal(await selected(t), expected);
            assert.equal(await t.isVisible(practice === ON ? '#practice-send' : '#send-rehearsal'), true);
            assert.equal(await t.evaluate(() => document.activeElement === document.body && scrollY === 0), true, 'the focus and the scroll stay where they were');
          } finally {
            await seen.close();
          }
        }
        for (const act of [(t) => t.click('#tab-rehearsal'), (t) => t.focus('#tab-rehearsal'), (t) => t.focus('#new-key')]) {
          await page.waitForTimeout(PACE_MS);
          const t = await shared.newPage();
          try {
            let answer;
            const asked = new Promise((r) => { answer = r; });
            await t.route('**/api/config', async (route) => {
              await asked;
              await route.fulfill({ json: { ...cfg, practice: ON } });
            });
            await t.route('**/api/account/*', (route) => route.fulfill({ json: FRESH(new URL(route.request().url()).pathname.split('/').pop()) }));
            await t.goto(`${URL_}?lang=en`, { waitUntil: 'load' });
            await t.waitForFunction(() => /^G/.test(document.getElementById('pubkey').textContent) || !document.documentElement.hasAttribute('data-i18n-pending'));
            await t.waitForTimeout(500);
            // until the relayer has answered, nothing is refused and nothing is the visitor's to do
            assert.deepEqual(await t.evaluate(() => [document.getElementById('land-hint').textContent, document.getElementById('step-1').dataset.state]), ['Waiting for the relayer.', 'working']);
            await act(t);
            answer();
            await t.waitForFunction(() => /\S/.test(document.getElementById('amount-range-text').textContent), null, { timeout: 30000 });
            assert.equal(await selected(t), 'tab-rehearsal', String(act));
          } finally {
            await t.close();
          }
        }
      });
      const lines = (t) => t.$$eval('#practice-steps > li', (l) => l.map((x) => x.dataset.state));
      const line = (t, i, state) => t.waitForSelector(`#practice-steps [data-line="${i}"][data-state="${state}"]`);
      /** Time for a tab with a fake clock, in steps, with a moment for the answers each step brings. */
      const run = async (t, sec, step) => {
        for (let s = 0; s < sec; s += step) {
          await t.clock.runFor(step * 1000);
          await t.waitForTimeout(15);
        }
      };
      /** The log's lines, and whether each says when. */
      const log = (t) => t.$$eval('#timeline > li', (l) => l.map((x) => x.querySelector('.title').textContent + (x.querySelector('time') ? '' : ' (no time)')));
      const focused = (t) => t.evaluate(() => document.activeElement.id || document.activeElement.className);
      const complete = (key) => ({ json: { status: 'complete', burnTx: HASH, message: messageFor(key), attestation: ATT } });
      const noSideways = async (t, what) => {
        for (const [width, height] of [...PHONES, [1280, 800]]) {
          await t.setViewportSize({ width, height });
          await t.waitForFunction((w) => innerWidth === w, width);
          // on a busy machine the new width is laid out a moment later
          await t.waitForFunction(() => document.documentElement.scrollWidth - innerWidth <= 1, null, { timeout: 2000 }).catch(() => {});
          const over = await t.evaluate(() => document.documentElement.scrollWidth - innerWidth);
          assert.ok(over <= 1, `${what} at ${width}px scrolls sideways by ${over}`);
        }
      };

      await check('one click asks once, ticks off three lines with their links, fills in Circle\'s answer and goes on to step 3', async () => {
        const steps = ['burning', 'burning', 'attesting', 'attesting'];
        const [t, seen] = await tab({ get: (n) => (steps[n - 1] ? { json: { status: steps[n - 1], burnTx: HASH } } : complete(seen.key)) });
        try {
          assert.equal(await t.isDisabled('#circle-land'), true, 'nothing to land yet');
          assert.match(await t.textContent('#land-hint'), /Get the test USDC in step 2 first/);
          assert.equal(await t.$eval('#manual-steps', (d) => d.open), false, 'the manual steps are folded');
          assert.match(await t.textContent('#practice-note'), /Up to 2 an hour and 4 a day per visitor/);
          assert.deepEqual(await log(t), ['Address made in this tab']);
          assert.equal(await t.isHidden('#practice-else'), true, 'nothing else is offered while it can send');
          const inView = (sel) => t.$eval(sel, (e) => { const b = e.getBoundingClientRect(); return b.height > 0 && b.top >= 0 && b.bottom <= innerHeight; });
          await t.evaluate(() => scrollTo(0, 0));
          await t.click('#hero-try');
          assert.ok(await inView('#practice-send'), 'the page\'s main button leads to it');
          await t.click('#practice-send');
          assert.equal(await t.evaluate(() => document.activeElement.id), 'practice-steps', 'focus stays in the card');
          assert.ok(await inView('#practice-steps'), 'and the lines are in view');
          await t.waitForSelector('#practice-steps a');
          assert.equal(await t.inputValue('#burn-hash'), HASH, 'the burn is in the manual field at once');
          assert.equal(await t.$eval('#practice-steps [data-line="1"] a', (x) => x.href), `https://sepolia.basescan.org/tx/${HASH}`);
          assert.deepEqual(await lines(t), ['active', 'todo', 'todo']);
          await line(t, 1, 'done');
          assert.deepEqual(await lines(t), ['done', 'active', 'todo']);
          assert.equal(await t.textContent('#practice-live'), '1 USDC burn on Base Sepolia done');
          await line(t, 3, 'done');
          assert.deepEqual(await lines(t), ['done', 'done', 'done']);
          assert.equal(await t.textContent('#practice-live'), 'Ready to receive');
          assert.deepEqual(await log(t), ['Address made in this tab', '1 USDC burned on Base Sepolia', 'Circle signed the transfer', 'Ready to receive']);
          assert.equal(await t.inputValue('#circle-message'), messageFor(seen.key));
          assert.equal(await t.inputValue('#circle-attestation'), ATT);
          assert.equal(await t.isDisabled('#circle-land'), false);
          assert.equal(await t.evaluate(() => document.activeElement.id), 'circle-land', 'step 3 is next');
          assert.ok(await t.$eval('#circle-land', (b) => b.getBoundingClientRect().top < innerHeight && b.getBoundingClientRect().bottom > 0), 'and in view');
          assert.deepEqual(seen.asked, [seen.key]);
          const looked = seen.looked;
          await t.waitForTimeout(2500);
          assert.equal(seen.looked, looked, 'and the page stops looking');
          for (const lang of LOCALES) {
            await t.selectOption('#lang-select', lang);
            await t.waitForFunction((l) => document.documentElement.lang === l, lang);
            await noSideways(t, `${lang}: the card, complete,`);
          }
        } finally {
          await seen.close();
        }
      });
      await check('a new address while a burn is under way asks first; then the page forgets it and stops looking', async () => {
        const [t, seen] = await tab();
        try {
          await t.click('#practice-send');
          await t.waitForSelector('#practice-steps a');
          await t.click('#tab-rehearsal'); // asked in either mode: the key is what the burn needs
          await t.click('#new-key');
          await t.waitForSelector('#newkey-dialog[open]');
          const own = `${seen.key.slice(0, 4)}…${seen.key.slice(-4)}`;
          assert.ok((await t.textContent('#newkey-text')).startsWith(`The test USDC burned for you is addressed to ${own}.`), 'it names the address');
          await t.click('#newkey-keep');
          assert.equal(await t.textContent('#pubkey'), seen.key);
          await t.click('#tab-circle');
          await line(t, 1, 'active');
          await t.click('#new-key');
          await t.click('#newkey-make');
          await t.waitForFunction((k) => document.getElementById('pubkey').textContent !== k, seen.key);
          await t.waitForSelector('#practice-send');
          assert.equal(await t.inputValue('#burn-hash'), '');
          assert.equal(await t.isHidden('#practice-steps'), true);
          const looked = seen.looked;
          await t.waitForTimeout(2500);
          assert.equal(seen.looked, looked);
          assert.equal(seen.asked.length, 1);
        } finally {
          await seen.close();
        }
      });
      await check('the progress of one address is not left in the live region for the next', async () => {
        const [t, seen] = await tab({ get: () => ({ json: { status: 'attesting', burnTx: HASH } }) });
        try {
          await t.click('#practice-send');
          await line(t, 1, 'done');
          assert.equal(await t.textContent('#practice-live'), '1 USDC burn on Base Sepolia done');
          await t.click('#new-key');
          await t.click('#newkey-make');
          await t.waitForFunction((k) => document.getElementById('pubkey').textContent !== k, seen.key);
          assert.equal(await t.textContent('#practice-live'), '');
          await t.click('#practice-send');
          await line(t, 1, 'done');
          assert.equal(await t.textContent('#practice-live'), '1 USDC burn on Base Sepolia done', 'and is told anew');
        } finally {
          await seen.close();
        }
      });
      await check('a request without an answer: a new address is said to lose what may have been burned; after two minutes it is asked again', async () => {
        const [t, seen] = await tab({ fakeClock: true, post: (n) => (n === 1 ? 'silent' : { json: { burnTx: HASH } }) });
        try {
          await t.click('#practice-send');
          await t.click('#new-key');
          await t.waitForSelector('#newkey-dialog[open]');
          assert.match(await t.textContent('#newkey-text'), /^Test USDC may have been burned for G\w{3}…\w{4}: the demo has not answered yet/);
          await t.click('#newkey-keep');
          await run(t, 100, 10);
          assert.equal(seen.asked.length, 1, 'a burn can take a while: it is not asked for again too soon');
          await run(t, 40, 2);
          await t.waitForSelector('#practice-steps a');
          assert.deepEqual(seen.asked, [seen.key, seen.key]);
        } finally {
          await seen.close();
        }
      });
      await check('a reload goes on with the same burn; a lost answer is asked again for the same address; neither is a second request by the page', async () => {
        const [t, seen] = await tab({ post: (n) => (n === 1 ? 'lost' : { json: { burnTx: HASH } }) });
        try {
          await t.click('#practice-send');
          await t.waitForFunction(() => /No answer yet\. Asking again/.test(document.getElementById('practice-keep').textContent));
          await t.waitForSelector('#practice-steps a');
          assert.deepEqual(seen.asked, [seen.key, seen.key]);
          await t.reload({ waitUntil: 'domcontentloaded' });
          await t.waitForSelector('#practice-steps a');
          assert.equal(await t.textContent('#pubkey'), seen.key);
          assert.equal(await t.inputValue('#burn-hash'), HASH);
          assert.equal(seen.asked.length, 2, 'the reload asked for nothing');
        } finally {
          await seen.close();
        }
      });
      await check('a burn that failed, and a refusal, are said in the card; nothing is asked again until the visitor does', async () => {
        const [t, seen] = await tab({ get: () => ({ json: { status: 'failed', burnTx: HASH } }) });
        try {
          await t.click('#practice-send');
          await t.waitForSelector('#practice-alert:not([hidden])');
          assert.match(await t.textContent('#practice-alert .alert-title'), /The burn failed on Base Sepolia, so nothing is on its way/);
          assert.deepEqual(await lines(t), ['failed', 'todo', 'todo']);
          assert.equal(await t.inputValue('#burn-hash'), '');
          assert.equal(await t.evaluate(() => document.activeElement.className), 'alert-title', 'focus is on the reason');
          await t.waitForTimeout(2500);
          assert.equal(seen.asked.length, 1);
          seen.post = () => ({ status: 429, json: { code: 'RateLimited', bucket: 'practice', error: 'x', retryAfterSec: 1800 } });
          await t.click('#practice-alert button');
          await t.waitForFunction(() => /most Circle transfers from this demo’s wallet/.test(document.getElementById('practice-alert').textContent));
          assert.equal(await t.isDisabled('#practice-alert button'), true, 'until the hour has room again');
          assert.equal(seen.asked.length, 2);
          assert.equal(await t.textContent('#practice-else-note'), 'Test token and mock forwarder, not Circle.');
          for (const lang of LOCALES) {
            await t.selectOption('#lang-select', lang);
            await t.waitForFunction((l) => document.documentElement.lang === l, lang);
            await noSideways(t, `${lang}: the refusal`);
          }
          // the hour's room may be a while away: the rehearsal is offered, and is one press away
          await t.setViewportSize(PHONE.viewport);
          await t.click('#practice-rehearse');
          assert.deepEqual([await selected(t), await focused(t)], ['tab-rehearsal', 'send-rehearsal']);
          assert.ok(await t.$eval('#send-rehearsal', (b) => b.getBoundingClientRect().top >= 0 && b.getBoundingClientRect().bottom <= innerHeight), 'and in view');
        } finally {
          await seen.close();
        }
      });
      await check('not available: one sentence says why in every language, the rehearsal is offered, and the manual steps are one press away; without a wallet there is no card', async () => {
        const said = new Set();
        for (const reason of ['empty', 'limit', 'busy', 'low']) {
          const [t, seen] = await tab({ practice: { ...ON, available: false, reason } });
          try {
            assert.equal(await t.isDisabled('#practice-send'), true);
            assert.equal(await t.textContent('#practice-else-note'), 'Test token and mock forwarder, not Circle.');
            for (const lang of LOCALES) {
              await t.selectOption('#lang-select', lang);
              await t.waitForFunction((l) => document.documentElement.lang === l, lang);
              said.add(await t.textContent('#practice-note'));
              await noSideways(t, `${lang}: ${reason}`);
            }
            assert.equal(seen.asked.length, 0);
            await t.click('#manual-steps > summary');
            assert.ok(await t.isVisible('#burn-hash'));
            await t.click('#practice-rehearse');
            assert.deepEqual([await selected(t), await focused(t)], ['tab-rehearsal', 'send-rehearsal']);
          } finally {
            await seen.close();
          }
        }
        assert.equal(said.size, 20);
        const [t, seen] = await tab({ practice: null });
        try {
          assert.equal(await t.isHidden('#practice'), true);
          assert.equal(await t.isVisible('#burn-hash'), true);
          assert.equal(await t.isHidden('#manual-steps > summary'), true, 'nothing to fold: these are the steps');
          assert.equal(await t.isDisabled('#circle-land'), false);
        } finally {
          await seen.close();
        }
      });
      await check('a relayer that has just started: the wallet is being checked, and looked at again after 5 s; only then is it said to be unreadable', async () => {
        const [t, seen] = await tab({ fakeClock: true, practice: { ...ON, available: false, reason: 'unread' } });
        try {
          assert.equal(await t.textContent('#practice-note'), 'Checking the demo’s wallet…');
          assert.equal(await t.isHidden('#practice-else'), true);
          await run(t, 20, 1);
          assert.match(await t.textContent('#practice-note'), /^Not available now: the relayer cannot read the demo’s wallet/);
          assert.ok(await t.isVisible('#practice-rehearse'));
          seen.practice = ON;
          await run(t, 50, 5);
          assert.equal(await t.isDisabled('#practice-send'), true, 'from then on once a minute');
          await run(t, 15, 5);
          assert.equal(await t.isDisabled('#practice-send'), false);
        } finally {
          await seen.close();
        }
        const [u, soon] = await tab({ fakeClock: true, practice: { ...ON, available: false, reason: 'unread' } });
        try {
          soon.practice = ON;
          await run(u, 6, 1);
          assert.equal(await u.isDisabled('#practice-send'), false, 'after 5 s');
        } finally {
          await soon.close();
        }
      });
      await check('the wallet empty at the click: "Try again" after the wait, and the page sees by itself when it is filled', async () => {
        const [t, seen] = await tab({ fakeClock: true, post: () => ({ status: 503, json: { code: 'PracticeEmpty', error: 'x', retryAfterSec: 600 } }) });
        try {
          await t.click('#practice-send');
          await t.waitForSelector('#practice-alert:not([hidden])');
          assert.match(await t.textContent('#practice-alert .alert-title'), /too little test USDC or ETH for another transfer\. Nothing was burned/);
          assert.ok(await t.isVisible('#practice-rehearse'));
          assert.equal(await t.locator('a[href="#manual-steps"]').count(), 0, 'the manual way is named once, on its fold');
          assert.equal(await t.isDisabled('#practice-alert button'), true);
          seen.practice = { ...ON, available: false, reason: 'empty' };
          await run(t, 610, 10);
          assert.equal(await t.isDisabled('#practice-alert button'), false, 'the wait is over');
          assert.equal(await t.textContent('#practice-alert button'), 'Try again');
          seen.practice = ON;
          await run(t, 70, 10);
          assert.equal(await t.isDisabled('#practice-send'), false);
          assert.equal(await t.isHidden('#practice-alert'), true);
          assert.equal(seen.asked.length, 1);
        } finally {
          await seen.close();
        }
      });
      await check('the demo\'s wallet switched off with a burn on its way: nothing false about the burn, and the manual steps follow it, also after a reload', async () => {
        const [t, seen] = await tab({ get: (n) => (n === 1 ? { json: { status: 'attesting', burnTx: HASH } } : { status: 503, json: { code: 'PracticeOff', error: 'x' } }) });
        try {
          await t.click('#practice-send');
          await line(t, 1, 'done');
          await t.waitForSelector('#practice-alert:not([hidden])');
          const said = await t.textContent('#practice-alert');
          assert.match(said, /cannot look this transfer up right now[\s\S]*The transfer is safe/);
          assert.doesNotMatch(said, /Nothing was burned/);
          await t.click('#practice-alert a[href="#manual-steps"]');
          assert.equal(await t.inputValue('#burn-hash'), HASH);
          assert.ok(await t.isVisible('#burn-hash'));
          await t.click('#practice-alert button');
          await t.waitForFunction(() => !document.getElementById('practice-alert').hidden);
          assert.equal(seen.asked.length, 1);
          for (const lang of LOCALES) {
            await t.selectOption('#lang-select', lang);
            await t.waitForFunction((l) => document.documentElement.lang === l, lang);
            await noSideways(t, `${lang}: the wallet switched off`);
          }
          seen.practice = null;
          await t.reload({ waitUntil: 'domcontentloaded' });
          await t.waitForFunction((h) => document.getElementById('burn-hash').value === h, HASH);
          assert.equal(await t.getAttribute('#tab-circle', 'aria-selected'), 'true');
          assert.equal(await t.textContent('#pubkey'), seen.key);
        } finally {
          await seen.close();
        }
      });
      await check('what the visitor has in the manual steps stays until they say otherwise', async () => {
        const [t, seen] = await tab({ get: () => complete(seen.key) });
        try {
          await t.click('#manual-steps > summary');
          const mine = { '#burn-hash': `0x${'77'.repeat(32)}`, '#circle-message': '0x1234', '#circle-attestation': '0x5678' };
          for (const [sel, v] of Object.entries(mine)) await t.fill(sel, v);
          await t.click('#practice-send');
          await line(t, 3, 'done');
          for (const [sel, v] of Object.entries(mine)) assert.equal(await t.inputValue(sel), v, sel);
          assert.match(await t.textContent('#practice-alert .alert-title'), /hold something else, so this page left them as they are/);
          assert.equal(await focused(t), 'alert-title');
          await t.click('#practice-alert button');
          assert.deepEqual([await t.inputValue('#circle-message'), await t.inputValue('#circle-attestation')], [messageFor(seen.key), ATT]);
          assert.equal(await focused(t), 'circle-land');
          assert.equal(await t.isHidden('#practice-alert'), true);
          assert.equal(seen.asked.length, 1);
        } finally {
          await seen.close();
        }
      });
      await check('an attestation that expired: the fields a new one is pasted into are open, one press away', async () => {
        const [t, seen] = await tab({ get: () => complete(seen.key) });
        try {
          const NONCE = '3c'.repeat(32);
          await t.route('**/api/land/prepare', (route) => route.fulfill({ status: 409, json: { code: 'MessageExpired', error: 'expired', nonce: NONCE, expirationBlock: '5', latestLedger: 9 } }));
          await t.click('#practice-send');
          await line(t, 3, 'done');
          assert.equal(await t.$eval('#manual-steps', (d) => d.open), false);
          await t.click('#circle-land');
          await t.waitForSelector('#alert:not([hidden])', { timeout: 30000 });
          assert.match(await t.textContent('#alert'), /then paste the new message and attestation/);
          assert.equal(await t.$eval('#manual-steps', (d) => d.open), true);
          await t.getByRole('button', { name: 'Check the pasted message' }).click();
          assert.equal(await focused(t), 'circle-message');
        } finally {
          await seen.close();
        }
      });
      await check('looks that never get an answer end like the others: after 10 minutes, with "Check again"', async () => {
        const [t, seen] = await tab({ fakeClock: true, get: () => 'silent' });
        try {
          await t.click('#practice-send');
          await t.waitForSelector('#practice-steps a');
          await run(t, 660, 5);
          assert.ok(seen.looked > 20, `${seen.looked} looks`);
          assert.match(await t.textContent('#practice-alert'), /has stopped looking\. The transfer is safe/);
        } finally {
          await seen.close();
        }
      });
      await check('the page looks every 2 s, then every 5 s, and stops after 10 minutes; "Check again" goes on with the same burn', async () => {
        const [t, seen] = await tab({ fakeClock: true });
        try {
          await t.click('#practice-send');
          await t.waitForSelector('#practice-steps a');
          await run(t, 60, 1);
          const first = seen.looked;
          assert.ok(first >= 28 && first <= 31, `${first} looks in the first minute`);
          await run(t, 60, 1);
          assert.ok(seen.looked - first >= 11 && seen.looked - first <= 13, `${seen.looked - first} in the second`);
          await run(t, 500, 5);
          await t.waitForSelector('#practice-alert:not([hidden])');
          assert.match(await t.textContent('#practice-alert'), /has stopped looking\. The transfer is safe/);
          const stopped = seen.looked;
          await run(t, 60, 5);
          assert.equal(seen.looked, stopped);
          assert.ok(await t.isVisible('#practice-steps [data-line="1"] a'), 'the burn link stays');
          seen.get = () => complete(seen.key);
          await t.click('#practice-alert button');
          await line(t, 3, 'done');
          assert.equal(await t.isHidden('#practice-alert'), true);
          assert.equal(seen.asked.length, 1);
        } finally {
          await seen.close();
        }
      });
      await check('a burn found to have failed after "Check again" is cleared away like any other: a new address needs no question', async () => {
        const [t, seen] = await tab({ fakeClock: true });
        try {
          await t.click('#practice-send');
          await t.waitForSelector('#practice-steps a');
          await run(t, 620, 5);
          seen.get = () => ({ json: { status: 'failed', burnTx: HASH } });
          await t.click('#practice-alert button');
          await line(t, 1, 'failed');
          assert.equal(await focused(t), 'alert-title');
          assert.equal(await t.inputValue('#burn-hash'), '');
          await t.click('#new-key');
          await t.waitForFunction((k) => document.getElementById('pubkey').textContent !== k, seen.key);
          assert.equal(await t.locator('#newkey-dialog[open]').count(), 0);
        } finally {
          await seen.close();
        }
      });
      await shared.close();
    }
    if (process.env.UI_LAND === '1') {
      await check('a rehearsal transfer lands through the page (Stellar testnet)', async () => {
        await toRehearsal();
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
        assert.equal(head, 'Arrived', 'the result leads with what happened');
        assert.match(await page.evaluate(() => document.querySelector('#result .result-say').textContent), /TESTUSD/, 'and says what arrived');
        await fitsPhones('the result');
      });
    }
    await check('after a reload: the receipt of the last deposit is not drawn for an address taken while the page was still looking', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', locale: 'en-US' });
      try {
        const p = await ctx.newPage();
        await p.goto(new URL('/?lang=en', URL_).href);
        await p.waitForFunction(() => document.getElementById('badge')?.textContent && document.getElementById('pubkey').textContent.startsWith('G'), null, { timeout: 30000 });
        const old = await p.evaluate(() => {
          const address = document.getElementById('pubkey').textContent;
          sessionStorage.setItem('landing.receipt', JSON.stringify({ address, hash: 'ab'.repeat(32), ledger: 1, instance: 'rehearsal', tried: [], terms: null }));
          return address;
        });
        const held = [];
        await p.route('**/api/account/**', (route) => (route.request().url().includes(old) ? void held.push(route) : route.continue()));
        await p.reload();
        for (let i = 0; i < 100 && !held.length; i++) await p.waitForTimeout(100);
        assert.equal(held.length, 1, 'the page is looking the old address up');
        await p.click('#new-key');
        await p.waitForFunction((was) => document.getElementById('pubkey').textContent !== was, old);
        await held[0].continue();
        await p.waitForTimeout(2500);
        const r = await p.evaluate(() => ({ result: document.getElementById('result').textContent, status: document.getElementById('status').textContent, log: document.getElementById('timeline').textContent }));
        assert.equal(r.result.trim(), '');
        assert.doesNotMatch(`${r.status} ${r.log}`, /ledger 1\b/i);
      } finally {
        await ctx.close();
      }
    });
    await check('a browser that keeps no site data: the page works and says that a reload loses the address', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', locale: 'en-US' });
      try {
        const p = await ctx.newPage();
        const thrown = [];
        p.on('pageerror', (e) => thrown.push(e.message));
        await p.addInitScript(() => {
          for (const name of ['sessionStorage', 'localStorage']) Object.defineProperty(window, name, { get: () => { throw new DOMException('denied', 'SecurityError'); } });
        });
        await p.goto(new URL('/?lang=en', URL_).href);
        await p.waitForFunction(() => !document.getElementById('page-alert').hidden, null, { timeout: 30000 });
        const first = await p.evaluate(() => ({ said: document.getElementById('page-alert').textContent, address: document.getElementById('pubkey').textContent }));
        assert.match(first.said, /keeps no data for this page/);
        assert.match(first.address, /^G[A-Z2-7]{55}$/);
        await p.click('#new-key');
        await p.waitForFunction((was) => document.getElementById('pubkey').textContent !== was, first.address);
        assert.deepEqual(thrown, []);
      } finally {
        await ctx.close();
      }
    });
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
