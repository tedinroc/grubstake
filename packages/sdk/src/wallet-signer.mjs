// A connected wallet as the recipient's signer, in place of a key held by the page. Testnet only.
//
// landFlow (page.mjs) takes its signer as `kp`: a Keypair, or what walletSigner returns. Nothing else changes,
// and it is the same for a rehearsal and for a Circle message:
//
//   <script defer src="/vendor/varial-sdk.min.js"></script>        the wallet's client: globalThis.freighterApi
//   import { connectWallet, walletSigner } from '/sdk/wallet-signer.mjs';
//
//   const wallet = globalThis.freighterApi;
//   const address = await connectWallet(wallet);                    on a click: opens the wallet's access prompt
//   const m = rehearsalMessageFor(await api('/api/rehearsal/message', { recipient: address, amount }), address, { amount6 });
//   await landFlow({ m, config, pinned, api, confirm, ui, kp: walletSigner({ wallet, address }) });
//
// `wallet` is any object with the SEP-43 methods getAddress, getNetwork and signAuthEntry (getNetworkDetails serves for
// getNetwork); isConnected and requestAccess are used when it has them. The wallet is given the whole authorization, never a bare
// hash, and signs that one entry: it sends nothing and pays nothing. A re-quote (lower or higher) is one more prompt.
//
// Every refusal is a WalletRefusal, so refusalNote words it. Its code:
//   NoWallet            no wallet answered in this browser (not installed, or turned off for this site)
//   WalletCapabilities  the wallet cannot tell its account and network, or cannot sign an authorization entry
//   WalletNetwork       the wallet is not on testnet
//   WalletChanged       the wallet's account is no longer the one the landing was prepared for
//   WalletDeclined      the person said no, to the access or to the signature. Never asked again by itself
//   WalletError         the wallet reported an error of its own
//   WalletTimeout       the wallet did not answer in time. A late answer is ignored
//   WalletReply         the answer is not one ed25519 signature
import { Networks } from '@stellar/stellar-sdk';
import { decodeG } from './strkey.mjs';
import { WalletRefusal } from './wallet.mjs';

/** How long the wallet may take to say which account and network it is on, and how long the person may take to answer it. */
export const WALLET_STATUS_MS = 10_000;
export const WALLET_PROMPT_MS = 120_000;

export function stop(code, message) {
  throw new WalletRefusal(code, message);
}

/**
 * `ask()`'s answer, or a refusal once `end` (performance.now time) has passed. A disconnected client can leave a
 * question open for good. Each single answer is bounded, never a step that could go on to submit: an extension's
 * prompt can outlive this wait, and its late answer is then unusable. The time is looked at again after the
 * answer, because a background tab can delay the timer.
 */
export async function replyBefore(end, code, text, ask) {
  const remaining = end - performance.now();
  if (remaining <= 0) stop(code, text);
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new WalletRefusal(code, text)), Math.ceil(remaining));
    });
    const value = await Promise.race([ask(), timeout]);
    if (performance.now() >= end) stop(code, text);
    return value;
  } finally {
    clearTimeout(timer);
  }
}

const soon = (ask, ms = WALLET_STATUS_MS) => replyBefore(performance.now() + ms, 'WalletTimeout', 'The wallet did not respond. Check that it is unlocked and try again.', ask);
const prompted = (ask) => replyBefore(performance.now() + WALLET_PROMPT_MS, 'WalletTimeout', "The wallet's prompt was not answered in time. Close it and try again.", ask);

/** A wallet's answer. Wallet modules can reject with a SEP-43 error where the client itself returns it. */
async function answerOf(ask) {
  try {
    return await ask();
  } catch (error) {
    if ([-1, -2, -3, -4].includes(error?.code)) return { error };
    throw error;
  }
}

/** SEP-43 numbers a wallet's own errors -1 to -3. Any other error, and no answer at all, is a no. */
function assertApproved(answer, declined) {
  if ([-1, -2, -3].includes(answer?.error?.code)) stop('WalletError', 'The wallet could not process this request. Check it and its connection.');
  if (answer?.error || !answer) stop('WalletDeclined', declined);
}

