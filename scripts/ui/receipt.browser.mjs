// Exercise the local page with the test suite's fake ledger and example keys.
// No deployed secrets. All traffic except this ephemeral loopback server is
// intercepted. All successful landings below are simulations.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { TransactionBuilder } from '@stellar/stellar-sdk';
import { PINNED, CIRCLE_ATT, circleMessageHex, simRelayer } from '../../apps/relayer/test/sim.mjs';
import { horizonAccount } from '../../apps/relayer/test/fakes.mjs';
import { burnMessage, fakeBase, fakeIris } from '../../apps/relayer/test/fake-base.mjs';
import { evmKey } from '../../apps/relayer/practice.mjs';
import { MAINNET_USDC_ISSUER } from '../../packages/sdk/src/quote.mjs';
import { DESTINATION_CALLER_OFF, hex } from '../../packages/sdk/src/message.mjs';

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core'));
} catch {
  console.log('test:receipt skipped: playwright-core is not installed (npm i --no-save playwright-core, or set PLAYWRIGHT_CORE).');
  process.exit(0);
}
const executablePath = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium'].find((f) => f && existsSync(f));
const browser = await chromium.launch({ headless: true, executablePath });
const root = mkdtempSync(join(tmpdir(), 'grubstake-ui-'));
const pinFile = join(root, 'deployment.mjs');
writeFileSync(pinFile, 'export const PINNED = ' + JSON.stringify(PINNED) + ';\n');
/** A simulated relayer and its server, on a loopback port once listen() has run. */
function world(options) {
  const sim = simRelayer({ paced: false, pinFile, indexEffects: true, ...options });
  const server = createServer(sim.app.handler);
  return {
    sim,
    async listen() {
      await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
      await sim.clock.runUntil(sim.clock.now() + 1);
      this.origin = 'http://127.0.0.1:' + server.address().port;
    },
    close() {
      sim.clock.stop();
      server.close();
      server.closeAllConnections();
    },
  };
}
const plain = world();
// the same with a wallet of its own on a fake Base Sepolia, and a fake of Circle's API: a test key, on no network
const demoKey = evmKey('0x' + '6d'.repeat(32));
const base = fakeBase({ wallet: demoKey.address });
const iris = fakeIris();
const funded = world({ practice: { key: demoKey, fetchImpl: (u, init) => (base.handles(u) ? base : iris).fetchImpl(u, init) } });
// one for the tries before a deposit, whose answers are this test's own
const wrongWays = world();
const failures = [];

/**
 * What the public testnet RPC answered on 24 December 2026 when the pinned forwarder's mint_and_forward was simulated on
 * its own, for an address without an account. The fake ledger knows landings only, so this one is a recording.
 */
const FORWARDER_ALONE = {
  error: 'HostError: Error(Contract, #13)',
  events: ['AAAAAAAAAAAAAAABUEXNXsBymnaP1a0CUFhS308Cjc6DDlrFIgm6SEg7LwEAAAACAAAAAAAAAAIAAAAPAAAABWVycm9yAAAAAAAAAgAAAAAAAAANAAAAEAAAAAEAAAACAAAADgAAACZ0cnVzdGxpbmUgZW50cnkgaXMgbWlzc2luZyBmb3IgYWNjb3VudAAAAAAAEgAAAAAAAAAAuhMUHdZjNtv2ZI+LCPD1uP8BHpG13mpz9bQc3tq0uds='],
};
/** The public testnet RPC as the page reaches it: the recording for the forwarder alone, the fake ledger for the rest. */
async function publicRpc(sim, origin, body) {
  const { method, params } = JSON.parse(body);
  if (method === 'simulateTransaction') {
    const call = TransactionBuilder.fromXDR(params.transaction, PINNED.networkPassphrase).operations[0].func.invokeContract;
    if (call.functionName.toString() === 'mint_and_forward') return Response.json({ jsonrpc: '2.0', id: 1, result: { ...FORWARDER_ALONE, latestLedger: sim.rpc.st.latestLedger } });
  }
  return sim.publicRpc.fetchImpl(origin, { body });
}

/**
 * A stand-in for the Varial extension: runs in the page and answers the messages the wallet's own client
 * (/vendor/varial-sdk.min.js) posts to it, with a key made here. window.testVarial says how it answers.
 */
function fakeVarial() {
  const w = window.testVarial = { mode: 'absent', network: 'TESTNET', key: null, signed: 0 };
  window.addEventListener('message', async ({ data, source }) => {
    if (source !== window || data?.source !== 'FREIGHTER_EXTERNAL_MSG_REQUEST' || w.mode === 'absent') return;
    const { Keypair, Networks, contract } = globalThis.StellarSdk;
    w.key ??= Keypair.random();
    const networkPassphrase = w.network === 'TESTNET' ? Networks.TESTNET : Networks.PUBLIC;
    const publicKey = w.key.publicKey();
    const no = { apiError: { code: -4, message: 'The user rejected this request.' } };
    const answer = async () => {
      switch (data.type) {
        case 'REQUEST_CONNECTION_STATUS': return { isConnected: true };
        case 'REQUEST_ALLOWED_STATUS': return { isAllowed: true };
        case 'REQUEST_ACCESS': return w.mode === 'decline' ? { publicKey: '', ...no } : { publicKey };
        case 'REQUEST_PUBLIC_KEY': return { publicKey };
        case 'REQUEST_NETWORK_DETAILS': return { networkDetails: { network: w.network, networkName: w.network, networkUrl: '', networkPassphrase, sorobanRpcUrl: '' } };
        case 'SUBMIT_AUTH_ENTRY': {
          if (w.mode === 'decline') return { signedAuthEntry: null, signerAddress: '', ...no };
          w.signed++;
          const { signedAuthEntry } = await contract.basicNodeSigner(w.key, networkPassphrase).signAuthEntry(data.entryXdr);
          return { signedAuthEntry, signerAddress: publicKey };
        }
        default: return no;
      }
    };
    window.postMessage({ source: 'FREIGHTER_EXTERNAL_MSG_RESPONSE', messagedId: data.messageId, ...await answer() }, location.origin);
  });
}
/** A Circle message with an open (zero) destinationCaller: anyone may submit it. */
function openMessageHex(recipient, amount6) {
  const bytes = Buffer.from(circleMessageHex(recipient, amount6).replace(/^0x/, ''), 'hex');
  bytes.fill(0, DESTINATION_CALLER_OFF, DESTINATION_CALLER_OFF + 32);
  return '0x' + bytes.toString('hex');
}
/**
 * What the visitor keeps is on screen, with nothing over it, whenever the button that approves it is; or it has been
 * scrolled past. On the small screens the amounts and the answer do not fit together. Leaves the dialog at its top.
 */
