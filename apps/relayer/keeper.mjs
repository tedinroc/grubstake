// The rehearsal keeper: when no landing on the rehearsal contract is newer than its idle threshold
// (KEEPER_IDLE_MIN minutes), the relayer lands one test-token rehearsal of its own, so its rehearsal quotes (from
// its landings on the rehearsal contract of the last 6 h, makeCostHistory) and the page's suggested rehearsal amount
// (from the declared fees of its newest landings, page.mjs rehearsalDefaultFromNetwork) follow current testnet costs
// after an idle stretch. Circle-instance quotes rest on Circle landings and are not refreshed by it.
//
// Off unless KEEPER_IDLE_MIN is a positive number (startRelayer). Rehearsal instance only: the test token and the
// mock forwarder, never the Circle-bound instance. Each landing is made exactly as a visitor's page makes one: a
// fresh recipient key held in memory only (never stored or logged), a rehearsal message asked through the relayer's
// own HTTP API on the loopback address (the same validation, limits, queue and fee checks as any visitor), the
// amount the page would offer (rehearsalDefaultFromNetwork; once the "Send ... instead" amount after a refusal for
// a too small arrival), and the page's own flow (page.mjs landFlow: its config, price and fee checks, its own
// measurement and signature). Its requests carry a per-process token and count under their own client key
// (KEEPER_CLIENT), never a visitor's.
//
// Lowest priority: a round is skipped while a visitor's work is in progress or queued, while the relayer drains,
// while admission or an upstream budget is near its limit, and while the rehearsal relayer's XLM is under the
// auto top-up threshold. One landing at a time; after a failure it waits (KEEPER_BACKOFF_MS, doubled per further
// failure, at most KEEPER_BACKOFF_MAX_MS); a refusal by its own relayer (429, or 503 other than the drain's) is a
// failure too, so a lasting one never reruns the flow every look. Its timer never throws and stops on SIGTERM
// (startRelayer stop). Its status (status()) is the operator's: the relayer shows it on /healthz only to a request
// from its own machine or its proxy's own (clients.mjs operatorView), never to a visitor.
import { Keypair } from '@stellar/stellar-sdk';
import { fmt7, landFlow, neededArrival7, rehearsalAmount6, rehearsalDefaultFromNetwork, rehearsalMessageFor, relayerApi, trustConfig } from '../../packages/sdk/src/page.mjs';
import { suggestRehearsal7 } from '../web/ui-state.mjs';

/** The client key the keeper's requests count under (clientKeyOf never gives it: not an address, not "?..."). */
export const KEEPER_CLIENT = 'keeper';
/** The header that carries the keeper's per-process token on its requests to its own relayer. */
export const KEEPER_HEADER = 'x-grubstake-keeper';
/** Minutes between two looks at the newest landing (KEEPER_CHECK_MIN), each one KEEPER_JITTER more or less. */
export const KEEPER_CHECK_MIN = 10;
export const KEEPER_JITTER = 0.2;
/** The least idle threshold and check interval taken from the environment, minutes. */
export const KEEPER_IDLE_MIN_FLOOR = 1;
export const KEEPER_CHECK_MIN_FLOOR = 0.1;
/** The most minutes between two looks taken from the environment (a day; a longer wait would not fit a timer). */
export const KEEPER_CHECK_MIN_MAX = 24 * 60;
/** The longest delay setTimeout keeps (Node fires a longer one after 1 ms). */
export const TIMER_MAX_MS = 2 ** 31 - 1;
/** After a failed landing: wait this long, doubled for each further failure in a row, at most KEEPER_BACKOFF_MAX_MS. */
export const KEEPER_BACKOFF_MS = 60 * 60_000;
export const KEEPER_BACKOFF_MAX_MS = 6 * 60 * 60_000;
/**
 * A visitor's open session (a quote being read, not yet signed or sent) holds the keeper back only while the newest
 * landing is younger than this many idle thresholds (300 min at 150): sessions held open one after another never keep
 * it from landing for good, and it still lands inside the quote's 6 h window. Prepares, sends, queued landings and
 * other requests in progress always hold it back.
 */