/** The wallet's network: SEP-43's getNetwork, or Varial's fuller getNetworkDetails. */
export const networkOf = (wallet) => (typeof wallet.getNetwork === 'function' ? wallet.getNetwork() : wallet.getNetworkDetails());

/** Refuses anything that cannot answer for its account and network or sign an authorization entry. */
export function assertWallet(wallet) {
  if (!wallet) stop('NoWallet', 'No wallet answered in this browser.');
  const has = (name) => typeof wallet[name] === 'function';
  if (!has('getAddress') || !(has('getNetwork') || has('getNetworkDetails')) || !has('signAuthEntry')) {
    stop('WalletCapabilities', 'This wallet cannot confirm its account and network, or cannot sign an authorization entry.');
  }
}

/** The wallet's account and network now: refused unless it is on testnet and, when `address` is given, on that account. */
async function selection(wallet, address = null) {
  const [account, network] = await soon(() => Promise.all([wallet.getAddress(), networkOf(wallet)]));
  if (network?.error || account?.error) stop('WalletError', 'The wallet could not say which account and network it is on.');
  if (network?.networkPassphrase !== Networks.TESTNET) stop('WalletNetwork', 'The wallet is not on testnet. Switch it to testnet and try again.');
  if (address !== null && account?.address !== address) stop('WalletChanged', "The wallet's account is not the one this landing is for. Select that account again, or start over with the new one.");
  return account?.address;
}

/**
 * Asks the person's wallet for access to its account (call it from a click: the wallet opens a window) and returns
 * the account's G address, on testnet. The account does not have to exist on the network yet. Asks once.
 */
export async function connectWallet(wallet) {
  assertWallet(wallet);
  if (typeof wallet.isConnected === 'function') {
    const found = await soon(() => wallet.isConnected());
    if (!found?.isConnected) stop('NoWallet', 'No wallet answered in this browser.');
  }
  // A wallet without requestAccess asks when its address is read.
  assertApproved(
    await prompted(() => answerOf(() => (typeof wallet.requestAccess === 'function' ? wallet.requestAccess() : wallet.getAddress()))),
    'The wallet did not give this site access to an account.',
  );
  const address = await selection(wallet);
  if (!decodeG(address)?.some(Boolean)) stop('WalletError', 'The wallet gave no account address. Check that it is unlocked.');
  return address;
}

/**
 * The connected account `address` as landFlow's signer (`kp`). Each signature is one prompt in the wallet; the
 * wallet's account and network are read again before it and after it, and a declined or unanswered prompt ends the
 * landing. `check` and `ask` replace those two reads and the prompt's time limit (deposit-wallet.mjs has its own).
 * The Stellar SDK builds the authorization preimage, for either credential format, and verifies the signature.
 */
export function walletSigner({ wallet, address, check = () => selection(wallet, address), ask = prompted }) {
  assertWallet(wallet);
  if (!decodeG(address)?.some(Boolean)) stop('WalletError', 'Expected the G address of the connected account.');
  const signer = async (preimage) => {
    await check();
    const answer = await ask(() => answerOf(() => wallet.signAuthEntry(preimage.toXdr('base64'), { address, networkPassphrase: Networks.TESTNET })));
    assertApproved(answer, 'The wallet did not approve this entry.');
    if (answer.signerAddress !== undefined && answer.signerAddress !== address) stop('WalletChanged', 'The wallet named a different signing address.');
    // SEP-43 returns a single base64 signature. Refuse signed transactions, alternate encodings and any data that
    // cannot be decoded unambiguously.
    const raw = answer.signedAuthEntry;
    if (typeof raw !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(raw)) stop('WalletReply', 'Expected one SEP-43 signature.');
    const binary = atob(raw);
    if (binary.length !== 64 || btoa(binary) !== raw) stop('WalletReply', 'Invalid signature encoding.');
    await check();
    return { signature: Uint8Array.from(binary, (s) => s.charCodeAt(0)), publicKey: address };
  };
  signer.publicKey = () => address;
  return Object.freeze(signer);
}
