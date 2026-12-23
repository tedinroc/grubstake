import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quoteAdvance, landingNeeded, quoteFee, parsePrice7, formatPrice7, DEFAULT_MARGIN_BPS, DEFAULT_MIN_FEE7 , priceAboveMarket } from '../src/quote.mjs';

test('no account: 1.6 XLM, the advance the Rust tests land with (XLM_ADVANCE)', () => {
  assert.equal(quoteAdvance(null), 16_000_000n);
});

test('the quote never goes below what the contract tests show is needed (15,000,000 for a new account)', () => {
  assert.ok(quoteAdvance(null, { spendable: 0n }) === 15_000_000n);
});

test('account with the trustline already: no advance', () => {
  assert.equal(quoteAdvance({ balance: 10_000_000n, subentries: 1, hasTrustline: true }), 0n);
});

test('bare 1 XLM account (pre-created by someone): tops up to trustline + spendable', () => {
  assert.equal(quoteAdvance({ balance: 10_000_000n, subentries: 0, hasTrustline: false }), 6_000_000n);
});

test('well funded account without trustline: nothing to advance', () => {
  assert.equal(quoteAdvance({ balance: 100_000_000n, subentries: 2, hasTrustline: false }), 0n);
});

test('sponsorship and liabilities move the minimum', () => {
  const base = { balance: 20_000_000n, subentries: 2, hasTrustline: false };
  // (2+2+1)*0.5 + 0.1 = 2.6 XLM needed, 2.0 held
  assert.equal(quoteAdvance(base), 6_000_000n);
  assert.equal(quoteAdvance({ ...base, sponsored: 2 }), 0n);
  assert.equal(quoteAdvance({ ...base, sponsoring: 1 }), 11_000_000n);
  assert.equal(quoteAdvance({ ...base, sellingLiabilities: 3_000_000n }), 9_000_000n);
});

test('a relayer takes the job only when a direct forward cannot work', () => {
  assert.equal(landingNeeded(null), true);
  assert.equal(landingNeeded({ balance: 10_000_000n, subentries: 0, hasTrustline: false }), true);
  assert.equal(landingNeeded({ balance: 99_000_000n, subentries: 1, hasTrustline: true }), false);
});

// ---------------------------------------------------------------- quoteFee
// Expected numbers below were computed independently (Python integers and Fraction).

const NEW_ACCOUNT = { xlmAdvance7: 16_000_000n, networkFeeStroops: 200_000n }; // 1.6 XLM advance, 0.02 XLM network fee
const sum = (q) => q.breakdown.advanceValue7 + q.breakdown.networkFee7 + q.breakdown.margin7;

test('quoteFee: a new account at 0.12 USD/XLM, every line exact', () => {
  const q = quoteFee({ arrival7: 10_000_000n, xlmUsd: '0.12', ...NEW_ACCOUNT });
  assert.deepEqual(q, {
    ok: true,
    reason: null,
    fee7: 2_444_000n,
    price7: 1_200_000n,
    breakdown: { advanceValue7: 1_920_000n, networkFee7: 24_000n, margin7: 500_000n },
    coversCost: true,
    keep7: 7_556_000n,
    shortfall7: 0n,
  });
  // the published service fee is a flat 0.05: no share of the arrival
  assert.equal(DEFAULT_MARGIN_BPS, 0n);
  assert.equal(DEFAULT_MIN_FEE7, 500_000n);
});

test('quoteFee: 1, 10 and 100 arriving at the order-book midpoint 0.1184976 (cost lines round up)', () => {
  const at = (arrival7, policy = {}) => quoteFee({ arrival7, xlmUsd: '0.1184976', ...NEW_ACCOUNT, ...policy });
  // 16,000,000 * 1,184,976 / 10^7 = 1,895,961.6 -> 1,895,962; 200,000 * 1,184,976 / 10^7 = 23,699.52 -> 23,700
  // flat: 1,895,962 + 23,700 + 500,000 = 2,419,662 whatever arrives
  const flat = [
    [10_000_000n, 500_000n, 2_419_662n, 7_580_338n],
    [100_000_000n, 500_000n, 2_419_662n, 97_580_338n],
    [1_000_000_000n, 500_000n, 2_419_662n, 997_580_338n],
  ].map((row) => [{}, ...row]);
  // the policy published until 2026-12-22, max(0.05, 2%), which the receipts landed before then record
  const before = [
    [10_000_000n, 500_000n, 2_419_662n, 7_580_338n], // 2% is 0.02, below the 0.05 minimum
    [100_000_000n, 2_000_000n, 3_919_662n, 96_080_338n],
    [1_000_000_000n, 20_000_000n, 21_919_662n, 978_080_338n],
  ].map((row) => [{ marginBps: 200n }, ...row]);
  for (const [policy, arrival7, margin7, fee7, keep7] of [...flat, ...before]) {
    const q = at(arrival7, policy);
    assert.deepEqual(q.breakdown, { advanceValue7: 1_895_962n, networkFee7: 23_700n, margin7 });
    assert.equal(q.fee7, fee7);
    assert.equal(q.keep7, keep7);
    assert.equal(sum(q), q.fee7);
    assert.equal(q.keep7 + q.fee7, arrival7);
  }
});

