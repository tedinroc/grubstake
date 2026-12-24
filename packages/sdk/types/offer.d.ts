import type { xdr } from '@stellar/stellar-sdk';
import type { ParsedMessage } from './message.js';
import type { RelayerApi } from './page.js';
import type { PinnedDeployment } from './testnet.js';
import type { WalletLimits } from './wallet.js';
import type { RecipientSigner } from './wallet-signer.js';

export type OfferInstance = 'circle' | 'rehearsal';

/**
 * What a recipient signs before the USDC is sent: "one deposit that brings at least minArrival7 may be delivered to
 * me by this relayer, for this fee, with this XLM advance, until this ledger". Amounts are decimal strings of 7-decimal
 * units. Not a secret: only the relayer it names can use it, and once.
 */
export interface Offer {
  readonly v: 1;
  readonly network: string;
  readonly instance: OfferInstance;
  /** The sign-first contract (C...). */
  readonly contract: string;
  readonly recipient: string;
  readonly relayer: string;
  readonly fee7: string;
  readonly xlm7: string;
  readonly minArrival7: string;
  readonly validUntilLedger: number;
  /** The signed SorobanAuthorizationEntry, base64. */
  readonly entryXdr: string;
}

/** The pinned sign-first deployment of one instance. */
export interface OfferPin {
  readonly network: string;
  readonly networkPassphrase: string;
  readonly instance: OfferInstance;
  readonly contract: string;
  readonly relayer: string;
  readonly token: string;
  readonly asset: string;
  readonly xlmSac: string;
  readonly forwarder: string;
  readonly forwarderHex: string | null;
}

/** Checked terms (quoteChecks), ready to sign. */
export interface OfferTerms {
  readonly v: 1;
  readonly network: string;
  readonly networkPassphrase: string;
  readonly instance: OfferInstance;
  readonly contract: string;
  readonly token: string;
  readonly recipient: string;
  readonly relayer: string;
  readonly fee7: string;
  readonly xlm7: string;
  readonly minArrival7: string;
  readonly validUntilLedger: number;
  /** The wallet's own reading of the network when it checked the quote. */
  readonly latestLedger: number;
}

/** What to show before signing. Token amounts have 7 decimals; networkFeeStroops and xlmAdvance7 are XLM. */
export interface OfferReceipt {
  readonly instance: OfferInstance;
  readonly recipient: string;
  readonly relayer: string;
  readonly contract: string;
  readonly asset: string;
  /** At least this arrives, or nothing is delivered and the signature stays unused. */
  readonly minArrival7: bigint;
  readonly fee7: bigint;
  /** What the recipient keeps at least: minArrival7 - fee7. */
  readonly keep7: bigint;
  readonly xlmAdvance7: bigint;
  readonly advanceValue7: bigint;
  readonly networkFeeStroops: bigint;
  readonly networkFee7: bigint;
  readonly networkFeeCovered: boolean;
  readonly margin7: bigint;
  readonly marginBps: bigint;
  readonly minFee7: bigint;
  readonly xlmUsd: string;
  readonly validUntilLedger: number;
  readonly validForLedgers: number;
}

export interface CheckedQuote {
  readonly terms: OfferTerms;
  readonly receipt: OfferReceipt;
  /** false: the market could not be read, so the relayer's XLM price is shown but not compared. */
  readonly priceChecked: boolean;
}

export interface OfferReadings {
  readonly latestLedger: number;
  readonly latestFrom: 'public-rpc' | 'horizon';
  readonly networkFeeCap: bigint;
  readonly networkFeeNote: string;
  readonly price: { readonly checked: boolean; readonly market7: bigint | null; readonly note: string };
}

/** An offer whose shape, terms, signed entry, signature and life were checked (verifyOffer). */
export interface CheckedOffer extends OfferPin {
  /** sha256 of the signed entry, hex. */
  readonly id: string;
  readonly offer: Offer;
  readonly entry: xdr.SorobanAuthorizationEntry;
  readonly recipient: string;
  readonly fee7: bigint;
  readonly xlm7: bigint;
  readonly minArrival7: bigint;
  readonly keep7: bigint;
  readonly validUntilLedger: number;
}

export type OfferErrorCode =
  // the offer
  | 'BadOffer'
  | 'BadTerms'
  | 'AnotherNetwork'
  | 'AnotherContract'
  | 'AnotherRelayer'
  | 'EntryMismatch'
  | 'NonStandardEntry'
  | 'NotSigned'
  | 'BadSignature'
  | 'Expired'
  | 'ExpiryTooLong'
  // a transfer for it (checkTransfer): the signature stays unused
  | 'AnotherTransfer'
  | 'ArrivalBelowMinimum'
  | 'MessageExpired';

export class OfferError extends Error {
  constructor(code: OfferErrorCode, message: string, extra?: Record<string, unknown>);
  readonly code: OfferErrorCode;
  readonly field?: string;
}

