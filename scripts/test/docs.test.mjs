// The documents against the repository: links and anchors resolve, commands exist, and what they state (prices, contract
// ids, limits, versions, refusals, market counts) is what the code and the archived data give. No network: external links
// are not checked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { quoteAdvance, quoteFee } from '../../packages/sdk/src/quote.mjs';
import { decimal7 } from '../../packages/sdk/src/receipt.mjs';
import { REHEARSAL_DEFAULT_AMOUNT } from '../../packages/sdk/src/page.mjs';
import {
  DEFAULT_LIMITS, MAX_OFFERS, MAX_OPEN_NAMED_BURNS, MAX_OPEN_OFFERS, MAX_OPEN_OFFERS_PER_BURN, MAX_OPEN_OFFERS_PER_CLIENT, MAX_OPEN_OFFERS_PER_GROUP, OFFER_GIVES_WAY_MS, OFFER_UNKNOWN_MS, OFFER_WAIT_MS,
} from '../../apps/relayer/settings.mjs';
import { PINNED } from '../../apps/web/deployment.mjs';
import EN from '../../apps/web/i18n-en.mjs';
import ES from '../../apps/web/i18n-es.mjs';
import PT_BR from '../../apps/web/i18n-pt-BR.mjs';
import ZH_CN from '../../apps/web/i18n-zh-CN.mjs';
import ZH_TW from '../../apps/web/i18n-zh-TW.mjs';
import { DEMO_PORT } from '../demo.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const markdownIn = (dir) => readdirSync(join(root, dir), { recursive: true }).filter((f) => f.endsWith('.md')).map((f) => join(dir, f));
const files = ['README.md', 'AGENTS.md', 'packages/sdk/README.md', 'deploy/cloudflare/README.md', ...markdownIn('docs'), ...markdownIn('examples')];

/** A document as one line, so that a sentence is found wherever its lines break. */
const flat = (path) => read(path).replace(/\s+/g, ' ');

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

test('who sent the attempts of 22 December, and with which fees, is what the evidence page says', () => {
  const { steps, relayer, refusals_sent_by: tester } = JSON.parse(read('docs/evidence/circle-testnet-flat/evidence.json'));
  assert.notEqual(tester, relayer);
  const page = read('docs/evidence/README.md');
  for (const g of [tester, relayer]) assert.ok(page.includes(g), g);
  const row = read('README.md').split('\n').find((line) => line.startsWith('|') && line.includes(steps.r1.hash)) ?? '';
  for (const fee of [steps.r1.submittedFee, steps.r1.signedFee]) assert.ok(row.includes(decimal7(BigInt(fee)).replace(/0+$/, '')), `${fee}: ${row}`);
  assert.match(flat('README.md'), /I sent the first two from a separate test account/);
});

test('the refused rehearsals are listed apart from the refused Circle deliveries', () => {
  const hashes = (path) => new Set([...read(path).matchAll(/^\|.*\/tx\/([0-9a-f]{64})\)/gm)].map(([, h]) => h));
  const rehearsed = hashes('docs/evidence/rehearsal-mock/README.md');
  assert.equal(rehearsed.size, 12);
  const circle = read('docs/evidence/README.md');
  for (const h of rehearsed) {
    assert.ok(!circle.includes(h), h);
    assert.ok(existsSync(join(root, `docs/evidence/rehearsal-mock/tx-${h}.json`)), `${h} is archived`);
  }
  for (const f of readdirSync(join(root, 'docs/evidence/rehearsal-mock')).filter((name) => name.startsWith('tx-'))) {
    const { transaction: t } = JSON.parse(read(`docs/evidence/rehearsal-mock/${f}`)).horizon;
    assert.equal(rehearsed.has(t.hash), !t.successful, f);
  }
});

test('no placeholder is left in the documents', () => {
  for (const f of files) assert.doesNotMatch(read(f), /<!--|VERIFYTIME|\bTODO\b|\bTBD\b/, f);
});

