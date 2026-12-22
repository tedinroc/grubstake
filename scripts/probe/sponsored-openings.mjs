// A setup-first check of two sponsored workflows. Run with no options to
// reproduce the published snapshot offline. --collect issues public, read-only
// Horizon GETs and prints a NEW projection to stdout. No writes or signing.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { MAINNET_USDC_ISSUER } from '../../packages/sdk/src/quote.mjs';

const root = new URL('../../docs/market/', import.meta.url);
const sponsors = [
  'GC3XQ7GM6XO36MORCS2SRHHEC2G52FMO4FHPLKUG76EKMTF73ZRH4HWR',
  'GCMZMAC356JWPEH5QQ7A3RRVZYNHEIYGWN42DSQWGT7FG45WSFD6L2E3',
];
const primary = { start: '2026-12-12T16:00:00Z', end: '2026-12-18T15:00:00Z', fromLedger: 65_959_479 };
// Later openings have no matching complete mint window. Repeat only the
// Horizon outcomes for these same two addresses, never infer receipt counts.
const followUp = { start: '2026-12-19T16:00:00Z', end: '2026-12-20T16:00:00Z', fromLedger: 66_080_437 };
const checkpoint = 66_117_000;
const day = 86_400_000;
const digest = (s) => createHash('sha256').update(s).digest('hex');
const isUsdc = (b) => b.asset_type === 'credit_alphanum4' && b.asset_code === 'USDC' && b.asset_issuer === MAINNET_USDC_ISSUER;
const ledger = (id) => Number(BigInt(id) >> 32n);
const publicOrigin = 'https://horizon.stellar.org';