export const OFFER_VERSION: 1;
/** 7 days of 5-second ledgers: how long a quoted offer is good for. */
export const OFFER_VALID_LEDGERS: 120960;
/** 30 days: the longest life the SDK signs or accepts. */
export const OFFER_MAX_LEDGERS: 518400;
export const OFFER_MIN_LEDGERS: 360;
/** A quote may be good for this much longer than the seven days, seen from the wallet's own reading. */
export const OFFER_LIFE_SLACK_LEDGERS: 60;
export const ONE_CLICK_MIN_ARRIVAL7: 9990000n;
export const REHEARSAL_ARRIVAL7: 1000000000n;
export const OFFER_FIELDS: readonly (keyof Offer)[];
export const OFFER_ENTRY_MAX_CHARS: 2048;
export const OFFER_FUNCTION: 'land_presigned';
export const OFFER_PATHS: { readonly quote: string; readonly send: string; readonly deliver: string; readonly status: (id: string) => string };
export const OFFER_MEASURED_STROOPS: 61919n;
export const OFFER_LAND_PERCENT: 110n;
/** The wallet's cap on the network fee is never above this many published floors. */
export const OFFER_CAP_FLOORS: 10n;

/** null when no sign-first contract is pinned for `instance`: the feature is off. */
export function offerPin(pinned: PinnedDeployment, instance: string): OfferPin | null;
export function offerNetworkFee(costs?: { ownCost?: bigint | null; landCost?: bigint | null }): { networkFeeStroops: bigint; basis: 'own' | 'land' | 'floor' };
export function offerNetworkFeeCap(read: { floor: bigint; ownHighest?: bigint | null; landHighest?: bigint | null }): { cap: bigint };

/**
 * Asks the relayer for a quote, reads the ledger, the network-fee cap and the market price itself, and checks all of it.
 * Signs nothing. Without `minArrival7`: the one-click test deposit, or the default rehearsal amount. Throws WalletRefusal,
 * or the relayer's own answer.
 */
export function askOffer(options: {
  api: RelayerApi;
  config: unknown;
  pinned: PinnedDeployment;
  instance: OfferInstance;
  recipient: string;
  minArrival7?: bigint | string;
  limits?: WalletLimits;
  fetchImpl?: typeof fetch;
  rpcFetch?: typeof fetch;
  rpcUrl?: string;
  rpcTimeoutMs?: number;
}): Promise<CheckedQuote & { readonly quote: any; readonly readings: OfferReadings }>;
export function offerReadings(options: {
  pinned: PinnedDeployment;
  instance: OfferInstance;
  xlmUsd: string;
  fetchImpl?: typeof fetch;
  rpcFetch?: typeof fetch;
  rpcUrl?: string;
  rpcTimeoutMs?: number;
}): Promise<OfferReadings>;
/** The checks alone, on readings the caller made. Throws WalletRefusal. */
export function quoteChecks(options: {
  quote: any;
  pinned: PinnedDeployment;
  instance?: OfferInstance;
  recipient: string;
  minArrival7?: bigint | string;
  latestLedger: number;
  price: { market7: bigint | null } | null;
  caps: WalletLimits & { networkFeeStroops: bigint };
  policy?: { bps: string | bigint; min7: string | bigint };
}): CheckedQuote;

/** The unsigned entry for `terms`, built here; signOffer does this itself. */
export function buildOfferEntry(terms: Omit<OfferTerms, 'v'>, options?: { nonce?: bigint }): xdr.SorobanAuthorizationEntry;
/** One signature (one wallet prompt). `signer`: a Keypair, or walletSigner(...) of a connected wallet. Throws WalletRefusal. */
export function signOffer(options: { terms: OfferTerms; signer: RecipientSigner | import('@stellar/stellar-sdk').Keypair }): Promise<Offer>;
/** Throws OfferError. `relayer`: the account that would deliver; by default the pinned one. */
export function verifyOffer(offer: unknown, options: { pinned: PinnedDeployment; relayer?: string; latestLedger: number }): CheckedOffer;
export function offerIdOf(entry: string | xdr.SorobanAuthorizationEntry): string;
export function offerId(offer: Pick<Offer, 'entryXdr'>): string;

/** Whether an attested message can be delivered under the offer. Throws OfferError; the signature stays unused. */
export function checkTransfer(checked: CheckedOffer, messageHex: string, options?: { latestLedger?: number; margin?: number }): ParsedMessage;
/** The relayer's operation. The transaction's source must be the relayer the offer names. */
export function deliveryOperation(checked: CheckedOffer, messageHex: string, attestationHex: string): xdr.Operation;
/** What land.mjs enforceLanding and assembleLanding take. */
export function deliverySession(
  checked: CheckedOffer,
  messageHex: string,
  attestationHex: string,
  options?: { inclusionFee?: bigint; timeoutSec?: number; diskReadPad?: number },
): { session: any; signed: xdr.SorobanAuthorizationEntry[]; expirations: number[] };
/** A Horizon transaction record -> the delivery it records, or null. */
export function deliveryFromRecord(
  record: unknown,
  options: { relayer: string; contract: string; networkPassphrase: string },
): { hash: string; ledger: number; offerId: string; recipient: string; minted7: bigint; [more: string]: unknown } | null;
/** The offer's delivery as the pinned network's public Horizon has it, null when it has none. Throws when Horizon does not answer. */
export function readDelivery(options: {
  pinned: PinnedDeployment;
  offer: Offer;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ hash: string; ledger: number; offerId: string; recipient: string; minted7: bigint; [more: string]: unknown } | null>;
