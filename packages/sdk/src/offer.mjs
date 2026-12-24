// "Sign first, send later": the recipient of a CCTP deposit signs before the USDC is sent, and need not be there when it
// arrives (contracts/sign-first, `land_presigned`). Testnet only.
//
// What is signed is an OFFER: "one deposit that brings at least `minArrival7` USDC may be delivered to me by this
// relayer, for this fee, with this XLM advance, until this ledger". It names no deposit, because none exists yet:
//
//   { v: 1, network: 'testnet', instance: 'circle' | 'rehearsal', contract, recipient, relayer,
//     fee7, xlm7, minArrival7,      decimal strings, 7-decimal units
//     validUntilLedger,
//     entryXdr }                    the SIGNED SorobanAuthorizationEntry, base64
//
// An offer is no secret. The contract also requires the authorization of the relayer it names, so a copy lets nobody else
// deliver, change an amount or be paid. It is good for one delivery: the network takes its nonce once, and the contract
// refuses a recipient that already has the USDC trustline, which every delivery leaves behind.
//
// The wallet's side: askOffer (the relayer's quote, checked with what the wallet reads itself: offerReadings, quoteChecks)
// -> signOffer (builds the entry here, from the checked terms; an entry from the relayer is never signed).
// Both sides: verifyOffer. The relayer's side: checkTransfer (does this message fit the offer), deliverySession (what
// land.mjs enforceLanding / assembleLanding and the relayer's send queue take), deliveryFromRecord (an offer already
// delivered, found again in a public Horizon record).
//
// The checks are the landing's own wherever there is one: walletExpect and reviewReceipt for the quote, nonStandardEntry
// and recipientSignatureValid for the signed entry, assertForwarderRoute for the message.
import { Contract, Operation, Address, TransactionBuilder, authorizeEntry, hash, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { highestPaidFee, horizonFor, landingFromRecord, readRecentLandings } from './history.mjs';
import { hexBytes, nonStandardEntry, recipientSignatureValid } from './land.mjs';
import { invocation, rpcFor, sourceAuthEntry } from './measure.mjs';
import { FORWARDED_G_MESSAGE_LEN, MessageError, STELLAR_DOMAIN, assertForwarderRoute, expiresBy, hex, parseMessage, rehearsalLayoutDifference } from './message.mjs';
import { checkMarketPrice, networkLedger, pinnedNetworkFloor, reviewReceipt, trustConfig } from './page.mjs';
import {
  DEFAULT_MARGIN_BPS,
  DEFAULT_MIN_FEE7,
  DISK_READ_PAD_BYTES,
  INCLUSION_FEE_STROOPS,
  MAX_TX_FEE_STROOPS,
  RECENT_COST_PERCENT,
  pageNetworkFeeCap,
  parsePrice7,
  priceAboveMarket,
  quoteAdvance,
} from './quote.mjs';
import { decodeG } from './strkey.mjs';
import { WalletRefusal, feeCovered, instanceRelayer, walletExpect } from './wallet.mjs';

export const OFFER_VERSION = 1;
/** How long a quoted offer is good for: 7 days of 5 s ledgers. The network charges about 4,200 stroops more for it than for minutes. */
export const OFFER_VALID_LEDGERS = 120_960;
/** The longest life this SDK signs or accepts: 30 days. */
export const OFFER_MAX_LEDGERS = 518_400;
/** The shortest life worth signing: Circle's normal finality alone can take about 20 minutes. */
export const OFFER_MIN_LEDGERS = 360;
/** A quote's last ledger may lie this far past the wallet's own reading and the seven days: an RPC can be minutes behind. */
export const OFFER_LIFE_SLACK_LEDGERS = 60;
/** What the one-click test deposit brings at least: 1 USDC less the most Circle may take of it (10 bps). */
export const ONE_CLICK_MIN_ARRIVAL7 = 9_990_000n;
/** What a rehearsal brings when no amount was asked for: 100 TESTUSD. */
export const REHEARSAL_ARRIVAL7 = 1_000_000_000n;
/** The fields of an offer: exactly these. */
export const OFFER_FIELDS = Object.freeze(['v', 'network', 'instance', 'contract', 'recipient', 'relayer', 'fee7', 'xlm7', 'minArrival7', 'validUntilLedger', 'entryXdr']);
/** A signed entry is about 830 base64 characters; anything much longer is not one. */
export const OFFER_ENTRY_MAX_CHARS = 2_048;
/** The function of the sign-first contract. */
export const OFFER_FUNCTION = 'land_presigned';
export const OFFER_PATHS = Object.freeze({ quote: '/api/offer/quote', send: '/api/offer/send', deliver: '/api/offer/deliver', status: (id) => `/api/offer/${id}` });

/** What a delivery declared when it was first measured on testnet (stroops, 2026-12-24): never quoted under it. */
export const OFFER_MEASURED_STROOPS = 61_919n;
/** While the new contract has no delivery to go by: what the relayer's landings cost, and this much of it. */
export const OFFER_LAND_PERCENT = 110n;
/** No history makes a wallet accept a network fee above this many published floors (0.15 XLM on testnet). */
export const OFFER_CAP_FLOORS = 10n;

/** An offer, or a transfer for one, that is not accepted; `code` names why, `field` which part. */
export class OfferError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'OfferError';
    this.code = code;
    Object.assign(this, extra);
  }
}
const no = (code, message, extra) => {
  throw new OfferError(code, message, extra);
};