const SMALL = [[390, 664], [375, 667], [360, 640], [320, 568], [667, 375]];
async function keepBeforeApprove(page, dialog, name) {
  const was = page.viewportSize();
  for (const [width, height] of SMALL) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction((w) => innerWidth === w, width);
    const wrong = await page.evaluate((sel) => {
      const dlg = document.querySelector(sel);
      const approve = dlg.querySelector('.btn-primary');
      const amount = dlg.querySelector('.sum-row.keep .amt');
      const inside = (r, box) => r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
      const out = [];
      for (let y = 0; ; y += 20) {
        dlg.scrollTop = y;
        const box = dlg.getBoundingClientRect();
        const a = approve.getBoundingClientRect();
        const k = amount.getBoundingClientRect();
        const reachable = a.top < box.bottom - 4 && a.bottom > box.top + 4;
        const passed = k.top < box.top;
        const seen = inside(k, box) && amount.contains(document.elementFromPoint(k.left + k.width / 2, k.top + k.height / 2));
        if (reachable && !passed && !seen) out.push('at scroll ' + y + ': the button from ' + Math.round(a.top) + ', the amount ' + Math.round(k.top) + '-' + Math.round(k.bottom));
        if (dlg.scrollTop < y || y > 4000) break;
      }
      // what has the keyboard's focus is not covered either
      dlg.scrollTop = 0;
      for (const e of dlg.querySelectorAll('summary, button')) {
        e.focus();
        const r = e.getBoundingClientRect();
        if (!e.contains(document.elementFromPoint(r.left + Math.min(20, r.width / 2), r.top + r.height / 2))) out.push('focus behind something: ' + e.textContent);
      }
      dlg.scrollTop = 0;
      return out;
    }, dialog);
    assert.deepEqual(wrong, [], name + ' ' + width + 'x' + height);
  }
  await page.setViewportSize(was);
}
const book = {
  base: { asset_type: 'native' }, counter: { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: MAINNET_USDC_ISSUER },
  asks: [{ price: '0.1210000', price_r: { n: 121, d: 1000 } }],
  bids: [{ price: '0.1190000', price_r: { n: 119, d: 1000 } }],
};
try {
  await plain.listen();
  await funded.listen();
  await wrongWays.listen();
  for (const mode of ['rehearsal', 'circle', 'trial', 'trial-circle', 'varial', 'surge', 'recover', 'signer', 'practice', 'practice-wallet']) {
    const { sim, origin } = mode.startsWith('practice') ? funded : mode.startsWith('trial') ? wrongWays : plain;
    const ctx = await browser.newContext({ viewport: { width: 360, height: 800 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
    let prepares = 0;
    let submits = 0;
    let walletAccount;
    let rpcAnswers = true;
    await ctx.route('**/*', async (route) => {
      const request = route.request();
      const u = new URL(request.url());
      if (u.origin === origin) {
        if (u.pathname === '/api/land/prepare') prepares++;
        if (u.pathname === '/api/land/submit') submits++;
        return route.continue();
      }
      const headers = { 'access-control-allow-origin': origin, 'access-control-allow-headers': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS', 'content-type': 'application/json' };
      if (request.method() === 'OPTIONS') return route.fulfill({ headers, status: 204 });
      if (u.hostname === 'horizon.stellar.org' && u.pathname === '/order_book') return route.fulfill({ headers, json: book });
      let response;
      if (walletAccount && u.origin === 'https://horizon-testnet.stellar.org' && u.pathname === '/accounts/' + walletAccount) {
        return route.fulfill({ headers, status: 404, json: { status: 404, type: 'https://stellar.org/horizon-errors/not_found' } });
      }
      if (u.hostname === 'soroban-testnet.stellar.org') {
        if (!rpcAnswers) return route.abort();
        response = await publicRpc(sim, u.origin, request.postData());
      }
      else if (u.hostname === 'horizon-testnet.stellar.org') response = await sim.horizon.fetchImpl(u.href);
      else {
        failures.push('Unexpected origin ' + u.origin);
        return route.abort();
      }
      return route.fulfill({ headers, status: response.status, body: await response.text() });
    });
    if (mode === 'varial' || mode === 'practice-wallet') await ctx.addInitScript(fakeVarial);
    const page = await ctx.newPage();
    page.setDefaultTimeout(8_000);
    page.on('pageerror', (e) => failures.push(e.message));
    try {
      await page.goto(origin + '/?lang=en', { waitUntil: 'networkidle' });
      const click = (sel) => page.locator(sel).click();
      const resize = async (width) => {
        await page.setViewportSize({ width, height: 812 });
        // CDP can report completion before the new layout viewport is active.
        await page.waitForFunction((w) => window.innerWidth === w, width);
        await page.evaluate(() => document.fonts.ready.then(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))));
        // On a busy machine the narrow layout can still be a moment away. What never fits is measured by the caller.
        await page.waitForFunction(() => document.documentElement.scrollWidth - innerWidth <= 1, null, { timeout: 2_000 }).catch(() => {});
      };
      const field = (suffix) => page.locator('#' + mode + '-' + suffix);
      const button = mode === 'circle' ? '#circle-land' : '#land';
      const pubkey = await page.locator('#pubkey').textContent();
      assert.match(pubkey, /^G[A-Z2-7]{55}$/);
      if (mode === 'signer') {
        sim.rpc.st.recordFee = 909_249;
        sim.rpc.st.enforceFee = 135_229;
        // Exercise the actual browser bundle with a separate, synthetic SEP-43 wallet.
        const sent = sim.rpc.calls.send.length;
        sim.rpc.st.addressV2 = true;
        walletAccount = await page.evaluate(() => {
          const { Keypair, Networks, contract } = globalThis.StellarSdk;
          const key = Keypair.random();
          const address = key.publicKey();
          const { signAuthEntry } = contract.basicNodeSigner(key, Networks.TESTNET);
          window.testWallet = {
            getAddress: async () => ({ address }),
            getNetwork: async () => ({ networkPassphrase: Networks.TESTNET }),
            signAuthEntry,
          };
          return address;
        });
        assert.notEqual(walletAccount, pubkey);
        // the next hour: the runs above used most of this address's hourly share of the relayer's RPC requests
        await sim.clock.runUntil(sim.clock.now() + 3_600_000);
        const result = await page.evaluate(async (data) => {
          const { receiveWithWallet } = await import('/sdk/deposit-wallet.mjs');
          const { relayerApi } = await import('/sdk/page.mjs');
          const { PINNED } = await import('/deployment.mjs');
          let prompts = 0;
          const out = await receiveWithWallet({
            ...data, wallet: window.testWallet, pinned: PINNED, api: relayerApi(),
            checkProvider: async () => true,
            limits: { minNet7: 240_000_000n },
            review: async (r) => {
              prompts++;
              return r.recipient === data.recipient && r.network === 'testnet' && r.net7 >= 240_000_000n;
            },
          });
          return { prompts, landed: !!out.landed?.hash };
        }, { recipient: walletAccount, messageHex: circleMessageHex(walletAccount), attestationHex: CIRCLE_ATT });
        assert.deepEqual(result, { prompts: 1, landed: true });
        assert.deepEqual([submits, sim.rpc.calls.send.length], [1, sent + 1]);
        console.log('PASS browser SDK · separate SEP-43 signer, Address V2, one review and one simulated landing');
        continue;
      }
      const awaitReceipt = async () => {
        // Allow the simulated relayer's scheduling timers to fire.
        for (let i = 0; i < 15 && !await page.locator('#result a[href*="/tx/"]').count(); i++) {
          await sim.clock.runUntil(sim.clock.now() + 1000);
          await page.waitForTimeout(40);
        }
        await page.waitForSelector('#result a[href*="/tx/"]', { state: 'attached' });
      };
      if (mode === 'varial') {
        // The visitor's own wallet, through its real client library and a stand-in for the extension.
        const sent = sim.rpc.calls.send.length;
        const varial = (o) => page.evaluate((v) => Object.assign(window.testVarial, v), o);
        const later = () => sim.clock.runUntil(sim.clock.now() + 5000);
        const refused = async (o, words) => {
          await varial(o);
          await click('#use-wallet');
          await page.waitForSelector('#use-wallet:enabled');
          assert.match(await page.innerText('#wallet-note'), words);
          assert.equal(await page.locator('#pubkey').textContent(), pubkey); // the tab's own address stays
        };
        await refused({ mode: 'absent' }, /No Varial extension answered/);
        assert.equal(await page.locator('#wallet-note a').getAttribute('href'), 'https://varialwallet.com/');
        await refused({ mode: 'ok', network: 'PUBLIC' }, /not on testnet/);
        await refused({ mode: 'decline', network: 'TESTNET' }, /You declined the request/);
        await varial({ mode: 'ok' });
        await click('#use-wallet');
        await page.waitForFunction((k) => document.getElementById('pubkey').textContent !== k, pubkey);
        const own = await page.locator('#pubkey').textContent();
        assert.equal(own, await page.evaluate(() => window.testVarial.key.publicKey()));
        assert.ok(await page.locator('#use-wallet').isHidden());
        for (const lang of ['es', 'pt-BR', 'zh-CN', 'zh-TW', 'en']) {
          await page.selectOption('#lang-select', lang);
          for (const width of [320, 390, 1440]) {
            await resize(width);
            const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
            assert.ok(overflow <= 1, 'wallet ' + lang + ' ' + width + 'px overflow ' + overflow);
          }
        }
        await click('#send-rehearsal');
        // Declined in the wallet: a stop, not a failure. Nothing leaves the tab.
        await varial({ mode: 'decline' });
        await click('#land');
        await page.waitForSelector('#timeline > li.stop');
        await page.waitForSelector('#land:enabled');
        assert.ok(await page.locator('#alert').isHidden());
        // Another account selected in the wallet: refused before it is asked to sign.
        await later();
        await page.evaluate(() => { window.firstKey = window.testVarial.key; Object.assign(window.testVarial, { mode: 'ok', key: StellarSdk.Keypair.random() }); });
        await click('#land');
        await page.waitForSelector('#alert:not([hidden])');
        assert.match(await page.innerText('#alert'), /no longer on the account this deposit is for/);
        assert.deepEqual([submits, await page.evaluate(() => window.testVarial.signed)], [0, 0]);
        await page.evaluate(() => { window.testVarial.key = window.firstKey; });
        await later();
        await click('#land');
        await awaitReceipt();
        assert.deepEqual([submits, sim.rpc.calls.send.length, await page.evaluate(() => window.testVarial.signed)], [1, sent + 1, 1]);
        // The fake ledger keeps no new accounts: this one is added, and step 1 reads it.
        sim.horizon.accounts.set(own, horizonAccount(own));
        await later();
        await click('#refresh');
        await page.getByText(/Your deposit opened this account on the network/).waitFor();
        // Back to the address this tab made, then a new wallet account for a Circle message.
        await click('#new-key');
        assert.equal(await page.locator('#pubkey').textContent(), pubkey);
        await page.evaluate(() => { window.testVarial.key = StellarSdk.Keypair.random(); });
        await click('#tab-circle');
        await click('#use-wallet');
        await page.waitForFunction((k) => document.getElementById('pubkey').textContent !== k, pubkey);
        const second = await page.locator('#pubkey').textContent();
        assert.notEqual(second, own);
        await page.fill('#circle-message', circleMessageHex(second));
        await page.fill('#circle-attestation', CIRCLE_ATT);
        await later();
        await click('#circle-land');
        await page.waitForSelector('#review-dialog[open]');
        assert.ok((await page.locator('#review-detail').textContent()).includes(second));
        await click('#review-approve');
        await awaitReceipt();
        assert.deepEqual([submits, sim.rpc.calls.send.length], [2, sent + 2]);
        // The tab's own key lands one, a burn is on its way to it, and then the wallet is connected: New address
        // asks first, because leaving the wallet throws that key away.
        const stored = () => page.evaluate(() => sessionStorage.getItem('landing.recipient.secret'));
        await click('#new-key');
        assert.equal(await page.locator('#pubkey').textContent(), pubkey);
        await click('#tab-rehearsal');
        await later();
        await click('#send-rehearsal');
        await click('#land');
        await awaitReceipt();
        assert.equal(sim.rpc.calls.send.length, sent + 3);
        await click('#tab-circle');
        await page.evaluate(() => { window.testVarial.key = StellarSdk.Keypair.random(); });
        await later();
        await click('#use-wallet');
        await page.waitForFunction((k) => document.getElementById('pubkey').textContent !== k, pubkey);
        await page.fill('#burn-hash', '0x' + '7'.repeat(64));
        const key = await stored();
        await click('#new-key');
        await page.waitForSelector('#newkey-dialog[open]');
        await click('#newkey-keep');
        assert.equal(await stored(), key, 'the key is still in the tab');
        await click('#new-key');
        await click('#newkey-make');
        await page.waitForSelector('#newkey-dialog', { state: 'hidden' });
        assert.notEqual(await stored(), key);
        console.log('PASS wallet · stand-in extension: not installed, wrong network, declined twice, account changed, one rehearsal and one Circle-mode landing signed by it (both simulated); the key made in the tab is not thrown away unasked');
        continue;
      }
      if (mode === 'practice') {
        // A rehearsal first; its result offers the real thing, burned by the demo's own wallet for a new address.
        sim.app.practice.start(); // its balances, as startRelayer reads them
        await sim.clock.runUntil(sim.clock.now() + 1000);
        await page.reload({ waitUntil: 'networkidle' });
        assert.equal(await page.locator('#tab-circle').getAttribute('aria-selected'), 'true', 'the page opens on what the demo can send');
        await click('#tab-rehearsal');
        await page.fill('#rehearsal-amount', '25');
        await click('#send-rehearsal');
        await click('#land');
        await awaitReceipt();
        // The fake ledger keeps no new accounts. This is what the rehearsal left: 1.6 XLM and one trustline.
        sim.horizon.accounts.set(pubkey, horizonAccount(pubkey, { lines: [[PINNED.instances.rehearsal.asset, '24.7562']] }));
        const next = page.locator('#result .result-next .btn').first();
        assert.match(await next.innerText(), /Now try it with test USDC from Circle/);
        assert.match(await next.getAttribute('class'), /btn-primary/);
        assert.equal(await page.locator('#result .btn-primary').count(), 1, 'one next step stands out');
        await sim.clock.runUntil(sim.clock.now() + 5000);
        // the network costs what it did in a storage-rent spike: 21 XLM quoted for this landing
        sim.rpc.st.recordFee = 1_400_000_000;
        sim.rpc.st.enforceFee = 160_000_000;
        // by the tab, this address is kept, and the page does not say that it has no account
        await click('#refresh');
        await page.locator('#badge', { hasText: 'Account open with 1.6 XLM' }).waitFor();
        await click('#tab-circle');
        assert.match(await page.innerText('#circle-lede'), /at an address that has an account but no USDC trustline yet/);
        await click('#tab-rehearsal');
        // by the button, a new address: the Circle deposit opens an account too
        await next.click();
        assert.equal(await page.evaluate(() => document.activeElement.id), 'practice-send');
        const fresh = await page.textContent('#pubkey');
        assert.notEqual(fresh, pubkey);
        await page.locator('#badge', { hasText: 'No account yet' }).waitFor();
        assert.match(await page.innerText('#circle-lede'), /at an address that has no account yet/);
        await click('#practice-send');
        await page.waitForSelector('#practice-steps [data-line="1"] a');
        assert.equal(base.mine(), 1);
        const [burn] = base.burns;
        assert.deepEqual([burn.recipient, burn.amount6, base.delivered.length], [fresh, 1_000_000n, 1]);
        assert.equal(await page.inputValue('#burn-hash'), burn.hash);
        // time for the relayer; the page looks again by itself
        const until = async (line) => {
          for (let i = 0; i < 40 && !await page.locator('#practice-steps [data-line="' + line + '"][data-state="done"]').count(); i++) {
            await sim.clock.runUntil(sim.clock.now() + 3000);
            await page.waitForTimeout(200);
          }
          await page.waitForSelector('#practice-steps [data-line="' + line + '"][data-state="done"]');
        };
        await until(1);
        iris.attest(burn.hash, burnMessage({ recipient: fresh, sender: demoKey.address, forwarderHex: PINNED.instances.circle.forwarderHex }));
        await until(3);
        assert.deepEqual([prepares, submits], [1, 1], 'the page has not asked for a landing by itself');
        const sent = sim.rpc.calls.send.length;
        await click('#circle-land');
        await page.waitForSelector('#review-dialog[open]');
        // 0.99987 USDC arrives; the fee is the XLM and the service fee, and the network fee is the demo's
        const parts = await page.locator('#review-summary .sum-parts > div').evaluateAll((rows) => rows.map((r) => [...r.children].map((c) => c.textContent.replace(/\u00a0/g, ' '))));
        assert.deepEqual(parts, [['1.6 XLM you buy and keep The network holds 1.5 XLM of it as the account’s reserve.', '0.1920000'], ['What it costs', '0.0500000'], ['Network fee (paid by this demo)', '0.0000000'], ['Service fee', '0.0500000']]);
        const summary = await page.innerText('#review-summary');
        assert.match(summary, /Testnet storage rent is unusually high now\. The demo pays this deposit’s network fee, quoted at about 21\sXLM\./);
        assert.match(await page.locator('#review-detail').textContent(), /0 for you\. The demo pays it: 21\.0000041\sXLM quoted, worth 2\.5200005\sUSDC, and not part of your fee/);
        for (const lang of ['zh-TW', 'zh-CN', 'es', 'pt-BR', 'en']) {
          await click('#review-stop');
          await page.waitForSelector('#circle-land:enabled');
          await sim.clock.runUntil(sim.clock.now() + 5000);
          await page.selectOption('#lang-select', lang);
          await click('#circle-land');
          await page.waitForSelector('#review-dialog[open]');
          await click('#review-dialog summary');
          for (const width of [320, 390, 1440]) {
            await resize(width);
            const overflow = await page.locator('#review-dialog').evaluate((e) => e.scrollWidth - e.clientWidth);
            assert.ok(overflow <= 1, 'practice ' + lang + ' ' + width + 'px overflow ' + overflow);
          }
          assert.doesNotMatch(await page.innerText('#review-dialog'), /[{}]|undefined|NaN/);
        }
        await click('#review-approve');
        await awaitReceipt();
        assert.deepEqual([submits, sim.rpc.calls.send.length], [2, sent + 1]);
        assert.match(await page.innerText('#result .fee-parts'), /paid by this demo[\s\S]*quoted at about 21\sXLM/i);
        // what the transaction did, in the same card: not a cent more than arrived
        const did = (await page.innerText('#result .result-fx')).replace(/\u00a0/g, ' ');
        assert.match(did, /USDC delivered\s+0\.99987 USDC/);
        assert.doesNotMatch(did, /1\.00 USDC/);
        // the log has the whole way, each line with its time
        const log = await page.locator('#timeline > li').evaluateAll((lis) => lis.map((li) => [li.querySelector('.title').textContent, !!li.querySelector('time')]));
        assert.deepEqual(log.slice(0, 4), [['Address made in this tab', true], ['1 USDC burned on Base Sepolia', true], ['Circle signed the transfer', true], ['Ready to receive', true]]);
        assert.equal(await page.locator('#timeline > li:nth-child(2) a').getAttribute('href'), 'https://sepolia.basescan.org/tx/' + burn.hash);
        assert.equal(await page.locator('#result .disclosure').count(), 0, 'a real transfer is not called a rehearsal');
        // Landed: nothing is waiting for this key any more, so starting over does not ask.
        assert.equal(await page.inputValue('#burn-hash'), '');
        await page.locator('#result .result-next .btn-primary').click();
        await page.waitForFunction((k) => document.getElementById('pubkey').textContent !== k, fresh);
        assert.equal(await page.locator('#newkey-dialog[open]').count(), 0);
        assert.equal(base.burns.length, 1);
        console.log('PASS practice · after a rehearsal, one click, one burn on a fake Base Sepolia, Circle\'s answer checked, the network fee shown as paid by the demo in five languages, one simulated landing');
        continue;
      }
      if (mode === 'practice-wallet') {
        // The tab's own address waits for a burn while the visitor's wallet is connected, and is found again.
        sim.rpc.st.recordFee = 909_249;
        sim.rpc.st.enforceFee = 135_229;
        const step = async (ms = 3000) => {
          await sim.clock.runUntil(sim.clock.now() + ms);
          await page.waitForTimeout(200);
        };
        /** What closing the tab would do: whether the page asks first. */
        const asksBeforeLeaving = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
        const focus = () => page.evaluate(() => document.activeElement.id);
        assert.equal(await asksBeforeLeaving(), false);
        await click('#tab-circle');
        const burned = base.delivered.length;
        await click('#practice-send');
        await page.waitForSelector('#practice-steps [data-line="1"] a');
        await click('#tab-rehearsal');
        await page.evaluate(() => { window.testVarial.mode = 'ok'; });
        await click('#use-wallet');
        await page.waitForFunction((k) => document.getElementById('pubkey').textContent !== k, pubkey);
        assert.equal(await page.inputValue('#burn-hash'), '');
        assert.equal(await asksBeforeLeaving(), true, 'the key that burn needs is in this tab');
        // back at that address the page follows its burn again, where the visitor can see it
        await click('#new-key');
        assert.equal(await page.locator('#pubkey').textContent(), pubkey);
        await page.waitForSelector('#practice-steps [data-line="1"] a');
        assert.equal(await page.locator('#tab-circle').getAttribute('aria-selected'), 'true');
        // a rehearsal meanwhile: its result leads to the burn under way, then to step 3, never to nothing
        await click('#tab-rehearsal');
        await step();
        await click('#send-rehearsal');
        await click('#land');
        await awaitReceipt();
        const next = page.locator('#result .result-next .btn').first();
        assert.match(await next.innerText(), /Now try it with test USDC from Circle/);
        await next.click();
        assert.equal(await focus(), 'practice-steps');
        base.mine();
        const burn = base.burns.find((b) => b.recipient === pubkey);
        iris.attest(burn.hash, burnMessage({ recipient: pubkey, sender: demoKey.address, forwarderHex: PINNED.instances.circle.forwarderHex }));
        for (let i = 0; i < 40 && !await page.locator('#practice-steps [data-line="3"][data-state="done"]').count(); i++) await step();
        await click('#tab-rehearsal');
        await next.click();
        assert.equal(await focus(), 'circle-land');
        assert.deepEqual([new Set(base.delivered.slice(burned).map((d) => d.hash)).size, base.burns.filter((b) => b.recipient === pubkey).length], [1, 1]);
        console.log('PASS practice-wallet · a burn for the tab\'s own address stays guarded behind a connected wallet and is followed again in view; the way from a rehearsal\'s result keeps the focus');
        continue;
      }
      if (mode === 'recover') {
        sim.rpc.st.recordFee = 1_400_000_000;
        sim.rpc.st.enforceFee = 520_000_000;
        const sent = sim.rpc.calls.send.length;
        const message = circleMessageHex(pubkey, 5_000_000n);
        await click('#tab-circle');
        assert.match(await page.innerText('#land-hint'), /Paste the message and the attestation first/);
        // Too small, and anyone can submit it: the panel says what is needed and not to put it aside.
        await page.fill('#circle-message', openMessageHex(pubkey, 100_000n));
        await page.fill('#circle-attestation', CIRCLE_ATT);
        await click('#circle-land');
        await page.waitForSelector('#alert:not([hidden])');
        assert.match(await page.innerText('#alert'), /the minimum is [\d.]+ USDC[\s\S]*Anyone can submit this message, so do not put it aside/);
        assert.doesNotMatch(await page.innerText('#alert'), /Receive it now|retry the same message/);
        assert.equal(submits, 0);
        await sim.clock.runUntil(sim.clock.now() + 5000);
        await page.fill('#circle-message', message);
        await page.fill('#circle-attestation', CIRCLE_ATT);
        await click('#circle-land');
        await click('#review-approve');
        await page.waitForSelector('#alert:not([hidden])');
        assert.match(await page.innerText('#alert'), /earlier approval/);
        assert.match(await page.innerText('#alert'), /retry the same message/);
        assert.equal(await page.locator('#alert .alert-actions button').count(), 0);
        assert.equal(sim.rpc.calls.send.length, sent);
        assert.equal(submits, 1);
        // When the cost falls, the same attested bytes still work.
        sim.rpc.st.recordFee = 909_249;
        sim.rpc.st.enforceFee = 135_229;
        await sim.clock.runUntil(sim.clock.now() + 5000);
        assert.equal(await page.inputValue('#circle-message'), message);
        assert.equal(await page.inputValue('#circle-attestation'), CIRCLE_ATT);
        await click('#circle-land');
        await click('#review-approve');
        await awaitReceipt();
        assert.equal(submits, 2);
        assert.equal(sim.rpc.calls.send.length, sent + 1);
        console.log('PASS recovery · an open message too small to land, no second burn prompt, original Circle bytes preserved, one simulated landing after fees fall');
        continue;
      }
      if (mode.startsWith('trial')) {
        // The deposit tried in other ways first. Every answer is the RPC's; the main button waits for none of them.
        const circle = mode === 'trial-circle';
        const code = circle ? 'USDC' : 'TESTUSD';
        const land = circle ? '#circle-land' : '#land';
        const sent = sim.rpc.calls.send.length;
        const said = (sel) => page.locator(sel + ' > li').evaluateAll((lis) => lis.map((li) => [li.querySelector('.outcome')?.textContent ?? '', ...[...li.querySelectorAll('div > p:not(.trial-at)')].map((p) => p.textContent)].map((t) => t.replace(/[\u00a0\u2060]/g, (c) => (c === '\u00a0' ? ' ' : '')))));
        const settled = () => page.waitForFunction(() => !document.getElementById('trial-try').disabled && !document.querySelector('.tries li.asking'));
        /** A try as a visitor makes it; how many simulations the page asked for. */
        const press = async (sel) => {
          const before = sim.publicRpc.calls.length;
          await click(sel);
          await settled();
          return sim.publicRpc.calls.length - before;
        };
        assert.ok(await page.locator('#trial').isHidden(), 'nothing to try before there is a deposit');
        if (circle) {
          await click('#tab-circle');
          await page.fill('#circle-message', circleMessageHex(pubkey));
          await page.fill('#circle-attestation', CIRCLE_ATT.slice(0, 40));
          assert.ok(await page.locator('#trial').isHidden(), 'half an attestation is not asked about');
          await page.fill('#circle-attestation', CIRCLE_ATT);
        } else {
          await page.fill('#rehearsal-amount', '25');
          await click('#send-rehearsal');
        }
        // by itself, without a click and without the relayer: the forwarder alone
        await page.waitForSelector('#trial-alone > li.refused');
        assert.deepEqual(await said('#trial-alone'), [['Refused', 'Without Grubstake: ' + (circle ? 'Circle’s' : 'the mock') + ' forwarder on its own', 'This address has no ' + code + ' trustline, so the forwarder can’t deliver to it.', 'The button above opens what is missing in the same transaction, so your deposit can arrive.']]);
        // the word opens the glossary entry the first screen uses
        await click('#trial-alone button.word');
        await page.waitForSelector('#tip-trustline:popover-open');
        await page.keyboard.press('Escape');
        assert.match(await page.locator('#trial-alone .trial-raw').textContent(), /Error\(Contract, #13\).*trustline entry is missing for account/);
        assert.deepEqual([prepares, submits], [0, 0], 'the relayer is not asked for it');
        assert.ok(await page.locator(land).isEnabled());
        assert.equal(await page.locator('#trial .btn-primary').count(), 0, 'the deposit keeps the one black button');
        assert.match(await page.innerText('#trial'), /simulates each try on the public testnet\. Nothing is written to the ledger/);
        assert.ok(await page.locator('#trial-back').isHidden(), 'the button is still in sight');
        // the relayer takes twice the signed fee; the same with the signed number stands above it, to compare
        await page.focus('#trial-twice');
        await page.keyboard.press('Enter');
        await page.waitForSelector('#trial-tries > li:nth-child(2)');
        await settled();
        assert.deepEqual([prepares, submits], [1, 0]);
        const quoted = sim.rpc.calls.simulate.filter((x) => x === 'record').length;
        assert.equal(await page.evaluate(() => document.activeElement.id), 'trial-tries', 'the pressed button is gone: the keyboard goes on from the answers');
        assert.deepEqual(await said('#trial-tries'), [
          ['Would arrive', 'The fee you signed for, 0.2438 ' + code, 'This is the number in your signature.'],
          ['Refused', 'The relayer takes 0.4876 ' + code, 'Your signature is for 0.2438 ' + code + ', not for 0.4876 ' + code + '.'],
        ]);
        assert.match(await page.locator('#trial-live').textContent(), /^Refused: Your signature is for/);
        // any other number, one ten-millionth less included; the signed one arrives; no number is no try
        assert.equal(await page.inputValue('#trial-fee'), '0.4876');
        // the newest try stands right under the signed one; a decimal comma counts as the point
        for (const [typed, outcome, fee] of [['0.2437999', 'Refused', '0.2437999'], ['0', 'Refused', '0.00'], ['0,31', 'Refused', '0.31'], ['0.2438', 'Would arrive', '0.2438']]) {
          await page.fill('#trial-fee', typed);
          assert.equal(await press('#trial-try'), 1, typed);
          const [control, newest] = await said('#trial-tries');
          assert.equal(control[1], 'The fee you signed for, 0.2438 ' + code);
          assert.deepEqual(newest.slice(0, 2), [outcome, 'The relayer takes ' + fee + ' ' + code], typed);
        }
        for (const typed of ['', 'all of it', '0.12345678', '-1', '1,234']) {
          await page.fill('#trial-fee', typed);
          assert.equal(await press('#trial-try'), 0, typed);
          assert.equal(await page.innerText('#trial-fee-error'), 'Use a number with a point for decimals, and at most seven of them.', typed);
          assert.deepEqual(await page.evaluate(() => [document.activeElement.id, document.getElementById('trial-fee').getAttribute('aria-invalid')]), ['trial-fee', 'true']);
        }
        assert.equal(await press('#trial-elsewhere'), 1);
        const [, other] = await said('#trial-tries');
        assert.deepEqual([other[0], other[2]], ['Refused', 'Your signature names the relayer ' + PINNED.instances[circle ? 'circle' : 'rehearsal'].relayer.replace(/^(.{4}).*(.{4})$/, '$1…$2') + ', and nobody else can use it.']);
        assert.deepEqual([prepares, submits], [1, 0], 'one quote is enough for every try');
        assert.equal(sim.rpc.calls.send.length, sent, 'nothing was sent to the network');
        for (const lang of ['es', 'pt-BR', 'zh-CN', 'zh-TW', 'en']) {
          await page.selectOption('#lang-select', lang);
          for (const width of [320, 390, 768, 1440]) {
            await resize(width);
            const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
            assert.ok(over <= 1, 'tries ' + lang + ' ' + width + 'px overflow ' + over);
          }
          assert.doesNotMatch(await page.innerText('#trial'), /[{}]|undefined|NaN|trial\./);
        }
        // the public RPC goes away: nobody answered, which is no verdict, and the deposit goes through without it
        rpcAnswers = false;
        await page.fill('#trial-fee', '0.3');
        await press('#trial-try');
        assert.deepEqual((await said('#trial-tries'))[1], ['Not checked', 'The relayer takes 0.30 ' + code, 'The public testnet RPC gave no usable answer. Your deposit does not depend on it.']);
        assert.doesNotMatch(await page.innerText('#trial-tries > li.unknown'), /testnet’s own words/i, 'what the browser says about it is not the testnet speaking');
        // back to the deposit's own button, by its name
        assert.equal((await page.innerText('#trial-back')).replace(/\s+/g, ' '), 'Back to “' + (await page.innerText(land)).replace(/\s+/g, ' ').trim() + '”');
        await click('#trial-back');
        assert.equal(await page.evaluate(() => document.activeElement.id), land.slice(1));
        await click(land);
        if (circle) {
          await page.waitForSelector('#review-dialog[open]');
          assert.ok(await page.locator('#trial').isHidden(), 'out of the way while the deposit runs');
          assert.equal(await page.locator('#review-summary .sum-row.fee .amt').getAttribute('aria-label').then((t) => parseFloat(t)), 0.2438);
          await click('#review-approve');
        }
        await awaitReceipt();
        assert.deepEqual([prepares, submits, sim.rpc.calls.send.length], [2, 1, sent + 1]);
        assert.equal(sim.rpc.calls.simulate.filter((x) => x === 'record').length, quoted, 'the deposit was answered with the quote the tries were signed for');
        // the receipt keeps what testnet had answered before; what nobody answered is not on it
        const before = await page.locator('#result .tried li').evaluateAll((lis) => lis.map((li) => li.querySelector('b').textContent));
        assert.deepEqual(before, ['Refused', 'Would arrive', 'Refused', 'Refused']);
        assert.match(await page.innerText('#result .tried'), /Tried before the deposit, simulated on testnet/i);
        assert.doesNotMatch(await page.innerText('#result .tried'), /Not checked/);
        const effects = await page.locator('#result a[href*="/effects"]').getAttribute('href');
        const hash = (await page.locator('#result a[href*="/tx/"]').first().getAttribute('href')).match(/[0-9a-f]{64}/)[0];
        assert.equal(effects, 'https://horizon-testnet.stellar.org/transactions/' + hash + '/effects?limit=50');
        // a reload shows the same receipt, its boxes and amounts read again. The fake ledger keeps no new accounts.
        const card = () => page.locator('#result').evaluate((e) => e.innerText.replace(/\s+/g, ' ').trim());
        sim.horizon.accounts.set(pubkey, horizonAccount(pubkey, { lines: [[PINNED.instances[circle ? 'circle' : 'rehearsal'].asset, '24.7562']] }));
        const was = await card();
        rpcAnswers = true;
        await sim.clock.runUntil(sim.clock.now() + 5000);
        await page.reload({ waitUntil: 'networkidle' });
        await page.waitForSelector('#result .did .x:not(.none):not(.blank)');
        const now = await card();
        for (const part of ['Would arrive', '24.7562', '0.2438', '0.0500000']) assert.ok(was.includes(part) && now.includes(part), part + ' in ' + now);
        assert.equal(await page.locator('#pubkey').textContent(), pubkey);
        assert.equal(await page.locator('#result .did .x:not(.none):not(.blank)').count(), 5);
        assert.ok(await page.locator('#trial').isHidden());
        assert.deepEqual([prepares, submits], [2, 1], 'the receipt is read, not made again');
        // a new address starts without it, and a reload does not bring the old one back
        await page.locator('#result .result-next .btn-primary').click();
        await page.reload({ waitUntil: 'networkidle' });
        assert.notEqual(await page.locator('#pubkey').textContent(), pubkey);
        assert.equal(await page.locator('#result a[href*="/tx/"]').count(), 0);
        if (!circle) {
          // the quote the tries were signed for has run out, and the next one is another fee: its receipt leaves them out
          await page.fill('#rehearsal-amount', '25');
          await click('#send-rehearsal');
          await page.waitForSelector('#trial-alone > li.refused');
          await click('#trial-twice');
          await page.waitForSelector('#trial-tries > li:nth-child(2)');
          await settled();
          const [, was] = /^The fee you signed for, (0\.\d+) TESTUSD$/.exec((await said('#trial-tries'))[0][1]);
          sim.rpc.st.recordFee *= 3;
          sim.rpc.st.enforceFee *= 3;
          await sim.clock.runUntil(sim.clock.now() + 600_000);
          await click(land);
          await awaitReceipt();
          assert.ok(!(await page.innerText('#result')).includes(was), 'another fee than ' + was + ' was signed for the deposit');
          assert.deepEqual(await page.locator('#result .tried li b').allTextContents(), ['Refused'], 'only the forwarder alone, which no fee concerns');
          sim.rpc.st.recordFee /= 3;
          sim.rpc.st.enforceFee /= 3;
        }
        console.log('PASS', mode, '· the forwarder alone, twice the fee, other numbers, another relayer, no answer, five languages, four widths, one quote, one simulated landing, its receipt after a reload' + (circle ? '' : ', and none of the tries of a quote that ran out'));
        continue;
      }
      if (mode === 'surge') {
        // The network's cost steps up between the quote (21 XLM) and the signature: the signed
        // simulation asks 52 XLM, and 5 TESTUSD cannot cover that at $0.12/XLM.
        const sent = sim.rpc.calls.send.length;
        sim.rpc.st.recordFee = 1_400_000_000;
        sim.rpc.st.enforceFee = 520_000_000;
        await page.fill('#rehearsal-amount', '5');
        await click('#send-rehearsal');
        await click('#land');
        await page.waitForSelector('#alert:not([hidden])');
        assert.match(await page.innerText('#alert'), /earlier approval/);
        // it is said in step 2, under the button that asks for another rehearsal; step 3 waits
        assert.equal(await page.locator('#step-2 .step-actions + #alert').count(), 1);
        assert.equal(await page.locator('#step-3').getAttribute('data-state'), 'upcoming');
        assert.ok(await page.locator('#progress').isHidden() && await page.locator('#receipt').isHidden());
        assert.doesNotMatch(await page.innerText('#timeline'), /Nothing was signed or sent/);
        assert.equal(submits, 1);
        assert.equal(sim.rpc.calls.send.length, sent);
        await click('#alert .alert-actions button');
        await page.waitForSelector('#land:enabled');
        assert.equal(await page.inputValue('#rehearsal-amount'), '17');
        await click('#rehearsal-limits summary');
        await page.fill('#rehearsal-max-fee', '5');
        await click('#land');
        await click('#review-approve');
        await page.waitForSelector('#alert:not([hidden])');
        // The refusal gives the new fee and the limit, and its button leads to the limit's field.
        assert.match(await page.innerText('#alert'), /The fee would be above your limit\.\s+The fee would be\s+8\.0420039\sTESTUSD\s+Your limit\s+5\.00\sTESTUSD/);
        assert.equal(await page.locator('#requote-dialog[open]').count(), 0);
        assert.equal(submits, 2);
        assert.equal(sim.rpc.calls.send.length, sent);
        await sim.clock.runUntil(sim.clock.now() + 5000);
        await click('#alert .alert-actions button');
        assert.equal(await page.evaluate(() => document.activeElement.id), 'rehearsal-max-fee');
        await page.fill('#rehearsal-max-fee', '10');
        // The same message can be reviewed again. Within the new limit, the higher fee is asked about.
        await click('#land');
        await click('#review-approve');
        await page.waitForSelector('#requote-dialog[open]');
        const asked = await page.innerText('#requote-summary');
        assert.match(asked, /8\.0420039\s+TESTUSD/);
        assert.ok(await page.locator('#requote-dialog [data-disclosure]').isVisible(), 'a rehearsal, said in the dialog');
        await keepBeforeApprove(page, '#requote-dialog', 're-quote');
        assert.match(asked, /plus 1\.6\sXLM/);
        assert.match(asked, /storage rent is unusually high/); // 65 XLM of network fee
        assert.equal(await page.locator('#requote-body > p').count(), 1, 'the question is one paragraph');
        assert.doesNotMatch(asked, /%/);
        assert.equal(sim.rpc.calls.send.length, sent);
        // Model a background tab whose 60 s timer hasn't fired yet.
        await page.evaluate(() => { const later = performance.now() + 61_000; performance.now = () => later; });
        await click('#requote-actions .btn-primary');
        await page.evaluate(() => { delete performance.now; });
        await page.waitForSelector('#land:enabled');
        assert.equal(sim.rpc.calls.send.length, sent);
        assert.equal(submits, 3);
        assert.match(await page.innerText('#land-hint'), /The new quote closed after 60 seconds\. Nothing was signed for it or sent\./);
        await sim.clock.runUntil(sim.clock.now() + 5000);
        await click('#land');
        await click('#review-approve');
        await page.waitForSelector('#requote-dialog[open]');
        assert.equal(submits, 4);
        await sim.clock.runUntil(sim.clock.now() + 5000);
        await click('#requote-actions .btn-primary');
        await awaitReceipt();
        assert.equal(sim.rpc.calls.send.length, sent + 1);
        assert.match(await page.innerText('#result .result-sum'), /plus 1\.6\sXLM/i);
        assert.match(await page.innerText('#result .fee-parts'), /storage rent is unusually high/);
        console.log('PASS surge · a cost step after the quote, fee limit stop, the new terms with the rent note, stale approval stop, one simulated landing');
        continue;
      }
      if (mode === 'rehearsal') {
        for (const lang of ['es', 'pt-BR', 'zh-CN', 'zh-TW', 'en']) {
          await page.selectOption('#lang-select', lang);
          await page.waitForFunction((l) => document.documentElement.lang === l, lang);
          for (const width of [320, 390, 768, 1440]) {
            await resize(width);
            const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
            assert.ok(overflow <= 1, lang + ' ' + width + 'px page overflow ' + overflow);
          }
        }
        await page.setViewportSize({ width: 360, height: 800 });
        assert.deepEqual([prepares, submits], [0, 0]);
        console.log('PASS page · five languages, four widths, no overflow, no prepare or submit');
      }
      if (mode === 'circle') {
        await click('#tab-circle');
        await page.fill('#circle-message', circleMessageHex(pubkey));
        await page.fill('#circle-attestation', CIRCLE_ATT);
      } else {
        await page.fill('#rehearsal-amount', '25');
        await click('#send-rehearsal');
      }
      await click('#' + mode + '-limits summary');
      assert.equal(await field('max-percent').count(), 0); // the SDK keeps this limit; the page does not ask for it
      await field('min-net').fill('1.00000001');
      await click(button);
      await page.waitForSelector('#alert:not([hidden])');
      assert.equal(await field('min-net').getAttribute('aria-invalid'), 'true');
      assert.equal(await page.evaluate(() => document.activeElement.id), mode + '-min-net');
      assert.equal(prepares, 0);
      await field('min-net').fill('25');
      await click(button);
      const refused = async (title, rows) => {
        await page.locator('#alert .alert-title', { hasText: title }).waitFor();
        const said = await page.locator('#alert .alert-rows').evaluate((dl) => [...dl.children].map((c) => c.textContent.replace(/\u00a0/g, ' ')));
        assert.deepEqual(said, rows);
      };
      const code = mode === 'circle' ? 'USDC' : 'TESTUSD';
      await refused('You would keep less than your minimum.', ['You would keep', '24.7562 ' + code, 'Your minimum', '25.00 ' + code]);
      assert.equal(prepares, 1);
      assert.equal(submits, 0);
      // The button in the refusal opens the limits again and puts the cursor in the one that was missed.
      await page.locator('#' + mode + '-limits').evaluate((d) => { d.open = false; });
      await click('#alert .alert-actions button');
      assert.equal(await page.evaluate(() => document.activeElement.id), mode + '-min-net');
      await field('min-net').fill('20');
      await field('max-fee').fill('0');
      await click(button);
      await refused('The fee would be above your limit.', ['The fee would be', '0.2438 ' + code, 'Your limit', '0.00 ' + code]);
      assert.equal(prepares, 2);
      assert.equal(submits, 0);
      await field('max-fee').fill('2');
      if (mode === 'circle') {
        // The first quote always needs approval on the Circle path, even with empty inputs.
        await field('min-net').fill('');
        await field('max-fee').fill('');
      }
      await click(button);
      await page.waitForSelector('#review-dialog[open]');
      assert.match(await page.innerText('#review-summary'), /24\.\d+\s+(?:TESTUSD|USDC)/);
      assert.match(await page.innerText('#review-summary'), /plus 1\.6\sXLM/);
      // the fee in two parts that add up to it: the XLM the visitor keeps, and what the deposit costs, with its own two
      const parts = await page.locator('#review-summary .sum-parts > div').evaluateAll((rows) => rows.map((r) => [...r.children].map((c) => c.textContent.replace(/\u00a0/g, ' '))));
      assert.deepEqual(parts, [['1.6 XLM you buy and keep The network holds 1.5 XLM of it as the account’s reserve.', '0.1920000'], ['What it costs', '0.0518000'], ['Network fee (quoted, 0.015 XLM)', '0.0018000'], ['Service fee', '0.0500000']]);
      assert.doesNotMatch(await page.innerText('#review-summary'), /%/);
      assert.ok((await page.innerText('#review-summary')).includes(pubkey.slice(0, 4) + '…' + pubkey.slice(-4)));
      assert.match(await page.locator('#review-detail').textContent(), new RegExp(pubkey));
      assert.ok((await page.locator('#review-detail').textContent()).includes(PINNED.instances[mode].contract));
      assert.ok((await page.locator('#review-detail').textContent()).includes(PINNED.network));
      // the points of the three amounts stand in one line
      const points = await page.locator('#review-summary .amt b').evaluateAll((bs) => bs.map((b) => Math.round(b.getBoundingClientRect().left)));
      assert.deepEqual([points.length, new Set(points).size], [3, 1], 'the decimal points: ' + points);
      // a rehearsal is called one where it is approved; Circle's is not
      assert.equal((await page.innerText('#review-dialog')).includes('Test token and mock forwarder, not Circle.'), mode === 'rehearsal');
      await keepBeforeApprove(page, '#review-dialog', mode + ' review');
      assert.equal(submits, 0);
      await page.keyboard.press('Escape');
      // The visitor's own stop: a grey step and a hint next to the button, no error panel.
      await page.getByText(/You stopped at the review/).first().waitFor();
      assert.equal(await page.locator('#timeline > li:last-child').getAttribute('class'), 'skip stop');
      await page.waitForSelector(button + ':enabled');
      assert.ok(await page.locator('#alert').isHidden());
      assert.match(await page.innerText('#land-hint'), /Stopped before the deposit was sent/);
      assert.equal(submits, 0);
      assert.equal(await page.locator('#pubkey').textContent(), pubkey);
      if (mode === 'rehearsal') {
        await field('min-net').fill('');
        await field('max-fee').fill('');
        await page.check('#preview-quote');
      }
      for (const lang of ['zh-TW', 'zh-CN', 'es', 'pt-BR', 'en']) {
        await page.selectOption('#lang-select', lang);
        await click(button);
        await page.waitForSelector('#review-dialog[open]');
        await click('#review-dialog summary');
        for (const width of [320, 390, 768, 1440]) {
          await resize(width);
          const overflow = await page.locator('#review-dialog').evaluate((e) => e.scrollWidth - e.clientWidth);
          assert.ok(overflow <= 1, mode + ' ' + lang + ' ' + width + 'px overflow ' + overflow);
        }
        assert.doesNotMatch(await page.innerText('#review-dialog'), /[{}]|undefined|NaN/);
        if (lang === 'en') break;
        await click('#review-stop');
        await page.waitForSelector(button + ':enabled');
        assert.equal(submits, 0);
        // the page behind it, with the quote in step 3
        for (const width of [320, 360]) {
          await resize(width);
          const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
          assert.ok(over <= 1, mode + ' ' + lang + ' ' + width + 'px page overflow ' + over);
        }
        await sim.clock.runUntil(sim.clock.now() + 1000);
      }
      await click('#review-approve');
      await page.waitForFunction(() => document.querySelector('#result a[href*="/tx/"]') || !document.querySelector('#alert').hidden);
      assert.equal(submits, 1);
      assert.ok(await page.locator('#result a[href*="/tx/"]').count());
      // the blank slip's five boxes, in its words, crossed; and the one next step is the only black button of the form
      assert.deepEqual(await page.locator('#result .did .fx-title').allTextContents(), ['Account opened', 'Signature checked', 'Trustline opened', mode === 'circle' ? 'USDC delivered' : 'Test token delivered', 'Relayer paid back']);
      assert.equal(await page.locator('#result .did .x:not(.none):not(.blank)').count(), 5);
      assert.equal(await page.locator('#try-panel .btn-primary:visible').count(), 1);
      for (const width of [320, 360, 768, 1440]) {
        await resize(width);
        const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        assert.ok(over <= 1, mode + ' ' + width + 'px receipt overflow ' + over);
      }
      // the rehearsal's receipt carries its label, word for word; Circle's does not
      assert.equal((await page.innerText('#result')).includes('Test token and mock forwarder, not Circle.'), mode === 'rehearsal');
      assert.ok(sim.publicRpc.calls.some((c) => c.method === 'simulateTransaction'));
      console.log('PASS', mode, '· invalid input, least kept and highest fee, retry, Escape, stop, five languages, four widths, one simulated approval');
    } catch (error) {
      console.error('Ledger sends', sim.rpc.calls.send.length, 'Recent messages', sim.logs.slice(-4));
      console.error(await page.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 2)
        .slice(0, 5).map((e) => [e.id || e.className, e.getBoundingClientRect().right, innerWidth])));
      console.error(mode, { prepares, submits, failures, status: await page.locator('#status').textContent(),
        alert: (await page.locator('#alert').textContent()).slice(0, 500) });
      throw error;
    } finally {
      await ctx.close();
    }
  }
  assert.deepEqual(failures, []);
} finally {
  plain.close();
  funded.close();
  wrongWays.close();
  await browser.close();
  rmSync(root, { recursive: true, force: true });
}
