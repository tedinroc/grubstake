/** Stellar's CCTP domain. */
export const STELLAR_DOMAIN: 27;

export type MessageErrorCode =
  | 'BadHookVersion'
  | 'BadMessage'
  | 'ContractRecipient'
  | 'InvalidStrkey'
  | 'MessageLength'
  | 'MuxedNotSupported'
  | 'NotForwarded'
  | 'NotNeeded';

/** A message, or a recipient, that cannot be landed. */
export class MessageError extends Error {
  constructor(code: MessageErrorCode, detail?: string);
  readonly code: MessageErrorCode;
}

/** A CCTP V2 burn message with a forwarder hook. Hex without 0x; amounts ending in 6 or 7 are bigints with that many decimals. */
export interface ParsedMessage {
  nonce: string;
  /** The account the forwarder delivers to (G...). */
  recipient: string;
  sourceDomain: number;
  destinationDomain: number;
  destinationCaller: string;
  mintRecipient: string;
  /** What was burned. What arrives is arrival7. */
  amount6: bigint;
  messageSender: string;
  maxFee6: bigint;
  /** What Circle kept. */
  feeExecuted6: bigint;
  /** The Stellar ledger from which Circle refuses this attestation; 0n: never. */
  expirationBlock: bigint;
  arrival7: bigint;
  trailing: string;
}

export function parseMessage(message: string | Uint8Array): ParsedMessage;
/** hookData for Circle's forwarder on Stellar. burnCalldata includes it. */
export function buildForwarderHook(recipient: string, options?: { landingContracts?: readonly string[] }): Uint8Array;
export function hex(bytes: Uint8Array): string;
/** Whether the message is expired at `ledger + margin`. */
export function expiresBy(message: Pick<ParsedMessage, 'expirationBlock'>, ledger: number | bigint, margin?: number | bigint): boolean;
