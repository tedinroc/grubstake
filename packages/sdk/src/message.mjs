// CCTP V2 message reading and building, mirroring contracts/gangway/src/message.rs.
//
// Layout: 148-byte header (nonce at 12..44), 228-byte BurnMessageV2 body up to
// the hook, then Circle's forwarder hook: 24 reserved bytes, u32 BE version
// (must be 0), u32 BE length, recipient strkey as ASCII, then ignored bytes.
import { decodeG } from './strkey.mjs';

/** Stellar's CCTP domain: where a deposit's burn sends it. */
export const STELLAR_DOMAIN = 27;

export const HEADER_LEN = 148;
export const NONCE_OFF = 12;
export const HOOK_OFF = HEADER_LEN + 228; // 376
export const HOOK_VERSION_OFF = HOOK_OFF + 24;
export const HOOK_LEN_OFF = HOOK_OFF + 28;
export const STRKEY_OFF = HOOK_OFF + 32; // 408
export const AMOUNT_OFF = HEADER_LEN + 68; // uint256 BE, 6 decimals
export const MINT_RECIPIENT_OFF = HEADER_LEN + 36;
/** Who called Circle's depositForBurn on the source chain (32 bytes; an EVM address is left-padded with zeros). */
export const MESSAGE_SENDER_OFF = HEADER_LEN + 100;
export const MAX_FEE_OFF = HEADER_LEN + 132;
export const FEE_EXECUTED_OFF = HEADER_LEN + 164;
export const EXPIRATION_OFF = HEADER_LEN + 196;
export const DESTINATION_CALLER_OFF = 108;

/** Same names as the contract's `Error` enum, plus InvalidStrkey (a host refusal on chain). */
export class MessageError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
  }
}

export function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (typeof input === 'string') {
    const hex = input.startsWith('0x') ? input.slice(2) : input;
    if (hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) throw new MessageError('BadMessage', 'not hex');
    return Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
  }
  throw new TypeError('message must be a Uint8Array or a hex string');
}

export const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

const u32 = (b, off) => ((b[off] << 24) >>> 0) + (b[off + 1] << 16) + (b[off + 2] << 8) + b[off + 3];

/**
 * Parse an attested CCTP V2 message the way the landing contract does.
 * Throws MessageError with the contract's error name on every refusal.
 */
export function parseMessage(input) {
  const b = toBytes(input);
  if (b.length < STRKEY_OFF + 1) throw new MessageError('BadMessage', 'too short to hold a hook');
  if (u32(b, HOOK_VERSION_OFF) !== 0) throw new MessageError('BadHookVersion');
  const len = u32(b, HOOK_LEN_OFF);
  if (len === 0 || STRKEY_OFF + len > b.length) throw new MessageError('BadMessage', 'hook length');
  const first = String.fromCharCode(b[STRKEY_OFF]);
  if (first === 'M') throw new MessageError('MuxedNotSupported');
  if (first === 'C') {
    // The contract's own name for it. `recipient` carries the C strkey so callers can say
    // plainly that a contract is not a deposit address (contractRecipientError).
    throw Object.assign(new MessageError('NotNeeded', 'the forward recipient is a contract (C...) address'), {
      recipient: new TextDecoder().decode(b.subarray(STRKEY_OFF, STRKEY_OFF + len)),
    });
  }
  if (first !== 'G' || len !== 56) throw new MessageError('BadMessage', 'recipient is not a G strkey');
  const recipient = new TextDecoder().decode(b.subarray(STRKEY_OFF, STRKEY_OFF + len));
  if (!decodeG(recipient)) throw new MessageError('InvalidStrkey', recipient);
  const u256 = (off) => {
    let v = 0n;
    for (let i = off; i < off + 32; i++) v = (v << 8n) | BigInt(b[i]);
    return v;
  };
  const amount6 = u256(AMOUNT_OFF);
  const feeExecuted6 = u256(FEE_EXECUTED_OFF);
  return {
    nonce: hex(b.subarray(NONCE_OFF, NONCE_OFF + 32)),
    recipient,
    sourceDomain: u32(b, 4),
    destinationDomain: u32(b, 8),
    destinationCaller: hex(b.subarray(DESTINATION_CALLER_OFF, DESTINATION_CALLER_OFF + 32)),
    mintRecipient: hex(b.subarray(MINT_RECIPIENT_OFF, MINT_RECIPIENT_OFF + 32)),
    /** Gross amount burned (6 decimals). Not what arrives: see arrival7. */
    amount6,
    /** The burn's messageSender as 32 bytes of hex. Anyone can write one: it means something only once Circle's attestation is checked. */
    messageSender: hex(b.subarray(MESSAGE_SENDER_OFF, MESSAGE_SENDER_OFF + 32)),
    maxFee6: u256(MAX_FEE_OFF),
    /** Circle's fee on a Fast transfer (6 decimals); 0 on Standard. */
    feeExecuted6,
    expirationBlock: u256(EXPIRATION_OFF),
    /** What Circle delivers on Stellar, in 7-decimal USDC units. Quote fees against this. */
    arrival7: feeExecuted6 <= amount6 ? (amount6 - feeExecuted6) * 10n : 0n,
    trailing: hex(b.subarray(STRKEY_OFF + len)),
  };
}

