// The wallet page's checks (packages/sdk/src/wallet.mjs), against the pinned deployment the page
// is published with (apps/web/deployment.mjs). No DOM, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { PINNED } from '../../../apps/web/deployment.mjs';
import { buildMessage, parseMessage } from '../src/message.mjs';
import { NETWORK_FEE_FLOOR_STROOPS, quoteFee, quoteNetworkFee } from '../src/quote.mjs';
import { CAP_AFTER_SIGNING, WalletRefusal, assertConfigPinned, assertNetworkFeeWithin, configDifferences, feeCovered, instanceRelayer, walletExpect } from '../src/wallet.mjs';

const ME = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(4)).publicKey();
const RELAYER = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(5)).publicKey();
const NONCE = '5a'.repeat(32);
const POLICY = { min7: '500000', bps: '0' };
const FLOOR = NETWORK_FEE_FLOOR_STROOPS.testnet; // 150,000: the pinned network is testnet
/** The wallet's own cap on the network fee in these tests: what a page reading no history allows (floor x 2). */
const CAP = 300_000n;

/** The relayer's /api/config as it would look for the pinned deployment. */
function config() {
  const instances = {};
  for (const [name, i] of Object.entries(PINNED.instances)) instances[name] = { label: name, ...i };
  return { network: PINNED.network, networkPassphrase: PINNED.networkPassphrase, relayer: PINNED.relayer, instances, feePolicy: POLICY };
}

function message({ expiration = 0n, amount6 = 1_000_000n } = {}) {
  const b = buildMessage({ nonce: NONCE, recipient: ME, amount6 });
  let e = BigInt(expiration);
  for (let i = 148 + 196 + 31; i >= 148 + 196; i--) {
    b[i] = Number(e & 0xffn);
    e >>= 8n;
  }
  return parseMessage(b);
}

