// Offline checks of the two projections and of the claims the README, the study and the page make from them.
// No Horizon, RPC, relayer or exchange requests.
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { firstUse, reproduce, summarize, verifyFirst } from '../probe/sponsored-openings.mjs';

const root = new URL('../../docs/market/', import.meta.url);
const read = (name) => JSON.parse(readFileSync(new URL(name, root)));
const raw = read('arrivals-raw.json');
const first = read('sponsored-openings.json');
const later = read('sponsored-follow-up.json');
const firstActions = read('first-use.json');

test('every first-day CCTP match joins to its first successful post-setup operation', () => {
  const mintEvents = raw.stages.rpc.packedEvents.filter(([type]) => type === 'F');
  const byDigest = new Map();
  for (const e of mintEvents) {
    const id = createHash('sha256').update(raw.addrs[e[6]]).digest('hex');
    if (!byDigest.has(id)) byDigest.set(id, []);
    byDigest.get(id).push(e);
  }
  let joined = 0;
  const other = [];
  for (const account of first.rows) {
    const day = (t) => {
      const elapsed = Date.parse(t) - Date.parse(account.opened);
      return elapsed >= 0 && elapsed < 86_400_000;
    };
    const matching = (byDigest.get(account.addressSha256) ?? []).filter((e) => day(e[3]));
    if (!matching.length) {
      if (account.first && day(account.first.at)) other.push(account.first.type);
      continue;
    }
    assert.equal(account.first.type, 'invoke_host_function');
    assert.equal(account.first.at, matching[0][3]);
    assert.deepEqual(firstActions.find(([id]) => id === account.first.id), [account.first.id, matching[0][4], 'contract']);
    joined++;
  }
  assert.equal(joined, 11);
  assert.equal(other.length, 30);
  assert.equal(other.filter((t) => t === 'payment').length, 29);
  assert.equal(other.filter((t) => t === 'path_payment_strict_send').length, 1);
});

test('the later check has its own denominator and makes no claim about CCTP', () => {
  const { primary, followUp } = reproduce();
  assert.deepEqual(primary.all, {
    opened: 209, active24h: 41, quiet24h: 168, forwarded24h: 11, activeWithoutForward24h: 30, quietWithForward24h: 0,
    bothStillSponsored: 209, quietStillSponsored: 168, noFollowUpInHistory: 161, quietThenActive: 7,
    quietBothEntriesAtOpeningLedger: 161, reserveEquivalentXLM: 252,
  });
  assert.deepEqual(followUp.all, {
    opened: 25, active24h: 2, quiet24h: 23, bothStillSponsored: 25, quietStillSponsored: 23, noFollowUpInHistory: 23,
    quietThenActive: 0, quietBothEntriesAtOpeningLedger: 23, reserveEquivalentXLM: 34.5,
  });
  assert(first.end < later.start);
  assert.equal(first.rows.filter((v) => !v.first && v.unchanged).length, 161);
  assert.equal(later.rows.filter((v) => !v.first && v.unchanged).length, 23);
});

// The README and the study always state these counts. The page may show them: then a count never appears without its
// denominator, and the same strings carry it in all five languages.
test('the market guide, the study and the page state the sponsored openings with their denominator', async () => {
  // moved from the main README to the market guide, with every caveat; the README may not quote it bare
  const guide = readFileSync(new URL('README.md', root), 'utf8').replace(/\s+/g, ' ');
  assert.doesNotMatch(readFileSync(new URL('../../README.md', root), 'utf8'), /(?<![\d,])(168|209)(?![\d,])/);
  for (const part of ['Two selected sponsors opened 209 accounts', '168 of them did nothing more in their first 24 hours', 'refundable',
    'seven became active later', 'One sponsor opened 137 of the 209']) assert.ok(guide.includes(part), `docs/market/README.md says "${part}"`);
  const study = readFileSync(new URL('sponsored-openings.md', root), 'utf8');
  for (const row of ['| 137 | 10 | 16 | 111 | 111 | 166.5 XLM |', '| 72 | 1 | 14 | 57 | 57 | 85.5 XLM |',
    '| **209** | **11** | **30** | **168** | **168** | **252 XLM** |', '| **25** | **2** | **23** | **23** |']) assert.ok(study.includes(row), row);
  const page = {};
  for (const lang of ['en', 'es', 'pt-BR', 'zh-TW', 'zh-CN']) page[lang] = (await import('../../apps/web/i18n-' + lang + '.mjs')).default;
  const counted = (strings) => Object.keys(strings).filter((k) => /(?<!\d)209(?!\d)/.test(strings[k]) && /(?<!\d)168(?!\d)/.test(strings[k])).sort();
  for (const [lang, strings] of Object.entries(page)) {
    assert.deepEqual(counted(strings), counted(page.en), lang);
    if (strings['why.context'] !== undefined) {
      assert.match(strings['why.context'], /11/, lang);
      assert.match(strings['why.context'], /30/, lang);
    }
  }
});