test('quoteFee: rounding edges (cost up, margin down, nothing else)', () => {
  const cost = (xlmAdvance7, xlmUsd) => quoteFee({ arrival7: 10n ** 12n, xlmAdvance7, xlmUsd, networkFeeStroops: 0n, minFee7: 0n, marginBps: 0n }).breakdown.advanceValue7;
  assert.equal(cost(0n, '0.0000001'), 0n);
  assert.equal(cost(1n, '0.0000001'), 1n); // 1e-7 of a unit rounds up to 1
  assert.equal(cost(9_999_999n, '0.0000001'), 1n);
  assert.equal(cost(10_000_000n, '0.0000001'), 1n); // exact: no rounding
  assert.equal(cost(10_000_001n, '0.0000001'), 2n);
  assert.equal(cost(16_000_000n, '0.12'), 1_920_000n); // exact
  assert.equal(cost(16_000_000n, '0.1200001'), 1_920_002n); // 1,920,001.6 -> up
  const margin = (arrival7) => quoteFee({ arrival7, xlmAdvance7: 0n, xlmUsd: '1', networkFeeStroops: 0n, marginBps: 200n }).breakdown.margin7;
  assert.equal(margin(24_999_999n), 500_000n); // 499,999.98 -> floor 499,999 -> minimum
  assert.equal(margin(25_000_049n), 500_000n); // 500,000.98 -> floor
  assert.equal(margin(25_000_050n), 500_001n); // 500,001 exact
  const net = quoteFee({ arrival7: 10n ** 12n, xlmAdvance7: 0n, xlmUsd: '0.1184976', networkFeeStroops: 1n, minFee7: 0n }).breakdown.networkFee7;
  assert.equal(net, 1n); // one stroop of network fee still rounds up to one unit
});

test('quoteFee: with no advance and no network fee it is the flat 0.05, or the recorded policy max(0.05, 2%), never capped', () => {
  for (const arrival7 of [500_000n, 10_000_000n, 250_000_000n, 1_000_000_000n, 2n ** 63n - 1n]) {
    assert.equal(quoteFee({ arrival7, xlmAdvance7: 0n, xlmUsd: '0.12', networkFeeStroops: 0n }).fee7, 500_000n);
  }
  const plain = (arrival7) => quoteFee({ arrival7, xlmAdvance7: 0n, xlmUsd: '0.12', networkFeeStroops: 0n, marginBps: 200n });
  assert.equal(plain(10_000_000n).fee7, 500_000n); // 1.00 -> 0.05
  assert.equal(plain(250_000_000n).fee7, 5_000_000n); // 25.00 -> 0.50
  assert.equal(plain(1_000_000_000n).fee7, 20_000_000n); // 100.00 -> 2.00
  const tiny = plain(300_000n); // 0.03 arrives: the old policy took all of it; now refused
  assert.deepEqual([tiny.ok, tiny.reason, tiny.fee7, tiny.keep7, tiny.shortfall7, tiny.coversCost], [false, 'ArrivalTooSmall', 500_000n, 0n, 200_000n, true]);
  const zero = plain(0n);
  assert.deepEqual([zero.ok, zero.reason, zero.shortfall7], [false, 'ArrivalTooSmall', 500_000n]);
});

test('quoteFee: refused, not capped, one unit past the fee; coversCost says whether a zero margin could break even', () => {
  const at = (arrival7) => quoteFee({ arrival7, xlmUsd: '0.12', ...NEW_ACCOUNT });
  const exact = at(2_444_000n); // fee == arrival: allowed, the recipient keeps no USDC (but keeps the 1.6 XLM)
  assert.deepEqual([exact.ok, exact.fee7, exact.keep7, exact.shortfall7], [true, 2_444_000n, 0n, 0n]);
  const short1 = at(2_443_999n);
  assert.deepEqual([short1.ok, short1.reason, short1.fee7, short1.keep7, short1.shortfall7, short1.coversCost], [false, 'ArrivalTooSmall', 2_444_000n, 0n, 1n, true]);
  const belowCost = at(1_900_000n); // 0.19 arrives, the advance alone is worth 0.192
  assert.deepEqual([belowCost.ok, belowCost.coversCost, belowCost.shortfall7], [false, false, 544_000n]);
  assert.equal(at(1_944_000n).coversCost, true); // exactly the cost
  assert.equal(at(1_943_999n).coversCost, false);
});

test('quoteFee: bigints far past 2^53 and 2^64 stay exact', () => {
  // arrival = int64 max (the largest Stellar amount); advance * price7 needs 81 bits
  const q = quoteFee({ arrival7: 2n ** 63n - 1n, xlmAdvance7: 2n ** 40n + 3n, xlmUsd: '123456.7890123', networkFeeStroops: 2n ** 33n, marginBps: 200n });
  assert.deepEqual(q.breakdown, { advanceValue7: 135_742_175_047_282_535n, networkFee7: 1_060_485_742_554_002n, margin7: 184_467_440_737_095_516n });
  assert.equal(q.fee7, 321_270_101_526_932_053n);
  assert.equal(q.keep7, 8_902_101_935_327_843_754n);
  assert.equal(q.ok, true);
  // a refusal at i128 sizes keeps every digit too
  const big = quoteFee({ arrival7: 2n ** 63n - 1n, xlmAdvance7: 2n ** 62n + 12_345n, xlmUsd: '123456.7890123', networkFeeStroops: 2n ** 40n + 7n, marginBps: 37n, minFee7: 0n });
  assert.deepEqual(big.breakdown, { advanceValue7: 569_343_947_767_965_402_385_998n, networkFee7: 135_742_175_047_776_362n, margin7: 34_126_476_536_362_670n });
  assert.deepEqual([big.ok, big.coversCost, big.fee7], [false, false, 569_344_117_636_616_986_525_030n]);
  assert.equal(big.shortfall7, big.fee7 - (2n ** 63n - 1n));
});

