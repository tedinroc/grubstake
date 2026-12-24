// What the relayer asks of the services upstream of it (testnet Horizon, the testnet RPC, mainnet Horizon for
// the XLM price): every request it makes to them is counted, in a sliding hour, under a budget per service, and
// paced over seconds, so that its visitors can never make it ask more than that, in an hour or in a burst.
//
// - Visitors' requests: work for a visitor before anything is signed (account and transaction reads, a
//   prepare's recipient lookup and recording simulations, a lower re-quote) is admitted first (admit), and so
//   are, at prepare, the requests its landing may make once signed (the enforcing simulation, the sends, the
//   polls: LANDING_RPC_AFTER, kept for it while its session is open). Admitted only while the visitors'
//   requests of the last hour, the work in progress and the landings prepared fit in what visitors may use
//   (perHour - ownReserve); and only while the visitor's group (an IPv6 /48, or an IPv4 address) is under its
//   share, 1/GROUP_SHARE_DIVISOR of that, so that 16 IPv4 addresses and four /48s use at most half of it.
//   Otherwise 503 Busy with a Retry-After, before anything is signed.
// - The relayer's own requests (balances, recent costs, top-ups, the price): counted, kept for by ownReserve
//   (past it they count against what visitors may use), refused once the hour's requests reach perHour.
// - Landings already signed (their enforcing simulation, sends, polls): counted, never refused for the budget.
// - Pace (turn): every request, of any kind, waits for its turn. A token bucket refills at perHour / 3,600 a
//   second and holds at most `burst`; at most `maxInFlight` requests are in flight at once, a visitor group's at
//   most PER_GROUP_IN_FLIGHT. Turns go to the relayer's own requests first; then landings already signed and
//   visitors' requests take turns about (neither can hold up the other), each the group that used the service
//   least in the last hour (counting what it has in flight and waiting) first (the send queue's sends and polls
//   first among landings). A visitor's request
//   waits at most VISITOR_WAIT_MS (a group may have PER_GROUP_WAITING waiting); otherwise 503 Busy, nothing
//   signed; a landing's is never refused.
//   So testnet Horizon is asked at most 20 + 0.83 x s requests in any s seconds, well inside public Horizon's
//   own limit of one a second with bursts of 100 (PUBLIC_HORIZON_BURST).
// - An answer 429 from the service pauses every request to it that can wait (Retry-After when it gives one, else
//   30 s, doubled for each new pause within 10 minutes, at most 10 minutes); a 429 is never retried at once. A
//   429 to a request that started before the current pause ended (answers to requests sent together) belongs to
//   that pause and does not make it longer. During a pause visitors are told 503 Busy and the relayer's own
//   requests are not made; a landing already signed waits out the pause, at most LANDING_PAUSE_WAIT_MS a request.
import { HttpError } from './errors.mjs';

export const HOUR_MS = 3_600_000;
/**
 * Public Horizon's default limit per client IP address: 3,600 requests an hour, enforced as one a second with
 * bursts of up to 100 (stellar-horizon's throttled RateQuota{MaxRate: PerHour(3600), MaxBurst: 100}).
 */
export const PUBLIC_HORIZON_PER_HOUR = 3_600;
export const PUBLIC_HORIZON_BURST = 100;
/**
 * The budgets, per hour, of everything the relayer process asks a service. `ownReserve` is kept for the relayer's
 * own requests; visitors' work may use the rest, each group at most 1/GROUP_SHARE_DIVISOR of that. Each is also
 * paced: perHour / 3,600 a second with bursts of `burst`, at most `maxInFlight` in flight.
 * - testnet Horizon: 3,000 (600 under public Horizon's 3,600 per address), 0.83 a second, bursts of 20 (public
 *   Horizon allows bursts of 100), 8 in flight; visitors 2,400, a group 60. The relayer's own are about 150 an
 *   hour (each relayer account's balance every minute, its recent landings every 5 minutes, top-ups).
 * - testnet RPC: 7,200 an hour (two a second on average) paced at 4 a second (so a burst of prepares does not
 *   hold up the landings behind it), bursts of 20, 16 in flight, a budget the relayer sets itself; visitors
 *   6,000, a group 150.
 * - mainnet Horizon: 240, the XLM price only (read every 5 minutes, every minute while it fails).
 * - Circle's attestation API (Iris), used only by practice transfers (practice.mjs) and offers (offers.mjs): 3,600 an hour, 4 a second, far
 *   under the 35 a second Circle allows. The relayer's own are the lookups of burns it made itself: one a burn every
 *   2 s at most while a page waits for it, whoever asks; 1,200 are kept for them. Visitors' (a burn this process does
 *   not know, after a restart) may use 2,400, a group 150: a page waiting ten minutes for one asks about 140 times.
 */
