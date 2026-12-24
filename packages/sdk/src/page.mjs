// The wallet page's logic without a DOM (apps/web/app.js imports this module from /sdk/page.mjs),
// so Node tests run exactly what the tab runs: whether to trust the relayer, which message it may
// land, what it signs and under which passphrase, the quote it shows, and the whole landing flow
// (landFlow: prepare, sign, measure, re-quote down or up, submit), with the relayer's API, the
// visitor's answers and the DOM passed in as callbacks.
//
// Every function takes the deployment the page is published with (`pinned`, apps/web/deployment.mjs)
// as an argument; the relayer's config and answers are only ever checked against it. What the page
// reads from elsewhere is public and read-only: the pinned network's public RPC (measure.mjs: the
// latest ledger, and an enforcing simulation of the signed landing, which bounds the network fee it
// accepts), the pinned network's public Horizon (history.mjs: the relayer's recent landings and the
// latest ledger, the fallback when that RPC cannot be reached) and the mainnet XLM/USDC order book
// (the price check).
import { hash } from '@stellar/stellar-sdk';
import { highestMaxFee, horizonFor, latestLedgerFromHorizon, readRecentLandings } from './history.mjs';
import { decodeContractError, signRecipientEntries } from './land.mjs';
import { LandingWouldFail, RpcRefused, RpcUnreachable, measuredLandingTx, publicLatestLedger, rpcFor, simulateSignedLanding } from './measure.mjs';
import { FORWARDED_G_MESSAGE_LEN, MessageError, ZERO32_HEX, assertForwarderRoute, buildForwarderHook, contractRecipientError, hex, parseMessage, rehearsalLayoutDifference } from './message.mjs';
import {
  BASE_RESERVE,
  HORIZON_MAINNET,
  MAX_DOWN_REQUOTES,
  MAX_REQUOTES,
  MAX_TX_FEE_STROOPS,
  ORDER_BOOK_PATH,
  PAGE_CAP_PERCENT,
  PAGE_FALLBACK_FLOORS,
  PAGE_MEASURE_PERCENT,
  RECENT_COST_PERCENT,
  measuredNetworkFeeCap,
  midpointPrice7,
  minimumArrival7,
  neededArrivalFor,
  networkFeeFloor,
  pageNetworkFeeCap,
  parsePrice7,
  priceAboveMarket,
  quoteAdvance,
  quoteFee,
} from './quote.mjs';
import { CAP_AFTER_SIGNING, WalletRefusal, assertConfigPinned, assertNetworkFeeWithin, feeCovered, instanceRelayer, requireNetReceipt, walletExpect, walletLimits } from './wallet.mjs';

// ---------------------------------------------------------------- formatting

