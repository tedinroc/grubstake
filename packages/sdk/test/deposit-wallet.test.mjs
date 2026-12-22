import test from 'node:test';
import assert from 'node:assert/strict';
import { Networks, Keypair, contract } from '@stellar/stellar-sdk';
import { exercise } from '../../../examples/wallet-first-receipt/wallet-demo.mjs';
import { receiveWithWallet } from '../src/deposit-wallet.mjs';
import { decodeG } from '../src/strkey.mjs';
import { circleMessageHex } from '../../../apps/relayer/test/sim.mjs';

async function fixture(t, options) {
  const f = await exercise(options);
  t.after(() => f.sim.clock.stop());
  return { ...f, run: () => receiveWithWallet(f.input),
    prompts: () => f.events.filter((e) => e.step === 'signAuthEntry').length,
    submits: () => f.events.filter((e) => e.step === '/api/land/submit').length };
}
for (const addressV2 of [true, false]) {
  test('SEP-43 receives the complete SDK preimage and approves one exact receipt, V2=' + addressV2, async (t) => {
    const f = await fixture(t, { addressV2 });
    assert.equal(f.input.wallet.secret, undefined);
    assert.equal(f.input.wallet.signTransaction, undefined);
    const result = await f.run();
    assert.ok(result.landed?.hash);
    assert.equal(result.route.setup, 'account');
    assert.deepEqual(f.events.map((e) => e.step), ['/api/config', '/api/land/prepare', 'review', 'signAuthEntry', '/api/land/submit']);
    assert.equal(f.events[3].type, 'envelopeTypeSorobanAuthorization' + (addressV2 ? 'WithAddress' : ''));
    // 1.6 XLM at 0.12 = 0.1920000, the 150,000-stroop floor = 0.0018000, and the flat 0.05
    assert.deepEqual(f.events[2], { step: 'review', change: 'first', net: '24.7562000', fee: '0.2438000' });
    assert.equal(f.sim.rpc.calls.send.length, 1);
  });
}

test("a wallet with getNetworkDetails in place of SEP-43's getNetwork serves as well", async (t) => {
  const f = await fixture(t);
  const { getNetwork, ...wallet } = f.input.wallet;
  f.input.wallet = { ...wallet, getNetworkDetails: getNetwork };
  assert.ok((await f.run()).landed?.hash);
  assert.equal(f.prompts(), 1);
});

for (const [title, code, change] of [
  ['provider decline', 'Provider', (o) => { o.checkProvider = async () => false; }],
  ['no provider decision', 'Provider', (o) => { o.checkProvider = async () => null; }],
  ['no receipt UI', 'Integration', (o) => { delete o.review; }],
  ['unconfirmed wallet', 'WalletCapabilities', (o) => { delete o.wallet.getNetwork; }],
  ['wrong wallet network', 'WalletChanged', (o) => { o.wallet.getNetwork = async () => ({ networkPassphrase: Networks.PUBLIC }); }],
  ['wrong deployment', 'Network', (o) => { o.pinned = { ...o.pinned, network: 'mainnet' }; }],
  ['no attestation bytes', 'AttestationFormat', (o) => { o.attestationHex = 'xyz'; }],
  ['user declines the quote', 'ReviewCancelled', (o) => { o.review = async () => undefined; }],
  ['over budget', 'AboveFeeLimit', (o) => { o.limits.maxFee7 = 2_437_999n; }],
  ['a misspelt limit', 'Integration', (o) => { o.limits = { minNet: 249_000_000n, maxFeePercent: 1n }; }],
  ['one misspelt limit among good ones', 'Integration', (o) => { o.limits.maxFeeBPS = 200n; }],
  ['no limits object', 'Integration', (o) => { o.limits = null; }],
  ['limits in a list', 'Integration', (o) => { o.limits = [240_000_000n]; }],
  ['missing market', 'MarketUnavailable', (o) => {
    const fetchImpl = o.fetchImpl;
    o.fetchImpl = (u, init) => u.includes('/order_book') ? new Response('', { status: 503 }) : fetchImpl(u, init);
  }],
  ['check dropped during review', 'Provider', (o) => {
    let attempt = 0;
    o.checkProvider = async () => attempt++ === 0;
  }],
  ['captured limits cannot be relaxed', 'AboveFeeLimit', (o) => {
    o.limits.maxFee7 = 0n;
    o.checkProvider = async () => { o.limits.maxFee7 = 500_000_000n; return true; };
  }],
]) {
  test('wallet stops before a signature for ' + title, async (t) => {
    const f = await fixture(t);
    change(f.input);
    await assert.rejects(f.run(), (e) => e.code === code);
    assert.deepEqual([f.prompts(), f.submits(), f.sim.rpc.calls.send.length], [0, 0, 0]);
  });
}

