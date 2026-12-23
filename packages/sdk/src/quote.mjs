// What a landing costs, without any network access.
//
// quoteAdvance: how much XLM the recipient should sign as the advance, from its account state.
// Stellar minimum balance = (2 + subentries + sponsoring - sponsored) * base reserve.
// The trustline adds one subentry. The recipient also keeps `spendable` XLM so it can
// pay its own fees afterwards.
//
// quoteFee: the relayer's fee in the landed token, which has to pay for that XLM advance
// (it becomes the recipient's own balance and never comes back to the relayer) and for
// the transaction fee, plus the relayer's margin.

export const BASE_RESERVE = 5_000_000n; // 0.5 XLM in stroops (network setting; check before mainnet)
export const SPENDABLE = 1_000_000n; // 0.1 XLM left free for the recipient's next transactions

/**
 * @param {null | {balance: bigint, subentries: number, sponsoring?: number, sponsored?: number,
 *                 sellingLiabilities?: bigint, hasTrustline: boolean}} account  null = no account (Horizon 404)
 * @returns {bigint} stroops to sign as `xlm`; 0n when the landing needs no advance
 */
/**
 * Whether a relayer should take this landing at all. With an account and a USDC
 * trustline already in place, anyone can call Circle's forwarder directly and the
 * recipient needs no relayer; a relayer job there can also be front-run.
 */
export function landingNeeded(account) {
  return account === null || !account.hasTrustline;
}

export function quoteAdvance(account, { baseReserve = BASE_RESERVE, spendable = SPENDABLE } = {}) {
  if (account === null) return 3n * baseReserve + spendable; // 2 for the account + 1 for the trustline
  if (account.hasTrustline) return 0n;
  const entries =
    2n + BigInt(account.subentries) + 1n + BigInt(account.sponsoring ?? 0) - BigInt(account.sponsored ?? 0);
  const needed = entries * baseReserve + spendable + (account.sellingLiabilities ?? 0n);
  const short = needed - account.balance;
  return short > 0n ? short : 0n;
}

// ---------------------------------------------------------------- the relayer's fee

/** One XLM in stroops, and one unit of a 7-decimal Stellar token (USDC on Stellar). */
export const UNIT7 = 10_000_000n;
/**
 * The published service fee: a flat 0.05 per landing, no share of the arrival. quoteFee keeps `marginBps` as a
 * parameter because receipts landed before 2026-12-22 were priced at max(0.05, 2% of the arrival) and record
 * 200 bps: they are recomputed with what they record, never with today's default.
 */
export const DEFAULT_MARGIN_BPS = 0n;
export const DEFAULT_MIN_FEE7 = 500_000n; // 0.05: the service fee per landing

const ceilDiv = (a, b) => (a + b - 1n) / b; // a >= 0, b > 0

/**
 * An XLM price in USD as a 7-decimal integer: "0.1184976" -> 1_184_976n.
 * Precision rule: plain decimal digits with at most 7 after the point (the precision of
 * Stellar amounts and of Horizon prices), above zero. Anything else is refused, not
 * rounded: more digits, a sign, an exponent, spaces, a number instead of a string.
 * Whoever produces the price rounds it (the relayer rounds the order-book midpoint up).
 */
export function parsePrice7(xlmUsd) {
  if (typeof xlmUsd !== 'string' || !/^\d+(\.\d{1,7})?$/.test(xlmUsd)) {
    throw new RangeError(`xlmUsd must be a decimal string with at most 7 decimals, got ${JSON.stringify(xlmUsd)}`);
  }
  const [whole, frac = ''] = xlmUsd.split('.');
  const v = BigInt(whole) * UNIT7 + BigInt(frac.padEnd(7, '0'));
  if (v <= 0n) throw new RangeError('xlmUsd must be above zero');
  return v;
}

/** 1_184_976n -> "0.1184976" (always 7 decimals, the form parsePrice7 reads back). */
export function formatPrice7(price7) {
  if (typeof price7 !== 'bigint' || price7 <= 0n) throw new RangeError('price7 must be a positive bigint');
  return `${price7 / UNIT7}.${(price7 % UNIT7).toString().padStart(7, '0')}`;
}

