// What keeps one party from holding the relayer's shared resources: visitor keys and their groups, a
// fair scheduler (the send queue and the verification slots), the session table and the hourly counters.
//
// A visitor is an IPv4 address or an IPv6 /64 (clientKeyOf in clients.mjs). A group is what one party
// most cheaply holds many visitors of: an IPv6 /48 (a tunnel broker or many ISPs hand out a /48 or a /56,
// that is 65,536 or 256 /64s), and an IPv4 address on its own. Every per-visitor limit has a per-group
// limit beside it, and whatever is shared (the send queue, verification, the session table) is shared
// fairly between groups, not visitors.
import { HttpError } from './errors.mjs';

/**
 * The group of a visitor key (clientKeyOf): an IPv6 /64 "a:b:c:d::/64" -> its /48 "a:b:c::/48"; an IPv4
 * address -> itself; anything that is not an address (a misconfigured proxy, a closed socket) -> "?", one
 * group for all of them.
 */
export function groupOf(visitor) {
  const v = String(visitor);
  if (v.endsWith('::/64')) {
    const [a, b, c] = v.split(':');
    return `${a}:${b}:${c}::/48`;
  }
  if (v.startsWith('?')) return '?';
  return v;
}

/**
 * Runs tasks at most `concurrency` at a time, round-robin between groups in the order they joined: the
 * group at the front of the ring starts its oldest task and, if it has more waiting, goes to the back; a
 * group that had nothing waiting joins at the back. So once a task is waiting, every other group starts at
 * most one task per round before it, whatever those groups did before (no history is kept: a group that
 * landed an hour ago is served like a newcomer), and a group that joins later is behind it in that round.
 *
 * enqueue(group, run) -> a promise of run()'s result. groups (waiting groups), waiting(group?) and running.
 * Memory: the waiting tasks only.
 */
export class FairScheduler {
  constructor({ concurrency = 1 } = {}) {
    if (!Number.isInteger(concurrency) || concurrency < 1) throw new TypeError('concurrency must be a positive integer');
    this.concurrency = concurrency;
    this.queues = new Map(); // group -> [{ run, resolve, reject }]; the Map's order is the ring (front first)
    this.running = 0;
    this.size = 0;
  }

  /** Groups with tasks waiting. */
  get groups() {
    return this.queues.size;
  }

  waiting(group) {
    if (group === undefined) return this.size;
    return this.queues.get(group)?.length ?? 0;
  }

  enqueue(group, run) {
    return new Promise((resolve, reject) => {
      let q = this.queues.get(group);
      if (!q) this.queues.set(group, (q = []));
      q.push({ run, resolve, reject });
      this.size++;
      this.pump();
    });
  }

  pump() {
    while (this.running < this.concurrency && this.size > 0) {
      const [g, q] = this.queues.entries().next().value;
      const task = q.shift();
      this.queues.delete(g);
      if (q.length) this.queues.set(g, q); // to the back of the ring
      this.size--;
      this.running++;
      Promise.resolve()
        .then(task.run)
        .then(task.resolve, task.reject)
        .finally(() => {
          this.running--;
          this.pump();
        });
    }
  }
}

/**
 * Open landing sessions of one instance (prepare answers waiting for a signature), in creation order (all
 * have the same lifetime, so that is also expiry order). Caps: `perClient` per visitor, `perGroup` per group,
 * `max` in all. Room for a new session of a visitor: past its own cap its oldest session that is not being
 * submitted goes; past its group's cap the group's oldest such session goes; with the table full, the oldest
 * such session of the group that holds the most sessions goes. So a newcomer is never refused because others
 * hold the table; a group can only lose its own sessions to its own requests, or to newcomers while it holds
 * the most. 429 only when every session the visitor (or its group) holds is being submitted, 503 only when
 * every session in the table is.
 */
export class SessionTable {
  constructor({ max, perClient, perGroup, now = Date.now, log = () => {} }) {
    this.max = max;
    this.perClient = perClient;
    this.perGroup = perGroup;
    this.now = now;
    this.log = log;
    this.map = new Map(); // id -> session (with .client, .group, .expiresAt, .inFlight)
    this.byClient = new Map(); // client -> Set(id)
    this.byGroup = new Map(); // group -> Set(id)
  }

