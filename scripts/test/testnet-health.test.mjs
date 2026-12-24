// scripts/testnet-health.mjs: the rent formula, the TTL thresholds and coverage, and the exit code
// (no network; the CLI is run once against an address that refuses connections).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Address, StrKey } from '@stellar/stellar-sdk';
import { MAIN_SOURCE_DOMAINS, circleDomainEntries, landingEntries, minLedgersFor, signFirstEntries } from '../extend-ttl.mjs';
import {
  D,
  DOMAIN_TTL_FIX,
  EXTEND_TTL_FIX,
  OFFER_DAYS,
  TTL_FAIL_DAYS,
  TTL_WARN_DAYS,
  TTL_WARN_SIGN_FIRST_DAYS,
  TTL_WARN_SIGN_FIRST_LEDGERS,
  amountCheck,
  balanceDetail,
  balanceLevel,
  domainTtlChecks,
  exitCodeFor,
  forwarderCheck,
  KEEPER_IDLE_H,
  KEEPER_STALE_H,
  QUOTE_WINDOW_H,
  keeperAge,
  offerRentCheck,
  quoteBasis,
  quoteCheck,
  projectStateWindow,
  rehearsalStressFee,
  rentFeePer1Kb,
  signFirstPinned,
  stopped,
  ttlChecks,
  ttlEntries,
  ttlLevel,
} from '../testnet-health.mjs';
import { offerNetworkFee } from '../../packages/sdk/src/offer.mjs';
import { quoteFee } from '../../packages/sdk/src/quote.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** Testnet's rent configuration on 2026-12-19 (configSettingContractLedgerCostV0). */
const TESTNET = { target: 7_000_000_000n, low: -17_000n, high: 10_000n, growth: 5000n };
const cfg = (target, low, high, growth) => ({ target: BigInt(target), low: BigInt(low), high: BigInt(high), growth: BigInt(growth) });

test('the ledger metadata already contains the window average. No second time lag', () => {
  const t = Date.parse('2026-12-22T06:00:00Z');
  const back = { ledger: 700, size: 6_980_000_000n, closeMs: t - 3_600_000 };
  const now = { ledger: 1420, size: 6_990_000_000n, closeMs: t };
  const s = projectStateWindow({ now, back, rent: TESTNET, average: now.size }, [t, t + 3_600_000, t + 3_960_000]);
  assert.deepEqual([s.hours, s.perHour, s.secPerLedger, s.left], [1, 10_000_000, 5, 10_000_000]);
  assert.equal(s.crossMs, t + 3_600_000);
  assert.equal(s.projected[0].size, now.size);
  assert.equal(s.projected[1].fee, 10_000n);
  assert.equal(s.projected[2].fee, 29_286n);
  const current = projectStateWindow({ now, back, rent: TESTNET, average: now.size + 5_000_000n });
  assert.equal(current.crossMs, t + 1_800_000);
  assert.deepEqual(current.projected.map((r) => r.at), ['2026-12-29T20:00:00.000Z', '2027-01-05T20:00:00.000Z']);
});

test('flat, shrinking and already over target windows have no future upward crossing', () => {
  const now = { ledger: 721, size: 6_990_000_000n, closeMs: 3_600_000 };
  const back = { ledger: 1, size: now.size, closeMs: 0 };
  const data = { now, back, rent: TESTNET, average: now.size };
  assert.equal(projectStateWindow(data).crossMs, null);
  const shrinking = projectStateWindow({ ...data, back: { ...back, size: 7_000_000_000n } });
  assert.equal(shrinking.crossMs, null);
  assert.equal(shrinking.projected[0].size, 0n);
  for (const average of [TESTNET.target, TESTNET.target + 1n]) {
    assert.equal(projectStateWindow({ ...data, average, back: { ...back, size: 6_980_000_000n } }).crossMs, null);
  }
  assert.throws(() => projectStateWindow({ ...data, now: back }), /ascending/);
});

test('rehearsal cost changes from the measured baseline. No speculative discounts', () => {
  assert.equal(rehearsalStressFee(148_211n, 7973n, 7973n), 148_211n);
  assert.equal(rehearsalStressFee(148_211n, 7973n, 7974n), 148_226n);
  assert.equal(rehearsalStressFee(148_211n, 7973n, 8073n), 149_645n);
  assert.equal(rehearsalStressFee(148_211n, 7973n, 7218n), 148_211n);
  assert.equal(rehearsalStressFee(3_000_000_000n, 10_000n, 100_010_000n), 4_434_000_000n);
  assert.throws(() => rehearsalStressFee(0n, 1n, 1n), /positive/);
});