const INSTANCES = Object.freeze(['circle', 'rehearsal']);
const addr = (a) => new Address(a).toScVal();
const i128 = (v) => nativeToScVal(BigInt(v), { type: 'i128' });
const percentUp = (v, percent) => (v * percent + 99n) / 100n;

// ---------------------------------------------------------------- the pins

/**
 * The pinned sign-first deployment of `instance`: { network, networkPassphrase, instance, contract, relayer, token, asset,
 * xlmSac, forwarder, forwarderHex }, or null when none is pinned (the feature is off for it). The contract is bound to the
 * token and the forwarder of the landing contract of that instance, and that instance's relayer account delivers.
 */
export function offerPin(pinned, instance) {
  if (!INSTANCES.includes(instance)) return null;
  const contract = pinned?.signFirst?.[instance];
  const inst = pinned?.instances?.[instance];
  if (!contract || !inst) return null;
  return Object.freeze({
    network: pinned.network,
    networkPassphrase: pinned.networkPassphrase,
    instance,
    contract,
    relayer: instanceRelayer(pinned, instance),
    token: inst.token,
    asset: inst.asset,
    xlmSac: inst.xlmSac,
    forwarder: inst.forwarder,
    forwarderHex: inst.forwarderHex ?? null,
  });
}

// ---------------------------------------------------------------- the network fee

/**
 * The network fee an offer is quoted with, before anything can be simulated: 1.25 x what the new contract's recent
 * deliveries declared (`ownCost`); while there are none, 1.25 x 1.1 x what the relayer's recent landings declared
 * (`landCost`); never under 1.25 x what the first measured delivery declared. Returns { networkFeeStroops, basis: 'own' |
 * 'land' | 'floor' }.
 */
export function offerNetworkFee({ ownCost = 0n, landCost = 0n } = {}) {
  const own = BigInt(ownCost ?? 0n);
  const land = BigInt(landCost ?? 0n);
  const least = percentUp(OFFER_MEASURED_STROOPS, RECENT_COST_PERCENT);
  const [cost, basis] = own > 0n ? [own, 'own'] : land > 0n ? [percentUp(land, OFFER_LAND_PERCENT), 'land'] : [0n, 'floor'];
  const wanted = percentUp(cost, RECENT_COST_PERCENT);
  if (wanted < least) return { networkFeeStroops: least, basis: 'floor' };
  return { networkFeeStroops: wanted > MAX_TX_FEE_STROOPS ? MAX_TX_FEE_STROOPS : wanted, basis };
}

/**
 * The most a wallet accepts as an offer's network fee, from the fees the pinned relayer paid in public (highestPaidFee): for
 * its deliveries (`ownHighest`) and its landings (`landHighest`, 10 % more), as pageNetworkFeeCap bounds a landing's. A
 * landing's wallet measures the signed landing as well, which cannot be done before there is a deposit; so here nothing the
 * relayer did lifts it over OFFER_CAP_FLOORS x `floor`.
 */
export function offerNetworkFeeCap({ floor, ownHighest = null, landHighest = null }) {
  const land = landHighest === null ? null : percentUp(BigInt(landHighest), OFFER_LAND_PERCENT);
  const own = ownHighest === null ? null : BigInt(ownHighest);
  const highest = own === null ? land : land === null || own > land ? own : land;
  const c = pageNetworkFeeCap({ floor, highest });
  const most = c.floor * OFFER_CAP_FLOORS;
  return c.cap > most ? { ...c, cap: most, basis: 'ceiling' } : c;
}

// ---------------------------------------------------------------- terms and the entry