/** 7-decimal integer (bigint or decimal string) -> "1.05", keeping at least `min` decimals. */
export function fmt7(v, min = 2) {
  const n = BigInt(v);
  const whole = n / 10_000_000n;
  let frac = (n % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  if (frac.length < min) frac = frac.padEnd(min, '0');
  return frac ? `${whole}.${frac}` : `${whole}`;
}
/** Horizon "1.6000000" -> "1.6" (or "1.00" with min 2). */
export const fmtAmount = (s, min = 2) => fmt7(BigInt(s.replace('.', '').replace(/^0+(?=\d)/, '')), min);
export const short = (s, n = 6) => (s.length > 2 * n + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : s);
export const assetCode = (asset) => asset.split(':')[0];

// ---------------------------------------------------------------- the deployment

/** The pinned landing contracts: never a deposit address. */
export const landingContracts = (pinned) => Object.values(pinned.instances).map((i) => i.contract);

/** The hook data a sender puts in depositForBurnWithHook for `recipient` (a landing contract is refused). */
export function hookHexFor(recipient, pinned) {
  return hex(buildForwarderHook(recipient, { landingContracts: landingContracts(pinned) }));
}

/** The published network-fee floor of the pinned network, stroops. */
export const pinnedNetworkFloor = (pinned) => networkFeeFloor(pinned.network);

/**
 * Whether the tab may sign anything with this relayer:
 *   untrusted: its /api/config names another relayer, other contracts, tokens, forwarders or network
 *              than the pinned ones;
 *   stale: it predates the page (no price, no network-fee floor, or no downward re-quote in its fee policy);
 *   note: why it is untrusted.
 */
export function trustConfig(config, pinned) {
  let untrusted = false;
  let note = null;
  try {
    assertConfigPinned(config, pinned);
  } catch (e) {
    if (!(e instanceof WalletRefusal)) throw e;
    untrusted = true;
    note = e.message;
  }
  const stale = !config?.price || config?.feePolicy?.networkFeeFloorStroops === undefined || config?.feePolicy?.maxDownRequotes === undefined;
  return { untrusted, stale, note };
}

// ---------------------------------------------------------------- messages

/**
 * What the page asks for when the visitor leaves the rehearsal amount empty (the field's own default): 100 TESTUSD,
 * free test tokens. It covers a landing up to a network fee of several hundred XLM, so it does not have to follow
 * testnet's costs by the hour.
 */
export const REHEARSAL_DEFAULT_AMOUNT = '100';

/**
 * The rehearsal amount as the visitor typed it ("100", "12.5", at most 6 decimals; empty: the default)
 * -> 6-decimal bigint. The tab compares the relayer's message against it (rehearsalMessageFor); the
 * relayer enforces its own bounds.
 */
export function rehearsalAmount6(text) {
  const t = String(text ?? '').trim() || REHEARSAL_DEFAULT_AMOUNT;
  if (!/^\d{1,10}(\.\d{1,6})?$/.test(t)) throw new Error('the rehearsal amount must be a decimal number with at most 6 decimals, e.g. 100 or 12.5');
  const [whole, frac = ''] = t.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}

// ---------------------------------------------------------------- the rehearsal amount the page offers

/** The rehearsal default from current costs is rounded up to a multiple of this (5 TESTUSD, 7 decimals). */
export const REHEARSAL_DEFAULT_STEP7 = 50_000_000n;
/** ...and covers at least this many times what a landing needs by the recent landings: testnet costs rise by the hour past its state target. */
export const REHEARSAL_DEFAULT_MARGIN = 2n;

/** The field's own default (100), when the page has nothing to go by; `why` says what was missing. */
function fieldDefault(why) {
  return { amount: REHEARSAL_DEFAULT_AMOUNT, amount7: rehearsalAmount6(REHEARSAL_DEFAULT_AMOUNT) * 10n, basis: 'none', need7: null, networkFeeStroops: null, highest: null, why };
}
/** A whole number from a config field (a bigint, a safe integer or a string of digits), or null. */
function wholeOrNull(v) {
  if (typeof v === 'bigint') return v >= 0n ? v : null;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  return typeof v === 'string' && /^\d{1,30}$/.test(v) ? BigInt(v) : null;
}

/**
 * The rehearsal amount the page offers by default (7 decimals), from what a landing costs by the rehearsal relayer's
 * recent landings and the fee formula and XLM price the relayer quotes with (its /api/config):
 *
 *   networkFee = max(floor, ceil(highest x recentCostPercent / 100))   highest: the highest fee (Horizon max_fee) among
 *                the relayer's last landings on the rehearsal contract; the relayer quotes 1.25 x its recent cost
 *                (recentCostPercent: the published one, never below this page's own 125); never more than a
 *                transaction can declare (quote.mjs MAX_TX_FEE_STROOPS), as in the relayer's quote
 *   need       = minimumArrival7(advance = 1.6 XLM (an address with no account: the costliest landing), price.xlmUsd,
 *                networkFee, feePolicy.bps, feePolicy.min7)                  the least that must arrive now
 *   amount     = ceil(2 x need / 5) x 5 TESTUSD, at least 100 (the field's own default), at most maxAmount6
 *
 * Twice the need, because each landing on testnet costs more by the hour once its state passes the target, and the
 * landings the estimate rests on can be hours old. When something it needs is missing or not a number (no
 * landing, no price, no fee policy, no maximum) it is the field's own default, 100 (basis 'none'). Never throws.
 * Returns { amount (what the field shows: "100", "105", ...), amount7, basis: 'cost' | 'none', need7, networkFeeStroops,
 * highest, why (null, or what was missing) }.
 */
export function rehearsalDefaultAmount({ highest = null, feePolicy = null, price = null, maxAmount6 = null, floor = 0n, xlmAdvance7 = quoteAdvance(null) } = {}) {
  const h = wholeOrNull(highest);
  if (h === null) return fieldDefault('no landing by the relayer to go by');
  const bps = wholeOrNull(feePolicy?.bps);
  const min7 = wholeOrNull(feePolicy?.min7);
  if (bps === null || min7 === null) return fieldDefault('no published fee policy');
  const max6 = wholeOrNull(maxAmount6);
  if (max6 === null) return fieldDefault('no published maximum amount');
  if (typeof price?.xlmUsd !== 'string') return fieldDefault('no XLM price');
  const published = wholeOrNull(feePolicy?.recentCostPercent);
  const pct = published !== null && published > RECENT_COST_PERCENT ? published : RECENT_COST_PERCENT;
  const f = wholeOrNull(floor) ?? 0n;
  const fromRecent = (h * pct + 99n) / 100n;
  let networkFeeStroops = fromRecent > f ? fromRecent : f;
  if (networkFeeStroops > MAX_TX_FEE_STROOPS) networkFeeStroops = MAX_TX_FEE_STROOPS;
  let need7;
  try {
    need7 = minimumArrival7({ xlmAdvance7: BigInt(xlmAdvance7), xlmUsd: price.xlmUsd, networkFeeStroops, marginBps: bps, minFee7: min7 });
  } catch (e) {
    return fieldDefault(`the price or the fee policy cannot be used (${e.message})`);
  }
  const base7 = rehearsalAmount6(REHEARSAL_DEFAULT_AMOUNT) * 10n;
  let amount7 = ((need7 * REHEARSAL_DEFAULT_MARGIN + REHEARSAL_DEFAULT_STEP7 - 1n) / REHEARSAL_DEFAULT_STEP7) * REHEARSAL_DEFAULT_STEP7;
  if (amount7 < base7) amount7 = base7;
  const max7 = max6 * 10n;
  if (amount7 > max7) amount7 = max7;
  return { amount: fmt7(amount7, 0), amount7, basis: 'cost', need7, networkFeeStroops, highest: h, why: null };
}

/**
 * The pinned rehearsal relayer's last landings on the pinned rehearsal contract, newest first, from the pinned network's
 * public Horizon (history.mjs readRecentLandings). It needs only the pin, so a page can start it before the relayer's
 * config arrives. Throws when Horizon cannot be read.
 */
export async function readRehearsalLandings({ pinned, fetchImpl = globalThis.fetch, timeoutMs = 20_000 }) {
  const inst = pinned.instances.rehearsal;
  const read = await readRecentLandings({ horizonUrl: horizonFor(pinned.network), relayer: instanceRelayer(pinned, 'rehearsal'), contracts: [inst.contract], networkPassphrase: pinned.networkPassphrase, fetchImpl, timeoutMs });
  return read.byContract[inst.contract];
}

/**
 * rehearsalDefaultAmount from what this tab reads itself: the pinned rehearsal relayer's last landings on the pinned
 * rehearsal contract, from the pinned network's public Horizon (readRehearsalLandings, as networkFeeCheck reads them;
 * `landings`: that read already started, a promise of its answer), with the fee policy, XLM price and maximum amount of
 * the relayer's config, only when that config names the pinned deployment and is current (trustConfig). Otherwise, or
 * when Horizon cannot be read or shows no landing, the field's own default (100, basis 'none') and `why`. Never throws.
 * Returns rehearsalDefaultAmount's answer with `landings` (how many it used). The estimate is only as fresh as the
 * newest of those landings (scripts/testnet-health.mjs says when that leaves the default short).
 */
export async function rehearsalDefaultFromNetwork({ pinned, config, fetchImpl = globalThis.fetch, timeoutMs = 20_000, landings: started = null }) {
  const none = (why) => ({ ...fieldDefault(why), landings: 0 });
  let trust;
  try {
    trust = trustConfig(config, pinned);
  } catch (e) {
    return none(`the relayer's config could not be checked (${e.message})`);
  }
  if (trust.untrusted) return none("the relayer's config does not name the pinned deployment");
  if (trust.stale) return none("the relayer's config predates this page");
  let landings;
  try {
    landings = await (started ?? readRehearsalLandings({ pinned, fetchImpl, timeoutMs }));
    if (!Array.isArray(landings)) throw new Error('no list of landings');
  } catch (e) {
    return none(`the relayer's landings could not be read from Horizon in this tab (${reason(e)})`);
  }
  const d = rehearsalDefaultAmount({ highest: highestMaxFee(landings), feePolicy: config.feePolicy, price: config.price, maxAmount6: config.rehearsal?.maxAmount6, floor: pinnedNetworkFloor(pinned) });
  return { ...d, landings: landings.length };
}

/**
 * The relayer's rehearsal message, checked in the tab before anything is built on it: it must be, byte
 * for byte, the rehearsal layout (message.mjs buildMessage, 464 bytes) for this tab's address and the
 * amount the visitor asked for (`amount6`, required); the only thing the relayer chooses is the nonce.
 * The attestation must be sha256(message), all the mock forwarder accepts. A longer or odd message
 * would make the landing, and so this tab's own measurement of it, cost more (WalletRefusal
 * NotCanonical; a message for another address keeps its plain error).
 */
export function rehearsalMessageFor(r, recipient, { amount6 } = {}) {
  if (amount6 === undefined || amount6 === null) throw new TypeError('amount6 (the rehearsal amount this tab asked for) is required');
  const messageHex = String(r?.messageHex ?? '').toLowerCase();
  const parsed = parseMessage(messageHex);
  if (parsed.recipient !== recipient) throw new Error('the rehearsal message is for another address');
  const odd = rehearsalLayoutDifference(messageHex, { recipient, amount6: BigInt(amount6) });
  if (odd) throw new WalletRefusal('NotCanonical', `the relayer's rehearsal message is not the rehearsal layout for this address and amount (${odd}); nothing will be signed for it`);
  const attestationHex = String(r?.attestationHex ?? '').toLowerCase();
  if (attestationHex !== hex(hash(Uint8Array.from(messageHex.match(/../g), (x) => parseInt(x, 16))))) {
    throw new WalletRefusal('NotCanonical', "the relayer's rehearsal attestation is not sha256(message), the only one the rehearsal forwarder accepts; nothing will be signed for it");
  }
  return { instance: 'rehearsal', messageHex, attestationHex, parsed };
}

/**
 * A pasted Circle message and attestation: it must land in this tab's address and be routed through
 * the pinned forwarder; an open destination caller is flagged (exposed), not refused. A contract
 * forward recipient is refused (ContractRecipient), naming the landing contracts.
 */
export function circleMessageFor({ messageHex, attestationHex, recipient, pinned }) {
  const msg = String(messageHex ?? '').trim().replace(/^0x/i, '');
  const att = String(attestationHex ?? '').trim().replace(/^0x/i, '');
  if (!msg || !att) throw new Error('paste both the message and the attestation');
  let parsed;
  try {
    parsed = parseMessage(msg);
  } catch (e) {
    // A contract (above all the landing contract) is never a deposit address.
    if (e instanceof MessageError && e.code === 'NotNeeded' && e.recipient) throw contractRecipientError(e.recipient, landingContracts(pinned));
    throw e;
  }
  if (parsed.recipient !== recipient) {
    throw new Error(`this message lands in ${short(parsed.recipient)}, but this tab holds the key for ${short(recipient)}`);
  }
  const routed = assertForwarderRoute(parsed, pinned.instances.circle.forwarderHex);
  if (msg.length / 2 !== FORWARDED_G_MESSAGE_LEN) {
    throw new MessageError('MessageLength', `a Circle message forwarded to a G account is ${FORWARDED_G_MESSAGE_LEN} bytes; this one is ${msg.length / 2}`);
  }
  return { instance: 'circle', messageHex: msg, attestationHex: att, parsed, exposed: routed.exposed };
}

// ---------------------------------------------------------------- the network-fee check

/**
 * The most this tab accepts as the network fee of a landing on `instance`, from what it reads itself:
 * the pinned relayer's last landings on the pinned contract, from the pinned network's public Horizon
 * (quote.mjs pageNetworkFeeCap: max(floor, 1.5 x the highest max_fee)). When Horizon cannot be read,
 * or shows no landing on that contract, the cap is the published floor x 2 and the note says so.
 * Never throws for a network failure. Returns { cap, basis, floor, highest, landings, note }.
 */
export async function networkFeeCheck({ pinned, instance, fetchImpl = globalThis.fetch }) {
  const floor = pinnedNetworkFloor(pinned);
  const inst = pinned.instances[instance];
  if (!inst) throw new WalletRefusal('AnotherContract', `no pinned instance '${instance}'`);
  const fallback = (why) => {
    const c = pageNetworkFeeCap({ floor });
    return { ...c, landings: 0, note: `${why}: network fee capped at ${PAGE_FALLBACK_FLOORS} x the published floor, ${fmt7(c.cap, 0)} XLM` };
  };
  let read;
  try {
    read = await readRecentLandings({ horizonUrl: horizonFor(pinned.network), relayer: instanceRelayer(pinned, instance), contracts: [inst.contract], networkPassphrase: pinned.networkPassphrase, fetchImpl });
  } catch (e) {
    return fallback(`the relayer's landings could not be read from Horizon in this tab (${e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timeout' : e.message})`);
  }
  const landings = read.byContract[inst.contract];
  if (!landings.length) return fallback(`no landing by the relayer on this contract in its last ${read.scanned} transactions on Horizon`);
  const c = pageNetworkFeeCap({ floor, highest: highestMaxFee(landings) });
  return {
    ...c,
    landings: landings.length,
    note: `checked in this tab against the relayer's last ${landings.length} landing${landings.length === 1 ? '' : 's'} on Horizon (highest declared ${fmt7(c.highest, 0)} XLM): at most ${fmt7(c.cap, 0)} XLM, the larger of ${Number(PAGE_CAP_PERCENT) / 100} x that and the published floor`,
  };
}

// ---------------------------------------------------------------- signing

const xlmText = (v) => `${fmt7(v, 0)} XLM`;
const reason = (e) => (e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : e?.message ?? String(e));
const capWords = (c) =>
  `this tab accepts up to ${xlmText(c.cap)}: ${c.basis === 'floor' ? 'the published floor' : `${Number(PAGE_MEASURE_PERCENT) / 100} x the measured resource fee plus the inclusion fee and 1 KB of disk-read padding`}`;

/**
 * The tab's own enforcing simulation of a signed landing on the pinned network's public RPC: the
 * transaction the pinned relayer will send (measure.mjs measuredLandingTx, built from the pinned
 * deployment and the tab's own expectation, never from the relayer's answer) and the cap that gives
 * (quote.mjs measuredNetworkFeeCap). Returns { cap, basis, measured, resourceFee, floor, source:
 * 'public-rpc', latestLedger }. Throws RpcUnreachable, RpcRefused or LandingWouldFail (measure.mjs).
 */
async function measureSigned({ m, expect, signedEntry, recipient, pinned, rpc }) {
  const tx = measuredLandingTx({ pinned, instance: m.instance, expect, recipient, messageHex: m.messageHex, attestationHex: m.attestationHex, signedEntry });
  const sim = await simulateSignedLanding({ tx, ...rpc });
  const c = measuredNetworkFeeCap({ measuredResourceFee: sim.resourceFee, floor: pinnedNetworkFloor(pinned) });
  return { ...c, source: 'public-rpc', latestLedger: sim.latestLedger };
}

/**
 * The pinned network's latest ledger as this tab reads it, for checking a signature window against the network itself
 * and never against the relayer's latestLedger: the public RPC's (`rpc`: { rpcUrl, fetchImpl, timeoutMs }), else public
 * Horizon's. Returns { latest, latestFrom ('public-rpc' | 'horizon'), rpcDown (why the RPC was not used, or null) };
 * throws WalletRefusal LedgerUnknown when neither can be read.
 */
export async function networkLedger({ pinned, fetchImpl = globalThis.fetch, rpc = { rpcUrl: rpcFor(pinned.network), fetchImpl } }) {
  let rpcDown;
  try {
    return { latest: await publicLatestLedger(rpc), latestFrom: 'public-rpc', rpcDown: null };
  } catch (e) {
    if (!(e instanceof RpcUnreachable)) throw e;
    rpcDown = e;
  }
  try {
    return { latest: await latestLedgerFromHorizon({ horizonUrl: horizonFor(pinned.network), fetchImpl }), latestFrom: 'horizon', rpcDown };
  } catch (e) {
    throw new WalletRefusal(
      'LedgerUnknown',
      `neither the public RPC (${reason(rpcDown)}) nor public Horizon (${reason(e)}) could be read in this tab, so the signature window cannot be checked against the network; nothing was signed`,
    );
  }
}

/**
 * The tab's signature for the relayer's prepare answer, released only after the tab has measured what
 * the signed landing costs.
 *
 * 1. The config is checked against the pinned deployment again (relayer included).
 * 2. The pinned network's public RPC gives the latest ledger the signature window is checked against
 *    (not the relayer's latestLedger); when that RPC cannot be reached, the pinned network's public
 *    Horizon does (its latest closed ledger); when neither can be read nothing is signed (LedgerUnknown).
 * 3. walletExpect builds the expectation from the message this tab parsed, the pinned relayer, contract
 *    and token and the published fee formula (never from the relayer's `expect`, config or quote), and
 *    the entry is signed under the pinned passphrase only.
 * 4. Before the signed entry leaves the tab for the relayer, the tab builds the same landing transaction
 *    (measure.mjs measuredLandingTx: source the pinned relayer, the pinned contract, the same arguments)
 *    and runs the enforcing simulation itself on the public RPC; the quoted network fee must be at most
 *    ceil(1.5 x that resource fee) + inclusion fee + the 1 KB disk-read padding cost, never less than
 *    the pinned network floor (quote.mjs measuredNetworkFeeCap). Sending the signed entry to the public RPC is safe: it can only
 *    be used inside a transaction the pinned relayer itself authorizes (see measure.mjs).
 *    A landing the network would refuse is refused here (LandingWouldFail), with its reason.
 * 5. Only when the public RPC cannot be reached (no answer: a network error or a timeout) does the cap
 *    fall back, and feeCheck.note says so: to this tab's own earlier measurement of the same landing
 *    (`earlierResourceFee`, the resource fee it measured in an earlier round: the same 1.5 x cap, source
 *    'earlier-measurement') when it has one, otherwise to networkFeeCheck (the relayer's landings on
 *    Horizon, source 'horizon-history'). An RPC that answers the simulation without a resource fee (an
 *    HTTP 5xx, as it does for an oversized transaction, or a JSON-RPC error) is a refusal
 *    (MeasurementRefused), never a fallback: the relayer must not be able to choose the weaker cap by
 *    serving something the RPC chokes on.
 *
 * `fetchImpl` reaches Horizon, `rpcFetch` the public RPC (`rpcUrl`, by default the pinned network's).
 * Returns { expect, signedEntryXdr, feeCheck } with feeCheck = { cap, basis ('measured', 'floor' or the
 * history basis), source ('public-rpc' | 'earlier-measurement' | 'horizon-history'), measured, quoted,
 * latestLedger, latestFrom ('public-rpc' | 'horizon'), note }.
 * Throws WalletRefusal (or AuthMismatchError) instead of releasing a signature.
 */
export async function signForLanding({ m, prep, config, kp, pinned, fetchImpl = globalThis.fetch, rpcFetch = fetchImpl, rpcUrl = rpcFor(pinned.network), rpcTimeoutMs, earlierResourceFee = null, limits }) {
  assertConfigPinned(config, pinned);
  const rpc = { rpcUrl, fetchImpl: rpcFetch, timeoutMs: rpcTimeoutMs };
  const read = await networkLedger({ pinned, fetchImpl, rpc });
  const { latest, latestFrom } = read;
  let { rpcDown } = read;
  const expect = walletExpect({
    parsed: m.parsed,
    prep,
    pinned,
    instance: m.instance,
    recipient: kp.publicKey(),
    relayer: instanceRelayer(pinned, m.instance),
    policy: config.feePolicy,
    limits,
    networkFeeCap: CAP_AFTER_SIGNING, // checked below, on this tab's own measurement of the signed landing
    latestLedger: latest,
  });
  const quoted = BigInt(prep.terms.breakdown.networkFeeStroops);
  const validUntil = Number(prep.validUntilLedger);
  const [signed] = await signRecipientEntries([prep.entryXdr], kp, validUntil, pinned.networkPassphrase, expect);

  let feeCheck = null;
  if (!rpcDown) {
    try {
      const c = await measureSigned({ m, expect, signedEntry: signed, recipient: kp.publicKey(), pinned, rpc });
      feeCheck = {
        ...c,
        quoted,
        latestFrom,
        note: `network cost measured in this tab via the public RPC: ${xlmText(c.measured)}; quoted: ${xlmText(quoted)} (${capWords(c)})`,
      };
    } catch (e) {
      if (e instanceof LandingWouldFail) {
        const d = decodeContractError(e.detail);
        const name = d ? d.name ?? d.circleName ?? d.sacName ?? `Contract#${d.contractCode}` : null;
        throw new WalletRefusal('LandingWouldFail', `${e.message}${name ? ` (${name})` : ''}; the signature was not released`, { contractCode: d?.contractCode });
      }
      if (e instanceof RpcRefused) {
        throw new WalletRefusal(
          'MeasurementRefused',
          `the public RPC answered the simulation of the signed landing without a resource fee (${e.message}); an answer is not an outage, so this tab does not fall back to the relayer's history: the signature was not released`,
          { status: e.status },
        );
      }
      if (!(e instanceof RpcUnreachable)) throw e;
      rpcDown = e;
    }
  }
  if (!feeCheck && earlierResourceFee !== null && earlierResourceFee !== undefined) {
    // this tab measured this landing in an earlier round: never more than 1.5 x that, whatever the history says
    const c = measuredNetworkFeeCap({ measuredResourceFee: earlierResourceFee, floor: pinnedNetworkFloor(pinned) });
    feeCheck = {
      ...c,
      source: 'earlier-measurement',
      quoted,
      latestLedger: latest,
      latestFrom,
      note: `the public RPC could not be reached in this tab (${reason(rpcDown)}), so the network cost was not measured again; quoted: ${xlmText(quoted)}. Fallback: this tab's earlier measurement of this landing, ${xlmText(c.measured)} (${capWords(c)})`,
    };
  }
  if (!feeCheck) {
    const h = await networkFeeCheck({ pinned, instance: m.instance, fetchImpl });
    feeCheck = {
      ...h,
      source: 'horizon-history',
      measured: null,
      quoted,
      latestLedger: latest,
      latestFrom,
      note: `the public RPC could not be reached in this tab (${reason(rpcDown)}), so the network cost was not measured; quoted: ${xlmText(quoted)}. Fallback: ${h.note}`,
    };
  }
  const within =
    feeCheck.source === 'public-rpc'
      ? `the most this tab accepts from its own measurement of the signed landing (${xlmText(feeCheck.measured)}); the signature was not released`
      : feeCheck.source === 'earlier-measurement'
        ? `the most this tab accepts from its earlier measurement of this landing (${xlmText(feeCheck.measured)}; the public RPC could not be reached to measure it again); the signature was not released`
        : "the most this tab accepts from the relayer's recent landings it read itself (the public RPC could not be reached); the signature was not released";
  assertNetworkFeeWithin(
    quoted,
    feeCheck.cap,
    within,
    // what landWithRequotes needs to ask for a lower quote: only a measurement in this tab gives one
    { source: feeCheck.source, measured: feeCheck.measured, resourceFee: feeCheck.source === 'public-rpc' ? feeCheck.resourceFee : null },
  );
  return { expect, signedEntryXdr: signed.toXDR('base64'), feeCheck };
}

/**
 * After a 409 Requote: the tab measures the entry it already released once more, on the public RPC, so the
 * re-quote is checked against what the landing costs now rather than when it was signed (the relayer
 * refused to send it: its nonce is unused, so it simulates as before, and it still only authorizes the
 * pinned relayer's landing; see measure.mjs). `signed` is signForLanding's answer for that entry.
 * Returns a feeCheck like signForLanding's with `remeasured: true`, or null when there is no fresh
 * measurement (the RPC unreachable or refusing, or the old entry would now fail, say its signature
 * expired): then the last measurement's cap stands. Never throws for those.
 */
export async function remeasureLanding({ m, signed, kp, pinned, rpcFetch = globalThis.fetch, rpcUrl = rpcFor(pinned.network), rpcTimeoutMs }) {
  let c;
  try {
    c = await measureSigned({ m, expect: signed.expect, signedEntry: signed.signedEntryXdr, recipient: kp.publicKey(), pinned, rpc: { rpcUrl, fetchImpl: rpcFetch, timeoutMs: rpcTimeoutMs } });
  } catch (e) {
    if (e instanceof RpcUnreachable || e instanceof RpcRefused || e instanceof LandingWouldFail) return null;
    throw e;
  }
  return { ...c, remeasured: true, note: `network cost measured again in this tab via the public RPC: ${xlmText(c.measured)} (${capWords(c)})` };
}

/**
 * The relayer's 409 Requote answer in words: the network fee and the fee before and now.
 * `was` comes from the answer the tab signed before (its own copy), not from the relayer's echo.
 */
export function requoteText(e, was, asset) {
  const now = e.terms.breakdown;
  const next = 'Nothing was signed or sent by the relayer; sign the new terms to land.';
  if (now.networkFeeCovered === true) return `${coveredText(e, was, asset)} ${next}`;
  return `Network costs rose: the network fee is now ${fmt7(now.networkFeeStroops, 0)} XLM (was ${fmt7(was.terms.breakdown.networkFeeStroops, 0)}), so the fee is now ${fmt7(e.terms.fee7)} ${asset} (was ${fmt7(was.terms.fee7)} ${asset}). ${next}`;
}

/** The same for a network fee the relayer pays: the visitor's fee is said beside it, not as its result. */
const coveredText = (e, was, asset) =>
  `Network costs rose: the network fee is now ${xlmText(e.terms.breakdown.networkFeeStroops)} (was ${xlmText(was.terms.breakdown.networkFeeStroops)}), which the relayer pays; ${feeWords(BigInt(e.terms.fee7), BigInt(was.terms.fee7), asset)}.`;

/**
 * The title the page gives a re-quote question or refusal: which way the network fee moved, as the
 * decision's text says it. A 409 Requote is the relayer saying the network asks more ("Network costs
 * rose"); a re-quote on this tab's own fresh measurement is lower than the relayer's node asked but may be
 * dearer than what was signed before ("Network costs changed"); a lower re-quote: "Re-quoted lower". Terms that
 * withdraw what the relayer had offered are not about the network: "New terms refused".
 */
export const REQUOTE_TITLES = Object.freeze({ up: 'Network costs rose', measured: 'Network costs changed', down: 'Re-quoted lower', downRefused: 'Lower quote refused', refused: 'New terms refused' });

/**
 * What the tab does with the relayer's 409 Requote answer `e`, before asking the visitor anything.
 * The tab already measured the cost of the entry it just released (`lastCheck`: remeasureLanding's fresh
 * measurement of it, or signForLanding's feeCheck), so it knows whether the new network fee is one it
 * would accept:
 *   { action: 'ask', text, quoted, cap }           the visitor is asked to sign the new terms
 *   { action: 'sign', text, quoted, was, cap }     the relayer pays the network fee, and for the visitor nothing is
 *                                                  worse than what was signed before: the same XLM advance for a fee
 *                                                  no higher. There is nothing to approve, so it is signed again
 *                                                  without asking; one line says so
 *   { action: 'refuse', code, text, quoted, cap }  nothing is asked: past maxRequotes (TooManyRequotes),
 *                                                  a malformed answer or one that no longer pays the network fee
 *                                                  the relayer had offered to pay (BadRequote), or a network fee
 *                                                  above this tab's own cap (NetworkFeeAboveCheck).
 * A yes still goes through signForLanding again: every check, and a fresh measurement of the new entry.
 */
export function requoteDecision({ e, was, requotes, lastCheck, asset, maxRequotes = MAX_REQUOTES }) {
  return { title: REQUOTE_TITLES.up, ...requoteDecisionText({ e, was, requotes, lastCheck, asset, maxRequotes }) };
}

function requoteDecisionText({ e, was, requotes, lastCheck, asset, maxRequotes }) {
  if (requotes >= maxRequotes) {
    return { action: 'refuse', code: 'TooManyRequotes', text: `Network costs kept rising: the relayer re-quoted ${requotes + 1} times, more than the ${maxRequotes} this tab accepts. Nothing was signed for the new terms; try again in a few minutes.` };
  }
  let quoted;
  let fee7;
  let advance;
  try {
    if (!e?.session || !e.entryXdr) throw new Error('no session');
    quoted = BigInt(e.terms.breakdown.networkFeeStroops);
    fee7 = BigInt(e.terms.fee7);
    advance = BigInt(e.terms.xlmAdvance);
  } catch {
    return { action: 'refuse', code: 'BadRequote', text: 'The relayer re-quoted without new terms to sign. Nothing was signed for them.' };
  }
  const covered = e.terms.breakdown.networkFeeCovered === true;
  if (!covered && was.terms.breakdown.networkFeeCovered === true) {
    return { action: 'refuse', code: 'BadRequote', title: REQUOTE_TITLES.refused, text: 'The relayer re-quoted without paying the network fee, which it had offered to pay. Nothing was signed for the new terms.' };
  }
  const cap = BigInt(lastCheck.cap);
  if (quoted > cap) {
    return {
      action: 'refuse',
      code: 'NetworkFeeAboveCheck',
      quoted,
      cap,
      text: `Network costs rose: the relayer re-quoted the network fee at ${xlmText(quoted)} (was ${xlmText(was.terms.breakdown.networkFeeStroops)}), but ${capBasisWords(lastCheck, ' and accepts up to ')}. Not asking you to sign: nothing was signed for the new terms.`,
    };
  }
  if (covered && fee7 <= BigInt(was.terms.fee7) && advance === BigInt(was.terms.xlmAdvance)) {
    return { action: 'sign', quoted, was: BigInt(was.terms.breakdown.networkFeeStroops), cap, text: coveredText(e, was, asset) };
  }
  const within = capBasisWords(lastCheck, ', so it accepts up to ');
  return { action: 'ask', quoted, cap, text: `${requoteText(e, was, asset)} ${within[0].toUpperCase()}${within.slice(1)}.` };
}

/** The fee of new terms beside the one signed before, in words: the same fee is not called a new one. */
const feeWords = (fee7, wasFee7, asset) => (fee7 === wasFee7 ? `the fee stays ${fmt7(fee7)} ${asset}` : `new fee ${fmt7(fee7)} ${asset}, was ${fmt7(wasFee7)} ${asset}`);

/**
 * Where the cap a re-quote is checked against came from, in words, ending in the cap (`join` leads into it):
 * this tab's fresh measurement of the released entry, its measurement from signing (no re-measure was tried,
 * or the re-measure gave none: `notRemeasured`), or a fallback because the public RPC could not be reached
 * (its earlier measurement of this landing, or the relayer's public landings).
 */
function capBasisWords(c, join) {
  const cap = xlmText(c.cap);
  if (c.source === 'public-rpc') {
    if (c.notRemeasured) return `this tab could not measure the landing again and falls back to its measurement from signing, ${xlmText(c.measured)}${join}${cap}`;
    return `this tab ${c.remeasured ? 'measured the landing again at' : 'measured the landing at'} ${xlmText(c.measured)}${join}${cap}`;
  }
  if (c.source === 'earlier-measurement') return `this tab could not reach the public RPC and falls back to its earlier measurement of this landing, ${xlmText(c.measured)}${join}${cap}`;
  return `this tab could not reach the public RPC and falls back to the relayer's public landings${join}${cap}`;
}

/**
 * A 409 Requote above the cap of this tab's fresh measurement of the released entry (requoteDecision refused
 * it: the relayer's node asked more than this tab now measures), re-quoted lower on that measurement (POST
 * /api/land/requote on the 409's session, the lower re-quote of this landing). What the tab does with the
 * relayer's answer `fresh` (`e`: the 409 answer; `was`: the terms the visitor signed before, its own copy;
 * `lastCheck`: the fresh measurement):
 *   { action: 'refuse', code, text }      BadRequote (no terms to sign), NotLower (not below the 409's
 *                                         network fee, or a higher fee), or NetworkFeeAboveCheck (still above
 *                                         the cap of the fresh measurement)
 *   { action: 'sign', text, quoted, cap } a fee no higher than the one signed before: signed again without
 *                                         asking (like a lower re-quote), one line says why
 *   { action: 'ask', text, quoted, cap }  a higher fee than the one signed before: asked like any upward
 *                                         re-quote; only a yes signs
 * Either way the new terms go through signForLanding again: every check and a fresh measurement.
 */
export function requoteOnMeasurement({ e, fresh, was, lastCheck, asset }) {
  return { ...requoteOnMeasurementText({ e, fresh, was, lastCheck, asset }), title: REQUOTE_TITLES.measured };
}

function requoteOnMeasurementText({ e, fresh, was, lastCheck, asset }) {
  const l = lowerDecision({ fresh, was: e, asset });
  if (l.action !== 'sign') return { action: 'refuse', code: l.code, text: l.text };
  const quoted = l.quoted;
  const cap = BigInt(lastCheck.cap);
  const relayerAsked = `The relayer re-quoted the network fee at ${xlmText(BigInt(e.terms.breakdown.networkFeeStroops))} on what its node asked, but ${capBasisWords(lastCheck, ' and accepts up to ')}`;
  if (quoted > cap) {
    return { action: 'refuse', code: 'NetworkFeeAboveCheck', quoted, cap, text: `${relayerAsked}; re-quoted on that measurement, the network fee is ${xlmText(quoted)}, still above. Not asking you to sign: nothing was signed for the new terms.` };
  }
  const fee7 = BigInt(fresh.terms.fee7);
  const wasFee7 = BigInt(was.terms.fee7);
  const wasQuoted = BigInt(was.terms.breakdown.networkFeeStroops);
  const on = `${relayerAsked}; re-quoted on that measurement, the network fee is ${xlmText(quoted)} (was ${xlmText(wasQuoted)})`;
  if (fee7 <= wasFee7) return { action: 'sign', quoted, was: wasQuoted, cap, text: `${on}; ${feeWords(fee7, wasFee7, asset)}.` };
  return { action: 'ask', quoted, was: wasQuoted, cap, text: `${on}, so the fee is now ${fmt7(fee7)} ${asset} (was ${fmt7(wasFee7)} ${asset}). Nothing was signed or sent by the relayer; sign the new terms to land.` };
}

/**
 * Whether a refusal while signing can be answered by asking the relayer for a lower quote: the quoted
 * network fee was above the cap of this tab's own measurement of the signed landing (signForLanding's
 * NetworkFeeAboveCheck with source 'public-rpc' and the measured resource fee), and this landing has not
 * been re-quoted downward `maxDown` times yet. A cap from the relayer's history (the RPC unreachable)
 * gives no measurement to re-quote on: that refusal stands.
 */
export function lowerWanted({ e, down, maxDown = MAX_DOWN_REQUOTES }) {
  return (
    e instanceof WalletRefusal &&
    e.code === 'NetworkFeeAboveCheck' &&
    e.source === 'public-rpc' &&
    !e.requote &&
    typeof e.resourceFee === 'bigint' &&
    e.resourceFee > 0n &&
    down < maxDown
  );
}

/**
 * The relayer's answer to a downward re-quote, checked before anything is signed for it, and the one line
 * that says what happened. `was` is the answer this tab measured above its cap (its own copy).
 *   { action: 'sign', text, quoted, was }   new terms with a lower network fee and a fee no higher
 *   { action: 'refuse', code, text }        BadRequote (no terms to sign) or NotLower
 * The new terms then go through signForLanding again: every check and a fresh measurement.
 */
export function lowerDecision({ fresh, was, asset }) {
  const d = lowerDecisionText({ fresh, was, asset });
  return { ...d, title: d.action === 'sign' ? REQUOTE_TITLES.down : REQUOTE_TITLES.downRefused };
}

function lowerDecisionText({ fresh, was, asset }) {
  let quoted;
  let fee7;
  try {
    if (!fresh?.session || !fresh.entryXdr) throw new Error('no session');
    quoted = BigInt(fresh.terms.breakdown.networkFeeStroops);
    fee7 = BigInt(fresh.terms.fee7);
  } catch {
    return { action: 'refuse', code: 'BadRequote', text: 'The relayer answered the request for a lower quote without new terms to sign. Nothing was signed for them.' };
  }
  const wasQuoted = BigInt(was.terms.breakdown.networkFeeStroops);
  const wasFee7 = BigInt(was.terms.fee7);
  if (quoted >= wasQuoted || fee7 > wasFee7) {
    return {
      action: 'refuse',
      code: 'NotLower',
      text: `Asked for a lower quote, the relayer answered a network fee of ${xlmText(quoted)} (was ${xlmText(wasQuoted)}) and a fee of ${fmt7(fee7)} ${asset} (was ${fmt7(wasFee7)} ${asset}). Nothing was signed for them.`,
    };
  }
  return { action: 'sign', quoted, was: wasQuoted, text: `The network costs less right now; ${feeWords(fee7, wasFee7, asset)}.` };
}

/**
 * The two answers the page offers on a re-quote, in the order it shows them. Only the first signs.
 */
export const REQUOTE_CHOICES = Object.freeze([
  Object.freeze({ label: 'Sign the new terms', answer: true, primary: true }),
  Object.freeze({ label: 'Stop', answer: false, primary: false }),
]);

/**
 * The re-quote question as the page asks it (landWithRequotes' `ask`). `mount(choices)` draws one control
 * per choice and calls `choice.press()` when it is used; the promise resolves with that choice's answer:
 * true only for "Sign the new terms", false for "Stop". The first press decides; later presses change
 * nothing. apps/web/app.js only draws the buttons: which answer a button gives is decided here.
 */
export function requoteQuestion(mount) {
  return new Promise((resolve) => {
    let decided = false;
    mount(
      REQUOTE_CHOICES.map((c) => ({
        label: c.label,
        primary: c.primary,
        press: () => {
          if (decided) return;
          decided = true;
          resolve(c.answer === true);
        },
      })),
    );
  });
}

/**
 * The page's landing loop without the DOM (landFlow passes the callbacks):
 *   sign(prep, round)            -> signForLanding's answer, or throws (nothing released)
 *   submit(prep, signed, round)  -> the relayer's landing, or throws its error (code 'Requote' with a fresh answer)
 *   measure(prep, signed, round) -> on a Requote, a fresh measurement of the entry just released
 *                                   (remeasureLanding), or null; the re-quote is checked against it, else
 *                                   against `signed.feeCheck`
 *   ask(decision, e)             -> true to sign the new terms; anything else stops
 *   requoteDown(prep, measuredResourceFee, round) -> the relayer's fresh, lower prepare answer (POST
 *                                   /api/land/requote), or throws
 *   lowered(decision, fresh)     -> runs before signing the new terms, can require approval or throw
 * Quoted too high: when signing refuses because the quote is above the cap of this tab's own measurement
 * (lowerWanted), the signature was never released: it is dropped, the relayer is asked to re-quote on that
 * measurement, and the new terms (checked by lowerDecision: a lower network fee, a fee no higher) are
 * signed and measured again after lowered(), at most maxDown times per landing.
 * Quoted too low: on a Requote, the tab measures the released entry again (measure), then requoteDecision
 * decides: past maxRequotes or above the cap of that measurement it throws WalletRefusal without asking;
 * otherwise it asks, and signs again only after a yes. Where the relayer pays the network fee and nothing else is
 * worse for the visitor, there is nothing to approve: those terms go through `lowered` instead. A re-measure that
 * gives nothing leaves the cap of the signing measurement (and the question says so).
 * Measured lower than the relayer's node: when the re-quote is above the cap of the fresh measurement and
 * this landing has not been re-quoted lower yet, the relayer is asked to re-quote the 409's terms on that
 * measurement instead of the tab refusing (requoteOnMeasurement): terms costing no more than those signed
 * before go through `lowered`, dearer ones are asked about like any
 * upward re-quote. Either way that counts as one upward and one downward re-quote, with one new signature.
 * Returns { landed, requotes, down, rounds } or { stopped: true, text, requotes, down, rounds }
 * (`requotes`: upward re-quotes; `down`: downward ones; `rounds`: one per signature made, with `remeasured`
 * and, for a re-quote taken lower on the fresh measurement, `lowered`).
 */
export async function landWithRequotes({ prep, sign, submit, ask, measure = null, requoteDown = null, lowered = async () => {}, asset, maxRequotes = MAX_REQUOTES, maxDown = MAX_DOWN_REQUOTES }) {
  const rounds = [];
  let requotes = 0;
  let down = 0;
  for (;;) {
    const round = rounds.length; // signatures made so far
    let signed;
    try {
      signed = await sign(prep, round);
    } catch (e) {
      if (!requoteDown || !lowerWanted({ e, down, maxDown })) throw e;
      let fresh;
      try {
        fresh = await requoteDown(prep, e.resourceFee, round);
      } catch (x) {
        throw new WalletRefusal(e.code, `${e.message}; asked for a lower quote, the relayer did not give one (${x?.message ?? x})`, { quoted: e.quoted, cap: e.cap, source: e.source, measured: e.measured, resourceFee: e.resourceFee });
      }
      const d = lowerDecision({ fresh, was: prep, asset });
      if (d.action !== 'sign') throw new WalletRefusal(d.code, d.text, { requote: true, title: d.title });
      rounds.push({ prep, refusal: e, lowered: d });
      down++;
      await lowered(d, fresh);
      prep = fresh; // checked again from the start by sign(): every check and a fresh measurement
      continue;
    }
    const here = { prep, feeCheck: signed.feeCheck };
    rounds.push(here);
    try {
      const landed = await submit(prep, signed, round);
      return { landed, requotes, down, rounds };
    } catch (e) {
      if (e?.code !== 'Requote') throw e;
      // the cap is what the released entry costs now: measured again in the tab (the signing measurement if none)
      let lastCheck = signed.feeCheck;
      if (measure && requotes < maxRequotes) {
        const again = await measure(prep, signed, round);
        lastCheck = again ? (here.remeasured = again) : { ...signed.feeCheck, notRemeasured: true };
      }
      let d = requoteDecision({ e, was: prep, requotes, lastCheck, asset, maxRequotes });
      let next = e; // the 409 answer carries the fresh prepare answer, checked like the first one
      if (d.code === 'NetworkFeeAboveCheck' && requoteDown && down < maxDown && lastCheck.remeasured && lastCheck.source === 'public-rpc' && typeof lastCheck.resourceFee === 'bigint' && lastCheck.resourceFee > 0n) {
        // the relayer's node asked more than this tab measures now: re-quoted on the fresh measurement instead
        let fresh;
        try {
          fresh = await requoteDown(e, lastCheck.resourceFee, round);
        } catch (x) {
          throw new WalletRefusal(d.code, `${d.text} Asked for a quote on that measurement, the relayer did not give one (${x?.message ?? x}).`, { quoted: d.quoted, cap: d.cap, requote: true, title: d.title });
        }
        d = requoteOnMeasurement({ e, fresh, was: prep, lastCheck, asset });
        if (d.action === 'refuse') throw new WalletRefusal(d.code, d.text, { quoted: d.quoted, cap: d.cap, requote: true, title: d.title });
        down++;
        here.lowered = d;
        next = fresh;
        if (d.action === 'sign') {
          requotes++;
          await lowered(d, fresh);
          prep = fresh; // checked again from the start by sign(): every check and a fresh measurement
          continue;
        }
      }
      if (d.action === 'sign') {
        // the network asks more and the relayer pays it: there is no higher fee to say yes to
        requotes++;
        await lowered(d, next);
        prep = next; // checked again from the start by sign(): every check and a fresh measurement
        continue;
      }
      if (d.action !== 'ask') throw new WalletRefusal(d.code, d.text, { quoted: d.quoted, cap: d.cap, requote: true, title: d.title });
      if ((await ask(d, next)) !== true) return { stopped: true, text: d.text, title: d.title, requotes, down, rounds };
      requotes++;
      prep = next;
    }
  }
}

// ---------------------------------------------------------------- the whole landing flow

/** The relayer endpoints the page lands through (apps/relayer/server.mjs). */
export const LAND_PATHS = Object.freeze({ prepare: '/api/land/prepare', submit: '/api/land/submit', requote: '/api/land/requote' });

/**
 * The relayer's JSON API as the page calls it: `api(path)` GETs, `api(path, body)` POSTs JSON. An answer
 * that is not 2xx throws an Error with the answer's own fields (code, a 409 Requote's fresh prepare
 * answer, an ArrivalTooSmall's terms, ...) and `status`; no answer at all throws code 'Offline'.
 * `base` is '' in the page (same origin) and the relayer's URL elsewhere.
 */
export function relayerApi({ fetchImpl = globalThis.fetch, base = '' } = {}) {
  return async function api(path, body) {
    const init = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, init);
    } catch (e) {
      throw Object.assign(new Error(`cannot reach the relayer (${e.message})`), { code: 'Offline' });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), data, { status: res.status });
    return data;
  };
}

