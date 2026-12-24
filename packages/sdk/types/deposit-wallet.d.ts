import type { LandingOutcome, RelayerApi } from './page.js';
import type { Receipt, ReceiptRoute } from './receipt.js';
import type { PinnedDeployment } from './testnet.js';
import type { WalletLimits } from './wallet.js';
import type { AuthEntryWallet } from './wallet-signer.js';

export type { Landed, RelayerApi, RelayerError } from './page.js';
export type { LimitReason, Receipt, StopReason } from './receipt.js';
export type { PinnedDeployment } from './testnet.js';
export type { RefusalCode, WalletLimits, WalletRefusal } from './wallet.js';
export type { AuthEntryWallet } from './wallet-signer.js';

/** What checkProvider is asked about. */
export interface Transfer {
  readonly recipient: string;
  /** The CCTP nonce of the burn, hex. */
  readonly nonce: string;
  /** What Circle delivers, a bigint with 7 decimals. */
  readonly arrival7: bigint;
  readonly network: 'testnet';
}

export interface ReceiveInput {
  /** Shipped inside your app, never fetched. It names the relayer accounts too. */
  pinned: PinnedDeployment;
  /** The account the message was burned for (G...). */
  recipient: string;
  messageHex: string;
  attestationHex: string;
  wallet: AuthEntryWallet;
  /** Your answer to "do we support this transfer?". Only true goes on. Asked before the review, before signing and before release. */
  checkProvider: (transfer: Transfer) => boolean | Promise<boolean>;
  /** Shows the exact terms. Only true lets the wallet sign. */
  review: (receipt: Readonly<Receipt>) => boolean | Promise<boolean>;
  limits?: WalletLimits;
  api: RelayerApi;
  /** Reads public Horizon and the mainnet order book. */
  fetchImpl?: typeof fetch;
  /** Reads the public testnet RPC. */
  rpcFetch?: typeof fetch;
}

export type ReceiveResult =
  | ({ route: Extract<ReceiptRoute, { route: 'review' }> } & LandingOutcome)
  | { route: Exclude<ReceiptRoute, { route: 'review' }>; landed?: undefined; stopped?: undefined };

/**
 * Receives one attested deposit with a wallet, on testnet. Throws WalletRefusal, MessageError or RelayerError; whatever
 * is thrown after the first quote has `released`, the number of signed authorizations that had left the wallet.
 */
export function receiveWithWallet(input: ReceiveInput): Promise<ReceiveResult>;
