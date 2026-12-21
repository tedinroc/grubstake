#!/usr/bin/env node
// The page's text: apps/web/i18n-<locale>.mjs are the source (edit them directly, all five languages together;
// scripts/test/web-i18n.test.mjs keeps their keys and placeholders in step). This script rewrites each catalog
// in one canonical form (keys in the English catalog's order) and renders apps/web/index.html from
// page.template.mjs and the English catalog, so the page's static English is exactly the catalog's.
//
//   node scripts/ui/i18n/build.mjs           # rewrite the six files (unchanged files are not touched)
//   node scripts/ui/i18n/build.mjs --check   # exit 1 when a file would change (npm test runs the same check)
//   node scripts/ui/i18n/build.mjs --force   # also when index.html has publish-time links (renders it unpublished)
//
// A key missing from a language, or one only that language has, stops the build. So does an index.html with any
// publish-time link set: those belong only in the staged copy that is deployed (deploy/cloudflare/stage.mjs),
// and rebuilding would silently put the placeholders back; --force renders it again with them.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { render } from './page.template.mjs';
import { pristine } from '../set-publish-urls.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const WEB = join(ROOT, 'apps/web');
export const LOCALES = ['en', 'zh-TW', 'zh-CN', 'es', 'pt-BR'];

/** A catalog module's text: the header, then one "key": "text" line per key in `keys` order. */
export function catalogText(locale, catalog, keys) {
  const body = keys.map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(catalog[k])},`).join('\n');
  return (
    `// The page's ${locale} catalog: ${keys.length} keys. The catalogs are the source of the page's text: edit them in all five\n` +
    `// languages together (scripts/test/web-i18n.test.mjs), then run node scripts/ui/i18n/build.mjs, which rewrites\n` +
    `// them in this form and apps/web/index.html from scripts/ui/i18n/page.template.mjs.\n` +
    `export default Object.freeze({\n${body}\n});\n`
  );
}

/** The six generated files from the five catalogs: Map(path -> text). */
export function generate(catalogs) {
  const keys = Object.keys(catalogs.en);
  for (const l of LOCALES) {
    const have = new Set(Object.keys(catalogs[l]));
    const missing = keys.filter((k) => !have.has(k));
    const extra = [...have].filter((k) => !Object.hasOwn(catalogs.en, k));
    if (missing.length || extra.length) throw new Error(`${l}: missing [${missing.join(', ')}], extra [${extra.join(', ')}]`);
  }
  const out = new Map();
  for (const l of LOCALES) out.set(join(WEB, `i18n-${l}.mjs`), catalogText(l, catalogs[l], keys));
  out.set(join(WEB, 'index.html'), render(catalogs.en));
  return out;
}

/** The five catalogs as the page loads them. */
export async function readCatalogs() {
  const catalogs = {};
  for (const l of LOCALES) catalogs[l] = (await import(pathToFileURL(join(WEB, `i18n-${l}.mjs`)).href)).default;
  return catalogs;
}

/** Throws when `html` (index.html as found) has any publish-time link set: the repository's page keeps its placeholders. */
export function assertUnpublished(html) {
  if (html !== null && !pristine(html)) {
    throw new Error(
      'apps/web/index.html has its publish-time links set (set-publish-urls.mjs was run on the repository\'s page). They belong only in the staged copy that is deployed (node deploy/cloudflare/stage.mjs --live <url> [--repo <url>]); nothing was written. Rebuild it with its placeholders: node scripts/ui/i18n/build.mjs --force',
    );
  }
}

/** The generated files that differ from what is on disk. */
export async function drift() {
  const files = generate(await readCatalogs());
  return [...files].filter(([file, text]) => !existsSync(file) || readFileSync(file, 'utf8') !== text);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const check = process.argv.includes('--check');
  const page = join(WEB, 'index.html');
  if (!process.argv.includes('--force')) {
    try {
      assertUnpublished(existsSync(page) ? readFileSync(page, 'utf8') : null);
    } catch (e) {
      console.error(e.message);
      process.exit(1);
    }
  }
  const changed = await drift();
  for (const [file, text] of changed) {
    const name = file.slice(ROOT.length + 1);
    if (check) console.log(`would change ${name}`);
    else {
      writeFileSync(file, text);
      console.log(`wrote ${name}`);
    }
  }
  console.log(`${check ? 'checked' : 'built'}: ${LOCALES.length} catalogs and index.html; ${changed.length} file(s) ${check ? 'differ' : 'written'}`);
  if (check && changed.length) process.exit(1);
}
