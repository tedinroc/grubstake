// What the guided steps and the landing's four phases show, as pure functions of the page's state
// (no DOM; tested in Node by scripts/test/ui-state.test.mjs).

/** Circle's testnet CCTP V2 values for a burn to Stellar (ux.md 2.6; checked against scripts/burn.sh). */
export const CIRCLE_BURN = Object.freeze({
  sourceDomain: 6, // Base Sepolia
  destinationDomain: 27, // Stellar
  usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  tokenMessenger: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA',
  standard: Object.freeze({ maxFee: 0, minFinalityThreshold: 2000 }),
  fast: Object.freeze({ minFinalityThreshold: 1000 }),
  iris: 'https://iris-api-sandbox.circle.com',
  explorer: 'https://sepolia.basescan.org',
});

/**
 * A typed rehearsal amount in the network's format: a phone's decimal keypad gives a comma in es and pt-BR, so
 * one decimal comma ("2,5") becomes a point ("2.5"). In a language that groups thousands with a comma, "1,000"
 * stays as typed (the SDK refuses it and the field says why) rather than becoming 1. Anything else is returned
 * trimmed, for the SDK to check.
 */
const DECIMAL_COMMA = new Set(['es', 'pt-BR']);
export function normalizeAmount(text, locale = 'en') {
  const v = String(text ?? '').trim();
  const m = /^(\d{1,10}),(\d{1,6})$/.exec(v);
  if (!m) return v;
  return DECIMAL_COMMA.has(locale) || m[2].length !== 3 ? `${m[1]}.${m[2]}` : v;
}

/**
 * A receipt limit as typed: { value } in the network's format ('' for an empty field), for the SDK to check. In es and
 * pt-BR a decimal comma ("4,5") becomes a point, and a number that could be a thousand or a decimal ("1.000") is
 * { ambiguous }: it is asked again, never guessed, because a limit a thousand times too low protects nobody.
 */
export function limitText(text, locale = 'en') {
  const v = String(text ?? '').trim();
  if (!DECIMAL_COMMA.has(locale)) return { value: v };
  if (/^[1-9]\d{0,2}(?:\.\d{3})+$/.test(v)) return { ambiguous: v };
  return { value: /^\d+,\d+$/.test(v) ? v.replace(',', '.') : v };
}

/**
 * The rehearsal amount to suggest after a refusal for a too small arrival (all values in 7-decimal units):
 * at least 1 TESTUSD and twice the least amount that lands, rounded up to a whole token, so a small move in
 * the XLM price or the network fee does not refuse it again; null above the relayer's maximum.
 * The fee at that amount (to say what the visitor keeps) follows the published formula: the same advance and
 * network fee, with the margin max(min, bps of the arrival).
 */
export function suggestRehearsal7(need7, breakdown = null, max7 = null) {
  const ONE = 10_000_000n;
  const need = BigInt(need7);
  let s = ((need * 2n + ONE - 1n) / ONE) * ONE;
  if (s < ONE) s = ONE;
  if (max7 !== null && s > BigInt(max7)) s = BigInt(max7);
  if (s < need) return null;
  let keep = null;
  if (breakdown?.margin7 !== undefined && breakdown?.marginBps !== undefined && breakdown?.minFee7 !== undefined && breakdown?.fee7 !== undefined) {
    const margin = (s * BigInt(breakdown.marginBps)) / 10_000n;
    const fee = BigInt(breakdown.fee7) - BigInt(breakdown.margin7) + (margin > BigInt(breakdown.minFee7) ? margin : BigInt(breakdown.minFee7));
    keep = s - fee;
  }
  return { amount7: s, keep7: keep };
}

