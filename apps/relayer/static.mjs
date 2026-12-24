// The page's files: the only ones this server ever sends, with their types, caching and compression.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { RPC_BY_NETWORK } from '../../packages/sdk/src/measure.mjs';
import { ROOT } from './settings.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};
/** Compressed already: brotli or gzip would spend time and save nothing. */
const PACKED = new Set(['.woff2', '.png']);
const CSP =
  `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://horizon.stellar.org https://horizon-testnet.stellar.org ${RPC_BY_NETWORK.testnet}; ` +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";

/**
 * The only files this server will ever send: apps/web/* (one level), the SDK and
 * wallet browser bundles, and the dependency-free SDK modules the page signs with.
 * Anything else is a 404, whatever the path says. `pinFile` (npm run demo: a local pin for a relayer key
 * made on this machine, marked local) is served as /deployment.mjs instead of apps/web/deployment.mjs.
 */
export function staticTable(root = ROOT, { pinFile = null } = {}) {
  const table = new Map();
  const web = join(root, 'apps/web');
  for (const name of readdirSync(web)) {
    const file = join(web, name);
    if (!MIME[extname(name)] || !statSync(file).isFile()) continue;
    // the page's fonts never change under their name: a day in the browser's cache, as the vendor bundles
    table.set(`/${name}`, extname(name) === '.woff2' ? { file, immutable: true } : { file });
  }
  if (table.has('/index.html')) table.set('/', table.get('/index.html'));
  if (pinFile) table.set('/deployment.mjs', { file: pinFile });
  // The UMD bundle defines globalThis.StellarSdk; the shim re-exports it as a module.
  table.set('/vendor/stellar-sdk.min.js', { file: join(root, 'node_modules/@stellar/stellar-sdk/dist/stellar-sdk.min.js'), immutable: true });
  table.set('/sdk/stellar-sdk.mjs', { file: join(web, 'stellar-sdk-shim.mjs') });
  // The Varial wallet's own client, also UMD: defines globalThis.freighterApi (packages/sdk/src/wallet-signer.mjs).
  table.set('/vendor/varial-sdk.min.js', { file: join(root, 'node_modules/@stellar/varial-sdk/build/index.min.js'), immutable: true });
  for (const m of ['circle.mjs', 'deposit-wallet.mjs', 'history.mjs', 'land.mjs', 'measure.mjs', 'message.mjs', 'offer.mjs', 'page.mjs', 'quote.mjs', 'receipt.mjs', 'strkey.mjs', 'trial.mjs', 'wallet-signer.mjs', 'wallet.mjs']) {
    table.set(`/sdk/${m}`, { file: join(root, 'packages/sdk/src', m), rewriteImports: true });
  }
  return table;
}

/**
 * Brotli quality 9: the SDK bundle (about 840 KB) compresses in about 20 ms, once per process (quality 11 took
 * about 0.7 s, all of it on the event loop, for 9% less).
 */
const BROTLI_OPTIONS = { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } };

/**
 * If-None-Match against this file's ETag, by weak comparison (RFC 9110 13.1.2): `W/"x"` matches `"x"` (a CDN that
 * re-encodes a body weakens its ETag), a list matches when any entry does, and `*` matches.
 */
export function etagMatches(header, etag) {
  if (typeof header !== 'string' || !header) return false;
  const want = etag.replace(/^W\//, '');
  return header.split(',').some((t) => {
    const v = t.trim();
    return v === '*' || v.replace(/^W\//, '') === want;
  });
}

export function makeStatic(table) {
  const cache = new Map();
  return function serve(req, res, pathname) {
    const entry = table.get(pathname);
    if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) return null;
    const st = statSync(entry.file);
    const key = `${entry.file}|${st.mtimeMs}|${st.size}`;
    let c = cache.get(entry.file);
    if (!c || c.key !== key) {
      let body = readFileSync(entry.file);
      if (entry.rewriteImports) {
        body = Buffer.from(body.toString('utf8').replaceAll("from '@stellar/stellar-sdk'", "from './stellar-sdk.mjs'"));
      }
      c = { key, body, etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 20)}"`, gz: null, br: null };
      cache.set(entry.file, c);
    }
    const type = MIME[extname(entry.file)] ?? 'application/octet-stream';
    const headers = {
      'content-type': type,
      etag: c.etag,
      'cache-control': entry.immutable ? 'public, max-age=86400' : 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      vary: 'accept-encoding',
    };
    if (type.startsWith('text/html')) headers['content-security-policy'] = CSP;
    if (etagMatches(req.headers['if-none-match'], c.etag)) {
      res.writeHead(304, headers);
      res.end();
      return 304;
    }
    let body = c.body;
    const accept = PACKED.has(extname(entry.file)) ? '' : String(req.headers['accept-encoding'] ?? '');
    if (body.length > 1024 && /\bbr\b/.test(accept)) {
      c.br ??= brotliCompressSync(c.body, BROTLI_OPTIONS);
      body = c.br;
      headers['content-encoding'] = 'br';
    } else if (body.length > 1024 && /\bgzip\b/.test(accept)) {
      c.gz ??= gzipSync(c.body, { level: 9 });
      body = c.gz;
      headers['content-encoding'] = 'gzip';
    }
    headers['content-length'] = body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
    return 200;
  };
}
