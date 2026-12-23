// The checks the wallet page makes before it signs, without a DOM, so Node tests run exactly
// the code the browser runs (the page imports this module from /sdk/wallet.mjs).
//
// The page trusts two things: the message it was shown (parsed in the tab) and the deployment
// pinned in the static bundle (apps/web/deployment.mjs, generated from deployments/testnet.json).
// Everything the relayer says (its /api/config, its quote) is checked against those.
import { expiresBy } from './message.mjs';
import { netReceipt } from './receipt.mjs';
import { CIRCLE_HINTS } from './circle.mjs';
import { DEFAULT_MARGIN_BPS, DEFAULT_MIN_FEE7, networkFeeFloor, quoteAdvance, quoteFee, quoteNetworkFee } from './quote.mjs';

/**
 * Pass as walletExpect's networkFeeCap when the cap is checked on the signed entry before it is released
 * (page.mjs signForLanding measures the signed landing itself, then calls assertNetworkFeeWithin).
 */
export const CAP_AFTER_SIGNING = Symbol('the network fee is checked against a measurement of the signed landing before it leaves the wallet');

/** The page will not sign; `code` names why. */
export class WalletRefusal extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'WalletRefusal';
    this.code = code;
    Object.assign(this, extra);
  }
}

const big = (v, what) => {
  try {
    return BigInt(v);
  } catch {
    throw new WalletRefusal('BadQuote', `${what} is not an integer`);
  }
};

/**
 * Whether a quote's breakdown says the relayer pays this landing's network fee itself. Only a literal true says so;
 * absent or false is a landing like any other, and anything else is not a quote (BadQuote).
 */
export function feeCovered(breakdown) {
  const v = breakdown?.networkFeeCovered;
  if (v === undefined || v === false) return false;
  if (v !== true) throw new WalletRefusal('BadQuote', 'networkFeeCovered is neither true nor false');
  return true;
}

const LIMITS = Object.freeze(['minNet7', 'maxFee7', 'maxFeeBps']);
/**
 * A wallet's limits on what a landing may cost, as a frozen copy: minNet7 (the least that must be left), maxFee7 (the
 * most the fee may be) and maxFeeBps (the most it may be of the arrival), each optional. Any other key is refused
 * (Integration): a misspelt limit would otherwise be no limit at all.
 */
export function walletLimits(limits = {}) {
  const odd = limits !== null && typeof limits === 'object' && !Array.isArray(limits) ? Object.keys(limits).filter((k) => !LIMITS.includes(k)) : ['not an object'];
  if (odd.length) throw new WalletRefusal('Integration', `limits takes only ${LIMITS.join(', ')} (got: ${odd.join(', ')})`);
  return Object.freeze({ minNet7: limits.minNet7, maxFee7: limits.maxFee7, maxFeeBps: limits.maxFeeBps });
}

/**
 * The relayer account that sends `instance`'s landings: each instance has its own (its own send queue and
 * sequence number), pinned as instances.<name>.relayer; a deployment pinned before that names one for all.
 */
export function instanceRelayer(pinned, instance) {
  return pinned?.instances?.[instance]?.relayer ?? pinned?.relayer;
}

/**
 * The relayer's /api/config against the pinned deployment: network, passphrase, the relayer's
 * address, and for every pinned instance its relayer account, contract, token, asset and forwarder (and
 * forwarder id). The config must name exactly the pinned instances. Returns the list of differences
 * (empty when they agree).
 */
export function configDifferences(config, pinned) {
  const out = [];
  if (!config || typeof config !== 'object') return ['config: missing'];
  if (config.network !== pinned.network) out.push(`network: ${config.network} != ${pinned.network}`);
  if (config.networkPassphrase !== pinned.networkPassphrase) out.push('networkPassphrase differs');
  if (config.relayer !== pinned.relayer) out.push(`relayer: ${config.relayer ?? 'missing'} != ${pinned.relayer}`);
  const names = Object.keys(pinned.instances).sort();
  const got = Object.keys(config.instances ?? {}).sort();
  if (names.join() !== got.join()) out.push(`instances: ${got.join(', ') || 'none'} != ${names.join(', ')}`);
  for (const name of names) {
    const want = pinned.instances[name];
    const have = config.instances?.[name] ?? {};
    const relayer = instanceRelayer(pinned, name);
    if (instanceRelayer(config, name) !== relayer) out.push(`${name}.relayer: ${instanceRelayer(config, name) ?? 'missing'} != ${relayer}`);
    for (const k of ['contract', 'token', 'asset', 'forwarder', 'forwarderHex']) {
      if (want[k] === undefined) continue;
      if (have[k] !== want[k]) out.push(`${name}.${k}: ${have[k] ?? 'missing'} != ${want[k]}`);
    }
  }
  return out;
}

/** Throws WalletRefusal('ConfigMismatch') unless the relayer's config agrees with the pinned deployment. */
export function assertConfigPinned(config, pinned) {
  const diff = configDifferences(config, pinned);
  if (diff.length) {
    throw new WalletRefusal(
      'ConfigMismatch',
      `the relayer's configuration does not match the contracts this page was published with (${diff.join('; ')}); nothing will be signed`,
      { differences: diff },
    );
  }
}

