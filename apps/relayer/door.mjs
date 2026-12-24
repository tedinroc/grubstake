// What keeps one party's traffic from taking the relayer's single event loop: every connection and every
// request is counted against its visitor (an IPv4 address or an IPv6 /64) and, for IPv6, its /48, before any
// work is done for it.
//
// - Connections (frontDoor): the listening socket hands a new connection to the HTTP server only while its
//   visitor and group are under their open-connection caps and their new-connection rates, and are not
//   blocked; otherwise it is closed before a byte of it is read (pauseOnConnect). A blocked address is also
//   put in the listening socket's BlockList, so the next connection from it is closed before any JavaScript
//   runs for it.
// - Requests (RequestGuard): each request takes a token from its visitor's bucket (and its /48's). A visitor
//   (or /48) out of tokens is blocked for a while (30 s, doubling on each repeat within 30 minutes, at most
//   15 minutes) and the connection it used is closed at once, so the requests it pipelined behind are never
//   answered. API requests in progress (reading a body, waiting on the network) are capped per visitor and
//   per /48 as well. The page's own files (answered from memory) take their tokens from a second, larger
//   pair of buckets, so reloading the page or switching its language never uses up the API's tokens; past
//   those, the visitor is blocked just the same.
// A browser loading the page makes about two dozen requests for its files and a few for the API over a few
// connections; the defaults leave it many reloads of that. Behind a trusted proxy (TRUST_PROXY) the
// connections are the proxy's: the request limits then count the client address it forwards and answer 429
// instead of closing anything, no BlockList is kept (a blocked visitor key that is, or contains, the proxy's own
// address would otherwise close every visitor's connections), and the proxy must cap connections per client
// itself.
import net from 'node:net';

/** [burst, per second]: a token bucket's size and refill rate. */
export const CONNECT_RATE_PER_CLIENT = Object.freeze([16, 0.5]);
export const CONNECT_RATE_PER_GROUP = Object.freeze([32, 1]);
export const REQUEST_RATE_PER_CLIENT = Object.freeze([120, 2]);
export const REQUEST_RATE_PER_GROUP = Object.freeze([240, 4]);
/**
 * The page's files (GET or HEAD of a path in the static table, and /healthz): answered from memory, so they have
 * buckets of their own, large enough for more than 20 quick reloads of the page (about 25 files each) at once.
 */
export const STATIC_RATE_PER_CLIENT = Object.freeze([600, 10]);
export const STATIC_RATE_PER_GROUP = Object.freeze([1200, 20]);
/** API requests in progress at once per visitor / per /48. */
export const IN_PROGRESS_PER_CLIENT = 8;
export const IN_PROGRESS_PER_GROUP = 16;
/** A visitor (or /48) out of request tokens is blocked this long, doubled on each repeat within REPEAT_WINDOW_MS, at most BLOCK_MAX_MS. */
export const BLOCK_MS = 30_000;
export const BLOCK_MAX_MS = 15 * 60_000;
export const REPEAT_WINDOW_MS = 30 * 60_000;
/** Keys a bucket table keeps at most; past it new keys share one bucket ("?overflow"). */
export const BUCKET_MAX_KEYS = 200_000;
/** The BlockList is rebuilt this long after the earliest block in it ends (a timer: no traffic is needed). */
export const REBUILD_MARGIN_MS = 250;

/**
 * Token buckets keyed by string. take(key, [burst, perSec]) takes one token and says whether there was one.
 * A bucket that has filled up again is the same as none: such entries are dropped a few at a time on every
 * take (amortized), so memory follows the keys that were busy lately. Past maxKeys, a new key shares the
 * bucket "?overflow" (so a party with more addresses than that shares one bucket, and nobody is refused for
 * the table being full by keys that are not theirs only while it is).
 */
