// The Grubstake demo's Worker: the parts that need no Cloudflare runtime (answers, the container's environment,
// the edge limit's key), in a module of their own so Node can test them (scripts/test/deploy-cloudflare.test.mjs).
// index.js imports them; this module exports nothing a Worker would treat as an entrypoint.

/** The port apps/relayer/server.mjs listens on inside the container. */
export const PORT = 8787;

export function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers },
  });
}

export const notFound = () => json(404, { error: 'not found', code: 'NotFound' });

/**
 * The page's own words for "starting" (err.Starting in apps/web/i18n-<locale>.mjs; a test keeps them equal), by
 * the visitor's Accept-Language: the page itself cannot load while the relayer that serves it is starting.
 */
export const STARTING_TEXT = {
  en: "The demo's relayer is starting up. Nothing was done.",
  'zh-TW': '示範用的中繼服務正在啟動，沒有執行任何動作。',
  'zh-CN': '演示用的中继服务正在启动，没有执行任何操作。',
  es: 'El relayer de la demo se está iniciando. No se hizo nada.',
  'pt-BR': 'O relayer da demo está iniciando. Nada foi feito.',
};

/** Accept-Language -> one of the page's five languages (as the page picks them), else English. */
export function startingLocale(acceptLanguage) {
  for (const part of String(acceptLanguage ?? '').split(',')) {
    const tag = part.split(';')[0].trim().toLowerCase();
    if (/^zh-(tw|hk|mo|hant)\b/.test(tag)) return 'zh-TW';
    if (/^zh\b/.test(tag)) return 'zh-CN';
    if (/^es\b/.test(tag)) return 'es';
    if (/^pt\b/.test(tag)) return 'pt-BR';
    if (/^en\b/.test(tag)) return 'en';
  }
  return 'en';
}

/**
 * What a visitor sees while the relayer is starting or restarting: JSON on the API (code Starting: the page
 * explains it in the visitor's language), a short page that reloads itself anywhere else. Nothing was sent when
 * this answer is given.
 */
export function starting(request, retryAfterSec) {
  const headers = { 'retry-after': String(retryAfterSec), 'cache-control': 'no-store' };
  if (new URL(request.url).pathname.startsWith('/api/')) {
    return json(503, { error: `the relayer is starting: nothing was done; try again in ${retryAfterSec}s`, code: 'Starting', retryAfterSec, sent: false }, headers);
  }
  const locale = startingLocale(request.headers.get('accept-language'));
  const html =
    `<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta http-equiv="refresh" content="${retryAfterSec}"><title>Grubstake</title>` +
    `<p>${STARTING_TEXT[locale]}</p><p>Grubstake · ${retryAfterSec} s ↻</p></html>`;
  return new Response(html, {
    status: 503,
    headers: { ...headers, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'", 'x-content-type-options': 'nosniff' },
  });
}

/**
 * What a visitor gets when the connection to the container breaks while it has the request (502). It may have reached the
 * relayer, so this never says `sent: false`. A landing that was being submitted has to be looked up first; an offer (a
 * deposit signed in advance, /api/offer/...) can be sent again as it is: its signature works once, and the relayer looks
 * for what it did before it does anything. A quote for one is only a reading.
 */
export function unavailable(pathname) {
  const next = pathname === '/api/offer/quote'
    ? 'nothing was signed or sent: ask for the quote again'
    : pathname.startsWith('/api/offer/')
      ? 'ask again with the same offer: it is delivered once at most'
      : 'if this was a submission, look the landing up before trying again';
  return json(502, { error: `the relayer stopped answering this request (it may be restarting); ${next}`, code: 'RelayerUnavailable' });
}

/**
 * Minutes without a landing on the rehearsal contract after which the relayer lands one test-token rehearsal of its
 * own (apps/relayer/keeper.mjs), so its rehearsal quotes and the page's suggested amount follow current testnet costs.
 */
export const KEEPER_IDLE_MIN = 150;

/**
 * The container's environment: the two relayer keys (Worker secrets), the practice wallet's key when that secret is set
 * (without it the relayer runs the same and offers no practice transfers), SIGN_FIRST when the Worker has it (0 switches
 * deposits signed in advance off; anything else, or nothing, leaves them on where the deployment pins their contract), and
 * fixed settings, nothing else. SIGN_FIRST is set like a secret, so switching takes a restart and no new image or deploy.
 */
export function containerEnv(env) {
  const signFirst = String(env.SIGN_FIRST ?? '').trim(); // a number when it was set as a JSON variable: 0 is off too
  for (const k of ['RELAYER_SECRET', 'REHEARSAL_RELAYER_SECRET']) {
    if (typeof env[k] !== 'string' || env[k].length === 0) throw Object.assign(new Error(`the Worker secret ${k} is not set`), { retryAfterSec: 60 });
  }
  return {
    RELAYER_SECRET: env.RELAYER_SECRET,
    REHEARSAL_RELAYER_SECRET: env.REHEARSAL_RELAYER_SECRET,
    ...(typeof env.PRACTICE_EVM_SECRET === 'string' && env.PRACTICE_EVM_SECRET.length > 0 ? { PRACTICE_EVM_SECRET: env.PRACTICE_EVM_SECRET } : {}),
    ...(signFirst ? { SIGN_FIRST: signFirst } : {}),
    HOST: '0.0.0.0', // the Durable Object reaches the container over its network interface; nothing else can
    PORT: String(PORT),
    TRUST_PROXY: '1',
    NODE_ENV: 'production',
    KEEPER_IDLE_MIN: String(KEEPER_IDLE_MIN), // the rehearsal keeper; set here, never in the image
  };
}

/**
 * What /__ops/status shows of the relayer's /api/config: `status`, the relayer accounts, the price source, and `signFirst`:
 * null when deposits signed in advance are off, else { circle, rehearsal } each { available, oneClick }.
 */
export function configView(status, body) {
  const each = (o, f) => (o ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)])) : null);
  const s = body?.signFirst;
  return {
    status,
    relayer: body?.relayer ?? null,
    instances: each(body?.instances, (v) => v.relayer),
    price: body?.price?.source ?? null,
    signFirst: s ? each({ circle: s.circle, rehearsal: s.rehearsal }, (v) => ({ available: v?.available ?? false, oneClick: v?.oneClick ?? false })) : null,
  };
}

/** What the cron's look at /api/config is worth a line in the log for (the operator's), in words. */
export function configWarnings(body) {
  const out = [];
  if (body?.price?.source === 'fallback') out.push('the fee uses the fixed fallback XLM price (the mainnet order book could not be read)');
  if (body?.practice?.available === false) out.push(`no one-click Circle transfers now (${body.practice.reason}; empty: the practice wallet needs test USDC or ETH)`);
  for (const name of ['circle', 'rehearsal']) {
    const s = body?.signFirst?.[name];
    if (s?.contract && s.available === false) out.push(`no deposits signed in advance on the ${name} instance now (its relayer account is low on XLM, or the relayer is stopping)`);
  }
  return out;
}

/** The key the edge limit counts: an IPv4 address, or an IPv6 /64 (as the relayer counts visitors). */
export function visitorKey(ip) {
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
