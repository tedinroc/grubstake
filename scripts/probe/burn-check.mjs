// What an archived burn on Base Sepolia (burn-<hash>.json, scripts/archive-evidence.mjs) shows without asking anybody: the
// transaction and the block header hash to the names they go by, the call is Circle's depositForBurnWithHook for this
// recipient, and the message Circle attested is the one this burn made. And who signed an attestation. No network, no key.
import { keccak_256 } from '@noble/hashes/sha3.js';
import { recoverPublicKey, Point } from '@noble/secp256k1';
import { rlpEncode } from '../../apps/relayer/practice.mjs';
import { BASE_SEPOLIA_CHAIN_ID, BASE_SEPOLIA_USDC, TOKEN_MESSENGER_V2, burnCalldata } from '../../packages/sdk/src/burn.mjs';
import { EXPIRATION_OFF, FEE_EXECUTED_OFF, NONCE_OFF, hex, parseMessage, toBytes } from '../../packages/sdk/src/message.mjs';

/** Circle's MessageTransmitterV2 on Base Sepolia, which logs the message of a burn as MessageSent(bytes). */
export const MESSAGE_TRANSMITTER_V2 = '0xe737e5cebeeba77efe34d4aa090756590b1ce275'; // gitleaks:allow (Circle's public contract)
const MESSAGE_SENT = keccakHex(new TextEncoder().encode('MessageSent(bytes)'));
const MIN_FINALITY_OFF = 140;
const FINALITY_OFF = 144;

function keccakHex(bytes) {
  return `0x${hex(keccak_256(bytes))}`;
}
function must(ok, message) {
  if (!ok) throw new Error(message);
}
/** A JSON-RPC quantity, as RLP takes numbers. */
function number(v) {
  must(typeof v === 'string' && /^0x(0|[1-9a-f][0-9a-f]*)$/.test(v), `Not a number: ${v}`);
  return BigInt(v);
}
/** A whole number as 32 bytes. */
const word = (n) => toBytes(n.toString(16).padStart(64, '0'));
function data(v) {
  must(typeof v === 'string' && /^0x([0-9a-f]{2})*$/i.test(v), `Not bytes: ${v}`);
  return toBytes(v);
}

const HEADER = [
  ['parentHash', data], ['sha3Uncles', data], ['miner', data], ['stateRoot', data], ['transactionsRoot', data], ['receiptsRoot', data],
  ['logsBloom', data], ['difficulty', number], ['number', number], ['gasLimit', number], ['gasUsed', number], ['timestamp', number],
  ['extraData', data], ['mixHash', data], ['nonce', data], ['baseFeePerGas', number], ['withdrawalsRoot', data], ['blobGasUsed', number],
  ['excessBlobGas', number], ['parentBeaconBlockRoot', data], ['requestsHash', data],
];
/** The fields of a Base Sepolia block header, in the order they are hashed. */
export const HEADER_FIELDS = HEADER.map(([name]) => name);
/** The hash of a block, from its header alone. */
export const headerHash = (block) => keccakHex(rlpEncode(HEADER.map(([name, as]) => as(block[name]))));

/** The signed bytes of an EIP-1559 (type 2) transaction; `signature`: with the signature behind them, whose hash is the transaction's. */
function typed(t, signature) {
  must(t.type === '0x2' && Array.isArray(t.accessList) && t.accessList.length === 0, 'The burn is not a plain EIP-1559 transaction.');
  const fields = [number(t.chainId), number(t.nonce), number(t.maxPriorityFeePerGas), number(t.maxFeePerGas), number(t.gas), data(t.to), number(t.value), data(t.input), []];
  return Uint8Array.of(2, ...rlpEncode([...fields, ...(signature ? [number(t.yParity), number(t.r), number(t.s)] : [])]));
}
export const transactionHash = (t) => keccakHex(typed(t, true));
/** Whose signature a transaction carries: 20 bytes, hex. */
const senderOf = (t) => signerOf(keccak_256(typed(t, false)), Uint8Array.of(...word(number(t.r)), ...word(number(t.s))), Number(number(t.yParity)));

