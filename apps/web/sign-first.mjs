// The third tab, "Sign first": the visitor signs before anything is sent, the relayer keeps the signature and delivers the
// deposit when it comes, and the page may be closed meanwhile. app.js loads this file when the tab is first opened, or when
// this browser keeps an offer of an earlier visit; without the pinned contracts or a relayer that has them it is asked for by
// such a kept offer only, and then shows nothing but its address and key.
//
// Nothing here decides about money: the quote is checked and the offer is signed by /sdk/offer.mjs (askOffer, signOffer),
// and what is kept, asked next and said about closing the tab is /offer-state.mjs, which Node tests. This is the DOM around
// them, made of app.js's own parts (`kit`), and the loop that asks the relayer where a deposit is.
import { ONE_CLICK_MIN_ARRIVAL7, OFFER_PATHS, askOffer, offerId, offerPin, readDelivery, signOffer } from '/sdk/offer.mjs';
import { assetCode, fmt7, hookHexFor, networkLedger, short } from '/sdk/page.mjs';
import { readTestnetAccount } from '/sdk/receipt.mjs';
import { errorView } from '/i18n.mjs';
import { i18n, paint } from '/i18n-dom.mjs';
import { burnUrl, isTxHash, practiceOffer } from '/ui-state.mjs';
import { OFFER_STORE, closing, earlierUntil, goesOn, handOver, isAnswer, isLive, isOpenOffer, isReason, isToldOnly, isUnclear, ledgerTime, offerKind, offerLines, offerNext, offerStep, offerSteps, offerStore, offerWait, onPublicRecord, putAside, takeAnswer } from '/offer-state.mjs';

/** Refusals after which the page asks for a new signature: this relayer will not take the same one again. */
const ASK_ANEW = new Set(['AlreadySetUp', 'SetUpUnseen', 'SignatureUsed', 'Expired', 'SendUnsure', 'BadOffer', 'BadTerms', 'EntryMismatch', 'NonStandardEntry', 'NotSigned', 'BadSignature', 'ExpiryTooLong', 'AnotherContract', 'AnotherRelayer', 'AnotherNetwork']);
/** While the demo's wallet has not been read yet (the relayer has just started), and while there is nothing to offer: s between two looks. */
const LOOK_SOON_SEC = 5;
const LOOK_SLOW_SEC = 60;

