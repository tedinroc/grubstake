/** An error as SEP-43 wallets return it: code -1 to -4 and a message. */
export type WalletAnswer<T> = T & { error?: unknown };

export type WalletNetwork = WalletAnswer<{ networkPassphrase: string }>;

/** A connected wallet: SEP-43's getAddress, getNetwork (or getNetworkDetails) and signAuthEntry. */
export type AuthEntryWallet = {
  getAddress(): Promise<WalletAnswer<{ address: string }>>;
  /**
   * Signs one authorization entry's preimage (base64 XDR) with the account at `address`, which may not exist on the
   * network yet. `signedAuthEntry` is the 64-byte ed25519 signature in base64.
   */
  signAuthEntry(
    preimageXdr: string,
    options: { address: string; networkPassphrase: string },
  ): Promise<WalletAnswer<{ signedAuthEntry: string | null; signerAddress?: string }>>;
  isConnected?(): Promise<WalletAnswer<{ isConnected: boolean }>>;
  requestAccess?(): Promise<WalletAnswer<{ address: string }>>;
} & (
  | { getNetwork(): Promise<WalletNetwork>; getNetworkDetails?(): Promise<WalletNetwork> }
  | { getNetworkDetails(): Promise<WalletNetwork>; getNetwork?: undefined }
);

/** What landFlow takes as `kp` in place of a Keypair. */
export interface RecipientSigner {
  (preimage: { toXdr(format: 'base64'): string }): Promise<{ signature: Uint8Array; publicKey: string }>;
  publicKey(): string;
}

/** How long the wallet may take to name its account and network, and how long a person may take to answer it. */
export const WALLET_STATUS_MS: number;
export const WALLET_PROMPT_MS: number;

/** Asks for access (call it from a click) and returns the wallet's G address. Throws WalletRefusal. */
export function connectWallet(wallet: AuthEntryWallet): Promise<string>;
/** The connected account as landFlow's signer: one prompt for each signature. Throws WalletRefusal. */
export function walletSigner(options: {
  wallet: AuthEntryWallet;
  address: string;
  check?: () => unknown;
  ask?: <T>(question: () => Promise<T>) => Promise<T>;
}): RecipientSigner;
export function assertWallet(wallet: unknown): asserts wallet is AuthEntryWallet;
export function networkOf(wallet: AuthEntryWallet): Promise<WalletNetwork>;