export const HORIZON_BUDGET = Object.freeze({ perHour: 3_000, ownReserve: 600, burst: 20, maxInFlight: 8 });
export const RPC_BUDGET = Object.freeze({ perHour: 7_200, ownReserve: 1_200, perSec: 4, burst: 20, maxInFlight: 16 });
export const MAINNET_HORIZON_BUDGET = Object.freeze({ perHour: 240, ownReserve: 0, burst: 4, maxInFlight: 2 });
export const IRIS_BUDGET = Object.freeze({ perHour: 3_600, ownReserve: 1_200, groupDivisor: 16, perSec: 4, burst: 20, maxInFlight: 8 });
export const GROUP_SHARE_DIVISOR = 40;
/**
 * RPC requests a landing may ask once signed: the enforcing simulation, the sends (one, or a few while the
 * account's previous transaction waits for its ledger) and the polls until its ledger. Kept for it while its
 * session is open (for its group too), and charged to its group when it is submitted with a valid signature.
 */
export const LANDING_RPC_AFTER = 8;
/** A prepare reserves this many RPC requests for its own simulations (two recording simulations and a spare). */
export const PREPARE_RPC = 3;
/** Prepares (and lower re-quotes) a group may have in progress at once, both instances together. */
export const PREPARES_IN_PROGRESS_PER_GROUP = 2;
/** A 429 without a usable Retry-After pauses a service this long, doubled for each new pause within THROTTLE_REPEAT_MS, at most THROTTLE_MAX_MS. */
export const THROTTLE_MS = 30_000;
export const THROTTLE_MAX_MS = 10 * 60_000;
export const THROTTLE_REPEAT_MS = 10 * 60_000;
/** A visitor group's requests in flight to one service at once, and waiting for their turn. */
export const PER_GROUP_IN_FLIGHT = 2;
export const PER_GROUP_WAITING = 4;
/** Visitors' requests waiting for a turn on one service, all groups together. */
export const MAX_WAITING = 200;
/** The longest a visitor's request waits for its turn (then 503 Busy: nothing signed). */
export const VISITOR_WAIT_MS = 20_000;
/** A request in flight longer than this no longer holds its place (the clients time out sooner). */
export const SLOT_MAX_MS = 60_000;
/** A landing already signed waits at most this long for a pause to end, then is sent. */
export const LANDING_PAUSE_WAIT_MS = 30_000;
const OWN_GROUP = '(relayer)';
const SIGNED_GROUP = '(signed)';
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Times of requests in a sliding window (oldest first). */
export class Window {
  constructor(windowMs = HOUR_MS) {
    this.windowMs = windowMs;
    this.times = [];
    this.head = 0;
  }
  prune(t) {
    const from = t - this.windowMs;
    while (this.head < this.times.length && this.times[this.head] <= from) this.head++;
    if (this.head > 1024 && this.head * 2 > this.times.length) {
      this.times = this.times.slice(this.head);
      this.head = 0;
    }
  }
  count(t) {
    this.prune(t);
    return this.times.length - this.head;
  }
  add(t, n = 1) {
    for (let i = 0; i < n; i++) this.times.push(t);
  }
  /** Ms from `t` until at most `keep` entries are left in the window (0 when there are no more already). */
  waitFor(t, keep) {
    const c = this.count(t);
    if (c <= Math.max(0, keep)) return 0;
    const i = this.head + c - Math.max(0, keep) - 1;
    return this.times[i] + this.windowMs - t;
  }
}

/** An error an own request gets when the budget (or a pause) does not let it go: nothing was asked. */
export class BudgetError extends Error {
  constructor(message, retryAfterSec) {
    super(message);
    this.name = 'BudgetError';
    this.code = 'UpstreamBudget';
    this.retryAfterSec = retryAfterSec;
  }
}

/** The HTTP status of a fetch Response or of an error thrown by an RPC client (axios-like), or null. */
export function statusOf(x) {
  return x?.status ?? x?.response?.status ?? null;
}

/** Seconds from a Retry-After header value (seconds or an HTTP date), or null. */
export function retryAfterSecOf(value, now = Date.now) {
  if (value === null || value === undefined || value === '') return null;
  const s = String(value).trim();
  if (/^\d{1,6}$/.test(s)) return Number(s);
  const at = Date.parse(s);
  if (Number.isFinite(at)) return Math.max(0, Math.ceil((at - now()) / 1000));
  return null;
}