test('quoteFee and parsePrice7 refuse loose inputs instead of guessing', () => {
  const base = { arrival7: 10_000_000n, xlmUsd: '0.12', ...NEW_ACCOUNT };
  assert.throws(() => quoteFee({ ...base, arrival7: 10_000_000 }), TypeError); // a Number, not a bigint
  assert.throws(() => quoteFee({ ...base, xlmAdvance7: 1.6 }), TypeError);
  assert.throws(() => quoteFee({ ...base, networkFeeStroops: undefined }), TypeError);
  assert.throws(() => quoteFee({ ...base, arrival7: -1n }), RangeError);
  assert.throws(() => quoteFee({ ...base, marginBps: 10_001n }), RangeError);
  assert.throws(() => quoteFee({ ...base, minFee7: -5n }), RangeError);
  for (const bad of ['0', '0.0000000', '0.00000001', '-0.12', '+0.12', '1e-1', ' 0.12', '0.12 ', '.12', '12.', '0,12', '', 0.12, null]) {
    assert.throws(() => parsePrice7(bad), RangeError, String(bad));
    assert.throws(() => quoteFee({ ...base, xlmUsd: bad }), RangeError, String(bad));
  }
  assert.equal(parsePrice7('0.1184976'), 1_184_976n);
  assert.equal(parsePrice7('12'), 120_000_000n);
  assert.equal(parsePrice7('0.0000001'), 1n);
  assert.equal(formatPrice7(1_184_976n), '0.1184976');
  assert.equal(formatPrice7(120_000_000n), '12.0000000');
  assert.equal(parsePrice7(formatPrice7(987_654_321_012n)), 987_654_321_012n);
  assert.throws(() => formatPrice7(0n), RangeError);
});

test('priceAboveMarket: refuses only a quote more than 5% above the market', () => {
  const m = 1_185_562n; // 0.1185562
  assert.equal(priceAboveMarket(m, m), false);
  assert.equal(priceAboveMarket((m * 105n) / 100n, m), false); // exactly +5% (rounded down) is allowed
  assert.equal(priceAboveMarket((m * 105n) / 100n + 1n, m), true);
  assert.equal(priceAboveMarket(2_500_000n, m), true); // the relayer's fixed fallback is refused when the book is readable
  assert.equal(priceAboveMarket(1n, m), false); // below the market only costs the relayer
  assert.equal(priceAboveMarket(m + 1n, m, 0n), true);
  assert.throws(() => priceAboveMarket(m, 0n), TypeError);
  assert.throws(() => priceAboveMarket(1, m), TypeError);
});

// ---------------------------------------------------------------- the network fee, quoted per landing from recent costs

import {
  DISK_READ_FEE_PER_KB,
  DISK_READ_PAD_BYTES,
  MAX_REQUOTES,
  MAX_TX_FEE_STROOPS,
  NETWORK_FEE_BUFFER_PERCENT,
  NETWORK_FEE_FLOOR_STROOPS,
  PAGE_CAP_PERCENT,
  PAGE_FALLBACK_FLOORS,
  INCLUSION_FEE_STROOPS,
  MAX_DOWN_REQUOTES,
  MAX_TOTAL_REQUOTES,
  PAGE_MEASURE_PERCENT,
  RECENT_COST_PERCENT,
  RECENT_LANDINGS,
  RECORDING_DIVISOR,
  diskReadPadFee,
  hintedNetworkFee,
  measuredNetworkFeeCap,
  minimumArrival7,
  neededArrivalFor,
  networkFeeFloor,
  pageNetworkFeeCap,
  quoteNetworkFee,
} from '../src/quote.mjs';
import { netReceipt } from '../src/receipt.mjs';

const FLOOR = 150_000n;
const quote = (o) => quoteNetworkFee({ floor: FLOOR, ...o });
/** The testnet recording simulation of a rehearsal landing: ~909,000 (the enforcing one: ~135,000). */
const RECORDED = 909_249n;

test('the published constants: floor 150,000 (testnet) / 500,000 (mainnet estimate), x1.25 quote, x1.5 page cap, x2 fallback, 10 landings, 2 re-quotes', () => {
  assert.deepEqual({ ...NETWORK_FEE_FLOOR_STROOPS }, { testnet: 150_000n, mainnet: 500_000n });
  assert.ok(Object.isFrozen(NETWORK_FEE_FLOOR_STROOPS));
  assert.deepEqual([NETWORK_FEE_BUFFER_PERCENT, RECENT_COST_PERCENT, PAGE_CAP_PERCENT, PAGE_FALLBACK_FLOORS, RECENT_LANDINGS, MAX_REQUOTES], [120n, 125n, 150n, 2n, 10, 2]);
  assert.deepEqual([DISK_READ_PAD_BYTES, DISK_READ_FEE_PER_KB], [1024, 223n]);
});

