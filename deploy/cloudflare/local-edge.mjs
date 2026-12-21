#!/usr/bin/env node
// A local stand-in for the Cloudflare edge in front of the relayer image (the Pages Function and the Worker), to
// check an image on this machine before it is deployed:
//
//   docker run --rm -d --name grubstake-local -p 127.0.0.1:8851:8787 -e TRUST_PROXY=1 \
//     -e RELAYER_SECRET -e REHEARSAL_RELAYER_SECRET grubstake-relayer   # as the Worker starts it (HOST=0.0.0.0: the image)
//   node deploy/cloudflare/local-edge.mjs --to http://127.0.0.1:8851 --port 8852 --ops .testnet/local-ops.header
//   node deploy/cloudflare/check.mjs http://127.0.0.1:8852 --ops .testnet/local-ops.header --limits
//
// Like the Pages Function, it drops X-Forwarded-For, X-Real-IP, Forwarded and True-Client-IP and writes the address
// the connection came from as the only X-Forwarded-For entry. Like the Worker, it requires that one address, adds
// Strict-Transport-Security, and answers GET /__ops/status and POST /__ops/probe only to the bearer token in the
// --ops file (a new random token is written there, mode 0600, when the file does not exist yet); anyone else's
// /__ops/ request goes on to the relayer like any other path (its own 404). It has no edge rate limit and starts
// no container. It listens on 127.0.0.1 only.
import http from 'node:http';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { to: { type: 'string' }, port: { type: 'string', default: '8852' }, ops: { type: 'string' } } });
if (!values.to || !values.ops) {
  console.error('usage: node deploy/cloudflare/local-edge.mjs --to http://127.0.0.1:<container port> [--port 8852] --ops <header file>');
  process.exit(2);
}
const target = new URL(values.to);
if (!existsSync(values.ops)) writeFileSync(values.ops, `authorization: Bearer ${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
const line = readFileSync(values.ops, 'utf8').trim(); // never printed
const wanted = createHash('sha256').update(line.slice(line.indexOf(':') + 1).trim()).digest();

const DROP = new Set(['x-forwarded-for', 'x-real-ip', 'forwarded', 'true-client-ip', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection']);
const json = (res, status, body) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-length': Buffer.byteLength(text) });
  res.end(text);
};
const authorized = (req) => {
  const got = createHash('sha256').update(String(req.headers.authorization ?? '')).digest();
  return timingSafeEqual(got, wanted);
};
/** One request to the relayer: { status, body (parsed JSON or null) }. */
function ask(path, headers = {}) {
  return new Promise((resolve) => {
    const r = http.request({ host: target.hostname, port: target.port, path, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (text += d));
      res.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }
        resolve({ status: res.statusCode, body });
      });
    });
    r.on('error', (e) => resolve({ status: 0, body: { error: e.code ?? e.message } }));
    r.end();
  });
}

async function ops(req, res, path) {
  if (path === '/__ops/status' && req.method === 'GET') {
    // as the Durable Object asks: no X-Forwarded-For, so the relayer answers with its operator parts (the
    // rehearsal keeper's status), which a visitor's /healthz never carries
    const health = await ask('/healthz');
    const cfg = await ask('/api/config', { 'x-forwarded-for': '127.0.0.1' });
    const b = cfg.body ?? {};
    return json(res, 200, {
      running: health.status !== 0,
      health: { status: health.status, ...(health.body ?? {}) },
      config: { status: cfg.status, relayer: b.relayer ?? null, instances: b.instances ? Object.fromEntries(Object.entries(b.instances).map(([k, v]) => [k, v.relayer])) : null, price: b.price?.source ?? null },
      containerColo: 'local',
    });
  }
  if (path === '/__ops/probe' && req.method === 'POST') {
    let text = '';
    for await (const c of req) text += c;
    const ip = String(JSON.parse(text || '{}').ip ?? '');
    if (!/^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$|^2001:db8:/i.test(ip)) return json(res, 400, { error: 'ip must be in a documentation range', code: 'BadIp' });
    const r = await ask('/api/config', { 'x-forwarded-for': ip });
    return json(res, 200, { ip, status: r.status });
  }
  return json(res, 404, { error: 'not found', code: 'NotFound' });
}

const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://edge').pathname;
  // an operator request without the token is not told apart: it goes on to the relayer, which answers its 404
  if (path.startsWith('/__ops/') && authorized(req)) return ops(req, res, path);
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (!DROP.has(k)) headers[k] = v;
  headers['x-forwarded-for'] = req.socket.remoteAddress.replace(/^::ffff:/, '');
  const up = http.request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers }, (r) => {
    const out = { ...r.headers, 'strict-transport-security': 'max-age=31536000' };
    for (const k of ['connection', 'keep-alive', 'transfer-encoding']) delete out[k];
    res.writeHead(r.statusCode, out);
    r.pipe(res);
  });
  up.on('error', () => {
    if (!res.headersSent) json(res, 502, { error: 'the relayer stopped answering this request', code: 'RelayerUnavailable' });
    else res.destroy();
  });
  req.pipe(up);
});
server.listen(Number(values.port), '127.0.0.1', () => console.log(`local edge on http://127.0.0.1:${server.address().port}/ -> ${target.origin}`));
const stop = () => server.close(() => process.exit(0));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
