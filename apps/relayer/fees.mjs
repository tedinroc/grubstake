// What a landing costs the recipient: the fee policy, where the XLM price comes from, and the quote with every line of
// it (quoteFee in packages/sdk/src/quote.mjs is the formula). What landings cost the relayer lately is in costs.mjs.
import {
  DEFAULT_MARGIN_BPS,
  DEFAULT_MIN_FEE7,
  HORIZON_MAINNET,
  NETWORK_FEE_FLOOR_STROOPS,
  ORDER_BOOK_PATH,
  formatPrice7,
  midpointPrice7,
  parsePrice7,
  quoteFee,
} from '../../packages/sdk/src/quote.mjs';
import { defaultSleep } from './reads.mjs';

/**
 * Relayer fee policy (quoteFee in packages/sdk/src/quote.mjs): the XLM advance and the
 * network fee valued at the XLM/USD price, plus a flat service fee of 0.05.
 * A landing whose fee would be more than what arrives is refused, never capped.
 *
 * The network fee is quoted per landing (quoteNetworkFee): max(floor, ceil(1.25 x recent cost), an eighth
 * of the estimate), capped by the estimate of the prepare-time recording simulation (the resource fee x 1.2
 * rounded up, plus the inclusion fee, plus the cost of padding the declared disk reads by 1 KB), and lowered
 * to what a wallet page checking the public record accepts when that still covers the recent cost and the
 * eighth. The eighth follows the network's rent rate at once, where the recent cost takes hours: past its
 * state target testnet's rent rate multiplies within minutes (quote.mjs says why an eighth). The recent
 * cost is the upper median of the fees declared by the relayer's successful landings of the last 6 hours
 * on that contract from the same CCTP source domain (at most the newest 10; read from Horizon at start
 * and every few minutes, plus its own confirmed landings since; with fewer than 3 from that domain the
 * lower of theirs and the contract-wide median, with none the contract-wide median: makeCostHistory,
 * recentCostPoint). Only landings count, never a refused ask, and fewer than half of the points cannot
 * move it; a quote that turns out low only costs a re-quote, which is priced on what the network asked
 * for that very landing. The floor is 150,000 stroops on testnet. Testnet rent rises week by week,
 * so no fixed quote holds. The recipient signs the USDC fee priced on that quote; at submit, a
 * transaction that asks for more is never signed: the landing is re-quoted on what the network asked
 * for it (409 Requote with a fresh prepare answer: ceil(1.25 x the asked resource fee) plus the inclusion
 * fee and the padding, capped by the simulation estimate and lowered to the page's history cap while that
 * covers the ask, never the recent cost, at the session's XLM price), at most MAX_REQUOTES times, then
 * 503. A quote above
 * what the wallet measured for the signed landing (its tab caps the network fee at 1.5 x that) is
 * re-quoted downward on that measurement (POST /api/land/requote: ceil(1.25 x the measured resource fee)
 * plus the inclusion fee and the padding, no floor), once per landing (MAX_DOWN_REQUOTES), at the same
 * XLM price; a measurement given too low only brings an upward re-quote at submit.
 */
export const FEE_MIN7 = DEFAULT_MIN_FEE7;
export const FEE_BPS = DEFAULT_MARGIN_BPS;
/** The testnet network-fee floor (stroops). */
export const NETWORK_FEE_FLOOR = NETWORK_FEE_FLOOR_STROOPS.testnet;
/**
 * The fixed network-fee estimate scripts/real-run.mjs prices its evidence runs with (the testnet quote
 * of 2026-12-19). The relayer service no longer uses it: it quotes each landing from recent costs.
 */
export const NETWORK_FEE_STROOPS = 200_000n;
export const FEE_POLICY_TEXT =
  "the XLM advance and the network fee (quoted per landing at 1.25 x the median cost of the relayer's recent landings from the same source chain, at least an eighth of what this landing's own recording simulation estimates and at least the published floor of 0.015 XLM; re-quoted at 1.25 x what the network asks for the signed landing if that is more, and re-quoted lower, at 1.25 x what the wallet measured, if the quote is above what the wallet accepts) at the XLM/USD price, plus a flat 0.05; refused, never capped, when that is more than arrives";

// ---------------------------------------------------------------- XLM price (mainnet, read-only)

export { HORIZON_MAINNET, MAINNET_USDC_ISSUER, ORDER_BOOK_PATH, MAX_SPREAD_BPS, midpointPrice7 } from '../../packages/sdk/src/quote.mjs';
/**
 * Used only when the order book cannot be read, labelled as such, and only for the rehearsal's test token: a
 * Circle deposit is not quoted on it (server.mjs quoteAndPrepare). Set above the market (the midpoint was about
 * 0.1185 on 2026-12-19) so a failed read errs toward a larger fee.
 */