export const KEEPER_OPEN_PATIENCE = 2;
/** A fuse: at most this many landings of its own in any 24 h (150 min idle gives at most about 10). */
export const KEEPER_MAX_PER_DAY = 24;
/** How long one request to its own relayer may take (a submit waits for the ledger). */
export const KEEPER_REQUEST_TIMEOUT_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/**
 * The keeper's settings from the environment: { enabled, set (KEEPER_IDLE_MIN given at all), idleMin, checkMin,
 * reason (why it is off), note (a setting it did not take) }. On only when KEEPER_IDLE_MIN is a positive number
 * (at least KEEPER_IDLE_MIN_FLOOR); KEEPER_CHECK_MIN defaults to 10 (at least KEEPER_CHECK_MIN_FLOOR, at most
 * KEEPER_CHECK_MIN_MAX).
 */
export function keeperSettings(env = {}) {
  const text = (v) => (v === undefined || v === null ? '' : String(v).trim());
  const raw = text(env.KEEPER_IDLE_MIN);
  if (!raw) return { enabled: false, set: false, idleMin: null, checkMin: null, reason: 'KEEPER_IDLE_MIN is not set', note: null };
  const idle = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
  if (!(idle > 0)) return { enabled: false, set: true, idleMin: null, checkMin: null, reason: `KEEPER_IDLE_MIN is not a positive number of minutes (${JSON.stringify(raw.slice(0, 16))})`, note: null };
  let checkMin = KEEPER_CHECK_MIN;
  let note = null;
  const rawCheck = text(env.KEEPER_CHECK_MIN);
  if (rawCheck) {
    const c = /^\d+(\.\d+)?$/.test(rawCheck) ? Number(rawCheck) : NaN;
    if (c > KEEPER_CHECK_MIN_MAX) {
      checkMin = KEEPER_CHECK_MIN_MAX;
      note = `KEEPER_CHECK_MIN is more than a day (${JSON.stringify(rawCheck.slice(0, 16))}): ${KEEPER_CHECK_MIN_MAX} used`;
    } else if (c > 0) checkMin = c;
    else note = `KEEPER_CHECK_MIN is not a positive number of minutes (${JSON.stringify(rawCheck.slice(0, 16))}): ${KEEPER_CHECK_MIN} used`;
  }
  return { enabled: true, set: true, idleMin: Math.max(KEEPER_IDLE_MIN_FLOOR, idle), checkMin: Math.max(KEEPER_CHECK_MIN_FLOOR, checkMin), reason: null, note };
}

/** The wait after `failures` failed landings in a row (from 1): backoffMs doubled per further failure, at most maxMs. */
export function keeperBackoffMs(failures, backoffMs = KEEPER_BACKOFF_MS, maxMs = KEEPER_BACKOFF_MAX_MS) {
  if (!(failures > 0)) return 0;
  return Math.min(maxMs, backoffMs * 2 ** Math.min(failures - 1, 30));
}

/**
 * Whether to land now, from the relayer's state (`view`: createRelayer keeperView) and the keeper's own. Returns
 * { land: true } or { land: false, reason, detail }. In order: stopped; draining; a landing of its own in progress;
 * waiting after a failure; the newest landing unknown (the history never read) or newer than `idleMs`; visitor work
 * in progress or queued (open sessions alone only while the newest landing is younger than KEEPER_OPEN_PATIENCE x
 * `idleMs`); admission or an upstream budget near its limit; the rehearsal relayer's XLM unknown or under the top-up
 * threshold; the daily fuse.
 */