/**
 * The page's whole landing of message `m` (rehearsalMessageFor / circleMessageFor), without the DOM:
 *   1. the relayer's config again (trustConfig): one naming another relayer or other contracts, or one
 *      too old for these checks (no price, floor or lower re-quote), is refused before anything is asked;
 *   2. prepare (POST /api/land/prepare), then check the receipt and the wallet's limits (walletLimits). The
 *      limits hold for every quote, the first one included, which comes before this tab has measured the
 *      landing: a first quote over a limit is refused even when a measurement would have brought it under.
 *      When given, reviewFirst must approve the first terms, and a downward revision that is not at least as
 *      good for the recipient (a lower one with nothing else changed goes on without asking again). Upward
 *      revisions still need confirm; only one the relayer pays for, with nothing worse for the recipient
 *      (requoteDecision), is treated like a lower one. Every round uses the same limits and independent checks.
 *   3. landWithRequotes: for each round the price check (priceCheck, checkMarketPrice) and signing with the
 *      tab's own measurement (sign, signForLanding); a quote above that measurement is dropped and re-quoted
 *      lower (POST /api/land/requote, at most maxDown); submit (POST /api/land/submit); on a 409 Requote the
 *      released entry is measured again (measure, remeasureLanding) and the visitor is asked (confirm) only
 *      for terms within that measurement's cap, at most maxRequotes times; a re-quote above a fresh
 *      measurement's cap is re-quoted lower on it instead, while the landing has not been re-quoted lower.
 * `kp` is the recipient's signer: a Keypair, or a connected wallet (wallet-signer.mjs walletSigner).
 * The open-destination-caller warning (ui.exposed) comes from the message bytes (openDestinationCaller) or
 * the relayer's flag, either, before the quote is checked; any refusal of such a message, prepare's own
 * included, carries `exposed: true`. Each round's signing gets the latest resource fee this tab measured for this
 * landing (`earlierResourceFee`), the cap signForLanding falls back to when the public RPC cannot be reached.
 * Injected: `api` (relayerApi), `confirm(decision, e)` (true signs re-quoted terms; the page draws
 * requoteQuestion's buttons), `ui` callbacks for what the page shows, each optional and awaited:
 *   quoting(), busy(error, waitSec), quoted(prep), exposed(prep), signing(prep, round),
 *   signed(prep, signed, price, round), submitting(prep, round), lowered(decision, fresh).
 * A 503 Busy answer to prepare (the relayer's send queue could not send a landing signed now before its
 * signature expires; nothing was signed) is asked again once, after the relayer's Retry-After when that is
 * at most busyRetryMaxSec (ui.busy says so first); a second one is the error.
 * `fetchImpl` reads public Horizon (the fallback cap and ledger) and the mainnet order book; `rpcFetch` the
 * pinned public RPC. `sign`, `measure` and `priceCheck` default to the page's own and are injectable for tests.
 * Returns landWithRequotes' answer ({ landed (the relayer's answer), requotes, down, rounds } or
 * { stopped: true, ... }); throws WalletRefusal (nothing released for it) or the relayer's error (ArrivalTooSmall
 * with its terms, RateLimited, a refused submission, ...). Every error after prepare carries `released`: how many
 * signed entries earlier rounds sent to the relayer (refusalNote words it).
 */
