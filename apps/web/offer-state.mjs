// The "Sign first" tab without its DOM (sign-first.mjs draws it): what this browser keeps of an offer, where the four steps
// stand, when the relayer is asked next, and what may be said about closing the tab. Node tests it (web-sign-first.test.mjs).
//
// What is kept, in localStorage and under one name, is one record: the key of the address, and once it has signed, the offer
// with what is known of its delivery. The key goes in before anything is asked for, so that a deposit never goes to an
// address nobody has the key of. The offer's text is no secret (packages/sdk/src/offer.mjs); the key is.

export const OFFER_STORE = 'grubstake.signfirst';

/** What the relayer says of an offer (GET /api/offer/:id), and before it was asked: 'signed'. */
const OPEN = ['sending', 'attesting', 'delivering'];
export const isOpenOffer = (state) => OPEN.includes(state);

const isObject = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const isDay = (x) => typeof x === 'string' && Number.isFinite(Date.parse(x));
const isAmount = (x) => typeof x === 'string' && /^\d{1,19}$/.test(x);
const or = (x, is) => x === null || x === undefined || is(x);
/** A reason as the relayer gives one: a name, or a contract's number where there is no name for it (Contract#14). Drawn as text only. */
export const isReason = (x) => typeof x === 'string' && /^[A-Za-z0-9#]{1,40}$/.test(x);
/** What the relayer says of a delivery, and the record keeps of it: every field is absent or what the page can draw. */
const wellSaid = ({ burnTx, landingTx, ledger, minted7, reason, detail, again }) =>
  or(burnTx, (x) => /^0x[0-9a-f]{64}$/.test(x)) && or(landingTx, (x) => /^[0-9a-f]{64}$/.test(x)) && or(ledger, Number.isSafeInteger) && or(minted7, isAmount)
  && or(reason, isReason) && or(detail, (x) => typeof x === 'string') && or(again, (x) => typeof x === 'boolean');

/** Whether an answer is one about this offer, in a form the page can draw. Anything else is no answer. */
export const isAnswer = (answer, record) => isObject(answer) && answer.id === record.id && [...OPEN, 'arrived', 'failed'].includes(answer.state) && wellSaid(answer);

function isWhole({ offer, id, instance, state, quote, until, log, ...rest }) {
  return isObject(offer) && ['entryXdr', 'contract', 'relayer', 'recipient'].every((k) => typeof offer[k] === 'string') && isAmount(offer.minArrival7) && Number.isSafeInteger(offer.validUntilLedger)
    && /^[0-9a-f]{64}$/.test(id) && ['circle', 'rehearsal'].includes(instance) && ['signed', 'asking', ...OPEN, 'arrived', 'failed'].includes(state)
    && isObject(quote) && ['arrival7', 'fee7', 'net7', 'xlmAdvance'].every((k) => isAmount(quote[k])) && isObject(quote.breakdown)
    && isDay(until) && Array.isArray(log) && log.every(isLine) && wellSaid(rest);
}
const isLine = (line) => Array.isArray(line) && typeof line[0] === 'string' && or(line[1], isDay);

/**
 * A record from the store: its key, and an offer only together with all that goes with it. null for anything else.
 * `earlier`: the other signatures this key has given, as far as they are known (putAside): something can still come to it.
 */
export function readRecord(text) {
  let r;
  try {
    r = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(r) || r.v !== 1 || !/^S[A-Z2-7]{55}$/.test(r.secret)) return null;
  const earlier = (Array.isArray(r.earlier) ? r.earlier : []).filter((x) => isObject(x) && or(x.until, isDay));
  if (isWhole(r)) return { ...r, earlier };
  const burn = !r.offer && wellSaid(r) && r.burnTx ? { burnTx: r.burnTx, own: r.own === true } : {}; // a transfer that waits for a new signature
  return { v: 1, secret: r.secret, made: isDay(r.made) ? r.made : null, log: Array.isArray(r.log) ? r.log.slice(0, 1).filter(isLine) : [], earlier: r.offer ? putAside({ ...r, earlier, until: isDay(r.until) ? r.until : null }) : earlier, ...burn };
}

/**
 * Whether the signature in the record can still be used by the relayer, as far as the page knows: until the public record shows
 * its delivery ('arrived') or that its time is over (onPublicRecord). That it was used (SignatureUsed) is the relayer's word.
 */
export const isLive = ({ offer, state, reason, until }, now) => !!offer && state !== 'arrived' && reason !== 'Expired' && Date.parse(until) > now;
/** The `earlier` of a record whose offer gives way to another one, or to none: a signature cannot be taken back. */
export const putAside = ({ earlier = [], id = null, offer, until = null, burnTx = null }) => [...earlier, { id, fee7: offer?.fee7 ?? null, until, burnTx }].slice(-10);
/** Until when an earlier signature is good, the last day of them; null for none. */
export const earlierUntil = ({ earlier = [] }, now) => earlier.map((x) => x.until).filter((x) => isDay(x) && Date.parse(x) > now).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;

/**
 * The browser's own store. `keeps` is whether it took what was written last, read back: a browser may refuse a store, or
 * hand out one that takes nothing. `storage`: () => localStorage (which may throw).
 */
export function offerStore(storage) {
  let keeps = null;
  const own = (f, otherwise) => {
    try {
      return f(storage());
    } catch {
      return otherwise;
    }
  };
  return {
    get keeps() {
      return keeps === true;
    },
    read: () => readRecord(own((s) => s.getItem(OFFER_STORE), null)),
    write(record) {
      const text = JSON.stringify(record);
      keeps = own((s) => {
        const there = s.getItem(OFFER_STORE);
        if (there !== null && !readRecord(there)) { // of a later version of this page, say: there may be a key in it
          let n = 1;
          while (![null, there].includes(s.getItem(`${OFFER_STORE}.${n}`))) n++;
          s.setItem(`${OFFER_STORE}.${n}`, there);
        }
        s.setItem(OFFER_STORE, text);
        return s.getItem(OFFER_STORE) === text;
      }, false);
      return keeps;
    },
    forget: () => own((s) => (s.removeItem(OFFER_STORE), s.getItem(OFFER_STORE) === null), false),
  };
}

/**
 * Which deposit the tab offers, from /api/config's signFirst: 'circle' when the demo can send test USDC itself, 'rehearsal'
 * when it cannot, 'own' when only a deposit of the visitor's own is left; null when no offer is taken now.
 */
export function offerKind(signFirst) {
  if (signFirst?.circle?.available && signFirst.circle.oneClick) return 'circle';
  if (signFirst?.rehearsal?.available) return 'rehearsal';
  return signFirst?.circle?.available ? 'own' : null;
}

/** The state of each of the four steps. `phase`: 'start' | 'quoting' | 'quoted' | 'signed' | 'asking' | an offer's state; `error`: something went wrong in it. */
export function offerSteps(phase, error = false) {
  if (['start', 'quoting', 'quoted'].includes(phase)) return { 1: 'done', 2: error ? 'attention' : phase === 'quoting' ? 'working' : 'current', 3: 'upcoming', 4: 'upcoming' };
  if (phase === 'arrived') return { 1: 'done', 2: 'done', 3: 'done', 4: 'done' };
  return { 1: 'done', 2: 'done', 3: error || phase === 'failed' ? 'attention' : phase === 'signed' ? 'current' : 'working', 4: 'upcoming' };
}
/** The step in play: 4 once it has arrived. */
export const offerStep = (states) => Number(Object.keys(states).find((i) => ['current', 'working', 'attention'].includes(states[i])) ?? 4);

/** Failures the relayer reports before the delivery itself, by the line they stop at; any other one is the delivery's. */
const STOPS_AT = Object.freeze({ BurnFailed: 0, NotAttested: 1, BurnUnknown: 1, AnotherTransfer: 1, MessageExpired: 1, BadDomain: 1 });
/** What only the relayer says (onPublicRecord), or cannot see itself (Unconfirmed: sent, and in no ledger it could read): whether it was delivered is not known here. */
const UNREAD = new Set(['SignatureUsed', 'SetUpUnseen', 'NotOver', 'ExpiredUnread', 'Unconfirmed']);
const ANYWHERE = new Set(['Upstream', 'Internal', 'Busy', 'RateLimited']); // the line they stopped at is the first one not seen done
/** Whether a failure leaves open if the deposit has arrived: also when the relayer turned the offer away before it looked at the address (after a restart, say). */
export const isUnclear = ({ reason, refused = false }) => UNREAD.has(reason) || (refused && (ANYWHERE.has(reason) || reason === 'RelayerLow'));
/**
 * The lines of the delivery, or null while there is nothing to tell of: the burn, Circle's signature, the delivery (of a
 * rehearsal: the test transfer, the delivery), each 'todo' | 'active' | 'done' | 'failed' | 'stopped'. `record`: its state,
 * reason, instance, burnTx, log, and `refused` (the relayer did not take the offer: nothing new was tried). `looking`: false
 * while nobody answers or the page has stopped asking: nothing is shown in motion then.
 */
export function offerLines({ state, reason = null, instance, burnTx = null, refused = false, log = [] }, looking = true) {
  if (state === 'signed') return null;
  const seen = (key) => log.some(([k]) => k === key);
  const burned = instance === 'rehearsal' || (!!burnTx && reason !== 'BurnFailed');
  const pick = (three) => (instance === 'rehearsal' ? [three[0], three[2]] : three);
  if (state === 'failed') {
    if (refused) return burnTx ? pick([burned ? 'done' : 'failed', seen('attested') ? 'done' : 'todo', 'todo']) : null;
    const at = !burned ? 0 : STOPS_AT[reason] ?? (ANYWHERE.has(reason) && instance === 'circle' && !seen('attested') ? 1 : 2);
    const end = ['NotAttested', 'BurnUnknown'].includes(reason) || UNREAD.has(reason) || ANYWHERE.has(reason) ? 'stopped' : 'failed';
    return pick([0, 1, 2].map((i) => (i < at ? 'done' : i === at ? end : 'todo')));
  }
  const at = state === 'asking' ? (seen('attested') ? 2 : burnTx ? 1 : 0) : { sending: 0, attesting: 1, delivering: 2, arrived: 3 }[state];
  return pick([0, 1, 2].map((i) => (i < at ? 'done' : i === at ? (looking ? 'active' : 'stopped') : 'todo')));
}

/**
 * What is said about closing the tab while a deposit is under way. 'close' only when all of it is true: this browser keeps
 * the key, and the relayer has answered this page (`heard`) that it is working on the offer. 'stay': the key is only in this
 * tab. 'asking': nobody has taken the offer yet. 'looking': the relayer had it at the last visit and has not answered this
 * one. 'lost': it does not answer now. 'unseen': it says that the deposit has arrived, and the public record does not show it
 * yet. null with an error on the page: that says what to do.
 */
export function closing({ keeps, state, heard = false, lost = false, unseen = false, error = false }) {
  if (!keeps) return 'stay';
  if (error) return null;
  if (lost) return 'lost';
  if (unseen) return 'unseen';
  if (!isOpenOffer(state)) return 'asking';
  return heard ? 'close' : 'looking';
}

/**
 * Seconds until the relayer is asked about an offer again: every 2 s for a minute, every 5 s for ten, then every 30 s, never
 * before a Retry-After. null after 45 minutes: the page stops looking (the relayer looks for 30).
 */
export function offerWait(elapsedSec, retryAfterSec = 0) {
  const t = Number(elapsedSec);
  if (!Number.isFinite(t) || t >= 2_700) return null;
  const own = t < 60 ? 2 : t < 600 ? 5 : 30;
  const asked = Math.ceil(Number(retryAfterSec));
  return Number.isFinite(asked) && asked > own ? Math.min(asked, 300) : own;
}

/**
 * What to do about an error of a look (GET) or, with `giving`, of handing the offer over (POST): 'give' it (again), because
 * this relayer has no memory of it; 'wait' for a relayer that is not there, is starting or says to wait; 'tell' the visitor.
 * A look that fails on the relayer's side says nothing of the deposit: the page goes on looking.
 */
export function offerNext(e, giving = true) {
  if (e?.code === 'UnknownOffer') return 'give';
  if (!giving && (e?.status >= 500 || e?.status === 429)) return 'wait';
  const gone = e?.code === 'Offline' || e?.code === 'RelayerUnavailable' || e?.code === 'Starting' || (e?.code === 'Busy' && e.limit === 'restarting');
  return gone || [502, 504].includes(e?.status) && !e.code || (e?.status === 429 && ['requests', 'inProgress', 'edge'].includes(e.limit)) ? 'wait' : 'tell';
}

/**
 * The request that hands an offer over: { path: 'send' | 'deliver', body }. After a restart it is the same one again, with the
 * burn it is for, so that nothing is burned twice; a burn that failed on its chain is not named again. `practiceOff`: the demo
 * has no wallet any more, so a burn it made is looked up like a visitor's own.
 */
export function handOver({ offer, instance, burnTx, byHand, reason }, practiceOff = false) {
  const known = burnTx && reason !== 'BurnFailed' ? burnTx : null;
  if (known && (byHand || practiceOff)) return { path: 'deliver', body: { offer, sourceDomain: 6, txHash: known } };
  return { path: 'send', body: { instance, offer, ...(known ? { burnTx: known } : {}) } };
}
/** Whether an answer would end the wait for a deposit: then it is looked up in the public record before it is believed. */
export const isToldOnly = ({ state, reason }) => state === 'arrived' || (state === 'failed' && ['Expired', 'SignatureUsed', 'AlreadySetUp', 'Unconfirmed'].includes(reason));
/**
 * Such an answer with what the public record has, or null for an arrival it does not show. `found`: the offer's delivery, null
 * for none, undefined when it could not be read. `latest`: the network's ledger, and `setUp`: whether the address has the
 * trustline; null for each that could not be read. What is not seen there stays the relayer's word, and asking again can help.
 */
export function onPublicRecord(answer, { found, latest = null, setUp = null }, validUntilLedger) {
  if (found) return { ...answer, state: 'arrived', arrivedAt: found.createdAt ?? null, landingTx: found.hash, ledger: found.ledger, minted7: String(found.minted7), reason: null, detail: null, again: false };
  if (answer.state === 'arrived') return null;
  let { reason } = answer;
  if (reason === 'Expired' && latest !== null && latest <= validUntilLedger) reason = 'NotOver';
  else if (reason === 'Expired' && (latest === null || found === undefined)) reason = 'ExpiredUnread';
  else if (reason === 'AlreadySetUp' && !setUp) reason = 'SetUpUnseen';
  return { ...answer, reason, again: !['Expired', 'AlreadySetUp'].includes(reason) };
}

/** Whether a kept offer goes on by itself when the page is opened again: it was handed over, or its transfer still waits for it. */
export const goesOn = ({ state, burnTx, reason, again, instance }) =>
  state === 'asking' || isOpenOffer(state) || (state === 'failed' && !!again && ((!!burnTx && reason !== 'BurnFailed') || instance === 'rehearsal'));

/**
 * The relayer's answer taken into the record: [the changed record, the log's new lines]. `at`: when, null when the page was
 * not there. A delivery that nobody watched has the time its ledger closed (`arrivedAt`, onPublicRecord's), and what came
 * before it has none; not where that would be before a line that is there, because the ledger's clock is not this one.
 */
export function takeAnswer(record, answer, at) {
  const { state, burnTx, landingTx, ledger, minted7, reason, detail, again } = answer;
  const next = { ...record, state, refused: false, burnTx: burnTx ?? record.burnTx ?? null, landingTx: landingTx ?? null, ledger: ledger ?? null, minted7: minted7 ?? null, reason: reason ?? null, detail: detail ?? null, again: again === true };
  const rank = { sending: 0, attesting: 1, delivering: 2, arrived: 3, failed: next.burnTx && reason !== 'BurnFailed' ? 1 : 0 };
  const been = new Set(record.log.map(([key]) => key));
  const lines = [];
  const came = state === 'arrived' && isDay(answer.arrivedAt) ? Date.parse(answer.arrivedAt) : NaN;
  const late = came >= Math.max(0, ...record.log.map(([, t]) => Date.parse(t) || 0)) && !(at && Date.parse(at) - came <= 60_000);
  const seen = late ? null : at;
  if (record.instance === 'circle' && !been.has('burned') && next.burnTx && !record.byHand && rank[state] >= 1) lines.push(['burned', seen]);
  if (record.instance === 'circle' && !been.has('attested') && rank[state] >= 2) lines.push(['attested', seen]);
  if (state === 'arrived' && !been.has('arrived')) lines.push(['arrived', late ? answer.arrivedAt : at]);
  if (state === 'failed' && record.state !== 'failed' && !UNREAD.has(reason)) lines.push(['failed', at]);
  next.log = [...record.log, ...lines].slice(-20);
  return [next, lines.map(([key]) => key)];
}

/** About when a ledger closes, as an ISO time: testnet's take 5 s and a little more, so never later than it is. */
export const ledgerTime = (ledger, latest, now) => new Date(now + Math.max(0, ledger - latest) * 5_000).toISOString();
