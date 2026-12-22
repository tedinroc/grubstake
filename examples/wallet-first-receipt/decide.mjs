// What a wallet can decide before it asks a relayer for anything: whether the deposit needs this route at all and,
// if it does, what the published fee would leave at the given prices. An illustration, never a quote.
import { quoteFee, DEFAULT_MARGIN_BPS } from '../../packages/sdk/src/quote.mjs';
import { netReceipt, receiptRoute } from '../../packages/sdk/src/receipt.mjs';

/**
 * receiptRoute's answer, with the fee and the net checked against the wallet's own limits. providerReady must
 * describe the route the provider offers, and a stop is final. marginBps is for replaying a policy that is no
 * longer published: receipts landed before 2026-12-22 paid 200 basis points instead of the flat fee.
 */
export function decide({ marginBps = DEFAULT_MARGIN_BPS, ...input }) {
  const route = receiptRoute(input);
  if (route.route === 'stop') return route;
  const { arrival7, xlmUsd, networkFeeStroops, minNet7, maxFee7, maxFeeBps } = input;
  // Checked first at no cost: limits of the wrong type are a programming error and throw.
  const free = netReceipt({ arrival7, fee7: 0n, minNet7, maxFee7, maxFeeBps });
  if (route.route === 'direct') return free.ok ? { ...route, net: free } : { route: 'stop', reason: free.reason };
  // A bad external price or an unrepresentable network cost must never become a price.
  const unpriced = { route: 'stop', reason: 'NetworkQuote' };
  if (typeof networkFeeStroops !== 'bigint' || networkFeeStroops <= 0n || typeof xlmUsd !== 'string' || xlmUsd.length > 24) return unpriced;
  try {
    const { fee7, breakdown } = quoteFee({ arrival7, xlmAdvance7: route.xlmAdvance7, xlmUsd, networkFeeStroops, marginBps });
    return { ...route, price: { ...netReceipt({ arrival7, fee7, minNet7, maxFee7, maxFeeBps }), ...breakdown } };
  } catch (error) {
    if (error instanceof RangeError) return unpriced;
    throw error;
  }
}