test('a wallet that can only sign transactions gets no authorization prompt', async (t) => {
  const f = await fixture(t);
  f.input.wallet = { signTransaction: assert.fail };
  assert.deepEqual((await f.run()).route, { route: 'stop', reason: 'Signer' });
  assert.deepEqual(f.events, []);
});

test('a funded address with a sufficiently large line is handed back immediately, without a quote', async (t) => {
  const f = await fixture(t);
  const { recipient, pinned } = f.input;
  const issuer = pinned.instances.circle.asset.split(':')[1];
  assert.ok(decodeG(issuer));
  f.input.fetchImpl = async () => Response.json({ account_id: recipient, balances: [
    { asset_type: 'native', balance: '1.7000000' },
    { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: issuer, is_authorized: true,
      balance: '0', limit: '25', buying_liabilities: '0' },
  ] });
  f.input.limits = { minNet7: 250_000_001n, maxFee7: 0n, maxFeeBps: 0n };
  assert.deepEqual((await f.run()).route, { route: 'stop', reason: 'BelowMinimum' });
  f.input.limits.minNet7 = 250_000_000n;
  assert.equal((await f.run()).route.route, 'direct');
  f.input.limits.maxFeeBps = 10_001n;
  await assert.rejects(f.run(), RangeError);
  assert.deepEqual([f.prompts(), f.submits(), f.sim.rpc.calls.send.length], [0, 0, 0]);
  assert.deepEqual(f.events, []);
});

test('reject a message for another account before opening the wallet', async (t) => {
  const f = await fixture(t);
  f.input.messageHex = circleMessageHex(Keypair.random().publicKey());
  await assert.rejects(f.run(), /message lands/);
  assert.deepEqual(f.events, []);
});

for (const [title, expected, change] of [
  ['wallet cancellation', 'WalletDeclined', () => ({ error: { code: -4 } })],
  ['module cancellation', 'WalletDeclined', () => { throw { code: -4 }; }],
  ['internal wallet error', 'WalletError', () => ({ error: { code: -1 } })],
  ['module service error', 'WalletError', () => { throw Object.assign(Error('unavailable'), { code: -2 }); }],
  ['invalid wallet request', 'WalletError', () => ({ error: { code: -3 } })],
  ['unrelated module exception', 'Transport', () => { throw Object.assign(Error(), { code: 'Transport' }); }],
  ['non-signature answer', 'WalletReply', () => ({ signedAuthEntry: 'an entire transaction' })],
  ['different signerAddress', 'WalletChanged', () => ({ signerAddress: Keypair.random().publicKey() })],
  ['wallet switched during prompt', 'WalletChanged', (o, answer) => {
    o.wallet.getAddress = async () => ({ address: Keypair.random().publicKey() });
    return answer;
  }],
]) {
  test('no release after ' + title, async (t) => {
    const f = await fixture(t);
    const sign = f.input.wallet.signAuthEntry;
    f.input.wallet.signAuthEntry = async (...args) => change(f.input, await sign(...args));
    await assert.rejects(f.run(), (e) => e.code === expected);
    assert.deepEqual([f.prompts(), f.submits(), f.sim.rpc.calls.send.length], [1, 0, 0]);
  });
}

test('provider withdraws permission while the wallet is open', async (t) => {
  const f = await fixture(t);
  let active = true;
  f.input.checkProvider = async () => active;
  const sign = f.input.wallet.signAuthEntry;
  f.input.wallet.signAuthEntry = async (...args) => {
    const answer = await sign(...args);
    active = false;
    return answer;
  };
  await assert.rejects(f.run(), (e) => e.code === 'Provider');
  assert.deepEqual([f.prompts(), f.submits(), f.sim.rpc.calls.send.length], [1, 0, 0]);
});

test('the ledger window is checked again after a long wallet prompt', async (t) => {
  const f = await fixture(t);
  let until;
  f.input.review = async (r) => { until = r.validUntilLedger; return true; };
  const sign = f.input.wallet.signAuthEntry;
  f.input.wallet.signAuthEntry = async (...args) => {
    const answer = await sign(...args);
    f.sim.rpc.st.latestLedger = until - 5;
    return answer;
  };
  await assert.rejects(f.run(), (e) => e.code === 'WindowTooShort');
  assert.deepEqual([f.prompts(), f.submits(), f.sim.rpc.calls.send.length], [1, 0, 0]);
});

