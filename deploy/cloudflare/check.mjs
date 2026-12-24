#!/usr/bin/env node
// Checks a deployed Grubstake demo from the outside, as any visitor reaches it. Nothing it does reaches a chain, except
// with --sign-first.
//
// Deposits signed in advance (/api/offer/...) are always checked (check-offers.mjs): on, the quotes and their amounts and
// that wrong offers are refused; off (SIGN_FIRST=0, or no contract pinned), that there is no such endpoint.
//
//   node deploy/cloudflare/check.mjs https://grubstake-demo.pages.dev
//   ... --ops <file>    also the operator checks; <file> holds one line "authorization: Bearer <token>"; they
//                       include the rehearsal keeper (KEEPER_IDLE_MIN in the Worker's containerEnv): on, and not
//                       failing, with a note line of what it last did
//   ... --practice      also that the demo's own Base Sepolia wallet can send a visitor test USDC now (/api/config:
//                       practice.available). It only reads: no burn is asked for
//   ... --sign-first [circle|rehearsal]   also one whole deposit signed in advance, as the page makes it, until it has
//                       arrived: circle (the default) burns 1 test USDC of the demo's Base Sepolia wallet, counts as one
//                       of this address's 2 practice transfers an hour and takes a few minutes; rehearsal uses the test
//                       token. Both use testnet XLM of the relayer accounts
//   ... --limits        (with --ops) shows that the relayer's per-visitor limits count the address Cloudflare saw:
//                       this machine's address runs out of API request tokens (and is blocked for about 30 s)
//                       while an address forged in X-Forwarded-For changes nothing, and another address is
//                       still served
//   ... --pin <file>    the deployment pin the relayer must serve (default apps/web/deployment.mjs; a local test
//                       of the image with npm run demo keys: .testnet/demo-deployment.mjs)
//
// Exit code 0 when every check passes. Lines starting "note" are not checks: the repository links may still be
// pending (stage.mjs --live without --repo) as long as the page shows its no-link wording everywhere.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadSdk, signFirstChecks } from './check-offers.mjs';

/** Removes every element whose opening tag matches `marker` (non-global), with its content. */
function dropMarked(html, marker) {
  for (;;) {
    const m = marker.exec(html);
    if (!m) return html;
    const tag = m[1].toLowerCase();
    const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
    re.lastIndex = m.index + m[0].length;
    let depth = 1;
    let end = -1;
    for (let t; (t = re.exec(html)); ) {
      depth += t[1] ? -1 : 1;
      if (depth === 0) {
        end = t.index + t[0].length;
        break;
      }
    }
    if (end < 0) return null; // unbalanced markup
    html = html.slice(0, m.index) + html.slice(end);
  }
}

/** The rehearsal keeper's status (/healthz keeper) in one line: the newest landing's age, its last look and landing. */
export function keeperNote(k, now = Date.now()) {
  const ago = (iso) => {
    const t = Date.parse(iso ?? '');
    return Number.isFinite(t) ? `${Math.max(0, Math.round((now - t) / 60_000))} min ago` : 'unknown';
  };
  const r = k.lastResult;
  const result = !r ? '' : r.outcome === 'landed' ? `landed ${r.hash} in ledger ${r.ledger} (${r.amount} TESTUSD)` : r.outcome === 'skipped' ? `skipped (${r.reason})` : `failed (${r.error ?? '?'})`;
  const look = k.lastRunAt && r ? `last look ${ago(k.lastRunAt)}: ${result}` : 'no look yet';
  const own = k.lastLanded ? `${ago(k.lastLanded.at)}, ${k.lastLanded.hash}` : 'none since the container started';
  return `newest rehearsal landing ${k.newestLandingAt ? ago(k.newestLandingAt) : 'unknown'}; ${look}; its own last landing: ${own}; next look ${k.nextCheckAt ?? '-'}; ${k.consecutiveFailures} failure(s) in a row${k.backoffUntil ? `, waiting until ${k.backoffUntil}` : ''}`;
}

const DROPPED = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);
/**
 * One request to the site at `base`: (path, init) => Response, with the whole body read. A connection dropped before or
 * within an answer (a kept one the server had just closed, an unsteady line) is asked once more, with a note; a second time
 * it throws. Everything this check sends may be repeated: it reads, asks for a quote, or hands over an offer, and the same
 * offer is one deposit.
 */