test('quoteNetworkFee: max(floor, ceil(recent cost x 1.25), an eighth of the estimate), capped by the recording simulation x 1.2 + inclusion + padding', () => {
  // no recent cost: the floor (the recording simulation overstates far above it)
  let q = quote({ minResourceFee: RECORDED });
  assert.equal(q.networkFeeStroops, FLOOR);
  assert.deepEqual(q.parts, {
    minResourceFee: RECORDED,
    bufferPercent: 120n,
    bufferedResourceFee: 1_091_099n,
    inclusionFee: 100n,
    diskReadPadBytes: 1024n,
    diskReadPadFee: 223n,
    simulationEstimate: 1_091_422n,
    floor: FLOOR,
    recentCost: 0n,
    recentSource: null,
    recentPercent: 125n,
    fromRecent: 0n,
    recordingDivisor: 8n,
    fromRecording: 136_428n, // ceil(1,091,422 / 8) = ceil(136,427.75)
    ceiling: null,
    basis: 'floor',
  });
  // the rehearsal landing 4e03c562 declared 136,039: 1.25 x that = 170,048.75 -> 170,049
  q = quote({ minResourceFee: RECORDED, recentCost: 136_039n });
  assert.deepEqual([q.networkFeeStroops, q.parts.fromRecent, q.parts.basis], [170_049n, 170_049n, 'recent']);
  // the Circle Fast landing 8e372552 declared 161,831: 202,289 (above the old fixed 200,000)
  assert.equal(quote({ minResourceFee: 936_789n, recentCost: 161_831n }).networkFeeStroops, 202_289n);
  // 1.25 x recent at or below the floor: the floor
  assert.deepEqual([quote({ minResourceFee: RECORDED, recentCost: 120_000n }).networkFeeStroops, quote({ minResourceFee: RECORDED, recentCost: 120_000n }).parts.basis], [FLOOR, 'floor']);
  assert.equal(quote({ minResourceFee: RECORDED, recentCost: 120_001n }).networkFeeStroops, 150_002n); // ceil(150,001.25)
  // a cheap network: the recording simulation (an upper bound) caps both
  q = quote({ minResourceFee: 100_000n, recentCost: 200_000n });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [120_323n, 'simulation']); // ceil(100,000 x 1.2) + 100 + 223
  assert.deepEqual([quote({ minResourceFee: 100_000n }).networkFeeStroops, quote({ minResourceFee: 100_000n }).parts.basis], [120_323n, 'simulation']);
  assert.equal(quote({ minResourceFee: 1n, inclusionFee: 0n, padBytes: 0, floor: 10n }).networkFeeStroops, 2n); // 1.2 rounds up
  // exactly at the estimate the recent cost decides; one stroop of estimate less and the simulation does
  const at = quote({ minResourceFee: 141_402n, recentCost: 136_039n }); // ceil(169,682.4) + 323 = 170,006 < 170,049
  assert.deepEqual([at.networkFeeStroops, at.parts.basis], [170_006n, 'simulation']);
  // without the buffer (how a second simulation is measured against a quote already given)
  assert.equal(quote({ minResourceFee: 100_001n, bufferPercent: 100n, recentCost: 1_000_000n }).networkFeeStroops, 100_324n);
  // refusals: never uncapped or unfloored by accident
  assert.throws(() => quoteNetworkFee({ minResourceFee: 10n }), /floor .* is required/);
  assert.throws(() => quote({ minResourceFee: -1n }), RangeError);
  assert.throws(() => quote({ minResourceFee: '1.5' }), SyntaxError);
  assert.throws(() => quote({ minResourceFee: 10n, inclusionFee: -1n }), RangeError);
  assert.throws(() => quote({ minResourceFee: 10n, recentCost: -1n }), RangeError);
  assert.throws(() => quote({ minResourceFee: 10n, floor: -1n }), RangeError);
  // where the recent cost came from is a label: it travels in the parts and never moves the number
  assert.equal(quote({ minResourceFee: RECORDED, recentCost: 136_039n, recentSource: 'landing' }).parts.recentSource, 'landing');
  assert.throws(() => quote({ minResourceFee: RECORDED, recentCost: 136_039n, recentSource: 'refused-ask' }), RangeError); // gone: a re-quote is priced on `asked`
  assert.equal(quote({ minResourceFee: RECORDED, recentSource: 'landing' }).parts.recentSource, null); // no recent cost, no source
  assert.throws(() => quote({ minResourceFee: RECORDED, recentCost: 1n, recentSource: 'guess' }), RangeError);
});