function nonNegative(name, v) {
  if (typeof v !== 'bigint') throw new TypeError(`${name} must be a bigint`);
  if (v < 0n) throw new RangeError(`${name} must not be negative`);
  return v;
}

/** A flag that changes a fee is true or false: anything else ("true", 1, null) is a mistake, not a choice. */
function isFlag(name, v) {
  if (typeof v !== 'boolean') throw new TypeError(`${name} must be true or false`);
  return v;
}

/**
 * The relayer's fee for one landing, in the landed token's 7-decimal units (USDC, taken
 * as one USD). Pure integer arithmetic on bigints; nothing here can overflow or lose
 * precision, whatever the size of the inputs.
 *
 *   price7        = parsePrice7(xlmUsd)                           USD per XLM, 7 decimals
 *   advanceValue7 = ceil(xlmAdvance7 * price7 / 10^7)             what the XLM advance is worth
 *   networkFee7   = ceil(networkFeeStroops * price7 / 10^7)       what the transaction fee is worth
 *   margin7       = max(minFee7, floor(arrival7 * marginBps / 10^4))
 *   fee7          = advanceValue7 + networkFee7 + margin7
 *
 * Rounding happens in exactly two directions: the two cost lines round up, so the relayer
 * never recovers less than it spends; a margin given as a percentage rounds down, so it never
 * takes more than stated. With the published policy (marginBps 0) the margin is the flat
 * minFee7, whatever arrives.
 *
 * The fee is never capped. When it is more than what arrives the quote is refused:
 * ok = false, reason 'ArrivalTooSmall', keep7 = 0n and shortfall7 = how much is missing.
 *
 * networkFeeCovered: the relayer pays the transaction fee itself. networkFee7 is then still computed and
 * returned (what the landing costs is never hidden), but it is not part of the fee:
 *   fee7          = advanceValue7 + margin7
 * so the flag can only lower a fee.
 *
 * @param {{ arrival7: bigint, xlmAdvance7: bigint, xlmUsd: string, networkFeeStroops: bigint,
 *           marginBps?: bigint, minFee7?: bigint, networkFeeCovered?: boolean }} q
 * @returns {{ ok: boolean, reason: null | 'ArrivalTooSmall', fee7: bigint, price7: bigint,
 *             breakdown: { advanceValue7: bigint, networkFee7: bigint, margin7: bigint },
 *             coversCost: boolean, keep7: bigint, shortfall7: bigint }}
 *   coversCost: the arrival is at least advanceValue7 + networkFee7 (advanceValue7 alone when the network
 *   fee is covered), i.e. a landing at this price would not lose the relayer more than it chose to give,
 *   even with no margin. Always true when ok.
 */
export function quoteFee({
  arrival7,
  xlmAdvance7,
  xlmUsd,
  networkFeeStroops,
  marginBps = DEFAULT_MARGIN_BPS,
  minFee7 = DEFAULT_MIN_FEE7,
  networkFeeCovered = false,
}) {
  nonNegative('arrival7', arrival7);
  nonNegative('xlmAdvance7', xlmAdvance7);
  nonNegative('networkFeeStroops', networkFeeStroops);
  nonNegative('marginBps', marginBps);
  nonNegative('minFee7', minFee7);
  isFlag('networkFeeCovered', networkFeeCovered);
  if (marginBps > 10_000n) throw new RangeError('marginBps must be at most 10000 (100%)');
  const price7 = parsePrice7(xlmUsd);

  const advanceValue7 = ceilDiv(xlmAdvance7 * price7, UNIT7);
  const networkFee7 = ceilDiv(networkFeeStroops * price7, UNIT7);
  const pct7 = (arrival7 * marginBps) / 10_000n;
  const margin7 = pct7 > minFee7 ? pct7 : minFee7;
  const costs7 = advanceValue7 + (networkFeeCovered ? 0n : networkFee7);
  const fee7 = costs7 + margin7;
  const ok = fee7 <= arrival7;
  return {
    ok,
    reason: ok ? null : 'ArrivalTooSmall',
    fee7,
    price7,
    breakdown: { advanceValue7, networkFee7, margin7 },
    coversCost: arrival7 >= costs7,
    keep7: ok ? arrival7 - fee7 : 0n,
    shortfall7: ok ? 0n : fee7 - arrival7,
  };
}

