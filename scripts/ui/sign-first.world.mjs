// The world of the "Sign first" browser checks and pictures: a relayer on fakes (Stellar's ledger and Horizon, Base Sepolia,
// Circle), served on a loopback port, and a browser whose every other request is answered from the same fakes. Nothing
// leaves this machine; the keys are test values, on no network. The world outlives the relayer on it: restart() is a real
// one, its memory gone and the chains as they were.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { evmKey } from '../../apps/relayer/practice.mjs';
import { createRelayer, makePriceSource } from '../../apps/relayer/server.mjs';
import { fakeHorizon, fakePublicRpc, fakeRpc, horizonAccount, horizonTxRecord, landingEffects } from '../../apps/relayer/test/fakes.mjs';
import { burnMessage, fakeBase, fakeIris } from '../../apps/relayer/test/fake-base.mjs';
import { DEPLOYMENTS, SIGN_FIRST, circleKp, rehearsalKp, signFirstPinned, virtualClock, withSignFirst } from '../../apps/relayer/test/sim.mjs';
import { hex } from '../../packages/sdk/src/message.mjs';
import { MAINNET_USDC_ISSUER } from '../../packages/sdk/src/quote.mjs';

const require = createRequire(import.meta.url);
const KEY = evmKey(`0x${'6e'.repeat(32)}`);
export const VISITOR = `0x${'7a'.repeat(20)}`; // somebody's own EVM address
const FWD_HEX = hex(StrKey.decodeContract(DEPLOYMENTS.landing.forwarder));
const ASSET = { circle: DEPLOYMENTS.landing.usdc_asset, rehearsal: DEPLOYMENTS.mock_rehearsal.test_token_asset };
export const PINNED = signFirstPinned();