test('quoteNetworkFee: an eighth of the recording estimate follows a network whose rent just jumped, where the recent cost cannot', () => {
  assert.deepEqual([RECORDING_DIVISOR, MAX_TX_FEE_STROOPS], [8n, 2n ** 32n - 1n]);
  // testnet, 2026-12-22 08:19 UTC, rent rate 9,885: the recording simulation 1,254,602, a landing declared 175,622
  let q = quote({ minResourceFee: 1_254_602n, recentCost: 175_306n });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [219_133n, 'recent']); // ceil(219,132.5) still decides
  assert.equal(q.parts.fromRecording, 188_231n); // ceil((ceil(1,505,522.4) + 323) / 8) = ceil(188,230.75)
  // ten times that rent within the hour, the same landings behind it: at 123.5 stroops per unit of the rate and 33,900
  // that are not rent, the recording asks 12,241,875; the landing, at 14.3 per unit, 1,447,455. 1.25 x recent is far
  // below that; an eighth of the estimate is 1.27 x it
  const JUMPED = { minResourceFee: 12_241_875n };
  q = quote({ ...JUMPED, recentCost: 175_306n });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [1_836_322n, 'recording']); // ceil((14,690,250 + 323) / 8)
  // it is a lower bound: recent landings that cost more decide again
  q = quote({ ...JUMPED, recentCost: 1_600_000n });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [2_000_000n, 'recent']);
  // a ceiling from the relayer's old landings cannot pull it down again: it would not cover this landing
  q = quote({ ...JUMPED, recentCost: 175_306n, ceiling: 262_959n });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [1_836_322n, 'recording']);
  // a measured landing (a hint, or what the network asked) is priced on the measurement alone
  assert.deepEqual([quote({ ...JUMPED, hint: 1_000_000n }).parts.basis, quote({ ...JUMPED, asked: 1_000_000n }).parts.basis], ['hint', 'asked']);
  // off (how a second simulation is compared with a quote already given)
  q = quote({ ...JUMPED, recentCost: 175_306n, recordingDivisor: null });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis, q.parts.fromRecording], [219_133n, 'recent', 0n]);
  assert.throws(() => quote({ minResourceFee: 10n, recordingDivisor: 0n }), RangeError);
});

test('quoteNetworkFee: never above what a transaction can declare (a uint32 of stroops)', () => {
  // the recent cost at the limit x 1.25, or an eighth of a huge estimate: the limit, labelled so
  let q = quote({ minResourceFee: 10n ** 12n, recentCost: 4_000_000_000n, recordingDivisor: null });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [4_294_967_295n, 'limit']);
  q = quote({ minResourceFee: 40_000_000_000n });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [4_294_967_295n, 'limit']);
  q = quote({ minResourceFee: 10n ** 12n, asked: 3_600_000_000n });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [4_294_967_295n, 'limit']);
  // one stroop below it changes nothing: 1.25 x 3,435,973,835 = 4,294,967,293.75
  q = quote({ minResourceFee: 10n ** 12n, recentCost: 3_435_973_835n, recordingDivisor: null });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [4_294_967_294n, 'recent']);
});

test('quoteNetworkFee: the ceiling (what a page checking the same landings accepts) lowers the quote only while it covers the recent cost', () => {
  // the relayer measured 190,000 since its last landings (highest 140,000): 1.25 x 190,000 = 237,500,
  // but a page accepts at most 210,000 (1.5 x 140,000), which still covers 190,000: quoted at 210,000
  let q = quote({ minResourceFee: RECORDED, recentCost: 190_000n, ceiling: 210_000n });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis, q.parts.ceiling, q.parts.fromRecent], [210_000n, 'ceiling', 210_000n, 237_500n]);
  // a ceiling that does not cover the recent cost is ignored (the relayer would lose; the page will refuse)
  q = quote({ minResourceFee: RECORDED, recentCost: 210_001n, ceiling: 210_000n });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [262_502n, 'recent']);
  // the recent cost exactly at the ceiling: quoted at the ceiling
  assert.equal(quote({ minResourceFee: RECORDED, recentCost: 210_000n, ceiling: 210_000n }).networkFeeStroops, 210_000n);
  // a ceiling above the quote changes nothing
  q = quote({ minResourceFee: RECORDED, recentCost: 136_039n, ceiling: 204_058n });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [170_049n, 'recent']);
  q = quote({ minResourceFee: RECORDED, ceiling: 300_000n });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [FLOOR, 'floor']);
  assert.throws(() => quote({ minResourceFee: 10n, ceiling: -1n }), RangeError);
});

test('pageNetworkFeeCap: max(floor, floor(highest x 1.5)); floor x 2 with nothing to go by', () => {
  assert.deepEqual(pageNetworkFeeCap({ floor: FLOOR, highest: 136_039n }), { cap: 204_058n, basis: 'history', floor: FLOOR, highest: 136_039n }); // 204,058.5 rounds down
  assert.deepEqual(pageNetworkFeeCap({ floor: FLOOR, highest: 161_831n }).cap, 242_746n);
  assert.deepEqual(pageNetworkFeeCap({ floor: FLOOR, highest: 100_000n }), { cap: FLOOR, basis: 'floor', floor: FLOOR, highest: 100_000n });
  assert.equal(pageNetworkFeeCap({ floor: FLOOR, highest: 100_001n }).cap, 150_001n);
  assert.deepEqual(pageNetworkFeeCap({ floor: FLOOR }), { cap: 300_000n, basis: 'fallback', floor: FLOOR, highest: null });
  assert.equal(pageNetworkFeeCap({ floor: FLOOR, highest: null }).cap, 300_000n);
  assert.equal(pageNetworkFeeCap({ floor: FLOOR, highest: 0n }).cap, FLOOR); // a history of zero is still a history
  // the quote of the same history always fits in the page's cap (1.25 < 1.5)
  for (const h of [4n, 99_999n, 120_000n, 136_039n, 161_831n, 1_000_003n]) {
    assert.ok(quote({ minResourceFee: 10_000_000n, recentCost: h, recordingDivisor: null }).networkFeeStroops <= pageNetworkFeeCap({ floor: FLOOR, highest: h }).cap, String(h));
  }
  assert.throws(() => pageNetworkFeeCap({ floor: -1n }), RangeError);
  assert.throws(() => pageNetworkFeeCap({ floor: FLOOR, highest: -1n }), RangeError);
});

