// One-page demo of a CCTP landing on Stellar testnet. No build step.
// The recipient key lives only in this tab; the relayer sees the signed auth entry, nothing else.
// What the tab trusts: the message it parsed itself, the deployment pinned in /deployment.mjs
// (generated from deployments/testnet.json) and what it reads itself, read-only: the pinned network's
// public RPC (its own enforcing simulation of the signed landing, which bounds the network fee it
// accepts, the latest ledger, and the tries of step 3, /sdk/trial.mjs), the mainnet XLM price, and, only when that RPC cannot be reached,
// the pinned relayer's recent landings and the latest ledger on the pinned network's public Horizon.
// The relayer's config, rehearsal message and quote are checked against them.
// The decisions (trust, messages, signing, the whole landing flow with its re-quotes, the quote in
// words) live in /sdk/page.mjs (landFlow), tested in Node against the relayer; this file is the DOM
// around them: the guided steps, the landing's progress, the receipt, the result and the errors.
// Languages: landMessage, askToSignAgain and footer below write English (they are tested as they are);
// step(), setStatus(), termsView() and the footer pass draw it in the visitor's language through the
// boundary table in /i18n.mjs, and failures are drawn from the error object itself (refusalNote below
// keeps it), never from the English.
import { PINNED } from '/deployment.mjs';
import { EXPOSED_WARNING } from '/sdk/message.mjs';
import { horizonFor } from '/sdk/history.mjs';
import { receiptAmount } from '/sdk/receipt.mjs';
import { instanceRelayer } from '/sdk/wallet.mjs';
import { BASE_RESERVE, parsePrice7 } from '/sdk/quote.mjs';
import {
  BUSY_RETRY_MAX_SEC,
  REHEARSAL_DEFAULT_AMOUNT,
  REQUOTE_CHOICES,
  REQUOTE_TITLES,
  assetCode,
  circleMessageFor,
  fmt7,
  fmtAmount,
  hookHexFor,
  landFlow,
  pinnedNetworkFloor,
  priceSourceText,
  readRehearsalLandings,
  rehearsalAmount6,
  rehearsalDefaultFromNetwork,
  rehearsalMessageFor,
  relayerApi,
  requoteQuestion,
  short,
  trustConfig,
} from '/sdk/page.mjs';
import * as pageSdk from '/sdk/page.mjs';
import { configure, errorView, localizeText, priceSource, termsRows } from '/i18n.mjs';
import { descOf, i18n, onLocaleChange, paint, ready, redraw } from '/i18n-dom.mjs';
import { copyText, toast } from '/chrome.mjs';
import { NO_PHASES, activeStep, amountFieldDefault, burnUrl, cents7, configRetry, irisUrl, isTxHash, limitText, normalizeAmount, phaseOf, phasesAfter, practiceLines, practiceOffer, practiceRetry, practiceWait, raisedDefaultNote, readIrisAnswer, stepStates, stroops, suggestRehearsal7 } from '/ui-state.mjs';

/** The product name, in one place. */
const PRODUCT_NAME = 'Grubstake';

const S = globalThis.StellarSdk;
const KEY_STORE = 'landing.recipient.secret';
const KEY_MADE = 'landing.recipient.made'; // when this tab made it, for the log
const RECEIPT_STORE = 'landing.receipt'; // the last deposit to this tab's key, so that a reload shows its receipt again
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const state = {
  config: null,
  kp: null,
  account: null,
  checking: false, // the account is being looked up
  noRelayer: false, // /api/config failed in a way that is not waited out (loadConfig)
  message: null,
  busy: false,
  stale: false,
  untrusted: false,
  // the page around the flow
  mode: 'rehearsal',
  tabChosen: false, // the visitor has picked a tab: from then on the page leaves it alone
  inLanding: false,
  failed: false,
  landed: null,
  phases: NO_PHASES,
  lastTerms: null,
  lastAction: null,
  createdHere: false, // a landing from this tab created the current address's account
  wallet: false, // the address and the signatures come from the visitor's own wallet (useWallet), not this tab's key
  connecting: false,
  tabKeyUsed: false, // this tab's own key has landed something: leaving the wallet then makes a new one
  stopped: null, // after a stop before signing: what the hint next to the button says
  focusAfter: null, // where focus goes once the action in progress has ended: 'land' (after Stop) or an element
  // the Circle transfer asked from the demo's own wallet for the current address, null before one is (see practice below):
  // { address, burnTx, phase, again, paused, error, message, attestation, filled, taken, landed }
  practice: null,
  // what was tried with each message before it was accepted (step 3, drawTrial): its messageHex -> the tries
  trials: new Map(),
  // the rehearsal amount field: its default follows current costs (followCosts) until the visitor types or asks;
  // landings: the Horizon read, started with the page; cost: followCosts's answer; settled: that answer is in
  amount: { typed: false, asked: false, shown: REHEARSAL_DEFAULT_AMOUNT, fallback: REHEARSAL_DEFAULT_AMOUNT, landings: null, cost: null, pending: null, settled: false },
};

// The SDK's own helpers and wording for the boundary table (i18n.mjs never imports /sdk/ itself).
configure({ fmt7, short, parsePrice7, neededArrival7: pageSdk.neededArrival7, REQUOTE_TITLES, REQUOTE_CHOICES, EXPOSED_WARNING, BASE_RESERVE });

/**
 * The failure being drawn. landMessage asks refusalNote(e) just before it draws a failed step and the
 * status line, so this keeps the error object (with its code and numbers) for that drawing: the step
 * and the panel are written from it, in the visitor's language, not from e.message.
 */
let lastFailure = null;
const refusalNote = (e) => {
  const note = pageSdk.refusalNote(e);
  lastFailure = { e, note };
  return note;
};
/** The visitor said no, in the review or in the wallet: an ending of its own, drawn as neutral, not as a failure. */
const isStop = (e) => e?.code === 'ReviewCancelled' || e?.code === 'WalletDeclined';
/** Whether the last review closed by itself (60 s) instead of being stopped: errorView words the two apart. */
let reviewExpired = false;
/** The same for a re-quote's question, which stopButton answers when its time is over. */
let requoteExpired = false;
/** The terms of a refusal for a too small arrival, kept the same way (for "Send … instead"). */
let lastTooSmall = null;
const neededArrival7 = (terms, error) => {
  const need = pageSdk.neededArrival7(terms);
  lastTooSmall = { terms, need, original: error?.message, exposed: error?.exposed === true };
  return need;
};

// ---------------------------------------------------------------- formatting

const explorer = (kind, id) => `${(!state.untrusted && state.config?.explorer) || `https://stellar.expert/explorer/${PINNED.network}`}/${kind}/${id}`;

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else e.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) e.append(c);
  return e;
}
/** Replaces a node's children, skipping the empty slots (replaceChildren would write "null"). */
const fill = (node, ...kids) => node.replaceChildren(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
const link = (href, text) => el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
/** An element drawn from a descriptor (kept for language changes). */
const p$ = (tag, attrs, desc) => paint(el(tag, attrs), desc);
/** A link whose text is a descriptor; external links say they open a new tab. */
function linkTo(href, desc, attrs = {}) {
  const external = /^https?:/.test(href);
  const a = el('a', { href, ...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {}), ...attrs }, p$('span', {}, desc));
  if (external) a.append(p$('span', { class: 'vh' }, { key: 'a11y.newTab' })); // its text starts with the space
  return a;
}
/** A box: ticked for a thing done, a dash for one that did not have to be. */
const markBox = (done) => el('span', { class: done ? 'x' : 'x none', 'aria-hidden': 'true' });
/**
 * An amount written into cells ("24.7562 USDC" -> 24 . 7562000, then the asset's code). The cells hold real text, which
 * selects and copies; a screen reader gets the number whole. Anything that is not such an amount stays plain text.
 */