/** landFlow asks for a landing again once after a 503 Busy at prepare when the relayer says to wait at most this long. */
export const BUSY_RETRY_MAX_SEC = 30;

// Build the review from the local message, never from the relayer's reported
// net value. Before showing a price, reconcile the values shown in the receipt.
// walletExpect independently recalculates the published price before signing.
// networkFeeCovered (the relayer pays the network fee itself): the network fee is checked as always and stays in
// the review, but it must not be part of the total.
export function reviewReceipt(m, prep, instance, limits, policy) {
  const t = prep?.terms;
  const b = t?.breakdown;
  const mismatch = () => { throw new WalletRefusal('ReceiptMismatch', 'The quote does not match the receipt.'); };
  const units = (x) => {
    if ((typeof x !== 'bigint' && typeof x !== 'string') || !/^(0|[1-9]\d{0,18})$/.test(String(x))) mismatch();
    return BigInt(x);
  };
  const covered = feeCovered(b);
  if (!b || t.asset !== instance.asset || prep.recipient !== m.parsed.recipient ||
      prep.contract !== instance.contract || (prep.bind !== undefined && prep.bind !== m.parsed.nonce) ||
      !Number.isSafeInteger(prep.validUntilLedger) || prep.validUntilLedger < 1 ||
      units(t.arrival7) !== m.parsed.arrival7 || units(t.xlmAdvance) !== units(b.xlmAdvance7) ||
      units(b.advanceValue7) + (covered ? 0n : units(b.networkFee7)) + units(b.margin7) !== units(t.fee7)) mismatch();
  const net = requireNetReceipt(m.parsed.arrival7, units(t.fee7), limits);
  if (units(t.net7) !== net.net7 || (b.keep7 !== undefined && units(b.keep7) !== net.net7)) mismatch();
  // A correct total can conceal the wrong breakdown. Price all components
  // with the policy again, including the direction in which each is rounded.
  const network = units(b.networkFeeStroops);
  const advance = units(t.xlmAdvance);
  if (advance > quoteAdvance(null) || network === 0n || typeof b.price?.xlmUsd !== 'string' ||
      b.price.xlmUsd.length > 24) mismatch();
  const bps = units(policy?.bps);
  const min = units(policy?.min7);
  if (units(b.marginBps) !== bps || units(b.minFee7) !== min) mismatch();
  let q;
  try {
    q = quoteFee({ arrival7: net.arrival7, xlmAdvance7: advance, xlmUsd: b.price.xlmUsd,
      networkFeeStroops: network, marginBps: bps, minFee7: min, networkFeeCovered: covered });
  } catch { mismatch(); }
  if (Object.entries(q.breakdown).some(([k, v]) => units(b[k]) !== v)) mismatch();
  return Object.freeze({ ...net, asset: instance.asset, recipient: m.parsed.recipient,
    nonce: m.parsed.nonce, xlmAdvance7: advance, relayer: instance.relayer, contract: instance.contract,
    validUntilLedger: prep.validUntilLedger, networkFeeStroops: network, networkFeeCovered: covered,
    xlmUsd: b.price.xlmUsd, ...q.breakdown });
}