  get size() {
    this.prune();
    return this.map.size;
  }

  /** Drops expired sessions from the front (creation order = expiry order); bounded by how many expired. */
  prune() {
    const t = this.now();
    for (const [id, s] of this.map) {
      if (s.expiresAt > t) break;
      this.delete(id);
    }
  }

  get(id) {
    const s = this.map.get(id);
    if (!s) return undefined;
    if (s.expiresAt <= this.now()) {
      this.delete(id);
      return undefined;
    }
    return s;
  }

  has(id) {
    return this.get(id) !== undefined;
  }

  values() {
    this.prune();
    return this.map.values();
  }

  /** The ids of `client`'s sessions not submitted yet (open: neither used nor being submitted), oldest first. */
  waitingOf(client) {
    this.prune();
    const out = [];
    for (const id of this.byClient.get(client) ?? []) {
      const s = this.map.get(id);
      if (s && !s.used && !s.inFlight) out.push(id);
    }
    return out;
  }

  add(id, s) {
    this.map.set(id, s);
    for (const [index, k] of [[this.byClient, s.client], [this.byGroup, s.group]]) {
      let set = index.get(k);
      if (!set) index.set(k, (set = new Set()));
      set.add(id);
    }
  }

  delete(id) {
    const s = this.map.get(id);
    if (!s) return false;
    this.map.delete(id);
    for (const [index, k] of [[this.byClient, s.client], [this.byGroup, s.group]]) {
      const set = index.get(k);
      set?.delete(id);
      if (set && !set.size) index.delete(k);
    }
    return true;
  }

  count(client, group) {
    this.prune();
    return { client: this.byClient.get(client)?.size ?? 0, group: this.byGroup.get(group)?.size ?? 0, all: this.map.size };
  }

  /** The oldest session among `ids` that is not being submitted, or null. */
  oldestIdle(ids) {
    for (const id of ids ?? []) if (!this.map.get(id)?.inFlight) return id;
    return null;
  }

  /**
   * Room for one more session of `client` in `group` (see the class comment). `dryRun`: only throw when there
   * would be none, evicting nothing (prepare asks before its simulations, then makes room for real).
   */
  makeRoom(client, group, { dryRun = false } = {}) {
    this.prune();
    const evict = (id, why) => {
      if (dryRun) return;
      const s = this.map.get(id);
      this.delete(id);
      this.log(`session of ${s.client} evicted: ${why}`);
    };
    const mine = [...(this.byClient.get(client) ?? [])];
    const ours = [...(this.byGroup.get(group) ?? [])];
    let freed = new Set();
    if (mine.length >= this.perClient) {
      const idle = mine.filter((id) => !this.map.get(id).inFlight);
      const need = mine.length - this.perClient + 1;
      if (idle.length < need) throw new HttpError(429, 'TooManySessions', `this address already has ${mine.length} landings being submitted; wait for them to finish`, { retryAfterSec: 10 });
      for (const id of idle.slice(0, need)) {
        freed.add(id);
        evict(id, `more than ${this.perClient} open for that address`);
      }
    }
    const left = ours.filter((id) => !freed.has(id));
    if (left.length >= this.perGroup) {
      const idle = left.filter((id) => !this.map.get(id).inFlight);
      const need = left.length - this.perGroup + 1;
      if (idle.length < need) throw new HttpError(429, 'TooManySessions', `this network (${group}) already has ${left.length} landings being submitted; wait for them to finish`, { retryAfterSec: 10 });
      for (const id of idle.slice(0, need)) {
        freed.add(id);
        evict(id, `more than ${this.perGroup} open for its network ${group}`);
      }
    }
    if (this.map.size - freed.size < this.max) return;
    // the table is full: the group holding the most sessions gives up its oldest idle one
    let pick = null;
    let most = -1;
    for (const [g, ids] of this.byGroup) {
      const n = [...ids].filter((id) => !freed.has(id)).length;
      if (n <= most) continue;
      const id = this.oldestIdle([...ids].filter((x) => !freed.has(x)));
      if (id === null) continue;
      pick = id;
      most = n;
    }
    if (pick === null) {
      throw new HttpError(503, 'Busy', `every one of the ${this.max} open landings of this instance is being submitted; nothing to sign yet: try again in 10s`, { retryAfterSec: 10, limit: 'sessions' });
    }
    evict(pick, `the table of ${this.max} was full and its network held the most open landings`);
  }
}