/** The address (20 bytes, hex) whose key made `signature` (r, s) with `parity` over the 32 bytes `digest`. */
function signerOf(digest, signature, parity) {
  const key = Point.fromBytes(recoverPublicKey(Uint8Array.of(parity, ...signature), digest, { prehash: false })).toBytes(false);
  return hex(keccak_256(key.subarray(1)).subarray(12));
}

/** The addresses whose keys signed `attestation` over `message` (both hex): Circle's attesters, 65 bytes each. */
export function attestersOf(message, attestation) {
  const digest = keccak_256(toBytes(message));
  const all = toBytes(attestation);
  must(all.length > 0 && all.length % 65 === 0, 'An attestation is a row of 65-byte signatures.');
  return Array.from({ length: all.length / 65 }, (_, i) => {
    const one = all.subarray(i * 65, (i + 1) * 65);
    must(one[64] === 27 || one[64] === 28, 'Not a signature of an attestation.');
    return signerOf(digest, one.subarray(0, 64), one[64] - 27);
  });
}

/**
 * Checks an archived burn against the message Circle attested for it. Returns { hash, block, time (seconds), sender,
 * amount6, maxFee6, finality (what it asked for), attestedAt (the finality Circle attested it at) }. Circle fills four
 * fields of a message in after the burn (nonce, finality it was attested at, its fee, the ledger the attestation expires at);
 * every other byte has to be the burn's.
 * Two burns that ask for the same differ in nothing else, so these bytes alone cannot tell their messages apart.
 */
export function checkBurn(burn, { message, recipient, forwarderHex }) {
  const { transaction: t, receipt, block } = burn;
  must(transactionHash(t) === burn.hash, 'The burn does not hash to its transaction hash.');
  must(headerHash(block) === block.hash, "The burn's block does not hash to its block hash.");
  must(number(t.chainId) === BASE_SEPOLIA_CHAIN_ID, 'The burn is on another chain.');
  must(receipt.status === '0x1' && receipt.transactionHash === burn.hash, 'The receipt is not of a burn that went through.');
  for (const where of [receipt, t]) must(where.blockHash === block.hash && where.blockNumber === block.number, 'The burn, its receipt and its block do not belong together.');
  const parsed = parseMessage(message);
  must(parsed.recipient === recipient, 'The message is for another recipient.');
  const bytes = toBytes(message);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const finality = view.getUint32(MIN_FINALITY_OFF);
  must(t.to.toLowerCase() === TOKEN_MESSENGER_V2.toLowerCase(), "The burn does not call Circle's TokenMessenger.");
  must(t.input === burnCalldata({ recipient, forwarderHex, token: BASE_SEPOLIA_USDC, amount6: parsed.amount6, maxFee6: parsed.maxFee6, finality }),
    'The burn and the attested message differ in the recipient, the amount, the fee or the forwarder.');
  const sender = senderOf(t);
  must(t.from.toLowerCase() === `0x${sender}` && parsed.messageSender === sender.padStart(64, '0'), 'The message names another sender than the one who signed the burn.');
  const blank = bytes.slice();
  for (const [from, length] of [[NONCE_OFF, 32], [FINALITY_OFF, 4], [FEE_EXECUTED_OFF, 32], [EXPIRATION_OFF, 32]]) blank.fill(0, from, from + length);
  const logs = receipt.logs.filter((l) => l.address.toLowerCase() === MESSAGE_TRANSMITTER_V2 && l.topics[0] === MESSAGE_SENT);
  must(logs.length === 1, 'The burn did not send one message.');
  // as the ABI writes one `bytes`: where it starts (32), its length, and the bytes, filled up to whole words
  const wanted = Uint8Array.of(...word(32n), ...word(BigInt(blank.length)), ...blank, ...new Uint8Array((32 - (blank.length % 32)) % 32));
  must(hex(data(logs[0].data)) === hex(wanted), 'The message Circle attested is not the one this burn sent.');
  return { hash: burn.hash, block: Number(number(block.number)), time: Number(number(block.timestamp)), sender: `0x${sender}`, amount6: parsed.amount6, maxFee6: parsed.maxFee6, finality, attestedAt: view.getUint32(FINALITY_OFF) };
}
