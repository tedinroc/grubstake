/** One landing contract and what it is bound to. */
export interface PinnedInstance {
  /** The relayer account that sends this contract's landings (G...). */
  readonly relayer: string;
  /** The landing contract (C...). */
  readonly contract: string;
  /** The token's Stellar Asset Contract (C...). */
  readonly token: string;
  /** "CODE:ISSUER". */
  readonly asset: string;
  /** The forwarder contract the landing calls (C...). */
  readonly forwarder: string;
  /** The forwarder's contract id as 32 bytes of hex: a burn's mint recipient and destination caller. */
  readonly forwarderHex?: string;
  readonly xlmSac?: string;
}

/** What a wallet trusts and ships in its own bundle: it refuses to sign when a relayer's config names anything else. */
export interface PinnedDeployment {
  readonly network: string;
  readonly networkPassphrase: string;
  readonly wasmSha256?: string;
  readonly relayer: string;
  readonly instances: {
    /** Bound to Circle's testnet USDC and Circle's forwarder. */
    readonly circle: PinnedInstance & { readonly forwarderHex: string };
    /** Bound to a test token and this repository's mock forwarder. Not Circle. */
    readonly rehearsal: PinnedInstance;
  };
  /** The sign-first contracts (offer.mjs), bound to the token and forwarder of the instance of that name; null while none is deployed. */
  readonly signFirst?: { readonly circle: string | null; readonly rehearsal: string | null } | null;
}

/** The testnet deployment of this repository, with the demo's own relayer accounts. */
export const PINNED: PinnedDeployment;