export const XLM_USD_FALLBACK = '0.2500000';
export const PRICE_TTL_MS = 5 * 60_000;
export const PRICE_RETRY_MS = 60_000; // after a failed read, the fallback is used this long before trying again
/** One read of the mainnet order book may take this long (as the Horizon history read: this link took 8-10 s at times). */
export const PRICE_TIMEOUT_MS = 20_000;

const PRICE_LABELS = {
  env: 'set by the relayer operator (XLM_USD)',
  'horizon-mainnet': 'midpoint of the best bid and ask on the Stellar mainnet order book, XLM against Circle USDC',
  fallback: 'fixed fallback, not a market price: the mainnet order book could not be read',
};

/**
 * Where the fee's XLM price comes from. get() -> { xlmUsd, source, fetchedAt, label }:
 * - source 'env': xlmUsd given (XLM_USD), never fetches; fetchedAt null.
 * - source 'horizon-mainnet': one GET of the mainnet order book (timeoutMs, 20 s, and one retry),
 *   cached ttlMs; fetchedAt ISO time.
 * - source 'fallback': the read failed (after the retry); the fixed price, for retryMs; fetchedAt null.
 * Concurrent callers share one read. last(): the newest price that was not the fallback, or null. Nothing here ever writes
 * to any network.
 */
export function makePriceSource({
  xlmUsd = null,
  fetchImpl = globalThis.fetch,
  horizonUrl = HORIZON_MAINNET,
  now = Date.now,
  sleep = defaultSleep,
  ttlMs = PRICE_TTL_MS,
  retryMs = PRICE_RETRY_MS,
  retries = 1,
  timeoutMs = PRICE_TIMEOUT_MS,
  fallback = XLM_USD_FALLBACK,
  log = () => {},
} = {}) {
  const value = (price7, source, fetchedAt = null) => Object.freeze({ xlmUsd: formatPrice7(price7), source, fetchedAt, label: PRICE_LABELS[source] });
  if (xlmUsd !== null && xlmUsd !== undefined && xlmUsd !== '') {
    const fixed = value(parsePrice7(String(xlmUsd).trim()), 'env'); // a bad XLM_USD stops the relayer at start
    return { get: async () => fixed, last: () => fixed };
  }
  const fallbackValue = value(parsePrice7(fallback), 'fallback');
  let cached = null; // { value, until }
  let real = null; // the last value that was read
  let inflight = null;

  async function read() {
    let last;
    for (let i = 0; i <= retries; i++) {
      try {
        const res = await fetchImpl(`${horizonUrl}${ORDER_BOOK_PATH}`, {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`mainnet Horizon answered ${res.status}`);
        const price7 = midpointPrice7(await res.json());
        const t = now();
        const v = value(price7, 'horizon-mainnet', new Date(t).toISOString());
        cached = { value: v, until: t + ttlMs };
        real = v;
        log(`price: XLM ${v.xlmUsd} USD (mainnet order book midpoint)`);
        return v;
      } catch (e) {
        last = e;
        if (i < retries) await sleep(500 * 2 ** i);
      }
    }
    cached = { value: fallbackValue, until: now() + retryMs };
    log(`price: mainnet order book unreadable (${last?.message}); fixed fallback XLM ${fallbackValue.xlmUsd} USD`);
    return fallbackValue;
  }

  return {
    async get() {
      if (cached && now() < cached.until) return cached.value;
      inflight ??= read().finally(() => {
        inflight = null;
      });
      return inflight;
    },
    last: () => real,
  };
}

/**
 * The fee for one landing with everything the page shows: the price, its source, the quoted
 * network fee (and its parts, so a wallet can add them up), and each line of quoteFee.
 * Refused quotes come back with ok = false and the same lines.
 * networkFeeCovered (a practice transfer's landing: the relayer pays its network fee): the network fee and its
 * parts are the real quote all the same, only not part of the fee, and the breakdown says so.
 */
export function quoteLanding({ arrival7, xlmAdvance7, price, networkFeeStroops, networkFeeParts = null, networkFeeCovered = false }) {
  const q = quoteFee({ arrival7, xlmAdvance7, xlmUsd: price.xlmUsd, networkFeeStroops, marginBps: FEE_BPS, minFee7: FEE_MIN7, networkFeeCovered });
  return {
    q,
    breakdown: {
      price: { xlmUsd: price.xlmUsd, source: price.source, fetchedAt: price.fetchedAt, label: price.label },
      xlmAdvance7,
      advanceValue7: q.breakdown.advanceValue7,
      networkFeeStroops,
      ...(networkFeeParts ? { networkFeeParts } : {}),
      networkFee7: q.breakdown.networkFee7,
      ...(networkFeeCovered ? { networkFeeCovered: true } : {}),
      margin7: q.breakdown.margin7,
      marginBps: FEE_BPS,
      minFee7: FEE_MIN7,
      coversCost: q.coversCost,
      keep7: q.keep7,
      shortfall7: q.shortfall7,
    },
  };
}