export async function landFlow({
  m,
  config,
  kp,
  pinned,
  api,
  confirm,
  reviewFirst,
  limits = {},
  ui = {},
  fetchImpl = globalThis.fetch,
  rpcFetch = fetchImpl,
  rpcUrl = rpcFor(pinned.network),
  rpcTimeoutMs,
  sign = signForLanding,
  measure = remeasureLanding,
  priceCheck = checkMarketPrice,
  maxRequotes = MAX_REQUOTES,
  maxDown = MAX_DOWN_REQUOTES,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  busyRetryMaxSec = BUSY_RETRY_MAX_SEC,
}) {
  if (typeof api !== 'function') throw new TypeError('api (the relayer API, relayerApi) is required');
  if (typeof confirm !== 'function') throw new TypeError('confirm (asks the visitor to sign re-quoted terms) is required');
  const trust = trustConfig(config, pinned);
  if (trust.untrusted) throw new WalletRefusal('ConfigMismatch', `not signing anything: ${trust.note}`);
  if (trust.stale) {
    throw new WalletRefusal('StaleRelayer', "this relayer process predates the page's network-fee checks (its config has no price, network-fee floor or lower re-quote): restart it to land; nothing was signed");
  }
  const inst = pinned.instances[m.instance];
  if (!inst) throw new WalletRefusal('AnotherContract', `no pinned instance '${m.instance}'`);
  const asset = assetCode(inst.asset);
  // No form edits or server responses may relax these limits in a later round.
  const budget = walletLimits(limits);
  const identity = { ...inst, relayer: instanceRelayer(pinned, m.instance) };
  const policy = { ...config.feePolicy };
  const review = (p) => reviewReceipt(m, p, identity, budget, policy);
  let approved;
  const requireSame = (p) => {
    const now = review(p);
    if (Object.keys(now).some((key) => now[key] !== approved[key])) {
      throw new WalletRefusal('ReceiptMismatch', 'The reviewed terms changed.');
    }
  };
  const on = async (name, ...args) => {
    if (typeof ui[name] === 'function') await ui[name](...args);
  };
  const rpc = { rpcFetch, rpcUrl, rpcTimeoutMs };
  // the latest resource fee this tab measured for this landing on the public RPC (any round): the cap when
  // the RPC cannot be reached later, instead of the relayer's history
  let own = null;
  const measuredHere = (c) => {
    if (c?.source === 'public-rpc' && typeof c.resourceFee === 'bigint') own = c.resourceFee;
  };
  let released = 0; // signed entries sent to the relayer
  // The warning comes from the message bytes this tab holds. The relayer's flag can only add it.
  let exposed = openDestinationCaller(m);
  await on('quoting');
  let prep;
  for (let attempt = 0; ; attempt++) {
    try {
      prep = await api(LAND_PATHS.prepare, { instance: m.instance, messageHex: m.messageHex, attestationHex: m.attestationHex });
      break;
    } catch (e) {
      // 503 Busy at prepare: the relayer's queue would not send a landing signed now in time; nothing was
      // signed. Asked again once, after the wait it gives, when that is short.
      const wait = Number(e?.retryAfterSec);
      if (e?.code === 'ArrivalTooSmall') e.released = 0; // this was prepare, even if the response says otherwise
      if (exposed && e && typeof e === 'object') e.exposed = true;
      if (attempt > 0 || e?.status !== 503 || e?.code !== 'Busy' || !(wait > 0 && wait <= busyRetryMaxSec)) throw e;
      await on('busy', e, wait);
      await sleep(wait * 1000);
    }
  }
  // The warning is given before the quote is judged: whoever refuses this quote must still know that the message
  // should not wait for another.
  exposed ||= !!prep.exposed;
  try {
    if (exposed) await on('exposed', prep);
    approved = review(prep);
    await on('quoted', prep);
    if (reviewFirst !== undefined && (await reviewFirst(approved, exposed)) !== true) {
      throw new WalletRefusal('ReviewCancelled', 'Review stopped before signing.');
    }
    return await landWithRequotes({
      prep,
      asset,
      maxRequotes,
      maxDown,
      sign: async (p, round) => {
        requireSame(p);
        await on('signing', p, round);
        const price = await priceCheck({ xlmUsd: p.terms.breakdown.price.xlmUsd, fetchImpl });
        requireSame(p);
        let signed;
        try {
          signed = await sign({ m, prep: p, config, kp, pinned, fetchImpl, ...rpc, earlierResourceFee: own, limits: budget });
        } catch (e) {
          measuredHere(e); // a refusal on a measurement in this tab carries what it measured
          throw e;
        }
        measuredHere(signed.feeCheck);
        await on('signed', p, signed, price, round);
        return signed;
      },
      submit: async (p, signed, round) => {
        await on('submitting', p, round);
        released++;
        try {
          return await api(LAND_PATHS.submit, { session: p.session, signedEntryXdr: signed.signedEntryXdr });
        } catch (e) {
          // the relayer's answer to an entry this tab released (refusalNote words what was left behind)
          if (e && typeof e === 'object' && e.code !== 'Requote') e.afterRelease = true;
          throw e;
        }
      },
      measure: async (p, signed) => {
        const again = await measure({ m, signed, kp, pinned, ...rpc });
        measuredHere(again);
        return again;
      },
      ask: (d, e) => {
        approved = review(e);
        return confirm(d, e, approved);
      },
      // quoted above what this tab measured (when signing, or on a 409 when it measured the released entry
      // again): the relayer re-quotes on the measurement and the new terms are signed and measured again
      requoteDown: (p, measuredResourceFee) => api(LAND_PATHS.requote, { session: p.session, measuredResourceFee: String(measuredResourceFee) }),
      lowered: async (d, fresh) => {
        const before = approved;
        approved = review(fresh);
        await on('lowered', d, fresh);
        // the same landing for less was approved already: asking again could only lose it
        const better = approved.fee7 <= before.fee7 && approved.xlmAdvance7 <= before.xlmAdvance7 &&
          ['asset', 'recipient', 'nonce', 'relayer', 'contract', 'arrival7'].every((k) => approved[k] === before[k]);
        if (!better && reviewFirst !== undefined && (await reviewFirst(approved, exposed, 'lower')) !== true) {
          throw new WalletRefusal('ReviewCancelled', 'Revised receipt declined.');
        }
      },
    });
  } catch (e) {
    if (e && typeof e === 'object') {
      e.released = released; // whatever stopped it (a wallet's own error included), and after a rejected re-quote too
      if (exposed) e.exposed = true;
    }
    throw e;
  }
}