/**
 * The smallest arrival (7 decimals) that quoteFee accepts with these costs: the least A with
 * advanceValue7 + networkFee7 + max(minFee7, floor(A x marginBps / 10^4)) <= A. What an
 * ArrivalTooSmall refusal tells the sender to send at least. With networkFeeCovered, networkFee7 is left out,
 * as in quoteFee. Exact (fixed-point iteration from below; marginBps < 10000 so it converges).
 */
export function minimumArrival7({ xlmAdvance7, xlmUsd, networkFeeStroops, marginBps = DEFAULT_MARGIN_BPS, minFee7 = DEFAULT_MIN_FEE7, networkFeeCovered = false }) {
  nonNegative('xlmAdvance7', xlmAdvance7);
  nonNegative('networkFeeStroops', networkFeeStroops);
  nonNegative('marginBps', marginBps);
  nonNegative('minFee7', minFee7);
  isFlag('networkFeeCovered', networkFeeCovered);
  if (marginBps >= 10_000n) throw new RangeError('marginBps must be below 10000 for an arrival to cover its own margin');
  const price7 = parsePrice7(xlmUsd);
  const costs = ceilDiv(xlmAdvance7 * price7, UNIT7) + (networkFeeCovered ? 0n : ceilDiv(networkFeeStroops * price7, UNIT7));
  let a = costs + minFee7;
  for (;;) {
    const pct = (a * marginBps) / 10_000n;
    const fee = costs + (pct > minFee7 ? pct : minFee7);
    if (fee <= a) return a;
    a = fee;
  }
}

/**
 * What a refusal tells the sender to send at least: the smallest arrival that leaves the recipient something,
 * in the 6 decimals a CCTP message carries. minimumArrival7 itself would leave exactly 0, which the wallet's
 * own check refuses (receipt.mjs netReceipt, NoNetReceipt).
 */
export function neededArrivalFor(costs) {
  let arrival7 = (minimumArrival7(costs) / 10n + 1n) * 10n;
  while (quoteFee({ ...costs, arrival7 }).keep7 === 0n) arrival7 += 10n;
  return arrival7;
}

// ---------------------------------------------------------------- the network fee of one landing
// Testnet costs drift. The rent rate rose from 2,572 to 7,077 in the week
// to 2026-12-19. The relayer uses recent declared fees and this landing's own simulation, never a forecast:
//
//   recentCost    = the upper median of recent declared fees. makeCostHistory
//                   selects by contract, source domain, recency and sample size.
//   estimate      = recording-simulation resource fee x 1.2, plus the inclusion fee and padding
//   networkFee    = min(max(floor, ceil(recentCost x 1.25), ceil(estimate / 8)), estimate)
//
// The recording simulation is an upper bound (it charges rent on the recipient's nonce entry as if it
// lived to the maximum TTL: ~909,000 stroops on testnet against ~135,000 in the enforcing simulation of
// the signed landing); it caps the quote on a network where landings are cheap.
//
// It is also the only figure in a quote that follows the network's rent rate at once. Past its state
// target the network's rent rate multiplies within minutes, and a median of landings from the hours
// before then says nothing about the next one. Both figures are a constant plus rent, and the rent in
// them has a fixed ratio (the same entries, two lifetimes): on testnet, 2026-12-22, a landing declared
// about 14.3 (rehearsal) to 15.8 (Circle) stroops per unit of the rent rate and the recording simulation
// about 109 more. So an eighth of the estimate is 1.28 x (rehearsal) to 1.19 x (Circle) what the landing
// declares when rent dominates, inside the 1.5 x a wallet accepts, and less than the other two terms
// when rent is low. A landing that needs less than that is re-quoted lower on the wallet's measurement.
//
// At submit the enforcing simulation decides: a landing that asks for more than its quote is never signed
// (land.mjs NetworkFeeAboveQuote); the relayer re-quotes it instead (at most MAX_REQUOTES times).
//
// The wallet page does not take the relayer's word for any of this. After the visitor signs, and before
// the signed entry leaves the tab, the page builds the same landing transaction and runs the enforcing
// simulation itself against the pinned public RPC, then refuses a network fee above
//   measuredCap = max(floor, ceil(measured resource fee x 1.5) + inclusion fee + diskReadPadFee(1024 B))
// (measuredNetworkFeeCap). Only when that RPC cannot be reached does it fall back to the relayer's
// public landing record on Horizon:
//   pageCap = max(floor, floor(highest max_fee x 1.5)), or floor x 2 when Horizon cannot be read
// (pageNetworkFeeCap). The relayer never quotes above that history cap while it still covers the recent
// cost and an eighth of the estimate (the `ceiling` of quoteNetworkFee), so a re-quote a page in fallback can
// verify is landable. While costs climb faster than that history, a page that cannot reach the RPC refuses
// the quote: it has nothing of its own that says the higher price is real.