test('rentFeePer1Kb: hand-computed for testnet (soroban-env-host fees.rs compute_rent_write_fee_per_1kb)', () => {
  // below the target: ceil(27,000 x size / 7e9) - 17,000
  assert.equal(rentFeePer1Kb(6_272_087_326n, TESTNET), 7193n); // ceil(24,192.34) - 17,000
  assert.equal(rentFeePer1Kb(7_000_000_000n - 1n, TESTNET), 10_000n); // ceil(26,999.999996) - 17,000
  assert.equal(rentFeePer1Kb(0n, TESTNET), 1000n); // -17,000, never below the minimum 1,000
  // at the target: high; past it: high + ceil(27,000 x excess x growth 5,000 / 7e9)
  assert.equal(rentFeePer1Kb(7_000_000_000n, TESTNET), 10_000n);
  assert.equal(rentFeePer1Kb(7_001_000_000n, TESTNET), 29_286n); // 10,000 + ceil(19,285.71); without the growth factor: 10,004
  assert.equal(rentFeePer1Kb(7_100_000_000n, TESTNET), 1_938_572n); // 10,000 + ceil(1,928,571.43)
  assert.equal(rentFeePer1Kb('6272087326', TESTNET), 7193n); // sizes as read (strings) too
});

test('rentFeePer1Kb: the test vectors of soroban-env-host 30.0.1 tests/fees.rs', () => {
  const c = cfg(100_000, 100, 10_000, 50);
  assert.equal(rentFeePer1Kb(0, c), 1000n);
  assert.equal(rentFeePer1Kb(50_000, c), BigInt(100 + (10_000 - 100) / 2));
  assert.equal(rentFeePer1Kb(56_789, c), 5723n);
  assert.equal(rentFeePer1Kb(100_000, c), 10_000n);
  assert.equal(rentFeePer1Kb(150_000, c), BigInt(10_000 + (50 * (10_000 - 100)) / 2));
  assert.equal(rentFeePer1Kb(580_000, c), BigInt(10_000 + 2_376_000));
  const large = cfg(100_000_000_000_000, 1_000_000, 1_000_000_000, 50);
  assert.equal(rentFeePer1Kb(50_000_000_000_000, large), BigInt(1_000_000 + (1_000_000_000 - 1_000_000) / 2));
  assert.equal(rentFeePer1Kb(150_000_000_000_000, large), BigInt(1_000_000_000 + (50 * (1_000_000_000 - 1_000_000)) / 2));
  const negative = cfg(100_000, -1_000, 10_000, 50);
  assert.equal(rentFeePer1Kb(18_181, negative), 1000n);
  assert.equal(rentFeePer1Kb(18_182, negative), 1001n);
  assert.equal(rentFeePer1Kb(150_000, negative), BigInt(10_000 + (50 * (10_000 + 1_000)) / 2));
  assert.equal(rentFeePer1Kb(100_001, cfg(100_000, 10, 20, 50)), 1000n);
});

test('ttlLevel: FAIL under 7 days, WARN under 30, OK from 30', () => {
  assert.deepEqual([TTL_FAIL_DAYS, TTL_WARN_DAYS], [7, 30]);
  assert.deepEqual([-1, 0, 0.7, 6.99, 7, 20, 29.99, 30, 180].map(ttlLevel), ['FAIL', 'FAIL', 'FAIL', 'FAIL', 'WARN', 'WARN', 'WARN', 'OK', 'OK']);
});

test('exitCodeFor: 1 when any check FAILed, else 0', () => {
  assert.equal(exitCodeFor([]), 0);
  assert.equal(exitCodeFor([{ level: 'OK' }, { level: 'WARN' }, { level: 'INFO' }]), 0);
  assert.equal(exitCodeFor([{ level: 'OK' }, { level: 'FAIL' }]), 1);
});

// ---------------------------------------------------------------- TTL coverage and checks

/** The deployments without and with a contract for deposits signed in advance, whatever testnet.json pins now (made-up ids). */
const OFF = { ...D, sign_first: { wasm_sha256: null, circle: { contract: null }, rehearsal: { contract: null } } };
const ON = { ...D, sign_first: { wasm_sha256: 'cd'.repeat(32), circle: { contract: StrKey.encodeContract(Buffer.alloc(32, 0xc1)) }, rehearsal: { contract: StrKey.encodeContract(Buffer.alloc(32, 0xc2)) } } };
const LATEST = 6_339_000;
const DAY_LEDGERS = 17_280;
const instanceOf = (wasmHex) => ({
  toXdrObject: () => ({ contractData: { val: { instance: { executable: wasmHex ? { wasmHash: Buffer.from(wasmHex, 'hex') } : { stellarAsset: null } } } } }),
});
/** What getLedgerEntries would give for `entries`, each with `days(e)` left (null: not live). */
function liveFor(entries, days, { wasm = () => D.wasm_sha256 } = {}) {
  const live = new Map();
  for (const e of entries) {
    const d = days(e);
    if (d === null) continue;
    live.set(e.key.toXDR('base64'), { liveUntilLedgerSeq: LATEST + Math.round(d * DAY_LEDGERS), val: instanceOf(wasm(e)) });
  }
  return live;
}
const contractOf = (e) => (e.key.type === 'contractData' ? Address.fromScAddress(e.key.contractData.contract).toString() : null);
const isInstance = (e) => e.key.type === 'contractData' && e.key.contractData.key.type === 'scvLedgerKeyContractInstance';

