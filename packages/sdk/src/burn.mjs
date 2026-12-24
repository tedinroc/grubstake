// The burn that starts a deposit: calldata for Circle's TokenMessengerV2 on an EVM chain, for a transfer that Circle's
// forwarder on Stellar delivers to a G address. It only builds bytes. The wallet on the source chain approves the USDC,
// sends the transaction and pays its gas; nothing here holds a key or reaches a network.
import { STELLAR_DOMAIN, buildForwarderHook, hex } from './message.mjs';

export { STELLAR_DOMAIN };

/** Base Sepolia, the source chain this repository tests with: its CCTP domain, chain id, test USDC and TokenMessengerV2. */
export const BASE_SEPOLIA_DOMAIN = 6;
export const BASE_SEPOLIA_CHAIN_ID = 84_532n;
export const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
export const TOKEN_MESSENGER_V2 = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA'; // gitleaks:allow (Circle's public contract, the same on every EVM testnet)

/** minFinalityThreshold of a Fast Transfer: attested in seconds, for a fee of at most maxFee6. */
export const FAST_FINALITY = 1_000;
/** minFinalityThreshold of a Standard Transfer: attested once the source chain is final, without a fee. */
export const STANDARD_FINALITY = 2_000;

export const BURN_SIGNATURE = 'depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)';
/** The first 4 bytes of keccak-256 of BURN_SIGNATURE; a test computes them. */
const BURN_SELECTOR = '779b432d';

/** One 32-byte ABI word of a whole number. */
function word(v, what, max) {
  const n = typeof v === 'bigint' || Number.isSafeInteger(v) ? BigInt(v) : -1n;
  if (n < 0n || n > max) throw new RangeError(`${what} must be a whole number from 0 to ${max}`);
  return n.toString(16).padStart(64, '0');
}
const U256 = (1n << 256n) - 1n;
const U32 = (1n << 32n) - 1n;

/**
 * Calldata of TokenMessengerV2.depositForBurnWithHook for `amount6` of the source chain's USDC (`token`, its address
 * there), delivered on Stellar to `recipient`. Circle's forwarder (`forwarderHex`, its contract id in hex:
 * pinned.instances.circle.forwarderHex) is both the mint recipient and the only caller that may deliver it.
 *
 * `amount6` and `maxFee6` are bigints with USDC's 6 decimals; Circle keeps up to `maxFee6` of a Fast Transfer and
 * refuses a burn whose maxFee6 is not below its amount, so this does too. The hook names the recipient and is refused
 * for anything but a G address: Grubstake opens and pays only those (MessageError ContractRecipient).
 * `landingContracts` only makes that refusal say when the address is the landing contract itself.
 *
 * The spender to approve is the contract the call goes to, TokenMessengerV2.
 */
export function burnCalldata({ recipient, forwarderHex, token, amount6, maxFee6, finality = FAST_FINALITY, landingContracts = [] }) {
  const forwarder = String(forwarderHex ?? '').replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(forwarder) || /^0+$/.test(forwarder)) throw new TypeError('forwarderHex must be the forwarder contract id: 32 bytes of hex, not zero');
  const burnt = String(token ?? '').replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(burnt) || /^0+$/.test(burnt)) throw new TypeError('token must be the address of USDC on the source chain: 20 bytes of hex, not zero');
  const amount = word(amount6, 'amount6', U256);
  const maxFee = word(maxFee6, 'maxFee6', U256);
  if (BigInt(maxFee6) >= BigInt(amount6)) throw new RangeError('maxFee6 must be less than amount6');
  const hook = hex(buildForwarderHook(recipient, { landingContracts }));
  return `0x${[
    BURN_SELECTOR,
    amount,
    word(STELLAR_DOMAIN, 'domain', U32),
    forwarder,
    burnt.padStart(64, '0'),
    forwarder,
    maxFee,
    word(finality, 'finality', U32),
    word(8 * 32, 'offset', U256), // where the hook starts: after the eight words
    word(hook.length / 2, 'length', U256),
    hook.padEnd(Math.ceil(hook.length / 64) * 64, '0'),
  ].join('')}`;
}