export function keeperDecision({ now, idleMs, stopped = false, draining = false, running = false, backoffUntil = 0, view, landedToday = 0, maxPerDay = KEEPER_MAX_PER_DAY }) {
  const skip = (reason, detail) => ({ land: false, reason, detail });
  if (stopped) return skip('stopped', 'the keeper was stopped');
  if (draining || view?.draining) return skip('draining', 'the relayer is stopping');
  if (running) return skip('running', 'a landing of its own is in progress');
  if (backoffUntil > now) return skip('backoff', `waiting after a failed landing until ${new Date(backoffUntil).toISOString()}`);
  const newest = view?.newest ?? null;
  if (!newest || !newest.known) return skip('history-unknown', "the rehearsal relayer's landings have not been read yet");
  if (newest.at !== null && newest.at !== undefined && now - newest.at < idleMs) {
    return skip('recent-landing', `the newest landing is ${Math.floor((now - newest.at) / 60_000)} min old, under ${Math.round(idleMs / 60_000)} min`);
  }
  const work = view?.work ?? null;
  if (!work) return skip('visitor-busy', 'the relayer did not say what is in progress');
  const age = newest.at === null || newest.at === undefined ? Infinity : now - newest.at;
  const open = work.open > 0 ? work.open : 0;
  if (work.total - open > 0 || (open > 0 && age < KEEPER_OPEN_PATIENCE * idleMs)) {
    return skip('visitor-busy', `visitor work in progress or queued (${describeWork(work)})`);
  }
  if (view.near) return skip('admission', view.near);
  const b = view.balance ?? null;
  if (!b || b.stroops === null || b.stroops === undefined) {
    return skip('balance-unknown', `the rehearsal relayer's XLM is not known (${b?.error ? `its last read: ${keeperErrorText(b.error)}` : 'not read yet'})`);
  }
  if (BigInt(b.stroops) < BigInt(b.warnStroops)) {
    return skip('low-balance', `the rehearsal relayer holds ${fmt7(b.stroops, 0)} XLM, under the top-up threshold of ${fmt7(b.warnStroops, 0)}${b.topping ? ' (a top-up is running)' : ''}`);
  }
  if (landedToday >= maxPerDay) return skip('daily-cap', `${landedToday} landings of its own in the last 24 h, the most it makes`);
  return { land: true };
}

/** The visitor work counts that are not zero, in words. */
function describeWork(w) {
  const parts = [];
  for (const [k, label] of [['preparing', 'prepares'], ['open', 'open sessions'], ['submitted', 'landings submitted'], ['queued', 'queued'], ['taking', 'submissions being taken in'], ['requests', 'requests in progress']]) {
    if (w[k]) parts.push(`${w[k]} ${label}`);
  }
  return parts.join(', ') || 'some';
}

/** A skip found during a landing (a visitor came, the relayer drains): nothing was signed. */
export class KeeperSkip extends Error {
  constructor(reason, detail) {
    super(detail);
    this.reason = reason;
  }
}

/** An error message as the keeper shows it: no account address (the recipient's) and at most 200 characters. */
export function keeperErrorText(e) {
  const m = String(e?.message ?? e ?? 'error').replace(/\bG[A-Z2-7]{55}\b/g, 'G…');
  return m.length > 200 ? `${m.slice(0, 199)}…` : m;
}

/**
 * The pinned deployment's rehearsal instance, refused (Error) unless it is a rehearsal instance apart from the
 * Circle-bound one: its own contract, token and forwarder.
 */
export function assertRehearsalPin(pinned) {
  const r = pinned?.instances?.rehearsal;
  const c = pinned?.instances?.circle;
  if (!r || typeof r.contract !== 'string') throw new Error('the pin has no rehearsal instance');
  if (pinned.network !== 'testnet') throw new Error('the keeper runs on testnet only');
  if (c && (r.contract === c.contract || r.token === c.token || r.forwarder === c.forwarder)) {
    throw new Error("the pin's rehearsal instance shares a contract, token or forwarder with the Circle-bound one: not landing");
  }
  return r;
}

/**
 * One rehearsal landing as the page makes it. `api`: the relayer API (page.mjs relayerApi, with the keeper's
 * token); `pinned`: the deployment the page trusts (what the relayer serves as /deployment.mjs). `fetchImpl` /
 * `rpcFetch`: the upstream reads the page makes itself (Horizon, the public RPC, the mainnet order book).
 * `beforeSign()` -> null, or [reason, detail] to stop before anything is signed (KeeperSkip). The amount is what the
 * page offers (`defaultAmount`, rehearsalDefaultFromNetwork); refused for a too small arrival at prepare, once more
 * with a new key and message at the amount the page then offers (ui-state.mjs suggestRehearsal7).
 * Returns { hash, ledger, amount, attempts, signatures, requotes: { up, down }, basis }.
 */