const AMOUNT = /^(0|[1-9]\d{0,18})$/;
/** A 7-decimal amount as an offer carries it (a decimal string; a bigint is taken too) -> bigint. */
function amount7(v, field) {
  const s = typeof v === 'bigint' ? String(v) : v;
  if (typeof s !== 'string' || !AMOUNT.test(s)) no('BadOffer', `${field} is not a decimal string of 7-decimal units`, { field });
  return BigInt(s);
}

/** The terms' amounts and life, checked: { fee, xlm, min, until }. Everything here holds for every offer, whoever made it. */
function checkedTerms(t) {
  const fee = amount7(t.fee7, 'fee7');
  const xlm = amount7(t.xlm7, 'xlm7');
  const min = amount7(t.minArrival7, 'minArrival7');
  if (min <= fee) no('BadTerms', `what arrives at least (${min}) is not above the fee (${fee}): the recipient could be left with nothing`, { field: 'minArrival7' });
  if (xlm > quoteAdvance(null)) no('BadTerms', `an advance of ${xlm} stroops is more than any account needs`, { field: 'xlm7' });
  const until = t.validUntilLedger;
  if (!Number.isSafeInteger(until) || until < 1 || until > 0xffff_ffff) no('BadOffer', 'validUntilLedger is not a ledger number', { field: 'validUntilLedger' });
  if (!Number.isSafeInteger(t.latestLedger) || t.latestLedger < 1) throw new TypeError("latestLedger (the caller's own reading of the network) is required");
  if (until <= t.latestLedger) no('Expired', `the offer was good until ledger ${until}, and the network is at ${t.latestLedger}`);
  if (until - t.latestLedger > OFFER_MAX_LEDGERS) no('ExpiryTooLong', `the offer would be good until ledger ${until}, more than ${OFFER_MAX_LEDGERS} ledgers (30 days) from now (${t.latestLedger})`);
  return { fee, xlm, min, until };
}

/** What the recipient signs, in the contract's order: land_presigned(relayer, fee, xlm, min_arrival). */
const offerArgs = (t) => [addr(t.relayer), i128(t.fee7), i128(t.xlm7), i128(t.minArrival7)];

function randomNonce() {
  const b = globalThis.crypto.getRandomValues(new Uint8Array(8));
  return new DataView(b.buffer).getBigInt64(0);
}

/**
 * The recipient's authorization entry for `terms` (quoteChecks gives them), unsigned, built here: `land_presigned(relayer,
 * fee, xlm, min_arrival)` on the pinned contract, and below it `trust(recipient)` and, for a fee above zero,
 * `transfer(recipient, relayer, fee)` on the pinned token. Address credentials V2 (CAP-71), which the network records for a
 * landing too. `nonce`: random unless given (verifyOffer rebuilds an entry with its own).
 */
export function buildOfferEntry(terms, { nonce = randomNonce() } = {}) {
  const { fee, until } = checkedTerms(terms);
  const me = addr(terms.recipient);
  const below = [invocation(terms.token, 'trust', [me])];
  if (fee > 0n) below.push(invocation(terms.token, 'transfer', [me, addr(terms.relayer), i128(fee)]));
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({ address: new Address(terms.recipient).toScAddress(), nonce, signatureExpirationLedger: until, signature: xdr.ScVal.scvVoid() }),
    ),
    rootInvocation: invocation(terms.contract, OFFER_FUNCTION, offerArgs(terms), below),
  });
}

/** The id of a signed entry: sha256 of its XDR, hex. */
export const offerIdOf = (entry) => hex(hash(typeof entry === 'string' ? xdr.SorobanAuthorizationEntry.fromXDR(entry, 'base64').toXDR() : entry.toXDR()));
/** The id of an offer (verifyOffer's `id`): two offers are the same one when their signed entries are. */
export const offerId = (offer) => offerIdOf(offer.entryXdr);

/** Refuses a signed `entry` that is not the standard signed form of exactly the entry `terms` give, or whose signature is not the recipient's. */
function assertSigned(entry, terms) {
  const cred = entry.credentials.type === 'sorobanCredentialsAddressV2' ? entry.credentials.addressV2 : null;
  if (!cred) no('NonStandardEntry', `the entry has ${entry.credentials.type}, expected sorobanCredentialsAddressV2`, { field: 'credentials' });
  const want = buildOfferEntry(terms, { nonce: cred.nonce });
  if (entry.rootInvocation.toXDR('base64') !== want.rootInvocation.toXDR('base64')) {
    no('EntryMismatch', 'the signed entry authorizes something else than these terms: another contract, function, relayer, amount or call below it', { field: 'rootInvocation' });
  }
  if (cred.signatureExpirationLedger !== terms.validUntilLedger) {
    no('EntryMismatch', `the signed entry is good until ledger ${cred.signatureExpirationLedger}, the offer says ${terms.validUntilLedger}`, { field: 'validUntilLedger' });
  }
  const odd = nonStandardEntry(entry, want, terms.recipient);
  if (odd) no('NonStandardEntry', `the entry is not in the standard signed form (${odd[0]}: ${odd[1]})`, { field: odd[0] });
  if (cred.signature.type === 'scvVoid') no('NotSigned', 'the entry carries no signature');
  if (!recipientSignatureValid(entry, terms.recipient, terms.networkPassphrase)) no('BadSignature', "the signature does not verify under the recipient's key");
}

