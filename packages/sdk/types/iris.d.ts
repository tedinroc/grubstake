import type { ParsedMessage } from './message.js';

export const IRIS_SANDBOX: string;
export const IRIS_MAINNET: string;

/** Which burn: its transaction hash ("0x..."), or the CCTP nonce after a new attestation was asked for. */
export type BurnQuery = { sourceDomain: number; base?: string; fetchImpl?: typeof fetch } & (
  | { txHash: string; nonce?: undefined }
  | { nonce: string; txHash?: undefined }
);

export interface Attested {
  status: 'complete';
  /** messageHex for receiveWithWallet. */
  message: string;
  /** attestationHex for receiveWithWallet. */
  attestation: string;
  parsed: ParsedMessage;
}

/** Circle's attestation service gave no usable answer. */
export class IrisError extends Error {
  constructor(message: string, details?: { status?: number | null; retryAfterMs?: number; retry?: boolean; cause?: unknown });
  readonly status: number | null;
  readonly retryAfterMs: number;
  /** Whether asking again can help. */
  readonly retry: boolean;
}

/**
 * Asks once. `unknown`: Circle knows no such burn (yet). `fits`: which burn of a transaction with several is meant; without it
 * the first attested one is answered.
 */
export function lookup(query: BurnQuery & { fits?: (message: ParsedMessage) => boolean }): Promise<Attested | { status: 'pending'; unknown?: true }>;
/** Asks until Circle has attested the burn, `timeoutMs` has passed (30 minutes unless given) or `signal` ends the wait. */
export function waitForAttestation(query: BurnQuery & { intervalMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<unknown>; signal?: AbortSignal }): Promise<Attested>;

export class ReattestError extends Error {
  constructor(status: number, circleCode: unknown, circleMessage: string | null);
  readonly status: number;
  readonly circleCode: unknown;
  readonly circleMessage: string | null;
}
/** Asks Circle for a new attestation of a Fast Transfer whose attestation expired. */
export function reattest(query: { nonce: string; base?: string; fetchImpl?: typeof fetch }): Promise<{ requested: true; nonce: string; message: string | null }>;