/** Recording simulation -> estimate: the resource fee times 1.2, rounded up. */
export const NETWORK_FEE_BUFFER_PERCENT = 120n;
/** The relayer's quote: the recent cost times 1.25, rounded up (and never below the floor). */
export const RECENT_COST_PERCENT = 125n;
/** The quote is never below the recording-simulation estimate divided by this (rounded up). */
export const RECORDING_DIVISOR = 8n;
/**
 * The most a Stellar transaction can declare as its fee (a uint32 of stroops, 429.4967295 XLM). No quote is
 * above it, and a landing the network asks more for cannot be sent at all (land.mjs NetworkFeeTooHigh).
 */
export const MAX_TX_FEE_STROOPS = 4_294_967_295n;
/** How many of the relayer's last successful landings (per contract) the recent cost looks at. */
export const RECENT_LANDINGS = 10;
/** The wallet page's cap: the highest recent max_fee times 1.5, rounded down (never below the floor). */
export const PAGE_CAP_PERCENT = 150n;
/** The wallet page's cap when it cannot read the relayer's landings: the floor times 2. */
export const PAGE_FALLBACK_FLOORS = 2n;
/** The wallet page's primary cap: its own measured resource fee times 1.5, rounded up (plus inclusion fee and padding). */
export const PAGE_MEASURE_PERCENT = 150n;
/** The inclusion fee the relayer declares on every landing (the network's base fee), stroops. */
export const INCLUSION_FEE_STROOPS = 100n;
/** Where a recent cost came from: a landing's declared fee (quoteNetworkFee recentSource). */
export const RECENT_SOURCES = Object.freeze(['landing']);
/** A landing whose network fee rose past its quote is re-quoted (upward) at most this many times. */
export const MAX_REQUOTES = 2;
/**
 * A landing whose quote is above what the visitor's own tab measured is re-quoted downward, on that
 * measurement (the quote's `hint`), at most this many times; the signature measured at the old quote is
 * discarded in the tab and never sent.
 */
export const MAX_DOWN_REQUOTES = 1;
/** Re-quotes of one landing in all, upward and downward. */
export const MAX_TOTAL_REQUOTES = MAX_REQUOTES + MAX_DOWN_REQUOTES;
/**
 * Declared disk-read bytes are padded by this much when the landing is assembled: the recipient's
 * account (92 bytes) and USDC trustline (116 bytes) count toward disk reads only if they exist,
 * so one created between the simulation and the ledger (a second landing, a 1 XLM payment timed
 * into the same ledger) would otherwise fail the landing on its declared resources.
 */
export const DISK_READ_PAD_BYTES = 1024;
/** The network's fee per 1 KB of disk reads (fee_disk_read_1kb), stroops: 223 on testnet and mainnet on 2026-12-19. Check before mainnet. */
export const DISK_READ_FEE_PER_KB = 223n;