/** A prepare answer that follows the published policy, at a network fee quoted from a recording simulation of minResourceFee, the floor and a recent cost. */
function prepFor(parsed, { minResourceFee = 909_249n, floor = FLOOR, recentCost = 0n, ceiling = null, hint = null, xlm = 16_000_000n, xlmUsd = '0.1200000', instance = 'rehearsal', latestLedger = 5000, covered = false } = {}) {
  const nf = quoteNetworkFee({ minResourceFee, floor, recentCost, ceiling, hint });
  const q = quoteFee({ arrival7: parsed.arrival7, xlmAdvance7: xlm, xlmUsd, networkFeeStroops: nf.networkFeeStroops, marginBps: 0n, minFee7: 500_000n, networkFeeCovered: covered });
  const s = (o) => JSON.parse(JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
  return s({
    contract: PINNED.instances[instance].contract,
    recipient: ME,
    bind: parsed.nonce,
    latestLedger,
    validUntilLedger: latestLedger + 60,
    terms: {
      fee7: q.fee7,
      xlmAdvance: xlm,
      arrival7: parsed.arrival7,
      breakdown: { price: { xlmUsd, source: 'env' }, networkFeeStroops: nf.networkFeeStroops, networkFeeParts: nf.parts, networkFee7: q.breakdown.networkFee7, ...(covered ? { networkFeeCovered: true } : {}) },
    },
    // what the relayer says the entry must say: never read by walletExpect
    expect: { contractId: PINNED.instances[instance].contract, relayer: RELAYER, bindHex: parsed.nonce, fee: q.fee7, xlm, usdc: PINNED.instances[instance].token },
  });
}

/** walletExpect's arguments; the wallet's own latest ledger is 5000 (the prep's own, prepFor's default) unless a test gives another. */
const args = (parsed, prep, extra = {}) => ({ parsed, prep, pinned: PINNED, instance: 'rehearsal', recipient: ME, relayer: RELAYER, policy: POLICY, networkFeeCap: CAP, latestLedger: 5000, ...extra });
const refused = (fn, code) => assert.throws(fn, (e) => e instanceof WalletRefusal && e.code === code, code);

test('the pinned deployment is the testnet one, frozen', () => {
  assert.equal(PINNED.network, 'testnet');
  assert.equal(PINNED.networkPassphrase, 'Test SDF Network ; September 2015');
  assert.equal(PINNED.instances.circle.forwarderHex, '3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e');
  assert.ok(Object.isFrozen(PINNED) && Object.isFrozen(PINNED.instances.circle));
});

test("assertConfigPinned: a relayer config that names other contracts, tokens, forwarders or network is refused", () => {
  assert.deepEqual(configDifferences(config(), PINNED), []);
  assert.doesNotThrow(() => assertConfigPinned(config(), PINNED));
  const hostile = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(6)).publicKey();
  const cases = [
    [(c) => (c.instances.circle.contract = 'CAT4IP7YP2AKAH53VOOO33OGTHSYSJ6OLZB5GPMIZ63W5FVSHUX6WQ6B'), /circle\.contract/],
    // each instance's own relayer account: another one, the other instance's, or none (an older relayer) is refused
    [(c) => (c.instances.rehearsal.relayer = hostile), /rehearsal\.relayer: G/],
    [(c) => (c.instances.rehearsal.relayer = PINNED.instances.circle.relayer), /rehearsal\.relayer: GBQEH/],
    [(c) => (c.instances.circle.relayer = PINNED.instances.rehearsal.relayer), /circle\.relayer: GAYBJ/],
    [(c) => delete c.instances.rehearsal.relayer, /rehearsal\.relayer: GBQEH/],
    [(c) => (c.instances.circle.token = PINNED.instances.rehearsal.token), /circle\.token/],
    [(c) => (c.instances.circle.forwarder = PINNED.instances.rehearsal.forwarder), /circle\.forwarder/],
    [(c) => (c.instances.circle.forwarderHex = '11'.repeat(32)), /circle\.forwarderHex/],
    [(c) => delete c.instances.circle.forwarderHex, /circle\.forwarderHex: missing/],
    [(c) => (c.instances.rehearsal.asset = `USDC:${hostile}`), /rehearsal\.asset/],
    [(c) => (c.networkPassphrase = 'Public Global Stellar Network ; September 2015'), /networkPassphrase/],
    [(c) => (c.network = 'public'), /network: public/],
    [(c) => (c.relayer = hostile), /relayer: G/],
    [(c) => delete c.relayer, /relayer: missing/],
    [(c) => (c.instances.extra = { contract: 'x' }), /instances:/],
    [(c) => delete c.instances.rehearsal, /instances:/],
  ];
  for (const [mutate, why] of cases) {
    const c = config();
    mutate(c);
    assert.throws(() => assertConfigPinned(c, PINNED), (e) => e instanceof WalletRefusal && e.code === 'ConfigMismatch' && why.test(e.message) && e.differences.length >= 1, String(why));
  }
  assert.deepEqual(configDifferences(null, PINNED), ['config: missing']);
  // the published pin gives each instance its own relayer account (deployments/testnet.json)
  assert.deepEqual([instanceRelayer(PINNED, 'circle'), instanceRelayer(PINNED, 'rehearsal')], [PINNED.relayer, 'GAYBJQX456YNPMHEME6XL7KKBP6KDNHDOLCKEHP7JIWQ3DLKGBMZLWXY']);
  // a pin from before per-instance relayers: the one relayer for both, and a config naming none per instance matches it
  const old = { ...PINNED, instances: Object.fromEntries(Object.entries(PINNED.instances).map(([k, v]) => [k, { ...v, relayer: undefined }])) };
  assert.equal(instanceRelayer(old, 'rehearsal'), PINNED.relayer);
  const oldConfig = config();
  for (const i of Object.values(oldConfig.instances)) delete i.relayer;
  assert.deepEqual(configDifferences(oldConfig, old), []);
  assert.match(configDifferences(oldConfig, PINNED).join(), /rehearsal\.relayer: GBQEH\w+ != GAYBJ/); // an old relayer process against the new pin
});

