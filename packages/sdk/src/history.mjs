// What the relayer's recent landings declared, read from Horizon (public, read-only).
//
// The relayer quotes a landing's network fee from its own recent landings (quote.mjs quoteNetworkFee),
// and the wallet page reads the same public record itself to bound the network fee it accepts
// (quote.mjs pageNetworkFeeCap), so neither depends on the other's word. A landing counts when it is
// a successful transaction sent by the relayer with exactly one operation: `land` on the contract.
// Its cost is the fee the relayer declared (Horizon max_fee, the envelope's fee: inclusion fee plus
// resource fee with the disk-read padding), the most it was prepared to pay.
import { Address, TransactionBuilder, scValToNative } from '@stellar/stellar-sdk';
import { RECENT_LANDINGS, networkName } from './quote.mjs';

/** The public Horizon of each network. */
export const HORIZON_BY_NETWORK = Object.freeze({
  testnet: 'https://horizon-testnet.stellar.org',
  mainnet: 'https://horizon.stellar.org',
});

/** Horizon for a network, by name or passphrase. */
export const horizonFor = (network) => HORIZON_BY_NETWORK[networkName(network)];

const DIGITS = /^\d+$/;

/**
 * The CCTP source domain in a `land` call's message argument (the u32 at byte 4 of the CCTP V2
 * header), or null when the argument is not bytes long enough to hold it. What a landing costs depends
 * on it: Circle's TokenMessengerMinter reads two entries per source domain (RemoteTokenMessenger and
 * RemoteTokenToLocal) and extends or restores them on the landing's account when they run low.
 */
export function sourceDomainOf(messageArg) {
  let b;
  try {
    b = scValToNative(messageArg);
  } catch {
    return null;
  }
  if (!(b instanceof Uint8Array) || b.length < 12) return null;
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(4);
}

/**
 * One Horizon transaction record -> the landing it records, or null when it is not a successful
 * `land` call on one of `contracts` sent (and paid for) by `relayer`. `functionName`: 'land_presigned' for
 * the deliveries of the sign-first contract, whose message is the fifth argument too.
 * Returns { hash, ledger, contract, sourceDomain (number | null), maxFee (bigint), feeCharged (bigint | null),
 * createdAt, at (createdAt in ms, null when Horizon gave none), pagingToken }.
 */
export function landingFromRecord(rec, { relayer, contracts, networkPassphrase, functionName = 'land' }) {
  if (!rec || rec.successful !== true) return null;
  if (rec.source_account !== relayer || rec.fee_account !== relayer) return null;
  if (typeof rec.max_fee !== 'string' || !DIGITS.test(rec.max_fee) || !Number.isSafeInteger(rec.ledger)) return null;
  let tx;
  try {
    tx = TransactionBuilder.fromXDR(rec.envelope_xdr, networkPassphrase);
  } catch {
    return null;
  }
  // a fee-bump envelope has no operations of its own; a landing is one operation, sent by the relayer
  if (!Array.isArray(tx.operations) || tx.operations.length !== 1 || tx.source !== relayer) return null;
  const op = tx.operations[0];
  if (op.type !== 'invokeHostFunction' || (op.source !== undefined && op.source !== relayer)) return null;
  const call = op.func?.invokeContract;
  if (!call) return null;
  let contract;
  try {
    contract = Address.fromScAddress(call.contractAddress).toString();
  } catch {
    return null;
  }
  if (!contracts.includes(contract) || call.functionName.toString() !== functionName) return null;
  if (String(tx.fee) !== rec.max_fee) return null;
  const at = typeof rec.created_at === 'string' ? Date.parse(rec.created_at) : NaN;
  return {
    hash: rec.hash,
    ledger: rec.ledger,
    contract,
    sourceDomain: sourceDomainOf(call.args[4]),
    maxFee: BigInt(rec.max_fee),
    feeCharged: typeof rec.fee_charged === 'string' && DIGITS.test(rec.fee_charged) ? BigInt(rec.fee_charged) : null,
    createdAt: rec.created_at ?? null,
    at: Number.isFinite(at) ? at : null,
    pagingToken: rec.paging_token,
  };
}