export function asker(base, { note = () => {}, fetchImpl = globalThis.fetch } = {}) {
  return async (path, init = {}) => {
    const ask = async () => {
      const r = await fetchImpl(base + path, { redirect: 'manual', signal: AbortSignal.timeout(60_000), ...init });
      const body = await r.arrayBuffer(); // here, so that a body cut off is asked for again like an answer that never came
      return new Response(init.method === 'HEAD' || [204, 205, 304].includes(r.status) ? null : body, { status: r.status, statusText: r.statusText, headers: r.headers });
    };
    try {
      return await ask();
    } catch (e) {
      if (!DROPPED.has(e?.cause?.code)) throw e;
      note(`the connection was dropped (${e.cause.code}) at ${init.method ?? 'GET'} ${path}; asked once more`);
      return ask();
    }
  };
}

/** What /healthz says about deposits signed in advance (offers), in one line. A restart loses the ones still waiting. */
export function offersNote(o) {
  const last = o.lastReason ? `, the last because of ${o.lastReason}` : '';
  return `${o.waiting} being worked on${o.waiting ? ' (a restart drops these until their page asks again)' : ''}; since the relayer started, a day back at most: ${o.arrived} arrived, ${o.failed} failed${last}`;
}

/**
 * The publish-time links of the served page (`html`), checked from the outside; `base` is the address this check
 * runs against. Returns [{ ok, what, detail } | { note, what }], in order:
 * - the page's own address (stage.mjs --live): og:url is an https site root, og:image is og.png at it, and, when
 *   `base` is https, og:url is `base` itself;
 * - the repository links (stage.mjs --repo): set (no placeholder, no pending text, no hidden linked variant), or,
 *   as a note, consistently pending: every repository placeholder sits in a hidden linked variant and the no-link
 *   wording is shown. Anything in between fails.
 */
