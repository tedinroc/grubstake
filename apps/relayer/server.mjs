#!/usr/bin/env node
// Local relayer for the landing contract (testnet only), plus the one-page demo.
//
//   node apps/relayer/server.mjs          # PORT (default 8787), HOST (default 127.0.0.1)
//   TRUST_PROXY=1                          # behind one reverse proxy: per-IP limits count the address it
//                                          # appended to X-Forwarded-For (the rightmost); 2 for two, ...
//                                          # Then the relayer must be reachable only through the proxy
//                                          # (keep HOST 127.0.0.1): a client reaching the port directly
//                                          # would choose its own per-IP key.
//   DEPLOYMENTS_FILE, RELAYER_SECRET_FILE,  # other deployment, keys and page pin (npm run demo); AUTO_TOPUP=0
//   REHEARSAL_RELAYER_SECRET_FILE, PIN_FILE # turns off the automatic testnet top-up
//   RELAYER_SECRET, REHEARSAL_RELAYER_SECRET # the keys themselves instead of their files (container platforms):
//                                          # read once, then removed from the environment; never with *_FILE
//   PRACTICE_EVM_SECRET(_FILE)             # optional: a testnet-only Base Sepolia key (practice.mjs). With it the
//                                          # relayer burns 1 test USDC for a visitor on request and pays the network
//                                          # fee of landing it; without it that is off. PRACTICE_EVM_RPC: its nodes
//
// Each instance sends from its own relayer account: the Circle-bound instance's key is read from
// .testnet/gw-relayer.secret (or RELAYER_SECRET_FILE, or RELAYER_SECRET), the rehearsal instance's from
// .testnet/gw-relayer2.secret (or REHEARSAL_RELAYER_SECRET_FILE, or REHEARSAL_RELAYER_SECRET). Keys are never
// logged or returned. The recipient key never reaches this server: the browser signs its auth entry and sends
// back only the signed entry.
//
// SIGTERM or SIGINT: the relayer drains. Prepares, re-quotes, rehearsal messages and submissions not yet taken
// in answer 503 Busy (limit 'restarting', no relayer transaction signed or submitted); landings already taken in finish (at most
// DRAIN_MS); then it exits. A second signal exits at once.
//
// JSON API
//   GET  /api/config                 relayer, both contract instances, network, fee policy, XLM price
//   GET  /api/account/:G             Horizon account state, trustlines, landingNeeded, quoteAdvance
//   POST /api/rehearsal/message      {recipient, amount?} -> a CCTP V2-shaped message for the rehearsal
//                                    instance (amount: TESTUSD as a decimal string, default 100)
//   POST /api/land/prepare           {instance, messageHex, attestationHex} -> entry to sign + terms
//                                    (with the fee breakdown), or 422 ArrivalTooSmall with the same breakdown
//                                    and neededArrival7 (the least that must arrive to leave something, at current prices);
//                                    `exposed: true` when the message's destinationCaller is open (zero)
//   POST /api/land/submit            {session, signedEntryXdr} -> hash, ledger, Landed; or 409 Requote
//                                    (network costs rose past the quote: no relayer transaction signed or submitted, a new
//                                    prepare answer to sign, at most 2 per landing)
//   POST /api/land/requote           {session, measuredResourceFee} -> a new prepare answer quoted lower, on
//                                    the resource fee the wallet measured for the signed landing (the wallet
//                                    found the quote above its cap and dropped that signature); once per
//                                    landing, 3 re-quotes in all
//   GET  /api/tx/:hash               what the transaction did, from Horizon effects
//   POST /api/practice               {recipient} -> the hash of a burn of 1 test USDC on Base Sepolia, from the practice
//                                    wallet, for that address (the same one when asked again: `replayed`)
//   GET  /api/practice/0x:hash       how far that burn is: burning, attesting, complete (with Circle's message and
//                                    attestation, to land as any other) or failed
//   GET  /healthz                    from memory (no upstream request): 200 { ok, draining: false, uptimeSec },
//                                    503 while draining (a container platform's readiness check)
//
// Sharing (fair.mjs, sender.mjs): per instance, its own send queue (one transaction per ledger from its
// relayer account), session table, verification slots and limits. A visitor is an IPv4 address or an IPv6
// /64, its group an IPv6 /48 (an IPv4 address is its own). The send queue and the verification slots take
// groups round-robin, in the order they joined, with no memory of earlier landings; a submitted entry is
// checked (its form and the recipient's signature, locally) and simulated before it may join the queue. At
// prepare (admit), a group may have MAX_WAITING_PER_GROUP landings waiting, and only as many groups may have
// landings waiting as the queue is sure to send before a signature made now expires; otherwise 503 Busy,
// before anything is signed. Limits (DEFAULT_LIMITS, per hour): landings, prepares, refused and malformed
// submissions per visitor and per /48, practice transfers (and those of a day), landings per instance (a safety valve at the queue's own
// throughput), reads; open sessions per visitor, per /48 and per instance (MAX_SESSIONS*, fair eviction).
// Each relayer account is topped up on testnet when it falls under 2,000 XLM or 20 landings at their current
// cost, whichever is more, and its landings stop (503) under 200 XLM or 2 landings (topUpLevels). Memory is bounded: the counters keep at most a limit's count of times per key
// and LIMITER_MAX_KEYS keys, the session tables MAX_SESSIONS each; the request log is rate-limited.
//
// XLM price for the fee: env XLM_USD when set; otherwise the midpoint of the Stellar
// MAINNET order book XLM/USDC (Circle), read-only, cached 5 minutes; a labelled fixed
// fallback when that read fails. The network fee is quoted per landing (quoteNetworkFee) from the
// relayer's recent landings on Horizon (makeCostHistory), see FEE_POLICY_TEXT.
import http from 'node:http';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { isIPv4, isIPv6 } from 'node:net';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { Account, Keypair, Networks, StrKey, rpc, scValToNative } from '@stellar/stellar-sdk';
import {
  EXPOSED_WARNING,
  FORWARDED_G_MESSAGE_LEN,
  MessageError,
  NONCE_OFF,
  assertForwarderRoute,
  buildMessage,
  contractRecipientError,
  hex,
  parseMessage,
  rehearsalLayoutDifference,
} from '../../packages/sdk/src/message.mjs';
import { HORIZON_BY_NETWORK, highestMaxFee, readRecentLandings } from '../../packages/sdk/src/history.mjs';
import { LandError, checkSignedEntries, enforceLanding, prepareLanding } from '../../packages/sdk/src/land.mjs';
import { TOPUP_FAIL_XLM, TOPUP_WARN_XLM, topUp, topUpLevels } from '../../scripts/topup.mjs';
import { HttpError } from './errors.mjs';
import { KEEPER_CLIENT, KEEPER_HEADER, keeperOffStatus, keeperSettings, startKeeper } from './keeper.mjs';
import { BASE_SEPOLIA_DOMAIN, makePractice, practiceKeyFrom, practiceRpcsFrom } from './practice.mjs';
import { FairScheduler, LIMITER_MAX_KEYS, RateLimiter, SessionTable, SlotGate, groupOf } from './fair.mjs';
import {
  CONNECT_RATE_PER_CLIENT,
  CONNECT_RATE_PER_GROUP,
  IN_PROGRESS_PER_CLIENT,
  IN_PROGRESS_PER_GROUP,
  Penalties,
  REQUEST_RATE_PER_CLIENT,
  REQUEST_RATE_PER_GROUP,
  RequestGuard,
  STATIC_RATE_PER_CLIENT,
  STATIC_RATE_PER_GROUP,
  TokenBuckets,
  frontDoor,
} from './door.mjs';
import { LEDGER_MS, Sender, TAL_RETRY_MS } from './sender.mjs';
import {
  BudgetError,
  ChargeTicket,
  GROUP_SHARE_DIVISOR,
  HORIZON_BUDGET,
  LANDING_RPC_AFTER,
  MAINNET_HORIZON_BUDGET,
  PREPARES_IN_PROGRESS_PER_GROUP,
  PREPARE_RPC,
  PUBLIC_HORIZON_BURST,
  PUBLIC_HORIZON_PER_HOUR,
  RPC_BUDGET,
  UpstreamBudget,
  budgetedFetch,
  budgetedRpc,
  makeBudgets,
  retryAfterOf,
  statusOf,
} from './upstream.mjs';
import {
  DEFAULT_MARGIN_BPS,
  DEFAULT_MIN_FEE7,
  HORIZON_MAINNET,
  MAX_DOWN_REQUOTES,
  MAX_REQUOTES,
  MAX_TOTAL_REQUOTES,
  NETWORK_FEE_FLOOR_STROOPS,
  ORDER_BOOK_PATH,
  PAGE_CAP_PERCENT,
  PAGE_MEASURE_PERCENT,
  RECENT_COST_PERCENT,
  RECENT_LANDINGS,
  RECORDING_DIVISOR,
  hintedNetworkFee,
  midpointPrice7,
  neededArrivalFor,
  pageNetworkFeeCap,
  recentCostPoint,
} from '../../packages/sdk/src/quote.mjs';
import { RPC_BY_NETWORK } from '../../packages/sdk/src/measure.mjs';
import { REHEARSAL_DEFAULT_AMOUNT, rehearsalAmount6 } from '../../packages/sdk/src/page.mjs';
import { formatPrice7, landingNeeded, parsePrice7, quoteAdvance, quoteFee } from '../../packages/sdk/src/quote.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const RPC_TESTNET = RPC_BY_NETWORK.testnet;
export const HORIZON_TESTNET = 'https://horizon-testnet.stellar.org';
export const EXPLORER_TESTNET = 'https://stellar.expert/explorer/testnet';
export const STELLAR_DOMAIN = 27; // CCTP domain id of Stellar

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
/** How often the relayer's landing costs are read again from Horizon. */
export const COST_REFRESH_MS = 5 * 60_000;

// ---------------------------------------------------------------- XLM price (mainnet, read-only)

export { HORIZON_MAINNET, MAINNET_USDC_ISSUER, ORDER_BOOK_PATH, MAX_SPREAD_BPS, midpointPrice7 } from '../../packages/sdk/src/quote.mjs';
/**
 * Used only when the order book cannot be read, and labelled as such. Set above the market
 * (the midpoint was about 0.1185 on 2026-12-19) so a failed read errs toward a larger fee
 * rather than toward the relayer advancing XLM it is not paid for.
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
 * Concurrent callers share one read. Nothing here ever writes to any network.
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
    return { get: async () => fixed };
  }
  const fallbackValue = value(parsePrice7(fallback), 'fallback');
  let cached = null; // { value, until }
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

// ---------------------------------------------------------------- recent landing costs

// recentCostPoint (packages/sdk/src/quote.mjs): the upper median of the newest points; re-exported here.
export { recentCostPoint };

/** A cost point older than this no longer counts toward the recent cost (it still bounds the ceiling, as a page reading Horizon sees it). */
export const COST_WINDOW_MS = 6 * 3_600_000;
/**
 * A source domain with fewer landings than this in the window is quoted on the lower of its own upper
 * median and the contract-wide one: one landing that paid Circle's extension of that domain's entries
 * (a one-off: the next landing from there reads them extended) must not price the next visitor out of
 * what its tab accepts. With this many, its own upper median ignores one such landing.
 */
export const MIN_DOMAIN_LANDINGS = 3;

/**
 * The relayer's recent landing costs, per contract and CCTP source domain, the basis of its
 * network-fee quote. Only transactions that landed count: what the relayer's successful landings
 * declared (Horizon max_fee), read from Horizon (readRecentLandings, its last 4 x RECENT_LANDINGS per
 * contract) when the relayer starts and again when a quote needs it and the last read is older than
 * refreshMs (a failed read keeps what was read before and is tried again after retryMs), and the
 * relayer's own confirmed landings as they happen (landed(), with the hash so the Horizon copy is not
 * counted twice). An ask the relayer refused above its quote never enters it: a message that never
 * lands cannot move any later quote.
 *
 * Why per source domain: Circle's TokenMessengerMinter reads two entries per source domain
 * (RemoteTokenMessenger, RemoteTokenToLocal) and extends or restores them on the landing's account
 * when they run low, so a message from a chain whose entries are stale costs the network several times
 * an ordinary landing (testnet, 2026-12-20: ~617,000 stroops from Avalanche Fuji against ~161,500
 * from Base Sepolia). Keyed by (contract, source domain), such landings only price landings from that
 * chain.
 *
 * quoteInputs(contract, sourceDomain) never throws and returns
 *   { floor, recentCost, recentSource, scope, sourceDomain, domainLandings, instanceLandings, windowMs,
 *     ceiling, ceilingBasis, landings, highestLanded, readAt, readError }:
 *   recentCost: from the landings of the last windowMs (6 h), newest RECENT_LANDINGS first:
 *               - scope 'domain': at least MIN_DOMAIN_LANDINGS of them from `sourceDomain`: their upper
 *                 median (recentCostPoint);
 *               - scope 'domain-capped': 1 or 2 from `sourceDomain`: the lower of their upper median and
 *                 the contract-wide one;
 *               - scope 'instance': none from `sourceDomain`: the contract-wide upper median (the quote
 *                 is then the higher of 1.25 x that and the floor; a re-quote covers the rest);
 *               - 0 (scope null) with no landing in the window;
 *   recentSource: 'landing' when there is a recent cost, else null;
 *   ceiling:    what a wallet page checking the same public landings accepts (pageNetworkFeeCap over the
 *               newest RECENT_LANDINGS landings on the contract, any domain and age, as the page reads
 *               them), so a quote never goes above that while it still covers recentCost.
 */