function cells(amount, { unit = true } = {}) {
  const [, int, dec = '', code = ''] = /^(\d{1,7})(?:\.(\d{1,7}))?(?: ([A-Z]+))?$/.exec(amount) ?? [];
  if (int === undefined) return el('span', { translate: 'no' }, amount);
  const digits = dec.padEnd(7, '0');
  const strip = (text, n) => el('span', { class: `comb n${n}` }, el('i', {}, text));
  const amt = el('span', { class: 'amt', role: 'img', 'aria-label': `${int}.${digits}` }, strip(int, int.length), el('b', {}, '.'), strip(digits, 7));
  return el('span', { class: 'nw', translate: 'no' }, amt, unit && code ? el('span', { class: 'unit' }, ` ${code}`) : null);
}
/** Amounts one above the other: `box`'s cells keep room for the longest whole part (--i), so the points and the ends line up. */
function lineUp(box, amounts) {
  box.style.setProperty('--i', Math.max(...amounts.map((v) => String(v).split('.')[0].length)));
  return box;
}
/** A Stellar transaction's hash as the page shortens them everywhere. */
const shortTx = (hash) => `${hash.slice(0, 8)}…${hash.slice(-4)}`;
/** Two decimals, rounded up (a rehearsal amount from 7-decimal stroops). */
function upToCents(v7) {
  const cents = (BigInt(v7) + 99_999n) / 100_000n;
  return `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
}

// ---------------------------------------------------------------- API

/** The relayer that served this page (same origin); errors carry the answer's code (page.mjs relayerApi). */
const api = relayerApi({ fetchImpl: globalThis.fetch.bind(globalThis) });
/** The same with an end to the wait: an answer that is not here, whole, after `ms` is a lost one (code Offline). */
const apiWithin = (ms) =>
  relayerApi({
    fetchImpl: async (url, init) => {
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), ms);
      try {
        const res = await fetch(url, { ...init, signal: stop.signal });
        const body = await res.text();
        return { ok: res.ok, status: res.status, json: async () => JSON.parse(body) };
      } finally {
        clearTimeout(timer);
      }
    },
  });

/** What the error panel needs besides the error: the captured note, the pinned deployment, the config. */
const errCtx = (f = null) => ({ note: f?.note ?? '', pinned: PINNED, config: state.config, instance: state.message?.instance ?? state.mode, reviewExpired, t: i18n.t });

// ---------------------------------------------------------------- recipient key

/** This tab's own store. A browser that keeps no site data gets one in memory: the page works, and a reload starts over. */
const [tabStore, tabKeeps] = (() => {
  try {
    sessionStorage.getItem(KEY_STORE);
    return [sessionStorage, true];
  } catch {
    const kept = new Map();
    return [{ getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) }, false];
  }
})();

function loadKey() {
  const saved = tabStore.getItem(KEY_STORE);
  if (saved) {
    try {
      return S.Keypair.fromSecret(saved);
    } catch {
      tabStore.removeItem(KEY_STORE);
    }
  }
  const kp = S.Keypair.random();
  tabStore.setItem(KEY_STORE, kp.secret());
  tabStore.setItem(KEY_MADE, new Date().toISOString());
  return kp;
}

function showKey() {
  const pub = state.kp.publicKey();
  $('pubkey').textContent = pub;
  $('pubkey').title = pub;
  if (state.config) $('account-link').href = explorer('account', pub);
  $('hookdata').textContent = hookHexFor(pub, PINNED);
}

/** A Circle burn may already be on its way to this address: ask before replacing the key. */
function askNewKey() {
  if (state.busy) return;
  // the same key newKey() would throw away: this tab's own, also behind a wallet once it has landed something
  const lost = !state.wallet || state.tabKeyUsed;
  const own = loadKey().publicKey();
  const burned = lost && !!savedBurn(own);
  const practice = burned || (lost && !state.wallet && practiceUnderWay()); // without a hash: asked for, or its answer was lost
  const started = practice || (lost && state.mode === 'circle' && ($('burn-hash').value.trim() || $('circle-message').value.trim()));
  if (!started) return newKey();
  // named: with a wallet connected it is not the address on the page
  paint($('newkey-text'), practice ? { key: burned ? 'practice.newKey' : 'practice.newKeyMaybe', vars: { address: { code: short(own, 4) } } } : { key: 'newkey.text' });
  $('newkey-dialog').showModal();
}

function newKey() {
  if (state.busy) return;
  // leaving the wallet goes back to this tab's own key, unless that one has landed something already
  if (!state.wallet || state.tabKeyUsed) {
    saveBurn(loadKey().publicKey(), null);
    tabStore.removeItem(KEY_STORE);
    tabStore.removeItem(RECEIPT_STORE);
    state.tabKeyUsed = false;
  }
  state.wallet = false;
  clearCircleFields();
  takeAddress(loadKey());
}

/** The burn and Circle's answer, pasted or filled in: they belonged to another address, or have landed. */
function clearCircleFields() {
  for (const id of ['circle-message', 'circle-attestation', 'burn-hash', 'iris-json']) $(id).value = '';
  drawIrisLink();
}

/** The page starts over with `kp`'s address: this tab's key, or the connected wallet as a signer. */
function takeAddress(kp) {
  state.kp = kp;
  state.takenAt = new Date();
  state.message = null;
  state.landed = null;
  state.failed = false;
  state.account = null;
  state.createdHere = false;
  state.lastAction = null;
  // the page stops looking at the old address's burn (this tab still keeps its hash, in case that address comes back)
  if (state.practice) clearFilled(state.practice);
  state.practice = null;
  state.trials.clear(); // its signatures were the old address's
  stash = {}; // the other mode's landing belonged to the old address
  $('message-box').hidden = true;
  $('message-box').replaceChildren();
  clearAmountError();
  $('amount-echo').hidden = true;
  setStatus('');
  resetTimeline();
  resetLanding();
  // the old address's facts go in the same tick, before the new address is looked up
  $('account-facts').replaceChildren();
  paint($('step1-intro'), { key: state.wallet ? 'account.checking' : 'guide.step1' });
  paint($('badge'), { key: 'account.checking' });
  $('badge').className = 'badge wait';
  drawKeySource();
  showKey();
  updateButtons();
  if (resumePractice()) setMode('circle'); // where it is followed
  refreshAccount();
  $('step-1').scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
}

// ---------------------------------------------------------------- the visitor's own wallet (optional)

/** The wallet's official site (its extension is installed from there, never from this page). */
const WALLET_SITE = 'https://varialwallet.com/';

/** Whose address step 1 shows, in words: this tab's own key, or the wallet's. */
function drawKeySource() {
  paint($('step-1-name'), { key: state.wallet ? 'wallet.heading' : 'recipient.heading' });
  paint($('recipient-hint'), { key: state.wallet ? 'wallet.hint' : 'recipient.hint' });
  paint($('keep-open'), { key: state.wallet ? 'circle.keepOpenWallet' : 'circle.keepOpen' });
  $('use-wallet').hidden = state.wallet;
  walletNote(null);
}

/** The line above step 1's buttons: what the wallet is doing, or why it is not connected. */
function walletNote(desc, more = null) {
  const box = $('wallet-note');
  fill(box, desc ? p$('p', {}, desc) : null, more);
  box.hidden = !desc;
}

/**
 * "Use my Varial wallet": asks the wallet for its testnet address and lands there, with the wallet signing
 * (wallet-signer.mjs's walletSigner in place of the key; the rest of the page is the same). Loaded on the click, so
 * a browser without the wallet, or a failure here, never touches the address this tab made.
 */
async function useWallet() {
  if (state.busy || state.connecting) return;
  state.connecting = true;
  updateButtons();
  walletNote({ key: 'wallet.asking' });
  try {
    const { connectWallet, walletSigner } = await import('/sdk/wallet-signer.mjs');
    const wallet = globalThis.freighterApi; // the wallet's client, set by /vendor/varial-sdk.min.js
    const address = await connectWallet(wallet);
    const signer = walletSigner({ wallet, address });
    walletNote(null);
    if (state.busy) return; // a landing was started meanwhile with the address already on the page: it stays
    if (state.account?.exists) state.tabKeyUsed = true;
    state.wallet = true;
    takeAddress(signer);
    toast({ key: 'wallet.connected' });
  } catch (e) {
    walletNote(errorView(e, errCtx()).headline, e?.code === 'NoWallet' ? linkTo(WALLET_SITE, { key: 'wallet.get' }) : null);
  } finally {
    state.connecting = false;
    updateButtons();
  }
}

// ---------------------------------------------------------------- account badge

async function refreshAccount() {
  if (!state.busy) {
    state.inLanding = false;
    lastFailure = null;
    lastTooSmall = null;
  }
  const pub = state.kp.publicKey();
  const badge = $('badge');
  badge.className = 'badge wait';
  paint(badge, { key: 'account.checking' });
  state.checking = true;
  drawSteps();
  try {
    let a;
    try {
      a = await api(`/api/account/${pub}`);
    } catch (e) {
      // the relayer is busy (its upstream budget): asked once more after the short wait it gave
      if (e.status !== 503 || !(e.retryAfterSec <= BUSY_RETRY_MAX_SEC)) throw e;
      paint(badge, { key: 'account.busyRetry', vars: { wait: { wait: e.retryAfterSec } } });
      await sleep(e.retryAfterSec * 1000);
      if (pub !== state.kp.publicKey()) return;
      a = await api(`/api/account/${pub}`);
    }
    if (pub !== state.kp.publicKey()) return; // the key changed meanwhile
    state.account = a;
    if (a.instances?.circle?.landingNeeded === false && state.practice?.phase === 'complete') practiceDone(state.practice);
    const facts = $('account-facts');
    facts.replaceChildren();
    if (!a.exists) {
      badge.className = 'badge no';
      paint(badge, { key: 'account.none' });
    } else {
      badge.className = 'badge yes';
      paint(badge, { key: 'account.exists', vars: { balance: `${fmtAmount(a.xlm, 0)} XLM` } });
      for (const [c, line] of Object.entries(a.trustlines)) {
        facts.append(p$('dt', {}, { key: 'account.trustline', vars: { asset: c } }), p$('dd', {}, line ? { key: 'account.trustline.open', vars: { balance: fmtAmount(line.balance) } } : { key: 'account.trustline.none' }));
      }
    }
    const [fresh, created] = state.wallet ? ['step1.wallet', 'step1.walletCreated'] : ['guide.step1', 'step1.created'];
    paint($('step1-intro'), { key: !a.exists ? fresh : state.createdHere ? created : 'step1.exists' });
    if (state.landed) drawBalance(a);
  } catch (e) {
    badge.className = 'badge wait';
    paint(badge, { key: 'account.lookupFailed', vars: { reason: errorView(e, errCtx()).headline } });
  }
  state.checking = false;
  updateButtons();
}

// ---------------------------------------------------------------- status and timeline

/** The status line: English from the fixed functions (localized), or a descriptor. */
function setStatus(text, kind = '') {
  const s = $('status');
  s.className = `status ${kind}`;
  if (text === 'Landing…') beginLanding();
  // stopped before signing (the review, the wallet, or a re-quote): the button's hint says so, where the visitor is
  if (state.inLanding) state.stopped = kind === 'muted' ? stopHint() : null;
  if (!text) paint(s, null);
  else if (typeof text === 'object') paint(s, text);
  else {
    const f = lastFailure;
    paint(s, f && text === f.e?.message ? errorView(f.e, errCtx(f)).headline : localizeText(text).parts);
  }
  statusLook();
  paint($('land-hint'), landHint());
}
/** While a panel, a field error or the receipt says it, the status line is for screen readers only. */
function statusLook() {
  $('status').classList.toggle('vh', !$('alert').hidden || !$('amount-error').hidden || (!!state.landed && !$('result').hidden));
}

/** One line of the log: a box, what happened, when (null: this page was not there to see it), and the details. */
function logLine(kind, at) {
  const title = el('div', { class: 'title' });
  const detail = el('div', { class: 'detail' });
  const time = at ? el('time', { datetime: at.toISOString(), translate: 'no' }, at.toTimeString().slice(0, 8)) : null;
  return { title, detail, li: el('li', { class: kind }, el('span', { class: 'tl-dot', 'aria-hidden': 'true' }), el('div', { class: 'tl-body' }, el('div', { class: 'tl-top' }, title, time), detail)) };
}
/** What had happened before a deposit starts: the address, and in the Circle tab the demo's own transfer to it. */
function logStart() {
  const out = [];
  if (state.kp) {
    const made = new Date(state.wallet ? state.takenAt : tabStore.getItem(KEY_MADE) ?? NaN);
    out.push([state.wallet ? 'tl.address.wallet' : 'tl.address', Number.isNaN(made.getTime()) ? null : made, { code: short(state.kp.publicKey(), 4) }]);
  }
  const run = state.mode === 'circle' ? state.practice : null;
  if (run?.burnTx && ['attesting', 'complete'].includes(run.phase)) out.push(['tl.burned', run.times.attesting ?? null, { node: linkTo(burnUrl(run.burnTx), { key: 'practice.viewBurn' }) }]);
  if (run?.message) {
    out.push(['tl.attested', run.times.complete ?? null, { key: 'tl.circle.detail', vars: run.detail }]);
    if (!run.landed) out.push(['practice.line3', run.times.complete ?? null, null]);
  }
  return out;
}
/** The log starts over with logStart's lines; `step` adds the deposit's own under them. */
function resetTimeline() {
  const lines = logStart();
  $('timeline').replaceChildren(...lines.map(([key, at, detail]) => {
    const l = logLine('ok', at);
    paint(l.title, { key });
    paint(l.detail, detail);
    l.li.dataset.start = key;
    return l.li;
  }));
  quietLog();
}
/** On a narrow screen the log is not shown for the address alone (style.css). */
function quietLog() {
  document.querySelector('.log-col').toggleAttribute('data-quiet', $('timeline').children.length < 2);
}
/** The same while no deposit has started, when one of those lines is new (drawPractice). */
function freshenLog() {
  const have = [...$('timeline').children];
  if (have.some((li) => !li.dataset.start && !li.classList.contains('empty'))) return;
  if (have.map((li) => li.dataset.start).join() !== logStart().map(([key]) => key).join()) resetTimeline();
}

/** English (from the fixed functions) or a descriptor, drawn in the visitor's language. */
function paintText(node, text) {
  if (text && typeof text === 'object' && !(text instanceof Node)) paint(node, text);
  else paint(node, localizeText(text).parts);
}

/** Detail nodes (English strings, elements, descriptors) -> one drawing in the visitor's language. */
function detailDesc(nodes) {
  const out = [];
  for (const n of nodes) {
    if (n === null || n === undefined || n === false || n === '') continue;
    if (typeof n === 'string') {
      if (!n.trim()) continue;
      if (n.trim() === '·') continue; // what stood on its two sides stands apart without it
      if (/^[\s:,;.\-–—]+$/.test(n)) out.push({ raw: n.trim() });
      else out.push(...localizeText(n).parts);
    } else if (n instanceof Element) {
      if (!n.hasAttribute('data-l10n') && n.children.length === 0 && n.textContent.trim()) {
        const text = n.textContent;
        paint(n, n.tagName === 'A' && text === 'transaction' ? { key: 'common.transaction' } : localizeText(text).parts);
      }
      out.push({ node: n });
    } else if (n instanceof Node) out.push({ node: n });
    else out.push(n);
  }
  return out;
}

/** Adds a step; returns a function that updates it ({ok|fail|wait|skip}, title, detail nodes). */
function step(title, detail = '', kind = 'wait') {
  const t = $('timeline');
  t.querySelector('.empty')?.remove();
  const { li, title: titleEl, detail: detailEl } = logLine(kind, new Date());
  t.append(li);
  quietLog();
  paintText(titleEl, title);
  paint(detailEl, detailDesc([detail]));
  const phase = phaseOf(title);
  track(phase, kind);
  followTimeline(t);
  const update = (k, newTitle, ...newDetail) => {
    li.className = k;
    update.settled = k !== 'wait';
    if (newTitle) paintText(titleEl, newTitle);
    const nodes = newDetail.filter((x) => x !== null && x !== undefined && x !== false);
    const last = nodes.at(-1);
    const actions = last instanceof Element && last.classList.contains('actions') ? nodes.pop() : null;
    const f = lastFailure;
    const failure = (k === 'fail' || k === 'skip') && f && typeof nodes[0] === 'string' && f.e?.message && nodes[0].startsWith(f.e.message);
    const ledgerLine = nodes[0] === 'Ledger ' && /^\d+$/.test(nodes[1] ?? '') && nodes[3] instanceof Element;
    const shown = newTitle ?? title;
    // the visitor's own stop, before the first signature or at a re-quote's question: neutral
    if (k === 'skip' && (failure ? isStop(f.e) : String(nodes[0]).endsWith(' Stopped: nothing was signed for the new terms.'))) li.className = 'skip stop';
    if (failure && isStop(f.e)) drawStop(detailEl, f);
    else if (failure) drawFailure(detailEl, f, nodes);
    else if (ledgerLine) drawSubmitted(detailEl, nodes);
    else if (k === 'ok' && shown === 'Recipient signs in this browser') paint(detailEl, [{ key: state.wallet ? 'tl.sign.wallet' : 'tl.sign.plain' }, { node: technical(detailDesc(nodes)) }]);
    else if (k === 'ok' && shown === 'Relayer quotes the terms' && state.lastTerms) paint(detailEl, [quoteLine(state.lastTerms), ...detailDesc(nodes)]);
    else if (nodes.length || actions) paint(detailEl, detailDesc(actions ? [...nodes, { key: 'dialog.waiting' }] : nodes));
    track(phaseOf(shown) ?? phase, k, { asking: !!actions, landed: ledgerLine });
    followTimeline(t);
    if (actions) openRequote(shown, nodes, actions);
    if (k === 'fail' && shown === 'Too small to land') drawTooSmall(nodes);
    if (k === 'ok' && shown === 'Recipient signs in this browser') drawChecks(nodes);
    if (k === 'ok' && shown === REQUOTE_TITLES.down) toast({ key: 'toast.lower' });
  };
  update.settled = kind !== 'wait'; // its outcome is drawn: what comes next gets a step of its own (landMessage)
  return update;
}

/** The quote in one line: the fee and what the recipient keeps (the breakdown is folded under it). */
function quoteLine({ t, asset }) {
  const r = rowsFor(t, asset);
  if (!r.covered) return { key: 'terms.missing.value', vars: { shortfall: r.shortfall } };
  return { key: 'tl.quote.plain', vars: { fee: { amount: r.fee }, keep: r.xlm ? { key: 'terms.keep.withXlm', vars: { net: r.net, xlm: r.xlm } } : { amount: r.net } } };
}

/** Folded under "Technical details": the exact signed call, the fee measurements. */
function technical(desc) {
  return el('details', { class: 'more' }, p$('summary', {}, { key: 'details.technical' }), p$('div', {}, desc));
}

/** The newest step stays in view inside the log when that scrolls on its own (wide screens); the page never moves. */
function followTimeline(list) {
  const box = list.closest('.activity');
  if (box && box.scrollHeight > box.clientHeight + 1 && getComputedStyle(box).overflowY !== 'visible') box.scrollTop = box.scrollHeight;
}

/** The landing's four phases, from the timeline steps (ui-state.mjs). */
function track(phase, kind, opts = {}) {
  if (!phase) return;
  const before = state.phases;
  state.phases = phasesAfter(state.phases, phase, kind, opts);
  drawPhases(before);
}
function drawPhases(before = NO_PHASES) {
  $('progress').hidden = false;
  paintPhases();
  const live = ['live.terms', 'live.signed', 'live.sent'];
  for (const i of [1, 2, 3]) if (state.phases[i] === 'done' && before[i] !== 'done') paint($('progress-live'), { key: live[i - 1] });
  if (state.phases[4] === 'done' && before[4] !== 'done' && state.landed) paint($('progress-live'), { key: 'live.landed', vars: { ledger: state.landed.ledger } });
}

/** The phases' marks, and one line on what the active one is doing. */
function paintPhases() {
  for (const li of $('phases').children) {
    const s = state.phases[li.dataset.phase];
    li.dataset.state = s;
    paint(li.querySelector('.phase-state'), { key: `phase.state.${s}` });
  }
  const active = [1, 2, 3].find((i) => state.phases[i] === 'active');
  const why = $('progress-why');
  why.hidden = !active || !state.busy;
  paint(why, active && state.busy ? { key: active === 2 && state.wallet ? 'progress.why.wallet' : `progress.why.${active}` } : null);
}

/** Seconds since the landing started, with how long one usually takes. */
let clock = 0;
function startClock() {
  const t0 = Date.now();
  const node = $('progress-time');
  const tick = () => paint(node, { key: 'progress.elapsed', vars: { sec: Math.round((Date.now() - t0) / 1000) } });
  clearInterval(clock);
  tick();
  node.hidden = false;
  clock = setInterval(() => (state.busy && state.inLanding ? tick() : stopClock()), 1000);
}
function stopClock() {
  clearInterval(clock);
  clock = 0;
  $('progress-time').hidden = true;
  $('progress-why').hidden = true;
}

/** A landing starts (landMessage's first status): the progress, the checks and the result start over. */
function beginLanding() {
  state.inLanding = true;
  state.failed = false;
  state.landed = null;
  state.stopped = null;
  lastFailure = null;
  state.phases = NO_PHASES;
  hideAlert();
  $('checks').hidden = true;
  $('result').hidden = true;
  $('result-empty').hidden = false;
  drawPhases();
  startClock();
  updateButtons();
  // one move: to the progress, which takes the focus the disabled button had; then the page stays put
  const box = $('progress');
  box.focus({ preventScroll: true });
  box.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
}

function resetLanding() {
  state.phases = NO_PHASES;
  state.stopped = null;
  state.lastTerms = null;
  stopClock();
  $('progress').hidden = true;
  $('checks').hidden = true;
  $('receipt').hidden = true;
  $('result').hidden = true;
  $('result-empty').hidden = false;
  hideAlert();
}

/** "Ledger N · <tx>": the landing is on the ledger. The hash goes on a line of its own. */
function drawSubmitted(detailEl, nodes) {
  const a = nodes[3];
  a.classList.add('id', 'tl-tx');
  paint(a, { raw: shortTx(a.href.split('/').pop()) });
  paint(detailEl, [{ key: 'tl.submit.done', vars: { ledger: nodes[1] } }, { node: a }]);
  state.landed = { ledger: nodes[1], explorer: a.href, instance: state.message?.instance ?? state.mode, tried: triedBefore(state.message, Number(nodes[1])) };
  practiceLanded(state.message);
}

/** The checks list, after the recipient signed (the signed step's own words say which ones fell back). */
function drawChecks(nodes) {
  const priceOk = nodes.some((n) => typeof n === 'string' && n.includes('XLM price checked in this tab'));
  const costOk = nodes.some((n) => n instanceof Element && n.classList.contains('measured'));
  const item = (ok, key) => el('li', { class: ok ? 'ok' : 'warn' }, p$('span', { class: 'vh' }, { key: ok ? 'check.ok' : 'check.warn' }), p$('span', {}, { key }));
  $('checks-list').replaceChildren(
    item(true, 'checks.pinned'),
    item(true, 'checks.formula'),
    item(priceOk, priceOk ? 'checks.priceOk' : 'checks.priceWarn'),
    item(costOk, costOk ? 'checks.costOk' : 'checks.costWarn'),
    item(true, 'checks.window'),
  );
  $('checks').open = true; // folded once the deposit has arrived (drawResult)
  $('checks').hidden = false;
}

// ---------------------------------------------------------------- errors

function hideAlert() {
  $('alert').hidden = true;
  $('alert').replaceChildren();
  statusLook();
}

/**
 * Where the panel goes: in step 3 right under the progress, next to the button; in step 2 under the button
 * that was pressed (the rehearsal's Send, or the Circle steps).
 */
function placeAlert(box, stepNo) {
  if (stepNo === 3) {
    const before = $('checks');
    if (box.nextElementSibling !== before) before.before(box);
    return;
  }
  const block = document.querySelector(`#step-2 .mode-only[data-only="${state.mode}"]`);
  const after = block?.querySelector(state.mode === 'rehearsal' ? '.step-actions' : '.sub-steps') ?? null;
  if (state.mode === 'circle') $('manual-steps').open = true; // the panel is about what was pasted there: never folded away with it
  if (after) {
    if (after.nextElementSibling !== box) after.after(box);
  } else $('message-box').before(box);
}

/** The panel for a failure: what happened, what happened to the funds, what to do, the details. */
function showAlert(v, e, { stepNo = 3, action = null } = {}) {
  const box = $('alert');
  placeAlert(box, stepNo);
  // an attestation made anew is pasted into the manual steps' fields: not folded away, and one press from here
  const paste = v.reattest && state.mode === 'circle' ? btn({ key: 'action.checkMessage' }, () => $('circle-message').focus(), false) : null;
  if (paste) $('manual-steps').open = true;
  fillAlert(box, v, [action ?? actionFor(v, e), paste, v.tx ? linkTo(v.tx, { key: 'common.viewTx' }, { class: 'btn btn-secondary' }) : null]);
  state.failed = true;
  statusLook();
  paint($('land-hint'), landHint());
  box.querySelector('.alert-title').focus({ preventScroll: true });
  box.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
}

/** A panel's content from errorView's answer and its actions (the first one waits for the time the relayer asked for). */
function fillAlert(box, v, acts) {
  box.className = `alert-panel tone-${v.tone}`;
  const actions = el('div', { class: 'alert-actions' }, acts);
  const wait = v.wait ? p$('p', { class: 'alert-wait' }, { key: 'err.retry', vars: { wait: { wait: v.wait } } }) : null;
  fill(box,
    p$('p', { class: 'alert-title', tabindex: '-1' }, v.headline),
    v.rows ? el('dl', { class: 'facts alert-rows' }, v.rows.flatMap(([label, amount]) => [p$('dt', {}, label), p$('dd', {}, amount)])) : null,
    v.next ? p$('p', {}, v.next) : null,
    v.funds ? el('p', {}, p$('strong', {}, { key: 'funds.heading' }), ' ', p$('span', {}, v.funds)) : null,
    v.reattest ? p$('p', {}, v.reattest) : null,
    wait,
    actions.childElementCount ? actions : null,
    v.code || v.original
      ? el(
          'details',
          { class: 'more' },
          p$('summary', {}, { key: 'details.technical' }),
          el('dl', { class: 'facts' }, v.code ? [p$('dt', {}, { key: 'details.code' }), el('dd', {}, el('code', { translate: 'no' }, v.code))] : null, v.original ? [p$('dt', {}, { key: 'details.original' }), el('dd', { lang: 'en' }, v.original)] : null),
        )
      : null,
  );
  for (const b of actions.querySelectorAll('.btn')) b.classList.add('btn-wrap');
  box.hidden = false;
  if (v.wait) countdown(wait, actions.querySelector('button'), v.wait);
}

/** A rehearsal amount the relayer or the page refused: said under the field, which keeps the focus. */
function isAmountError(e) {
  return e?.code === 'BadAmount' || String(e?.message ?? '').startsWith('the rehearsal amount must be');
}
function showAmountError(v) {
  const input = $('rehearsal-amount');
  const note = $('amount-error');
  paint(note, v.headline);
  note.hidden = false;
  input.setAttribute('aria-invalid', 'true');
  state.failed = true;
  setStatus(v.headline, 'bad');
  state.focusAfter = input; // the field is disabled until the request has ended (updateButtons)
  input.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' });
}
function clearAmountError() {
  $('amount-error').hidden = true;
  paint($('amount-error'), null);
  $('rehearsal-amount').removeAttribute('aria-invalid');
  statusLook();
}

/** The wait the relayer asked for, counted down; the retry button waits for it. */
function countdown(node, button, sec) {
  let left = Math.ceil(sec);
  if (button) button.disabled = true;
  const timer = setInterval(() => {
    left -= 1;
    if (!node.isConnected) return clearInterval(timer);
    if (left <= 0) {
      clearInterval(timer);
      node.hidden = true;
      if (button) button.disabled = false;
      return;
    }
    paint(node, { key: 'err.retry', vars: { wait: { wait: left } } });
  }, 1000);
}

