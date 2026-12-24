// The "Sign first" tab in a browser, against the relayer on the test suite's fakes (sign-first.world.mjs): the whole way with
// the tab closed in the middle, a relayer that restarts, a browser that stores nothing, every failure, the feature switched
// off, the keyboard, and every state in five languages at four widths. Nothing leaves this machine; every deposit is simulated.
//
//   npm run test:sign              all of it
//   npm run test:sign -- restart   only the checks whose name has that word
//   SHOTS=dir npm run test:sign -- widths    also writes a picture of every state (zh-TW and en, 1440 and 390 px)
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { signFirstPinned } from '../../apps/relayer/test/sim.mjs';
import { dropped } from '../../apps/relayer/test/fake-base.mjs';
import { PINNED, VISITOR, launch, visitor, world } from './sign-first.world.mjs';
import { STATES, askQuote, openTab, ownTransfer, passUntil, reach, record, signIt, toBurned, toSigned } from './sign-first.states.mjs';

const only = process.argv.slice(2);
const SHOTS = process.env.SHOTS ?? null;
const browser = await launch('test:sign');
if (!browser) process.exit(0);
const failures = [];
const text = (page, sel) => page.innerText(sel).then((t) => t.replace(/[\u00a0\u2009\u202f]/g, ' ').replace(/\u2060/g, '').replace(/\s+/g, ' ').trim());
const shown = (page, sel) => page.locator(sel).first().isVisible();
const focused = (page) => page.evaluate(() => document.activeElement.id || document.activeElement.className || document.activeElement.tagName);
const txHash = (n) => `0x${n.toString(16).padStart(64, '0')}`;
const CLOSE = 'You can close this tab';
const UNCLEAR = 'It is not clear yet whether the deposit you signed for has arrived. See what to do';

/** One world and one browser of a visitor for a check, closed after it. */
async function having(options, use) {
  const { world: ofWorld, ...ofVisitor } = options;
  const w = await world(ofWorld);
  const v = await visitor(browser, w, { failures, ...ofVisitor });
  try {
    await use({ w, v, open: v.open });
  } catch (e) {
    console.error(w.logs.slice(-6).join('\n'));
    throw e;
  } finally {
    await v.close();
    w.close();
  }
}
const attestKept = async (w, page) => {
  const { burnTx, offer } = await record(page);
  w.attest(burnTx, { recipient: offer.recipient });
};
const posts = (w, what) => w.hits.filter((h) => h === `POST /api/offer/${what}`).length;