export function makeCostHistory({
  horizonUrl,
  relayer,
  contracts,
  networkPassphrase,
  floor,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  refreshMs = COST_REFRESH_MS,
  retryMs = 60_000,
  n = RECENT_LANDINGS,
  windowMs = COST_WINDOW_MS,
  minDomain = MIN_DOMAIN_LANDINGS,
  log = () => {},
}) {
  const fromHorizon = new Map(contracts.map((c) => [c, []]));
  const own = new Map(contracts.map((c) => [c, []])); // the relayer's own confirmed landings: { ledger, maxFee, hash, sourceDomain, at }
  let readAt = null;
  let readError = null;
  let until = 0;
  let inflight = null;

  async function read() {
    try {
      const r = await readRecentLandings({ horizonUrl, relayer, contracts, networkPassphrase, n: 4 * n, fetchImpl });
      for (const c of contracts) fromHorizon.set(c, r.byContract[c]);
      readAt = new Date(now()).toISOString();
      readError = null;
      until = now() + refreshMs;
      log(`costs: ${contracts.map((c) => `${c.slice(0, 6)}: ${r.byContract[c].length} landings, highest declared ${highestMaxFee(r.byContract[c]) ?? '-'}`).join('; ')}`);
    } catch (e) {
      readError = e.message;
      until = now() + retryMs;
      log(`costs: the relayer's landings could not be read from Horizon (${e.message}); using what was read before`);
    }
  }
  const fresh = () => {
    if (now() < until) return Promise.resolve();
    inflight ??= read().finally(() => {
      inflight = null;
    });
    return inflight;
  };

  /** Every landing known on `contract`, newest first by ledger: Horizon's, and the relayer's own not yet listed there. */
  function points(contract) {
    const out = [];
    const seen = new Set();
    for (const l of fromHorizon.get(contract) ?? []) {
      seen.add(l.hash);
      out.push({ ledger: l.ledger, maxFee: l.maxFee, hash: l.hash, sourceDomain: l.sourceDomain ?? null, at: l.at ?? null, landed: true });
    }
    for (const p of own.get(contract) ?? []) if (!seen.has(p.hash)) out.push({ ...p, landed: true });
    return out.sort((a, b) => b.ledger - a.ledger);
  }

  return {
    /** Reads Horizon now (start-up and the periodic refresh). */
    refresh() {
      until = 0;
      return fresh();
    },
    /**
     * One of the relayer's own confirmed landings: { ledger, maxFee (what it declared), hash, sourceDomain }.
     * Anything without a transaction hash or a declared fee is not a landing and is ignored.
     */
    landed(contract, { ledger, maxFee, hash, sourceDomain = null }) {
      const list = own.get(contract);
      if (!list || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return false;
      const fee = BigInt(maxFee);
      if (fee <= 0n) return false;
      list.push({ ledger: Number(ledger) || 0, maxFee: fee, hash, sourceDomain: Number.isInteger(sourceDomain) ? sourceDomain : null, at: now() });
      list.sort((a, b) => b.ledger - a.ledger);
      if (list.length > 4 * n) list.length = 4 * n;
      return true;
    },
    /**
     * The newest landing known on `contract` (Horizon's and the relayer's own, as quoteInputs reads them; Horizon is
     * read again only when due): { at (ms, null when there is none), hash, ledger, known (whether the history was
     * ever read or holds a landing of the relayer's own), readAt, readError }. The rehearsal keeper looks at it.
     */
    async newest(contract) {
      await fresh();
      let best = null;
      for (const p of points(contract)) if (p.at !== null && (best === null || p.at > best.at)) best = p;
      return { at: best?.at ?? null, hash: best?.hash ?? null, ledger: best?.ledger ?? null, known: readAt !== null || (own.get(contract)?.length ?? 0) > 0, readAt, readError };
    },
    async quoteInputs(contract, sourceDomain = null) {
      await fresh();
      const all = points(contract);
      const t = now();
      const recent = all.filter((p) => p.at !== null && p.at > t - windowMs);
      const instanceWide = recent.slice(0, n);
      const mine = Number.isInteger(sourceDomain) ? recent.filter((p) => p.sourceDomain === sourceDomain).slice(0, n) : [];
      const wide = recentCostPoint(instanceWide);
      let top = wide;
      let scope = wide ? 'instance' : null;
      if (mine.length >= minDomain) {
        top = recentCostPoint(mine);
        scope = 'domain';
      } else if (mine.length) {
        const domainTop = recentCostPoint(mine);
        top = domainTop.maxFee <= wide.maxFee ? domainTop : wide;
        scope = 'domain-capped';
      }
      const recentCost = top && top.maxFee > 0n ? top.maxFee : 0n;
      const landed = all.slice(0, n);
      const highestLanded = highestMaxFee(landed);
      const page = pageNetworkFeeCap({ floor, highest: highestLanded });
      return {
        floor,
        recentCost,
        recentSource: recentCost > 0n ? 'landing' : null,
        scope: recentCost > 0n ? scope : null,
        sourceDomain: Number.isInteger(sourceDomain) ? sourceDomain : null,
        domainLandings: mine.length,
        instanceLandings: instanceWide.length,
        windowMs,
        ceiling: page.cap,
        ceilingBasis: page.basis,
        landings: landed.length,
        highestLanded,
        readAt,
        readError,
      };
    },
  };
}

/**
 * Amount the rehearsal sends (6 decimals, like CCTP): 100 TESTUSD unless the visitor chooses another
 * amount between the bounds. Network costs on testnet rise as its live state grows, so a small amount
 * can come back ArrivalTooSmall; the refusal says how much is needed.
 */
export const REHEARSAL_AMOUNT6 = rehearsalAmount6(REHEARSAL_DEFAULT_AMOUNT);
export const REHEARSAL_MIN_AMOUNT6 = 100_000n; // 0.10
export const REHEARSAL_MAX_AMOUNT6 = 1_000_000_000n; // 1,000

/** A rehearsal amount as the visitor typed it ("100", "12.5", at most 6 decimals) -> 6-decimal bigint, within the bounds. */
export function parseRehearsalAmount6(v) {
  if (v === undefined || v === null || v === '') return REHEARSAL_AMOUNT6;
  if (typeof v !== 'string' || !/^\d{1,10}(\.\d{1,6})?$/.test(v.trim())) {
    throw new HttpError(400, 'BadAmount', 'amount must be a decimal string with at most 6 decimals, e.g. "100" or "12.5"');
  }
  const [whole, frac = ''] = v.trim().split('.');
  const a6 = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
  if (a6 < REHEARSAL_MIN_AMOUNT6 || a6 > REHEARSAL_MAX_AMOUNT6) {
    throw new HttpError(400, 'BadAmount', `the rehearsal amount must be between ${format6(REHEARSAL_MIN_AMOUNT6)} and ${format6(REHEARSAL_MAX_AMOUNT6)}`);
  }
  return a6;
}
const format6 = (v) => `${v / 1_000_000n}.${(v % 1_000_000n).toString().padStart(6, '0')}`.replace(/\.?0+$/, '');

const HOUR = 3_600_000;
/** The practice transfers of everyone together, in the hour and in the day, and a visitor's in the day (limiter buckets). */
const PRACTICE_HOUR = 'practice:hour';
const PRACTICE_DAY = 'practice:day';
const PRACTICE_OWN_DAY = 'practice:dayOwn';
/**
 * Hourly limits ([count, windowMs]). A visitor is an IPv4 address or an IPv6 /64 (clientKeyOf); its group is
 * its IPv6 /48, or for IPv4 the address itself (fair.mjs groupOf). Every per-visitor limit has a per-/48
 * limit beside it (an IPv4 visitor is its own group, so only the per-visitor one applies to it):
 * - landPerIp / landPer48: landings per visitor / per /48, taken when a landing joins the send queue (after
 *   every check and the enforcing simulation), so a refused submission costs no landing;
 * - landGlobal: landings per instance for everyone together, a safety valve on the relayer's XLM only. It is
 *   at the send queue's own throughput (one transaction per ledger per relayer account: 720 an hour at 5 s),
 *   so nobody can use it up faster than the queue sends; 16 IPv4 addresses and four /48s at the limits above
 *   make at most 16 x 5 + 4 x 10 = 120 an hour;
 * - refusedPerIp / refusedPer48: submissions of a known session that ended without a transaction (refused,
 *   re-quoted); only that visitor or /48 is held back (on that instance);
 * - badSubmitPerIp / badSubmitPer48: submissions that name no open session or are malformed (both instances
 *   together); past them a submission is answered 429 before its body is read, and nothing more is stored;
 * - preparePerIp/Per48, rehearsalPerIp/Per48 (rehearsal messages), readPerIp/Per48 (account and transaction
 *   reads; a read the relayer has answered lately comes from its cache);
 * - practicePerIp/Per48, practiceDayPerIp/Per48, practiceGlobal, practiceDay: practice transfers (POST /api/practice),
 *   counted only for burns made: each costs the demo 1 test USDC and the network fee of its landing, so everyone together
 *   has a limit for the hour and one for the day, and a visitor for both too (else one address could take the whole day's).
 *   Asking again for an address that has its burn takes none.
 * What these ask of Horizon and the RPC is counted apart, under the upstream budgets (upstream.mjs): every
 * request the relayer makes to them, its own and its visitors', in any hour, with each group's share of what
 * visitors may use (upstreamText).
 * prepare checks the landing and refusal limits without taking anything, so a visitor is told before signing
 * when a landing could not be sent now.
 */
export const DEFAULT_LIMITS = Object.freeze({
  landPerIp: [5, HOUR],
  landPer48: [10, HOUR],
  landGlobal: [720, HOUR],
  refusedPerIp: [20, HOUR],
  refusedPer48: [40, HOUR],
  badSubmitPerIp: [20, HOUR],
  badSubmitPer48: [40, HOUR],
  preparePerIp: [30, HOUR],
  preparePer48: [60, HOUR],
  rehearsalPerIp: [30, HOUR],
  rehearsalPer48: [60, HOUR],
  readPerIp: [60, HOUR],
  readPer48: [120, HOUR],
  practicePerIp: [2, HOUR],
  practicePer48: [4, HOUR],
  practiceDayPerIp: [4, 24 * HOUR],
  practiceDayPer48: [8, 24 * HOUR],
  practiceGlobal: [10, HOUR],
  practiceDay: [40, 24 * HOUR],
});
/**
 * How long a recipient's account, as Horizon answered it, is reused (for the account read and the prepare's
 * lookup, keyed by the address). Short: what a landing needs (an advance, a trustline) follows the account.
 */
export const ACCOUNT_CACHE_MS = 5_000;
/** The RPC client's timeout (startRelayer): a request never holds its place in flight longer (upstream.mjs turn). */
export const RPC_TIMEOUT_MS = 30_000;
/** A visitor asking again for a message it has an open session of gets that session while this much of it is left. */
export const REPLAY_MIN_LEFT_MS = 120_000;
/** Accounts kept in that cache at most. */
export const ACCOUNT_CACHE_MAX = 10_000;
/** Transactions whose effects are kept (a transaction's effects never change once Horizon has it). */
export const TX_CACHE_MAX = 2_000;
/** Effect records kept in that cache in all, trimmed to what the summary reads (a few hundred bytes each). */
export const TX_CACHE_RECORDS = 20_000;
/** A 503 Busy for an upstream budget or a request's turn (nothing was signed or read): the visitor's tokens for it go back. */
const upstreamBusy = (e) => e instanceof HttpError && e.status === 503 && e.extra?.limit === 'upstream';
export { HORIZON_BUDGET, RPC_BUDGET, MAINNET_HORIZON_BUDGET, GROUP_SHARE_DIVISOR, LANDING_RPC_AFTER, PREPARE_RPC, PREPARES_IN_PROGRESS_PER_GROUP, PUBLIC_HORIZON_PER_HOUR, PUBLIC_HORIZON_BURST, UpstreamBudget };
/** What the upstream budgets are, in words (the config's limits). */
export function upstreamText(budgets) {
  const h = budgets.horizon;
  const r = budgets.rpc;
  const rate = (b) => `${Math.round(b.perSec * 100) / 100} a second with bursts of ${b.burst}`;
  return (
    `The relayer makes at most ${h.perHour} requests an hour to testnet Horizon, paced at ${rate(h)} (public Horizon allows ${PUBLIC_HORIZON_PER_HOUR} an hour an address, one a second with bursts of ${PUBLIC_HORIZON_BURST}), ` +
    `and ${r.perHour} to the testnet RPC, paced at ${rate(r)}, its own included; visitors' work may use ${h.visitorCap} and ${r.visitorCap} of them, each network (an IPv4 address or an IPv6 /48) at most ${h.perGroup} and ${r.perGroup}. ` +
    'Requests wait for their turn, the network that used a service least this hour first. Past a share, after a long wait, or while a service asks the relayer to slow down, prepare and reads answer 503 Busy with a wait, before anything is signed'
  );
}
/**
 * The rehearsal instance lands only rehearsal messages this relayer issued, for this long after issuing them,
 * and only in the rehearsal layout (464 bytes). A visitor's own oversized message would otherwise cost more to
 * land and, through the recent cost, raise every later visitor's quote. Nothing is remembered per message:
 * the message's nonce carries when it was issued and a MAC of that, the recipient and the amount under a key
 * this relayer process made at start (issuedNonce), so a flood of rehearsal messages cannot push anyone's out.
 */
export const ISSUED_TTL_MS = 60 * 60_000;

const BODY_LIMIT = 16 * 1024;
const MAX_MESSAGE_BYTES = 4096;
const MAX_ATTESTATION_BYTES = 2048;
/**
 * Open landing sessions (prepare answers, signed or not, until they land or expire), per instance: at most
 * MAX_SESSIONS_PER_CLIENT per visitor, MAX_SESSIONS_PER_GROUP per /48 and MAX_SESSIONS in all; when one is full
 * the oldest session not being submitted goes (the visitor's own, the /48's own, or, with the table full, that
 * of the group holding the most: fair.mjs SessionTable). A session holds the message, the recorded entries and
 * the quote: a few KB, at most about 10 KB, so 1,000 per instance is about 10 MB. Admission (admit) keeps the
 * sessions not yet submitted to MAX_WAITING_PER_GROUP per group, so these caps only bind for sessions already
 * submitted and refused (kept until they expire, so a second submission is told it was used).
 */
export const MAX_SESSIONS = 1_000;
export const MAX_SESSIONS_PER_CLIENT = 5;
export const MAX_SESSIONS_PER_GROUP = 20;
/**
 * Landings a group may have waiting at once (prepares being answered, sessions not yet submitted, submissions
 * in verification or the queue), per instance. A group's k-th waits at most k rounds of the queue, so this
 * sets how many groups fit (capacity in createRelayer). A visitor's new prepare past it replaces that visitor's
 * own oldest session not yet submitted; otherwise 503 Busy for that group only.
 */
export const MAX_WAITING_PER_GROUP = 2;
/**
 * A visitor's session not yet submitted is replaced by its newer prepare only once it is this old: the page
 * signs and submits within seconds of its prepare, so a younger one may be another tab's about to be signed.
 */
export const REPLACE_AFTER_MS = 30_000;
/** Entries a visitor / a /48 may have between submit and the network accepting them (verifying or queued). */
export const MAX_IN_FLIGHT_PER_CLIENT = 1;
export const MAX_IN_FLIGHT_PER_GROUP = 2;
/** Enforcing simulations of submitted entries running at once, per instance (shared fairly between groups). */
export const VERIFY_CONCURRENCY = 6;
/**
 * The recipient's signature window, in ledgers (15 minutes at 5 s; it was 60, then 120). Why it is bounded at
 * all: the network charges rent on the recipient's nonce entry until the signature expires, and a signed entry
 * is an authorization the relayer holds until then. Both still hold at 180: the nonce entry is one small
 * temporary entry, so 60 more ledgers of its rent are a few stroops (the quote follows what landings cost);
 * the entry names this relayer, this message, the fee and the XLM advance, so holding it longer lets nobody
 * else use it and changes nothing it pays; a Fast transfer's message must outlive it (checked at prepare);
 * the relayer refuses a signature that expires later than prepared (ExpiryTooLong) and the page refuses more
 * than 200 ledgers. The longer window is what lets a public queue promise to send every landing it admits:
 * two rounds of about 50 groups fit after 4 minutes to sign and a minute's margin (capacity).
 */
export const VALID_FOR_LEDGERS = 180;
/** At prepare, the longest wait to be sent must fit in the signature window less the session lifetime and this margin. */
export const ADMISSION_MARGIN_MS = 60_000;
/** Each relayer account: top-up under TOPUP_WARN_XLM, landings stop (503) under TOPUP_FAIL_XLM; both follow the cost of a landing once it is high (topUpLevels). */
export { TOPUP_WARN_XLM, TOPUP_FAIL_XLM };
/** At most one automatic top-up per relayer account in this long. */
export const TOPUP_EVERY_MS = 10 * 60_000;
/** How often the relayer accounts' balances are read from Horizon. */
export const BALANCE_REFRESH_MS = 60_000;
/**
 * Open connections per visitor, per group and in all, when clients reach the relayer directly (no proxy); new
 * connections and requests per visitor and per group ([burst, per second]), and API requests in progress
 * (door.mjs: past a request rate the visitor or /48 is blocked for a while and its connection closed).
 */
export const MAX_CONNECTIONS_PER_CLIENT = 16;
export const MAX_CONNECTIONS_PER_GROUP = 32;
export const MAX_CONNECTIONS = 1_024;
export { CONNECT_RATE_PER_CLIENT, CONNECT_RATE_PER_GROUP, REQUEST_RATE_PER_CLIENT, REQUEST_RATE_PER_GROUP, STATIC_RATE_PER_CLIENT, STATIC_RATE_PER_GROUP, IN_PROGRESS_PER_CLIENT, IN_PROGRESS_PER_GROUP };
/** SIGTERM: how long landings already taken in may take to finish before the relayer exits anyway. */
export const DRAIN_MS = 90_000;
/** SIGTERM: after the landings, how long answers still being written may take before connections are closed. */
export const CLOSE_GRACE_MS = 5_000;
/** The answer to what a draining relayer no longer takes in. */
export const RESTARTING_RETRY_SEC = 30;
/**
 * The HTTP server's timeouts (startRelayer). KEEP_ALIVE_MS: how long an idle kept-alive connection stays open. A
 * browser reuses its connections for reloads within that; after it, a reload opens new ones (about 6), and by then
 * the visitor's new-connection rate (CONNECT_RATE_PER_CLIENT: 0.5 a second) has given them back. Under the header
 * timeout, so an idle connection is held no longer than one that never finishes its headers.
 */
export const HTTP_TIMEOUTS = Object.freeze({ headersTimeout: 20_000, requestTimeout: 120_000, keepAliveTimeout: 15_000, connectionsCheckingInterval: 30_000 });
export { Penalties, RequestGuard, TokenBuckets, frontDoor };
/** Request log lines a minute at most (one line a minute then says how many were left out). */
export const LOG_LINES_PER_MIN = 600;
export { LEDGER_MS, TAL_RETRY_MS, Sender };
export { FairScheduler, SessionTable, SlotGate, RateLimiter, LIMITER_MAX_KEYS, groupOf, HttpError };

// ---------------------------------------------------------------- small helpers

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** JSON with bigints as decimal strings and bytes as hex. */
export const toJson = (v) =>
  JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? hex(x) : x));

/** Horizon decimal string ("12.3400000") -> 7-decimal bigint. */
export function parseAmount7(s) {
  if (typeof s !== 'string' || !/^\d+(\.\d{1,7})?$/.test(s)) throw new Error(`not a Stellar amount: ${s}`);
  const [i, f = ''] = s.split('.');
  return BigInt(i) * 10_000_000n + BigInt((f + '0000000').slice(0, 7));
}

export function format7(v) {
  const n = BigInt(v);
  const sign = n < 0n ? '-' : '';
  const a = n < 0n ? -n : n;
  return `${sign}${a / 10_000_000n}.${(a % 10_000_000n).toString().padStart(7, '0')}`;
}

function cleanHex(value, what, maxBytes) {
  if (typeof value !== 'string') throw new HttpError(400, 'BadRequest', `${what} must be a hex string`);
  const h = value.trim().replace(/^0x/i, '').toLowerCase();
  if (!h || h.length % 2 !== 0 || /[^0-9a-f]/.test(h)) throw new HttpError(400, 'BadHex', `${what} is not hex`);
  if (h.length / 2 > maxBytes) throw new HttpError(400, 'TooLarge', `${what} is longer than ${maxBytes} bytes`);
  return h;
}

function isTransient(e) {
  if (!e) return false;
  const status = e.response?.status ?? e.status;
  if (status === 429 || (status >= 500 && status < 600)) return true;
  const codes = ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNABORTED', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'EPROTO', 'ERR_NETWORK', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'];
  if (codes.includes(e.code) || codes.includes(e.cause?.code)) return true;
  if (e.name === 'TimeoutError' || e.cause?.name === 'TimeoutError') return true;
  return TRANSIENT_WORDS.test(`${e.message} ${e.cause?.message ?? ''}`);
}
/**
 * Whole words only: not letters inside an account ID, a hash or base64 ("Account not found: G...SSL...",
 * "AAAA+tls/ssl=" are answers, not network trouble), so a word counts only between characters that cannot
 * be part of base64 or an identifier.
 */
export const TRANSIENT_WORDS = /(?<![A-Za-z0-9_+/=])(?:socket|network|tls|ssl|timeout|timed out|fetch failed|hang up|ECONNRESET|EAI_AGAIN|aborted)(?![A-Za-z0-9_+/=])/i;
export { isTransient };

/**
 * Wraps an rpc.Server so read calls retry on dropped connections (never on a 429: the relayer's upstream budget
 * pauses that service instead). sendTransaction is
 * passed through untouched: the send queue (sender.mjs) decides when the same envelope may go again.
 * `mustExist`: accounts known to exist (the relayer's own). The public testnet RPC is several nodes
 * behind one address and one may lag the ledger by a few seconds (seen right after Friendbot created an
 * account), so "Account not found" for one of these is read again rather than taken as the answer.
 */
export function withReadRetries(server, { retries = 4, sleep = defaultSleep, baseDelayMs = 500, log = () => {}, mustExist = [] } = {}) {
  const known = new Set(mustExist);
  const READS = new Set(['getAccount', 'simulateTransaction', 'getTransaction', 'getLatestLedger', 'getLedgerEntries', 'getNetwork', 'getHealth']);
  return new Proxy(server, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== 'function') return v;
      if (!READS.has(prop)) return v.bind(target);
      return async (...args) => {
        for (let i = 0; ; i++) {
          try {
            return await v.apply(target, args);
          } catch (e) {
            // a 429 (the service asks to slow down), a refusal of the relayer's own budget or an answer for a
            // visitor: never retried at once (upstream.mjs pauses the service after a 429)
            if (statusOf(e) === 429 || e instanceof HttpError || e instanceof BudgetError) throw e;
            const lagging = prop === 'getAccount' && known.has(args[0]) && /Account not found/.test(e?.message ?? '');
            if (i >= retries || !(isTransient(e) || lagging)) throw e;
            log(`rpc ${String(prop)} failed (${e.message}); retry ${i + 1}/${retries}`);
            await sleep(baseDelayMs * 2 ** i);
          }
        }
      };
    },
  });
}

// ---------------------------------------------------------------- Horizon

/**
 * GET on testnet Horizon. Each attempt waits for its turn on the budget as `via` says (a visitor's Ticket.via(),
 * or by default the relayer's own request: UpstreamBudget.turn; it may be refused, and then nothing is asked).
 * Dropped connections and 5xx are tried again (at most `retries` more); a 429 pauses the budget (Retry-After)
 * and is answered 503 Busy at once, never retried; `after` says what was not done.
 */