async function get(path, { optional = false } = {}) {
  await wait(1300);
  const r = await fetch(publicOrigin + path, {
    redirect: 'error', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok && !(optional && r.status === 404)) throw new Error('Stopped at Horizon HTTP ' + r.status);
  const body = await r.json();
  if (!r.ok) assert.equal(body.status, 404);
  return { body, date: r.headers.get('date'), latest: Number(r.headers.get('latest-ledger')) };
}

async function openings(sponsor, read, { start, end, fromLedger }) {
  let cursor = String(BigInt(fromLedger - 1) << 32n);
  const ops = [];
  let complete = false;
  for (let page = 0; page < 20; page++) {
    const { body } = await read('/accounts/' + sponsor + '/operations?cursor=' + cursor + '&order=asc&limit=200');
    const rows = body._embedded.records;
    for (const row of rows) {
      assert(row.transaction_successful && BigInt(row.id) > BigInt(cursor));
      cursor = row.paging_token;
      if (row.created_at >= start && row.created_at < end) ops.push(row);
    }
    if (rows.at(-1)?.created_at >= end) { complete = true; break; }
    if (rows.length < 200) break;
  }
  assert(complete, 'Incomplete sponsor history');
  const out = [];
  for (const c of ops.filter((x) => x.type === 'create_account' && x.funder === sponsor)) {
    // The four consecutive operation IDs must be the first four in the same
    // transaction. This describes what Horizon indexed against this sponsor.
    const group = ops.filter((x) => x.transaction_hash === c.transaction_hash);
    assert.deepEqual(group.map((o) => o.type), [
      'begin_sponsoring_future_reserves', 'create_account', 'change_trust', 'end_sponsoring_future_reserves',
    ]);
    const [begin, , line, finish] = group;
    assert.equal(begin.sponsored_id, c.account);
    assert.equal(begin.source_account, sponsor);
    assert.equal(c.source_account, sponsor);
    assert.equal(c.starting_balance, '0.0000000');
    assert.equal(c.sponsor, sponsor);
    assert.equal(line.sponsor, sponsor);
    assert.equal(line.source_account, c.account);
    assert.equal(line.trustor, c.account);
    assert(isUsdc(line) && line.limit === '922337203685.4775807');
    assert.equal(finish.source_account, c.account);
    assert.equal(finish.begin_sponsor, sponsor);
    assert.equal(BigInt(c.id) % 4096n, 2n);
    group.forEach((o, i) => assert.equal(BigInt(o.id), BigInt(c.id) - 1n + BigInt(i)));
    out.push({ id: c.id, setup: c.transaction_hash, g: c.account, opened: c.created_at, sponsor, after: finish.id });
  }
  return out;
}

/** Minimize the stored projection. Exclude balances, counterparties and memos.
 * The address digest is an exact join key, not anonymization. All inputs are public. */
export async function collect(read = get, { later = false } = {}) {
  const period = later ? followUp : primary;
  const { start, end, fromLedger } = period;
  const base = (await read('/ledgers/' + fromLedger)).body;
  assert.equal(base.sequence, fromLedger);
  assert(Date.parse(base.closed_at) < Date.parse(start));
  assert.equal(base.base_reserve_in_stroops, 5_000_000);
  const barrier = (await read('/ledgers/' + checkpoint)).body;
  assert.equal(barrier.sequence, checkpoint);
  assert(Date.parse(barrier.closed_at) >= Date.parse(end) + day);
  assert.equal(barrier.base_reserve_in_stroops, base.base_reserve_in_stroops);
  const rows = [];
  const observed = [];
  const openingsByAccount = [];
  for (const sponsor of sponsors) openingsByAccount.push(...await openings(sponsor, read, period));
  assert(openingsByAccount.length > 0 && openingsByAccount.length <= 300, 'Unexpected cohort size');
  assert.equal(new Set(openingsByAccount.map((v) => v.g)).size, openingsByAccount.length);
  for (const { g, sponsor, id, setup, opened, after } of openingsByAccount) {
    const path = '/accounts/' + g;
    const history = await read(path + '/operations?cursor=' + after + '&order=asc&limit=1');
    const current = await read(path, { optional: true });
    for (const r of [history, current]) {
      assert(Date.parse(r.date) > Date.parse(end) + day);
      observed.push(Date.parse(r.date));
    }
    const first = history.body._embedded.records[0];
    if (first) {
      assert(first.transaction_successful && BigInt(first.id) > BigInt(after));
      assert(Date.parse(first.created_at) >= Date.parse(opened));
    }
    const b = current.body;
    let status = 'absent';
    let unchanged = false;
    if (b.status !== 404) {
      assert.equal(b.account_id, g);
      assert(current.latest >= checkpoint);
      const line = b.balances.find(isUsdc);
      status = b.sponsor === sponsor && line?.sponsor === sponsor ? 'both' : 'different';
      unchanged = status === 'both' && b.last_modified_ledger === ledger(id) && line.last_modified_ledger === ledger(id);
    }
    rows.push({
      sponsor: sponsor.slice(0, 8), id, setup, opened, addressSha256: digest(g),
      first: first ? { id: first.id, at: first.created_at, type: first.type } : null,
      status, unchanged, observedLedger: current.latest || null,
    });
  }
  return { start, end, observed: [new Date(Math.min(...observed)).toISOString(), new Date(Math.max(...observed)).toISOString()],
    reserveStroops: base.base_reserve_in_stroops, rows };
}

export function summarize(snapshot, raw) {
  const { rows, observed, reserveStroops } = snapshot;
  const later = snapshot.start === followUp.start;
  const { start, end } = later ? followUp : primary;
  assert.deepEqual([snapshot.start, snapshot.end, reserveStroops], [start, end, 5_000_000]);
  assert(Date.parse(observed[0]) >= Date.parse(end) + day && Date.parse(observed[1]) >= Date.parse(observed[0]));
  const rpc = later ? null : raw.stages.rpc;
  const mints = rpc?.packedEvents.filter((x) => x[0] === 'F') ?? [];
  if (!later) {
    assert(rpc.complete && rpc.startLedger === 65_959_479 && rpc.endLedger === 66_080_437);
    assert.equal(mints.length, 4006);
    assert(Date.parse(mints[0][3]) < Date.parse(start) && Date.parse(mints.at(-1)[3]) >= Date.parse(end) + day);
  }
  assert(rows.length > 0);
  assert.equal(rows.length, new Set(rows.map((x) => x.addressSha256)).size);
  assert.equal(rows.length, new Set(rows.map((x) => x.id)).size);
  assert.equal(rows.length, new Set(rows.map((x) => x.setup)).size);
  const index = new Map();
  for (const e of mints) {
    const key = digest(raw.addrs[e[6]]);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(Date.parse(e[3]));
  }
  const names = sponsors.map((x) => x.slice(0, 8));
  const measured = rows.map((x) => {
    assert(names.includes(x.sponsor) && x.opened >= start && x.opened < end);
    assert.match(x.addressSha256, /^[0-9a-f]{64}$/);
    assert.match(x.setup, /^[0-9a-f]{64}$/);
    assert.equal(BigInt(x.id) % 4096n, 2n);
    assert(['both', 'different', 'absent'].includes(x.status));
    assert(x.status === 'absent' || (Number.isSafeInteger(x.observedLedger) && x.observedLedger >= checkpoint));
    assert(typeof x.unchanged === 'boolean' && (!x.unchanged || x.status === 'both'));
    const t = Date.parse(x.opened);
    if (x.first !== null) {
      assert(BigInt(x.first.id) > BigInt(x.id) + 2n && Date.parse(x.first.at) >= t);
      assert(Date.parse(x.first.at) <= Date.parse(observed[1]));
    }
    const active = !!x.first && Date.parse(x.first.at) < t + day;
    const receipts = (index.get(x.addressSha256) || []).filter((at) => at >= t && at < t + day);
    return { ...x, active, cctp: receipts.length > 0 };
  });
  const counts = (group) => {
    const count = (fn) => group.filter(fn).length;
    const quiet = count((x) => !x.active);
    const quietStillSponsored = count((x) => !x.active && x.status === 'both');
    return {
      opened: group.length, active24h: group.length - quiet, quiet24h: quiet,
      ...(later ? {} : { forwarded24h: count((x) => x.cctp), activeWithoutForward24h: count((x) => x.active && !x.cctp),
        quietWithForward24h: count((x) => !x.active && x.cctp) }),
      bothStillSponsored: count((x) => x.status === 'both'), quietStillSponsored,
      noFollowUpInHistory: count((x) => !x.first),
      quietThenActive: count((x) => !x.active && x.first),
      quietBothEntriesAtOpeningLedger: count((x) => !x.active && x.unchanged),
      reserveEquivalentXLM: quietStillSponsored * 3 * reserveStroops / 1e7,
    };
  };
  return { start, end, observed, all: counts(measured),
    bySponsor: Object.fromEntries(names.map((id) => [id, counts(measured.filter((v) => v.sponsor === id))])) };
}

// Match the actual fees paid for opening and delivery. Do not price the
// refundable balance requirement as a fee, or add unrelated transactions.
function chargedFees(snapshot, check, raw, charges) {
  const fees = new Map(charges.map(([h, ...v]) => [h, v]));
  assert.equal(charges.length, fees.size);
  const recipients = new Map(snapshot.rows.map((a) => [a.addressSha256, a]));
  const forwards = [];
  for (const e of raw.stages.rpc.packedEvents) {
    if (e[0] !== 'F') continue;
    const a = recipients.get(digest(raw.addrs[e[6]]));
    if (!a || e[3] < a.opened || Date.parse(e[3]) >= Date.parse(a.opened) + day) continue;
    forwards.push({ ...a, mint: e[4] });
  }
  // Unit of analysis is the opening. A recipient can be paid more than once.
  // Choose the earliest event from the ledger-ordered cache for its first fee.
  const first = new Map();
  const count = new Map();
  for (const row of forwards) {
    if (!first.has(row.setup)) first.set(row.setup, row);
    count.set(row.setup, (count.get(row.setup) ?? 0) + 1);
  }
  const initial = [...first.values()];
  const opening = (a) => [a.setup, a.sponsor, 4, a.id];
  const expected = [...snapshot.rows.map(opening), ...check.rows.map(opening),
    ...forwards.map((a) => [a.mint, a.sponsor, 1, null])];
  assert.equal(expected.length, fees.size);
  assert.equal(new Set(expected.map(([h]) => h)).size, fees.size);
  for (const [h, , n] of expected) {
    const [cost, ops, paid, source] = fees.get(h);
    assert(Number.isSafeInteger(cost) && cost > 0);
    assert.equal(ops, n);
    assert.equal(typeof paid, 'boolean');
    assert.equal(typeof source, 'boolean');
    if (n === 4) assert(paid && source);
  }
  const add = (hashes) => hashes.reduce((sum, h) => sum + fees.get(h)[0], 0);
  const sum = (rows) => add(rows.map((a) => a.setup));
  const total = (rows) => ({
    n: rows.length, chargedStroops: sum(rows),
    medianStroops: rows.map((a) => fees.get(a.setup)[0]).sort((a, b) => a - b)[Math.floor(rows.length / 2)],
  });
  const report = {
    initial: total(snapshot.rows), later: total(check.rows), matchedSetups: total(initial),
    firstForwards: { n: initial.length, chargedStroops: add(initial.map((a) => a.mint)),
      paidBySponsor: initial.filter((a) => fees.get(a.mint)[2]).length },
    forwards: { n: forwards.length, chargedStroops: add(forwards.map((a) => a.mint)),
      paidBySponsor: forwards.filter((a) => fees.get(a.mint)[2]).length,
      repeatRecipients: [...count.values()].filter((n) => n > 1).length },
  };
  return { fees, expected, report };
}

/** A bounded, read-only cross-check. One transaction in this sample used
 * another source account. Fall back to the hash when a page omits it. */
export async function verifyFees({ expected, fees }, read = get) {
  const found = new Map();
  for (const address of sponsors) {
    const rows = expected.filter(([, name]) => name === address.slice(0, 8));
    const wanted = new Set(rows.map(([h]) => h));
    let cursor = String(rows.filter((r) => r[3]).map((r) => BigInt(r[3])).reduce((a, b) => a < b ? a : b) - 3n);
    for (let i = 0; i < 9; i++) {
      const page = (await read('/accounts/' + address + '/transactions?limit=100&order=asc&cursor=' + cursor)).body._embedded.records;
      for (const tx of page) if (wanted.delete(tx.hash)) found.set(tx.hash, tx);
      if (!wanted.size || page.length < 100 || page.at(-1).created_at > followUp.end) break;
      cursor = page.at(-1).paging_token;
    }
    assert(wanted.size <= 12, 'Horizon page coverage changed. Inspect the affected window.');
    for (const h of wanted) found.set(h, (await read('/transactions/' + h)).body);
    for (const [h] of rows) {
      const t = found.get(h);
      assert(t.successful && t.hash === h);
      assert.deepEqual([Number(t.fee_charged), t.operation_count,
        t.fee_account === address, t.source_account === address], fees.get(h), h);
    }
  }
  return found.size;
}

// Classify the FIRST subsequent successful indexed operation. All 209 have
// at least 72 hours of Horizon follow-up. The complete mint window is shorter
// for some accounts, so only claim matches for specific positive observations.
export function firstUse(snapshot, raw, observations) {
  const byId = new Map(observations.map(([id, hash, kind]) => [id, { hash, kind }]));
  assert.equal(byId.size, observations.length);
  const events = raw.stages.rpc.packedEvents.filter((e) => e[0] === 'F');
  const seen = new Set();
  const rows = snapshot.rows.map((r) => {
    const start = Date.parse(r.opened);
    assert(Date.parse(snapshot.observed[0]) >= start + 3 * day, 'Need 72 hours of follow-up');
    if (!r.first) return { sponsor: r.sponsor, elapsed: Infinity };
    assert(!seen.has(r.first.id));
    seen.add(r.first.id);
    const { hash, kind } = byId.get(r.first.id) ?? {};
    assert.match(hash, /^[a-f0-9]{64}$/);
    const elapsed = Date.parse(r.first.at) - start;
    assert(elapsed >= 0);
    if (r.first.type === 'invoke_host_function') {
      assert.equal(kind, 'contract');
      assert(events.some((e) => e[4] === hash && e[3] === r.first.at && e[2] === ledger(r.first.id)
        && digest(raw.addrs[e[6]]) === r.addressSha256), 'First contract call missing matching forwarder event');
    } else {
      assert(['payment', 'path_payment_strict_send'].includes(r.first.type));
      assert(['native', 'USDC'].includes(kind));
    }
    return { sponsor: r.sponsor, elapsed, kind };
  });
  assert.equal(seen.size, byId.size);
  const summarizeUntil = (list, hours) => {
    const active = list.filter((r) => r.elapsed < hours * 3_600_000);
    const count = (key) => active.filter((r) => r.kind === key).length;
    return { hours, opened: list.length, quiet: list.length - active.length, active: active.length,
      forward: count('contract'), usdcPayment: count('USDC'), xlmPayment: count('native') };
  };
  return {
    all: [24, 48, 72].map((h) => summarizeUntil(rows, h)),
    bySponsor72: Object.fromEntries(sponsors.map((s) => {
      const name = s.slice(0, 8);
      return [name, summarizeUntil(rows.filter((r) => r.sponsor === name), 72)];
    })),
  };
}

export async function verifyFirst({ snapshot, observations }, read = get) {
  const accounts = new Map(snapshot.rows.filter((r) => r.first).map((r) => [r.first.id, r]));
  for (const [id, hash, kind] of observations) {
    assert.match(id, /^[0-9]+$/);
    const row = accounts.get(id);
    const { body: op } = await read('/operations/' + id);
    assert(op.transaction_successful && op.id === id && op.transaction_hash === hash);
    assert.equal(op.type, row.first.type);
    assert.equal(op.created_at, row.first.at);
    if (kind === 'contract') assert.equal(op.type, 'invoke_host_function');
    else {
      assert(['payment', 'path_payment_strict_send'].includes(op.type));
      assert.equal(digest(op.to), row.addressSha256);
      assert(kind === 'USDC' ? isUsdc(op) : kind === 'native' && op.asset_type === 'native');
    }
    accounts.delete(id);
  }
  assert.equal(accounts.size, 0);
  return observations.length;
}

export function reproduce({ withFees = false, withUses = false } = {}) {
  const original = readFileSync(new URL('arrivals-raw.json', root));
  assert.equal(digest(original), 'c30d67dbbe342b348ac84993cf6489deedbc82fce1deade58054d17cf35a113b');
  const pinned = (file, hash) => {
    const content = readFileSync(new URL(file, root));
    assert.equal(digest(content), hash, 'Use the original ' + file + ' for this snapshot.');
    return JSON.parse(content);
  };
  const snapshot = pinned('sponsored-openings.json', '09d686dec18c81f589e8d246961424867c932c5e2ff6493d6af835d9eb143a39');
  const check = pinned('sponsored-follow-up.json', '363a90ec91b50c7f1a53d3f6ed7a36fbf35752bcd4539bf2b2b79f679bb17ef7');
  assert.equal(snapshot.start, primary.start);
  assert.equal(check.start, followUp.start);
  const combined = snapshot.rows.concat(check.rows);
  assert.equal(combined.length, new Set(combined.map((v) => v.addressSha256)).size);
  const raw = JSON.parse(original);
  const result = { primary: summarize(snapshot, raw), followUp: summarize(check) };
  if (withUses) {
    const observations = pinned('first-use.json', '334ec7f22afd466a0cdf0192bc60d039bf3d79a500088d68119cbe69b254c80c');
    result.uses = { snapshot, observations, report: firstUse(snapshot, raw, observations) };
  }
  if (withFees) {
    const charges = pinned('charged-fees.json', '69ad9438186b0ba48bde0c23e052303ad3d164bc15b6ffd17e8f42e33c0d386b');
    result.charges = chargedFees(snapshot, check, raw, charges);
  }
  return result;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.includes('--collect')) {
    console.log(JSON.stringify(await collect(get, { later: process.argv.includes('--later') }), null, 2));
  } else {
    const { charges, uses, ...result } = reproduce({ withFees: true, withUses: true });
    if (process.argv.includes('--verify-first')) {
      const n = await verifyFirst(uses);
      console.error(n + ' first successful operations matched Horizon.');
    }
    if (process.argv.includes('--verify-fees')) {
      const n = await verifyFees(charges);
      console.error(n + ' transaction fees and payer roles matched Horizon.');
    }
    if (process.argv.includes('--json')) console.log(JSON.stringify({ ...result, costs: charges.report, firstUse: uses.report }, null, 2));
    else {
      console.log('Selected sponsors · successful operations indexed by Horizon · first 24 hours');
      for (const sample of Object.values(result)) {
        console.log(sample.start, 'through', sample.end, '(exclusive)');
        console.table({ ...sample.bySponsor, all: sample.all });
        console.log('Read between', sample.observed.join(' and '));
      }
      console.log('Reserve equivalent is refundable minimum balance. No lost funds, adoption or failed payments are inferred.');
      console.log('First successful operation after setup in the original group. All use the same denominator.');
      console.table(uses.report.all);
      console.table(uses.report.bySponsor72);
      console.log('Separate network charges · 10,000,000 stroops per XLM');
      console.table(charges.report);
    }
  }
}
