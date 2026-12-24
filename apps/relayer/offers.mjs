// "Sign first, send later" for the relayer: offers signed before the USDC is sent (packages/sdk/src/offer.mjs), quoted,
// taken in, and delivered by the relayer itself once the USDC is there. The recipient need not be there any more.
//
//   POST /api/offer/quote    {instance, recipient, minArrival7?} -> the terms to sign, with every line of the fee. Without
//                            minArrival7: the one-click test deposit (Circle: at least 0.999 USDC of the demo's 1, and the
//                            demo pays the network fee; rehearsal: 100 TESTUSD). 409 AlreadySetUp with the trustline there
//   POST /api/offer/send     {instance, offer, burnTx?} -> {id, state}: the demo sends the deposit itself (Circle: one practice
//                            burn; rehearsal: a message of its own). burnTx: the burn an earlier answer named, after a restart
//   POST /api/offer/deliver  {offer, sourceDomain, txHash} -> {id, state}: for a burn the visitor made
//   GET  /api/offer/:id      sending | attesting | delivering | arrived | failed (with `reason`, and `again`: whether asking
//                            again with the same offer can still help)
//
// Nothing here is a second way to the network. A delivery goes through its instance's lane: the same send queue as the
// landings of that relayer account (one Sender per account, one sequence number), the same enforcing simulation and its
// scheduler, the same landing limits, upstream budgets, XLM thresholds, top-up and drain, the same practice wallet with its
// limits and its one burn per address. All deliveries together are one group of the queue (OFFERS): one turn in each round,
// so however many wait, a landing whose signature lasts minutes is held up by one send a round, which admission counts
// (server.mjs capacity). A delivery can wait: its signature lasts days.
//
// What is known of an offer is in memory (bounded). After a restart the page asks again with the same offer:
// - delivered already: found in the recipient's public transactions, where the signed entry is (deliveryFromRecord);
// - burned for, not delivered: the practice wallet finds its burn on the chain while that is recent (LOOK_BACK_MS), or by
//   the hash the page kept, once Base has shown that it is one (practice.made; else it is a hash like any visitor's); when
//   this process cannot rule out an earlier burn, it says so (409 SendUnsure) and burns nothing;
// - a delivery sent and not seen: the signature works once, so a second one cannot pay twice.
//
// An offer is no secret, but its text is not logged; a log line has the start of its id and of the address.
import { Networks, scValToNative } from '@stellar/stellar-sdk';
import { LandError, enforceLanding } from '../../packages/sdk/src/land.mjs';
import { IRIS_SANDBOX } from '../../packages/sdk/src/iris.mjs';
import { MessageError, STELLAR_DOMAIN } from '../../packages/sdk/src/message.mjs';
import {
  OFFER_ENTRY_MAX_CHARS,
  OFFER_FUNCTION,
  OFFER_VALID_LEDGERS,
  OFFER_VERSION,
  ONE_CLICK_MIN_ARRIVAL7,
  OfferError,
  checkTransfer,
  deliveryFromRecord,
  deliverySession,
  offerIdOf,
  offerNetworkFee,
  offerPin,
  verifyOffer,
} from '../../packages/sdk/src/offer.mjs';
import { MAX_TX_FEE_STROOPS, SPENDABLE, UNIT7, neededArrivalFor, parsePrice7 } from '../../packages/sdk/src/quote.mjs';
import { signFirstFrom } from '../../scripts/pin-deployment.mjs';
import { makeCostHistory } from './costs.mjs';
import { HttpError } from './errors.mjs';
import { groupOf } from './fair.mjs';
import { FEE_BPS, FEE_MIN7, NETWORK_FEE_FLOOR, PRICE_RETRY_MS, quoteLanding } from './fees.mjs';
import { REHEARSAL_AMOUNT6, REHEARSAL_MAX_AMOUNT6, REHEARSAL_MIN_AMOUNT6, format7 } from './parse.mjs';
import { BASE_SEPOLIA_DOMAIN, BURN_TTL_MS, LOOK_BACK_MS, circleLookup, circleReattest } from './practice.mjs';
import { isTransient } from './reads.mjs';
import { MAX_OFFERS, MAX_OPEN_NAMED_BURNS, MAX_OPEN_OFFERS, MAX_OPEN_OFFERS_PER_BURN, MAX_OPEN_OFFERS_PER_CLIENT, MAX_OPEN_OFFERS_PER_GROUP, OFFER_GIVES_WAY_MS, OFFER_KEPT_MS, OFFER_UNKNOWN_MS, OFFER_WAIT_MS } from './settings.mjs';
import { BudgetError, LANDING_RPC_AFTER } from './upstream.mjs';

/** The group every delivery waits under in a lane's queues; no visitor's address reads like it. */
export const OFFERS = '(offers)';
/** A ledger reading this old is made again before an offer's life is judged by it. */
const LEDGER_FRESH_MS = 30_000;
/** A delivery's transaction is valid for this many ledgers (about 5 minutes): past them it is known that it never applied. */
const SEND_WINDOW_LEDGERS = 60;
/** Attempts at a delivery that the network or the relayer's own state put off, and the wait before the next (times the attempt). */
const DELIVER_TRIES = 8;
const DELIVER_RETRY_MS = 15_000;
/** Rounds of polling (Sender.confirm) for a transaction the network took: enough to pass SEND_WINDOW_LEDGERS. */
const CONFIRM_ROUNDS = 6;
/** The most network fee (stroops) the demo pays for a delivery of its own burn; 1 test XLM. */
const COVERED_STROOPS = 10_000_000n;
/** The recipient's newest transactions looked through for a delivery made before. */
const HISTORY_LIMIT = 100;
/** Waits between two looks at Circle: [until this long after the start, wait]; the relayer's own burns are attested within seconds. */
const PRACTICE_PAUSES = [[60_000, 3_000], [300_000, 10_000], [Infinity, 60_000]];
const BURN_PAUSES = [[60_000, 5_000], [300_000, 15_000], [Infinity, 60_000]];
/** The same while Circle knows no transaction of that hash: a mistyped or invented one asks little. */
const UNKNOWN_PAUSES = [[30_000, 5_000], [60_000, 15_000], [Infinity, 60_000]];
/** A wait is cut into steps no longer than this, so that a stop is seen soon. */
const NAP_MS = 5_000;
/** Testnet's ledgers close in 5 to 6 s; an offer's age is never judged younger than it is. */
const SLOW_LEDGER_MS = 6_500;
const AGE_MARGIN_MS = 120_000;
/** A quote's last ledger may lie this far past what this process reads: two readings of the network differ a little. */
const LEDGER_SKEW = 12;

const REHEARSAL_LABEL = 'Test token and mock forwarder, not Circle.';
/** Reasons after which asking again with the same offer cannot help (with the trustline there, not until it is removed); after any other it can. */
const FINAL = new Set(['AlreadySetUp', 'SignatureUsed', 'Expired']);

/** The end of the work on an offer for a reason of the relayer's own (the offer's and the transfer's are OfferError). */
class OfferEnd extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const firstLine = (m) => String(m ?? '').split('\n')[0].slice(0, 300);
const hours = (ms) => Math.round(ms / 3_600_000);