/** A button of a panel. */
function btn(key, fn, primary = true) {
  const b = p$('button', { type: 'button', class: primary ? 'btn btn-primary' : 'btn btn-secondary' }, key);
  b.addEventListener('click', fn);
  return b;
}
/** The one action the panel offers (i18n.mjs ERROR_TABLE). */
function actionFor(v, e) {
  switch (v.action) {
    case 'tryAgain':
    case 'wait':
      return state.lastAction ? btn({ key: 'action.tryAgain' }, () => state.lastAction()) : null;
    case 'landAgain':
      return state.message && !state.message.refused ? btn({ key: 'action.landAgain' }, () => (state.message.instance === 'circle' ? landCircle() : startWithLimits(state.message))) : null;
    case 'reload':
      return btn({ key: 'action.reload' }, () => location.reload());
    case 'newKey':
      return btn({ key: 'recipient.newKey' }, askNewKey);
    case 'sendNew':
      return btn({ key: 'action.sendNew' }, () => (setMode('rehearsal'), sendRehearsal()));
    case 'changeAmount':
      return btn({ key: 'action.changeAmount' }, () => (setMode('rehearsal'), $('rehearsal-amount').focus(), $('rehearsal-amount').select()));
    case 'changeLimit':
      return btn({ key: 'action.changeLimit' }, () => openLimit(state.message?.instance ?? state.mode, e?.code === 'AboveFeeLimit' ? 'max-fee' : 'min-net'));
    case 'connectWallet':
      return btn({ key: 'action.connectAgain' }, useWallet);
    case 'getWallet':
      return linkTo(WALLET_SITE, { key: 'wallet.get' }, { class: 'btn btn-secondary' });
    case 'focusMessage':
      return btn({ key: 'action.checkMessage' }, () => (setMode('circle'), ($('manual-steps').open = true), $('circle-message').focus()));
    case 'copyReattest':
      return btn({ key: 'action.copyReattest' }, (ev) => copyText(v.reattestRequest, ev.currentTarget));
    case 'burnYourself':
      return linkTo('#manual-steps', { key: 'practice.yourself' }, { class: 'btn btn-secondary' }); // chrome.mjs opens the fold
    case 'evidence':
      return linkTo('#evidence', { key: 'nav.evidence' }, { class: 'btn btn-secondary' });
    case 'runIt':
      return linkTo('#run', { key: 'nav.run' }, { class: 'btn btn-secondary' });
    case 'deployment':
      return linkTo('#deployment', { key: 'action.seeDeployment' }, { class: 'btn btn-secondary' });
    default:
      void e;
      return null;
  }
}

/** A failed landing step: the headline and the funds line from the error, and the panel. */
function drawFailure(detailEl, f, nodes) {
  const v = errorView(f.e, errCtx(f));
  const a = nodes.find((n) => n instanceof Element && n.tagName === 'A');
  if (a) paint(a, { key: 'common.transaction' });
  paint(detailEl, [v.headline, v.funds, a ? { node: a } : null]);
  showAlert(v, f.e, { stepNo: 3 });
}

/** The same next to the button: what was stopped and what is left behind (nothing, or an entry signed earlier). */
function stopHint() {
  const e = lastFailure?.e;
  if (!isStop(e)) return { key: requoteExpired ? 'status.stoppedLate' : 'status.stopped' }; // stopped at a re-quote's question
  const v = errorView(e, errCtx());
  const expired = reviewExpired && e.code === 'ReviewCancelled';
  return e.released > 0 ? [v.headline, v.funds, v.next] : [{ key: expired ? 'land.hintExpired' : 'land.hintStopped' }, v.next];
}

/** Stopped before signing: said in the step, and next to the button (landHint). No panel: nothing went wrong. */
function drawStop(detailEl, f) {
  const v = errorView(f.e, errCtx(f));
  paint(detailEl, [v.headline, v.funds, v.next]);
}

/** An arrival can also become too small after a signed entry triggers a new quote. */
function drawTooSmall(nodes) {
  const need = lastTooSmall?.need ?? null;
  const t = lastTooSmall?.terms ?? null;
  const rehearsal = (state.message?.instance ?? state.mode) === 'rehearsal';
  let action = null;
  let suggest = null;
  if (need !== null && rehearsal) {
    const max6 = state.config?.rehearsal?.maxAmount6;
    const s = suggestRehearsal7(need, t?.breakdown ? { ...t.breakdown, fee7: t.fee7 } : null, max6 !== undefined ? BigInt(max6) * 10n : null);
    if (s) {
      const amount = fmt7(s.amount7, 0);
      action = p$('button', { type: 'button', class: 'btn btn-primary' }, { key: 'receipt.sendInstead', vars: { need: `${amount} TESTUSD` } });
      action.addEventListener('click', () => {
        $('rehearsal-amount').value = amount;
        sendRehearsal();
      });
      if (s.keep7 !== null && s.keep7 > 0n) suggest = { key: 'receipt.suggest', vars: { amount: `${amount} TESTUSD`, net: `${cents7(s.keep7)} TESTUSD` } };
    }
  }
  // Rehearsals can be regenerated. A real burn already happened on the source chain.
  const next = rehearsal
    ? (need === null ? null : [{ key: 'tooSmall.need', vars: { need: `${upToCents(need)} TESTUSD` } }, suggest])
    : [need === null ? null : { key: 'receipt.circleNeed', vars: { need: `${fmt7(need)} USDC` } }, { key: lastTooSmall?.exposed ? 'err.exposedWait' : 'receipt.circleRetry' }];
  showAlert({ headline: nodes[0], next, funds: null, tone: 'safe', code: 'ArrivalTooSmall', original: lastTooSmall?.original, wait: null, tx: null, reattest: null }, null, { stepNo: rehearsal ? 2 : 3, action });
  // a rehearsal is asked for again in step 2: the panel is there, under its button, and step 3 is as before the first one
  if (rehearsal) $('progress').hidden = $('receipt').hidden = true;
}

/** An error outside landMessage (asking for a rehearsal, a pasted message, the config): status and panel. */
function showError(e, stepNo) {
  const v = errorView(e, errCtx());
  if (stepNo === 2 && state.mode === 'rehearsal' && isAmountError(e)) {
    showAmountError(v);
    return;
  }
  showAlert(v, e, { stepNo });
  setStatus(v.headline, 'bad');
}

// ---------------------------------------------------------------- buttons and steps

function updateButtons() {
  const m = state.message;
  const inst = m && state.account?.instances?.[m.instance];
  const off = state.busy || state.stale || state.untrusted || !state.config;
  const landing = state.busy && state.inLanding;
  $('land').disabled = off || !m || m.refused || m.instance !== 'rehearsal' || !inst?.landingNeeded;
  $('send-rehearsal').disabled = off;
  $('rehearsal-amount').disabled = off;
  for (const input of document.querySelectorAll('.receipt-limits input')) input.disabled = off;
  // with the demo's own transfer on offer, step 3 opens once there is a message to land (as the rehearsal's does)
  $('circle-land').disabled = off || (practiceOn() && !circleFilled());
  $('new-key').disabled = state.busy;
  $('use-wallet').disabled = state.busy || state.connecting;
  // black is the next thing to press: not this button again once a rehearsal is ready, was too small (the panel under it
  // has the amount that is enough), or has arrived
  $('send-rehearsal').className = m || state.landed ? 'btn btn-secondary' : 'btn btn-primary';
  paint($('land-hint'), landHint());
  // the blank receipt's first line, for an address that has an account and lacks this token's trustline: no account is opened
  const has = state.account?.exists ? state.account.instances?.[state.mode] : null;
  // (and the lead line does not say that it has no account)
  if (!state.account || state.account.instances?.circle?.landingNeeded) paint($('circle-lede'), { key: state.account?.exists ? 'try.ledeCircleOpen' : 'try.ledeCircle' });
  paint($('chip-account'), has?.landingNeeded ? { key: 'did.advanced', vars: { xlm: `${fmt7(BigInt(has.quoteAdvance), 0)} XLM` } } : { key: 'did.account' });
  // while a landing runs the status line stays quiet (the progress announces each phase once)
  $('try-panel').toggleAttribute('data-busy', landing);
  $('try-panel').toggleAttribute('data-landed', !!state.landed);
  $('status').setAttribute('aria-live', landing ? 'off' : 'polite');
  if (!landing && clock) stopClock();
  drawPractice();
  drawSteps();
  drawTrial();
  if (state.focusAfter && !state.busy) {
    const land = $(state.mode === 'circle' ? 'circle-land' : 'land');
    const target = state.focusAfter === 'land' ? (land.disabled || land.hidden ? $('status') : land) : state.focusAfter;
    state.focusAfter = null;
    target.focus({ preventScroll: true });
    if (target instanceof HTMLInputElement) target.setSelectionRange(target.value.length, target.value.length); // to go on typing
  }
}

/** Why the button of step 3 is not available yet, or that it is. */
function landHint() {
  if (state.untrusted || state.stale) return { key: 'land.hintBlocked' };
  if (!state.config) return state.noRelayer ? null : { key: 'land.hintWaiting' }; // null: the status line says it
  if (state.landed) return state.busy ? { key: 'land.hintReading' } : null;
  if (state.busy && state.inLanding) return { key: 'land.hintBusy' };
  if (state.stopped) return state.stopped;
  if (state.failed && !$('alert').hidden && $('alert').closest('#step-3')) return null; // the panel says it
  if (state.mode === 'circle') {
    if (circleFilled() || (!practiceOn() && state.message?.instance === 'circle')) return null;
    if (practiceUnderWay() && !state.practice.error) return { key: 'practice.hintWait' };
    return { key: practiceOn() && practiceOfferNow() === 'send' ? 'practice.hintFirst' : 'circle.hintPaste' };
  }
  const inst = state.account?.instances?.rehearsal;
  if (inst && !inst.landingNeeded) return { key: 'land.hintNotNeeded' };
  const m = state.message;
  if (!m || m.instance !== 'rehearsal') return { key: 'land.hintFirst' };
  if (m.refused) return { key: 'land.hintTooSmall' };
  return { key: 'rehearsal.ready' };
}

/** Whether the Circle tab's two fields hold something to land (pasted, or filled in by the page). */
const circleFilled = () => !!($('circle-message').value.trim() && $('circle-attestation').value.trim());

function drawSteps() {
  const circle = state.mode === 'circle';
  const inst = state.account?.instances?.[circle ? 'circle' : 'rehearsal'];
  const states = stepStates({
    accountKnown: !!state.account,
    checking: state.checking || !state.config,
    unavailable: !!state.noRelayer,
    notNeeded: !!inst && !inst.landingNeeded && !state.landed,
    hasMessage: circle ? circleFilled() || state.message?.instance === 'circle' : state.message?.instance === 'rehearsal',
    landing: state.busy && state.inLanding,
    failed: state.failed,
    landed: !!state.landed,
    // a wrong amount is put right in step 2, also after a transfer that was fine
    refused: !!state.message?.refused || (!circle && !$('amount-error').hidden),
  });
  const active = activeStep(states);
  // the demo's own Circle transfer is on its way: nothing for the visitor to do in step 2 but wait
  if (circle && states[2] === 'current' && practiceUnderWay() && !state.practice.error && !state.practice.paused) states[2] = 'working';
  for (const card of document.querySelectorAll('#try-panel .step-card')) {
    const s = states[card.dataset.step];
    card.dataset.state = s;
    if (Number(card.dataset.step) === active) card.setAttribute('aria-current', 'step');
    else card.removeAttribute('aria-current');
    const badge = card.querySelector('.step-badge');
    badge.dataset.state = s;
    paint(badge, { key: `step.state.${s}` });
  }
}

/**
 * Each mode keeps its own landing (message, progress, receipt, checks, result, Activity and status): a
 * rehearsal's test-token amounts never show in the Circle tab, and coming back shows the rehearsal as it was.
 */
const MODE_FIELDS = ['message', 'landed', 'failed', 'stopped', 'phases', 'lastTerms', 'lastAction'];
const MODE_KIDS = ['timeline', 'message-box', 'receipt-body', 'checks-list', 'result', 'alert'];
const MODE_SHOWN = ['message-box', 'receipt', 'checks', 'result', 'result-empty', 'alert', 'progress'];
let stash = {};
function saveMode(mode) {
  const alert = $('alert');
  stash[mode] = {
    fields: Object.fromEntries(MODE_FIELDS.map((k) => [k, state[k]])),
    kids: Object.fromEntries(MODE_KIDS.map((id) => [id, [...$(id).childNodes]])),
    shown: Object.fromEntries(MODE_SHOWN.map((id) => [id, $(id).hidden])),
    status: { desc: descOf($('status')), cls: $('status').className },
    alert: { cls: alert.className, parent: alert.parentElement, next: alert.nextSibling },
  };
}
function loadMode(mode) {
  const s = stash[mode];
  delete stash[mode];
  lastFailure = null;
  lastTooSmall = null;
  if (!s) {
    for (const k of MODE_FIELDS) state[k] = null;
    state.failed = false;
    state.phases = NO_PHASES;
    $('message-box').replaceChildren();
    $('message-box').hidden = true;
    resetTimeline();
    resetLanding();
    $('checks-list').replaceChildren();
    $('receipt-body').replaceChildren();
    $('result').replaceChildren();
    paint($('status'), null);
    $('status').className = 'status';
    return;
  }
  Object.assign(state, s.fields);
  for (const id of MODE_KIDS) $(id).replaceChildren(...s.kids[id]);
  for (const id of MODE_SHOWN) $(id).hidden = s.shown[id];
  const alert = $('alert');
  alert.className = s.alert.cls;
  if (s.alert.parent?.isConnected) s.alert.parent.insertBefore(alert, s.alert.next?.parentNode === s.alert.parent ? s.alert.next : null);
  paint($('status'), s.status.desc ?? null);
  $('status').className = s.status.cls;
  for (const id of MODE_KIDS) redraw($(id)); // in case the language changed meanwhile
  $('checks').open = !state.landed;
  freshenLog();
  quietLog();
  paintPhases();
  statusLook();
}

/** The chosen tab, its panel and its lede: `sign` is the third one's, which leaves the mode of the other two as it is. */
function drawTabs({ sign = false, focus = false } = {}) {
  $('try-panel').hidden = sign;
  $('sign-panel').hidden = $('sign-lede').hidden = !sign;
  for (const tab of document.querySelectorAll('[role="tab"]')) {
    const on = tab.dataset.mode === (sign ? 'sign' : state.mode);
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    if (on && focus) tab.focus();
  }
  for (const n of document.querySelectorAll('.mode-only')) n.hidden = n.dataset.only !== state.mode;
  if (sign) for (const n of document.querySelectorAll('.try-head .mode-only')) n.hidden = true;
  signHint(!sign && signOn());
}

/** Rehearsal or Circle: one panel, the blocks of the other mode hidden, each mode's own landing shown. */
function setMode(mode, { focus = false } = {}) {
  if (state.busy || (mode !== 'rehearsal' && mode !== 'circle')) return;
  if (mode !== state.mode) {
    saveMode(state.mode);
    state.mode = mode;
    loadMode(mode);
  }
  const panel = $('try-panel');
  panel.dataset.mode = mode;
  panel.setAttribute('aria-labelledby', `tab-${mode}`);
  drawTabs({ focus });
  updateButtons();
  if (mode === 'circle') refreshPractice();
}

// ---------------------------------------------------------------- rehearsal

async function sendRehearsal() {
  if (state.busy) return;
  state.lastAction = sendRehearsal;
  state.busy = true;
  state.failed = false;
  hideAlert();
  clearAmountError();
  updateButtons();
  setStatus({ key: 'rehearsal.asking' });
  try {
    // the tab asks for an amount it chose itself and checks the message is exactly that (page.mjs);
    // a decimal comma (a phone keypad in es and pt-BR) is the network's point
    const input = $('rehearsal-amount');
    // a field the visitor has not touched waits a little for the default from current costs (followCosts), and says so
    if (state.amount.pending && !state.amount.settled && !state.amount.typed && !state.amount.asked) {
      setStatus({ key: 'rehearsal.checkingCosts' });
      await Promise.race([state.amount.pending, sleep(DEFAULT_WAIT_MS)]);
      setStatus({ key: 'rehearsal.asking' });
    }
    // an untouched field asks for that default, also when it came while the cursor was in the field
    if (!state.amount.typed && !state.amount.asked) applyCostDefault({ atSend: true });
    state.amount.asked = true;
    const amount = normalizeAmount(input.value, i18n.locale) || state.amount.fallback;
    if (amount !== state.amount.shown) hideAmountDefault(); // its note is about the page's own default
    const amount6 = rehearsalAmount6(amount);
    // said only when it is not what was typed ("2,5" -> 2.50 TESTUSD; 6 decimals at most, so exact)
    const asTyped = input.value.trim() === amount;
    if (!asTyped) input.value = amount;
    paint($('amount-echo'), asTyped ? null : { key: 'rehearsal.amountEcho', vars: { amount: `${fmt7(amount6 * 10n)} TESTUSD` } });
    $('amount-echo').hidden = asTyped;
    const r = await api('/api/rehearsal/message', { recipient: state.kp.publicKey(), amount });
    state.message = rehearsalMessageFor(r, state.kp.publicKey(), { amount6 });
    state.landed = null;
    resetLanding();
    const { parsed } = state.message;
    showMessage(state.message);
    resetTimeline();
    step({ key: 'tl.rehearsal.title' }, [
      { key: 'tl.circle.detail', vars: messageVars(parsed, assetCode(r.asset)) },
      { node: p$('p', { class: 'tl-disclosure' }, { key: 'step2.disclosure' }) },
      { node: technical({ key: 'tl.rehearsal.technical' }) },
    ], 'ok');
    const inst = state.account?.instances?.rehearsal;
    if (inst && !inst.landingNeeded) setStatus({ key: 'rehearsal.notNeeded', vars: { asset: assetCode(inst.asset) } }, 'muted');
    else setStatus({ key: 'rehearsal.ready' });
  } catch (e) {
    showError(e, 2);
  } finally {
    state.busy = false;
    updateButtons();
  }
  if (state.message?.instance === 'rehearsal' && !state.failed && !$('land').disabled) $('land').focus();
}