/** The Retry-After of a fetch Response or of an RPC client's error (headers as a Headers object or a plain object). */
export function retryAfterOf(x, now = Date.now) {
  const h = x?.headers ?? x?.response?.headers;
  const v = typeof h?.get === 'function' ? h.get('retry-after') : (h?.['retry-after'] ?? h?.['Retry-After']);
  return retryAfterSecOf(v, now);
}

const secs = (ms) => Math.max(1, Math.ceil(ms / 1000));

/**
 * One service's budget. `perHour`: every request to it in any hour; `ownReserve`: kept for the relayer's own;
 * visitors: perHour - ownReserve, a group 1/groupDivisor of that. `outstanding()`: requests the landings already
 * prepared may still make (set by the relayer: open sessions and landings in flight, x LANDING_RPC_AFTER);
 * `outstandingOf(group)`: that group's part not yet charged to it (its open sessions). The pace (turn): `perSec`
 * (perHour / 3,600 unless given), `burst`, `maxInFlight`, `perGroupInFlight`, `perGroupWaiting`, `maxWaiting`,
 * `visitorWaitMs`; `pace: false` turns it off (tests whose clock does not move).
 */
export class UpstreamBudget {
  constructor({
    name,
    label = name,
    perHour,
    ownReserve = 0,
    groupDivisor = GROUP_SHARE_DIVISOR,
    perSec = perHour / 3_600,
    burst = 20,
    maxInFlight = 8,
    perGroupInFlight = PER_GROUP_IN_FLIGHT,
    perGroupWaiting = PER_GROUP_WAITING,
    maxWaiting = MAX_WAITING,
    visitorWaitMs = VISITOR_WAIT_MS,
    pace = true,
    now = Date.now,
    sleep = defaultSleep,
    windowMs = HOUR_MS,
    log = () => {},
    outstanding = () => 0,
    outstandingOf = () => 0,
  }) {
    if (!(perHour > 0) || ownReserve < 0 || ownReserve > perHour) throw new TypeError(`${name}: perHour must be above 0 and ownReserve between 0 and it`);
    if (pace && !(perSec > 0 && burst >= 1 && maxInFlight >= 1 && perGroupInFlight >= 1)) throw new TypeError(`${name}: perSec must be above 0, burst, maxInFlight and perGroupInFlight at least 1`);
    this.name = name;
    this.label = label;
    this.perHour = perHour;
    this.ownReserve = ownReserve;
    this.visitorCap = perHour - ownReserve;
    this.perGroup = Math.max(1, Math.floor(this.visitorCap / groupDivisor));
    this.now = now;
    this.sleep = sleep;
    this.windowMs = windowMs;
    this.log = log;
    this.outstanding = outstanding;
    this.outstandingOf = outstandingOf;
    this.all = new Window(windowMs); // every request made
    this.visits = new Window(windowMs); // requests made for visitors (their work and their landings)
    this.owns = new Window(windowMs); // the relayer's own requests
    this.groups = new Map(); // group -> Window of what it was charged
    this.held = 0; // requests reserved by visitor work in progress, not yet made
    this.heldBy = new Map(); // group -> reserved
    this.pausedUntil = 0;
    this.strikes = 0;
    this.lastThrottle = -Infinity;
    this.cursor = null;
    // the pace
    this.paced = Boolean(pace);
    this.perSec = perSec;
    this.burst = burst;
    this.maxInFlight = maxInFlight;
    this.perGroupInFlight = perGroupInFlight;
    this.perGroupWaiting = perGroupWaiting;
    this.maxWaiting = maxWaiting;
    this.visitorWaitMs = visitorWaitMs;
    this.tokens = burst;
    this.tokensAt = now();
    this.inFlight = 0;
    this.slots = new Set(); // { group, at, open }: requests in flight
    this.flightBy = new Map(); // group -> its requests in flight
    this.waiting = []; // { via, resolve, reject, seq, at, deadline }: requests waiting for their turn
    this.waitingBy = new Map(); // visitor group -> its requests waiting
    this.visitorsWaiting = 0;
    this.seq = 0;
    this.landingsTurn = true; // landings and visitors take turns about
    this.wakeAt = Infinity;
    this.pumping = false;
    this.pumpAgain = false;
    this.stats = { own: 0, visitor: 0, landing: 0, refusedOwn: 0, refusedVisitor: 0, throttled: 0, pauses: 0, refusedTurn: 0, waited: 0, maxWaitMs: 0, maxInFlight: 0 };
  }

  /** Requests made in the last hour. */
  used() {
    return this.all.count(this.now());
  }