test('the documents say how many checks the browser test of signing first has', () => {
  const checks = read('scripts/ui/sign-first.browser.mjs').split('const CHECKS = {')[1].match(/^  async '/gm).length;
  assert.ok(read('docs/testing.md').includes(`headless Chrome, ${checks} checks`), `${checks}`);
});

test('the limits of signing first in the documents are the ones in the code', () => {
  const limits = flat('docs/relayer-limits.md');
  const min = (ms) => ms / 60_000;
  for (const said of [
    `| ${DEFAULT_LIMITS.offerQuotePerIp[0]} per visitor, ${DEFAULT_LIMITS.offerQuotePer48[0]} per /48 | quotes asked for |`,
    `| ${DEFAULT_LIMITS.offerPerIp[0]} per visitor, ${DEFAULT_LIMITS.offerPer48[0]} per /48, ${DEFAULT_LIMITS.offerGlobal[0]} for everyone together |`,
    `| ${MAX_OPEN_OFFERS_PER_CLIENT} per visitor, ${MAX_OPEN_OFFERS_PER_GROUP} per /48, ${MAX_OPEN_OFFERS} for everyone together |`,
    `at most ${MAX_OPEN_NAMED_BURNS} of the ${MAX_OPEN_OFFERS}`,
    `up to ${min(OFFER_WAIT_MS)} minutes for Circle, or ${min(OFFER_UNKNOWN_MS)} when Circle knows no transaction with that hash`,
    `if that has had ${min(OFFER_GIVES_WAY_MS)} minutes and Circle, asked again, still does not know it`,
    `(Circle knows no transaction with that hash after ${min(OFFER_UNKNOWN_MS)}, or after ${min(OFFER_GIVES_WAY_MS)} when another offer needs the place)`,
    `so a visitor can end ${DEFAULT_LIMITS.landPerIp[0]} that way in an hour`,
    `At most ${MAX_OPEN_OFFERS_PER_BURN} offers wait for the same burn`,
    `holding all ${MAX_OPEN_NAMED_BURNS} places takes ${Math.ceil(MAX_OPEN_NAMED_BURNS / MAX_OPEN_OFFERS_PER_BURN)} burns that wait for finality at the same time, and ${Math.ceil(MAX_OPEN_NAMED_BURNS / MAX_OPEN_OFFERS_PER_CLIENT)} addresses`,
    `It keeps at most ${MAX_OFFERS}, for a day`,
  ]) assert.ok(limits.includes(said), said);
  assert.ok(flat('docs/how-it-works.md').includes(`for up to ${min(OFFER_WAIT_MS)} minutes, or ${min(OFFER_UNKNOWN_MS)} if Circle knows no such transaction`));
});

test('the documents say when a signature made in advance ends: used, or over; a trustline only keeps it from being used', () => {
  // the contract asks for the trustline before anything else and stores nothing, so removing the trustline makes it usable again
  assert.ok(flat('docs/limits.md').includes('It ends when it has been used, or after about 7 days. While the address has a USDC trustline it cannot be used, but it can be again if the trustline is removed before then.'));
  assert.ok(flat('docs/how-it-works.md').includes('If the recipient removes the trustline after a delivery, another signature that is still unused can be used until it expires'));
  assert.ok(flat('packages/sdk/README.md').includes('Each stays good until it is used or `validUntilLedger` has passed. While the address has the trustline, none of them can be used.'));
  for (const f of files) assert.doesNotMatch(flat(f), /(?:ends|expires|void|cancelled)[^.]{0,80}(?:opens|has|gets) (?:its|a|the) USDC trustline/i, f);
});

test('the deposits and refusals the documents count are the archived ones', () => {
  const words = { 1: 'one', 3: 'three', 4: 'four', 5: 'five', 13: 'thirteen' };
  const sent = { true: new Set(), false: new Set() };
  const first = { true: 0, false: 0 };
  for (const dir of readdirSync(join(root, 'docs/evidence')).filter((d) => d.startsWith('circle-testnet-'))) {
    for (const f of readdirSync(join(root, 'docs/evidence', dir)).filter((name) => /^tx-[0-9a-f]{64}\.json$/.test(name))) {
      const { transaction: t } = JSON.parse(read(`docs/evidence/${dir}/${f}`)).horizon;
      if (dir !== 'circle-testnet-sign-first') sent[t.successful].add(t.hash);
      else first[t.successful]++;
    }
  }
  const section = (title) => read('docs/evidence/README.md').split(/^## /m).find((part) => part.startsWith(`${title}\n`));
  const hashes = (text) => new Set([...text.matchAll(/stellar\.expert\/explorer\/testnet\/tx\/([0-9a-f]{64})/g)].map(([, h]) => h));
  const deposits = hashes(section('Deposits').split('\n').filter((l) => l.startsWith('|')).join('\n'));
  const refusals = new Set([...hashes(section('Refusals'))].filter((h) => !deposits.has(h)));
  assert.deepEqual(deposits, sent.true);
  assert.deepEqual(refusals, sent.false);
  const [good, bad] = [words[deposits.size], words[refusals.size]];
  for (const path of ['docs/testing.md', 'docs/evidence/README.md']) assert.ok(flat(path).includes(`the ${good} Circle deposits, the ${bad} refusals and the deposit signed first`), path);
  assert.ok(flat('docs/evidence/README.md').includes(`The ${words[first.false]} refusals here come on top of the ${refusals.size} below`));
  assert.ok(flat('README.md').includes(`with ${words[deposits.size - 1]} earlier Circle deposits, the ${refusals.size} Circle deliveries I sent to be refused and the deposit signed first`));
  assert.ok(flat('docs/how-it-works.md').includes(`The ${good} Circle deposits on the [evidence page](evidence/README.md#deposits), and the one that was signed first`));
  for (const path of ['README.md', 'docs/how-it-works.md']) assert.match(read(path), new RegExp(`^\\| Real Circle deposits.*\\[${good}\\]\\(.*\\[one\\]\\(`, 'm'), path);
});

test('the README says how to run it near the top, with the port and versions in use, and stays short', () => {
  const readme = read('README.md');
  const sections = [...readme.replace(/^```[\s\S]*?^```/gm, '').matchAll(/^## (.+)$/gm)].map(([, title]) => title);
  assert.ok([0, 1].includes(sections.indexOf('How to run')), sections.join(', '));
  const how = readme.split('\n## ').find((part) => part.startsWith('How to run\n'));
  const node = JSON.parse(read('package.json')).engines.node.replace(/^>=/, '');
  const [, cli] = /STELLAR_CLI_VERSION: ([\d.]+)/.exec(read('.github/workflows/ci.yml'));
  for (const part of ['npm ci', 'npm run demo', `http://127.0.0.1:${DEMO_PORT}/`, 'PORT=', `Node ${node}`, 'cargo test', `cargo install --locked stellar-cli@${cli}`]) assert.ok(how.includes(part), part);
  assert.ok(read('scripts/verify.sh').includes(`STELLAR_VERSION=${cli}\n`), 'scripts/verify.sh asks for the same version');
  for (const path of ['AGENTS.md', 'docs/testing.md']) assert.ok(flat(path).includes(`stellar-cli ${cli}`), path);
  assert.ok(readme.trimEnd().split('\n').length <= 213, 'the README is longer than 213 lines: move detail to docs/');
});

test('the contract ids in the README and AGENTS.md are the pinned ones', () => {
  const { circle, rehearsal } = PINNED.instances;
  assert.ok(read('README.md').includes(`[\`${circle.contract}\`](https://stellar.expert/explorer/testnet/contract/${circle.contract})`));
  for (const id of [circle.contract, circle.forwarder, rehearsal.contract, rehearsal.forwarder, PINNED.wasmSha256]) assert.ok(read('AGENTS.md').includes(id), `AGENTS.md: ${id}`);
});

test('the README has one table of what is real and what is simulated, with the limits in the code', () => {
  const table = read('README.md').split('\n## ').find((part) => part.startsWith('What is real and what is simulated\n'));
  const row = (name) => {
    const rows = table.split('\n').filter((line) => line.startsWith(`| ${name}`));
    assert.equal(rows.length, 1, name);
    return rows[0];
  };
  for (const name of ['A Circle deposit |', 'Signing on the page |', '`npm run wallet:signer` |']) row(name);
  assert.ok(row('The rehearsal |').includes(EN['step2.disclosure']));
  assert.ok(row(`"${EN['trial.title']}"`).includes('simulated'));
  const [own, ownDay, all, allDay] = ['practicePerIp', 'practiceDayPerIp', 'practiceGlobal', 'practiceDay'].map((k) => DEFAULT_LIMITS[k][0]);
  assert.ok(row('The one-click deposit |').includes(`${own} an hour and ${ownDay} a day for you, ${all} an hour and ${allDay} a day for everyone together`));
  assert.ok(flat('docs/limits.md').includes(`at most ${all} an hour and ${allDay} a day, for everyone together. A visitor gets ${own} an hour and ${ownDay} a day`));
});

test('the statement about other code has one date, and the code it was compared with is linked at a commit', () => {
  const dates = ['README.md', 'docs/prior-art.md'].map((path) => {
    const found = [...flat(path).matchAll(/As of (\d+ \w+ \d{4}) I have found no other code that creates the recipient's account and trustline inside the transaction that calls Circle's forwarder/g)];
    assert.equal(found.length, 1, path);
    return found[0][1];
  });
  assert.equal(dates[0], dates[1]);
  assert.ok(flat('docs/prior-art.md').includes(`on ${dates[1]} (UTC)`), 'the page was read on that day');
  const own = 'https://github.com/tedinroc/';
  for (const [path, text] of [['docs/prior-art.md', read('docs/prior-art.md')], ['README.md', read('README.md').split('\n## ').find((part) => part.startsWith('Earlier ideas'))]]) {
    const links = [...text.matchAll(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:blob|tree)\/([^/)\s]+)[^)\s]*/g)].filter(([url]) => !url.startsWith(own));
    assert.ok(links.length >= 5, path);
    for (const [url, ref] of links) assert.match(ref, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, `${path}: ${url}`);
  }
});

/** First-time CCTP recipients on mainnet, recomputed from the pinned cache (packing: scripts/probe/mainnet-arrivals.mjs). */
function firstArrivals() {
  const { addrs, ops, stages } = JSON.parse(read('docs/market/arrivals-raw.json'));
  const [first, opened, calls] = [new Map(), new Map(), new Map()];
  const arrive = (g, at, tx) => {
    if (g?.startsWith('G') && !(first.get(g)?.at <= at)) first.set(g, { at, tx });
  };
  for (const op of ops) {
    if (!Array.isArray(op) || op[4] !== 1) continue;
    const [kind, , at, tx] = op;
    if (kind === 'f') {
      calls.set(tx, { submitter: addrs[op[5]], domain: op[10] });
      arrive(addrs[op[6]], at, tx);
    } else if (kind === 'c') opened.set(addrs[op[7]], [...(opened.get(addrs[op[7]]) ?? []), { at, funder: addrs[op[6]] }]);
  }
  for (const [kind, , , at, tx, , to] of stages.rpc.packedEvents) if (kind === 'F') arrive(addrs[to], at, tx);
  return [...first].map(([g, { at, tx }]) => {
    const account = (opened.get(g) ?? []).filter((o) => o.at <= at).sort((a, b) => b.at.localeCompare(a.at))[0];
    const fresh = !!account && Date.parse(at) - Date.parse(account.at) <= 86_400_000;
    return { at, month: at.slice(0, 7), fresh, funder: account?.funder ?? '', ...calls.get(tx) };
  });
}

test('the market tables by month and by source chain are what the cached data gives', () => {
  const rows = firstArrivals();
  const page = read('docs/market/arrivals.md');
  const n = (x) => x.toLocaleString('en-US');
  const count = (of, ...tests) => of.filter((r) => tests.every((t) => t(r))).length;
  const fresh = (r) => r.fresh;
  const byOne = (r) => !!r.submitter?.startsWith('GB4CMW3I');
  const otherFunder = (r) => !r.funder.startsWith('GAMYNQ6E');
  const months = [...new Set(rows.map((r) => r.month))].sort();
  assert.equal(months.length, 9);
  for (const month of months) {
    const of = rows.filter((r) => r.month === month);
    const cells = [of.length, count(of, byOne), of.length - count(of, byOne), count(of, fresh), count(of, fresh, otherFunder)].map(n).join(' | ');
    assert.match(page, new RegExp(`^\\| ${month}[^|]* \\| ${cells.replaceAll('|', '\\|')} \\|$`, 'm'), `${month}: ${cells}`);
  }
  const chains = { 5: 'Solana', 6: 'Base', 7: 'Polygon PoS', 0: 'Ethereum', 3: 'Arbitrum', 2: 'OP Mainnet', 1: 'Avalanche', 13: 'Sonic' };
  const young = rows.filter(fresh);
  const inWeek = (r) => r.at >= '2026-12-12T15:25:30Z' && r.at <= '2026-12-19T15:15:56Z';
  assert.deepEqual(new Set(young.map((r) => String(r.domain))), new Set(Object.keys(chains)));
  for (const [domain, name] of Object.entries(chains)) {
    const from = (r) => String(r.domain) === domain;
    const cells = [count(young, from), count(young, from, otherFunder), count(young, from, inWeek)].map(n).join(' | ');
    assert.ok(page.includes(`| ${name} | ${cells} |`), `${name}: ${cells}`);
  }
  const [july, november] = ['2026-07', '2026-11'].map((month) => rows.filter((r) => r.month === month));
  const without = [july, november].map((of) => n(of.length - count(of, byOne)));
  const [base, solana] = ['6', '5'].map((domain) => count(young, inWeek, (r) => String(r.domain) === domain));
  for (const path of ['README.md', 'docs/market/README.md']) {
    const text = flat(path);
    for (const part of [`fell from ${n(july.length)} in July to ${n(november.length)} in November`, n(count(july, byOne)), `from ${without[0]} to ${without[1]}`, `${base} came from Base`, `${solana} from Solana`]) assert.ok(text.includes(part), `${path}: ${part}`);
  }
  // the page says the same two months, in every language
  for (const [name, catalog] of Object.entries({ EN, ES, PT_BR, ZH_CN, ZH_TW })) {
    const numbers = catalog['why.note'].replaceAll(',', '').match(/\d+/g);
    for (const of of [july, november]) assert.ok(numbers.includes(String(of.length)), `${name} why.note: ${of.length}`);
  }
});
