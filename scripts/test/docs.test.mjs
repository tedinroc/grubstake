// The documents against the repository: links and anchors resolve, commands exist, and the prices follow the fee code.
// No network: external links are not checked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { quoteAdvance, quoteFee } from '../../packages/sdk/src/quote.mjs';
import { decimal7 } from '../../packages/sdk/src/receipt.mjs';
import { REHEARSAL_DEFAULT_AMOUNT } from '../../packages/sdk/src/page.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const markdownIn = (dir) => readdirSync(join(root, dir), { recursive: true }).filter((f) => f.endsWith('.md')).map((f) => join(dir, f));
const files = ['README.md', 'packages/sdk/README.md', 'deploy/cloudflare/README.md', ...markdownIn('docs'), ...markdownIn('examples')];

/** GitHub's anchor for each heading of a markdown file, code blocks left out. */
function anchors(path) {
  const seen = new Map();
  const out = new Set();
  for (const [, title] of readFileSync(path, 'utf8').replace(/^```[\s\S]*?^```/gm, '').matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const slug = title.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    out.add(n ? `${slug}-${n}` : slug);
  }
  return out;
}

test('every relative link in the documents leads to a file, and every anchor to a heading', () => {
  for (const file of files) {
    for (const [, link] of read(file).matchAll(/\]\((?!https?:)([^)\s]+)\)/g)) {
      const [path, anchor] = link.split('#');
      const target = path ? resolve(root, dirname(file), path) : join(root, file);
      assert.ok(existsSync(target) && !relative(root, target).startsWith('..'), `${file}: ${link}`);
      if (anchor) assert.ok(anchors(statSync(target).isDirectory() ? join(target, 'README.md') : target).has(anchor), `${file}: ${link}`);
    }
  }
});

test('every npm script and repository script the documents name exists', () => {
  const { scripts } = JSON.parse(read('package.json'));
  for (const file of files) {
    const text = read(file);
    for (const [, name] of text.matchAll(/\bnpm run (?:-s )?([a-z][a-z:]*)/g)) assert.ok(scripts[name], `${file}: npm run ${name}`);
    for (const [, path] of text.matchAll(/\b(?:node|bash|python3 -I) ((?:scripts|docs|examples|deploy)\/[\w./-]+)/g)) assert.ok(existsSync(join(root, path)), `${file}: ${path}`);
  }
});

test('the price examples are what the published fee policy gives', () => {
  const xlmUsd = '0.1111375';
  const networkFeeStroops = 197_879n;
  for (const usdc of [25n, 100n]) {
    const { ok, fee7, breakdown: b } = quoteFee({ arrival7: usdc * 10_000_000n, xlmAdvance7: quoteAdvance(null), xlmUsd, networkFeeStroops });
    assert.ok(ok);
    const kept = decimal7(usdc * 10_000_000n - fee7);
    const cost = decimal7(b.margin7 + b.networkFee7);
    assert.ok(read('README.md').includes(`| ${usdc} USDC | ${kept} | 1.6 | ${cost} |`), `README.md: ${usdc} USDC keeps ${kept}, costs ${cost}`);
    assert.ok(read('docs/fee-policy.md').includes(`| ${usdc} | ${decimal7(b.advanceValue7)} | ${decimal7(b.networkFee7)} | 0.05 | ${decimal7(fee7)} | ${kept} | 1.6 |`), `docs/fee-policy.md: ${usdc}`);
    for (const part of [decimal7(fee7), decimal7(b.advanceValue7), decimal7(b.networkFee7), xlmUsd, '197,879']) assert.ok(read('README.md').includes(part), `README.md: ${part}`);
  }
  assert.ok(read('docs/fee-policy.md').includes(`The field starts at ${REHEARSAL_DEFAULT_AMOUNT} TESTUSD`));
});

test('the three attempts and the fee in the README are the archived ones', () => {
  const dir = 'docs/evidence/circle-testnet-flat/';
  const { steps, quote } = JSON.parse(read(`${dir}evidence.json`));
  const readme = read('README.md');
  for (const [step, result] of [['b0', 'Failed'], ['r1', 'Refused'], ['ok', 'Arrived']]) {
    const { hash } = steps[step];
    const { transaction } = JSON.parse(read(`${dir}tx-${hash}.json`)).horizon;
    const row = readme.split('\n').find((line) => line.startsWith('|') && line.includes(hash)) ?? '';
    assert.ok(row.startsWith(`| ${transaction.created_at.slice(11, 19)} |`), `${step}: sent at ${transaction.created_at}`);
    assert.ok(row.includes(`| ${result}. `), `${step}: ${result}`);
    assert.equal(transaction.successful, step === 'ok', step);
  }
  const { fee, minted } = steps.ok.landed;
  for (const part of [decimal7(BigInt(minted) - BigInt(fee)), decimal7(BigInt(fee)), decimal7(BigInt(quote.advanceValue7)), decimal7(BigInt(quote.networkFeeStroops))]) {
    assert.ok(readme.includes(part), `README.md: ${part}`);
  }
});