/**
 * The offers of one relayer (createRelayer hands over what it already has; see the call there). Returns null when the
 * deployment names no sign-first contract, else { names (the instances that take offers), pinned, takes(name), route(method,
 * path, readBody, ip), view() (/api/config signFirst), health() (/healthz, the operator's), costs (its cost histories), stop(), idle()
 * and records (tests) }.
 */
export function makeOffers({
  deployments,
  networkPassphrase = Networks.TESTNET,
  lanes,
  limits,
  explorer,
  budgets,
  limiter,
  practice,
  priceSource,
  horizon,
  horizonUrl,
  fetchImpl,
  ownFetch,
  irisUrl = IRIS_SANDBOX,
  now,
  sleep,
  log,
  loadAccount,
  accountCached,
  perVisitor,
  landBuckets,
  practiceBuckets,
  practiceHeld,
  takePractice,
  checkAll,
  assertFunded,
  isLow,
  assertMarketPrice,
  demoPays,
  issueRehearsal,
  rpcVia,
  spend,
  confirmed,
  requireG,
  practiceOff,
  restarting,
  landingTaken,
  isDraining,
  maxOffers = MAX_OFFERS,
  keptMs = OFFER_KEPT_MS,
  maxOpen = MAX_OPEN_OFFERS,
  maxOpenPerClient = MAX_OPEN_OFFERS_PER_CLIENT,
  maxOpenPerGroup = MAX_OPEN_OFFERS_PER_GROUP,
  maxNamed = MAX_OPEN_NAMED_BURNS,
  maxPerBurn = MAX_OPEN_OFFERS_PER_BURN,
  waitMs = OFFER_WAIT_MS,
  unknownMs = OFFER_UNKNOWN_MS,
  givesWayMs = OFFER_GIVES_WAY_MS,
}) {
  const signFirst = signFirstFrom(deployments);
  if (!signFirst) return null;
  const pinned = Object.freeze({
    network: deployments.network,
    networkPassphrase,
    relayer: lanes.circle.relayer,
    instances: {
      circle: { ...lanes.circle.inst, xlmSac: deployments.landing.xlm_sac },
      rehearsal: { ...lanes.rehearsal.inst, xlmSac: deployments.mock_rehearsal.xlm_sac },
    },
    signFirst: Object.freeze(signFirst),
  });
  const pins = new Map(Object.keys(lanes).map((name) => [name, offerPin(pinned, name)]).filter(([, pin]) => pin));
  const histories = new Map(
    [...pins].map(([name, pin]) => [
      name,
      makeCostHistory({ horizonUrl, relayer: pin.relayer, contracts: [pin.contract], functionName: OFFER_FUNCTION, networkPassphrase, floor: NETWORK_FEE_FLOOR, fetchImpl: ownFetch, now, log: (m) => log(`${name} offers ${m}`) }),
    ]),
  );
  let firstLedger = null; // the first ledger this process read: what it quoted is from there on
  let stopped = false;

  // -------------------------------------------------------------- what is known of an offer

  /**
   * id -> { id, instance, kind ('practice' | 'rehearsal' | 'burn'), recipient, fee7, state, burnTx, sourceDomain, landingTx,
   * ledger, minted7, reason, detail, at }, and while it is worked on: checked (verifyOffer), lane, client, group, got (the
   * attested transfer), seat, tokens, since (when it took its place), seen (Circle knows the visitor's burn), burned (the
   * demo burned for it), askedBase (taking it in cost a request to Base). Oldest first.
   */
  const records = new Map();
  const starting = new Map(); // id -> { job, answer }: the answer being made for a first request, and what it asked for
  const seats = new Set(); // { client, group, named }: the offers worked on; named: the burn that only the visitor's word is there for (burnOf), or null
  const running = new Set(); // the promises of their work
  const isOpen = (rec) => rec.state !== 'arrived' && rec.state !== 'failed';
  const tag = (rec) => `offer ${rec.id.slice(0, 8)} (${rec.instance}, ${rec.recipient.slice(0, 6)})`;

  function remember(rec) {
    records.delete(rec.id);
    records.set(rec.id, rec);
    const old = now() - keptMs;
    for (const [id, r] of records) {
      if (r === rec) break;
      if (!isOpen(r) && (records.size > maxOffers || r.at < old)) records.delete(id);
    }
    return rec;
  }
  /** The end of the work on `rec`: what it no longer needs is let go, and the places nothing was burned or sent for go back. */
  function finish(rec, state, more) {
    if (!isOpen(rec)) return;
    Object.assign(rec, { state, ...more, at: now() });
    letGo(rec);
    log(`${tag(rec)}: ${state}${rec.reason ? ` (${rec.reason})` : ''}${rec.landingTx ? ` ${rec.landingTx}` : ''}`);
  }
  /**
   * One that ends as BurnUnknown keeps its visitor's own landing taken: a place held for an invented hash costs who invents
   * it one of the hour's few. A hash corrected while its offer waits costs none (begin: the new one takes its place), and
   * what everybody shares always goes back.
   */
  function letGo(rec) {
    seats.delete(rec.seat);
    const back = rec.reason === 'BurnUnknown' ? rec.tokens?.filter(([, key]) => key === '*') : rec.tokens;
    if (!rec.landingTx && back) giveBack([...back, ...(rec.burned ? [] : [EVERYONE])]);
    for (const k of ['checked', 'lane', 'got', 'burn', 'seat', 'tokens', 'client', 'group', 'since', 'seen', 'burned', 'askedBase']) delete rec[k];
  }
  const fail = (rec, { reason, detail }) => finish(rec, 'failed', { reason, detail });

  const answerOf = (rec) => ({
    id: rec.id,
    state: rec.state,
    instance: rec.instance,
    ...(rec.instance === 'rehearsal' ? { label: REHEARSAL_LABEL } : {}),
    recipient: rec.recipient,
    burnTx: rec.burnTx,
    sourceDomain: rec.sourceDomain,
    landingTx: rec.landingTx,
    explorer: rec.landingTx ? `${explorer}/tx/${rec.landingTx}` : null,
    ledger: rec.ledger,
    minted7: rec.minted7,
    fee7: rec.fee7,
    keep7: rec.minted7 === null ? null : rec.minted7 - rec.fee7,
    reason: rec.reason,
    detail: rec.detail,
    again: rec.state === 'failed' && !FINAL.has(rec.reason),
  });

  // -------------------------------------------------------------- limits

  const quoteBuckets = (client, group) =>
    perVisitor('offerquote', null, client, group, [limits.offerQuotePerIp, limits.offerQuotePer48], [`too many sign-first quotes for this address (${limits.offerQuotePerIp[0]} an hour)`, `too many sign-first quotes for this network (${group}: ${limits.offerQuotePer48[0]} an hour)`]);
  const ownOfferBuckets = (client, group) =>
    perVisitor('offer', null, client, group, [limits.offerPerIp, limits.offerPer48], [`this address gave the relayer ${limits.offerPerIp[0]} signed offers in the last hour, the most per visitor`, `this network (${group}) gave the relayer ${limits.offerPer48[0]} signed offers in the last hour, the most per IPv6 /48`]);
  /** Everybody's count: only offers the demo burned or sent for stay in it, so refused and abandoned ones use up nobody else's hour. */
  const EVERYONE = ['offer', '*', limits.offerGlobal, `the relayer took ${limits.offerGlobal[0]} signed offers in the last hour for all visitors together, its limit`];
  const offerBuckets = (client, group) => [...ownOfferBuckets(client, group), EVERYONE];
  const giveBack = (list) => {
    for (const [bucket, key] of list) limiter.unhit(bucket, key);
  };
  /** Whether every place is taken, or, for a burn whose hash the visitor gave (`named`), those places. `mine`: not counted. */
  function full({ named, mine }) {
    const taken = [...seats].filter((s) => s !== mine);
    return taken.length >= maxOpen || (named && taken.filter((s) => s.named).length >= maxNamed);
  }
  const burnOf = ({ sourceDomain, burnTx }) => `${sourceDomain}:${burnTx}`;
  /** Whether as many offers as may wait for the burn `named` (burnOf) already. */
  const crowded = (named, mine) => [...seats].filter((s) => s !== mine && s.named === named).length >= maxPerBurn;
  /** The offers that had `givesWayMs` for a hash Circle did not know when it was last asked: the longest-waiting first. */
  const strays = (mine) => [...records.values()].filter((r) => r.seat?.named && r.seat !== mine && !r.seen && now() - r.since >= givesWayMs).sort((a, b) => a.since - b.since);
  /**
   * 503 Busy when this visitor, its network or everyone together has the most offers being worked on, or the burn has.
   * `named`: burnOf, or true for any burn a visitor may name; `mine`: not counted. `mayFree`: not for want of a place for a
   * named hash that takeSeat may free.
   */
  function assertSeat(client, group, after, { named = false, mine, mayFree = false } = {}) {
    const taken = [...seats].filter((s) => s !== mine);
    const of = (k, v) => taken.filter((s) => s[k] === v).length;
    const [who, limit] =
      of('client', client) >= maxOpenPerClient ? [`this address has ${maxOpenPerClient} offers waiting already, the most at once`, 'client']
      : of('group', group) >= maxOpenPerGroup ? [`this network (${group}) has ${maxOpenPerGroup} offers waiting already, the most at once`, 'client']
      : named && !mayFree && crowded(named, mine) ? [`this transfer is named by ${maxPerBurn} waiting offers already`, 'burn']
      : full({ named, mine }) && !(named && mayFree && strays(mine).length) ? [`the relayer has ${taken.length} offers waiting already, the most at once`, 'offers']
      : [null];
    // a burn others have named: Circle settles it in about 20 minutes, and each try may cost one of the hour's 20 offers
    const sec = limit === 'burn' ? 180 : 60;
    if (who) throw new HttpError(503, 'Busy', `${who}: ${after}; try again in ${sec}s`, { retryAfterSec: sec, limit });
  }
  /**
   * Takes the place `rec.seat`, or throws assertSeat's 503. What Circle is asked here is on the newcomer's group's share.
   *
   * Only `maxPerBurn` offers wait for one burn, for its hash is public and Circle does not say whom it pays before it has
   * attested it. An offer the burn does not pay gives way to one it does: Base's receipt says so at once, and for another
   * chain, or without a practice wallet, Circle does later. So whoever names a stranger's burn does not keep it from them.
   *
   * For a hash just named, when the places for those are all taken, the longest-waiting stray ends as BurnUnknown, if Circle,
   * asked again now, still knows nothing of its hash, or has no such chain. So an invented hash holds a place for
   * `givesWayMs`, not for as long as whoever invents it likes.
   *
   * Turned against others, that rule can only end an offer whose hash Circle does not know. It knows a real burn within
   * seconds of its block, long before the offer can be chosen, and from then on the rule passes it over. One that is still
   * unknown after `givesWayMs` (not mined yet, or Circle is behind) can lose its place while all are taken. The burn then
   * stands, the signature is unused, and the same offer asked for again gets a place in the same way.
   *
   * After the last answer nothing here waits, so the place freed is the newcomer's.
   */
  async function takeSeat(rec, after, mine) {
    const { seat } = rec;
    const via = () => budgets.iris.ticket(seat.group, after).via();
    const isAnswer = (e) => e instanceof MessageError || e?.code === 'BadDomain';
    if (seat.named && crowded(seat.named, mine)) {
      const others = [...records.values()].filter((r) => r.seat !== mine && r.seat?.named === seat.named);
      rec.askedBase ||= practice !== null && rec.sourceDomain === BASE_SEPOLIA_DOMAIN;
      const paid = rec.askedBase ? await practice.paid(rec.burnTx, [rec, ...others].map((r) => r.recipient)) : null;
      for (const old of others) {
        if (!crowded(seat.named, mine)) break;
        const unpaid = paid?.includes(rec.recipient)
          ? !paid.includes(old.recipient)
          : await askCircle(old, via()).then((r) => r.status === 'complete' && r.parsed.recipient !== old.recipient, isAnswer);
        if (!unpaid || !old.seat || old.state !== 'attesting') continue;
        old.dropped = true;
        fail(old, { reason: 'AnotherTransfer', detail: "this transfer does not pay this address through Circle's forwarder: nothing was sent, and the signature is unused" });
      }
    }
    for (const old of seat.named ? strays(mine) : []) {
      if (!full({ named: true, mine })) break;
      const answered = await askCircle(old, via()).then(() => true, isAnswer);
      if (!answered) break; // Circle does not say: nobody gives way
      if (!isOpen(old) || old.seen) continue;
      old.dropped = true;
      fail(old, { reason: 'BurnUnknown', detail: 'Circle still knows no transaction with this hash, and another transfer needed the place: the signature is unused. Check the hash, or ask again with the same offer' });
    }
    assertSeat(seat.client, seat.group, after, { named: seat.named, mine });
    seats.add(seat);
  }

  // -------------------------------------------------------------- the network

  let reading = null;
  /** The current ledger: the send queue's estimate while its last reading is fresh, else read once, for whoever waits, through `server`. */
  async function ledgerOf(lane, server) {
    const { seq, at } = lane.sender.ledger;
    if (!seq || now() - at > LEDGER_FRESH_MS) {
      reading ??= server()
        .getLatestLedger()
        .then((r) => {
          for (const l of Object.values(lanes)) l.sender.observeLedger(r.sequence);
        })
        .finally(() => {
          reading = null;
        });
      await reading;
    }
    const latest = lane.sender.ledgerNow();
    firstLedger ??= latest;
    return latest;
  }
  /** The same for a visitor's request, on its group's share of the RPC budget. */
  async function ledgerFor(lane, group, after) {
    let ticket = null;
    try {
      return await ledgerOf(lane, () => {
        ticket = budgets.rpc.admit(group, 1, after);
        return rpcVia(() => ticket.via(), { visitor: true });
      });
    } finally {
      ticket?.done();
    }
  }
  /** `recipient`'s account, on the visitor's group's share of the Horizon budget. */
  async function accountFor(recipient, group, after) {
    const ticket = accountCached(recipient) ? budgets.horizon.ticket(group, after) : budgets.horizon.admit(group, 1, after);
    try {
      return await loadAccount(recipient, { via: ticket.via(), after });
    } finally {
      ticket.done();
    }
  }
  /**
   * The delivery that used this very offer up, from the recipient's public transactions (the signed entry is in it): what
   * a restart forgot. { landingTx, ledger, minted7 } or null.
   */
  async function deliveredBefore(checked, opts) {
    const { status, body } = await horizon(`/accounts/${checked.recipient}/transactions?order=desc&limit=${HISTORY_LIMIT}`, opts);
    if (status !== 200) return null;
    for (const record of body?._embedded?.records ?? []) {
      const d = deliveryFromRecord(record, { relayer: checked.relayer, contract: checked.contract, networkPassphrase });
      if (d?.offerId === checked.id) return { landingTx: d.hash, ledger: d.ledger, minted7: d.minted7 };
    }
    return null;
  }

  // -------------------------------------------------------------- what an offer pays for

  let marketPrice = null; // the last XLM price that was not the fixed fallback
  /**
   * The XLM price to judge a signed fee by: never the fallback once a real one is known (it is twice the market). For Circle
   * 503 Busy while none is: a fee nobody can judge is neither burned nor sent for.
   */
  async function priceFor(instance, after) {
    const price = await priceSource.get();
    if (price.source !== 'fallback') marketPrice = price;
    else marketPrice = priceSource.last?.() ?? marketPrice; // the newest one read, for whomever that was
    if (marketPrice) return marketPrice;
    if (instance === 'circle') throw new HttpError(503, 'Busy', `the XLM price could not be read from the mainnet order book: ${after}; try again in ${PRICE_RETRY_MS / 1000}s`, { retryAfterSec: PRICE_RETRY_MS / 1000, limit: 'price' });
    return price;
  }
  /**
   * The most network fee (stroops) a delivery under `checked` may declare: what the signed fee leaves after the XLM
   * advance at today's price, so a small move of either comes out of the relayer's service fee and the relayer never pays in.
   * For the demo's own burn (`covered`) the demo pays the network fee, and the signed fee has to cover the advance only.
   */
  function mostStroops(checked, price, covered) {
    const { advanceValue7 } = quoteLanding({ arrival7: checked.minArrival7, xlmAdvance7: checked.xlm7, price, networkFeeStroops: 0n }).breakdown;
    const left7 = checked.fee7 - advanceValue7;
    if (left7 < 0n) return 0n;
    if (covered) return COVERED_STROOPS;
    const most = (left7 * UNIT7) / parsePrice7(price.xlmUsd);
    return most > MAX_TX_FEE_STROOPS ? MAX_TX_FEE_STROOPS : most;
  }
  const quotedNetworkFee = async (lane) => {
    const [own, land] = await Promise.all([histories.get(lane.name).quoteInputs(pins.get(lane.name).contract), lane.costs.quoteInputs(lane.inst.contract)]);
    return offerNetworkFee({ ownCost: own.recentCost, landCost: land.recentCost });
  };
  const tooLow = (after) => `the fee signed in this offer no longer covers the XLM advance and the network fee: ${after}, and the signature is unused. Ask for a new quote and sign again`;

  // -------------------------------------------------------------- POST /api/offer/quote

  function laneOf(instance) {
    if (instance !== 'circle' && instance !== 'rehearsal') throw new HttpError(400, 'BadInstance', "instance must be 'rehearsal' or 'circle'");
    if (!pins.has(instance)) throw new HttpError(404, 'NotFound', `no sign-first contract is deployed for the ${instance} instance`);
    return lanes[instance];
  }
  /** The least that must arrive, as asked for: a decimal string of 7-decimal units; undefined when it was left out. */
  function minimumOf(raw) {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'string' || !/^[1-9]\d{0,17}$/.test(raw)) throw new HttpError(400, 'BadAmount', 'minArrival7 must be a decimal string of 7-decimal units above zero, e.g. "250000000" for 25');
    return BigInt(raw);
  }
  /** What a rehearsal sends for an offer over `min7`: exactly that, in 6 decimals; 400 outside the rehearsal's bounds. */
  function rehearsalAmount(min7) {
    const amount6 = (min7 + 9n) / 10n;
    if (min7 % 10n || amount6 < REHEARSAL_MIN_AMOUNT6 || amount6 > REHEARSAL_MAX_AMOUNT6) {
      throw new HttpError(400, 'BadAmount', `a rehearsal sends between ${format7(REHEARSAL_MIN_AMOUNT6 * 10n)} and ${format7(REHEARSAL_MAX_AMOUNT6 * 10n)}, with at most 6 decimals`);
    }
    return amount6;
  }
  const alreadySetUp = (recipient, lane) =>
    new HttpError(409, 'AlreadySetUp', `${recipient} already has the ${lane.inst.asset.split(':')[0]} trustline: a deposit can be forwarded to it directly, nothing to sign and no fee`);

  /** Whether the demo could burn for `recipient` now, as far as is known: refused before anything is signed. */
  function assertPractice(recipient, client, group, after) {
    if (!practice) throw practiceOff();
    if (practice.joined(recipient)) return; // it has its burn: none is made
    practice.assertOpen();
    checkAll(practiceBuckets(client, group), after);
    const { reason } = practice.view({ outside: practiceHeld() });
    if (reason === 'empty') throw new HttpError(503, 'PracticeEmpty', `the practice wallet has too little test USDC or test ETH on Base Sepolia for another transfer: ${after}`, { retryAfterSec: 600 });
    if (reason === 'busy') throw new HttpError(503, 'Busy', `an earlier transfer from the demo's wallet is not mined yet: ${after}; try again in 30s`, { retryAfterSec: 30, limit: 'practice' });
  }

  async function quote(body, ip) {
    const lane = laneOf(body.instance);
    const pin = pins.get(lane.name);
    const recipient = requireG(body.recipient, 'recipient');
    const asked = minimumOf(body.minArrival7);
    const group = groupOf(ip);
    const after = 'nothing to sign yet';
    const oneClick = lane.name === 'circle' && asked === undefined;
    const min7 = asked ?? (oneClick ? ONE_CLICK_MIN_ARRIVAL7 : REHEARSAL_AMOUNT6 * 10n);
    if (lane.name === 'rehearsal') rehearsalAmount(min7);
    assertFunded(lane, after);
    // what would refuse the offer now is said before it is signed
    checkAll([...offerBuckets(ip, group), ...landBuckets(lane.name, ip, group)], after);
    assertSeat(ip, group, after, { named: lane.name === 'circle' && !oneClick, mayFree: true });
    if (oneClick) assertPractice(recipient, ip, group, after);
    const buckets = quoteBuckets(ip, group);
    limiter.takeAll(buckets);
    try {
      const account = await accountFor(recipient, group, after);
      const forInst = account.instances[lane.name];
      if (forInst.hasTrustline) throw alreadySetUp(recipient, lane);
      const price = await priceSource.get();
      assertMarketPrice(lane.name, price);
      if (price.source !== 'fallback') marketPrice = price;
      const { networkFeeStroops, basis } = await quotedNetworkFee(lane);
      const xlm7 = forInst.quoteAdvance;
      const { q, breakdown } = quoteLanding({ arrival7: min7, xlmAdvance7: xlm7, price, networkFeeStroops, networkFeeCovered: oneClick });
      if (!q.ok || q.fee7 >= min7) {
        const needed7 = neededArrivalFor({ xlmAdvance7: xlm7, xlmUsd: price.xlmUsd, networkFeeStroops, marginBps: FEE_BPS, minFee7: FEE_MIN7, networkFeeCovered: oneClick });
        const code = lane.inst.asset.split(':')[0];
        throw new HttpError(422, 'ArrivalTooSmall', `setting this address up costs ${format7(q.fee7)} ${code}, and only ${format7(min7)} ${code} would have to arrive: ${after}. At current prices at least ${format7(needed7)} ${code} must arrive`, { neededArrival7: needed7, fee7: q.fee7, breakdown });
      }
      const latestLedger = await ledgerFor(lane, group, after);
      return {
        v: OFFER_VERSION,
        network: pin.network,
        instance: lane.name,
        ...(lane.name === 'rehearsal' ? { label: REHEARSAL_LABEL } : {}),
        contract: pin.contract,
        recipient,
        relayer: pin.relayer,
        asset: pin.asset,
        fee7: q.fee7,
        xlm7,
        minArrival7: min7,
        keep7: q.keep7,
        validUntilLedger: latestLedger + OFFER_VALID_LEDGERS,
        latestLedger,
        coversNetworkFee: oneClick,
        accountExists: account.exists,
        networkFeeBasis: basis,
        price: breakdown.price,
        breakdown,
      };
    } catch (e) {
      if (e instanceof HttpError && e.status === 503) giveBack(buckets);
      throw e;
    }
  }

  // -------------------------------------------------------------- taking an offer in

  /** The record of a posted offer that this process has already, by the id of its entry alone; null for anything else. */
  function knownOf(offer) {
    const text = offer?.entryXdr;
    if (typeof text !== 'string' || !text || text.length > OFFER_ENTRY_MAX_CHARS) return null;
    try {
      return records.get(offerIdOf(text)) ?? null;
    } catch {
      return null;
    }
  }
  /**
   * Whether `job` is answered by what `rec` is doing or did. A failed one starts again. A burn named while another of the
   * visitor's own is still waited for replaces it (a mistyped hash would otherwise hold the offer), unless `client` is
   * somebody else and Circle knows the first one: a copy of an offer takes no deposit's place. One named while the demo's
   * own transfer is under way is refused: the offer is good for one delivery.
   */
  function joins(rec, job, client) {
    if (rec.state === 'failed') return false;
    if (rec.state === 'arrived' || job.kind !== 'burn' || job.burnTx === rec.burnTx) return true;
    if (rec.kind === 'burn' && rec.state !== 'attesting') return true;
    if (rec.kind === 'burn' && (rec.client === client || !rec.seen)) return false;
    throw new HttpError(409, 'OfferBusy', 'this offer is waiting for another transfer already, and it is good for one delivery: nothing was changed', { id: rec.id, state: rec.state });
  }

  /**
   * Whether this process would know of a burn that was made for this offer. A quoted offer says itself when it was quoted
   * (OFFER_VALID_LEDGERS before its last ledger), and no burn for it can be older than that: so yes when that is within the
   * practice wallet's look back on the chain, or when this process was there already (it remembers a day of burns).
   */
  function knowsBurns(checked, latest) {
    const quotedAt = checked.validUntilLedger - OFFER_VALID_LEDGERS;
    const ageMs = Math.max(0, latest - quotedAt) * SLOW_LEDGER_MS + AGE_MARGIN_MS;
    return ageMs < LOOK_BACK_MS || (ageMs < BURN_TTL_MS && quotedAt >= firstLedger);
  }

  const httpOf = (e) => (e instanceof OfferError ? new HttpError(e.code === 'Expired' ? 410 : 400, e.code, e.message, e.field ? { field: e.field } : {}) : e);

  /**
   * The delivery an offer that is over was used for, or null. The offer is checked first as it was in its last ledger:
   * a search in public transactions is only for one that was good.
   */
  async function deliveredInTime(lane, offer, group) {
    let checked;
    try {
      checked = verifyOffer(offer, { pinned, relayer: lane.relayer, latestLedger: offer.validUntilLedger - 1 });
    } catch {
      return null;
    }
    const ticket = budgets.horizon.admit(group, 1, 'nothing was sent');
    const found = await deliveredBefore(checked, { via: ticket.via(), after: 'nothing was sent' }).finally(() => ticket.done());
    if (!found) return null;
    return remember({ id: checked.id, instance: lane.name, kind: 'burn', recipient: checked.recipient, fee7: checked.fee7, state: 'arrived', burnTx: null, sourceDomain: null, reason: null, detail: null, at: now(), ...found });
  }

  async function take(lane, offer, ip, job) {
    const known = knownOf(offer);
    if (known && joins(known, job, ip)) return answerOf(known);
    if (pins.has(offer?.instance) && offer.instance !== lane.name) throw new HttpError(400, 'BadInstance', `this offer is for the ${offer.instance} instance`);
    const group = groupOf(ip);
    const after = job.kind === 'practice' ? 'nothing was burned' : 'nothing was sent';
    checkAll(offerBuckets(ip, group), after);
    let latest;
    let checked;
    try {
      latest = await ledgerFor(lane, group, after);
      checked = verifyOffer(offer, { pinned, relayer: lane.relayer, latestLedger: latest });
    } catch (e) {
      if (e instanceof OfferError) limiter.hitAll(ownOfferBuckets(ip, group)); // refused, and counted for who sent it: checking one costs work
      const before = e instanceof OfferError && e.code === 'Expired' ? await deliveredInTime(lane, offer, group) : null;
      if (before) return answerOf(before);
      throw httpOf(e);
    }
    // from here to starting.set() nothing waits: the same offer asked for twice at once is one
    const same = records.get(checked.id);
    if (same && joins(same, job, ip)) return answerOf(same);
    const first = starting.get(checked.id);
    if (first) {
      if (first.job.kind === job.kind && first.job.burnTx === job.burnTx) return first.answer;
      await first.answer.catch(() => {}); // asked for something else: it is judged by what became of the first
      return take(lane, offer, ip, job);
    }
    const answer = begin({ lane, checked, latest, client: ip, group, job, after }).finally(() => starting.delete(checked.id));
    starting.set(checked.id, { job, answer });
    return answer;
  }

  /** The first request for an offer: every refusal comes from here, before anything is burned or sent; then its work goes on alone. */
  async function begin({ lane, checked, latest, client, group, job, after }) {
    assertFunded(lane, after);
    // said to be the demo's own burn, by a page that kept its hash, and this process does not know it: Base is asked
    const said = job.kind === 'practice' && job.burnTx && !practice.joined(checked.recipient);
    assertSeat(client, group, after, { named: job.kind === 'burn', mine: records.get(checked.id)?.seat, mayFree: true });
    const tokens = landBuckets(lane.name, client, group);
    try {
      limiter.takeAll([...offerBuckets(client, group), ...tokens]);
    } catch (e) {
      throw e instanceof HttpError && e.status === 429 ? new HttpError(429, e.code, `${e.message}: ${after}`, e.extra) : e;
    }
    const rec = {
      id: checked.id, instance: lane.name, kind: job.kind, recipient: checked.recipient, fee7: checked.fee7,
      state: job.kind === 'practice' ? 'sending' : job.kind === 'burn' ? 'attesting' : 'delivering',
      burnTx: job.burnTx ?? null, sourceDomain: job.sourceDomain ?? null, landingTx: null, ledger: null, minted7: null, reason: null, detail: null, at: now(),
      checked, lane, client, group, got: null, burn: null, seat: null, tokens, since: now(), seen: false, burned: false, askedBase: Boolean(said),
    };
    try {
      // a burn Base does not show as the demo's is the visitor's word, like any other hash, and is waited for as one
      if (said && !(await practice.made(job.burnTx, checked.recipient))) Object.assign(rec, { kind: 'burn', state: 'attesting' });
      const named = rec.kind === 'burn';
      const sit = () => {
        rec.seat = { client, group, named: named ? burnOf(rec) : null };
        return takeSeat(rec, after, records.get(rec.id)?.seat);
      };
      if (!named) await sit();
      const account = await accountFor(checked.recipient, group, after);
      if (account.instances[lane.name].hasTrustline) {
        const ticket = budgets.horizon.admit(group, 1, after);
        const found = await deliveredBefore(checked, { via: ticket.via(), after }).finally(() => ticket.done());
        if (!found) throw alreadySetUp(checked.recipient, lane);
        letGo(rec); // nothing is sent now
        return answerOf(remember(Object.assign(rec, { state: 'arrived', ...found })));
      }
      if (rec.kind === 'rehearsal') rehearsalAmount(checked.minArrival7);
      if (rec.kind !== 'burn') {
        assertAdvance(checked, account.instances[lane.name], after);
        await assertPays(lane, checked, job, after);
      }
      if (named) await sit(); // after what may refuse it: nobody gives way to an offer that is not taken in
      if (isDraining() || stopped) throw restarting(); // also for a drain that began while the network was asked
      if (rec.kind === 'practice') assertOneClick(rec, latest); // takes the practice limits: last
    } catch (e) {
      const { askedBase } = rec;
      letGo(rec);
      // the relayer's own trouble counts for nobody, except when Base was asked: that costs a request each time
      if (e instanceof HttpError && e.status === 503 && !askedBase) giveBack(ownOfferBuckets(client, group));
      throw httpOf(e);
    }
    const before = records.get(rec.id);
    if (before && isOpen(before)) {
      if (before.state !== 'attesting') {
        letGo(rec); // its transfer came in the meantime and is being delivered
        return answerOf(before);
      }
      // another burn of the visitor's own takes this one's place, and the rest of its time: naming one hash after another
      // does not make the offer a newcomer
      if (!before.seen) rec.since = before.since;
      before.dropped = true;
      letGo(before);
    }
    remember(rec);
    log(`${tag(rec)}: taken in (${rec.kind}), good until ledger ${checked.validUntilLedger}`);
    const work = run(rec).finally(() => running.delete(work));
    running.add(work);
    return answerOf(rec);
  }

  /** 409 AdvanceTooSmall when the signed XLM cannot open what the address needs now: the demo sends nothing that could not arrive. */
  function assertAdvance(checked, { quoteAdvance }, after) {
    if (checked.xlm7 + SPENDABLE >= quoteAdvance) return;
    throw new HttpError(409, 'AdvanceTooSmall', `the ${format7(checked.xlm7)} XLM signed in this offer cannot set this address up now: ${after}, and the signature is unused. Ask for a new quote and sign again`);
  }

  /** 409 FeeTooLow when the signed fee would not pay for the delivery at today's price and costs: known before anything is burned. */
  async function assertPays(lane, checked, job, after) {
    const price = await priceFor(lane.name, after);
    const { networkFeeStroops } = await quotedNetworkFee(lane);
    if (mostStroops(checked, price, job.kind === 'practice') < networkFeeStroops) throw new HttpError(409, 'FeeTooLow', tooLow(after));
  }

  /** What the demo's own burn needs of an offer, and the burn's place in the practice limits (rec.burn makes it). */
  function assertOneClick(rec, latest) {
    const { checked } = rec;
    if (!practice) throw practiceOff();
    if (checked.minArrival7 > ONE_CLICK_MIN_ARRIVAL7) {
      throw new HttpError(409, 'ArrivalBelowMinimum', `the demo sends 1 USDC, of which at least ${format7(ONE_CLICK_MIN_ARRIVAL7)} arrives, and this offer asks for at least ${format7(checked.minArrival7)}: nothing was burned. Send that amount yourself`);
    }
    const have = practice.joined(checked.recipient);
    if (have) {
      rec.burnTx = null;
      rec.burn = () => have;
      return;
    }
    if (rec.burnTx) return; // the page kept it: looked up, never burned again
    if (checked.validUntilLedger > latest + OFFER_VALID_LEDGERS + LEDGER_SKEW) {
      throw new HttpError(400, 'ExpiryTooLong', `the demo sends for offers of at most ${OFFER_VALID_LEDGERS} ledgers (7 days), as it quotes them: nothing was burned`, { field: 'validUntilLedger' });
    }
    if (!knowsBurns(checked, latest)) {
      throw new HttpError(409, 'SendUnsure', 'the relayer cannot tell any more whether it has sent for this offer (it remembers a day, and nothing from before a restart): nothing was burned. Give the transaction of that transfer (burnTx) if there was one, or ask for a new quote and sign again');
    }
    rec.burn = takePractice(checked.recipient, rec.client, rec.group);
  }

  const send = (body, ip) => {
    const lane = laneOf(body.instance);
    if (lane.name === 'rehearsal') return take(lane, body.offer, ip, { kind: 'rehearsal' });
    if (!practice) throw practiceOff();
    const hint = body.burnTx === undefined || body.burnTx === null ? {} : { burnTx: hashOf(body.burnTx, 'burnTx'), sourceDomain: BASE_SEPOLIA_DOMAIN };
    return take(lane, body.offer, ip, { kind: 'practice', ...hint });
  };
  function hashOf(v, what) {
    if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(v)) throw new HttpError(400, 'BadHash', `${what} must be the burn's transaction hash: 0x and 64 hex digits`);
    return v.toLowerCase();
  }

  async function deliver(body, ip) {
    const lane = laneOf(body.offer?.instance);
    if (lane.name !== 'circle') throw new HttpError(400, 'BadInstance', 'a rehearsal has no burn to look up: use /api/offer/send');
    const { sourceDomain } = body;
    if (!Number.isInteger(sourceDomain) || sourceDomain < 0 || sourceDomain > 255 || sourceDomain === STELLAR_DOMAIN) throw new HttpError(400, 'BadDomain', "sourceDomain must be the CCTP domain of the burn's chain, a number (Base: 6)");
    const answer = await take(lane, body.offer, ip, { kind: 'burn', burnTx: hashOf(body.txHash, 'txHash'), sourceDomain });
    if (answer.state !== 'attesting') return answer;
    const waitsUpToSec = Math.round(waitMs / 1000);
    return { ...answer, waitsUpToSec, note: `The relayer looks the burn up at Circle for up to ${Math.round(waitsUpToSec / 60)} minutes and delivers it as soon as Circle attested it; with normal finality that can take about 20 minutes. If Circle does not know the hash, it stops earlier. This page can be closed. If it takes longer, ask again with the same offer.` };
  }

  // -------------------------------------------------------------- the work: wait for the attestation, deliver

  /** Whether the work on `rec` ends here without a word: a stop or a restart (the page asks the next process), or another burn in its place. */
  const over = (rec) => stopped || rec.dropped || isDraining();
  async function nap(rec, ms) {
    for (let left = ms; left > 0 && !over(rec); left -= NAP_MS) await sleep(Math.min(left, NAP_MS));
  }
  const landingRpc = (group) => rpcVia(() => budgets.rpc.landingVia(group), { wait: true });

  /**
   * Why something went wrong, for the visitor: { reason, detail }, with `again` when the next attempt may do better by itself
   * and `look` when the offer may have been used up by a delivery that landed.
   */
  function reasonOf(e) {
    const detail = firstLine(e?.message);
    if (e instanceof OfferError || e instanceof OfferEnd) return { reason: e.code, detail };
    if (e instanceof LandError) {
      if (e.code === 'NetworkFeeAboveQuote' || e.code === 'NetworkFeeTooHigh') return { reason: 'FeeTooLow', detail: tooLow('nothing was sent') };
      if (e.code === 'AlreadySetUp') return { reason: 'AlreadySetUp', detail: 'the address has the trustline already: a deposit can be forwarded to it directly, no fee', look: true };
      if (/Error\(Auth, ExistingValue\)/.test(e.detail ?? '')) return { reason: 'SignatureUsed', detail: 'this signature was used already', look: true };
      if (e.stage === 'failed') return { reason: e.code, detail, look: true, again: true, charged: true }; // it passed the simulation and not the ledger: the next simulation names the cause
      if (e.code === 'Timeout') return { reason: 'Unconfirmed', detail: 'the delivery was sent and no ledger has it yet: ask again with the same offer', look: true };
      if (e.code === 'ExpiredInQueue' || e.code === 'NotApplied' || e.stage === 'load-relayer' || e.stage === 'send') return { reason: 'NotDelivered', detail, again: true };
      return { reason: e.code ?? 'NotDelivered', detail };
    }
    if (e instanceof HttpError) return { reason: e.code === 'NotNeeded' ? 'AlreadySetUp' : e.code, detail, again: e.status === 429 || e.status >= 500 };
    if (e instanceof BudgetError || isTransient(e)) return { reason: 'Upstream', detail: 'the network could not be reached', again: true };
    log(`offers: internal error: ${e?.stack ?? e}`);
    return { reason: 'Internal', detail: 'internal error' };
  }

  async function run(rec) {
    try {
      if (rec.kind === 'rehearsal') rec.got = issueRehearsal(rec.recipient, rehearsalAmount(rec.checked.minArrival7));
      else if (!(await transferOf(rec))) return;
      await deliverIt(rec);
    } catch (e) {
      if (!rec.dropped) fail(rec, reasonOf(e));
    }
  }

  /**
   * Circle's answer about the burn whose hash `rec` waits for (circleLookup). `rec.seen` from then on: it knows the burn. Of
   * several in one transaction the one that pays the offer's address is taken.
   */
  async function askCircle(rec, via) {
    try {
      const r = await circleLookup({ budget: budgets.iris, base: irisUrl, fetchImpl, sourceDomain: rec.sourceDomain, txHash: rec.burnTx, fits: (parsed) => parsed.recipient === rec.recipient, via });
      rec.seen ||= !r.unknown;
      return r;
    } catch (e) {
      if (e instanceof MessageError) rec.seen = true;
      throw e;
    }
  }
  /** What Circle has of the burn now: { messageHex, attestationHex }, or null while there is nothing yet. */
  async function attestationOf(rec) {
    const via = () => budgets.iris.ticket(rec.group, 'nothing was read').via();
    if (rec.kind === 'practice') {
      const s = await practice.status(rec.burnTx, via);
      if (s.status === 'failed') throw new OfferEnd('BurnFailed', "the demo's transfer did not go through: nothing was sent, and the signature is unused");
      rec.state = s.status === 'burning' ? 'sending' : 'attesting';
      return s.status === 'complete' ? { messageHex: s.message, attestationHex: s.attestation } : null;
    }
    const r = await askCircle(rec, via());
    const plain = (h) => h.replace(/^0x/i, '').toLowerCase();
    return r.status === 'complete' ? { messageHex: plain(r.message), attestationHex: plain(r.attestation) } : null;
  }

  /**
   * The burn (made now, for the demo's own) and Circle's attestation of it, waited for at most waitMs: rec.got, once it fits
   * the offer. Circle or the network not answering is waited out like "not yet"; a hash Circle knows nothing of is given up
   * after unknownMs (it answers "pending" for a burn it has seen, however long finality takes). An attestation that expired
   * (a Fast Transfer after about a day) is asked for anew once. Returns false when the work is over (over()).
   */
  async function transferOf(rec) {
    if (rec.burn) {
      const made = await rec.burn();
      Object.assign(rec, { burnTx: made.burnTx, sourceDomain: BASE_SEPOLIA_DOMAIN, burn: null, burned: true });
    }
    const from = now();
    const { checked, lane, group } = rec; // another burn may take this one's place while Circle is asked (letGo)
    let renewed = false;
    for (;;) {
      if (over(rec)) return false;
      let answered = false;
      try {
        const got = await attestationOf(rec);
        answered = true;
        if (got && !over(rec)) {
          rec.state = 'attesting';
          const latestLedger = await ledgerOf(lane, () => landingRpc(group));
          const parsed = checkTransfer(checked, got.messageHex, { latestLedger, margin: LEDGER_SKEW });
          if (over(rec)) return false;
          rec.got = { ...got, parsed };
          rec.state = 'delivering'; // from here no other burn takes its place
          return true;
        }
      } catch (e) {
        if (rec.dropped) return false;
        if (e instanceof MessageError || (e instanceof HttpError && e.status === 404)) throw new OfferError('AnotherTransfer', "this is not a transfer to a Stellar account through Circle's forwarder that can be delivered under this offer");
        if (e instanceof OfferError && e.code === 'MessageExpired') {
          if (!renewed) {
            renewed = true;
            log(`${tag(rec)}: Circle's attestation has expired; asking for a new one`);
            await circleReattest({ budget: budgets.iris, base: irisUrl, fetchImpl, nonce: e.nonce, via: budgets.iris.ownVia() }).catch((x) => log(`${tag(rec)}: not re-attested (${firstLine(x.message)})`));
          }
        } else if (!reasonOf(e).again) throw e;
      }
      const waited = now() - from;
      if (rec.kind === 'burn' && answered && !rec.seen && waited >= unknownMs) throw new OfferEnd('BurnUnknown', `Circle has known no transaction with this hash for ${Math.round(unknownMs / 60_000)} minutes: the signature is unused. Check the hash, or ask again with the same offer`);
      if (waited >= waitMs) throw new OfferEnd('NotAttested', `Circle has not attested this transfer within ${Math.round(waitMs / 60_000)} minutes: the signature is unused. Ask again with the same offer`);
      const [, pause] = (rec.kind === 'practice' ? PRACTICE_PAUSES : rec.seen ? BURN_PAUSES : UNKNOWN_PAUSES).find(([until]) => waited < until);
      await nap(rec, Math.min(pause, waitMs - waited));
    }
  }

  const delivering = new Map(); // instance:recipient -> the end of the delivery before
  /** One delivery at a time per address: a second offer of the same recipient sees the first one's outcome, not a race with it. */
  async function turnOf(rec) {
    const key = `${rec.instance}:${rec.recipient}`;
    const before = delivering.get(key);
    let done;
    const mine = new Promise((r) => (done = r));
    delivering.set(key, mine);
    await before;
    return () => {
      if (delivering.get(key) === mine) delivering.delete(key);
      done();
    };
  }

  async function deliverIt(rec) {
    rec.state = 'delivering';
    const leaveTurn = await turnOf(rec);
    let charged = 0;
    try {
      for (let tries = 1; ; tries++) {
        if (over(rec)) return;
        let why;
        // taken in, as a landing's submission is: a drain from here waits for this attempt
        const leave = landingTaken();
        try {
          finish(rec, 'arrived', await deliverOnce(rec));
          return;
        } catch (e) {
          why = reasonOf(e);
          if (why.look) {
            const found = await lookBack(rec);
            if (found) {
              finish(rec, 'arrived', found);
              return;
            }
          }
        } finally {
          leave();
        }
        const expired = why.reason === 'MessageExpired' && rec.kind !== 'rehearsal';
        // one that failed on the ledger cost its fee: tried again once, not DELIVER_TRIES times
        if (why.charged) charged++;
        if ((!why.again && !expired) || charged > 1 || tries >= DELIVER_TRIES) return void fail(rec, why);
        log(`${tag(rec)}: attempt ${tries} put off (${why.reason}: ${why.detail})`);
        await nap(rec, DELIVER_RETRY_MS * tries);
        if (expired) {
          rec.state = 'attesting';
          if (!(await transferOf(rec))) return;
        }
      }
    } finally {
      leaveTurn();
    }
  }
  /** deliveredBefore for the relayer itself; Horizon may be a few seconds behind the ledger. Not readable: nothing found. */
  async function lookBack(rec) {
    for (let i = 0; i < 3; i++) {
      try {
        const found = await deliveredBefore(rec.checked, { after: 'nothing was sent' });
        if (found) return found;
      } catch (e) {
        log(`${tag(rec)}: the recipient's transactions could not be read (${firstLine(e.message)})`);
      }
      await sleep(3_000);
    }
    return null;
  }

  /**
   * One attempt, as server.mjs submitOnce makes one for a landing: the transfer still good, the enforcing simulation bounded
   * by what the offer pays for, the relayer's XLM, the account's one send queue, and the ledger. Returns what landed.
   */
  async function deliverOnce(rec) {
    const { lane, checked, group } = rec;
    const { messageHex, attestationHex, parsed } = rec.got;
    const say = (m) => log(`${tag(rec)}: ${m}`);
    if (lane.inflight.has(parsed.nonce)) throw new HttpError(503, 'Busy', 'a landing of the same transfer is being sent');
    // in the lane's table of messages being sent: a landing of this transfer is refused meanwhile. Not counted as a
    // waiting landing (accepted): admission keeps a place for deliveries as such
    const flight = { client: rec.client, group: OFFERS, accepted: true };
    lane.inflight.set(parsed.nonce, flight);
    try {
      budgets.rpc.charge(group, LANDING_RPC_AFTER);
      const server = landingRpc(group);
      const latestLedger = await ledgerOf(lane, () => server);
      checkTransfer(checked, messageHex, { latestLedger, margin: LEDGER_SKEW });
      const ends = parsed.expirationBlock > 0n ? Number(parsed.expirationBlock) - 1 : Infinity;
      const expiration = Math.min(checked.validUntilLedger, latestLedger + SEND_WINDOW_LEDGERS, ends);
      if (expiration < latestLedger + 3) throw new OfferError('Expired', `the offer was good until ledger ${checked.validUntilLedger}, and the network is at ${latestLedger}`);
      const maxLedger = expiration + 1;
      const maxFeeStroops = mostStroops(checked, await priceFor(lane.name, 'nothing was sent'), demoPays(lane.name, parsed));
      const { session, signed, expirations } = deliverySession(checked, messageHex, attestationHex);
      const enforced = await lane.verify.enqueue(OFFERS, () => enforceLanding({ server, session, signed, expirations, maxFeeStroops, maxLedger, log: say }));
      lane.sender.observeLedger(enforced.latestLedger);
      assertFunded(lane, 'nothing was sent', enforced.fee + checked.xlm7);
      let sent;
      try {
        sent = await lane.sender.send(OFFERS, { session, signed, sim: enforced.sim, expiration, maxLedger, log: say });
      } catch (e) {
        if (e.code !== 'SendUncertain') throw e;
        sent = { hash: e.hash, fee: enforced.fee }; // it may have gone out: its ledger bound decides
      }
      rec.landingTx = sent.hash;
      const unspend = spend(lane, sent.fee, checked.xlm7);
      let r = null;
      for (let round = 1; !r; round++) {
        try {
          r = await lane.sender.confirm(sent.hash, { log: say, maxLedger });
        } catch (e) {
          if (e.code === 'NotApplied') {
            unspend();
            rec.landingTx = null;
          }
          if (e.code !== 'Timeout' || round >= CONFIRM_ROUNDS) throw e;
        }
      }
      confirmed(histories.get(lane.name), { contract: checked.contract, recipient: checked.recipient, instance: lane.name, hash: sent.hash, ledger: r.ledger, maxFee: sent.fee, sourceDomain: parsed.sourceDomain });
      return { landingTx: sent.hash, ledger: r.ledger, minted7: r.returnValue ? BigInt(scValToNative(r.returnValue).minted) : parsed.arrival7 };
    } finally {
      if (lane.inflight.get(parsed.nonce) === flight) lane.inflight.delete(parsed.nonce);
    }
  }

  // -------------------------------------------------------------- routes

  const posts = { quote, send, deliver };
  async function route(method, path, readBody, ip) {
    const name = path.slice('/api/offer/'.length);
    if (Object.hasOwn(posts, name)) {
      if (method !== 'POST') throw new HttpError(405, 'MethodNotAllowed', 'use POST');
      if (isDraining()) throw restarting();
      return { status: 200, body: await posts[name](await readBody(), ip) };
    }
    if (name.includes('/')) throw new HttpError(404, 'NotFound', 'no such endpoint');
    if (method !== 'GET') throw new HttpError(405, 'MethodNotAllowed', 'use GET');
    if (!/^[0-9a-f]{64}$/.test(name)) throw new HttpError(400, 'BadId', 'an offer is named by its id: 64 hex digits');
    const rec = records.get(name);
    if (!rec) throw new HttpError(404, 'UnknownOffer', 'this relayer does not know that offer (it keeps them for a day, and a restart forgets them): send the offer itself again, nothing happens twice');
    return { status: 200, body: answerOf(rec) };
  }

  return {
    names: [...pins.keys()],
    pinned,
    takes: (name) => pins.has(name),
    costs: [...histories.values()],
    route,
    /** /api/config signFirst: the contracts, whether an offer could be taken now, and whether the demo would send for it itself. */
    view() {
      const one = (name) => {
        const available = pins.has(name) && !isDraining() && !isLow(lanes[name].sender) && seats.size < maxOpen;
        const oneClick = available && (name === 'rehearsal' || Boolean(practice?.health({ outside: practiceHeld() }).available));
        return { contract: pins.get(name)?.contract ?? null, available, oneClick };
      };
      return { circle: one('circle'), rehearsal: one('rehearsal'), validDays: Math.round((OFFER_VALID_LEDGERS * 5) / 86_400), keptHours: hours(keptMs) };
    },
    /** /healthz's operator part: from memory. */
    health: () => {
      const failed = [...records.values()].filter((r) => r.state === 'failed');
      return { waiting: seats.size, kept: records.size, arrived: [...records.values()].filter((r) => r.state === 'arrived').length, failed: failed.length, lastReason: failed.at(-1)?.reason ?? null };
    },
    records,
    /** Ends the work at its next step (a stop); what is being sent is sent. */
    stop() {
      stopped = true;
    },
    /** Resolves when no offer is being worked on (tests). */
    async idle() {
      while (running.size) await Promise.allSettled([...running]);
    },
  };
}