/** The highest declared fee among landings (bigint), or null for none. */
export function highestMaxFee(landings) {
  let h = null;
  for (const l of landings) if (h === null || l.maxFee > h) h = l.maxFee;
  return h;
}

/**
 * The highest fee among landings that their relayer was really ready to pay (bigint), or null for none. Declaring a high fee
 * costs nothing, the ledger takes only what the transaction used (about 0.86 of what a landing here declares); so a declared
 * fee counts up to 1.25 x the charged one, and one whose charge Horizon did not say does not count.
 */
export function highestPaidFee(landings) {
  let h = null;
  for (const { maxFee, feeCharged } of landings) {
    if (feeCharged === null) continue;
    const most = (feeCharged * 125n) / 100n;
    const fee = maxFee < most ? maxFee : most;
    if (h === null || fee > h) h = fee;
  }
  return h;
}

/**
 * The relayer's last `n` successful landings on each of `contracts`, newest first, read from Horizon's
 * /accounts/{relayer}/transactions (descending, `pageSize` records a page, at most `maxPages` pages;
 * it stops as soon as every contract has `n`). A relayer account Horizon does not know has no landings.
 * Throws on a network failure or an answer that is not a transaction page: the caller decides what a
 * missing history means (the page falls back to floor x 2 and says so).
 * Returns { byContract: { [contract]: landing[] }, scanned, pages }.
 */
export async function readRecentLandings({
  horizonUrl,
  relayer,
  contracts,
  networkPassphrase,
  functionName = 'land',
  n = RECENT_LANDINGS,
  fetchImpl = globalThis.fetch,
  pageSize = 100,
  maxPages = 5,
  timeoutMs = 20_000, // a slow link to Horizon (8-10 s measured through a proxy) still answers
}) {
  if (!Array.isArray(contracts) || !contracts.length) throw new TypeError('contracts is required');
  const byContract = Object.fromEntries(contracts.map((c) => [c, []]));
  let cursor = null;
  let scanned = 0;
  let pages = 0;
  while (pages < maxPages) {
    const url = `${horizonUrl}/accounts/${relayer}/transactions?order=desc&limit=${pageSize}${cursor ? `&cursor=${cursor}` : ''}`;
    const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    pages++;
    if (res.status === 404) break;
    if (!res.ok) throw new Error(`Horizon answered ${res.status}`);
    const records = (await res.json())?._embedded?.records;
    if (!Array.isArray(records)) throw new Error('Horizon sent no transaction records');
    for (const rec of records) {
      scanned++;
      const l = landingFromRecord(rec, { relayer, contracts, networkPassphrase, functionName });
      if (l && byContract[l.contract].length < n) byContract[l.contract].push(l);
    }
    if (records.length < pageSize || contracts.every((c) => byContract[c].length >= n)) break;
    cursor = records[records.length - 1]?.paging_token;
    if (typeof cursor !== 'string' || !DIGITS.test(cursor)) throw new Error('Horizon sent a page without a paging token');
  }
  for (const c of contracts) byContract[c].sort((a, b) => b.ledger - a.ledger);
  return { byContract, scanned, pages };
}

/**
 * The latest ledger the pinned network's public Horizon has closed (`/ledgers?order=desc&limit=1`),
 * read by the wallet page when the public RPC cannot be reached, so the signature window is still
 * checked against the network itself and never against the relayer's word. Throws on any failure.
 */
export async function latestLedgerFromHorizon({ horizonUrl, fetchImpl = globalThis.fetch, timeoutMs = 20_000 }) {
  const res = await fetchImpl(`${horizonUrl}/ledgers?order=desc&limit=1`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`Horizon answered ${res.status}`);
  const seq = (await res.json())?._embedded?.records?.[0]?.sequence;
  if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error('Horizon sent no latest ledger');
  return seq;
}