/**
 * Signs `terms` (from quoteChecks) with `signer`: the key the page holds (a Keypair) or a connected wallet (wallet-signer.mjs
 * walletSigner). The entry is built here, and what comes back is checked against a second one built from the same terms, so
 * neither the relayer nor the wallet can have changed anything. Returns the offer (frozen). A wallet's own refusals pass
 * through; an answer that is not the recipient's signature over this entry is WalletReply.
 */
export async function signOffer({ terms, signer }) {
  const who = typeof signer?.publicKey === 'function' ? signer.publicKey() : null;
  if (who !== terms.recipient) throw new WalletRefusal('AnotherAddress', 'the signer is not the address these terms are for; nothing was signed');
  const unsigned = buildOfferEntry(terms);
  let signed;
  try {
    signed = await authorizeEntry(unsigned, signer, terms.validUntilLedger, terms.networkPassphrase);
    assertSigned(signed, terms);
  } catch (e) {
    if (e instanceof WalletRefusal) throw e;
    throw new WalletRefusal('WalletReply', `what came back is not the recipient's signature over these terms (${e.message})`);
  }
  return Object.freeze({
    v: OFFER_VERSION,
    network: terms.network,
    instance: terms.instance,
    contract: terms.contract,
    recipient: terms.recipient,
    relayer: terms.relayer,
    fee7: String(terms.fee7),
    xlm7: String(terms.xlm7),
    minArrival7: String(terms.minArrival7),
    validUntilLedger: terms.validUntilLedger,
    entryXdr: signed.toXDR('base64'),
  });
}

/**
 * Checks a whole offer against the pinned deployment, trusting nothing in it: its shape (exactly OFFER_FIELDS), the network,
 * contract and relayer, the amounts, that the signed entry says exactly that (arguments and calls below, byte for byte), the
 * standard signed form, the recipient's signature, and its life at `latestLedger` (the caller's own reading). `relayer`: the
 * account that would deliver, by default the pinned one. No network. Throws OfferError: BadOffer, AnotherNetwork,
 * AnotherContract, AnotherRelayer, BadTerms, Expired, ExpiryTooLong, EntryMismatch, NonStandardEntry, NotSigned, BadSignature.
 * Returns the checked offer (frozen): { id, offer (a clean copy), entry, ...offerPin, recipient, fee7, xlm7, minArrival7,
 * keep7 (bigints; keep7: what is left at least), validUntilLedger }, which is what the functions below take.
 */
