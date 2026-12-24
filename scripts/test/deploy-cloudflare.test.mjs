// deploy/cloudflare: the files that host the public demo carry no account id, email or local path; the Worker
// has no public address and one container; the Pages Function writes the visitor's address itself; the image's
// build context lets in what the relayer runs and serves and nothing secret; the Worker's answers; and
// check.mjs, run through local-edge.mjs against a relayer on the fake testnet, passes everything a local run can.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../extend-ttl.mjs';
import { renderPinned } from '../pin-deployment.mjs';
import { KEEPER_IDLE_MIN, STARTING_TEXT, containerEnv, starting, startingLocale, visitorKey } from '../../deploy/cloudflare/worker/src/edge.js';
import { onRequest } from '../../deploy/cloudflare/pages/functions/[[path]].js';
import { MARKER, dockerignore, stage } from '../../deploy/cloudflare/stage.mjs';
import { cleanLive, publish, publishState, pristine, unpublished, isRepoPage, shown, PAGE } from '../ui/set-publish-urls.mjs';
import { keeperNote, publishChecks } from '../../deploy/cloudflare/check.mjs';
import { assertUnpublished } from '../ui/i18n/build.mjs';
import { makePriceSource, startRelayer } from '../../apps/relayer/server.mjs';
import { DEPLOYMENTS, circleKp, rehearsalKp, simRelayer } from '../../apps/relayer/test/sim.mjs';
import { fakeBase } from '../../apps/relayer/test/fake-base.mjs';
import { evmKey } from '../../apps/relayer/practice.mjs';

const DEPLOY = join(ROOT, 'deploy/cloudflare');
const files = [];
(function walk(d) {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p);
    else files.push(p);
  }
})(DEPLOY);
const cleanups = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