export class TokenBuckets {
  constructor({ now = Date.now, maxKeys = BUCKET_MAX_KEYS } = {}) {
    this.now = now;
    this.maxKeys = maxKeys;
    this.map = new Map(); // key -> { tokens, at, rate }
    this.cursor = null;
  }
  level(key, [burst, perSec]) {
    const b = this.map.get(key);
    if (!b) return burst;
    return Math.min(burst, b.tokens + ((this.now() - b.at) / 1000) * perSec);
  }
  take(key, rate) {
    this.pruneSome(4);
    let k = key;
    if (!this.map.has(k) && this.map.size >= this.maxKeys) k = '?overflow';
    const [burst] = rate;
    const tokens = this.level(k, rate);
    if (tokens < 1) {
      this.map.set(k, { tokens, at: this.now(), rate });
      return false;
    }
    this.map.set(k, { tokens: Math.min(burst, tokens) - 1, at: this.now(), rate });
    return true;
  }
  /** Seconds until `key` has a token again. */
  waitSec(key, rate) {
    const [, perSec] = rate;
    return Math.max(1, Math.ceil((1 - this.level(key, rate)) / perSec));
  }
  pruneSome(budget) {
    for (let i = 0; i < budget && this.map.size; i++) {
      this.cursor ??= this.map.entries();
      const n = this.cursor.next();
      if (n.done) {
        this.cursor = null;
        continue;
      }
      const [k, b] = n.value;
      if (this.level(k, b.rate) >= b.rate[0]) this.map.delete(k);
    }
  }
}

/** A visitor key ("a.b.c.d", "a:b:c:d::/64") or group ("a:b:c::/48") -> BlockList rules ([method, ...args]); none for "?..." keys. */
export function blockRules(key) {
  if (net.isIPv4(key)) return [['addAddress', key, 'ipv4'], ['addSubnet', `::ffff:${key}`, 128, 'ipv6']];
  const m = /^([0-9a-f:]+)::\/(64|48)$/.exec(key);
  if (m) return [['addSubnet', `${m[1]}::`, Number(m[2]), 'ipv6']];
  return [];
}

/**
 * Blocked visitors and groups: block(key) for BLOCK_MS, doubled for each repeat within REPEAT_WINDOW_MS, at most
 * BLOCK_MAX_MS. blocked(key) says whether it is. `server`: a net.Server whose BlockList is kept to the blocked
 * keys (rebuilt when one is added or one ends; Node closes a listed address's connection before any JavaScript
 * runs for it, so no 'connection' event would ever say that a block ended: a timer rebuilds the list when the
 * earliest block ends, REBUILD_MARGIN_MS after). At most maxKeys blocks at once (past it a new block is not
 * recorded: the request buckets still hold that key back).
 */
export class Penalties {
  constructor({ now = Date.now, log = () => {}, baseMs = BLOCK_MS, maxMs = BLOCK_MAX_MS, repeatMs = REPEAT_WINDOW_MS, maxKeys = 10_000 } = {}) {
    this.now = now;
    this.log = log;
    this.baseMs = baseMs;
    this.maxMs = maxMs;
    this.repeatMs = repeatMs;
    this.maxKeys = maxKeys;
    this.until = new Map(); // key -> ms
    this.strikes = new Map(); // key -> { n, last }
    this.servers = [];
    this.listeners = []; // called with each key blocked (the front door closes that key's open connections)
    this.nextRebuild = Infinity;
    this.lastRebuild = -Infinity;
    this.dirty = false;
    this.timer = null; // the next rebuild (schedule): unref'd, so it never keeps a process alive
  }
  attach(server) {
    this.servers.push(server);
    this.rebuild();
  }
  /** `fn(key)` on every new block. */
  onBlock(fn) {
    this.listeners.push(fn);
  }
  blocked(key) {
    const u = this.until.get(key);
    if (u === undefined) return false;
    if (u > this.now()) return true;
    this.until.delete(key);
    return false;
  }
  /** Blocks `key`; returns how long (ms), or 0 when it was blocked already or the table is full. */
  block(key, why = '') {
    if (this.blocked(key)) return 0;
    const t = this.now();
    if (this.until.size >= this.maxKeys) {
      this.prune();
      if (this.until.size >= this.maxKeys) return 0;
    }
    if (this.strikes.size >= 4 * this.maxKeys) for (const [k, s] of this.strikes) if (t - s.last > this.repeatMs) this.strikes.delete(k);
    const s = this.strikes.get(key);
    const n = s && t - s.last <= this.repeatMs ? s.n + 1 : 1;
    if (s || this.strikes.size < 4 * this.maxKeys) this.strikes.set(key, { n, last: t });
    const ms = Math.min(this.maxMs, this.baseMs * 2 ** (n - 1));
    this.until.set(key, t + ms);
    this.log(`${key} blocked for ${Math.round(ms / 1000)} s${why ? `: ${why}` : ''}`);
    this.dirty = true;
    this.tick();
    if (this.dirty) this.schedule(); // rebuilt at most once a second: the timer does it if no connection comes
    for (const fn of this.listeners) fn(key);
    return ms;
  }
  prune() {
    const t = this.now();
    for (const [k, u] of this.until) if (u <= t) this.until.delete(k);
  }
  /** The listening sockets' BlockList, from the blocks in force. */
  rebuild() {
    this.lastRebuild = this.now();
    this.dirty = false;
    if (!this.servers.length) return;
    this.prune();
    const list = new net.BlockList();
    let next = Infinity;
    for (const [k, u] of this.until) {
      for (const [method, ...args] of blockRules(k)) list[method](...args);
      next = Math.min(next, u);
    }
    for (const s of this.servers) s.blockList = list;
    this.nextRebuild = next;
    this.schedule();
  }
  /**
   * Rebuilds the BlockList when a block was added (at most once a second: until then the JavaScript check
   * closes that address's connections) or the earliest block has ended. Called on blocks, on connections and by
   * the timer (schedule).
   */
  tick() {
    const t = this.now();
    if ((this.dirty && t - this.lastRebuild >= 1000) || t >= this.nextRebuild) this.rebuild();
  }
  /**
   * The timer for the next rebuild: when the earliest block ends (or, for a block not yet in the list, a second
   * after the last rebuild), plus REBUILD_MARGIN_MS. Without it, an address whose block has ended stays in the
   * BlockList until some other connection arrives: its own are closed before any JavaScript runs for them.
   */
  schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.servers.length) return;
    const at = Math.min(this.nextRebuild, this.dirty ? this.lastRebuild + 1000 : Infinity);
    if (!Number.isFinite(at)) return;
    const delay = Math.min(2 ** 31 - 1, Math.max(0, at - this.now()) + REBUILD_MARGIN_MS);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.tick();
      if (!this.timer) this.schedule(); // a clock that did not move (tests): try again later
    }, delay);
    this.timer.unref?.();
  }
}