/** Counter keys (bucket and caller) the limiter keeps at most (each holds at most its limit's count of times). */
export const LIMITER_MAX_KEYS = 200_000;
/** Times kept per key when a hit names no limit. */
const MAX_HITS_PER_KEY = 4096;

/**
 * Sliding-window counters, keyed by bucket and caller. Memory is bounded: a key keeps at most its limit's
 * count of times (one more hit drops the oldest: a key at its limit stays at it, however many requests come),
 * a new key is stored only while every bucket counted with it (its group's) is under its limit (takeAll and
 * hitAll), and at most `maxKeys` keys are kept (takeAll then answers 503 for a caller it has not seen, and an
 * uncounted refusal is not stored). Pruning is incremental: each request looks at a few keys (pruneSome), so the work per
 * request is bounded whatever the number of keys, and every key is looked at again after about (keys / budget)
 * requests.
 */
export class RateLimiter {
  constructor(now = Date.now, { maxKeys = LIMITER_MAX_KEYS } = {}) {
    this.now = now;
    this.maxKeys = maxKeys;
    this.hits = new Map();
    this.cursor = null;
  }
  take(bucket, key, limit, what) {
    this.takeAll([[bucket, key, limit, what]]);
  }
  /** Throws the 429 take() would, without taking anything. `what` words the refusal (default: the bucket). */
  check(bucket, key, [max, windowMs], what = null) {
    const t = this.now();
    const k = `${bucket}|${key}`;
    const list = this.hits.get(k);
    let i = 0;
    if (list) {
      while (i < list.length && list[i] <= t - windowMs) i++;
      if (i) list.splice(0, i);
    }
    const n = list?.length ?? 0;
    if (n >= max) {
      // the oldest hit in the window leaves it first: then one more fits
      const retryAfterSec = Math.max(1, Math.ceil((list[n - max] + windowMs - t) / 1000));
      throw new HttpError(429, 'RateLimited', `${what ?? `too many requests (${bucket})`}; try again in ${retryAfterSec}s`, { retryAfterSec, bucket });
    }
  }
  /** How many hits this bucket and key had in the last windowMs (takes nothing). */
  used(bucket, key, windowMs) {
    const list = this.hits.get(`${bucket}|${key}`);
    if (!list) return 0;
    const from = this.now() - windowMs;
    let n = 0;
    for (let i = list.length - 1; i >= 0 && list[i] > from; i--) n++;
    return n;
  }
  /** Takes one from every [bucket, key, limit, what] or, when any is full, from none (its 429). */
  takeAll(list) {
    for (const [bucket, key, limit, what] of list) this.check(bucket, key, limit, what);
    const fresh = list.filter(([bucket, key]) => !this.hits.has(`${bucket}|${key}`)).length;
    if (fresh && this.hits.size + fresh > this.maxKeys) {
      throw new HttpError(503, 'Busy', `the relayer is counting requests for ${this.hits.size} addresses and networks in the last hour, the most it keeps: nothing was done; try again in 60s`, { retryAfterSec: 60, limit: 'visitors' });
    }
    for (const [bucket, key, limit] of list) this.hit(bucket, key, limit);
  }
  /**
   * Counts one, whatever the limit (a refusal: the next check of this bucket sees it). At most `limit`'s count
   * of times is kept (the oldest goes): enough for check(), which only looks at the limit's count. Returns
   * false when it was not stored (a new key with the table full).
   */
  hit(bucket, key, limit = null) {
    const k = `${bucket}|${key}`;
    let list = this.hits.get(k);
    if (!list) {
      if (this.hits.size >= this.maxKeys) return false;
      this.hits.set(k, (list = []));
    }
    list.push(this.now());
    const keep = limit ? limit[0] : MAX_HITS_PER_KEY;
    if (list.length > keep) list.splice(0, list.length - keep);
    return true;
  }
  /** Whether [bucket, key] has its limit's count of hits in the window already (takes nothing). */
  full(bucket, key, [max, windowMs]) {
    return this.used(bucket, key, windowMs) >= max;
  }
  /**
   * hit() for each [bucket, key, limit] (refusals: counted, never refused here), unless one of them is at its
   * limit already: then nothing is stored. So a caller at a limit stays at it, and the keys a group's visitors
   * can create in a window are at most the group's limit, however many of its requests were let in before
   * any of them was counted (bodies read concurrently). Returns whether it counted.
   */
  hitAll(list) {
    if (list.some(([bucket, key, limit]) => limit && this.full(bucket, key, limit))) return false;
    for (const [bucket, key, limit] of list) this.hit(bucket, key, limit);
    return true;
  }
  /** Takes back the newest hit (a landing that took its tokens but was never sent). */
  unhit(bucket, key) {
    const k = `${bucket}|${key}`;
    const list = this.hits.get(k);
    if (list?.length) list.pop();
  }
  /** Times stored in all (tests: memory). */
  stored() {
    let n = 0;
    for (const v of this.hits.values()) n += v.length;
    return n;
  }
  /**
   * Looks at up to `budget` keys (continuing where the last call stopped) and drops what is older than maxWindowMs:
   * a number, or a function of the key (`bucket|key`) when one bucket's window is longer than the others' (so a
   * day's limit does not keep every visitor's hourly counters for a day).
   */
  pruneSome(maxWindowMs, budget = 32) {
    const t = this.now();
    const windowOf = typeof maxWindowMs === 'function' ? maxWindowMs : () => maxWindowMs;
    for (let i = 0; i < budget && this.hits.size; i++) {
      this.cursor ??= this.hits.entries();
      const n = this.cursor.next();
      if (n.done) {
        this.cursor = null;
        continue;
      }
      const [k, v] = n.value;
      const windowMs = windowOf(k);
      let j = 0;
      while (j < v.length && v[j] <= t - windowMs) j++;
      if (j === v.length) this.hits.delete(k);
      else if (j) v.splice(0, j);
    }
  }
  /** Every key at once (tests). */
  prune(maxWindowMs) {
    this.cursor = null;
    this.pruneSome(maxWindowMs, this.hits.size + 1);
    this.cursor = null;
  }
}