test('networkFeeFloor: testnet 150,000 and the mainnet estimate 500,000, by name or passphrase; nothing for other networks', () => {
  assert.equal(networkFeeFloor('testnet'), 150_000n);
  assert.equal(networkFeeFloor('Test SDF Network ; September 2015'), 150_000n);
  assert.equal(networkFeeFloor('mainnet'), 500_000n);
  assert.equal(networkFeeFloor('Public Global Stellar Network ; September 2015'), 500_000n);
  for (const other of ['public', 'futurenet', 'Standalone Network ; February 2017', 'toString', '__proto__', 'hasOwnProperty', undefined]) {
    assert.throws(() => networkFeeFloor(other), RangeError, String(other));
  }
});

test('diskReadPadFee: ceil(bytes x 223 / 1024)', () => {
  assert.equal(diskReadPadFee(), 223n);
  assert.equal(diskReadPadFee(0), 0n);
  assert.equal(diskReadPadFee(1), 1n);
  assert.equal(diskReadPadFee(2048), 446n);
  assert.equal(diskReadPadFee(1024, 300n), 300n);
  assert.throws(() => diskReadPadFee(-1), RangeError);
});

test("measuredNetworkFeeCap: max(floor, ceil(the tab's own measured resource fee x 1.5) + 100 inclusion + 223 padding)", () => {
  assert.deepEqual([PAGE_MEASURE_PERCENT, INCLUSION_FEE_STROOPS], [150n, 100n]);
  const cap = (m) => measuredNetworkFeeCap({ measuredResourceFee: m, floor: FLOOR });
  // the live rehearsal measurement of 2026-12-19: resource fee 136,447 -> declares 136,770, accepted up to 204,994
  assert.deepEqual(cap(136_447n), { cap: 204_671n + 323n, basis: 'measured', measured: 136_770n, resourceFee: 136_447n, floor: FLOOR });
  assert.equal(cap(4_057_193n).cap, 6_085_790n + 323n);
  assert.equal(measuredNetworkFeeCap({ measuredResourceFee: 1n, floor: 0n }).cap, 2n + 323n); // 1.5 rounds up
  // a cheap network: never below the pinned floor, so the relayer's floor quote stays acceptable
  assert.deepEqual([cap(90_000n).cap, cap(90_000n).basis], [FLOOR, 'floor']);
  assert.deepEqual([cap(99_784n).cap, cap(99_784n).basis], [FLOOR, 'floor']); // 149,676 + 323 = 149,999 < floor
  assert.deepEqual([cap(99_785n).cap, cap(99_785n).basis], [150_001n, 'measured']); // ceil(149,677.5) + 323
  // a relayer's 1.25 x re-quote of what the network asked always fits (1.25 x (m + 323) <= 1.5 x m + 323 for m >= 323)
  for (const m of [323n, 99_999n, 135_229n, 919_751n, 4_057_193n, 40_000_000n]) {
    assert.ok(quote({ minResourceFee: 10n ** 12n, recentCost: m + 323n, recordingDivisor: null }).networkFeeStroops <= cap(m).cap, String(m));
  }
  assert.throws(() => cap(-1n), RangeError);
  assert.throws(() => measuredNetworkFeeCap({ measuredResourceFee: 1n }), /floor .* is required/);
});

test('quoteFee with networkFeeCovered: the fee is advance + service fee exactly; the network fee is still computed and shown', () => {
  for (const networkFeeStroops of [0n, 1n, 150_000n, 200_000n, 62_500_000n, 1_462_500_000n]) {
    for (const [arrival7, marginBps] of [[10_000_000n, 0n], [1_000_000_000n, 0n], [1_000_000_000n, 200n]]) {
      const terms = { arrival7, xlmAdvance7: 16_000_000n, xlmUsd: '0.12', networkFeeStroops, marginBps };
      const paid = quoteFee({ ...terms, networkFeeCovered: true });
      const usual = quoteFee(terms);
      assert.deepEqual(paid.breakdown, usual.breakdown);
      assert.equal(paid.fee7, paid.breakdown.advanceValue7 + paid.breakdown.margin7);
      assert.equal(usual.fee7, sum(usual));
      // it only ever lowers the fee, by the network fee and nothing else
      assert.equal(usual.fee7 - paid.fee7, usual.breakdown.networkFee7);
      assert.equal(paid.keep7, arrival7 - paid.fee7);
      assert.deepEqual([paid.ok, paid.coversCost, paid.shortfall7], [true, true, 0n]);
      assert.deepEqual(quoteFee({ ...terms, networkFeeCovered: false }), usual);
    }
  }
  // too small is still too small: the advance and the service fee must arrive
  const short = quoteFee({ arrival7: 2_419_999n, xlmUsd: '0.12', ...NEW_ACCOUNT, networkFeeCovered: true });
  assert.deepEqual([short.ok, short.reason, short.shortfall7], [false, 'ArrivalTooSmall', 1n]);
  assert.equal(quoteFee({ arrival7: 2_420_000n, xlmUsd: '0.12', ...NEW_ACCOUNT, networkFeeCovered: true }).ok, true);
  // only a boolean: a string from an answer is not guessed at
  for (const networkFeeCovered of ['true', 'false', 1, 0, null]) {
    assert.throws(() => quoteFee({ arrival7: 10_000_000n, xlmUsd: '0.12', ...NEW_ACCOUNT, networkFeeCovered }), TypeError);
    assert.throws(() => minimumArrival7({ xlmAdvance7: 0n, xlmUsd: '1', networkFeeStroops: 0n, networkFeeCovered }), TypeError);
  }
});