/** Build a CCTP V2-shaped message (tests and fixtures only; real messages come from Circle). */
export function buildMessage({
  nonce,
  recipient,
  amount6 = 1_000_000n,
  sourceDomain = 6,
  hookVersion = 0,
  lenField,
  trailing = new Uint8Array(0),
}) {
  const strkey = typeof recipient === 'string' ? new TextEncoder().encode(recipient) : recipient;
  const out = new Uint8Array(STRKEY_OFF + strkey.length + trailing.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 1);
  dv.setUint32(4, sourceDomain);
  dv.setUint32(8, STELLAR_DOMAIN);
  out.set(toBytes(nonce), NONCE_OFF);
  dv.setUint32(HEADER_LEN, 1);
  let a = BigInt(amount6);
  for (let i = AMOUNT_OFF + 31; i >= AMOUNT_OFF; i--) {
    out[i] = Number(a & 0xffn);
    a >>= 8n;
  }
  dv.setUint32(HOOK_VERSION_OFF, hookVersion);
  dv.setUint32(HOOK_LEN_OFF, lenField ?? strkey.length);
  out.set(strkey, STRKEY_OFF);
  out.set(trailing, STRKEY_OFF + strkey.length);
  return out;
}

/**
 * A CCTP V2 message forwarded to a G account is exactly this long: the 148-byte header, the 228-byte
 * BurnMessageV2 body and Circle's 88-byte forwarder hook (24 reserved bytes, u32 version, u32 length,
 * the 56-character strkey). Every message Circle's mainnet forwarder delivered to a G account in the
 * 7-day window of docs/market (4,002) and every testnet evidence message is exactly 464 bytes.
 */
export const FORWARDED_G_MESSAGE_LEN = STRKEY_OFF + 56; // 464

/**
 * Whether `input` is, byte for byte, the message buildMessage makes from its own nonce, recipient and
 * amount (the rehearsal layout: a G recipient, 464 bytes, nothing else set), and, when given, for
 * `recipient` and `amount6`. Returns null when it is, else a short reason. Used by the relayer for the
 * rehearsal messages it lands and by the wallet page for the one it is served: a longer or odd message
 * costs more to land and so would move what a landing costs.
 */
export function rehearsalLayoutDifference(input, { recipient, amount6 } = {}) {
  let b;
  try {
    b = toBytes(input);
  } catch {
    return 'not hex';
  }
  if (b.length !== FORWARDED_G_MESSAGE_LEN) return `${b.length} bytes, not ${FORWARDED_G_MESSAGE_LEN}`;
  let parsed;
  try {
    parsed = parseMessage(b);
  } catch (e) {
    return e.message;
  }
  if (recipient !== undefined && parsed.recipient !== recipient) return `for ${parsed.recipient}, not ${recipient}`;
  if (amount6 !== undefined && parsed.amount6 !== BigInt(amount6)) return `amount ${parsed.amount6}, not the ${BigInt(amount6)} asked for (6 decimals)`;
  const want = buildMessage({ nonce: parsed.nonce, recipient: parsed.recipient, amount6: parsed.amount6 });
  for (let i = 0; i < want.length; i++) if (want[i] !== b[i]) return `byte ${i} differs from the rehearsal layout`;
  return null;
}

