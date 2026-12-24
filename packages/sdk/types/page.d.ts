// The declared part of page.mjs: what a wallet or a site needs. The rest of the module words and checks the demo page.
import type { ParsedMessage } from './message.js';
import type { Receipt } from './receipt.js';
import type { PinnedDeployment } from './testnet.js';
import type { WalletLimits } from './wallet.js';
import type { RecipientSigner } from './wallet-signer.js';

/** The relayer's API: `api(path)` is a GET, `api(path, body)` a POST of JSON. Rejects with a RelayerError. */
export type RelayerApi = (path: string, body?: unknown) => Promise<any>;

/** What relayerApi throws: the relayer's own answer, or code 'Offline' when there was none. */
export interface RelayerError extends Error {
  code?: string;
  status?: number;
  /** Seconds to wait before asking again (429, 503). */
  retryAfterSec?: number;
  released?: number;
  [field: string]: unknown;
}

export function relayerApi(options?: { base?: string; fetchImpl?: typeof fetch }): RelayerApi;

/** The transaction that delivered the deposit. */
export interface Landed {
  hash: string;
  ledger: number;
  instance: 'circle' | 'rehearsal';
  contract: string;
  relayer: string;
  recipient: string;
  /** The transaction's page on a block explorer. */
  explorer: string;
  [field: string]: unknown;
}

export interface LandingMessage {
  instance: 'circle' | 'rehearsal';
  messageHex: string;
  attestationHex: string;
  parsed: ParsedMessage;
  exposed?: boolean;
}

/** A Circle message and attestation for `recipient`, checked against the pin. Throws MessageError or Error. */
export function circleMessageFor(input: { messageHex: string; attestationHex: string; recipient: string; pinned: PinnedDeployment }): LandingMessage;
/** The relayer's answer to POST /api/rehearsal/message, checked. A test token and a mock forwarder, not Circle. */
export function rehearsalMessageFor(answer: unknown, recipient: string, options: { amount6: bigint | string }): LandingMessage;

export type LandingOutcome =
  | { landed: Landed; stopped?: undefined; requotes: number; down: number; rounds: readonly unknown[] }
  /** The person said no to new terms. */
  | { landed?: undefined; stopped: true; text: string; title?: string; requotes: number; down: number; rounds: readonly unknown[] };

/** The landing of one message with a signer of your own. receiveWithWallet runs it with every wallet check. */
export function landFlow(options: {
  m: LandingMessage;
  /** The relayer's answer to GET /api/config. */
  config: any;
  kp: RecipientSigner | { publicKey(): string; sign(data: any): any };
  pinned: PinnedDeployment;
  api: RelayerApi;
  /** Asked for terms above the approved ones; only true signs them. */
  confirm: (decision: any, error: any, receipt: Omit<Receipt, 'network' | 'change'>) => boolean | Promise<boolean>;
  /** Asked for the first terms; only true signs them. */
  reviewFirst?: (receipt: Omit<Receipt, 'network' | 'change'>, exposed: boolean, change?: 'lower') => boolean | Promise<boolean>;
  limits?: WalletLimits;
  ui?: { [step: string]: ((...args: any[]) => unknown) | undefined };
  fetchImpl?: typeof fetch;
  rpcFetch?: typeof fetch;
  rpcUrl?: string;
  rpcTimeoutMs?: number;
}): Promise<LandingOutcome>;

/** One sentence on what a refusal left behind, '' when its own message says it. */
export function refusalNote(error: unknown): string;