test('walletExpect: an honest quote gives the expectation, with the pinned contract and token', () => {
  const parsed = message();
  for (const instance of ['rehearsal', 'circle']) {
    const e = walletExpect(args(parsed, prepFor(parsed, { instance }), { instance }));
    assert.deepEqual(e, {
      contractId: PINNED.instances[instance].contract,
      relayer: RELAYER,
      bindHex: NONCE,
      fee: 1_920_000n + 18_000n + 500_000n, // 1.6 XLM, the 150,000-stroop floor at 0.12, the flat 0.05
      xlm: 16_000_000n,
      usdc: PINNED.instances[instance].token,
    });
  }
});

test('walletExpect: a network fee the relayer pays: the fee is advance + service fee exactly, every check on the network fee stays', () => {
  const parsed = message();
  const prep = () => prepFor(parsed, { covered: true });
  assert.equal(walletExpect(args(parsed, prep())).fee, 1_920_000n + 500_000n);
  // on either instance and for any message: what the relayer says it covers is held to it
  assert.equal(walletExpect(args(parsed, prepFor(parsed, { covered: true, instance: 'circle' }), { instance: 'circle' })).fee, 2_420_000n);
  const lie = (mutate) => {
    const p = prep();
    mutate(p.terms, p.terms.breakdown);
    return () => walletExpect(args(parsed, p));
  };
  // says it pays, and charges it all the same: the whole of it, a part, one unit; or charges less than published
  for (const by of [18_000n, 9_000n, 1n, -1n]) refused(lie((t) => (t.fee7 = String(BigInt(t.fee7) + by))), 'FeeNotPublished');
  // leaves it out and does not say so: the published fee is the sum with it
  refused(lie((t, b) => delete b.networkFeeCovered), 'FeeNotPublished');
  refused(lie((t, b) => (b.networkFeeCovered = false)), 'FeeNotPublished');
  // an uncovered quote whose flag alone is set: the fee is then too high
  const usual = prepFor(parsed);
  usual.terms.breakdown.networkFeeCovered = true;
  refused(() => walletExpect(args(parsed, usual)), 'FeeNotPublished');
  // the flag is a boolean, nothing else is read as one
  for (const v of ['true', 'false', 1, 0, null, {}]) refused(lie((t, b) => (b.networkFeeCovered = v)), 'BadQuote');
  assert.deepEqual([feeCovered({ networkFeeCovered: true }), feeCovered({ networkFeeCovered: false }), feeCovered({}), feeCovered(undefined)], [true, false, false, false]);
  // the network fee is still checked: against its own parts, and against the wallet's cap
  refused(lie((t, b) => (b.networkFeeStroops = '149999')), 'NetworkFeeImplausible');
  const dear = prepFor(parsed, { covered: true, recentCost: 646_355n });
  refused(() => walletExpect(args(parsed, dear)), 'NetworkFeeAboveCheck');
  assert.equal(walletExpect(args(parsed, dear, { networkFeeCap: 807_944n })).fee, 2_420_000n);
});

test('walletExpect: a Fast message that expires before the signature does is refused as MessageExpired', () => {
  // the signature is valid to ledger 5060
  refused(() => walletExpect(args(message({ expiration: 5060n }), prepFor(message({ expiration: 5060n })))), 'MessageExpired');
  // already expired (below the ledger the relayer prepared at): refused too, saying how to revive it
  for (const expiration of [4000n, 1n]) {
    assert.throws(
      () => walletExpect(args(message({ expiration }), prepFor(message({ expiration })))),
      (e) => e instanceof WalletRefusal && e.code === 'MessageExpired' && /re-attest/.test(e.message) && e.nonce === NONCE && e.expirationBlock === expiration,
      String(expiration),
    );
  }
  assert.equal(walletExpect(args(message({ expiration: 5061n }), prepFor(message({ expiration: 5061n })))).bindHex, NONCE);
  assert.equal(walletExpect(args(message(), prepFor(message()))).bindHex, NONCE); // Standard: never
});