  /** What visitors used in the last hour: their requests, and the relayer's own past its reserve. */
  visitorUsed(t = this.now()) {
    return this.visits.count(t) + Math.max(0, this.owns.count(t) - this.ownReserve);
  }

  /** What `group` was charged in the last hour. */
  usedBy(group) {
    return this.groups.get(group)?.count(this.now()) ?? 0;
  }

  /** Ms left of a pause after a 429 (0 when none). */
  pausedMs() {
    return Math.max(0, this.pausedUntil - this.now());
  }

  /** The answer to a visitor told to wait: 503 Busy, before anything is signed (`after` says what was not done). */
  busy(why, ms, after, extra = {}) {
    const retryAfterSec = secs(ms);
    return new HttpError(503, 'Busy', `${why}: ${after}; try again in ${retryAfterSec}s`, { retryAfterSec, limit: 'upstream', upstream: this.name, ...extra });
  }

  /**
   * Admits visitor work of `group` that will make up to `n` requests (reserved until it is done): a Ticket, or
   * HttpError 503 Busy (`after` says what was not done). The check, in order: a pause after a 429; the group's
   * share (what it was charged in the hour, has reserved and has outstanding); the hour's requests plus what is
   * reserved and outstanding, under perHour - ownReserve.
   */
  admit(group, n, after = 'nothing was done') {
    const t = this.now();
    this.pruneSome(t);
    const busy = (why, ms, extra = {}) => {
      this.stats.refusedVisitor++;
      return this.busy(why, ms, after, extra);
    };
    if (t < this.pausedUntil) throw busy(`${this.label} asked the relayer to slow down`, this.pausedUntil - t);
    const g = this.groups.get(group);
    const mineHeld = this.heldBy.get(group) ?? 0;
    const mine = g?.count(t) ?? 0;
    const mineOut = this.outstandingOf(group);
    if (mine + mineHeld + mineOut + n > this.perGroup) {
      throw busy(`${whoOf(group)} has used its share of the relayer's ${this.label} requests for visitors (${this.perGroup} an hour)`, (g && g.waitFor(t, this.perGroup - mineHeld - mineOut - n)) || 60_000, { share: this.perGroup });
    }
    const out = this.outstanding();
    const cap = this.visitorCap;
    const ownOver = Math.max(0, this.owns.count(t) - this.ownReserve);
    const used = this.visits.count(t) + ownOver;
    if (used + this.held + out + n > cap) {
      throw busy(
        `visitors have used ${used} of the relayer's ${cap} ${this.label} requests for them in the last hour (of ${this.perHour} in all${out ? `; ${out} more are kept for landings already prepared` : ''})`,
        this.visits.waitFor(t, cap - ownOver - this.held - out - n) || 60_000,
      );
    }
    this.held += n;
    this.heldBy.set(group, mineHeld + n);
    return new Ticket(this, group, n, after);
  }

  /** A Ticket of `group` that reserves nothing: each request it makes is admitted at its turn (a read the cache may answer). */
  ticket(group, after = 'nothing was done') {
    return new Ticket(this, group, 0, after);
  }

  /** Releases `k` reserved requests of `group`. */
  release(group, k) {
    if (k <= 0) return;
    this.held = Math.max(0, this.held - k);
    const left = (this.heldBy.get(group) ?? 0) - k;
    if (left > 0) this.heldBy.set(group, left);
    else this.heldBy.delete(group);
  }

  /** Charges `group` `n` (requests made for it, or what its landing asks once signed: LANDING_RPC_AFTER). */
  charge(group, n = 1) {
    let g = this.groups.get(group);
    if (!g) this.groups.set(group, (g = new Window(this.windowMs)));
    g.add(this.now(), n);
  }

  /**
   * One of the relayer's own requests, about to be made: refused (BudgetError, nothing asked) while the service
   * is paused or the hour's requests have reached perHour.
   */
  own() {
    const t = this.now();
    if (t < this.pausedUntil) {
      this.stats.refusedOwn++;
      throw new BudgetError(`${this.label} asked the relayer to slow down; not asked again for ${secs(this.pausedUntil - t)}s`, secs(this.pausedUntil - t));
    }
    if (this.all.count(t) >= this.perHour) {
      this.stats.refusedOwn++;
      const ms = this.all.waitFor(t, this.perHour - 1) || 60_000;
      throw new BudgetError(`the relayer has made its ${this.perHour} ${this.label} requests of the last hour; not asked for ${secs(ms)}s`, secs(ms));
    }
    this.all.add(t);
    this.owns.add(t);
    this.stats.own++;
  }