const CHECKS = {
  async 'the whole way, with the tab closed after the burn'() {
    await having({}, async ({ w, v, open }) => {
      const sent = [];
      v.ctx.on('request', (r) => sent.push(`${r.url()} ${r.postData() ?? ''}`));
      let page = await open();
      const before = await page.locator('[role="tab"][aria-selected="true"]').getAttribute('id');
      assert.equal(before, 'tab-circle', 'the first tab is the one it was');
      assert.deepEqual(await page.locator('[role="tab"]:visible').allTextContents(), ['Test USDC from Circle', 'Rehearsal token', 'Sign first']);
      assert.equal(w.hits.some((h) => /sign-first|offer/.test(h)), false, 'nothing of it is loaded before the tab is opened');
      assert.equal(await page.evaluate(() => localStorage.length), 0);

      await openTab(page);
      const first = await record(page);
      assert.match(first.secret, /^S[A-Z2-7]{55}$/, 'the key is kept before anything is asked for');
      assert.equal(first.offer, undefined);
      assert.equal(w.hits.some((h) => h.includes('/api/offer')), false);
      assert.match(await text(page, '#sign-1'), /This browser keeps the key/);

      assert.match(await text(page, '#sign-2'), /In step 3 the demo sends you 1 test USDC through Circle\. Circle keeps a very small fee, so you sign for at least 0\.999 USDC\./);
      await askQuote(page);
      assert.equal(await focused(page), 'sign-what');
      const said = await text(page, '#sign-2');
      for (const part of [/I agree that the relayer G\w{3}…\w{4} delivers one deposit to my address, if it brings at least 0\.999 USDC\. The relayer puts 1\.6 XLM into my account and takes 0\.242 USDC back/,
        /Arrives, at least/, /You keep at least, plus 1\.6 XLM/, /Only the relayer G/, /How often Once/, /About December 31 \(ledger 125960\)/, /You cannot take a signature back/]) assert.match(said, part);
      assert.deepEqual(await page.locator('#sign-2 .amt').evaluateAll((all) => all.map((c) => c.getAttribute('aria-label'))), ['0.9990000', '0.2420000', '0.7570000']);
      assert.equal((await record(page)).offer, undefined, 'a quote signs nothing');
      await page.click('#sign-2 .btn-secondary');
      assert.match(await focused(page), /btn-primary/);
      await askQuote(page);
      await signIt(page);
      assert.match(await focused(page), /btn-primary/);
      const kept = await record(page);
      assert.deepEqual([kept.state, kept.secret, kept.offer.minArrival7], ['signed', first.secret, '9990000']);
      assert.deepEqual([posts(w, 'quote'), posts(w, 'send'), w.base.delivered.length], [2, 0, 0], 'signed, and nothing is sent yet');
      assert.match(await text(page, '#sign-2'), /Signed\. The signature is still only in this browser\. The relayer G\w{3}…\w{4} gets it when you press the button in step 3, and can then use it once, until about December 31\./);
      assert.match(await text(page, '#sign-3'), /The button below also hands your signature to the relayer/);
      await page.locator('#sign-2 summary').click();
      assert.match(await text(page, '#sign-2 details'), /takes 0\.242 USDC back/);

      await toBurned(w, page);
      assert.match(await text(page, '.sign-close'), /^You can close this tab The relayer has your signature.*The relayer has to be running/);
      assert.match(await text(page, '#sign-2'), /Signed\. The relayer G\w{3}…\w{4} can use this signature once, until about December 31\./);
      assert.equal(w.base.burns.length, 1);
      const { burnTx } = await record(page);
      await page.close();
      const asked = w.hits.length;
      await w.pass(60_000);
      w.attest(burnTx, { recipient: kept.offer.recipient });
      await w.pass(60_000);
      assert.deepEqual([w.landed.length, w.landed[0]?.recipient, w.hits.length - asked], [1, kept.offer.recipient, 0], 'delivered with nobody there');

      page = await open();
      await page.waitForSelector('#sign-result .fee-parts');
      assert.equal(await page.getAttribute('#tab-sign', 'aria-selected'), 'true');
      assert.equal(await text(page, '#sign-banner'), 'The deposit you signed for has arrived. See the receipt');
      assert.match(await text(page, '#sign-result'), /^Arrived 0\.75787 USDC and 1\.6 XLM reached your new account in ledger \d+\./);
      assert.deepEqual(await page.locator('#sign-result .sum .amt').evaluateAll((all) => all.map((c) => c.getAttribute('aria-label'))), ['0.9998700', '0.2420000', '0.7578700']);
      assert.equal(await page.locator('#sign-result .did .x:not(.none):not(.blank)').count(), 5);
      assert.match(await text(page, '#sign-2'), /The signature has been used now/);
      assert.ok(await page.locator('#sign-last').isHidden(), 'the banner says it');
      assert.equal((await record(page)).seen, undefined, 'nobody has looked at it yet');
      await page.click('#sign-banner a');
      await page.waitForFunction(() => document.activeElement.id === 'sign-result');
      await page.waitForFunction(() => JSON.parse(localStorage.getItem('grubstake.signfirst')).seen);
      assert.ok(await page.locator('#sign-banner').isHidden());
      await page.close();

      page = await open();
      assert.equal(await page.getAttribute('#tab-circle', 'aria-selected'), 'true', 'a receipt that was seen takes nobody anywhere');
      assert.ok(await page.locator('#sign-banner').isHidden());
      assert.deepEqual([await text(page, '#sign-last'), await page.locator('#sign-hint').isHidden()], ['Your last receipt is under Sign first.', true]);
      await page.click('#sign-last a');
      await page.waitForSelector('#sign-result');
      assert.match(await text(page, '#sign-result'), /^Arrived/);
      assert.ok(await page.locator('#sign-last').isHidden());

      // a new address: asked about first, and the old key is gone then
      await page.click('#sign-result .btn-primary');
      assert.match(await text(page, '#sign-panel dialog'), /^Forget the key of this address\? What has arrived stays at this address/);
      await page.click('#sign-panel dialog .btn-primary');
      assert.equal((await record(page)).secret, first.secret);
      await page.click('#sign-result .btn-primary');
      await page.click('#sign-panel dialog .btn-secondary');
      const fresh = await record(page);
      assert.notEqual(fresh.secret, first.secret);
      assert.equal(fresh.offer, undefined);
      assert.equal(await focused(page), 'sign-1-title');
      assert.ok(await shown(page, '#sign-2 .btn-primary'));
      assert.deepEqual([w.landed.length, w.base.burns.length], [1, 1]);
      assert.equal(sent.some((r) => r.includes(first.secret) || r.includes(fresh.secret)), false, 'no key ever leaves the browser');
    });
  },

  async 'a relayer that restarts: the page hands the same offer over again, nothing is burned or paid twice'() {
    await having({}, async ({ w, open }) => {
      // closed while it restarts
      let page = await open();
      await toSigned(page);
      await toBurned(w, page);
      const { id, burnTx } = await record(page);
      await page.close();
      await w.restart();
      page = await open('/?lang=en', { idle: false });
      await passUntil(w, page, '.sign-close');
      assert.equal(await text(page, '#sign-banner'), 'The deposit you signed for is on its way. See where it is');
      assert.deepEqual([(await record(page)).id, (await record(page)).burnTx, posts(w, 'send')], [id, burnTx, 2]);
      // open while it restarts, and gone for a while
      w.down(true);
      await page.waitForSelector('#sign-lines li[data-state="stopped"]');
      assert.match(await text(page, '.sign-close'), /^The relayer does not answer/);
      assert.equal((await page.textContent('#sign-panel')).includes(CLOSE), false, 'nothing is promised while nobody answers');
      await w.restart();
      w.down(false);
      await page.waitForFunction((t) => document.querySelector('.sign-close')?.innerText.includes(t), CLOSE);
      assert.equal(posts(w, 'send'), 3);
      await attestKept(w, page);
      await passUntil(w, page, '#sign-result .fee-parts');
      assert.deepEqual([w.base.burns.length, w.landed.length], [1, 1]);
      await page.close();
      // and after it arrived: the receipt is asked of the ledger, not of the relayer's memory
      await w.restart();
      page = await open();
      await openTabKept(page);
      await page.waitForSelector('#sign-result .fee-parts');
      assert.deepEqual([w.base.burns.length, w.landed.length], [1, 1]);
    });
  },

  async 'closed before the relayer answered: the offer was kept first, and goes on by itself'() {
    await having({}, async ({ w, v, open }) => {
      let page = await open();
      await toSigned(page);
      await v.ctx.route('**/api/offer/send', () => {}); // no answer
      await page.click('#sign-3 .btn-primary');
      assert.match(await text(page, '#sign-3'), /Handing your signature to the relayer/);
      assert.equal((await text(page, '#sign-3')).includes(CLOSE), false);
      assert.equal((await record(page)).state, 'asking');
      await page.close();
      await v.ctx.unroute('**/api/offer/send');
      page = await open('/?lang=en', { idle: false });
      await passUntil(w, page, '.sign-close');
      await passUntil(w, page, '#sign-lines li:nth-child(1)[data-state="done"]');
      assert.equal(w.base.burns.length, 1);
    });
  },

  async 'a browser that keeps nothing: the tab must stay open or the key be copied, and nothing says otherwise'() {
    for (const storage of ['blocked', 'full']) {
      await having({ storage, permissions: ['clipboard-read', 'clipboard-write'] }, async ({ w, open }) => {
        const page = await open();
        // everything the panel ever says
        await page.evaluate(() => {
          window.said = new Set();
          new MutationObserver(() => window.said.add(document.getElementById('sign-panel').innerText)).observe(document.getElementById('sign-panel'), { subtree: true, childList: true, characterData: true });
        });
        await openTab(page);
        assert.match(await text(page, '#sign-1 .warning'), /^This browser does not let the page keep the key\. Leave this tab open until the deposit has arrived, or copy the key first/);
        await askQuote(page);
        await signIt(page);
        const leave = () => new Promise((ok) => {
          const t = setTimeout(() => ok(false), 700);
          page.once('dialog', async (d) => {
            clearTimeout(t);
            await d.dismiss();
            ok(d.type());
          });
          page.close({ runBeforeUnload: true });
        });
        assert.equal(await leave(), 'beforeunload', 'the browser asks before the only key is lost');
        await toBurned(w, page);
        assert.match(await text(page, '.sign-close'), /^Keep this tab open/);
        await page.click('#sign-1 .acts .btn:nth-child(2)');
        assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^S[A-Z2-7]{55}$/);
        w.attest(w.base.burns[0].hash, { recipient: await page.locator('#sign-1 .comb code').textContent() });
        await passUntil(w, page, '#sign-result .fee-parts');
        const said = await page.evaluate(() => [...window.said].join('\n'));
        assert.doesNotMatch(said, /can close|This browser keeps the key|open the page again in this browser/);
        assert.equal(await page.evaluate(() => { try { return localStorage.getItem('grubstake.signfirst'); } catch { return null; } }), null);
      });
    }
  },

  async 'every failure: what happened, what helps, and that it does help'() {
    /** state -> [the text, its buttons, what the next press leads to]. */
    const table = {
      'failed-burn': [/^The burn failed on Base Sepolia, so nothing is on its way/, ['Try again'], async ({ w, page }) => {
        w.base.st.revertBurns = false;
        await press(page);
        await arrives(w, page, 1);
      }],
      'failed-not-attested': [/^Circle has not signed this transfer yet, and the relayer has stopped looking\. Your signature was not used/, ['Try again'], async ({ w, page }) => {
        await press(page);
        await arrives(w, page, 1);
      }],
      'failed-another-transfer': [/^This transaction does not pay your address/, ['Enter another transaction hash'], async ({ w, page }) => {
        await press(page);
        assert.equal(await focused(page), 'sign-hash');
        w.attest(txHash(8), { recipient: (await record(page)).offer.recipient, sender: VISITOR });
        await ownTransfer(page, 8);
        await arrives(w, page, 0);
      }],
      'failed-unknown-hash': [/^Circle knows no transaction with this hash, so the relayer has stopped looking/, ['Enter another transaction hash', 'Try again'], async ({ w, page }) => {
        w.attest(txHash(7), { recipient: (await record(page)).offer.recipient, sender: VISITOR });
        await page.click('#sign-3 .alert-panel .btn-secondary'); // the hash was right, and Circle was late
        await arrives(w, page, 0);
      }],
      'failed-too-little': [/^Less arrives than the minimum you signed for/, ['Enter another transaction hash'], async ({ w, page }) => {
        await press(page);
        w.attest(txHash(8), { recipient: (await record(page)).offer.recipient, sender: VISITOR });
        await ownTransfer(page, 8);
        await arrives(w, page, 0);
      }],
      'failed-fee': [/^XLM or the network fee costs more than when you signed.*Ask for a new quote for the same deposit/, ['Show me a new quote', 'Try again'], async ({ w, page }) => {
        w.rpc.st.enforceFee = 135_229;
        const old = await record(page);
        await press(page);
        await page.waitForSelector('#sign-what');
        await signIt(page);
        const now = await record(page);
        assert.notEqual(now.id, old.id);
        assert.deepEqual([now.burnTx, now.state], [old.burnTx, 'signed'], 'the transfer that waits is kept');
        assert.match(await text(page, '#sign-3'), /The transfer made before is still waiting/);
        await page.click('#sign-3 .btn-primary');
        await arrives(w, page, 0);
      }],
      'failed-set-up': [/^This address already has its USDC trustline/, ['New address', 'View your account (opens in a new tab)'], async ({ page }) => {
        assert.equal(await page.locator('#sign-3 details.fold').isVisible(), false, 'nothing can be sent for it');
        assert.match(await text(page, '#sign-1'), /It has an account on the network by now/, 'read from the public record');
        assert.match(await text(page, '#sign-2'), / You signed\. The relayer cannot use this signature while this address has its USDC trustline\./);
        await page.click('#sign-3 .alert-panel .btn-primary');
        assert.match(await text(page, '#sign-panel dialog'), /What has arrived stays at this address/);
        await page.click('#sign-panel dialog .btn-secondary');
        await page.waitForSelector('#sign-2 .btn-primary');
      }],
      'failed-expired': [/^The time you signed for is over, and nothing was delivered/, ['Show me a new quote'], async ({ w, page }) => {
        assert.match(await text(page, '#sign-2'), /nobody can use this signature any more/);
        await press(page);
        await page.waitForSelector('#sign-what');
        await signIt(page);
        await page.click('#sign-3 .btn-primary');
        await arrives(w, page, 1);
      }],
      'failed-unsure': [/^The relayer can no longer tell whether it has sent a deposit/, ['Show me a new quote'], async ({ w, page }) => {
        await press(page);
        await page.waitForSelector('#sign-what');
        await signIt(page);
        assert.equal(await page.locator('#sign-3 details[open]').count(), 0, 'the demo\'s wallet is still being read: no reason to send anything oneself');
        await w.pass(2_000);
        await page.click('#sign-3 .step-actions .btn-primary'); // waits for it to be enabled
        await arrives(w, page, 1);
      }],
      'failed-wallet-empty': [/^The demo’s wallet has too little test USDC or ETH for another transfer\. Nothing was burned/, ['Try again'], async ({ w, page }) => {
        w.base.st.usdc6 = 50_000_000n;
        await w.pass(120_000);
        await page.evaluate(() => fetch('/api/config')); // has the balances read again
        await w.pass(5_000);
        await press(page);
        await arrives(w, page, 1);
      }],
      'failed-not-delivered': [/^The relayer could not get the deposit into a ledger\. Your signature was not used/, ['Try again'], async ({ w, page }) => {
        w.rpc.st.exclude = false;
        await press(page);
        await arrives(w, page, 1);
      }],
      'failed-code': [/^The deposit did not go through \(Contract#14\)\. Nothing was delivered/, ['Try again'], async ({ w, page }) => {
        assert.equal((await record(page)).reason, 'Contract#14');
        w.refuse(null);
        await press(page);
        await arrives(w, page, 0);
      }],
      'failed-used': [/^The relayer says that this signature was used already\. This page has not found a delivery/, ['Try again', 'Show me a new quote'], async ({ w, v, page }) => {
        await stillGood(page);
        await page.click('#sign-3 .alert-panel .btn-secondary');
        await page.waitForSelector('#sign-what');
        assert.match(await text(page, '#sign-2'), /Your earlier signature also stays good until about December 31/);
        await page.click('#sign-2 .btn-secondary');
        await v.ctx.unroute(`**/api/offer/${(await record(page)).id}`);
        await press(page);
        await arrives(w, page, 1);
      }],
      'failed-set-up-unseen': [/^The relayer says that this address already has its USDC trustline\. This page has not found it in the public record/, ['Try again'], async ({ w, v, page }) => {
        await stillGood(page);
        assert.equal(await page.locator('#sign-3 details.fold').isVisible(), false, 'the relayer would not deliver a deposit now');
        await v.ctx.unroute('**/api/offer/send');
        await press(page);
        await arrives(w, page, 1);
      }],
      'quote-refused': [/^Cannot reach the relayer/, ['Try again'], async ({ w, page }) => {
        w.down(false);
        await page.click('#sign-2 .alert-panel .btn-primary');
        await page.waitForSelector('#sign-what');
      }],
    };
    const press = (page) => page.click('#sign-3 .alert-panel .btn-primary');
    /** What the relayer says ends no signature: the page goes on saying until when a deposit can come. */
    async function stillGood(page) {
      assert.match(await text(page, '#sign-1'), /The network has no account for it yet/);
      assert.match(await text(page, '#sign-2'), /can use this signature once, until about December 31/);
      await page.click('#sign-1 .acts .btn:nth-child(3)');
      assert.match(await text(page, '#sign-panel dialog'), /A deposit can still come to this address until about December 31/);
      await page.click('#sign-panel dialog .btn-primary');
    }
    async function arrives(w, page, burns) {
      for (let i = 0; i < 60 && !(await shown(page, '#sign-result .fee-parts')); i++) {
        const r = await record(page);
        if (r.burnTx && !r.byHand) w.attest(r.burnTx, { recipient: r.offer.recipient, nonce: '5a'.repeat(32) });
        await w.pass(3_000);
        await page.waitForTimeout(120);
      }
      assert.ok(await shown(page, '#sign-result .fee-parts'), 'it arrives in the end');
      assert.deepEqual([w.base.burns.length, w.landed.length], [burns, 1]);
      assert.equal(await shown(page, '#sign-3 .alert-panel'), false);
    }
    assert.deepEqual(Object.keys(STATES).filter((n) => n.startsWith('failed-') && !table[n]), []);
    for (const [name, [says, buttons, then]] of Object.entries(table)) {
      const s = await reach(browser, name, { failures });
      try {
        const step = name === 'quote-refused' ? '#sign-2' : '#sign-3';
        const panel = `${step} .alert-panel`;
        assert.match(await text(s.page, panel), says, name);
        assert.deepEqual(await s.page.locator(`${panel} .btn`).allTextContents(), buttons, name);
        assert.equal(await s.page.locator(`${step} .step-badge`).textContent(), 'Needs attention');
        assert.equal((await s.page.textContent('#sign-panel')).includes(CLOSE), false, `${name}: neither shown nor read out`);
        assert.equal(await s.page.locator('#sign-panel .btn-primary:visible').count(), 1, `${name}: one next step`);
        await then(s);
      } catch (e) {
        e.message = `${name}: ${e.message}`;
        await s.page.screenshot({ path: process.env.TROUBLE ?? '/dev/null', type: 'png' }).catch(() => {});
        throw e;
      } finally {
        await s.close();
      }
    }
  },

  async 'a failure that can still work out is taken up again when the page is opened'() {
    const s = await reach(browser, 'failed-not-attested', { failures });
    try {
      await s.page.close();
      const page = await s.v.open('/?lang=en', { idle: false });
      await passUntil(s.w, page, '.sign-close');
      await attestKept(s.w, page);
      await passUntil(s.w, page, '#sign-result .fee-parts');
      assert.deepEqual([s.w.base.burns.length, s.w.landed.length], [1, 1]);
    } finally {
      await s.close();
    }
  },

  async 'no test USDC from the demo: the rehearsal with its label, or a deposit of one\'s own'() {
    const LABEL = 'Test token and mock forwarder, not Circle.';
    await having({ world: { options: { practice: null } } }, async ({ w, open }) => {
      const page = await open();
      await openTab(page);
      assert.match(await text(page, '#sign-2'), /The demo cannot send test USDC right now/);
      assert.ok((await text(page, '#sign-2')).includes(LABEL));
      await askQuote(page);
      assert.ok((await text(page, '#sign-2')).includes(LABEL));
      assert.match(await text(page, '#sign-2'), /at least 100(\.00)? TESTUSD/);
      await signIt(page);
      assert.ok((await text(page, '#sign-3')).includes(LABEL));
      await page.click('#sign-3 .btn-primary');
      await passUntil(w, page, '#sign-result .fee-parts');
      assert.ok((await text(page, '#sign-result')).includes(LABEL));
      assert.equal((await text(page, '#sign-result')).includes('USDC'), false, 'a rehearsal is not called USDC');
      assert.deepEqual([w.landed.length, w.landed[0].instance], [1, 'rehearsal']);
    });
    await having({ world: { options: { practice: null } } }, async ({ w, open }) => {
      let page = await open();
      await toSigned(page, '#sign-2 .btn-ghost');
      const { offer } = await record(page);
      assert.equal(await page.locator('#sign-3 .btn-primary:visible').count(), 1);
      assert.match(await text(page, '#sign-3 .manual-body'), /You need test USDC on Base Sepolia, and test ETH there for gas\. This page does not burn the USDC for you\. Approve first, then call depositForBurnWithHook on TokenMessengerV2 for at least 1 USDC/);
      const hook = await text(page, '#sign-3 .code-field');
      assert.equal(Buffer.from(hook.slice(64), 'hex').toString(), offer.recipient, 'the hook names this address');
      await page.fill('#sign-hash', 'not a hash');
      await page.press('#sign-hash', 'Enter');
      assert.equal(await page.getAttribute('#sign-hash', 'aria-invalid'), 'true');
      assert.equal(posts(w, 'deliver'), 0);
      await ownTransfer(page, 7);
      await page.waitForSelector('.sign-close');
      assert.match(await text(page, '.sign-close'), /With a standard transfer Circle signs after about 20 minutes.*If costs rise above the fee you signed, nothing is delivered\. Open the page again to sign a new quote, or try again when costs have fallen/);
      // a wrong hash is swapped while Circle knows nothing of it
      await ownTransfer(page, 9);
      await page.waitForFunction((h) => JSON.parse(localStorage.getItem('grubstake.signfirst')).burnTx === h, txHash(9));
      await page.close();
      w.attest(txHash(9), { recipient: offer.recipient, sender: VISITOR, amount6: 3_000_000n });
      await w.pass(120_000);
      page = await open();
      await page.waitForSelector('#sign-result .fee-parts');
      assert.match(await text(page, '#sign-result'), /^Arrived 2\.7/);
      assert.deepEqual([w.base.burns.length, w.landed.length], [0, 1]);
    });
  },

  async 'the demo has sent this visitor all it sends in an hour: the rehearsal, or a deposit of one\'s own'() {
    await having({}, async ({ w, v, open }) => {
      const page = await open();
      await openTab(page);
      const url = '**/api/offer/quote';
      const no = (json) => (route) => route.fulfill({ status: 429, json: { error: 'x', code: 'RateLimited', retryAfterSec: 1800, ...json } });
      await v.ctx.route(url, no({ limit: 'offer', retryAfterSec: 1 }));
      await page.click('#sign-2 .btn-primary');
      await page.waitForSelector('#sign-2 .alert-panel');
      assert.deepEqual(await page.locator('#sign-2 .alert-panel .btn').allTextContents(), ['Try again', 'Try the rehearsal instead'], 'too many quotes: another one of them is no way out');
      await v.ctx.unroute(url);
      await v.ctx.route(url, no({ bucket: 'practice' }));
      await page.click('#sign-2 .alert-panel .btn-primary');
      await page.waitForFunction(() => document.querySelectorAll('#sign-2 .alert-panel .btn').length === 3);
      assert.match(await text(page, '#sign-2 .alert-panel'), /The demo sends each visitor only a few Circle transfers an hour, and your IP address \(or your network\) has had all of them\. Try again in 30 minutes\./);
      assert.deepEqual(await page.locator('#sign-2 .alert-panel .btn').allTextContents(), ['Try again', 'Try the rehearsal instead', 'Use your own test USDC']);
      await v.ctx.unroute(url);
      await page.click('#sign-2 .alert-panel .btn:last-child');
      await page.waitForSelector('#sign-what');
      assert.match(await text(page, '#sign-2'), /if it brings at least 0\.999 USDC/);
      await signIt(page);
      assert.ok(await shown(page, '#sign-hash'));
      assert.deepEqual(await page.locator('#sign-3 .btn-primary:visible').allTextContents(), ['Deliver this transfer'], 'who chose to send it is not asked to press the demo\'s button');
      // and may still press it: then it is the demo's transfer like any other
      assert.deepEqual(await page.locator('#sign-3 .btn-secondary:visible').first().allTextContents(), ['Send me 1 test USDC']);
      await page.locator('#sign-3 .btn-secondary:visible').first().click();
      await passUntil(w, page, '#sign-lines li:nth-child(1)[data-state="done"]');
      const { byHand, burnTx, log } = await record(page);
      assert.deepEqual([w.base.burns.length, byHand, log.at(-1)[0], posts(w, 'send'), posts(w, 'deliver')], [1, false, 'burned', 1, 0]);
      w.attest(burnTx, { recipient: (await record(page)).offer.recipient });
      await passUntil(w, page, '#sign-result .fee-parts');
      assert.equal(w.landed.length, 1);
    });
  },

  async 'delivered while nobody looked: when its ledger closed, with the day when that is not today'() {
    await having({}, async ({ w, v, open }) => {
      const DAY = 86_400_000;
      const at = (ms) => v.ctx.clock.setFixedTime(new Date(ms));
      const lines = (page) => page.locator('#sign-panel .activity li').evaluateAll((all) => all.map((li) => li.querySelector('time')?.textContent ?? null));
      await at(w.clock.now());
      let page = await open();
      await openTab(page);
      await askQuote(page);
      await signIt(page);
      await toBurned(w, page);
      const { burnTx, offer } = await record(page);
      for (const t of await lines(page)) assert.match(t, /^\d\d:\d\d:\d\d$/, 'today needs no day');
      await page.close();
      await w.pass(60_000);
      w.attest(burnTx, { recipient: offer.recipient });
      await w.pass(60_000);
      await at(w.clock.now() + DAY);
      page = await open();
      await page.waitForSelector('#sign-result .fee-parts');
      const { log } = await record(page);
      const [came, burned] = [log.at(-1), log.at(-3)];
      assert.deepEqual([came[0], log.at(-2), burned[0]], ['arrived', ['attested', null], 'burned']);
      const after = Date.parse(came[1]) - Date.parse(burned[1]);
      assert.ok(after >= 60_000 && after <= 120_000, `${came[1]}: when it was delivered, not when the page came back`);
      const said = await lines(page);
      assert.equal(said.at(-2), null);
      for (const t of [said[0], said.at(-1)]) assert.match(t, /^Dec 2[34] \d\d:\d\d:\d\d$/);
    });
  },

  async 'the settings name the contracts and the fee rule of signing first'() {
    await having({}, async ({ open }) => {
      const page = await open();
      await page.waitForSelector('#footer .contract-id', { state: 'attached' });
      const said = await page.locator('#footer').textContent();
      for (const part of ['Grubstake contract for signing first, Circle USDC', 'Grubstake contract for signing first, rehearsal', 'If you sign first, the network fee is 1.25 ×', 'at least 0.0077399 XLM', 'a day per visitor']) assert.ok(said.includes(part), `${part}: ${said}`);
      assert.equal(await page.locator('#footer .contract-id .never').count(), 4, 'each with its warning');
    });
  },

  async 'a relayer that has just started: the button waits for the demo\'s wallet to be read, then offers what there is'() {
    await having({ world: { read: false } }, async ({ w, open }) => {
      w.base.everywhere(() => { throw dropped(); }); // no node of Base answers
      const page = await open();
      await page.click('#tab-sign');
      await page.waitForSelector('#sign-2 .btn-primary');
      assert.ok(await page.locator('#sign-2 .btn-primary').isDisabled());
      assert.match(await text(page, '#sign-2'), /Checking/);
      await page.waitForSelector('#sign-2 .btn-primary:not([disabled])');
      assert.match(await text(page, '#sign-2'), /You can take the same steps with a test token/);
      w.base.everywhere(null);
      await w.pass(600_000);
      await page.evaluate(() => fetch('/api/config').then((r) => r.text()));
      await w.pass(2_000);
      await page.waitForFunction(() => !document.getElementById('sign-2').innerText.includes('test token'), null, { timeout: 20_000 });
      assert.match(await text(page, '#sign-2 .btn-primary'), /Show me the quote/);
    });
  },

  async 'a quote that does not add up, and an offer of an older contract, are not signed or used'() {
    await having({}, async ({ w, v, open }) => {
      const page = await open();
      await openTab(page);
      await v.ctx.route('**/api/offer/quote', async (route) => {
        const r = await route.fetch();
        const body = await r.json();
        await route.fulfill({ response: r, json: { ...body, fee7: '9000000', keep7: '990000' } });
      });
      await askQuote(page);
      assert.match(await text(page, '#sign-2 .alert-panel'), /there is nothing to sign|does not fit|refus/i);
      assert.equal(await shown(page, '#sign-what'), false);
      await v.ctx.unroute('**/api/offer/quote');
      await page.click('#sign-2 .alert-panel .btn-primary');
      await page.waitForSelector('#sign-what');
      await signIt(page);
      const { secret } = await record(page);
      await page.evaluate((contract) => {
        const r = JSON.parse(localStorage.getItem('grubstake.signfirst'));
        r.offer.contract = contract;
        localStorage.setItem('grubstake.signfirst', JSON.stringify(r));
      }, PINNED.instances.circle.contract);
      await page.close();
      const again = await open();
      await openTabKept(again);
      assert.match(await text(again, '#sign-2 .alert-panel'), /^This signature was given for an earlier version of this demo/);
      assert.equal((await record(again)).secret, secret, 'the key stays');
      await again.click('#sign-2 .alert-panel .btn-primary');
      await again.waitForSelector('#sign-what');
      assert.equal(w.base.delivered.length, 0);
    });
  },

  async 'switched off, by the pin or by the relayer: two tabs, nothing loaded, nothing asked'() {
    const { signFirst, ...without } = signFirstPinned();
    assert.ok(signFirst);
    for (const [how, ofWorld] of Object.entries({ 'no contract pinned': { pinned: { ...without, signFirst: null } }, 'an older pin': { pinned: without }, 'SIGN_FIRST=0': { options: { signFirst: false } } })) {
      await having({ world: ofWorld }, async ({ w, open }) => {
        const page = await open();
        assert.deepEqual(await page.locator('[role="tab"]:visible').allTextContents(), ['Test USDC from Circle', 'Rehearsal token'], how);
        assert.equal(await page.innerText('#tabs-label'), 'What to deposit', how);
        assert.equal(w.hits.some((h) => /sign-first|offer/.test(h)), false, how);
        assert.equal(await page.locator('[data-sign="on"]:visible').count(), 0, `${how}: said nowhere`);
        for (const id of ['sign-panel', 'sign-lede', 'sign-hint', 'sign-banner', 'tab-sign']) assert.ok(await page.locator(`#${id}`).isHidden(), `${how}: ${id}`);
        assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.tabs')).gridTemplateColumns.split(' ').length), 2, how);
        await page.focus('#tab-circle');
        for (const to of ['tab-rehearsal', 'tab-circle', 'tab-rehearsal']) {
          await page.keyboard.press('ArrowRight');
          assert.equal(await focused(page), to, how);
        }
      });
    }
  },

  async 'the relayer down, switched off or another one: who keeps a signature here still gets at the address and its key'() {
    const how = {
      down: { away: (w) => w.down(true), back: (w) => w.down(false) },
      'SIGN_FIRST=0': { away: (w) => w.restart({ signFirst: false }) },
      'not the pinned one': { away: (w, v) => v.ctx.route('**/api/config', async (route) => {
        const r = await route.fetch();
        await route.fulfill({ response: r, body: (await r.text()).replaceAll(PINNED.instances.circle.contract, PINNED.instances.rehearsal.contract).replaceAll('stellar.expert', 'elsewhere.example') });
      }) },
    };
    for (const [name, { away, back }] of Object.entries(how)) {
      await having({}, async ({ w, v, open }) => {
        let page = await open();
        await toSigned(page);
        await toBurned(w, page);
        const kept = await record(page);
        await page.close();
        await away(w, v);
        w.hits.length = 0;
        page = await v.ctx.newPage();
        page.setDefaultTimeout(8_000);
        await page.goto(`${w.origin}/?lang=en`);
        await page.click('#tab-sign');
        await page.waitForSelector('#sign-1 .comb');
        assert.match(await text(page, '#sign-panel'), /This page cannot ask the relayer about your deposit right now.*Copy the key.*View your account/, name);
        assert.equal(await page.textContent('#sign-1 .comb code'), kept.offer.recipient, name);
        assert.match(await page.getAttribute('#sign-1 a.btn', 'href'), new RegExp(`^https://stellar\\.expert/explorer/testnet/account/${kept.offer.recipient}$`), name);
        for (const n of [2, 3, 4]) assert.ok(await page.locator(`#sign-${n}`).isHidden(), `${name}: step ${n}`);
        assert.equal(w.hits.some((h) => h.includes('/api/offer')), false, `${name}: nothing is asked of it`);
        assert.deepEqual(await record(page), kept, `${name}: nothing is changed`);
        if (!back) return;
        await back(w);
        await page.waitForSelector('.sign-close');
        assert.match(await text(page, '.sign-close'), new RegExp(`^${CLOSE}`), 'and it goes on where it was');
        await attestKept(w, page);
        await passUntil(w, page, '#sign-result .fee-parts');
      });
    }
  },

  async 'a tab left behind signs, sends and deletes nothing: it goes to where the other one is'() {
    /** Two tabs of one browser: `a` has a quote on its screen, and in `b` the deposit is on its way. `a` was asleep and was told nothing. */
    const twoTabs = (use) => having({}, async ({ w, v, open }) => {
      await v.ctx.addInitScript(() => addEventListener('storage', (e) => window.asleep && e.stopImmediatePropagation(), true));
      const a = await open();
      await openTab(a);
      await askQuote(a);
      await a.evaluate(() => { window.asleep = true; });
      const b = await open();
      await openTab(b);
      await toSigned(b);
      await toBurned(w, b);
      await use({ w, a, b, r: await record(b) });
    });
    await twoTabs(async ({ w, a, b, r }) => {
      await b.close();
      await a.click('#sign-1 .acts .btn:nth-child(3)');
      assert.match(await text(a, '#sign-panel dialog'), /A deposit can still come to this address until about December 31/, 'it asks first');
      await a.click('#sign-panel dialog .btn-primary');
      assert.equal((await record(a)).secret, r.secret);
      await attestKept(w, a);
      await passUntil(w, a, '#sign-result .fee-parts');
    });
    await twoTabs(async ({ w, a, b, r }) => {
      await b.close();
      await a.click('#sign-2 .btn-primary'); // Sign
      await a.waitForSelector('#sign-lines');
      const now = await record(a);
      assert.deepEqual([now.id, now.burnTx, posts(w, 'send')], [r.id, r.burnTx, 1], 'no second signature, and the burn under way is not forgotten');
    });
    await twoTabs(async ({ w, a, b, r }) => {
      await attestKept(w, b);
      await passUntil(w, b, '#sign-result .fee-parts');
      await b.close();
      await a.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); // back in front
      await a.waitForSelector('#sign-result .fee-parts');
      assert.equal((await record(a)).id, r.id);
    });
  },

  async 'the key of another tab is neither written over nor deleted'() {
    await having({}, async ({ w, open }) => {
      const page = await open();
      await toSigned(page);
      const other = JSON.stringify({ v: 1, secret: Keypair.random().secret(), log: [] });
      await page.evaluate((x) => localStorage.setItem('grubstake.signfirst', x), other); // no event in the tab itself
      const there = () => page.evaluate(() => localStorage.getItem('grubstake.signfirst'));
      await toBurned(w, page);
      assert.equal(await there(), other);
      assert.match(await text(page, '.sign-close'), /^Keep this tab open/);
      assert.match(await text(page, '#sign-1 .warning'), /does not let the page keep the key/);
      await page.click('#sign-1 .acts .btn:nth-child(3)');
      await page.click('#sign-panel dialog .btn-secondary'); // this tab's own key goes, not that one
      assert.equal(await there(), other);
    });
  },

  async 'opened again before the relayer answers: nothing is said of what it has'() {
    await having({}, async ({ w, v, open }) => {
      let page = await open();
      await toSigned(page);
      await toBurned(w, page);
      await page.close();
      await w.restart(); // its memory is gone, the signature with it
      const hold = [];
      await v.ctx.route('**/api/offer/**', (route) => void hold.push(route));
      page = await open('/?lang=en', { idle: false });
      await page.waitForSelector('#sign-lines');
      assert.match(await text(page, '#sign-3'), /Asking the relayer where your deposit is/);
      assert.equal((await page.textContent('#sign-panel')).includes(CLOSE), false);
      await page.waitForSelector('#sign-lines li[data-state="stopped"]'); // 15 s without an answer
      assert.match(await text(page, '.sign-close'), /^The relayer does not answer/);
      await v.ctx.unroute('**/api/offer/**');
      for (const route of hold) await route.abort().catch(() => {});
      await page.waitForFunction((t) => document.querySelector('.sign-close')?.innerText.includes(t), CLOSE);
      assert.equal(w.app().offers.records.size, 1, 'and then it does have it');
    });
  },

  async 'a relayer that has no answer about the offer: never "you can close this tab"'() {
    const answers = {
      'switched off since': [404, { error: 'no such thing', code: 'NotFound' }, '#sign-3 .alert-panel'],
      'an error of its own': [500, { error: 'internal', code: 'Internal' }, '#sign-lines li[data-state="stopped"]'],
      'too many looks': [429, { error: 'reads', code: 'RateLimited', limit: 'read' }, '#sign-lines li[data-state="stopped"]'],
      'about another offer': [200, { id: 'ab'.repeat(32), state: 'delivering' }, '#sign-3 .alert-panel'],
    };
    for (const [name, [status, json, then]] of Object.entries(answers)) {
      await having({}, async ({ w, v, open }) => {
        const page = await open();
        await toSigned(page);
        await toBurned(w, page);
        const { id } = await record(page);
        await v.ctx.route(`**/api/offer/${id}`, (route) => route.fulfill({ status, json }));
        await page.waitForSelector(then);
        assert.equal((await page.textContent('#sign-panel')).includes(CLOSE), false, name);
        await v.ctx.unroute(`**/api/offer/${id}`);
        if (then.endsWith('.alert-panel')) await page.click('#sign-3 .alert-panel .btn-primary'); // the others go on looking by themselves
        await attestKept(w, page);
        await passUntil(w, page, '#sign-result .fee-parts');
        assert.deepEqual([w.base.burns.length, w.landed.length], [1, 1], name);
      });
    }
  },

  async 'arrived, and over, only by the public record'() {
    // an arrival nobody but the relayer knows of is no receipt
    await having({}, async ({ w, v, open }) => {
      const page = await open();
      await toSigned(page);
      const { id } = await record(page);
      const said = { id, state: 'arrived', instance: 'circle', burnTx: txHash(3), landingTx: 'ab'.repeat(32), ledger: 5555, minted7: '9998700', reason: null, again: false };
      await v.ctx.route('**/api/offer/send', (route) => route.fulfill({ json: said }));
      await v.ctx.route(`**/api/offer/${id}`, (route) => route.fulfill({ json: said }));
      await page.click('#sign-3 .btn-primary');
      await page.waitForFunction(() => /looking for it in the public record/.test(document.getElementById('sign-3').innerText));
      await page.waitForTimeout(500);
      assert.equal(await shown(page, '#sign-result'), false);
      assert.notEqual((await record(page)).state, 'arrived');
      await v.ctx.unroute('**/api/offer/send');
      await v.ctx.unroute(`**/api/offer/${id}`);
      await passUntil(w, page, '.sign-close'); // it had not even handed the signature on
    });
    // back after more than a week: the relayer has forgotten it, the ledger has not
    await having({}, async ({ w, v, open }) => {
      let page = await open();
      await toSigned(page);
      await toBurned(w, page);
      await attestKept(w, page);
      await page.close();
      await w.pass(60_000);
      w.rpc.st.latestLedger += 130_000;
      await w.restart();
      await w.pass(60_000);
      await v.ctx.route('**/api/offer/send', (route) => route.fulfill({ status: 410, json: { error: 'over', code: 'Expired' } })); // a relayer that does not look either
      page = await open('/?lang=en', { idle: false });
      await page.waitForSelector('#sign-result .fee-parts');
      assert.equal(await text(page, '#sign-banner'), 'The deposit you signed for has arrived. See the receipt');
    });
    // a time that is over by the relayer's word only, and one nobody can check
    for (const [unread, says, step2] of [[false, /By the network it is not/, /can use this signature once, until about December 31/], [true, /could not read the network/, /can use this signature once/]]) {
      await having({}, async ({ v, open }) => {
        const page = await open();
        await toSigned(page);
        await v.ctx.route('**/api/offer/send', (route) => route.fulfill({ status: 410, json: { error: 'over', code: 'Expired' } }));
        if (unread) for (const host of ['horizon-testnet', 'soroban-testnet']) await v.ctx.route(`https://${host}.stellar.org/**`, (route) => route.abort());
        await page.click('#sign-3 .btn-primary');
        await page.waitForSelector('#sign-3 .alert-panel');
        assert.match(await text(page, '#sign-3 .alert-panel'), says);
        assert.match(await text(page, '#sign-2'), step2);
        assert.deepEqual(await page.locator('#sign-3 .alert-panel .btn').allTextContents(), ['Try again']);
      });
    }
  },

  async 'used, or set up already, only by the public record'() {
    // the relayer says that the signature was used, and the public record shows by what: that is a receipt
    await having({}, async ({ w, v, open }) => {
      let page = await open();
      await toSigned(page);
      await toBurned(w, page);
      await attestKept(w, page);
      const { id, burnTx } = await record(page);
      await page.close();
      await w.pass(60_000);
      await v.ctx.route(`**/api/offer/${id}`, (route) => route.fulfill({ json: { id, state: 'failed', burnTx, reason: 'SignatureUsed', again: false } }));
      page = await open('/?lang=en', { idle: false });
      await page.waitForSelector('#sign-result .fee-parts');
      assert.deepEqual([(await record(page)).state, w.landed.length], ['arrived', 1]);
    });
    // sent, and the relayer cannot see whether it arrived: the browser can, and as long as it cannot either, nothing says "not delivered"
    for (const unread of [false, true]) {
      await having({}, async ({ w, v, open }) => {
        const page = await open();
        await toSigned(page);
        await toBurned(w, page);
        const { id, burnTx } = await record(page);
        await v.ctx.route(`**/api/offer/${id}`, (route) => (w.landed.length ? route.fulfill({ json: { id, state: 'failed', burnTx, reason: 'Unconfirmed', again: true } }) : route.fallback()));
        if (unread) await v.ctx.route('https://horizon-testnet.stellar.org/**', (route) => route.abort());
        await attestKept(w, page);
        await passUntil(w, page, unread ? '#sign-3 .alert-panel' : '#sign-result .fee-parts');
        assert.equal(w.landed.length, 1);
        if (!unread) return;
        assert.match(await text(page, '#sign-3 .alert-panel'), /^The deposit was sent, and no ledger shows it yet/);
        assert.deepEqual(await page.locator('#sign-lines li').evaluateAll((all) => all.map((li) => li.dataset.state)), ['done', 'done', 'stopped']);
        assert.doesNotMatch(await text(page, '#sign-panel .log-col'), /Not delivered/);
      });
    }
    // opened again, and it stays the relayer's word: the banner does not decide it
    const s = await reach(browser, 'reopened-unclear', { failures });
    try {
      assert.equal(await text(s.page, '#sign-banner'), UNCLEAR);
    } finally {
      await s.close();
    }
    // delivered while the page was closed; since then the relayer has restarted, and takes nothing for want of XLM: it has not looked
    await having({}, async ({ w, open }) => {
      let page = await open();
      await toSigned(page);
      await toBurned(w, page);
      await attestKept(w, page);
      await page.close();
      await w.pass(60_000);
      await w.restart();
      for (const lane of Object.values(w.app().lanes)) lane.sender.balance.stroops = 0n;
      page = await open('/?lang=en', { idle: false });
      await page.waitForSelector('#sign-3 .alert-panel');
      assert.deepEqual([w.landed.length, (await record(page)).reason, await text(page, '#sign-banner')], [1, 'RelayerLow', UNCLEAR]);
    });
    // nobody can check it: it stays the relayer's word, also for who asks for a quote
    await having({}, async ({ w, v, open }) => {
      const page = await open();
      await openTab(page);
      const SAYS = /^The relayer says that this address already has its USDC trustline\. This page has not found it/;
      await v.ctx.route('**/api/offer/quote', (route) => route.fulfill({ status: 409, json: { code: 'AlreadySetUp', error: 'it has' } }));
      await askQuote(page);
      assert.match(await text(page, '#sign-2 .alert-panel'), SAYS);
      w.trust(await page.textContent('#sign-1 .comb code'));
      await page.click('#sign-2 .alert-panel .btn-primary');
      await page.waitForFunction(() => /^This address already has its USDC trustline/.test(document.querySelector('#sign-2 .alert-panel')?.innerText));
    });
    await having({}, async ({ w, v, open }) => {
      const page = await open();
      await toSigned(page);
      w.trust((await record(page)).offer.recipient);
      await v.ctx.route('https://horizon-testnet.stellar.org/**', (route) => route.abort());
      await page.click('#sign-3 .btn-primary');
      await page.waitForSelector('#sign-3 .alert-panel');
      assert.match(await text(page, '#sign-3 .alert-panel'), /^The relayer says that this address already has its USDC trustline/);
      await v.ctx.unroute('https://horizon-testnet.stellar.org/**');
      await page.click('#sign-3 .alert-panel .btn-primary');
      await page.waitForFunction(() => /^This address already has its USDC trustline/.test(document.querySelector('#sign-3 .alert-panel')?.innerText));
    });
  },

  async 'an answer the page cannot read: Try again hands the offer over, and nothing in it is drawn as HTML'() {
    const HTML = '<img src="x" onerror="window.hit = true">';
    await having({}, async ({ w, v, open }) => {
      let page = await open();
      await toSigned(page);
      await toBurned(w, page);
      const { id, burnTx } = await record(page);
      // a look: what the relayer has of the offer stays unknown
      await v.ctx.route(`**/api/offer/${id}`, (route) => route.fulfill({ json: { id, state: 'failed', burnTx, reason: HTML, detail: HTML, again: true } }));
      await page.waitForSelector('#sign-3 .alert-panel');
      assert.deepEqual([(await record(page)).state, posts(w, 'send')], ['attesting', 1]);
      await v.ctx.unroute(`**/api/offer/${id}`);
      await page.click('#sign-3 .alert-panel .btn-primary');
      await page.waitForSelector('.sign-close');
      assert.equal(posts(w, 'send'), 2, 'handed over, not only looked for');
      // a refusal: said as text, and kept so that it can be read again
      await w.restart();
      await v.ctx.route('**/api/offer/send', (route) => route.fulfill({ status: 409, json: { code: HTML, error: HTML } }));
      await page.waitForSelector('#sign-3 .alert-panel');
      assert.ok((await text(page, '#sign-3 .alert-panel')).includes(HTML));
      assert.deepEqual([await page.locator('#sign-panel img').count(), await page.evaluate(() => window.hit)], [0, undefined]);
      assert.deepEqual([(await record(page)).id, (await record(page)).reason], [id, 'Internal']);
      await page.close();
      await v.ctx.unroute('**/api/offer/send');
      page = await open('/?lang=en', { idle: false });
      await page.waitForSelector('.sign-close');
      await attestKept(w, page);
      await passUntil(w, page, '#sign-result .fee-parts');
      assert.deepEqual([w.base.burns.length, w.landed.length], [1, 1]);
    });
  },

  async 'whatever is wrong with an answer or with what is kept, the key stays within reach'() {
    const key = '#sign-1 .acts .btn:nth-child(2)';
    await having({}, async ({ w, v, open }) => {
      let page = await open();
      await toSigned(page);
      const { secret } = await record(page);
      await v.ctx.route('**/api/offer/send', async (route) => {
        const r = await route.fetch();
        await route.fulfill({ response: r, json: { ...(await r.json()), state: 'arrived', landingTx: 'ab'.repeat(32), ledger: 1, minted7: '0.9998700' } });
      });
      await page.click('#sign-3 .btn-primary');
      await page.waitForSelector('#sign-3 .alert-panel');
      await v.ctx.unroute('**/api/offer/send');
      await page.close();
      page = await open('/?lang=en', { idle: false });
      await openTabKept(page);
      assert.ok(await shown(page, key));
      assert.equal((await record(page)).secret, secret);
      await w.pass(1_000);
    });
    for (const drop of ['quote', 'until', 'instance', 'state']) {
      await having({}, async ({ open }) => {
        let page = await open();
        await toSigned(page);
        const { secret } = await record(page);
        await page.evaluate((k) => { const r = JSON.parse(localStorage.getItem('grubstake.signfirst')); delete r[k]; localStorage.setItem('grubstake.signfirst', JSON.stringify(r)); }, drop);
        await page.close();
        page = await open('/?lang=en', { idle: false });
        await openTabKept(page);
        assert.ok(await shown(page, key), drop);
        assert.equal((await record(page)).secret, secret, drop);
        await page.click('#sign-1 .acts .btn:nth-child(3)');
        assert.equal(await page.locator('#sign-panel dialog[open]').count(), 1, `${drop}: something was signed with it`);
      });
    }
    // of a later version of this page: put aside, not written over
    await having({}, async ({ open }) => {
      let page = await open();
      await toSigned(page);
      const later = await page.evaluate(() => { const r = JSON.parse(localStorage.getItem('grubstake.signfirst')); r.v = 2; localStorage.setItem('grubstake.signfirst', JSON.stringify(r)); return JSON.stringify(r); });
      await page.close();
      page = await open();
      await openTabKept(page);
      assert.equal(await page.evaluate(() => localStorage.getItem('grubstake.signfirst.1')), later);
      assert.equal((await record(page)).v, 1);
    });
  },

  async 'an earlier signature is not forgotten: it is said until when it is good, and the key is not deleted without a question'() {
    // signed again, because the first one no longer pays for the network
    const s = await reach(browser, 'failed-fee', { failures });
    try {
      const { w, page } = s;
      const EARLIER = /Your earlier signature also stays good until about December 31\. Only one of them can be used, unless you remove the USDC trustline/;
      assert.doesNotMatch(await text(page, '#sign-panel'), EARLIER);
      w.rpc.st.enforceFee = 135_229;
      const first = await record(page);
      await askQuote(page, '#sign-3 .alert-panel .btn-primary');
      assert.match(await text(page, '#sign-2'), EARLIER);
      assert.match(await text(page, '#sign-2'), /It is good for one delivery until that day/);
      await signIt(page);
      assert.match(await text(page, '#sign-2'), EARLIER);
      const { earlier } = await record(page);
      assert.deepEqual(earlier, [{ id: first.id, fee7: first.offer.fee7, until: first.until, burnTx: first.burnTx }]);
      assert.match(await text(page, '#sign-panel .log-col'), /Signed for the transfer made before/);
      await page.click('#sign-3 .btn-primary');
      await passUntil(w, page, '#sign-result .fee-parts');
      assert.match(await text(page, '#sign-2'), /You signed for a transfer that was already on its way/);
    } finally {
      await s.close();
    }
    // an offer of a contract this page no longer has, with its transfer on the way
    await having({}, async ({ w, open }) => {
      let page = await open();
      await toSigned(page);
      await toBurned(w, page);
      const before = await record(page);
      await page.evaluate((contract) => { const r = JSON.parse(localStorage.getItem('grubstake.signfirst')); r.offer.contract = contract; localStorage.setItem('grubstake.signfirst', JSON.stringify(r)); }, PINNED.instances.circle.contract);
      await page.close();
      page = await open();
      await openTabKept(page);
      await page.click('#sign-1 .acts .btn:nth-child(3)');
      assert.match(await text(page, '#sign-panel dialog'), /A deposit can still come to this address until about December 31/);
      await page.click('#sign-panel dialog .btn-primary');
      const kept = await record(page);
      assert.deepEqual([kept.secret, kept.burnTx, kept.earlier.length], [before.secret, before.burnTx, 1]);
      // and the transfer that waits is what the new signature is for
      await page.click('#sign-2 .alert-panel .btn-primary');
      await page.waitForSelector('#sign-what');
      await signIt(page);
      assert.match(await text(page, '#sign-3'), /The transfer made before is still waiting/);
      await attestKept(w, page);
      await page.click('#sign-3 .btn-primary');
      await passUntil(w, page, '#sign-result .fee-parts');
      assert.equal(w.base.burns.length, 1);
    });
  },

  async 'before Sign: a price nobody checked is said, the contract is named, and two presses make one signature'() {
    await having({}, async ({ w, v, open }) => {
      const page = await open();
      await openTab(page);
      await askQuote(page);
      assert.doesNotMatch(await text(page, '#sign-2'), /not checked independently/);
      assert.equal(await page.getAttribute('#sign-2 .sign-facts a', 'href'), `https://stellar.expert/explorer/testnet/contract/${PINNED.signFirst.circle}`);
      await page.click('#sign-2 .btn-secondary');
      await v.ctx.route('https://horizon.stellar.org/**', (route) => route.fulfill({ status: 429, headers: { 'access-control-allow-origin': '*' }, body: '{}' }));
      await askQuote(page);
      assert.match(await text(page, '#sign-2 .warning'), /^XLM price: not checked independently/);
      await page.evaluate(() => { const b = document.querySelector('#sign-2 .btn-primary'); b.click(); b.click(); });
      await page.waitForSelector('#sign-2 details');
      const r = await record(page);
      assert.deepEqual([r.log.filter(([k]) => k === 'signed').length, r.earlier], [1, []]);
      assert.match(await text(page, '#sign-3'), /Usually under a minute\. Up to \d+ an hour/);
      await toBurned(w, page);
      assert.match(await text(page, '.sign-close'), /In a private window, copy the key before you close it\.$/);
    });
  },

  async 'the demo\'s wallet switched off after its burn: the transfer is delivered all the same'() {
    await having({}, async ({ w, open }) => {
      const page = await open();
      await toSigned(page);
      await toBurned(w, page);
      await w.restart({ practice: null });
      await attestKept(w, page);
      await passUntil(w, page, '#sign-result .fee-parts');
      assert.deepEqual([posts(w, 'deliver'), w.base.burns.length, w.landed.length], [1, 1, 1]);
    });
  },

  async 'another hash while the relayer waits for the first: the page says so and follows the first'() {
    await having({ world: { options: { practice: null } } }, async ({ w, v, open }) => {
      const page = await open();
      await toSigned(page, '#sign-2 .btn-ghost');
      const { offer } = await record(page);
      assert.match(await text(page, '#sign-3 details.fold'), /Never forward USDC to a contract/);
      await ownTransfer(page, 7);
      await page.waitForSelector('.sign-close');
      await v.ctx.route('**/api/offer/deliver', (route) => route.fulfill({ status: 409, json: { error: 'busy', code: 'OfferBusy' } })); // as to somebody with another address
      await ownTransfer(page, 9);
      await page.waitForSelector('#sign-3 .alert-panel');
      assert.match(await text(page, '#sign-3 .alert-panel'), /^This signature is already waiting for another transfer/);
      await page.waitForFunction((h) => JSON.parse(localStorage.getItem('grubstake.signfirst')).burnTx === h, txHash(7));
      w.attest(txHash(7), { recipient: offer.recipient, sender: VISITOR });
      await passUntil(w, page, '#sign-result .fee-parts');
      assert.equal(await shown(page, '#sign-3 .alert-panel'), false);
    });
  },

  async 'the first tab says that there is another way, and a phone shows what comes after Sign'() {
    await having({ viewport: { width: 390, height: 844 } }, async ({ open }) => {
      const page = await open();
      assert.equal(await text(page, '#sign-hint'), 'Can’t stay until it arrives? Sign first, and be away when it arrives');
      assert.match(await text(page, '.for-whom'), /Users can sign before the money is sent, and be offline when it arrives\.$/);
      await page.click('#sign-hint a');
      await page.waitForSelector('#sign-2 .step-actions .btn-primary:not([disabled])');
      assert.deepEqual([await focused(page), await page.locator('#sign-hint').isHidden()], ['tab-sign', true]);
      await askQuote(page);
      await signIt(page);
      const box = await page.locator('#sign-3 .step-title').boundingBox();
      assert.ok(box.y >= 0 && box.y < 300, `step 3 begins at ${Math.round(box.y)}`);
      assert.ok(await page.evaluate(() => document.activeElement.matches('#sign-3 .btn-primary')));
      await page.click('#tab-rehearsal');
      assert.ok(await page.locator('#sign-hint').isHidden());
      await page.click('#tab-circle');
      assert.ok(await shown(page, '#sign-hint'));
    });
  },

  async 'the keyboard alone, and a name for everything'() {
    await having({}, async ({ w, open }) => {
      const page = await open();
      const key = (k) => page.keyboard.press(k);
      /** Tab until `sel` has the focus. */
      const tabTo = async (sel, most = 14) => {
        for (let i = 0; i < most; i++) {
          if (await page.evaluate((x) => document.activeElement.matches(x), sel)) return;
          await key('Tab');
        }
        throw new Error(`no way to ${sel} with the keyboard, but to ${await focused(page)}`);
      };
      /** What a screen reader would get: every control and field of the panel with its name; ids once in the page. */
      const names = async (when) => {
        const bad = await page.evaluate(() => {
          const out = [];
          const say = (n) => (n.getAttribute('aria-label') || (n.getAttribute('aria-labelledby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ') || (n.id && document.querySelector(`label[for="${n.id}"]`)?.textContent) || n.textContent).trim();
          for (const n of document.querySelectorAll('#sign-panel :is(button, a, input, summary, dialog, section, article, ol[tabindex], code.code-field)')) if (!say(n)) out.push(`no name: ${n.outerHTML.slice(0, 120)}`);
          for (const n of document.querySelectorAll('#sign-panel :is([aria-labelledby], [aria-describedby])')) for (const id of `${n.getAttribute('aria-labelledby') ?? ''} ${n.getAttribute('aria-describedby') ?? ''}`.trim().split(/\s+/)) if (!document.getElementById(id)) out.push(`names nothing: ${id}`);
          const ids = [...document.querySelectorAll('[id]')].map((n) => n.id);
          for (const id of new Set(ids)) if (ids.filter((x) => x === id).length > 1) out.push(`twice: ${id}`);
          return out;
        });
        assert.deepEqual(bad, [], when);
      };
      await page.focus('#tab-circle');
      await key('ArrowLeft');
      assert.equal(await focused(page), 'tab-sign');
      assert.equal(await page.getAttribute('#tab-sign', 'aria-selected'), 'true');
      await key('Home');
      assert.equal(await page.getAttribute('#tab-circle', 'aria-selected'), 'true');
      assert.ok(await page.locator('#sign-panel').isHidden() && (await shown(page, '#try-panel')));
      await key('End');
      await page.waitForSelector('#sign-2 .step-actions .btn-primary:not([disabled])');
      await names('start');
      await tabTo('#sign-2 .btn-primary');
      await key('Enter');
      await page.waitForSelector('#sign-what');
      assert.equal(await focused(page), 'sign-what');
      await names('quoted');
      await tabTo('#sign-2 .btn-primary', 3);
      await key('Enter');
      await page.waitForSelector('#sign-3 .btn-primary');
      assert.ok(await page.evaluate(() => document.activeElement.matches('#sign-3 .btn-primary')));
      await names('signed');
      await tabTo('#sign-3 details.fold > summary', 3);
      await key('Enter');
      await tabTo('#sign-hash');
      await names('send it yourself');
      await page.focus('#sign-3 .btn-primary');
      await key('Enter');
      assert.equal(await focused(page), 'sign-lines');
      await page.waitForSelector('.sign-close');
      const live = page.locator('#sign-panel [role="status"]');
      assert.equal(await live.textContent(), CLOSE, 'said to who cannot see it');
      await passUntil(w, page, '#sign-lines li:nth-child(1)[data-state="done"]');
      await names('on its way');
      await attestKept(w, page);
      await passUntil(w, page, '#sign-result .fee-parts');
      assert.equal(await focused(page), 'sign-result');
      await names('arrived');
      await tabTo('#sign-result .btn-primary');
      await key('Enter');
      assert.ok(await page.evaluate(() => document.activeElement.matches('#sign-panel dialog .btn-primary')), 'the safe answer has the focus');
      await key('Escape');
      assert.equal(await page.locator('#sign-panel dialog[open]').count(), 0);
      assert.ok(await page.evaluate(() => document.activeElement.matches('#sign-result .btn-primary')));
      assert.deepEqual([w.base.burns.length, w.landed.length], [1, 1]);
    });
  },

  async 'a look every two seconds takes no focus, closes no fold and wipes no field'() {
    const s = await reach(browser, 'own-transfer', { failures });
    try {
      const { page, w } = s;
      await page.click('#sign-3 details.fold > summary');
      await page.fill('#sign-hash', '0x12');
      await page.locator('#sign-2 summary').click();
      await page.focus('#sign-hash');
      const looks = w.hits.length;
      for (let i = 0; i < 8; i++) {
        await w.pass(5_000);
        await page.waitForTimeout(120);
      }
      assert.ok(w.hits.length > looks + 4);
      assert.deepEqual([await focused(page), await page.inputValue('#sign-hash'), await page.locator('#sign-2 details[open]').count()], ['sign-hash', '0x12', 1]);
    } finally {
      await s.close();
    }
  },

  async 'two tabs of one browser: one address, one deposit'() {
    await having({}, async ({ w, open }) => {
      const a = await open();
      await openTab(a);
      const b = await open();
      await openTab(b);
      assert.equal((await record(a)).secret, (await record(b)).secret);
      assert.equal(await a.textContent('#sign-1 .comb code'), await b.textContent('#sign-1 .comb code'));
      await askQuote(a);
      await signIt(a);
      await b.waitForSelector('#sign-3 .btn-primary');
      await toBurned(w, a);
      await b.waitForSelector('.sign-close');
      await attestKept(w, a);
      await passUntil(w, b, '#sign-result .fee-parts');
      await passUntil(w, a, '#sign-result .fee-parts');
      assert.deepEqual([w.base.burns.length, w.landed.length], [1, 1]);
      // forgotten in one: the other says that the key is only there now
      await a.click('#sign-result .btn-primary');
      await a.click('#sign-panel dialog .btn-secondary');
      await b.waitForSelector('#sign-1 .warning');
    });
  },

  async 'three tabs on a failure: each shows it, none tries again by itself, and one press is one request'() {
    await having({ world: { options: { practice: null } } }, async ({ w, open }) => {
      const a = await open();
      await toSigned(a, '#sign-2 .btn-ghost');
      const tabs = [a, await open(), await open()];
      const all = (sel) => Promise.all(tabs.map((page) => passUntil(w, page, sel)));
      const failedOnce = async (n) => {
        await a.waitForFunction(() => JSON.parse(localStorage.getItem('grubstake.signfirst')).state === 'failed');
        for (let i = 0; i < 12; i++) {
          await w.pass(2_000);
          await a.waitForTimeout(100);
        }
        assert.equal(posts(w, 'deliver'), n);
        for (const page of tabs) assert.match(await text(page, '#sign-3 .alert-panel'), /^XLM or the network fee costs more than when you signed/);
      };
      w.rpc.st.enforceFee = 60_000_000; // more than the signed fee pays for
      w.attest(txHash(7), { recipient: (await record(a)).offer.recipient, sender: VISITOR });
      await ownTransfer(a);
      await all('#sign-3 .alert-panel');
      await failedOnce(1);
      await tabs[1].click('#sign-3 .alert-panel .btn-secondary');
      await a.waitForFunction(() => JSON.parse(localStorage.getItem('grubstake.signfirst')).state !== 'failed');
      await all('#sign-3 .alert-panel');
      await failedOnce(2);
      w.rpc.st.enforceFee = 135_229;
      await a.evaluate(() => void navigator.locks.request('grubstake.signfirst', () => new Promise(() => {}))); // never gives its turn back
      await tabs[2].click('#sign-3 .alert-panel .btn-secondary');
      await tabs[2].waitForTimeout(1_000);
      assert.equal(posts(w, 'deliver'), 3, 'a press waits for no other tab');
      await all('#sign-result .fee-parts');
      assert.deepEqual([posts(w, 'deliver'), w.landed.length], [3, 1]);
    });
    // what a tab does by itself waits for such a tab a minute, not for good
    await having({}, async ({ w, open }) => {
      const a = await open();
      await toSigned(a);
      const b = await open();
      await toBurned(w, a);
      await b.waitForSelector('.sign-close');
      await b.evaluate(() => void navigator.locks.request('grubstake.signfirst', () => new Promise(() => {})));
      await a.evaluate(() => { const within = AbortSignal.timeout.bind(AbortSignal); AbortSignal.timeout = (ms) => (window.waits = ms, within(ms / 20)); });
      await w.restart();
      await a.waitForFunction(() => window.waits);
      await a.waitForTimeout(1_000);
      assert.deepEqual([posts(w, 'send'), await a.evaluate(() => window.waits)], [1, 60_000], 'it waits its turn');
      await a.waitForSelector('.sign-close');
      assert.equal(posts(w, 'send'), 2);
      await attestKept(w, a);
      for (const page of [a, b]) await passUntil(w, page, '#sign-result .fee-parts');
      assert.deepEqual([w.base.burns.length, w.landed.length], [1, 1]);
    });
  },

  async 'a refusal by a limit ends there for every tab, and a tab that wakes up writes over nothing'() {
    for (const [status, json] of [[429, { code: 'RateLimited', limit: 'offer', error: 'too many', retryAfterSec: 1 }], [503, { code: 'Busy', limit: 'client', error: 'too many at once', retryAfterSec: 1 }]]) {
      await having({}, async ({ w, v, open }) => {
        const a = await open();
        await toSigned(a);
        const b = await open();
        await toBurned(w, a);
        await b.waitForSelector('.sign-close');
        let refused = 0;
        await v.ctx.route('**/api/offer/send', async (route) => {
          refused++;
          await a.waitForTimeout(500); // long enough for the other tab to ask as well
          await route.fulfill({ status, json });
        });
        await w.restart(); // it has forgotten the offer: both tabs would hand it over
        for (const page of [a, b]) await page.waitForSelector('#sign-3 .alert-panel');
        await a.waitForTimeout(1_000);
        assert.deepEqual([refused, (await record(b)).reason], [1, json.code]);
        await v.ctx.unroute('**/api/offer/send');
        await b.click('#sign-3 .alert-panel .btn-primary:not([disabled])');
        for (const page of [a, b]) await page.waitForSelector('.sign-close');
        await attestKept(w, a);
        for (const page of [a, b]) await passUntil(w, page, '#sign-result .fee-parts');
        assert.deepEqual([w.base.burns.length, w.landed.length], [1, 1]);
      });
    }
    // asleep in the middle of a look, and told of nothing: its answer comes when the deposit has arrived, or is under way again
    for (const arrived of [true, false]) {
      await having({}, async ({ w, v, open }) => {
        await v.ctx.addInitScript(() => addEventListener('storage', (e) => window.asleep && e.stopImmediatePropagation(), true));
        const a = await open();
        await toSigned(a);
        const c = await open();
        await toBurned(w, a);
        await c.waitForSelector('.sign-close');
        const { id, burnTx } = await record(a);
        const held = [];
        await c.route(`**/api/offer/${id}`, (route) => (held.length ? route.fallback() : void held.push(route)));
        await c.evaluate(() => Object.assign(window, { asleep: true, awake: window.setTimeout, setTimeout: () => 0 }));
        while (!held.length) await c.waitForTimeout(50);
        if (arrived) {
          await attestKept(w, a);
          await passUntil(w, a, '#sign-result .fee-parts');
        } else {
          await passUntil(w, a, '#sign-3 .alert-panel', { step: 60_000 });
          await a.click('#sign-3 .alert-panel .btn-primary');
          await a.waitForFunction(() => JSON.parse(localStorage.getItem('grubstake.signfirst')).state === 'attesting'); // where the first try was
        }
        await c.evaluate(() => { window.setTimeout = window.awake; });
        await held[0].fulfill({ json: { id, state: 'failed', burnTx, reason: 'NotAttested', again: true } });
        await c.waitForTimeout(500);
        assert.deepEqual([(await record(a)).state, posts(w, 'send')], arrived ? ['arrived', 1] : ['attesting', 2]);
        if (!arrived) await attestKept(w, a);
        for (const page of [a, c]) await passUntil(w, page, '#sign-result .fee-parts');
        assert.deepEqual([w.base.burns.length, w.landed.length], [1, 1]);
      });
    }
  },

  async 'every state in five languages at four widths'() {
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    const names = Object.keys(STATES);
    for (const [i, name] of names.entries()) {
      const s = await reach(browser, name, { failures, viewport: { width: 1440, height: 900 } });
      const { page } = s;
      try {
        for (const lang of ['en', 'zh-TW', 'zh-CN', 'es', 'pt-BR']) {
          await page.evaluate((l) => {
            const pick = document.getElementById('lang-select');
            pick.value = l;
            pick.dispatchEvent(new Event('change', { bubbles: true }));
          }, lang);
          await page.waitForFunction((l) => document.documentElement.lang === l, lang);
          for (const width of [320, 390, 768, 1440]) {
            await page.setViewportSize({ width, height: 900 });
            const bad = await page.evaluate(() => {
              const out = [];
              const over = document.documentElement.scrollWidth - innerWidth;
              if (over > 1) out.push(`the page is ${over}px too wide`);
              for (const n of document.querySelectorAll('#sign-panel *, .try-head *, .tabs *, #sign-banner *')) {
                const r = n.getBoundingClientRect();
                if (!r.width || n.closest('.vh')) continue;
                if (r.right > innerWidth + 1 || r.left < -1) out.push(`outside: ${n.tagName}.${n.className} ${Math.round(r.left)}-${Math.round(r.right)}`);
                if (n.matches('button, .tab, .btn, h3, h4, .badge, .step-badge') && n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).display !== 'inline') out.push(`cut off: ${n.textContent}`);
              }
              return out.slice(0, 6);
            });
            assert.deepEqual(bad, [], `${name} ${lang} ${width}px`);
            if (SHOTS && ['en', 'zh-TW'].includes(lang) && [390, 1440].includes(width)) {
              const dialog = await page.locator('dialog[open]').count();
              const top = name.startsWith('reopened'); // the banner, above everything
              if (top) await page.evaluate(() => scrollTo(0, 0));
              const file = join(SHOTS, `${String(i + 1).padStart(2, '0')}-${name}-${lang}-${width}.png`);
              await page.evaluate(() => document.fonts.ready);
              if (dialog || top) await page.screenshot({ path: file });
              else await page.locator('#try').screenshot({ path: file });
            }
          }
          const said = await page.innerText('#try');
          assert.doesNotMatch(said, /[{}]|undefined|NaN|\[object|\b(sign|err|step\d|terms|rec|practice)\.[a-z]/, `${name} ${lang}`);
        }
      } catch (e) {
        e.message = `${name}: ${e.message}`;
        await page.screenshot({ path: process.env.TROUBLE ?? '/dev/null', type: 'png' }).catch(() => {});
        throw e;
      } finally {
        await s.close();
      }
    }
  },
};

/** The third tab of a page that has a kept offer or none, whether or not the page opened on it. */
async function openTabKept(page) {
  if ((await page.getAttribute('#tab-sign', 'aria-selected')) !== 'true') await page.click('#tab-sign');
  await page.waitForSelector('#sign-1 .comb');
}

let failed = 0;
try {
  for (const [name, check] of Object.entries(CHECKS)) {
    if (only.length && !only.some((word) => name.includes(word))) continue;
    const t = Date.now();
    failures.length = 0;
    try {
      await check();
      assert.deepEqual(failures, [], 'nothing unexpected in the page');
      console.log(`PASS ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
    } catch (e) {
      failed++;
      console.error(`FAIL ${name}\n${e.stack}\n${failures.join('\n')}`);
    }
  }
} finally {
  await browser.close();
}
if (failed) process.exitCode = 1;