/**
 * Whether message `m` (circleMessageFor) has an open destination caller (zero), read from its bytes in this
 * tab: then anyone can submit it to Circle's transmitter and the page warns (EXPOSED_WARNING), whatever the
 * relayer's `exposed` flag says. Rehearsal messages go to the mock forwarder: never.
 */
export function openDestinationCaller(m) {
  return m.instance === 'circle' && parseMessage(m.messageHex).destinationCaller === ZERO32_HEX;
}

/**
 * What a refusal (from landFlow) left behind, as a sentence the page adds to its message.
 * In the tab (WalletRefusal): nothing at all when no signed entry was sent to the relayer (`released`, set
 * by landFlow); else that nothing was released for these terms, while the earlier entries went to the
 * relayer, which answered each with a re-quote. A refusal of a re-quote (`requote`) already says so in its
 * own text: ''.
 * By the relayer, for an entry this tab had released (`afterRelease`): when the relayer says it sent nothing
 * (`sent: false`), or answers 429 (its limits) or 503 (busy, or network costs kept rising), that the signed
 * entry was released but no transaction was sent. Any other answer after release (a failed or unconfirmed
 * transaction) carries its own details: ''.
 */
export function refusalNote(e) {
  if (!(e instanceof WalletRefusal)) {
    if (e?.afterRelease && (e.sent === false || e.status === 429 || e.status === 503)) {
      return ' The signed entry was released to the relayer, but nothing was sent: no transaction, so nothing moved and no fee was paid.';
    }
    return '';
  }
  if (e.requote) return '';
  const n = Number(e.released ?? 0);
  if (n <= 0) return ' Nothing was signed or released.';
  return ` Nothing was released for these terms; the ${n === 1 ? 'signed entry' : `${n} signed entries`} released before went to the relayer, which answered with a re-quote instead of landing ${n === 1 ? 'it' : 'them'}.`;
}