/**
 * The network-fee floor per network, stroops: a landing is never quoted below it (unless its own
 * recording simulation is lower), and the wallet page always accepts up to it.
 *
 * - testnet 150,000 (0.015 XLM): landings declared 132,619-161,831 on 2026-12-19/20.
 * - mainnet 500,000 (0.05 XLM): an estimate, not a measurement. Circle's own direct forward on
 *   mainnet declares a 293,545 resource fee, because rent on Circle's new UsedNonce entry is
 *   charged at the mainnet minimum persistent TTL; a landing adds the XLM transfer, the trustline
 *   and the fee transfer. To calibrate with a mainnet simulate-only landing before any mainnet use.
 */
export const NETWORK_FEE_FLOOR_STROOPS = Object.freeze({
  testnet: 150_000n,
  mainnet: 500_000n,
});
const NETWORK_BY_PASSPHRASE = Object.freeze({
  'Test SDF Network ; September 2015': 'testnet',
  'Public Global Stellar Network ; September 2015': 'mainnet',
});

/** A network's name ('testnet', 'mainnet') from its name or passphrase; throws for any other network. */
export function networkName(network) {
  const name = Object.hasOwn(NETWORK_BY_PASSPHRASE, network) ? NETWORK_BY_PASSPHRASE[network] : network;
  if (!Object.hasOwn(NETWORK_FEE_FLOOR_STROOPS, name)) throw new RangeError(`unsupported network ${JSON.stringify(network)}`);
  return name;
}

/** The network-fee floor for a network, by name or passphrase. Throws for any other network. */
export function networkFeeFloor(network) {
  let name;
  try {
    name = networkName(network);
  } catch {
    throw new RangeError(`no network-fee floor for network ${JSON.stringify(network)}`);
  }
  return NETWORK_FEE_FLOOR_STROOPS[name];
}

/** What the disk-read padding adds to the resource fee: ceil(bytes * feePerKb / 1024). */
export function diskReadPadFee(bytes = DISK_READ_PAD_BYTES, feePerKb = DISK_READ_FEE_PER_KB) {
  const b = BigInt(bytes);
  if (b < 0n) throw new RangeError('bytes must not be negative');
  return ceilDiv(b * nonNegative('feePerKb', feePerKb), 1024n);
}

const stroops = (name, v) => nonNegative(name, typeof v === 'bigint' ? v : BigInt(String(v)));

/**
 * The most a wallet accepts as a landing's network fee, from the relayer's recent landings it read
 * itself: max(floor, floor(highest x 1.5)); with no landing to go by (Horizon unreadable, or no
 * landing in the history it read), floor x 2.
 * Returns { cap, basis: 'history' | 'floor' | 'fallback', floor, highest }.
 */
export function pageNetworkFeeCap({ floor, highest = null }) {
  const f = stroops('floor', floor);
  if (highest === null || highest === undefined) return { cap: f * PAGE_FALLBACK_FLOORS, basis: 'fallback', floor: f, highest: null };
  const h = stroops('highest', highest);
  const fromHistory = (h * PAGE_CAP_PERCENT) / 100n;
  return fromHistory > f ? { cap: fromHistory, basis: 'history', floor: f, highest: h } : { cap: f, basis: 'floor', floor: f, highest: h };
}

/**
 * The most a wallet accepts as a landing's network fee from its own enforcing simulation of the signed
 * landing (the same transaction the relayer will send):
 *   max(floor, ceil(measuredResourceFee x 1.5) + inclusionFee + diskReadPadFee(padBytes))
 * `floor` is the wallet's own pinned network floor (networkFeeFloor): the relayer never quotes below
 * it, so a cheap network must not make the wallet refuse a floor quote. `measured` is what that
 * transaction would declare (resource fee + padding + inclusion fee), comparable to Horizon's max_fee.
 * Returns { cap, basis: 'measured' | 'floor', measured, resourceFee, floor }.
 */
export function measuredNetworkFeeCap({ measuredResourceFee, floor, inclusionFee = INCLUSION_FEE_STROOPS, padBytes = DISK_READ_PAD_BYTES, feePerKb = DISK_READ_FEE_PER_KB }) {
  const m = stroops('measuredResourceFee', measuredResourceFee);
  if (floor === undefined || floor === null) throw new TypeError("floor (the wallet's pinned network-fee floor) is required");
  const f = stroops('floor', floor);
  const inc = stroops('inclusionFee', inclusionFee);
  const pad = diskReadPadFee(padBytes, feePerKb);
  const fromMeasure = ceilDiv(m * PAGE_MEASURE_PERCENT, 100n) + inc + pad;
  return { cap: fromMeasure > f ? fromMeasure : f, basis: fromMeasure > f ? 'measured' : 'floor', measured: m + inc + pad, resourceFee: m, floor: f };
}