  /**
   * A request of a landing already signed (its enforcing simulation, sends, polls; its sequence number): never
   * refused, counted as a visitor's (admission kept room for it: outstanding).
   */
  landing() {
    const t = this.now();
    this.all.add(t);
    this.visits.add(t);
    this.stats.landing++;
  }

  /** A request made for a visitor's work (Ticket.call), charged to its group. */
  made(group) {
    const t = this.now();
    this.all.add(t);
    this.visits.add(t);
    this.stats.visitor++;
    this.charge(group, 1);
  }

  /** What a request of the relayer's own is, for turn(). */
  ownVia() {
    return { cls: 'own', group: OWN_GROUP, count: () => this.own() };
  }

  /**
   * What a request of a landing already signed is, for turn(): `group`, the landing's (its enforcing simulation),
   * orders it among landings by what that group used; without one (the send queue's sends and polls, the
   * relayer's sequence number) it goes first among them.
   */
  landingVia(group = null) {
    return { cls: 'landing', group: group ?? SIGNED_GROUP, count: () => this.landing() };
  }

  /**
   * The service answered 429 to a request that started at `startedAt`: requests that can wait are paused
   * (Retry-After, else 30 s doubled for each new pause within 10 minutes, at most 10 minutes). A request that
   * started before the current pause ended (sent with others that were answered 429 too, or a landing sent
   * during the pause) belongs to that pause: its 429 does not count as a new one.
   */
  throttled(retryAfterSec = null, startedAt = this.now()) {
    const t = this.now();
    this.stats.throttled++;
    if (startedAt >= this.pausedUntil) {
      this.strikes = t - this.lastThrottle <= THROTTLE_REPEAT_MS ? this.strikes + 1 : 1;
      this.stats.pauses++;
    }
    this.lastThrottle = t;
    const given = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? Math.min(retryAfterSec * 1000, HOUR_MS) : null;
    const ms = given ?? Math.min(THROTTLE_MAX_MS, THROTTLE_MS * 2 ** (Math.max(1, this.strikes) - 1));
    const until = t + ms;
    if (until > this.pausedUntil) {
      this.pausedUntil = until;
      this.log(`${this.label} answered 429: requests that can wait are paused for ${secs(ms)}s`);
    }
    this.pump();
    return ms;
  }

  // ---------------------------------------------------------------- the pace

  /**
   * Waits for the turn of one request to the service, described by `via` ({ cls: 'landing' | 'own' | 'visitor',
   * group, count, after }), then calls `via.count()` (Ticket.call, own() or landing(): it may refuse, and then
   * nothing is asked). Resolves to { startedAt, done() }: done() when the request has its answer (or failed).
   * Refused at once (nothing asked): a visitor's or own request during a pause; a visitor's request when its
   * group has PER_GROUP_WAITING waiting already, or MAX_WAITING are waiting in all; refused later, a visitor's
   * request that waited VISITOR_WAIT_MS (503 Busy).
   */
  turn(via) {
    const t = this.now();
    if (via.cls !== 'landing' && t < this.pausedUntil) return Promise.reject(this.pauseError(via, t));
    if (!this.paced) {
      try {
        via.count();
      } catch (e) {
        return Promise.reject(e);
      }
      return Promise.resolve({ startedAt: t, done: () => {} });
    }
    if (via.cls === 'visitor') {
      const mine = this.waitingBy.get(via.group) ?? 0;
      if (mine >= this.perGroupWaiting) {
        this.stats.refusedTurn++;
        return Promise.reject(this.busy(`${whoOf(via.group)} has ${mine} requests to ${this.label} waiting for their turn already`, 2_000, via.after ?? 'nothing was done', { turn: true }));
      }
      if (this.visitorsWaiting >= this.maxWaiting) {
        this.stats.refusedTurn++;
        return Promise.reject(this.busy(`${this.maxWaiting} visitors' requests to ${this.label} are waiting for their turn`, 30_000, via.after ?? 'nothing was done', { turn: true }));
      }
    }
    return new Promise((resolve, reject) => {
      this.waiting.push({ via, resolve, reject, seq: this.seq++, at: t, deadline: via.cls === 'visitor' ? t + this.visitorWaitMs : Infinity });
      if (via.cls === 'visitor') {
        this.waitingBy.set(via.group, (this.waitingBy.get(via.group) ?? 0) + 1);
        this.visitorsWaiting++;
      }
      this.pump();
    });
  }

  /** The refusal of a request that can wait, during a pause. */
  pauseError(via, t) {
    const ms = this.pausedUntil - t;
    if (via.cls === 'own') {
      this.stats.refusedOwn++;
      return new BudgetError(`${this.label} asked the relayer to slow down; not asked again for ${secs(ms)}s`, secs(ms));
    }
    this.stats.refusedVisitor++;
    return this.busy(`${this.label} asked the relayer to slow down`, ms, via.after ?? 'nothing was done');
  }