/**
 * Slots between submit and the network accepting a landing (verification and the send queue): at most
 * `perClient` per visitor and `perGroup` per group at once. A submission over the cap waits for its own
 * visitor's or group's earlier one to finish (FIFO within them), it is never refused: what it waits for is
 * its own. Waiting submissions hold a session each, so they are bounded by the session caps.
 */
export class SlotGate {
  constructor({ perClient, perGroup }) {
    this.perClient = perClient;
    this.perGroup = perGroup;
    this.clients = new Map();
    this.groups = new Map();
    this.waiters = [];
  }
  fits(client, group) {
    return (this.clients.get(client) ?? 0) < this.perClient && (this.groups.get(group) ?? 0) < this.perGroup;
  }
  take(client, group) {
    this.clients.set(client, (this.clients.get(client) ?? 0) + 1);
    this.groups.set(group, (this.groups.get(group) ?? 0) + 1);
  }
  /** Submissions of `group` holding a slot or waiting for one. */
  load(group) {
    return (this.groups.get(group) ?? 0) + this.waiters.filter((w) => w.group === group).length;
  }
  waiting(group) {
    return this.waiters.filter((w) => w.group === group).length;
  }
  acquire(client, group) {
    if (this.fits(client, group) && !this.waiters.some((w) => w.client === client || w.group === group)) {
      this.take(client, group);
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiters.push({ client, group, resolve }));
  }
  release(client, group) {
    const dec = (m, k) => {
      const n = (m.get(k) ?? 1) - 1;
      if (n > 0) m.set(k, n);
      else m.delete(k);
    };
    dec(this.clients, client);
    dec(this.groups, group);
    for (let i = 0; i < this.waiters.length; ) {
      const w = this.waiters[i];
      // the first waiter of a visitor or group goes first: a later one of the same never overtakes it
      const earlier = this.waiters.slice(0, i).some((x) => x.client === w.client || x.group === w.group);
      if (!earlier && this.fits(w.client, w.group)) {
        this.waiters.splice(i, 1);
        this.take(w.client, w.group);
        w.resolve();
      } else i++;
    }
  }
}