// ---------------------------------------------------------------- the price, checked in the tab

/**
 * The relayer's XLM price is part of the fee, so the tab reads the mainnet order book itself and will
 * not sign when the relayer's price is more than 5% above it (PriceAboveMarket). A price below the
 * market only costs the relayer. When the book cannot be read the landing goes ahead and the note says
 * the price was not checked. Returns { checked, market7, note }.
 */
export async function checkMarketPrice({ xlmUsd, fetchImpl = globalThis.fetch, timeoutMs = 20_000 }) {
  const relayer7 = parsePrice7(xlmUsd);
  let market7;
  try {
    const res = await fetchImpl(`${HORIZON_MAINNET}${ORDER_BOOK_PATH}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`Horizon ${res.status}`);
    market7 = midpointPrice7(await res.json());
  } catch (e) {
    return { checked: false, market7: null, note: `XLM price not checked independently (${reason(e)}).` };
  }
  if (priceAboveMarket(relayer7, market7)) {
    throw new WalletRefusal('PriceAboveMarket', `the relayer's XLM price ${fmt7(relayer7)} is more than 5% above the mainnet order book (${fmt7(market7)}), so this tab will not sign`, { quoted7: relayer7, market7 });
  }
  return { checked: true, market7, note: `XLM price checked in this tab against the mainnet order book (${fmt7(market7)}).` };
}

// ---------------------------------------------------------------- the quote, in words

/** Where the XLM price came from, in a few words. */
export function priceSourceText(p) {
  if (p.source === 'horizon-mainnet') {
    const at = p.fetchedAt ? ` at ${new Date(p.fetchedAt).toISOString().slice(11, 19)} UTC` : '';
    return `Stellar mainnet order book, midpoint of XLM/USDC (Circle), read${at}`;
  }
  if (p.source === 'env') return 'set by the relayer operator';
  return 'fixed fallback price, not a market price (the mainnet order book could not be read)';
}

/** Where the recent cost came from, in words. */
const recentWords = (parts) => `the median fee the relayer's recent landings declared (${fmt7(parts.recentCost, 0)} XLM)`;

/** What the network asked for this signed landing at submit, in all (parts.asked + inclusion fee + padding), in words. */
function askedWords(parts) {
  let total;
  try {
    total = BigInt(parts.asked) + BigInt(parts.inclusionFee) + BigInt(parts.diskReadPadFee);
  } catch {
    total = BigInt(parts.asked);
  }
  return `what the network asked for this signed landing when the relayer checked it (${fmt7(total, 0)} XLM)`;
}

/** Why the network fee is what it is, in words (parts.basis). */
export function networkFeeBasisText(parts, floor) {
  switch (parts?.basis) {
    case 'recent':
      return `1.25 x ${recentWords(parts)}`;
    case 'recording':
      return `an eighth of this landing's own simulated cost before signing (${fmt7(parts.simulationEstimate, 0)} XLM), which follows the network's rent faster than the relayer's recent landings do`;
    case 'limit':
      return 'the most a Stellar transaction can declare';
    case 'ceiling':
      return `the most a wallet checking the relayer's public landings accepts (${fmt7(parts.ceiling, 0)} XLM), which still covers ${parts.asked !== undefined && parts.asked !== null ? askedWords(parts) : recentWords(parts)}`;
    case 'simulation':
      return "this landing's simulated cost (resource fee x 1.2 + inclusion fee + disk-read padding), below 1.25 x the recent cost";
    case 'hint':
      return `1.25 x the resource fee this tab measured for the signed landing (${fmt7(parts.hint, 0)} XLM), plus the inclusion fee and disk-read padding`;
    case 'asked':
      return `1.25 x the resource fee the network asked for this signed landing when the relayer checked it (${fmt7(parts.asked, 0)} XLM), plus the inclusion fee and disk-read padding`;
    default:
      return `the published floor of ${fmt7(floor, 0)} XLM`;
  }
}

/**
 * The smallest arrival (7 decimals) that leaves the recipient something at the terms' own prices (the XLM
 * advance, the quoted network fee unless the relayer pays it, the XLM price and the margin), computed in the tab; null when the
 * terms do not carry what it needs.
 */
export function neededArrival7(t) {
  const b = t?.breakdown;
  try {
    return neededArrivalFor({ xlmAdvance7: BigInt(t.xlmAdvance), xlmUsd: b.price.xlmUsd, networkFeeStroops: BigInt(b.networkFeeStroops), marginBps: BigInt(b.marginBps), minFee7: BigInt(b.minFee7), networkFeeCovered: feeCovered(b) });
  } catch {
    return null;
  }
}

/**
 * The quote as [label, text] rows plus an optional note: what the XLM advance is worth, each part
 * of the fee, what is kept. `floor` is the pinned network's published network-fee floor.
 */
export function termsLines(t, asset, { floor }) {
  const b = t.breakdown;
  const xlm = BigInt(t.xlmAdvance);
  const usd = (v) => `${fmt7(v)} ${asset}`;
  const covered = feeCovered(b);
  const basis = `${networkFeeBasisText(b.networkFeeParts, floor)}; the signed landing is checked against it before the relayer sends it, and re-quoted if the network asks more`;
  const rows = [
    ['Arrives', usd(t.arrival7)],
    xlm > 0n
      ? ['XLM advance', `${fmt7(xlm, 0)} XLM from the relayer, worth ${usd(b.advanceValue7)} at ${fmt7(parsePrice7(b.price.xlmUsd))} USD per XLM`]
      : ['XLM advance', 'none needed: the account already holds enough XLM'],
    ['Network fee', `${fmt7(b.networkFeeStroops, 0)} XLM quoted, worth ${usd(b.networkFee7)}${covered ? ', paid by the relayer and not part of the fee' : ''}; ${basis}`],
    ['Service fee', `${usd(b.margin7)} (${BigInt(b.marginBps) === 0n ? 'flat' : `${Number(b.marginBps) / 100}% of the arrival, at least ${fmt7(b.minFee7)}`})`],
    ['Fee', `${usd(t.fee7)} = advance + ${covered ? '' : 'network fee + '}service fee`],
  ];
  if (BigInt(t.fee7) <= BigInt(t.arrival7)) rows.push(['You keep', `${usd(t.net7)}${xlm > 0n ? ` and the ${fmt7(xlm, 0)} XLM` : ''}`]);
  else {
    const need = neededArrival7(t);
    rows.push(['Missing', `${usd(b.shortfall7)} more would have to arrive${need !== null ? `; at these prices a landing needs at least ${usd(need)} to arrive` : ''}`]);
  }
  rows.push(['XLM price', priceSourceText(b.price)]);
  let note = null;
  if (xlm > 0n && !t.accountExists) {
    const locked = 3n * BASE_RESERVE; // the account (2 reserves) and its trustline (1)
    note = `The advance is not spent: it becomes your new account's balance. ${fmt7(locked, 0)} XLM of it is the reserve the network holds for the account and its ${asset} trustline${xlm > locked ? `; ${fmt7(xlm - locked, 0)} XLM is free for your own fees` : ''}.`;
  } else if (xlm > 0n) {
    note = `The advance is not spent: it stays in your account as the reserve for the new ${asset} trustline.`;
  }
  return { rows, note };
}
