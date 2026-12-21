#!/usr/bin/env node
// Writes the folder the public demo is deployed from: a copy of exactly the files the relayer image is built from
// (those the repository's .dockerignore lets in), the hosting files (deploy/cloudflare) and that .dockerignore at
// its root, with the page's publish-time links set in the copy only.
//
//   node deploy/cloudflare/stage.mjs --live https://<project>.pages.dev [--repo https://github.com/<owner>/<repo>]
//   node deploy/cloudflare/stage.mjs --out <folder> ...   # default .stage (ignored by git and by Docker)
//
// --live sets the page's own address (og:url, og:image): an https origin, no path. --repo sets the repository
// links; without it they keep their pending wording ("the repository is not public yet; its link will be added here
// once it is", a run block without git clone), so the public page can go out before its repository does. --repo
// without --live is refused.
//
// Then deploy from the copy (deploy/cloudflare/README.md): <folder>/deploy/cloudflare/worker for the Worker and its
// container image (image_build_context "../../.." is the copy's root), <folder>/deploy/cloudflare/pages for the
// Pages project. wrangler builds the image with the Dockerfile on stdin (docker build -f - <context>), and Docker
// then reads only <context>/.dockerignore: the copy holds nothing else, and its .dockerignore keeps the same
// allowlist, so a file left in the copy by mistake still stays out of the image.
//
// The repository's own apps/web/index.html keeps its placeholders (the page's tests and the i18n build expect
// them); without --live the copy keeps them too, which is enough for a local test of the image.
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { cleanLive, cleanUrl, pristine, publish, repoName } from '../../scripts/ui/set-publish-urls.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
/** Marks a folder this script wrote, so that it may be emptied and written again. */
export const MARKER = '.grubstake-stage';
/** Never walked (never staged: none of it is let in): keys, dependencies, build output, notes, the stage itself. */
const SKIP_DIRS = new Set(['.git', 'node_modules', 'target', '.testnet', '.claude', '.stage', '.wrangler']);
/** The hosting files copied as they are (the Worker, the Pages project, the Dockerfile, the checks). */
const HOSTING = ['Dockerfile', 'README.md', 'check.mjs', 'local-edge.mjs', 'worker', 'pages'];
/** Never staged, wherever they are. */
const NEVER = /(?:^|\/)(?:[^/]*\.secret|\.env[^/]*|\.dev\.vars[^/]*|\.DS_Store|\.wrangler|node_modules)(?:\/|$)/;

/**
 * A .dockerignore list -> (path) => whether the path reaches the build context, as Docker reads it: a line matches
 * a path or any directory above it, `*` stays within one path segment, `**` spans any number, `!` lets a path in
 * again, and the last matching line wins.
 */
export function dockerignore(text) {
  const rules = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      const keep = l.startsWith('!');
      const glob = (keep ? l.slice(1) : l).replace(/^\/+/, '').replace(/\/+$/, '');
      const source = glob
        .split(/(\*\*\/|\*\*|\*|\?)/)
        .map((part) => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' })[part] ?? part.replace(/[.+^${}()|[\]\\]/g, '\\$&'))
        .join('');
      return [new RegExp(`^${source}$`), keep];
    });
  return (path) => {
    const parts = path.split('/');
    const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
    let inside = true;
    for (const [re, keep] of rules) if (prefixes.some((p) => re.test(p))) inside = keep;
    return inside;
  };
}

/** Every file under `root` (paths relative to it, with /), skipping SKIP_DIRS and `skip` (absolute folders). */
function walk(root, skip = []) {
  const out = [];
  (function go(dir) {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) continue; // never followed, never copied
      if (st.isDirectory()) {
        if (SKIP_DIRS.has(name) || skip.includes(abs)) continue;
        go(abs);
      } else if (st.isFile()) out.push(relative(root, abs).split(sep).join('/'));
    }
  })(root);
  return out;
}