export function signFirst(kit) {
  const { S, PINNED, $, el, fill, p$, btn, linkTo, shortTx, explorer, logLine, receiptSum, rowsFor, filledSlip, fillAlert, api, apiWithin, copyText, sleep, reducedMotion, errCtx } = kit;
  const store = offerStore(() => localStorage);
  const panel = $('sign-panel');
  const ask = apiWithin(45_000);
  const glance = apiWithin(15_000);
  const network = { pinned: PINNED, fetchImpl: globalThis.fetch.bind(globalThis) };

  const s = {
    rec: null, // what this browser keeps (offer-state.mjs readRecord)
    kp: null,
    config: kit.config(),
    looks: 0,
    busy: null, // what is being asked for or signed: 'quote' | 'sign'
    quote: null, // { which, instance, terms, view }: checked, on the page, not signed
    fresh: false, // step 2 is open again for an address that has signed before
    error: null, // { e, at: the step it belongs to }
    heard: false, // the relayer has answered for this offer since the page asks about it
    giving: false, // the offer is being handed over (again), not asked about
    unseen: false, // the relayer says that it arrived, and the public record does not show it yet
    lost: false,
    paused: false,
    away: false, // the next answer tells of a time when this page was not there
    copied: false,
    bare: false, // the browser would not copy the key: it is shown instead
    fx: null, // { hash, steps }: what the ledger says the delivery did
    said: null, // what is said about closing the tab, for the live region: 'close', 'stay', ...
    banner: null, // { box, go }: a kept offer was found when the page opened
    apart: false, // drawn while the relayer cannot be asked: the kept address and its key, nothing else
  };
  let run = 0; // the loop that may go on; a newer one ends the older
  let asked = 0; // the quote or the signature that is waited for; the same
  let errors = 0;
  /** What went wrong, and in which step; numbered, so that the same thing twice is drawn twice. */
  const wrong = (e, at, more = {}) => (s.error = { e, at, n: ++errors, ...more });

  // ---------------------------------------------------------------- the key and the record

  const secret = () => s.kp.secret();
  const pub = () => s.kp.publicKey();
  const signed = () => !!s.rec.offer && !s.fresh;
  const phase = () => (signed() ? s.rec.state : s.busy === 'quote' ? 'quoting' : s.quote ? 'quoted' : 'start');

  /** Keeps `rec`. Another tab's key is never written over: this one is then only in this tab, and the page says so. */
  function keep(rec) {
    s.rec = rec;
    const there = store.read();
    s.keeps = !there || there.secret === rec.secret ? store.write(rec) : false;
  }
  function takeRecord(rec) {
    s.kp = S.Keypair.fromSecret(rec.secret);
    s.rec = rec;
  }
  /** A new address. The key goes into the store before anything is asked for or shown. */
  function newAddress() {
    s.kp = S.Keypair.random();
    keep({ v: 1, secret: secret(), made: new Date().toISOString(), log: [['address', new Date().toISOString()]] });
    Object.assign(s, { quote: null, fresh: false, error: null, lost: false, paused: false, away: false, copied: false, bare: false, fx: null });
  }
  /**
   * The address this browser keeps, or a new one. An offer for contracts this page no longer has is put aside: the key and
   * the transfer that waits are not, and what was signed is not forgotten.
   */
  function load() {
    if (s.rec) return;
    let rec = store.read();
    try {
      if (rec) takeRecord(rec);
    } catch {
      rec = null; // not a key
    }
    if (!rec) return newAddress();
    const pin = rec.offer ? offerPin(PINNED, rec.instance) : null;
    if (kit.on() && rec.offer && rec.state !== 'arrived' && (rec.offer.contract !== pin?.contract || rec.offer.relayer !== pin?.relayer)) {
      const burn = waitingTransfer(rec) ? { burnTx: rec.burnTx, own: rec.own === true } : {};
      wrong({ code: 'AnotherContract' }, 2, { elsewhere: true, which: burn.burnTx ? 'waiting' : undefined });
      rec = { v: 1, secret: rec.secret, made: rec.made, log: rec.log.slice(0, 1), earlier: putAside(rec), ...burn };
    }
    keep(rec);
  }

  /**
   * The store read again: somebody with two tabs goes on in one of them, and forgets a key or makes another. This tab is then
   * where that one is, and a quote on its screen is over: it was asked for before. Whether there was such a change. Asked
   * before anything is signed, sent, kept or forgotten, because a browser tells a sleeping tab of it late.
   */
  function catchUp() {
    if (!s.rec) return false;
    const there = store.read();
    const mine = there?.secret === s.rec.secret;
    if (!there || (!mine && s.rec.offer)) { // this tab's key is not kept any more: what is on its way goes on here
      if (s.keeps) {
        s.keeps = false;
        draw();
      }
      return false;
    }
    const where = (rec) => JSON.stringify([rec.id, rec.state, rec.reason, rec.burnTx, rec.log]); // the log: a second try may stand where the first did
    const same = where(there) === where(s.rec);
    if (mine && (same || !s.keeps || !there.offer)) return false; // without `keeps` the store has not taken what this tab knows
    run++;
    asked++;
    takeRecord(there);
    Object.assign(s, { keeps: true, busy: null, quote: null, error: null, fresh: false, fx: null, lost: false, paused: false });
    if (there.state !== 'failed') goOn('another'); // a failure is shown: tabs that try again by themselves take turns at it without end
    draw();
    return true;
  }
  window.addEventListener('storage', (e) => (e.key === OFFER_STORE || e.key === null) && catchUp());
  window.addEventListener('pageshow', catchUp);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && catchUp());

  /** Only while a key that is nowhere else has something coming to it. */
  const askBeforeLeaving = (e) => {
    e.preventDefault();
    e.returnValue = '';
  };

  // ---------------------------------------------------------------- what is on offer

  /** The demo's wallet has not been read yet: for the first looks that is no reason to offer less. */
  const checking = () => offerKind(s.config?.signFirst) !== 'circle' && s.looks < 3 && practiceOffer(s.config?.practice, true) === 'unread';
  async function look() {
    try {
      s.config = await api('/api/config');
    } catch {
      return; // the next look asks again; a quote asks for it itself
    }
    if (offerKind(s.config.signFirst) === 'circle') s.looks = 0;
  }
  /** Looks again while step 2 or 3 waits for something the relayer does not offer now. */
  let looking = false;
  async function keepLooking() {
    if (looking) return;
    looking = true;
    for (;;) {
      const wanted = !panel.hidden && ['start', 'signed'].includes(phase()) && offerKind(s.config?.signFirst) !== 'circle';
      if (!wanted) break;
      await sleep((checking() ? LOOK_SOON_SEC : LOOK_SLOW_SEC) * 1000);
      s.looks++;
      await look();
      draw();
    }
    looking = false;
  }

  // ---------------------------------------------------------------- the quote and the signature

  /** `which`: 'circle' (the demo sends 1 USDC), 'rehearsal', 'own' (the visitor sends it), 'waiting' (a transfer made before). */
  async function askQuote(which) {
    if (s.busy || catchUp()) return;
    const mine = ++asked;
    Object.assign(s, { busy: 'quote', quote: null, error: null, fresh: !!s.rec.offer });
    draw();
    focusOn('.sign-working');
    const instance = which === 'rehearsal' ? 'rehearsal' : 'circle';
    try {
      s.config = await api('/api/config');
      const least = which === 'own' || which === 'waiting' ? { minArrival7: ONE_CLICK_MIN_ARRIVAL7 } : {};
      const { terms, quote, priceChecked } = await askOffer({ api: ask, config: s.config, instance, recipient: pub(), ...least, ...network });
      if (mine !== asked) return;
      s.quote = { which, instance, terms, priceChecked, view: { arrival7: quote.minArrival7, fee7: quote.fee7, net7: quote.keep7, xlmAdvance: quote.xlm7, accountExists: quote.accountExists === true, breakdown: quote.breakdown } };
    } catch (e) {
      const unseen = e.code === 'AlreadySetUp' && !(await hasTrustline(instance)); // its word, as in onRecord
      if (mine === asked) wrong(unseen ? Object.assign(new Error(e.message), { code: 'SetUpUnseen' }) : e, 2, { which });
    } finally {
      if (mine === asked) {
        s.busy = null;
        draw();
      }
    }
    if (mine === asked) focusOn(s.error ? '#sign-2 .alert-title' : '#sign-what', true);
  }

  async function sign() {
    if (s.busy || !s.quote || catchUp()) return;
    const mine = ++asked;
    const { which, instance, terms, view } = s.quote;
    s.busy = 'sign';
    try {
      const offer = await signOffer({ terms, signer: s.kp });
      if (mine !== asked || catchUp()) return; // another tab has signed meanwhile: one signature is enough
      const waiting = which === 'waiting';
      const { v, secret: key, made, burnTx, own, earlier = [] } = s.rec;
      keep({
        v, secret: key, made, earlier: isLive(s.rec, Date.now()) ? putAside(s.rec) : earlier, late: waiting, offer, id: offerId(offer), instance, state: 'signed', quote: view, until: ledgerTime(terms.validUntilLedger, terms.latestLedger, Date.now()),
        burnTx: waiting ? burnTx : null, own: waiting && !!own, byHand: waiting || which === 'own',
        log: [...s.rec.log.filter(([k]) => k !== 'attested' && k !== 'failed' && (waiting || k !== 'burned')), [waiting ? 'signedLate' : 'signed', new Date().toISOString()]],
      });
      Object.assign(s, { quote: null, fresh: false, error: null, paused: false, lost: false });
    } catch (e) {
      if (mine !== asked) return;
      s.quote = null;
      wrong(e, 2, { which });
    } finally {
      if (mine === asked) {
        s.busy = null;
        draw();
      }
    }
    if (s.error) return focusOn('#sign-2 .alert-title', true);
    focusOn('#sign-3 .btn-primary, #sign-hash');
    showCard(3); // from its heading: the button alone does not say what it does
    keepLooking();
  }
  /** "Not now": back to the button, or to what there was before this quote. */
  function dropQuote() {
    Object.assign(s, { quote: null, fresh: false, error: null });
    draw();
    focusOn(signed() ? '#sign-3 .alert-title, #sign-3-title' : '#sign-2 .btn-primary');
  }

  // ---------------------------------------------------------------- the deposit

  /** Hands the offer over, for the demo's transfer or for the visitor's own (`hash`), and follows it. */
  function send(hash = null) {
    if (s.busy || catchUp() || (!hash && isOpenOffer(s.rec.state))) return;
    const own = hash ? { burnTx: hash.toLowerCase(), byHand: true, own: true, log: s.rec.log.filter(([k]) => k !== 'burned' && k !== 'attested') } : s.rec.burnTx ? {} : { byHand: false }; // without a burn it is the demo that sends
    keep({ ...s.rec, ...own, state: 'asking', refused: false });
    Object.assign(s, { error: null, fx: null, away: false });
    if (hash) ui.send.own.querySelector('details').open = false;
    follow(true, 'press');
    draw();
    focusOn('#sign-lines', true);
  }

  /** Whether this address has the trustline, read from public Horizon; null when that could not be read. */
  const hasTrustline = (instance) => readTestnetAccount(pub(), network)
    .then((account) => !!account?.balances.some((b) => `${b.asset_code}:${b.asset_issuer}` === PINNED.instances[instance].asset), () => null);
  /**
   * The relayer's word alone ends nothing: that the deposit has arrived, that the signature was used, that the address is set
   * up and that the time signed for is over, this browser reads from the pinned network itself (onPublicRecord).
   */
  async function onRecord(answer) {
    s.unseen = false;
    if (!isToldOnly(answer)) return answer;
    const { offer, instance } = s.rec;
    const [found, latest, setUp] = await Promise.all([
      readDelivery({ ...network, offer }).catch(() => undefined),
      answer.reason === 'Expired' ? networkLedger(network).then((l) => l.latest, () => null) : null,
      answer.reason === 'AlreadySetUp' ? hasTrustline(instance) : null,
    ]);
    return onPublicRecord(answer, { found, latest, setUp }, offer.validUntilLedger);
  }

  /**
   * One tab at a time hands the offer over: the next one then finds in the store what became of it, and one press is one
   * request. The press itself waits for nobody (follow). Resolves with what ends the turn; a browser without locks, or a tab
   * asleep in its turn, holds nobody up for long.
   */
  const myTurn = () => new Promise((go) => {
    const free = () => go(() => {});
    if (!navigator.locks) return free();
    navigator.locks.request(OFFER_STORE, { signal: AbortSignal.timeout(60_000) }, () => new Promise((end) => go(end))).catch(free);
  });

  /**
   * Asks the relayer where the deposit is until it has arrived or failed; `give`: hands the offer over first. `by` whom: a
   * 'press' here (at once), this tab 'itself' (in its turn), or a press in 'another' tab, whose turn has to come first.
   */
  async function follow(give, by = 'itself') {
    const mine = ++run;
    const since = Date.now();
    let practiceOff = false;
    Object.assign(s, { paused: false, lost: false, heard: false, unseen: false });
    for (;;) {
      let e = null;
      s.giving = give;
      if (give && by === 'another') await sleep(2_000); // locks are not given in the order the tabs asked for them
      if (mine !== run) return;
      const turn = give ? myTurn() : null;
      if (by !== 'press') await turn;
      by = 'itself';
      try {
        if (mine !== run || catchUp()) return;
        const { path, body } = handOver(s.rec, practiceOff);
        const answer = give ? await ask(OFFER_PATHS[path], body) : await glance(OFFER_PATHS.status(s.rec.id));
        if (mine !== run) return;
        if (!isAnswer(answer, s.rec)) throw Object.assign(new Error('the relayer sent an answer this page cannot read'), { code: 'Internal', unread: true });
        give = false;
        Object.assign(s, { lost: false, heard: true, giving: false });
        const said = await onRecord(answer);
        if (mine !== run || catchUp()) return; // to a tab that was asleep it comes later than what another one has kept
        if (said) took(said);
        if (said && !isOpenOffer(said.state)) return;
        if (!said) {
          s.unseen = true;
          draw();
        }
      } catch (x) {
        if (mine !== run || catchUp()) return;
        e = x;
        if (e.code === 'PracticeOff' && s.rec.burnTx && !practiceOff) {
          practiceOff = true; // the demo's wallet is gone since; its transfer is on the chain all the same
          continue;
        }
        const next = offerNext(e, give);
        if (next === 'give' && !give) {
          give = true;
          s.heard = false;
          draw();
          continue;
        }
        if (e.code === 'OfferBusy' && give) { // it is at work for another transfer: the page follows that one, and says so
          give = false;
          wrong(e, 3);
          continue;
        }
        const refusal = { id: s.rec.id, state: 'failed', reason: e.code, detail: e.message, burnTx: s.rec.burnTx };
        if (isToldOnly(refusal)) {
          const said = await onRecord(refusal);
          if (mine !== run || catchUp()) return;
          if (said.state === 'arrived') return took(said);
          e = Object.assign(new Error(e.message), { code: said.reason, again: said.again });
        }
        if (next === 'tell') return refused(e, give);
        s.lost = true;
        draw();
      } finally {
        turn?.then((leave) => leave());
      }
      const wait = offerWait((Date.now() - since) / 1000, e?.retryAfterSec);
      if (wait === null) {
        s.paused = true;
        return draw();
      }
      await sleep(wait * 1000);
      if (mine !== run) return;
    }
  }

  function took(answer) {
    const [rec, news] = takeAnswer(s.rec, answer, s.away ? null : new Date().toISOString());
    s.away = false;
    if (!isOpenOffer(rec.state)) s.error = null; // of an earlier try: this is how it ended
    if (rec.state !== s.rec.state || rec.burnTx !== s.rec.burnTx || news.length) keep(rec);
    const here = panel.contains(document.activeElement);
    draw();
    const said = { burned: 'tl.burned', attested: 'tl.attested', arrived: 'three.arrived' };
    if (news.some((k) => said[k])) tell(news.filter((k) => said[k]).map((k) => ({ key: said[k] })));
    if (rec.state === 'arrived') {
      readReceipt();
      if (here) focusOn('#sign-result', true, 'start');
    } else if (rec.state === 'failed' && here) focusOn('#sign-3 .alert-title');
  }
  /** The relayer did not take the offer, or cannot say: kept as it was, with the reason. */
  function refused(e, given) {
    const code = isReason(e.code) ? e.code : 'Internal'; // what is kept must be readable at the next visit
    if (given) keep({ ...s.rec, state: 'failed', refused: true, reason: code, detail: String(e.message ?? ''), again: e.again === true || !ASK_ANEW.has(code) });
    wrong(e, 3);
    const here = panel.contains(document.activeElement);
    draw();
    if (here) focusOn('#sign-3 .alert-title');
  }

  /** What the delivery did, read back from the ledger for the receipt. */
  async function readReceipt() {
    const { landingTx: hash, instance } = s.rec;
    if (!hash || s.fx?.hash === hash) return;
    s.fx = { hash, steps: null };
    for (let i = 0; i < 20; i++) {
      try {
        const { steps } = await api(`/api/tx/${hash}?instance=${instance}&recipient=${pub()}`);
        if (s.fx?.hash === hash) s.fx.steps = steps;
        break;
      } catch (e) {
        if (e.status !== 404 && e.status !== 502) break; // the slip then has the relayer's own numbers, and says so
        await sleep(1500);
      }
    }
    draw();
  }

  /** After a reload: goes on where the kept offer was. */
  function goOn(by) {
    const { rec } = s;
    if (!rec.offer) return;
    if (rec.state === 'arrived') return void readReceipt();
    if (!goesOn(rec)) return;
    s.away = true;
    if (rec.state === 'failed') keep({ ...rec, state: 'asking' });
    follow(!isOpenOffer(rec.state), by);
  }

  // ---------------------------------------------------------------- the drawing

  const reads = new Map();
  /** Draws a part again only when what it says has changed (`sig`), so that a look every 2 s takes no focus and closes no fold. */
  function part(box, sig, make) {
    const now = JSON.stringify(sig);
    if (reads.get(box) === now) return;
    reads.set(box, now);
    const held = box.contains(document.activeElement) ? document.activeElement : null;
    const kids = make();
    box.hidden = !kids;
    fill(box, kids ?? []);
    if (held && !box.contains(document.activeElement)) ((held.id && document.getElementById(held.id)) || box.closest('.step-card')?.querySelector('.step-title'))?.focus({ preventScroll: true });
  }
  /** Moves the focus, and the page only as far as needed. */
  function focusOn(selector, scroll = false, block = 'nearest') {
    if (panel.hidden) return;
    const at = [...panel.querySelectorAll(selector)].find((n) => n.offsetParent && !n.disabled);
    if (!at) return;
    at.focus({ preventScroll: true });
    if (scroll) at.scrollIntoView({ block, behavior: reducedMotion() ? 'auto' : 'smooth' });
  }
  const showCard = (i) => !panel.hidden && ui.cards[i].box.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
  const tell = (desc) => ui && paint(ui.live, desc);

  const card = (i, key, { slip = false } = {}) => {
    const title = el('h3', { id: `sign-${i}-title`, class: 'step-title', tabindex: '-1' }, el('span', { class: 'vh' }, `${i}. `), p$('span', {}, { key }));
    const badge = el('span', { class: 'step-badge' });
    const head = el('header', { class: 'step-head' }, el('span', { class: 'step-num', 'aria-hidden': 'true' }, String(i)), title, badge);
    const body = slip ? null : el('div', { class: 'step-body' });
    const box = el('article', { id: `sign-${i}`, class: slip ? 'step-card receipt-slip' : 'step-card', 'data-step': String(i), 'aria-labelledby': `sign-${i}-title` }, head, body);
    return { box, badge, body };
  };
  const slots = (body, ...names) => Object.fromEntries(names.map((name) => {
    const box = el('div', { class: `sign-part sign-${name}`, hidden: 'hidden' });
    body.append(box);
    return [name, box];
  }));
  let ui = null;
  function build() {
    if (ui) return;
    const cards = { 1: card(1, 'recipient.heading'), 2: card(2, 'step3.title'), 3: card(3, 'step2.title'), 4: card(4, 'step4.title', { slip: true }) };
    ui = {
      cards,
      live: el('p', { class: 'status vh', role: 'status', 'aria-live': 'polite' }),
      address: slots(cards[1].body, 'address').address,
      sign: slots(cards[2].body, 'quote', 'trouble'),
      send: slots(cards[3].body, 'ask', 'lines', 'say', 'trouble', 'own'),
      slip: el('div', { class: 'sign-slip' }),
      log: el('ol', { class: 'timeline' }),
    };
    ui.send.trouble.setAttribute('role', 'alert');
    ui.sign.trouble.setAttribute('role', 'alert');
    cards[4].box.append(ui.slip);
    ui.logCol = el('div', { class: 'log-col' }, el('section', { class: 'activity', 'aria-labelledby': 'sign-log-title' }, p$('h3', { id: 'sign-log-title', class: 'activity-title' }, { key: 'activity.heading' }), ui.log));
    ui.forget = forgetDialog();
    fill(panel, el('div', { class: 'steps' }, ui.live, cards[1].box, cards[2].box, cards[3].box), ui.logCol, cards[4].box, ui.forget.box);
  }

  const code = (id) => ({ code: short(id, 4) });
  const asset = (instance) => assetCode(PINNED.instances[instance].asset);
  const amount = (v7, instance, places) => ({ amount: `${fmt7(BigInt(v7), places)} ${asset(instance)}` });
  /** "31 December", in the visitor's language and their own time; in Chinese with the spaces the rest of the page has. */
  const day = (iso, t, month = 'long') => new Intl.DateTimeFormat(t.locale, { month, day: 'numeric' }).format(new Date(iso)).replace(/(\d+)月(\d+)日/, '$1 月 $2 日');
  const until = (key, vars = {}, iso = s.rec.until) => (t) => ({ key, vars: { ...vars, day: day(iso, t) } });
  const word = (name) => el('button', { type: 'button', class: 'word', popovertarget: `tip-${name}` }, p$('span', {}, { key: `word.${name}` }));
  const ghost = (key, fn, attrs = {}) => {
    const b = el('button', { type: 'button', class: 'btn btn-ghost', ...attrs }, p$('span', { class: 'btn-label' }, { key }));
    b.addEventListener('click', fn);
    return b;
  };
  /** "Copy", whose word says "Copied" for a moment (chrome.mjs reads the word to put back from data-i18n). */
  const copier = (key, text, { label = null, then = null } = {}) => {
    const b = ghost(key, async () => {
      const done = await copyText(text(), b);
      then?.(done);
    }, label ? { 'aria-label': i18n.t(label), 'data-i18n-attr': `aria-label=${label}` } : {});
    const text$ = b.querySelector('.btn-label');
    text$.removeAttribute('data-l10n');
    text$.dataset.i18n = key;
    return b;
  };

  const addressField = (none) => el('div', { class: 'addr-field' },
    el('div', { class: 'addr-top' }, p$('span', { class: 'l', id: 'sign-address' }, { key: 'recipient.pubkeyLabel' }), none ? p$('span', { class: 'badge no' }, { key: 'account.none' }) : null),
    el('span', { class: 'addr' }, el('span', { class: 'comb' }, el('code', { translate: 'no', 'aria-labelledby': 'sign-address', title: pub() }, pub()))));
  const keyCopier = () => copier('sign.copyKey', secret, { then: (done) => (s[done ? 'copied' : 'bare'] = true, draw()) });
  const keyShown = () => (s.bare
    ? el('div', { class: 'field' }, p$('span', { class: 'l', id: 'sign-key' }, { key: 'sign.keyLabel' }), el('code', { class: 'code-field', translate: 'no', 'aria-labelledby': 'sign-key' }, secret()))
    : null);

  function drawAddress() {
    const came = s.rec.state === 'arrived';
    if (s.apart) return part(ui.address, [pub(), 'apart', s.bare], () => [
      p$('p', { class: 'step-intro' }, { key: 'sign.unreachable' }),
      addressField(false),
      el('p', { class: 'acts' }, copier('recipient.copy', pub, { label: 'a11y.copyAddress' }), keyCopier(), linkTo(explorer('account', pub()), { key: 'result.viewAccount' }, { class: 'btn btn-ghost' })),
      keyShown(),
      p$('p', { class: 'hint' }, { key: 'sign.kept' }),
    ]);
    const there = came || (signed() && s.rec.reason === 'AlreadySetUp');
    part(ui.address, [pub(), s.keeps, came, there, s.bare], () => [
      p$('p', { class: 'step-intro' }, { key: came ? 'sign.step1.done' : there ? 'sign.step1.there' : 'sign.step1' }),
      addressField(!there),
      el('p', { class: 'acts' },
        copier('recipient.copy', pub, { label: 'a11y.copyAddress' }),
        keyCopier(),
        ghost('sign.forgetKey', askForget)),
      keyShown(),
      p$('p', { class: s.keeps ? 'hint' : 'warning' }, { key: s.keeps ? 'sign.kept' : 'sign.notKept' }),
    ]);
  }

  /** What is signed, with the amounts as the slip has them: the sentence, the sum, and who, how often, until when. */
  function quoteParts({ view, instance, relayer, contract, ledger, day: iso }) {
    const r = rowsFor(view, asset(instance));
    const vars = { min: { amount: r.arrival }, fee: { amount: r.fee }, xlm: { amount: r.xlm }, relayer: code(relayer) };
    const fact = (key, desc) => [p$('dt', {}, { key }), p$('dd', {}, desc)];
    return [
      p$('p', { class: 'sign-statement' }, { key: r.xlm ? 'sign.statement' : 'sign.statement.noXlm', vars }),
      receiptSum(r, { arrives: 'sign.arrives', keep: r.xlm ? { key: 'sign.keep', vars: { xlm: r.xlm } } : 'sign.keepOnly' }),
      el('dl', { class: 'facts sign-facts' },
        fact('sign.who', { key: 'sign.who.value', vars: { relayer: code(relayer) } }),
        fact('sign.often', { key: 'sign.often.value' }),
        fact('sign.until', (t) => ({ key: 'sign.until.value', vars: { day: day(iso, t), ledger } })),
        fact('review.contract', { node: linkTo(explorer('contract', contract), { raw: short(contract, 4) }, { class: 'id' }) })),
    ];
  }

  /** The last day on which the relayer could use another signature of this address than the one on the page; null for none. */
  function otherUntil() {
    const now = Date.now();
    const { rec } = s;
    return earlierUntil(signed() || !isLive(rec, now) ? rec : { earlier: putAside(rec) }, now);
  }
  function drawSignature() {
    const p = phase();
    const kind = offerKind(s.config?.signFirst);
    const own = !!s.config?.signFirst?.circle?.available;
    const wait = checking();
    const troubled = s.error?.at === 2;
    const other = p === 'quoted' || p === 'arrived' || signed() ? otherUntil() : null;
    const also = other ? p$('p', { class: 'hint' }, until('sign.earlier', {}, other)) : null;
    part(ui.sign.quote, [p, kind, own, wait, troubled, s.quote?.terms.validUntilLedger, s.rec.id, s.rec.reason, other], () => {
      if (signed()) {
        const { offer, quote, instance, reason, late } = s.rec;
        const over = p === 'arrived' ? (late ? 'sign.signed.usedLate' : 'sign.signed.used') : reason === 'Expired' ? 'sign.signed.over' : reason === 'AlreadySetUp' ? 'sign.signed.there' : null;
        const good = p === 'signed' ? 'sign.signed.here' : 'sign.signed'; // the relayer gets it with the press in step 3
        return [
          p$('p', { class: 'step-intro' }, over ? { key: over, vars: { asset: asset(instance) } } : until(good, { relayer: code(offer.relayer) })),
          also,
          el('details', { class: 'more' }, p$('summary', {}, { key: 'sign.signedMore' }),
            el('div', { class: 'sign-quote' }, quoteParts({ view: quote, instance, relayer: offer.relayer, contract: offer.contract, ledger: offer.validUntilLedger, day: s.rec.until }), p$('p', { class: 'hint' }, { key: 'sign.final' }))),
        ];
      }
      if (p === 'quoting') return [p$('p', { class: 'step-intro sign-working', tabindex: '-1' }, { key: 'sign.quote.working' })];
      if (p === 'quoted') {
        const { terms, view, instance, priceChecked } = s.quote;
        return [
          instance === 'rehearsal' ? disclosure() : null,
          p$('h4', { id: 'sign-what', class: 'sub-title', tabindex: '-1' }, { key: 'sign.what' }),
          el('div', { class: 'sign-quote' }, quoteParts({ view, instance, relayer: terms.relayer, contract: terms.contract, ledger: terms.validUntilLedger, day: ledgerTime(terms.validUntilLedger, terms.latestLedger, Date.now()) })),
          priceChecked ? null : p$('p', { class: 'warning' }, { key: 'checks.priceWarn' }),
          p$('p', { class: 'strong' }, { key: 'sign.final' }),
          also,
          el('div', { class: 'step-actions' }, btn({ key: 'sign.button' }, sign), btn({ key: 'sign.later' }, dropQuote, false)),
        ];
      }
      if (troubled) return null; // the panel says why there is no quote, and has the button
      const demo = kind === 'circle' && !(s.rec.burnTx && !s.rec.offer); // the demo sends the USDC: how much, before there is a quote
      const intro = p$('p', { class: 'step-intro' }, [
        { key: 'sign.quote.text', vars: { relayer: { node: word('relayer') } } },
        demo ? { key: 'sign.quote.oneClick', vars: { min: amount(ONE_CLICK_MIN_ARRIVAL7, 'circle', 0) } } : null,
      ]);
      if (!kind && !wait) return [intro, p$('p', { class: 'strong' }, { key: 'sign.off' })];
      const main = btn({ key: kind === 'own' && !wait ? 'practice.yourself' : 'sign.quote.button' }, () => askQuote(s.rec.burnTx && !s.rec.offer ? 'waiting' : kind));
      main.disabled = wait;
      const hint = p$('p', { class: 'hint' }, { key: wait ? 'practice.checking' : 'sign.quote.hint' });
      if (kind !== 'rehearsal' || wait) return [intro, el('div', { class: 'step-actions' }, main, hint)];
      return [
        intro,
        p$('p', { class: 'strong' }, { key: 'sign.noTestUsdc' }),
        disclosure(),
        el('div', { class: 'step-actions' }, main, hint),
        own ? el('p', {}, ghost('practice.yourself', () => askQuote('own'))) : null,
      ];
    });
    part(ui.sign.trouble, [troubled, s.error?.n], () => (troubled ? [troublePanel(2)] : null));
  }
  const disclosure = () => p$('p', { class: 'disclosure' }, { key: 'step2.disclosure' });

  /** Reasons that lie in the hash the visitor gave: the panel asks for another one. */
  const OTHER_HASH = ['AnotherTransfer', 'ArrivalBelowMinimum', 'BadHash', 'NonceAlreadyUsed', 'BurnUnknown'];
  /** Whether the transfer named in the record can still be delivered with a new signature. */
  const waitingTransfer = (rec = s.rec) => !!rec.burnTx && !['BurnFailed', ...OTHER_HASH].includes(rec.reason);
  /** The kind of quote that fits what the record is for. Whether the demo can send now is for the quote to say. */
  const sameKind = () => (s.rec.instance === 'rehearsal' ? 'rehearsal' : waitingTransfer() ? 'waiting' : s.rec.byHand ? 'own' : 'circle');

  /** The panel for what went wrong in a step: what happened, and the one or two things that help. */
  function troublePanel(at) {
    const { rec } = s;
    const e = at === 2 ? s.error.e : s.error?.e ?? { code: rec.reason ?? 'Internal', message: rec.detail ?? '' };
    const instance = at === 2 ? (s.error.which === 'rehearsal' ? 'rehearsal' : 'circle') : rec.instance;
    const v = errorView(e, { ...errCtx(), config: s.config, instance, offer: s.error?.elsewhere || at === 3 ? 'send' : 'quote' });
    const acts = [];
    const quoteAgain = (primary) => btn({ key: 'sign.quote.new' }, () => askQuote(at === 2 ? s.error?.which ?? offerKind(s.config?.signFirst) ?? 'circle' : sameKind()), primary);
    if (v.action === 'newKey') acts.push(btn({ key: 'recipient.newKey' }, askForget), linkTo(explorer('account', pub()), { key: 'result.viewAccount' }, { class: 'btn btn-secondary' }));
    else if (at === 2) {
      acts.push(s.error.elsewhere ? quoteAgain(true) : btn({ key: 'action.tryAgain' }, () => askQuote(s.error.which)));
      if (instance === 'circle' && s.error.which === 'circle' && s.config?.signFirst?.rehearsal?.available && ['PracticeOff', 'PracticeEmpty', 'Busy', 'RateLimited', 'RelayerLow'].includes(e.code)) {
        acts.push(btn({ key: 'rehearsal.instead' }, () => askQuote('rehearsal'), false));
      }
      if (s.error.which === 'circle' && s.config?.signFirst?.circle?.available && (/^Practice/.test(e.code) || /^practice/.test(e.bucket))) {
        acts.push(btn({ key: 'practice.yourself' }, () => askQuote('own'), false)); // only the demo's own wallet is out of reach
      }
    } else if (v.action === 'newQuote') acts.push(quoteAgain(true), rec.again ? btn({ key: 'action.tryAgain' }, retry, false) : null);
    else if (v.action === 'otherHash') acts.push(btn({ key: 'sign.yourself.other' }, otherHash), rec.reason === 'BurnUnknown' ? btn({ key: 'action.tryAgain' }, retry, false) : null);
    else acts.push(btn({ key: 'action.tryAgain' }, retry), e.code === 'SignatureUsed' ? quoteAgain(false) : null);
    const box = el('div', { class: 'alert-panel' });
    fillAlert(box, v, acts);
    return box;
  }
  /** The same offer again. One the relayer is still at work on is only asked about, unless its last answer could not be read. */
  function retry() {
    if (!isOpenOffer(s.rec.state)) return send();
    const give = s.error?.e.unread === true;
    if (give) keep({ ...s.rec, state: 'asking' });
    s.error = null;
    follow(give, 'press');
    draw();
    focusOn('#sign-lines');
  }
  function otherHash() {
    ui.send.own.querySelector('details').open = true;
    focusOn('#sign-hash', true);
    $('sign-hash').select();
  }

  function drawDeposit() {
    const { rec } = s;
    const p = phase();
    const circle = rec.instance === 'circle';
    const demo = !!s.config?.signFirst?.circle?.oneClick;
    const mine = !!rec.byHand && !rec.burnTx; // signed to send it oneself: that comes first, and the demo's button second
    const failed = signed() && p === 'failed';
    const wait = !demo && !rec.byHand && checking();

    part(ui.send.ask, [p === 'signed', signed(), rec.instance, rec.burnTx, demo, mine, wait, rec.id], () => {
      if (!signed()) return [p$('p', { class: 'step-intro' }, { key: 'sign.first' })];
      if (p !== 'signed') return circle ? null : [disclosure()];
      if (!circle) {
        const vars = { amount: amount(rec.offer.minArrival7, 'rehearsal', 0) };
        return [disclosure(), p$('p', { class: 'step-intro' }, { key: 'sign.send.rehearsal', vars }), el('div', { class: 'step-actions' }, btn({ key: 'sign.send.rehearsalButton', vars }, () => send()))];
      }
      if (rec.burnTx) return [p$('p', { class: 'step-intro' }, { key: 'sign.send.again' }), el('div', { class: 'step-actions' }, btn({ key: 'sign.send.againButton' }, () => send()))];
      if (!demo && !wait) return null;
      const go = btn({ key: 'practice.send' }, () => send(), !mine);
      go.disabled = wait;
      const { perHour: hour, perDay } = s.config?.practice ?? {};
      const limit = hour && perDay ? { key: 'practice.perHourDay', vars: { hour, day: perDay } } : hour ? { plural: 'practice.perHour', count: hour } : null;
      return [p$('p', { class: 'step-intro' }, [{ key: 'practice.text' }, { key: 'sign.send.then' }]), el('div', { class: 'step-actions' }, go, p$('p', { class: 'hint' }, wait ? { key: 'practice.checking' } : [{ key: 'practice.time' }, limit]))];
    });

    const lines = signed() ? offerLines(rec, !s.lost && !s.paused) : null;
    part(ui.send.lines, [lines, rec.burnTx, rec.own, rec.landingTx, rec.id], () => {
      if (!lines) return null;
      const label = circle ? [rec.own ? 'sign.line.own' : 'practice.line1', 'practice.line2', 'sign.line.delivered'] : ['sign.line.made', 'sign.line.delivered'];
      const last = rec.landingTx ? linkTo(explorer('tx', rec.landingTx), { key: 'result.viewTx' }, { class: 'practice-link' }) : null;
      const links = circle ? [rec.burnTx ? linkTo(burnUrl(rec.burnTx), { key: 'practice.viewBurn' }, { class: 'practice-link' }) : null, null, last] : [null, last];
      return [el('ol', { id: 'sign-lines', class: 'practice-steps', tabindex: '-1', 'aria-labelledby': 'sign-3-title' }, lines.map((state, i) => el('li', { class: 'phase', 'data-state': state },
        el('span', { class: 'x', 'aria-hidden': 'true' }),
        el('span', { class: 'practice-line' }, p$('span', { class: 'phase-name' }, { key: label[i] }), ' ', p$('span', { class: 'phase-state vh' }, { key: `phase.state.${state}` }), links[i])))) ];
    });

    const trouble = signed() && (failed || s.error?.at === 3);
    const waits = signed() && (p === 'asking' || isOpenOffer(p));
    const says = waits ? (s.paused ? 'paused' : closing({ keeps: s.keeps, state: s.giving ? 'asking' : p, heard: s.heard, lost: s.lost, unseen: s.unseen, error: trouble })) : null;
    if (says !== s.said) tell({ asking: { key: 'sign.handing' }, looking: { key: 'sign.looking' }, unseen: { key: 'sign.unseen' }, close: { key: 'sign.close' }, stay: { key: 'sign.stay' }, lost: { key: 'sign.lost' } }[says] ?? null); // never older than what is on the page
    s.said = says;
    part(ui.send.say, [says, p === 'delivering' || !circle, rec.own, s.lost, rec.id], () => {
      if (!says) return null;
      const say = (title, ...text) => [el('div', { class: 'sign-close' }, title ? p$('h4', { class: 'mid' }, { key: title }) : null, text)];
      const line = { asking: 'sign.handing', looking: 'sign.looking', unseen: 'sign.unseen' }[says];
      if (line) return [p$('p', { class: 'strong' }, { key: line })];
      if (says === 'paused') return say(null, p$('p', { class: 'strong' }, until('sign.paused')), el('div', { class: 'step-actions' }, btn({ key: 'practice.checkAgain' }, () => (follow(false), draw(), focusOn('#sign-lines')))));
      if (says === 'lost') return say('sign.lost', p$('p', {}, { key: 'sign.lost.text' }));
      if (says === 'stay') return say('sign.stay', s.lost ? p$('p', {}, { key: 'sign.lost.stay' }) : null, p$('p', {}, { key: 'sign.notKept' }));
      return say('sign.close',
        p$('p', {}, { key: p === 'delivering' || !circle ? 'sign.close.rehearsal' : 'sign.close.text' }),
        circle && rec.own && p !== 'delivering' ? p$('p', {}, { key: 'sign.close.own' }) : null,
        p$('p', { class: 'hint' }, { key: 'sign.close.restart' }),
        p$('p', { class: 'hint' }, { key: 'sign.close.private' }));
    });

    part(ui.send.trouble, [trouble, rec.reason, rec.detail, rec.id, s.error?.n], () => (trouble ? [troublePanel(3)] : null));

    drawYourself(circle && signed() && (p === 'signed' || (failed && !waitingTransfer() && !ASK_ANEW.has(rec.reason)) || (p === 'attesting' && rec.own)), (demo && !mine) || wait);
    const more = ui.send.own.querySelector('summary');
    if (more) {
      paint(more, { key: rec.own && p !== 'signed' ? 'sign.yourself.other' : 'sign.yourself' });
      more.hidden = failed && OTHER_HASH.includes(rec.reason); // the panel's button says the same and opens it
    }
  }

  /**
   * "Send it yourself": the values of the burn, as in the Circle tab, and the field for its transaction. Made once per offer,
   * so that what is typed stays; open and with the black button where the demo cannot send (`demo` false).
   */
  function drawYourself(on, demo) {
    const { rec } = s;
    if (on) {
      part(ui.send.own, [rec.id], () => {
        const table = document.querySelector('.burn-table').cloneNode(true);
        for (const n of table.querySelectorAll('[id]')) n.removeAttribute('id');
        const hook = hookHexFor(pub(), PINNED);
        const field = el('input', { id: 'sign-hash', type: 'text', spellcheck: 'false', autocomplete: 'off', placeholder: '0x…', 'aria-describedby': 'sign-hash-hint' });
        const hint = p$('p', { id: 'sign-hash-hint', class: 'hint' }, { key: 'sign.yourself.hint' });
        const bad = (yes) => {
          field.setAttribute('aria-invalid', String(yes));
          paint(hint, { key: yes ? 'circle.hashInvalid' : 'sign.yourself.hint' });
          hint.classList.toggle('bad', yes);
        };
        const go = () => {
          const hash = field.value.trim();
          if (isTxHash(hash)) return send(hash);
          bad(true);
          field.focus();
        };
        field.addEventListener('input', () => field.getAttribute('aria-invalid') === 'true' && bad(false));
        field.addEventListener('keydown', (e) => e.key === 'Enter' && go());
        const fold = el('details', { class: 'fold' },
          p$('summary', {}, { key: 'sign.yourself' }),
          el('div', { class: 'manual-body' },
            p$('p', {}, { key: 'sign.yourself.text', vars: { min: amount(rec.offer.minArrival7, 'circle', 0), fn: { code: 'depositForBurnWithHook' }, contract: { code: 'TokenMessengerV2' } } }),
            table,
            p$('p', { class: 'warning' }, { key: 'circle.warning', vars: { hook: { node: word('hook') } } }),
            el('div', { class: 'field' },
              p$('span', { class: 'l', id: 'sign-hook' }, { key: 'circle.hookLabel' }),
              el('div', { class: 'keyrow' }, el('code', { class: 'code-field', translate: 'no', 'aria-labelledby': 'sign-hook' }, hook), copier('circle.copyHook', () => hook, { label: 'a11y.copyHook' }))),
            el('div', { class: 'field' },
              p$('label', { for: 'sign-hash', class: 'l' }, { key: 'circle.hashLabel' }),
              el('div', { class: 'hash-row' }, field, btn({ key: 'sign.yourself.deliver' }, go, false)),
              hint)));
        return [fold];
      });
      const fold = ui.send.own.querySelector('details');
      const main = !demo && rec.state === 'signed'; // the one next step
      if (main && !fold.dataset.offered) {
        fold.dataset.offered = 'yes';
        fold.open = true;
      }
      const go = fold.querySelector('.hash-row .btn');
      go.classList.toggle('btn-primary', main);
      go.classList.toggle('btn-secondary', !main);
    }
    ui.send.own.hidden = !on;
  }

  function drawSlip() {
    const { rec } = s;
    const there = signed() && rec.state === 'arrived';
    const instance = there || signed() ? rec.instance : s.quote?.instance ?? 'circle';
    part(ui.slip, [there, instance, there && rec.landingTx, there && !!s.fx?.steps], () => {
      if (!there) {
        const blank = $('result-empty').cloneNode(true);
        for (const n of blank.querySelectorAll('.mode-only')) {
          if (n.dataset.only !== instance) n.remove();
          else {
            n.classList.remove('mode-only');
            n.hidden = false;
          }
        }
        paint(blank.querySelector('#chip-account'), { key: 'did.account' });
        for (const n of [blank, ...blank.querySelectorAll('[id]')]) n.removeAttribute('id');
        blank.hidden = false;
        return [blank];
      }
      const minted7 = rec.minted7 ?? rec.quote.arrival7;
      const terms = { ...rec.quote, arrival7: minted7, net7: String(BigInt(minted7) - BigInt(rec.quote.fee7)) };
      const L = { hash: rec.landingTx, ledger: rec.ledger, explorer: explorer('tx', rec.landingTx), instance };
      const box = el('div', { id: 'sign-result', class: 'result', tabindex: '-1' },
        filledSlip(L, { recipient: pub(), steps: s.fx?.steps ?? null, terms }).filter(Boolean),
        el('div', { class: 'result-next btn-row' }, btn({ key: 'result.startOver' }, askForget), linkTo('#evidence', { key: 'result.seeCircle' }, { class: 'btn btn-ghost' })));
      seenWhenRead(box);
      return [box];
    });
  }
  /** The receipt counts as seen once it has been on the screen: the next visit then says nothing of it. */
  function seenWhenRead(box) {
    if (s.rec.seen) return;
    const eye = new IntersectionObserver((all) => {
      if (!all.some((x) => x.isIntersecting)) return;
      eye.disconnect();
      if (s.rec.state !== 'arrived' || s.rec.seen) return;
      keep({ ...s.rec, seen: true });
      if (s.banner) s.banner.box.hidden = true;
    });
    eye.observe(box);
  }

  function drawLog() {
    const { log, burnTx, landingTx, ledger, instance } = s.rec;
    part(ui.log, [log, burnTx, landingTx, instance, pub()], () => log.map(([key, at]) => {
      const { li, title, detail } = logLine(key === 'failed' ? 'fail' : 'ok', at ? new Date(at) : null);
      if (at && new Date(at).toDateString() !== new Date().toDateString()) li.querySelector('time').prepend(p$('span', { class: 'day' }, (t) => ({ raw: day(at, t, 'short') })), ' ');
      paint(title, { key: { address: 'sign.log.address', signed: 'sign.log.signed', signedLate: 'sign.log.signedLate', burned: 'tl.burned', attested: 'tl.attested', arrived: 'sign.log.arrived', failed: 'sign.log.failed' }[key] });
      const more = {
        address: () => code(pub()),
        burned: () => ({ node: linkTo(burnUrl(burnTx), { key: 'practice.viewBurn' }) }),
        arrived: () => [{ key: 'tl.submit.done', vars: { ledger } }, landingTx ? { node: linkTo(explorer('tx', landingTx), { raw: shortTx(landingTx) }, { class: 'id tl-tx' }) } : null],
      }[key]?.();
      paint(detail, more ?? null);
      return li;
    }));
    ui.logCol.toggleAttribute('data-quiet', log.length < 2);
    panel.toggleAttribute('data-landed', s.rec.state === 'arrived');
  }

  function drawBanner() {
    if (!s.banner) return;
    const { box, go } = s.banner;
    const { state } = s.rec;
    const [text, act] = state === 'arrived' ? ['arrived', 'receipt'] : state === 'failed' ? [isUnclear(s.rec) ? 'unclear' : 'failed', 'help'] : ['waiting', 'see'];
    if (!signed() || state === 'signed') {
      box.hidden = true;
      return;
    }
    part(box, [text], () => {
      const link = p$('a', { href: '#sign-panel' }, { key: `sign.banner.${act}` });
      link.addEventListener('click', async (e) => {
        e.preventDefault();
        box.hidden = true;
        s.banner = null;
        await go();
        focusOn(s.rec.state === 'arrived' ? '#sign-result' : '.step-card[aria-current] .step-title', true, 'start');
      });
      return [p$('span', {}, { key: `sign.banner.${text}`, vars: { link: { node: link } } })];
    });
  }

  function draw() {
    if (!s.rec) return;
    drawBanner();
    window[!s.keeps && !s.copied && s.rec.offer && s.rec.state !== 'failed' ? 'addEventListener' : 'removeEventListener']('beforeunload', askBeforeLeaving);
    if (!ui) return;
    for (const i of [2, 3, 4]) ui.cards[i].box.hidden = s.apart;
    ui.logCol.hidden = s.apart;
    drawAddress(); // first, and on its own: whatever goes wrong below, the key stays within reach
    if (s.apart) return;
    const p = phase();
    const states = offerSteps(p, s.error?.at === 2 || (signed() && (p === 'failed' || s.error?.at === 3)));
    if (p === 'start' && !offerKind(s.config?.signFirst) && !checking()) states[2] = 'attention';
    const active = offerStep(states);
    for (const [i, { box, badge }] of Object.entries(ui.cards)) {
      const state = states[i];
      box.dataset.state = state;
      if (Number(i) === active) box.setAttribute('aria-current', 'step');
      else box.removeAttribute('aria-current');
      if (badge.dataset.state !== state) {
        badge.dataset.state = state;
        paint(badge, { key: `step.state.${state}` });
      }
    }
    drawSignature();
    drawDeposit();
    drawSlip();
    drawLog();
  }

  // ---------------------------------------------------------------- forgetting the key

  function forgetDialog() {
    const text = el('p');
    const box = el('dialog', { class: 'dialog', 'aria-labelledby': 'sign-forget-title' }, p$('h2', { id: 'sign-forget-title', class: 'dialog-title' }, { key: 'sign.forget.title' }), text);
    const stay = btn({ key: 'newkey.keep' }, () => box.close());
    stay.autofocus = true;
    const go = btn({ key: 'sign.forget.go' }, () => {
      box.close();
      forget();
    }, false);
    box.append(el('div', { class: 'dialog-stub' }, el('div', { class: 'dialog-actions' }, stay, go)));
    return { box, text };
  }
  /** Asks first when something has come, or can still come, to the address; a key that has signed nothing is replaced at once. */
  function askForget() {
    if (s.busy) return;
    catchUp();
    const { rec } = s;
    if (!rec.offer && !rec.earlier?.length) return forget();
    const now = Date.now();
    const there = rec.state === 'arrived' || rec.reason === 'AlreadySetUp';
    const last = there ? null : earlierUntil(isLive(rec, now) ? { earlier: putAside(rec) } : rec, now);
    paint(ui.forget.text, last ? until('sign.forget.signed', {}, last) : { key: 'sign.forget.arrived' });
    ui.forget.box.showModal();
  }
  function forget() {
    run++;
    if (store.read()?.secret === secret()) store.forget();
    newAddress();
    draw();
    tell({ key: 'sign.log.address' });
    focusOn('#sign-1-title', true, 'start');
    keepLooking();
  }

  return {
    /** The tab was chosen: the address of this browser, or a new one, and where its deposit is. */
    async open() {
      const first = !s.rec;
      s.config ??= kit.config();
      s.apart = !kit.on();
      load();
      build();
      if (s.apart) return draw();
      if (first) goOn();
      draw();
      if (phase() === 'start' || phase() === 'signed') {
        await look();
        draw();
      }
      keepLooking();
    },
    /** The page opened and this browser keeps an offer: asks about it. Whether there is something new to see. */
    async resume(box, go) {
      if (s.apart) Object.assign(s, { apart: false, rec: null }); // the relayer answers now: read again, with all there is to it
      s.config = kit.config();
      load();
      if (!s.rec.offer) return false;
      const news = !(s.rec.state === 'arrived' && s.rec.seen);
      if (news) s.banner = { box, go };
      goOn();
      draw();
      return news;
    },
  };
}
