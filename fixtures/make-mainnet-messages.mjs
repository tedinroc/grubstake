// Writes fixtures/mainnet-messages.tsv: every CCTP message received on Stellar MAINNET in the
// RPC window cached in docs/market/arrivals-raw.json (MessageTransmitter `message_received`
// events), each grouped under the address Circle's mainnet forwarder transferred it to (the
// forwarder's own `mint_and_forward` event in the same transaction). The Rust test
// contracts/gangway/src/test/mainnet.rs runs the landing contract's parser over every message.
//
// Usage: node fixtures/make-mainnet-messages.mjs [--check]  (--check: exit 1 if the file is stale)
//
// The event carries the message body, nonce, source domain, sender and finality executed, so
// each message is rebuilt as: header (version 1, source domain, destination 27, nonce, sender,
// then the recipient, destination caller and minimum finality, which the event does not carry,
// as zeros, then finality executed) + the body exactly as emitted. The parser reads only the
// nonce and the hook, both taken verbatim from the event.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const OUT = `${root}fixtures/mainnet-messages.tsv`;
const raw = JSON.parse(readFileSync(`${root}docs/market/arrivals-raw.json`, 'utf8'));
const { addrs } = raw;
const rpc = raw.stages.rpc;
const rows = rpc.packedEvents.filter((e) => Array.isArray(e));

// Row layouts (scripts/probe/mainnet-arrivals.mjs pack()):
//   F = mint_and_forward [kind, id, ledger, at, tx, amount7, recipient#, token#]
//   R = message_received [kind, id, ledger, at, tx, caller#, nonce, finExec, srcDomain, sender, body]
const forwardedTo = new Map();
for (const e of rows.filter((e) => e[0] === 'F')) {
  if (forwardedTo.has(e[4])) throw new Error(`two forwarder transfers in ${e[4]}`);
  forwardedTo.set(e[4], addrs[e[6]]);
}
const received = rows.filter((e) => e[0] === 'R');
const txs = new Set(received.map((e) => e[4]));
if (txs.size !== received.length) throw new Error('more than one message in a transaction');

const u32 = (n) => n.toString(16).padStart(8, '0');
const header = (e) => {
  const sender = e[9];
  if (!/^[0-9a-f]{64}$/.test(e[6]) || !/^[0-9a-f]{64}$/.test(sender)) throw new Error(`bad event ${e[1]}`);
  return u32(1) + u32(e[8]) + u32(27) + e[6] + sender + '00'.repeat(32) + '00'.repeat(32) + u32(0) + u32(e[7]);
};

// The body is split at the BurnMessageV2 fields; the hook is everything after byte 228.
const FIELDS = [4, 32, 32, 32, 32, 32, 32, 32];
const split = (body) => {
  const parts = [];
  let at = 0;
  for (const n of FIELDS) parts.push(body.slice(at * 2, (at + n) * 2)), (at += n);
  parts.push(body.slice(at * 2));
  return parts;
};
for (const e of received) if (e[10].length < 228 * 2 || e[10].length % 2) throw new Error(`short body ${e[1]}`);

// Byte strings (32-byte words, hooks, senders) that occur in more than one message go into a
// dictionary and are written as @n; the rest as hex, with a leading zero run written as z<n>.
const uses = new Map();
for (const e of received) for (const p of [e[9], ...split(e[10])]) if (p.length >= 16) uses.set(p, (uses.get(p) ?? 0) + 1);
const dict = new Map();
const piece = (p) => {
  if (p.length >= 16 && uses.get(p) > 1) {
    if (!dict.has(p)) dict.set(p, dict.size);
    return `@${dict.get(p)}`;
  }
  const zeros = p.match(/^(00)*/)[0].length / 2;
  if (zeros < 4) return p;
  return zeros * 2 === p.length ? `z${zeros}` : `z${zeros}.${p.slice(zeros * 2)}`;
};
const decode = (s) =>
  s
    .split('.')
    .map((q) => (q.startsWith('@') ? [...dict.keys()][Number(q.slice(1))] : q.startsWith('z') ? '00'.repeat(Number(q.slice(1))) : q))
    .join('');

// Grouped by forward target in order of first appearance; chain order inside each group.
received.sort((a, b) => a[2] - b[2] || (a[1] < b[1] ? -1 : 1));
const groups = new Map();
for (const e of received) {
  const target = forwardedTo.get(e[4]) ?? '-';
  if (!groups.has(target)) groups.set(target, []);
  groups.get(target).push(e);
}
const lines = [];
const digest = createHash('sha256');
let count = 0;
for (const [target, evs] of groups) {
  lines.push(`> ${target}`);
  for (const e of evs) {
    const body = split(e[10]).map(piece).join('.');
    const sender = piece(e[9]);
    const message = header(e) + e[10];
    // Round trip: what the Rust test will rebuild must be these exact bytes.
    if (header({ ...e, 9: decode(sender) }) + decode(body) !== message) throw new Error(`round trip ${e[1]}`);
    digest.update(Buffer.from(message, 'hex'));
    lines.push([e[2], e[6], e[8], sender, e[7], body].join('\t'));
    count++;
  }
}
const sha = digest.digest('hex');
const text = [
  '# Every CCTP message received on Stellar mainnet in the RPC window cached in',
  `# docs/market/arrivals-raw.json (ledgers ${rpc.startLedger}-${rpc.endLedger}, MessageTransmitter`,
  '# `message_received` events), written by fixtures/make-mainnet-messages.mjs.',
  '#',
  '# "> <address>" starts a group: the address Circle\'s mainnet forwarder transferred each message',
  '# below it to (its `mint_and_forward` event in the same transaction); "> -" means the',
  '# forwarder was not called (the message was minted to another contract).',
  '# "@<n> <hex>" is a dictionary entry: byte strings used by more than one message.',
  '# Message rows: ledger, nonce, source domain, sender, finality executed, body.',
  '# A sender or body is pieces joined by ".": hex, z<n> (n zero bytes) or @<n>.',
  '# Message = version 1 | source domain | destination 27 | nonce | sender | 32 zero bytes',
  '# (recipient) | 32 zero bytes (destination caller) | 0 (minimum finality) | finality executed',
  '# | body. The event does not carry the zeroed fields; the parser reads only the nonce and the hook.',
  `# messages ${count} sha256 ${sha}`,
  ...[...dict.keys()].map((p, i) => `@${i}\t${p}`),
  ...lines,
  '',
].join('\n');

if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = readFileSync(OUT, 'utf8');
  } catch {}
  if (current !== text) {
    console.error('fixtures/mainnet-messages.tsv is stale; run: node fixtures/make-mainnet-messages.mjs');
    process.exit(1);
  }
  console.log(`fixtures/mainnet-messages.tsv is up to date: ${count} messages, ${groups.size} targets`);
} else {
  writeFileSync(OUT, text);
  console.log(`wrote fixtures/mainnet-messages.tsv: ${count} messages, ${groups.size} targets, ${dict.size} dictionary entries, ${text.length} bytes`);
}
