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
 * Minutes without a landing on the rehearsal contract after which the relayer lands one test-token rehearsal of its
 * own (apps/relayer/keeper.mjs), so its rehearsal quotes and the page's suggested amount follow current testnet costs.
 */
export const KEEPER_IDLE_MIN = 150;

/**
 * The container's environment: the two relayer keys (Worker secrets), the practice wallet's key when that secret is set
 * (without it the relayer runs the same and offers no practice transfers), and fixed settings, nothing else.
 */
export function containerEnv(env) {
  for (const k of ['RELAYER_SECRET', 'REHEARSAL_RELAYER_SECRET']) {
    if (typeof env[k] !== 'string' || env[k].length === 0) throw Object.assign(new Error(`the Worker secret ${k} is not set`), { retryAfterSec: 60 });
  }
  return {
    RELAYER_SECRET: env.RELAYER_SECRET,
    REHEARSAL_RELAYER_SECRET: env.REHEARSAL_RELAYER_SECRET,
    ...(typeof env.PRACTICE_EVM_SECRET === 'string' && env.PRACTICE_EVM_SECRET.length > 0 ? { PRACTICE_EVM_SECRET: env.PRACTICE_EVM_SECRET } : {}),
    HOST: '0.0.0.0', // the Durable Object reaches the container over its network interface; nothing else can
    PORT: String(PORT),
    TRUST_PROXY: '1',
    NODE_ENV: 'production',
    KEEPER_IDLE_MIN: String(KEEPER_IDLE_MIN), // the rehearsal keeper; set here, never in the image
  };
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
