// Wallet-side decisions for an inbound CCTP deposit. All amounts are integer
// Stellar units (7 decimals). Nothing here signs, builds a burn or submits a tx.
import { decodeG } from './strkey.mjs';
import { quoteAdvance } from './quote.mjs';

const MAX = (1n << 63n) - 1n;
const validAmount = (n) => typeof n === 'bigint' && n >= 0n && n <= MAX;
const isAccountKey = (address) => decodeG(address)?.some(Boolean) === true;

/** Decimal text to stroops. No floating point conversion or implicit rounding. */
export function receiptAmount(text) {
  if (typeof text !== 'string' || !/^(0|[1-9]\d{0,11})(?:\.\d{1,7})?$/.test(text)) throw new RangeError('Use up to seven decimal places.');
  const [whole, frac = ''] = text.split('.');
  const units = BigInt(whole + frac.padEnd(7, '0'));
  if (!validAmount(units)) throw new RangeError('Amount exceeds the Stellar asset limit.');
  return units;
}

export function decimal7(n) {
  if (!validAmount(n)) throw new RangeError('Expected a non-negative int64 in Stellar units.');
  return String(n / 10_000_000n) + '.' + String(n % 10_000_000n).padStart(7, '0');
}

/** A wallet sets its percentage directly. Never round a typed cap up. */
export function percentBps(text) {
  if (typeof text !== 'string' || !/^(0|[1-9]\d{0,2})(?:\.\d{1,2})?$/.test(text)) {
    throw new RangeError('Use a percentage with up to two decimals.');
  }
  const [whole, fraction = ''] = text.split('.');
  const bps = BigInt(whole + fraction.padEnd(2, '0'));
  if (bps > 10_000n) throw new RangeError('Percentage exceeds 100%.');
  return bps;
}

export function percentText(bps) {
  if (typeof bps !== 'bigint' || bps < 0n) throw new RangeError('Expected non-negative basis points.');
  return String(bps / 100n) + '.' + String(bps % 100n).padStart(2, '0');
}

/** Smallest cap (to a whole basis point) that covers the full deduction.
 * A charge above the entire arrival can exceed 100%. Display only. */
export function deductionShare(fee7, arrival7) {
  if (!validAmount(fee7) || !validAmount(arrival7) || !arrival7) throw new RangeError('Invalid share.');
  return percentText((fee7 * 10_000n + arrival7 - 1n) / arrival7) + '%';
}

/**
 * Check the TOTAL deduction (advance, network and service) from the amount
 * after Circle's fee. A transfer with nothing left always fails. A maxFeeBps
 * comparison uses the full ratio, even at the boundary of one stroop.
 */
export function netReceipt({ arrival7, fee7, minNet7 = 1n, maxFee7 = MAX, maxFeeBps = 10_000n }) {
  if (![arrival7, fee7, minNet7, maxFee7, maxFeeBps].every(validAmount) || maxFeeBps > 10_000n) {
    throw new RangeError('Use non-negative bigint amounts and a rate in 0..10000 bps.');
  }
  const net7 = arrival7 > fee7 ? arrival7 - fee7 : 0n;
  const cap = arrival7 * maxFeeBps / 10_000n;
  const limit7 = cap < maxFee7 ? cap : maxFee7;
  let reason = null;
  if (net7 === 0n) reason = 'NoNetReceipt';
  else if (net7 < minNet7) reason = 'BelowMinimum';
  else if (fee7 > limit7) reason = 'AboveFeeLimit';
  return Object.freeze({ ok: !reason, reason, arrival7, fee7, net7, minNet7, limit7 });
}

const stop = (reason) => ({ route: 'stop', reason });
const count = (x) => Number.isSafeInteger(x) && x >= 0 && x <= 0xffffffff;

/**
 * Read only from the testnet Horizon endpoint. Explicit Horizon not_found is
 * different from a timeout, an HTML error, a wrong path and a failed lookup.
 * A snapshot may change. Recheck before any action and simulate before release.
 */
export async function readTestnetAccount(recipient, { fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  if (!isAccountKey(recipient)) throw new RangeError('Expected a G address.');
  const url = 'https://horizon-testnet.stellar.org/accounts/' + recipient;
  const response = await fetchImpl(url, {
    method: 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' },
  });
  if (![200, 404].includes(response.status)) throw new Error('Horizon HTTP ' + response.status);
  const body = await response.json();
  if (response.status === 404 && body?.status === 404 && body.type === 'https://stellar.org/horizon-errors/not_found') return null;
  if (response.status !== 200 || body?.account_id !== recipient || !Array.isArray(body.balances)) throw new Error('Unconfirmed Horizon account.');
  return body;
}

/**
 * The issuer comes from the wallet's pin. Only pass null for an account that
 * Horizon confirmed is missing. "direct" means the line can hold the GROSS
 * delivery. It does not imply that the forwarder or source application accepts it.
 * "review" only invites a real quote after the receiving wallet can authorize.
 */
export function receiptRoute({ recipient, issuer, arrival7, account, providerReady, canAuthorize }) {
  if (!isAccountKey(recipient) || !isAccountKey(issuer) || recipient === issuer) return stop('Address');
  if (!validAmount(arrival7) || arrival7 === 0n || arrival7 % 10n !== 0n) return stop('Amount');
  if (providerReady !== true) return stop('Provider');
  let state = null;
  if (account !== null) {
    if (account?.account_id !== recipient || !Array.isArray(account.balances)) return stop('Unknown');
    try {
      const { balances, subentry_count: subentries, num_sponsoring: sponsoring, num_sponsored: sponsored } = account;
      // A malformed balance must never be mistaken for a missing trustline.
      if (!balances.every((b) => b && (b.asset_type === 'native' || b.asset_type === 'liquidity_pool_shares' ||
          (['credit_alphanum4', 'credit_alphanum12'].includes(b.asset_type) &&
          typeof b.asset_code === 'string' && b.asset_code.length > 0 && isAccountKey(b.asset_issuer))))) return stop('Unknown');
      const native = balances.filter((b) => b.asset_type === 'native');
      const lines = balances.filter((b) => b.asset_code === 'USDC' && b.asset_issuer === issuer);
      if (lines.length > 1 || native.length !== 1) return stop('Unknown');
      if (lines.length) {
        const l = lines[0];
        if (l.asset_type !== 'credit_alphanum4') return stop('Unknown');
        if (l.is_authorized !== true) return stop('Unauthorized');
        const room7 = receiptAmount(l.limit) - receiptAmount(l.balance) - receiptAmount(l.buying_liabilities);
        if (room7 < arrival7) return stop('Capacity');
        return { route: 'direct', room7 };
      }
      if (![subentries, sponsoring, sponsored].every(count) || sponsored > 2 + subentries) return stop('Unknown');
      state = {
        balance: receiptAmount(native[0].balance), sellingLiabilities: receiptAmount(native[0].selling_liabilities),
        hasTrustline: false, subentries, sponsoring, sponsored,
      };
    } catch {
      return stop('Unknown');
    }
  }
  if (canAuthorize !== true) return stop('Signer');
  const xlmAdvance7 = quoteAdvance(state);
  if (xlmAdvance7 > quoteAdvance(null)) return stop('Advance');
  return { route: 'review', setup: state ? 'trustline' : 'account', xlmAdvance7 };
}