/** What a transfer's message says, for the log: how much, to whom, its nonce. */
const messageVars = (parsed, code) => ({ amount: `${fmt7(parsed.arrival7)} ${code}`, recipient: { code: short(parsed.recipient, 4) }, nonce: { code: short(parsed.nonce, 8) } });

function showMessage(m) {
  const box = $('message-box');
  const asset = PINNED.instances[m.instance].asset;
  fill(box,
    el(
      'dl',
      { class: 'facts' },
      p$('dt', {}, { key: 'message.arrives' }),
      el('dd', {}, el('span', { class: 'amount', translate: 'no' }, `${fmt7(m.parsed.arrival7)} ${assetCode(asset)}`)),
      p$('dt', {}, { key: 'message.to' }),
      el('dd', {}, el('code', { class: 'id', translate: 'no' }, short(m.parsed.recipient, 4))),
      p$('dt', {}, { key: 'message.nonce' }),
      el('dd', {}, el('code', { class: 'id', translate: 'no' }, short(m.parsed.nonce, 8))),
    ),
  );
  box.hidden = false;
}

// ---------------------------------------------------------------- landing

/** The quote as rows in the visitor's language (i18n.mjs termsRows, from the terms' own numbers). */
function rowsFor(t, asset) {
  return termsRows(t, asset, { floor: pinnedNetworkFloor(PINNED), config: state.config });
}
function termsDl(r) {
  const dl = el('dl', { class: 'facts terms-dl' });
  for (const [label, desc] of r.rows) dl.append(p$('dt', {}, { key: label }), p$('dd', {}, desc));
  return dl;
}

/** The quote in a step (folded) and as the receipt of step 3. */
function termsView(t, asset) {
  state.lastTerms = { t, asset };
  drawReceipt(t, asset);
  const r = rowsFor(t, asset);
  const d = el('details', { class: 'terms' }, p$('summary', {}, { key: 'receipt.breakdown' }), termsDl(r), r.note ? p$('p', { class: 'note' }, r.note) : null);
  return [d];
}

const sumRow = (label, desc, cls = '') => el('div', { class: `sum-row ${cls}` }, p$('span', { class: 'sum-label' }, typeof label === 'string' ? { key: label } : label), p$('span', { class: 'sum-value' }, desc));
/**
 * What is paid back to the relayer, under it: the XLM that is bought and kept, with how much of it the network holds as
 * the reserve, then what the deposit costs and what that is made of (termsRows' split and cost, [label, amount] rows).
 * Seven decimals each and no unit.
 */
function sumParts({ split, cost, locked }) {
  if (!split) return null;
  const row = ([label, amount], cls = null, note = null) => el('div', { class: cls }, p$('dt', {}, note ? [label, { node: p$('span', { class: 'part-note' }, note) }] : label), p$('dd', {}, amount));
  const rows = cost ? [row(split[0], null, locked), row(cost), ...split.slice(1).map((r) => row(r, 'of'))] : split.map((r) => row(r));
  return el('dl', { class: 'sum-parts' }, rows);
}
const sumNote = (desc) => (desc ? p$('p', { class: 'sum-note' }, desc) : null);
/**
 * The quote as a sum, with the same lines wherever it is shown (step 3, the review, a re-quote): what arrives, what goes
 * back to the relayer and what for, what you keep. `r`: rowsFor's answer; `arrives` and `keep`: other words for the first
 * and the last line, where the amounts are the least that can come (sign-first.mjs).
 */
function receiptSum(r, { id = null, first = null, arrives = 'terms.arrives', keep = r.xlm ? { key: 'rec.keep', vars: { xlm: r.xlm } } : 'terms.keep' } = {}) {
  return lineUp(el(
    'div',
    { class: 'receipt-sum', id },
    first,
    sumRow(arrives, { node: cells(r.arrival) }),
    sumRow('rec.fee', { node: cells(r.fee) }, 'fee'),
    sumParts(r),
    r.covered ? sumRow(keep, { node: cells(r.net) }, 'keep') : sumRow('terms.missing', { key: 'terms.missing.value', vars: { shortfall: r.shortfall } }, 'missing'),
    sumNote(r.rent),
  ), [r.arrival, r.fee, r.covered ? r.net : '0']);
}
/** The rehearsal says so wherever its quote is: step 3, the review, a re-quote. */
function sayRehearsal(box) {
  box.querySelector('[data-disclosure]').hidden = (state.message?.instance ?? state.mode) !== 'rehearsal';
}
function drawReceipt(t, asset) {
  const r = rowsFor(t, asset);
  fill($('receipt-body'),
    receiptSum(r),
    el('details', { class: 'more' }, p$('summary', {}, { key: 'receipt.breakdown' }), termsDl(r), r.note ? p$('p', { class: 'note' }, r.note) : null),
  );
  sayRehearsal($('receipt'));
  $('receipt').hidden = false;
}

/** The re-quote question as a dialog: the buttons askToSignAgain made, moved into it. */
function openRequote(title, nodes, actions) {
  const dlg = $('requote-dialog');
  paintText($('requote-title'), title);
  sayRehearsal(dlg);
  const text = nodes.filter((n) => typeof n === 'string');
  const parts = text.flatMap((s) => localizeText(s).parts);
  const body = parts.length ? { node: p$('p', {}, parts) } : null; // one paragraph: each part alone would be a grid row
  const revised = state.lastTerms ? rowsFor(state.lastTerms.t, state.lastTerms.asset) : null;
  const receipt = revised ? el('details', { class: 'more' }, p$('summary', {}, { key: 'review.all' }), termsDl(revised)) : null;
  const summary = revised?.covered ? receiptSum(revised, { id: 'requote-summary' }) : null;
  paint($('requote-body'), [summary ? { node: summary } : null, body, receipt ? { node: receipt } : null]);
  const buttons = [...actions.querySelectorAll('button')];
  buttons.forEach((b, i) => {
    paint(b, localizeText(b.textContent).parts);
    b.className = REQUOTE_CHOICES[i]?.primary ? 'btn btn-primary' : 'btn btn-secondary';
  });
  actions.className = 'actions dialog-actions-row';
  // A throttled background tab can run the deadline timer late. Check again
  // on capture before the positive choice's own handler sees the event.
  const expires = performance.now() + 60_000;
  requoteExpired = false;
  const timer = setTimeout(() => {
    if (!dlg.open || !actions.isConnected) return;
    requoteExpired = true;
    stopButton()?.click();
  }, 60_000);
  dlg.addEventListener('close', () => clearTimeout(timer), { once: true });
  actions.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b && b !== stopButton() && performance.now() >= expires) {
      e.preventDefault();
      e.stopImmediatePropagation();
      requoteExpired = true;
      stopButton()?.click();
    }
  }, true);
  actions.addEventListener('click', (e) => {
    if (e.target.closest('button') && dlg.open) dlg.close('answered');
  });
  actions.addEventListener('click', (e) => {
    if (e.target.closest('button') && e.target.closest('button') === stopButton()) state.focusAfter = 'land';
  });
  $('requote-actions').replaceChildren(actions);
  if (!dlg.open) dlg.showModal();
  // after askToSignAgain focuses its first button: the title, so the reason is read first and Enter accepts nothing
  setTimeout(() => {
    if (!dlg.open) return;
    dlg.scrollTop = 0;
    $('requote-title').focus({ preventScroll: true });
  }, 0);
}
/** Stop is the answer when the dialog is dismissed (Esc or closed without a choice). */
function stopButton() {
  const buttons = $('requote-actions').querySelectorAll('button');
  return buttons[REQUOTE_CHOICES.findIndex((c) => c.answer === false)] ?? null;
}

/**
 * Waits for the visitor to sign the re-quoted terms or stop, with one button per choice in the step.
 * Which answer each button gives is page.mjs requoteQuestion's (REQUOTE_CHOICES): this only draws them.
 * Only called for a re-quote this tab would accept.
 */
function askToSignAgain(update, title, ...detail) {
  return requoteQuestion((choices) => {
    const buttons = choices.map((c) => el('button', { type: 'button', class: c.primary ? 'primary small' : 'ghost small' }, c.label));
    choices.forEach((c, i) =>
      buttons[i].addEventListener('click', () => {
        for (const b of buttons) b.disabled = true;
        c.press();
      }),
    );
    update('wait', title, ...detail, el('div', { class: 'actions' }, ...buttons));
    buttons[0].focus();
  });
}

/**
 * The landing with the limits typed for this mode (each mode keeps its own; nothing of them is sent to the relayer or
 * stored). A refused quote can be tried again with the same message. A Circle deposit, and a rehearsal with a limit or
 * the box ticked, shows its first quote for approval before anything is signed.
 */
function startWithLimits(m) {
  if (state.busy) return;
  const mode = m.instance;
  const limits = {};
  for (const [name, id] of [['minNet7', 'min-net'], ['maxFee7', 'max-fee']]) {
    const field = $(`${mode}-${id}`);
    field.removeAttribute('aria-invalid');
    const { value, ambiguous } = limitText(field.value, i18n.locale);
    let error = ambiguous ? { code: 'LimitAmbiguous', value: ambiguous } : null;
    if (value && !error) {
      try {
        limits[name] = receiptAmount(value);
        if (name === 'minNet7' && !limits[name]) throw new RangeError();
      } catch {
        error = { code: 'LimitFormat' };
      }
    }
    if (error) {
      showError(error, 3);
      field.setAttribute('aria-invalid', 'true');
      openLimit(mode, id);
      return;
    }
  }
  const preview = mode === 'circle' || $('preview-quote').checked || Object.keys(limits).length > 0;
  landMessage(m, limits, preview ? reviewFirstReceipt : undefined);
}

/** Opens the limits and puts the cursor in one of them. */
function openLimit(mode, id) {
  const field = $(`${mode}-${id}`);
  $(`${mode}-limits`).open = true;
  field.focus({ preventScroll: true });
  field.select();
  field.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' });
}

/** How long a review stays open, in seconds. */
const REVIEW_SEC = 60;

/**
 * Shows the quote and waits for the visitor: true only for "Approve and sign" in time. Closing it, Escape and the end
 * of its time all mean stop. The steps after it still check the price, the pinned contract, the ledger window and the
 * signed cost.
 */
function reviewFirstReceipt(r, exposed, change) {
  const dialog = $('review-dialog');
  sayRehearsal(dialog);
  $('review-lower').hidden = change !== 'lower';
  const rows = rowsFor(state.lastTerms.t, assetCode(r.asset));
  $('review-summary').replaceChildren(receiptSum(rows, { first: sumRow('review.to', { code: short(r.recipient, 4) }, 'to') }));
  $('review-exposed').hidden = !exposed;
  const details = $('review-detail');
  details.closest('details').open = false;
  const identity = (key, value) => [p$('p', { class: 'field-label' }, { key }), el('code', { translate: 'no' }, value)];
  fill(details, termsDl(rows), rows.note ? p$('p', { class: 'note' }, rows.note) : null, ...identity('review.recipient', r.recipient),
    ...identity('footer.relayer', r.relayer), ...identity('message.nonce', r.nonce),
    ...identity('review.network', PINNED.network), ...identity('review.contract', r.contract),
    ...identity('review.until', String(r.validUntilLedger)));
  dialog.returnValue = '';
  dialog.showModal();
  dialog.scrollTop = 0;
  $('review-title').focus({ preventScroll: true });
  return new Promise((resolve) => {
    const expires = performance.now() + REVIEW_SEC * 1000;
    const tick = () => {
      const left = Math.max(0, Math.ceil((expires - performance.now()) / 1000));
      $('review-sec').textContent = String(left);
      if (!left && dialog.open) dialog.close('expired');
    };
    tick();
    const timer = setInterval(tick, 500);
    dialog.addEventListener('close', () => {
      clearInterval(timer);
      // a background tab can run the timer late: the time is looked at again before a yes counts
      const late = performance.now() >= expires;
      const ok = dialog.returnValue === 'approve' && !late;
      reviewExpired = !ok && (late || dialog.returnValue === 'expired');
      if (!ok) state.focusAfter = 'land';
      resolve(ok);
    }, { once: true });
  });
}

async function landMessage(m, limits, reviewFirst) {
  if (state.busy) return;
  state.busy = true;
  updateButtons();
  setStatus('Landing…');
  const asset = assetCode(PINNED.instances[m.instance].asset);
  // the step being drawn; before the first one, a refusal opens its own
  let s = (...a) => (s = step('Landing', ''))(...a);
  try {
    // The flow and its decisions (prepare, sign and measure, re-quote down or up, submit; when to ask,
    // when to refuse without asking) are page.mjs landFlow: this only draws each step.
    const out = await landFlow({
      m,
      config: state.config,
      kp: state.kp,
      pinned: PINNED,
      api,
      limits,
      reviewFirst,
      fetchImpl: globalThis.fetch.bind(globalThis),
      confirm: (d, e) => askToSignAgain(s, d.title ?? 'Network costs rose', d.text, ...termsView(e.terms, asset)),
      ui: {
        quoting: () => {
          s = step('Relayer quotes the terms', 'simulating the landing on testnet…');
        },
        busy: (e, wait) => s('wait', 'Relayer quotes the terms', `${e.message}. Nothing was signed; asking again in ${wait}s…`),
        quoted: (prep) => s('ok', 'Relayer quotes the terms', ...termsView(prep.terms, asset)),
        exposed: () => step('Open destination caller', `${EXPOSED_WARNING}: Circle's transmitter accepts this message from any caller, and a direct call would leave the USDC stranded in the forwarder.`, 'skip'),
        signing: () => {
          s = step('Recipient signs in this browser', 'checking the price, the authorization entry, then measuring the signed landing on the public testnet RPC before the signature leaves this tab…');
        },
        signed: (p, { expect, feeCheck }, price) =>
          s(
            'ok',
            'Recipient signs in this browser',
            `land(relayer ${short(expect.relayer, 4)}, nonce ${short(expect.bindHex, 4)}, fee ${fmt7(expect.fee)}, xlm ${fmt7(expect.xlm, 0)}) `,
            `with ${asset} trust and the fee transfer under it; valid until ledger ${p.validUntilLedger}. Only the signed entry leaves this tab. ${price.note} `,
            el('span', { class: feeCheck.source === 'public-rpc' ? 'measured' : 'fallback' }, `${feeCheck.note[0].toUpperCase()}${feeCheck.note.slice(1)}.`),
          ),
        submitting: () => {
          s = step('One transaction submitted', 'relayer checks the cost, signs, sends and waits for the ledger…');
        },
        // quoted above what this tab measured: that signature never left the tab; signed again, one line says why
        lowered: (d, fresh) => s('ok', d.title ?? 'Re-quoted lower', d.text, ...termsView(fresh.terms, asset)),
      },
    });
    if (out.stopped) {
      s('skip', out.title ?? 'Network costs rose', `${out.text} Stopped: nothing was signed for the new terms.`);
      setStatus('Not landed: you stopped at the new terms. Nothing was signed for them or sent.', 'muted');
      return;
    }
    const r = out.landed;
    s('ok', 'One transaction submitted', 'Ledger ', String(r.ledger), ' · ', link(r.explorer, short(r.hash, 10)));
    state.message = null;
    $('message-box').hidden = true;
    setStatus('Landed. Reading the effects back from Horizon…', 'good');
    try {
      await showEffects(r.hash, m.instance);
    } catch (e) {
      step('Effects', `could not read them from Horizon (${e.message}); see the explorer link above.`, 'skip');
    }
    setStatus(`Landed in ledger ${r.ledger}. "New key" starts over with an address that has no account.`, 'good');
  } catch (e) {
    if (e.code === 'ArrivalTooSmall' && e.terms?.breakdown) {
      const t = e.terms;
      m.refused = m.instance === 'rehearsal';
      const need = neededArrival7(t, e);
      const more = need !== null ? ` At current prices at least ${fmt7(need)} ${asset} must arrive${m.instance === 'rehearsal' ? `: send a rehearsal of at least ${fmt7(need)}` : ''}.` : '';
      const detail = { key: e.released > 0 ? 'receipt.repricedSmall' : 'tl.tooSmall.detail', vars: { arrival: `${fmt7(t.arrival7)} ${asset}`, fee: `${fmt7(t.fee7)} ${asset}` } };
      s('fail', 'Too small to land', detail, ...termsView(t, asset));
      setStatus(`Not landed: ${fmt7(t.arrival7)} ${asset} does not cover the cost of ${t.accountExists ? '' : 'opening the account and '}landing it.${more}`, 'bad');
      return;
    }
    // the visitor's own no (the review, or the wallet's prompt): an ending, not a failure
    if (e.code === 'ReviewCancelled' || e.code === 'WalletDeclined') {
      if (s.settled) s = step('Stopped before signing', '');
      s('skip', 'Stopped before signing', `${e.message}${refusalNote(e)}`);
      setStatus(e.message, 'muted');
      return;
    }
    const where = e.code ? ` [${e.code}]` : '';
    // what the refusal left behind: nothing, or entries released in earlier rounds (page.mjs refusalNote)
    const nothing = refusalNote(e);
    const revive = e.code === 'MessageExpired' && e.nonce ? ` Re-attest: POST /v2/reattest/0x${e.nonce} on Circle's Iris API, then paste the new message and attestation.` : '';
    s(e.requote ? 'skip' : 'fail', e.requote ? e.title ?? 'Network costs rose' : undefined, `${e.message}${where}${nothing}${revive}`, ...(e.explorer ? [' · ', link(e.explorer, 'transaction')] : []));
    setStatus(e.message, 'bad');
  } finally {
    state.busy = false;
    await refreshAccount();
  }
}