/**
 * Per-request limits for the HTTP handler: request(visitor, group, kind) takes a token from the visitor's bucket
 * and (IPv6) its /48's; when one is empty, returns { key, retryAfterSec, why } (the key that ran out) after
 * blocking that key, else null (it also returns the block for a visitor or group blocked already). `kind`
 * 'static' (the page's files, answered from memory) takes from a second pair of buckets (staticPerClient,
 * staticPerGroup), so loading the page never spends the API's tokens; a block stops both kinds.
 * enter(visitor, group) for an API request: { leave() } or null when that visitor or /48 has its most in
 * progress.
 */
export class RequestGuard {
  constructor({
    now = Date.now,
    penalties,
    perClient = REQUEST_RATE_PER_CLIENT,
    perGroup = REQUEST_RATE_PER_GROUP,
    staticPerClient = STATIC_RATE_PER_CLIENT,
    staticPerGroup = STATIC_RATE_PER_GROUP,
    inProgressPerClient = IN_PROGRESS_PER_CLIENT,
    inProgressPerGroup = IN_PROGRESS_PER_GROUP,
  } = {}) {
    this.now = now;
    this.penalties = penalties ?? new Penalties({ now });
    this.buckets = new TokenBuckets({ now });
    this.staticBuckets = new TokenBuckets({ now });
    this.perClient = perClient;
    this.perGroup = perGroup;
    this.staticPerClient = staticPerClient;
    this.staticPerGroup = staticPerGroup;
    this.inProgressPerClient = inProgressPerClient;
    this.inProgressPerGroup = inProgressPerGroup;
    this.busy = new Map(); // key -> API requests in progress
  }
  request(visitor, group, kind = 'api') {
    const p = this.penalties;
    for (const k of group === visitor ? [visitor] : [visitor, group]) {
      if (p.blocked(k)) return { key: k, retryAfterSec: Math.max(1, Math.ceil((p.until.get(k) - this.now()) / 1000)), why: 'blocked' };
    }
    const page = kind === 'static';
    const buckets = page ? this.staticBuckets : this.buckets;
    const [perClient, perGroup] = page ? [this.staticPerClient, this.staticPerGroup] : [this.perClient, this.perGroup];
    const checks = group === visitor ? [[visitor, perClient]] : [[visitor, perClient], [group, perGroup]];
    for (const [k, rate] of checks) {
      if (buckets.take(k, rate)) continue;
      const why = `more than ${rate[0]} ${page ? 'page-file ' : ''}requests at once or ${rate[1]} a second from ${k === visitor ? 'that address' : 'that network'}`;
      const ms = p.block(k, why);
      return { key: k, retryAfterSec: Math.max(1, Math.ceil((ms || buckets.waitSec(k, rate) * 1000) / 1000)), why };
    }
    return null;
  }
  enter(visitor, group) {
    const keys = group === visitor ? [[visitor, this.inProgressPerClient]] : [[visitor, this.inProgressPerClient], [group, this.inProgressPerGroup]];
    if (keys.some(([k, cap]) => (this.busy.get(k) ?? 0) >= cap)) return null;
    for (const [k] of keys) this.busy.set(k, (this.busy.get(k) ?? 0) + 1);
    let open = true;
    return {
      leave: () => {
        if (!open) return;
        open = false;
        for (const [k] of keys) {
          const n = (this.busy.get(k) ?? 1) - 1;
          if (n > 0) this.busy.set(k, n);
          else this.busy.delete(k);
        }
      },
    };
  }
}

