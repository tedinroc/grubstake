// Writes fixtures/differential.tsv: seeded, deterministic mutations of the real
// testnet message and of every message in fixtures/messages.tsv, each with the
// outcome the JS parser (parseMessage) gives. contracts/gangway/src/test/differential.rs
// asserts that the Rust parser gives the identical outcome on every row.
//
// Mutations: bit flips anywhere (and focused on the hook), truncations, extensions,
// byte insertions/deletions, hook version and hook length edits (including u32
// overflow), strkey character edits (including the checksum characters and the
// version bits), valid and broken G / muxed M / contract C / other-kind strkeys,
// lowercase, non-ASCII and non-UTF-8 bytes, zero-length messages, nonce and header
// noise, and stacks of two or three of these.
//
// Columns: id <TAB> mutation <TAB> outcome <TAB> message hex
//   outcome = "ok <nonce hex> <recipient strkey>"
//           | "err <code> <Name>", code = the contract's Error number (101-104),
//             or Value.InvalidInput for the host's strkey refusal (JS: InvalidStrkey).
//
// Usage: node packages/sdk/scripts/make-differential.mjs [--check]
//   --check regenerates in memory and exits 1 if fixtures/differential.tsv differs.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseMessage, MessageError, hex, STRKEY_OFF, HOOK_VERSION_OFF, HOOK_LEN_OFF, NONCE_OFF, HOOK_OFF } from '../src/message.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const OUT = `${root}fixtures/differential.tsv`;
const SEED = 0x5eed_c7c7;
const RANDOM_CASES = 1700;
const MAX_BYTES = 3_000_000;

// JS MessageError code -> what the Rust side reports for the same refusal.
const CODES = {
  BadMessage: '101',
  BadHookVersion: '102',
  NotNeeded: '103',
  MuxedNotSupported: '104',
  InvalidStrkey: 'Value.InvalidInput', // the host refuses the strkey in Address::from_string_bytes
};

// ---- seeded PRNG (xorshift32), independent of Math.random ----
let state = SEED >>> 0;
const next = () => {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  state >>>= 0;
  return state;
};
const int = (n) => next() % n; // [0, n)
const range = (lo, hi) => lo + int(hi - lo + 1); // [lo, hi]
const pick = (arr) => arr[int(arr.length)];
const chance = (p) => next() / 2 ** 32 < p;
const randBytes = (n) => Uint8Array.from({ length: n }, () => int(256));

// ---- strkey encoding, written here independently of src/strkey.mjs ----
const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const VERSION = { G: 6 << 3, M: 12 << 3, C: 2 << 3, T: 19 << 3, X: 23 << 3, P: 15 << 3, L: 11 << 3, B: 1 << 3, W: 22 << 3 };