export function verifyOffer(offer, { pinned, relayer, latestLedger }) {
  if (!offer || typeof offer !== 'object') no('BadOffer', 'an offer is a JSON object');
  const odd = [...Object.keys(offer).filter((k) => !OFFER_FIELDS.includes(k)).map(() => 'an unknown field'), ...OFFER_FIELDS.filter((k) => !Object.hasOwn(offer, k)).map((k) => `no ${k}`)];
  if (odd.length) no('BadOffer', `an offer has exactly the fields ${OFFER_FIELDS.join(', ')} (this one: ${odd.slice(0, 3).join(', ')})`);
  if (offer.v !== OFFER_VERSION) no('BadOffer', `offer version ${OFFER_VERSION} is the only one known`, { field: 'v' });
  if (offer.network !== pinned.network) no('AnotherNetwork', `the offer is for another network than ${pinned.network}`, { field: 'network' });
  if (!INSTANCES.includes(offer.instance)) no('BadOffer', "instance must be 'circle' or 'rehearsal'", { field: 'instance' });
  const pin = offerPin(pinned, offer.instance);
  if (!pin || offer.contract !== pin.contract) no('AnotherContract', 'the offer is for another contract than the one deployed here', { field: 'contract' });
  if (offer.relayer !== pin.relayer || (relayer !== undefined && relayer !== pin.relayer)) no('AnotherRelayer', 'the offer names another relayer: only the relayer it names can deliver it', { field: 'relayer' });
  if (typeof offer.recipient !== 'string' || !decodeG(offer.recipient)?.some(Boolean)) no('BadOffer', 'recipient is not a G... account address', { field: 'recipient' });
  const terms = { ...pin, recipient: offer.recipient, fee7: offer.fee7, xlm7: offer.xlm7, minArrival7: offer.minArrival7, validUntilLedger: offer.validUntilLedger, latestLedger };
  const { fee, xlm, min, until } = checkedTerms(terms);
  const text = offer.entryXdr;
  let entry = null;
  if (typeof text === 'string' && text.length <= OFFER_ENTRY_MAX_CHARS && /^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    try {
      entry = xdr.SorobanAuthorizationEntry.fromXDR(text, 'base64');
      if (entry.toXDR('base64') !== text) entry = null; // one offer, one text: its id is the entry's
    } catch {
      entry = null;
    }
  }
  if (!entry) no('BadOffer', 'entryXdr is not one SorobanAuthorizationEntry in base64', { field: 'entryXdr' });
  assertSigned(entry, terms);
  return Object.freeze({
    ...pin,
    id: offerIdOf(entry),
    offer: Object.freeze(Object.fromEntries(OFFER_FIELDS.map((k) => [k, offer[k]]))),
    entry,
    recipient: offer.recipient,
    fee7: fee,
    xlm7: xlm,
    minArrival7: min,
    keep7: min - fee,
    validUntilLedger: until,
  });
}

// ---------------------------------------------------------------- the wallet's checks of a quote

/**
 * A relayer's quote (POST /api/offer/quote) checked before anything is signed, with the landing's own checks (walletExpect,
 * reviewReceipt) on the least that arrives: the pinned contract, relayer and token, the address, the advance, the network
 * fee under the wallet's cap, the published service fee and formula, every line adding up, the XLM price against the market,
 * what is left, and the life (seven days, as the relayer publishes it). Nothing is read here:
 *   latestLedger  the wallet's own reading of the network
 *   price         { market7 }: the wallet's own reading of the market (checkMarketPrice); market7 null when it could not
 *                 be read, which the answer says (`priceChecked: false`), as for a landing
 *   caps          { networkFeeStroops (required: offerReadings, or a measurement), minNet7, maxFee7, maxFeeBps }
 *   minArrival7   what the wallet asked for, when it asked
 *   policy        the relayer's config.feePolicy; by default the published one
 * Throws WalletRefusal. Returns { terms (for signOffer), receipt (for the review: bigints), priceChecked }.
 */
export function quoteChecks({ quote, pinned, instance = quote?.instance, recipient, minArrival7, latestLedger, price, caps, policy = { bps: DEFAULT_MARGIN_BPS, min7: DEFAULT_MIN_FEE7 } }) {
  if (price === undefined) throw new TypeError("price ({ market7 }: the wallet's own reading of the market, or null) is required");
  // walletExpect refuses this too, by the name of its own parameter
  if (caps?.networkFeeStroops === undefined || caps.networkFeeStroops === null) throw new TypeError("caps.networkFeeStroops (the wallet's own cap on the network fee) is required");
  const pin = offerPin(pinned, instance);
  if (!pin) throw new WalletRefusal('AnotherContract', `no sign-first contract is pinned for '${instance}'`);
  const q = quote ?? {};
  if (q.v !== OFFER_VERSION || q.network !== pin.network || q.instance !== instance || q.relayer !== pin.relayer) {
    throw new WalletRefusal('ConfigMismatch', 'the quote is for another network, instance, relayer or version than the pinned one; nothing will be signed');
  }
  const min = typeof q.minArrival7 === 'string' && AMOUNT.test(q.minArrival7) ? BigInt(q.minArrival7) : null;
  if (min === null || min === 0n) throw new WalletRefusal('BadQuote', 'the least that arrives is not an amount');
  if (minArrival7 !== undefined && min !== BigInt(minArrival7)) throw new WalletRefusal('BadQuote', `the quote is for ${min} at least, this wallet asked for ${minArrival7}`);
  if (feeCovered(q.breakdown) !== (q.coversNetworkFee === true)) throw new WalletRefusal('BadQuote', 'the quote does not say plainly who pays the network fee');
  // The landing's checks read a message and a prepare answer. Here the least that arrives stands for the message.
  const parsed = { recipient, arrival7: min, nonce: undefined, expirationBlock: 0n };
  const inst = { ...pinned.instances[instance], contract: pin.contract, relayer: pin.relayer };
  const prep = {
    recipient: q.recipient,
    contract: q.contract,
    validUntilLedger: q.validUntilLedger,
    terms: { asset: q.asset, arrival7: q.minArrival7, fee7: q.fee7, xlmAdvance: q.xlm7, net7: q.keep7, breakdown: q.breakdown },
  };
  const { networkFeeStroops, ...limits } = caps;
  const expect = walletExpect({
    parsed,
    prep,
    pinned: { ...pinned, instances: { ...pinned.instances, [instance]: inst } },
    instance,
    recipient,
    relayer: pin.relayer,
    policy,
    networkFeeCap: networkFeeStroops,
    latestLedger,
    maxValidity: OFFER_VALID_LEDGERS + OFFER_LIFE_SLACK_LEDGERS,
    minWindow: OFFER_MIN_LEDGERS,
    limits,
  });
  const { nonce: _none, arrival7: _least, net7: keep7, ...review } = reviewReceipt({ parsed }, prep, inst, limits, policy);
  const market7 = price?.market7 ?? null;
  if (market7 !== null && priceAboveMarket(parsePrice7(review.xlmUsd), market7)) {
    throw new WalletRefusal('PriceAboveMarket', `the relayer's XLM price ${review.xlmUsd} is more than 5% above the mainnet order book, so nothing will be signed`, { market7 });
  }
  const terms = Object.freeze({
    v: OFFER_VERSION,
    network: pin.network,
    networkPassphrase: pin.networkPassphrase,
    instance,
    contract: expect.contractId,
    token: expect.usdc,
    recipient,
    relayer: expect.relayer,
    fee7: String(expect.fee),
    xlm7: String(expect.xlm),
    minArrival7: String(min),
    validUntilLedger: q.validUntilLedger,
    latestLedger,
  });
  return Object.freeze({ terms, receipt: Object.freeze({ ...review, instance, minArrival7: min, keep7, validForLedgers: q.validUntilLedger - latestLedger }), priceChecked: market7 !== null });
}