/** JSONC (comments outside strings) -> the object. */
function jsonc(text) {
  let out = '';
  for (let i = 0, str = false; i < text.length; i++) {
    const c = text[i];
    if (str) {
      out += c;
      if (c === '\\') out += text[++i];
      else if (c === '"') str = false;
    } else if (c === '"') {
      str = true;
      out += c;
    } else if (c === '/' && text[i + 1] === '/') while (i < text.length && text[i] !== '\n') i++;
    else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

test('deploy/cloudflare: no account id, email, local path or off-topic wording in any file', () => {
  assert.ok(files.length >= 11, files.map((f) => relative(DEPLOY, f)).join(', '));
  for (const f of files) {
    const s = readFileSync(f, 'utf8');
    const name = relative(ROOT, f);
    assert.doesNotMatch(s, /\b[0-9a-f]{32}\b/, `${name}: a 32-hex id (Cloudflare account ids look like that)`);
    assert.doesNotMatch(s, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/, `${name}: an email address`);
    assert.doesNotMatch(s, /\/Users\/|\/home\/|C:\\|file:\/\//, `${name}: a local path`);
    assert.doesNotMatch(s, /\bjudg|\bscor(e|ing)\b/i, `${name}: wording that is not about the product`);
    assert.doesNotMatch(s, /"account_id"|CLOUDFLARE_API_TOKEN\s*=/, `${name}: the account comes from the environment only`);
  }
});

test('the Worker has no public address, runs one container next to testnet, keeps no invocation logs, and passes the container only the keys and fixed settings', () => {
  const w = jsonc(readFileSync(join(DEPLOY, 'worker/wrangler.jsonc'), 'utf8'));
  assert.equal(w.workers_dev, false);
  assert.equal(w.preview_urls, false);
  for (const k of ['route', 'routes', 'account_id', 'vars']) assert.equal(Object.hasOwn(w, k), false, k);
  assert.equal(w.observability.logs.invocation_logs, false);
  assert.equal(w.containers.length, 1);
  assert.deepEqual([w.containers[0].max_instances, w.containers[0].image, w.containers[0].image_build_context], [1, '../Dockerfile', '../../..']);
  assert.deepEqual(w.triggers.crons, ['*/5 * * * *']);
  // the edge limit only stops floods: about 34 page loads a minute (about 32 requests each, page files and API; 35 with
  // the tab for deposits signed in advance)
  const [edge] = w.ratelimits;
  assert.deepEqual([edge.name, edge.simple.period], ['EDGE_LIMIT', 60]);
  assert.ok(edge.simple.limit >= 34 * 35, `EDGE_LIMIT ${edge.simple.limit} a minute`);
  const p = jsonc(readFileSync(join(DEPLOY, 'pages/wrangler.jsonc'), 'utf8'));
  assert.deepEqual(p.services, [{ binding: 'RELAYER', service: w.name }]);
  // the container's environment: exactly the two keys and the fixed settings (never OPS_TOKEN), the rehearsal
  // keeper on at 150 minutes without a landing
  const env = containerEnv({ RELAYER_SECRET: 'S1', REHEARSAL_RELAYER_SECRET: 'S2', OPS_TOKEN: 'x'.repeat(64) });
  assert.deepEqual(env, { RELAYER_SECRET: 'S1', REHEARSAL_RELAYER_SECRET: 'S2', HOST: '0.0.0.0', PORT: '8787', TRUST_PROXY: '1', NODE_ENV: 'production', KEEPER_IDLE_MIN: '150' });
  assert.equal(KEEPER_IDLE_MIN, 150);
  // the practice wallet's key is optional: passed on when it is set, absent (never empty) when it is not
  assert.deepEqual(containerEnv({ RELAYER_SECRET: 'S1', REHEARSAL_RELAYER_SECRET: 'S2', PRACTICE_EVM_SECRET: 'S3' }), { ...env, PRACTICE_EVM_SECRET: 'S3' });
  for (const unset of ['', undefined, null]) assert.equal(Object.hasOwn(containerEnv({ RELAYER_SECRET: 'S1', REHEARSAL_RELAYER_SECRET: 'S2', PRACTICE_EVM_SECRET: unset }), 'PRACTICE_EVM_SECRET'), false);
  assert.throws(() => containerEnv({ RELAYER_SECRET: 'S1' }), /the Worker secret REHEARSAL_RELAYER_SECRET is not set/);
  assert.equal(visitorKey('198.51.100.7'), '198.51.100.7');
  assert.equal(visitorKey('2001:db8:0:1:2:3:4:5'), '2001:db8:0:1::/64');
  assert.equal(visitorKey('2001:db8::1'), '2001:db8:0:0::/64');
  const src = readFileSync(join(DEPLOY, 'worker/src/index.js'), 'utf8');
  assert.match(src, /getTcpPort\(PORT\)\.fetch\('http:\/\/container\/healthz'\)/, 'readiness asks GET /healthz');
  assert.match(src, /fetch\('http:\/\/container\/api\/config', \{ headers: \{ 'x-forwarded-for': ip \} \}\)/, 'the probe takes an API token');
  assert.match(src, /if \(url\.pathname\.startsWith\('\/__ops\/'\) && \(await authorized\(request, env\)\)\) return ops\(/, 'an operator request without the token goes on to the relayer');
  assert.doesNotMatch(src, /^export (?!class GrubstakeRelayer|default)/m, 'the entry module exports only the Durable Object class and the handler');
});

test('the Pages Function replaces whatever address the client claims with CF-Connecting-IP, and drops the other client address headers', async () => {
  let seen;
  const env = { RELAYER: { fetch: async (req) => ((seen = req), new Response('ok')) } };
  const request = new Request('https://demo.example/api/config', {
    headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8', 'x-real-ip': '9.9.9.9', forwarded: 'for=1.1.1.1', 'true-client-ip': '8.8.8.8', 'cf-connecting-ip': '203.0.113.9', 'accept-language': 'es' },
  });
  await onRequest({ request, env });
  assert.equal(seen.headers.get('x-forwarded-for'), '203.0.113.9');
  for (const h of ['x-real-ip', 'forwarded', 'true-client-ip']) assert.equal(seen.headers.get(h), null, h);
  assert.equal(seen.headers.get('accept-language'), 'es');
  // no CF-Connecting-IP (never on Cloudflare): no address at all, so the Worker refuses it (NoClientAddress)
  await onRequest({ request: new Request('https://demo.example/', { headers: { 'x-forwarded-for': '1.2.3.4' } }), env });
  assert.equal(seen.headers.get('x-forwarded-for'), null);
});

test('the Worker\'s "starting" answers: JSON with code Starting on the API; elsewhere a page in the visitor\'s language, in the page\'s own words', async () => {
  for (const l of ['en', 'zh-TW', 'zh-CN', 'es', 'pt-BR']) {
    const catalog = (await import(pathToFileURL(join(ROOT, `apps/web/i18n-${l}.mjs`)).href)).default;
    assert.equal(STARTING_TEXT[l], catalog['err.Starting'], l);
  }
  assert.deepEqual(['zh-HK,zh;q=0.9', 'zh-Hans-CN', 'es-MX', 'pt-PT', 'fr, de', '', 'en-GB'].map(startingLocale), ['zh-TW', 'zh-CN', 'es', 'pt-BR', 'en', 'en', 'en']);
  const api = starting(new Request('https://demo.example/api/land/prepare'), 12);
  assert.equal(api.status, 503);
  assert.deepEqual(await api.json(), { error: 'the relayer is starting: nothing was done; try again in 12s', code: 'Starting', retryAfterSec: 12, sent: false });
  assert.equal(api.headers.get('retry-after'), '12');
  const page = starting(new Request('https://demo.example/', { headers: { 'accept-language': 'pt-BR' } }), 12);
  const html = await page.text();
  assert.match(html, /<html lang="pt-BR">/);
  assert.ok(html.includes(STARTING_TEXT['pt-BR']));
  assert.match(html, /<meta http-equiv="refresh" content="12">/);
  assert.equal(page.headers.get('content-security-policy'), "default-src 'none'");
});

test('the image: its build context lets in every module the relayer imports and every file it serves or reads, and no key, note or local file; the Dockerfile copies them all', () => {
  const allowed = dockerignore(readFileSync(join(ROOT, '.dockerignore'), 'utf8'));
  const docker = readFileSync(join(DEPLOY, 'Dockerfile'), 'utf8');
  const copies = [...docker.matchAll(/^COPY (.+) \S+$/gm)].flatMap((m) => m[1].split(/\s+/));
  // the relayer's own import closure (relative imports), as Node loads it
  const closure = new Set();
  const visit = (file) => {
    const rel = relative(ROOT, file);
    if (closure.has(rel)) return;
    closure.add(rel);
    for (const m of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s[^;]*?from\s+'(\.[^']+)'/gm)) visit(resolve(dirname(file), m[1]));
  };
  visit(join(ROOT, 'apps/relayer/server.mjs'));
  const served = [...readdirSync(join(ROOT, 'apps/web')).map((f) => `apps/web/${f}`), ...readdirSync(join(ROOT, 'packages/sdk/src')).map((f) => `packages/sdk/src/${f}`), 'deployments/testnet.json', 'package.json', 'package-lock.json'];
  assert.ok(closure.has('scripts/topup.mjs') && closure.has('apps/relayer/door.mjs'), [...closure].join(', '));
  // deposits signed in advance: the relayer's part, the page's and the SDK's
  assert.ok(closure.has('apps/relayer/offers.mjs') && closure.has('packages/sdk/src/offer.mjs'));
  for (const f of ['apps/web/sign-first.mjs', 'apps/web/offer-state.mjs', 'packages/sdk/src/offer.mjs']) assert.ok(served.includes(f), f);
  for (const f of [...closure, ...served]) {
    assert.ok(allowed(f), `${f} reaches the build context`);
    assert.ok(copies.some((c) => c === f || (c.endsWith('/') && f.startsWith(c))), `${f} is copied into the image`);
  }
  for (const f of ['.testnet/gw-relayer.secret', '.testnet/demo-deployments.json', 'apps/web/stray.secret', 'apps/relayer/test/fakes.mjs', 'apps/relayer/test/x.secret', '.env', 'apps/web/.env.local', 'apps/web/sub/x.js', 'apps/web/notes.md', 'apps/web/dir.js/payload.txt', 'apps/relayer/x.mjs/inner.txt', 'packages/sdk/src/y.mjs/z.mjs', 'packages/sdk/src/.env', 'packages/sdk/src/notes.txt', 'HANDOFF.md', 'README.md', 'target/release/x', 'node_modules/@stellar/stellar-sdk/package.json', 'docs/evidence/x.json', '.claude/settings.json', 'deploy/cloudflare/worker/src/index.js', 'deploy/cloudflare/stage.mjs', '.stage/apps/web/index.html', '.DS_Store', 'apps/relayer/e2e-rehearsal.mjs']) {
    assert.equal(allowed(f), false, `${f} stays out of the build context`);
  }
  assert.match(docker, /^FROM node:22-bookworm-slim@sha256:[0-9a-f]{64}$/m, 'the base image is pinned by digest');
  assert.match(docker, /^USER node$/m);
  assert.match(docker, /^ENV HOST=0\.0\.0\.0 PORT=8787 /m);
  // the image trusts no forwarded address by itself: only the Worker's containerEnv sets TRUST_PROXY=1
  assert.doesNotMatch(docker, /^ENV .*TRUST_PROXY/m, 'TRUST_PROXY is left to whoever starts the container');
  // nor does it start the rehearsal keeper by itself: only the Worker's containerEnv sets KEEPER_IDLE_MIN
  assert.doesNotMatch(docker, /KEEPER_/, 'KEEPER_IDLE_MIN is left to whoever starts the container');
  assert.doesNotMatch(docker, /SIGN_FIRST/, 'SIGN_FIRST is left to whoever starts the container');
});

test('the stdin build (wrangler: docker build -f - <context>): the only .dockerignore is at the context root, where Docker reads it for a Dockerfile on stdin; the docs show that build', () => {
  // a <Dockerfile>.dockerignore applies only to `-f <path>` builds, never to wrangler's: one allowlist, at the root
  assert.deepEqual(files.filter((f) => /dockerignore/i.test(f)), [], 'no .dockerignore next to the Dockerfile');
  const w = jsonc(readFileSync(join(DEPLOY, 'worker/wrangler.jsonc'), 'utf8'));
  const workerDir = join(DEPLOY, 'worker');
  assert.equal(resolve(workerDir, w.containers[0].image_build_context), ROOT, 'the build context is the repository (or stage) root');
  assert.equal(resolve(workerDir, w.containers[0].image), join(DEPLOY, 'Dockerfile'));
  const ignore = readFileSync(join(ROOT, '.dockerignore'), 'utf8');
  assert.match(ignore, /^\*$/m, 'an allowlist: everything is left out first');
  const docker = readFileSync(join(DEPLOY, 'Dockerfile'), 'utf8');
  assert.match(docker, /docker build [^\n]*-f - /, 'the Dockerfile shows the stdin build');
  const readme = readFileSync(join(DEPLOY, 'README.md'), 'utf8');
  assert.match(readme, /-f - /, 'the local image check builds the way wrangler does');
  for (const [name, text] of [['Dockerfile', docker], ['README.md', readme]]) assert.doesNotMatch(text, /Dockerfile\.dockerignore/, `${name} names no Dockerfile.dockerignore`);
});

/** sha256 of every file under `dir` (relative path -> hash). */
function hashes(dir) {
  const out = {};
  (function walk(d) {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(dir, p).split('\\').join('/')] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  })(dir);
  return out;
}

test('stage.mjs: the copy holds exactly the image\'s files, the hosting files and the root .dockerignore; publish-time links are set in the copy only; the repository is unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stage-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const before = readFileSync(PAGE, 'utf8');
  const out = join(dir, 'stage');
  const r = stage({ out, repo: 'https://github.com/example-owner/grubstake', live: 'https://grubstake-example.pages.dev' });
  assert.deepEqual(r.published, { live: true, repo: true });
  assert.equal(readFileSync(PAGE, 'utf8'), before, 'the repository\'s page is untouched');
  assert.ok(unpublished(before), 'and keeps its placeholders');
  const staged = readFileSync(join(out, 'apps/web/index.html'), 'utf8');
  assert.equal(staged, publish(before, { repo: 'https://github.com/example-owner/grubstake', live: 'https://grubstake-example.pages.dev' }));
  // every staged file: the image's (allowed by the root .dockerignore, byte-equal to the repository's), a hosting file, or the two markers
  const allowed = dockerignore(readFileSync(join(ROOT, '.dockerignore'), 'utf8'));
  const got = hashes(out);
  assert.deepEqual(Object.keys(got).sort(), r.files);
  assert.equal(readFileSync(join(out, '.dockerignore'), 'utf8'), readFileSync(join(ROOT, '.dockerignore'), 'utf8'));
  for (const f of ['apps/relayer/offers.mjs', 'apps/web/sign-first.mjs', 'apps/web/offer-state.mjs', 'packages/sdk/src/offer.mjs', 'deploy/cloudflare/check-offers.mjs']) assert.ok(r.files.includes(f), `${f} is staged`);
  for (const f of r.files) {
    if (f === '.dockerignore' || f === MARKER) continue;
    assert.ok(allowed(f) || f.startsWith('deploy/cloudflare/'), `${f} is the image's or a hosting file`);
    assert.doesNotMatch(f, /\.secret$|(^|\/)\.env|(^|\/)\.testnet\/|HANDOFF|stage\.mjs$/, f);
    if (f !== 'apps/web/index.html') assert.equal(got[f], createHash('sha256').update(readFileSync(join(ROOT, f))).digest('hex'), `${f} is the repository's`);
  }
  // the staged Worker's build context is the stage's root, which has the allowlist
  const w = jsonc(readFileSync(join(out, 'deploy/cloudflare/worker/wrangler.jsonc'), 'utf8'));
  assert.equal(resolve(out, 'deploy/cloudflare/worker', w.containers[0].image_build_context), out);
  // written again over its own earlier copy, never over a folder it did not write, the repository or one holding it
  assert.deepEqual(stage({ out }).published, { live: false, repo: false });
  assert.ok(pristine(readFileSync(join(out, 'apps/web/index.html'), 'utf8')), 'without --live the copy keeps the placeholders');
  // --live alone: the page's own address is set, the repository links keep their pending wording
  assert.deepEqual(stage({ out, live: 'https://grubstake-example.pages.dev/' }).published, { live: true, repo: false });
  const liveOnly = readFileSync(join(out, 'apps/web/index.html'), 'utf8');
  assert.equal(liveOnly, publish(before, { live: 'https://grubstake-example.pages.dev' }));
  assert.deepEqual(publishState(liveOnly), { live: true, repo: false });
  assert.match(liveOnly, /<meta property="og:url" content="https:\/\/grubstake-example\.pages\.dev\/">/);
  assert.match(liveOnly, /<meta property="og:image" content="https:\/\/grubstake-example\.pages\.dev\/og\.png">/);
  assert.equal(liveOnly.replace(/https:\/\/grubstake-example\.pages\.dev/g, 'LIVE_URL'), before, 'nothing else changed');
  assert.equal(readFileSync(PAGE, 'utf8'), before, 'the repository\'s page is untouched');
  const other = join(dir, 'other');
  mkdirSync(other);
  writeFileSync(join(other, 'keep.txt'), 'x');
  assert.throws(() => stage({ out: other }), /not empty and was not written by this script/);
  assert.ok(existsSync(join(other, 'keep.txt')));
  assert.throws(() => stage({ out: join(ROOT, 'apps/web') }), /outside the repository or under its \.stage folder/);
  assert.throws(() => stage({ out: ROOT }), /outside the repository/);
  assert.throws(() => stage({ out: dirname(ROOT) }), /holds the repository/);
  assert.throws(() => stage({ out, repo: 'https://github.com/example-owner/grubstake' }), /--repo needs --live/);
  // a name that only starts with ".." is inside the repository
  assert.throws(() => stage({ out: join(ROOT, '..stage-x') }), /outside the repository or under its \.stage folder/);
  assert.equal(existsSync(join(ROOT, '..stage-x')), false);
  // a refused address is refused before anything is written
  const fresh = join(dir, 'fresh');
  assert.throws(() => stage({ out: fresh, repo: 'http://github.com/example-owner/grubstake', live: 'https://grubstake-example.pages.dev' }), /--repo/);
  assert.throws(() => stage({ out: fresh, live: 'http://grubstake-example.pages.dev' }), /--live/);
  // og:url is "<live>/": a path would name a page check.mjs never finds at the site's root
  assert.throws(() => stage({ out: fresh, live: 'https://grubstake-example.pages.dev/x' }), /--live: give the site's origin, without a path/);
  assert.throws(() => stage({ out: fresh, live: 'https://grubstake-example.pages.dev/x/' }), /without a path/);
  assert.throws(() => stage({ out: fresh, repo: 'https://github.com/example-owner/gr%20ub', live: 'https://grubstake-example.pages.dev' }), /folder name/);
  assert.equal(existsSync(fresh), false, 'nothing staged for a refused address');
});

test('stage.mjs: stray keys, env files and other files next to the image\'s files are never staged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stage-decoy-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, 'repo');
  const put = (f, text = 'x') => {
    mkdirSync(dirname(join(src, f)), { recursive: true });
    writeFileSync(join(src, f), text);
  };
  for (const f of ['.dockerignore', 'package.json', 'package-lock.json', 'apps/web/index.html', 'apps/web/app.js', 'apps/relayer/server.mjs', 'packages/sdk/src/page.mjs', 'scripts/topup.mjs', 'scripts/demo.mjs', 'scripts/pin-deployment.mjs', 'deployments/testnet.json', 'deploy/cloudflare/Dockerfile', 'deploy/cloudflare/README.md', 'deploy/cloudflare/check.mjs', 'deploy/cloudflare/check-offers.mjs', 'deploy/cloudflare/local-edge.mjs', 'deploy/cloudflare/worker/wrangler.jsonc', 'deploy/cloudflare/pages/wrangler.jsonc']) {
    put(f, readFileSync(join(ROOT, f)));
  }
  const decoys = ['apps/relayer/stray.secret', 'apps/relayer/test/x.secret', 'apps/relayer/test/fakes.mjs', 'apps/relayer/e2e-rehearsal.mjs', 'apps/web/stray.secret', 'apps/web/.env.local', 'apps/web/sub/x.js', 'apps/web/notes.md', 'apps/web/dir.js/payload.txt', 'apps/relayer/x.mjs/inner.txt', 'packages/sdk/src/y.mjs/z.mjs', 'packages/sdk/src/.env', '.testnet/gw-relayer.secret', '.env', 'HANDOFF.md', 'scripts/burn.sh', 'deploy/cloudflare/worker/.dev.vars.secret', 'deploy/cloudflare/worker/.dev.vars', 'deploy/cloudflare/worker/.env', 'deploy/cloudflare/worker/.wrangler/state.json', 'deploy/cloudflare/worker/node_modules/x/index.js'];
  for (const f of decoys) put(f);
  const out = join(dir, 'stage');
  const r = stage({ root: src, out });
  for (const f of decoys) {
    assert.equal(r.files.includes(f), false, `${f} is not staged`);
    assert.equal(existsSync(join(out, f)), false, `${f} is not in the copy`);
  }
  assert.ok(r.files.includes('apps/web/index.html') && r.files.includes('deploy/cloudflare/worker/wrangler.jsonc'));
});

test('publish-time links never go into the repository\'s page: set-publish-urls refuses it, prints no absolute path, and the i18n build refuses a published index.html', () => {
  assert.equal(isRepoPage(PAGE), true);
  assert.equal(isRepoPage(join(ROOT, 'apps/web/../web/index.html')), true);
  assert.equal(isRepoPage(join(tmpdir(), 'index.html')), false);
  assert.equal(shown(join(ROOT, 'apps/web/index.html'), ROOT), 'apps/web/index.html');
  assert.equal(shown(join(tmpdir(), 'x', 'index.html'), ROOT), 'index.html');
  const html = readFileSync(PAGE, 'utf8');
  assert.doesNotThrow(() => assertUnpublished(html));
  assert.doesNotThrow(() => assertUnpublished(null));
  assert.throws(() => assertUnpublished(publish(html, { repo: 'https://github.com/example-owner/grubstake', live: 'https://grubstake-example.pages.dev' })), /publish-time links set[\s\S]*nothing was written/);
  assert.throws(() => assertUnpublished(publish(html, { live: 'https://grubstake-example.pages.dev' })), /publish-time links set[\s\S]*nothing was written/, 'the page\'s own address alone counts too');
});

test('set-publish-urls: --live alone sets the page\'s own address and keeps the repository parts pending; --repo alone, a published page and the repository\'s page are refused', async () => {
  const html = readFileSync(PAGE, 'utf8');
  const live = 'https://grubstake-example.pages.dev';
  // the functions
  assert.throws(() => publish(html, { repo: 'https://github.com/example-owner/grubstake' }), /--live is required/);
  assert.throws(() => publish(html, { live: `${live}/demo` }), /--live: give the site's origin, without a path/);
  assert.equal(cleanLive(`${live}/`), live);
  assert.equal(cleanLive(live), live);
  const liveOnly = publish(html, { live });
  assert.deepEqual(publishState(html), { live: false, repo: false });
  assert.deepEqual(publishState(liveOnly), { live: true, repo: false });
  assert.ok(unpublished(liveOnly), 'the repository placeholders are still there');
  assert.equal((liveOnly.match(/data-publish="pending"/g) ?? []).length, (html.match(/data-publish="pending"/g) ?? []).length);
  // A build without --repo has no source link. The repository itself can already be public.
  for (const l of ['en', 'zh-TW', 'zh-CN', 'es', 'pt-BR']) {
    const catalog = (await import(pathToFileURL(join(ROOT, `apps/web/i18n-${l}.mjs`)).href)).default;
    for (const k of ['run.pending', 'why.sourcePending']) {
      assert.doesNotMatch(catalog[k], /publish|發布|发布|se publica|é publicada/i, `${l} ${k}`);
      assert.doesNotMatch(catalog[k], /not public yet|尚未公開|尚未公开|todavía no es público|ainda não é público/);
      assert.match(catalog[k], /omits the repository link|未附原始碼連結|未附源码链接|omite el enlace al repositorio|omite o link do repositório/, `${l} ${k}`);
    }
  }
  assert.throws(() => publish(liveOnly, { live }), /start from the unpublished page/);
  assert.throws(() => publish(liveOnly, { live, repo: 'https://github.com/example-owner/grubstake' }), /start from the unpublished page/);
  // the command, on a copy
  const dir = mkdtempSync(join(tmpdir(), 'publish-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const copy = join(dir, 'index.html');
  writeFileSync(copy, html);
  const cli = (...args) =>
    new Promise((ok) => {
      const child = spawn(process.execPath, [join(ROOT, 'scripts/ui/set-publish-urls.mjs'), ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('exit', (code) => ok({ code, out }));
    });
  let r = await cli('--file', copy, '--live', `${live}/x`);
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /without a path/);
  assert.equal(readFileSync(copy, 'utf8'), html, 'nothing written for a refused address');
  r = await cli('--file', copy, '--repo', 'https://github.com/example-owner/grubstake');
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /--repo alone is refused/);
  r = await cli('--file', copy, '--live', live);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /index\.html: the page's own address set; the repository links stay pending/);
  assert.equal(readFileSync(copy, 'utf8'), liveOnly);
  r = await cli('--check', '--file', copy);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /still has placeholders for the repository links \(--repo\)/);
  assert.doesNotMatch(r.out, /own address \(--live\)/);
  r = await cli('--file', copy, '--live', live, '--repo', 'https://github.com/example-owner/grubstake');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /already set; start from the unpublished page/);
  r = await cli('--live', live);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /keeps its placeholders/);
  assert.equal(readFileSync(PAGE, 'utf8'), html, 'the repository\'s page is untouched');
  assert.doesNotMatch(r.out + dir, new RegExp(`${ROOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'no absolute path printed');
});

test('check.mjs publishChecks: the page\'s own address must be set; the repository links are set, or a note while they are consistently pending, and anything in between fails', () => {
  const html = readFileSync(PAGE, 'utf8');
  const live = 'https://grubstake-example.pages.dev';
  const repo = 'https://github.com/example-owner/grubstake';
  const sum = (cs) => cs.map((c) => (c.note ? `note ${c.what.split(':')[0]}` : `${c.ok ? 'ok' : 'FAIL'} ${c.what.split(':')[0].split(' (')[0]}`));
  // as the repository keeps it: the page's own address fails; the repository links are pending, consistently
  assert.deepEqual(sum(publishChecks(html, live)), ["FAIL the page's own address is set", 'note the repository links are pending']);
  // --live alone, checked on that site: passes, with the note
  const liveOnly = publish(html, { live });
  assert.deepEqual(sum(publishChecks(liveOnly, live)), ["ok the page's own address is set", 'note the repository links are pending']);
  assert.deepEqual(sum(publishChecks(liveOnly, `${live}/`)), ["ok the page's own address is set", 'note the repository links are pending']);
  // checked on another https site (a custom domain): og:url names another site
  assert.deepEqual(sum(publishChecks(liveOnly, 'https://elsewhere.example')), ["FAIL the page's own address is set", 'note the repository links are pending']);
  // through a local edge (http): the address is checked for its shape, and a note says which site it names
  assert.deepEqual(sum(publishChecks(liveOnly, 'http://127.0.0.1:8852')), ["ok the page's own address is set", 'note og', 'note the repository links are pending']);
  // both
  const full = publish(html, { live, repo });
  assert.deepEqual(sum(publishChecks(full, live)), ["ok the page's own address is set", 'ok the repository links are set']);
  // in between: a linked variant still hidden, a placeholder link shown, the no-link wording gone, og:image elsewhere
  const oneHidden = full.replace(/(data-publish="ready")/, '$1 hidden');
  assert.equal(sum(publishChecks(oneHidden, live))[1], 'FAIL the repository links are set, or consistently pending');
  const shownPlaceholder = liveOnly.replace(/(data-publish="ready") hidden/, '$1');
  assert.equal(sum(publishChecks(shownPlaceholder, live))[1], 'FAIL the repository links are set, or consistently pending');
  const noWording = liveOnly.replace(/ data-publish="pending"/g, '');
  assert.equal(sum(publishChecks(noWording, live))[1], 'FAIL the repository links are set, or consistently pending');
  const placeholderOutside = liveOnly.replace('</footer>', '<a href="REPO_URL">x</a></footer>');
  assert.notEqual(placeholderOutside, liveOnly);
  assert.equal(sum(publishChecks(placeholderOutside, live))[1], 'FAIL the repository links are set, or consistently pending');
  const badImage = liveOnly.replace(`${live}/og.png`, `${live}/LIVE_URL/og.png`);
  assert.equal(sum(publishChecks(badImage, live))[0], "FAIL the page's own address is set");
});

test('check.mjs against a relayer serving a stage made with --live alone: the publish-time checks pass, the og:image is served, and the pending repository links are a note', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-live-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'stage');
  stage({ out, live: 'https://grubstake-example.pages.dev' });
  symlinkSync(join(ROOT, 'node_modules'), join(out, 'node_modules')); // the SDK bundle (the image installs its own)
  const deploymentsFile = join(dir, 'deployments.json');
  writeFileSync(deploymentsFile, JSON.stringify(DEPLOYMENTS));
  const pinFile = join(dir, 'pin.mjs');
  writeFileSync(pinFile, renderPinned(DEPLOYMENTS));
  const s = simRelayer({ clock: { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), every: () => {} }, paced: false });
  const r = await startRelayer({
    root: out,
    env: { PORT: '0', HOST: '127.0.0.1', AUTO_TOPUP: '0', DEPLOYMENTS_FILE: deploymentsFile, PIN_FILE: pinFile, RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret() },
    log: () => {},
    overrides: { root: out, rpcServer: s.rpc, fetchImpl: s.horizon.fetchImpl, priceSource: makePriceSource({ xlmUsd: '0.1200000' }), rpcRetries: null, autoTopUp: false },
  });
  cleanups.push(() => r.close());
  // straight to the relayer (no edge in front), so HSTS fails; and it has no practice wallet, which --practice reports
  const res = await new Promise((ok) => {
    const child = spawn(process.execPath, [join(DEPLOY, 'check.mjs'), r.url.replace(/\/$/, ''), '--practice', '--pin', pinFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    child.stdout.on('data', (d) => (text += d));
    child.stderr.on('data', (d) => (text += d));
    cleanups.push(() => child.kill('SIGKILL'));
    child.on('exit', (code) => ok({ code, text }));
  });
  const lines = res.text.split('\n').filter(Boolean);
  const failed = lines.filter((l) => l.startsWith('FAIL')).map((l) => l.replace(/  \(.*$/, ''));
  const practiceLine = "/api/config: the demo's wallet can send a visitor a real Circle transfer";
  assert.deepEqual(failed.map((l) => l.replace(/ \(practice.*$/, '')), ['FAIL HSTS is set', `FAIL ${practiceLine}`], res.text);
  assert.match(res.text, /FAIL .*\(off: PRACTICE_EVM_SECRET is not in the environment of the relayer\)/);
  for (const want of ["ok   the page's own address is set: og:url and og:image", 'ok   the og:image is served here', 'note og:url names https://grubstake-example.pages.dev/ (this check ran against http://127.0.0.1:', 'note the repository links are pending: the page shows its no-link wording (3 places) and hides its 7 links']) {
    assert.ok(lines.some((l) => l.startsWith(want)), `${want}\n${res.text}`);
  }
  assert.doesNotMatch(res.text, /repository links are set/);
});

test('check.mjs through local-edge.mjs, against a relayer on the fake testnet behind TRUST_PROXY=1: every check a local run can pass passes, the per-visitor limits included', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-check-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const deploymentsFile = join(dir, 'deployments.json');
  writeFileSync(deploymentsFile, JSON.stringify(DEPLOYMENTS));
  const pinFile = join(dir, 'pin.mjs');
  writeFileSync(pinFile, renderPinned(DEPLOYMENTS));
  const s = simRelayer({ clock: { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), every: () => {} }, paced: false });
  // a practice wallet on a fake Base Sepolia: a test key, on no network
  const practiceSecret = `0x${'6d'.repeat(32)}`;
  const base = fakeBase({ wallet: evmKey(practiceSecret).address });
  const r = await startRelayer({
    // the rehearsal keeper on, as the Worker's containerEnv sets it (its first look is minutes away: it lands nothing here)
    env: { PORT: '0', HOST: '127.0.0.1', TRUST_PROXY: '1', AUTO_TOPUP: '0', DEPLOYMENTS_FILE: deploymentsFile, PIN_FILE: pinFile, RELAYER_SECRET: circleKp.secret(), REHEARSAL_RELAYER_SECRET: rehearsalKp.secret(), KEEPER_IDLE_MIN: String(KEEPER_IDLE_MIN), PRACTICE_EVM_SECRET: practiceSecret },
    log: () => {},
    overrides: { rpcServer: s.rpc, fetchImpl: (u, init) => (base.handles(u) ? base : s.horizon).fetchImpl(u, init), priceSource: makePriceSource({ xlmUsd: '0.1200000' }), rpcRetries: null, autoTopUp: false },
  });
  cleanups.push(() => r.close());
  assert.ok(r.keeper, 'the keeper runs');
  const run = (args) =>
    new Promise((ok) => {
      const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      cleanups.push(() => child.kill('SIGKILL'));
      ok({ child, out: () => out, exited: new Promise((e) => child.on('exit', (code) => e(code))) });
    });
  const opsFile = join(dir, 'ops.header');
  const edge = await run([join(DEPLOY, 'local-edge.mjs'), '--to', r.url, '--port', '0', '--ops', opsFile]);
  const t0 = Date.now();
  while (!/local edge on (http:\/\/127\.0\.0\.1:\d+\/)/.test(edge.out())) {
    if (Date.now() - t0 > 20_000) throw new Error(`the local edge did not start: ${edge.out()}`);
    await new Promise((x) => setTimeout(x, 20));
  }
  const edgeUrl = /local edge on (http:\/\/127\.0\.0\.1:\d+)\//.exec(edge.out())[1];
  assert.equal(statSync(opsFile).mode & 0o777, 0o600, 'the operator token file is 0600');
  const check = await run([join(DEPLOY, 'check.mjs'), edgeUrl, '--ops', opsFile, '--practice', '--limits', '--pin', pinFile]);
  const code = await check.exited;
  const lines = check.out().split('\n').filter(Boolean);
  const failed = lines.filter((l) => l.startsWith('FAIL'));
  // the repository's page keeps its placeholders (stage.mjs sets the links in the copy that is deployed), so the
  // page's own address fails here, and the repository links are a note (pending, consistently), not a failure
  assert.deepEqual(failed.map((l) => l.replace(/  \(.*$/, '')), ["FAIL the page's own address is set: og:url and og:image (deploy/cloudflare/stage.mjs --live)"], check.out());
  assert.ok(lines.some((l) => /^note the repository links are pending: the page shows its no-link wording \(3 places\) and hides its 7 links/.test(l)), check.out());
  assert.equal(code, 1);
  for (const want of ['GET /healthz: ready, not draining', "GET /healthz shows a visitor no operator detail (the rehearsal keeper's status is the operator's)  (draining, ok, uptimeSec)", 'HSTS is set', 'this address runs out of API request tokens although every request forged another X-Forwarded-For', 'meanwhile another visitor address is served', 'operator: the container answers /api/config with the pinned relayer', 'operator: the rehearsal keeper is on  (after 150 min without a landing, a look every 10 min)', 'operator: the rehearsal keeper has no failed landing in a row', '/deployment.mjs is the --pin file', 'an operator path without the token looks like any unknown path', `/api/config: the demo's wallet can send a visitor a real Circle transfer (practice.available; nothing is burned by this check)  (from ${evmKey(practiceSecret).address}, 2 an hour per visitor)`]) {
    assert.ok(lines.some((l) => l.startsWith(`ok   ${want}`)), `${want}\n${check.out()}`);
  }
  assert.ok(lines.some((l) => /^note keeper: newest rehearsal landing unknown; no look yet; its own last landing: none since the container started; next look \d{4}-\d\d-\d\dT.*; 0 failure\(s\) in a row$/.test(l)), check.out());
  assert.doesNotMatch(check.out() + edge.out(), /Bearer [0-9a-f]{16}/, 'the operator token is never printed');
  assert.equal(base.delivered.length, 0, 'the check asked for no burn');
  edge.child.kill('SIGTERM');
  assert.equal(await edge.exited, 0);
});

test('check.mjs keeperNote: the rehearsal keeper in one line (what it last did, its own last landing, failures)', () => {
  const now = Date.parse('2026-12-30T10:00:00Z');
  const base = { enabled: true, idleMin: 150, checkMin: 10, consecutiveFailures: 0, backoffUntil: null, nextCheckAt: '2026-12-30T10:09:00.000Z' };
  assert.equal(
    keeperNote({ ...base, newestLandingAt: '2026-12-30T09:30:00.000Z', lastRunAt: '2026-12-30T09:55:00.000Z', lastResult: { outcome: 'skipped', reason: 'recent-landing' }, lastLanded: { at: '2026-12-30T07:00:00.000Z', hash: 'ab'.repeat(32), ledger: 7, amount: '10' } }, now),
    `newest rehearsal landing 30 min ago; last look 5 min ago: skipped (recent-landing); its own last landing: 180 min ago, ${'ab'.repeat(32)}; next look 2026-12-30T10:09:00.000Z; 0 failure(s) in a row`,
  );
  assert.match(keeperNote({ ...base, newestLandingAt: null, lastRunAt: '2026-12-30T09:59:00.000Z', lastResult: { outcome: 'landed', hash: 'cd'.repeat(32), ledger: 9, amount: '15' }, lastLanded: null }, now), /^newest rehearsal landing unknown; last look 1 min ago: landed c[d]{1}.* in ledger 9 \(15 TESTUSD\);/);
  assert.match(keeperNote({ ...base, consecutiveFailures: 2, backoffUntil: '2026-12-30T12:00:00.000Z', lastRunAt: '2026-12-30T10:00:00.000Z', lastResult: { outcome: 'failed', error: 'x' }, lastLanded: null }, now), /last look 0 min ago: failed \(x\); .*; 2 failure\(s\) in a row, waiting until 2026-12-30T12:00:00\.000Z$/);
});