test("walletExpect: the network fee is checked against the wallet's own cap, never the relayer's word", () => {
  const parsed = message({ amount6: 50_000_000n });
  const with_ = (mutate, opts) => {
    const p = prepFor(parsed, opts);
    mutate(p.terms.breakdown);
    return p;
  };
  // the testnet shape: recording ~909,000, recent landings up to 136,039 -> 170,049, under a cap of 204,058
  const testnet = prepFor(parsed, { recentCost: 136_039n });
  assert.equal(testnet.terms.breakdown.networkFeeStroops, '170049');
  assert.equal(testnet.terms.breakdown.networkFeeParts.basis, 'recent');
  assert.ok(walletExpect(args(parsed, testnet, { networkFeeCap: 204_058n })).fee > 0n);
  // exactly at the cap, adding up: accepted; one recent-cost step above it: refused, naming the cap
  const atCap = prepFor(parsed, { recentCost: 163_246n }); // ceil(204,057.5)
  assert.equal(atCap.terms.breakdown.networkFeeStroops, '204058');
  assert.ok(walletExpect(args(parsed, atCap, { networkFeeCap: 204_058n })).fee > 0n);
  const above = prepFor(parsed, { recentCost: 163_248n }); // ceil(204,060)
  assert.throws(
    () => walletExpect(args(parsed, above, { networkFeeCap: 204_058n })),
    (e) => e instanceof WalletRefusal && e.code === 'NetworkFeeAboveCheck' && e.quoted === 204_060n && e.cap === 204_058n && /above 204058, the most this wallet accepts/.test(e.message),
  );
  // without parts, one stroop above the cap
  refused(() => walletExpect(args(parsed, with_((b) => { b.networkFeeStroops = String(CAP + 1n); delete b.networkFeeParts; }))), 'NetworkFeeAboveCheck');
  // zero is never a network fee, with or without parts
  refused(() => walletExpect(args(parsed, with_((b) => { b.networkFeeStroops = '0'; delete b.networkFeeParts; }))), 'NetworkFeeImplausible');
  refused(() => walletExpect(args(parsed, with_((b) => (b.networkFeeStroops = '0')))), 'NetworkFeeImplausible');
  refused(() => walletExpect(args(parsed, with_((b) => (b.networkFeeStroops = 'lots')))), 'BadQuote');
  // parts that do not add up
  refused(() => walletExpect(args(parsed, with_((b) => (b.networkFeeParts.minResourceFee = '1')))), 'NetworkFeeImplausible');
  refused(() => walletExpect(args(parsed, with_((b) => (b.networkFeeParts.recentCost = '200000')))), 'NetworkFeeImplausible');
  refused(() => walletExpect(args(parsed, with_((b) => (b.networkFeeParts.ceiling = '140000')))), 'NetworkFeeImplausible');
  // the relayer's multipliers are not read: parts saying x2 instead of x1.25 do not add up
  const doubled = prepFor(parsed, { recentCost: 100_000n });
  doubled.terms.breakdown.networkFeeParts.recentPercent = '200';
  assert.ok(walletExpect(args(parsed, doubled)).fee > 0n); // its fee (150,000, the floor) still adds up with ours
  const x2 = with_((b) => {
    b.networkFeeStroops = '200000';
    b.networkFeeParts.recentCost = '100000';
    b.networkFeeParts.recentPercent = '200';
  });
  refused(() => walletExpect(args(parsed, x2)), 'NetworkFeeImplausible');
  // an eighth of the recording estimate: the wallet divides by its own 8, whatever the parts say
  const jumped = { minResourceFee: 12_241_875n, recentCost: 136_039n };
  const eighth = prepFor(parsed, jumped);
  assert.deepEqual([eighth.terms.breakdown.networkFeeStroops, eighth.terms.breakdown.networkFeeParts.basis], ['1836322', 'recording']);
  assert.ok(walletExpect(args(parsed, eighth, { networkFeeCap: 1_836_322n })).fee > 0n);
  refused(() => walletExpect(args(parsed, eighth, { networkFeeCap: 1_836_321n })), 'NetworkFeeAboveCheck'); // the wallet's own cap still decides
  const quarter = prepFor(parsed, jumped);
  Object.assign(quarter.terms.breakdown, { networkFeeStroops: '3672644' });
  Object.assign(quarter.terms.breakdown.networkFeeParts, { recordingDivisor: '4', fromRecording: '3672644' });
  refused(() => walletExpect(args(parsed, quarter, { networkFeeCap: 10n ** 9n })), 'NetworkFeeImplausible');
  // a relayer floor above the published one is refused even when it adds up and fits the cap
  const highFloor = prepFor(parsed, { floor: 250_000n });
  assert.equal(highFloor.terms.breakdown.networkFeeStroops, '250000');
  assert.throws(() => walletExpect(args(parsed, highFloor)), (e) => e instanceof WalletRefusal && e.code === 'NetworkFeeImplausible' && /floor 250000 is above the published one \(150000\)/.test(e.message));
  // a lower floor only costs the relayer: accepted when it adds up
  assert.ok(walletExpect(args(parsed, prepFor(parsed, { floor: 100_000n }))).fee > 0n);
  // a re-quote lowered to the page's cap (the ceiling) adds up and is accepted at that cap
  const ceiling = prepFor(parsed, { recentCost: 190_000n, ceiling: 210_000n });
  assert.deepEqual([ceiling.terms.breakdown.networkFeeStroops, ceiling.terms.breakdown.networkFeeParts.basis], ['210000', 'ceiling']);
  assert.ok(walletExpect(args(parsed, ceiling, { networkFeeCap: 210_000n })).fee > 0n);
  refused(() => walletExpect(args(parsed, ceiling, { networkFeeCap: 209_999n })), 'NetworkFeeAboveCheck');
  // the cap is required: there is no default to fall back on silently
  assert.throws(() => walletExpect(args(parsed, prepFor(parsed), { networkFeeCap: undefined })), /networkFeeCap .* is required/);
  // no floor for the pinned network: nothing is signed
  refused(() => walletExpect(args(parsed, prepFor(parsed), { pinned: { ...PINNED, network: 'futurenet' } })), 'NetworkFeeImplausible');
});

