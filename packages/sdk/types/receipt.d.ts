/** Why a landing's net receipt is outside a wallet's limits. */
export type LimitReason = 'NoNetReceipt' | 'BelowMinimum' | 'AboveFeeLimit';

/** Why this route does not fit an account or a transfer. */
export type StopReason = 'Address' | 'Advance' | 'Amount' | 'Capacity' | 'Provider' | 'Signer' | 'Unauthorized' | 'Unknown';

export interface NetReceipt {
  readonly ok: boolean;
  readonly reason: LimitReason | null;
  /** What Circle delivers. */
  readonly arrival7: bigint;
  /** What the recipient signs away: service fee, network fee and the price of the XLM. */
  readonly fee7: bigint;
  /** What is left in the account. */
  readonly net7: bigint;
  readonly minNet7: bigint;
  readonly limit7: bigint;
}

/** The terms a person approves, exactly as they are signed. Amounts ending in 7 are bigints with 7 decimals. */
export interface Receipt extends NetReceipt {
  readonly network: 'testnet';
  /** 'first' for the first quote, 'higher' when the network asked for more than was quoted. */
  readonly change: 'first' | 'higher';
  /** "USDC:ISSUER". */
  readonly asset: string;
  readonly recipient: string;
  /** The CCTP nonce of the burn, hex. */
  readonly nonce: string;
  /** The XLM the account receives and keeps. */
  readonly xlmAdvance7: bigint;
  /** The price of that XLM, part of fee7. */
  readonly advanceValue7: bigint;
  /** The network fee, part of fee7 unless networkFeeCovered. */
  readonly networkFee7: bigint;
  readonly networkFeeStroops: bigint;
  /** The relayer pays the network fee itself. */
  readonly networkFeeCovered: boolean;
  /** The service fee. */
  readonly margin7: bigint;
  /** The XLM price the quote was made at, a decimal string. */
  readonly xlmUsd: string;
  readonly relayer: string;
  readonly contract: string;
  readonly validUntilLedger: number;
}

export type ReceiptRoute =
  /** The account needs Grubstake: what it is missing, and the XLM it would keep. */
  | { route: 'review'; setup: 'account' | 'trustline'; xlmAdvance7: bigint; reason?: undefined }
  /** The account has a trustline with room: Circle's forwarder can deliver without Grubstake. */
  | { route: 'direct'; room7: bigint; reason?: undefined }
  | { route: 'stop'; reason: StopReason | LimitReason };

/** Horizon's account record, or null when Horizon says the account does not exist. */
export type HorizonAccount = { readonly account_id: string; readonly balances: readonly unknown[]; readonly [field: string]: unknown };

/** Decimal text ("12.5") to a bigint with 7 decimals. */
export function receiptAmount(text: string): bigint;
export function decimal7(amount7: bigint): string;
/** "2" or "2.5" percent to basis points. */
export function percentBps(text: string): bigint;
export function percentText(bps: bigint): string;
export function deductionShare(fee7: bigint, arrival7: bigint): string;
export function netReceipt(amounts: { arrival7: bigint; fee7: bigint; minNet7?: bigint; maxFee7?: bigint; maxFeeBps?: bigint }): NetReceipt;
export function readTestnetAccount(recipient: string, options?: { fetchImpl?: typeof fetch; timeoutMs?: number }): Promise<HorizonAccount | null>;
export function receiptRoute(transfer: {
  recipient: string;
  /** The issuer of the pinned USDC (G...). */
  issuer: string;
  arrival7: bigint;
  account: HorizonAccount | null;
  providerReady: boolean;
  canAuthorize: boolean;
}): ReceiptRoute;
