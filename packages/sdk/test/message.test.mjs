import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MESSAGE_SENDER_OFF, parseMessage, buildMessage, MessageError } from '../src/message.mjs';
import { encodeG, decodeG } from '../src/strkey.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const rows = readFileSync(`${root}fixtures/messages.tsv`, 'utf8')
  .trim()
  .split('\n')
  .map((l) => l.split('\t'));

test('fixture corpus: every message gives the result the contract must give', () => {
  assert.ok(rows.length >= 15);
  for (const [name, msgHex, expect] of rows) {
    const [kind, a, b] = expect.split(' ');
    if (kind === 'ok') {
      const p = parseMessage(msgHex);
      assert.equal(p.nonce, a, name);
      assert.equal(p.recipient, b, name);
    } else {
      assert.throws(() => parseMessage(msgHex), (e) => e instanceof MessageError && e.code === a, name);
    }
  }
});

test('real testnet message: domains and amount', () => {
  const real = rows.find((r) => r[0] === 'real_testnet_eth_sepolia_to_stellar');
  const p = parseMessage(real[1]);
  assert.equal(p.sourceDomain, 0); // Ethereum Sepolia
  assert.equal(p.destinationDomain, 27); // Stellar
  assert.equal(p.amount6, 1_000_000n); // 1 USDC
  assert.equal(p.trailing, '');
});

test('strkey: encode/decode round trip and refusals', () => {
  for (let s = 0; s < 50; s++) {
    const pk = Uint8Array.from({ length: 32 }, (_, i) => (i * 31 + s * 7) & 0xff);
    const g = encodeG(pk);
    assert.equal(g.length, 56);
    assert.equal(g[0], 'G');
    assert.deepEqual(decodeG(g), pk);
  }
  assert.ok(decodeG('GCQ3EFKKMOVPXPXIOSJY6FGSZEFFRDRSMGXEKWLF2Y7FO6X72XW2LXJD'));
  assert.equal(decodeG('GCQ3EFKKMOVPXPXIOSJY6FGSZEFFRDRSMGXEKWLF2Y7FO6X72XW2LXJA'), null);
  assert.equal(decodeG('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M'), null);
  assert.equal(decodeG(''), null);
});

test('build then parse returns what was built', () => {
  const g = encodeG(new Uint8Array(32).fill(42));
  const nonce = 'ab'.repeat(32);
  const p = parseMessage(buildMessage({ nonce, recipient: g, amount6: 987654321n, sourceDomain: 3 }));
  assert.deepEqual([p.nonce, p.recipient, p.amount6, p.sourceDomain], [nonce, g, 987654321n, 3]);
});

test('arbitrary bytes never throw anything but MessageError', () => {
  let x = 0x12345678;
  const rnd = () => ((x = (x * 1103515245 + 12345) >>> 0) >>> 16) & 0xff;
  const g = new TextEncoder().encode(encodeG(new Uint8Array(32).fill(1)));
  for (let i = 0; i < 3000; i++) {
    const len = [0, 1, 300, 407, 408, 409, 464, 500][i % 8];
    const b = Uint8Array.from({ length: len }, rnd);
    if (len >= 464 && i % 3 === 0) {
      b.set([0, 0, 0, 0, 0, 0, 0, 56], 400);
      b.set(g, 408);
    }
    try {
      parseMessage(b);
    } catch (e) {
      assert.ok(e instanceof MessageError, `unexpected ${e}`);
    }
  }
});

test('forwarder hook equals the hook in the real testnet message', async () => {
  const { buildForwarderHook, HOOK_OFF } = await import('../src/message.mjs');
  const real = rows.find((r) => r[0] === 'real_testnet_eth_sepolia_to_stellar')[1];
  const hookHex = real.slice(HOOK_OFF * 2);
  const built = buildForwarderHook('GCQ3EFKKMOVPXPXIOSJY6FGSZEFFRDRSMGXEKWLF2Y7FO6X72XW2LXJD');
  assert.equal(Buffer.from(built).toString('hex'), hookHex);
});