test('walletExpect: the contract, token and bind come from the pinned deployment and the message, never from the relayer', () => {
  const parsed = message();
  const hostileToken = 'CAT4IP7YP2AKAH53VOOO33OGTHSYSJ6OLZB5GPMIZ63W5FVSHUX6WQ6B';
  for (const instance of ['rehearsal', 'circle']) {
    const p = prepFor(parsed, { instance });
    // the relayer's own `expect` names another contract, another token, another bind, relayer and fee
    const other = instance === 'circle' ? 'rehearsal' : 'circle';
    const hostileRelayer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(9)).publicKey();
    p.expect = { contractId: PINNED.instances[other].contract, relayer: hostileRelayer, bindHex: '00'.repeat(32), fee: '1', xlm: '0', usdc: hostileToken };
    p.token = hostileToken;
    p.usdc = hostileToken;
    const e = walletExpect(args(parsed, p, { instance }));
    assert.equal(e.contractId, PINNED.instances[instance].contract);
    assert.equal(e.usdc, PINNED.instances[instance].token);
    assert.equal(e.bindHex, parsed.nonce);
    assert.equal(e.relayer, RELAYER);
    assert.equal(e.fee, BigInt(p.terms.fee7));
    assert.equal(e.xlm, 16_000_000n);
  }
  // a token pinned for the other instance is never used for this one
  const rehearsal = walletExpect(args(parsed, prepFor(parsed)));
  assert.notEqual(rehearsal.usdc, PINNED.instances.circle.token);
});

