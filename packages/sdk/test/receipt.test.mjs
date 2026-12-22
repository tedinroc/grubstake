// All examples here use fixtures. Tests never look up or send to these addresses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { encodeG } from '../src/strkey.mjs';
import { toBytes, parseMessage } from '../src/message.mjs';
import { receiptAmount, decimal7, netReceipt, receiptRoute, readTestnetAccount,
  percentBps, percentText, deductionShare } from '../src/receipt.mjs';
import { inspectBaseReceipt } from '../../../scripts/probe/inspect.mjs';
import { decide } from '../../../examples/wallet-first-receipt/decide.mjs';
import { PINNED } from '../../../apps/web/deployment.mjs';

const key = (i) => encodeG(new Uint8Array(32).fill(i));
const recipient = key(7);
const issuer = PINNED.instances.circle.asset.split(':')[1];
const native = { asset_type: 'native', balance: '1.6000000', selling_liabilities: '0.0000000' };
const line = {
  asset_type: 'credit_alphanum4', asset_issuer: issuer, asset_code: 'USDC', is_authorized: true,
  balance: '2.0000000', limit: '16.7000000', buying_liabilities: '0.0000000',
};
const account = (...lines) => ({
  account_id: recipient, balances: [native, ...lines], subentry_count: lines.length, num_sponsored: 0, num_sponsoring: 0,
});
const input = {
  recipient, issuer, arrival7: 147_000_000n, account: null, providerReady: true, canAuthorize: true,
  minNet7: 144_000_000n, maxFeeBps: 200n, xlmUsd: '0.1111375', networkFeeStroops: 197_879n,
};
const evaluate = (patch = {}) => decide({ ...input, ...patch });

test('receipt amounts are exact even near the int64 boundary', () => {
  for (const n of [0n, 1n, 10n, 14_999_999n, (1n << 63n) - 1n]) assert.equal(receiptAmount(decimal7(n)), n);
  for (const s of [0, 0.1, ' 0.1', '', '7.', '.5', '01', '1e-2', '1.12345678', '+1', '-1', '922337203685.4775808']) {
    assert.throws(() => receiptAmount(s), RangeError);
  }
});

test('a new G and an existing account missing a line need different advances', () => {
  assert.equal(evaluate().xlmAdvance7, 16_000_000n);
  assert.equal(evaluate({ account: account() }).xlmAdvance7, 0n);
  const oneLine = account({ ...line, asset_issuer: key(2) });
  assert.equal(evaluate({ account: oneLine }).xlmAdvance7, 5_000_000n);
  const reserved = { ...oneLine, num_sponsored: 1, num_sponsoring: 2 };
  reserved.balances = [{ ...native, selling_liabilities: '0.1234567' }];
  assert.equal(evaluate({ account: reserved }).xlmAdvance7, 11_234_567n);
  assert.equal(evaluate({ account: { ...reserved, num_sponsoring: 9 } }).reason, 'Advance');
});

test('no Grubstake charge for an authorized line with room for the full arrival', () => {
  const r = evaluate({ account: account(line), canAuthorize: false, maxFee7: 0n, networkFeeStroops: undefined });
  assert.equal(r.route, 'direct');
  assert.equal(r.net.fee7, 0n);
  assert.equal(r.room7, input.arrival7);
  assert.equal(evaluate({ account: account(line), minNet7: input.arrival7 + 1n }).reason, 'BelowMinimum');
  assert.equal(evaluate({ account: account({ ...line, buying_liabilities: '0.0000001' }) }).reason, 'Capacity');
  assert.equal(evaluate({ account: account({ ...line, is_authorized: false }) }).reason, 'Unauthorized');
});

test('ambiguous account state and unsupported recipient conditions fail closed', () => {
  for (const x of [undefined, {}, { ...account(), account_id: key(8) }, { ...account(), balances: [] },
    { ...account(), subentry_count: -1 }, { ...account(), num_sponsored: 9 }, account(line, line),
    account({ ...line, buying_liabilities: undefined }), account({ ...line, asset_type: 'native' }), account(null),
    account({ ...line, asset_issuer: undefined }), account({ ...line, asset_code: undefined }), account({})]) {
    assert.equal(evaluate({ account: x }).reason, 'Unknown');
  }
  for (const [field, value, reason] of [['recipient', issuer, 'Address'], ['recipient', key(0), 'Address'],
    ['recipient', 'M123', 'Address'], ['recipient', PINNED.instances.circle.contract, 'Address'],
    ['issuer', 'USDC', 'Address'], ['arrival7', 1n, 'Amount'], ['arrival7', 0n, 'Amount'],
    ['canAuthorize', undefined, 'Signer'], ['canAuthorize', 'yes', 'Signer'], ['networkFeeStroops', 0n, 'NetworkQuote']]) {
    assert.equal(evaluate({ [field]: value }).reason, reason);
  }
  for (const state of [null, account(), account(line)]) {
    for (const flag of [false, 'false', undefined]) {
      assert.deepEqual(evaluate({ account: state, providerReady: flag }), { route: 'stop', reason: 'Provider' });
    }
  }
  for (const xlmUsd of [0, undefined, '0', '0.11113751', '1e-1', '9'.repeat(500)]) {
    assert.deepEqual(evaluate({ xlmUsd }), { route: 'stop', reason: 'NetworkQuote' });
  }
});