/**
 * A re-quote's network fee from a measured resource fee of this very signed landing: the one a wallet
 * measured (a downward re-quote, `hint`) or the one the relayer's enforcing simulation asked for at submit
 * (an upward re-quote, `asked`):
 *   ceil(measuredResourceFee x 1.25) + inclusionFee + diskReadPadFee(padBytes)
 * No floor: a hint below what the network asks only costs the one who gave it an upward re-quote at
 * submit. Never above a wallet's own cap for the same resource fee (measuredNetworkFeeCap: 1.5 x it plus
 * the same terms), and below it for any resource fee above 2 stroops; so an upward re-quote passes a
 * wallet that measures the landing at no less than 1.25 / 1.5 (5/6) of what the relayer's node read.
 */
export function hintedNetworkFee({ hint, inclusionFee = INCLUSION_FEE_STROOPS, padBytes = DISK_READ_PAD_BYTES, feePerKb = DISK_READ_FEE_PER_KB, recentPercent = RECENT_COST_PERCENT }) {
  const h = stroops('hint', hint);
  return ceilDiv(h * nonNegative('recentPercent', BigInt(recentPercent)), 100n) + stroops('inclusionFee', inclusionFee) + diskReadPadFee(padBytes, feePerKb);
}

/**
 * The network fee to quote for one landing, in stroops:
 *   simulationEstimate = ceil(minResourceFee * bufferPercent / 100) + inclusionFee + diskReadPadFee(padBytes)
 *   fromRecent         = ceil(recentCost * recentPercent / 100)
 *   fromRecording      = ceil(simulationEstimate / recordingDivisor)
 *   networkFeeStroops  = min(max(floor, fromRecent, fromRecording), simulationEstimate)
 * and, when `ceiling` (the page's cap, pageNetworkFeeCap) is given, covers recentCost and fromRecording and is lower:
 *   networkFeeStroops  = ceiling
 * A downward re-quote gives `hint`, the resource fee the visitor's tab measured for the signed landing;
 * then neither the floor nor the ceiling applies:
 *   fromHint           = ceil(hint * recentPercent / 100) + inclusionFee + diskReadPadFee(padBytes)  (hintedNetworkFee)
 *   networkFeeStroops  = min(fromHint, simulationEstimate)                                         (basis 'hint')
 * An upward re-quote gives `asked`, the resource fee the relayer's enforcing simulation of this landing's
 * signed entry asked for at submit; the recent cost (a median of other landings) does not count, and
 * neither does the floor:
 *   fromAsked          = ceil(asked * recentPercent / 100) + inclusionFee + diskReadPadFee(padBytes) (hintedNetworkFee)
 *   networkFeeStroops  = min(fromAsked, simulationEstimate)                                        (basis 'asked')
 * lowered to `ceiling` when that is lower and still covers what was asked (asked + inclusionFee + padding).
 * Whatever decided, never more than MAX_TX_FEE_STROOPS.
 * minResourceFee comes from the prepare-time recording simulation (RPC string or bigint); `floor`
 * (required) is the network's floor (networkFeeFloor); recentCost is the relayer's recent cost
 * (0 when it has none). bufferPercent is 120 for a quote; 100 measures a simulation against a quote
 * already given (with recordingDivisor null: that term predicts a cost, it is not one).
 * Returns { networkFeeStroops, parts } with each term, so a wallet can recompute it; parts.basis says which
 * decided: 'floor', 'recent', 'recording' (fromRecording), 'simulation', 'ceiling', 'hint', 'asked' or 'limit'
 * (MAX_TX_FEE_STROOPS). parts.hint and parts.fromHint are there only for a hinted quote, parts.asked and
 * parts.fromAsked only for an asked one; a quote is never both.
 * `recentSource` labels where recentCost came from and does not change the number: 'landing' (the fee a
 * landing declared); null when there is no recent cost.
 */
