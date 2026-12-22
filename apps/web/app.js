// One-page demo of a CCTP landing on Stellar testnet. No build step.
// The recipient key lives only in this tab; the relayer sees the signed auth entry, nothing else.
// What the tab trusts: the message it parsed itself, the deployment pinned in /deployment.mjs
// (generated from deployments/testnet.json) and what it reads itself, read-only: the pinned network's
// public RPC (its own enforcing simulation of the signed landing, which bounds the network fee it
// accepts, and the latest ledger), the mainnet XLM price, and, only when that RPC cannot be reached,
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
import { NO_PHASES, activeStep, amountFieldDefault, cents7, configRetry, irisUrl, limitText, normalizeAmount, phaseOf, phasesAfter, raisedDefaultNote, readIrisAnswer, stepStates, stroops, suggestRehearsal7 } from '/ui-state.mjs';

/** The product name, in one place. */
const PRODUCT_NAME = 'Grubstake';

const S = globalThis.StellarSdk;
const KEY_STORE = 'landing.recipient.secret';
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const state = {
  config: null,
  kp: null,
  account: null,
  message: null,
  busy: false,
  stale: false,
  untrusted: false,
  // the page around the flow
  mode: 'rehearsal',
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
/** The terms of a refusal for a too small arrival, kept the same way (for "Send … instead"). */
let lastTooSmall = null;
const neededArrival7 = (terms, error) => {
  const need = pageSdk.neededArrival7(terms);
  lastTooSmall = { terms, need, original: error?.message, exposed: error?.exposed === true };
  return need;
};

// ---------------------------------------------------------------- formatting

const explorer = (kind, id) => `${state.config.explorer}/${kind}/${id}`;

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
  if (external) a.append(' ', p$('span', { class: 'vh' }, { key: 'a11y.newTab' }));
  return a;
}
const ICON_CHECK = () => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 20 20');
  s.setAttribute('class', 'ico');
  s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', 'M4.5 10.5l3.5 3.5 7.5-8');
  p.setAttribute('fill', 'none');
  p.setAttribute('stroke', 'currentColor');
  p.setAttribute('stroke-width', '2');
  p.setAttribute('stroke-linecap', 'round');
  p.setAttribute('stroke-linejoin', 'round');
  s.append(p);
  return s;
};
/** Two decimals, rounded up (a rehearsal amount from 7-decimal stroops). */
function upToCents(v7) {
  const cents = (BigInt(v7) + 99_999n) / 100_000n;
  return `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
}

// ---------------------------------------------------------------- API

/** The relayer that served this page (same origin); errors carry the answer's code (page.mjs relayerApi). */
const api = relayerApi({ fetchImpl: globalThis.fetch.bind(globalThis) });

/** What the error panel needs besides the error: the captured note, the pinned deployment, the config. */
const errCtx = (f = null) => ({ note: f?.note ?? '', pinned: PINNED, config: state.config, instance: state.message?.instance ?? state.mode, reviewExpired, t: i18n.t });

// ---------------------------------------------------------------- recipient key

function loadKey() {
  const saved = sessionStorage.getItem(KEY_STORE);
  if (saved) {
    try {
      return S.Keypair.fromSecret(saved);
    } catch {
      sessionStorage.removeItem(KEY_STORE);
    }
  }
  const kp = S.Keypair.random();
  sessionStorage.setItem(KEY_STORE, kp.secret());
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
  const started = (!state.wallet || state.tabKeyUsed) && state.mode === 'circle' && ($('burn-hash').value.trim() || $('circle-message').value.trim());
  if (started) $('newkey-dialog').showModal();
  else newKey();
}

function newKey() {
  if (state.busy) return;
  // leaving the wallet goes back to this tab's own key, unless that one has landed something already
  if (!state.wallet || state.tabKeyUsed) {
    sessionStorage.removeItem(KEY_STORE);
    state.tabKeyUsed = false;
  }
  state.wallet = false;
  for (const id of ['circle-message', 'circle-attestation', 'burn-hash', 'iris-json']) $(id).value = '';
  drawIrisLink();
  takeAddress(loadKey());
}

/** The page starts over with `kp`'s address: this tab's key, or the connected wallet as a signer. */
function takeAddress(kp) {
  state.kp = kp;
  state.message = null;
  state.landed = null;
  state.failed = false;
  state.account = null;
  state.createdHere = false;
  state.lastAction = null;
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
  $('step1-callout').hidden = true;
  paint($('step1-intro'), { key: state.wallet ? 'account.checking' : 'guide.step1' });
  paint($('badge'), { key: 'account.checking' });
  $('badge').className = 'badge wait';
  drawKeySource();
  showKey();
  updateButtons();
  refreshAccount();
  $('step-1').scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
}

// ---------------------------------------------------------------- the visitor's own wallet (optional)

/** The wallet's official site (its extension is installed from there, never from this page). */
const WALLET_SITE = 'https://varialwallet.com/';

/** Whose address step 1 shows, in words: this tab's own key, or the wallet's. */
function drawKeySource() {
  paint($('step-1-title'), { key: state.wallet ? 'wallet.heading' : 'recipient.heading' });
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
    walletNote(errorView(e, errCtx()).headline, e?.code === 'NoWallet' ? linkTo(WALLET_SITE, { key: 'wallet.get' }, { class: 'ext-link' }) : null);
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
    $('step1-callout').hidden = !!a.exists || state.wallet;
    const [fresh, created] = state.wallet ? ['step1.wallet', 'step1.walletCreated'] : ['guide.step1', 'step1.created'];
    paint($('step1-intro'), { key: !a.exists ? fresh : state.createdHere ? created : 'step1.exists' });
    if (state.landed) drawBalance(a);
  } catch (e) {
    badge.className = 'badge wait';
    paint(badge, { key: 'account.lookupFailed', vars: { reason: errorView(e, errCtx()).headline } });
  }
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
/** While a panel or a field error says it next to the control, the status line is for screen readers only. */
function statusLook() {
  $('status').classList.toggle('vh', !$('alert').hidden || !$('amount-error').hidden);
}

function resetTimeline() {
  $('timeline').replaceChildren(p$('li', { class: 'empty' }, { key: state.mode === 'circle' ? 'timeline.emptyCircle' : 'timeline.empty' }));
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
      if (/^[\s·:,;.\-–—]+$/.test(n)) out.push({ raw: n.trim() });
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
  const titleEl = el('div', { class: 'title' });
  const detailEl = el('div', { class: 'detail' });
  const li = el('li', { class: kind }, el('span', { class: 'tl-dot', 'aria-hidden': 'true' }), el('div', { class: 'tl-body' }, titleEl, detailEl));
  t.append(li);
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
  return el('details', { class: 'more tl-tech' }, p$('summary', {}, { key: 'details.technical' }), p$('div', { class: 'tl-tech-body' }, desc));
}

/** The newest step stays in view inside the Activity column when it scrolls on its own (wide screens); the page never moves. */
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

/** "Ledger N · <tx>": the landing is on the ledger. */
function drawSubmitted(detailEl, nodes) {
  const a = nodes[3];
  a.classList.add('id');
  paint(a, { raw: a.textContent });
  paint(detailEl, { key: 'tl.submit.done', vars: { ledger: nodes[1], tx: { node: a } } });
  state.landed = { ledger: nodes[1], explorer: a.href, instance: state.message?.instance ?? state.mode };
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
  if (after) {
    if (after.nextElementSibling !== box) after.after(box);
  } else $('message-box').before(box);
}

/** The panel for a failure: what happened, what happened to the funds, what to do, the details. */
function showAlert(v, e, { stepNo = 3, action = null } = {}) {
  const box = $('alert');
  placeAlert(box, stepNo);
  box.className = `alert-panel tone-${v.tone}`;
  const actions = el('div', { class: 'alert-actions' });
  const act = action ?? actionFor(v, e);
  if (act) actions.append(act);
  if (v.tx) actions.append(linkTo(v.tx, { key: 'common.viewTx' }, { class: 'btn btn-secondary' }));
  const wait = v.wait ? p$('p', { class: 'alert-wait' }, { key: 'err.retry', vars: { wait: { wait: v.wait } } }) : null;
  fill(box,
    p$('p', { class: 'alert-title', tabindex: '-1' }, v.headline),
    v.next ? p$('p', { class: 'alert-next' }, v.next) : null,
    v.funds ? el('p', { class: 'alert-funds' }, p$('strong', {}, { key: 'funds.heading' }), ' ', p$('span', {}, v.funds)) : null,
    v.reattest ? p$('p', { class: 'alert-reattest' }, v.reattest) : null,
    wait,
    actions.childElementCount ? actions : null,
    v.code || v.original
      ? el(
          'details',
          { class: 'more alert-details' },
          p$('summary', {}, { key: 'details.technical' }),
          el('dl', { class: 'facts' }, v.code ? [p$('dt', {}, { key: 'details.code' }), el('dd', {}, el('code', { translate: 'no' }, v.code))] : null, v.original ? [p$('dt', {}, { key: 'details.original' }), el('dd', { lang: 'en', class: 'src-en' }, v.original)] : null),
        )
      : null,
  );
  for (const b of actions.querySelectorAll('.btn')) b.classList.add('btn-wrap');
  box.hidden = false;
  state.failed = true;
  statusLook();
  paint($('land-hint'), landHint());
  if (v.wait) countdown(wait, actions.querySelector('button'), v.wait);
  box.querySelector('.alert-title').focus({ preventScroll: true });
  box.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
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

/** The one action the panel offers (i18n.mjs ERROR_TABLE). */
function actionFor(v, e) {
  const btn = (key, fn, primary = true) => {
    const b = p$('button', { type: 'button', class: primary ? 'btn btn-primary' : 'btn btn-secondary' }, key);
    b.addEventListener('click', fn);
    return b;
  };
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
      return btn({ key: 'action.checkMessage' }, () => (setMode('circle'), $('circle-message').focus()));
    case 'copyReattest':
      return btn({ key: 'action.copyReattest' }, (ev) => copyText(v.reattestRequest, ev.currentTarget));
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
  paint(detailEl, [v.headline, v.funds, a ? [{ raw: ' · ' }, { node: a }] : null]);
  showAlert(v, f.e, { stepNo: 3 });
}

/** The same next to the button: what was stopped and what is left behind (nothing, or an entry signed earlier). */
function stopHint() {
  const e = lastFailure?.e;
  if (!isStop(e)) return { key: 'status.stopped' }; // stopped at a re-quote's question
  const v = errorView(e, errCtx());
  return e.released > 0 ? [v.headline, v.funds, v.next] : [{ key: 'land.hintStopped' }, v.next];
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
    ? (need === null ? null : [{ key: 'tooSmall.needRehearsal', vars: { need: `${upToCents(need)} TESTUSD` } }, suggest])
    : [need === null ? null : { key: 'receipt.circleNeed', vars: { need: `${fmt7(need)} USDC` } }, { key: lastTooSmall?.exposed ? 'err.exposedWait' : 'receipt.circleRetry' }];
  showAlert({ headline: nodes[0], next, funds: null, tone: 'safe', code: 'ArrivalTooSmall', original: lastTooSmall?.original, wait: null, tx: null, reattest: null }, null, { stepNo: 3, action });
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
  $('circle-land').disabled = off;
  $('new-key').disabled = state.busy;
  $('use-wallet').disabled = state.busy || state.connecting;
  $('send-rehearsal').className = m?.instance === 'rehearsal' && !m.refused ? 'btn btn-secondary' : 'btn btn-primary';
  paint($('land-hint'), landHint());
  // while a landing runs: the glossary chips and the empty result step make room for the progress, and the
  // status line stays quiet (the progress announces each phase once)
  $('try-panel').toggleAttribute('data-busy', landing);
  $('status').setAttribute('aria-live', landing ? 'off' : 'polite');
  if (!landing && clock) stopClock();
  drawSteps();
  if (state.focusAfter && !state.busy) {
    const land = $(state.mode === 'circle' ? 'circle-land' : 'land');
    const target = state.focusAfter === 'land' ? (land.disabled || land.hidden ? $('status') : land) : state.focusAfter;
    state.focusAfter = null;
    target.focus({ preventScroll: true });
    if (target instanceof HTMLInputElement) target.select();
  }
}

/** Why "Land it" is not available yet, or that it is. */
function landHint() {
  if (state.untrusted || state.stale || !state.config) return { key: 'land.hintBlocked' };
  if (state.landed) return state.busy ? { key: 'land.hintReading' } : null;
  if (state.busy && state.inLanding) return { key: 'land.hintBusy' };
  if (state.stopped) return state.stopped;
  if (state.failed && !$('alert').hidden && $('alert').closest('#step-3')) return { key: 'land.hintFailed' };
  if (state.mode === 'circle') {
    if (state.message?.instance === 'circle') return null;
    return $('circle-message').value.trim() && $('circle-attestation').value.trim() ? null : { key: 'circle.hintPaste' };
  }
  const inst = state.account?.instances?.rehearsal;
  if (inst && !inst.landingNeeded) return { key: 'land.hintNotNeeded' };
  const m = state.message;
  if (!m || m.instance !== 'rehearsal') return { key: 'land.hintFirst' };
  if (m.refused) return { key: 'land.hintTooSmall' };
  return { key: 'rehearsal.ready' };
}

function drawSteps() {
  const circle = state.mode === 'circle';
  const inst = state.account?.instances?.[circle ? 'circle' : 'rehearsal'];
  const pasted = $('circle-message').value.trim() && $('circle-attestation').value.trim();
  const states = stepStates({
    accountKnown: !!state.account,
    notNeeded: !!inst && !inst.landingNeeded && !state.landed,
    hasMessage: circle ? !!pasted || state.message?.instance === 'circle' : state.message?.instance === 'rehearsal',
    landing: state.busy && state.inLanding,
    failed: state.failed,
    landed: !!state.landed,
    refused: !!state.message?.refused,
  });
  const active = activeStep(states);
  for (const li of document.querySelectorAll('.stepper-item')) {
    const i = Number(li.dataset.step);
    li.dataset.state = states[i];
    const a = li.querySelector('a');
    if (i === active) a.setAttribute('aria-current', 'step');
    else a.removeAttribute('aria-current');
    paint(li.querySelector('.stepper-state'), { key: `step.state.${states[i]}` });
  }
  for (const card of document.querySelectorAll('.step-card')) {
    const s = states[card.dataset.step];
    card.dataset.state = s;
    const badge = card.querySelector('.step-badge');
    const show = ['done', 'attention', 'working', 'blocked'].includes(s);
    badge.hidden = !show;
    badge.dataset.state = s;
    if (show) paint(badge, { key: `step.state.${s}` });
    paint(card.querySelector('.step-of'), { key: 'step.of', vars: { n: card.dataset.step, name: { key: `step.name.${card.dataset.step}` } } });
  }
}

/**
 * Each mode keeps its own landing (message, progress, receipt, checks, result, Activity and status): a
 * rehearsal's test-token terms never show in the Circle tab, and coming back shows the rehearsal as it was.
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
  paintPhases();
  statusLook();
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
  for (const tab of document.querySelectorAll('[role="tab"]')) {
    const on = tab.dataset.mode === mode;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    if (on) {
      panel.setAttribute('aria-labelledby', tab.id);
      if (focus) tab.focus();
    }
  }
  for (const n of document.querySelectorAll('.mode-only')) n.hidden = n.dataset.only !== mode;
  updateButtons();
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
    if (input.value.trim() !== amount) input.value = amount;
    // canonical, as every other amount on the page: "100" -> "100.00 TESTUSD" (6 decimals at most, so exact)
    paint($('amount-echo'), { key: 'rehearsal.amountEcho', vars: { amount: `${fmt7(amount6 * 10n)} TESTUSD` } });
    $('amount-echo').hidden = false;
    const r = await api('/api/rehearsal/message', { recipient: state.kp.publicKey(), amount });
    state.message = rehearsalMessageFor(r, state.kp.publicKey(), { amount6 });
    state.landed = null;
    resetLanding();
    const { parsed } = state.message;
    showMessage(state.message);
    resetTimeline();
    step({ key: 'tl.rehearsal.title' }, { key: 'tl.rehearsal.detail', vars: { amount: `${fmt7(parsed.arrival7)} ${assetCode(r.asset)}`, recipient: { code: short(parsed.recipient, 4) }, nonce: { code: short(parsed.nonce, 8) } } }, 'ok');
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

function showMessage(m) {
  const box = $('message-box');
  const rehearsal = m.instance === 'rehearsal';
  const asset = PINNED.instances[m.instance].asset;
  fill(box,
    el('div', { class: 'msg-head' }, p$('span', { class: `tag ${rehearsal ? 'tag-warn' : 'tag-info'}` }, { key: rehearsal ? 'message.tag.rehearsal' : 'message.tag.circle' }), p$('span', { class: 'hint' }, { key: `instance.${m.instance}.label` })),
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

const sumRow = (label, desc, cls = '') => el('div', { class: `sum-row ${cls}` }, p$('span', { class: 'sum-label' }, { key: label }), p$('span', { class: 'sum-value' }, desc));
/** The parts of the fee, under it: [label, amount] rows (termsRows' split). */
const sumParts = (split) => (split ? el('dl', { class: 'sum-parts' }, split.map(([label, amount]) => el('div', {}, p$('dt', {}, label), p$('dd', {}, amount)))) : null);
const sumNote = (desc) => (desc ? p$('p', { class: 'sum-note' }, desc) : null);
/** What the recipient keeps: the tokens, and the XLM now in their own account. */
const keepOf = (net, xlm) => (xlm ? { key: 'terms.keep.withXlm', vars: { net, xlm } } : { amount: net });

/**
 * The receipt, with the same lines wherever it is shown (the terms, the review, a re-quote; the result in the past
 * tense): what arrives, the fee and what it is made of, what you keep. `r`: rowsFor's answer.
 */
function receiptSum(r, { id = null, first = null } = {}) {
  return el(
    'div',
    { class: 'receipt-sum', id },
    first,
    sumRow('terms.arrives', { amount: r.arrival }),
    sumRow('terms.fee', { amount: r.fee }, 'fee'),
    sumParts(r.split),
    r.covered ? sumRow('terms.keep', keepOf(r.net, r.xlm), 'keep') : sumRow('terms.missing', { key: 'terms.missing.value', vars: { shortfall: r.shortfall } }, 'missing'),
    sumNote(r.rent),
  );
}
function drawReceipt(t, asset) {
  const r = rowsFor(t, asset);
  fill($('receipt-body'),
    receiptSum(r),
    el('details', { class: 'more' }, p$('summary', {}, { key: 'receipt.breakdown' }), termsDl(r), r.note ? p$('p', { class: 'note' }, r.note) : null),
  );
  $('receipt').hidden = false;
}

/** The re-quote question as a dialog: the buttons askToSignAgain made, moved into it. */
function openRequote(title, nodes, actions) {
  const dlg = $('requote-dialog');
  paintText($('requote-title'), title);
  const text = nodes.filter((n) => typeof n === 'string');
  const parts = text.flatMap((s) => localizeText(s).parts);
  const body = parts.length ? { node: p$('p', {}, parts) } : null; // one paragraph: each part alone would be a grid row
  const revised = state.lastTerms ? rowsFor(state.lastTerms.t, state.lastTerms.asset) : null;
  const receipt = revised ? el('details', { class: 'more receipt-mini' }, p$('summary', {}, { key: 'review.all' }), termsDl(revised)) : null;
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
  const timer = setTimeout(() => {
    if (dlg.open && actions.isConnected) stopButton()?.click();
  }, 60_000);
  dlg.addEventListener('close', () => clearTimeout(timer), { once: true });
  actions.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b && b !== stopButton() && performance.now() >= expires) {
      e.preventDefault();
      e.stopImmediatePropagation();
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
  $('review-lower').hidden = change !== 'lower';
  const rows = rowsFor(state.lastTerms.t, assetCode(r.asset));
  $('review-summary').replaceChildren(receiptSum(rows, { first: sumRow('review.to', { code: short(r.recipient, 4) }) }));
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

async function showEffects(hash, instance) {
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
  if (!state.landed) state.landed = { ledger: '', explorer: explorer('tx', hash), instance };
  state.landed.hash = hash;
  if (!fx) {
    step({ key: 'tl.effects.title' }, { key: 'tl.effects.notIndexed' }, 'wait');
    drawResult(null);
    return;
  }
  $('timeline').append(p$('li', { class: 'divider' }, { key: 'tl.effects.divider' }));
  const items = fx.steps.map((st) => effectView(st, instance, recipient));
  // the dot keeps a space on each side in every language (zh joins its parts without one)
  for (const v of items) step(v.title, [v.detail, { raw: ' · ' }, { node: v.target() }], v.done ? 'ok fx' : 'skip fx');
  drawResult(items);
}

/**
 * One effect read back from Horizon, as descriptors (the relayer's step keys; its English is not shown). `detail` has
 * the exact amount (the Activity column); `brief` the same line in cents, as the result card's summary shows it.
 */
function effectView(st, instance, recipient) {
  const code = st.asset && st.asset !== 'XLM' ? st.asset : assetCode(PINNED.instances[instance].asset);
  const issuer = PINNED.instances[instance].asset.split(':')[1] ?? '';
  const exact = st.amount ? `${fmtAmount(st.amount, st.asset === 'XLM' ? 0 : 2)} ${st.asset}` : '';
  const cents = st.amount ? (st.asset === 'XLM' ? exact : `${cents7(stroops(st.amount))} ${st.asset}`) : '';
  const target = () => (st.key === 'fee' ? link(explorer('account', instanceRelayer(PINNED, instance)), i18n.t('fx.linkRelayer')) : el('a', { class: 'id', href: explorer('account', recipient), target: '_blank', rel: 'noopener noreferrer' }, short(recipient, 4)));
  let title;
  let detailOf;
  switch (st.key) {
    case 'account':
      if (st.done && st.title !== 'Account created') {
        title = { key: 'fx.account.advanced' };
        detailOf = (amount) => ({ key: 'fx.account.advancedDetail', vars: { amount } });
      } else {
        title = { key: 'fx.account.created' };
        detailOf = (amount) => (st.done ? { key: 'fx.account.createdDetail', vars: { amount } } : { key: 'fx.account.none' });
      }
      break;
    case 'trustline':
      title = { key: 'fx.trustline.title', vars: { asset: code } };
      detailOf = () => (st.done ? { key: 'fx.trustline.detail', vars: { asset: code, issuer: { code: short(issuer, 4) } } } : { key: 'fx.trustline.none' });
      break;
    case 'credited':
      title = { key: 'fx.credited.title', vars: { asset: code } };
      detailOf = (amount) => (st.done ? { key: 'fx.credited.detail', vars: { amount } } : { key: 'fx.credited.none', vars: { asset: code } });
      break;
    case 'fee':
      title = { key: 'fx.fee.title' };
      detailOf = (amount) => (st.done ? { key: 'fx.fee.detail', vars: { amount } } : { key: 'fx.fee.none' });
      break;
    default:
      title = { en: st.title };
      detailOf = () => ({ en: st.detail ?? '' });
  }
  if (st.key === 'account' && st.done && st.title === 'Account created') state.createdHere = true;
  return { done: !!st.done, title, detail: detailOf(exact), brief: detailOf(cents), target, st };
}

/**
 * Step 4: the result card. It leads with what the visitor now has (two decimals, here and in its list of effects;
 * the exact amounts are in the details and the Activity column), keeps the receipt lines (in the past
 * tense: "Arrived"), then what the one transaction did, then where to go next.
 */
function drawResult(items) {
  const L = state.landed;
  if (!L) return;
  const recipient = state.kp.publicKey();
  const inst = L.instance;
  const code = assetCode(PINNED.instances[inst].asset);
  const card = $('result');
  const fx = Object.fromEntries((items ?? []).filter((v) => v.done && v.st?.amount).map((v) => [v.st.key, v.st]));
  const terms = state.lastTerms?.t ?? null;
  // what arrived and what the fee was: as recorded on chain when Horizon has it, else as the terms said
  const arrival7 = fx.credited ? stroops(fx.credited.amount) : terms ? BigInt(terms.arrival7) : null;
  const fee7 = fx.fee ? stroops(fx.fee.amount) : terms ? BigInt(terms.fee7) : null;
  const net7 = arrival7 !== null && fee7 !== null ? arrival7 - fee7 : null;
  const xlm = fx.account ? `${fmtAmount(fx.account.amount, 0)} XLM` : null;
  const net = net7 !== null ? `${cents7(net7)} ${code}` : null;
  const headline = !net
    ? { key: 'result.landed', vars: { ledger: L.ledger } }
    : !xlm
      ? { key: 'result.doneOnly', vars: { net } }
      : { key: fx.account.title === 'Account created' ? 'result.done' : 'result.doneExisting', vars: { net, xlm } };
  // the split and the rent note are the terms' own; shown only when the fee on chain is the one they said
  const said = terms && fee7 !== null && BigInt(terms.fee7) === fee7 ? rowsFor(terms, code) : null;
  const summary =
    arrival7 !== null && fee7 !== null
      ? el(
          'div',
          { class: 'receipt-sum result-sum' },
          sumRow('result.arrived', { amount: `${cents7(arrival7)} ${code}` }),
          sumRow('terms.fee', { amount: `${cents7(fee7)} ${code}` }, 'fee'),
          sumParts(said?.split),
          sumRow('terms.keep', keepOf(net, xlm), 'keep'),
          sumNote(said?.rent),
        )
      : null;
  const exact =
    arrival7 !== null && fee7 !== null
      ? el('dl', { class: 'facts' }, p$('dt', {}, { key: 'result.arrived' }), p$('dd', {}, { amount: `${fmt7(arrival7)} ${code}` }), p$('dt', {}, { key: 'terms.fee' }), p$('dd', {}, { amount: `${fmt7(fee7)} ${code}` }), p$('dt', {}, { key: 'terms.keep' }), p$('dd', {}, keepOf(`${fmt7(net7)} ${code}`, xlm)))
      : null;
  const startOver = p$('button', { type: 'button', class: 'btn btn-primary' }, { key: 'result.startOver' });
  startOver.addEventListener('click', askNewKey);
  const next = [startOver, linkTo('#evidence', { key: 'result.seeCircle' }, { class: 'btn btn-secondary' })];
  if (inst === 'rehearsal') {
    const b = p$('button', { type: 'button', class: 'btn btn-ghost' }, { key: 'result.tryCircle' });
    b.addEventListener('click', () => {
      setMode('circle');
      $('step-2').scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
    });
    next.push(b);
  }
  fill(card,
    el(
      'div',
      { class: 'result-head' },
      el('span', { class: 'result-icon', 'aria-hidden': 'true' }, ICON_CHECK()),
      el('div', { class: 'result-titles' }, p$('h4', { class: 'result-title' }, headline), net ? p$('p', { class: 'result-sub' }, { key: 'result.ledgerLine', vars: { ledger: L.ledger } }) : null),
    ),
    inst === 'rehearsal' ? p$('p', { class: 'tag tag-warn' }, { key: 'result.disclosure' }) : null,
    summary,
    el('div', { class: 'result-links' }, linkTo(L.explorer, { key: 'result.viewTx' }, { class: 'ext-link' }), linkTo(explorer('account', recipient), { key: 'result.viewAccount' }, { class: 'ext-link' })),
    items
      ? el('div', { class: 'result-what' }, p$('p', { class: 'sub-title' }, { key: 'result.whatHappened' }), el('ul', { class: 'result-fx' }, items.map((v) => el('li', { class: v.done ? 'ok' : 'skip' }, el('span', { class: 'fx-icon', 'aria-hidden': 'true' }, v.done ? ICON_CHECK() : '–'), el('span', { class: 'fx-text' }, p$('span', { class: 'fx-title' }, v.title), p$('span', { class: 'fx-detail' }, v.brief))))))
      : p$('p', { class: 'hint' }, { key: 'result.pending' }),
    el(
      'details',
      { class: 'more result-details' },
      p$('summary', {}, { key: 'result.details' }),
      exact,
      el('p', { id: 'result-balance', class: 'result-balance', hidden: 'hidden' }),
      el('p', {}, linkTo(explorer('account', instanceRelayer(PINNED, inst)), { key: 'result.viewRelayer' }, { class: 'ext-link' })),
    ),
    el('div', { class: 'result-next' }, p$('p', { class: 'sub-title' }, { key: 'result.next' }), el('div', { class: 'btn-row' }, next)),
  );
  card.hidden = false;
  $('result-empty').hidden = true;
  $('receipt').hidden = true;
  drawSteps();
  card.focus({ preventScroll: true });
  card.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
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
  step({ key: 'tl.circle.title' }, [{ key: 'tl.circle.detail', vars: { amount: `${fmt7(parsed.arrival7)} USDC`, recipient: { code: short(parsed.recipient, 4) }, nonce: { code: short(parsed.nonce, 8) } } }, fast], 'ok');
  startWithLimits(state.message);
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
    p$('span', { class: 'dep-label' }, { key: 'footer.contractNote', vars: { label: localizeText(label).parts } }),
    ' ',
    link(explorer('contract', id), short(id, 4)),
    p$('strong', { class: 'never' }, { key: 'footer.contractNever' }),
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
    else if (/^Fee: /.test(text)) policy.append(...feeRows(c, text));
    else if (/^XLM price /.test(text) && c.price) policy.append(p$('dt', {}, { key: 'footer.priceLabel' }), p$('dd', {}, { key: 'footer.price', vars: { price: c.price.xlmUsd, source: priceSource(c.price) } }));
    else {
      const first = child.firstChild;
      if (first?.nodeType === Node.TEXT_NODE) child.replaceChild(p$('span', { class: 'dep-label' }, localizeText(first.textContent).parts), first);
      accounts.append(child);
    }
  }
  box.replaceChildren(el('div', { class: 'dep-grid' }, accounts, contracts), policy);
}

/** The fee policy and the limits from the config's numbers; the relayer's own English under a fold. */
function feeRows(c, english) {
  const fp = c.feePolicy ?? {};
  const lim = c.limits ?? {};
  const count = (n) => i18n.t.fmt.count(n);
  // the page's sentence is about a flat fee; a relayer with another policy (this page signs for none) is quoted as it words it
  const flat = fp.min7 !== undefined && Number(fp.bps) === 0;
  const fee = flat ? { key: 'footer.fee', vars: { min: fmt7(BigInt(fp.min7)), factor: String(Number(fp.recentCostPercent ?? 125) / 100), floor: `${fmt7(BigInt(fp.networkFeeFloorStroops ?? pinnedNetworkFloor(PINNED)), 0)} XLM` } } : { en: fp.text ?? '' };
  const limit = (key, n) => (n === undefined || n === null ? null : p$('li', {}, { key: 'common.labelValue', vars: { label: { key }, value: { node: el('strong', { class: 'num' }, count(n)) } } }));
  return [
    p$('dt', {}, { key: 'footer.feeLabel' }),
    p$('dd', {}, fee),
    p$('dt', {}, { key: 'footer.limitsLabel' }),
    el(
      'dd',
      {},
      el('ul', { class: 'limits' }, limit('limits.perVisitor', lim.landingsPerHourPerIp), limit('limits.per48', lim.landingsPerHourPer48), limit('limits.perInstance', lim.landingsPerHourPerInstance), limit('limits.waiting', lim.waitingPerGroup)),
      p$('p', { class: 'hint' }, { key: 'limits.note' }),
      el('details', { class: 'more' }, p$('summary', {}, { key: 'footer.relayerWording' }), el('p', { lang: 'en', class: 'src-en' }, english)),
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
    if (!$('amount-error').hidden) clearAmountError();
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
  $('burn-hash').addEventListener('input', drawIrisLink);
  $('iris-json').addEventListener('input', readPastedAnswer);
  for (const id of ['circle-message', 'circle-attestation']) $(id).addEventListener('input', updateButtons);

  // tabs: click, and arrows / Home / End between them
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  for (const tab of tabs) {
    tab.addEventListener('click', () => setMode(tab.dataset.mode));
    tab.addEventListener('keydown', (e) => {
      const i = tabs.indexOf(tab);
      const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault();
      const next = tabs[(to + tabs.length) % tabs.length];
      setMode(next.dataset.mode, { focus: true });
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
  $('hero-try').addEventListener('click', () => {
    // straight to the first thing to press: the link itself scrolls to the step (and takes the focus away), then this
    setMode('rehearsal');
    setTimeout(() => $('send-rehearsal').focus({ preventScroll: true }), 0);
  });
  $('use-wallet').addEventListener('click', useWallet);
  $('use-wallet').hidden = false;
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
      paint($('footer'), { key: 'dep.unchecked' });
      const reason = errorView(e, errCtx()).headline;
      const wait = configRetry(e, attempt);
      const desc = wait === null ? { key: 'app.relayerUnavailable', vars: { reason } } : { key: 'app.relayerRetry', vars: { reason, wait: { wait } } };
      showPageAlert(desc);
      setStatus(desc, 'bad');
      if (wait === null) return null;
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
  if (!state.untrusted && !state.stale) state.amount.pending = followCosts().catch(() => {}); // never in the way of a rehearsal
  await refreshAccount();
  if (state.untrusted) {
    const why = [{ key: 'banner.untrustedPlain' }, { en: trust.note }];
    showPageAlert(why);
    setStatus(why, 'bad');
  } else if (state.stale) {
    showPageAlert({ key: 'app.stale' });
    setStatus({ key: 'app.stale' }, 'bad');
  }
  if (!navigator.onLine) showPageAlert({ key: 'banner.offline' });
}

start();
