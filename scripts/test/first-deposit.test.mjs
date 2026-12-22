// The counts docs/market/first-deposit/README.md states, recomputed offline from its two pinned files, and the documents
// that repeat them. No network.
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { reproduce } from '../../docs/market/first-deposit/reproduce.mjs';

const root = new URL('../../', import.meta.url);
const text = (path) => readFileSync(new URL(path, root), 'utf8').replace(/\s+/g, ' ');
const result = reproduce();
const thousands = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ',');
const share = (n, of) => ((100 * n) / of).toFixed(1) + '%';

test('the history and what the largest funder does to it', () => {
  assert.deepEqual(result.history, {
    recipients: 12_469, openedWithinDay: 2_264, topFunder: 'GAMYNQ6E', openedByTopFunder: 1_527, withoutTopFunder: [737, 7_927],
    medianGapSeconds: 1_600, medianGapWithoutTopFunder: 973,
  });
  // The cached summary of the arrivals study, computed by another script, agrees.
  const { recipients } = JSON.parse(readFileSync(new URL('docs/market/arrivals-summary.json', root)));
  assert.equal(recipients.gRecipientsWithKnownArrival, result.history.recipients);
  assert.equal(recipients.createdWithin24hOfFirstArrival, result.history.openedWithinDay);
});

test('one complete week: 46 of 139 accounts were less than a day old, opened by 22 funders', () => {
  const { week, cases } = result;
  assert.deepEqual([week.firstArrivals, week.openedWithinDay, week.funders, week.shortestGapSeconds], [139, 46, 22, 15]);
  assert.equal(cases.length, 46);
  assert.equal(new Set(cases.map((c) => c.setup)).size, 46);
  for (const c of cases) assert.notEqual(c.setup, c.mint);
  // No single funder carries the result: without any one of them the share is at least 28.5%.
  assert.deepEqual([week.withoutFunder.GAKJQCSO, week.withoutFunder.GC3XQ7GM], [[37, 130], [35, 116]]);
  assert.equal(Math.min(...Object.values(week.withoutFunder).map(([n, of]) => n / of)), 37 / 130);
});

test('the stricter count: 16, of which 14 were sponsored and 2 were throwaway accounts', () => {
  const { strict, cases, burns } = result;
  assert.deepEqual([strict.cases, strict.sponsored, strict.topFunder, strict.openedByTopFunder, strict.medianAmount], [16, 14, 'GC3XQ7GM', 11, 14.7]);
  assert.deepEqual(cases.filter((c) => c.strict && c.setupType === 'plain').map((c) => [c.id, c.funder]), [[28, 'GAKJQCSO'], [29, 'GAKJQCSO']]);
  assert.deepEqual(cases.filter((c) => c.setupType === 'sponsored twice' && c.otherTransactions === 0).map((c) => c.id), [37]);
  assert.deepEqual(strict.gaps, { cases: 16, setupBeforeBurn: 16, medianSetupToBurn: 3_339, medianBurnToReceipt: 22 });
  assert.deepEqual(strict.gapsWithoutTopFunder, { cases: 5, setupBeforeBurn: 5, medianSetupToBurn: 34, medianBurnToReceipt: 51 });
  assert.deepEqual(burns.filter((b) => [28, 29].includes(b.id)).map((b) => b.setupToBurn), [8, 10]);
});

test('the README and the market index repeat these numbers with their caveat', () => {
  const { recipients, openedWithinDay, openedByTopFunder, withoutTopFunder: [rest, of] } = result.history;
  for (const path of ['README.md', 'docs/market/README.md', 'docs/market/first-deposit/README.md']) {
    const doc = text(path);
    for (const part of [`${thousands(openedWithinDay)} of ${thousands(recipients)}`, share(openedWithinDay, recipients), thousands(openedByTopFunder),
      `${rest} of ${thousands(of)}`, share(rest, of), '46 of 139']) {
      assert.ok(doc.includes(part), `${path} says ${part}`);
    }
  }
});