function makeHorizon({ base, fetchImpl, sleep, budget, retries = 3, timeoutMs = 10_000, log }) {
  return async function horizonGet(path, { via = budget.ownVia(), after = 'nothing was done' } = {}) {
    let last;
    for (let i = 0; i <= retries; i++) {
      let slot = null;
      try {
        slot = await budget.turn({ after, ...via });
        const res = await fetchImpl(`${base}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
        if (res.status === 404) return { status: 404, body: null };
        if (res.ok) return { status: res.status, body: await res.json() };
        if (res.status === 429) {
          const ms = budget.throttled(retryAfterOf(res), slot.startedAt);
          const retryAfterSec = Math.max(1, Math.ceil(ms / 1000));
          throw new HttpError(503, 'Busy', `testnet Horizon asked the relayer to slow down: ${after}; try again in ${retryAfterSec}s`, { retryAfterSec, limit: 'upstream', upstream: budget.name });
        }
        if (res.status < 500) throw new HttpError(502, 'Upstream', `Horizon answered ${res.status}`);
        last = new Error(`Horizon answered ${res.status}`);
      } catch (e) {
        if (e instanceof HttpError || e instanceof BudgetError) throw e;
        last = e;
      } finally {
        slot?.done();
      }
      if (i < retries) {
        log(`horizon ${path.split('?')[0]} failed (${last.message}); retry ${i + 1}/${retries}`);
        await sleep(400 * 2 ** i);
      }
    }
    throw new HttpError(502, 'Upstream', `Horizon unreachable (${last?.message})`);
  };
}

const assetKey = (b) => `${b.asset_code}:${b.asset_issuer}`;

/** Horizon account JSON (or null for a 404) -> what the API reports for each landing instance. */
export function describeAccount(address, account, instances) {
  const out = { address, exists: account !== null, horizonStatus: account === null ? 404 : 200, xlm: null, trustlines: {}, instances: {} };
  let native = null;
  const lines = new Map();
  if (account) {
    for (const b of account.balances ?? []) {
      if (b.asset_type === 'native') native = b;
      else lines.set(assetKey(b), b);
    }
    out.xlm = native ? native.balance : '0.0000000';
    out.subentries = account.subentry_count ?? 0;
  }
  for (const inst of Object.values(instances)) {
    const line = lines.get(inst.asset) ?? null;
    const code = inst.asset.split(':')[0];
    out.trustlines[code] = line ? { balance: line.balance, authorized: line.is_authorized !== false } : null;
    const state = account
      ? {
          balance: parseAmount7(out.xlm),
          subentries: account.subentry_count ?? 0,
          sponsoring: account.num_sponsoring ?? 0,
          sponsored: account.num_sponsored ?? 0,
          sellingLiabilities: native?.selling_liabilities ? parseAmount7(native.selling_liabilities) : 0n,
          hasTrustline: line !== null,
        }
      : null;
    out.instances[inst.name] = {
      asset: inst.asset,
      hasTrustline: line !== null,
      landingNeeded: landingNeeded(state),
      quoteAdvance: quoteAdvance(state),
    };
  }
  return out;
}

/** Reads one transaction's Horizon effects as the steps of a landing. */
export function summarizeEffects(records, { recipient, relayer, asset }) {
  const [code, issuer] = asset.split(':');
  const isToken = (r) => r.asset_code === code && r.asset_issuer === issuer;
  const find = (pred) => records.find(pred) ?? null;
  const created = find((r) => r.type === 'account_created' && r.account === recipient);
  const xlmIn = find((r) => r.type === 'account_credited' && r.account === recipient && r.asset_type === 'native');
  const trust = find((r) => r.type === 'trustline_created' && r.account === recipient && isToken(r));
  const credited = find((r) => r.type === 'account_credited' && r.account === recipient && isToken(r));
  const feeOut = find((r) => r.type === 'account_debited' && r.account === recipient && isToken(r));
  const feeIn = find((r) => r.type === 'account_credited' && r.account === relayer && isToken(r));
  const steps = [
    created
      ? { key: 'account', done: true, title: 'Account created', detail: `starting balance ${created.starting_balance} XLM, advanced by the relayer`, amount: created.starting_balance, asset: 'XLM', account: recipient }
      : xlmIn
        ? { key: 'account', done: true, title: 'XLM advanced to the existing account', detail: `${xlmIn.amount} XLM from the relayer`, amount: xlmIn.amount, asset: 'XLM', account: recipient }
        : { key: 'account', done: false, title: 'Account created', detail: 'no account or XLM effect in this transaction', account: recipient },
    { key: 'trustline', done: !!trust, title: `${code} trustline opened`, detail: trust ? `for ${code} issued by ${issuer}` : 'no trustline effect in this transaction', asset: code, account: recipient },
    { key: 'credited', done: !!credited, title: `${code} credited`, detail: credited ? `${credited.amount} ${code} delivered by the forwarder` : `no ${code} credit to the recipient`, amount: credited?.amount, asset: code, account: recipient },
    { key: 'fee', done: !!(feeOut && feeIn), title: 'Fee paid to the relayer', detail: feeIn ? `${feeIn.amount} ${code} from the recipient to the relayer` : 'no fee transfer', amount: feeIn?.amount, asset: code, account: relayer },
  ];
  const effects = records.map((r) => ({
    type: r.type,
    account: r.account,
    asset: r.asset_type === 'native' ? 'XLM' : r.asset_code ?? undefined,
    amount: r.amount ?? r.starting_balance ?? undefined,
    contract: r.contract ?? undefined,
  }));
  return { steps, effects };
}

// ---------------------------------------------------------------- static files

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};
/** Compressed already: brotli or gzip would spend time and save nothing. */
const PACKED = new Set(['.woff2', '.png']);
const CSP =
  `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://horizon.stellar.org https://horizon-testnet.stellar.org ${RPC_BY_NETWORK.testnet}; ` +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";

/**
 * The only files this server will ever send: apps/web/* (one level), the SDK and
 * wallet browser bundles, and the dependency-free SDK modules the page signs with.
 * Anything else is a 404, whatever the path says. `pinFile` (npm run demo: a local pin for a relayer key
 * made on this machine, marked local) is served as /deployment.mjs instead of apps/web/deployment.mjs.
 */
export function staticTable(root = ROOT, { pinFile = null } = {}) {
  const table = new Map();
  const web = join(root, 'apps/web');
  for (const name of readdirSync(web)) {
    const file = join(web, name);
    if (!MIME[extname(name)] || !statSync(file).isFile()) continue;
    // the page's fonts never change under their name: a day in the browser's cache, as the vendor bundles
    table.set(`/${name}`, extname(name) === '.woff2' ? { file, immutable: true } : { file });
  }
  if (table.has('/index.html')) table.set('/', table.get('/index.html'));
  if (pinFile) table.set('/deployment.mjs', { file: pinFile });
  // The UMD bundle defines globalThis.StellarSdk; the shim re-exports it as a module.
  table.set('/vendor/stellar-sdk.min.js', { file: join(root, 'node_modules/@stellar/stellar-sdk/dist/stellar-sdk.min.js'), immutable: true });
  table.set('/sdk/stellar-sdk.mjs', { file: join(web, 'stellar-sdk-shim.mjs') });
  // The Varial wallet's own client, also UMD: defines globalThis.freighterApi (packages/sdk/src/wallet-signer.mjs).
  table.set('/vendor/varial-sdk.min.js', { file: join(root, 'node_modules/@stellar/varial-sdk/build/index.min.js'), immutable: true });
  for (const m of ['circle.mjs', 'deposit-wallet.mjs', 'history.mjs', 'land.mjs', 'measure.mjs', 'message.mjs', 'page.mjs', 'quote.mjs', 'receipt.mjs', 'strkey.mjs', 'wallet-signer.mjs', 'wallet.mjs']) {
    table.set(`/sdk/${m}`, { file: join(root, 'packages/sdk/src', m), rewriteImports: true });
  }
  return table;
}

/**
 * Brotli quality 9: the SDK bundle (about 840 KB) compresses in about 20 ms, once per process (quality 11 took
 * about 0.7 s, all of it on the event loop, for 9% less).
 */
const BROTLI_OPTIONS = { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } };

/**
 * If-None-Match against this file's ETag, by weak comparison (RFC 9110 13.1.2): `W/"x"` matches `"x"` (a CDN that
 * re-encodes a body weakens its ETag), a list matches when any entry does, and `*` matches.
 */
export function etagMatches(header, etag) {
  if (typeof header !== 'string' || !header) return false;
  const want = etag.replace(/^W\//, '');
  return header.split(',').some((t) => {
    const v = t.trim();
    return v === '*' || v.replace(/^W\//, '') === want;
  });
}

function makeStatic(table) {
  const cache = new Map();
  return function serve(req, res, pathname) {
    const entry = table.get(pathname);
    if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) return null;
    const st = statSync(entry.file);
    const key = `${entry.file}|${st.mtimeMs}|${st.size}`;
    let c = cache.get(entry.file);
    if (!c || c.key !== key) {
      let body = readFileSync(entry.file);
      if (entry.rewriteImports) {
        body = Buffer.from(body.toString('utf8').replaceAll("from '@stellar/stellar-sdk'", "from './stellar-sdk.mjs'"));
      }
      c = { key, body, etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 20)}"`, gz: null, br: null };
      cache.set(entry.file, c);
    }
    const type = MIME[extname(entry.file)] ?? 'application/octet-stream';
    const headers = {
      'content-type': type,
      etag: c.etag,
      'cache-control': entry.immutable ? 'public, max-age=86400' : 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      vary: 'accept-encoding',
    };
    if (type.startsWith('text/html')) headers['content-security-policy'] = CSP;
    if (etagMatches(req.headers['if-none-match'], c.etag)) {
      res.writeHead(304, headers);
      res.end();
      return 304;
    }
    let body = c.body;
    const accept = PACKED.has(extname(entry.file)) ? '' : String(req.headers['accept-encoding'] ?? '');
    if (body.length > 1024 && /\bbr\b/.test(accept)) {
      c.br ??= brotliCompressSync(c.body, BROTLI_OPTIONS);
      body = c.br;
      headers['content-encoding'] = 'br';
    } else if (body.length > 1024 && /\bgzip\b/.test(accept)) {
      c.gz ??= gzipSync(c.body, { level: 9 });
      body = c.gz;
      headers['content-encoding'] = 'gzip';
    }
    headers['content-length'] = body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
    return 200;
  };
}

// ---------------------------------------------------------------- the app

/**
 * The two instances from the deployment file, each with the relayer account that sends its landings
 * (landing.relayer, mock_rehearsal.relayer; the top-level relayer when an instance names none). The
 * Circle-bound instance's forwarder id (32 bytes, the value a routed message carries as mintRecipient) is
 * derived from its configuration, so a deployment bound to another forwarder (mainnet's) checks routing
 * against that one.
 */
function instancesFrom(d) {
  for (const [what, c] of [['landing.forwarder', d.landing?.forwarder], ['mock_rehearsal.mock_forwarder', d.mock_rehearsal?.mock_forwarder]]) {
    if (typeof c !== 'string' || !StrKey.isValidContract(c)) throw new Error(`deployments: ${what} is not a C... contract id`);
  }
  for (const [what, g] of [['relayer', d.relayer], ['landing.relayer', d.landing.relayer ?? d.relayer], ['mock_rehearsal.relayer', d.mock_rehearsal.relayer ?? d.relayer]]) {
    if (typeof g !== 'string' || !StrKey.isValidEd25519PublicKey(g)) throw new Error(`deployments: ${what} is not a G... account address`);
  }
  const circleHex = hex(StrKey.decodeContract(d.landing.forwarder));
  return {
    circle: {
      name: 'circle',
      label: "Circle-bound: Circle's testnet USDC and Circle's CctpForwarder",
      relayer: d.landing.relayer ?? d.relayer,
      relayerFrom: d.landing.relayer ? 'landing.relayer' : 'relayer',
      contract: d.landing.contract,
      token: d.landing.usdc_sac,
      asset: d.landing.usdc_asset,
      forwarder: d.landing.forwarder,
      forwarderHex: circleHex,
    },
    rehearsal: {
      name: 'rehearsal',
      label: 'Rehearsal: a test token (TESTUSD) and the repo mock forwarder, attestation = sha256(message). Not Circle.',
      relayer: d.mock_rehearsal.relayer ?? d.relayer,
      relayerFrom: d.mock_rehearsal.relayer ? 'mock_rehearsal.relayer' : 'relayer',
      contract: d.mock_rehearsal.contract,
      token: d.mock_rehearsal.test_token_sac,
      asset: d.mock_rehearsal.test_token_asset,
      forwarder: d.mock_rehearsal.mock_forwarder,
    },
  };
}

/** Horizon account JSON -> its XLM in stroops (null without a native balance). */
function nativeOf(account) {
  const b = (account?.balances ?? []).find((x) => x.asset_type === 'native');
  return b ? parseAmount7(b.balance) : null;
}

/**
 * Everything but the listening socket, so tests can drive it with a fake RPC and Horizon.
 *
 * Each instance (circle, rehearsal) is a lane of its own: its relayer account (`relayerKeypair` signs for
 * the Circle-bound instance, `rehearsalRelayerKeypair` for the rehearsal instance when the deployment gives
 * it its own account; one key serves both when they share one), its send queue with its own sequence
 * number (sender.mjs), its session table, its verification slots and its limits. Nothing one instance's
 * visitors do can hold up the other's landings.
 *
 * Every request first takes a token of its visitor and /48 (door.mjs RequestGuard; past them the key is
 * blocked, and the front door that startRelayer puts in front closes its connections), and an API request a
 * place among its visitor's and /48's requests in progress.
 *
 * A landing is the visitor's that prepared it, whoever submits its session, and its message (the CCTP
 * nonce) waits once, for its owner group (admission: admit, waitingOf). A submission goes: local checks (the
 * entry's form and the recipient's ed25519 signature over the Soroban authorization preimage: no network) ->
 * a slot of its preparer and owner group (SlotGate) -> the enforcing simulation (FairScheduler,
 * VERIFY_CONCURRENCY at a time, fairly between groups) -> the relayer account's XLM and the landing limits
 * (taken here: only an entry that passed every check takes a landing) -> the send queue (one transaction
 * per ledger, fairly between groups; the transaction is valid only up to the signature's expiry) ->
 * accepted by the network: the slot is free and the transaction is polled until its ledger, or until the
 * network is past its ledger bound (NotApplied: nothing landed, nothing charged).
 *
 * `practice`: the practice wallet (practice.mjs), { key (practiceKeyFrom), rpcUrls, ... } or null: off.
 *
 * Returns { handler(req, res), request({ method, path, body, ip, headers }) (the handler without a socket:
 * tests and simulations), sessions, instances, lanes, config, priceSource, costs, balances, limiter,
 * penalties, guard, proxyHops, drain() (SIGTERM: refuse new work, resolve once the landings taken in are
 * answered), draining, landingsInProgress }.
 */
export function createRelayer({
  deployments,
  relayerKeypair,
  rehearsalRelayerKeypair = null,
  rpcServer,
  fetchImpl = globalThis.fetch,
  horizonUrl = HORIZON_TESTNET,
  explorer = EXPLORER_TESTNET,
  now = Date.now,
  sleep = defaultSleep,
  limits: limitOverrides = {},
  sessionTtlMs = 4 * 60_000,
  validForLedgers = VALID_FOR_LEDGERS,
  pollIntervalMs = 2000,
  pollAttempts = 45,
  networkRetries = 3,
  trustProxy = 0,
  maxSessions = MAX_SESSIONS,
  maxSessionsPerClient = MAX_SESSIONS_PER_CLIENT,
  maxSessionsPerGroup = MAX_SESSIONS_PER_GROUP,
  maxInFlightPerClient = MAX_IN_FLIGHT_PER_CLIENT,
  maxInFlightPerGroup = MAX_IN_FLIGHT_PER_GROUP,
  maxWaitingPerGroup = MAX_WAITING_PER_GROUP,
  replaceAfterMs = REPLACE_AFTER_MS,
  verifyConcurrency = VERIFY_CONCURRENCY,
  ledgerMs = LEDGER_MS,
  talRetryMs = TAL_RETRY_MS,
  admissionMarginMs = ADMISSION_MARGIN_MS,
  issuedTtlMs = ISSUED_TTL_MS,
  issuedKey = randomBytes(32),
  limiterMaxKeys = LIMITER_MAX_KEYS,
  logLinesPerMin = LOG_LINES_PER_MIN,
  requestRatePerClient = REQUEST_RATE_PER_CLIENT,
  requestRatePerGroup = REQUEST_RATE_PER_GROUP,
  staticRatePerClient = STATIC_RATE_PER_CLIENT,
  staticRatePerGroup = STATIC_RATE_PER_GROUP,
  inProgressPerClient = IN_PROGRESS_PER_CLIENT,
  inProgressPerGroup = IN_PROGRESS_PER_GROUP,
  autoTopUp = {},
  root = ROOT,
  pinFile = null,
  log = () => {},
  priceSource: priceSourceIn = null,
  xlmUsd = null,
  costHistory,
  budgets: budgetOverrides = {},
  accountCacheMs = ACCOUNT_CACHE_MS,
  txCacheMax = TX_CACHE_MAX,
  txCacheRecords = TX_CACHE_RECORDS,
  preparesInProgressPerGroup = PREPARES_IN_PROGRESS_PER_GROUP,
  rpcRetries = null,
  keeperToken = null,
  practice: practiceOptions = null,
}) {
  if (deployments?.network !== 'testnet' || deployments.passphrase !== Networks.TESTNET) throw new Error('this relayer runs on testnet only');
  const proxyHops = proxyHopsFrom(trustProxy);
  const networkPassphrase = Networks.TESTNET;
  const instances = instancesFrom(deployments);
  const landingContracts = Object.values(instances).map((i) => i.contract);
  const keys = [relayerKeypair, rehearsalRelayerKeypair].filter(Boolean);
  for (const inst of Object.values(instances)) {
    if (!keys.some((k) => k.publicKey() === inst.relayer)) throw new Error(`the relayer key for the ${inst.name} instance does not match deployments ${inst.relayerFrom} ${inst.relayer}`);
  }
  const limits = { ...DEFAULT_LIMITS, ...limitOverrides };
  // pruning keeps every window whole: the longest hourly one, and the day's for the practice buckets that have it
  const { practiceDay, practiceDayPerIp, practiceDayPer48, ...hourly } = limits;
  const longest = (list) => Math.max(...list.map(([, windowMs]) => windowMs));
  const longestWindowMs = longest(Object.values(hourly));
  const dayMs = longest([practiceDay, practiceDayPerIp, practiceDayPer48]);
  const windowOf = (key) => (key.startsWith(PRACTICE_DAY) ? dayMs : longestWindowMs);
  const limiter = new RateLimiter(now, { maxKeys: limiterMaxKeys });
  const requestLog = rateLimitedLog(log, { perMin: logLinesPerMin, now });
  // blocked visitors and groups (the request guard blocks; the front door, startRelayer, closes their connections)
  const penalties = new Penalties({ now, log: rateLimitedLog(log, { perMin: 60, now }) });
  const guard = new RequestGuard({ now, penalties, perClient: requestRatePerClient, perGroup: requestRatePerGroup, staticPerClient: staticRatePerClient, staticPerGroup: staticRatePerGroup, inProgressPerClient, inProgressPerGroup });
  // every request to the services upstream, the relayer's own and its visitors', under a budget per service
  // (upstream.mjs): `ownFetch` is fetch for the relayer's own requests (recent costs, top-ups, the price)
  const budgets = makeBudgets({ now, sleep, log: rateLimitedLog(log, { perMin: 60, now }), overrides: budgetOverrides });
  const ownFetch = budgetedFetch(fetchImpl, [[horizonUrl, budgets.horizon], [HORIZON_MAINNET, budgets.mainnet]]);
  const priceSource = priceSourceIn ?? makePriceSource({ xlmUsd, fetchImpl: ownFetch, now, sleep, log });
  const horizon = makeHorizon({ base: horizonUrl, fetchImpl, sleep, budget: budgets.horizon, log });
  /**
   * An RPC client whose every request waits for its turn and is counted (`via()`: a visitor's Ticket.via(), a
   * landing's, the relayer's own), with read retries when the process has them (startRelayer: rpcRetries).
   */
  const rpcVia = (via, opts = {}) => {
    const counted = budgetedRpc(rpcServer, { budget: budgets.rpc, via, sleep, ...opts });
    return rpcRetries ? withReadRetries(counted, { sleep, ...rpcRetries }) : counted;
  };
  // for landings already signed (checks, sends, polls; the relayer's sequence number): never refused, first in
  // turn, a pause waited out; and the relayer's own (top-ups), refused past the budget
  const ownRpc = rpcVia(() => budgets.rpc.landingVia(), { wait: true });
  const topUpRpc = rpcVia(() => budgets.rpc.ownVia());
  const pageFiles = staticTable(root, { pinFile });
  const serveStatic = makeStatic(pageFiles);
  /** A request for one of the page's files (or /healthz): answered from memory, its tokens from the page buckets. */
  const isPageFile = (method, pathname) => (method === 'GET' || method === 'HEAD') && (pageFiles.has(pathname) || pathname === '/healthz');
  const startedAt = now();
  /**
   * Parts /healthz shows the operator besides its own (startRelayer: the rehearsal keeper's status): name -> () =>
   * value. A visitor's /healthz never carries them (operatorView).
   */
  const healthParts = new Map();
  // the practice wallet (practice.mjs): null without a key, and then nothing below of it exists
  const practice = practiceOptions?.key
    ? makePractice({ network: deployments.network, forwarderHex: instances.circle.forwarderHex, landingContracts, irisBudget: budgets.iris, fetchImpl, now, sleep, log, ...practiceOptions })
    : null;
  if (practice) healthParts.set('practice', () => practice.health({ outside: practiceHeld() }));
  // SIGTERM (startRelayer stop): what is not yet taken in is refused; landings taken in finish
  let draining = false;
  let landingsInProgress = 0; // submissions past the drain check, until answered
  const drainWaiters = [];
  const restarting = () =>
    Object.assign(new HttpError(503, 'Busy', `the relayer is restarting and did not sign or submit a transaction. Try again in ${RESTARTING_RETRY_SEC}s`, { limit: 'restarting', retryAfterSec: RESTARTING_RETRY_SEC }), { nothingSent: true });
  /** Stops taking in new work. Resolves once no landing taken in is left, and no practice burn half sent (at once when there is none). */
  async function drain() {
    draining = true;
    await Promise.all([practice?.drain(), landingsInProgress === 0 ? null : new Promise((r) => drainWaiters.push(r))]);
  }
  function landingTaken() {
    landingsInProgress++;
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      landingsInProgress--;
      if (landingsInProgress === 0) for (const r of drainWaiters.splice(0)) r();
    };
  }
  const landings = new Map(); // hash -> { recipient, instance }: lets /api/tx summarise without query params
  const pacing = new Map(); // group -> its prepares and lower re-quotes in progress (pace)
  const topUpOpts = autoTopUp === false ? null : { everyMs: TOPUP_EVERY_MS, friendbot: undefined, makeKey: undefined, ...autoTopUp };
  /** The top-up and stop thresholds of a relayer account (stroops), at the newest cost of its landings (landingCosts). */
  const levelsOf = (sender) => topUpLevels(sender.balance.perLanding ?? 0n);
  /** Whether a relayer account's XLM, as known, is under its stop threshold: its landings are refused (503 RelayerLow). */
  const isLow = (sender) => sender.balance.stroops !== null && sender.balance.stroops < levelsOf(sender).fail;
  /** What a landing now takes from `sender`'s account: the network fee quoted or declared, and the advance. */
  const landingCosts = (sender, networkFee, advance) => {
    sender.balance.perLanding = BigInt(networkFee) + BigInt(advance);
  };

  // one Sender per relayer account (two instances on one account share its sequence number)
  const senders = new Map();
  const lanes = {};
  for (const inst of Object.values(instances)) {
    let sender = senders.get(inst.relayer);
    if (!sender) {
      const keypair = keys.find((k) => k.publicKey() === inst.relayer);
      sender = new Sender({ keypair, server: ownRpc, now, sleep, ledgerMs, talRetryMs, sendErrors: networkRetries, pollIntervalMs, pollAttempts, log: (m) => log(`${inst.name} sender: ${m}`) });
      senders.set(inst.relayer, sender);
    }
    lanes[inst.name] = {
      name: inst.name,
      inst,
      relayer: inst.relayer,
      sender,
      prepSeq: null, // the relayer's sequence number as last read for a prepare (its simulations ignore it)
      sessions: new SessionTable({ max: maxSessions, perClient: maxSessionsPerClient, perGroup: maxSessionsPerGroup, now, log: (m) => log(`${inst.name}: ${m}`) }),
      gate: new SlotGate({ perClient: maxInFlightPerClient, perGroup: maxInFlightPerGroup }),
      verify: new FairScheduler({ concurrency: verifyConcurrency }),
      verifyMs: null, // moving average of an enforcing simulation's time
      // a message (its bind, the CCTP nonce) submitted, from its checks to its confirmation: one at a time per
      // message; { client, group (its owner: its queue turn), accepted (by the network) }
      inflight: new Map(),
      preparing: new Set(), // { client, group, bind }: prepares and re-quotes admitted and not yet answered
      owners: new Map(), // bind -> the group a waiting message is counted for (waitingOf)
      costs: costHistory ?? makeCostHistory({ horizonUrl, relayer: inst.relayer, contracts: [inst.contract], networkPassphrase, floor: NETWORK_FEE_FLOOR, fetchImpl: ownFetch, now, log: (m) => log(`${inst.name} ${m}`) }),
    };
  }
  const laneOfContract = (c) => Object.values(lanes).find((l) => l.inst.contract === c);
  for (const lane of Object.values(lanes)) lane.capacity = () => capacity(lane); // tests and the log
  /**
   * Landings already prepared that may still ask the RPC: open sessions not yet submitted and submissions not yet
   * confirmed, both instances. Each may make about LANDING_RPC_AFTER requests (its group was charged them at
   * prepare), so admission keeps that room for them.
   */
  function preparedLandings() {
    let n = 0;
    const t = now();
    for (const lane of Object.values(lanes)) {
      n += lane.inflight.size;
      for (const x of lane.sessions.map.values()) if (!x.used && !x.inFlight && x.expiresAt > t) n++;
    }
    return n;
  }
  /** Open sessions (not submitted) of `group`, both instances. */
  function openSessionsOf(group) {
    let n = 0;
    const t = now();
    for (const lane of Object.values(lanes)) {
      for (const id of lane.sessions.byGroup.get(group) ?? []) {
        const x = lane.sessions.map.get(id);
        if (x && !x.used && !x.inFlight && x.expiresAt > t) n++;
      }
    }
    return n;
  }
  budgets.rpc.outstanding = () => preparedLandings() * LANDING_RPC_AFTER;
  budgets.rpc.outstandingOf = (group) => openSessionsOf(group) * LANDING_RPC_AFTER;

  /**
   * The RPC client of one prepare (or re-quote) of `lane`: every request goes as `via()` says (its Ticket), except
   * the relayer's sequence number, which its recording simulations ignore: the send queue's, else the one read
   * for an earlier prepare, else read once (as a landing's request).
   */
  function prepRpc(lane, ticketVia) {
    const via = rpcVia(ticketVia, { visitor: true });
    return new Proxy(via, {
      get(target, prop) {
        if (prop === 'getAccount') {
          return async (g) => {
            if (g !== lane.relayer) return target.getAccount(g);
            const seq = lane.sender.seq ?? lane.prepSeq;
            if (seq !== null) return new Account(g, String(seq));
            const a = await ownRpc.getAccount(g);
            lane.prepSeq = BigInt(a.sequenceNumber());
            return a;
          };
        }
        return Reflect.get(target, prop, target);
      },
    });
  }

  const config = {
    network: 'testnet',
    networkPassphrase,
    relayer: instances.circle.relayer,
    explorer,
    instances: Object.fromEntries(
      Object.values(instances).map((i) => [
        i.name,
        { label: i.label, relayer: i.relayer, contract: i.contract, token: i.token, asset: i.asset, forwarder: i.forwarder, ...(i.forwarderHex ? { forwarderHex: i.forwarderHex } : {}) },
      ]),
    ),
    feePolicy: {
      min7: FEE_MIN7,
      bps: FEE_BPS,
      networkFee:
        "quoted per landing: max(floor, an eighth of the estimate, 1.25 x the upper median of the fees declared by the relayer's last 10 landings on that contract from the same CCTP source domain within 6 hours (with fewer than 3, the lower of that and the contract-wide median; with none, the contract-wide median); only landings count, never a refused ask), capped by the estimate, the recording simulation's resource fee x 1.2 plus the inclusion fee and 1 KB of disk-read padding, and never above what a wallet checking those landings accepts while that covers the cost and the eighth; never more than a transaction can declare (429.4967295 XLM); re-quoted, at most twice, when the signed landing asks more, at ceil(1.25 x the resource fee it asked) plus the inclusion fee and padding (never the recent cost; lowered to what a wallet checking those landings accepts while that covers the ask). A wallet measures the signed landing itself on the public RPC and accepts up to 1.5 x its resource fee plus the inclusion fee and padding; when the quote is above that, the wallet drops its signature and the landing is re-quoted once at ceil(1.25 x the measured resource fee) plus the inclusion fee and padding (no floor), 3 re-quotes in all",
      networkFeeFloorStroops: NETWORK_FEE_FLOOR,
      recentLandings: RECENT_LANDINGS,
      recentWindowSec: COST_WINDOW_MS / 1000,
      minDomainLandings: MIN_DOMAIN_LANDINGS,
      recentCostPercent: RECENT_COST_PERCENT,
      recordingDivisor: RECORDING_DIVISOR,
      pageCapPercent: PAGE_CAP_PERCENT,
      pageMeasurePercent: PAGE_MEASURE_PERCENT,
      maxRequotes: MAX_REQUOTES,
      maxDownRequotes: MAX_DOWN_REQUOTES,
      maxTotalRequotes: MAX_TOTAL_REQUOTES,
      text: FEE_POLICY_TEXT,
    },
    rehearsalAmount6: REHEARSAL_AMOUNT6,
    rehearsal: { defaultAmount6: REHEARSAL_AMOUNT6, minAmount6: REHEARSAL_MIN_AMOUNT6, maxAmount6: REHEARSAL_MAX_AMOUNT6 },
    validForLedgers,
    sessionTtlSec: Math.floor(sessionTtlMs / 1000),
    limits: {
      landingsPerHourPerIp: limits.landPerIp[0],
      landingsPerHourPer48: limits.landPer48[0],
      landingsPerHourPerInstance: limits.landGlobal[0],
      refusalsPerHourPerIp: limits.refusedPerIp[0],
      refusalsPerHourPer48: limits.refusedPer48[0],
      openSessionsPerIp: maxSessionsPerClient,
      openSessionsPer48: maxSessionsPerGroup,
      waitingPerGroup: maxWaitingPerGroup,
      ipv6Prefix: 64,
      groupPrefix: 48,
      text:
        `${limits.landPerIp[0]} landings an hour per visitor (an IPv4 address, or an IPv6 /64), ${limits.landPer48[0]} per IPv6 /48, and ${limits.landGlobal[0]} an hour per instance for everyone together, ` +
        `counted only for landings sent: a refused submission costs no landing. At most ${maxWaitingPerGroup} landings waiting per network at once. Each instance sends from its own relayer account, one transaction per ledger, taking networks in turn` +
        (practice
          ? `. Real Circle transfers from this demo's wallet: ${limits.practicePerIp[0]} an hour and ${limits.practiceDayPerIp[0]} a day per visitor, ${limits.practicePer48[0]} an hour and ${limits.practiceDayPer48[0]} a day per IPv6 /48, ${limits.practiceGlobal[0]} an hour and ${limits.practiceDay[0]} a day for everyone together, counted only for transfers made`
          : ''),
    },
    // what the relayer asks of testnet Horizon and the RPC in an hour (upstream.mjs)
    upstream: {
      ...Object.fromEntries(['horizon', 'rpc', ...(practice ? ['iris'] : [])].map((k) => [k, { perHour: budgets[k].perHour, visitors: budgets[k].visitorCap, perGroup: budgets[k].perGroup, perSec: budgets[k].perSec, burst: budgets[k].burst, maxInFlight: budgets[k].maxInFlight }])),
      text: upstreamText(budgets),
    },
  };

  // ------------------------------------------------------------ Horizon reads, cached

  const accountCache = new Map(); // G -> { at, account (Horizon JSON, or null for a 404) }, oldest first
  // group|G -> the lookup in progress: concurrent lookups of one account by one group share it (not across
  // groups: a lookup runs on its group's ticket, and its refusal is that group's, not another's)
  const accountReads = new Map();
  const txCache = new Map(); // hash -> the effect records summarizeEffects reads (trimmed), least recently used first
  let txRecordsKept = 0;

  /**
   * The account `g` as Horizon has it, described for each instance (describeAccount). Reused for accountCacheMs
   * (a few seconds) after Horizon answered; otherwise one lookup, each attempt waiting for its turn as `via` says
   * (a visitor's Ticket.via(): the request is charged to its group, and may be refused before it is made).
   */
  async function loadAccount(g, { via, after } = {}) {
    const t = now();
    const c = accountCache.get(g);
    if (c && t - c.at < accountCacheMs) return describeAccount(g, c.account, instances);
    const key = `${via?.group ?? ''}|${g}`;
    let read = accountReads.get(key);
    if (!read) {
      read = horizon(`/accounts/${g}`, { via, after })
        .then((r) => {
          const account = r.status === 404 ? null : r.body;
          if (accountCacheMs > 0) {
            accountCache.delete(g);
            accountCache.set(g, { at: now(), account });
            // all have the same lifetime: the oldest are first
            for (const [k, v] of accountCache) {
              if (accountCache.size <= ACCOUNT_CACHE_MAX && now() - v.at < accountCacheMs) break;
              accountCache.delete(k);
            }
          }
          return account;
        })
        .finally(() => accountReads.delete(key));
      accountReads.set(key, read);
    }
    return describeAccount(g, await read, instances);
  }
  /** What summarizeEffects reads of an effect record (Horizon's records carry links and more: not kept). */
  const TX_FIELDS = ['type', 'account', 'asset_type', 'asset_code', 'asset_issuer', 'amount', 'starting_balance', 'contract'];
  const trimEffect = (r) => Object.fromEntries(TX_FIELDS.filter((k) => typeof r?.[k] === 'string').map((k) => [k, r[k].slice(0, 120)]));
  /** Keeps `hash`'s effects (most recent last); the least recently read go past txCacheMax transactions or txCacheRecords records. */
  function cacheTx(hash, list) {
    const old = txCache.get(hash);
    if (old) txRecordsKept -= old.length;
    txCache.delete(hash);
    txCache.set(hash, list);
    txRecordsKept += list.length;
    while (txCache.size > txCacheMax || txRecordsKept > txCacheRecords) {
      const [k, v] = txCache.entries().next().value;
      txCache.delete(k);
      txRecordsKept -= v.length;
    }
  }
  /** Whether `g` would come from the cache now. */
  const accountCached = (g) => {
    const c = accountCache.get(g);
    return Boolean(c && now() - c.at < accountCacheMs);
  };

  // ------------------------------------------------------------ rehearsal messages (stateless)

  /** 6 bytes issue time (ms) + 6 random + the first 20 bytes of HMAC-SHA256(key, tag || those 12 || recipient || amount). */
  function issuedMac(head, recipient, amount6) {
    return createHmac('sha256', issuedKey).update('rehearsal-v1|').update(head).update(`|${recipient}|${BigInt(amount6)}`).digest().subarray(0, 20);
  }
  function issuedNonce(recipient, amount6) {
    const head = Buffer.alloc(12);
    head.writeUIntBE(Math.max(0, Math.floor(now())), 0, 6);
    randomBytes(6).copy(head, 6);
    return hex(Buffer.concat([head, issuedMac(head, recipient, amount6)]));
  }
  /** Whether this relayer process issued the rehearsal message `parsed` (parseMessage) less than issuedTtlMs ago. */
  function wasIssued(parsed) {
    const n = Buffer.from(parsed.nonce, 'hex');
    if (n.length !== 32) return false;
    const head = n.subarray(0, 12);
    if (!timingSafeEqual(n.subarray(12), issuedMac(head, parsed.recipient, parsed.amount6))) return false;
    const at = head.readUIntBE(0, 6);
    const t = now();
    return at <= t + 60_000 && t - at < issuedTtlMs;
  }

  // ------------------------------------------------------------ limits

  /** [bucket, key, limit, what] for a visitor and, when it is not its own group (IPv6), its /48. */
  const perVisitor = (bucket, inst, client, group, [one, perGroup], [whatOne, whatGroup]) => {
    const scope = inst ? `${inst}:` : '';
    const out = [[bucket, `${scope}${client}`, one, whatOne]];
    if (group !== client) out.push([`${bucket}48`, `${scope}${group}`, perGroup, whatGroup]);
    return out;
  };
  /** The limits a landing of `instName` by `client` is sent under, as RateLimiter.takeAll takes them. */
  const landBuckets = (instName, client, group) => [
    ...perVisitor('land', instName, client, group, [limits.landPerIp, limits.landPer48], [
      `this address has had ${limits.landPerIp[0]} landings in the last hour, the most per visitor (an IPv4 address or an IPv6 /64)`,
      `this network (${group}) has had ${limits.landPer48[0]} landings in the last hour, the most per IPv6 /48`,
    ]),
    [`land:${instName}`, '*', limits.landGlobal, `the relayer has sent ${limits.landGlobal[0]} ${instName} landings in the last hour for all visitors together, its limit for that instance`],
  ];
  const refusedBuckets = (instName, client, group) =>
    perVisitor('refused', instName, client, group, [limits.refusedPerIp, limits.refusedPer48], [
      `this address had ${limits.refusedPerIp[0]} submissions refused or re-quoted in the last hour, the most per visitor`,
      `this network (${group}) had ${limits.refusedPer48[0]} submissions refused or re-quoted in the last hour, the most per IPv6 /48`,
    ]);
  const badSubmitBuckets = (client, group) =>
    perVisitor('badsubmit', null, client, group, [limits.badSubmitPerIp, limits.badSubmitPer48], [
      `this address sent ${limits.badSubmitPerIp[0]} submissions in the last hour that named no open landing or were malformed, the most per visitor`,
      `this network (${group}) sent ${limits.badSubmitPer48[0]} submissions in the last hour that named no open landing or were malformed, the most per IPv6 /48`,
    ]);
  const prepareBuckets = (instName, client, group) =>
    perVisitor('prepare', instName, client, group, [limits.preparePerIp, limits.preparePer48], [`too many landings prepared from this address (${limits.preparePerIp[0]} an hour)`, `too many landings prepared from this network (${group}: ${limits.preparePer48[0]} an hour)`]);
  /** The limits a practice transfer is made under. */
  const practiceBuckets = (client, group) => [
    ...perVisitor('practice', null, client, group, [limits.practicePerIp, limits.practicePer48], [
      `this address has had ${limits.practicePerIp[0]} practice transfers in the last hour, the most per visitor`,
      `this network (${group}) has had ${limits.practicePer48[0]} practice transfers in the last hour, the most per IPv6 /48`,
    ]),
    ...perVisitor(PRACTICE_OWN_DAY, null, client, group, [limits.practiceDayPerIp, limits.practiceDayPer48], [
      `this address has had ${limits.practiceDayPerIp[0]} practice transfers in the last day, the most per visitor`,
      `this network (${group}) has had ${limits.practiceDayPer48[0]} practice transfers in the last day, the most per IPv6 /48`,
    ]),
    [PRACTICE_HOUR, '*', limits.practiceGlobal, `the demo has made ${limits.practiceGlobal[0]} practice transfers in the last hour for all visitors together, its limit`],
    [PRACTICE_DAY, '*', limits.practiceDay, `the demo has made ${limits.practiceDay[0]} practice transfers in the last day for all visitors together, its limit`],
  ];
  /**
   * Why nobody gets a practice transfer now, whatever its wallet holds, or null: 'low' (the Circle relayer's XLM: what is
   * burned now could not be landed), 'limit' (everyone together has used up the hour's or the day's).
   */
  const practiceHeld = () => (isLow(lanes.circle.sender) ? 'low' : limiter.full(PRACTICE_HOUR, '*', limits.practiceGlobal) || limiter.full(PRACTICE_DAY, '*', limits.practiceDay) ? 'limit' : null);
  const readBuckets = (client, group) =>
    perVisitor('read', null, client, group, [limits.readPerIp, limits.readPer48], [`too many account and transaction reads from this address (${limits.readPerIp[0]} an hour)`, `too many account and transaction reads from this network (${group}: ${limits.readPer48[0]} an hour)`]);
  /**
   * A visitor's read: its read tokens, then, unless `cached`, one testnet Horizon request admitted on the upstream
   * budget for its group (a cached read reserves nothing: should the cache no longer answer when it reads, its
   * request is admitted then). Told 503 Busy for the upstream budget or its turn, its read tokens go back.
   * Returns `read(ticket)`'s answer.
   */
  async function visitorRead(ip, cached, read) {
    const group = groupOf(ip);
    const buckets = readBuckets(ip, group);
    limiter.takeAll(buckets);
    let ticket = null;
    try {
      ticket = cached ? budgets.horizon.ticket(group, 'nothing was read') : budgets.horizon.admit(group, 1, 'nothing was read');
      return await read(ticket);
    } catch (e) {
      if (upstreamBusy(e)) for (const [bucket, key] of buckets) limiter.unhit(bucket, key);
      throw e;
    } finally {
      ticket?.done();
    }
  }
  const withAfter = (e, after) => {
    if (e instanceof HttpError) e.message = `${e.message.replace(/; try again in (\d+)s$/, '')}: ${after}; try again in ${e.extra.retryAfterSec}s`;
    return e;
  };

  /**
   * 503 RelayerLow when the relayer account's XLM, as known, is under its stop threshold (levelsOf), or, for a landing
   * about to be sent (`needs`, stroops), would not pay for it and for the landings already queued ahead of it.
   */
  function assertFunded(lane, after, needs = null) {
    const b = lane.sender.balance;
    const { fail } = levelsOf(lane.sender);
    const ahead = BigInt(lane.sender.queue.size + lane.sender.queue.running);
    const least = needs !== null && needs * (ahead + 1n) > fail ? needs * (ahead + 1n) : fail;
    if (b.stroops !== null && b.stroops < least) {
      maybeTopUp(lane.sender);
      throw new HttpError(
        503,
        'RelayerLow',
        `the ${lane.name} relayer account holds ${format7(b.stroops)} XLM, under ${format7(least).replace(/\.?0+$/, '')} XLM: its landings are paused until it is topped up (on testnet the relayer does that itself with Friendbot); ${after}; try again in 600s`,
        { retryAfterSec: 600, limit: 'balance' },
      );
    }
  }

  /**
   * Whether a landing of `lane` by `client` could be sent now: the relayer account's XLM, every landing limit
   * and the client's refusal limits are checked, nothing is taken (503 / 429 otherwise). Run before anything
   * is offered for signing and before a submission is simulated; the landing limits are taken only when the
   * entry joins the send queue.
   */
  function assertCanLand(lane, client, group, after) {
    assertFunded(lane, after);
    checkAll([...landBuckets(lane.name, client, group), ...refusedBuckets(lane.name, client, group), ...badSubmitBuckets(client, group)], after);
  }
  /** limiter.check of every [bucket, key, limit, what]; a 429 says `after` (what was not done). */
  function checkAll(list, after) {
    try {
      for (const [bucket, key, limit, what] of list) limiter.check(bucket, key, limit, what);
    } catch (e) {
      throw withAfter(e, after);
    }
  }

  /**
   * The messages waiting on this lane, each counted once, for one group. A message waits while it is being
   * prepared (a prepare or re-quote admitted and not yet answered), has an open session not yet submitted (it
   * may be signed and submitted within the session lifetime) or has a submission between its checks and the
   * network accepting it. It is counted for its owner: the group that first prepared it while it was not
   * waiting (lane.owners, kept while it waits). However many sessions or visitors a message has, it can be in
   * the send queue once at a time (lane.inflight), in its owner's turn; so the queue never holds more landings
   * than the messages counted here, and never more groups than the owners counted here.
   * `self`: a registered prepare (enter) not to count (admission's second look at it). Returns { pending:
   * Map(group -> messages it owns), live: Map(bind -> references) }; drops the owners of messages no longer
   * waiting (never `self`'s).
   */
  function waitingOf(lane, { self = null } = {}) {
    lane.sessions.prune();
    const t = now();
    const live = new Map();
    const touch = (bind, group) => {
      live.set(bind, (live.get(bind) ?? 0) + 1);
      if (!lane.owners.has(bind)) lane.owners.set(bind, group);
    };
    for (const [bind, f] of lane.inflight) if (!f.accepted) touch(bind, f.group);
    for (const x of lane.sessions.map.values()) if (!x.used && !x.inFlight && x.expiresAt > t) touch(x.bind, x.group);
    for (const p of lane.preparing) if (p !== self) touch(p.bind, p.group);
    for (const bind of lane.owners.keys()) if (!live.has(bind) && bind !== self?.bind) lane.owners.delete(bind);
    const pending = new Map();
    for (const bind of live.keys()) {
      const g = lane.owners.get(bind);
      pending.set(g, (pending.get(g) ?? 0) + 1);
    }
    return { pending, live };
  }
  /** The group a waiting message is counted for (its queue turn): its owner, else `fallback`. */
  const ownerOf = (lane, bind, fallback) => lane.owners.get(bind) ?? fallback;

  /**
   * How many groups this lane may have landings waiting from, so that every landing admitted now is sent before
   * its signature expires, whoever comes later, while sends and checks take what they were measured to take
   * (the sender's estimateMs and verifyMs follow them; a landing the network then slows past its window is
   * refused unsent, ExpiredInQueue, or dropped by its ledger bounds, NotApplied). The send queue and verification take groups round-robin in the
   * order they joined (fair.mjs FairScheduler), so a landing that is its group's k-th waiting waits at most k
   * rounds, and a round of G groups is at most G sends (about a ledger each: the sender's estimateMs) and
   * G / verifyConcurrency + 1 enforcing simulations (verifyMs). With k at most maxWaitingPerGroup (K), after up
   * to the session lifetime to sign and submit and the margin:
   *     K x (G x send + (G / verifyConcurrency + 1) x verify) + sessionTtl + margin <= signature window
   * A group that comes later joins only while fewer than G have landings waiting, so G bounds every group that
   * can be in a round with this landing, early or late; nothing about earlier hours counts.
   */
  function capacity(lane) {
    const send = lane.sender.estimateMs();
    const verify = Math.max(1000, Math.round(lane.verifyMs ?? 1000));
    const perRound = (validForLedgers * ledgerMs - sessionTtlMs - admissionMarginMs) / maxWaitingPerGroup - verify;
    return { groups: Math.max(0, Math.floor(perRound / (send + verify / verifyConcurrency))), send, verify };
  }

  /**
   * Admission control, before anything is signed: whether the landing of message `bind` that `client` (in
   * `group`) prepares now can be sent before its signature expires (capacity). A message already waiting
   * adds nothing to send (it is counted once, for its owner, and sent in its owner's turn): admitted. A new
   * message makes `group` its owner, so: the group may own fewer than maxWaitingPerGroup waiting messages (past
   * it the visitor's own oldest unsubmitted session whose message nobody else holds, open for replaceAfterMs or
   * more, is replaced now: a page that asked again has left it; otherwise 503 Busy for this group only, with when
   * to ask again), and a group owning none joins only while fewer than capacity().groups groups own one
   * (otherwise 503 Busy, with when to ask again).
   * Asked twice per prepare. First before anything is simulated: it only says whether there is room (nothing is
   * dropped), and the caller registers the prepare (enter) in the same turn, so the next admission counts it.
   * Then, with `self` (that registration, not counted), right before the new session is added: the sessions it
   * replaces (returned) are dropped only then, so a prepare that fails drops none, and a session submitted in the
   * meantime is not dropped but makes this one 503 instead.
   */
  function admit(lane, client, group, bind, { self = null } = {}) {
    const { pending, live } = waitingOf(lane, { self });
    if (live.has(bind)) return [];
    const { groups: most, send, verify } = capacity(lane);
    const t = now();
    let mine = pending.get(group) ?? 0;
    const evict = [];
    const young = []; // ms until a session of the visitor's own may be replaced
    for (const id of mine >= maxWaitingPerGroup ? lane.sessions.waitingOf(client) : []) {
      if (mine - evict.length < maxWaitingPerGroup) break;
      const x = lane.sessions.map.get(id);
      if (lane.owners.get(x.bind) !== group || live.get(x.bind) !== 1) continue; // its message waits on another way too
      const age = t - x.createdAt;
      if (age < replaceAfterMs) {
        young.push(replaceAfterMs - age);
        continue;
      }
      evict.push(id);
    }
    mine -= evict.length;
    const secs = (ms) => Math.min(300, Math.max(5, Math.ceil(ms / 1000)));
    const expiries = (g) => {
      const out = [];
      for (const x of lane.sessions.map.values()) if (!x.inFlight && !x.used && (g === null || lane.owners.get(x.bind) === g)) out.push(x.expiresAt - t);
      return out;
    };
    if (mine >= maxWaitingPerGroup) {
      // when one of this group's own landings leaves: sent (its turn comes within the queue's waiting groups) or expired
      const inFlight = [...lane.inflight.values()].some((f) => f.group === group && !f.accepted) ? [(lane.sender.queue.groups + 1) * send + verify] : [];
      const retryAfterSec = secs(Math.min(...inFlight, ...young, ...expiries(group), 300_000));
      const who = group === client ? 'this address' : `this network (${group})`;
      throw new HttpError(
        503,
        'Busy',
        `${who} already has ${mine} landings waiting on the ${lane.name} instance, the most at once: nothing to sign yet; try again in ${retryAfterSec}s`,
        { retryAfterSec, limit: 'group', waiting: mine },
      );
    }
    const others = pending.size - (pending.has(group) ? 1 : 0);
    if (mine === 0 && others >= most) {
      // when a group may leave: about a round of the queue (sessions just prepared are signed and sent within
      // it), or the next open session expiring, whichever is sooner
      const retryAfterSec = secs(Math.min((lane.sender.queue.groups + 1) * send, ...expiries(null)));
      throw new HttpError(
        503,
        'Busy',
        most > 0
          ? `the ${lane.name} relayer has landings waiting from ${others} networks, as many as it can be sure of sending before a signature made now expires (one landing a ledger, networks in turn): nothing to sign yet; try again in ${retryAfterSec}s`
          : `the ${lane.name} relayer cannot be sure of sending any landing before a signature made now expires (its sends take ${Math.round(send / 1000)}s each and its checks ${Math.round(verify / 1000)}s): nothing to sign yet; try again in ${retryAfterSec}s`,
        { retryAfterSec, limit: 'queue', networks: others, most },
      );
    }
    if (self) lane.owners.set(bind, group); // nothing else waits for this message: it is this group's
    return evict;
  }
  /** Drops the sessions admit() said to (the visitor's own, not yet submitted). */
  function evictOwn(lane, evict) {
    for (const id of evict) {
      const x = lane.sessions.map.get(id);
      if (!x || x.used || x.inFlight) continue;
      lane.sessions.delete(id);
      log(`${lane.name}: session of ${x.client} replaced by its newer prepare (at most ${maxWaitingPerGroup} landings waiting per network)`);
    }
  }
  /**
   * Registers a prepare (`fresh`: admission looks at it again after its simulations) or a re-quote (its message
   * keeps its place) of message `bind` for `client` in `group` as waiting, in the turn it was admitted: a
   * message nobody has waiting is owned by `group` from here. Returns the entry, with leave() (once its session
   * is in the table, where it is counted from then on, or when it failed).
   */
  function enter(lane, { client, group, bind, fresh = false }) {
    const entry = { client, group, bind, fresh, leave: () => lane.preparing.delete(entry) };
    lane.preparing.add(entry);
    if (!lane.owners.has(bind)) lane.owners.set(bind, group);
    return entry;
  }
  /** The message key a prepare is counted under: the CCTP nonce (bytes 12-44), or a key of its own when there is none. */
  function bindOf(messageHex) {
    return messageHex.length >= 2 * (NONCE_OFF + 32) ? messageHex.slice(2 * NONCE_OFF, 2 * (NONCE_OFF + 32)) : `?${randomBytes(9).toString('base64url')}`;
  }

  function requireG(g, what = 'address') {
    if (typeof g !== 'string' || !StrKey.isValidEd25519PublicKey(g)) throw new HttpError(400, 'BadAddress', `${what} must be a G... account address`);
    return g;
  }

  // ------------------------------------------------------------ the relayer accounts' XLM

  /**
   * Reads every relayer account's XLM from Horizon; under its top-up threshold (levelsOf) on testnet, tops it up (a
   * fresh Friendbot account merged in: scripts/topup.mjs topUp), at most once every topUpOpts.everyMs per account.
   * Under its stop threshold its instances refuse landings (503 RelayerLow) until the balance is read above it.
   */
  async function readBalance(sender) {
    try {
      const r = await horizon(`/accounts/${sender.relayer}`);
      sender.balance.stroops = r.status === 404 ? null : nativeOf(r.body);
      sender.balance.readAt = now();
      sender.balance.error = r.status === 404 ? 'no account on Horizon' : null;
    } catch (e) {
      sender.balance.error = e.message;
      log(`balance of ${sender.relayer}: not read (${e.message})`);
    }
    maybeTopUp(sender);
    return sender.balance.stroops;
  }
  function maybeTopUp(sender) {
    const b = sender.balance;
    const { warn } = levelsOf(sender);
    if (!topUpOpts || b.stroops === null || b.stroops >= warn || b.topping) return;
    if (b.topUpAt !== null && now() - b.topUpAt < topUpOpts.everyMs) return;
    b.topUpAt = now();
    log(`relayer ${sender.relayer} holds ${format7(b.stroops)} XLM, under ${format7(warn).replace(/\.?0+$/, '')}: topping up with a fresh Friendbot account (testnet)`);
    b.topping = topUp({
      relayer: sender.relayer,
      horizonUrl,
      ...(topUpOpts.friendbot ? { friendbot: topUpOpts.friendbot } : {}),
      fetchImpl: ownFetch,
      server: topUpRpc,
      ...(topUpOpts.makeKey ? { makeKey: topUpOpts.makeKey } : {}),
      sleep,
      log: (m) => log(`top-up ${sender.relayer.slice(0, 6)}: ${m}`),
    })
      .then(async (r) => {
        b.topUps = (b.topUps ?? 0) + 1;
        log(`top-up ${sender.relayer.slice(0, 6)}: merged in ledger ${r.ledger}, transaction ${r.hash}`);
        b.topping = null;
        await readBalance(sender);
      })
      .catch((e) => {
        log(`top-up ${sender.relayer.slice(0, 6)} failed: ${e.message} (tried again in ${Math.round(topUpOpts.everyMs / 60_000)} minutes)`);
      })
      .finally(() => {
        b.topping = null;
      });
  }
  const balances = {
    refresh: () => Promise.all([...senders.values()].map(readBalance)),
    /** { relayer: { xlm, readAt, topping, topUps, paused } } */
    state: () =>
      Object.fromEntries(
        [...senders.values()].map((s) => [
          s.relayer,
          { stroops: s.balance.stroops, readAt: s.balance.readAt, error: s.balance.error ?? null, topping: Boolean(s.balance.topping), topUps: s.balance.topUps ?? 0, paused: isLow(s) },
        ]),
      ),
    /** Resolves when no top-up is running (tests). */
    settled: () => Promise.all([...senders.values()].map((s) => s.balance.topping ?? null)),
  };

  // ------------------------------------------------------------ what the rehearsal keeper looks at

  /**
   * Why admission is near one of its limits, in words, or null: on either instance, the groups with landings
   * waiting at half of what it can send in time (capacity), the open sessions at 90% of their table or the
   * landings of the last hour at 90% of the instance's limit; any upstream budget paused after a 429, or at 90%
   * of its hour (all requests, or what visitors used, hold and are owed); the limiter's table at 90%.
   */
  function nearLimit() {
    for (const lane of Object.values(lanes)) {
      const { pending } = waitingOf(lane);
      const { groups } = capacity(lane);
      if (pending.size + 1 > Math.floor(groups / 2)) return `${lane.name}: ${pending.size} groups have landings waiting, of the ${groups} it can send in time`;
      if (lane.sessions.size >= 0.9 * maxSessions) return `${lane.name}: ${lane.sessions.size} open sessions, of at most ${maxSessions}`;
      const landed = limiter.used(`land:${lane.name}`, '*', limits.landGlobal[1]);
      if (landed >= 0.9 * limits.landGlobal[0]) return `${lane.name}: ${landed} landings in the last hour, of at most ${limits.landGlobal[0]}`;
    }
    for (const b of Object.values(budgets)) {
      if (b.pausedMs() > 0) return `${b.label} asked the relayer to slow down`;
      if (b.used() >= 0.9 * b.perHour) return `${b.used()} ${b.label} requests in the last hour, of ${b.perHour}`;
      const visitors = b.visitorUsed() + b.held + b.outstanding();
      if (b.visitorCap > 0 && visitors >= 0.9 * b.visitorCap) return `${visitors} of the ${b.visitorCap} ${b.label} requests for visitors used, held or owed`;
    }
    if (limiter.hits.size >= 0.9 * limiterMaxKeys) return `the limiter counts ${limiter.hits.size} keys, of at most ${limiterMaxKeys}`;
    return null;
  }

  /**
   * What the rehearsal keeper (keeper.mjs) looks at before it lands one rehearsal of its own, from memory (the
   * newest landing reads Horizon only when the cost history is due, as a quote does):
   *   draining;
   *   work: visitor work on either instance: prepares and lower re-quotes in progress, open sessions not submitted
   *         (not the keeper's own: one left by a failed landing of its own only expires), landings submitted and
   *         not yet confirmed, sends and enforcing checks queued or running, submissions being taken in, other API
   *         requests in progress; `total`;
   *   near: nearLimit();
   *   balance: the rehearsal relayer's XLM { stroops (null: not read, or no account), warnStroops (its top-up threshold),
   *            topping, error (why the last read gave no balance, or null) };
   *   newest: the newest landing on the rehearsal contract (makeCostHistory newest), null when unknown.
   */
  async function keeperView() {
    const t = now();
    const work = { preparing: 0, open: 0, submitted: 0, queued: 0, taking: landingsInProgress, requests: 0 };
    for (const lane of Object.values(lanes)) {
      work.preparing += lane.preparing.size;
      for (const x of lane.sessions.map.values()) if (!x.used && !x.inFlight && x.expiresAt > t && x.client !== KEEPER_CLIENT) work.open++;
      work.submitted += lane.inflight.size;
      work.queued += lane.sender.queue.size + lane.sender.queue.running + lane.verify.size + lane.verify.running;
    }
    for (const [k, n] of guard.busy) if (k !== KEEPER_CLIENT && k !== groupOf(KEEPER_CLIENT)) work.requests += n;
    work.total = work.preparing + work.open + work.submitted + work.queued + work.taking + work.requests;
    const lane = lanes.rehearsal;
    const b = lane?.sender.balance ?? null;
    let newest = null;
    if (lane && typeof lane.costs.newest === 'function') newest = await lane.costs.newest(lane.inst.contract);
    return {
      draining,
      work,
      near: nearLimit(),
      balance: { stroops: b?.stroops ?? null, warnStroops: lane ? levelsOf(lane.sender).warn : null, topping: Boolean(b?.topping), error: b?.error ?? null },
      newest,
    };
  }

  // ------------------------------------------------------------ routes

  async function getAccount(g, ip) {
    requireG(g);
    const body = await visitorRead(ip, accountCached(g), (ticket) => loadAccount(g, { via: ticket.via(), after: 'nothing was read' }));
    return { status: 200, body };
  }

  function rehearsalMessage(body, ip) {
    const recipient = requireG(body.recipient, 'recipient');
    const amount6 = parseRehearsalAmount6(body.amount);
    const group = groupOf(ip);
    limiter.takeAll(perVisitor('rehearsal', null, ip, group, [limits.rehearsalPerIp, limits.rehearsalPer48], [`too many rehearsal messages for this address (${limits.rehearsalPerIp[0]} an hour)`, `too many rehearsal messages for this network (${group}: ${limits.rehearsalPer48[0]} an hour)`]));
    const nonce = issuedNonce(recipient, amount6);
    const msg = buildMessage({ nonce, recipient, amount6 });
    const parsed = parseMessage(msg);
    const attestationHex = createHash('sha256').update(msg).digest('hex');
    return {
      status: 200,
      body: {
        rehearsal: true,
        instance: 'rehearsal',
        label: instances.rehearsal.label,
        recipient,
        nonce,
        amount6,
        arrival7: parsed.arrival7,
        asset: instances.rehearsal.asset,
        messageHex: hex(msg),
        attestationHex,
      },
    };
  }

  /**
   * This visitor's open session of the same message (and attestation) on `lane`, made by a prepare (not re-quoted
   * on a measurement), still good for REPLAY_MIN_LEFT_MS or more and not submitted: its prepare answer again (a
   * page asking twice, a retry). Nothing is asked upstream, no prepare is counted and no session is added. Only
   * the visitor that prepared it is given it: a session id lets its holder submit or re-quote it.
   */
  function replay(lane, client, bind, messageHex, attestationHex) {
    const t = now();
    for (const id of lane.sessions.waitingOf(client)) {
      const x = lane.sessions.map.get(id);
      if (!x.answer || x.requotes || x.down || x.bind !== bind || x.prep.messageHex !== messageHex || x.prep.attestationHex !== attestationHex) continue;
      if (x.expiresAt - t < REPLAY_MIN_LEFT_MS) continue;
      // a rehearsal message is landed only for an hour after this relayer issued it
      if (lane.name === 'rehearsal' && !wasIssued(parseMessage(messageHex))) return null;
      return { status: 200, body: { ...x.answer, expiresInSec: Math.floor((x.expiresAt - t) / 1000), replayed: true } };
    }
    return null;
  }

  /**
   * Paces a group's prepares and lower re-quotes (both instances): at most PREPARES_IN_PROGRESS_PER_GROUP at once,
   * otherwise 503 Busy (nothing signed). Returns leave().
   */
  function pace(group) {
    const n = pacing.get(group) ?? 0;
    if (n >= preparesInProgressPerGroup) {
      const who = group.includes('/') ? `this network (${group})` : 'this address';
      throw new HttpError(503, 'Busy', `${who} has ${n} landings being prepared already, the most at once: nothing was signed; try again in 2s`, { retryAfterSec: 2, limit: 'pace' });
    }
    pacing.set(group, n + 1);
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      const left = (pacing.get(group) ?? 1) - 1;
      if (left > 0) pacing.set(group, left);
      else pacing.delete(group);
    };
  }

  /**
   * The upstream requests of one prepare (or lower re-quote) for `group`, admitted before anything is asked: one
   * testnet Horizon lookup (the recipient's account; none when it is cached) and the RPC's recording simulations,
   * plus LANDING_RPC_AFTER for what its landing may ask once signed (kept for it by its open session from then
   * on). Returns { up (for quoteAndPrepare), done() }, or 503 Busy (nothing signed, nothing taken).
   */
  function admitUpstream(lane, group, recipient) {
    const after = 'nothing was signed';
    // a recipient the cache has costs no lookup: nothing reserved (should the cache no longer have it when the
    // prepare reads it, its lookup is admitted then, for this group)
    const h = recipient && accountCached(recipient) ? budgets.horizon.ticket(group, after) : budgets.horizon.admit(group, 1, after);
    let r;
    try {
      r = budgets.rpc.admit(group, PREPARE_RPC + LANDING_RPC_AFTER, after);
    } catch (e) {
      h.done();
      throw e;
    }
    return {
      up: {
        horizonVia: h.via(),
        rpc: prepRpc(lane, () => r.via()),
        after,
      },
      done: () => {
        h.done();
        r.done();
      },
    };
  }

  /** An upstream service asked the relayer to slow down mid-prepare (503 Busy, nothing signed): its prepare tokens go back. */
  function giveBackIfBusy(e, tokens) {
    if (upstreamBusy(e)) for (const [bucket, key] of tokens) limiter.unhit(bucket, key);
  }

  /** The recipient a message names, when it parses (admission's lookup), else null (quoteAndPrepare says why). */
  function recipientOf(messageHex) {
    try {
      return parseMessage(messageHex).recipient;
    } catch {
      return null;
    }
  }

  async function prepare(body, ip) {
    const lane = lanes[body.instance];
    if (!lane) throw new HttpError(400, 'BadInstance', "instance must be 'rehearsal' or 'circle'");
    // the rehearsal keeper (keeper.mjs) lands test-token rehearsals only, never on the Circle-bound instance
    if (ip === KEEPER_CLIENT && lane.name !== 'rehearsal') throw new HttpError(403, 'RehearsalOnly', 'the keeper lands rehearsals only');
    const messageHex = cleanHex(body.messageHex, 'messageHex', MAX_MESSAGE_BYTES);
    const attestationHex = cleanHex(body.attestationHex, 'attestationHex', MAX_ATTESTATION_BYTES);
    const group = groupOf(ip);
    // the prepare limit is checked first (a cheap 429 for a visitor past it), but taken only after every other
    // refusal: one of those costs the visitor nothing
    checkAll(prepareBuckets(lane.name, ip, group), 'nothing to sign yet');
    assertCanLand(lane, ip, group, 'nothing to sign yet');
    const bind = bindOf(messageHex);
    // the same visitor asking again for a message it has an open session of: that session, no new work
    const again = replay(lane, ip, bind, messageHex, attestationHex);
    if (again) return again;
    lane.sessions.makeRoom(ip, group, { dryRun: true });
    admit(lane, ip, group, bind);
    const leavePace = pace(group);
    let upstream;
    try {
      upstream = admitUpstream(lane, group, recipientOf(messageHex));
    } catch (e) {
      leavePace();
      throw e;
    }
    const tokens = prepareBuckets(lane.name, ip, group);
    try {
      limiter.takeAll(tokens);
      // waiting from here (in this same turn): a burst of prepares sees its own earlier ones
      const entry = enter(lane, { client: ip, group, bind, fresh: true });
      try {
        return await quoteAndPrepare({ lane, messageHex, attestationHex, client: ip, group, requotes: 0, admission: entry, up: upstream.up });
      } catch (e) {
        giveBackIfBusy(e, tokens);
        throw e;
      } finally {
        entry.leave();
      }
    } finally {
      upstream.done();
      leavePace();
    }
  }

  /**
   * The checks, the quote and the recording simulations of prepare; also a re-quote's fresh answer.
   * `client` and `group`: the visitor the session is for (a re-quote's: the visitor that prepared the landing,
   * whoever asks), whose landing limits it checks and whose session it is.
   * `asked` (an upward re-quote): the resource fee the network asked for this very landing's signed entry
   * (enforceLanding's NetworkFeeAboveQuote askedResourceFee; the entry passed every submit check); the
   * re-quote is hintedNetworkFee of it (ceil(1.25 x it) + inclusion fee + padding, no floor), capped by the
   * simulation estimate, lowered to the page's history cap only while that still covers the ask, and never
   * priced on the recent cost (a median of other landings) or on an earlier hint; at the session's XLM price.
   * `hint` (a downward re-quote): the resource fee the wallet measured for the signed landing; the quote is
   * hintedNetworkFee of it (no floor, no ceiling), at the session's XLM price (`price`), so the fee only
   * goes down. `requotes` / `down`: upward / downward re-quotes so far.
   * Before anything else: whether a landing could be sent now (assertCanLand: told before signing, not after)
   * and whether this client has room for one more session (makeRoom). Admission (admit) is the caller's, before
   * it registers the prepare (enter, given here as `admission`): admit's second look comes here, after the
   * simulations. A re-quote's message is waiting already (its registration is `admission` too), so admission
   * has nothing to add for it. The registration ends once the session is in the table.
   */
  async function quoteAndPrepare({ lane, messageHex, attestationHex, client, group, requotes, down = 0, asked = null, hint = null, price: fixedPrice = null, admission, up }) {
    const inst = lane.inst;
    assertCanLand(lane, client, group, 'nothing to sign yet');
    lane.sessions.makeRoom(client, group, { dryRun: true });
    let parsed;
    let exposed = false;
    try {
      parsed = parseMessage(messageHex);
      if (inst.name === 'circle') exposed = assertForwarderRoute(parsed, inst.forwarderHex).exposed;
    } catch (e) {
      // A C forward recipient is never quoted: say plainly that a contract is not a deposit address.
      if (e instanceof MessageError && e.code === 'NotNeeded' && e.recipient) {
        const c = contractRecipientError(e.recipient, landingContracts);
        throw new HttpError(400, c.code, c.message);
      }
      if (e instanceof MessageError) throw new HttpError(400, e.code, e.message);
      throw e;
    }
    if (parsed.destinationDomain !== STELLAR_DOMAIN) {
      throw new HttpError(400, 'WrongDomain', `destination domain ${parsed.destinationDomain} is not Stellar (${STELLAR_DOMAIN})`);
    }
    if (inst.name === 'rehearsal' && attestationHex !== createHash('sha256').update(Buffer.from(messageHex, 'hex')).digest('hex')) {
      throw new HttpError(400, 'BadAttestation', 'the rehearsal forwarder accepts only attestation = sha256(message)');
    }
    if (parsed.arrival7 <= 0n) throw new HttpError(400, 'NothingArrives', 'the message delivers nothing after Circle fees');
    // What a landing costs grows with the message, and the relayer's recent cost (every later quote)
    // follows what landings cost: only real-sized messages are landed.
    if (inst.name === 'rehearsal') {
      const odd = rehearsalLayoutDifference(messageHex);
      if (odd) throw new HttpError(400, 'NotCanonical', `the rehearsal instance lands only the rehearsal layout this relayer issues (${odd}): ask for a rehearsal message`);
      if (!wasIssued(parsed)) {
        throw new HttpError(400, 'NotIssued', 'this relayer did not issue that rehearsal message (or issued it more than an hour ago, or before it restarted): ask for a new rehearsal message');
      }
    } else if (messageHex.length / 2 !== FORWARDED_G_MESSAGE_LEN) {
      throw new HttpError(400, 'MessageLength', `a Circle message forwarded to a G account is ${FORWARDED_G_MESSAGE_LEN} bytes (header, burn body and forwarder hook); this one is ${messageHex.length / 2}`);
    }

    const account = await loadAccount(parsed.recipient, { via: up.horizonVia, after: up.after });
    const forInst = account.instances[inst.name];
    if (!forInst.landingNeeded) {
      throw new HttpError(409, 'NotNeeded', `${parsed.recipient} already has the ${inst.asset.split(':')[0]} trustline: the forwarder can deliver directly, no landing needed`);
    }
    const xlm = forInst.quoteAdvance;
    const price = fixedPrice ?? (await priceSource.get());
    const code = inst.asset.split(':')[0];
    // a practice transfer (this relayer's own wallet burned it): the demo pays its network fee. The sender is only
    // read here; a message that forges it has no attestation of Circle's, and its simulation fails before any quote
    const networkFeeCovered = practice !== null && inst.name === 'circle' && parsed.sourceDomain === BASE_SEPOLIA_DOMAIN && parsed.messageSender === practice.senderHex;
    const termsOf = ({ q, breakdown }) => ({ asset: inst.asset, accountExists: account.exists, arrival7: parsed.arrival7, fee7: q.fee7, xlmAdvance: xlm, feePolicy: config.feePolicy.text, breakdown });

    // The fee is priced on this landing's own network-fee quote, from the relayer's recent landings
    // from the same source chain (what a landing costs depends on it: makeCostHistory).
    const basis = await lane.costs.quoteInputs(inst.contract, parsed.sourceDomain);
    let priced = null;
    const priceIt = ({ networkFeeStroops, parts }) => {
      priced = quoteLanding({ arrival7: parsed.arrival7, xlmAdvance7: xlm, price, networkFeeStroops, networkFeeParts: parts, networkFeeCovered });
      if (!priced.q.ok) {
        // refused before anything is signed or sent; say how much would land at these prices
        const needed7 = neededArrivalFor({ xlmAdvance7: xlm, xlmUsd: price.xlmUsd, networkFeeStroops, marginBps: FEE_BPS, minFee7: FEE_MIN7, networkFeeCovered });
        throw new HttpError(
          422,
          'ArrivalTooSmall',
          `${format7(parsed.arrival7)} ${code} arrives, but this landing costs ${format7(priced.q.fee7)} ${code}; it is not landed. At current prices at least ${format7(needed7)} ${code} must arrive`,
          { terms: { ...termsOf(priced), net7: 0n }, neededArrival7: needed7 },
        );
      }
      return priced.q.fee7;
    };
    let prep;
    try {
      prep = await prepareLanding({
        server: up.rpc,
        networkPassphrase,
        contractId: inst.contract,
        relayer: lane.relayer,
        messageHex,
        attestationHex,
        fee: priceIt,
        xlm,
        usdc: inst.token,
        validForLedgers,
        networkFeeFloorStroops: basis.floor,
        recentCostStroops: basis.recentCost,
        recentCostSource: basis.recentSource ?? 'landing',
        ceilingStroops: basis.ceiling,
        hintResourceFeeStroops: hint,
        askedResourceFeeStroops: asked,
      });
    } catch (e) {
      if (e instanceof LandError && e.code === 'MessageExpired' && !e.nonce) e.nonce = parsed.nonce;
      throw e;
    }
    if (!prep.recipientEntryXdr) throw new HttpError(502, 'UnexpectedAuth', 'the simulation asked the recipient for more than one authorization');
    lane.sender.observeLedger(prep.latestLedger);
    // what a landing takes from the account now, for its thresholds (a wallet's own measurement does not set them)
    if (hint === null) landingCosts(lane.sender, prep.networkFeeStroops, xlm);
    // SIGTERM came while this was being simulated: a session now could never be submitted (submissions are
    // refused while draining), so the visitor would sign for nothing
    if (draining) throw restarting();
    // admission's second look, now that the simulations are done: the visitor's own older sessions this one
    // replaces go only now (a prepare that failed drops none)
    if (admission.fresh) evictOwn(lane, admit(lane, client, group, admission.bind, { self: admission }));
    lane.sessions.makeRoom(client, group);
    const id = randomBytes(18).toString('base64url');
    const t = now();
    const session = { prep: prep.session, bind: prep.bind, instance: inst.name, sourceDomain: parsed.sourceDomain, client, group, createdAt: t, expiresAt: t + sessionTtlMs, used: false, inFlight: false, requotes, down, price, answer: null };
    lane.sessions.add(id, session);
    admission.leave(); // waiting as a session from here, no longer as a prepare
    const landingsText = (k) => `${k} landing${k === 1 ? '' : 's'}`;
    // what the quote was priced on: a measurement of this landing (a re-quote), or the recent cost
    const on =
      hint !== null
        ? `1.25 x the resource fee ${hint} the wallet measured for this landing; the recent cost does not count`
        : asked !== null
          ? `1.25 x the resource fee ${asked} the network asked for this landing at submit; the recent cost does not count`
          : `recent cost ${basis.recentCost} from ${
              basis.scope === 'domain' || basis.scope === 'domain-capped'
                ? `${landingsText(basis.domainLandings)} from domain ${parsed.sourceDomain}${basis.scope === 'domain-capped' ? ` (at most the median of ${basis.instanceLandings} on the contract)` : ''}`
                : `${landingsText(basis.instanceLandings)} on the contract, none from domain ${parsed.sourceDomain}`
            }`;
    log(
      `quote ${parsed.recipient.slice(0, 6)} on ${inst.name}: network fee ${prep.networkFeeStroops} (${prep.networkFeeParts.basis}; ${on}, ` +
        `floor ${basis.floor}, page cap ${basis.ceiling}${basis.readError ? `, Horizon unread: ${basis.readError}` : ''})${networkFeeCovered ? ', paid by the relayer (practice transfer)' : ''}`,
    );
    session.answer = {
      session: id,
      expiresInSec: Math.floor(sessionTtlMs / 1000),
      instance: inst.name,
      contract: inst.contract,
      relayer: lane.relayer,
      recipient: prep.recipient,
      bind: prep.bind,
      entryXdr: prep.recipientEntryXdr,
      expect: prep.expect,
      latestLedger: prep.latestLedger,
      validUntilLedger: prep.validUntilLedger,
      networkPassphrase,
      exposed,
      ...(exposed ? { warning: EXPOSED_WARNING } : {}),
      terms: { ...termsOf(priced), net7: priced.q.keep7 },
      networkFeeHistory: {
        landings: basis.landings,
        highestDeclared: basis.highestLanded,
        sourceDomain: parsed.sourceDomain,
        scope: hint !== null ? 'wallet-measurement' : asked !== null ? 'this-landing' : basis.scope,
        domainLandings: basis.domainLandings,
        instanceLandings: basis.instanceLandings,
        windowSec: basis.windowMs / 1000,
        readAt: basis.readAt,
      },
    };
    return { status: 200, body: session.answer };
  }

  /** The session `id` of any instance: [lane, session] or [null, undefined]. */
  function findSession(id) {
    for (const lane of Object.values(lanes)) {
      const s = lane.sessions.get(id);
      if (s) return [lane, s];
    }
    return [null, undefined];
  }

  /**
   * Before the body of a submission is read: a visitor (or /48) past its budget of submissions that named no
   * open session or were malformed is answered 429, and nothing is read, counted or stored.
   */
  function checkBadSubmit(ip) {
    checkAll(badSubmitBuckets(ip, groupOf(ip)), 'nothing was read');
  }

  /**
   * POST /api/land/submit. A submission that names no open session or is malformed counts against this
   * client's budget of those (badSubmit*, both instances together); one of a known session that ends without a
   * transaction for a reason in the request (4xx: refused, re-quoted) counts against its refusal limits on that
   * instance (its address and its /48). Both are checked first (a 429 is not counted), never hold back anyone
   * else, and keep at most their limit's count of times. Every answer that sent nothing says so (`sent: false`).
   */
  async function submit(body, ip) {
    if (draining) throw restarting();
    const group = groupOf(ip);
    let lane;
    let s;
    try {
      checkBadSubmit(ip);
      if (typeof body.session !== 'string' || body.session.length > 64) throw new HttpError(400, 'BadRequest', 'session is required');
      if (typeof body.signedEntryXdr !== 'string' || !body.signedEntryXdr || body.signedEntryXdr.length > 8192) {
        throw new HttpError(400, 'BadRequest', 'signedEntryXdr (base64) is required');
      }
      [lane, s] = findSession(body.session);
      if (!s) throw new HttpError(410, 'SessionExpired', 'unknown or expired session: prepare the landing again');
    } catch (e) {
      if (e?.status !== 429) limiter.hitAll(badSubmitBuckets(ip, group));
      e.nothingSent = true;
      throw e;
    }
    const refused = refusedBuckets(lane.name, ip, group);
    const out = { sending: false };
    // taken in: a drain from here waits for this landing's answer
    const leave = landingTaken();
    try {
      checkAll(refused, 'the signed entry was not simulated or sent');
      return await submitOnce(lane, s, body, ip, out);
    } catch (e) {
      if (!out.sending) {
        e.nothingSent = true;
        const [status] = errorBody(e);
        if (status >= 400 && status < 500 && status !== 429) limiter.hitAll(refused);
      }
      throw e;
    } finally {
      leave();
    }
  }

  async function submitOnce(lane, s, body, ip, out) {
    if (s.used) throw new HttpError(409, 'SessionUsed', 'this session was already submitted');
    // the landing is the visitor's that prepared it, whoever submits it: its landing limits and its slot are that
    // visitor's, and it waits in its message's owner's turn (the group it was admitted for)
    const { client, group } = s;
    // nothing is checked or simulated for a landing that could not be sent now (nothing is taken either)
    assertCanLand(lane, client, group, 'the signed entry was not simulated or sent');
    s.used = true;
    // the entry's form and the recipient's signature, here (no network): a wrong one never reaches the queue
    const { signed, expirations } = checkSignedEntries(s.prep, { signedEntryXdr: body.signedEntryXdr, verifySignature: true });
    if (lane.inflight.has(s.bind)) {
      throw new HttpError(409, 'AlreadySubmitting', 'a landing of this message is being sent already: nothing was sent for this one');
    }
    const owner = ownerOf(lane, s.bind, group);
    const flight = { client, group: owner, accepted: false };
    lane.inflight.set(s.bind, flight);
    s.inFlight = true;
    // its signature verified: what it asks the RPC from here is charged to its group (kept for it until now)
    budgets.rpc.charge(group, LANDING_RPC_AFTER);
    const done = () => {
      if (lane.inflight.get(s.bind) === flight) lane.inflight.delete(s.bind);
      s.inFlight = false;
    };
    let holding = false;
    let tokens = null;
    const tag = `land ${s.prep.recipient.slice(0, 6)}`;
    // the transaction is valid only up to the signature's expiry (ledger bounds): one that waited too long is
    // dropped by the network, never applied with a fee; the enforcing simulation measures it with that bound
    const expiration = Math.min(...expirations);
    const maxLedger = expiration + 1;
    const giveBack = () => {
      for (const [bucket, key] of tokens ?? []) limiter.unhit(bucket, key);
      tokens = null;
      out.sending = false;
    };
    try {
      await lane.gate.acquire(client, owner); // this visitor's / group's earlier submission first
      holding = true;
      // the enforcing simulation, fairly between groups, a few at a time
      let enforced;
      try {
        enforced = await lane.verify.enqueue(owner, async () => {
          const t0 = now();
          try {
            // its requests take their turn among landings by what its group used (upstream.mjs pick)
            const server = rpcVia(() => budgets.rpc.landingVia(owner), { wait: true });
            return await enforceLanding({ server, session: s.prep, signed, expirations, maxFeeStroops: s.prep.networkFeeStroops, maxLedger, log: (m) => log(`${tag}: ${m}`) });
          } finally {
            const ms = now() - t0;
            lane.verifyMs = lane.verifyMs === null ? ms : 0.7 * lane.verifyMs + 0.3 * ms;
          }
        });
      } catch (e) {
        if (!(e instanceof LandError && e.code === 'NetworkFeeAboveQuote')) throw e;
        lane.gate.release(client, owner);
        holding = false;
        return await requote(lane, s, body.session, e, done);
      }
      lane.sender.observeLedger(enforced.latestLedger);
      // every check passed and the network asks no more than the quote: only now does this landing take its
      // landing tokens (all or none), when it joins the send queue
      assertFunded(lane, 'the signed entry passed every check but was not sent', enforced.fee + BigInt(s.prep.xlm));
      try {
        tokens = landBuckets(lane.name, client, group);
        limiter.takeAll(tokens);
      } catch (e) {
        tokens = null;
        throw withAfter(e, 'the signed entry passed every check but was not sent');
      }
      out.sending = true;
      let sent;
      try {
        sent = await lane.sender.send(owner, { session: s.prep, signed, sim: enforced.sim, expiration, maxLedger, log: (m) => log(`${tag}: ${m}`) });
      } catch (e) {
        // nothing went to the network (expired while waiting, or the relayer account could not be read): the
        // landing tokens go back and the answer says nothing was sent
        if (e instanceof LandError && (e.code === 'ExpiredInQueue' || e.stage === 'load-relayer')) giveBack();
        throw e;
      }
      // accepted by the network: no longer waiting; the slot goes to the next submission of this visitor or
      // group while this one is polled (the message stays in flight until confirmed: no second copy meanwhile)
      flight.accepted = true;
      lane.gate.release(client, owner);
      holding = false;
      const b = lane.sender.balance;
      if (b.stroops !== null) {
        b.stroops -= sent.fee + BigInt(s.prep.xlm);
        landingCosts(lane.sender, sent.fee, s.prep.xlm);
        maybeTopUp(lane.sender);
      }
      let r;
      try {
        r = await lane.sender.confirm(sent.hash, { log: (m) => log(`${tag}: ${m}`), maxLedger });
      } catch (e) {
        if (e instanceof LandError && e.code === 'NotApplied') {
          // past its ledger bound and in no ledger: it never applied and cost nothing (and the XLM never left)
          if (b.stroops !== null) b.stroops += sent.fee + BigInt(s.prep.xlm);
          giveBack();
          lane.sessions.delete(body.session);
        }
        throw e;
      }
      lane.costs.landed(s.prep.contractId, { ledger: r.ledger, maxFee: sent.fee, hash: sent.hash, sourceDomain: s.sourceDomain });
      lane.sessions.delete(body.session);
      accountCache.delete(s.prep.recipient); // its account changed: the next read asks Horizon
      landings.set(sent.hash, { recipient: s.prep.recipient, instance: s.instance });
      if (landings.size > 1000) landings.delete(landings.keys().next().value);
      log(`landed ${sent.hash} ledger ${r.ledger} (${s.instance})`);
      return {
        status: 200,
        body: {
          hash: sent.hash,
          ledger: r.ledger,
          instance: s.instance,
          contract: s.prep.contractId,
          relayer: lane.relayer,
          recipient: s.prep.recipient,
          landed: r.returnValue ? scValToNative(r.returnValue) : null,
          explorer: `${explorer}/tx/${sent.hash}`,
          resources: { instructions: enforced.resources.instructions, resourceFee: enforced.resources.resourceFee },
        },
      };
    } finally {
      if (holding) lane.gate.release(client, owner);
      done();
    }
  }

  /**
   * The signed landing asks for more network fee than its quote: the relayer did not sign or submit a transaction. The
   * relayer answers 409 Requote with a fresh prepare answer (new session, new terms, new entry to sign)
   * priced on what the network asked for this very landing (ceil(1.25 x the asked resource fee) + inclusion
   * fee + padding; never the recent cost, never an earlier hint) at the session's XLM price, at most
   * MAX_REQUOTES times per landing;
   * after that 503 NetworkFeeAboveQuote. The ask never enters the cost history (only landings do), so a
   * visitor who walks away from a re-quote changes no later quote. The new session is the same visitor's and
   * its message keeps waiting for the same owner throughout (registered before the submission lets go).
   */
  async function requote(lane, s, id, e, release) {
    if (draining) {
      // a new session would not outlive the restart: nothing was signed for new terms, nothing was sent
      release();
      lane.sessions.delete(id);
      throw restarting();
    }
    const was = { networkFeeStroops: s.prep.networkFeeStroops, fee7: s.prep.fee };
    log(`land ${s.prep.recipient.slice(0, 6)}: the network asks ${e.asked} stroops, above the quoted ${e.quoted}; re-quote ${s.requotes + 1}/${MAX_REQUOTES}`);
    if (s.requotes >= MAX_REQUOTES || s.requotes + s.down >= MAX_TOTAL_REQUOTES) {
      release();
      lane.sessions.delete(id);
      throw new HttpError(
        503,
        'NetworkFeeAboveQuote',
        `network costs kept rising: after ${MAX_REQUOTES} re-quotes the network asks ${e.asked} stroops, above the quoted ${e.quoted}. The relayer did not sign or submit a transaction. Try again in a few minutes`,
        { stage: 'sign', asked: e.asked, quoted: e.quoted, requotes: s.requotes },
      );
    }
    const entry = enter(lane, { client: s.client, group: s.group, bind: s.bind });
    release();
    lane.sessions.delete(id);
    // at the session's own XLM price: a re-quote is about what the network asks, so only the network fee and
    // the fee move, and "network costs rose" stays true of the whole change (the tab checks that price
    // against the market again before it signs the new terms)
    // its entry was signed: the re-quote's requests are charged to the landing's group, never refused for the
    // budget (only while a service asks the relayer to slow down: 503, nothing sent)
    const after = 'nothing was sent';
    const h = new ChargeTicket(budgets.horizon, s.group, after);
    const rq = new ChargeTicket(budgets.rpc, s.group, after);
    const up = { horizonVia: h.via(), rpc: prepRpc(lane, () => rq.via()), after };
    let fresh;
    try {
      fresh = await quoteAndPrepare({ lane, messageHex: s.prep.messageHex, attestationHex: s.prep.attestationHex, client: s.client, group: s.group, requotes: s.requotes + 1, down: s.down, asked: BigInt(e.askedResourceFee), price: s.price, admission: entry, up });
    } finally {
      entry.leave();
    }
    const now7 = fresh.body.terms;
    throw new HttpError(
      409,
      'Requote',
      `network costs rose: the network asks ${e.asked} stroops for this landing, above the quoted ${e.quoted}; the network fee is now ${now7.breakdown.networkFeeStroops} stroops (was ${was.networkFeeStroops}) and the fee ${format7(now7.fee7)} (was ${format7(was.fee7)}). The relayer did not sign or submit a transaction. Review the new terms before signing again.`,
      { ...fresh.body, stage: 'sign', requote: { attempt: s.requotes + 1, max: MAX_REQUOTES, asked: e.asked, askedResourceFee: e.askedResourceFee, was } },
    );
  }

  /**
   * POST /api/land/requote {session, measuredResourceFee}: the wallet measured the signed landing itself
   * (an enforcing simulation on the public RPC), found the quote above what it accepts (1.5 x that resource
   * fee plus the inclusion fee and padding) and dropped its signature without sending it. The landing is
   * re-quoted on that measurement: hintedNetworkFee (ceil(1.25 x it) + inclusion fee + padding, no floor),
   * at the session's own XLM price, so only the network fee and the fee go down. A new session replaces the
   * old one; the counts carry over. Once per landing (MAX_DOWN_REQUOTES), MAX_TOTAL_REQUOTES in all.
   * Whether a landing could be sent now is checked before the prepare limit takes anything. A measurement
   * given too low costs nothing but an upward re-quote at submit; nothing here enters the cost history (only
   * landed transactions do).
   */
  async function requoteLower(body, ip) {
    if (typeof body.session !== 'string' || body.session.length > 64) throw new HttpError(400, 'BadRequest', 'session is required');
    const raw = body.measuredResourceFee;
    if (!(typeof raw === 'string' && /^[1-9]\d{0,14}$/.test(raw)) && !(Number.isSafeInteger(raw) && raw > 0)) {
      throw new HttpError(400, 'BadMeasurement', 'measuredResourceFee must be a positive whole number of stroops (the resource fee of the wallet\'s enforcing simulation)');
    }
    const hint = BigInt(raw);
    const [lane, s] = findSession(body.session);
    if (!s) throw new HttpError(410, 'SessionExpired', 'unknown or expired session: prepare the landing again');
    if (s.used) throw new HttpError(409, 'SessionUsed', 'this session was already submitted');
    if (s.down >= MAX_DOWN_REQUOTES || s.requotes + s.down >= MAX_TOTAL_REQUOTES) {
      throw new HttpError(409, 'NoMoreRequotes', `this landing was already re-quoted ${s.down ? 'lower' : `${s.requotes} times`}; prepare it again`, { requotes: s.requotes, down: s.down });
    }
    const lower = hintedNetworkFee({ hint });
    const was = { networkFeeStroops: s.prep.networkFeeStroops, fee7: s.prep.fee };
    if (lower >= was.networkFeeStroops) {
      throw new HttpError(409, 'NotLower', `the network fee quoted, ${was.networkFeeStroops} stroops, is already at or below what that measurement gives (${lower}): sign it as it is`, { quoted: was.networkFeeStroops, fromMeasurement: lower });
    }
    // the landing stays the visitor's that prepared it, whoever asks: its limits, its session and its message's
    // place (the message keeps waiting for the same owner, so admission has nothing to add). Every refusal comes
    // before the prepare limit takes anything and before the session is replaced.
    const { client, group } = s;
    checkAll(prepareBuckets(lane.name, client, group), 'nothing to sign yet');
    assertCanLand(lane, client, group, 'nothing to sign yet');
    // its upstream requests, admitted for its group before anything is taken or replaced
    const leavePace = pace(group);
    let upstream;
    try {
      upstream = admitUpstream(lane, group, s.prep.recipient);
    } catch (e) {
      leavePace();
      throw e;
    }
    let fresh;
    const tokens = prepareBuckets(lane.name, client, group);
    try {
      limiter.takeAll(tokens);
      const entry = enter(lane, { client, group, bind: s.bind });
      lane.sessions.delete(body.session);
      log(`land ${s.prep.recipient.slice(0, 6)}: the wallet measured a resource fee of ${hint} stroops; quoted ${was.networkFeeStroops}, re-quoted lower`);
      try {
        fresh = await quoteAndPrepare({
          lane,
          messageHex: s.prep.messageHex,
          attestationHex: s.prep.attestationHex,
          client,
          group,
          requotes: s.requotes,
          down: s.down + 1,
          hint,
          price: s.price,
          admission: entry,
          up: upstream.up,
        });
      } catch (e) {
        giveBackIfBusy(e, tokens);
        throw e;
      } finally {
        entry.leave();
      }
    } finally {
      upstream.done();
      leavePace();
    }
    return { status: 200, body: { ...fresh.body, requote: { direction: 'down', attempt: s.down + 1, max: MAX_DOWN_REQUOTES, measuredResourceFee: hint, was } } };
  }

  async function txEffects(hash, url, ip) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new HttpError(400, 'BadHash', 'hash must be 64 hex digits');
    const known = landings.get(hash);
    const instName = url.searchParams.get('instance') ?? known?.instance ?? 'rehearsal';
    const inst = instances[instName];
    if (!inst) throw new HttpError(400, 'BadInstance', "instance must be 'rehearsal' or 'circle'");
    const recipient = url.searchParams.get('recipient') ?? known?.recipient;
    requireG(recipient, 'recipient');
    // a transaction's effects never change once Horizon has it: read once, then from the cache
    const records = await visitorRead(ip, txCache.has(hash), async (ticket) => {
      const hit = txCache.get(hash);
      if (hit) {
        cacheTx(hash, hit);
        return hit;
      }
      const r = await horizon(`/transactions/${hash}/effects?limit=100&order=asc`, { via: ticket.via(), after: 'nothing was read' });
      if (r.status === 404) throw new HttpError(404, 'NotYet', 'Horizon does not have this transaction yet');
      const list = (r.body?._embedded?.records ?? []).map(trimEffect);
      cacheTx(hash, list);
      return list;
    });
    return { status: 200, body: { hash, instance: inst.name, recipient, explorer: `${explorer}/tx/${hash}`, ...summarizeEffects(records, { recipient, relayer: inst.relayer, asset: inst.asset }) } };
  }

  // ------------------------------------------------------------ practice transfers

  const practiceOff = () => new HttpError(503, 'PracticeOff', 'this relayer has no practice wallet: burn test USDC on Base Sepolia yourself');

  /**
   * POST /api/practice {recipient}: 1 test USDC burned for that address by the practice wallet (practice.mjs). An
   * address that has its burn gets the same one, before any limit. Else: what is known without asking anyone (also that
   * the Circle relayer can pay for landings), the limits, the account (one that has the USDC trustline needs no landing:
   * 409 NotNeeded; one without it is served), then the wallet and the burn. Every error means nothing was burned, so the
   * limits get their tokens back.
   */
  async function practiceBurn(body, ip) {
    if (!practice) throw practiceOff();
    const recipient = body.recipient;
    if (typeof recipient !== 'string' || !recipient) throw new HttpError(400, 'BadRequest', 'recipient is required: the G... address the test USDC is for');
    if (!StrKey.isValidEd25519PublicKey(recipient)) throw new HttpError(400, 'InvalidStrkey', 'recipient is not a valid G... account address');
    const have = practice.joined(recipient);
    if (have) return { status: 200, body: { ...(await have), replayed: true } };
    practice.assertOpen();
    assertFunded(lanes.circle, 'nothing was burned');
    const group = groupOf(ip);
    const buckets = practiceBuckets(ip, group);
    limiter.takeAll(buckets);
    try {
      const made = await practice.burn(recipient, {
        before: async () => {
          const after = 'nothing was burned';
          const ticket = accountCached(recipient) ? budgets.horizon.ticket(group, after) : budgets.horizon.admit(group, 1, after);
          try {
            const account = await loadAccount(recipient, { via: ticket.via(), after });
            if (!account.instances.circle.landingNeeded) throw new HttpError(409, 'NotNeeded', `${recipient} already has the USDC trustline: Circle's forwarder can deliver to it directly, no landing needed`);
          } finally {
            ticket.done();
          }
        },
      });
      return { status: 200, body: { ...made, replayed: false } };
    } catch (e) {
      for (const [bucket, key] of buckets) limiter.unhit(bucket, key);
      throw e;
    }
  }

  /** GET /api/practice/0x...: how far a burn is. One this process made is answered from memory; another hash is looked up at Circle on the visitor's group's share. */
  async function practiceStatus(hash, ip) {
    if (!practice) throw practiceOff();
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new HttpError(400, 'BadHash', 'the burn is named by its transaction hash: 0x and 64 hex digits');
    return { status: 200, body: await practice.status(hash.toLowerCase(), () => budgets.iris.ticket(groupOf(ip), 'nothing was read').via()) };
  }

  async function api(method, pathname, url, readBody, ip) {
    const p = pathname;
    const m = method;
    const needPost = () => {
      if (m !== 'POST') throw new HttpError(405, 'MethodNotAllowed', 'use POST');
    };
    if (p === '/api/config') {
      if (m !== 'GET') throw new HttpError(405, 'MethodNotAllowed', 'use GET');
      const { xlmUsd, source, fetchedAt, label } = await priceSource.get();
      return { status: 200, body: { ...config, practice: practice?.view({ outside: practiceHeld(), perHour: limits.practicePerIp[0], perDay: limits.practiceDayPerIp[0] }) ?? null, price: { xlmUsd, source, fetchedAt, label } } };
    }
    let match;
    if ((match = /^\/api\/account\/([^/]+)$/.exec(p))) {
      if (m !== 'GET') throw new HttpError(405, 'MethodNotAllowed', 'use GET');
      return getAccount(decodeURIComponent(match[1]), ip);
    }
    if ((match = /^\/api\/tx\/([^/]+)$/.exec(p))) {
      if (m !== 'GET') throw new HttpError(405, 'MethodNotAllowed', 'use GET');
      return txEffects(match[1], url, ip);
    }
    if (p === '/api/practice') {
      needPost();
      if (draining) throw restarting();
      return practiceBurn(await readBody(), ip);
    }
    if ((match = /^\/api\/practice\/([^/]+)$/.exec(p))) {
      if (m !== 'GET') throw new HttpError(405, 'MethodNotAllowed', 'use GET');
      return practiceStatus(match[1], ip);
    }
    if (p === '/api/rehearsal/message') {
      needPost();
      if (draining) throw restarting();
      return rehearsalMessage(await readBody(), ip);
    }
    if (p === '/api/land/prepare') {
      needPost();
      if (draining) throw restarting();
      return prepare(await readBody(), ip);
    }
    if (p === '/api/land/submit') {
      needPost();
      if (draining) throw restarting();
      checkBadSubmit(ip); // a visitor past that budget: answered before its body is read
      let body;
      try {
        body = await readBody();
      } catch (e) {
        // a body that is not JSON, or too long: a bad submission. Checked again first (bodies read at the same
        // time all passed the check above): past the budget it is a 429 and nothing is stored
        checkBadSubmit(ip);
        limiter.hitAll(badSubmitBuckets(ip, groupOf(ip)));
        throw e;
      }
      return submit(body, ip);
    }
    if (p === '/api/land/requote') {
      needPost();
      if (draining) throw restarting();
      return requoteLower(await readBody(), ip);
    }
    throw new HttpError(404, 'NotFound', 'no such endpoint');
  }

  // the key every per-client limit and the session caps count: an IPv4 address, or an IPv6 /64; the rehearsal
  // keeper's own requests (keeperRequest) their own key, KEEPER_CLIENT, which no visitor's address gives
  const clientIp = (req) => (keeperRequest(req) ? KEEPER_CLIENT : clientKeyOf(clientIpFrom(req.socket.remoteAddress, req.headers['x-forwarded-for'], proxyHops)));
  const keeperDigest = keeperToken ? createHash('sha256').update(String(keeperToken)).digest() : null;
  /**
   * Whether `req` is the rehearsal keeper's (keeper.mjs): made from this machine (a loopback socket address) and
   * carrying this process's keeper token (random, never written anywhere, compared in constant time). Anything
   * else, a request with a wrong or copied header included, is a visitor's, by its address as always.
   */
  function keeperRequest(req) {
    if (!keeperDigest) return false;
    const h = req.headers[KEEPER_HEADER];
    if (typeof h !== 'string' || !h || h.length > 128 || !isLoopback(req.socket.remoteAddress)) return false;
    return timingSafeEqual(createHash('sha256').update(h).digest(), keeperDigest);
  }

  function sendJson(res, status, body, extraHeaders = {}) {
    const text = toJson(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...extraHeaders,
    });
    res.end(text);
  }

  function errorBody(e) {
    if (e instanceof HttpError) return [e.status, { error: e.message, code: e.code, ...e.extra }];
    if (e instanceof LandError) {
      const status =
        e.code === 'NetworkFeeAboveQuote' || e.code === 'NetworkFeeTooHigh' || e.code === 'ExpiredInQueue' || e.code === 'NotApplied'
          ? 503
          : e.code === 'LedgerUnknown'
            ? 502
            : e.stage === 'sign'
              ? 400
              : e.stage === 'load-relayer'
                ? 503
                : e.stage === 'poll'
                  ? 504
                  : e.stage === 'send'
                    ? 502
                    : 422;
      const out = { error: e.message.split('\n')[0], code: e.code, stage: e.stage };
      for (const k of ['contractCode', 'sacName', 'circleName', 'field', 'hash', 'ledger', 'nonce', 'expirationBlock', 'latestLedger', 'asked', 'quoted', 'signatureExpirationLedger', 'validUntilLedger']) {
        if (e[k] !== undefined && e[k] !== null) out[k] = e[k];
      }
      if (e.hash) out.explorer = `${explorer}/tx/${e.hash}`;
      // An expired Fast-transfer message: how to revive it (iris.mjs reattest).
      if (e.code === 'MessageExpired' && e.nonce) out.reattest = { method: 'POST', path: `/v2/reattest/0x${e.nonce}` };
      return [status, out];
    }
    if (e instanceof MessageError) return [400, { error: e.message, code: e.code }];
    // the relayer's own request refused on its budget (a pause): nothing was asked; never an internal error
    if (e instanceof BudgetError) return [503, { error: `${e.message}: nothing was signed`, code: 'Busy', retryAfterSec: e.retryAfterSec, limit: 'upstream' }];
    if (isTransient(e)) return [502, { error: `network: ${e.message}`, code: 'Upstream' }];
    return [500, { error: 'internal error', code: 'Internal' }];
  }

  /** One API call: { status, body, headers }. Errors become their answers; e.nothingSent adds `sent: false`. */
  async function answer(method, url, readBody, ip) {
    try {
      const out = await api(method, url.pathname, url, readBody, ip);
      return { status: out.status, body: out.body, headers: {} };
    } catch (e) {
      const [st, body] = errorBody(e);
      if (e?.nothingSent === true) body.sent = false; // a submission that sent no transaction says so
      if (st === 500) log(`internal error on ${method} ${url.pathname}: ${e?.stack ?? e}`);
      const headers = body.retryAfterSec ? { 'retry-after': String(body.retryAfterSec) } : {};
      return { status: st, body, headers };
    } finally {
      limiter.pruneSome(windowOf);
    }
  }

  function inProgressAnswer(res, ip, group) {
    const who = group === ip ? 'this address' : `this address or its network (${group})`;
    sendJson(res, 429, { error: `${who} has its most requests in progress already (${inProgressPerClient} an address, ${inProgressPerGroup} a /48): nothing was done; try again in 5s`, code: 'RateLimited', limit: 'inProgress', retryAfterSec: 5 }, { 'retry-after': '5', connection: 'close' });
  }

  /**
   * Reads (GET of an account, a transaction or a practice burn) a visitor has in progress, by visitor and path: the same read asked
   * again while one is in progress (a reload, a second tab) joins it: one answer, one in-progress slot, one read
   * token, one upstream request. The slot is given back when the read is answered, or as soon as every request
   * waiting for it has gone (its connection closed: the read itself still finishes and fills the cache, but no
   * longer counts as that visitor's work in progress, so reloads during a slow upstream never use up the slots).
   */
  const sharedReads = new Map(); // `${visitor} ${path}` -> { result (promise of answer()), waiting, slot }
  const sharedReadPath = (method, pathname) => method === 'GET' && /^\/api\/(?:account|tx|practice)\/[^/]+$/.test(pathname);
  /** The visitor's read of `url` to wait on: { answer(res) }, or null when a new one would pass the in-progress cap. */
  function joinRead(ip, group, url) {
    const key = `${ip} ${url.pathname}${url.search}`;
    let read = sharedReads.get(key);
    if (!read) {
      const slot = guard.enter(ip, group);
      if (!slot) return null;
      read = { slot, waiting: 0, result: null };
      const mine = read;
      read.result = answer('GET', url, () => Promise.reject(new HttpError(400, 'BadJson', 'a read has no body')), ip).finally(() => {
        if (sharedReads.get(key) === mine) sharedReads.delete(key);
        slot.leave();
      });
      sharedReads.set(key, read);
    }
    return {
      answer: async (res) => {
        read.waiting++;
        let left = false;
        const leave = () => {
          if (left) return;
          left = true;
          if (--read.waiting === 0) read.slot.leave();
        };
        res.once('close', leave);
        try {
          // a copy: the answer is shared, its headers are written once per request
          const out = await read.result;
          return { ...out, headers: { ...out.headers } };
        } finally {
          leave();
        }
      },
    };
  }

  async function handler(req, res) {
    // a request pipelined behind one that closed its connection (Node parses the rest of what was read):
    // nothing can be answered, so nothing is done
    if (req.socket.destroyed) return;
    // while draining, every answer closes its connection: a kept-alive connection never takes a new request that
    // the close (once the landings are done) would cut off
    if (draining) res.setHeader('connection', 'close');
    const t0 = now();
    let status = 500;
    let url;
    let slot = null;
    let keeper = false;
    try {
      const ip = clientIp(req);
      keeper = ip === KEEPER_CLIENT;
      const group = groupOf(ip);
      // every request takes one of its visitor's (and /48's) request tokens before anything is done for it: the
      // page's files from the page buckets, everything else (the API, unknown paths) from the request buckets
      let kind = 'api';
      try {
        if (isPageFile(req.method, new URL(req.url, 'http://localhost').pathname)) kind = 'static';
      } catch {
        // not a path: an API request (and refused below)
      }
      const over = guard.request(ip, group, kind);
      if (over) {
        status = 429;
        if (!proxyHops) {
          // reached directly: the connection goes, with whatever it pipelined behind this request, and the front
          // door closes that address's new connections while it is blocked
          req.socket.destroy();
          return;
        }
        const who = over.key === ip ? 'this address' : `this network (${over.key})`;
        sendJson(res, 429, { error: `too many requests from ${who}: nothing was done; try again in ${over.retryAfterSec}s`, code: 'RateLimited', limit: 'requests', retryAfterSec: over.retryAfterSec }, { 'retry-after': String(over.retryAfterSec) });
        return;
      }
      url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        let out;
        if (url.pathname === '/api/config' && req.method === 'GET') {
          // answered from memory (its one upstream request, the XLM price, is shared by every visitor and bounded
          // by its timeout): it takes no in-progress slot, so a visitor whose reads are waiting on a slow upstream
          // still gets the page's settings
          out = await answer(req.method, url, () => readJson(req), ip);
        } else if (sharedReadPath(req.method, url.pathname)) {
          const read = joinRead(ip, group, url);
          if (!read) {
            status = 429;
            inProgressAnswer(res, ip, group);
            return;
          }
          out = await read.answer(res);
        } else {
          // API requests in progress (reading a body, waiting on the network) per visitor and /48
          slot = guard.enter(ip, group);
          if (!slot) {
            status = 429;
            inProgressAnswer(res, ip, group);
            return;
          }
          out = await answer(req.method, url, () => readJson(req), ip);
        }
        status = out.status;
        if (res.destroyed) return; // the visitor left (a reload): nothing to write
        if (!res.headersSent) {
          sendJson(res, status, out.body, status === 413 ? { ...out.headers, connection: 'close' } : out.headers);
        } else res.end();
      } else if (url.pathname === '/healthz') {
        // readiness, from memory: no upstream request, no token of the API's
        status = draining ? 503 : 200;
        const body = { ok: !draining, draining, uptimeSec: Math.floor((now() - startedAt) / 1000) };
        // the operator's parts (the rehearsal keeper's status: what it last did, visitor work it waited for, when it
        // looks next) only to the operator, never to a visitor
        const parts = operatorView(req.socket.remoteAddress, req.headers['x-forwarded-for'], proxyHops) ? healthParts : [];
        for (const [name, part] of parts) {
          try {
            body[name] = part();
          } catch (e) {
            body[name] = { error: String(e?.message ?? e).slice(0, 200) };
          }
        }
        if (req.method === 'HEAD') {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          res.end();
        } else if (req.method === 'GET') sendJson(res, status, body);
        else {
          status = 405;
          sendJson(res, 405, { error: 'use GET', code: 'MethodNotAllowed' });
        }
      } else {
        const served = serveStatic(req, res, url.pathname);
        if (served === null) {
          status = 404;
          sendJson(res, 404, { error: 'not found', code: 'NotFound' });
        } else status = served;
      }
    } catch (e) {
      const [st, body] = errorBody(e);
      status = st;
      if (st === 500) log(`internal error on ${req.method} ${url?.pathname}: ${e?.stack ?? e}`);
      if (!res.headersSent) sendJson(res, st, body);
      else res.end();
    } finally {
      slot?.leave();
      // the rehearsal keeper's requests say so, without its throwaway recipient's address
      if (url?.pathname?.startsWith('/api/')) requestLog(`${keeper ? 'keeper ' : ''}${req.method} ${keeper ? url.pathname.replace(/G[A-Z2-7]{55}/g, 'G…') : url.pathname} ${status} ${now() - t0}ms`);
    }
  }

  /** The API without a socket (simulations and tests): `ip` is the client address as the socket would give it. */
  function request({ method = 'GET', path, body, ip = '127.0.0.1', headers = {} }) {
    const url = new URL(path, 'http://localhost');
    const key = clientKeyOf(clientIpFrom(ip, headers['x-forwarded-for'], proxyHops));
    return answer(method, url, async () => {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'BadJson', 'the body is not a JSON object');
      return JSON.parse(toJson(body));
    }, key);
  }

  /** All instances' open sessions as one map (tests read them). */
  const sessions = {
    get size() {
      return Object.values(lanes).reduce((n, l) => n + l.sessions.size, 0);
    },
    get: (id) => findSession(id)[1],
    has: (id) => findSession(id)[1] !== undefined,
    *keys() {
      for (const l of Object.values(lanes)) {
        l.sessions.prune();
        yield* l.sessions.map.keys();
      }
    },
    *values() {
      for (const l of Object.values(lanes)) yield* l.sessions.values();
    },
  };
  /** The recent landing costs of every instance, by contract (makeCostHistory's methods). */
  const costs = {
    refresh: () => Promise.all([...new Set(Object.values(lanes).map((l) => l.costs))].map((c) => c.refresh())),
    landed: (contract, point) => laneOfContract(contract)?.costs.landed(contract, point) ?? false,
    quoteInputs: (contract, sourceDomain = null) => {
      const lane = laneOfContract(contract);
      if (!lane) throw new Error(`no instance on contract ${contract}`);
      return lane.costs.quoteInputs(contract, sourceDomain);
    },
  };

  return {
    handler,
    request,
    sessions,
    instances,
    lanes,
    config,
    priceSource,
    costs,
    balances,
    limiter,
    penalties,
    guard,
    proxyHops,
    budgets,
    ownFetch,
    ownRpc,
    accountCache,
    txCache,
    drain,
    keeperView,
    healthParts,
    practice,
    get draining() {
      return draining;
    },
    get landingsInProgress() {
      return landingsInProgress;
    },
  };
}

