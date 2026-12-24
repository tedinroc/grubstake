// The relayer's fixed numbers and why each is what it is: the networks it talks to, the limits per visitor and per
// network, how many landings may wait and for how long, the caches, and the HTTP server's caps and timeouts. The fee's
// own numbers are in fees.mjs and costs.mjs, the request door's in door.mjs, the upstream budgets' in upstream.mjs.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RPC_BY_NETWORK } from '../../packages/sdk/src/measure.mjs';
import { PUBLIC_HORIZON_BURST, PUBLIC_HORIZON_PER_HOUR } from './upstream.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const RPC_TESTNET = RPC_BY_NETWORK.testnet;
export const HORIZON_TESTNET = 'https://horizon-testnet.stellar.org';
export const EXPLORER_TESTNET = 'https://stellar.expert/explorer/testnet';
export { STELLAR_DOMAIN } from '../../packages/sdk/src/message.mjs';

const HOUR = 3_600_000;
/** The practice transfers of everyone together, in the hour and in the day, and a visitor's in the day (limiter buckets). */
export const PRACTICE_HOUR = 'practice:hour';
export const PRACTICE_DAY = 'practice:day';
export const PRACTICE_OWN_DAY = 'practice:dayOwn';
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
 *   Asking again for an address that has its burn takes none;
 * - offerQuotePerIp/Per48: quotes of the sign-first flow (offers.mjs); offerPerIp/Per48: offers taken in (sent for, or
 *   delivered for), refused ones included; offerGlobal: those of everyone, given back when one ends with nothing burned and
 *   nothing sent. The delivery itself takes a landing of the limits above, and the demo's own burn for one a practice
 *   transfer. The landing goes back too when nothing was sent, but the visitor's own does not when Circle never knew the
 *   burn it named. Asking again for an offer the relayer is working on takes none.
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
  offerQuotePerIp: [30, HOUR],
  offerQuotePer48: [60, HOUR],
  offerPerIp: [20, HOUR],
  offerPer48: [40, HOUR],
  offerGlobal: [240, HOUR],
});
/**
 * Offers of the sign-first flow the relayer keeps in memory (offers.mjs): at most MAX_OFFERS, the oldest finished ones go
 * first and none stays longer than OFFER_KEPT_MS. Being worked on at once: per visitor, per /48 and in all; each asks
 * Circle about once a minute at most after its first minutes, so 40 use up to 2,400 of the hour's 3,600 lookups. Those
 * that wait for a hash the visitor gave have MAX_OPEN_NAMED_BURNS of the places: a hash costs nothing to invent, and the
 * rest stays for the demo's own transfers and the rehearsals. Among them, one whose hash Circle still does not know after
 * OFFER_GIVES_WAY_MS gives its place to a newcomer when all are taken, and at most MAX_OPEN_OFFERS_PER_BURN wait for the same
 * burn: a hash can be read off its chain by anyone (offers.mjs takeSeat).
 */
export const MAX_OFFERS = 500;
export const OFFER_KEPT_MS = 24 * HOUR;
export const MAX_OPEN_OFFERS_PER_CLIENT = 2;
export const MAX_OPEN_OFFERS_PER_GROUP = 4;
export const MAX_OPEN_OFFERS = 40;
export const MAX_OPEN_NAMED_BURNS = 25;
export const MAX_OPEN_OFFERS_PER_BURN = 2;
/** How long one waits for Circle's attestation: normal finality can take about 20 minutes. Asked again, it waits again. */
export const OFFER_WAIT_MS = 30 * 60_000;
/** How long for a hash Circle knows nothing of. It answers "pending" for a burn it has seen, also while finality takes its time. */
export const OFFER_UNKNOWN_MS = 10 * 60_000;
/** How long such an offer is sure of its place. Circle normally knows a burn within seconds of its block. */
export const OFFER_GIVES_WAY_MS = 2 * 60_000;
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

export const BODY_LIMIT = 16 * 1024;
export const MAX_MESSAGE_BYTES = 4096;
export const MAX_ATTESTATION_BYTES = 2048;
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
/** Request log lines a minute at most (one line a minute then says how many were left out). */
export const LOG_LINES_PER_MIN = 600;