test('the SDK verifies the returned signature even without a reported signing address', async (t) => {
  const f = await fixture(t);
  const other = contract.basicNodeSigner(Keypair.random(), Networks.TESTNET);
  f.input.wallet.signAuthEntry = async (...args) => ({ signedAuthEntry: (await other.signAuthEntry(...args)).signedAuthEntry });
  await assert.rejects(f.run(), /signature doesn't match payload/);
  assert.equal(f.submits(), 0);
});

test('a fee rise requires a new receipt. Declining it keeps the first release out of the ledger', async (t) => {
  const f = await fixture(t);
  f.sim.rpc.st.enforceFee = 210_000;
  const reviews = [];
  f.input.review = async (r) => { reviews.push(r); return reviews.length === 1; };
  const result = await f.run();
  assert.equal(result.stopped, true);
  assert.deepEqual(reviews.map((r) => r.change), ['first', 'higher']);
  assert.ok(reviews[1].net7 < reviews[0].net7);
  assert.deepEqual([f.prompts(), f.submits(), f.sim.rpc.calls.send.length], [1, 1, 0]);
});

test('a cheaper re-quote of the approved deposit is signed again without a second review, and the lower fee lands', async (t) => {
  const f = await fixture(t);
  // an eighth of the recording estimate, ceil((1.2 x 1,600,000 + 323) / 8) = 240,041, is above 1.5 x what the landing asks
  f.sim.rpc.st.recordFee = 1_600_000;
  const result = await f.run();
  assert.ok(result.landed?.hash);
  const reviews = f.events.filter((e) => e.step === 'review');
  assert.deepEqual(reviews, [{ step: 'review', change: 'first', net: '24.7551195', fee: '0.2448805' }]); // 0.192 + ceil(0.0240041 x 0.12) + 0.05
  assert.deepEqual([f.prompts(), f.submits(), f.sim.rpc.calls.send.length], [2, 1, 1]);
  assert.deepEqual([result.down, result.requotes], [1, 0]);
});

test('a cheaper re-quote is still held to the limits given at the start', async (t) => {
  const f = await fixture(t);
  f.sim.rpc.st.recordFee = 1_600_000;
  // checked on the first quote too, before the landing is measured: 0.2448805 is over, though 0.2438 would have come next
  f.input.limits.maxFee7 = 2_448_804n;
  await assert.rejects(f.run(), (e) => e.code === 'AboveFeeLimit' && e.released === 0);
  assert.deepEqual([f.prompts(), f.submits()], [0, 0]);
});

test('a review that expires after an authorization was released says so', async (t) => {
  const f = await fixture(t);
  f.sim.rpc.st.enforceFee = 210_000;
  const now = performance.now.bind(performance);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => now() + elapsed);
  let reviews = 0;
  f.input.review = async () => {
    if (++reviews === 2) elapsed = 60_001;
    return true;
  };
  await assert.rejects(f.run(), (e) => e.code === 'ReviewExpired' && e.name === 'WalletRefusal' && e.released === 1);
  assert.deepEqual([reviews, f.prompts(), f.submits(), f.sim.rpc.calls.send.length], [2, 1, 1, 0]);
});

for (const [stage, target, name, ms, code] of [
  ['silent provider', 'input', 'checkProvider', 10_000, 'ProviderTimeout'],
  ['silent address', 'wallet', 'getAddress', 10_000, 'WalletTimeout'],
  ['silent network', 'wallet', 'getNetwork', 10_000, 'WalletTimeout'],
  ['late approval', 'input', 'review', 60_000, 'ReviewExpired'],
  ['late valid signature', 'wallet', 'signAuthEntry', 60_000, 'ReviewExpired'],
]) {
  test(stage + ' cannot hang the adapter or resume a timed-out attempt', async (t) => {
    const f = await fixture(t);
    const obj = target === 'wallet' ? f.input.wallet : f.input;
    const original = obj[name];
    const called = Promise.withResolvers();
    const response = Promise.withResolvers();
    obj[name] = async (...args) => {
      const answer = await original(...args);
      called.resolve(answer);
      return response.promise;
    };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const result = f.run();
    const expected = assert.rejects(result, (e) => e.code === code);
    const answer = await called.promise;
    t.mock.timers.tick(ms + 1);
    await expected;
    response.resolve(answer);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([f.prompts(), f.submits(), f.sim.rpc.calls.send.length],
      [stage === 'late valid signature' ? 1 : 0, 0, 0]);
  });
}

test('a backgrounded prompt returning after 60 s cannot race the timer', async (t) => {
  const f = await fixture(t);
  const sign = f.input.wallet.signAuthEntry;
  const now = performance.now.bind(performance);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => now() + elapsed);
  f.input.wallet.signAuthEntry = async (...args) => {
    const signed = await sign(...args);
    elapsed = 60_001;
    return signed;
  };
  await assert.rejects(f.run(), (e) => e.code === 'ReviewExpired');
  assert.deepEqual([f.prompts(), f.submits(), f.sim.rpc.calls.send.length], [1, 0, 0]);
});