/** Whether a socket address is this machine's own (IPv4 127.0.0.0/8, IPv6 ::1, or 127.x mapped into IPv6). */
export function isLoopback(address) {
  const a = String(address ?? '');
  return a === '::1' || /^(::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/i.test(a);
}

/**
 * Whether a /healthz request is the operator's, who also sees its operator parts (the rehearsal keeper's status).
 * Behind trusted proxies (`hops`, TRUST_PROXY 1 or more): a request with no X-Forwarded-For at all, which only the
 * proxy itself sends (on the public demo the Durable Object's status and readiness requests; every visitor's
 * request passes the Pages Function, which writes the header, and the Worker, which refuses one without it). With
 * no proxy: a request from this machine (a loopback socket address). Anything else is a visitor's.
 */
export function operatorView(remoteAddress, forwardedFor, hops = 0) {
  return hops ? forwardedFor === undefined : isLoopback(remoteAddress);
}

/**
 * `log` at most `perMin` lines a minute: past that, lines are counted and the first line of a later minute says
 * how many were left out (a flood of requests cannot fill the log). Returns the limited log function.
 */
export function rateLimitedLog(log, { perMin = LOG_LINES_PER_MIN, now = Date.now } = {}) {
  let minute = -1;
  let lines = 0;
  let dropped = 0;
  return (m) => {
    const t = Math.floor(now() / 60_000);
    if (t !== minute) {
      if (dropped) log(`(${dropped} log lines left out in the last minute with lines: over ${perMin} a minute)`);
      minute = t;
      lines = 0;
      dropped = 0;
    }
    if (lines >= perMin) {
      dropped++;
      return;
    }
    lines++;
    log(m);
  };
}

/**
 * The listening socket in front of the relayer's HTTP server (door.mjs frontDoor): when clients reach the
 * relayer directly, a new connection is closed at once, before anything is read, when its visitor or group is
 * blocked (it ran out of request tokens), has its most open connections (perClient, perGroup; max in all) or
 * opened too many lately (connectPerClient, connectPerGroup). With `trustProxy` the connections are the proxy's:
 * only `max` applies (the proxy must cap connections per client). Returns { server (listen on it), open,
 * penalties }.
 */
export function openFrontDoor(httpServer, { penalties, trustProxy = false, perClient = MAX_CONNECTIONS_PER_CLIENT, perGroup = MAX_CONNECTIONS_PER_GROUP, max = MAX_CONNECTIONS, log = () => {}, now = Date.now, ...rest } = {}) {
  return frontDoor(httpServer, { keyOf: clientKeyOf, groupOf, penalties, trustProxy, perClient, perGroup, max, now, log: rateLimitedLog(log, { perMin: 60, now }), ...rest });
}

/**
 * How many reverse proxies in front of the relayer are trusted to append to X-Forwarded-For: TRUST_PROXY
 * unset or '0' -> 0 (the socket address is the client), '1' -> one (the usual single proxy), up to 5.
 * true counts as 1. Anything else is refused at start rather than guessed.
 */
export function proxyHopsFrom(v) {
  if (v === undefined || v === null || v === false || v === '' || v === 0 || v === '0') return 0;
  if (v === true) return 1;
  const n = typeof v === 'number' ? v : /^\d+$/.test(String(v)) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > 5) throw new Error(`TRUST_PROXY must be the number of trusted proxies (0-5), got ${JSON.stringify(v)}`);
  return n;
}

