// burn.mjs: the calldata that starts a deposit, against `cast`'s output for the same burns, and the testnet pin it goes with.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { StrKey } from '@stellar/stellar-sdk';
import { renderPinned } from '../../../scripts/pin-deployment.mjs';
import { BASE_SEPOLIA_USDC, BURN_SIGNATURE, FAST_FINALITY, STANDARD_FINALITY, STELLAR_DOMAIN, burnCalldata } from '../src/burn.mjs';
import { MessageError, hex } from '../src/message.mjs';
import { hookHexFor } from '../src/page.mjs';
import { PINNED } from '../src/testnet.mjs';

const file = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const CAST = JSON.parse(file('apps/relayer/test/fixtures/practice-cast.json'));
const G = CAST.calldata[0].recipient;
const { forwarderHex, contract } = PINNED.instances.circle;
const burn = (more) => burnCalldata({ recipient: G, forwarderHex, token: BASE_SEPOLIA_USDC, amount6: 25_000_000n, maxFee6: 25_000n, landingContracts: [contract], ...more });

test('burnCalldata gives what cast gives for the same burns', () => {
  assert.ok(CAST.calldata.length >= 2);
  for (const c of CAST.calldata) {
    assert.equal(burnCalldata({ recipient: c.recipient, forwarderHex: c.forwarderHex, token: BASE_SEPOLIA_USDC, amount6: BigInt(c.amount6), maxFee6: BigInt(c.maxFee6), finality: c.finality }), c.data);
  }
});

test('burnCalldata: the selector, Fast unless said otherwise, and the hook a sender checks on the page', () => {
  const data = burn();
  assert.equal(data.slice(2, 10), hex(keccak_256(new TextEncoder().encode(BURN_SIGNATURE)).subarray(0, 4)));
  const word = (i, d = data) => BigInt(`0x${d.slice(10 + 64 * i, 74 + 64 * i)}`);
  assert.deepEqual([word(0), word(1), word(5), word(6)], [25_000_000n, BigInt(STELLAR_DOMAIN), 25_000n, BigInt(FAST_FINALITY)]);
  assert.deepEqual([word(2), word(4)], [BigInt(`0x${forwarderHex}`), BigInt(`0x${forwarderHex}`)]); // minted to the forwarder, delivered by nobody else
  assert.equal(word(6, burn({ finality: STANDARD_FINALITY, maxFee6: 0n })), 2_000n);
  assert.ok(data.includes(hookHexFor(G, PINNED)));
  assert.equal(burn({ forwarderHex: `0x${forwarderHex.toUpperCase()}`, token: BASE_SEPOLIA_USDC.toLowerCase() }), data);
});

test('burnCalldata refuses a burn that could not arrive, before anything is spent', () => {
  // a contract can never pay a deposit out; the landing contract is named
  assert.throws(() => burn({ recipient: contract }), (e) => e instanceof MessageError && e.code === 'ContractRecipient' && /is the landing contract/.test(e.message));
  assert.throws(() => burn({ recipient: StrKey.encodeContract(Buffer.alloc(32, 3)) }), (e) => e.code === 'ContractRecipient');
  for (const recipient of [`${G.slice(0, 55)}${G[55] === 'A' ? 'B' : 'A'}`, `M${G.slice(1)}`, '', undefined]) assert.throws(() => burn({ recipient }), MessageError);
  for (const bad of ['', undefined, '00'.repeat(32), forwarderHex.slice(2)]) assert.throws(() => burn({ forwarderHex: bad }), /forwarderHex must be/);
  for (const token of ['', undefined, `0x${'00'.repeat(20)}`, BASE_SEPOLIA_USDC.slice(0, -1)]) assert.throws(() => burn({ token }), /token must be/);
  // TokenMessengerV2 takes a fee cap below the amount only
  for (const more of [{ amount6: 0n, maxFee6: 0n }, { maxFee6: 25_000_000n }]) assert.throws(() => burn(more), /maxFee6 must be less than amount6/);
  for (const more of [{ amount6: undefined }, { amount6: -1n }, { amount6: 1.5 }, { amount6: '25000000' }, { amount6: 1n << 256n }, { maxFee6: undefined }, { finality: 1n << 32n }]) {
    assert.throws(() => burn(more), RangeError, JSON.stringify(more, (_, v) => (typeof v === 'bigint' ? String(v) : v)));
  }
});

test('testnet.mjs is the pin the page ships, from deployments/testnet.json', () => {
  const want = renderPinned(JSON.parse(file('deployments/testnet.json')));
  assert.equal(file('packages/sdk/src/testnet.mjs'), want, 'stale: run node scripts/pin-deployment.mjs');
  assert.equal(file('apps/web/deployment.mjs'), want);
});