/** Reads what the deposit did back from the ledger and draws the receipt; `again`: after a reload, without moving the page. */
async function showEffects(hash, instance, { again = false } = {}) {
  const recipient = state.kp.publicKey();
  if (!state.wallet) state.tabKeyUsed = true;
  let fx = null;
  for (let i = 0; i < 20 && !fx; i++) {
    try {
      fx = await api(`/api/tx/${hash}?instance=${instance}&recipient=${recipient}`);
    } catch (e) {
      if (e.status !== 404 && e.status !== 502) throw e;
      await sleep(1500);
    }
  }
  if (again && state.landed?.hash !== hash) return; // the visitor has gone on meanwhile
  if (!state.landed) state.landed = { ledger: '', explorer: explorer('tx', hash), instance };
  state.landed.hash = hash;
  if (!again) keepReceipt();
  if (!fx) {
    step({ key: 'tl.effects.title' }, { key: 'tl.effects.notIndexed' }, 'wait');
    drawResult(null, { again });
    return;
  }
  if (fx.steps.some((st) => st.key === 'account' && st.done && st.title === 'Account created')) state.createdHere = true;
  drawResult(fx.steps, { again });
}

/**
 * The deposit that has just arrived, kept in this tab next to its key: a reload draws its receipt again (showReceiptAgain).
 * The amounts and boxes are then read from the ledger; only the quote it was signed for and the tries before it come
 * from here. Not for a wallet's address, which a reload does not come back to.
 */
function keepReceipt() {
  if (state.wallet) return;
  const { hash, ledger, instance, tried } = state.landed;
  const plain = (key, v) => (typeof v === 'bigint' ? String(v) : v);
  try {
    tabStore.setItem(RECEIPT_STORE, JSON.stringify({ address: state.kp.publicKey(), hash, ledger, instance, tried, terms: state.lastTerms }, plain));
  } catch {
    // a full or closed store: after a reload the page says that the account is there, as before
  }
}
function keptReceipt() {
  try {
    const kept = JSON.parse(tabStore.getItem(RECEIPT_STORE));
    return kept?.address === state.kp.publicKey() && /^[0-9a-f]{64}$/.test(kept.hash) && Object.hasOwn(PINNED.instances, kept.instance) ? kept : null;
  } catch {
    return null;
  }
}
async function showReceiptAgain(kept) {
  setMode(kept.instance);
  state.landed = { hash: kept.hash, ledger: kept.ledger, explorer: explorer('tx', kept.hash), instance: kept.instance, tried: Array.isArray(kept.tried) ? kept.tried : [] };
  state.lastTerms = kept.terms ?? null;
  setStatus({ key: 'land.hintReading' });
  const { title, detail, li } = logLine('ok', null);
  paint(title, { key: 'tl.submit.title' });
  paint(detail, [{ key: 'tl.submit.done', vars: { ledger: kept.ledger } }, { node: linkTo(state.landed.explorer, { raw: shortTx(kept.hash) }, { class: 'id tl-tx' }) }]);
  $('timeline').append(li);
  quietLog();
  try {
    await showEffects(kept.hash, kept.instance, { again: true });
  } catch {
    if (state.landed?.hash === kept.hash) drawResult(null, { again: true });
  }
  if (state.landed?.hash !== kept.hash) return;
  drawBalance(state.account);
  setStatus({ key: 'result.landed', vars: { ledger: kept.ledger } }, 'good');
}

/**
 * The five boxes of the blank slip, crossed: `got`, what Horizon recorded of this transaction by the relayer's step keys
 * (null: not read yet, the boxes stay open), each with what it was. The signature is the one box Horizon has no entry
 * for: the contract refuses a deposit without it, so a transaction that went through had it checked.
 */
function didBoxes(got, instance) {
  const amount = (st) => `${fmtAmount(st.amount, st.asset === 'XLM' ? 0 : 2)} ${st.asset}`;
  const issuer = PINNED.instances[instance].asset.split(':')[1] ?? '';
  const advanced = got?.account && got.account.title !== 'Account created'; // the account was there and got the XLM
  const boxes = [
    [advanced ? { key: 'did.advanced', vars: { xlm: amount(got.account) } } : { key: 'did.account' }, got?.account, (st) => (advanced ? null : { key: 'fx.account', vars: { amount: amount(st) } })],
    [{ key: 'did.signature' }, got, () => ({ key: 'fx.signature' })],
    [{ key: 'did.trustline' }, got?.trustline, () => ({ key: 'fx.trustline', vars: { issuer: { code: short(issuer, 4) } } })],
    [{ key: instance === 'rehearsal' ? 'did.mock' : 'did.usdc' }, got?.credited, (st) => ({ amount: amount(st) })],
    [{ key: 'did.relayer' }, got?.fee, (st) => ({ amount: amount(st) })],
  ];
  return el('ul', { class: 'did result-fx' }, boxes.map(([label, st, detail]) => el(
    'li',
    { class: st ? 'ok' : got ? 'skip' : 'unread' },
    got ? markBox(!!st) : el('span', { class: 'x blank', 'aria-hidden': 'true' }),
    el('span', { class: 'fx-text' }, p$('span', { class: 'fx-title' }, label), got ? p$('span', { class: 'fx-detail' }, st ? detail(st) : { key: 'fx.none' }) : null),
  )));
}

/** One of the receipt's three amounts: its label, and the number in cells. */
const bigSum = (label, amount) => el('div', { class: 'sum-f' }, p$('span', { class: 'l' }, label), cells(amount, { unit: false }));

/**
 * The slip of a deposit that has arrived, as nodes: the outcome and what the visitor now has, their address and the exact
 * amounts in cells, the same five boxes crossed (didBoxes), what the fee was made of. `L`: { hash, ledger, explorer,
 * instance, tried }; `steps`: the relayer's reading of the transaction from Horizon, null when it could not be read;
 * `terms`: the quote it was signed for.
 */
function filledSlip(L, { recipient, steps, terms, balance = null }) {
  const inst = L.instance;
  const code = assetCode(PINNED.instances[inst].asset);
  const got = steps && Object.fromEntries(steps.filter((st) => st.done).map((st) => [st.key, st]));
  const fx = Object.fromEntries(Object.entries(got ?? {}).filter(([, st]) => st.amount));
  // what arrived and what the fee was: as recorded on chain when Horizon has it, else as the terms said
  const arrival7 = fx.credited ? stroops(fx.credited.amount) : terms ? BigInt(terms.arrival7) : null;
  const fee7 = fx.fee ? stroops(fx.fee.amount) : terms ? BigInt(terms.fee7) : null;
  const net7 = arrival7 !== null && fee7 !== null ? arrival7 - fee7 : null;
  const xlm = fx.account ? `${fmtAmount(fx.account.amount, 0)} XLM` : null;
  const net = net7 !== null ? `${fmt7(net7)} ${code}` : null;
  const said = !net
    ? { key: 'result.landed', vars: { ledger: L.ledger } }
    : !xlm
      ? { key: 'result.doneOnly', vars: { net, ledger: L.ledger } }
      : { key: fx.account.title === 'Account created' ? 'result.done' : 'result.doneExisting', vars: { net, xlm, ledger: L.ledger } };
  // the split and the rent note are the terms' own; shown only when the fee on chain is the one they said
  const fee = terms && fee7 !== null && BigInt(terms.fee7) === fee7 ? rowsFor(terms, code) : null;
  const op = (sign) => el('b', { class: `op ${sign === '=' ? 'op-equals' : 'op-minus'}`, 'aria-hidden': 'true' }, sign);
  let sum = null;
  if (net7 !== null) {
    sum = lineUp(el(
      'div',
      { class: 'sum result-sum' },
      bigSum({ key: 'rec.arrived', vars: { asset: code } }, `${fmt7(arrival7)} ${code}`),
      op('−'),
      bigSum({ key: 'rec.fee' }, `${fmt7(fee7)} ${code}`),
      op('='),
      bigSum(xlm ? { key: 'rec.keep', vars: { xlm } } : { key: 'rec.keepOnly' }, `${fmt7(net7)} ${code}`),
    ), [fmt7(arrival7), fmt7(fee7), fmt7(net7)]);
    // longer amounts make smaller cells: the stylesheet needs the cells in the widest amount, and in all three
    const n = [arrival7, fee7, net7].map((v) => String(v / 10_000_000n).length + 7);
    sum.style.setProperty('--w', Math.max(...n));
    sum.style.setProperty('--t', n[0] + n[1] + n[2]);
  }
  return [
    p$('h4', { class: 'result-title outcome' }, { key: 'three.arrived' }),
    p$('p', { class: 'result-say' }, said),
    inst === 'rehearsal' ? p$('p', { class: 'disclosure' }, { key: 'step2.disclosure' }) : null,
    el('div', { class: 'addr-field' }, p$('span', { class: 'l' }, { key: 'rec.paidTo' }), el('span', { class: 'addr' }, el('span', { class: 'comb' }, el('code', { translate: 'no' }, recipient)))),
    sum,
    el('div', { class: 'done' }, p$('p', { class: 'l' }, { key: got ? 'rec.done' : 'result.pending' }), didBoxes(got, inst)),
    el(
      'div',
      { class: 'result-more' },
      fee?.split ? el('div', { class: 'fee-parts' }, p$('p', { class: 'l' }, { key: 'receipt.partsIn', vars: { asset: code } }), sumParts(fee), sumNote(fee.rent)) : null,
      el(
        'div',
        { class: 'result-look' },
        balance,
        el('p', { class: 'result-links' }, linkTo(L.explorer, { key: 'result.viewTx' }),
          // the explorer's page names one call; what that call did to the accounts is in Horizon's list of effects
          L.hash ? linkTo(`${horizonFor(PINNED.network)}/transactions/${L.hash}/effects?limit=50`, { key: 'result.viewSteps' }) : null,
          linkTo(explorer('account', recipient), { key: 'result.viewAccount' }), linkTo(explorer('account', instanceRelayer(PINNED, inst)), { key: 'result.viewRelayer' })),
      ),
      L.tried?.length ? el('div', { class: 'tried' }, p$('p', { class: 'l' }, { key: 'trial.before' }), el('ul', {}, L.tried.map(triedLine))) : null,
    ),
  ];
}

/** Step 4: the blank slip, filled in, and where to go next. `again`: a reload's (the page stays where it is). */
function drawResult(steps, { again = false } = {}) {
  const L = state.landed;
  if (!L) return;
  const recipient = state.kp.publicKey();
  const inst = L.instance;
  const card = $('result');
  // after a rehearsal the real thing is one click away while the demo's wallet can send it, or has: then it comes first
  // (this address has an account now but no USDC trustline, so it can still receive it)
  const real = inst === 'rehearsal' && (practiceUnderWay() || (!state.practice?.landed && practiceOn() && practiceOfferNow() === 'send'));
  const startOver = btn({ key: 'result.startOver' }, askNewKey, !real);
  const next = [startOver, linkTo('#evidence', { key: 'result.seeCircle' }, { class: 'btn btn-ghost' })];
  if (inst === 'rehearsal') {
    const b = p$('button', { type: 'button', class: real ? 'btn btn-primary' : 'btn btn-ghost' }, { key: 'result.tryCircle' });
    b.addEventListener('click', () => {
      // this address has an account by now: a new one shows the account being opened too. Not a wallet's, nor one that a burn
      // is, or may be, addressed to
      if (!state.wallet && !practiceUnderWay() && !savedBurn(recipient) && !$('burn-hash').value.trim() && !$('circle-message').value.trim()) newKey();
      // this button goes away with the rehearsal's result: the focus moves to the tab, or to what there is to press or follow
      setMode('circle', { focus: true });
      if (state.practice?.message && !state.practice.taken && !$('circle-land').disabled) return toStep3();
      showButton();
      ['practice-send', 'practice-steps', 'practice-title'].map($).find((n) => !n.disabled && !n.closest('[hidden]'))?.focus({ preventScroll: true });
    });
    if (real) next.unshift(b);
    else next.push(b);
  }
  fill(card, filledSlip(L, { recipient, steps, terms: state.lastTerms?.t ?? null, balance: el('p', { id: 'result-balance', hidden: 'hidden' }) }), el('div', { class: 'result-next btn-row' }, next));
  card.hidden = false;
  $('result-empty').hidden = true;
  $('receipt').hidden = true;
  $('checks').open = false;
  updateButtons();
  if (again) return;
  card.focus({ preventScroll: true });
  $('step-4').scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
}

function drawBalance(a) {
  const node = $('result-balance');
  if (!node || !a?.exists) return;
  const code = assetCode(PINNED.instances[state.landed.instance].asset);
  const line = a.trustlines?.[code];
  paint(node, { key: 'result.balance', vars: { xlm: `${fmtAmount(a.xlm, 0)} XLM`, balance: `${line ? fmtAmount(line.balance) : '0'} ${code}` } });
  node.hidden = false;
}

function landCircle() {
  if (state.busy) return;
  state.lastAction = landCircle;
  state.failed = false;
  hideAlert();
  let parsed;
  try {
    // For this tab's key, routed through the pinned forwarder; an open destination caller is flagged, not refused.
    state.message = circleMessageFor({ messageHex: $('circle-message').value, attestationHex: $('circle-attestation').value, recipient: state.kp.publicKey(), pinned: PINNED });
    parsed = state.message.parsed;
  } catch (e) {
    state.message = null;
    showError(e, 2);
    updateButtons();
    return;
  }
  state.landed = null;
  resetLanding();
  showMessage(state.message);
  resetTimeline();
  const fast = parsed.expirationBlock !== 0n ? { key: 'tl.circle.fast', vars: { ledger: String(parsed.expirationBlock) } } : null;
  const ours = !!state.practice?.message && state.practice.message === state.message.messageHex;
  // the demo's own transfer is in the log already, up to "Ready to receive"
  if (!ours) step({ key: 'tl.circle.title' }, [{ key: 'tl.circle.detail', vars: messageVars(parsed, 'USDC') }, fast], 'ok');
  startWithLimits(state.message);
}

// ---------------------------------------------------------------- the same deposit, tried in the ways that are refused
// Before the visitor accepts a deposit, step 3 lets them see what testnet answers to the ones they should not get:
// the forwarder called on its own (asked for as soon as the message is ready, without a click), and a relayer that
// takes another fee than the signed one, or is another relayer. /sdk/trial.mjs builds each try and asks the public
// RPC to simulate it; what is written here follows from its answer, never from what the page expects. Nothing is sent
// to the network, and the deposit never waits for any of it.
//
// For the relayer's part the visitor's key signs the relayer's quote. The page asks for that quote on the first press,
// once for a message; the deposit itself is then answered with the same one while it is fresh.

/** A signed Circle message comes with at least one whole signature: half an attestation is not asked about. */
const ATTESTED = /^\s*(?:0x)?(?:[0-9a-f]{130})+\s*$/i;
let fieldsRead = { from: null, m: null };
/** The message that could be landed now, or null: the rehearsal's, or the one in the Circle tab's fields when it is this address's. */
function readyMessage() {
  if (state.mode === 'rehearsal') return state.message && !state.message.refused ? state.message : null;
  const [messageHex, attestationHex] = [$('circle-message').value, $('circle-attestation').value];
  if (!messageHex.trim() || !ATTESTED.test(attestationHex)) return null;
  const from = [state.kp.publicKey(), messageHex, attestationHex].join();
  if (fieldsRead.from !== from) {
    fieldsRead = { from, m: null };
    try {
      fieldsRead.m = circleMessageFor({ messageHex, attestationHex, recipient: state.kp.publicKey(), pinned: PINNED });
    } catch {
      // the button says what is wrong with it
    }
  }
  return fieldsRead.m;
}

/** The tries on the page now, and how often they had changed when they were drawn. */
let onTrial = { T: null, drawn: -1 };
/** The tries belong to a message with its attestation: another attestation is another question. */
const trialKey = (m) => `${m.messageHex} ${m.attestationHex}`;

function drawTrial() {
  const free = !state.busy && !state.landed && !state.wallet && !state.untrusted && !state.stale && state.config;
  const m = free ? readyMessage() : null;
  $('trial').hidden = !m || !state.account?.instances?.[m.instance]?.landingNeeded;
  if ($('trial').hidden) return;
  let T = state.trials.get(trialKey(m));
  if (!T) {
    // alone, control and tries are rows (trialRow): { kind, instance, fee7, relayer, signed7, by, answer }
    T = { m, kp: state.kp, alone: { kind: 'alone', instance: m.instance, answer: null }, control: null, tries: [], signed: null, running: false, quoting: false, error: null, changes: 0 };
    state.trials.set(trialKey(m), T);
    askAlone(T);
  }
  paintTrial(T);
}
function paintTrial(T) {
  if (onTrial.T === T && onTrial.drawn === T.changes) return;
  const other = onTrial.T !== T;
  onTrial = { T, drawn: T.changes };
  const code = assetCode(PINNED.instances[T.m.instance].asset);
  fill($('trial-alone'), trialRow(T.alone, () => askAlone(T)));
  $('trial-ask').hidden = !!T.signed;
  $('trial-more').hidden = !T.signed;
  $('trial-unit').textContent = code;
  for (const id of ['trial-twice', 'trial-try', 'trial-elsewhere']) $(id).disabled = T.running;
  $('trial-say').hidden = !T.quoting && !T.error;
  paint($('trial-say'), T.quoting ? { key: 'trial.quoting' } : T.error);
  // the deposit as it was signed first: what the others are compared with
  fill($('trial-tries'), T.control && trialRow(T.control), T.tries.map((row) => trialRow(row)));
  for (const id of ['trial-alone', 'trial-tries']) redraw($(id)); // rows drawn before the language changed on the other tab
  $('trial-back').hidden = !T.control;
  paint($('trial-back'), { key: 'trial.back', vars: { button: { key: state.mode === 'circle' ? 'circle.land' : 'land.button' } } });
  if (other) {
    paint($('trial-live'), null);
    trialFeeError(null);
    $('trial-fee').value = T.signed ? fmt7(T.signed.fee7 * 2n) : '';
  }
}
/** Something in `T` is new: drawn when it is the message on the page. */
function trialChanged(T) {
  T.changes += 1;
  if (onTrial.T === T && !$('trial').hidden) paintTrial(T);
}