/**
 * The client address a per-IP limit counts: with `hops` trusted proxies, the entry the outermost trusted
 * proxy appended to X-Forwarded-For, the hops-th from the right (each proxy appends the address it was
 * reached from, so everything to the left of it is whatever the client sent and is never trusted). With
 * no trusted proxy, or a header shorter than the trusted chain (a request that did not pass through
 * them all), the socket address.
 */
export function clientIpFrom(remoteAddress, forwardedFor, hops = 0) {
  const socket = remoteAddress ?? 'unknown';
  if (!hops) return socket;
  const list = (Array.isArray(forwardedFor) ? forwardedFor.join(',') : String(forwardedFor ?? ''))
    .split(',')
    .map((x) => x.trim());
  // a header shorter than the trusted chain (the request did not pass through every proxy), or an empty
  // entry where the outermost proxy's should be: the socket address
  return list[list.length - hops] || socket;
}

/**
 * An IPv4 address in any spelling inet_aton accepts ("192.0.2.1", "192.000.002.001", "0xc0.0.2.1",
 * "3221225985", "192.0.513") -> its dotted-decimal form, or null. A leading zero makes a part octal, as
 * inet_aton reads it.
 */
export function canonicalIPv4(s) {
  const parts = String(s).split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = [];
  for (const p of parts) {
    let n;
    if (/^0x[0-9a-f]+$/i.test(p)) n = parseInt(p.slice(2), 16);
    else if (/^0[0-7]*$/.test(p)) n = parseInt(p, 8);
    else if (/^[1-9]\d*$/.test(p)) n = Number(p);
    else return null;
    if (!Number.isSafeInteger(n)) return null;
    nums.push(n);
  }
  const last = nums.pop();
  if (nums.some((n) => n > 255) || last >= 2 ** (8 * (4 - nums.length))) return null;
  let v = 0;
  for (const n of nums) v = v * 256 + n;
  v = v * 2 ** (8 * (4 - nums.length)) + last;
  return [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join('.');
}

/**
 * The key a client's limits are counted under (a visitor): an IPv4 address in dotted-decimal form; an IPv6
 * address by its /64 ("2001:db8:1:2::/64"), since one host commonly holds a whole /64 and could otherwise
 * take a new address for each request; an IPv6 address that carries an IPv4 address (IPv4-mapped
 * "::ffff:192.0.2.1", how a dual-stack socket reports an IPv4 client; IPv4-translated "::ffff:0:192.0.2.1";
 * IPv4-compatible "::192.0.2.1"), and a 6to4 address (2002:c000:0201::/48, the /48 that belongs to 192.0.2.1)
 * or a Teredo address (2001:0::/32, whose last 32 bits are the client's public IPv4 address inverted), as that
 * IPv4 address, so one IPv4 client is one visitor however it is spelled or tunnelled. A zone ("%eth0"), brackets and a port some proxies append ("[v6]:443", "v4:5678") are dropped.
 * Anything that is not an address is "?" and the first 60 characters (all of them one group, "?": groupOf).
 */
export function clientKeyOf(address) {
  let a = String(address ?? '').trim();
  let m;
  if ((m = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(a))) a = m[1];
  else if ((m = /^([0-9a-fx.]+):\d{1,5}$/i.exec(a))) a = m[1];
  const zone = a.indexOf('%');
  if (zone > 0 && isIPv6(a.slice(0, zone))) a = a.slice(0, zone);
  if (isIPv6(a)) {
    const g = ipv6Groups(a);
    const v4 = () => `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
    const zero = (from, to) => g.slice(from, to).every((x) => x === 0);
    if (zero(0, 5) && g[5] === 0xffff) return v4(); // ::ffff:a.b.c.d (IPv4-mapped)
    if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return v4(); // ::ffff:0:a.b.c.d (IPv4-translated)
    if (zero(0, 6) && g[6] >= 0x0100) return v4(); // ::a.b.c.d (IPv4-compatible; not :: or ::1)
    if (g[0] === 0x2002) return `${g[1] >> 8}.${g[1] & 255}.${g[2] >> 8}.${g[2] & 255}`; // 6to4: 2002:AABB:CCDD::/48
    if (g[0] === 0x2001 && g[1] === 0) {
      const [a, b] = [g[6] ^ 0xffff, g[7] ^ 0xffff]; // Teredo: the client's public address, inverted
      return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
    }
    return `${g.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64`;
  }
  const v4 = /^[0-9a-fx.]+$/i.test(a) ? canonicalIPv4(a) : null;
  if (v4) return v4;
  return `?${a.slice(0, 60) || 'unknown'}`;
}

/** A valid IPv6 address (isIPv6, no zone) -> its eight 16-bit groups. */
function ipv6Groups(a) {
  let s = a.toLowerCase();
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4) {
    const [b0, b1, b2, b3] = v4.slice(1).map(Number);
    s = `${s.slice(0, v4.index)}${((b0 << 8) | b1).toString(16)}:${((b2 << 8) | b3).toString(16)}`;
  }
  const [head, tail] = s.includes('::') ? s.split('::') : [s, null];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === null ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  return groups.map((x) => parseInt(x, 16));
}

/** Reads a JSON body of at most BODY_LIMIT bytes. */
export function readJson(req, limit = BODY_LIMIT) {
  return new Promise((resolveBody, reject) => {
    const type = String(req.headers['content-type'] ?? '');
    if (!/^application\/json\b/i.test(type)) {
      req.resume();
      reject(new HttpError(415, 'UnsupportedMediaType', 'send application/json'));
      return;
    }
    if (Number(req.headers['content-length']) > limit) {
      req.resume();
      reject(new HttpError(413, 'TooLarge', `body over ${limit} bytes`));
      return;
    }
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        reject(new HttpError(413, 'TooLarge', `body over ${limit} bytes`));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (over) return;
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
        resolveBody(v);
      } catch {
        reject(new HttpError(400, 'BadJson', 'the body is not a JSON object'));
      }
    });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------- main

function readRelayerKey(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8').trim();
  } catch (e) {
    throw new Error(`cannot read the relayer secret file (${e.code ?? 'error'})`);
  }
  try {
    return Keypair.fromSecret(text);
  } catch {
    throw new Error('the relayer secret file does not hold a valid S... secret'); // never echo its content
  }
}

/**
 * A relayer key from the environment: `name` holds the S... secret itself (how a container platform passes a
 * secret), or `fileName` a path to a file holding it (default `fallback`, from the repository root). Never both:
 * a start with both is refused. The value is deleted from `env` as soon as it is seen (also when it is refused);
 * it is never logged or echoed.
 */
export function relayerKeyFrom(env, name, fileName, fallback, fromRoot) {
  const inline = env[name];
  if (inline !== undefined) {
    delete env[name];
    if (env[fileName]) throw new Error(`set ${name} or ${fileName}, not both`);
    try {
      return Keypair.fromSecret(String(inline).trim());
    } catch {
      throw new Error(`${name} does not hold a valid S... secret`); // never echo its content
    }
  }
  return readRelayerKey(fromRoot(env[fileName], fallback));
}

const stamp = () => new Date().toISOString().slice(11, 19);
const consoleLog = (m) => console.log(`${stamp()} ${m}`);

/**
 * The relayer process as `npm run relayer` (and `npm run demo`) start it: its settings from `env`, then
 * it listens, keeps the recent landing costs fresh and watches the relayer accounts' XLM (topping them up
 * on testnet). Returns { app, server, url, close() (at once), stop() (drain first: SIGTERM), rpcServer (the RPC
 * client it uses, with read retries) }.
 *   PORT (8787; 0 picks a free one), HOST (127.0.0.1), TRUST_PROXY (0), XLM_USD, RPC_URL, HORIZON_URL,
 *   RELAYER_SECRET_FILE (.testnet/gw-relayer.secret: the Circle-bound instance's relayer account),
 *   REHEARSAL_RELAYER_SECRET_FILE (.testnet/gw-relayer2.secret: the rehearsal instance's, read only when the
 *   deployment gives that instance its own account), RELAYER_SECRET and REHEARSAL_RELAYER_SECRET (the keys
 *   themselves, for container platforms: read once and deleted from `env`; never together with the same key's
 *   *_FILE), DEPLOYMENTS_FILE (deployments/testnet.json), PIN_FILE (unset: the page's apps/web/deployment.mjs;
 *   npm run demo: its local pin), AUTO_TOPUP ('0': never top up), FRIENDBOT_URL, KEEPER_IDLE_MIN (unset: off; a
 *   positive number of minutes: the rehearsal keeper, keeper.mjs, lands one test-token rehearsal of its own when no
 *   landing on the rehearsal contract is newer than that; the public demo sets 150), KEEPER_CHECK_MIN (10: minutes
 *   between its looks; at most 1,440), PRACTICE_EVM_SECRET or PRACTICE_EVM_SECRET_FILE (unset: no practice
 *   transfers; a testnet-only Base Sepolia private key, read once and deleted from `env`: practice.mjs), PRACTICE_EVM_RPC
 *   (comma-separated Base Sepolia nodes instead of practice.mjs' public ones).
 * With TRUST_PROXY 1 or more the per-IP limits believe X-Forwarded-For, so the relayer must be reachable
 * only through those proxies (keep HOST 127.0.0.1, or firewall the port); with TRUST_PROXY 0 the connections
 * per address are capped and rate-limited here (openFrontDoor). Relative paths are from the repository root.
 * `overrides` go to createRelayer as they are (tests: limits, fetchImpl); `timeouts` replace HTTP_TIMEOUTS entries;
 * `keeper` goes to startKeeper (tests: fetchImpl for the page's upstream reads, priceCheck, setTimer, landing).
 * Returns { ..., keeper (null when it is off) } too.
 */
export async function startRelayer({ env = process.env, root = ROOT, log = consoleLog, overrides = {}, timeouts = {}, keeper: keeperOptions = {} } = {}) {
  const fromRoot = (p, fallback) => (p ? resolve(root, p) : join(root, fallback));
  let relayerKeypair;
  let rehearsalRelayerKeypair = null;
  let deployments;
  let instances;
  let practiceKey = null;
  try {
    practiceKey = practiceKeyFrom(env, (p) => fromRoot(p));
    deployments = JSON.parse(readFileSync(fromRoot(env.DEPLOYMENTS_FILE, 'deployments/testnet.json'), 'utf8'));
    relayerKeypair = relayerKeyFrom(env, 'RELAYER_SECRET', 'RELAYER_SECRET_FILE', '.testnet/gw-relayer.secret', fromRoot);
    instances = instancesFrom(deployments);
    if (instances.rehearsal.relayer !== relayerKeypair.publicKey()) {
      rehearsalRelayerKeypair = relayerKeyFrom(env, 'REHEARSAL_RELAYER_SECRET', 'REHEARSAL_RELAYER_SECRET_FILE', '.testnet/gw-relayer2.secret', fromRoot);
    }
  } finally {
    // whatever happened above: no key is left in the environment (one this deployment does not need either)
    delete env.RELAYER_SECRET;
    delete env.REHEARSAL_RELAYER_SECRET;
    delete env.PRACTICE_EVM_SECRET;
  }
  const practice = practiceKey ? { key: practiceKey, rpcUrls: practiceRpcsFrom(env) } : null;
  const rpcUrl = env.RPC_URL ?? RPC_TESTNET;
  const accounts = [...new Set(Object.values(instances).map((i) => i.relayer))];
  // the rehearsal keeper (keeper.mjs): off unless KEEPER_IDLE_MIN is a positive number; its requests to this
  // process carry a token made here, kept in memory only
  const port = Number(env.PORT ?? 8787);
  const host = env.HOST ?? '127.0.0.1';
  const keeperWanted = keeperSettings(env);
  const keeperBase = keeperBaseFor(host);
  const keeperOff = keeperWanted.set && !keeperWanted.enabled ? keeperWanted.reason : keeperWanted.enabled && !keeperBase ? `HOST ${host} is not reachable on this machine's loopback address` : null;
  const keeperToken = keeperWanted.enabled && keeperBase ? randomBytes(32).toString('base64url') : null;
  // every request goes through the upstream budgets (createRelayer), read retries outside them (rpcRetries)
  const rawRpc = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://'), timeout: RPC_TIMEOUT_MS });
  const trustProxy = proxyHopsFrom(env.TRUST_PROXY);
  const app = createRelayer({
    deployments,
    relayerKeypair,
    rehearsalRelayerKeypair,
    rpcServer: rawRpc,
    rpcRetries: { log, mustExist: accounts },
    horizonUrl: env.HORIZON_URL ?? HORIZON_TESTNET,
    trustProxy,
    pinFile: env.PIN_FILE ? fromRoot(env.PIN_FILE) : null,
    log,
    xlmUsd: env.XLM_USD ?? null,
    autoTopUp: env.AUTO_TOPUP === '0' ? false : { ...(env.FRIENDBOT_URL ? { friendbot: env.FRIENDBOT_URL } : {}) },
    keeperToken,
    practice,
    ...overrides,
  });
  let answering = 0; // requests whose answer is not yet written (stop waits for them before closing connections)
  const t = { ...HTTP_TIMEOUTS, ...timeouts };
  const httpServer = http.createServer({ connectionsCheckingInterval: t.connectionsCheckingInterval }, (req, res) => {
    answering++;
    res.once('close', () => answering--);
    return app.handler(req, res);
  });
  httpServer.requestTimeout = t.requestTimeout;
  httpServer.headersTimeout = t.headersTimeout;
  httpServer.keepAliveTimeout = t.keepAliveTimeout;
  const door = openFrontDoor(httpServer, { penalties: app.penalties, trustProxy: Boolean(trustProxy), log });
  const server = door.server;
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, host, ok);
  });
  // The HTTP server never listens itself (the front door hands it its connections), and Node starts an HTTP
  // server's connection tracking on its 'listening' event: without this, headersTimeout and requestTimeout
  // are never enforced and closeIdleConnections / closeAllConnections find nothing to close.
  httpServer.emit('listening');
  const url = `http://${host === '0.0.0.0' ? 'localhost' : host}:${server.address().port}/`;
  log(`relayer on testnet: circle ${app.instances.circle.relayer}, rehearsal ${app.instances.rehearsal.relayer}; ${url}`);
  app.priceSource.get().catch(() => {}); // warm the price cache before the first page asks
  app.costs.refresh(); // the recent landing costs the first quote needs
  app.balances.refresh().catch(() => {}); // the relayer accounts' XLM (and a top-up when one is low)
  if (app.practice) {
    log(`practice transfers: on, from ${app.practice.wallet} on Base Sepolia`);
    app.practice.start(); // its balances, before the first page asks
  }
  const timers = [setInterval(() => app.costs.refresh(), COST_REFRESH_MS), setInterval(() => app.balances.refresh().catch(() => {}), BALANCE_REFRESH_MS)];
  for (const t of timers) t.unref();
  let keeper = null;
  if (keeperToken) {
    // the page's own upstream reads (Horizon, the public RPC, the mainnet order book) as the relayer's own requests,
    // under its budgets: the keeper reads from this machine's address, not a visitor's
    const upstream = keeperOptions.fetchImpl ?? overrides.fetchImpl ?? globalThis.fetch;
    const upstreamFetch = budgetedFetch(upstream, [
      [HORIZON_BY_NETWORK.testnet, app.budgets.horizon],
      [env.HORIZON_URL ?? HORIZON_TESTNET, app.budgets.horizon],
      [HORIZON_MAINNET, app.budgets.mainnet],
      [RPC_BY_NETWORK.testnet, app.budgets.rpc],
    ]);
    const { fetchImpl: _upstream, ...rest } = keeperOptions;
    // the address it listens on, as bound ('localhost' is one of 127.0.0.1 and ::1: the one it got)
    const bound = keeperBaseFor(server.address().address) ?? keeperBase;
    keeper = startKeeper({ settings: keeperWanted, app, base: `${bound}:${server.address().port}`, token: keeperToken, upstreamFetch, log, ...rest });
    app.healthParts.set('keeper', () => keeper.status());
  } else if (keeperOff) {
    log(`keeper: off (${keeperOff})`);
    app.healthParts.set('keeper', () => keeperOffStatus(keeperOff));
  }
  const close = () =>
    new Promise((done) => {
      keeper?.stop();
      app.practice?.stop();
      for (const t of timers) clearInterval(t);
      server.close(() => done());
      httpServer.closeAllConnections?.();
    });
  /**
   * SIGTERM: stop taking in new work (createRelayer drain: 503 Busy 'restarting', no relayer transaction signed or submitted), let the
   * landings already taken in finish (at most `drainMs`), let answers being written finish (at most `graceMs`),
   * then close. One log line at the start and one at the end, with counts only.
   */
  let stopping = null;
  const stop = ({ drainMs = DRAIN_MS, graceMs = CLOSE_GRACE_MS } = {}) => {
    stopping ??= (async () => {
      keeper?.stop(); // no new look or landing of its own; one in progress is a landing like any other below
      const t0 = Date.now();
      const taken = app.landingsInProgress;
      log(`stopping: taking in nothing new; waiting for ${taken} landing(s) in progress (at most ${drainMs / 1000} s)`);
      let timer;
      const timedOut = await Promise.race([app.drain().then(() => false), new Promise((r) => (timer = setTimeout(() => r(true), drainMs)))]);
      clearTimeout(timer);
      const left = app.landingsInProgress;
      app.practice?.stop();
      for (const t of timers) clearInterval(t);
      const closed = new Promise((done) => server.close(() => done()));
      httpServer.closeIdleConnections?.();
      for (const until = Date.now() + graceMs; answering > 0 && Date.now() < until; ) await new Promise((r) => setTimeout(r, 20));
      httpServer.closeAllConnections?.();
      await closed;
      log(`stopped after ${((Date.now() - t0) / 1000).toFixed(1)} s: ${taken - left} landing(s) finished${timedOut ? `, ${left} still in progress when the ${drainMs / 1000} s ran out` : ''}`);
    })();
    return stopping;
  };
  // the RPC client of the relayer's own requests (counted, with read retries)
  return { app, server, httpServer, door, url, close, stop, rpcServer: app.ownRpc, keeper };
}

/**
 * Where the rehearsal keeper reaches its own relayer: the loopback address of the address it listens on (all
 * addresses or a loopback one), or null when it listens on another address only.
 */
export function keeperBaseFor(host) {
  const h = String(host ?? '').replace(/^\[|\]$/g, '');
  if (h === 'localhost') return 'http://localhost';
  if (h === '::' || h === '::1') return 'http://[::1]';
  if (h === '0.0.0.0') return 'http://127.0.0.1';
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return `http://${h}`;
  return null;
}

async function main() {
  const { stop } = await startRelayer();
  let signals = 0;
  const onSignal = () => {
    // the first signal drains; a second one (Ctrl-C again) does not wait
    if (++signals > 1) process.exit(0);
    stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(`relayer: ${e.message}`);
    process.exit(1);
  });
}