/** playwright-core and a browser, or null with the reason said. */
export async function launch(name) {
  let chromium;
  try {
    ({ chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core'));
  } catch {
    console.log(`${name} skipped: playwright-core is not installed (npm i --no-save playwright-core, or set PLAYWRIGHT_CORE).`);
    return null;
  }
  const executablePath = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((f) => f && existsSync(f));
  return chromium.launch({ headless: true, executablePath });
}

/**
 * `options`: createRelayer's; `pinned`: what the page is served as its pin (PINNED: with the sign-first contracts); `read`:
 * whether the relayer has read the demo wallet's balances already, as one that has run for a moment has.
 * Returns { clock, base, iris, horizon, rpc, app(), origin, landed, trust(address, instance), refuse(code), attest(burnTx, …),
 * pass(ms), restart(options), down(yes), close() }.
 */
export async function world({ options = {}, pinned = PINNED, base: baseOpts, read = true } = {}) {
  const clock = virtualClock(Date.UTC(2026, 11, 24, 9));
  const iso = () => new Date(clock.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const root = mkdtempSync(join(tmpdir(), 'grubstake-sign-'));
  const pinFile = join(root, 'deployment.mjs');
  writeFileSync(pinFile, `export const PINNED = ${JSON.stringify(pinned)};\n`);
  const w = { clock, pinFile, landed: [], logs: [], hits: [], mining: true };
  w.base = fakeBase({ wallet: KEY.address, ...baseOpts });
  w.iris = fakeIris({ domains: [0, 6] });
  w.horizon = fakeHorizon({ latestLedger: () => w.rpc.st.latestLedger });
  w.rpc = fakeRpc({
    deployments: withSignFirst(),
    paced: true,
    onLanded: (hash, landing, tx, at) => {
      const instance = [SIGN_FIRST.circle, DEPLOYMENTS.landing.contract].includes(landing.contractId) ? 'circle' : 'rehearsal';
      w.landed.push({ hash, ...landing, instance, ledger: at });
      w.horizon.addTx(horizonTxRecord(tx, { ledger: at, createdAt: iso() }), [landing.recipient]);
      w.horizon.effects.set(hash, landingEffects({ ...landing, relayer: tx.source, asset: ASSET[instance] }));
      w.trust(landing.recipient, instance);
    },
  });
  w.trust = (g, instance = 'circle') => {
    w.horizon.accounts.set(g, horizonAccount(g, { lines: [[ASSET[instance], '1.0000000']] }));
    w.rpc.st.trustlines.add(g);
    w.rpc.st.accounts.add(g);
  };
  let refusal = null;
  const simulate = w.rpc.simulateTransaction;
  w.rpc.simulateTransaction = async (...args) => (refusal ? { _parsed: true, id: '1', latestLedger: w.rpc.st.latestLedger, events: [], error: `HostError: Error(Contract, #${refusal})\n\nland_presigned` } : simulate(...args));
  /** Whether every simulation fails with this contract error, until it is null again. */
  w.refuse = (code) => (refusal = code);
  clock.every(5_000, () => w.rpc.closeLedger());
  clock.every(2_000, () => w.mining && w.base.mine());
  w.pass = (ms) => clock.runUntil(clock.now() + ms);
  /** Circle attests a burn: of the demo's wallet, or a visitor's with `sender`. */
  w.attest = (hash, { recipient, sender = KEY.address, nonce = hex(Keypair.random().rawPublicKey()), ...rest }) => w.iris.attest(hash, burnMessage({ recipient, sender, forwarderHex: FWD_HEX, nonce, ...rest }));

  let app = null;
  const boot = (more = {}) => {
    app = createRelayer({
      deployments: withSignFirst(),
      relayerKeypair: circleKp,
      rehearsalRelayerKeypair: rehearsalKp,
      rpcServer: w.rpc,
      fetchImpl: (u, i) => (w.base.handles(u) ? w.base : w.iris.handles(u) ? w.iris : w.horizon).fetchImpl(u, i),
      now: clock.now,
      sleep: clock.sleep,
      log: (m) => w.logs.push(m),
      priceSource: makePriceSource({ xlmUsd: '0.12' }),
      accountCacheMs: 0,
      autoTopUp: false,
      practice: { key: KEY },
      pinFile,
      ...options,
      ...more,
    });
  };
  boot();
  w.app = () => app;
  w.restart = async (more) => {
    app.offers?.stop();
    boot(more);
    await w.pass(2_000);
  };
  let isDown = false;
  /** Whether nobody answers under /api/. The page's own files are still there, as a language's texts must be. */
  w.down = (yes) => (isDown = yes);
  const server = createServer((req, res) => {
    w.hits.push(`${req.method} ${req.url}`);
    if (isDown && req.url.startsWith('/api/')) return req.socket.destroy();
    return app.handler(req, res);
  });
  await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok));
  w.origin = `http://127.0.0.1:${server.address().port}`;
  if (read) {
    await (await fetch(`${w.origin}/api/config`)).text(); // asks for them
    await w.pass(2_000);
    w.hits.length = 0;
  }
  w.close = () => {
    app.offers?.stop();
    clock.stop();
    server.close();
    server.closeAllConnections();
    rmSync(root, { recursive: true, force: true });
  };
  return w;
}

const book = {
  base: { asset_type: 'native' }, counter: { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: MAINNET_USDC_ISSUER },
  asks: [{ price: '0.1210000', price_r: { n: 121, d: 1000 } }],
  bids: [{ price: '0.1190000', price_r: { n: 119, d: 1000 } }],
};
/** Waits of a second and more go by this much faster in the page: its polling, not its layout. */
const FASTER = 20;

/**
 * A browser context on `w`: what the page asks elsewhere is answered from the fakes, anything unknown is a failure.
 * `storage`: 'blocked' (localStorage throws) or 'full' (it takes nothing). `failures`: where unexpected things are said.
 */
export async function visitor(browser, w, { failures, viewport = { width: 1440, height: 900 }, storage = null, deviceScaleFactor = 1, ...more } = {}) {
  const ctx = await browser.newContext({ viewport, reducedMotion: 'reduce', serviceWorkers: 'block', deviceScaleFactor, ...more });
  const publicRpc = fakePublicRpc(w.rpc);
  await ctx.route('**/*', async (route) => {
    const request = route.request();
    const u = new URL(request.url());
    if (u.origin === w.origin) return route.continue();
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'content-type': 'application/json' };
    if (request.method() === 'OPTIONS') return route.fulfill({ headers, status: 204 });
    if (u.hostname === 'horizon.stellar.org' && u.pathname === '/order_book') return route.fulfill({ headers, json: book });
    let response;
    if (u.hostname === 'soroban-testnet.stellar.org') response = await publicRpc.fetchImpl(u.origin, { body: request.postData() });
    else if (u.hostname === 'horizon-testnet.stellar.org') response = await w.horizon.fetchImpl(u.href);
    else {
      failures.push(`unexpected origin ${u.origin}`);
      return route.abort();
    }
    return route.fulfill({ headers, status: response.status, body: await response.text() });
  });
  await ctx.addInitScript((faster) => {
    const wait = window.setTimeout.bind(window);
    window.setTimeout = (f, ms, ...a) => wait(f, ms >= 1_000 && ms <= 60_000 ? ms / faster : ms, ...a);
  }, FASTER);
  if (storage) {
    await ctx.addInitScript((how) => {
      if (how === 'blocked') {
        Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('The operation is insecure.', 'SecurityError'); } });
      } else {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function setItem(k, v) {
          if (this === window.localStorage) throw new DOMException('full', 'QuotaExceededError');
          return set.call(this, k, v);
        };
      }
    }, storage);
  }
  /** `idle`: false for a page that goes on asking about a kept offer, which is never idle. */
  const open = async (path = '/?lang=en', { idle = true } = {}) => {
    const page = await ctx.newPage();
    page.setDefaultTimeout(8_000);
    page.on('pageerror', (e) => failures.push(e.message));
    page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && failures.push(m.text()));
    await page.goto(w.origin + path, { waitUntil: idle ? 'networkidle' : 'load' });
    await page.waitForSelector('#badge:not([data-i18n]):not(.wait)', { state: 'attached' });
    return page;
  };
  return { ctx, open, close: () => ctx.close() };
}