/** What was tried, why it was answered like that, in the visitor's language. */
const trialAmount = (row, v) => ({ amount: `${fmt7(BigInt(v))} ${assetCode(PINNED.instances[row.instance].asset)}` });
const TRIAL_WORDS = { refused: 'three.refused', arrives: 'trial.arrives', unknown: 'trial.unknown' };
function trialWhat(row) {
  if (row.kind === 'alone') return { key: row.instance === 'rehearsal' ? 'trial.aloneMock' : 'trial.alone' };
  if (row.kind === 'relayer') return { key: 'trial.from', vars: { address: { code: short(row.relayer, 4) } } };
  return { key: row.kind === 'signed' ? 'trial.signed' : 'trial.fee', vars: { fee: trialAmount(row, row.fee7) } };
}
function trialWhy(row) {
  const { outcome, reason, name } = row.answer;
  const asSigned = row.fee7 === row.signed7 && row.relayer === row.by;
  if (outcome === 'unknown') return { key: 'trial.why.unknown' };
  if (outcome === 'arrives') return { key: row.kind !== 'alone' && asSigned ? 'trial.why.signed' : 'trial.why.accepted' };
  if (reason === 'signature' && row.kind !== 'alone' && !asSigned) {
    return row.relayer !== row.by
      ? { key: 'trial.why.relayer', vars: { relayer: { code: short(row.by, 4) } } }
      : { key: 'trial.why.fee', vars: { signed: trialAmount(row, row.signed7), tried: trialAmount(row, row.fee7) } };
  }
  if (reason === 'noTrustline') return { key: 'trial.why.noTrustline', vars: { asset: assetCode(PINNED.instances[row.instance].asset), trustline: { key: 'word.trustline' } } };
  if (['noAccount', 'expired', 'received'].includes(reason)) return { key: `trial.why.${reason}` };
  return name ? { key: 'trial.why.contract', vars: { name: { code: name } } } : { key: 'trial.why.other' };
}

/** The same with "trustline" as a word that opens its glossary entry, as on the first screen. */
function trialWhyLinked(row) {
  const why = trialWhy(row);
  if (!why.vars?.trustline) return why;
  return { ...why, vars: { ...why.vars, trustline: { node: p$('button', { type: 'button', class: 'word', popovertarget: 'tip-trustline' }, { key: 'word.trustline' }) } } };
}

/** A try as a line of the list. Drawn once for each answer, so that what is unfolded stays unfolded. */
const trialNodes = new WeakMap();
function trialRow(row, askAgain = null) {
  const had = trialNodes.get(row);
  if (had?.answer === row.answer) return had.li;
  const a = row.answer;
  const li = el(
    'li',
    { class: a?.outcome ?? 'asking' },
    a ? p$('p', { class: 'outcome' }, { key: TRIAL_WORDS[a.outcome] }) : null,
    el(
      'div',
      {},
      p$('p', { class: 'trial-what' }, trialWhat(row)),
      p$('p', {}, a ? trialWhyLinked(row) : { key: 'trial.asking' }),
      row.kind === 'alone' && ['noTrustline', 'noAccount'].includes(a?.reason) ? p$('p', { class: 'trial-opens' }, { key: 'trial.opens' }) : null,
      a?.ledger ? p$('p', { class: 'trial-at' }, { key: 'trial.atLedger', vars: { ledger: String(a.ledger) } }) : null,
      a?.outcome === 'unknown' && askAgain ? btn({ key: 'practice.checkAgain' }, askAgain, false) : null,
      a?.error || a?.said
        ? el('details', { class: 'more' }, p$('summary', {}, { key: a.outcome === 'unknown' ? 'details.technical' : 'trial.raw' }), el('p', { class: 'trial-raw', lang: 'en', translate: 'no' }, a.error ? el('code', {}, a.error) : null, a.said ? el('span', {}, a.said) : null))
        : null,
    ),
  );
  trialNodes.set(row, { answer: a, li });
  return li;
}

/** One question to /sdk/trial.mjs. What keeps it from being asked (the module did not load) is no answer either. */
async function askTrial(ask) {
  try {
    return await ask(await import('/sdk/trial.mjs'), { pinned: PINNED, fetchImpl: globalThis.fetch.bind(globalThis) });
  } catch (e) {
    return { outcome: 'unknown', reason: 'noAnswer', error: null, name: null, said: String(e?.message ?? e), ledger: null };
  }
}
async function askAlone(T) {
  if (T.asking) return;
  T.asking = true;
  T.alone.answer = null;
  trialChanged(T);
  T.alone.answer = await askTrial((sdk, net) => sdk.tryForwarderAlone({ m: T.m, ...net }));
  T.asking = false;
  trialChanged(T);
}

/** Gets the relayer's quote for the message and signs it, as "Accept" would; the deposit with exactly that is the first line. */
async function signForTrial(T) {
  T.quoting = true;
  trialChanged(T);
  const { m, kp } = T;
  const sdk = await import('/sdk/trial.mjs');
  const prep = await api(pageSdk.LAND_PATHS.prepare, { instance: m.instance, messageHex: m.messageHex, attestationHex: m.attestationHex });
  const requoteDown = (p, measured) => api(pageSdk.LAND_PATHS.requote, { session: p.session, measuredResourceFee: String(measured) });
  const { signed, answer } = await sdk.signQuote({ m, prep, requoteDown, config: state.config, kp, pinned: PINNED, fetchImpl: globalThis.fetch.bind(globalThis) });
  T.signed = signed;
  T.control = { ...signedRow(T), kind: 'signed', answer };
  T.tries = []; // an earlier signature's: it named another fee
  if (onTrial.T === T) $('trial-fee').value = fmt7(signed.fee7 * 2n);
}
const signedRow = (T) => ({ instance: T.m.instance, fee7: String(T.signed.fee7), signed7: String(T.signed.fee7), relayer: T.signed.relayer, by: T.signed.relayer });

/** How many tries are kept in the list, besides the one with the signed fee. */
const TRIES_KEPT = 4;
/** The visitor as the relayer: `fee7` (null: twice the quote) instead of the signed fee, or `elsewhere`, from another address. */
async function beRelayer({ fee7 = null, elsewhere = false } = {}) {
  const { T } = onTrial;
  if (!T || T.running) return;
  const first = !T.signed;
  T.running = true;
  T.error = null;
  paint($('trial-live'), null);
  trialChanged(T);
  try {
    if (first) await signForTrial(T);
    T.quoting = false;
    const { signed, m } = T;
    const sdk = await import('/sdk/trial.mjs');
    const row = { ...signedRow(T), kind: elsewhere ? 'relayer' : 'fee', answer: null };
    if (elsewhere) row.relayer = sdk.otherRelayer(PINNED, m.instance) ?? row.relayer;
    else row.fee7 = String(fee7 ?? signed.fee7 * 2n);
    T.tries = [row, ...T.tries.filter((r) => r.fee7 !== row.fee7 || r.relayer !== row.relayer)].slice(0, TRIES_KEPT);
    trialChanged(T);
    row.answer = await askTrial((s, net) => s.tryLanding({ m, signed, fee7: BigInt(row.fee7), relayer: row.relayer, ...net }));
    if (row.answer.reason === 'expired') T.signed = null; // the next try starts with a new quote
    if (onTrial.T === T) paint($('trial-live'), { key: 'common.labelValue', vars: { label: { key: TRIAL_WORDS[row.answer.outcome] }, value: trialWhy(row) } });
  } catch (e) {
    T.quoting = false;
    const v = errorView(e, errCtx());
    // the relayer's limits are worded for deposits, and this is none: say what has to wait, and how long
    T.error = v.code === 'RateLimited' ? [{ key: 'trial.noQuote' }, v.wait ? { key: 'err.retry', vars: { wait: { wait: v.wait } } } : null] : v.headline;
    if (onTrial.T === T) paint($('trial-live'), T.error);
  }
  T.running = false;
  trialChanged(T);
  if (onTrial.T !== T || $('trial').hidden) return;
  // the button that was pressed has given way to the field: a keyboard goes on from the answers
  if (first && T.signed && (document.activeElement === document.body || $('trial-ask').contains(document.activeElement))) $('trial-tries').focus({ preventScroll: true });
  // the two that belong together, what was signed and what has just been tried, are on the screen; a visitor who has
  // scrolled away from this part meanwhile stays where they are
  const { top, bottom } = $('trial').getBoundingClientRect();
  if (T.signed && !T.error && bottom > 0 && top < window.innerHeight) $('trial-tries').children[1]?.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
}
function trialFeeError(desc) {
  const field = $('trial-fee');
  $('trial-fee-error').hidden = !desc;
  paint($('trial-fee-error'), desc);
  if (desc) field.setAttribute('aria-invalid', 'true');
  else field.removeAttribute('aria-invalid');
}
/** "Try this fee": the number in the field, 0 included. */
function tryTypedFee() {
  const { value: typed, ambiguous } = limitText($('trial-fee').value, i18n.locale);
  // a comma that can only be a decimal one ("0,24") counts as the point in every language; "1,234" could be a thousand
  const value = /^\d+,\d+$/.test(typed) && !/^[1-9]\d{0,2},\d{3}$/.test(typed) ? typed.replace(',', '.') : typed;
  let fee7 = null;
  try {
    if (!ambiguous) fee7 = receiptAmount(value);
  } catch {
    // said under the field
  }
  trialFeeError(ambiguous ? { key: 'err.LimitAmbiguous', vars: { value: { raw: ambiguous } } } : fee7 === null ? { key: 'trial.badFee' } : null);
  if (fee7 === null) $('trial-fee').focus();
  else beRelayer({ fee7 });
}

/**
 * What was tried with a message before its deposit, for the receipt: what testnet answered at an earlier ledger, the signed
 * fee once. Tries signed for another fee than the deposit's (the quote had run out since) are left out: the receipt names one.
 */
function triedBefore(m, ledger) {
  const T = m && state.trials.get(trialKey(m));
  if (!T) return [];
  const paid = String(state.lastTerms?.t?.fee7);
  const answered = (row) => row?.answer && row.answer.outcome !== 'unknown' && !(row.answer.ledger >= ledger) && (row.kind === 'alone' || row.signed7 === paid);
  const others = T.tries.filter((row) => answered(row) && !(row.fee7 === row.signed7 && row.relayer === row.by));
  return [...[T.alone, T.control].filter(answered), ...others.slice(0, 3).reverse()];
}
const triedLine = (row) => el('li', {}, p$('b', {}, { key: TRIAL_WORDS[row.answer.outcome] }), el('span', {}, p$('span', { class: 'trial-what' }, trialWhat(row)), p$('span', {}, trialWhy(row))));

// ---------------------------------------------------------------- a Circle transfer from the demo's own wallet (practice)
// POST /api/practice burns 1 test USDC on Base Sepolia for this address (its account need not exist); the page then looks
// how far it is until Circle has signed it, fills in the two fields below and leaves the rest to the Circle flow. The
// answer is checked like a pasted one (circleMessageFor): addressed to this tab's address, through the pinned forwarder.
//
// The page never asks for a second burn by itself: once it has a hash it only looks at that burn, and it asks again
// without one only when the answer was lost (practiceRetry), for the same address, which gets the burn it already has.
// The hash is kept in this tab next to its key, so a reload goes on with the same burn.

const burnStore = (address) => `landing.practice.${address}`;
function saveBurn(address, burnTx) {
  if (burnTx) tabStore.setItem(burnStore(address), burnTx);
  else tabStore.removeItem(burnStore(address));
}
/** The burn this tab still waits to land for `address`, or null. */
function savedBurn(address) {
  const v = tabStore.getItem(burnStore(address));
  return isTxHash(v) ? v : null;
}

/** Whether the relayer has a wallet of its own to send from: then the card is on the page. */
const practiceOn = () => !!state.config?.practice;
const practiceOfferNow = () => practiceOffer(state.config?.practice, state.account?.instances?.circle?.landingNeeded);
/** A burn for the current address that has not landed exists, or may exist (its answer was lost). */
function practiceUnderWay() {
  const run = state.practice;
  if (!run || run.landed) return false;
  if (!run.error) return true;
  return run.error.code !== 'BurnFailed' && (!!run.burnTx || practiceRetry(run.error) !== null);
}
/**
 * Closing or reloading the page while a burn is under way asks first: the key it is addressed to lives in this tab, also
 * while a wallet's address is on the page.
 */
const askBeforeLeaving = (e) => {
  e.preventDefault();
  e.returnValue = true; // what older browsers go by
};

const askApi = apiWithin(120_000); // a burn waits for the ones before it, then for a node to take it
const lookApi = apiWithin(15_000);

/** "Send me 1 real test USDC": also the panel's "Try again". */
function sendPractice() {
  if (state.busy || state.stale || state.untrusted || !practiceOn() || (state.practice && !state.practice.error)) return;
  state.failed = false;
  state.message = null;
  state.landed = null;
  $('message-box').hidden = true;
  resetLanding();
  resetTimeline();
  setStatus('');
  runPractice();
  $('practice-steps').focus({ preventScroll: true }); // the button that had it is gone
  $('practice-steps').scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
}
/** "Try the rehearsal instead": the demo's wallet cannot send now, and a rehearsal needs nothing of it. */
function rehearseInstead() {
  if (state.busy) return;
  state.tabChosen = true;
  setMode('rehearsal');
  $('send-rehearsal').focus({ preventScroll: true });
  showButton();
}
/** The refusals after which it is offered: not when the relayer itself did not answer, or a new address is what helps. */
const REHEARSE_AFTER = new Set(['RateLimited', 'PracticeEmpty', 'PracticeOff', 'RelayerLow', 'BurnFailed', 'PracticeAnswer']);

