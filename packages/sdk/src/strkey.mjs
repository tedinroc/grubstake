// Minimal Stellar strkey (SEP-23) encode/decode for ed25519 public keys ("G...").
// Dependency-free so the parser and its tests run with plain Node.

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const VERSION_G = 6 << 3; // 'G'

function crc16xmodem(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of text) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) return null;
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

/** 32-byte ed25519 public key -> "G..." */
export function encodeG(pubkey) {
  if (pubkey.length !== 32) throw new Error('public key must be 32 bytes');
  const body = new Uint8Array(33);
  body[0] = VERSION_G;
  body.set(pubkey, 1);
  const crc = crc16xmodem(body);
  const full = new Uint8Array(35);
  full.set(body);
  full[33] = crc & 0xff;
  full[34] = crc >> 8;
  return base32Encode(full);
}

/** "G..." -> 32-byte public key, or null when it is not a valid G strkey. */
export function decodeG(text) {
  if (typeof text !== 'string' || text.length !== 56 || text[0] !== 'G') return null;
  const raw = base32Decode(text);
  if (!raw || raw.length !== 35 || raw[0] !== VERSION_G) return null;
  const crc = crc16xmodem(raw.subarray(0, 33));
  if (raw[33] !== (crc & 0xff) || raw[34] !== crc >> 8) return null;
  // reject non-canonical encodings (trailing bits must re-encode identically)
  const pk = raw.slice(1, 33);
  return encodeG(pk) === text ? pk : null;
}