test('minimumArrival7: the least arrival the published formula accepts at these costs, exact at every edge', () => {
  const at = (o) => minimumArrival7({ xlmAdvance7: 16_000_000n, xlmUsd: '0.1200000', networkFeeStroops: 150_000n, ...o });
  // 0.192 + 0.0018 + the flat 0.05 = 0.2438, and one more unit of cost is one more unit of arrival
  assert.equal(at(), 2_438_000n);
  assert.equal(at({ networkFeeStroops: 3_000_000_000n }), 1_920_000n + 360_000_000n + 500_000n);
  // the policy the receipts before 2026-12-22 record: max(0.05, 2%); 2% of 0.2438 is below the minimum
  assert.equal(at({ marginBps: 200n }), 2_438_000n);
  const fits = (a, o = {}) => quoteFee({ arrival7: a, xlmAdvance7: 16_000_000n, xlmUsd: '0.1200000', networkFeeStroops: 150_000n, ...o }).ok;
  assert.equal(fits(at()), true);
  assert.equal(fits(at() - 1n), false);
  // costs where 2% of the arrival is above the minimum margin: about costs / 0.98
  for (const networkFeeStroops of [20_000_000n, 62_500_000n, 400_000_000n, 3_000_000_000n]) {
    for (const marginBps of [0n, 200n]) {
      const a = at({ networkFeeStroops, marginBps });
      assert.equal(fits(a, { networkFeeStroops, marginBps }), true, String(networkFeeStroops));
      assert.equal(fits(a - 1n, { networkFeeStroops, marginBps }), false, String(networkFeeStroops));
    }
  }
  assert.equal(minimumArrival7({ xlmAdvance7: 0n, xlmUsd: '1', networkFeeStroops: 0n }), 500_000n); // only the minimum margin
  // the network fee paid by the relayer: whatever it is, the advance and the service fee are what must arrive
  for (const networkFeeStroops of [0n, 150_000n, 3_000_000_000n]) {
    assert.equal(at({ networkFeeStroops, networkFeeCovered: true }), 2_420_000n);
    assert.equal(fits(2_420_000n, { networkFeeStroops, networkFeeCovered: true }), true);
    assert.equal(fits(2_419_999n, { networkFeeStroops, networkFeeCovered: true }), false);
    assert.equal(neededArrivalFor({ xlmAdvance7: 16_000_000n, xlmUsd: '0.12', networkFeeStroops, networkFeeCovered: true }), 2_420_010n);
  }
  assert.throws(() => minimumArrival7({ xlmAdvance7: 0n, xlmUsd: '1', networkFeeStroops: 0n, marginBps: 10_000n }), RangeError);
});

test('neededArrivalFor: what a refusal says to send at least is 6-decimal, passes the wallet\'s own receipt check, and one unit less does not', () => {
  for (const networkFeeStroops of [0n, 1n, 150_000n, 197_879n, 62_500_000n, 1_160_000_000n]) {
    for (const marginBps of [0n, 1n, 200n, 9_999n]) {
      const costs = { xlmAdvance7: 16_000_000n, xlmUsd: '0.1111375', networkFeeStroops, marginBps };
      const need = neededArrivalFor(costs);
      const net = (arrival7) => netReceipt({ arrival7, fee7: quoteFee({ ...costs, arrival7 }).fee7 });
      assert.equal(need % 10n, 0n);
      assert.equal(net(need).ok, true, `${networkFeeStroops} at ${marginBps}: ${need}`);
      assert.equal(net(need - 10n).reason, 'NoNetReceipt', `${networkFeeStroops} at ${marginBps}`);
    }
  }
});

