export { STELLAR_DOMAIN } from './message.js';

export const BASE_SEPOLIA_DOMAIN: 6;
export const BASE_SEPOLIA_CHAIN_ID: 84532n;
export const BASE_SEPOLIA_USDC: `0x${string}`;
/** The contract the burn is sent to, and the spender to approve. */
export const TOKEN_MESSENGER_V2: `0x${string}`;
export const FAST_FINALITY: 1000;
export const STANDARD_FINALITY: 2000;
export const BURN_SIGNATURE: string;

export interface BurnInput {
  /** The new Stellar account (G...). A contract address is refused: Grubstake opens and pays only G addresses. */
  recipient: string;
  /** pinned.instances.circle.forwarderHex */
  forwarderHex: string;
  /** USDC's address on the source chain. */
  token: string;
  /** Amount to burn, 6 decimals. */
  amount6: bigint;
  /** The most Circle may keep of it, 6 decimals; below amount6. 0n for a Standard Transfer. */
  maxFee6: bigint;
  /** FAST_FINALITY unless given. */
  finality?: number;
  /** Named in the refusal when the recipient is one of them. */
  landingContracts?: readonly string[];
}

/**
 * Calldata of TokenMessengerV2.depositForBurnWithHook for a transfer Circle's forwarder delivers to `recipient`.
 * Throws MessageError for a recipient that is not a G address, RangeError for amounts, TypeError for addresses.
 */
export function burnCalldata(burn: BurnInput): `0x${string}`;
