// Grubstake public demo (Stellar testnet only): the Worker in front of the relayer container.
//
// A request's path: the Pages project (functions/[[path]].js, which sets X-Forwarded-For to the visitor's
// address) -> service binding -> this Worker -> the one Durable Object named "relayer" -> its container, port
// 8787, where apps/relayer/server.mjs serves both the page (apps/web) and the JSON API.
//
// This Worker has no public address of its own: workers_dev and preview_urls are off and it has no routes, so the
// only way in is the Pages project's service binding. A container has no inbound network path except through its
// Durable Object. The relayer therefore trusts exactly one proxy hop (TRUST_PROXY=1): the X-Forwarded-For entry
// the Pages Function wrote.
//
// The relayer keeps its sessions, per-visitor limits and send queues in memory, so there is exactly one container
// (max_instances 1, one object name). The cron trigger renews its inactivity timeout every 5 minutes, so it stays
// up between visits; a stopped or crashed container is started again by the next request or cron tick.
import { DurableObject } from 'cloudflare:workers';
import { PORT, containerEnv, json, notFound, starting, visitorKey } from './edge.js';

const OBJECT_NAME = 'relayer';
const LOCATION_HINT = 'enam'; // next to testnet Horizon (us-east-1) and the container's region (ENAM)
const INACTIVITY_MS = 6 * 60 * 60 * 1000; // the most setInactivityTimeout accepts
const READY_MS = 30_000; // how long a start may take before visitors are told to come back
const RESTART_BACKOFF_MS = 30_000; // a container that stopped sooner than this after its start is not started again yet
const STOP_GRACE_MS = 120_000; // /__ops/restart: SIGTERM, then this long to finish landings in flight, then destroy
const INSTANCE = 'basic'; // used only if the application is ever re-created with the durable_object policy
// One address, as the Pages Function writes it (CF-Connecting-IP: IPv4 or IPv6, never a list).
const ONE_ADDRESS = /^[0-9A-Fa-f.:]{2,45}$/;

const relayer = (env) => env.RELAYER.getByName(OBJECT_NAME, { locationHint: LOCATION_HINT });

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/**
 * Operator endpoints answer only to `Authorization: Bearer <OPS_TOKEN>`. Anyone else's /__ops/ request goes on to
 * the relayer like any other path (its own 404, with its headers), so it cannot be told apart from an unknown path.
 */
async function authorized(request, env) {
  if (typeof env.OPS_TOKEN !== 'string' || env.OPS_TOKEN.length < 32) return false;
  const [got, want] = await Promise.all([sha256(request.headers.get('authorization') ?? ''), sha256(`Bearer ${env.OPS_TOKEN}`)]);
  return crypto.subtle.timingSafeEqual(got, want);
}

async function ops(request, env, url) {
  if (url.pathname === '/__ops/status' && request.method === 'GET') return json(200, await relayer(env).status());
  if (url.pathname === '/__ops/restart' && request.method === 'POST') return json(200, await relayer(env).restart());
  if (url.pathname === '/__ops/probe' && request.method === 'POST') {
    // One API request to the relayer as if from `ip` (documentation ranges only): check.mjs --limits uses it to
    // show that the relayer counts the address the edge writes, not one shared address.
    const { ip } = await request.json().catch(() => ({}));
    if (!/^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$|^2001:db8:/i.test(String(ip))) return json(400, { error: 'ip must be in a documentation range', code: 'BadIp' });
    return json(200, await relayer(env).probe(ip));
  }
  return notFound();
}