export function quoteNetworkFee({
  minResourceFee,
  inclusionFee = 100n,
  padBytes = DISK_READ_PAD_BYTES,
  feePerKb = DISK_READ_FEE_PER_KB,
  floor,
  recentCost = 0n,
  ceiling = null,
  bufferPercent = NETWORK_FEE_BUFFER_PERCENT,
  recentPercent = RECENT_COST_PERCENT,
  recordingDivisor = RECORDING_DIVISOR,
  recentSource = null,
  hint = null,
  asked = null,
}) {
  if (recentSource !== null && !RECENT_SOURCES.includes(recentSource)) throw new RangeError(`recentSource must be one of ${RECENT_SOURCES.join(', ')} or null`);
  const m = stroops('minResourceFee', minResourceFee);
  const inc = stroops('inclusionFee', inclusionFee);
  if (floor === undefined || floor === null) throw new TypeError("floor (the network's network-fee floor) is required");
  const f = stroops('floor', floor);
  const recent = stroops('recentCost', recentCost);
  const ceil_ = ceiling === null || ceiling === undefined ? null : stroops('ceiling', ceiling);
  const buf = nonNegative('bufferPercent', BigInt(bufferPercent));
  const pct = nonNegative('recentPercent', BigInt(recentPercent));
  const div = recordingDivisor === null ? null : BigInt(recordingDivisor);
  if (div !== null && div <= 0n) throw new RangeError('recordingDivisor must be above zero');
  const buffered = ceilDiv(m * buf, 100n);
  const pad = diskReadPadFee(padBytes, feePerKb);
  const estimate = buffered + inc + pad;
  const fromRecent = ceilDiv(recent * pct, 100n);
  const fromRecording = div === null ? 0n : ceilDiv(estimate, div);
  let target = f;
  let basis = 'floor';
  if (fromRecent > target) [target, basis] = [fromRecent, 'recent'];
  if (fromRecording > target) [target, basis] = [fromRecording, 'recording'];
  let n = target;
  if (target > estimate) [n, basis] = [estimate, 'simulation'];
  if (ceil_ !== null && recent <= ceil_ && fromRecording <= ceil_ && ceil_ < n) {
    n = ceil_;
    basis = 'ceiling';
  }
  const h = hint === null || hint === undefined ? null : stroops('hint', hint);
  const a = asked === null || asked === undefined ? null : stroops('asked', asked);
  if (h !== null && a !== null) throw new TypeError('a re-quote is either hinted (a wallet measured it) or asked (the network asked it at submit), not both');
  let fromHint = null;
  if (h !== null) {
    fromHint = hintedNetworkFee({ hint: h, inclusionFee: inc, padBytes, feePerKb, recentPercent: pct });
    n = fromHint <= estimate ? fromHint : estimate;
    basis = fromHint <= estimate ? 'hint' : 'simulation';
  }
  let fromAsked = null;
  if (a !== null) {
    fromAsked = hintedNetworkFee({ hint: a, inclusionFee: inc, padBytes, feePerKb, recentPercent: pct });
    n = fromAsked <= estimate ? fromAsked : estimate;
    basis = fromAsked <= estimate ? 'asked' : 'simulation';
    // what a wallet checking the relayer's public landings accepts, while that still covers the ask
    if (ceil_ !== null && a + inc + pad <= ceil_ && ceil_ < n) {
      n = ceil_;
      basis = 'ceiling';
    }
  }
  if (n > MAX_TX_FEE_STROOPS) [n, basis] = [MAX_TX_FEE_STROOPS, 'limit'];
  return {
    networkFeeStroops: n,
    parts: {
      minResourceFee: m,
      bufferPercent: buf,
      bufferedResourceFee: buffered,
      inclusionFee: inc,
      diskReadPadBytes: BigInt(padBytes),
      diskReadPadFee: pad,
      simulationEstimate: estimate,
      floor: f,
      recentCost: recent,
      recentSource: recent > 0n ? recentSource : null,
      recentPercent: pct,
      fromRecent,
      recordingDivisor: div,
      fromRecording,
      ceiling: ceil_,
      ...(h !== null ? { hint: h, fromHint } : {}),
      ...(a !== null ? { asked: a, fromAsked } : {}),
      basis,
    },
  };
}