/**
 * What a wallet reads itself before it judges a quote: the latest ledger (the public RPC, else Horizon), the most it accepts
 * as network fee (offerNetworkFeeCap over the pinned relayer's public deliveries and landings; a delivery cannot be measured
 * before its message exists) and the market price of XLM. Returns { latestLedger, latestFrom, networkFeeCap, networkFeeNote,
 * price: { checked, market7, note } }. Throws WalletRefusal LedgerUnknown or PriceAboveMarket.
 */
export async function offerReadings({ pinned, instance, xlmUsd, fetchImpl = globalThis.fetch, rpcFetch = fetchImpl, rpcUrl = rpcFor(pinned.network), rpcTimeoutMs }) {
  const pin = offerPin(pinned, instance);
  if (!pin) throw new WalletRefusal('AnotherContract', `no sign-first contract is pinned for '${instance}'`);
  const highest = async (contract, functionName) => {
    const read = await readRecentLandings({ horizonUrl: horizonFor(pinned.network), relayer: pin.relayer, contracts: [contract], networkPassphrase: pin.networkPassphrase, functionName, fetchImpl });
    return highestPaidFee(read.byContract[contract]);
  };
  const floor = pinnedNetworkFloor(pinned);
  const feeCap = async () => {
    try {
      const [ownHighest, landHighest] = await Promise.all([highest(pin.contract, OFFER_FUNCTION), highest(pinned.instances[instance].contract, 'land')]);
      const c = offerNetworkFeeCap({ floor, ownHighest, landHighest });
      return { cap: c.cap, note: ownHighest === null && landHighest === null ? 'no transaction of this relayer to compare with: twice the published floor' : "1.5 x the highest fee this relayer's recent transactions paid, at least the published floor and at most ten times that" };
    } catch (e) {
      return { cap: offerNetworkFeeCap({ floor }).cap, note: `the relayer's transactions could not be read from Horizon (${e.name === 'TimeoutError' ? 'timeout' : e.message}): twice the published floor` };
    }
  };
  const [ledger, fee, price] = await Promise.all([
    networkLedger({ pinned, fetchImpl, rpc: { rpcUrl, fetchImpl: rpcFetch, timeoutMs: rpcTimeoutMs } }),
    feeCap(),
    checkMarketPrice({ xlmUsd, fetchImpl }),
  ]);
  return { latestLedger: ledger.latest, latestFrom: ledger.latestFrom, networkFeeCap: fee.cap, networkFeeNote: fee.note, price };
}