export class GrubstakeRelayer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.starting = null;
    this.lastStart = 0;
    this.lastError = null;
    // After a Worker deploy this object starts again without an inactivity timeout, and without one the platform
    // stops the container soon after the object goes idle: set it before anything else runs.
    if (ctx.container?.running) {
      ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(INACTIVITY_MS).catch((e) => console.error(`setInactivityTimeout: ${e?.message ?? e}`)));
    }
  }

  /** Resolves once the relayer answers GET /healthz with 200; starts the container when it is not running. */
  ready() {
    if (this.ctx.container.running && !this.starting) return Promise.resolve();
    this.starting ??= this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async start() {
    const c = this.ctx.container;
    if (!c.running) {
      this.lastStart ||= (await this.ctx.storage.get('lastStart')) ?? 0;
      const since = Date.now() - this.lastStart;
      if (since < RESTART_BACKOFF_MS) {
        throw Object.assign(new Error(`the container stopped ${Math.round(since / 1000)}s after its last start; waiting before the next`), { retryAfterSec: Math.ceil((RESTART_BACKOFF_MS - since) / 1000) });
      }
      const options = { env: containerEnv(this.env), enableInternet: true };
      if (c.images) Object.assign(options, { image: c.images.relayer, instance: INSTANCE }); // durable_object policy only
      this.lastStart = Date.now();
      await this.ctx.storage.put('lastStart', this.lastStart);
      c.start(options);
      console.log('relayer container: starting');
    }
    await c.setInactivityTimeout(INACTIVITY_MS);
    const deadline = Date.now() + READY_MS;
    for (let wait = 100; ; wait = Math.min(wait * 2, 1000)) {
      try {
        // GET /healthz: answered from memory by the relayer (no upstream request), 200 once it listens
        const r = await c.getTcpPort(PORT).fetch('http://container/healthz');
        if (r.ok) {
          this.lastError = null;
          return;
        }
      } catch {
        // not listening yet
      }
      if (!c.running) {
        this.lastError = 'the container stopped while starting; its log says why (a missing or wrong relayer key stops it at once)';
        throw Object.assign(new Error(this.lastError), { retryAfterSec: 30 });
      }
      if (Date.now() > deadline) throw Object.assign(new Error(`the relayer did not answer within ${READY_MS / 1000}s of its start`), { retryAfterSec: 15 });
      await scheduler.wait(wait);
    }
  }

  async fetch(request) {
    try {
      await this.ready();
    } catch (e) {
      console.error(`relayer container: ${e?.message ?? e}`);
      return starting(request, e?.retryAfterSec ?? 30);
    }
    const url = new URL(request.url);
    try {
      return await this.ctx.container.getTcpPort(PORT).fetch(new Request(`http://container${url.pathname}${url.search}`, request));
    } catch (e) {
      console.error(`relayer container: ${request.method} ${url.pathname}: ${e?.message ?? e}`);
      // The request may have reached the relayer before the connection broke: for a submission that means the
      // landing may or may not have been sent, so this answer does not say `sent: false`.
      return json(502, { error: 'the relayer stopped answering this request (it may be restarting); if this was a submission, look the landing up before trying again', code: 'RelayerUnavailable' });
    }
  }

  /** Cron: keep the container up and its inactivity timeout renewed; log what /api/config says. */
  async keepWarm() {
    try {
      await this.ready();
      await this.ctx.container.setInactivityTimeout(INACTIVITY_MS);
      const r = await this.ctx.container.getTcpPort(PORT).fetch('http://container/api/config');
      if (!r.ok) {
        console.error(`health: /api/config answered ${r.status}`);
        return;
      }
      const body = await r.json();
      if (body?.price?.source === 'fallback') console.warn('health: the fee uses the fixed fallback XLM price (the mainnet order book could not be read)');
      if (body?.practice?.available === false) console.warn(`health: no one-click Circle transfers now (${body.practice.reason}; empty: the practice wallet needs test USDC or ETH)`);
    } catch (e) {
      console.error(`health: ${e?.message ?? e}`);
    }
  }

  async status() {
    const c = this.ctx.container;
    const out = { running: c.running, lastStart: this.lastStart ? new Date(this.lastStart).toISOString() : null, lastError: this.lastError };
    if (!c.running) return out;
    try {
      const h = await c.getTcpPort(PORT).fetch('http://container/healthz');
      out.health = { status: h.status, ...(await h.json().catch(() => ({}))) };
    } catch (e) {
      out.health = { error: String(e?.message ?? e) };
    }
    try {
      const r = await c.getTcpPort(PORT).fetch('http://container/api/config');
      const body = r.ok ? await r.json() : null;
      out.config = { status: r.status, relayer: body?.relayer ?? null, instances: body?.instances ? Object.fromEntries(Object.entries(body.instances).map(([k, v]) => [k, v.relayer])) : null, price: body?.price?.source ?? null };
    } catch (e) {
      out.config = { error: String(e?.message ?? e) };
    }
    try {
      // where the container runs (Cloudflare colo), read from inside it
      const p = await c.exec(['node', '-e', "fetch('https://www.cloudflare.com/cdn-cgi/trace').then((r) => r.text()).then((t) => console.log((t.match(/colo=(\\w+)/) || [])[1] || '?'))"]);
      out.containerColo = new TextDecoder().decode((await p.output()).stdout).trim();
    } catch (e) {
      out.containerColo = `unknown (${e?.message ?? e})`;
    }
    return out;
  }

  /** One API request (GET /api/config: it takes one of the visitor's API request tokens) as if from `ip`. */
  async probe(ip) {
    await this.ready();
    const r = await this.ctx.container.getTcpPort(PORT).fetch('http://container/api/config', { headers: { 'x-forwarded-for': ip } });
    return { ip, status: r.status };
  }

  /** Graceful restart: SIGTERM (the relayer finishes landings in flight), then destroy after STOP_GRACE_MS. */
  async restart() {
    const c = this.ctx.container;
    let how = 'was not running';
    if (c.running) {
      c.signal(15);
      const stopped = await Promise.race([c.monitor().then(() => true, () => true), scheduler.wait(STOP_GRACE_MS).then(() => false)]);
      how = stopped ? 'stopped after SIGTERM' : `destroyed after ${STOP_GRACE_MS / 1000}s`;
      if (!stopped) await c.destroy('restart: did not stop in time');
    }
    this.lastStart = 0;
    await this.ctx.storage.put('lastStart', 0);
    await this.ready();
    return { restarted: true, how, at: new Date().toISOString() };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/__ops/') && (await authorized(request, env))) return ops(request, env, url);
    const ip = request.headers.get('x-forwarded-for') ?? '';
    if (!ONE_ADDRESS.test(ip)) return json(400, { error: 'this request carries no client address: nothing was done', code: 'NoClientAddress' });
    // A coarse per-visitor ceiling at the edge (EDGE_LIMIT: 1,200 requests a minute, page files and API together;
    // a page load is about 25), so a flood from one address is refused before it reaches the Durable Object and the
    // container. Below it the relayer's own limits apply (API: 120 at once, then 2 a second; the page's files: 600
    // at once, then 10 a second).
    if (env.EDGE_LIMIT) {
      const { success } = await env.EDGE_LIMIT.limit({ key: visitorKey(ip) });
      if (!success) return json(429, { error: 'too many requests from this address: nothing was done; try again in 60s', code: 'RateLimited', limit: 'edge', retryAfterSec: 60 }, { 'retry-after': '60' });
    }
    const res = await relayer(env).fetch(request);
    const out = new Response(res.body, res);
    out.headers.set('strict-transport-security', 'max-age=31536000');
    return out;
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(relayer(env).keepWarm());
  },
};