test('ttlEntries: every persistent entry and Wasm in both landing paths (the extend-ttl selection) and the pinned instances, each once', () => {
  const entries = ttlEntries(OFF);
  const sel = landingEntries();
  const keys = new Set(entries.map((e) => e.key.toXDR('base64')));
  assert.equal(keys.size, entries.length);
  for (const e of sel) assert.ok(keys.has(e.key.toXDR('base64')), e.key.type);
  // not only instances and Wasm: Circle's config data and the contracts' own balances too
  const data = entries.filter((e) => e.key.type === 'contractData' && !isInstance(e));
  assert.ok(data.length >= 8, String(data.length));
  assert.equal(entries.filter((e) => e.key.type === 'contractCode').length, 6);
  for (const id of [D.landing.contract, D.mock_rehearsal.contract, D.mock_rehearsal.mock_forwarder, D.mock_rehearsal.test_token_sac, D.landing.xlm_sac, D.landing.usdc_sac, D.landing.forwarder]) {
    assert.ok(entries.some((e) => isInstance(e) && contractOf(e) === id), id);
  }
  assert.ok(entries.find((e) => isInstance(e) && contractOf(e) === D.landing.contract).name.startsWith('landing instance (Circle-bound) CCV64D'));
  // a pinned contract no landing footprint names is still checked (its instance)
  const extra = { ...OFF, landing: { ...D.landing, forwarder: StrKey.encodeContract(Buffer.alloc(32, 0xee)) } };
  const more = ttlEntries(extra, sel);
  assert.equal(more.length, entries.length + 1);
  assert.match(more.at(-1).name, /\[pinned\]$/);
});

