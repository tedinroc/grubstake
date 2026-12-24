// Every state the "Sign first" tab can be in, by name, each reached the way a visitor reaches it (sign-first.world.mjs: fakes,
// no network). The browser checks go through them for texts and widths, and take the pictures from the same list.
import { Keypair } from '@stellar/stellar-sdk';
import { VISITOR, visitor, world } from './sign-first.world.mjs';

const STORE = 'grubstake.signfirst';
export const record = (page) => page.evaluate((k) => JSON.parse(localStorage.getItem(k)), STORE);
const txHash = (n) => `0x${n.toString(16).padStart(64, '0')}`;
/** Lets the relayer's time pass until `sel` is there. */
export async function passUntil(w, page, sel, { step = 2_000, tries = 80 } = {}) {
  for (let i = 0; i < tries; i++) {
    if (await page.locator(sel).first().isVisible()) return;
    await w.pass(step);
    await page.waitForTimeout(120); // the page asks every 100 ms (its 2 s, 20 times faster)
  }
  throw new Error(`${sel} did not come`);
}
/** The third tab, opened, with its first quote on offer. */
export async function openTab(page) {
  if ((await page.getAttribute('#tab-sign', 'aria-selected')) !== 'true') await page.click('#tab-sign');
  await page.waitForSelector('#sign-2 .step-actions .btn-primary:not([disabled]), #sign-2 .strong');
}
export async function askQuote(page, button = '#sign-2 .btn-primary') {
  await page.click(button);
  await page.waitForSelector('#sign-what, #sign-2 .alert-panel');
}
export async function signIt(page) {
  await page.click('#sign-2 .btn-primary');
  await page.waitForSelector('#sign-2 details');
}
/** From the tab to a signed offer. */
export async function toSigned(page, button) {
  await openTab(page);
  await askQuote(page, button);
  await signIt(page);
}
/** Presses "Send me 1 test USDC" and waits for its burn. */
export async function toBurned(w, page) {
  await page.click('#sign-3 .btn-primary');
  await passUntil(w, page, '#sign-lines a[href*="basescan"]');
  await passUntil(w, page, '#sign-lines li:nth-child(1)[data-state="done"]');
}
/** Gives the relayer the visitor's own transfer. */
export async function ownTransfer(page, n = 7) {
  const fold = page.locator('#sign-3 details.fold');
  if (!(await fold.getAttribute('open').then((x) => x !== null))) await page.click('#sign-3 details.fold > summary');
  await page.fill('#sign-hash', txHash(n));
  await page.click('#sign-3 .hash-row .btn');
}
const SOMEBODY = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(77)).publicKey();
const PRACTICE_OFF = { practice: null };