export async function keeperLanding({
  api,
  pinned,
  fetchImpl = globalThis.fetch,
  rpcFetch = fetchImpl,
  priceCheck,
  beforeSign = async () => null,
  flow = landFlow,
  defaultAmount = rehearsalDefaultFromNetwork,
  makeKey = () => Keypair.random(),
  sleep,
  log = () => {},
}) {
  const inst = assertRehearsalPin(pinned);
  const config = await api('/api/config');
  if (config?.network !== 'testnet') throw new Error("the relayer's config is not testnet");
  const trust = trustConfig(config, pinned);
  if (trust.untrusted) throw new Error(`not landing: ${trust.note}`);
  if (trust.stale) throw new Error("not landing: the relayer's config predates the page's checks");
  if (config.instances?.rehearsal?.contract !== inst.contract) throw new Error("the relayer's rehearsal contract is not the pinned one");
  const d = await defaultAmount({ pinned, config, fetchImpl });
  const max6 = config.rehearsal?.maxAmount6;
  let amount = d.amount;
  const basis = d.basis;
  for (let attempt = 1; ; attempt++) {
    try {
      const out = await once(amount);
      return { ...out, amount, attempts: attempt, basis };
    } catch (e) {
      // refused before anything was signed because too little arrives: the amount the page then offers, once
      if (attempt > 1 || e?.code !== 'ArrivalTooSmall' || !e.terms?.breakdown) throw e;
      const need = neededArrival7(e.terms);
      const s = need === null ? null : suggestRehearsal7(need, { ...e.terms.breakdown, fee7: e.terms.fee7 }, max6 !== undefined && max6 !== null ? BigInt(max6) * 10n : null);
      if (!s) throw e;
      log(`${amount} TESTUSD refused before signing (ArrivalTooSmall: at least ${fmt7(need)} must arrive); once more at ${fmt7(s.amount7, 0)}`);
      amount = fmt7(s.amount7, 0);
    }
  }

  async function once(amt) {
    const kp = makeKey(); // in memory only: never stored, logged or returned
    const me = kp.publicKey();
    const before = await api(`/api/account/${me}`);
    if (before?.exists) throw new Error('a fresh recipient key already has an account');
    const r = await api('/api/rehearsal/message', { recipient: me, amount: amt });
    const m = rehearsalMessageFor(r, me, { amount6: rehearsalAmount6(amt) });
    if (m.instance !== 'rehearsal') throw new Error('not a rehearsal message'); // never the Circle-bound instance
    // the last look before anything is signed: a visitor who came meanwhile goes first (the message just expires)
    const stop = await beforeSign();
    if (stop) throw new KeeperSkip(stop[0], stop[1]);
    const out = await flow({
      m,
      config,
      kp,
      pinned,
      api,
      fetchImpl,
      rpcFetch,
      ...(priceCheck ? { priceCheck } : {}),
      ...(sleep ? { sleep } : {}),
      confirm: async (q) => {
        log(`re-quoted within the page's own cap (a visitor would be asked; the keeper signs again): ${q?.text ?? ''}`);
        return true;
      },
    });
    if (out?.stopped || !out?.landed?.hash) throw new Error(`not landed${out?.text ? `: ${out.text}` : ''}`);
    return { hash: out.landed.hash, ledger: out.landed.ledger, signatures: out.rounds?.length ?? 1, requotes: { up: out.requotes ?? 0, down: out.down ?? 0 } };
  }
}

/**
 * The keeper. `view()` -> the relayer's state (createRelayer keeperView); `land({ beforeSign })` -> one landing
 * (keeperLanding with the relayer's API); `settings`: keeperSettings. `setTimer` / `clearTimer` / `now` / `random`
 * for tests. Returns { start(), stop(), check() (one look now, and a landing when due; resolves when done),
 * status() }. Nothing it does throws out of its timer.
 */