/**
 * The wallet's own expectation for the entry it is about to sign, built from the message the tab
 * parsed and the pinned deployment, never from the relayer's answer; plus every check on the
 * relayer's quote. Throws WalletRefusal naming the first thing that does not hold:
 * - AnotherAddress / AnotherContract / AnotherMessage: prepared for something else;
 * - MessageExpired: a Fast-transfer message whose attestation expires before the signature does;
 * - FeeAboveArrival, AdvanceTooLarge, NoBreakdown;
 * - NetworkFeeAboveCheck: the quoted network fee is above `networkFeeCap`, the most this wallet
 *   accepts from what it read itself (quote.mjs pageNetworkFeeCap over the relayer's landings on Horizon);
 * - NetworkFeeImplausible: the quoted network fee is not above zero, or its parts do not add up
 *   (quote.mjs quoteNetworkFee with the published multipliers, at a floor no higher than the pinned
 *   network's);
 * - PolicyAbovePublished: a margin above the published one (quote.mjs);
 * - FeeNotPublished: the fee does not follow the published formula at the quoted network fee. A breakdown that
 *   says networkFeeCovered (the relayer pays the network fee of this landing itself) must have a fee of exactly
 *   the advance and the service fee: the flag can only lower a fee, and one that is set while the network fee
 *   is charged anyway is refused like any other wrong fee. Every check on the network fee itself stays;
 * - ValidTooLong: a signature window longer than maxValidity ledgers past `latestLedger`;
 * - WindowTooShort: a signature that expires within minWindow ledgers of `latestLedger` (or already has);
 * - LedgerUnknown: no `latestLedger` of the wallet's own (absent, NaN, not a positive integer): the
 *   window is never checked against the relayer's word, so nothing is signed;
 * - BadQuote: a number in the relayer's answer (validUntilLedger, fee, ...) is not an integer.
 *
 * `prep` is the relayer's /api/land/prepare answer; `policy` its config.feePolicy (checked against the
 * published margin). Nothing in `prep.expect` is read: the contract and token come from `pinned`
 * only, the bind from the message, the relayer from the caller (the page: the pinned relayer).
 * `networkFeeCap` (required) is the wallet's own cap on the network fee, never the relayer's, or
 * CAP_AFTER_SIGNING when the caller checks it (assertNetworkFeeWithin) on its own measurement of the
 * signed landing before the signature leaves it. `latestLedger` (required) is the wallet's own view of
 * the network (the public RPC's latest ledger, or public Horizon's); prep.latestLedger is never read.
 * Returns { contractId, relayer, bindHex, fee, xlm, usdc } for signRecipientEntries.
 */
