// Writes fixtures/messages.tsv: one CCTP V2 message per line with the result
// the landing contract must give. Expectations come from how each message was
// BUILT (or, for the real message, from its public testnet transaction), never
// from either parser, so the Rust and JS parser tests are an honest differential.
//
// Usage: node packages/sdk/scripts/make-fixtures.mjs [--check]  (--check: exit 1 if the file is stale)
//
// Columns: name <TAB> message hex <TAB> expectation
//   expectation = "ok <nonce hex> <recipient strkey>" | "err <ErrorName>"
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildMessage, hex } from '../src/message.mjs';
import { encodeG } from '../src/strkey.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const G = encodeG(new Uint8Array(32).fill(7));
const G2 = encodeG(Uint8Array.from({ length: 32 }, (_, i) => i * 3));
const C = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M';
const M = 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAGZFQ';
const n = (byte) => hex(new Uint8Array(32).fill(byte));
const badChecksum = G.slice(0, 55) + (G[55] === 'A' ? 'B' : 'A');

const rows = [];
const add = (name, bytes, expect) => rows.push([name, typeof bytes === 'string' ? bytes : hex(bytes), expect]);

// Public testnet transaction 0x... on Circle's testnet CctpForwarder (Ethereum Sepolia -> Stellar).
const real = readFileSync(`${root}fixtures/real-testnet-message.hex`, 'utf8').trim();
add('real_testnet_eth_sepolia_to_stellar', real,
  'ok 2e1172228f2e3e4d82033bf8a55dd927cc0fa17750900b2ae1df660a8060328c GCQ3EFKKMOVPXPXIOSJY6FGSZEFFRDRSMGXEKWLF2Y7FO6X72XW2LXJD');
add('g_recipient', buildMessage({ nonce: n(1), recipient: G }), `ok ${n(1)} ${G}`);
add('g_recipient_other_key', buildMessage({ nonce: n(2), recipient: G2, amount6: 123456789n }), `ok ${n(2)} ${G2}`);
add('g_recipient_with_trailing_bytes', buildMessage({ nonce: n(3), recipient: G, trailing: new Uint8Array(32).fill(0xab) }), `ok ${n(3)} ${G}`);
add('contract_recipient', buildMessage({ nonce: n(4), recipient: C }), 'err NotNeeded');
add('muxed_recipient', buildMessage({ nonce: n(5), recipient: M }), 'err MuxedNotSupported');
add('hook_version_1', buildMessage({ nonce: n(6), recipient: G, hookVersion: 1 }), 'err BadHookVersion');
add('strkey_55_chars', buildMessage({ nonce: n(7), recipient: G.slice(0, 55) }), 'err BadMessage');
add('length_past_end', buildMessage({ nonce: n(8), recipient: G, lenField: 1000 }), 'err BadMessage');
add('length_zero', buildMessage({ nonce: n(9), recipient: G, lenField: 0 }), 'err BadMessage');
add('length_zero_then_contract_strkey', buildMessage({ nonce: n(13), recipient: C, lenField: 0 }), 'err BadMessage');
add('length_zero_then_muxed_strkey', buildMessage({ nonce: n(14), recipient: M, lenField: 0 }), 'err BadMessage');
add('too_short_for_hook', new Uint8Array(300), 'err BadMessage');
add('header_only', new Uint8Array(408), 'err BadMessage');
add('lowercase_g', buildMessage({ nonce: n(10), recipient: 'g' + G.slice(1) }), 'err BadMessage');
add('g_bad_checksum', buildMessage({ nonce: n(11), recipient: badChecksum }), 'err InvalidStrkey');
add('g_not_base32', buildMessage({ nonce: n(12), recipient: 'G' + '1'.repeat(55) }), 'err InvalidStrkey');

const text = rows.map((r) => r.join('\t')).join('\n') + '\n';
if (process.argv.includes('--check')) {
  // Regenerate in memory and compare (scripts/verify.sh; CI uses git diff instead).
  let current = '';
  try {
    current = readFileSync(`${root}fixtures/messages.tsv`, 'utf8');
  } catch {}
  if (current !== text) {
    console.error('fixtures/messages.tsv is stale; run: node packages/sdk/scripts/make-fixtures.mjs');
    process.exit(1);
  }
  console.log(`fixtures/messages.tsv is up to date: ${rows.length} fixtures`);
} else {
  writeFileSync(`${root}fixtures/messages.tsv`, text);
  console.log(`wrote ${rows.length} fixtures`);
}