export function createKeeper({
  settings,
  view,
  land,
  now = Date.now,
  random = Math.random,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (t) => clearTimeout(t),
  log = () => {},
  backoffMs = KEEPER_BACKOFF_MS,
  backoffMaxMs = KEEPER_BACKOFF_MAX_MS,
  maxPerDay = KEEPER_MAX_PER_DAY,
}) {
  const idleMs = settings.idleMin * 60_000;
  const checkMs = settings.checkMin * 60_000;
  let stopped = false;
  let started = false;
  let running = null; // the landing in progress (a promise)
  let checking = null;
  let timer = null;
  let nextCheckAt = null;
  let lastRunAt = null;
  let lastResult = null;
  let lastLanded = null;
  let failures = 0;
  let backoffUntil = 0;
  let newestAt = null;
  let lastSkip = null;
  const landedAt = []; // times of its own landings in the last 24 h
  const iso = (t) => (t === null || t === undefined ? null : new Date(t).toISOString());
  const say = (m) => {
    try {
      log(`keeper: ${m}`);
    } catch {
      // a log that throws never stops the keeper
    }
  };

  const jittered = () => Math.max(1000, Math.round(checkMs * (1 + (2 * random() - 1) * KEEPER_JITTER)));

  function schedule(ms) {
    if (stopped) return;
    if (timer !== null) clearTimer(timer);
    // never longer than a timer keeps (a longer one would fire at once, every millisecond), never under a second
    const wait = Math.min(TIMER_MAX_MS, Math.max(1000, Number.isFinite(ms) ? ms : KEEPER_CHECK_MIN * 60_000));
    nextCheckAt = now() + wait;
    timer = setTimer(tick, wait);
    timer?.unref?.();
  }
  async function tick() {
    timer = null;
    nextCheckAt = null;
    try {
      await check();
    } catch (e) {
      say(`check failed: ${keeperErrorText(e)}`); // never thrown out of the timer
    }
    schedule(Math.max(jittered(), backoffUntil - now()));
  }

  async function look() {
    const v = await view();
    const at = v?.newest?.at;
    const has = typeof at === 'number' && Number.isFinite(at);
    // its own last landing counts even before the relayer's history lists it
    if (v && lastLanded && (!has || at < lastLanded.atMs)) v.newest = { ...(v.newest ?? {}), known: true, at: lastLanded.atMs, hash: lastLanded.hash, ledger: lastLanded.ledger };
    if (typeof v?.newest?.at === 'number') newestAt = v.newest.at;
    return v;
  }

  function record(result) {
    lastRunAt = now();
    lastResult = { ...result, at: iso(lastRunAt) };
  }

  /** One look, and a landing when it is due. Resolves when done; never rejects. */
  function check() {
    checking ??= (async () => {
      try {
        const t = now();
        while (landedAt.length && landedAt[0] <= t - DAY_MS) landedAt.shift();
        let v;
        try {
          v = await look();
        } catch (e) {
          record({ outcome: 'skipped', reason: 'view-failed', detail: keeperErrorText(e) });
          return;
        }
        const d = keeperDecision({ now: now(), idleMs, stopped, running: Boolean(running), backoffUntil, view: v, landedToday: landedAt.length, maxPerDay });
        if (!d.land) {
          record({ outcome: 'skipped', reason: d.reason, detail: d.detail });
          if (d.reason !== lastSkip) say(`skipped (${d.reason}): ${d.detail}`);
          lastSkip = d.reason;
          return;
        }
        lastSkip = null;
        const age = v.newest.at === null || v.newest.at === undefined ? 'no landing on the rehearsal contract yet' : `the newest landing on the rehearsal contract is ${Math.floor((now() - v.newest.at) / 60_000)} min old`;
        say(`${age}: landing one test-token rehearsal of its own`);
        running = landNow();
        try {
          await running;
        } finally {
          running = null;
        }
      } finally {
        checking = null;
      }
    })();
    return checking;
  }

  async function landNow() {
    // the last look before anything is signed: a visitor who came meanwhile goes first, and a landing that was
    // confirmed meanwhile (a visitor's) makes this one unneeded
    const beforeSign = async () => {
      if (stopped) return ['stopped', 'the keeper was stopped'];
      const v = await look();
      const d = keeperDecision({ now: now(), idleMs, stopped, running: false, backoffUntil: 0, view: v, landedToday: 0, maxPerDay });
      return d.land ? null : [d.reason === 'visitor-busy' ? 'visitor-arrived' : d.reason, d.detail];
    };
    try {
      const r = await land({ beforeSign });
      const t = now();
      landedAt.push(t);
      failures = 0;
      backoffUntil = 0;
      lastLanded = { at: iso(t), atMs: t, hash: r.hash, ledger: r.ledger, amount: r.amount };
      newestAt = Math.max(newestAt ?? 0, t);
      record({ outcome: 'landed', hash: r.hash, ledger: r.ledger, amount: r.amount, attempts: r.attempts, signatures: r.signatures });
      say(`landed ${r.hash} in ledger ${r.ledger} (${r.amount} TESTUSD${r.attempts > 1 ? ', at the amount offered after a refusal for a too small arrival' : ''}; ${r.signatures} signature${r.signatures === 1 ? '' : 's'})`);
    } catch (e) {
      // stopped before anything was signed (a visitor came, a landing was confirmed meanwhile), or the relayer is
      // draining (503 restarting: nothing signed or sent): a skip, the next look decides. Anything else is a
      // failure, a refusal by the relayer included (a 429, a 503 Busy or NetworkFeeAboveQuote: nothing sent): it
      // waits like one, so a refusal that lasts never reruns the whole flow at every look
      const draining = e?.status === 503 && e?.limit === 'restarting';
      if (e instanceof KeeperSkip || draining) {
        const reason = e instanceof KeeperSkip ? e.reason : 'draining';
        record({ outcome: 'skipped', reason, detail: keeperErrorText(e) });
        say(`stopped, nothing sent (${reason}): ${keeperErrorText(e)}`);
        return;
      }
      failures++;
      const wait = keeperBackoffMs(failures, backoffMs, backoffMaxMs);
      backoffUntil = now() + wait;
      record({ outcome: 'failed', error: keeperErrorText(e), ...(typeof e?.code === 'string' ? { code: e.code.slice(0, 40) } : {}) });
      say(`landing failed (${failures} in a row): ${keeperErrorText(e)}; next try after ${Math.round(wait / 60_000)} min`);
    }
  }

  return {
    start() {
      if (started || stopped) return;
      started = true;
      say(`on: one test-token rehearsal of its own after ${settings.idleMin} min without a landing on the rehearsal contract; a look every ${settings.checkMin} min${settings.note ? `; ${settings.note}` : ''}`);
      schedule(jittered());
    },
    /** Stops the timer; a landing in progress finishes (the relayer's drain refuses what it has not taken in). */
    stop() {
      if (stopped) return running ?? Promise.resolve();
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
      nextCheckAt = null;
      if (started) say('stopped');
      return running ?? Promise.resolve();
    },
    check,
    /** What the operator's /healthz shows (never a visitor's: clients.mjs operatorView): no key, no recipient, no secret. */
    status() {
      return {
        enabled: true,
        instance: 'rehearsal',
        idleMin: settings.idleMin,
        checkMin: settings.checkMin,
        stopped,
        running: Boolean(running),
        lastRunAt: iso(lastRunAt),
        lastResult,
        lastLanded: lastLanded ? { at: lastLanded.at, hash: lastLanded.hash, ledger: lastLanded.ledger, amount: lastLanded.amount } : null,
        newestLandingAt: iso(newestAt),
        nextCheckAt: iso(nextCheckAt),
        consecutiveFailures: failures,
        backoffUntil: backoffUntil > now() ? iso(backoffUntil) : null,
        landedLast24h: landedAt.filter((t) => t > now() - DAY_MS).length,
      };
    },
  };
}