/** name -> [options of the world and the visitor, how to get there from the open page; the page, when it is another one then]. */
export const STATES = {
  start: [{}, async ({ page }) => openTab(page)],
  'start-rehearsal': [{ options: PRACTICE_OFF }, async ({ page }) => openTab(page)],
  quoted: [{}, async ({ page }) => (await openTab(page), askQuote(page))],
  'quoted-rehearsal': [{ options: PRACTICE_OFF }, async ({ page }) => (await openTab(page), askQuote(page))],
  'quote-refused': [{}, async ({ page, w }) => {
    await openTab(page);
    w.down(true);
    await askQuote(page);
  }],
  signed: [{}, async ({ page }) => toSigned(page)],
  'signed-rehearsal': [{ options: PRACTICE_OFF }, async ({ page }) => toSigned(page)],
  'signed-own': [{ options: PRACTICE_OFF }, async ({ page }) => toSigned(page, '#sign-2 .btn-ghost')],
  yourself: [{}, async ({ page }) => (await toSigned(page), page.click('#sign-3 details.fold > summary'))],
  sending: [{}, async ({ page, w }) => {
    await toSigned(page);
    w.mining = false;
    await page.click('#sign-3 .btn-primary');
    await page.waitForSelector('.sign-close');
  }],
  burned: [{}, async ({ page, w }) => (await toSigned(page), toBurned(w, page))],
  'own-transfer': [{ options: PRACTICE_OFF }, async ({ page }) => {
    await toSigned(page, '#sign-2 .btn-ghost');
    await ownTransfer(page);
    await page.waitForSelector('.sign-close');
  }],
  lost: [{}, async ({ page, w }) => {
    await toSigned(page);
    await toBurned(w, page);
    w.down(true);
    await page.waitForSelector('#sign-lines li[data-state="stopped"]');
  }],
  paused: [{}, async ({ page, w }) => {
    await toSigned(page);
    await toBurned(w, page);
    await page.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 46 * 60_000; });
    await page.waitForSelector('.sign-close .btn-primary');
  }],
  arrived: [{}, async ({ page, w }) => {
    await toSigned(page);
    await toBurned(w, page);
    w.attest((await record(page)).burnTx, { recipient: (await record(page)).offer.recipient });
    await passUntil(w, page, '#sign-result .done');
    await page.waitForSelector('#sign-result .fee-parts');
  }],
  'reopened-on-its-way': [{}, async ({ page, w, v, lang }) => {
    await toSigned(page);
    await toBurned(w, page);
    await page.close();
    const again = await v.open(`/?lang=${lang}`, { idle: false });
    await again.waitForSelector('.sign-close');
    return again;
  }],
  'reopened-arrived': [{}, async ({ page, w, v, lang }) => {
    await toSigned(page);
    await toBurned(w, page);
    w.attest((await record(page)).burnTx, { recipient: (await record(page)).offer.recipient });
    await page.close();
    await w.pass(60_000);
    const again = await v.open(`/?lang=${lang}`);
    await again.waitForSelector('#sign-result .fee-parts');
    return again;
  }],
  'arrived-rehearsal': [{ options: PRACTICE_OFF }, async ({ page, w }) => {
    await toSigned(page);
    await page.click('#sign-3 .btn-primary');
    await passUntil(w, page, '#sign-result .done');
  }],
  'not-kept': [{ storage: 'blocked' }, async ({ page }) => toSigned(page)],
  'not-kept-burned': [{ storage: 'blocked' }, async ({ page, w }) => (await toSigned(page), toBurned(w, page))],
  'failed-burn': [{}, async ({ page, w }) => {
    await toSigned(page);
    w.base.st.revertBurns = true;
    await page.click('#sign-3 .btn-primary');
    await passUntil(w, page, '#sign-3 .alert-panel');
  }],
  'failed-not-attested': [{}, async ({ page, w }) => {
    await toSigned(page);
    await toBurned(w, page);
    await passUntil(w, page, '#sign-3 .alert-panel', { step: 60_000 });
  }],
  'failed-another-transfer': [{}, async ({ page, w }) => {
    await toSigned(page);
    w.attest(txHash(7), { recipient: SOMEBODY, sender: VISITOR });
    await ownTransfer(page);
    await passUntil(w, page, '#sign-3 .alert-panel');
  }],
  'failed-too-little': [{}, async ({ page, w }) => {
    await toSigned(page);
    w.attest(txHash(7), { recipient: (await record(page)).offer.recipient, sender: VISITOR, amount6: 900_000n });
    await ownTransfer(page);
    await passUntil(w, page, '#sign-3 .alert-panel');
  }],
  'failed-fee': [{ options: PRACTICE_OFF }, async ({ page, w }) => {
    await toSigned(page, '#sign-2 .btn-ghost');
    w.rpc.st.enforceFee = 60_000_000;
    w.attest(txHash(7), { recipient: (await record(page)).offer.recipient, sender: VISITOR });
    await ownTransfer(page);
    await passUntil(w, page, '#sign-3 .alert-panel');
  }],
  'failed-set-up': [{}, async ({ page, w }) => {
    await toSigned(page);
    w.trust((await record(page)).offer.recipient);
    await page.click('#sign-3 .btn-primary');
    await page.waitForSelector('#sign-3 .alert-panel');
  }],
  'failed-expired': [{}, async ({ page, w }) => {
    await toSigned(page);
    w.rpc.st.latestLedger += 200_000;
    await w.pass(120_000); // the relayer reads the ledger again
    await page.click('#sign-3 .btn-primary');
    await page.waitForSelector('#sign-3 .alert-panel');
  }],
  'failed-unsure': [{}, async ({ page, w }) => {
    await toSigned(page);
    await w.pass(3 * 3_600_000);
    await w.restart();
    await page.click('#sign-3 .btn-primary');
    await page.waitForSelector('#sign-3 .alert-panel');
  }],
  'failed-wallet-empty': [{}, async ({ page, w }) => {
    await toSigned(page);
    w.base.st.usdc6 = 10n;
    await page.click('#sign-3 .btn-primary');
    await passUntil(w, page, '#sign-3 .alert-panel');
  }],
  'failed-not-delivered': [{}, async ({ page, w }) => {
    await toSigned(page);
    await toBurned(w, page);
    w.rpc.st.exclude = true;
    w.attest((await record(page)).burnTx, { recipient: (await record(page)).offer.recipient });
    await passUntil(w, page, '#sign-3 .alert-panel', { step: 60_000 });
  }],
  'off-now': [{}, async ({ page, w }) => {
    for (const lane of Object.values(w.app().lanes)) lane.sender.balance.stroops = 0n; // the relayers cannot pay for anything
    await openTab(page);
  }],
  'key-shown': [{}, async ({ page }) => {
    await openTab(page);
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new DOMException('no', 'NotAllowedError'));
      document.execCommand = () => false;
    });
    await page.click('#sign-1 .acts .btn:nth-child(2)');
    await page.waitForSelector('#sign-key');
  }],
  'forget-signed': [{}, async ({ page }) => (await toSigned(page), page.click('#sign-1 .acts .btn:nth-child(3)'))],
  'failed-unknown-hash': [{ options: PRACTICE_OFF }, async ({ page, w }) => {
    await toSigned(page, '#sign-2 .btn-ghost');
    await ownTransfer(page);
    await passUntil(w, page, '#sign-3 .alert-panel', { step: 30_000 });
  }],
  // a second signature for the transfer the first one no longer pays for, with a price nobody but the relayer has read
  'quoted-again': [{ options: PRACTICE_OFF }, async ({ page, w, v }) => {
    await STATES['failed-fee'][1]({ page, w });
    w.rpc.st.enforceFee = 135_229;
    await v.ctx.route('https://horizon.stellar.org/**', (route) => route.fulfill({ status: 429, headers: { 'access-control-allow-origin': '*' }, body: '{}' }));
    await askQuote(page, '#sign-3 .alert-panel .btn-primary');
  }],
  unseen: [{}, async ({ page, w, v }) => {
    await toSigned(page);
    await toBurned(w, page);
    await v.ctx.route('https://horizon-testnet.stellar.org/**', (route) => route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' }, body: '{}' }));
    w.attest((await record(page)).burnTx, { recipient: (await record(page)).offer.recipient });
    await passUntil(w, page, '.sign-say:has-text("public record")');
  }],
  unreachable: [{}, async ({ page, w, v, lang }) => {
    await toSigned(page);
    await toBurned(w, page);
    await page.close();
    await w.restart({ signFirst: false });
    const again = await v.open(`/?lang=${lang}`);
    await again.click('#tab-sign');
    await again.waitForSelector('#sign-1 .comb');
    return again;
  }],
  // a contract error without a name of its own: a balance below the reserve, in the token's contract
  'failed-code': [{ options: PRACTICE_OFF }, async ({ page, w }) => {
    await toSigned(page, '#sign-2 .btn-ghost');
    w.refuse(14);
    w.attest(txHash(7), { recipient: (await record(page)).offer.recipient, sender: VISITOR });
    await ownTransfer(page);
    await passUntil(w, page, '#sign-3 .alert-panel');
  }],
  // the relayer says so, and the public record does not
  'failed-used': [{}, async ({ page, w, v }) => {
    await toSigned(page);
    await toBurned(w, page);
    const { id, burnTx } = await record(page);
    await v.ctx.route(`**/api/offer/${id}`, (route) => route.fulfill({ json: { id, state: 'failed', instance: 'circle', burnTx, reason: 'SignatureUsed', detail: 'this signature was used already', again: false } }));
    await page.waitForSelector('#sign-3 .alert-panel');
  }],
  'failed-set-up-unseen': [{}, async ({ page, v }) => {
    await toSigned(page);
    await v.ctx.route('**/api/offer/send', (route) => route.fulfill({ status: 409, json: { code: 'AlreadySetUp', error: 'it has the USDC trustline already' } }));
    await page.click('#sign-3 .btn-primary');
    await page.waitForSelector('#sign-3 .alert-panel');
  }],
  // the first tab as the page opens, with the line that leads to the third
  'first-tab-with-the-hint': [{}, async ({ page }) => void (await page.waitForSelector('#sign-hint a'))],
  // opened again, and only the relayer says that the signature was used
  'reopened-unclear': [{}, async ({ page, w, v, lang }) => {
    await toSigned(page);
    await toBurned(w, page);
    const { id, burnTx } = await record(page);
    await page.close();
    await v.ctx.route(`**/api/offer/${id}`, (route) => route.fulfill({ json: { id, state: 'failed', instance: 'circle', burnTx, reason: 'SignatureUsed', again: false } }));
    const again = await v.open(`/?lang=${lang}`, { idle: false });
    await again.waitForSelector('#sign-3 .alert-panel');
    return again;
  }],
};

/** Opens the page in `lang` and brings it to the state `name`. Returns { w, v, page }; close() them both. */
export async function reach(browser, name, { failures, lang = 'en', ...more }) {
  const [{ options, storage = null, pinned }, go] = STATES[name];
  const w = await world({ ...(options ? { options } : {}), ...(pinned ? { pinned } : {}) });
  const v = await visitor(browser, w, { failures, storage, ...more });
  const close = async () => {
    await v.close();
    w.close();
  };
  try {
    const page = await v.open(`/?lang=${lang}`);
    const other = await go({ page, w, v, lang });
    return { w, v, page: other?.goto ? other : page, close };
  } catch (e) {
    e.message = `${name}: ${e.message}\n${w.logs.slice(-8).join('\n')}`;
    for (const p of v.ctx.pages()) await p.screenshot({ path: process.env.TROUBLE ?? '/dev/null', type: 'png' }).catch(() => {});
    await close();
    throw e;
  }
}