/**
 * The listening socket in front of `httpServer`: a net.Server (pauseOnConnect) whose connections are handed to
 * the HTTP server only while their visitor and group are not blocked, under their open-connection caps
 * (perClient, perGroup, max in all) and under their new-connection rates (connectPerClient, connectPerGroup:
 * [burst, per second]); otherwise closed before anything is read. `keyOf(address)` -> visitor key, `groupOf`
 * -> its group. When a visitor or group is blocked (penalties), its open connections are closed at once.
 * `trustProxy`: every connection is the proxy's, so only `max` applies (blocks close nothing, and the listening
 * socket gets no BlockList: the request guard answers a blocked visitor 429). Returns
 * { server (listen on it), open (counts by key, tests), sockets, penalties }.
 */
export function frontDoor(httpServer, {
  keyOf,
  groupOf,
  penalties = new Penalties(),
  perClient = 16,
  perGroup = 32,
  max = 1024,
  connectPerClient = CONNECT_RATE_PER_CLIENT,
  connectPerGroup = CONNECT_RATE_PER_GROUP,
  trustProxy = false,
  now = Date.now,
  log = () => {},
  addressOf = (socket) => socket.remoteAddress,
} = {}) {
  const open = new Map();
  const sockets = new Map(); // key -> its open connections
  const buckets = new TokenBuckets({ now });
  const server = net.createServer({ pauseOnConnect: true });
  server.maxConnections = max;
  // behind a trusted proxy every connection comes from the proxy: listing a blocked visitor key there would shut
  // out everyone whenever that key is (or its /64 or /48 contains) the proxy's own address
  if (!trustProxy) penalties.attach(server);
  // a key blocked: its other open connections close too, before Node reads what they hold (requests pipelined on
  // them would each be parsed, even after the connection closed)
  if (!trustProxy) {
    penalties.onBlock((key) => {
      for (const socket of sockets.get(key) ?? []) socket.destroy();
    });
  }
  server.on('connection', (socket) => {
    penalties.tick();
    if (trustProxy) {
      httpServer.emit('connection', socket);
      socket.resume();
      return;
    }
    const visitor = keyOf(addressOf(socket));
    const group = groupOf(visitor);
    const keys = group === visitor ? [[visitor, perClient, connectPerClient]] : [[visitor, perClient, connectPerClient], [group, perGroup, connectPerGroup]];
    let why = null;
    if (keys.some(([k]) => penalties.blocked(k))) why = 'blocked';
    else if (keys.some(([k, cap]) => (open.get(k) ?? 0) >= cap)) why = `${perClient} open from that address or ${perGroup} from its network already`;
    else if (!keys.every(([k, , rate]) => buckets.level(k, rate) >= 1)) why = `more than ${connectPerClient[0]} new connections at once or ${connectPerClient[1]} a second from that address (${connectPerGroup[0]} or ${connectPerGroup[1]} from its network)`;
    if (why) {
      if (why !== 'blocked') log(`connection from ${visitor} closed: ${why}`);
      socket.destroy();
      return;
    }
    for (const [k, , rate] of keys) {
      buckets.take(k, rate);
      open.set(k, (open.get(k) ?? 0) + 1);
      if (!sockets.has(k)) sockets.set(k, new Set());
      sockets.get(k).add(socket);
    }
    socket.once('close', () => {
      for (const [k] of keys) {
        const n = (open.get(k) ?? 1) - 1;
        if (n > 0) open.set(k, n);
        else open.delete(k);
        const set = sockets.get(k);
        set?.delete(socket);
        if (!set?.size) sockets.delete(k);
      }
    });
    httpServer.emit('connection', socket);
    socket.resume();
  });
  return { server, open, sockets, penalties, buckets };
}