/** The status of a keeper that is off (KEEPER_IDLE_MIN set but not a positive number, or it cannot reach its relayer). */
export const keeperOffStatus = (reason) => ({ enabled: false, instance: 'rehearsal', reason });

/**
 * The keeper as startRelayer runs it: requests to its own relayer at `base` (the loopback address) with `token`
 * in KEEPER_HEADER; the page's upstream reads through `upstreamFetch` (the relayer's own budgets). The pin is
 * what the relayer serves the page (/deployment.mjs), read once.
 */
export function startKeeper({ settings, app, base, token, upstreamFetch, selfFetch = globalThis.fetch, priceCheck, log, now = Date.now, random, setTimer, clearTimer, landing = {} }) {
  const keeperFetch = (url, init = {}) => selfFetch(url, { ...init, headers: { ...(init.headers ?? {}), [KEEPER_HEADER]: token }, signal: init.signal ?? AbortSignal.timeout(KEEPER_REQUEST_TIMEOUT_MS) });
  const api = relayerApi({ base, fetchImpl: keeperFetch });
  let pinned = null;
  async function loadPin() {
    if (pinned) return pinned;
    const res = await keeperFetch(`${base}/deployment.mjs`);
    if (!res.ok) throw new Error(`the relayer answered ${res.status} for /deployment.mjs`);
    const text = await res.text();
    const mod = await import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`);
    assertRehearsalPin(mod.PINNED);
    pinned = mod.PINNED;
    return pinned;
  }
  const keeper = createKeeper({
    settings,
    view: () => app.keeperView(),
    land: async ({ beforeSign }) => keeperLanding({ api, pinned: await loadPin(), fetchImpl: upstreamFetch, rpcFetch: upstreamFetch, priceCheck, beforeSign, log: (m) => log(`keeper: ${m}`), ...landing }),
    now,
    ...(random ? { random } : {}),
    ...(setTimer ? { setTimer } : {}),
    ...(clearTimer ? { clearTimer } : {}),
    log,
  });
  keeper.start();
  return keeper;
}