test('ttlChecks: all 30+ days -> OK, no fix line; under 30 -> WARN, under 7 or not live -> FAIL, with the extend-ttl command', () => {
  const entries = ttlEntries(OFF);
  const all = ttlChecks({ entries, live: liveFor(entries, () => 180), latest: LATEST, secPerLedger: 5 });
  assert.equal(all.length, entries.length);
  assert.ok(all.every((c) => c.level === 'OK' && /^TTL /.test(c.item)), JSON.stringify(all.filter((c) => c.level !== 'OK')));
  assert.equal(exitCodeFor(all), 0);
  assert.equal(all.find((c) => c.item.startsWith('TTL landing instance (rehearsal)')).data.days, 180);

  // one of Circle's config data entries at 6.9 days: FAIL (a landing stops within a week), and the fix
  const cfgEntry = entries.find((e) => e.key.type === 'contractData' && !isInstance(e));
  const short = ttlChecks({ entries, live: liveFor(entries, (e) => (e === cfgEntry ? 6.9 : 180)), latest: LATEST });
  const bad = short.filter((c) => c.level !== 'OK');
  assert.deepEqual(bad.map((c) => [c.level, c.item.startsWith('TTL ') && c.item !== 'TTL fix', c.item === 'TTL fix']), [['FAIL', true, false], ['FAIL', false, true]]);
  assert.equal(bad[0].item, `TTL ${cfgEntry.name}`);
  assert.ok(bad[1].detail.endsWith(EXTEND_TTL_FIX));
  assert.match(EXTEND_TTL_FIX, /^node scripts\/extend-ttl\.mjs .*node scripts\/extend-ttl\.mjs --send --secret-file \.testnet\//);
  assert.equal(exitCodeFor(short), 1);

  // a Wasm at 7 days and an instance at 29.9: WARN, the fix line WARN, exit 0
  const code = entries.find((e) => e.key.type === 'contractCode');
  const inst = entries.find(isInstance);
  const soon = ttlChecks({ entries, live: liveFor(entries, (e) => (e === code ? 7 : e === inst ? 29.9 : 30)), latest: LATEST });
  assert.deepEqual(soon.filter((c) => c.level !== 'OK').map((c) => c.level), ['WARN', 'WARN', 'WARN']);
  assert.match(soon.at(-1).detail, /^2 of \d+ entries under 30 days \(or not live\)/);
  assert.equal(exitCodeFor(soon), 0);

  // archived (not returned by getLedgerEntries): FAIL
  const gone = ttlChecks({ entries, live: liveFor(entries, (e) => (e === code ? null : 180)), latest: LATEST });
  assert.deepEqual(gone.filter((c) => c.level !== 'OK').map((c) => [c.level, /not live/.test(c.detail) || c.item === 'TTL fix']), [['FAIL', true], ['FAIL', true]]);

  // a landing instance that does not run the pinned Wasm: FAIL, whatever its TTL
  const swapped = ttlChecks({ entries, live: liveFor(entries, () => 180, { wasm: (e) => (contractOf(e) === D.mock_rehearsal.contract ? 'ab'.repeat(32) : D.wasm_sha256) }), latest: LATEST });
  const wasmFail = swapped.filter((c) => c.level === 'FAIL');
  assert.equal(wasmFail.length, 1);
  assert.match(wasmFail[0].item, /^Wasm of landing instance \(rehearsal\)/);
  assert.match(wasmFail[0].detail, new RegExp(`^${'ab'.repeat(32)} is not the pinned ${D.wasm_sha256}$`));
});

test('ttlEntries with the sign-first contract pinned: its Wasm and both instances, named, besides everything a landing reads', () => {
  assert.deepEqual([signFirstPinned(OFF), signFirstPinned(ON), signFirstPinned({ ...D, sign_first: undefined })], [false, true, false]);
  assert.equal(signFirstPinned({ ...D, sign_first: { ...OFF.sign_first, wasm_sha256: ON.sign_first.wasm_sha256 } }), false); // uploaded, no instance yet: nothing is delivered through it
  const off = ttlEntries(OFF);
  const on = ttlEntries(ON);
  assert.equal(on.length, off.length + 3);
  const keys = new Set(off.map((e) => e.key.toXDR('base64')));
  assert.deepEqual(on.filter((e) => !keys.has(e.key.toXDR('base64'))).map((e) => e.name), [
    'sign-first Wasm cdcdcdcd… [sign first]',
    `sign-first instance (Circle-bound) ${ON.sign_first.circle.contract.slice(0, 6)}… [sign first]`,
    `sign-first instance (rehearsal) ${ON.sign_first.rehearsal.contract.slice(0, 6)}… [sign first]`,
  ]);
  // what this deployment pins now is covered, whatever it is
  assert.equal(ttlEntries().length, off.length + signFirstEntries(D).length);
});

test('ttlChecks, the sign-first contract: WARN under 37 days (30, and the 7 days an offer lives), FAIL under 7, not live, or on another Wasm; the entries of a landing keep 30', () => {
  assert.deepEqual([OFFER_DAYS, TTL_WARN_SIGN_FIRST_DAYS, TTL_WARN_SIGN_FIRST_LEDGERS], [7, 37, 37 * DAY_LEDGERS]);
  const entries = ttlEntries(ON);
  const own = entries.filter((e) => e.paths.has('sign first'));
  const wasm = (e) => (own.includes(e) ? ON.sign_first.wasm_sha256 : D.wasm_sha256);
  const run = (days, opts = {}) => ttlChecks({ entries, live: liveFor(entries, days, { wasm, ...opts.live }), latest: LATEST, signFirst: ON.sign_first, ...opts.args });
  const bad = (checks) => checks.filter((c) => c.level !== 'OK').map((c) => [c.level, c.item]);

  // exactly 37 days, and a landing's entries at 30: all fine
  const fine = run((e) => (own.includes(e) ? 37 : 30));
  assert.deepEqual([fine.length, bad(fine)], [entries.length, []]);
  assert.equal(stopped(fine), 'a landing would stop'); // only read when something FAILs

  // one ledger less: WARN, with the reason and the fix, exit 0; extend-ttl extends all three at that point
  const soon = run((e) => (own.includes(e) ? 37 - 1 / DAY_LEDGERS : 30));
  assert.deepEqual(bad(soon), [...own.map((e) => ['WARN', `TTL ${e.name}`]), ['WARN', 'TTL fix']]);
  assert.match(soon.find((c) => c.item === `TTL ${own[1].name}`).detail, /~37\.0 days \(.*UTC\); under 37 days \(639360 ledgers\) a delivery may have to pay rent for it that its signed fee does not cover, and is then refused \(FeeTooLow\)$/);
  assert.match(soon.at(-1).detail, /^3 of \d+ entries under 30 days \(37 for the sign-first contract\) \(or not live\); extend them .*extend-ttl\.mjs/);
  assert.equal(exitCodeFor(soon), 0);
  for (const e of own) assert.ok(TTL_WARN_SIGN_FIRST_LEDGERS <= minLedgersFor(e.key), e.name);

  // the contract counts ledgers: 37 days of slow ledgers are fewer than it needs
  const slow = run((e) => (own.includes(e) ? 36 : 180), { args: { secPerLedger: 5.3 } }); // 36 x 17,280 ledgers, ~38 days
  assert.deepEqual(bad(slow).map(([l]) => l), ['WARN', 'WARN', 'WARN', 'WARN']);

  // under 7 days, archived, or another Wasm: FAIL, and the last line of the report names what stops
  const one = (days) => run((e) => (e === own[0] ? days : 180));
  assert.match(one(-3).find((c) => c.level === 'FAIL').detail, /^not live \(archived or missing\): /); // archived, as some nodes answer: with a TTL in the past
  for (const days of [6.9, -3, null]) {
    const c = one(days);
    assert.deepEqual(bad(c), [['FAIL', `TTL ${own[0].name}`], ['FAIL', 'TTL fix']]);
    assert.equal(stopped(c.map((x) => ({ ...x, ...x.data }))), 'a deposit signed in advance would not be delivered');
  }
  assert.match(one(null).find((c) => c.level === 'FAIL').detail, /^not live \(archived or missing\): no deposit signed in advance is delivered through it until it is restored$/);
  const swapped = run(() => 180, { live: { wasm: (e) => (e === own[2] ? D.wasm_sha256 : wasm(e)) } });
  assert.deepEqual(bad(swapped), [['FAIL', `Wasm of ${own[2].name}`]]);
  assert.equal(swapped.find((c) => c.level === 'FAIL').detail, `${D.wasm_sha256} is not the pinned ${ON.sign_first.wasm_sha256}`);
  // with an entry of a landing short too, a landing stops
  const both = run((e) => (e === own[0] || e === entries[0] ? 3 : 180));
  assert.equal(stopped(both.map((x) => ({ ...x, ...x.data }))), 'a landing would stop');
});

test('offerRentCheck: a deposit signed now keeps its fee for 7 days; WARN only when a delivery on the last of them may cost more than that fee leaves for it', () => {
  const at = Date.parse('2026-12-31T12:00:00Z');
  const price7 = 1_196_953n; // 0.1196953
  // what the relayer accepts under a fee signed now: all that fee leaves after the XLM advance (apps/relayer/offers.mjs mostStroops)
  const { networkFeeStroops } = offerNetworkFee();
  const { fee7, breakdown } = quoteFee({ arrival7: 250_000_000n, xlmAdvance7: 16_000_000n, xlmUsd: '0.1196953', networkFeeStroops });
  const accepted = ((fee7 - breakdown.advanceValue7) * 10_000_000n) / price7;
  const check = (later, now = 1_000n) => offerRentCheck({ now, later, at, price7 });
  const flat = check(1_000n);
  assert.deepEqual([flat.level, flat.item, flat.data.mostStroops], ['INFO', 'sign first and rent', networkFeeStroops]);
  assert.ok(flat.data.paysStroops <= accepted && accepted - flat.data.paysStroops < 20n, `${flat.data.paysStroops} against ${accepted}`);
  // rent 7 times as high, as forecast on 24 December: the service fee in the signed fee still pays for it, so no warning
  const up = check(7_222n);
  assert.equal(up.level, 'INFO');
  assert.equal(up.detail, 'a deposit signed in advance keeps its fee for 7 days; at this pace the rent fee per KB is ~7222 on the last of them, 2026-12-31 12:00 UTC (x7.2 of now). A delivery then costs at most ~0.0558976 XLM, and a fee signed now pays for up to ~0.4254672 XLM: covered.');
  // the first rent at which it may not, and past the target, where rent rises thousands of times
  const limit = (flat.data.paysStroops * 1_000n) / networkFeeStroops;
  assert.deepEqual([check(limit).level, check(limit + 1n).level, check(12_566_017n).level], ['INFO', 'WARN', 'WARN']);
  assert.match(check(limit + 1n).detail, /: one late in that time may be refused before anything is sent \(FeeTooLow\), and the recipient signs again\.$/);
  // a dearer XLM: the same service fee pays for less of it. Rent already up now is no reason by itself
  assert.equal(offerRentCheck({ now: 1_000n, later: 20_000n, at, price7: 5_000_000n }).level, 'WARN');
  assert.equal(check(7_222n, 7_222n).level, 'INFO');
  // what the two first deliveries on testnet declared at a rent fee of 1000 is under what this starts from
  assert.ok(networkFeeStroops >= 70_917n);
});

test('the CLI: exit code 1 and FAIL lines when nothing can be read (here: an address that refuses connections)', () => {
  const dead = 'http://127.0.0.1:1';
  const args = [join(ROOT, 'scripts/testnet-health.mjs'), '--rpc', dead, '--horizon', dead, '--mainnet-horizon', dead, '--retry-ms', '0'];
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.status, 1, r.stderr || r.stdout);
  assert.match(r.stdout, /^testnet health .* \(read-only: http:\/\/127\.0\.0\.1:1, http:\/\/127\.0\.0\.1:1\)$/m);
  for (const section of ['state', 'cost', 'ttl', 'domains']) assert.match(r.stdout, new RegExp(`^FAIL  ${section}: could not be checked: `, 'm'));
  assert.match(r.stdout, /^\d+ FAIL: a landing would stop$/m);
  const j = spawnSync(process.execPath, [...args, '--json'], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(j.status, 1);
  const out = JSON.parse(j.stdout);
  assert.ok(out.summary.fails >= 4);
  assert.equal(out.lines, undefined);
  assert.ok(out.checks.every((c) => typeof c.level === 'string' && typeof c.item === 'string'));
});

test("domainTtlChecks: Circle's two entries per source domain, the main source chains first; WARN under 30 days or archived, not FAIL (no landing stops)", () => {
  const entries = circleDomainEntries();
  const all = domainTtlChecks({ entries, live: liveFor(entries, () => 180), latest: LATEST, now: Date.parse('2026-12-20T00:00:00Z'), signFirst: false });
  assert.equal(all.length, 33); // one per domain, no fix line
  assert.deepEqual(all.slice(0, 6).map((c) => c.item), ['TTL domain 0 Ethereum Sepolia', 'TTL domain 1 Avalanche Fuji', 'TTL domain 2 OP Sepolia', 'TTL domain 3 Arbitrum Sepolia', 'TTL domain 6 Base Sepolia', 'TTL domain 7 Polygon PoS Amoy']);
  assert.deepEqual(MAIN_SOURCE_DOMAINS, [0, 1, 2, 3, 6, 7]);
  assert.equal(all[6].item, 'TTL domain 5 Solana Devnet'); // then the rest in domain order
  assert.ok(all.every((c) => c.level === 'OK'));
  assert.equal(all[1].detail, 'both live, the shorter ~180.0 days (2027-06-18 00:00 UTC)');
  // Fuji's RemoteTokenToLocal at 29.9 days and Sui's RemoteTokenMessenger archived (or missing): WARN, not FAIL
  const fujiToken = entries.find((e) => e.domain === 1 && e.which === 'RemoteTokenToLocal');
  const sui = entries.find((e) => e.domain === 8 && e.which === 'RemoteTokenMessenger');
  const ethMessenger = entries.find((e) => e.domain === 0 && e.which === 'RemoteTokenMessenger');
  const live = liveFor(entries, (e) => (e === fujiToken ? 29.9 : e === ethMessenger ? 30 : e === sui ? null : 180));
  let checks = domainTtlChecks({ entries, live, latest: LATEST, signFirst: false });
  const warn = checks.filter((c) => c.level !== 'OK');
  assert.deepEqual(warn.map((c) => [c.level, c.item]), [['WARN', 'TTL domain 1 Avalanche Fuji'], ['WARN', 'TTL domain 8 Sui Testnet'], ['WARN', 'TTL domain fix']]);
  assert.match(warn[0].detail, /^both live, the shorter ~29\.9 days/);
  assert.equal(warn[1].detail, 'RemoteTokenMessenger missing: a Circle landing of a message from Sui Testnet restores it and pays for that (re-quoted); for up to 6 h after it, visitors it prices too high are re-quoted lower (one more signature each)');
  assert.equal(warn[2].detail, `2 of 33 source domains under 30 days or archived; ${DOMAIN_TTL_FIX}`);
  assert.match(DOMAIN_TTL_FIX, /^node scripts\/extend-ttl\.mjs --circle-domains /);
  assert.equal(exitCodeFor(checks), 0);
  // archived (returned with its TTL in the past) is told apart from missing; both entries of a domain
  live.set(sui.key.toXDR('base64'), { liveUntilLedgerSeq: 0 });
  live.set(entries.find((e) => e.domain === 8 && e.which === 'RemoteTokenToLocal').key.toXDR('base64'), { liveUntilLedgerSeq: LATEST - 1 });
  checks = domainTtlChecks({ entries, live, latest: LATEST, signFirst: false });
  const s8 = checks.find((c) => c.item === 'TTL domain 8 Sui Testnet');
  assert.equal(s8.detail, 'RemoteTokenMessenger archived, RemoteTokenToLocal archived: a Circle landing of a message from Sui Testnet restores them and pays for that (re-quoted); for up to 6 h after it, visitors it prices too high are re-quoted lower (one more signature each)');
  assert.deepEqual(s8.data.entries.map((x) => x.state), ['archived', 'archived']);
  // with the sign-first contract pinned, the line adds what that means for a deposit whose fee is signed already
  const signed = domainTtlChecks({ entries, live, latest: LATEST, signFirst: true });
  assert.deepEqual(signed.map((c) => c.level), checks.map((c) => c.level));
  assert.equal(signed.find((c) => c.item === s8.item).detail, `${s8.detail}; a deposit signed in advance is refused there (FeeTooLow) when its fee does not cover that`);
  assert.equal(checks.find((c) => c.item === 'TTL domain 0 Ethereum Sepolia').level, 'OK'); // exactly 30 days: OK
});

test('balanceLevel, amountCheck, forwarderCheck: the levels that stop a landing are FAIL', () => {
  // the relayer: under 200 XLM FAIL, under 2,000 WARN (with the top-up command); any other account only INFO
  const x = (v) => BigInt(Math.round(v * 1e7));
  assert.deepEqual([0, 199.9999999, 200, 1999.9999999, 2000, 9800].map((v) => balanceLevel('relayer', x(v))), ['FAIL', 'FAIL', 'WARN', 'WARN', 'OK', 'OK']);
  assert.deepEqual([0, 2, 50].map((v) => balanceLevel('relayer2', x(v))), ['INFO', 'INFO', 'INFO']);
  const per = 16_117_415n;
  assert.equal(balanceDetail('GBQEH76FXXX', '9800.0000000', x(9800), per, 'OK'), 'GBQEH7… holds 9800.0000000 XLM, about 6080 landings at 1.6117415 XLM each (1.6 XLM advance + network fee)');
  assert.equal(
    balanceDetail('GBQEH76FXXX', '1500.0000000', x(1500), per, 'WARN'),
    "GBQEH7… holds 1500.0000000 XLM, about 930 landings at 1.6117415 XLM each (1.6 XLM advance + network fee); under 2000 XLM: top it up with node scripts/topup.mjs (dry run: each relayer account's balance), then node scripts/topup.mjs --send (a fresh Friendbot account merged into each relayer account under 2000 XLM; with --force at 2000 XLM or more; testnet only)",
  );
  assert.match(balanceDetail('GBQEH76FXXX', '150.0000000', x(150), per, 'FAIL'), /about 93 landings .*; under 200 XLM: top it up with node scripts\/topup\.mjs/);
  // a landing that costs more than 100 XLM moves both: under two landings FAIL, under 20 WARN
  const dear = 2_266_000_000n; // 226.6 XLM: 453.2 and 4,532
  assert.deepEqual([453.1, 453.2, 4531.9, 4532].map((v) => balanceLevel('relayer', x(v), dear)), ['FAIL', 'WARN', 'WARN', 'OK']);
  assert.match(balanceDetail('GBQEH76FXXX', '4000.0000000', x(4000), dear, 'WARN'), /about 17 landings at 226\.6 XLM each .*; under 4532 XLM: top it up with node scripts\/topup\.mjs/);
  // the rehearsal amount the page offers (its own 100 when not given): needing more FAILs (it would be refused), more than half WARNs
  const lvl = (n) => amountCheck({ needed: n }).level;
  assert.deepEqual([10_000_000n, 500_000_000n, 500_000_001n, 1_000_000_000n, 1_000_000_001n].map(lvl), ['OK', 'OK', 'WARN', 'WARN', 'FAIL']);
  const fail = amountCheck({ needed: 1_100_000_000n, xlmUsd: '0.2500000', source: 'mainnet order book' });
  assert.equal(fail.item, 'rehearsal amount');
  assert.equal(fail.detail, 'at 0.2500000 USD/XLM (mainnet order book) a landing needs at least 110.0000 TESTUSD to arrive; the page\'s default is 100.0000; the first rehearsal would be refused before anything is sent (ArrivalTooSmall), with a one-click larger amount; one landing at that amount brings the default up to date');
  // the page's default from the rehearsal relayer's landings: twice what they need, when that is over 100; landings older than a rise can leave it short
  const raised = amountCheck({ needed: 516_166_530n, pageDefault7: 1_050_000_000n, basis: 'cost', xlmUsd: '0.1144343', source: 'mainnet order book' });
  assert.equal(raised.level, 'OK');
  assert.equal(raised.detail, "at 0.1144343 USD/XLM (mainnet order book) a landing needs at least 51.6167 TESTUSD to arrive; the page's default is 105.0000 (from the rehearsal relayer's recent landings: twice what they say a landing needs, a multiple of 5, at least 100)");
  assert.deepEqual([600_000_000n, 1_000_000_001n].map((n) => amountCheck({ needed: n, pageDefault7: 1_000_000_000n, basis: 'cost' }).level), ['WARN', 'FAIL']);
  // the estimate is only as fresh as the newest landing: the line says how old it is against the rehearsal keeper
  // (it keeps it under about 2.5 h), and on WARN what refreshes it
  const newestAt = Date.parse('2026-12-20T23:51:00Z');
  const now = Date.parse('2026-12-29T03:00:00Z');
  const stale = amountCheck({ needed: 600_000_000n, pageDefault7: 1_000_000_000n, basis: 'cost', xlmUsd: '0.1150535', source: 'mainnet order book', newestAt, now });
  assert.equal(stale.level, 'WARN');
  assert.equal(stale.detail, "at 0.1150535 USD/XLM (mainnet order book) a landing needs at least 60.0000 TESTUSD to arrive; the page's default is 100.0000 (from the rehearsal relayer's recent landings: twice what they say a landing needs, a multiple of 5, at least 100); the newest rehearsal landing is from 2026-12-20 23:51 UTC (195.2 h ago): older than 4 h, so the relayer's rehearsal keeper is not running or not landing (it lands one test-token rehearsal of its own after 2.5 h without a landing, unless it is failing, waiting after a failure, or held back by visitors' work, the relayer's limits or a low balance; deploy/cloudflare/check.mjs --ops shows which); less than twice what a landing needs now; one rehearsal landing (the keeper's next, or one through the page) brings the default up to date before it falls short");
  // older than 4 h is WARN even when the default still covers twice the need: the keeper is not running or not landing
  const old = amountCheck({ needed: 1n, pageDefault7: 1_000_000_000n, basis: 'cost', newestAt, now });
  assert.equal(old.level, 'WARN');
  assert.match(old.detail, /at least 100\); the newest rehearsal landing is from 2026-12-20 23:51 UTC \(195\.2 h ago\): older than 4 h, so the relayer's rehearsal keeper is not running or not landing \(.*\)$/);
  // while the keeper runs: under 4 h is OK, and the line says the keeper keeps it under about 2.5 h
  for (const [h, level] of [[0.2, 'OK'], [2.4, 'OK'], [4, 'OK'], [4.01, 'WARN']]) {
    const c = amountCheck({ needed: 1n, pageDefault7: 1_000_000_000n, basis: 'cost', newestAt: now - h * 3_600_000, now });
    assert.equal(c.level, level, String(h));
  }
  assert.match(amountCheck({ needed: 1n, pageDefault7: 1_000_000_000n, basis: 'cost', newestAt: now - 2.4 * 3_600_000, now }).detail, /; the newest rehearsal landing is from 2026-12-29 00:36 UTC \(2\.4 h ago\); while the relayer's rehearsal keeper runs, that stays under about 2\.5 h \(it lands one test-token rehearsal of its own after 2\.5 h without a landing\)$/);
  assert.equal(amountCheck({ needed: 1_100_000_000n, pageDefault7: 1_000_000_000n, basis: 'cost', newestAt, now }).level, 'FAIL', 'a FAIL stays a FAIL');
  assert.deepEqual([KEEPER_IDLE_H, KEEPER_STALE_H], [2.5, 4]);
  assert.equal(keeperAge(null, now), null);
  assert.doesNotMatch(amountCheck({ needed: 1n, basis: 'none', newestAt, now }).detail, /newest/, 'no landing it rests on: no age');
  assert.match(amountCheck({ needed: 1n, basis: 'none' }).detail, /the page's default is 100\.0000 \(its own 100: no landing to go by\)$/);
  // the quote: WARN when it is below what the network asks (one more signature) or rests on landings older than 4 h
  const qOk = quoteCheck({ quoted: 200_000n, declared: 150_000n, lands: 200_000n, pageCap: 300_000n, newestAt: now - 0.5 * 3_600_000, now });
  assert.deepEqual([qOk.level, qOk.item], ['OK', 'rehearsal quote']);
  assert.equal(qOk.detail, "the quote 200000 covers what the network asks (150000); the page's measured cap is 300000; it rests on the rehearsal relayer's landings of the last 6 h: the newest rehearsal landing is from 2026-12-29 02:30 UTC (0.5 h ago); while the relayer's rehearsal keeper runs, that stays under about 2.5 h (it lands one test-token rehearsal of its own after 2.5 h without a landing)");
  const qUp = quoteCheck({ quoted: 100_000n, declared: 150_000n, lands: 187_500n, pageCap: 300_000n, newestAt: now - 1 * 3_600_000, now });
  assert.equal(qUp.level, 'WARN');
  assert.match(qUp.detail, /^the quote 100000 is below what the network asks \(150000\): the first landing will be re-quoted at ~187500, within the page's measured cap 300000; it rests on/);
  const qOld = quoteCheck({ quoted: 200_000n, declared: 150_000n, lands: 200_000n, pageCap: 300_000n, newestAt, now });
  assert.equal(qOld.level, 'WARN');
  // no landing in the quote's window: the relayer quotes its floor, and the line says so (not "rests on the last 6 h")
  assert.match(qOld.detail, /; the rehearsal relayer has no landing in the last 6 h, so it quotes its floor and a landing above it is re-quoted: the newest rehearsal landing is from 2026-12-20 23:51 UTC \(195\.2 h ago\): older than 4 h, so the relayer's rehearsal keeper is not running or not landing/);
  assert.doesNotMatch(qOld.detail, /rests on/);
  // between 4 and 6 h: WARN for the keeper, and the quote still rests on that landing
  const q5 = quoteCheck({ quoted: 200_000n, declared: 150_000n, lands: 200_000n, pageCap: 300_000n, newestAt: now - 5 * 3_600_000, now });
  assert.equal(q5.level, 'WARN');
  assert.match(q5.detail, /; it rests on the rehearsal relayer's landings of the last 6 h: .*\(5\.0 h ago\): older than 4 h/);
  assert.match(quoteCheck({ quoted: 1n, declared: 1n, lands: 1n, pageCap: 1n, newestAt: now - 6.01 * 3_600_000, now }).detail, /no landing in the last 6 h, so it quotes its floor/);
  assert.match(quoteCheck({ quoted: 1n, declared: 1n, lands: 1n, pageCap: 1n, now }).detail, /; no rehearsal landing to rest on: the relayer quotes its floor and a landing above it is re-quoted$/);
  // Circle's forwarder: paused, or any answer but false, stops Circle landings
  assert.deepEqual([false, true, undefined, null, 0, 'false'].map((p) => forwarderCheck(p, D.landing.forwarder).level), ['OK', 'FAIL', 'FAIL', 'FAIL', 'FAIL', 'FAIL']);
  assert.match(forwarderCheck(true).detail, /paused\(\) = true: Circle landings stop until Circle unpauses it$/);
  assert.deepEqual(forwarderCheck(false).data, { paused: false });
});

test('quoteBasis: the relayer quotes on the upper median of its landings of the last 6 h (server.mjs COST_WINDOW_MS), its floor when there is none in it', async () => {
  const { COST_WINDOW_MS } = await import('../../apps/relayer/server.mjs');
  assert.equal(QUOTE_WINDOW_H * 3_600_000, COST_WINDOW_MS);
  const now = Date.parse('2026-12-30T08:00:00Z');
  const at = (h) => now - h * 3_600_000;
  const l = (h, maxFee, ledger) => ({ at: at(h), maxFee, ledger, hash: String(ledger).padStart(64, '0') });
  // two in the window (the newer two), one older: only those two count, upper median = the higher
  const b = quoteBasis([l(0.5, 150_000n, 30), l(5.9, 160_000n, 20), l(7, 900_000n, 10)], now);
  assert.deepEqual([b.inWindow, b.recent.maxFee], [2, 160_000n]);
  // none in the window (the keeper not landing for 6 h): no basis, the floor
  assert.deepEqual(quoteBasis([l(6.01, 150_000n, 3), l(195, 148_000n, 2)], now), { inWindow: 0, recent: null });
  assert.deepEqual(quoteBasis([], now), { inWindow: 0, recent: null });
  // a landing with no time (never from Horizon) does not count
  assert.equal(quoteBasis([{ maxFee: 1n, ledger: 1, at: null }], now).inWindow, 0);
});