/**
 * Asks the relayer for a quote and checks it: { terms, receipt, priceChecked } (quoteChecks) with `quote` (its answer) and
 * `readings` (offerReadings). `api`: page.mjs relayerApi. `config`: its /api/config, which must name the pinned deployment
 * and this sign-first contract. `minArrival7`: the least that must arrive; leave it out for the one-click test deposit (or
 * the default rehearsal amount), whose minimum is known here and not the relayer's to choose. `limits`: { minNet7, maxFee7,
 * maxFeeBps }. Nothing is signed here.
 */
export async function askOffer({ api, config, pinned, instance, recipient, minArrival7, limits = {}, ...read }) {
  const pin = offerPin(pinned, instance);
  if (!pin) throw new WalletRefusal('AnotherContract', `no sign-first contract is pinned for '${instance}'`);
  const trust = trustConfig(config, pinned);
  if (trust.untrusted) throw new WalletRefusal('ConfigMismatch', `not signing anything: ${trust.note}`);
  if (config.signFirst?.[instance]?.contract !== pin.contract) throw new WalletRefusal('ConfigMismatch', 'the relayer does not offer the pinned sign-first contract; nothing will be signed');
  const quote = await api(OFFER_PATHS.quote, { instance, recipient, ...(minArrival7 === undefined ? {} : { minArrival7: String(minArrival7) }) });
  const xlmUsd = quote?.breakdown?.price?.xlmUsd;
  if (typeof xlmUsd !== 'string' || !/^\d{1,12}(\.\d{1,7})?$/.test(xlmUsd)) throw new WalletRefusal('NoBreakdown', 'the relayer sent no fee breakdown with its XLM price');
  const readings = await offerReadings({ pinned, instance, xlmUsd, ...read });
  const checked = quoteChecks({
    quote,
    pinned,
    instance,
    recipient,
    minArrival7: minArrival7 ?? (instance === 'circle' ? ONE_CLICK_MIN_ARRIVAL7 : REHEARSAL_ARRIVAL7),
    latestLedger: readings.latestLedger,
    price: readings.price,
    caps: { ...limits, networkFeeStroops: readings.networkFeeCap },
    policy: config.feePolicy,
  });
  return Object.freeze({ ...checked, quote, readings });
}

// ---------------------------------------------------------------- a transfer for an offer

/**
 * Whether the attested message `messageHex` can be delivered under the checked offer (verifyOffer): it must pay the offer's
 * recipient through the pinned forwarder (the rehearsal's own layout on the rehearsal instance), bring at least what was
 * signed, and not expire by `latestLedger` + `margin`. Returns the parsed message. Throws OfferError AnotherTransfer,
 * ArrivalBelowMinimum or MessageExpired (with `nonce`: Circle can attest it again, iris.mjs reattest). None of them uses
 * the signature up. No network.
 */
export function checkTransfer(checked, messageHex, { latestLedger, margin = 0 } = {}) {
  let parsed;
  try {
    parsed = parseMessage(messageHex);
    if (parsed.destinationDomain !== STELLAR_DOMAIN) no('AnotherTransfer', 'this transfer does not go to Stellar');
    if (checked.instance === 'circle') assertForwarderRoute(parsed, checked.forwarderHex);
  } catch (e) {
    if (e instanceof MessageError) no('AnotherTransfer', `this transfer cannot be delivered here: ${e.message}`, { messageCode: e.code });
    throw e;
  }
  if (parsed.recipient !== checked.recipient) no('AnotherTransfer', 'this transfer pays another address than the one that signed');
  const odd = checked.instance === 'rehearsal' ? rehearsalLayoutDifference(messageHex) : null;
  const length = hexBytes(messageHex, 'message').length;
  if (odd || length !== FORWARDED_G_MESSAGE_LEN) no('AnotherTransfer', `a message for a G account is ${FORWARDED_G_MESSAGE_LEN} bytes in the forwarder's layout; this one is not (${odd ?? length})`);
  if (parsed.arrival7 < checked.minArrival7) {
    no('ArrivalBelowMinimum', `${parsed.arrival7} arrives, less than the ${checked.minArrival7} that was signed for; the signature stays unused`, { arrival7: parsed.arrival7, minArrival7: checked.minArrival7 });
  }
  if (Number.isSafeInteger(latestLedger) && expiresBy(parsed, latestLedger, margin)) {
    no('MessageExpired', "Circle's attestation of this transfer has expired and has to be made anew", { nonce: parsed.nonce, expirationBlock: parsed.expirationBlock });
  }
  return parsed;
}