/** Where a stage may be written: not the repository itself, nothing above it, nothing in it except under .stage. */
export function checkOut(out, root = ROOT) {
  const above = (r) => r === '..' || r.startsWith(`..${sep}`); // not a name that merely starts with ".."
  const rel = relative(root, out);
  if (rel === '' || (!above(rel) && !isAbsolute(rel) && rel.split(sep)[0] !== '.stage')) {
    throw new Error('the stage goes outside the repository or under its .stage folder');
  }
  const up = relative(out, root);
  if (!above(up) && !isAbsolute(up)) throw new Error('the stage cannot be a folder that holds the repository');
  if (existsSync(out)) {
    if (!lstatSync(out).isDirectory()) throw new Error('the stage path is a file');
    const names = readdirSync(out);
    if (names.length && !names.includes(MARKER)) throw new Error('the stage folder is not empty and was not written by this script; name a new folder');
  }
}

/**
 * Writes the stage into `out` (emptied first when this script wrote it before) from the repository at `root`.
 * With `live`, the copy's apps/web/index.html gets the page's own address, and with `repo` too its repository links
 * (set-publish-urls.mjs publish). Returns { files (relative paths written, sorted), image (those the image's build
 * context lets in), published: { live, repo } (which links the copy has) }.
 */
export function stage({ root = ROOT, out, repo = null, live = null }) {
  if (!out) throw new Error('no stage folder');
  if (repo && !live) throw new Error('--repo needs --live (give --live alone, or both)');
  // checked before anything is written: a refused address leaves no half-made stage behind
  if (live) live = cleanLive(live);
  if (repo) {
    repo = cleanUrl(repo, '--repo');
    repoName(repo); // the folder git clone makes, or a refusal
  }
  out = resolve(out);
  checkOut(out, root);
  const ignore = readFileSync(join(root, '.dockerignore'), 'utf8');
  const allowed = dockerignore(ignore);
  const image = walk(root, [out]).filter((f) => allowed(f) && !NEVER.test(f));
  const hosting = HOSTING.flatMap((name) => {
    const abs = join(root, 'deploy/cloudflare', name);
    if (!existsSync(abs)) throw new Error(`deploy/cloudflare/${name} is missing`);
    return lstatSync(abs).isDirectory() ? walk(abs).map((f) => `deploy/cloudflare/${name}/${f}`) : [`deploy/cloudflare/${name}`];
  }).filter((f) => !NEVER.test(f));
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const f of [...image, ...hosting]) {
    mkdirSync(dirname(join(out, f)), { recursive: true });
    cpSync(join(root, f), join(out, f));
  }
  writeFileSync(join(out, '.dockerignore'), ignore);
  writeFileSync(join(out, MARKER), 'Written by deploy/cloudflare/stage.mjs; emptied and written again by it.\n');
  const published = { live: false, repo: false };
  if (live) {
    const page = join(out, 'apps/web/index.html');
    const html = readFileSync(page, 'utf8');
    if (!pristine(html)) throw new Error('the repository\'s apps/web/index.html already has publish-time links; it must keep its placeholders');
    writeFileSync(page, publish(html, { repo, live }));
    published.live = true;
    published.repo = Boolean(repo);
  }
  return { files: [...image, ...hosting, '.dockerignore', MARKER].sort(), image: image.sort(), published };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, repo: { type: 'string' }, live: { type: 'string' } } });
  const shown = values.out ?? '.stage'; // printed as given: never resolved to an absolute path
  try {
    const r = stage({ out: values.out ?? join(ROOT, '.stage'), repo: values.repo ?? null, live: values.live ?? null });
    console.log(`staged ${r.files.length} files in ${shown}: ${r.image.length} for the image (its build context), the hosting files, .dockerignore`);
    console.log(
      r.published.repo
        ? 'the staged page has its publish-time links (the repository\'s page keeps its placeholders)'
        : r.published.live
          ? 'the staged page has its own address (og:url, og:image); its repository links stay pending (give --repo too once the repository is public)'
          : 'the staged page keeps its placeholders (give --live for the public deployment, and --repo once the repository is public)',
    );
    console.log(`deploy the Worker from ${shown}/deploy/cloudflare/worker and the Pages project from ${shown}/deploy/cloudflare/pages`);
  } catch (e) {
    console.error(`stage: ${e.message}`);
    process.exit(1);
  }
}