/** The button to press now, enabled or not yet: step 2's, or step 3's once it is its turn. None in the manual steps. */
function nextButton() {
  const all = [...document.querySelectorAll('#step-2 .btn-primary, #step-3[aria-current] .btn-primary, #sign-panel [aria-current] .btn-primary')].filter((b) => b.offsetParent);
  return all.find((b) => !b.disabled) ?? all[0] ?? null;
}
/** Brings it into view near the bottom edge, so that what comes before it stays above it; without one, step 2. */
function showButton() {
  const b = nextButton();
  (b ?? ($('try-panel').hidden ? $('sign-panel') : $('step-2'))).scrollIntoView({ block: b ? 'end' : 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
}
/** "Try it" goes to the top of the section, or as far down as the button to press when that would be below the edge. */
function tryIt(e) {
  const b = nextButton();
  if (!b || state.landed || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const top = $('try').getBoundingClientRect().top;
  if (b.getBoundingClientRect().bottom - top + 116 <= innerHeight) return; // 20 px above the section, 96 below the button (style.css)
  e.preventDefault();
  if (location.hash !== '#try') history.pushState(null, '', '#try');
  $('try').focus({ preventScroll: true }); // as the link does
  showButton();
}

/**
 * The page opens on the rehearsal, which always works. When the demo's own wallet can send a real Circle transfer it
 * moves to that tab instead, once, as the config arrives (until then no transfer can be asked for): never after the
 * visitor has picked a tab, or while their focus is there.
 */
function openOnCircle() {
  const at = document.activeElement;
  if (state.tabChosen || $('try-panel').contains(at) || at?.getAttribute('role') === 'tab') return;
  if (!state.untrusted && !state.stale && practiceOn() && practiceOfferNow() === 'send') setMode('circle');
}

/**
 * After a reload, or back at an address this tab had: goes on with the burn it still waits for. Without the demo's
 * wallet nobody can be asked about it: its hash goes into the manual steps. Says whether there is such a burn.
 */
function resumePractice() {
  const burnTx = !state.practice && !state.untrusted && !state.stale ? savedBurn(state.kp.publicKey()) : null;
  if (burnTx && practiceOn()) runPractice(burnTx);
  else if (burnTx) {
    $('burn-hash').value = burnTx;
    drawIrisLink();
  }
  return !!burnTx;
}

/** Puts `values` (by field) into the manual steps, unless one of those fields holds something that is not `run`'s. */
function fillFields(run, values, { replace = false } = {}) {
  const ids = Object.keys(values);
  const taken = (v, id) => !!v.trim() && v !== run.filled[id] && v !== values[id];
  if (!replace && ids.some((id) => taken($(id).value, id))) return false;
  for (const id of ids) $(id).value = run.filled[id] = values[id];
  drawIrisLink();
  return true;
}
/** Takes out what `run` filled in; what the visitor typed or pasted stays. */
function clearFilled(run) {
  for (const [id, v] of Object.entries(run.filled)) if ($(id).value === v) $(id).value = '';
  run.filled = {};
  drawIrisLink();
}

/** One transfer from the click (or its known burn) to Circle's signature. Ends when the tab changes address. */
async function runPractice(burnTx = null) {
  const run = { address: state.kp.publicKey(), burnTx, phase: burnTx ? 'burning' : 'asking', again: false, paused: null, error: null, message: null, attestation: null, filled: {}, taken: false, landed: false, resumed: !!burnTx, times: {}, detail: null };
  if (state.practice) clearFilled(state.practice); // asked again
  state.practice = run;
  try {
    if (!burnTx) {
      updateButtons();
      run.burnTx = await askForBurn(run);
      // kept even if the tab has another address by now: this one may come back
      saveBurn(run.address, run.burnTx);
      if (state.practice !== run) return;
      run.phase = 'burning';
    }
    // in the field of the manual steps too: the burn can always be followed by hand
    fillFields(run, { 'burn-hash': run.burnTx });
    await watchBurn(run);
  } catch (e) {
    practiceFailed(run, e);
  }
}
/** The end of a transfer that did not work out, whichever round of looks found it. */
function practiceFailed(run, e) {
  if (e?.code === 'BurnFailed') saveBurn(run.address, null);
  if (state.practice !== run) return;
  if (e?.code === 'BurnFailed') clearFilled(run);
  run.error = e;
  drawStopped();
  if (e?.code === 'NotNeeded') refreshAccount();
}
/** Draws a transfer that has stopped moving, for a reason the panel gives: the focus follows, if it was at the card. */
function drawStopped() {
  const mine = practiceFocused();
  updateButtons();
  if (mine) $('practice-alert').querySelector('.alert-title').focus();
}

/** The burn's hash; asked again only while the answer keeps getting lost. */
async function askForBurn(run) {
  let lost = null;
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await askApi('/api/practice', { recipient: run.address });
      if (isTxHash(r.burnTx)) return r.burnTx;
      // an answer that broke off is a lost one; anything else is not an answer this page can use
      throw Object.assign(new Error('no burn in the answer'), { code: Object.keys(r).length ? 'PracticeAnswer' : 'Offline' });
    } catch (e) {
      const wait = state.practice === run ? practiceRetry(e, attempt) : null;
      // a demo without its wallet now cannot say what became of a request whose answer was lost before
      if (wait === null) throw (e.code === 'PracticeOff' && lost) || e;
      lost = e;
      run.again = true;
      drawPractice();
      await sleep(wait * 1000);
      if (state.practice !== run) throw e;
    }
  }
}

/** Failures that say something about the burn itself: anything else (busy, unreachable) is asked again. */
const BURN_ANSWERS = new Set(['BurnFailed', 'NotFound', 'BadHash', 'PracticeAnswer']);

/** Looks how far the burn is (ui-state practiceWait: every 2 s, then 5 s, for 10 minutes) until Circle has signed it. */
async function watchBurn(run) {
  const since = Date.now();
  // `why`: 'paused' (10 minutes have passed), 'cannotLook' (the demo has no wallet now: it cannot say how far a burn is)
  const pause = (why) => {
    run.paused = why;
    drawStopped();
  };
  run.paused = null;
  updateButtons();
  // for the log: when this page saw the burn confirmed and signed; what the first look after a reload finds came before it
  let seen = run.phase !== 'burning' || !run.resumed;
  for (;;) {
    let retryAfter = 0;
    try {
      const r = await lookApi(`/api/practice/${run.burnTx}`);
      if (state.practice !== run) return;
      if (seen && run.phase === 'burning' && ['attesting', 'complete'].includes(r.status)) run.times.attesting = new Date();
      if (seen && r.status === 'complete') run.times.complete = new Date();
      seen = true;
      if (r.status === 'complete') return practiceReady(run, r);
      if (r.status === 'failed') throw Object.assign(new Error('the burn was reverted on Base Sepolia'), { code: 'BurnFailed' });
      if (r.status !== run.phase && ['burning', 'attesting'].includes(r.status)) {
        run.phase = r.status;
        drawPractice();
      }
    } catch (e) {
      if (state.practice !== run) return;
      if (BURN_ANSWERS.has(e.code)) throw e;
      if (e.code === 'PracticeOff') return pause('cannotLook');
      retryAfter = e.retryAfterSec;
    }
    const wait = practiceWait((Date.now() - since) / 1000, retryAfter);
    if (wait === null) return pause('paused');
    await sleep(wait * 1000);
    if (state.practice !== run) return;
  }
}

/** Circle has signed it: checked as a pasted message is, then into the fields, and on to step 3. */
function practiceReady(run, { message, attestation }) {
  try {
    const m = circleMessageFor({ messageHex: message, attestationHex: attestation, recipient: run.address, pinned: PINNED });
    run.message = m.messageHex;
    run.detail = messageVars(m.parsed, 'USDC');
  } catch (e) {
    throw Object.assign(new Error(e.message), { code: 'PracticeAnswer' });
  }
  // landed before this page heard of it (a reload in the middle of the landing): nothing is left to land
  if (state.account?.instances?.circle?.landingNeeded === false) {
    run.phase = 'complete';
    practiceDone(run);
    updateButtons();
    return;
  }
  const follow = state.mode === 'circle' && !state.busy && practiceFocused() && !document.querySelector('dialog[open]');
  run.phase = 'complete';
  run.attestation = attestation;
  run.taken = !fillFields(run, { 'circle-message': message, 'circle-attestation': attestation });
  if (run.taken) return drawStopped();
  updateButtons();
  if (follow) toStep3();
}
/** "Use this transfer instead": the visitor says that what the fields hold may go. */
function useThisTransfer(run) {
  if (state.practice !== run || state.busy) return;
  fillFields(run, { 'circle-message': run.message, 'circle-attestation': run.attestation }, { replace: true });
  run.taken = false;
  updateButtons();
  toStep3();
}
function toStep3() {
  $(state.mode === 'circle' ? 'circle-land' : 'land').focus({ preventScroll: true });
  $('step-3').scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
}

/** The visitor is at the card or nowhere in particular (not typing somewhere else): the page may move them on. */
function practiceFocused() {
  const at = document.activeElement;
  return state.mode === 'circle' && (!at || at === document.body || $('practice').contains(at));
}

/** `m` is on the ledger: when it was this transfer, nothing is waiting any more and its fields are done with. */
function practiceLanded(m) {
  if (m?.instance !== 'circle') return;
  const run = state.practice;
  if (run?.message && m.messageHex === run.message) practiceDone(run);
  if (!run) saveBurn(state.kp.publicKey(), null); // followed by hand (resumePractice)
}
function practiceDone(run) {
  if (run.landed) return;
  run.landed = true;
  saveBurn(run.address, null);
  clearFilled(run);
  drawPractice();
}

/**
 * What the relayer says about its wallet, read again when the Circle tab opens (at most once a minute, or sooner after a
 * no) and every minute while the answer is a no and the card is looked at. A relayer that has just started has not read
 * its wallet yet ('unread'): for the first few looks that is "checking", and the next look comes after 5 s.
 */
let practiceRead = Date.now();
let practiceTimer = 0;
let unreadLooks = 0;
const checkingWallet = () => practiceOfferNow() === 'unread' && unreadLooks < 3;
/** The wallet could not send when it was asked: looked at again like a no of the settings. */
const refusedForNow = () => ['PracticeEmpty', 'PracticeOff', 'RelayerLow'].includes(state.practice?.error?.code);
async function refreshPractice() {
  const known = state.config?.practice;
  if (!known || state.untrusted || state.stale || Date.now() - practiceRead < (known.available && !refusedForNow() ? 60_000 : 4_000)) return;
  practiceRead = Date.now();
  unreadLooks++;
  try {
    const { practice } = await lookApi('/api/config');
    if (practice) state.config.practice = practice;
    if (practice?.reason !== 'unread') unreadLooks = 0;
    if (practice?.available && refusedForNow()) state.practice = null;
  } catch {
    // what the page knows stays; the next look, or the click itself, says more
  }
  updateButtons(); // and with it the next look
}

/** The card and the fold of the manual steps, from the config, the account and the transfer in progress. */
function drawPractice() {
  const card = $('practice');
  const run = state.practice;
  const on = practiceOn();
  if (card.hidden === on) {
    card.hidden = !on;
    // the manual steps are the only way without the card, and the other way with it (left open where someone is at them)
    const fold = $('manual-steps');
    fold.querySelector('summary').hidden = !on;
    fold.open = !on || !!$('burn-hash').value.trim() || !!$('circle-message').value.trim();
  }
  freshenLog();
  const keyNeeded = practiceUnderWay() || (!!state.kp && !!savedBurn(loadKey().publicKey()));
  window[keyNeeded ? 'addEventListener' : 'removeEventListener']('beforeunload', askBeforeLeaving);
  if (!on) return;

  // before one is asked for: the button, and why not when it cannot
  const offer = practiceOfferNow();
  const off = state.stale || state.untrusted;
  $('practice-ask').hidden = !!run;
  $('practice-send').disabled = off || state.busy || offer !== 'send';
  const note = $('practice-note');
  const said = off ? 'off' : checkingWallet() ? 'checking' : offer;
  if (note.dataset.said !== said) {
    note.dataset.said = said;
    const { perHour: hour, perDay: day } = state.config.practice;
    if (off) paint(note, { key: 'land.hintBlocked' });
    else if (offer === 'send') paint(note, [{ key: 'practice.time' }, hour && day ? { key: 'practice.perHourDay', vars: { hour, day } } : hour ? { plural: 'practice.perHour', count: hour } : null]);
    else if (offer === 'notNeeded') paint(note, { key: 'land.hintNotNeeded' });
    else if (said === 'checking') paint(note, { key: 'practice.checking' });
    else if (offer === 'low') paint(note, { key: 'err.RelayerLow', vars: { instance: { key: 'instance.circle.name' } } }); // a burn of one's own could not land either
    else paint(note, { key: `practice.${offer}` });
  }
  const instead = $('practice-else');
  instead.hidden = off || state.account?.instances?.rehearsal?.landingNeeded === false || !(run ? REHEARSE_AFTER.has(run.error?.code) : ['low', 'empty', 'limit', 'busy', 'unread'].includes(said));
  $('practice-rehearse').className = run ? 'btn btn-secondary' : 'btn btn-primary'; // black: the next thing to press
  clearTimeout(practiceTimer);
  if (!off && (run ? refusedForNow() : ['low', 'empty', 'limit', 'busy', 'unread'].includes(offer))) {
    practiceTimer = setTimeout(() => state.mode === 'circle' && refreshPractice(), checkingWallet() ? 5_000 : 60_000);
  }

  // while it is on its way
  const failed = run?.error?.code === 'BurnFailed';
  const steps = $('practice-steps');
  steps.hidden = !run || (!!run.error && !run.burnTx);
  if (!steps.hidden) {
    const lines = practiceLines(failed ? 'failed' : run.phase, !!run.paused || !!run.error);
    const links = [
      [burnUrl(run.burnTx), 'practice.viewBurn'],
      [run.phase === 'complete' ? irisUrl(run.burnTx) : null, 'circle.openIris'],
      [run.phase === 'complete' && !run.landed && !run.taken ? '#step-3' : null, 'practice.toStep3'],
    ];
    [...steps.children].forEach((li, i) => {
      li.dataset.state = lines[i];
      paint(li.querySelector('.phase-state'), { key: `phase.state.${lines[i]}` });
      lineLink(li.querySelector('.practice-line'), ...links[i]);
    });
    const done = lines.lastIndexOf('done') + 1;
    if (Number(steps.dataset.told ?? 0) !== done) {
      // one line per change, also when two lines tick off at once
      steps.dataset.told = String(done);
      paint($('practice-live'), done === 0 ? null : done === 3 ? { key: 'practice.line3' } : [{ key: `practice.line${done}` }, { key: 'phase.state.done' }]);
    }
  } else if (steps.dataset.told) {
    // the lines of the address before, or of a request that ended: a reader does not find them either
    delete steps.dataset.told;
    paint($('practice-live'), null);
  }
  const keep = $('practice-keep');
  keep.hidden = !run || !!run.error || run.landed;
  if (!keep.hidden) paint(keep, [run.again && run.phase === 'asking' ? { key: 'practice.askingAgain' } : null, { key: state.wallet ? 'circle.keepOpenWallet' : 'circle.keepOpen' }]);
  drawPracticeAlert(run);
}

/** A line's link, made once: a redraw does not take the focus from it. */
function lineLink(line, href, key) {
  const have = line.querySelector('a');
  if ((have?.getAttribute('href') ?? null) === (href ?? null)) return;
  have?.remove();
  if (href) line.append(linkTo(href, { key }, { class: 'practice-link' }));
}

/**
 * The panel in the card: why there is no transfer, that the page has stopped looking, or that the fields below hold
 * something else. Drawn once per reason.
 */
let practiceTold = { run: null, why: null };
function drawPracticeAlert(run) {
  const box = $('practice-alert');
  const why = run?.error ?? run?.paused ?? (run?.taken && !run.landed ? 'fieldsTaken' : null);
  if (practiceTold.run === run && practiceTold.why === why) return;
  practiceTold = { run, why };
  if (!why) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  if (!run.error) {
    const act = why === 'fieldsTaken' ? btn({ key: 'practice.useThis' }, () => useThisTransfer(run)) : btn({ key: 'practice.checkAgain' }, () => watchAgain(run));
    const byHand = why === 'cannotLook' ? linkTo('#manual-steps', { key: 'practice.byHand' }, { class: 'btn btn-secondary' }) : null;
    fillAlert(box, { tone: 'safe', headline: { key: `practice.${why}` } }, [act, byHand]);
    return;
  }
  const v = errorView(run.error, { ...errCtx(), practice: true });
  // the other ways are under the panel: the rehearsal (drawPractice), then the fold with the steps for one's own test USDC
  fillAlert(box, v, [['newKey', 'reload', 'burnYourself'].includes(v.action) ? actionFor(v, run.error) : btn({ key: 'action.tryAgain' }, sendPractice)]);
}
/** "Check again", after the page stopped looking: another ten minutes for the same burn. */
function watchAgain(run) {
  if (state.practice !== run || !run.paused) return;
  $('practice-steps').focus({ preventScroll: true });
  watchBurn(run).catch((e) => practiceFailed(run, e));
}

// ---------------------------------------------------------------- "Sign first", the third tab (sign-first.mjs)

/** Whether the pinned contracts and this relayer have it. Without them the page has two tabs and nothing of this runs. */
const signOn = () => !state.untrusted && !state.stale && ['circle', 'rehearsal'].some((i) => PINNED.signFirst?.[i] && state.config?.signFirst?.[i]?.contract === PINNED.signFirst[i]);
/** What the third tab draws with: the parts of the slip, and the page's own ways to ask, to copy and to say what went wrong. */
const SIGN_KIT = {
  S, PINNED, $, el, fill, p$, btn, linkTo, shortTx, explorer, logLine, receiptSum, rowsFor, filledSlip, fillAlert,
  api, apiWithin, copyText, sleep, reducedMotion, errCtx, config: () => state.config, on: signOn,
};
let signTab = null; // the promise of the third tab, once it was opened or an offer of an earlier visit was found
const signFirst = () => (signTab ??= import('/sign-first.mjs').then((m) => m.signFirst(SIGN_KIT)));

/** One of the three tabs. The third is loaded when it is first opened. */
async function chooseTab(name, { focus = false } = {}) {
  if (name !== 'sign') {
    drawTabs({ focus });
    return setMode(name, { focus });
  }
  drawTabs({ sign: true, focus }); // at once: the module may take a moment to load
  let tab;
  try {
    tab = await signFirst();
  } catch (e) {
    signTab = null; // the module could not be loaded: the button asks for it again
    console.error(e);
    const box = el('div', { class: 'steps' }, el('div', { class: 'alert-panel' }));
    fill($('sign-panel'), box);
    return fillAlert(box.firstChild, errorView({ code: 'Offline' }, { ...errCtx(), offer: 'quote' }), [btn({ key: 'action.tryAgain' }, () => chooseTab('sign'))]);
  }
  await tab.open().catch((e) => console.error(e)); // what is drawn by then stays: the address and its key come first
}

/**
 * Whether this browser keeps a signature of an earlier visit, whose key may have a deposit coming to it. The name in the
 * store is offer-state.mjs OFFER_STORE, written here again because that file is loaded only when this says so.
 */
function keptOffer() {
  try {
    const r = JSON.parse(localStorage.getItem('grubstake.signfirst'));
    return r?.v === 1 && (r.offer || r.earlier?.length) ? r : null;
  } catch {
    return null; // no store, or something else in it
  }
}
/** Under the first tab: that there is another way or, once a receipt there has been seen, where it still is. */
function signHint(on) {
  const r = on && state.mode === 'circle' ? keptOffer() ?? {} : null;
  const last = r?.state === 'arrived' && r.seen === true && !!r.offer && !!r.landingTx;
  $('sign-hint').hidden = !r || last;
  $('sign-last').hidden = !last;
}
/** While the relayer cannot be asked, or has no such tab (any more), who keeps such a key still gets at it, and nobody else sees the tab. */
function showKept() {
  if (!keptOffer()) return;
  $('tab-sign').hidden = false;
  paint($('tabs-label'), { key: 'sign.tabs' });
}

/**
 * The third tab is there when the relayer and the pin have it. An offer this browser keeps from an earlier visit is asked
 * about at once: the banner says where it is, and the page opens on that tab unless `busy` (a deposit in another one).
 */
async function startSign(busy) {
  if (!signOn()) return showKept();
  $('tab-sign').hidden = false;
  paint($('tabs-label'), { key: 'sign.tabs' });
  for (const n of document.querySelectorAll('[data-sign]')) n.hidden = n.dataset.sign !== 'on'; // what the page says of it elsewhere
  const there = !$('sign-panel').hidden; // chosen while the relayer could not be asked
  signHint(!there);
  if (!keptOffer()) return;
  try {
    const waiting = await (await signFirst()).resume($('sign-banner'), () => chooseTab('sign'));
    if (there || (waiting && !busy && !state.tabChosen)) await chooseTab('sign');
  } catch (e) {
    signTab = null;
    console.error(e);
  }
}

// ---------------------------------------------------------------- Circle helpers (burn hash, pasted answer)

function drawIrisLink() {
  const input = $('burn-hash');
  const a = $('iris-link');
  const v = input.value.trim();
  const url = irisUrl(v);
  if (url) {
    a.href = url;
    a.removeAttribute('aria-disabled');
  } else {
    a.removeAttribute('href');
    a.setAttribute('aria-disabled', 'true');
  }
  const bad = !!v && !url;
  input.setAttribute('aria-invalid', String(bad));
  paint($('burn-hash-hint'), { key: bad ? 'circle.hashInvalid' : 'circle.irisHint' });
  $('burn-hash-hint').classList.toggle('bad', bad);
}

function readPastedAnswer() {
  const text = $('iris-json').value;
  const note = $('iris-json-note');
  if (!text.trim()) {
    paint(note, null);
    return;
  }
  const r = readIrisAnswer(text);
  if (r.message) {
    $('circle-message').value = r.message;
    $('circle-attestation').value = r.attestation;
    paint(note, { key: 'toast.filled' });
    note.className = 'hint good';
    updateButtons();
  } else {
    paint(note, { key: r.pending ? 'circle.notYet' : 'circle.notJson' });
    note.className = 'hint bad';
  }
}

// ---------------------------------------------------------------- start

/**
 * A landing contract, shown so it cannot be taken for a deposit address: labelled as program code,
 * shortened (nothing to copy), and with the warning that anything sent to it is unrecoverable.
 */
function contractItem(label, id) {
  return el(
    'span',
    { class: 'contract-id' },
    p$('span', { class: 'dep-label' }, typeof label === 'string' ? localizeText(label).parts : label),
    ' ',
    link(explorer('contract', id), short(id, 4)),
    p$('strong', { class: 'never' }, { key: 'ev.never' }),
  );
}

function footer() {
  const c = state.config;
  const item = (label, id, kind) => el('span', {}, `${label} `, link(explorer(kind, id), short(id, 4)));
  const circleRelayer = instanceRelayer(PINNED, 'circle');
  const rehearsalRelayer = instanceRelayer(PINNED, 'rehearsal');
  $('footer').replaceChildren(
    ...(circleRelayer === rehearsalRelayer
      ? [item('Relayer', circleRelayer, 'account')]
      : [item('Relayer (Circle-bound)', circleRelayer, 'account'), item('Relayer (rehearsal)', rehearsalRelayer, 'account')]),
    contractItem('Circle-bound landing contract', PINNED.instances.circle.contract),
    contractItem('Rehearsal landing contract', PINNED.instances.rehearsal.contract),
    el('span', {}, `Fee: ${c.feePolicy.text}. Limits: ${c.limits.text ?? `${c.limits.landingsPerHourPerIp} landings per hour per visitor`}.`),
    c.price ? el('span', {}, `XLM price ${c.price.xlmUsd} USD: ${priceSourceText(c.price)}.`) : null,
  );
}

/** "This deployment": footer() draws the facts (English); this pass sorts and words them. */
function drawDeployment() {
  if (state.untrusted) {
    paint($('footer'), { key: 'dep.untrusted' });
    return;
  }
  footer();
  const box = $('footer');
  const c = state.config;
  const accounts = el('div', { class: 'dep-block' }, p$('h3', { class: 'dep-title' }, { key: 'dep.accounts' }));
  const contracts = el('div', { class: 'dep-block' }, p$('h3', { class: 'dep-title' }, { key: 'dep.contracts' }));
  const policy = el('dl', { class: 'dep-policy' });
  for (const child of [...box.children]) {
    const text = child.textContent;
    if (child.classList.contains('contract-id')) contracts.append(child);
    else if (/^Fee: /.test(text)) policy.append(...feeRows(c));
    else if (/^XLM price /.test(text) && c.price) policy.append(p$('dt', {}, { key: 'footer.priceLabel' }), p$('dd', {}, { key: 'footer.price', vars: { price: c.price.xlmUsd, source: priceSource(c.price) } }));
    else {
      const first = child.firstChild;
      if (first?.nodeType === Node.TEXT_NODE) child.replaceChild(p$('span', { class: 'dep-label' }, localizeText(first.textContent).parts), first);
      accounts.append(child);
    }
  }
  if (signOn()) {
    const { circle, rehearsal } = PINNED.signFirst;
    if (circle) contracts.append(contractItem({ key: 'ev.cSignCircle' }, circle));
    if (rehearsal) contracts.append(contractItem({ key: 'ev.cSignRehearsal' }, rehearsal));
  }
  box.replaceChildren(el('div', { class: 'dep-grid' }, accounts, contracts), policy);
}

/** The fee policy and the limits from the config's numbers. */
function feeRows(c) {
  const fp = c.feePolicy ?? {};
  const lim = c.limits ?? {};
  const count = (n) => i18n.t.fmt.count(n);
  // the page's sentence is about a flat fee; a relayer with another policy (this page signs for none) is quoted as it words it
  const flat = fp.min7 !== undefined && Number(fp.bps) === 0;
  const factor = String(Number(fp.recentCostPercent ?? 125) / 100);
  const fee = flat ? { key: 'footer.fee', vars: { min: fmt7(BigInt(fp.min7)), factor, floor: `${fmt7(BigInt(fp.networkFeeFloorStroops ?? pinnedNetworkFloor(PINNED)), 0)} XLM` } } : { en: fp.text ?? '' };
  const limit = (key, n) => (n === undefined || n === null ? null : p$('li', {}, { key: 'common.labelValue', vars: { label: { key }, value: { node: el('strong', { class: 'num' }, count(n)) } } }));
  return [
    p$('dt', {}, { key: 'footer.feeLabel' }),
    el('dd', {}, p$('p', {}, fee), flat && signOn() ? p$('p', {}, { key: 'footer.feeSign', vars: { factor } }) : null, c.practice ? p$('p', {}, { key: 'practice.feeNote' }) : null),
    p$('dt', {}, { key: 'footer.limitsLabel' }),
    el(
      'dd',
      {},
      el('ul', { class: 'limits' }, limit('limits.perVisitor', lim.landingsPerHourPerIp), limit('limits.per48', lim.landingsPerHourPer48), limit('limits.perInstance', lim.landingsPerHourPerInstance), limit('limits.waiting', lim.waitingPerGroup), limit('limits.practice', c.practice?.perHour), limit('limits.practiceDay', c.practice?.perDay)),
      p$('p', { class: 'hint' }, { key: 'limits.note' }),
    ),
  ];
}

/** The config's numbers in the steps: the rehearsal range and the visitor's landing limit. */
function drawConfigHints() {
  const r = state.config?.rehearsal;
  const six = (v) => `${(Number(v) / 1e6).toFixed(2)} TESTUSD`;
  if (r?.minAmount6 !== undefined && r?.maxAmount6 !== undefined) paint($('amount-range-text'), { key: 'rehearsal.range', vars: { min: six(r.minAmount6), max: six(r.maxAmount6) } });
  const n = state.config?.limits?.landingsPerHourPerIp;
  if (n) paint($('limit-note'), { plural: 'step3.limit', count: n });
}

/**
 * How long "Send a rehearsal transfer" waits for the default from current costs when the field is untouched and the
 * answer is not in yet (the Horizon read starts with the page, so it usually is). Past it the rehearsal asks for the
 * field's amount; if that is too small, the refusal offers the amount that lands in one click.
 */
const DEFAULT_WAIT_MS = 3000;

/**
 * The rehearsal amount the field offers follows current costs (page.mjs rehearsalDefaultFromNetwork: twice what a
 * landing needs by the rehearsal relayer's recent landings, the relayer's fee policy and its XLM price, rounded up to a
 * multiple of 5, at least 100, at most the relayer's maximum). An amount the visitor typed is kept (ui-state.mjs
 * amountFieldDefault). Without the landings or the config's numbers the field keeps 100. A raised default says why under
 * the field. Never throws.
 */
async function followCosts() {
  try {
    const d = await rehearsalDefaultFromNetwork({ pinned: PINNED, config: state.config, fetchImpl: globalThis.fetch.bind(globalThis), landings: state.amount.landings });
    state.amount.cost = d;
    state.amount.fallback = d.amount;
    applyCostDefault();
    drawCircleMinimum(d.need7);
  } finally {
    state.amount.settled = true;
  }
}

/**
 * The default from current costs into the field, through amountFieldDefault: only the page's own untouched default is
 * replaced, and not while the cursor is in the field (the field's blur, or the send with `atSend`, applies it then).
 * The note under the field says why only while the field shows a raised default (raisedDefaultNote).
 */
function applyCostDefault({ atSend = false } = {}) {
  const d = state.amount.cost;
  if (!d) return;
  const input = $('rehearsal-amount');
  const focused = !atSend && document.activeElement === input;
  const next = amountFieldDefault({ value: input.value, shown: state.amount.shown, typed: state.amount.typed, asked: state.amount.asked, focused, suggested: d.amount });
  if (next !== null) {
    input.value = next;
    state.amount.shown = next;
  }
  if (!raisedDefaultNote({ d, value: input.value, typed: state.amount.typed, base7: rehearsalAmount6(REHEARSAL_DEFAULT_AMOUNT) * 10n })) return hideAmountDefault();
  paint($('amount-default'), { key: 'rehearsal.defaultRaised', vars: { amount: `${d.amount} TESTUSD`, need: `${upToCents(d.need7)} TESTUSD` } });
  $('amount-default').hidden = false;
}

/** Before anyone burns: about how much must arrive at today's costs, from the same landings. No number, no line. */
function drawCircleMinimum(need7) {
  const known = need7 !== null && need7 !== undefined;
  paint($('circle-minimum'), known ? { key: 'circle.minNow', vars: { need: `${upToCents(need7)} USDC` } } : null);
  $('circle-minimum').hidden = !known;
}

/**
 * Hides the note and empties it: the field's aria-describedby names it, and a screen reader reads a hidden element
 * named there, so a note left with its text would still describe a field it no longer fits (as clearAmountError).
 */
function hideAmountDefault() {
  $('amount-default').hidden = true;
  paint($('amount-default'), null);
}

function showPageAlert(desc) {
  const p = $('page-alert');
  if (!desc) {
    p.hidden = true;
    return;
  }
  paint(p, desc);
  p.hidden = false;
}

function wire() {
  $('copy-key').addEventListener('click', (e) => copyText(state.kp.publicKey(), e.currentTarget));
  $('copy-hook').addEventListener('click', (e) => copyText($('hookdata').textContent, e.currentTarget));
  $('new-key').addEventListener('click', askNewKey);
  $('newkey-keep').addEventListener('click', () => $('newkey-dialog').close());
  $('newkey-make').addEventListener('click', () => {
    $('newkey-dialog').close();
    newKey();
  });
  $('refresh').addEventListener('click', refreshAccount);
  $('send-rehearsal').addEventListener('click', sendRehearsal);
  $('rehearsal-amount').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendRehearsal();
  });
  $('rehearsal-amount').addEventListener('input', () => {
    state.amount.typed = true; // the visitor's own amount: the default from current costs never replaces it
    hideAmountDefault();
    if ($('amount-error').hidden) return;
    clearAmountError();
    state.failed = false;
    updateButtons();
  });
  // a default that came while the cursor was in the untouched field goes in once the cursor leaves it (not when only
  // the window lost focus: the cursor comes back into the field with the window)
  $('rehearsal-amount').addEventListener('blur', () => {
    if (document.hasFocus()) applyCostDefault();
  });
  $('land').addEventListener('click', () => {
    state.lastAction = () => state.message && startWithLimits(state.message);
    if (state.message) startWithLimits(state.message);
  });
  $('circle-land').addEventListener('click', landCircle);
  $('practice-send').addEventListener('click', sendPractice);
  $('practice-rehearse').addEventListener('click', rehearseInstead);
  $('burn-hash').addEventListener('input', drawIrisLink);
  $('iris-json').addEventListener('input', readPastedAnswer);
  for (const id of ['circle-message', 'circle-attestation']) $(id).addEventListener('input', updateButtons);
  $('trial-twice').addEventListener('click', () => beRelayer());
  $('trial-try').addEventListener('click', tryTypedFee);
  $('trial-elsewhere').addEventListener('click', () => beRelayer({ elsewhere: true }));
  $('trial-back').addEventListener('click', toStep3);
  $('trial-fee').addEventListener('input', () => trialFeeError(null));
  $('trial-fee').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') tryTypedFee();
  });

  // tabs: click, and arrows / Home / End between them
  for (const tab of document.querySelectorAll('[role="tab"]')) {
    tab.addEventListener('click', () => {
      state.tabChosen = true;
      chooseTab(tab.dataset.mode);
    });
    tab.addEventListener('keydown', (e) => {
      const tabs = [...document.querySelectorAll('[role="tab"]:not([hidden])')];
      const i = tabs.indexOf(tab);
      const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault();
      state.tabChosen = true;
      const next = tabs[(to + tabs.length) % tabs.length];
      chooseTab(next.dataset.mode, { focus: true });
    });
  }

  for (const id of ['sign-hint', 'sign-last']) {
    $(id).querySelector('a').addEventListener('click', (e) => {
      e.preventDefault();
      state.tabChosen = true;
      chooseTab('sign', { focus: true });
    });
  }

  // the re-quote dialog: Esc, or closing it without a choice, is Stop
  const dlg = $('requote-dialog');
  dlg.addEventListener('cancel', (e) => {
    e.preventDefault();
    stopButton()?.click();
  });
  dlg.addEventListener('close', () => {
    const b = stopButton();
    if (b && !b.disabled) b.click();
    $('progress').focus?.();
  });

  window.addEventListener('offline', () => showPageAlert({ key: 'banner.offline' }));
  window.addEventListener('online', () => showPageAlert(null));
  onLocaleChange(() => {
    document.title = i18n.t('app.documentTitle');
  });
}