  /** Requests waiting for their turn. */
  waitingCount() {
    return this.waiting.length;
  }

  refill(t) {
    if (t > this.tokensAt) {
      this.tokens = Math.min(this.burst, this.tokens + ((t - this.tokensAt) * this.perSec) / 1000);
      this.tokensAt = t;
    }
  }

  /** Removes waiting request `i`. */
  unwait(i) {
    const [w] = this.waiting.splice(i, 1);
    if (w.via.cls === 'visitor') {
      this.visitorsWaiting--;
      const left = (this.waitingBy.get(w.via.group) ?? 1) - 1;
      if (left > 0) this.waitingBy.set(w.via.group, left);
      else this.waitingBy.delete(w.via.group);
    }
    return w;
  }

  /** Gives turns while there are tokens and room in flight; refuses what cannot wait any more; sets the next wake. */
  pump() {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        this.pumpOnce();
      } while (this.pumpAgain);
    } finally {
      this.pumping = false;
    }
  }

  pumpOnce() {
    const t = this.now();
    this.refill(t);
    for (const slot of this.slots) if (t - slot.at >= SLOT_MAX_MS) this.free(slot, false);
    const paused = t < this.pausedUntil;
    for (let i = this.waiting.length - 1; i >= 0; i--) {
      const w = this.waiting[i];
      if (paused && w.via.cls !== 'landing') {
        this.unwait(i);
        w.reject(this.pauseError(w.via, t));
      } else if (w.deadline <= t) {
        this.unwait(i);
        this.stats.refusedTurn++;
        w.reject(this.busy(`the relayer's requests to ${this.label} are paced and this one waited ${secs(t - w.at)}s for its turn`, 5_000, w.via.after ?? 'nothing was done', { turn: true }));
      }
    }
    while (this.waiting.length && this.inFlight < this.maxInFlight && this.tokens >= 1) {
      const i = this.pick(t);
      if (i < 0) break;
      this.grant(this.unwait(i), t);
    }
    // a timer only for the next token: a place in flight comes back when a request ends (each has a timeout),
    // and requests that waited too long are refused at the next pump
    if (this.waiting.length && this.tokens < 1) this.wake(t + Math.ceil(((1 - this.tokens) * 1000) / this.perSec), t);
  }

  /** Pumps again at `at` (one timer for the earliest wake needed). */
  wake(at, t) {
    if (at >= this.wakeAt) return;
    this.wakeAt = at;
    this.sleep(Math.max(1, at - t)).then(() => {
      if (this.wakeAt === at) this.wakeAt = Infinity;
      // a clock that did not move across the sleep (a test's frozen clock): not paced, so nothing waits for ever
      if (this.now() === t) this.tokens = Math.max(this.tokens, 1);
      this.pump();
    });
  }

  /**
   * The waiting request whose turn it is: the relayer's own first (in order of arrival); then landings already
   * signed and visitors' requests by turns (when only one of them waits, it goes), each the group that used the
   * service least in the last hour (counting what it has in flight and waiting) first, then in order of arrival
   * (a landing without a group first among landings). A group with PER_GROUP_IN_FLIGHT requests in flight
   * waits for one of them; the relayer's own requests are one group (OWN_GROUP) for this, landings none.
   */
  pick(t) {
    let own = -1;
    let landing = -1;
    let lr = 0;
    let visitor = -1;
    let vr = 0;
    const ranks = new Map();
    const rank = (group) => {
      let r = ranks.get(group);
      if (r === undefined) {
        // what the group used this hour, has in flight and has waiting: a group asking for many at once (a burst)
        // waits behind one asking for one, even early in an hour when neither has used anything
        r = group === SIGNED_GROUP ? -1 : (this.groups.get(group)?.count(t) ?? 0) + (this.flightBy.get(group) ?? 0) + (this.waitingBy.get(group) ?? 0);
        ranks.set(group, r);
      }
      return r;
    };
    for (let i = 0; i < this.waiting.length; i++) {
      const { cls, group } = this.waiting[i].via;
      if (cls === 'landing') {
        const r = rank(group);
        if (landing < 0 || r < lr) {
          landing = i;
          lr = r;
        }
        continue;
      }
      if ((this.flightBy.get(group) ?? 0) >= this.perGroupInFlight) continue;
      if (cls === 'own') {
        if (own < 0) own = i;
        continue;
      }
      const r = rank(group);
      if (visitor < 0 || r < vr) {
        visitor = i;
        vr = r;
      }
    }
    if (own >= 0) return own;
    if (landing >= 0 && (visitor < 0 || this.landingsTurn)) {
      this.landingsTurn = false;
      return landing;
    }
    if (visitor >= 0) this.landingsTurn = true;
    return visitor;
  }

  grant(w, t) {
    this.tokens -= 1;
    this.inFlight++;
    this.stats.maxInFlight = Math.max(this.stats.maxInFlight, this.inFlight);
    const group = w.via.group;
    this.flightBy.set(group, (this.flightBy.get(group) ?? 0) + 1);
    const slot = { group, at: t, open: true };
    this.slots.add(slot);
    if (t > w.at) {
      this.stats.waited++;
      this.stats.maxWaitMs = Math.max(this.stats.maxWaitMs, t - w.at);
    }
    try {
      w.via.count();
    } catch (e) {
      this.free(slot, true); // nothing asked: its token back
      w.reject(e);
      return;
    }
    w.resolve({ startedAt: t, done: () => this.free(slot, false) });
  }

  free(slot, refund) {
    if (!slot.open) return;
    slot.open = false;
    this.slots.delete(slot);
    this.inFlight--;
    const left = (this.flightBy.get(slot.group) ?? 1) - 1;
    if (left > 0) this.flightBy.set(slot.group, left);
    else this.flightBy.delete(slot.group);
    if (refund) this.tokens = Math.min(this.burst, this.tokens + 1);
    this.pump();
  }

  /** Drops the windows of groups with nothing left in the last hour, a few per call. */
  pruneSome(t, budget = 8) {
    for (let i = 0; i < budget && this.groups.size; i++) {
      this.cursor ??= this.groups.entries();
      const n = this.cursor.next();
      if (n.done) {
        this.cursor = null;
        continue;
      }
      const [k, w] = n.value;
      if (w.count(t) === 0 && !this.heldBy.has(k)) this.groups.delete(k);
    }
  }

  /** For logs and tests: { perHour, ownReserve, visitors, perGroup, used, visitorUsed, own, held, pausedSec, perSec, burst, inFlight, waiting }. */
  state() {
    const t = this.now();
    return {
      perHour: this.perHour,
      ownReserve: this.ownReserve,
      visitors: this.visitorCap,
      perGroup: this.perGroup,
      used: this.all.count(t),
      visitorUsed: this.visitorUsed(t),
      own: this.owns.count(t),
      held: this.held,
      pausedSec: Math.ceil(this.pausedMs() / 1000),
      perSec: this.perSec,
      burst: this.burst,
      inFlight: this.inFlight,
      waiting: this.waiting.length,
    };
  }
}