test('the approved budget applies to total deductions, with no rounding at a boundary', () => {
  const a = { arrival7: 147_000_000n, fee7: 2_940_000n, minNet7: 144_060_000n, maxFeeBps: 200n };
  assert.equal(netReceipt(a).ok, true);
  assert.equal(netReceipt({ ...a, minNet7: a.minNet7 + 1n }).reason, 'BelowMinimum');
  assert.equal(netReceipt({ ...a, maxFee7: a.fee7 - 1n }).reason, 'AboveFeeLimit');
  assert.equal(netReceipt({ ...a, minNet7: 0n, arrival7: a.arrival7 - 1n }).reason, 'AboveFeeLimit');
  assert.equal(netReceipt({ ...a, fee7: a.arrival7, minNet7: 0n }).reason, 'NoNetReceipt');
  assert.equal(netReceipt({ ...a, fee7: a.arrival7 + 1n }).reason, 'NoNetReceipt');
  for (const n of [null, '100', 100, -1n, 10_001n]) assert.throws(() => netReceipt({ ...a, maxFeeBps: n }), RangeError);
  for (let i = 1n; i <= 1000n; i++) {
    const arrival7 = i * 1_000_003n;
    const fee7 = (arrival7 * i) / 10_000n;
    assert.ok(netReceipt({ arrival7, fee7, maxFeeBps: i }).ok);
    assert.equal(netReceipt({ arrival7, fee7: fee7 + 1n, maxFeeBps: i }).ok, false);
  }
});

test('the published fee, the policy before it and any other cannot overrule a blocked provider, zero receipt or fee spike', () => {
  // ceil(1.6 x 0.1111375) = 0.1778200, ceil(0.0197879 x 0.1111375) = 0.0021992, and the service fee:
  // flat 0.05; 2% of 14.70 = 0.2940000 (published until 2026-12-22); 0.5% = 0.0735000
  const policies = [undefined, 200n, 50n];
  const prices = (patch) => policies.map((marginBps) => evaluate({ ...patch, marginBps }).price);
  assert.deepEqual(prices().map((p) => p.fee7), [2_300_192n, 4_740_192n, 2_535_192n]);
  assert.deepEqual(prices().map((p) => p.margin7), [500_000n, 2_940_000n, 735_000n]);
  assert.deepEqual(prices().map((p) => p.ok), [true, false, true]);
  for (const p of prices({ networkFeeStroops: 494_620_049n })) assert.equal(p.ok, false);
  assert.deepEqual(receiptRoute({ ...input, providerReady: false }), { route: 'stop', reason: 'Provider' });
});

test('a confirmed Horizon 404 differs from errors, timeouts and malformed account responses', async () => {
  const lookup = (status, body) => readTestnetAccount(recipient, { fetchImpl: async (url, init) => {
    assert.equal(url, 'https://horizon-testnet.stellar.org/accounts/' + recipient);
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    return Response.json(body, { status });
  } });
  assert.equal(await lookup(404, { status: 404, type: 'https://stellar.org/horizon-errors/not_found' }), null);
  assert.deepEqual(await lookup(200, account()), account());
  for (const [status, body] of [[404, {}], [200, null], [200, {}], [200, { ...account(), account_id: issuer }], [429, {}], [503, {}]]) {
    await assert.rejects(lookup(status, body));
  }
  await assert.rejects(readTestnetAccount(recipient, { fetchImpl: async () => { throw new Error('timeout'); } }), /timeout/);
  await assert.rejects(readTestnetAccount('M'), /G address/);
});