test('walletExpect: fee not on the published formula, policy above it, wrong target, long validity', () => {
  const parsed = message();
  const p = () => prepFor(parsed);
  refused(() => walletExpect(args(parsed, { ...p(), terms: { ...p().terms, fee7: String(BigInt(p().terms.fee7) + 1n) } })), 'FeeNotPublished');
  // the fee priced on a bigger network fee than the one quoted
  const bigger = prepFor(parsed, { recentCost: 200_000n });
  refused(() => walletExpect(args(parsed, { ...p(), terms: { ...p().terms, fee7: bigger.terms.fee7 } })), 'FeeNotPublished');
  // the published service fee is flat: any share of the arrival is above it, the one published until 2026-12-22 included
  for (const bps of ['1', '200', '300']) refused(() => walletExpect(args(parsed, p(), { policy: { min7: '500000', bps } })), 'PolicyAbovePublished');
  refused(() => walletExpect(args(parsed, p(), { policy: { min7: '600000', bps: '0' } })), 'PolicyAbovePublished');
  refused(() => walletExpect(args(parsed, { ...p(), contract: PINNED.instances.circle.contract })), 'AnotherContract');
  refused(() => walletExpect(args(parsed, p(), { instance: 'mainnet' })), 'AnotherContract');
  refused(() => walletExpect(args(parsed, { ...p(), recipient: RELAYER })), 'AnotherAddress');
  refused(() => walletExpect(args(parsed, { ...p(), bind: '00'.repeat(32) })), 'AnotherMessage');
  refused(() => walletExpect(args(parsed, { ...p(), validUntilLedger: 5000 + 201 })), 'ValidTooLong');
  // the window is measured from the latest ledger the tab read itself (the public RPC), not the relayer's
  assert.ok(walletExpect(args(parsed, p(), { latestLedger: 4900 + 1 })).fee > 0n); // 5060 - 4901 = 159 <= 200
  refused(() => walletExpect(args(parsed, p(), { latestLedger: 4859 })), 'ValidTooLong'); // 201 ledgers from the tab's view
  refused(() => walletExpect(args(parsed, p(), { latestLedger: 5055 })), 'WindowTooShort'); // 5 ledgers (~25 s) left
  assert.ok(walletExpect(args(parsed, p(), { latestLedger: 5054 })).fee > 0n); // 6 left: signed
  refused(() => walletExpect(args(parsed, p(), { latestLedger: 5061 })), 'WindowTooShort'); // already past
  // the window is checked against the wallet's own latest ledger only: absent, NaN or not a positive
  // integer is a refusal, never a fallback to the relayer's prep.latestLedger (here a plausible 5000)
  for (const latestLedger of [undefined, null, NaN, Number.NaN + 1, 0, -5, 5000.5, '5000', 5000n, Infinity, 2 ** 53]) {
    assert.throws(
      () => walletExpect(args(parsed, p(), { latestLedger })),
      (e) => e instanceof WalletRefusal && e.code === 'LedgerUnknown' && /no latest ledger of its own/.test(e.message),
      String(latestLedger),
    );
  }
  // the relayer's own latestLedger is not read: a far one does not widen or narrow the tab's window
  assert.ok(walletExpect(args(parsed, { ...p(), latestLedger: 1 }, { latestLedger: 5000 })).fee > 0n);
  refused(() => walletExpect(args(parsed, { ...p(), latestLedger: 5000 }, { latestLedger: 4859 })), 'ValidTooLong');
  // the fee cap may wait for the tab's own measurement of the signed landing, but only by name
  assert.ok(walletExpect(args(parsed, prepFor(parsed, { recentCost: 10_000_000n }), { networkFeeCap: CAP_AFTER_SIGNING })).fee > 0n);
  refused(() => walletExpect(args(parsed, { ...p(), terms: { ...p().terms, xlmAdvance: '16000001' } })), 'AdvanceTooLarge');
  refused(() => walletExpect(args(parsed, { ...p(), terms: { ...p().terms, fee7: '10000001' } })), 'FeeAboveArrival');
  refused(() => walletExpect(args(parsed, { ...p(), terms: { ...p().terms, breakdown: {} } })), 'NoBreakdown');
  // a lower service fee than published only costs the relayer: accepted when the fee follows it
  const low = { min7: '400000', bps: '0' };
  const nf = quoteNetworkFee({ minResourceFee: 909_249n, floor: FLOOR });
  const q = quoteFee({ arrival7: parsed.arrival7, xlmAdvance7: 16_000_000n, xlmUsd: '0.1200000', networkFeeStroops: nf.networkFeeStroops, marginBps: 0n, minFee7: 400_000n });
  assert.equal(walletExpect(args(parsed, { ...p(), terms: { ...p().terms, fee7: String(q.fee7) } }, { policy: low })).fee, q.fee7);
});