/**
 * The rehearsal amount field once the page has worked out its default from current costs (`suggested`, e.g. "130";
 * page.mjs rehearsalDefaultAmount): the value to put in the field, or null to leave the field as it is. Only the default
 * the page put there itself (`shown`) is replaced, and only while the visitor has not typed in the field (`typed`) and
 * no rehearsal was asked with it yet (`asked`): an amount the visitor typed, or one the page put there at the visitor's
 * request ("Send … instead"), is never overwritten. Nor is the field changed while the visitor's cursor is in it
 * (`focused`): a key pressed next would land in the new value ("100" -> "130", then Backspace and "5" gives "135"). The
 * page applies it once the field loses focus, or when a rehearsal is asked with the untouched field.
 */
export function amountFieldDefault({ value, shown, typed = false, asked = false, focused = false, suggested }) {
  if (typed || asked || focused || typeof suggested !== 'string' || !suggested.trim()) return null;
  const v = String(value ?? '').trim();
  if (v !== String(shown ?? '').trim()) return null;
  return v === suggested.trim() ? null : suggested.trim();
}

/**
 * Whether the note under the rehearsal amount says why the page raised its default (`d`: page.mjs
 * rehearsalDefaultFromNetwork's answer): only for a default from current costs (basis 'cost') above the field's own
 * (`base7`, 100 TESTUSD), while the field shows exactly that default and the visitor has not typed. Not when the relayer's
 * maximum capped the default below what a landing needs (`need7` above `amount7`): "Set to 1000 because … needs about
 * 1500" would contradict itself, and the too-small refusal says the rest.
 */
export function raisedDefaultNote({ d, value, typed = false, base7 }) {
  if (typed || !d || d.basis !== 'cost' || typeof d.amount7 !== 'bigint' || typeof d.need7 !== 'bigint') return false;
  if (d.amount7 <= BigInt(base7) || d.need7 > d.amount7) return false;
  return String(value ?? '').trim() === d.amount;
}

const inCents = (c) => `${c / 100n}.${String(c % 100n).padStart(2, '0')}`;
/** Two decimals, rounded half up, from a 7-decimal amount: for lines whose exact amount is shown nearby. */
export const cents7 = (v7) => inCents((BigInt(v7) + 50_000n) / 100_000n);

/** Horizon's "2.5000000" -> 25000000n (7-decimal units). */
export function stroops(amount) {
  const [w, f = ''] = String(amount).split('.');
  return BigInt(w) * 10_000_000n + BigInt((f + '0000000').slice(0, 7));
}

/** A Base Sepolia transaction hash. */
export const isTxHash = (s) => /^0x[0-9a-fA-F]{64}$/.test(String(s ?? '').trim());

/** Circle's answer for a burn (Iris sandbox, domain 6), or null for anything that is not a hash. */
export function irisUrl(hash) {
  const h = String(hash ?? '').trim();
  return isTxHash(h) ? `${CIRCLE_BURN.iris}/v2/messages/${CIRCLE_BURN.sourceDomain}?transactionHash=${h}` : null;
}

/** The burn on Base Sepolia's explorer, or null for anything that is not a hash. */
export const burnUrl = (hash) => (isTxHash(hash) ? `${CIRCLE_BURN.explorer}/tx/${String(hash).trim()}` : null);

/**
 * Circle's whole answer (pasted JSON) -> { message, attestation } when it is complete, { pending } when
 * Circle has not attested yet, { invalid } when it is not Circle's answer.
 */
export function readIrisAnswer(text) {
  let j;
  try {
    j = JSON.parse(String(text ?? '').trim());
  } catch {
    return { invalid: true };
  }
  const m = Array.isArray(j?.messages) ? j.messages[0] : null;
  if (!m || typeof m !== 'object') return { invalid: true };
  const hexy = (v) => typeof v === 'string' && /^(0x)?[0-9a-fA-F]+$/.test(v);
  if (m.status !== 'complete' || !hexy(m.message) || !hexy(m.attestation)) return { pending: true };
  return { message: m.message, attestation: m.attestation };
}

/**
 * The four steps' states: 'current' | 'done' | 'upcoming' | 'attention' | 'working' | 'blocked'.
 * s: { accountKnown, checking, unavailable, notNeeded, hasMessage, landing, failed, landed, refused }
 * Step 1 without an answer about the account: being looked up (or the relayer waited for), or no relayer to ask; else the
 * lookup failed, and Refresh is the visitor's to press.
 */