const whoOf = (group) => (group.includes('/') ? `this network (${group})` : 'this address');

/**
 * Visitor work admitted by UpstreamBudget.admit: call() before each request it makes (from what it reserved, or,
 * past that, only while there is room: otherwise 503 Busy); charge(k) charges the group k units it reserved
 * without a request now (a landing's later requests); done() gives back what is left. via(): what its requests
 * are, for UpstreamBudget.turn.
 */
export class Ticket {
  constructor(budget, group, n, after) {
    this.budget = budget;
    this.group = group;
    this.left = n;
    this.after = after;
    this.open = true;
  }
  via() {
    return { cls: 'visitor', group: this.group, after: this.after, count: () => this.call() };
  }
  call() {
    const b = this.budget;
    if (this.left > 0) {
      this.left--;
      b.release(this.group, 1);
    } else {
      // past what it reserved (a retry, or a read the cache no longer answers): checked like a new request of one
      const extra = b.admit(this.group, 1, this.after);
      extra.left = 0;
      b.release(this.group, 1);
    }
    b.made(this.group);
  }
  charge(k) {
    const b = this.budget;
    const from = Math.min(this.left, k);
    this.left -= from;
    b.release(this.group, from);
    b.charge(this.group, k);
  }
  done() {
    if (!this.open) return;
    this.open = false;
    this.budget.release(this.group, this.left);
    this.left = 0;
  }
}

/**
 * A charge-only ticket for visitor work that must not be refused (an upward re-quote: its entry was signed):
 * its requests are counted and charged to `group`, never refused for the budget (a pause still applies), and
 * take their turns with landings already signed.
 */
