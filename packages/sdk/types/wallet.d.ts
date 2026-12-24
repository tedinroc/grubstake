import type { LimitReason } from './receipt.js';

/** A wallet's own limits, held for every quote of a deposit. Any other key is refused. */
export interface WalletLimits {
  /** The least that must be left, 7 decimals. */
  minNet7?: bigint | undefined;
  /** The most the signed fee may be, 7 decimals. */
  maxFee7?: bigint | undefined;
  /** The most the signed fee may be of the arrival, in basis points. */
  maxFeeBps?: bigint | undefined;
}

/** What each code means is said where it is thrown, and in the error's message. */
export type RefusalCode =
  | LimitReason
  // what the integration or the message lacks
  | 'Address'
  | 'Asset'
  | 'AttestationFormat'
  | 'Integration'
  | 'Network'
  | 'NotCanonical'
  | 'OpenCaller'
  | 'Provider'
  | 'ProviderTimeout'
  // the wallet
  | 'NoWallet'
  | 'WalletCapabilities'
  | 'WalletChanged'
  | 'WalletDeclined'
  | 'WalletError'
  | 'WalletNetwork'
  | 'WalletReply'
  | 'WalletTimeout'
  // the review
  | 'RefreshAccount'
  | 'ReviewCancelled'
  | 'ReviewExpired'
  | 'WindowTooShort'
  // the relayer's quote does not match the pin, the message or the published fee
  | 'AdvanceTooLarge'
  | 'AnotherAddress'
  | 'AnotherContract'
  | 'AnotherMessage'
  | 'BadQuote'
  | 'BadRequote'
  | 'ConfigMismatch'
  | 'FeeAboveArrival'
  | 'FeeNotPublished'
  | 'NetworkFeeAboveCheck'
  | 'NetworkFeeImplausible'
  | 'NoBreakdown'
  | 'NotLower'
  | 'PolicyAbovePublished'
  | 'PriceAboveMarket'
  | 'ReceiptMismatch'
  | 'StaleRelayer'
  | 'TooManyRequotes'
  | 'ValidTooLong'
  // what the wallet reads itself
  | 'LandingWouldFail'
  | 'LedgerUnknown'
  | 'MarketUnavailable'
  | 'MeasurementRefused'
  | 'MeasurementUnavailable'
  | 'MessageExpired';

/** The SDK stopped by itself. Nothing was signed for the refused terms. */
export class WalletRefusal extends Error {
  constructor(code: RefusalCode, message: string, extra?: Record<string, unknown>);
  readonly name: 'WalletRefusal';
  readonly code: RefusalCode;
  /** Signed authorizations that had already gone to the relayer. Above zero: look the recipient up before trying again. */
  readonly released?: number;
}

export function walletLimits(limits?: WalletLimits): Readonly<WalletLimits>;