test('archival Base adapter checks both networks, the token, forwarder, nonce, hook and expiry', () => {
  const read = (s) => readFileSync(new URL('../../../docs/evidence/circle-testnet-fast/' + s, import.meta.url), 'utf8').trim();
  const record = JSON.parse(read('evidence.json'));
  const message = toBytes(read('message.hex'));
  const request = { message, recipient: record.recipient, expectedNonce: record.message.cctp_nonce, ledger: record.landing.ledger };
  const r = inspectBaseReceipt(request);
  assert.equal(r.arrival7, 19_997_400n);
  assert.equal(r.circleFee6, 260n);
  assert.throws(() => inspectBaseReceipt({ ...request, ledger: Number(r.expirationBlock) }), /Expired/);
  assert.throws(() => inspectBaseReceipt({ ...request, ledger: null }), /ledger/);
  assert.throws(() => inspectBaseReceipt({ ...request, recipient: key(2) }), /recipient/);
  for (const offset of [0, 4, 8, 12, 44, 76, 108, 148, 152, 184, 312, 376, 400, 404, 408]) {
    const altered = message.slice();
    altered[offset] ^= 1;
    assert.throws(() => inspectBaseReceipt({ ...request, message: altered }), Error, String(offset));
  }
  const open = message.slice();
  open.fill(0, 108, 140);
  assert.throws(() => inspectBaseReceipt({ ...request, message: open }), /Open caller/);
  const tagged = message.slice();
  tagged.set(new TextEncoder().encode('cctp-forward'), 376);
  assert.throws(() => inspectBaseReceipt({ ...request, message: tagged }), /Forwarding tag/);
  const extra = new Uint8Array(480);
  extra.set(message);
  assert.equal(parseMessage(extra).trailing.length, 32);
  assert.throws(() => inspectBaseReceipt({ ...request, message: extra }), /464/);
});

test('the quickstart runs from any directory without secrets, npm dependencies or a network', () => {
  const path = fileURLToPath(new URL('../../../examples/wallet-first-receipt/index.mjs', import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [
    '--import', 'data:text/javascript,globalThis.fetch%3Dundefined', path, ...args,
  ], { cwd: tmpdir(), encoding: 'utf8', env: {} });
  const out = run();
  assert.match(out, /REVIEW account · XLM bought 1\.6000000\n\s+fits limits · fee signed 0\.2300192 · USDC kept 14\.4699808 · cost 0\.0521992\n/);
  assert.match(out, /REVIEW trustline · XLM bought 0\.0000000\n\s+fits limits · fee signed 0\.0521992 · USDC kept 14\.6478008 · cost 0\.0521992\n/);
  assert.match(run('--min', '14.48'), /REVIEW account[^\n]*\n\s+STOP BelowMinimum/);
  assert.match(run('--bps', '100'), /REVIEW account[^\n]*\n\s+STOP AboveFeeLimit/);
  assert.match(out, /DIRECT candidate/);
  assert.match(out, /STOP Capacity/);
  assert.match(out, /STOP Provider/);
  assert.equal(out.match(/post-Circle/g).length, 4);
  assert.doesNotMatch(run('--stress'), /fits limits/);
  assert.match(run('--amount', '25', '--min', '24', '--bps', '300'), /REVIEW account[^\n]*\n\s+fits limits/);
});

test('percentage limits round trip without floats, implicit rounding or confusing basis points with percent', () => {
  for (let bps = 0n; bps <= 10_000n; bps++) assert.equal(percentBps(percentText(bps)), bps);
  assert.equal(percentBps('2'), 200n);
  assert.equal(percentBps('0.1'), 10n);
  assert.equal(percentBps('100.00'), 10_000n);
  for (const raw of ['1.000', '+2', '0.', '.2', '00', '1,2', '100.01', '101', '0x10', '1e1',
    '2%', ' 2', '2\n', '-1', '', '∞', 1, 2n, false, null, undefined, {}]) {
    assert.throws(() => percentBps(raw), RangeError);
  }
});

test('smallest covering percentage moves up exactly one basis point for one excess stroop', () => {
  const arrival7 = 147_000_000n;
  assert.equal(deductionShare(2_940_000n, arrival7), '2.00%');
  assert.equal(deductionShare(2_940_001n, arrival7), '2.01%');
  assert.equal(deductionShare(0n, 1n), '0.00%');
  assert.equal(deductionShare(2n, 1n), '200.00%');
  for (const value of [-1n, 0n, 1, null, (1n << 63n)]) assert.throws(() => deductionShare(1n, value));
  for (const amount of [1n, 99n, 12345n, arrival7, (1n << 63n) - 1n]) {
    for (const fee7 of [0n, 1n, amount * 2n / 100n, amount / 3n, amount - 1n]) {
      if (fee7 >= amount) continue;
      const bps = percentBps(deductionShare(fee7, amount).slice(0, -1));
      assert(netReceipt({ arrival7: amount, fee7, maxFeeBps: bps }).ok);
      if (bps) assert(!netReceipt({ arrival7: amount, fee7, maxFeeBps: bps - 1n }).ok);
    }
  }
});