test('assertNetworkFeeWithin: at the cap signed, one stroop above refused with both numbers and the basis', () => {
  assert.doesNotThrow(() => assertNetworkFeeWithin(203_167n, 203_167n, 'measured'));
  assert.throws(
    () => assertNetworkFeeWithin(203_168n, 203_167n, 'what this tab measured'),
    (e) => e instanceof WalletRefusal && e.code === 'NetworkFeeAboveCheck' && e.quoted === 203_168n && e.cap === 203_167n && e.message === 'the quoted network fee 203168 stroops is above 203167, what this tab measured',
  );
  // what the page needs to ask for a lower quote rides on the refusal; quoted and cap are never overridden
  assert.throws(
    () => assertNetworkFeeWithin(203_168n, 203_167n, 'measured', { source: 'public-rpc', resourceFee: 135_229n, quoted: 1n, cap: 1n }),
    (e) => e.source === 'public-rpc' && e.resourceFee === 135_229n && e.quoted === 203_168n && e.cap === 203_167n,
  );
});

test('walletExpect: a quote re-quoted lower on a measurement adds up only with the hint the parts name, and is still checked against the cap', () => {
  const parsed = message({ amount6: 50_000_000n });
  const hinted = prepFor(parsed, { recentCost: 646_355n, hint: 161_508n });
  assert.deepEqual([hinted.terms.breakdown.networkFeeStroops, hinted.terms.breakdown.networkFeeParts.basis, hinted.terms.breakdown.networkFeeParts.hint], ['202208', 'hint', '161508']);
  assert.ok(walletExpect(args(parsed, hinted, { networkFeeCap: 242_585n })).fee > 0n);
  // under the floor: a hinted quote has none, and it still adds up
  const tiny = prepFor(parsed, { hint: 1_000n });
  assert.equal(tiny.terms.breakdown.networkFeeStroops, '1573');
  assert.ok(walletExpect(args(parsed, tiny)).fee > 0n);
  // a hint the fee does not follow from (another hint, or the hint dropped from the parts) does not add up
  const other = structuredClone(hinted);
  other.terms.breakdown.networkFeeParts.hint = '200000';
  refused(() => walletExpect(args(parsed, other, { networkFeeCap: 242_585n })), 'NetworkFeeImplausible');
  const dropped = structuredClone(hinted);
  delete dropped.terms.breakdown.networkFeeParts.hint;
  refused(() => walletExpect(args(parsed, dropped, { networkFeeCap: 242_585n })), 'NetworkFeeImplausible');
  // within the parts, above this wallet's cap: refused
  refused(() => walletExpect(args(parsed, hinted, { networkFeeCap: 202_207n })), 'NetworkFeeAboveCheck');
});