function crc16(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

function base32(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = ((value << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += ALPHA[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHA[(value << (5 - bits)) & 31];
  return out;
}

/** Any strkey: version byte, payload, CRC16-XModem little-endian, base32 without padding. */
function strkey(version, payload) {
  const body = Uint8Array.from([version, ...payload]);
  const crc = crc16(body);
  return base32(Uint8Array.from([...body, crc & 0xff, crc >> 8]));
}

const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const setU32 = (b, off, v) => {
  const out = b.slice();
  if (out.length >= off + 4) new DataView(out.buffer).setUint32(off, v >>> 0);
  return out;
};
const getU32 = (b, off) => (b.length >= off + 4 ? new DataView(b.buffer, b.byteOffset).getUint32(off) : 0);

/** The hook's strkey bounds in `b`, clamped to the message (empty when there is no hook). */
function strkeyRange(b) {
  if (b.length <= STRKEY_OFF) return [STRKEY_OFF, STRKEY_OFF];
  const len = getU32(b, HOOK_LEN_OFF);
  return [STRKEY_OFF, Math.min(b.length, STRKEY_OFF + Math.max(1, Math.min(len, 128)))];
}

/** Replace the hook's strkey with `key` (bytes), setting the length field to `lenField` (default: key length). */
function withRecipient(b, key, lenField) {
  const head = new Uint8Array(STRKEY_OFF);
  head.set(b.subarray(0, Math.min(b.length, STRKEY_OFF)));
  const out = concat(head, key, chance(0.25) ? randBytes(range(1, 40)) : new Uint8Array(0));
  new DataView(out.buffer).setUint32(HOOK_LEN_OFF, lenField ?? key.length);
  return out;
}

const randomG = () => strkey(VERSION.G, randBytes(32));
const randomM = () => strkey(VERSION.M, concat(randBytes(32), randBytes(8)));
const randomC = () => strkey(VERSION.C, randBytes(32));
const breakChecksum = (s) => {
  const i = s.length - 1 - int(3);
  const c = ALPHA[(ALPHA.indexOf(s[i]) + range(1, 31)) % 32];
  return s.slice(0, i) + c + s.slice(i + 1);
};
const NON_ALPHABET = ['0', '1', '8', '9', '=', ' ', '-', '+', '/', '_', '\0', '\x7f', '\n', 'a', 'g', 'z', 'm', 'c'];

// ---- mutation operators: (bytes) -> [label, bytes] ----
const OPS = {
  flip_any(b) {
    if (b.length === 0) return ['flip_any(empty)', b];
    const out = b.slice();
    const n = range(1, 3);
    const at = [];
    for (let i = 0; i < n; i++) {
      const p = int(out.length);
      const bit = int(8);
      out[p] ^= 1 << bit;
      at.push(`${p}.${bit}`);
    }
    return [`flip_any(${at.join('+')})`, out];
  },
  flip_hook(b) {
    if (b.length <= HOOK_OFF) return OPS.flip_any(b);
    const out = b.slice();
    const p = range(HOOK_OFF, Math.min(out.length - 1, STRKEY_OFF + 70));
    const bit = int(8);
    out[p] ^= 1 << bit;
    return [`flip_hook(${p}.${bit})`, out];
  },
  flip_strkey(b) {
    const [s, e] = strkeyRange(b);
    if (e <= s) return OPS.flip_any(b);
    const out = b.slice();
    const p = range(s, e - 1);
    const bit = int(8);
    out[p] ^= 1 << bit;
    return [`flip_strkey(${p - s}.${bit})`, out];
  },
  truncate(b) {
    if (b.length === 0) return ['truncate(0)', b];
    const n = chance(0.6) ? range(Math.min(b.length - 1, 380), b.length - 1) : int(b.length);
    return [`truncate(${n})`, b.slice(0, n)];
  },
  extend(b) {
    const kind = int(4);
    const tail = [randBytes(range(1, 64)), new Uint8Array(range(1, 64)), ascii(randomG()), ascii('G'.repeat(range(1, 8)))][kind];
    return [`extend(${['random', 'zeros', 'g_strkey', 'G_chars'][kind]},${tail.length})`, concat(b, tail)];
  },
  insert_byte(b) {
    const p = int(b.length + 1);
    const v = int(256);
    return [`insert_byte(${p},${v})`, concat(b.subarray(0, p), Uint8Array.of(v), b.subarray(p))];
  },
  delete_byte(b) {
    if (b.length === 0) return ['delete_byte(empty)', b];
    const p = chance(0.5) && b.length > HOOK_OFF ? range(HOOK_OFF, b.length - 1) : int(b.length);
    return [`delete_byte(${p})`, concat(b.subarray(0, p), b.subarray(p + 1))];
  },
  hook_version(b) {
    const v = pick([0, 1, 2, 0xff, 0x100, 0x10000, 0x1000000, 0x80000000, 0xffffffff, next(), range(0, 9)]);
    return [`hook_version(${v})`, setU32(b, HOOK_VERSION_OFF, v)];
  },
  hook_len(b) {
    const v = pick([
      0, 1, 2, 55, 56, 57, 68, 69, 70, 112,
      Math.max(0, b.length - STRKEY_OFF), b.length - STRKEY_OFF + 1, Math.max(0, b.length - STRKEY_OFF - 1),
      0x7fffffff, 0xffffffff, 0xffffffc8, 2 ** 32 - STRKEY_OFF, 2 ** 32 - STRKEY_OFF - 1, 2 ** 32 - STRKEY_OFF + 56,
      0x01000038, 0x00010038, next(), range(0, 100),
    ]) >>> 0;
    return [`hook_len(${v})`, setU32(b, HOOK_LEN_OFF, v)];
  },
  strkey_char(b) {
    const [s, e] = strkeyRange(b);
    if (e <= s) return OPS.hook_len(b);
    const out = b.slice();
    const p = range(s, e - 1);
    const c = ALPHA.charCodeAt(int(32));
    out[p] = c;
    return [`strkey_char(${p - s},${String.fromCharCode(c)})`, out];
  },
  strkey_checksum_char(b) {
    const [s, e] = strkeyRange(b);
    if (e - s < 4) return OPS.strkey_char(b);
    const out = b.slice();
    const p = range(e - 4, e - 1);
    const c = ALPHA.charCodeAt(int(32));
    out[p] = c;
    return [`strkey_checksum_char(${p - s},${String.fromCharCode(c)})`, out];
  },
  strkey_bad_char(b) {
    const [s, e] = strkeyRange(b);
    if (e <= s) return OPS.hook_len(b);
    const out = b.slice();
    const p = range(s, e - 1);
    const c = pick(NON_ALPHABET);
    out[p] = c.charCodeAt(0);
    return [`strkey_bad_char(${p - s},0x${c.charCodeAt(0).toString(16)})`, out];
  },
  strkey_non_ascii(b) {
    const [s, e] = strkeyRange(b);
    if (e <= s) return OPS.hook_len(b);
    const seq = pick([
      [range(0x80, 0xff)], // lone high byte (not UTF-8)
      [0xc3, 0x89], // "É", valid 2-byte UTF-8
      [0xe2, 0x82, 0xac], // "€", valid 3-byte UTF-8
      [0xef, 0xbb, 0xbf], // UTF-8 BOM
      [0xff, 0xfe], // UTF-16 BOM, invalid UTF-8
      [0xf0, 0x9f, 0x98, 0x80], // 4-byte UTF-8
      [0xc0, 0x80], // overlong NUL
      [0xed, 0xa0, 0x80], // UTF-16 surrogate encoded in UTF-8 (invalid)
    ]);
    const out = b.slice();
    const p = range(s, Math.max(s, e - seq.length));
    seq.forEach((v, i) => {
      if (p + i < out.length) out[p + i] = v;
    });
    return [`strkey_non_ascii(${p - s},${seq.map((v) => v.toString(16)).join('')})`, out];
  },
  lowercase(b) {
    const [s, e] = strkeyRange(b);
    if (e <= s) return OPS.hook_len(b);
    const out = b.slice();
    const mode = pick(['all', 'first', 'one', 'rest']);
    const lower = (i) => {
      if (out[i] >= 0x41 && out[i] <= 0x5a) out[i] += 0x20;
    };
    if (mode === 'all') for (let i = s; i < e; i++) lower(i);
    if (mode === 'first') lower(s);
    if (mode === 'rest') for (let i = s + 1; i < e; i++) lower(i);
    if (mode === 'one') lower(range(s, e - 1));
    return [`lowercase(${mode})`, out];
  },
  recipient_g(b) {
    const kind = pick(['valid', 'valid', 'bad_checksum', 'len55', 'len57', 'len_field_55', 'version_bits']);
    let key = randomG();
    let lenField;
    if (kind === 'bad_checksum') key = breakChecksum(key);
    if (kind === 'len55') key = key.slice(0, 55);
    if (kind === 'len57') key = key + pick(ALPHA);
    if (kind === 'len_field_55') lenField = 55;
    if (kind === 'version_bits') key = strkey(VERSION.G + range(1, 7), randBytes(32)); // still starts with G, checksum valid
    return [`recipient_g(${kind})`, withRecipient(b, ascii(key), lenField)];
  },
  recipient_m(b) {
    const kind = pick(['valid', 'bad_checksum', 'len56', 'len_field_56', 'lowercase_m']);
    let key = randomM();
    let lenField;
    if (kind === 'bad_checksum') key = breakChecksum(key);
    if (kind === 'len56') key = key.slice(0, 56);
    if (kind === 'len_field_56') lenField = 56;
    if (kind === 'lowercase_m') key = 'm' + key.slice(1);
    return [`recipient_m(${kind})`, withRecipient(b, ascii(key), lenField)];
  },
  recipient_c(b) {
    const kind = pick(['valid', 'bad_checksum', 'len57', 'len_field_1', 'muxed_contract_W']);
    let key = randomC();
    let lenField;
    if (kind === 'bad_checksum') key = breakChecksum(key);
    if (kind === 'len57') key = key + 'A';
    if (kind === 'len_field_1') lenField = 1;
    if (kind === 'muxed_contract_W') key = strkey(VERSION.W, concat(randBytes(32), randBytes(8)));
    return [`recipient_c(${kind})`, withRecipient(b, ascii(key), lenField)];
  },
  recipient_other_kind(b) {
    const kind = pick(['T', 'X', 'P', 'L', 'B']);
    const payload = kind === 'P' ? concat(randBytes(32), Uint8Array.of(0, 0, 0, 4), randBytes(4)) : kind === 'L' ? randBytes(32) : kind === 'B' ? concat(Uint8Array.of(0), randBytes(32)) : randBytes(32);
    const key = strkey(VERSION[kind], payload);
    return [`recipient_other_kind(${kind},${key.length})`, withRecipient(b, ascii(key))];
  },
  zero_length(b) {
    return pick([
      ['zero_length(message)', new Uint8Array(0)],
      ['zero_length(hook_len)', setU32(b.length >= STRKEY_OFF ? b : withRecipient(b, ascii(randomG())), HOOK_LEN_OFF, 0)],
    ]);
  },
  nonce(b) {
    if (b.length < NONCE_OFF + 32) return OPS.truncate(b);
    const out = b.slice();
    out.set(randBytes(32), NONCE_OFF);
    return ['nonce(random)', out];
  },
  header_noise(b) {
    const out = b.slice();
    const n = range(1, 16);
    for (let i = 0; i < n && out.length > 0; i++) {
      const p = int(Math.min(out.length, HOOK_OFF + 24));
      out[p] = int(256);
    }
    return [`header_noise(${n})`, out];
  },
};
const OP_NAMES = Object.keys(OPS);

// ---- outcome as the JS parser reports it ----
function outcome(bytes) {
  try {
    const p = parseMessage(bytes);
    return `ok ${p.nonce} ${p.recipient}`;
  } catch (e) {
    if (!(e instanceof MessageError) || !(e.code in CODES)) throw new Error(`parseMessage threw something unexpected: ${e}`);
    return `err ${CODES[e.code]} ${e.code}`;
  }
}

// ---- base messages ----
const real = Uint8Array.from(Buffer.from(readFileSync(`${root}fixtures/real-testnet-message.hex`, 'utf8').trim(), 'hex'));
const bases = [['real', real]];
for (const line of readFileSync(`${root}fixtures/messages.tsv`, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const [name, msgHex] = line.split('\t');
  if (name === 'real_testnet_eth_sepolia_to_stellar') continue; // same bytes as `real`
  bases.push([name, Uint8Array.from(Buffer.from(msgHex, 'hex'))]);
}

const rows = [];
const add = (label, bytes) => rows.push([label, outcome(bytes), hex(bytes)]);

// Systematic cases first: every base unchanged, then boundaries on the real message.
for (const [name, b] of bases) add(`${name}:identity`, b);
for (const n of [0, 1, 12, 44, 148, 376, 399]) add(`real:truncate(${n})`, real.slice(0, n));
for (let n = 400; n < real.length; n++) add(`real:truncate(${n})`, real.slice(0, n));
for (let v = 0; v <= 70; v++) add(`real:hook_len(${v})`, setU32(real, HOOK_LEN_OFF, v));
for (const v of [1, 2, 0x100, 0x10000, 0x1000000, 0x80000000, 0xffffffff]) add(`real:hook_version(${v})`, setU32(real, HOOK_VERSION_OFF, v));
for (let i = 0; i < 56; i++) {
  const out = real.slice();
  out[STRKEY_OFF + i] = ALPHA.charCodeAt((ALPHA.indexOf(String.fromCharCode(out[STRKEY_OFF + i])) + 1) % 32);
  add(`real:strkey_char(${i},next)`, out);
}
for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789') {
  const out = real.slice();
  out[STRKEY_OFF] = c.charCodeAt(0);
  add(`real:first_char(${c})`, out);
}

// Seeded random cases: pick a base (the real message half the time), apply 1-3 operators.
for (let i = 0; i < RANDOM_CASES; i++) {
  const [name, base] = chance(0.5) ? bases[0] : pick(bases);
  const steps = chance(0.8) ? 1 : range(2, 3);
  let b = base;
  const labels = [];
  for (let s = 0; s < steps; s++) {
    const [label, out] = OPS[pick(OP_NAMES)](b);
    labels.push(label);
    b = out;
  }
  add(`${name}:${labels.join('>')}`, b);
}

const header = [
  '# Rust-vs-JS parser differential. Generated by packages/sdk/scripts/make-differential.mjs (seeded; do not edit).',
  '# Outcomes are what the JS parser (packages/sdk/src/message.mjs) gives; contracts/gangway/src/test/differential.rs',
  '# asserts the Rust parser gives the same. Columns: id, mutation, outcome, message hex.',
  '# outcome: "ok <nonce> <recipient>" | "err <code> <Name>"; code 101-104 = contract Error, Value.InvalidInput = host strkey refusal.',
];
const body = rows.map(([label, out, h], i) => [`d${String(i + 1).padStart(4, '0')}`, label, out, h].join('\t'));
const text = [...header, ...body].join('\n') + '\n';
if (Buffer.byteLength(text) >= MAX_BYTES) throw new Error(`differential.tsv would be ${Buffer.byteLength(text)} bytes (limit ${MAX_BYTES})`);

const tally = {};
for (const [, out] of rows) {
  const k = out.startsWith('ok') ? 'ok' : out.split(' ')[2];
  tally[k] = (tally[k] ?? 0) + 1;
}
const summary = `${rows.length} cases, ${Buffer.byteLength(text)} bytes; ${Object.entries(tally).map(([k, v]) => `${k} ${v}`).join(', ')}`;

if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = readFileSync(OUT, 'utf8');
  } catch {}
  if (current !== text) {
    const a = current.split('\n');
    const b = text.split('\n');
    const at = b.findIndex((l, i) => l !== a[i]);
    console.error(`fixtures/differential.tsv is stale (first difference at line ${at + 1}); run: node packages/sdk/scripts/make-differential.mjs`);
    process.exit(1);
  }
  console.log(`fixtures/differential.tsv is up to date: ${summary}`);
} else {
  writeFileSync(OUT, text);
  console.log(`wrote fixtures/differential.tsv: ${summary}`);
}