test('24h is half open and incomplete or inconsistent sponsored history cannot pass as quiet', () => {
  const x = later.rows.find((r) => !r.first);
  const activity = (elapsed) => ({ ...x, unchanged: false, first: {
    type: 'payment', id: String(BigInt(x.id) + 10240n), at: new Date(Date.parse(x.opened) + elapsed).toISOString(),
  } });
  const run = (...rows) => summarize({ ...later, rows }).all;
  assert.equal(run(activity(86_400_000 - 1)).quiet24h, 0);
  assert.equal(run(activity(86_400_000)).quiet24h, 1);
  assert.equal(run({ ...x, status: 'different', unchanged: false }).reserveEquivalentXLM, 0);
  for (const change of [{ first: undefined }, { observedLedger: 1 }, { id: '0' }, { status: 'absent' },
    { addressSha256: 'x' }, { opened: later.end }, { first: { id: x.id, at: x.opened } }]) {
    assert.throws(() => run({ ...x, ...change }));
  }
  assert.throws(() => run(x, x));
  assert.throws(() => summarize(first, { ...raw, stages: { rpc: { ...raw.stages.rpc, complete: false } } }));
});

test('the first use was an ordinary payment for 35 of 48 active accounts in 72 hours', () => {
  const { uses: { report } } = reproduce({ withUses: true });
  assert.deepEqual(report.all, [
    { hours: 24, opened: 209, active: 41, quiet: 168, forward: 11, usdcPayment: 28, xlmPayment: 2 },
    ...[48, 72].map((hours) => ({ hours, opened: 209, active: 48, quiet: 161, forward: 13, usdcPayment: 33, xlmPayment: 2 })),
  ]);
  assert.deepEqual(Object.values(report.bySponsor72).map((r) => [r.active, r.forward, r.usdcPayment]), [[30, 11, 17], [18, 2, 16]]);
  assert.throws(() => firstUse(later, raw, []), /72 hours/);
  assert.throws(() => firstUse(first, raw, firstActions.slice(1)));
  assert.throws(() => firstUse(first, raw, firstActions.concat([firstActions[0]])));
  const wrongEvent = structuredClone(firstActions);
  wrongEvent.find((x) => x[2] === 'contract')[1] = '0'.repeat(64);
  assert.throws(() => firstUse(first, raw, wrongEvent), /matching forwarder/);
});

test('an unrelated asset or payee cannot be counted as first USDC use', async () => {
  const [id, hash] = firstActions.find((r) => r[2] === 'USDC');
  const row = first.rows.find((r) => r.first?.id === id);
  const fixture = { snapshot: { rows: [{ ...row, addressSha256: createHash('sha256').update('payee').digest('hex') }] },
    observations: [[id, hash, 'USDC']] };
  const probe = (changes) => verifyFirst(fixture, async (url) => {
    assert.equal(url, '/operations/' + id);
    return { body: { id, transaction_hash: hash, transaction_successful: true, type: row.first.type, created_at: row.first.at,
      asset_code: 'USDC', asset_type: 'credit_alphanum4', asset_issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
      to: 'payee', ...changes } };
  });
  assert.equal(await probe({}), 1);
  for (const replacement of [{ to: 'someone else' }, { asset_issuer: 'wrong' }, { asset_code: 'other' },
    { transaction_successful: false }, { transaction_hash: 'another' }]) await assert.rejects(probe(replacement));
});

test('248 charged fees are distinct from refundable balances, 11 recipients from 14 deliveries', () => {
  const { charges: { report, expected, fees } } = reproduce({ withFees: true });
  assert.equal(fees.size, 248);
  assert.equal(expected.length, fees.size);
  assert.deepEqual(report, {
    initial: { n: 209, chargedStroops: 583166, medianStroops: 400 },
    later: { n: 25, chargedStroops: 11100, medianStroops: 400 },
    matchedSetups: { n: 11, chargedStroops: 4500, medianStroops: 400 },
    firstForwards: { n: 11, chargedStroops: 2755947, paidBySponsor: 10 },
    forwards: { n: 14, chargedStroops: 3506676, paidBySponsor: 12, repeatRecipients: 3 },
  });
});

test('the sampled sponsor: 992 of 1,200 accounts never used, by the definition in the file, as the guide and the README say', () => {
  const { accounts, sponsor } = read('sponsored-sample.json');
  const HOUR = 720; // ledgers
  const unused = accounts.filter(([, sequence, changed, xlm, lines]) => {
    const seq = BigInt(sequence);
    const last = Number(seq >> 32n) + HOUR;
    return (seq & 0xffffffffn) === 0n && xlm === 0 && changed <= last && lines.every(([balance, at]) => balance === 0 && at <= last);
  });
  assert.deepEqual([accounts.length, new Set(accounts.map(([id]) => id)).size, unused.length], [1200, 1200, 992]);
  assert.equal(Math.round((100 * unused.length) / accounts.length), 83);
  const guide = readFileSync(new URL('README.md', root), 'utf8');
  assert.ok(guide.includes(sponsor) && guide.includes('992 of them (83%) had never been used'));
  assert.match(readFileSync(new URL('../../README.md', root), 'utf8'), /83% of 1,200 accounts I sampled from\s+those it sponsors\s+had never been used/);
});