test('hintedNetworkFee: ceil(the measured resource fee x 1.25) + 100 inclusion + 223 padding, no floor; never above the tab\'s own cap', () => {
  assert.deepEqual([MAX_DOWN_REQUOTES, MAX_TOTAL_REQUOTES], [1, 3]);
  assert.equal(hintedNetworkFee({ hint: 161_508n }), 202_208n); // ceil(201,885) + 323
  assert.equal(hintedNetworkFee({ hint: 135_229n }), 169_360n); // ceil(169,036.25) + 323
  assert.equal(hintedNetworkFee({ hint: 1_000n }), 1_573n); // below the floor: no floor on a hinted quote
  assert.equal(hintedNetworkFee({ hint: 4n }), 328n); // ceil(5) + 323
  assert.equal(hintedNetworkFee({ hint: 5n }), 330n); // ceil(6.25) = 7
  assert.equal(hintedNetworkFee({ hint: '161508' }), 202_208n);
  assert.throws(() => hintedNetworkFee({ hint: -1n }), /hint/);
  assert.throws(() => hintedNetworkFee({ hint: 'x' }));
  // never above measuredNetworkFeeCap for the same measurement with no floor (so with any floor), whatever
  // it is; equal only at 1 and 2 stroops, where both round up to the same
  for (const m of [1n, 2n, 3n, 4n, 99n, 1_000n, 100_000n, 135_229n, 161_508n, 646_355n, 10n ** 12n]) {
    const h = hintedNetworkFee({ hint: m });
    assert.ok(h <= measuredNetworkFeeCap({ measuredResourceFee: m, floor: 0n }).cap, String(m));
    if (m > 2n) assert.ok(h < measuredNetworkFeeCap({ measuredResourceFee: m, floor: 0n }).cap, String(m));
  }
});

test('quoteNetworkFee with a hint: the hinted fee replaces floor, recent cost and ceiling, capped only by the simulation estimate', () => {
  let q = quote({ minResourceFee: RECORDED, recentCost: 646_355n, ceiling: 300_000n, hint: 161_508n });
  assert.equal(q.networkFeeStroops, 202_208n);
  assert.deepEqual([q.parts.basis, q.parts.hint, q.parts.fromHint, q.parts.fromRecent, q.parts.floor], ['hint', 161_508n, 202_208n, 807_944n, FLOOR]);
  q = quote({ minResourceFee: RECORDED, hint: 1_000n });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [1_573n, 'hint']); // under the floor
  // a hint above the simulation estimate: the estimate
  q = quote({ minResourceFee: 100_000n, hint: 161_508n });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis, q.parts.fromHint], [q.parts.simulationEstimate, 'simulation', 202_208n]);
  // no hint (null or undefined): no hint parts, as before
  for (const hint of [null, undefined]) {
    q = quote({ minResourceFee: RECORDED, recentCost: 136_039n, hint });
    assert.ok(!('hint' in q.parts) && !('fromHint' in q.parts));
    assert.deepEqual([q.networkFeeStroops, q.parts.basis], [170_049n, 'recent']);
  }
});

test('quoteNetworkFee with what the network asked (an upward re-quote): 1.25 x the ask + 323, no floor, capped by the simulation estimate, lowered to a ceiling only while it covers the ask', () => {
  // the verifier's F1: the network asked 209,960 for this landing; the costly recent cost (807,944) does not count
  let q = quote({ minResourceFee: RECORDED, recentCost: 807_944n, asked: 209_960n });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis, q.parts.asked, q.parts.fromAsked, q.parts.fromRecent], [262_773n, 'asked', 209_960n, 262_773n, 1_009_930n]);
  // no floor: an ask far below the floor is quoted on the ask (the relayer never sends above its quote, so it stays covered)
  q = quote({ minResourceFee: RECORDED, asked: 1_000n });
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [1_573n, 'asked']);
  q = quote({ minResourceFee: RECORDED, asked: 119_740n }); // 149,675 + 323 = 149,998: under the floor
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [149_998n, 'asked']);
  // above the simulation estimate (ceil(1.2 x the recording simulation) + 323): the estimate, labelled so
  q = quote({ minResourceFee: RECORDED, asked: 900_000n }); // 1,125,323 > 1,091,422
  assert.deepEqual([q.networkFeeStroops, q.parts.basis, q.parts.fromAsked, q.parts.simulationEstimate], [1_091_422n, 'simulation', 1_125_323n, 1_091_422n]);
  q = quote({ minResourceFee: RECORDED, asked: 872_879n }); // ceil(1,091,098.75) + 323 = 1,091,422: exactly the estimate
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [1_091_422n, 'asked']);
  q = quote({ minResourceFee: RECORDED, asked: 872_880n }); // one stroop over: the estimate
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [1_091_422n, 'simulation']);
  // the ceiling (1.5 x the highest landing) lowers it only while it covers the ask plus inclusion fee and padding
  q = quote({ minResourceFee: RECORDED, asked: 209_677n, ceiling: 210_000n }); // 262,420, but 209,677 + 323 = 210,000: covered
  assert.deepEqual([q.networkFeeStroops, q.parts.basis, q.parts.fromAsked], [210_000n, 'ceiling', 262_420n]);
  q = quote({ minResourceFee: RECORDED, asked: 209_678n, ceiling: 210_000n }); // 210,001 > 210,000: not covered
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [262_421n, 'asked']);
  q = quote({ minResourceFee: RECORDED, asked: 100_000n, ceiling: 210_000n }); // 125,323 is already below the ceiling
  assert.deepEqual([q.networkFeeStroops, q.parts.basis], [125_323n, 'asked']);
  // the parts carry the ask and its quote only when there is one; an ask and a hint together are refused
  assert.ok(!('asked' in quote({ minResourceFee: RECORDED }).parts));
  assert.throws(() => quote({ minResourceFee: RECORDED, asked: 1n, hint: 1n }), /either hinted .* or asked/);
  assert.throws(() => quote({ minResourceFee: RECORDED, asked: -1n }), RangeError);
});