test('real message: Circle routing fields and what arrives', async () => {
  const { assertForwarderRoute } = await import('../src/message.mjs');
  const real = rows.find((r) => r[0] === 'real_testnet_eth_sepolia_to_stellar')[1];
  const p = parseMessage(real);
  const fwd = '3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e'; // CA66Q2WF...T4VSZ
  assert.equal(p.mintRecipient, fwd);
  assert.equal(p.destinationCaller, fwd);
  assert.equal(p.feeExecuted6, 0n);
  assert.equal(p.arrival7, 10_000_000n);
  assert.doesNotThrow(() => assertForwarderRoute(p, fwd));
  assert.equal(assertForwarderRoute(p, fwd).exposed, false); // the forwarder is the destination caller
  assert.throws(() => assertForwarderRoute(p, '11'.repeat(32)), (e) => e.code === 'NotForwarded');
});

test('real message: messageSender is who burned (the EVM address left-padded), read at its own offset', () => {
  const real = rows.find((r) => r[0] === 'real_testnet_eth_sepolia_to_stellar')[1];
  const p = parseMessage(real);
  assert.match(p.messageSender, /^0{24}[0-9a-f]{40}$/);
  assert.equal(p.messageSender, real.slice(MESSAGE_SENDER_OFF * 2, MESSAGE_SENDER_OFF * 2 + 64));
  assert.equal(MESSAGE_SENDER_OFF, 148 + 100); // body: version 4, burnToken 32, mintRecipient 32, amount 32
  // it moves with those 32 bytes and with no others
  const other = Buffer.from(real, 'hex');
  other.fill(0x77, MESSAGE_SENDER_OFF, MESSAGE_SENDER_OFF + 32);
  assert.deepEqual({ ...parseMessage(other), messageSender: null }, { ...p, messageSender: null });
  assert.equal(parseMessage(other).messageSender, '77'.repeat(32));
});

test('fast transfer: arrival is the gross amount minus Circle fee', () => {
  const g = encodeG(new Uint8Array(32).fill(5));
  const b = buildMessage({ nonce: 'cd'.repeat(32), recipient: g, amount6: 3_000_302n });
  b.set([0x01, 0x2c], 148 + 164 + 30); // feeExecuted = 300
  const p = parseMessage(b);
  assert.equal(p.feeExecuted6, 300n);
  assert.equal(p.arrival7, 30_000_020n); // matches the testnet forwarder trace
});

// ---------------------------------------------------------------- routing (F2), contract recipients (VF-1), expiry (F1)

import {
  DESTINATION_CALLER_OFF,
  EXPIRATION_OFF,
  EXPOSED_WARNING,
  MINT_RECIPIENT_OFF,
  ZERO32_HEX,
  assertForwarderRoute,
  buildForwarderHook,
  contractRecipientError,
  expiresBy,
} from '../src/message.mjs';

const FWD = '3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e'; // Circle testnet CctpForwarder
const ME = encodeG(new Uint8Array(32).fill(9));
const LANDING = 'CCV64D4IPVNAYZ7OF23P6UAB4OWDQ4OPRRQX327ZT5G4TPELTLY5TKIG';

/** A message with the routing fields and expirationBlock set (u256 BE). */
function routed({ mint = FWD, caller = FWD, expiration = 0n, recipient = ME } = {}) {
  const b = buildMessage({ nonce: 'ef'.repeat(32), recipient });
  b.set(Buffer.from(mint, 'hex'), MINT_RECIPIENT_OFF);
  b.set(Buffer.from(caller, 'hex'), DESTINATION_CALLER_OFF);
  let e = BigInt(expiration);
  for (let i = EXPIRATION_OFF + 31; i >= EXPIRATION_OFF; i--) {
    b[i] = Number(e & 0xffn);
    e >>= 8n;
  }
  return b;
}