export function stepStates(s) {
  if (s.landed) return { 1: 'done', 2: 'done', 3: 'done', 4: 'done' };
  const st = { 1: 'upcoming', 2: 'upcoming', 3: 'upcoming', 4: 'upcoming' };
  if (!s.accountKnown) {
    st[1] = s.unavailable ? 'attention' : s.checking ? 'working' : 'current';
    return st;
  }
  st[1] = 'done';
  if (s.notNeeded && !s.landing) {
    // this address already has the trustline: a landing is not needed, a new address starts over
    st[1] = 'attention';
    if (s.hasMessage) {
      st[2] = 'done';
      st[3] = 'blocked';
    }
    return st;
  }
  if (!s.hasMessage) {
    st[2] = s.failed ? 'attention' : 'current';
    return st;
  }
  st[2] = s.refused ? 'attention' : 'done';
  // too small: said in step 2, where a larger rehearsal is the fix, and step 3 waits for it; a failure is shown in step 3
  if (s.landing) st[3] = 'working';
  else if (!s.refused) st[3] = s.failed ? 'attention' : 'current';
  return st;
}

/** The step to bring forward: the first that is current, working or needs attention. */
export function activeStep(states) {
  for (const i of [1, 2, 3, 4]) if (['current', 'working', 'attention'].includes(states[i])) return i;
  return 4;
}

/** The phase (1-4) a timeline step belongs to, from the English title it was opened with; null if none. */
export function phaseOf(title) {
  switch (title) {
    case 'Landing':
    case 'Relayer quotes the terms':
    case 'Too small to land':
      return 1;
    case 'Recipient signs in this browser':
    case 'Stopped before signing':
      return 2;
    case 'One transaction submitted':
      return 3;
    default:
      return null;
  }
}

/** The phases' states after a timeline step of `phase` changed to `kind` ('wait' | 'ok' | 'fail' | 'skip'). */
export function phasesAfter(phases, phase, kind, { asking = false, landed = false } = {}) {
  if (!phase) return phases;
  const next = { ...phases };
  for (let i = 1; i < phase; i++) if (next[i] !== 'done') next[i] = 'done';
  if (kind === 'ok') next[phase] = 'done';
  else if (kind === 'fail') next[phase] = 'failed';
  else if (kind === 'skip') next[phase] = 'stopped';
  else next[phase] = asking ? 'waiting' : 'active';
  if (landed) {
    next[3] = 'done';
    next[4] = 'done';
  }
  return next;
}

export const NO_PHASES = Object.freeze({ 1: 'todo', 2: 'todo', 3: 'todo', 4: 'todo' });

/** The longest the page waits before asking for the relayer's settings again (a block lasts at most 15 minutes). */
export const CONFIG_RETRY_MAX_SEC = 900;
/** Without a Retry-After the page asks again after 1, 2, 4, 8, 16, then every 30 s. */
export const CONFIG_BACKOFF_MAX_SEC = 30;

/**
 * After the `attempt`-th (from 0) failed GET /api/config: how long (s) to wait before asking again, or null when
 * the failure is not one to wait out. Waited out: the relayer or the edge in front of it asked to wait (429), is
 * starting, restarting or busy (503), stopped answering (502, 504), or could not be reached (Offline). The wait is
 * the answer's Retry-After (retryAfterSec), at least the backoff (1, 2, 4, 8, 16, then 30 s), at most
 * CONFIG_RETRY_MAX_SEC. Anything else (a 404: not this relayer; a 500) is not asked again.
 */
export function configRetry(e, attempt = 0) {
  const status = Number(e?.status);
  if (e?.code !== 'Offline' && ![429, 502, 503, 504].includes(status)) return null;
  const backoff = Math.min(CONFIG_BACKOFF_MAX_SEC, 2 ** Math.max(0, Math.min(Number(attempt) || 0, 5)));
  const asked = Number(e?.retryAfterSec);
  return Math.ceil(Math.min(CONFIG_RETRY_MAX_SEC, Math.max(backoff, asked > 0 ? asked : 0)));
}