// ---------------------------------------------------------------- XLM price (mainnet, read-only)
// Shared by the relayer (to quote) and the wallet page (to check the relayer's quote itself).

export const HORIZON_MAINNET = 'https://horizon.stellar.org';
/** Circle's USDC on Stellar mainnet. */
export const MAINNET_USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
export const ORDER_BOOK_PATH =
  `/order_book?selling_asset_type=native&buying_asset_type=credit_alphanum4&buying_asset_code=USDC&buying_asset_issuer=${MAINNET_USDC_ISSUER}&limit=1`;
export const MAX_SPREAD_BPS = 500n; // a book wider than 5% around its midpoint is not a price

/**
 * Horizon /order_book JSON (selling XLM, buying USDC) -> USD per XLM as a 7-decimal bigint.
 * Uses the exact rationals (price_r) of the best bid and ask; the midpoint is rounded up
 * to 7 decimals, the relayer's side (a higher XLM price means a larger fee). Refuses a book
 * for other assets, a missing side, a crossed book and one wider than maxSpreadBps.
 */
export function midpointPrice7(book, { maxSpreadBps = MAX_SPREAD_BPS } = {}) {
  if (book?.base?.asset_type !== 'native' || book?.counter?.asset_code !== 'USDC' || book?.counter?.asset_issuer !== MAINNET_USDC_ISSUER) {
    throw new Error('order book is not XLM against Circle USDC');
  }
  const best = (rows, what) => {
    const r = rows?.[0]?.price_r;
    if (!r || !Number.isSafeInteger(r.n) || !Number.isSafeInteger(r.d) || r.n <= 0 || r.d <= 0) throw new Error(`order book has no ${what}`);
    return [BigInt(r.n), BigInt(r.d)];
  };
  const [bn, bd] = best(book.bids, 'bid');
  const [an, ad] = best(book.asks, 'ask');
  const bid = bn * ad; // both over bd * ad
  const ask = an * bd;
  if (ask < bid) throw new Error('order book is crossed');
  // (ask - bid) / ((ask + bid) / 2) <= maxSpreadBps / 10^4
  if ((ask - bid) * 20_000n > maxSpreadBps * (ask + bid)) throw new Error('order book spread is too wide');
  const den = 2n * bd * ad;
  return ((bid + ask) * 10_000_000n + den - 1n) / den;
}

/**
 * True when a quoted XLM price (7-decimal bigint) is more than toleranceBps above the market
 * price: a wallet should not sign a fee built on it. A price below the market only costs the
 * relayer, so it is never refused here.
 */
export function priceAboveMarket(quoted7, market7, toleranceBps = 500n) {
  if (typeof quoted7 !== 'bigint' || typeof market7 !== 'bigint' || market7 <= 0n || quoted7 < 0n) {
    throw new TypeError('prices must be non-negative bigints and the market price positive');
  }
  return quoted7 * 10_000n > market7 * (10_000n + toleranceBps);
}

/**
 * The point the relayer's recent cost is taken from: the upper median of `points` ({ maxFee: bigint,
 * ledger, landed? }) by declared fee, i.e. the ceil(n/2)-th highest; null for none. Among the newest
 * RECENT_LANDINGS (10) points, up to 4 outliers above the rest (costly landings a hostile visitor
 * paid for, an odd refused ask) can only shift which of the others is picked, never lift it above
 * them; half of the window can (a real rise). Quoting low only costs a re-quote. When a landing
 * declared the same fee as the picked point, the landing is returned (it labels where the number
 * came from).
 */
export function recentCostPoint(points) {
  if (!points.length) return null;
  const sorted = [...points].sort((a, b) => (a.maxFee === b.maxFee ? b.ledger - a.ledger : a.maxFee > b.maxFee ? -1 : 1));
  const pick = sorted[Math.ceil(sorted.length / 2) - 1];
  return sorted.find((p) => p.maxFee === pick.maxFee && p.landed) ?? pick;
}