export function publishChecks(html, base) {
  const out = [];
  const meta = (p) => new RegExp(`<meta property="${p}" content="([^"]*)">`).exec(html)?.[1] ?? null;
  const ogUrl = meta('og:url');
  const ogImage = meta('og:image');
  const shaped = !/LIVE_URL/.test(html) && /^https:\/\/[^/?#\s]+\/$/.test(ogUrl ?? '') && ogImage === `${ogUrl}og.png`;
  const https = /^https:\/\//.test(base);
  const here = !https || ogUrl === `${base.replace(/\/+$/, '')}/`;
  out.push({ ok: shaped && here, what: "the page's own address is set: og:url and og:image (deploy/cloudflare/stage.mjs --live)", detail: ogUrl ?? 'no og:url' });
  if (shaped && !https) out.push({ note: true, what: `og:url names ${ogUrl} (this check ran against ${base})` });
  const repoLeft = /REPO_URL|REPO_NAME/.test(html);
  const pending = (html.match(/\bdata-publish="pending"/g) ?? []).length;
  const ready = [...html.matchAll(/<[a-z][a-z0-9]*\b[^>]*\bdata-publish="ready"[^>]*>/gi)].map((m) => m[0]);
  const hiddenReady = ready.filter((t) => /\shidden[\s>=]/.test(t)).length;
  if (!repoLeft && !pending && !hiddenReady && ready.length) {
    out.push({ ok: true, what: 'the repository links are set (deploy/cloudflare/stage.mjs --repo)' });
  } else {
    // pending, consistently: the placeholders only inside hidden linked variants, the no-link wording shown
    const outsideHidden = dropMarked(html, /<([a-z][a-z0-9]*)\b(?=[^>]*\bdata-publish="ready")(?=[^>]*\shidden[\s>=])[^>]*>/i);
    const consistent = repoLeft && pending > 0 && ready.length > 0 && hiddenReady === ready.length && outsideHidden !== null && !/REPO_URL|REPO_NAME/.test(outsideHidden);
    if (consistent) out.push({ note: true, what: `the repository links are pending: the page shows its no-link wording (${pending} places) and hides its ${ready.length} links (deploy/cloudflare/stage.mjs --repo sets them)` });
    else out.push({ ok: false, what: 'the repository links are set, or consistently pending', detail: `placeholders ${repoLeft ? 'left' : 'gone'}, ${pending} pending, ${hiddenReady} of ${ready.length} linked variants hidden` });
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const base = (args.find((a) => /^https?:\/\//.test(a)) ?? '').replace(/\/+$/, '');
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  // an option this check does not know (--sign-first=rehearsal), or a file that is not named, would silently check less
  const unknown = args.filter((a) => a.startsWith('--') && !['--ops', '--practice', '--sign-first', '--limits', '--pin'].includes(a));
  const unnamed = ['--ops', '--pin'].filter((o) => args.includes(o) && /^(?:--|https?:)|^$/.test(opt(o) ?? ''));
  if (unknown.length || unnamed.length) console.error([...unknown.map((a) => `unknown option ${a}`), ...unnamed.map((o) => `${o} needs a file`)].join('\n'));
  if (!base || unknown.length || unnamed.length) {
    console.error('usage: node deploy/cloudflare/check.mjs <https://host> [--ops <header-file>] [--practice] [--sign-first [circle|rehearsal]] [--limits] [--pin <deployment.mjs>]');
    process.exit(2);
  }
  const which = args.includes('--sign-first') ? (/^(?:--|https?:)|^$/.test(opt('--sign-first') ?? '') ? 'circle' : opt('--sign-first')) : null;
  if (![null, 'circle', 'rehearsal'].includes(which)) {
    console.error('--sign-first takes circle (a real burn of 1 test USDC) or rehearsal (the test token)');
    process.exit(2);
  }
  const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const pinFile = opt('--pin') ? resolve(opt('--pin')) : join(repo, 'apps/web/deployment.mjs');
  const opsHeader = opt('--ops') ? readFileSync(opt('--ops'), 'utf8').trim() : null; // never printed
  const opsHeaders = opsHeader ? { [opsHeader.split(':')[0].trim()]: opsHeader.slice(opsHeader.indexOf(':') + 1).trim() } : {};

  let failed = 0;
  const check = (ok, what, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? `  (${detail})` : ''}`);
  };
  // the site cannot be reached (any more), or answered something no check above expects: a failure in one line
  process.on('uncaughtException', (e) => {
    check(false, 'the check could not go on: what follows was not checked', `${e?.message ?? e}${e?.cause?.code ? `, ${e.cause.code}` : ''}`);
    console.log(`${failed} check(s) failed`);
    process.exit(1);
  });
  const note = (what) => console.log(`note ${what}`);
  const get = asker(base, { note });
  const wallet = await loadSdk(repo); // before the first request: loading it takes seconds, and a server closes an idle connection after a few

  // 1. The page, with the relayer's own security headers, through every hop
  const home = await get('/');
  const csp = home.headers.get('content-security-policy') ?? '';
  check(home.status === 200 && /text\/html/.test(home.headers.get('content-type') ?? ''), 'GET / serves the page', `${home.status}`);
  check(/default-src 'self'/.test(csp) && /script-src 'self'/.test(csp) && /frame-ancestors 'none'/.test(csp), 'the page carries the relayer CSP', csp.slice(0, 60));
  // what the page reads itself before anything is signed: the relayer, public Horizon and the public testnet RPC
  check(["'self'", 'https://horizon-testnet.stellar.org', 'https://soroban-testnet.stellar.org'].every((s) => /connect-src ([^;]*)/.exec(csp)?.[1].split(' ').includes(s)), "the CSP lets the page read the network itself (connect-src)");
  check((home.headers.get('cache-control') ?? '') === 'no-cache' && !!home.headers.get('etag'), 'the page is revalidated (no-cache + ETag)');
  check(/max-age=\d+/.test(home.headers.get('strict-transport-security') ?? ''), 'HSTS is set');
  check(home.headers.get('x-content-type-options') === 'nosniff', 'nosniff is set');
  const page = await home.clone().text().catch(() => '');
  for (const c of publishChecks(page, base)) {
    if (c.note) console.log(`note ${c.what}`);
    else check(c.ok, c.what, c.detail);
  }
  // the share preview's image is served here, at the path og:image names
  const ogImage = /<meta property="og:image" content="(https:\/\/[^"]+)">/.exec(page)?.[1];
  if (ogImage) {
    const img = await get(new URL(ogImage).pathname);
    check(img.status === 200 && /^image\/png/.test(img.headers.get('content-type') ?? ''), 'the og:image is served here', `${new URL(ogImage).pathname} ${img.status}`);
  }
  const etag = home.headers.get('etag');
  if (etag) {
    const again = await get('/', { headers: { 'if-none-match': etag } });
    check(again.status === 304 || again.status === 200, 'a revalidation is answered', `${again.status}${again.status === 200 ? ': the ETag changed on the way (Cloudflare weakens it when it re-encodes)' : ''}`);
  }

  // 2. The relayer it talks to is the deployment the page pins, and it says it is ready
  const health = await get('/healthz');
  const healthBody = await health.json().catch(() => ({}));
  check(health.status === 200 && healthBody.ok === true && healthBody.draining === false, 'GET /healthz: ready, not draining', `${health.status}`);
  // the operator's parts (the rehearsal keeper's status) are only in the Durable Object's own /healthz (--ops)
  check(!('keeper' in healthBody) && !('offers' in healthBody), "GET /healthz shows a visitor no operator detail (the rehearsal keeper's status is the operator's)", Object.keys(healthBody).sort().join(', '));
  const cfg = await (await get('/api/config')).json();
  const { PINNED } = await import(pathToFileURL(pinFile).href);
  check(cfg.network === 'testnet' && cfg.relayer === PINNED.relayer, '/api/config: testnet, the pinned relayer');
  for (const [name, inst] of Object.entries(PINNED.instances)) {
    const live = cfg.instances?.[name] ?? {};
    check(['relayer', 'contract', 'token', 'forwarder'].every((k) => live[k] === inst[k]), `/api/config: the ${name} instance matches the pin`);
  }
  check(!!cfg.price?.source, '/api/config: an XLM price', `${cfg.price?.source}`);
  if (args.includes('--practice')) {
    // 'unread' is also what a relayer that has just started says, until it has read its wallet: asked again, briefly
    let p = cfg.practice ?? null;
    for (let i = 0; i < 4 && p?.available === false && p.reason === 'unread'; i++) {
      await new Promise((ok) => setTimeout(ok, 3_000));
      p = (await (await get('/api/config')).json()).practice ?? null;
    }
    const why = p ? `from ${p.wallet}, ${p.perHour} an hour per visitor${p.available === true ? '' : `; not now: ${p.reason ?? '?'}`}` : 'off: PRACTICE_EVM_SECRET is not in the environment of the relayer';
    check(p?.available === true, "/api/config: the demo's wallet can send a visitor a real Circle transfer (practice.available; nothing is burned by this check)", why);
  }
  const pin = await (await get('/deployment.mjs')).text();
  check(pin === readFileSync(pinFile, 'utf8'), `/deployment.mjs is ${opt('--pin') ? 'the --pin file' : "this repository's apps/web/deployment.mjs"}`);

  // the container runs the image of this version: one kept from before a deploy still serves the old page
  // (sign-first.mjs, offer-state.mjs and /sdk/offer.mjs load when the tab for deposits signed in advance is opened)
  const rewritten = (s) => s.replaceAll("from '@stellar/stellar-sdk'", "from './stellar-sdk.mjs'"); // as apps/relayer/static.mjs serves the SDK's modules
  for (const [path, file, as = (s) => s] of [['/app.js', 'apps/web/app.js'], ['/style.css', 'apps/web/style.css'], ['/sign-first.mjs', 'apps/web/sign-first.mjs'], ['/offer-state.mjs', 'apps/web/offer-state.mjs'], ['/sdk/offer.mjs', 'packages/sdk/src/offer.mjs', rewritten]]) {
    const r = await get(path);
    const served = await r.text();
    const cache = r.headers.get('cache-control') ?? '';
    check(served === as(readFileSync(join(repo, file), 'utf8')) && cache === 'no-cache', `${path} is this repository's ${file}, revalidated on each visit`, cache === 'no-cache' ? '' : `cache-control: ${cache || 'none'}`);
  }

  // 3. Static files and their caching
  const sdk = await get('/vendor/stellar-sdk.min.js', { method: 'HEAD' });
  check(sdk.status === 200 && /max-age=86400/.test(sdk.headers.get('cache-control') ?? ''), 'the SDK bundle is cached for a day', sdk.headers.get('cache-control'));
  const varial = await get('/vendor/varial-sdk.min.js', { method: 'HEAD' });
  check(varial.status === 200 && /max-age=86400/.test(varial.headers.get('cache-control') ?? ''), "the Varial wallet's client is cached for a day", varial.headers.get('cache-control'));
  const pageMjs = await (await get('/sdk/page.mjs')).text();
  check(pageMjs.includes("from './stellar-sdk.mjs'") && !pageMjs.includes("from '@stellar/stellar-sdk'"), '/sdk/page.mjs is served with its imports rewritten');

  // 4. Nothing outside the static table is served
  for (const p of ['/.testnet/gw-relayer.secret', '/deployments/testnet.json', '/package.json', '/apps/relayer/server.mjs', '/%2e%2e/.testnet/gw-relayer.secret', '/__ops/status']) {
    const r = await get(p);
    check(r.status === 404, `${p} is not served`, `${r.status}`);
  }
  // an operator path without the token is answered like any unknown path (by the relayer, not the Worker)
  const shape = async (r) => JSON.stringify([r.status, [...r.headers.keys()].filter((k) => !['date', 'cf-ray', 'age', 'report-to', 'nel'].includes(k)).sort(), await r.text()]);
  const [opsShape, unknownShape] = [await shape(await get('/__ops/status')), await shape(await get('/no-such-file'))];
  check(opsShape === unknownShape, 'an operator path without the token looks like any unknown path');

  // 5. Deposits signed in advance
  await signFirstChecks({ get, config: cfg, pinned: PINNED, sdk: wallet, check, note, deposit: which });

  // 6. Operator view
  if (opsHeader) {
    const st = await get('/__ops/status', { headers: opsHeaders });
    const s = st.ok ? await st.json() : {};
    check(st.ok && s.running === true, 'operator: the container is running', `colo ${s.containerColo ?? '?'}`);
    check(s.config?.status === 200 && s.config?.relayer === PINNED.relayer, 'operator: the container answers /api/config with the pinned relayer');
    // the rehearsal keeper (apps/relayer/keeper.mjs), as the relayer's /healthz reports it to the operator
    const k = s.health?.keeper ?? null;
    check(k?.enabled === true, 'operator: the rehearsal keeper is on', k ? (k.enabled ? `after ${k.idleMin} min without a landing, a look every ${k.checkMin} min` : `off: ${k.reason ?? '?'}`) : "no keeper in the operator's /healthz: KEEPER_IDLE_MIN is not in the Worker's containerEnv, the image predates it, or the status request carried X-Forwarded-For");
    if (k?.enabled) {
      // any failure (a refusal by the relayer included) deserves a look; the keeper retries by itself after its wait
      check(k.consecutiveFailures === 0, 'operator: the rehearsal keeper has no failed landing in a row', k.consecutiveFailures ? `${k.consecutiveFailures} failed; last: ${k.lastResult?.code ? `${k.lastResult.code}: ` : ''}${k.lastResult?.error ?? '?'}${k.backoffUntil ? `; next try after ${k.backoffUntil}` : ''}` : '');
      console.log(`note keeper: ${keeperNote(k)}`);
    }
    const o = s.health?.offers ?? null;
    check(!!o === !!cfg.signFirst, 'operator: the container says the same about deposits signed in advance', o ? 'on' : 'off');
    if (o) console.log(`note deposits signed in advance: ${offersNote(o)}`);
  }

  // 7. Per-visitor limits count the address Cloudflare saw
  if (args.includes('--limits')) {
    if (!opsHeader) {
      check(false, '--limits needs --ops');
    } else {
      let limited = null;
      for (let wave = 0; wave < 12 && !limited; wave++) {
        // API requests (the page's own files have a larger allowance of their own); each claims another address in
        // X-Forwarded-For: if the relayer believed it, none would be limited
        const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => get('/api/config', { headers: { 'x-forwarded-for': `198.51.100.${wave * 20 + i + 1}` } })));
        limited = rs.find((r) => r.status === 429) ?? null;
      }
      check(!!limited, 'this address runs out of API request tokens although every request forged another X-Forwarded-For');
      const probe = await (await get('/__ops/probe', { method: 'POST', headers: { ...opsHeaders, 'content-type': 'application/json' }, body: JSON.stringify({ ip: '203.0.113.7' }) })).json();
      check(probe.status === 200, 'meanwhile another visitor address is served', `${probe.status}`);
      console.log('note: this address is blocked for about 30 s now');
    }
  }

  console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
  process.exit(failed ? 1 : 0);
}