/**
 * A contract address (C...) named as the forward recipient. Circle's forwarder accepts one and
 * credits the contract, but the landing contract (and any contract without a withdraw function)
 * can never pay it out: whatever is sent there is lost for good. Named explicitly when it is one
 * of `landingContracts`.
 */
export function contractRecipientError(recipient, landingContracts = []) {
  if (landingContracts.includes(recipient)) {
    return new MessageError(
      'ContractRecipient',
      `${recipient} is the landing contract, not a deposit address: it has no function that moves tokens out, so anything sent to it is unrecoverable`,
    );
  }
  return new MessageError(
    'ContractRecipient',
    `${recipient} is a contract (C...) address: only G accounts can be landed, and a contract without a withdraw function keeps whatever is forwarded to it, unrecoverably`,
  );
}

/**
 * hookData for depositForBurnWithHook that Circle's Stellar forwarder reads: 24 reserved zero
 * bytes, u32 version 0, u32 length, strkey. Only a valid G account: a C address (above all the
 * landing contract itself, see `landingContracts`) is refused, never built.
 */
export function buildForwarderHook(recipient, { landingContracts = [] } = {}) {
  if (typeof recipient === 'string' && recipient[0] === 'C') throw contractRecipientError(recipient, landingContracts);
  if (!recipient || recipient[0] !== 'G' || recipient.length !== 56 || !decodeG(recipient)) {
    throw new MessageError('BadMessage', 'recipient must be a G strkey');
  }
  const out = new Uint8Array(32 + 56);
  new DataView(out.buffer).setUint32(28, 56);
  out.set(new TextEncoder().encode(recipient), 32);
  return out;
}

export const ZERO32_HEX = '00'.repeat(32);

/**
 * Refuse messages that are not routed through `forwarderHex` (the forwarder's 32-byte contract
 * id, hex). mintRecipient must be the forwarder. destinationCaller must be the forwarder or zero:
 * with zero, anyone may call Circle's MessageTransmitter directly, which mints to the forwarder
 * and forwards nothing, stranding the USDC there (only Circle's rescuer can move it). Refusing
 * such a message would only leave it exposed for longer, so it is accepted and flagged:
 * returns the parsed message with `exposed: true` ("anyone can submit this message; land it now").
 */
export function assertForwarderRoute(parsed, forwarderHex) {
  const f = String(forwarderHex).toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(f) || f === ZERO32_HEX) throw new TypeError('forwarderHex must be the forwarder contract id: 32 bytes of hex, not zero');
  if (parsed.mintRecipient !== f) throw new MessageError('NotForwarded', 'mintRecipient is not the forwarder');
  if (parsed.destinationCaller !== f && parsed.destinationCaller !== ZERO32_HEX) {
    throw new MessageError('NotForwarded', 'destinationCaller is neither the forwarder nor open (zero)');
  }
  return { ...parsed, exposed: parsed.destinationCaller === ZERO32_HEX };
}

/** Said whenever a message is exposed (destinationCaller zero). */
export const EXPOSED_WARNING = 'anyone can submit this message; land it now';

/**
 * Circle refuses a Fast-transfer message once `expirationBlock != 0 && expirationBlock <= ledger`
 * (token-messenger-minter-v2 receive.rs, MessageExpired #7117); Standard messages carry 0 and
 * never expire. True when the message is expired at `ledger + margin`, i.e. when a landing
 * signed now could still be applied after it expires.
 */
export function expiresBy(parsed, ledger, margin = 0) {
  const exp = BigInt(parsed.expirationBlock ?? 0n);
  return exp !== 0n && exp <= BigInt(ledger) + BigInt(margin);
}