/**
 * What the demo works without: the review, the limits, the wallet and the hero's shortcut. Wired after the demo
 * itself, and a failure here is logged and left at that.
 */
function wireExtras() {
  $('review-approve').addEventListener('click', () => $('review-dialog').close('approve'));
  $('review-stop').addEventListener('click', () => $('review-dialog').close('stop'));
  for (const input of document.querySelectorAll('.receipt-limits input')) {
    input.addEventListener('input', () => input.removeAttribute('aria-invalid'));
    if (input.type === 'text') input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $(state.mode === 'circle' ? 'circle-land' : 'land').click();
    });
  }
  $('use-wallet').addEventListener('click', useWallet);
  $('use-wallet').hidden = false;
  for (const a of document.querySelectorAll('#hero-try, .site-nav a[href="#try"]')) a.addEventListener('click', tryIt);
}

/**
 * GET /api/config, asked again while the relayer (or the edge in front of it) says to wait, is starting or
 * restarting, or cannot be reached (ui-state configRetry: its Retry-After, else 1, 2, 4 s… up to 30 s). Until it
 * answers, the deployment box says the relayer is not checked yet (dep.unchecked): nothing was compared, so it
 * never says that the relayer does not match. null when the failure is not one to wait out (the page stops there).
 */
async function loadConfig() {
  for (let attempt = 0; ; attempt++) {
    try {
      const config = await api('/api/config');
      if (attempt) {
        showPageAlert(null);
        setStatus('');
      }
      return config;
    } catch (e) {
      $('pubkey').textContent = state.kp.publicKey();
      showKept();
      paint($('footer'), { key: 'dep.unchecked' });
      const reason = errorView(e, errCtx()).headline;
      const wait = configRetry(e, attempt);
      const desc = wait === null ? { key: 'app.relayerUnavailable', vars: { reason } } : { key: 'app.relayerRetry', vars: { reason, wait: { wait } } };
      showPageAlert(desc);
      setStatus(desc, 'bad');
      if (wait === null) {
        state.noRelayer = true;
        paint($('badge'), { key: 'account.lookupFailed', vars: { reason } });
        updateButtons();
        return null;
      }
      await sleep(wait * 1000);
    }
  }
}

async function start() {
  await ready;
  document.title = i18n.t('app.documentTitle');
  for (const n of document.querySelectorAll('[data-product-name]')) n.textContent = PRODUCT_NAME;
  if (!S) {
    showPageAlert({ key: 'app.sdkMissing' });
    setStatus({ key: 'app.sdkMissing' }, 'bad');
    return;
  }
  state.kp = loadKey();
  wire();
  try {
    wireExtras();
  } catch (e) {
    console.error(e);
  }
  updateButtons();
  // the rehearsal relayer's landings (public Horizon, the pinned relayer and contract): needs only the pin, so it
  // starts now, beside the config, and the default from current costs is usually in before the first click
  state.amount.landings = readRehearsalLandings({ pinned: PINNED, fetchImpl: globalThis.fetch.bind(globalThis) });
  state.amount.landings.catch(() => {}); // followCosts reads its failure; with an untrusted config nobody does
  state.config = await loadConfig();
  if (!state.config) return;
  // untrusted: never signs (the relayer names other contracts than the ones pinned here);
  // stale: the page is newer than the relayer process serving it
  const trust = trustConfig(state.config, PINNED);
  state.untrusted = trust.untrusted;
  state.stale = trust.stale;
  if (PINNED.local) {
    // npm run demo: a relayer key made on this machine, pinned locally (never the published pin)
    const circleRelayer = instanceRelayer(PINNED, 'circle');
    const rehearsalRelayer = instanceRelayer(PINNED, 'rehearsal');
    paint(
      $('pin-note'),
      circleRelayer === rehearsalRelayer
        ? { key: 'app.pinLocal.single', vars: { relayer: { code: short(circleRelayer, 4) } } }
        : { key: 'app.pinLocal.pair', vars: { circleRelayer: { code: short(circleRelayer, 4) }, rehearsalRelayer: { code: short(rehearsalRelayer, 4) } } },
    );
    $('pin-note').hidden = false;
  }
  showKey();
  drawDeployment();
  drawConfigHints();
  drawPractice();
  const arrived = keptReceipt();
  const burning = resumePractice();
  if (burning) setMode('circle'); // reloaded with a burn under way: back to where it is followed
  else if (!arrived) openOnCircle();
  startSign(burning || !!arrived);
  if (!state.untrusted && !state.stale) state.amount.pending = followCosts().catch(() => {}); // never in the way of a rehearsal
  await refreshAccount();
  if (state.untrusted) {
    const why = [{ key: 'banner.untrustedPlain' }, { en: `${trust.note.charAt(0).toUpperCase()}${trust.note.slice(1)}.` }];
    showPageAlert(why);
    setStatus(why, 'bad');
  } else if (state.stale) {
    showPageAlert({ key: 'app.stale' });
    setStatus({ key: 'app.stale' }, 'bad');
  }
  if (!navigator.onLine) showPageAlert({ key: 'banner.offline' });
  if (!tabKeeps && $('page-alert').hidden) showPageAlert({ key: 'app.noStorage' });
  // reloaded after a deposit, and nothing new begun while the account was looked up: no other address, no new message
  if (arrived && arrived.address === state.kp.publicKey() && !state.wallet && !state.message && !state.practice && !state.busy && !state.untrusted && !state.stale) await showReceiptAgain(arrived);
}

start();