/**
 * The delivery as an operation of the relayer: `land_presigned(relayer, fee, xlm, min_arrival, message, attestation)` with
 * the relayer's own source-account entry (all six arguments, the XLM advance below) and the recipient's signed one.
 * `checked`: verifyOffer's answer, which carries the pinned token and XLM contracts; a bare offer is not taken.
 */
export function deliveryOperation(checked, messageHex, attestationHex) {
  if (!checked?.entry || !checked.xlmSac) throw new TypeError('deliveryOperation takes what verifyOffer returned');
  const args = [...offerArgs(checked), nativeToScVal(hexBytes(messageHex, 'message'), { type: 'bytes' }), nativeToScVal(hexBytes(attestationHex, 'attestation'), { type: 'bytes' })];
  const own = sourceAuthEntry({ contractId: checked.contract, fn: OFFER_FUNCTION, args, xlmSac: checked.xlmSac, relayer: checked.relayer, recipient: checked.recipient, xlm: checked.xlm7 });
  const call = new Contract(checked.contract).call(OFFER_FUNCTION, ...args);
  return Operation.invokeHostFunction({ func: call.body.invokeHostFunctionOp.hostFunction, auth: [own, checked.entry] });
}

/**
 * The delivery as land.mjs and the relayer's send queue take a landing: { session, signed, expirations } for enforceLanding
 * (the enforcing simulation, with `maxFeeStroops` the most the offer pays for), assembleLanding and Sender.send. The session
 * holds no key and no signature of the relayer's.
 */
export function deliverySession(checked, messageHex, attestationHex, { inclusionFee = INCLUSION_FEE_STROOPS, timeoutSec = 180, diskReadPad = DISK_READ_PAD_BYTES } = {}) {
  const session = Object.freeze({
    networkPassphrase: checked.networkPassphrase,
    contractId: checked.contract,
    relayer: checked.relayer,
    recipient: checked.recipient,
    fee: checked.fee7,
    xlm: checked.xlm7,
    messageHex,
    attestationHex,
    inclusionFee: String(inclusionFee),
    timeoutSec,
    diskReadPad,
    operation: () => deliveryOperation(checked, messageHex, attestationHex),
  });
  return { session, signed: [checked.entry], expirations: [checked.validUntilLedger] };
}

/**
 * A Horizon transaction record -> the delivery it records, or null: landingFromRecord's fields for a successful
 * `land_presigned` of `relayer` on `contract`, with the `offerId` it used up and what arrived (`minted7`). The signed entry
 * is part of the public transaction, so an offer already delivered can be found again without any memory of it.
 */
export function deliveryFromRecord(rec, { relayer, contract, networkPassphrase }) {
  const landing = landingFromRecord(rec, { relayer, contracts: [contract], networkPassphrase, functionName: OFFER_FUNCTION });
  if (!landing) return null;
  try {
    const op = TransactionBuilder.fromXDR(rec.envelope_xdr, networkPassphrase).operations[0];
    const entry = op.auth.find((e) => e.credentials.type !== 'sorobanCredentialsSourceAccount');
    const message = op.func.invokeContract.args[4].bytes;
    const parsed = parseMessage(message instanceof Uint8Array ? message : message.toBytes());
    return { ...landing, offerId: offerIdOf(entry), recipient: parsed.recipient, minted7: parsed.arrival7 };
  } catch {
    return null; // a call this SDK did not build
  }
}

/**
 * The delivery of a signed offer, read from the public record and from nobody's word: deliveryFromRecord of the recipient's
 * latest transactions at the pinned network's Horizon. null when none of them is the delivery of this offer; throws when
 * Horizon does not answer. A wallet that comes back asks this before it says that a deposit has arrived, or has not.
 */
export async function readDelivery({ pinned, offer, fetchImpl = globalThis.fetch, timeoutMs = 20_000 }) {
  const pin = offerPin(pinned, offer.instance);
  if (!pin) throw new WalletRefusal('AnotherContract', `no sign-first contract is pinned for '${offer.instance}'`);
  const res = await fetchImpl(`${horizonFor(pinned.network)}/accounts/${offer.recipient}/transactions?order=desc&limit=200`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (res.status === 404) return null; // no account: nothing was ever delivered to it
  if (!res.ok) throw new Error(`Horizon answered ${res.status}`);
  const records = (await res.json())?._embedded?.records;
  if (!Array.isArray(records)) throw new Error('Horizon sent no transaction records');
  const id = offerId(offer);
  for (const rec of records) {
    const d = deliveryFromRecord(rec, { ...pin, relayer: offer.relayer }); // the one it was signed for, whoever is pinned today
    if (d?.offerId === id) return d;
  }
  return null;
}