export function walletExpect({ parsed, prep, pinned, instance, recipient, relayer, policy, networkFeeCap, latestLedger, maxValidity = 200, minWindow = 6, limits }) {
  const inst = pinned.instances[instance];
  if (!inst) throw new WalletRefusal('AnotherContract', `no pinned instance '${instance}'`);
  const t = prep.terms ?? {};
  if (prep.recipient !== recipient || parsed.recipient !== recipient) throw new WalletRefusal('AnotherAddress', 'the relayer prepared a landing for another address');
  if (prep.contract !== inst.contract) throw new WalletRefusal('AnotherContract', 'the relayer prepared a landing on another contract');
  if (prep.bind !== undefined && prep.bind !== parsed.nonce) throw new WalletRefusal('AnotherMessage', 'the relayer prepared a landing for another message');
  if (expiresBy(parsed, big(prep.validUntilLedger, 'validUntilLedger'))) {
    throw new WalletRefusal(
      'MessageExpired',
      `Circle's attestation expires at ledger ${parsed.expirationBlock}, before this signature would (ledger ${prep.validUntilLedger}): ${CIRCLE_HINTS[7117]}`,
      { nonce: parsed.nonce, expirationBlock: parsed.expirationBlock },
    );
  }
  const fee = big(t.fee7, 'fee');
  const xlm = big(t.xlmAdvance, 'XLM advance');
  if (fee > parsed.arrival7) throw new WalletRefusal('FeeAboveArrival', 'the fee is larger than what arrives');
  const b = t.breakdown;
  if (!b?.price) throw new WalletRefusal('NoBreakdown', 'the relayer sent no fee breakdown');
  // A new account needs the most XLM; an existing one already holds its own minimum balance.
  if (xlm < 0n || xlm > quoteAdvance(null)) throw new WalletRefusal('AdvanceTooLarge', `the XLM advance ${xlm} stroops is more than any account needs`);

  // The network fee is quoted per landing; check it against this wallet's own cap before pricing anything with it.
  if (networkFeeCap === undefined || networkFeeCap === null) throw new TypeError("networkFeeCap (the wallet's own cap on the network fee) is required");
  let floor;
  try {
    floor = networkFeeFloor(pinned.network);
  } catch (e) {
    throw new WalletRefusal('NetworkFeeImplausible', `no network-fee floor to check against (${e.message})`);
  }
  const n = big(b.networkFeeStroops, 'network fee');
  if (n <= 0n) throw new WalletRefusal('NetworkFeeImplausible', `the quoted network fee ${n} stroops is not above zero`);
  if (networkFeeCap !== CAP_AFTER_SIGNING) assertNetworkFeeWithin(n, BigInt(networkFeeCap), "the most this wallet accepts from the relayer's recent landings it read itself");
  if (b.networkFeeParts) {
    const p = b.networkFeeParts;
    // The relayer may use a lower floor than ours, never a higher one; the multipliers are ours.
    const theirFloor = big(p.floor, 'floor');
    if (theirFloor > floor) throw new WalletRefusal('NetworkFeeImplausible', `the relayer's floor ${theirFloor} is above the published one (${floor})`);
    const terms = {
      minResourceFee: big(p.minResourceFee, 'minResourceFee'),
      inclusionFee: big(p.inclusionFee, 'inclusionFee'),
      padBytes: Number(p.diskReadPadBytes),
      floor: theirFloor,
      recentCost: big(p.recentCost, 'recent cost'),
      ceiling: p.ceiling === null || p.ceiling === undefined ? null : big(p.ceiling, 'ceiling'),
      hint: p.hint === null || p.hint === undefined ? null : big(p.hint, 'hint'),
      asked: p.asked === null || p.asked === undefined ? null : big(p.asked, 'asked'),
    };
    let again;
    try {
      again = quoteNetworkFee(terms);
    } catch (e) {
      // parts that do not make a quote at all (negative terms, a hint and an ask together)
      throw new WalletRefusal('NetworkFeeImplausible', `the network fee's parts do not make a quote (${e.message})`);
    }
    if (again.networkFeeStroops !== n) throw new WalletRefusal('NetworkFeeImplausible', `the network fee ${n} does not add up from its parts (${again.networkFeeStroops})`);
  }

  const bps = big(policy?.bps, 'margin bps');
  const min7 = big(policy?.min7, 'minimum fee');
  if (bps > DEFAULT_MARGIN_BPS || min7 > DEFAULT_MIN_FEE7) {
    throw new WalletRefusal('PolicyAbovePublished', `the relayer's margin (${bps} bps, at least ${min7}) is above the published one (${DEFAULT_MARGIN_BPS} bps, at least ${DEFAULT_MIN_FEE7})`);
  }
  // The published formula, on the amount this tab read from the message itself.
  const q = quoteFee({ arrival7: parsed.arrival7, xlmAdvance7: xlm, xlmUsd: b.price.xlmUsd, networkFeeStroops: n, marginBps: bps, minFee7: min7, networkFeeCovered: feeCovered(b) });
  if (!q.ok || q.fee7 !== fee) {
    throw new WalletRefusal('FeeNotPublished', `the fee ${fee} does not follow the published policy (${q.ok ? q.fee7 : 'refused'})`);
  }
  // Even a valid on-chain fee can leave the recipient with nothing. Check the
  // wallet's budget on the locally parsed amount again, just before signing.
  requireNetReceipt(parsed.arrival7, fee, limits);
  if (!Number.isSafeInteger(latestLedger) || latestLedger <= 0) {
    throw new WalletRefusal('LedgerUnknown', `this wallet has no latest ledger of its own (${String(latestLedger)}) to check the signature window against; nothing was signed`);
  }
  const latest = latestLedger;
  const until = Number(prep.validUntilLedger); // an integer: checked by big() above
  if (until - latest > maxValidity) throw new WalletRefusal('ValidTooLong', `the signature would stay valid for too long (to ledger ${until}, the network is at ${latest})`);
  if (until - latest < minWindow) throw new WalletRefusal('WindowTooShort', `the signature would expire at ledger ${until}, and the network is already at ${latest}: prepare the landing again`);
  return { contractId: inst.contract, relayer, bindHex: parsed.nonce, fee, xlm, usdc: inst.token };
}

/** The caller can set limits but cannot replace the amount or fee being checked. */
export function requireNetReceipt(arrival7, fee7, limits = {}) {
  const { minNet7, maxFee7, maxFeeBps } = walletLimits(limits);
  let r;
  try {
    r = netReceipt({ arrival7, fee7, minNet7, maxFee7, maxFeeBps });
  } catch {
    throw new WalletRefusal('BadQuote', 'Invalid receipt amount or wallet limit.');
  }
  if (!r.ok) throw new WalletRefusal(r.reason, 'The proposed net receipt is outside the wallet limits.', { receipt: r });
  return r;
}

/**
 * Throws WalletRefusal('NetworkFeeAboveCheck') when the quoted network fee `quoted` (stroops) is above
 * `cap`, the most this wallet accepts; `basis` says where the cap came from, in words. `extra` goes on the
 * refusal (the page adds what it measured, so it can ask for a lower quote).
 */
export function assertNetworkFeeWithin(quoted, cap, basis, extra = {}) {
  const n = BigInt(quoted);
  const c = BigInt(cap);
  if (n > c) throw new WalletRefusal('NetworkFeeAboveCheck', `the quoted network fee ${n} stroops is above ${c}, ${basis}`, { ...extra, quoted: n, cap: c });
}