// ---------------------------------------------------------------- a transfer from the demo's own wallet (practice)

/** The page looks how far a burn is every 2 s in its first minute, then every 5 s, and stops after 10 minutes. */
export const PRACTICE_FAST_SEC = 2;
export const PRACTICE_SLOW_SEC = 5;
export const PRACTICE_FAST_FOR_SEC = 60;
export const PRACTICE_STOP_AFTER_SEC = 600;

/**
 * How long (s) to wait before looking at a burn again, `elapsedSec` after this round of looks began; null when it is
 * time to stop and let the visitor ask. A look that was refused with a Retry-After waits at least that long, or ends
 * the round when that is past its end.
 */
export function practiceWait(elapsedSec, retryAfterSec = 0) {
  if (!(elapsedSec < PRACTICE_STOP_AFTER_SEC)) return null;
  const every = elapsedSec < PRACTICE_FAST_FOR_SEC ? PRACTICE_FAST_SEC : PRACTICE_SLOW_SEC;
  if (!(Number(retryAfterSec) > every)) return every;
  const asked = Math.ceil(Number(retryAfterSec));
  return elapsedSec + asked < PRACTICE_STOP_AFTER_SEC ? asked : null;
}

/** How often the page asks again by itself for a burn whose answer was lost, and the wait (s) before each time. */
const PRACTICE_RETRY_SEC = Object.freeze([2, 4, 8, 15, 30]);

/**
 * After the `attempt`-th (from 0) failed POST /api/practice: how long (s) to wait before asking again for the same
 * address, or null when the failure is an answer (said to the visitor, who decides). Asked again: only when the answer
 * was lost, so that a burn may have been made: the relayer could not be reached (Offline), stopped answering
 * (RelayerUnavailable, or a 5xx from something in front of it, without a code), or is starting (Starting). The relayer
 * gives the burn it made for an address again: it remembers it, and one that was restarted finds a recent one on the
 * chain. So asking again is not a second burn.
 */
export function practiceRetry(e, attempt = 0) {
  const lost = ['Offline', 'RelayerUnavailable', 'Starting'].includes(e?.code) || (Number(e?.status) >= 500 && !e.code);
  if (!lost || attempt >= PRACTICE_RETRY_SEC.length) return null;
  const asked = Number(e.retryAfterSec);
  return Math.ceil(Math.max(PRACTICE_RETRY_SEC[attempt], asked > 0 ? Math.min(asked, 60) : 0));
}

/** The three lines of the card, by how far the transfer is: 'todo' | 'active' | 'done' | 'stopped' | 'failed'. */
const PRACTICE_LINES = Object.freeze({
  asking: ['active', 'todo', 'todo'],
  burning: ['active', 'todo', 'todo'],
  attesting: ['done', 'active', 'todo'],
  complete: ['done', 'done', 'done'],
  failed: ['failed', 'todo', 'todo'],
});
/** `paused`: the page has stopped looking (nothing is wrong): the line it was waiting for is not spinning any more. */
export function practiceLines(phase, paused = false) {
  const lines = PRACTICE_LINES[phase] ?? ['todo', 'todo', 'todo'];
  return paused ? lines.map((s) => (s === 'active' ? 'stopped' : s)) : [...lines];
}

/**
 * What the card offers before anything was asked: 'send', or why it cannot: 'notNeeded' (the address has the USDC
 * trustline), 'low', 'empty', 'limit', 'busy', 'unread' (the relayer's reason; one this page does not know is 'unread': it
 * could not tell). `practice` is /api/config's; `landingNeeded` the account's for the Circle-bound contract (undefined: unknown).
 */
export function practiceOffer(practice, landingNeeded) {
  if (landingNeeded === false) return 'notNeeded';
  if (practice?.available === true) return 'send';
  return ['low', 'empty', 'limit', 'busy'].includes(practice?.reason) ? practice.reason : 'unread';
}