test('forwarder route: destinationCaller may be the forwarder or zero (flagged exposed); mintRecipient must be the forwarder', () => {
  const pinned = assertForwarderRoute(parseMessage(routed()), FWD);
  assert.equal(pinned.exposed, false);
  assert.equal(pinned.recipient, ME); // the parsed fields come back with the flag
  const open = assertForwarderRoute(parseMessage(routed({ caller: ZERO32_HEX })), FWD);
  assert.equal(open.exposed, true);
  assert.equal(EXPOSED_WARNING, 'anyone can submit this message; land it now');
  assert.equal(assertForwarderRoute(parseMessage(routed()), `0x${FWD.toUpperCase()}`).exposed, false); // hex forms
  // any other destination caller is refused
  assert.throws(() => assertForwarderRoute(parseMessage(routed({ caller: '22'.repeat(32) })), FWD), (e) => e.code === 'NotForwarded' && /destinationCaller/.test(e.message));
  // mintRecipient other than the forwarder is refused, open caller or not
  for (const mint of [ZERO32_HEX, '22'.repeat(32)]) {
    for (const caller of [FWD, ZERO32_HEX]) {
      assert.throws(() => assertForwarderRoute(parseMessage(routed({ mint, caller })), FWD), (e) => e.code === 'NotForwarded' && /mintRecipient/.test(e.message));
    }
  }
  // the forwarder id itself must be a real id: never zero (that would accept an all-zero route)
  for (const bad of [ZERO32_HEX, 'abc', 'zz'.repeat(32), undefined]) {
    assert.throws(() => assertForwarderRoute(parseMessage(routed({ mint: ZERO32_HEX, caller: ZERO32_HEX })), bad), TypeError, String(bad));
  }
});

test('contract recipients: no hook is built for a C address, and the landing contract is named as unrecoverable', () => {
  assert.throws(
    () => buildForwarderHook(LANDING, { landingContracts: [LANDING] }),
    (e) => e instanceof MessageError && e.code === 'ContractRecipient' && e.message.startsWith(`ContractRecipient: ${LANDING}`) && /landing contract, not a deposit address/.test(e.message) && /unrecoverable/.test(e.message),
  );
  const other = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
  assert.throws(() => buildForwarderHook(other, { landingContracts: [LANDING] }), (e) => e.code === 'ContractRecipient' && /contract \(C\.\.\.\) address/.test(e.message));
  assert.throws(() => buildForwarderHook(LANDING), (e) => e.code === 'ContractRecipient'); // refused even when no list is given
  // a G with a bad checksum, an M address and garbage are not hooks either
  assert.throws(() => buildForwarderHook(`${ME.slice(0, -1)}${ME.endsWith('A') ? 'B' : 'A'}`), (e) => e.code === 'BadMessage');
  assert.throws(() => buildForwarderHook('M' + ME.slice(1)), (e) => e.code === 'BadMessage');
  assert.throws(() => buildForwarderHook(undefined), (e) => e.code === 'BadMessage');
  assert.equal(buildForwarderHook(ME, { landingContracts: [LANDING] }).length, 88);
  assert.equal(contractRecipientError(LANDING, [LANDING]).code, 'ContractRecipient');
});

test("parseMessage keeps the contract's NotNeeded for a C recipient and says which contract it is", () => {
  const b = buildMessage({ nonce: 'ab'.repeat(32), recipient: LANDING });
  assert.throws(() => parseMessage(b), (e) => e instanceof MessageError && e.code === 'NotNeeded' && e.recipient === LANDING);
});

test('expiresBy: Standard messages (0) never expire; Fast ones at expirationBlock <= ledger + margin', () => {
  const at = (expiration) => parseMessage(routed({ expiration }));
  assert.equal(at(0n).expirationBlock, 0n);
  assert.equal(expiresBy(at(0n), 99_999_999, 1000), false);
  // Circle: expiration_block != 0 && expiration_block <= ledger -> MessageExpired
  assert.equal(expiresBy(at(1000n), 999), false);
  assert.equal(expiresBy(at(1000n), 1000), true);
  assert.equal(expiresBy(at(1000n), 940, 60), true); // a landing signed now may apply at ledger 1000
  assert.equal(expiresBy(at(1000n), 939, 60), false);
  assert.equal(expiresBy({ expirationBlock: 1000n }, 939n, 60n), false); // bigint inputs
});
