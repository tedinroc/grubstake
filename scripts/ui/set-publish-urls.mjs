#!/usr/bin/env node
// Sets the page's publish-time links in a copy of the page that is deployed: never in the repository's own
// apps/web/index.html, which keeps its placeholders (the page's tests and the i18n build expect them).
// deploy/cloudflare/stage.mjs --live [--repo] does this for the staged copy the demo is deployed from; by hand, on
// a copy of the unpublished page:
//
//   node scripts/ui/set-publish-urls.mjs --file <copy>/apps/web/index.html --live https://<site> [--repo https://github.com/<owner>/<repo>]
//   (--live is the site's origin, without a path)
//   node scripts/ui/set-publish-urls.mjs --check [--file <page>]   # exits 1 while any placeholder is left
//
// Two parts, set together or the first alone:
// - the page's own address (LIVE_URL: og:url and og:image), from --live;
// - the repository links (REPO_URL, REPO_NAME), from --repo. Until they are set the page shows text that needs no
//   link (data-publish="pending": "the repository is not public yet; its link will be added here", and a run block
//   without git clone) and keeps the linked variants hidden (data-publish="ready" hidden). With --repo this script
//   removes the pending variants and shows the ready ones.
// --repo without --live is refused. It never invents an address.
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
export const PAGE = join(here, '../../apps/web/index.html');
const PLACEHOLDER = /REPO_URL|LIVE_URL|REPO_NAME|data-publish="pending"/;
const LIVE_PART = /LIVE_URL/;
const REPO_PART = /REPO_URL|REPO_NAME|data-publish="pending"/;

/** An https address without a trailing slash, or an error. */
export function cleanUrl(value, what) {
  let u;
  try {
    u = new URL(String(value ?? ''));
  } catch {
    throw new Error(`${what}: not an address: ${value}`);
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw new Error(`${what}: use a plain https address: ${value}`);
  return u.href.replace(/\/+$/, '');
}

/**
 * The page's own address for --live: an https origin without a path (og:url is "<it>/" and og:image "<it>/og.png",
 * which check.mjs compares with the site it checks), or an error.
 */
export function cleanLive(value) {
  const l = cleanUrl(value, '--live');
  if (new URL(l).pathname !== '/') throw new Error(`--live: give the site's origin, without a path: ${value}`);
  return l;
}

/** The folder `git clone <repo>` makes. */
export function repoName(repo) {
  const last = new URL(repo).pathname.split('/').filter(Boolean).at(-1) ?? '';
  const name = last.replace(/\.git$/, '');
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`cannot tell the folder name from ${repo}`);
  return name;
}

/** Removes every element whose opening tag matches `marker` (with its content). */
export function dropMarked(html, marker) {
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
    if (end < 0) throw new Error(`unclosed <${tag}> (${marker.source})`);
    html = html.slice(0, m.index) + html.slice(end);
  }
}
const dropPending = (html) => dropMarked(html, /<([a-z][a-z0-9]*)\b[^>]*\bdata-publish="pending"[^>]*>/i);

/**
 * The published page from the unpublished one: the page's own address from `live` (og:url, og:image) and, with
 * `repo`, the repository links (pending text gone, linked variants shown). Without `repo` the repository parts keep
 * their placeholders and their pending wording, as in the repository.
 */
export function publish(html, { repo = null, live }) {
  if (!live) throw new Error('--live is required (--repo alone is refused)');
  if (!pristine(html)) throw new Error('start from the unpublished page: a publish-time link is already set');
  const l = cleanLive(live);
  if (!repo) {
    const out = html.replaceAll('LIVE_URL', l);
    if (LIVE_PART.test(out)) throw new Error('a placeholder for the page\'s own address is still in the page');
    return out;
  }
  const r = cleanUrl(repo, '--repo');
  const name = repoName(r);
  let out = dropPending(html)
    .replace(/(<[^>]*\bdata-publish="ready"[^>]*?)\s+hidden(?=[\s>])/g, '$1')
    .replaceAll('REPO_URL', r)
    .replaceAll('LIVE_URL', l)
    .replaceAll('REPO_NAME', name);
  if (PLACEHOLDER.test(out)) throw new Error('a placeholder is still in the page after publishing');
  if (/data-publish="ready"[^>]*\shidden[\s>]/.test(out)) throw new Error('a linked variant is still hidden');
  return out;
}

/** Which parts of the publish-time links `html` has set: { live (og:url, og:image), repo (the repository links) }. */
export const publishState = (html) => ({ live: !LIVE_PART.test(html), repo: !REPO_PART.test(html) });
/** The page as the repository keeps it: every placeholder in place, nothing published. */
export const pristine = (html) => LIVE_PART.test(html) && REPO_PART.test(html);
/** Whether any placeholder is left (a page with only its own address set still has the repository's). */
export const unpublished = (html) => PLACEHOLDER.test(html);

/** Whether `file` is the repository's own page (which keeps its placeholders). */
export const isRepoPage = (file) => {
  const real = (f) => (existsSync(f) ? realpathSync(f) : resolve(f));
  return real(file) === real(PAGE);
};

/** A path as printed: relative to the working folder when it is under it, else the file's name (never absolute). */
export function shown(file, cwd = process.cwd()) {
  const rel = relative(cwd, resolve(file));
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : basename(file);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const file = opt('--file') ?? PAGE;
  const html = readFileSync(file, 'utf8');
  if (args.includes('--check')) {
    const st = publishState(html);
    if (!st.live || !st.repo) {
      const left = [!st.live && "the page's own address (--live)", !st.repo && 'the repository links (--repo)'].filter(Boolean).join(' and ');
      console.error(`${shown(file)}: still has placeholders for ${left} (deploy/cloudflare/stage.mjs --live [--repo] sets them in the staged copy)`);
      process.exit(1);
    }
    console.log(`${shown(file)}: the publish-time links are set`);
  } else {
    if (!opt('--live')) {
      console.error('usage: node scripts/ui/set-publish-urls.mjs --file <copy>/apps/web/index.html --live <https url> [--repo <https url>] (--repo alone is refused)');
      process.exit(2);
    }
    if (isRepoPage(file)) {
      console.error('the repository\'s apps/web/index.html keeps its placeholders: set the links in a copy (node deploy/cloudflare/stage.mjs --live <url> [--repo <url>], or --file <copy>)');
      process.exit(2);
    }
    if (!pristine(html)) {
      console.error(`${shown(file)}: a publish-time link is already set; start from the unpublished page`);
      process.exit(1);
    }
    let out;
    try {
      out = publish(html, { repo: opt('--repo') ?? null, live: opt('--live') });
    } catch (e) {
      console.error(`set-publish-urls: ${e.message}`); // a refused address: one line, no stack trace, nothing written
      process.exit(1);
    }
    writeFileSync(file, out);
    console.log(`${shown(file)}: ${opt('--repo') ? 'links set' : "the page's own address set; the repository links stay pending"}`);
  }
}