export class ChargeTicket {
  constructor(budget, group, after) {
    this.budget = budget;
    this.group = group;
    this.after = after;
  }
  via() {
    return { cls: 'landing', group: SIGNED_GROUP, after: this.after, count: () => this.call() };
  }
  call() {
    const b = this.budget;
    const ms = b.pausedMs();
    if (ms > 0) {
      const retryAfterSec = secs(ms);
      throw new HttpError(503, 'Busy', `${b.label} asked the relayer to slow down: ${this.after}; try again in ${retryAfterSec}s`, { retryAfterSec, limit: 'upstream', upstream: b.name });
    }
    b.made(this.group);
  }
  charge(k) {
    this.budget.charge(this.group, k);
  }
  done() {}
}

/**
 * The budgets of one relayer process (createRelayer): { horizon, rpc, mainnet, iris } UpstreamBudgets, `overrides` per
 * service ({ horizon: { perHour, ownReserve, groupDivisor, burst, pace, ... }, ... }; tests).
 */
export function makeBudgets({ now = Date.now, sleep = defaultSleep, log = () => {}, overrides = {} } = {}) {
  const make = (name, label, base) => new UpstreamBudget({ name, label, ...base, ...(overrides[name] ?? {}), now, sleep, log });
  return {
    horizon: make('horizon', 'testnet Horizon', HORIZON_BUDGET),
    rpc: make('rpc', 'testnet RPC', RPC_BUDGET),
    mainnet: make('mainnet', 'mainnet Horizon', MAINNET_HORIZON_BUDGET),
    iris: make('iris', "Circle's attestation API", IRIS_BUDGET),
  };
}

/** Whether `url` is on `base` (the same origin and path prefix). */
const onBase = (url, base) => url === base || url.startsWith(`${base}/`) || url.startsWith(`${base}?`);

/**
 * fetch for the relayer's own requests (recent costs, top-ups, the price): a request to a budgeted base URL
 * (`routes`: [[base, budget]]) waits for its turn as the relayer's own and may be refused (BudgetError, nothing
 * asked) when its budget says so; an answer 429 pauses that budget. Other URLs (Friendbot) pass as they are.
 */
export function budgetedFetch(fetchImpl, routes) {
  return async (url, init) => {
    const u = String(url);
    const budget = routes.find(([base]) => onBase(u, base))?.[1] ?? null;
    if (!budget) return fetchImpl(url, init);
    const slot = await budget.turn(budget.ownVia());
    try {
      const res = await fetchImpl(url, init);
      if (statusOf(res) === 429) budget.throttled(retryAfterOf(res), slot.startedAt);
      return res;
    } finally {
      slot.done();
    }
  };
}

/** The RPC methods counted (every network request an rpc.Server can make). */
export const RPC_METHODS = new Set([
  'getAccount',
  'getAccountEntry',
  'getClaimableBalance',
  'getContractData',
  'getContractWasmByContractId',
  'getContractWasmByHash',
  'getEvents',
  'getFeeStats',
  'getHealth',
  'getLatestLedger',
  'getLedgerEntries',
  'getLedgers',
  'getNetwork',
  'getSACBalance',
  'getTransaction',
  'getTransactions',
  'getTrustline',
  'getVersionInfo',
  'pollTransaction',
  'prepareTransaction',
  'requestAirdrop',
  'sendTransaction',
  'simulateTransaction',
]);

/**
 * An RPC client whose every request first waits for its turn on `budget` as `via()` says (a visitor's Ticket, a
 * landing already signed, the relayer's own: UpstreamBudget.turn; it may be refused, and then nothing is asked).
 * An answer 429 pauses the budget; for a visitor (`visitor`) it is 503 Busy, never retried at once. `wait` (a
 * landing already signed): a request waits out a pause first (at most LANDING_PAUSE_WAIT_MS at a time, with
 * `sleep`) instead of being refused.
 */
export function budgetedRpc(server, { budget, via, visitor = false, wait = false, sleep = null, after = 'nothing was signed' }) {
  return new Proxy(server, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== 'function') return v;
      if (!RPC_METHODS.has(prop)) return v.bind(target);
      return async (...args) => {
        if (wait && sleep) {
          const ms = budget.pausedMs();
          if (ms > 0) await sleep(Math.min(ms, LANDING_PAUSE_WAIT_MS));
        }
        const slot = await budget.turn({ after, ...via() });
        try {
          return await v.apply(target, args);
        } catch (e) {
          if (statusOf(e) === 429) {
            const ms = budget.throttled(retryAfterOf(e), slot.startedAt);
            if (visitor) throw new HttpError(503, 'Busy', `${budget.label} asked the relayer to slow down: ${after}; try again in ${secs(ms)}s`, { retryAfterSec: secs(ms), limit: 'upstream', upstream: budget.name });
          }
          throw e;
        } finally {
          slot.done();
        }
      };
    },
  });
}
