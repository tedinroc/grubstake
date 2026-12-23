// The wallet page's logic (packages/sdk/src/page.mjs, imported by apps/web/app.js as /sdk/page.mjs),
// against the deployment the page is published with. No DOM, no network: Horizon is a fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Address, Keypair, Networks, StrKey, TransactionBuilder, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import { PINNED as REAL_PINNED } from '../../../apps/web/deployment.mjs';
import { fakeHorizon, fakePublicRpc, fakeRpc, landingRecord } from '../../../apps/relayer/test/fakes.mjs';
import { HORIZON_BY_NETWORK } from '../src/history.mjs';
import { AuthMismatchError } from '../src/land.mjs';
import { DESTINATION_CALLER_OFF, EXPIRATION_OFF, MINT_RECIPIENT_OFF, ZERO32_HEX, buildForwarderHook, buildMessage, hex, parseMessage } from '../src/message.mjs';
import { MAX_DOWN_REQUOTES, MAX_REQUOTES, measuredNetworkFeeCap, quoteFee, quoteNetworkFee } from '../src/quote.mjs';
import { WalletRefusal } from '../src/wallet.mjs';
import {
  checkMarketPrice,
  circleMessageFor,
  fmt7,
  hookHexFor,
  LAND_PATHS,
  BUSY_RETRY_MAX_SEC,
  landFlow,
  landWithRequotes,
  landingContracts,
  lowerDecision,
  lowerWanted,
  neededArrival7,
  networkFeeCheck,
  openDestinationCaller,
  pinnedNetworkFloor,
  refusalNote,
  REHEARSAL_DEFAULT_AMOUNT,
  REHEARSAL_DEFAULT_MARGIN,
  REHEARSAL_DEFAULT_STEP7,
  REQUOTE_CHOICES,
  REQUOTE_TITLES,
  rehearsalAmount6,
  rehearsalDefaultAmount,
  readRehearsalLandings,
  rehearsalDefaultFromNetwork,
  rehearsalMessageFor,
  relayerApi,
  remeasureLanding,
  requoteDecision,
  requoteOnMeasurement,
  requoteQuestion,
  requoteText,
  signForLanding,
  termsLines,
  trustConfig,
} from '../src/page.mjs';

const kp = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(11));
const ME = kp.publicKey();
const RELAYER = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(12)).publicKey();
const OTHER = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(13)).publicKey();
/**
 * The published deployment with a test relayer key for both instances (the real ones' secrets are never used
 * in tests; one account for both, as a deployment that names no per-instance relayer has).
 */
const withRelayers = (pinned, circle, rehearsal = circle) =>
  Object.freeze({
    ...pinned,
    relayer: circle,
    instances: Object.freeze({ circle: Object.freeze({ ...pinned.instances.circle, relayer: circle }), rehearsal: Object.freeze({ ...pinned.instances.rehearsal, relayer: rehearsal }) }),
  });
const PINNED = withRelayers(REAL_PINNED, RELAYER);
const NONCE = '6b'.repeat(32);
const POLICY = { min7: '500000', bps: '0', networkFeeFloorStroops: '150000', maxDownRequotes: 1 };
const FWD = PINNED.instances.circle.forwarderHex;
const json = (o) => JSON.parse(JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
const REAL_DEPLOYMENTS = JSON.parse(readFileSync(new URL('../../../deployments/testnet.json', import.meta.url), 'utf8'));

/** The relayer's /api/config for the pinned deployment (what an honest relayer serves). */
function config() {
  const instances = {};
  for (const [name, i] of Object.entries(PINNED.instances)) instances[name] = { label: name, ...i };
  return { network: PINNED.network, networkPassphrase: PINNED.networkPassphrase, relayer: RELAYER, instances, feePolicy: POLICY, price: { xlmUsd: '0.1200000', source: 'env' } };
}

/**
 * Testnet Horizon with the relayer's recent landings: `maxFees` per instance name, newest first
 * (landings on the circle and rehearsal contracts, each with its declared fee).
 */
function horizonWith(maxFees = {}, { relayer = RELAYER } = {}) {
  const h = fakeHorizon();
  let ledger = 6_337_000;
  for (const [name, fees] of Object.entries(maxFees)) {
    for (const f of [...fees].reverse()) h.addTx(landingRecord({ relayer, contract: PINNED.instances[name].contract, maxFee: BigInt(f), ledger: ++ledger }));
  }
  return h;
}
/** The relayer's real landings of 2026-12-19/20 (Horizon max_fee): rehearsal up to 136,039, Circle up to 161,831. */
const REAL_HISTORY = { rehearsal: [136_039, 134_526, 134_526, 133_121, 133_021, 132_619, 132_619], circle: [161_831, 154_365, 156_269] };

function circleMsg({ recipient = ME, caller = FWD, mint = FWD, expiration = 0n } = {}) {
  const m = buildMessage({ nonce: NONCE, recipient, amount6: 2_000_000n });
  m.set(Buffer.from(caller, 'hex'), DESTINATION_CALLER_OFF);
  m.set(Buffer.from(mint, 'hex'), MINT_RECIPIENT_OFF);
  let e = BigInt(expiration);
  for (let i = EXPIRATION_OFF + 31; i >= EXPIRATION_OFF; i--) {
    m[i] = Number(e & 0xffn);
    e >>= 8n;
  }
  return hex(m);
}

const invocation = (contractId, fn, args, subs = []) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contractId).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: subs,
  });
const addr = (a) => new Address(a).toScVal();
const i128 = (v) => nativeToScVal(BigInt(v), { type: 'i128' });

/** The unsigned recipient entry a recording simulation returns for this landing. */
function entryFor({ contract, token, fee, xlm, bind = NONCE, relayer = RELAYER }) {
  const tree = invocation(contract, 'land', [addr(relayer), nativeToScVal(Buffer.from(bind, 'hex'), { type: 'bytes' }), i128(fee), i128(xlm)], [
    invocation(token, 'trust', [addr(ME)]),
    invocation(token, 'transfer', [addr(ME), addr(relayer), i128(fee)]),
  ]);
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({ address: new Address(ME).toScAddress(), nonce: 42n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
    ),
    rootInvocation: tree,
  }).toXDR('base64');
}

/**
 * An honest /api/land/prepare answer for message `m` on `instance`, the network fee quoted from a
 * recording simulation of `minResourceFee`, the floor and a recent cost (and ceiling). `entry`
 * overrides the entry's terms (what a hostile relayer would put in the entry to sign); `covered`: the relayer pays
 * the network fee.
 */
function prepFor(m, { instance = m.instance, minResourceFee = 909_249n, floor = 150_000n, recentCost = 0n, recentSource = 'landing', ceiling = null, hint = null, asked = null, xlm = 16_000_000n, session = 'abc', entry = {}, covered = false } = {}) {
  const inst = PINNED.instances[instance];
  const nf = quoteNetworkFee({ minResourceFee, floor, recentCost, recentSource, ceiling, hint, asked });
  const q = quoteFee({ arrival7: m.parsed.arrival7, xlmAdvance7: xlm, xlmUsd: '0.1200000', networkFeeStroops: nf.networkFeeStroops, marginBps: 0n, minFee7: 500_000n, networkFeeCovered: covered });
  return json({
    session,
    instance,
    contract: inst.contract,
    recipient: ME,
    bind: m.parsed.nonce,
    entryXdr: entryFor({ contract: inst.contract, token: inst.token, fee: q.fee7, xlm, ...entry }),
    expect: { contractId: inst.contract, relayer: RELAYER, bindHex: m.parsed.nonce, fee: q.fee7, xlm, usdc: inst.token },
    latestLedger: 5000,
    validUntilLedger: 5060,
    networkPassphrase: Networks.PUBLIC, // what a hostile relayer might say: never used to sign
    terms: {
      asset: inst.asset,
      accountExists: false,
      arrival7: m.parsed.arrival7,
      fee7: q.fee7,
      xlmAdvance: xlm,
      net7: q.keep7,
      breakdown: {
        price: { xlmUsd: '0.1200000', source: 'env' },
        xlmAdvance7: xlm,
        advanceValue7: q.breakdown.advanceValue7,
        networkFeeStroops: nf.networkFeeStroops,
        networkFeeParts: nf.parts,
        networkFee7: q.breakdown.networkFee7,
        ...(covered ? { networkFeeCovered: true } : {}),
        margin7: q.breakdown.margin7,
        marginBps: 0n,
        minFee7: 500_000n,
        shortfall7: q.shortfall7,
      },
    },
  });
}

/** Verifies a signed recipient entry under `passphrase`, the way the host does. */
function signedUnder(entryXdr, passphrase) {
  const e = xdr.SorobanAuthorizationEntry.fromXDR(entryXdr, 'base64');
  const c = e.credentials.address;
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: createHash('sha256').update(passphrase).digest(),
      nonce: c.nonce,
      signatureExpirationLedger: c.signatureExpirationLedger,
      invocation: e.rootInvocation,
    }),
  );
  const sig = scValToNative(c.signature)[0];
  return StrKey.encodeEd25519PublicKey(sig.public_key) === ME && kp.verify(createHash('sha256').update(preimage.toXDR()).digest(), sig.signature);
}

// ---------------------------------------------------------------- trust

test('trustConfig: an honest relayer is trusted; one naming another relayer or other contracts never is; an old one is stale', () => {
  assert.deepEqual(trustConfig(config(), PINNED), { untrusted: false, stale: false, note: null });
  const hostile = config();
  hostile.instances.rehearsal.token = PINNED.instances.circle.token;
  const t = trustConfig(hostile, PINNED);
  assert.equal(t.untrusted, true);
  assert.match(t.note, /rehearsal\.token/);
  const passphrase = { ...config(), networkPassphrase: Networks.PUBLIC };
  assert.equal(trustConfig(passphrase, PINNED).untrusted, true);
  assert.equal(trustConfig(null, PINNED).untrusted, true);
  // another relayer than the pinned one: its landings are not the ones the page checks, and the fee would go to it
  const other = trustConfig({ ...config(), relayer: OTHER }, PINNED);
  assert.equal(other.untrusted, true);
  assert.match(other.note, /relayer: G/);
  assert.equal(trustConfig(config(), REAL_PINNED).untrusted, true); // the published page pins the real relayer
  // a relayer process older than the page: no price, or a fee policy without the network-fee floor
  assert.equal(trustConfig({ ...config(), price: undefined }, PINNED).stale, true);
  assert.equal(trustConfig({ ...config(), feePolicy: { min7: '500000', bps: '0', publishedNetworkFeeStroops: '200000' } }, PINNED).stale, true);
  // ...or one that cannot re-quote lower when this tab measures less than it quoted
  assert.equal(trustConfig({ ...config(), feePolicy: { min7: '500000', bps: '0', networkFeeFloorStroops: '150000' } }, PINNED).stale, true);
  // ...or one with the lower re-quote but no network-fee floor: stale for the same reason as the first
  assert.equal(trustConfig({ ...config(), feePolicy: { min7: '500000', bps: '0', maxDownRequotes: 1 } }, PINNED).stale, true);
  assert.equal(trustConfig(config(), PINNED).stale, false);
});

test('hookHexFor: the forwarder hook for this address; the landing contracts are named as such and refused', () => {
  assert.equal(hookHexFor(ME, PINNED), hex(buildForwarderHook(ME)));
  assert.deepEqual(landingContracts(PINNED), [PINNED.instances.circle.contract, PINNED.instances.rehearsal.contract]);
  for (const c of landingContracts(PINNED)) {
    assert.throws(() => hookHexFor(c, PINNED), (e) => e.code === 'ContractRecipient' && /is the landing contract, not a deposit address/.test(e.message));
  }
  assert.throws(() => hookHexFor(PINNED.instances.circle.token, PINNED), (e) => e.code === 'ContractRecipient' && /is a contract \(C\.\.\.\) address/.test(e.message));
});

// ---------------------------------------------------------------- messages

const sha256hex = (b) => createHash('sha256').update(b).digest('hex');

test('rehearsalAmount6: what the visitor typed, the default when empty, at most 6 decimals', () => {
  assert.equal(REHEARSAL_DEFAULT_AMOUNT, '100');
  assert.deepEqual(['', '  ', '5', '12.5', '0.2438', '1000'].map(rehearsalAmount6), [100_000_000n, 100_000_000n, 5_000_000n, 12_500_000n, 243_800n, 1_000_000_000n]);
  for (const bad of ['-1', '1e3', '0.1234567', 'five', '1.']) assert.throws(() => rehearsalAmount6(bad), /at most 6 decimals/, bad);
});

// ---------------------------------------------------------------- the rehearsal amount the page offers (current costs)

/** The relayer's published fee policy and maximum, and the XLM price, as the live /api/config gave them on 2026-12-21 (with the flat service fee of 2026-12-22). */
const COSTS = Object.freeze({ feePolicy: { ...POLICY, recentCostPercent: '125' }, price: { xlmUsd: '0.1144343' }, maxAmount6: '1000000000', floor: 150_000n });
/** The same with XLM at 2.00 USD: at December's price no cost a transaction can declare raises the default. */
const DEAR = Object.freeze({ ...COSTS, price: { xlmUsd: '2' } });

test("rehearsalDefaultAmount: at the current XLM price every cost a transaction can declare keeps the field's 100", () => {
  assert.deepEqual([REHEARSAL_DEFAULT_STEP7, REHEARSAL_DEFAULT_MARGIN], [50_000_000n, 2n]);
  // the rehearsal relayer's highest declared fee among its last 10 landings on 2026-12-21 (testnet-health): 148,211 stroops;
  // quoted 1.25 x that; advance 1.6 XLM at 0.1144343; the flat 0.05: 0.235215 must arrive, twice is 0.47 -> 100
  const d = rehearsalDefaultAmount({ ...COSTS, highest: 148_211n });
  assert.deepEqual(d, { amount: '100', amount7: 1_000_000_000n, basis: 'cost', need7: 2_352_150n, networkFeeStroops: 185_264n, highest: 148_211n, why: null });
  assert.equal(rehearsalAmount6(d.amount), 100_000_000n, 'what the field shows is what rehearsalAmount6 reads');
  // testnet-health's forecasts of 2026-12-21: ~30.6 XLM quoted needs 3.7364320, ~70.5 XLM needs 8.2995161; and the most
  // the fee field holds, 429.4967295 XLM quoted, needs 49.3822525: 100 is still twice that
  for (const [highest, networkFeeStroops, need7] of [
    [244_915_175n, 306_143_969n, 37_364_320n],
    [563_916_319n, 704_895_399n, 82_995_161n],
    [3_435_973_836n, 4_294_967_295n, 493_822_525n],
    [4_294_967_295n, 4_294_967_295n, 493_822_525n], // 1.25 x this would be more than a transaction can declare
  ]) {
    const at = rehearsalDefaultAmount({ ...COSTS, highest });
    assert.deepEqual([at.amount, at.need7, at.networkFeeStroops], ['100', need7, networkFeeStroops]);
    assert.ok(at.amount7 >= REHEARSAL_DEFAULT_MARGIN * at.need7);
  }
  // a cheaper history than the floor: the relayer never quotes below it
  assert.equal(rehearsalDefaultAmount({ ...COSTS, highest: 1_000n }).networkFeeStroops, 150_000n);
  assert.equal(rehearsalDefaultAmount({ ...COSTS, highest: 1_000n }).amount, '100');
});

test('rehearsalDefaultAmount: a need above 50 raises it to twice the need, to a multiple of 5', () => {
  // XLM at 2.00: a landing quoted ~30.6143969 XLM needs 3.2 + 61.2287938 + 0.05 = 64.4787938, twice is 128.96 -> 130
  const week1 = rehearsalDefaultAmount({ ...DEAR, highest: 244_915_175n });
  assert.deepEqual([week1.amount, week1.amount7, week1.need7, week1.networkFeeStroops, week1.basis], ['130', 1_300_000_000n, 644_787_938n, 306_143_969n, 'cost']);
  // ~70.49 XLM quoted: 144.2290798 needed, twice is 288.46 -> 290
  const week2 = rehearsalDefaultAmount({ ...DEAR, highest: 563_916_319n });
  assert.deepEqual([week2.amount, week2.need7], ['290', 1_442_290_798n]);
  for (const d of [week1, week2]) {
    assert.ok(d.amount7 >= REHEARSAL_DEFAULT_MARGIN * d.need7, 'at least twice what a landing needs');
    assert.ok(d.amount7 - REHEARSAL_DEFAULT_MARGIN * d.need7 < REHEARSAL_DEFAULT_STEP7, 'rounded up to the next multiple of 5, no further');
    assert.equal(d.amount7 % REHEARSAL_DEFAULT_STEP7, 0n);
  }
  // exactly 50 needed: 100 (twice is 100 on the dot); a little more: 105
  const exact = (need7) => {
    for (let h = 0n, step = 1n << 40n; step > 0n; step >>= 1n) {
      if (rehearsalDefaultAmount({ ...DEAR, highest: h + step }).need7 <= need7) h += step;
      if (step === 1n) return rehearsalDefaultAmount({ ...DEAR, highest: h });
    }
  };
  const at = exact(500_000_000n);
  assert.ok(at.need7 <= 500_000_000n && at.need7 > 499_999_990n && at.amount === '100', `${at.need7} -> ${at.amount}`);
  const above = rehearsalDefaultAmount({ ...DEAR, highest: at.highest + 100n });
  assert.ok(above.need7 > 500_000_000n && above.amount === '105', `${above.need7} -> ${above.amount}`);
  // a higher published multiplier is the relayer's own quote: followed; a lower one never lowers the page's 1.25
  assert.equal(rehearsalDefaultAmount({ ...COSTS, highest: 1_000_000n, feePolicy: { ...COSTS.feePolicy, recentCostPercent: '300' } }).networkFeeStroops, 3_000_000n);
  assert.equal(rehearsalDefaultAmount({ ...COSTS, highest: 1_000_000n, feePolicy: { ...COSTS.feePolicy, recentCostPercent: '50' } }).networkFeeStroops, 1_250_000n);
});

test("rehearsalDefaultAmount: no data, or data it cannot use, keeps the field's 100", () => {
  const five = (d, why) => {
    assert.deepEqual([d.amount, d.amount7, d.basis, d.need7], ['100', 1_000_000_000n, 'none', null]);
    assert.match(d.why, why);
  };
  five(rehearsalDefaultAmount(), /no landing/);
  five(rehearsalDefaultAmount({ ...COSTS, highest: null }), /no landing/);
  five(rehearsalDefaultAmount({ ...COSTS, highest: 244_915_175n, feePolicy: null }), /fee policy/);
  five(rehearsalDefaultAmount({ ...COSTS, highest: 244_915_175n, feePolicy: { bps: '0' } }), /fee policy/);
  five(rehearsalDefaultAmount({ ...COSTS, highest: 244_915_175n, price: null }), /XLM price/);
  five(rehearsalDefaultAmount({ ...COSTS, highest: 244_915_175n, price: { xlmUsd: 0.11 } }), /XLM price/);
  five(rehearsalDefaultAmount({ ...COSTS, highest: 244_915_175n, price: { xlmUsd: '0.1e1' } }), /cannot be used/);
  five(rehearsalDefaultAmount({ ...COSTS, highest: 244_915_175n, maxAmount6: undefined }), /maximum/);
  five(rehearsalDefaultAmount({ ...COSTS, highest: 244_915_175n, feePolicy: { ...COSTS.feePolicy, bps: '10000' } }), /cannot be used/);
  five(rehearsalDefaultAmount({ ...COSTS, highest: '-5' }), /no landing/);
  five(rehearsalDefaultAmount({ ...COSTS, highest: 1.5 }), /no landing/);
});

test("rehearsalDefaultAmount: never above the relayer's maximum", () => {
  // the field's 100, with a maximum of 8: 8 (still above the 3.74 needed)
  assert.deepEqual(Object.values(rehearsalDefaultAmount({ ...COSTS, highest: 244_915_175n, maxAmount6: '8000000' })).slice(0, 3), ['8', 80_000_000n, 'cost']);
  // a cost above everything the relayer takes (the most a transaction can declare, with XLM at 3 USD: 1,293.34): its
  // maximum (that rehearsal is refused before signing, with the amount needed)
  const huge = rehearsalDefaultAmount({ ...COSTS, highest: 4_294_967_295n, price: { xlmUsd: '3' } });
  assert.deepEqual([huge.amount, huge.amount7], ['1000', 10_000_000_000n]);
  assert.ok(huge.need7 > huge.amount7);
  // a fractional maximum is shown as the field takes it
  assert.equal(rehearsalDefaultAmount({ ...COSTS, highest: 244_915_175n, maxAmount6: 7_500_000 }).amount, '7.5');
});

test("rehearsalDefaultFromNetwork: the pinned rehearsal relayer's landings on Horizon, with the trusted config's policy, price and maximum", async () => {
  const cfg = (xlmUsd = '0.1144343') => ({ ...config(), feePolicy: { ...POLICY, recentCostPercent: '125' }, price: { xlmUsd, source: 'horizon-mainnet' }, rehearsal: { defaultAmount6: '100000000', minAmount6: '100000', maxAmount6: '1000000000' } });
  // today: the rehearsal relayer's real landings of 2026-12-19/20 -> 100
  const today = horizonWith(REAL_HISTORY);
  const d = await rehearsalDefaultFromNetwork({ pinned: PINNED, config: cfg(), fetchImpl: today.fetchImpl });
  assert.deepEqual([d.amount, d.basis, d.highest, d.landings], ['100', 'cost', 136_039n, 7]);
  for (const url of today.calls) assert.ok(url.startsWith(`${HORIZON_BY_NETWORK.testnet}/accounts/${RELAYER}/transactions?order=desc&limit=100`), url);
  // costs and the XLM price up (the forecast of a week in the newest landing; the Circle contract's landings do not count) -> 130
  const up = horizonWith({ rehearsal: [244_915_175, ...REAL_HISTORY.rehearsal], circle: [4_000_000_000] });
  const u = await rehearsalDefaultFromNetwork({ pinned: PINNED, config: cfg('2'), fetchImpl: up.fetchImpl });
  assert.deepEqual([u.amount, u.amount7, u.need7, u.landings], ['130', 1_300_000_000n, 644_787_938n, 8]);
  // only the last 10 landings: an expensive one 11 back no longer counts
  const old = horizonWith({ rehearsal: [...Array(10).fill(140_000), 563_916_319] });
  assert.equal((await rehearsalDefaultFromNetwork({ pinned: PINNED, config: cfg('2'), fetchImpl: old.fetchImpl })).amount, '100');
  // the relayer's own (rehearsal) account when the deployment names one per instance
  const OWN = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(14)).publicKey();
  const split = withRelayers(REAL_PINNED, RELAYER, OWN);
  const own = horizonWith({ rehearsal: [563_916_319] }, { relayer: OWN });
  const splitCfg = { ...cfg('2'), instances: { ...cfg().instances, rehearsal: { ...cfg().instances.rehearsal, relayer: OWN } } };
  assert.equal((await rehearsalDefaultFromNetwork({ pinned: split, config: splitCfg, fetchImpl: own.fetchImpl })).amount, '290');
});

test("rehearsalDefaultFromNetwork: no landings, Horizon down, or a config it cannot trust: the field's 100, and why", async () => {
  const cfg = { ...config(), rehearsal: { maxAmount6: '1000000000' } };
  const five = async (args, why, landings = 0) => {
    const d = await rehearsalDefaultFromNetwork({ pinned: PINNED, ...args });
    assert.deepEqual([d.amount, d.amount7, d.basis, d.landings], ['100', 1_000_000_000n, 'none', landings]);
    assert.match(d.why, why);
    return d;
  };
  const down = fakeHorizon();
  down.failTransactions();
  await five({ config: cfg, fetchImpl: down.fetchImpl }, /could not be read from Horizon in this tab \(fetch failed\)/);
  await five({ config: cfg, fetchImpl: async () => new Response('{}', { status: 503 }) }, /Horizon answered 503/);
  await five({ config: cfg, fetchImpl: async () => { throw new DOMException('The operation timed out.', 'TimeoutError'); } }, /\(timeout\)/);
  await five({ config: cfg, fetchImpl: fakeHorizon().fetchImpl }, /no landing/); // a relayer account Horizon does not know
  await five({ config: cfg, fetchImpl: horizonWith({ circle: [161_831] }).fetchImpl }, /no landing/);
  // a config that names another relayer, predates the page, or is not there: nothing is read at all
  const h = horizonWith({ rehearsal: [563_916_319] });
  await five({ config: { ...cfg, relayer: OTHER, instances: { ...cfg.instances, rehearsal: { ...cfg.instances.rehearsal, relayer: OTHER } } }, fetchImpl: h.fetchImpl }, /does not name the pinned deployment/);
  await five({ config: { ...cfg, price: undefined }, fetchImpl: h.fetchImpl }, /predates/);
  await five({ config: null, fetchImpl: h.fetchImpl }, /config/);
  assert.deepEqual(h.calls, []);
  // a trusted config without a maximum: 100 (the landing was read)
  await five({ config: config(), fetchImpl: h.fetchImpl }, /maximum/, 1);
});

test('readRehearsalLandings and a read started before the config: the same answer, read once; its failure keeps the 100', async () => {
  const cfg = () => ({ ...config(), feePolicy: { ...POLICY, recentCostPercent: '125' }, price: { xlmUsd: '2', source: 'horizon-mainnet' }, rehearsal: { maxAmount6: '1000000000' } });
  // the page starts the read with the pin alone (before /api/config answers): the rehearsal contract's landings only
  const up = horizonWith({ rehearsal: [244_915_175, ...REAL_HISTORY.rehearsal], circle: [4_000_000_000] });
  const started = readRehearsalLandings({ pinned: PINNED, fetchImpl: up.fetchImpl });
  const list = await started;
  assert.deepEqual([list.length, list[0].maxFee], [8, 244_915_175n]);
  const calls = up.calls.length;
  assert.ok(calls >= 1);
  // the default from that read: what reading it then gives, and Horizon is not asked again
  const d = await rehearsalDefaultFromNetwork({ pinned: PINNED, config: cfg(), fetchImpl: () => assert.fail('no second read'), landings: started });
  assert.deepEqual([d.amount, d.amount7, d.need7, d.landings], ['130', 1_300_000_000n, 644_787_938n, 8]);
  assert.equal(up.calls.length, calls);
  const again = await rehearsalDefaultFromNetwork({ pinned: PINNED, config: cfg(), fetchImpl: horizonWith({ rehearsal: [244_915_175, ...REAL_HISTORY.rehearsal] }).fetchImpl });
  assert.deepEqual([again.amount, again.need7], [d.amount, d.need7]);
  // a read that failed, or answered something that is not a list of landings: the field's 100, with why
  const failed = Promise.reject(new Error('Horizon answered 503'));
  failed.catch(() => {});
  const f = await rehearsalDefaultFromNetwork({ pinned: PINNED, config: cfg(), landings: failed });
  assert.deepEqual([f.amount, f.basis, f.landings], ['100', 'none', 0]);
  assert.match(f.why, /could not be read from Horizon in this tab \(Horizon answered 503\)/);
  assert.match((await rehearsalDefaultFromNetwork({ pinned: PINNED, config: cfg(), landings: Promise.resolve({}) })).why, /no list of landings/);
  // a config the page does not trust: the started read is not used (nothing it says is trusted with that config)
  let used = false;
  const watched = { then: (ok) => ((used = true), ok(list)) };
  const u = await rehearsalDefaultFromNetwork({ pinned: PINNED, config: { ...cfg(), price: undefined }, landings: watched });
  assert.deepEqual([u.amount, u.basis, used], ['100', 'none', false]);
});

test('rehearsalMessageFor and circleMessageFor: only messages for this tab, routed through the pinned forwarder', () => {
  const r = buildMessage({ nonce: NONCE, recipient: ME, amount6: 1_000_000n });
  const m = rehearsalMessageFor({ messageHex: hex(r), attestationHex: sha256hex(r) }, ME, { amount6: 1_000_000n });
  assert.deepEqual([m.instance, m.parsed.recipient, m.attestationHex, m.messageHex.length], ['rehearsal', ME, sha256hex(r), 928]);
  assert.throws(() => rehearsalMessageFor({ messageHex: hex(r), attestationHex: sha256hex(r) }, OTHER, { amount6: 1_000_000n }), /another address/);
  // the tab knows what it asked for: without the amount nothing is checked, so nothing is accepted
  assert.throws(() => rehearsalMessageFor({ messageHex: hex(r), attestationHex: sha256hex(r) }, ME), TypeError);
  // a dishonest relayer: another amount, bytes after the hook (the verifier's 4 KB message), a changed
  // reserved byte, an attestation other than sha256(message): refused before anything is built on it
  const notCanonical = (e) => e instanceof WalletRefusal && e.code === 'NotCanonical';
  assert.throws(() => rehearsalMessageFor({ messageHex: hex(r), attestationHex: sha256hex(r) }, ME, { amount6: 5_000_000n }), notCanonical);
  const fat = Buffer.concat([r, Buffer.alloc(4096 - r.length, 7)]);
  assert.throws(() => rehearsalMessageFor({ messageHex: hex(fat), attestationHex: sha256hex(fat) }, ME, { amount6: 1_000_000n }), (e) => notCanonical(e) && /4096 bytes/.test(e.message));
  const odd = Buffer.from(r);
  odd[380] = 1; // inside the hook's 24 reserved bytes (376..399), which the contract does not read
  assert.throws(() => rehearsalMessageFor({ messageHex: hex(odd), attestationHex: sha256hex(odd) }, ME, { amount6: 1_000_000n }), notCanonical);
  assert.throws(() => rehearsalMessageFor({ messageHex: hex(r), attestationHex: 'ab' }, ME, { amount6: 1_000_000n }), (e) => notCanonical(e) && /sha256/.test(e.message));
  // a Circle message forwarded to a G account is 464 bytes: anything longer is refused in the tab
  assert.throws(() => circleMessageFor({ messageHex: `${circleMsg()}${'07'.repeat(100)}`, attestationHex: 'aa', recipient: ME, pinned: PINNED }), (e) => e.code === 'MessageLength' && /464 bytes; this one is 564/.test(e.message));

  const c = circleMessageFor({ messageHex: `0x${circleMsg()}\n`, attestationHex: ' 0xAA ', recipient: ME, pinned: PINNED });
  assert.deepEqual([c.instance, c.exposed, c.messageHex, c.attestationHex], ['circle', false, circleMsg(), 'AA']);
  assert.equal(circleMessageFor({ messageHex: circleMsg({ caller: ZERO32_HEX }), attestationHex: 'aa', recipient: ME, pinned: PINNED }).exposed, true);
  assert.throws(() => circleMessageFor({ messageHex: circleMsg({ recipient: OTHER }), attestationHex: 'aa', recipient: ME, pinned: PINNED }), /this tab holds the key for/);
  assert.throws(() => circleMessageFor({ messageHex: circleMsg({ mint: '11'.repeat(32) }), attestationHex: 'aa', recipient: ME, pinned: PINNED }), (e) => e.code === 'NotForwarded');
  // routed through another (here: the rehearsal) forwarder is not Circle's
  const mockFwd = hex(StrKey.decodeContract(PINNED.instances.rehearsal.forwarder));
  assert.throws(() => circleMessageFor({ messageHex: circleMsg({ mint: mockFwd, caller: mockFwd }), attestationHex: 'aa', recipient: ME, pinned: PINNED }), (e) => e.code === 'NotForwarded');
  assert.throws(() => circleMessageFor({ messageHex: '', attestationHex: 'aa', recipient: ME, pinned: PINNED }), /paste both/);
  const toLanding = hex(buildMessage({ nonce: NONCE, recipient: PINNED.instances.circle.contract }));
  assert.throws(() => circleMessageFor({ messageHex: toLanding, attestationHex: 'aa', recipient: ME, pinned: PINNED }), (e) => e.code === 'ContractRecipient' && /landing contract/.test(e.message));
});

// ---------------------------------------------------------------- the network-fee check (Horizon, read by the tab)

test("networkFeeCheck: the cap comes from the pinned relayer's landings on the pinned contract, read from testnet Horizon", async () => {
  const h = horizonWith(REAL_HISTORY);
  // noise the check must not count: a failed landing, another relayer's landing, another function, a two-operation transaction
  h.addTx(landingRecord({ relayer: RELAYER, contract: PINNED.instances.rehearsal.contract, maxFee: 9_000_000n, ledger: 6_338_000, successful: false }));
  h.addTx(landingRecord({ relayer: OTHER, contract: PINNED.instances.rehearsal.contract, maxFee: 9_000_000n, ledger: 6_338_001 }));
  h.addTx(landingRecord({ relayer: RELAYER, contract: PINNED.instances.rehearsal.contract, maxFee: 9_000_000n, ledger: 6_338_002, fn: 'extend' }));
  h.addTx(landingRecord({ relayer: RELAYER, contract: PINNED.instances.rehearsal.contract, maxFee: 9_000_000n, ledger: 6_338_003, extraOps: 1 }));
  h.addTx(landingRecord({ relayer: RELAYER, contract: 'CAT4IP7YP2AKAH53VOOO33OGTHSYSJ6OLZB5GPMIZ63W5FVSHUX6WQ6B', maxFee: 909_904_276n, ledger: 6_338_004 })); // the superseded instance
  const r = await networkFeeCheck({ pinned: PINNED, instance: 'rehearsal', fetchImpl: h.fetchImpl });
  assert.deepEqual([r.cap, r.basis, r.highest, r.landings, r.floor], [204_058n, 'history', 136_039n, 7, 150_000n]); // floor(1.5 x 136,039)
  assert.match(r.note, /^checked in this tab against the relayer's last 7 landings on Horizon \(highest declared 0\.0136039 XLM\): at most 0\.0204058 XLM/);
  const c = await networkFeeCheck({ pinned: PINNED, instance: 'circle', fetchImpl: h.fetchImpl });
  assert.deepEqual([c.cap, c.highest, c.landings], [242_746n, 161_831n, 3]);
  // only the pinned network's public Horizon, only the pinned relayer's account
  for (const url of h.calls) assert.ok(url.startsWith(`${HORIZON_BY_NETWORK.testnet}/accounts/${RELAYER}/transactions?order=desc&limit=100`), url);
  // the last 10 landings only: an expensive landing 11 back no longer counts
  const old = horizonWith({ rehearsal: [...Array(10).fill(130_000), 500_000] });
  assert.equal((await networkFeeCheck({ pinned: PINNED, instance: 'rehearsal', fetchImpl: old.fetchImpl })).highest, 130_000n);
  // a cheap history: the floor
  const cheap = horizonWith({ rehearsal: [90_000] });
  assert.deepEqual(Object.values(await networkFeeCheck({ pinned: PINNED, instance: 'rehearsal', fetchImpl: cheap.fetchImpl })).slice(0, 2), [150_000n, 'floor']);
  await assert.rejects(networkFeeCheck({ pinned: PINNED, instance: 'mainnet', fetchImpl: h.fetchImpl }), (e) => e.code === 'AnotherContract');
});

test('networkFeeCheck: Horizon unreachable, or no landing on the contract: floor x 2, and the note says so', async () => {
  const down = fakeHorizon();
  down.failTransactions();
  const r = await networkFeeCheck({ pinned: PINNED, instance: 'rehearsal', fetchImpl: down.fetchImpl });
  assert.deepEqual([r.cap, r.basis, r.highest, r.landings], [300_000n, 'fallback', null, 0]);
  assert.match(r.note, /^the relayer's landings could not be read from Horizon in this tab \(fetch failed\): network fee capped at 2 x the published floor, 0\.03 XLM$/);
  // an error status and a page that is not a transaction page are failures too
  const status = await networkFeeCheck({ pinned: PINNED, instance: 'rehearsal', fetchImpl: async () => new Response('{}', { status: 503 }) });
  assert.deepEqual([status.cap, status.basis], [300_000n, 'fallback']);
  assert.match(status.note, /Horizon answered 503/);
  assert.equal((await networkFeeCheck({ pinned: PINNED, instance: 'rehearsal', fetchImpl: async () => new Response('<html>', { status: 200 }) })).basis, 'fallback');
  const timeout = await networkFeeCheck({ pinned: PINNED, instance: 'rehearsal', fetchImpl: async () => { throw new DOMException('The operation timed out.', 'TimeoutError'); } });
  assert.match(timeout.note, /\(timeout\)/);
  // only Circle landings so far: the rehearsal contract has none to go by
  const onlyCircle = horizonWith({ circle: [161_831] });
  const n = await networkFeeCheck({ pinned: PINNED, instance: 'rehearsal', fetchImpl: onlyCircle.fetchImpl });
  assert.deepEqual([n.cap, n.basis], [300_000n, 'fallback']);
  assert.match(n.note, /^no landing by the relayer on this contract in its last 1 transactions on Horizon: network fee capped at 2 x the published floor/);
  // a relayer account Horizon does not know (404): no landings either
  const unknown = await networkFeeCheck({ pinned: PINNED, instance: 'rehearsal', fetchImpl: fakeHorizon().fetchImpl });
  assert.deepEqual([unknown.cap, unknown.basis], [300_000n, 'fallback']);
});

// ---------------------------------------------------------------- signing

/** The pinned network's public RPC, backed by a fake testnet whose enforcing simulation checks the signature (default cost 135,229). */
function publicRpc(rpcOpts = {}) {
  const net = fakeRpc({ deployments: { ...REAL_DEPLOYMENTS, relayer: RELAYER, landing: { ...REAL_DEPLOYMENTS.landing, relayer: RELAYER }, mock_rehearsal: { ...REAL_DEPLOYMENTS.mock_rehearsal, relayer: RELAYER } }, ...rpcOpts });
  return { net, ...fakePublicRpc(net) };
}
const sign = (m, prep, { cfg = config(), horizon = horizonWith(REAL_HISTORY), rpc = publicRpc() } = {}) =>
  signForLanding({ m, prep, config: cfg, kp, pinned: PINNED, fetchImpl: horizon.fetchImpl, rpcFetch: rpc.fetchImpl });
const circleM = () => circleMessageFor({ messageHex: circleMsg(), attestationHex: 'aa', recipient: ME, pinned: PINNED });
const REHEARSAL_BYTES = buildMessage({ nonce: NONCE, recipient: ME, amount6: 1_000_000n });
const rehearsalM = () => rehearsalMessageFor({ messageHex: hex(REHEARSAL_BYTES), attestationHex: sha256hex(REHEARSAL_BYTES) }, ME, { amount6: 1_000_000n });
/** What the fake network's enforcing simulation (135,229) gives the tab: ceil(1.5 x 135,229) + 100 + 223. */
const MEASURED_CAP = 203_167n;

test('signForLanding: the testnet shape is measured in the tab on the public RPC, then signed under the pinned passphrase only', async () => {
  const r = rehearsalM();
  const prep = prepFor(r, { recentCost: 136_039n });
  assert.equal(prep.terms.breakdown.networkFeeStroops, '170049');
  const rpc = publicRpc();
  const h = horizonWith(REAL_HISTORY);
  const { expect, signedEntryXdr, feeCheck } = await sign(r, prep, { rpc, horizon: h });
  assert.deepEqual([expect.contractId, expect.usdc, expect.relayer, expect.bindHex], [PINNED.instances.rehearsal.contract, PINNED.instances.rehearsal.token, RELAYER, NONCE]);
  assert.deepEqual([feeCheck.cap, feeCheck.basis, feeCheck.source, feeCheck.measured, feeCheck.resourceFee, feeCheck.quoted, feeCheck.latestLedger, feeCheck.latestFrom], [MEASURED_CAP, 'measured', 'public-rpc', 135_552n, 135_229n, 170_049n, 5000, 'public-rpc']);
  assert.equal(
    feeCheck.note,
    'network cost measured in this tab via the public RPC: 0.0135552 XLM; quoted: 0.0170049 XLM (this tab accepts up to 0.0203167 XLM: 1.5 x the measured resource fee plus the inclusion fee and 1 KB of disk-read padding)',
  );
  // the public RPC was asked for the latest ledger, then one enforcing simulation; Horizon not at all
  assert.deepEqual(rpc.calls.map((c) => [c.method, c.mode]), [['getHealth', null], ['simulateTransaction', 'enforce']]);
  assert.equal(h.calls.length, 0);
  // what was simulated is the landing the relayer will send: the pinned relayer as source, the pinned contract,
  // this entry, and the relayer's own authorization of the same call with the XLM advance under it
  const tx = TransactionBuilder.fromXDR(rpc.calls[1].tx, PINNED.networkPassphrase);
  assert.equal(tx.source, RELAYER);
  const op = tx.operations[0];
  assert.equal(Address.fromScAddress(op.func.invokeContract.contractAddress).toString(), PINNED.instances.rehearsal.contract);
  assert.equal(op.auth.length, 2);
  assert.equal(op.auth[0].credentials.type, 'sorobanCredentialsSourceAccount');
  const sub = op.auth[0].rootInvocation.subInvocations[0].function.contractFn;
  assert.equal(Address.fromScAddress(sub.contractAddress).toString(), PINNED.instances.rehearsal.xlmSac);
  assert.deepEqual(sub.args.map((a) => scValToNative(a)), [RELAYER, ME, 16_000_000n]);
  assert.equal(op.auth[1].toXDR('base64'), signedEntryXdr); // the very entry released to the relayer
  assert.equal(signedUnder(signedEntryXdr, PINNED.networkPassphrase), true);
  assert.equal(signedUnder(signedEntryXdr, Networks.PUBLIC), false); // prep.networkPassphrase is ignored
  assert.equal(xdr.SorobanAuthorizationEntry.fromXDR(signedEntryXdr, 'base64').credentials.address.signatureExpirationLedger, 5060);
  // the Circle-bound instance, with its own token
  const m = circleM();
  const cs = await sign(m, prepFor(m, { recentCost: 161_831n }));
  assert.deepEqual([cs.expect.usdc, cs.feeCheck.cap, cs.feeCheck.source], [PINNED.instances.circle.token, MEASURED_CAP, 'public-rpc']);
});

test("signForLanding: the cap is the tab's own measurement, never the relayer's word (its ceiling part, config, history or a higher floor)", async () => {
  const m = rehearsalM();
  // a quote above the measured cap (203,167), adding up from its parts: refused, nothing returned
  const above = prepFor(m, { recentCost: 170_000n }); // 212,500
  await assert.rejects(sign(m, above), (e) => e instanceof WalletRefusal && e.code === 'NetworkFeeAboveCheck' && e.cap === MEASURED_CAP && e.quoted === 212_500n && /its own measurement of the signed landing \(0\.0135552 XLM\); the signature was not released/.test(e.message));
  // the relayer's own `ceiling` part says 5,000,000 and its quote of 1,000,000 adds up from the parts: still refused
  const ceiling = prepFor(m, { recentCost: 800_000n, ceiling: 5_000_000n });
  assert.deepEqual([ceiling.terms.breakdown.networkFeeStroops, ceiling.terms.breakdown.networkFeeParts.ceiling], ['1000000', '5000000']);
  await assert.rejects(sign(m, ceiling), (e) => e instanceof WalletRefusal && e.code === 'NetworkFeeAboveCheck' && e.cap === MEASURED_CAP);
  // a relayer config claiming a higher floor and higher multipliers changes nothing: the same refusal
  const loud = config();
  loud.feePolicy = { ...POLICY, networkFeeFloorStroops: '10000000', pageCapPercent: '1000', pageMeasurePercent: '1000', recentCostPercent: '1000' };
  await assert.rejects(sign(m, above, { cfg: loud }), (e) => e instanceof WalletRefusal && e.code === 'NetworkFeeAboveCheck' && e.cap === MEASURED_CAP);
  // a history with landings far more expensive does not raise it either while the RPC answers
  await assert.rejects(sign(m, above, { horizon: horizonWith({ rehearsal: [9_000_000] }) }), (e) => e.code === 'NetworkFeeAboveCheck' && e.cap === MEASURED_CAP);
  const big = prepFor(m, { floor: 1_000_000n }); // its own floor of 1,000,000, adding up
  await assert.rejects(sign(m, big, { cfg: loud }), (e) => e instanceof WalletRefusal && e.code === 'NetworkFeeImplausible');
  // at the cap exactly: signed
  const at = prepFor(m, { recentCost: 162_533n }); // ceil(1.25 x 162,533) = 203,167
  assert.equal(at.terms.breakdown.networkFeeStroops, '203167');
  assert.equal((await sign(m, at)).feeCheck.cap, MEASURED_CAP);
  await assert.rejects(sign(m, prepFor(m, { recentCost: 162_534n })), (e) => e.code === 'NetworkFeeAboveCheck');
  // the measurement follows the network: a costlier network gives a higher cap, and the same quote is signed
  const dear = publicRpc({ enforceFee: 300_000 });
  assert.equal((await sign(m, above, { rpc: dear })).feeCheck.cap, 450_323n);
  // a cheap network never puts the cap below the pinned floor (the relayer's floor quote stays acceptable)
  const cheap = await sign(m, prepFor(m), { rpc: publicRpc({ enforceFee: 50_000 }) });
  assert.deepEqual([cheap.feeCheck.cap, cheap.feeCheck.basis, cheap.feeCheck.measured], [150_000n, 'floor', 50_323n]);
});

test('signForLanding: the public RPC unreachable -> the cap falls back to the relayer\'s landings on Horizon, and the note says so', async () => {
  const m = rehearsalM();
  const rpc = publicRpc();
  rpc.down();
  const ok = await sign(m, prepFor(m, { recentCost: 136_039n }), { rpc });
  assert.deepEqual([ok.feeCheck.cap, ok.feeCheck.basis, ok.feeCheck.source, ok.feeCheck.measured], [204_058n, 'history', 'horizon-history', null]);
  assert.match(ok.feeCheck.note, /^the public RPC could not be reached in this tab \(fetch failed\), so the network cost was not measured; quoted: 0\.0170049 XLM\. Fallback: checked in this tab against the relayer's last 7 landings on Horizon/);
  await assert.rejects(sign(m, prepFor(m, { recentCost: 170_000n }), { rpc }), (e) => e.code === 'NetworkFeeAboveCheck' && e.cap === 204_058n && /could not be reached/.test(e.message));
  // the RPC answers getHealth, then drops the connection on the simulation: the same fallback
  const flaky = publicRpc();
  const real = flaky.fetchImpl;
  let n = 0;
  const half = async (u, init) => {
    if (n++ === 0) return real(u, init);
    throw new TypeError('fetch failed');
  };
  const f = await signForLanding({ m, prep: prepFor(m, { recentCost: 136_039n }), config: config(), kp, pinned: PINNED, fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: half });
  assert.deepEqual([f.feeCheck.source, f.feeCheck.latestFrom], ['horizon-history', 'public-rpc']);
  assert.match(f.feeCheck.note, /\(fetch failed\)/);
  // ...but an answer to the simulation without a resource fee (a 5xx, as for an oversized transaction, or a
  // JSON-RPC error) is a refusal, never the weaker history cap: the signature is not released
  for (const answer of [() => new Response('internal error', { status: 500 }), () => new Response('{}', { status: 503 }), () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'too large' } }))]) {
    let k = 0;
    const refusing = async (u, init) => (k++ === 0 ? real(u, init) : answer());
    const horizon = horizonWith(REAL_HISTORY);
    await assert.rejects(
      signForLanding({ m, prep: prepFor(m, { recentCost: 136_039n }), config: config(), kp, pinned: PINNED, fetchImpl: horizon.fetchImpl, rpcFetch: refusing }),
      (e) => e instanceof WalletRefusal && e.code === 'MeasurementRefused' && /does not fall back/.test(e.message),
    );
    assert.equal(horizon.calls.filter((u) => u.includes('/transactions')).length, 0); // the history was not even read
  }
  // getHealth answered with an error, and a timeout: unreachable (getHealth carries nothing from the relayer)
  const err = async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'rate limited' } }), { status: 200 });
  assert.match((await signForLanding({ m, prep: prepFor(m), config: config(), kp, pinned: PINNED, fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: err })).feeCheck.note, /\(the RPC refused getHealth: rate limited\)/);
  const slow = async () => {
    throw new DOMException('The operation timed out.', 'TimeoutError');
  };
  assert.match((await signForLanding({ m, prep: prepFor(m), config: config(), kp, pinned: PINNED, fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: slow })).feeCheck.note, /\(timeout\)/);
  // RPC down and no landings readable on Horizon: floor x 2
  const down = fakeHorizon();
  down.failTransactions();
  const both = await sign(m, prepFor(m, { recentCost: 200_000n }), { rpc, horizon: down });
  assert.deepEqual([both.feeCheck.cap, both.feeCheck.basis], [300_000n, 'fallback']);
});

test("signForLanding: with the public RPC unreachable, the signature window is checked against public Horizon's latest ledger, never the relayer's", async () => {
  const m = rehearsalM();
  const rpc = publicRpc();
  rpc.down();
  // the relayer says ledger 5000 (valid to 5060); Horizon says the network is at 5058: refused before signing
  const late = horizonWith(REAL_HISTORY);
  late.setLatestLedger(5058);
  await assert.rejects(sign(m, prepFor(m), { rpc, horizon: late }), (e) => e instanceof WalletRefusal && e.code === 'WindowTooShort' && /network is already at 5058/.test(e.message));
  assert.ok(late.calls.some((u) => u === `${HORIZON_BY_NETWORK.testnet}/ledgers?order=desc&limit=1`), late.calls.join('\n'));
  assert.equal(late.calls.filter((u) => u.includes('/transactions')).length, 0); // refused before the fee check
  // the relayer claims 4900 with a window to 5060; Horizon says 4800: 260 ledgers, too long
  const early = horizonWith(REAL_HISTORY);
  early.setLatestLedger(4800);
  const p = prepFor(m);
  p.latestLedger = 4900;
  await assert.rejects(sign(m, p, { rpc, horizon: early }), (e) => e.code === 'ValidTooLong');
  // Horizon agrees with the network: signed, and the check says where the ledger came from
  const ok = await sign(m, prepFor(m, { recentCost: 136_039n }), { rpc });
  assert.deepEqual([ok.feeCheck.source, ok.feeCheck.latestFrom, ok.feeCheck.latestLedger], ['horizon-history', 'horizon', 5000]);
  // neither the RPC nor Horizon: nothing is signed (the relayer's latestLedger is never the basis)
  const dark = horizonWith(REAL_HISTORY);
  dark.failLedgers();
  await assert.rejects(sign(m, prepFor(m), { rpc, horizon: dark }), (e) => e instanceof WalletRefusal && e.code === 'LedgerUnknown' && /nothing was signed$/.test(e.message));
});

test("signForLanding: the signature window is checked against the public RPC's latest ledger, not the relayer's; a landing the network would refuse is refused in the tab", async () => {
  const m = rehearsalM();
  // the relayer says ledger 5000 (valid to 5060), the public RPC is at 5058: two ledgers left, refused before signing
  const late = publicRpc();
  late.net.st.latestLedger = 5058;
  await assert.rejects(sign(m, prepFor(m), { rpc: late }), (e) => e instanceof WalletRefusal && e.code === 'WindowTooShort' && /network is already at 5058/.test(e.message));
  assert.deepEqual(late.calls.map((c) => c.method), ['getHealth']); // nothing signed, nothing simulated
  // the relayer claims ledger 4900 with a window to 5060; the public RPC is at 4800: 260 ledgers, too long
  const early = publicRpc();
  early.net.st.latestLedger = 4800;
  const p = prepFor(m);
  p.latestLedger = 4900;
  await assert.rejects(sign(m, p, { rpc: early }), (e) => e.code === 'ValidTooLong');
  // a Fast message expiring before the signature: refused before signing
  const fast = circleMessageFor({ messageHex: circleMsg({ expiration: 5050n }), attestationHex: 'aa', recipient: ME, pinned: PINNED });
  await assert.rejects(sign(fast, prepFor(fast)), (e) => e.code === 'MessageExpired');
  // the public RPC's simulation says the landing would fail (a contract error): refused, the signature is not released
  const failing = publicRpc({ enforceError: 'HostError: Error(Contract, #107)\n\nEvent log (newest first): ...' });
  await assert.rejects(sign(m, prepFor(m), { rpc: failing }), (e) => e instanceof WalletRefusal && e.code === 'LandingWouldFail' && e.contractCode === 107 && /\(FeeExceedsArrival\); the signature was not released$/.test(e.message));
});

test("signForLanding: the relayer, contract, instance, fee and bind come from the pinned deployment and the tab's message, never from prep", async () => {
  const m = circleM();
  // prep.expect names another relayer, and the entry to sign pays the fee to it: refused (the tab expects the pinned relayer)
  const otherRelayer = prepFor(m);
  otherRelayer.entryXdr = entryFor({ contract: PINNED.instances.circle.contract, token: PINNED.instances.circle.token, fee: otherRelayer.terms.fee7, xlm: 16_000_000n, relayer: OTHER });
  otherRelayer.expect.relayer = OTHER;
  await assert.rejects(sign(m, otherRelayer), (e) => e instanceof AuthMismatchError && e.field === 'relayer');
  // prep says another instance (rehearsal) and prepared everything for it: refused, the message is the tab's Circle message
  const otherInstance = prepFor(m, { instance: 'rehearsal' });
  assert.equal(otherInstance.instance, 'rehearsal');
  await assert.rejects(sign(m, otherInstance), (e) => e instanceof WalletRefusal && e.code === 'AnotherContract');
  // prep.expect and the entry say a higher fee than the published formula gives (the terms are honest): refused
  const higherFee = prepFor(m, { entry: { fee: 9_999_999n } });
  higherFee.expect.fee = '9999999';
  await assert.rejects(sign(m, higherFee), (e) => e instanceof AuthMismatchError && e.field === 'fee');
  // prep.bind and the entry name another CCTP nonce: refused, the bind is the tab's message nonce
  const otherBind = prepFor(m, { entry: { bind: '00'.repeat(32) } });
  otherBind.bind = '00'.repeat(32);
  otherBind.expect.bindHex = '00'.repeat(32);
  await assert.rejects(sign(m, otherBind), (e) => e instanceof WalletRefusal && e.code === 'AnotherMessage');
  // the config names another relayer: nothing is read or signed
  const rpc = publicRpc();
  await assert.rejects(sign(m, prepFor(m), { cfg: { ...config(), relayer: OTHER }, rpc }), (e) => e instanceof WalletRefusal && e.code === 'ConfigMismatch');
  assert.equal(rpc.calls.length, 0);
  // the relayer's own `expect` naming other contracts and tokens is never what the tab signs against
  const p = prepFor(m);
  p.expect = { ...p.expect, contractId: PINNED.instances.rehearsal.contract, usdc: PINNED.instances.rehearsal.token };
  const ok = await sign(m, p);
  assert.deepEqual([ok.expect.contractId, ok.expect.relayer, ok.expect.bindHex], [PINNED.instances.circle.contract, RELAYER, NONCE]);
  // a higher history on another relayer's account is not this relayer's: the config cannot point the tab at it
  const elsewhere = horizonWith({ rehearsal: [1_000_000] }, { relayer: OTHER });
  const capOnOwn = await networkFeeCheck({ pinned: PINNED, instance: 'rehearsal', fetchImpl: elsewhere.fetchImpl });
  assert.equal(capOnOwn.basis, 'fallback'); // the pinned relayer has no landings there
});

test('signForLanding: refuses, before signing, a relayer config that is not pinned and entries for other terms', async () => {
  const m = circleM();
  // the config names another contract (even with an honest prepare answer)
  const hostile = config();
  hostile.instances.circle.contract = PINNED.instances.rehearsal.contract;
  await assert.rejects(sign(m, prepFor(m), { cfg: hostile }), (e) => e instanceof WalletRefusal && e.code === 'ConfigMismatch');
  // the entry is rooted at another contract, or moves another token, than the pinned ones
  await assert.rejects(sign(m, prepFor(m, { entry: { contract: PINNED.instances.rehearsal.contract } })), (e) => e instanceof AuthMismatchError && e.field === 'contract');
  await assert.rejects(sign(m, prepFor(m, { entry: { token: PINNED.instances.rehearsal.token } })), (e) => e instanceof AuthMismatchError && e.field === 'sub-invocation');
  // the entry's fee is not the one the published formula gives
  await assert.rejects(sign(m, prepFor(m, { entry: { fee: 9_999_999n } })), (e) => e instanceof AuthMismatchError && e.field === 'fee');
});

// ---------------------------------------------------------------- the quote in words

test('termsLines: each line of the quote, with why the network fee is what it is', () => {
  const m = circleM();
  const floor = pinnedNetworkFloor(PINNED);
  assert.equal(floor, 150_000n);
  const rows = Object.fromEntries(termsLines(prepFor(m).terms, 'USDC', { floor }).rows);
  assert.equal(rows.Arrives, `${fmt7(m.parsed.arrival7)} USDC`);
  assert.match(rows['Network fee'], /^0\.015 XLM quoted, worth 0\.0018 USDC; the published floor of 0\.015 XLM; the signed landing is checked against it before the relayer sends it, and re-quoted if the network asks more$/);
  assert.match(rows['XLM advance'], /^1\.6 XLM from the relayer, worth 0\.192 USDC at 0\.12 USD per XLM/);
  assert.match(rows['Service fee'], /^0\.05 USDC \(flat\)$/);
  assert.match(rows.Fee, /= advance \+ network fee \+ service fee/);
  // a receipt that records the policy published until 2026-12-22 still says its share of the arrival
  const before = structuredClone(prepFor(m).terms);
  Object.assign(before.breakdown, { marginBps: '200', margin7: '5000000' });
  assert.match(Object.fromEntries(termsLines(before, 'USDC', { floor }).rows)['Service fee'], /^0\.50 USDC \(2% of the arrival, at least 0\.05\)$/);
  assert.ok(rows['You keep']);
  assert.match(termsLines(prepFor(m).terms, 'USDC', { floor }).note, /1\.5 XLM of it is the reserve/);
  const recent = Object.fromEntries(termsLines(prepFor(m, { recentCost: 136_039n }).terms, 'USDC', { floor }).rows);
  assert.match(recent['Network fee'], /^0\.0170049 XLM .*; 1\.25 x the median fee the relayer's recent landings declared \(0\.0136039 XLM\)/);
  const ceiling = Object.fromEntries(termsLines(prepFor(m, { recentCost: 190_000n, ceiling: 210_000n }).terms, 'USDC', { floor }).rows);
  assert.match(ceiling['Network fee'], /^0\.021 XLM .*the most a wallet checking the relayer's public landings accepts \(0\.021 XLM\), which still covers the median fee the relayer's recent landings declared \(0\.019 XLM\)/);
  // an upward re-quote is priced on what the network asked for this signed landing: said so, never called a landing's median
  const asked = Object.fromEntries(termsLines(prepFor(m, { recentCost: 140_000n, asked: 189_677n, ceiling: 210_000n }).terms, 'USDC', { floor }).rows);
  assert.match(asked['Network fee'], /^0\.021 XLM .*which still covers what the network asked for this signed landing when the relayer checked it \(0\.019 XLM\)/);
  assert.doesNotMatch(asked['Network fee'], /landings declared/);
  const askedOwn = Object.fromEntries(termsLines(prepFor(m, { recentCost: 140_000n, asked: 189_677n }).terms, 'USDC', { floor }).rows);
  assert.match(askedOwn['Network fee'], /^0\.023742 XLM .*; 1\.25 x the resource fee the network asked for this signed landing when the relayer checked it \(0\.0189677 XLM\), plus the inclusion fee and disk-read padding/);
  const fromSim = Object.fromEntries(termsLines(prepFor(m, { minResourceFee: 100_000n }).terms, 'USDC', { floor }).rows);
  assert.match(fromSim['Network fee'], /^0\.0120323 XLM .*this landing's simulated cost .*below 1\.25 x the recent cost/);
  // rent that jumped since the last landings: this landing's own recording simulation, 12,241,875 -> an eighth is 1,836,322
  const jumped = Object.fromEntries(termsLines(prepFor(m, { recentCost: 136_039n, minResourceFee: 12_241_875n }).terms, 'USDC', { floor }).rows);
  assert.match(jumped['Network fee'], /^0\.1836322 XLM .*; an eighth of this landing's own simulated cost before signing \(1\.4690573 XLM\), which follows the network's rent faster than the relayer's recent landings do/);
  const most = Object.fromEntries(termsLines(prepFor(rehearsalM(), { minResourceFee: 40_000_000_000n }).terms, 'TESTUSD', { floor }).rows);
  assert.match(most['Network fee'], /^429\.4967295 XLM .*; the most a Stellar transaction can declare/);
  // a refused quote says what is missing
  const t = { ...prepFor(m).terms, fee7: '99000000', arrival7: '1000000', breakdown: { ...prepFor(m).terms.breakdown, shortfall7: '98000000' } };
  assert.match(Object.fromEntries(termsLines(t, 'USDC', { floor }).rows).Missing, /^9\.80 USDC more would have to arrive; at these prices a landing needs at least 0\.243801 USDC to arrive$/);
  // worked out in the tab: the first 6-decimal amount above the fee, so something is left (at the fee itself: nothing)
  assert.equal(neededArrival7(t), 2_438_010n);
  assert.equal(neededArrival7({ breakdown: {} }), null);
});

test('termsLines and neededArrival7 with a network fee the relayer pays: shown with its worth, out of the fee and of what must arrive', () => {
  const m = circleM();
  const floor = pinnedNetworkFloor(PINNED);
  const t = prepFor(m, { covered: true, recentCost: 646_355n }).terms;
  const rows = Object.fromEntries(termsLines(t, 'USDC', { floor }).rows);
  assert.match(rows['Network fee'], /^0\.0807944 XLM quoted, worth 0\.0096954 USDC, paid by the relayer and not part of the fee; 1\.25 x the median fee/);
  assert.equal(rows.Fee, '0.242 USDC = advance + service fee');
  assert.equal(neededArrival7(t), 2_420_010n);
  // a refused one: what is missing does not include it either
  const small = { ...t, arrival7: '1000000', breakdown: { ...t.breakdown, shortfall7: '1420000' } };
  assert.match(Object.fromEntries(termsLines(small, 'USDC', { floor }).rows).Missing, /needs at least 0\.242001 USDC to arrive$/);
  // a flag that is not a boolean is never read as "covered"
  assert.throws(() => termsLines({ ...t, breakdown: { ...t.breakdown, networkFeeCovered: 'true' } }, 'USDC', { floor }), (e) => e.code === 'BadQuote');
  assert.equal(neededArrival7({ ...t, breakdown: { ...t.breakdown, networkFeeCovered: 'true' } }), null);
});

test('requoteText: the network fee and the fee, now and before (from the tab\'s own copy of the earlier terms)', () => {
  const m = circleM();
  const was = prepFor(m, { recentCost: 140_000n });
  const now = prepFor(m, { recentCost: 190_000n, ceiling: 210_000n });
  assert.equal(
    requoteText(now, was, 'USDC'),
    `Network costs rose: the network fee is now 0.021 XLM (was 0.0175), so the fee is now ${fmt7(now.terms.fee7)} USDC (was ${fmt7(was.terms.fee7)} USDC). Nothing was signed or sent by the relayer; sign the new terms to land.`,
  );
});

// ---------------------------------------------------------------- the re-quote loop (app.js passes the DOM callbacks)

/** A 409 Requote from the relayer, carrying a fresh prepare answer, as api() in app.js throws it. */
const requoteError = (fresh) => Object.assign(new Error('Network costs rose'), { code: 'Requote', ...fresh });
const measured = (cap, m = 135_552n) => ({ cap, basis: 'measured', source: 'public-rpc', measured: m, note: 'measured' });

test('requoteDecision: asks only for a re-quote within the cap of its last measurement; refuses past MAX_REQUOTES, above the cap, or without terms', () => {
  const m = circleM();
  const was = prepFor(m, { recentCost: 140_000n }); // 175,000
  const within = prepFor(m, { recentCost: 160_000n }); // 200,000
  const above = prepFor(m, { recentCost: 170_000n }); // 212,500
  assert.equal(MAX_REQUOTES, 2);
  // within the measured cap: ask, with the old and new terms and what the tab measured
  let d = requoteDecision({ e: requoteError(within), was, requotes: 0, lastCheck: measured(MEASURED_CAP), asset: 'USDC' });
  assert.equal(d.action, 'ask');
  assert.equal(d.text, `${requoteText(within, was, 'USDC')} This tab measured the landing at 0.0135552 XLM, so it accepts up to 0.0203167 XLM.`);
  // "was" is the tab's own copy of the earlier terms, never the relayer's echo of them
  const echo = { ...requoteError(within), requote: { attempt: 1, max: 2, was: { networkFeeStroops: '1', fee7: '1' } } };
  assert.match(requoteDecision({ e: echo, was, requotes: 0, lastCheck: measured(MEASURED_CAP), asset: 'USDC' }).text, /\(was 0\.0175\)/);
  // above it: refused with the numbers, not asked
  d = requoteDecision({ e: requoteError(above), was, requotes: 0, lastCheck: measured(MEASURED_CAP), asset: 'USDC' });
  assert.deepEqual([d.action, d.code, d.quoted, d.cap], ['refuse', 'NetworkFeeAboveCheck', 212_500n, MEASURED_CAP]);
  assert.equal(d.text, 'Network costs rose: the relayer re-quoted the network fee at 0.02125 XLM (was 0.0175 XLM), but this tab measured the landing at 0.0135552 XLM and accepts up to 0.0203167 XLM. Not asking you to sign: nothing was signed for the new terms.');
  // the relayer's own parts never raise the cap: a re-quote whose `ceiling` part says 5,000,000 is refused the same way
  const loud = prepFor(m, { recentCost: 800_000n, ceiling: 5_000_000n });
  assert.equal(requoteDecision({ e: requoteError(loud), was, requotes: 0, lastCheck: measured(MEASURED_CAP), asset: 'USDC' }).code, 'NetworkFeeAboveCheck');
  // a fallback cap: the same rule, and the text says it is a fallback and which one (refused and asked)
  const history = { cap: 204_058n, basis: 'history', source: 'horizon-history', measured: null };
  d = requoteDecision({ e: requoteError(above), was, requotes: 0, lastCheck: history, asset: 'USDC' });
  assert.equal(d.text, "Network costs rose: the relayer re-quoted the network fee at 0.02125 XLM (was 0.0175 XLM), but this tab could not reach the public RPC and falls back to the relayer's public landings and accepts up to 0.0204058 XLM. Not asking you to sign: nothing was signed for the new terms.");
  d = requoteDecision({ e: requoteError(within), was, requotes: 0, lastCheck: history, asset: 'USDC' });
  assert.equal(d.text, `${requoteText(within, was, 'USDC')} This tab could not reach the public RPC and falls back to the relayer's public landings, so it accepts up to 0.0204058 XLM.`);
  const earlier = { cap: 242_585n, basis: 'measured', source: 'earlier-measurement', measured: 161_831n, resourceFee: 161_508n };
  d = requoteDecision({ e: requoteError(within), was, requotes: 0, lastCheck: earlier, asset: 'USDC' });
  assert.equal(d.text, `${requoteText(within, was, 'USDC')} This tab could not reach the public RPC and falls back to its earlier measurement of this landing, 0.0161831 XLM, so it accepts up to 0.0242585 XLM.`);
  d = requoteDecision({ e: requoteError(loud), was, requotes: 0, lastCheck: earlier, asset: 'USDC' });
  assert.deepEqual([d.action, d.code, d.cap], ['refuse', 'NetworkFeeAboveCheck', 242_585n]);
  assert.match(d.text, /but this tab could not reach the public RPC and falls back to its earlier measurement of this landing, 0\.0161831 XLM and accepts up to 0\.0242585 XLM\. Not asking/);
  // a re-measure that gave nothing: the signing measurement, said so
  d = requoteDecision({ e: requoteError(within), was, requotes: 0, lastCheck: { ...measured(MEASURED_CAP), notRemeasured: true }, asset: 'USDC' });
  assert.equal(d.text, `${requoteText(within, was, 'USDC')} This tab could not measure the landing again and falls back to its measurement from signing, 0.0135552 XLM, so it accepts up to 0.0203167 XLM.`);
  // at the limit: refused whatever the terms
  for (const requotes of [MAX_REQUOTES, MAX_REQUOTES + 1]) {
    d = requoteDecision({ e: requoteError(within), was, requotes, lastCheck: measured(MEASURED_CAP), asset: 'USDC' });
    assert.deepEqual([d.action, d.code], ['refuse', 'TooManyRequotes']);
  }
  assert.equal(requoteDecision({ e: requoteError(within), was, requotes: MAX_REQUOTES - 1, lastCheck: measured(MEASURED_CAP), asset: 'USDC' }).action, 'ask');
  // a re-quote without a session, an entry or a network fee: nothing to sign
  for (const broken of [{ ...within, session: undefined }, { ...within, entryXdr: undefined }, { ...within, terms: { breakdown: {} } }, {}]) {
    assert.deepEqual(requoteDecision({ e: requoteError(broken), was, requotes: 0, lastCheck: measured(MEASURED_CAP), asset: 'USDC' }).code, 'BadRequote');
  }
});

test('requoteDecision: a re-quote that leaves the fee as it was (the relayer pays the network fee) is signed without asking, with one true line; every bound stays', () => {
  const m = circleM();
  const was = prepFor(m, { covered: true, recentCost: 140_000n }); // 175,000
  const within = prepFor(m, { covered: true, recentCost: 160_000n }); // 200,000
  assert.equal(within.terms.fee7, was.terms.fee7);
  const decide = (e, over = {}) => requoteDecision({ e: requoteError(e), was, requotes: 0, lastCheck: measured(MEASURED_CAP), asset: 'USDC', ...over });
  let d = decide(within);
  assert.deepEqual([d.action, d.quoted, d.was, d.cap], ['sign', 200_000n, 175_000n, MEASURED_CAP]);
  assert.equal(d.text, 'Network costs rose: the network fee is now 0.02 XLM (was 0.0175 XLM), which the relayer pays; the fee stays 0.242 USDC.');
  assert.doesNotMatch(d.text, /higher|so the fee is now|sign the new terms/);
  // the tab's cap and the number of re-quotes hold all the same: what is signed may cost the relayer no more than measured
  d = decide(prepFor(m, { covered: true, recentCost: 170_000n }));
  assert.deepEqual([d.action, d.code], ['refuse', 'NetworkFeeAboveCheck']);
  assert.deepEqual([decide(within, { requotes: MAX_REQUOTES }).code, decide({ ...within, entryXdr: undefined }).code], ['TooManyRequotes', 'BadRequote']);
  assert.equal(decide({ ...within, terms: { ...within.terms, fee7: 'x' } }).code, 'BadRequote');
  d = decide({ ...within, terms: { ...within.terms, fee7: '2400000' } });
  assert.equal(d.action, 'sign');
  assert.match(d.text, /, which the relayer pays; new fee 0\.24 USDC, was 0\.242 USDC\.$/);
  // a higher fee is asked about, and not said to be the network fee's doing: the relayer pays that
  d = decide({ ...within, terms: { ...within.terms, fee7: '2420100' } });
  assert.deepEqual([d.action, d.title], ['ask', REQUOTE_TITLES.up]);
  assert.equal(d.text, 'Network costs rose: the network fee is now 0.02 XLM (was 0.0175 XLM), which the relayer pays; new fee 0.24201 USDC, was 0.242 USDC. Nothing was signed or sent by the relayer; sign the new terms to land. This tab measured the landing at 0.0135552 XLM, so it accepts up to 0.0203167 XLM.');
  // so is any other XLM advance, whatever the fee: less of it is worth less than what was signed
  d = decide(prepFor(m, { covered: true, recentCost: 160_000n, xlm: 5_000_000n }));
  assert.equal(d.action, 'ask');
  // the offer to pay the network fee withdrawn: refused, and not as something the network did
  for (const recentCost of [160_000n, 170_000n, 140_000n]) {
    d = decide(prepFor(m, { recentCost }));
    assert.deepEqual([d.action, d.code, d.title], ['refuse', 'BadRequote', REQUOTE_TITLES.refused]);
    assert.equal(d.text, 'The relayer re-quoted without paying the network fee, which it had offered to pay. Nothing was signed for the new terms.');
  }
  // down: the same words
  const low = prepFor(m, { covered: true, hint: 100_000n, session: 'low' });
  d = lowerDecision({ fresh: low, was, asset: 'USDC' });
  assert.deepEqual([d.action, d.text], ['sign', 'The network costs less right now; the fee stays 0.242 USDC.']);
  d = requoteOnMeasurement({ e: requoteError(prepFor(m, { covered: true, asked: 216_366n, session: 'up' })), fresh: low, was, lastCheck: measured(150_000n, 100_323n), asset: 'USDC' });
  assert.equal(d.action, 'sign');
  assert.match(d.text, /the network fee is 0\.0125323 XLM \(was 0\.0175 XLM\); the fee stays 0\.242 USDC\.$/);
});

test('requoteDecision: without a network fee the relayer pays, every upward re-quote is asked about, as before there was one', () => {
  const m = circleM();
  const was = prepFor(m, { recentCost: 140_000n });
  const decide = (e) => requoteDecision({ e: requoteError(e), was, requotes: 0, lastCheck: measured(MEASURED_CAP), asset: 'USDC' });
  // less XLM for a smaller fee, and a fee that did not move
  const cut = prepFor(m, { recentCost: 160_000n, xlm: 5_000_000n });
  assert.ok(BigInt(cut.terms.fee7) < BigInt(was.terms.fee7));
  const same = prepFor(m, { recentCost: 160_000n });
  same.terms.fee7 = was.terms.fee7;
  for (const e of [cut, same]) assert.deepEqual([decide(e).action, decide(e).title], ['ask', REQUOTE_TITLES.up]);
});

test('landFlow: a 409 re-quote that cuts the XLM advance is confirmed by the visitor, also when the relayer pays the network fee', async () => {
  const m = circleM();
  for (const covered of [false, true]) {
    let asked = 0;
    let submits = 0;
    const out = await landFlow({
      m, config: config(), kp, pinned: PINNED,
      fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: publicRpc().fetchImpl,
      priceCheck: async () => ({ checked: false, note: '' }),
      reviewFirst: async () => true,
      confirm: async () => (asked++, false),
      api: async (path) => {
        if (path === LAND_PATHS.prepare) return prepFor(m, { covered, recentCost: 140_000n });
        submits++;
        throw requoteError(prepFor(m, { covered, recentCost: 160_000n, xlm: 5_000_000n, session: 'up' }));
      },
    });
    assert.deepEqual([out.stopped, asked, submits], [true, 1, 1]);
  }
});

test('landWithRequotes: an unchanged fee is signed again without a question, told once per re-quote, and still at most MAX_REQUOTES times', async () => {
  const m = circleM();
  const at = (recentCost, session) => prepFor(m, { covered: true, recentCost, session });
  const run = (answers) => {
    const log = [];
    let i = 0;
    const out = landWithRequotes({
      prep: at(140_000n, 'a'),
      asset: 'USDC',
      sign: async (p, round) => {
        log.push(`sign ${p.session}`);
        return { signedEntryXdr: `entry-${round}`, feeCheck: measured(MEASURED_CAP) };
      },
      submit: async (p) => {
        log.push(`submit ${p.session}`);
        const a = answers[i++];
        if (a instanceof Error) throw a;
        return a;
      },
      ask: async () => assert.fail('there is no higher fee to approve'),
      lowered: (d) => log.push(d.text),
    });
    return { log, out };
  };
  const done = { hash: 'ef'.repeat(32), ledger: 5002 };
  let r = run([requoteError(at(150_000n, 'b')), requoteError(at(160_000n, 'c')), done]);
  const out = await r.out;
  assert.deepEqual([out.landed, out.requotes, out.down, out.rounds.length], [done, 2, 0, 3]);
  assert.deepEqual(r.log, [
    'sign a',
    'submit a',
    'Network costs rose: the network fee is now 0.01875 XLM (was 0.0175 XLM), which the relayer pays; the fee stays 0.242 USDC.',
    'sign b',
    'submit b',
    'Network costs rose: the network fee is now 0.02 XLM (was 0.01875 XLM), which the relayer pays; the fee stays 0.242 USDC.',
    'sign c',
    'submit c',
  ]);
  r = run([requoteError(at(150_000n, 'b')), requoteError(at(160_000n, 'c')), requoteError(at(161_000n, 'd'))]);
  await assert.rejects(r.out, (e) => e.code === 'TooManyRequotes');
  assert.ok(!r.log.includes('sign d'));
});

/** Drives landWithRequotes with a scripted relayer; records every call in order. */
function loop({ answers, caps = [], askAnswer = true }) {
  const log = [];
  let i = 0;
  return {
    log,
    run: (prep) =>
      landWithRequotes({
        prep,
        asset: 'USDC',
        sign: async (p, round) => {
          log.push(['sign', round, p.terms.breakdown.networkFeeStroops]);
          return { signedEntryXdr: `entry-${round}`, feeCheck: measured(caps[round] ?? MEASURED_CAP) };
        },
        submit: async (p, signed, round) => {
          log.push(['submit', round, signed.signedEntryXdr]);
          const a = answers[i++];
          if (a instanceof Error) throw a;
          return a;
        },
        ask: async (d) => {
          log.push(['ask', d.quoted]);
          return typeof askAnswer === 'function' ? askAnswer(d) : askAnswer;
        },
      }),
  };
}

test('remeasureLanding: the released entry measured again on the public RPC (cap from the fresh cost), or null when there is none', async () => {
  const r = rehearsalM();
  const prep = prepFor(r, { recentCost: 136_039n });
  const rpc = publicRpc();
  const signed = await sign(r, prep, { rpc });
  rpc.cost(() => 200_000); // the landing costs more now
  const again = await remeasureLanding({ m: r, signed, kp, pinned: PINNED, rpcFetch: rpc.fetchImpl });
  assert.deepEqual([again.remeasured, again.source, again.resourceFee, again.measured, again.cap], [true, 'public-rpc', 200_000n, 200_323n, 300_323n]);
  assert.match(again.note, /^network cost measured again in this tab via the public RPC: 0\.0200323 XLM \(this tab accepts up to 0\.0300323 XLM/);
  // the simulated transaction is the pinned relayer's landing with the entry the tab released, nothing else
  const sim = rpc.calls.filter((c) => c.method === 'simulateTransaction').at(-1);
  const tx = TransactionBuilder.fromXDR(sim.tx, Networks.TESTNET);
  assert.equal(tx.source, RELAYER);
  assert.equal(tx.operations[0].auth.find((a) => a.credentials.type === 'sorobanCredentialsAddress').toXDR('base64'), signed.signedEntryXdr);
  // unreachable, or the entry would now fail: no fresh measurement (the old cap stands), never a throw
  rpc.down();
  assert.equal(await remeasureLanding({ m: r, signed, kp, pinned: PINNED, rpcFetch: rpc.fetchImpl }), null);
  const failing = publicRpc({ enforceError: 'HostError: Error(Contract, #107)' });
  assert.equal(await remeasureLanding({ m: r, signed, kp, pinned: PINNED, rpcFetch: failing.fetchImpl }), null);
  // anything else (here an entry that is not one) is a fault in the tab, not a missing measurement: thrown
  await assert.rejects(remeasureLanding({ m: r, signed: { ...signed, signedEntryXdr: 'AAAA' }, kp, pinned: PINNED, rpcFetch: publicRpc().fetchImpl }), (e) => !['RpcUnreachable', 'RpcRefused', 'LandingWouldFail'].includes(e.name));
});

test('landWithRequotes: on a Requote the released entry is measured again and the decision uses that cap ("measured the landing again")', async () => {
  const m = circleM();
  const first = prepFor(m, { recentCost: 140_000n }); // 175,000
  const up = prepFor(m, { recentCost: 200_000n }); // 250,000: above MEASURED_CAP (203,167)
  const done = { hash: 'cd'.repeat(32), ledger: 5002 };
  const measuredAgain = [];
  const run = (fresh) =>
    landWithRequotes({
      prep: first,
      asset: 'USDC',
      sign: async (p, round) => ({ signedEntryXdr: `entry-${round}`, feeCheck: measured(MEASURED_CAP) }),
      submit: async (p, signed, round) => {
        const a = [requoteError(up), done][round];
        if (a instanceof Error) throw a;
        return a;
      },
      ask: async (d) => (measuredAgain.push(d), true),
      measure: async (p, signed, round) => (measuredAgain.push(['measure', round, signed.signedEntryXdr]), fresh),
    });
  // the fresh measurement (200,323: cap 300,323) covers 250,000: asked, signed, landed
  const out = await run({ ...measured(300_323n, 200_323n), remeasured: true });
  assert.deepEqual([out.landed, out.requotes, out.rounds[0].remeasured.cap], [done, 1, 300_323n]);
  assert.deepEqual(measuredAgain[0], ['measure', 0, 'entry-0']);
  assert.match(measuredAgain[1].text, /This tab measured the landing again at 0\.0200323 XLM, so it accepts up to 0\.0300323 XLM\.$/);
  // none (RPC down): the cap of the signing measurement stands and refuses without asking
  measuredAgain.length = 0;
  await assert.rejects(run(null), (e) => e.code === 'NetworkFeeAboveCheck' && e.cap === MEASURED_CAP && e.quoted === 250_000n);
  assert.deepEqual(measuredAgain, [['measure', 0, 'entry-0']]);
});

test('relayerApi: GET without a body, POST JSON with one; a non-2xx answer throws its own fields and status; no answer throws Offline', async () => {
  const seen = [];
  const api = relayerApi({
    base: 'http://relayer.test',
    fetchImpl: async (url, init) => {
      seen.push([url, init.method ?? 'GET', init.headers?.['content-type'] ?? null, init.body ?? null]);
      if (url.endsWith('/down')) throw new TypeError('fetch failed');
      if (url.endsWith('/submit')) return new Response(JSON.stringify({ error: 'network costs rose', code: 'Requote', session: 's2' }), { status: 409 });
      if (url.endsWith('/broken')) return new Response('not json', { status: 502 });
      return new Response(JSON.stringify({ ok: 1 }), { status: 200 });
    },
  });
  assert.deepEqual(await api('/api/config'), { ok: 1 });
  assert.deepEqual(await api('/api/land/prepare', { a: 1 }), { ok: 1 });
  await assert.rejects(api('/api/land/submit', {}), (e) => e.message === 'network costs rose' && e.code === 'Requote' && e.session === 's2' && e.status === 409);
  await assert.rejects(api('/broken'), (e) => e.message === 'HTTP 502' && e.status === 502);
  await assert.rejects(api('/down'), (e) => e.code === 'Offline' && /cannot reach the relayer \(fetch failed\)/.test(e.message));
  assert.deepEqual(seen.slice(0, 2), [
    ['http://relayer.test/api/config', 'GET', null, null],
    ['http://relayer.test/api/land/prepare', 'POST', 'application/json', '{"a":1}'],
  ]);
  assert.deepEqual(LAND_PATHS, { prepare: '/api/land/prepare', submit: '/api/land/submit', requote: '/api/land/requote' });
});

test("app.js only draws the landing: the flow (prepare, sign, measure, re-quote, submit) is landFlow's, called with the relayer's API and the dialog", async () => {
  const src = readFileSync(new URL('../../../apps/web/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\/api\/land\//); // every landing call goes through landFlow (LAND_PATHS)
  assert.doesNotMatch(src, /\b(signForLanding|landWithRequotes|remeasureLanding|checkMarketPrice)\b/);
  assert.match(src, /const api = relayerApi\(\{ fetchImpl: globalThis\.fetch\.bind\(globalThis\) \}\);/);
  assert.equal(typeof landFlow, 'function');
});

/** app.js's own function `name`, as source (from its declaration to its closing brace). */
function appFunction(name) {
  const src = readFileSync(new URL('../../../apps/web/app.js', import.meta.url), 'utf8');
  const at = src.indexOf(`function ${name}(`);
  assert.ok(at > 0, `app.js defines ${name}`);
  const start = src.lastIndexOf('\n', at) + 1;
  let i = src.indexOf('{', src.indexOf(')', at));
  for (let depth = 0; ; i++) {
    if (src[i] === '{') depth++;
    if (src[i] === '}' && --depth === 0) break;
  }
  return src.slice(start, i + 1);
}

/**
 * Runs app.js's landMessage against stubs: `landFlow(opts)` is the test's, every DOM helper records what it
 * draws. Returns { opts (what app.js passed to landFlow), steps, statuses, effects, asked }.
 */
async function runLandMessage(flow, { m = rehearsalM() } = {}) {
  const names = ['state', 'updateButtons', 'setStatus', 'assetCode', 'PINNED', 'step', 'landFlow', 'api', 'askToSignAgain', 'termsView', 'EXPOSED_WARNING', 'short', 'fmt7', 'link', '$', 'showEffects', 'neededArrival7', 'refusalNote', 'refreshAccount'];
  const make = new Function(...names, `${appFunction('landMessage')}\nreturn landMessage;`);
  const steps = [];
  const statuses = [];
  const effects = [];
  const asked = [];
  let opts = null;
  const appState = { busy: false, config: config(), kp, message: m };
  const appApi = async () => assert.fail('the API is landFlow\'s to call');
  const step = (title, detail = '', kind = 'wait') => {
    const st = { title, detail, kind, updates: [] };
    steps.push(st);
    return (k, t, ...d) => st.updates.push([k, t, ...d]);
  };
  const landMessage = make(
    appState,
    () => {},
    (text, kind = '') => statuses.push([text, kind]),
    (a) => a.split(':')[0],
    PINNED,
    step,
    async (o) => {
      opts = o;
      return flow(o);
    },
    appApi,
    (update, title, ...detail) => (asked.push([title, ...detail]), Promise.resolve(true)),
    (t) => [`terms ${t.fee7}`],
    'anyone can submit this message; land it now',
    (x) => x,
    fmt7,
    (href, text) => `link(${href}, ${text})`,
    () => ({ hidden: false }),
    async (hash, instance) => effects.push([hash, instance]),
    neededArrival7,
    refusalNote,
    async () => {},
  );
  await landMessage(m);
  return { opts, steps, statuses, effects, asked, appState, appApi, m };
}

test("app.js's landMessage hands landFlow exactly the page's own options and draws its outcome (landed, stopped, refused, lowered)", async () => {
  const realFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (u) => (fetched.push(String(u)), new Response('{}'));
  try {
    const done = { landed: { hash: 'ab'.repeat(32), ledger: 7001, explorer: 'https://x/tx' }, requotes: 0, down: 0, rounds: [] };
    const run = await runLandMessage(async (o) => {
      // the page's steps, drawn as landFlow calls them
      await o.ui.quoting();
      await o.ui.busy({ message: 'the rehearsal relayer has 30 landings to send before this one' }, 12);
      await o.ui.quoted({ terms: { fee7: '100' } });
      await o.ui.signing();
      await o.ui.lowered({ text: 'The network costs less right now; new fee 0.01, was 0.02.' }, { terms: { fee7: '99' } });
      assert.equal(await o.confirm({ text: 'Network costs rose: ...' }, { terms: { fee7: '98' } }), true);
      await o.ui.submitting();
      return done;
    });
    const { opts } = run;
    // exactly these options: nothing that overrides landFlow's own bounds, measurement or price check
    assert.deepEqual(Object.keys(opts).sort(), ['api', 'config', 'confirm', 'fetchImpl', 'kp', 'limits', 'm', 'pinned', 'reviewFirst', 'ui']);
    assert.equal(opts.m, run.m);
    assert.equal(opts.config, run.appState.config);
    assert.equal(opts.kp, kp);
    assert.equal(opts.pinned, PINNED);
    assert.equal(opts.api, run.appApi);
    await opts.fetchImpl('https://horizon.stellar.org/x'); // the page's own fetch, bound
    assert.deepEqual(fetched, ['https://horizon.stellar.org/x']);
    assert.deepEqual(Object.keys(opts.ui).sort(), ['busy', 'exposed', 'lowered', 'quoted', 'quoting', 'signed', 'signing', 'submitting']);
    // a 503 Busy at prepare is drawn on the quoting step (nothing signed, asked again), then the terms replace it
    const quoting = run.steps.find((st) => st.title === 'Relayer quotes the terms');
    assert.deepEqual(quoting.updates[0], ['wait', 'Relayer quotes the terms', 'the rehearsal relayer has 30 landings to send before this one. Nothing was signed; asking again in 12s…']);
    // the lower re-quote's one line replaces the signing step; the question shows the new terms
    const signing = run.steps.find((st) => st.title === 'Recipient signs in this browser');
    assert.deepEqual(signing.updates, [['ok', 'Re-quoted lower', 'The network costs less right now; new fee 0.01, was 0.02.', 'terms 99']]);
    assert.deepEqual(run.asked, [['Network costs rose', 'Network costs rose: ...', 'terms 98']]);
    assert.deepEqual(run.steps.at(-1).updates, [['ok', 'One transaction submitted', 'Ledger ', '7001', ' · ', `link(https://x/tx, ${'ab'.repeat(32)})`]]);
    assert.deepEqual(run.effects, [['ab'.repeat(32), 'rehearsal']]);
    assert.equal(run.statuses.at(-1)[1], 'good');
    assert.equal(run.appState.busy, false);
  } finally {
    globalThis.fetch = realFetch;
  }
  // stopped at a re-quote: said so, nothing landed, no effects read
  let run = await runLandMessage(async (o) => {
    await o.ui.quoting();
    return { stopped: true, text: 'Network costs rose: X.', requotes: 0, down: 0, rounds: [] };
  });
  assert.deepEqual(run.steps.at(-1).updates.at(-1), ['skip', 'Network costs rose', 'Network costs rose: X. Stopped: nothing was signed for the new terms.']);
  assert.deepEqual(run.statuses.at(-1), ['Not landed: you stopped at the new terms. Nothing was signed for them or sent.', 'muted']);
  assert.deepEqual(run.effects, []);
  assert.equal(run.appState.message, run.m); // still there to land again
  // refused in the tab: "nothing was signed or released" only when nothing was
  const refused = async (extra) => {
    const r = await runLandMessage(async (o) => {
      await o.ui.quoting();
      throw new WalletRefusal('NetworkFeeAboveCheck', 'the quoted network fee is above the cap', extra);
    });
    return r.steps.at(-1).updates.at(-1);
  };
  assert.deepEqual(await refused({ released: 0 }), ['fail', undefined, 'the quoted network fee is above the cap [NetworkFeeAboveCheck] Nothing was signed or released.']);
  assert.deepEqual((await refused({ released: 1 }))[2], 'the quoted network fee is above the cap [NetworkFeeAboveCheck] Nothing was released for these terms; the signed entry released before went to the relayer, which answered with a re-quote instead of landing it.');
  assert.deepEqual(await refused({ released: 1, requote: true }), ['skip', 'Network costs rose', 'the quoted network fee is above the cap [NetworkFeeAboveCheck]']);
  // the open-destination-caller warning is its own step
  run = await runLandMessage(async (o) => {
    await o.ui.exposed({});
    return { stopped: true, text: 'x', requotes: 0, down: 0, rounds: [] };
  });
  assert.deepEqual([run.steps[0].title, run.steps[0].kind], ['Open destination caller', 'skip']);
  assert.match(run.steps[0].detail, /^anyone can submit this message; land it now: Circle's transmitter accepts this message from any caller/);
});

test('requoteQuestion: "Sign the new terms" answers yes, "Stop" answers no, in that order; the first press decides', async () => {
  assert.deepEqual(REQUOTE_CHOICES.map((c) => [c.label, c.answer, c.primary]), [['Sign the new terms', true, true], ['Stop', false, false]]);
  assert.ok(Object.isFrozen(REQUOTE_CHOICES) && REQUOTE_CHOICES.every(Object.isFrozen));
  const press = async (label, then) => {
    let drawn;
    const answer = requoteQuestion((choices) => (drawn = choices));
    assert.deepEqual(drawn.map((c) => [c.label, c.primary]), [['Sign the new terms', true], ['Stop', false]]);
    drawn.find((c) => c.label === label).press();
    if (then) drawn.find((c) => c.label === then).press(); // too late: changes nothing
    return answer;
  };
  assert.equal(await press('Stop'), false);
  assert.equal(await press('Sign the new terms'), true);
  assert.equal(await press('Stop', 'Sign the new terms'), false);
  assert.equal(await press('Sign the new terms', 'Stop'), true);
});

test("app.js's re-quote dialog (askToSignAgain, run against a fake DOM): Stop resolves false, Sign the new terms resolves true, both buttons disabled after", async () => {
  const src = readFileSync(new URL('../../../apps/web/app.js', import.meta.url), 'utf8');
  const at = src.indexOf('function askToSignAgain(');
  assert.ok(at > 0, 'app.js defines askToSignAgain');
  let i = src.indexOf('{', at);
  for (let depth = 0; ; i++) {
    if (src[i] === '{') depth++;
    if (src[i] === '}' && --depth === 0) break;
  }
  const make = new Function('el', 'requoteQuestion', `${src.slice(at, i + 1)}\nreturn askToSignAgain;`);
  const el = (tag, attrs, ...children) => ({
    tag,
    attrs,
    children,
    disabled: false,
    listeners: [],
    addEventListener(type, f) {
      if (type === 'click') this.listeners.push(f);
    },
    click() {
      if (!this.disabled) for (const f of this.listeners) f();
    },
    focus() {
      this.focused = true;
    },
  });
  const run = async (label) => {
    let state;
    let drawn;
    const answer = make(el, requoteQuestion)((s, title, ...rest) => {
      state = s;
      drawn = rest.at(-1);
    }, 'Network costs rose', 'the new terms');
    const buttons = drawn.children;
    assert.deepEqual(buttons.map((b) => [b.children[0], b.attrs.class]), [['Sign the new terms', 'primary small'], ['Stop', 'ghost small']]);
    assert.equal(state, 'wait');
    assert.equal(buttons[0].focused, true);
    buttons.find((b) => b.children[0] === label).click();
    for (const b of buttons) b.click(); // disabled: nothing more happens
    return [await answer, buttons.map((b) => b.disabled)];
  };
  assert.deepEqual(await run('Stop'), [false, [true, true]]);
  assert.deepEqual(await run('Sign the new terms'), [true, [true, true]]);
});

test('landWithRequotes: signs the re-quoted terms only after a yes, at most MAX_REQUOTES times, and refuses above its cap without asking', async () => {
  const m = circleM();
  const first = prepFor(m, { recentCost: 140_000n });
  const second = prepFor(m, { recentCost: 150_000n });
  const third = prepFor(m, { recentCost: 160_000n });
  const fourth = prepFor(m, { recentCost: 162_000n });
  const done = { hash: 'ab'.repeat(32), ledger: 5001 };
  // one re-quote within the cap: asked before the second signature, then landed
  let l = loop({ answers: [requoteError(second), done] });
  let out = await l.run(first);
  assert.deepEqual([out.landed, out.requotes, out.rounds.length], [done, 1, 2]);
  assert.deepEqual(l.log, [['sign', 0, '175000'], ['submit', 0, 'entry-0'], ['ask', 187_500n], ['sign', 1, '187500'], ['submit', 1, 'entry-1']]);
  // a no: stopped, never signed again
  l = loop({ answers: [requoteError(second)], askAnswer: false });
  out = await l.run(first);
  assert.equal(out.stopped, true);
  assert.deepEqual(l.log.map((x) => x[0]), ['sign', 'submit', 'ask']);
  // anything but true (a closed dialog, undefined, 'yes') is a no
  for (const a of [undefined, 'yes', 1]) {
    l = loop({ answers: [requoteError(second)], askAnswer: () => a });
    assert.equal((await l.run(first)).stopped, true);
    assert.equal(l.log.filter((x) => x[0] === 'sign').length, 1);
  }
  // above the cap of the last measurement: refused with the numbers, never asked, never signed again
  l = loop({ answers: [requoteError(prepFor(m, { recentCost: 170_000n }))] });
  await assert.rejects(l.run(first), (e) => e instanceof WalletRefusal && e.code === 'NetworkFeeAboveCheck' && e.requote === true && e.quoted === 212_500n && e.cap === MEASURED_CAP && /Not asking you to sign/.test(e.message));
  assert.deepEqual(l.log.map((x) => x[0]), ['sign', 'submit']);
  // the cap is the latest measurement's: a re-signed round measured cheaper refuses what the first would have accepted
  l = loop({ answers: [requoteError(second), requoteError(third)], caps: [MEASURED_CAP, 190_000n] });
  await assert.rejects(l.run(first), (e) => e.code === 'NetworkFeeAboveCheck' && e.cap === 190_000n);
  assert.deepEqual(l.log.map((x) => x[0]), ['sign', 'submit', 'ask', 'sign', 'submit']);
  // two re-quotes asked and signed, the third refused without asking: MAX_REQUOTES
  l = loop({ answers: [requoteError(second), requoteError(third), requoteError(fourth)] });
  await assert.rejects(l.run(first), (e) => e instanceof WalletRefusal && e.code === 'TooManyRequotes' && /re-quoted 3 times, more than the 2/.test(e.message));
  assert.deepEqual(l.log.map((x) => x[0]), ['sign', 'submit', 'ask', 'sign', 'submit', 'ask', 'sign', 'submit']);
  assert.equal(l.log.filter((x) => x[0] === 'ask').length, MAX_REQUOTES);
  // other errors pass through untouched, nothing asked
  l = loop({ answers: [Object.assign(new Error('rate limited'), { code: 'RateLimited' })] });
  await assert.rejects(l.run(first), (e) => e.code === 'RateLimited');
  assert.deepEqual(l.log.map((x) => x[0]), ['sign', 'submit']);
  // a refusal while signing stops before anything is submitted
  await assert.rejects(
    landWithRequotes({ prep: first, asset: 'USDC', sign: async () => { throw new WalletRefusal('NetworkFeeAboveCheck', 'no'); }, submit: async () => assert.fail('submitted'), ask: async () => assert.fail('asked') }),
    (e) => e.code === 'NetworkFeeAboveCheck',
  );
});

test('landWithRequotes + signForLanding: a network whose cost rises 30x between landings still lands, measured in the tab, after one re-quote', async () => {
  const r = rehearsalM();
  // the last landings declared 136,039; the network now asks 30 x 135,229 = 4,056,870 (+ 323)
  const rpc = publicRpc({ enforceFee: 135_229 * 30 });
  const first = prepFor(r, { recentCost: 136_039n }); // 170,049: what the history says
  const asked = 4_057_193n;
  const second = prepFor(r, { recentCost: asked, minResourceFee: 30_000_000n }); // the relayer re-quotes ceil(1.25 x asked) = 5,071,492
  assert.equal(second.terms.breakdown.networkFeeStroops, '5071492');
  const submitted = [];
  const out = await landWithRequotes({
    prep: first,
    asset: 'TESTUSD',
    sign: (p) => signForLanding({ m: r, prep: p, config: config(), kp, pinned: PINNED, fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: rpc.fetchImpl }),
    submit: async (p, signed, round) => {
      submitted.push([round, p.terms.breakdown.networkFeeStroops, signed.feeCheck.cap]);
      if (round === 0) throw requoteError(second); // the relayer's enforcing simulation asked 4,057,193 > 170,049
      return { hash: 'cd'.repeat(32), ledger: 5002 };
    },
    ask: async (d) => {
      assert.match(d.text, /This tab measured the landing at 0\.4057193 XLM, so it accepts up to 0\.6085628 XLM\.$/);
      return true;
    },
  });
  assert.equal(out.requotes, 1);
  // both rounds measured at 30x: ceil(1.5 x 4,056,870) + 323, far above the history's 204,058
  const cap = 6_085_305n + 323n;
  assert.deepEqual(submitted, [[0, '170049', cap], [1, '5071492', cap]]);
  assert.match(out.rounds[1].feeCheck.note, /^network cost measured in this tab via the public RPC: 0\.4057193 XLM; quoted: 0\.5071492 XLM/);
  // without the measurement (the RPC down) the same re-quote is refused by the history cap, not asked
  rpc.down();
  await assert.rejects(
    landWithRequotes({
      prep: first,
      asset: 'TESTUSD',
      sign: (p) => signForLanding({ m: r, prep: p, config: config(), kp, pinned: PINNED, fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: rpc.fetchImpl }),
      submit: async () => {
        throw requoteError(second);
      },
      ask: async () => assert.fail('asked'),
    }),
    (e) => e.code === 'NetworkFeeAboveCheck' && e.cap === 204_058n,
  );
});

// ---------------------------------------------------------------- the price, checked in the tab

const BOOK = {
  bids: [{ price_r: { n: 131421880, d: 1109922303 }, price: '0.1184064', amount: '22.6376605' }],
  asks: [{ price_r: { n: 228282637, d: 1924995480 }, price: '0.1185887', amount: '42203.8351908' }],
  base: { asset_type: 'native' },
  counter: { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN' },
};

test('checkMarketPrice: one GET of the mainnet order book; refuses a price more than 5% above it; unreadable -> not checked, said so', async () => {
  const urls = [];
  const book = async (u, init) => {
    urls.push([String(u), init.signal instanceof AbortSignal]);
    return new Response(JSON.stringify(BOOK), { status: 200 });
  };
  const ok = await checkMarketPrice({ xlmUsd: '0.1200000', fetchImpl: book });
  assert.deepEqual([ok.checked, ok.market7, ok.note], [true, 1_184_976n, 'XLM price checked in this tab against the mainnet order book (0.1184976).']);
  assert.match(urls[0][0], /^https:\/\/horizon\.stellar\.org\/order_book\?selling_asset_type=native&buying_asset_type=credit_alphanum4&buying_asset_code=USDC&/);
  assert.equal(urls[0][1], true); // bounded by a timeout
  assert.equal((await checkMarketPrice({ xlmUsd: '0.1244224', fetchImpl: book })).checked, true); // exactly 5% above
  await assert.rejects(checkMarketPrice({ xlmUsd: '0.1244225', fetchImpl: book }), (e) => e instanceof WalletRefusal && e.code === 'PriceAboveMarket' && /more than 5% above the mainnet order book \(0\.1184976\)/.test(e.message));
  assert.equal((await checkMarketPrice({ xlmUsd: '0.0100000', fetchImpl: book })).checked, true); // below the market only costs the relayer
  const down = await checkMarketPrice({ xlmUsd: '0.12', fetchImpl: async () => { throw new DOMException('timed out', 'TimeoutError'); } });
  assert.deepEqual([down.checked, down.note], [false, 'XLM price not checked independently (timeout).']);
  assert.match((await checkMarketPrice({ xlmUsd: '0.12', fetchImpl: async () => new Response('', { status: 503 }) })).note, /not checked independently \(Horizon 503\)/);
});

// ---------------------------------------------------------------- quoted above the tab's measurement: re-quoted lower

/** The refusal signForLanding throws when the quote is above the cap of its own measurement. */
const aboveCheck = ({ quoted = 807_944n, resourceFee = 161_508n, source = 'public-rpc', requote } = {}) =>
  new WalletRefusal('NetworkFeeAboveCheck', `the quoted network fee ${quoted} stroops is above the cap`, { source, measured: resourceFee + 323n, resourceFee: source === 'public-rpc' ? resourceFee : null, quoted, cap: 242_585n, ...(requote ? { requote } : {}) });

test('lowerWanted: only a refusal from a measurement in this tab, with its resource fee, and only once per landing', () => {
  assert.equal(MAX_DOWN_REQUOTES, 1);
  assert.equal(lowerWanted({ e: aboveCheck(), down: 0 }), true);
  assert.equal(lowerWanted({ e: aboveCheck(), down: 1 }), false); // once
  assert.equal(lowerWanted({ e: aboveCheck(), down: 1, maxDown: 2 }), true);
  assert.equal(lowerWanted({ e: aboveCheck({ source: 'horizon-history' }), down: 0 }), false); // the RPC down: no measurement to give
  assert.equal(lowerWanted({ e: Object.assign(aboveCheck({ source: 'horizon-history' }), { resourceFee: 161_508n }), down: 0 }), false); // only a measurement made in this tab
  assert.equal(lowerWanted({ e: aboveCheck({ requote: true }), down: 0 }), false); // an upward re-quote above the cap stays refused
  assert.equal(lowerWanted({ e: Object.assign(aboveCheck(), { resourceFee: 0n }), down: 0 }), false);
  assert.equal(lowerWanted({ e: Object.assign(aboveCheck(), { resourceFee: 161_508 }), down: 0 }), false); // a number, not the measured bigint
  assert.equal(lowerWanted({ e: new WalletRefusal('BindMismatch', 'x', { source: 'public-rpc', resourceFee: 1n }), down: 0 }), false);
  assert.equal(lowerWanted({ e: Object.assign(new Error('x'), { code: 'NetworkFeeAboveCheck', source: 'public-rpc', resourceFee: 1n }), down: 0 }), false); // not a WalletRefusal
});

test('lowerDecision: signs only terms with a lower network fee and a fee no higher, and says so in one line', () => {
  const m = circleM();
  const was = prepFor(m, { recentCost: 646_355n }); // 807,944
  const fresh = prepFor(m, { hint: 161_508n, recentCost: 646_355n, session: 'def' }); // ceil(1.25 x 161,508) + 323
  assert.deepEqual([was.terms.breakdown.networkFeeStroops, fresh.terms.breakdown.networkFeeStroops, fresh.terms.breakdown.networkFeeParts.basis], ['807944', '202208', 'hint']);
  const d = lowerDecision({ fresh, was, asset: 'USDC' });
  assert.deepEqual([d.action, d.quoted, d.was], ['sign', 202_208n, 807_944n]);
  assert.equal(d.text, `The network costs less right now; new fee ${fmt7(fresh.terms.fee7)} USDC, was ${fmt7(was.terms.fee7)} USDC.`);
  assert.ok(BigInt(fresh.terms.fee7) < BigInt(was.terms.fee7));
  // not lower: the same network fee, a higher one, or a higher fee (another price) is refused, nothing signed
  const same = lowerDecision({ fresh: prepFor(m, { recentCost: 646_355n }), was, asset: 'USDC' });
  assert.deepEqual([same.action, same.code], ['refuse', 'NotLower']);
  assert.match(same.text, /^Asked for a lower quote, the relayer answered a network fee of 0\.0807944 XLM \(was 0\.0807944 XLM\)/);
  const dearer = { ...fresh, terms: { ...fresh.terms, fee7: String(BigInt(was.terms.fee7) + 1n) } };
  assert.equal(lowerDecision({ fresh: dearer, was, asset: 'USDC' }).code, 'NotLower');
  // no terms to sign
  for (const bad of [null, {}, { session: 'x' }, { session: 'x', entryXdr: 'e' }, { session: 'x', entryXdr: 'e', terms: { breakdown: { networkFeeStroops: 'lots' }, fee7: '1' } }]) {
    assert.equal(lowerDecision({ fresh: bad, was, asset: 'USDC' }).code, 'BadRequote');
  }
});

test('landWithRequotes: quoted above its measurement, the signature is dropped, the relayer re-quotes lower once, signed and measured again', async () => {
  const m = circleM();
  const high = prepFor(m, { recentCost: 646_355n }); // 807,944
  const low = prepFor(m, { hint: 161_508n, recentCost: 646_355n, session: 'def' }); // 202,208
  const done = { hash: 'cd'.repeat(32), ledger: 6001 };
  const run = ({ signs, answers = [done], down = [low], maxDown } = {}) => {
    const log = [];
    let i = 0;
    let j = 0;
    let k = 0;
    const p = landWithRequotes({
      prep: high,
      asset: 'USDC',
      ...(maxDown === undefined ? {} : { maxDown }),
      sign: async (pr, round) => {
        log.push(['sign', round, pr.session, pr.terms.breakdown.networkFeeStroops]);
        const x = signs[i++];
        if (x instanceof Error) throw x;
        return { signedEntryXdr: `entry-${round}`, feeCheck: measured(x) };
      },
      submit: async (pr, signed, round) => {
        log.push(['submit', round, pr.session, signed.signedEntryXdr]);
        const a = answers[j++];
        if (a instanceof Error) throw a;
        return a;
      },
      ask: async (d) => {
        log.push(['ask', d.quoted]);
        return true;
      },
      requoteDown: async (pr, resourceFee, round) => {
        log.push(['requoteDown', round, pr.session, resourceFee]);
        const x = down[k++];
        if (x instanceof Error) throw x;
        return x;
      },
      lowered: async (d, fresh) => log.push(['lowered', d.text, fresh.session]),
    });
    return { p, log };
  };
  // the first signature is refused in the tab (above 1.5 x its measurement), never submitted; re-quoted on
  // the measurement, signed again within the cap, landed: two signatures
  let r = run({ signs: [aboveCheck(), 242_585n] });
  let out = await r.p;
  assert.deepEqual([out.landed, out.requotes, out.down, out.rounds.length], [done, 0, 1, 2]);
  assert.deepEqual(r.log, [
    ['sign', 0, 'abc', '807944'],
    ['requoteDown', 0, 'abc', 161_508n],
    ['lowered', `The network costs less right now; new fee ${fmt7(low.terms.fee7)} USDC, was ${fmt7(high.terms.fee7)} USDC.`, 'def'],
    ['sign', 1, 'def', '202208'],
    ['submit', 1, 'def', 'entry-1'],
  ]);
  assert.equal(out.rounds[0].refusal.code, 'NetworkFeeAboveCheck');
  assert.equal(out.rounds[0].lowered.action, 'sign');
  // then an upward re-quote (the network moved): asked within the cap as before; 3 rounds, 2 sent
  const up = Object.assign(new Error('Network costs rose'), { code: 'Requote', ...prepFor(m, { recentCost: 180_000n, session: 'ghi' }) });
  r = run({ signs: [aboveCheck(), 300_000n, 300_000n], answers: [up, done] });
  out = await r.p;
  assert.deepEqual([out.requotes, out.down, r.log.map((x) => x[0])], [1, 1, ['sign', 'requoteDown', 'lowered', 'sign', 'submit', 'ask', 'sign', 'submit']]);
  // once per landing: the re-quoted terms measured above the cap again are refused, not re-quoted again
  r = run({ signs: [aboveCheck(), aboveCheck({ quoted: 202_208n, resourceFee: 100_000n })] });
  await assert.rejects(r.p, (e) => e instanceof WalletRefusal && e.code === 'NetworkFeeAboveCheck' && e.quoted === 202_208n);
  assert.deepEqual(r.log.map((x) => x[0]), ['sign', 'requoteDown', 'lowered', 'sign']);
  // maxDown 0, no requoteDown, or the history cap (public RPC down): the refusal stands as before
  r = run({ signs: [aboveCheck()], maxDown: 0 });
  await assert.rejects(r.p, (e) => e.code === 'NetworkFeeAboveCheck');
  assert.deepEqual(r.log.map((x) => x[0]), ['sign']);
  r = run({ signs: [aboveCheck({ source: 'horizon-history' })] });
  await assert.rejects(r.p, (e) => e.code === 'NetworkFeeAboveCheck');
  assert.deepEqual(r.log.map((x) => x[0]), ['sign']);
  await assert.rejects(
    landWithRequotes({ prep: high, asset: 'USDC', sign: async () => { throw aboveCheck(); }, submit: async () => assert.fail('submitted'), ask: async () => assert.fail('asked') }),
    (e) => e.code === 'NetworkFeeAboveCheck',
  );
  // the relayer refuses or fails: the refusal stands, with why; it answers higher terms: refused, nothing signed
  r = run({ signs: [aboveCheck()], down: [Object.assign(new Error('HTTP 409 not lower'), { code: 'NotLower' })] });
  await assert.rejects(r.p, (e) => e.code === 'NetworkFeeAboveCheck' && /asked for a lower quote, the relayer did not give one \(HTTP 409 not lower\)/.test(e.message) && e.resourceFee === 161_508n);
  r = run({ signs: [aboveCheck()], down: [prepFor(m, { recentCost: 700_000n, session: 'jkl' })] });
  await assert.rejects(r.p, (e) => e.code === 'NotLower' && e.requote === true && e.title === 'Lower quote refused');
  assert.deepEqual(r.log.map((x) => x[0]), ['sign', 'requoteDown']);
});

// ---------------------------------------------------------------- a re-quote above a fresh measurement: re-quoted on it

/** A fresh measurement of the released entry (remeasureLanding's answer) for resource fee `rf`. */
const fresh = (rf) => ({ ...measuredNetworkFeeCap({ measuredResourceFee: rf, floor: 150_000n }), source: 'public-rpc', remeasured: true, note: 'again' });

test('requoteOnMeasurement: lower terms on the fresh measurement are signed when they cost no more than those signed before, asked about otherwise; anything else is refused', () => {
  const r = rehearsalM();
  // the verifier's D3: quoted 175,000, the relayer's node then asked 216,366 (re-quoted 270,781), the tab measures 81,137 now
  const was = prepFor(r, { recentCost: 140_000n });
  const up = requoteError(prepFor(r, { asked: 216_366n, session: 'up' }));
  const low = prepFor(r, { hint: 81_137n, session: 'low' });
  assert.deepEqual([was, up, low].map((p) => p.terms.breakdown.networkFeeStroops), ['175000', '270781', '101745']);
  const c = fresh(81_137n);
  assert.deepEqual([c.cap, c.measured], [150_000n, 81_460n]);
  let d = requoteOnMeasurement({ e: up, fresh: low, was, lastCheck: c, asset: 'TESTUSD' });
  assert.deepEqual([d.action, d.quoted, d.was, d.cap], ['sign', 101_745n, 175_000n, 150_000n]);
  assert.equal(
    d.text,
    `The relayer re-quoted the network fee at 0.0270781 XLM on what its node asked, but this tab measured the landing again at 0.008146 XLM and accepts up to 0.015 XLM; re-quoted on that measurement, the network fee is 0.0101745 XLM (was 0.0175 XLM); new fee ${fmt7(low.terms.fee7)} TESTUSD, was ${fmt7(was.terms.fee7)} TESTUSD.`,
  );
  // the verifier's N3: quoted at the floor (150,000), the relayer's node asked 160,000 (re-quoted 200,323), the tab
  // measures 120,000 now (cap 180,323): 150,323 costs more than the floor quote signed first, so it is asked about
  const floorWas = prepFor(r);
  const up3 = requoteError(prepFor(r, { asked: 160_000n, session: 'up' }));
  const low3 = prepFor(r, { hint: 120_000n, session: 'low' });
  d = requoteOnMeasurement({ e: up3, fresh: low3, was: floorWas, lastCheck: fresh(120_000n), asset: 'TESTUSD' });
  assert.deepEqual([d.action, d.quoted, d.was, d.cap], ['ask', 150_323n, 150_000n, 180_323n]);
  assert.equal(
    d.text,
    `The relayer re-quoted the network fee at 0.0200323 XLM on what its node asked, but this tab measured the landing again at 0.0120323 XLM and accepts up to 0.0180323 XLM; re-quoted on that measurement, the network fee is 0.0150323 XLM (was 0.015 XLM), so the fee is now ${fmt7(low3.terms.fee7)} TESTUSD (was ${fmt7(floorWas.terms.fee7)} TESTUSD). Nothing was signed or sent by the relayer; sign the new terms to land.`,
  );
  // exactly the fee signed before: signed without asking
  const same = { ...low3, terms: { ...low3.terms, fee7: floorWas.terms.fee7 } };
  assert.equal(requoteOnMeasurement({ e: up3, fresh: same, was: floorWas, lastCheck: fresh(120_000n), asset: 'TESTUSD' }).action, 'sign');
  // exactly at the fresh cap: within it
  const atCap = { ...low3, terms: { ...low3.terms, breakdown: { ...low3.terms.breakdown, networkFeeStroops: '180323' } } };
  d = requoteOnMeasurement({ e: up3, fresh: atCap, was: floorWas, lastCheck: fresh(120_000n), asset: 'TESTUSD' });
  assert.deepEqual([d.action, d.quoted, d.cap], ['ask', 180_323n, 180_323n]);
  // still above the fresh cap (a relayer answering more than 1.25 x the measurement): refused, never asked
  d = requoteOnMeasurement({ e: up3, fresh: low3, was: floorWas, lastCheck: fresh(60_000n), asset: 'TESTUSD' });
  assert.deepEqual([d.action, d.code, d.quoted, d.cap], ['refuse', 'NetworkFeeAboveCheck', 150_323n, 150_000n]);
  assert.match(d.text, /re-quoted on that measurement, the network fee is 0\.0150323 XLM, still above\. Not asking you to sign/);
  // not below the 409's network fee, a higher fee than the 409's, or no terms: refused
  assert.deepEqual(Object.values(requoteOnMeasurement({ e: up3, fresh: up3, was: floorWas, lastCheck: fresh(120_000n), asset: 'TESTUSD' })).slice(0, 2), ['refuse', 'NotLower']);
  const dearer = { ...low3, terms: { ...low3.terms, fee7: String(BigInt(up3.terms.fee7) + 1n) } };
  assert.equal(requoteOnMeasurement({ e: up3, fresh: dearer, was: floorWas, lastCheck: fresh(120_000n), asset: 'TESTUSD' }).code, 'NotLower');
  assert.equal(requoteOnMeasurement({ e: up3, fresh: { session: 'x' }, was: floorWas, lastCheck: fresh(120_000n), asset: 'TESTUSD' }).code, 'BadRequote');
});

test('landWithRequotes: a 409 above the fresh measurement is re-quoted on it (once per landing) instead of refused; signed without asking when it costs no more', async () => {
  const r = rehearsalM();
  const first = prepFor(r, { recentCost: 140_000n }); // 175,000
  const up = requoteError(prepFor(r, { asked: 216_366n, session: 'up' })); // 270,781
  const low = prepFor(r, { hint: 81_137n, session: 'low' }); // 101,745
  const done = { hash: 'ef'.repeat(32), ledger: 7001 };
  const run = ({ answers = [up, done], again = [fresh(81_137n)], down = [low], askAnswer = true, maxDown, requoteDown = true } = {}) => {
    const log = [];
    let [i, j, k] = [0, 0, 0];
    const p = landWithRequotes({
      prep: first,
      asset: 'TESTUSD',
      ...(maxDown === undefined ? {} : { maxDown }),
      sign: async (pr, round) => {
        log.push(['sign', round, pr.session]);
        return { signedEntryXdr: `entry-${round}`, feeCheck: measured(MEASURED_CAP) };
      },
      submit: async (pr, signed, round) => {
        log.push(['submit', round, pr.session, signed.signedEntryXdr]);
        const a = answers[j++];
        if (a instanceof Error) throw a;
        return a;
      },
      measure: async (pr, signed, round) => {
        log.push(['measure', round, signed.signedEntryXdr]);
        return again[i++] ?? null;
      },
      ask: async (d, e) => {
        log.push(['ask', d.quoted, e.session]);
        return askAnswer;
      },
      ...(requoteDown
        ? {
            requoteDown: async (pr, resourceFee, round) => {
              log.push(['requoteDown', round, pr.session, resourceFee]);
              const x = down[k++];
              if (x instanceof Error) throw x;
              return x;
            },
          }
        : {}),
      lowered: async (d, f) => log.push(['lowered', d.action, f.session]),
    });
    return { p, log };
  };
  // D3: lower than what was signed: signed again without asking, one line, landed; one up and one down re-quote
  let x = run();
  let out = await x.p;
  assert.deepEqual([out.landed, out.requotes, out.down, out.rounds.length], [done, 1, 1, 2]);
  assert.deepEqual(x.log, [
    ['sign', 0, 'abc'],
    ['submit', 0, 'abc', 'entry-0'],
    ['measure', 0, 'entry-0'],
    ['requoteDown', 0, 'up', 81_137n], // on the 409's session, with the fresh measurement
    ['lowered', 'sign', 'low'],
    ['sign', 1, 'low'],
    ['submit', 1, 'low', 'entry-1'],
  ]);
  assert.deepEqual([out.rounds[0].remeasured.resourceFee, out.rounds[0].lowered.action, out.rounds[0].lowered.quoted], [81_137n, 'sign', 101_745n]);
  // dearer than what was signed (N3's shape): asked with the new terms; a no stops, nothing signed again
  const floorFirst = prepFor(r);
  const up3 = requoteError(prepFor(r, { asked: 160_000n, session: 'up' }));
  const low3 = prepFor(r, { hint: 120_000n, session: 'low' });
  for (const [answer, landed] of [[true, true], [false, false]]) {
    const log = [];
    const res = await landWithRequotes({
      prep: floorFirst,
      asset: 'TESTUSD',
      sign: async (pr, round) => (log.push(['sign', round, pr.session]), { signedEntryXdr: `e${round}`, feeCheck: measured(225_323n, 150_323n) }),
      submit: async (pr, s, round) => {
        log.push(['submit', round, pr.session]);
        if (round === 0) throw up3;
        return done;
      },
      measure: async () => fresh(120_000n),
      ask: async (d, e) => (log.push(['ask', d.quoted, e.session]), answer),
      requoteDown: async (pr, rf) => (log.push(['requoteDown', pr.session, rf]), low3),
      lowered: async () => log.push(['lowered']),
    });
    assert.equal(Boolean(res.landed), landed);
    assert.deepEqual(log.slice(0, 4), [['sign', 0, 'abc'], ['submit', 0, 'abc'], ['requoteDown', 'up', 120_000n], ['ask', 150_323n, 'low']]);
    if (landed) assert.deepEqual([res.requotes, res.down, log.slice(4)], [1, 1, [['sign', 1, 'low'], ['submit', 1, 'low']]]);
    else assert.deepEqual([res.stopped, res.title, res.requotes, res.down, log.length], [true, 'Network costs changed', 0, 1, 4]);
  }
  // once per landing: after a lower re-quote while signing, a 409 above the fresh cap is refused as before
  x = run({ maxDown: 0 });
  await assert.rejects(x.p, (e) => e.code === 'NetworkFeeAboveCheck' && e.requote === true && e.title === 'Network costs rose' && e.cap === 150_000n && e.quoted === 270_781n);
  assert.deepEqual(x.log.map((l) => l[0]), ['sign', 'submit', 'measure']);
  // no fresh measurement (the re-measure gave none): the signing cap stands, nothing asked for
  x = run({ again: [], answers: [requoteError(prepFor(r, { asked: 200_000n, session: 'up' }))] });
  await assert.rejects(x.p, (e) => e.code === 'NetworkFeeAboveCheck' && e.cap === MEASURED_CAP && /could not measure the landing again and falls back to its measurement from signing/.test(e.message));
  assert.deepEqual(x.log.map((l) => l[0]), ['sign', 'submit', 'measure']);
  // without a requoteDown (a caller that cannot ask) the refusal stands
  x = run({ requoteDown: false });
  await assert.rejects(x.p, (e) => e.code === 'NetworkFeeAboveCheck' && e.quoted === 270_781n);
  // the relayer gives none, answers higher terms, or terms still above the fresh cap: refused, nothing signed again
  x = run({ down: [Object.assign(new Error('this landing was already re-quoted lower'), { code: 'NoMoreRequotes' })] });
  await assert.rejects(x.p, (e) => e.code === 'NetworkFeeAboveCheck' && e.requote === true && e.title === 'Network costs rose' && /Asked for a quote on that measurement, the relayer did not give one \(this landing was already re-quoted lower\)\.$/.test(e.message));
  x = run({ down: [prepFor(r, { asked: 216_366n, session: 'same' })] });
  await assert.rejects(x.p, (e) => e.code === 'NotLower' && e.requote === true && e.title === 'Network costs changed');
  x = run({ down: [prepFor(r, { hint: 130_000n, session: 'still' })] }); // 162,823 > 150,000
  await assert.rejects(x.p, (e) => e.code === 'NetworkFeeAboveCheck' && e.quoted === 162_823n && e.cap === 150_000n && /still above/.test(e.message));
  assert.equal(x.log.filter((l) => l[0] === 'sign').length, 1);
  // past maxRequotes nothing is measured or lowered: TooManyRequotes
  const l2 = [];
  await assert.rejects(
    landWithRequotes({
      prep: first,
      asset: 'TESTUSD',
      maxRequotes: 0,
      sign: async () => ({ signedEntryXdr: 'e', feeCheck: measured(MEASURED_CAP) }),
      submit: async () => {
        throw up;
      },
      measure: async () => (l2.push('measure'), fresh(81_137n)),
      ask: async () => assert.fail('asked'),
      requoteDown: async () => assert.fail('lowered'),
    }),
    (e) => e.code === 'TooManyRequotes',
  );
  assert.deepEqual(l2, []);
  // only a fresh measurement on the public RPC with a resource fee is re-quoted on (measure is the caller's):
  // one from elsewhere or without a cost, and a 409 without terms (BadRequote), are refused as before
  for (const again of [{ ...fresh(81_137n), source: 'earlier-measurement' }, { ...fresh(81_137n), resourceFee: 0n }, { ...fresh(81_137n), resourceFee: null }]) {
    x = run({ again: [again] });
    await assert.rejects(x.p, (e) => e.code === 'NetworkFeeAboveCheck' && e.quoted === 270_781n);
    assert.deepEqual(x.log.map((l) => l[0]), ['sign', 'submit', 'measure']);
  }
  x = run({ answers: [Object.assign(new Error('re-quoted'), { code: 'Requote', terms: up.terms })] });
  await assert.rejects(x.p, (e) => e.code === 'BadRequote');
  assert.deepEqual(x.log.map((l) => l[0]), ['sign', 'submit', 'measure']);
});

test('remeasureLanding: an RPC that answers the simulation without a cost, or an expect the entry was not signed for, gives no fresh measurement (null)', async () => {
  const r = rehearsalM();
  const prep = prepFor(r, { recentCost: 136_039n });
  const rpc = publicRpc();
  const signed = await sign(r, prep, { rpc });
  // honest: measured again
  assert.equal((await remeasureLanding({ m: r, signed, kp, pinned: PINNED, rpcFetch: rpc.fetchImpl })).resourceFee, 135_229n);
  // an HTTP 5xx or a JSON-RPC error on the simulation (RpcRefused): null, not thrown
  for (const answer of [() => new Response('busy', { status: 503 }), () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'internal' } }))]) {
    assert.equal(await remeasureLanding({ m: r, signed, kp, pinned: PINNED, rpcFetch: async () => answer() }), null);
  }
  // the transaction is built from `expect`: one the entry was not signed for is refused by the host (the
  // invocation does not match the call), so that measurement never counts
  const tampered = { ...signed, expect: { ...signed.expect, fee: signed.expect.fee + 1n } };
  assert.equal(await remeasureLanding({ m: r, signed: tampered, kp, pinned: PINNED, rpcFetch: rpc.fetchImpl }), null);
  const net = publicRpc();
  await remeasureLanding({ m: r, signed: tampered, kp, pinned: PINNED, rpcFetch: net.fetchImpl });
  const tx = net.calls.at(-1);
  assert.equal(tx.method, 'simulateTransaction');
  const sim = await net.net.simulateTransaction(TransactionBuilder.fromXDR(tx.tx, Networks.TESTNET), undefined, 'enforce', { peek: true });
  assert.match(sim.error, /^HostError: Error\(Auth, InvalidAction\)/);
});

test("signForLanding: the public RPC unreachable after this tab measured the landing: capped at 1.5 x that earlier measurement, not the relayer's history", async () => {
  const m = rehearsalM();
  const rpc = publicRpc();
  rpc.down();
  // the relayer's history would accept up to 1.5 x 807,944 = 1,211,916; the tab measured this landing at 135,229 before
  const costly = horizonWith({ rehearsal: [807_944, 807_944, 807_944] });
  const run = (prep, earlierResourceFee, horizon = costly, rpcFetch = rpc.fetchImpl) => signForLanding({ m, prep, config: config(), kp, pinned: PINNED, fetchImpl: horizon.fetchImpl, rpcFetch, earlierResourceFee });
  const ok = await run(prepFor(m, { recentCost: 136_039n }), 135_229n);
  assert.deepEqual([ok.feeCheck.cap, ok.feeCheck.basis, ok.feeCheck.source, ok.feeCheck.measured, ok.feeCheck.resourceFee], [MEASURED_CAP, 'measured', 'earlier-measurement', 135_552n, 135_229n]);
  assert.equal(ok.feeCheck.note, "the public RPC could not be reached in this tab (fetch failed), so the network cost was not measured again; quoted: 0.0170049 XLM. Fallback: this tab's earlier measurement of this landing, 0.0135552 XLM (this tab accepts up to 0.0203167 XLM: 1.5 x the measured resource fee plus the inclusion fee and 1 KB of disk-read padding)");
  assert.equal(costly.calls.filter((u) => u.includes('/transactions')).length, 0); // the history is not read
  // what the history alone would accept (1,091,422) is refused; the refusal carries no measurement to re-quote on
  await assert.rejects(run(prepFor(m, { recentCost: 873_138n }), 135_229n), (e) => {
    assert.deepEqual([e.code, e.quoted, e.cap, e.source, e.measured, e.resourceFee], ['NetworkFeeAboveCheck', 1_091_422n, MEASURED_CAP, 'earlier-measurement', 135_552n, null]);
    assert.match(e.message, /from its earlier measurement of this landing \(0\.0135552 XLM; the public RPC could not be reached to measure it again\); the signature was not released$/);
    return true;
  });
  assert.equal((await run(prepFor(m, { recentCost: 873_138n }), null)).feeCheck.source, 'horizon-history'); // none earlier: the history
  // a small earlier measurement: the floor
  assert.deepEqual([(await run(prepFor(m), 1_000n)).feeCheck.cap, (await run(prepFor(m), 1_000n)).feeCheck.basis], [150_000n, 'floor']);
  // the RPC reachable: its fresh measurement decides, never the earlier one
  await assert.rejects(run(prepFor(m, { recentCost: 170_000n }), 10n ** 9n, costly, publicRpc().fetchImpl), (e) => e.code === 'NetworkFeeAboveCheck' && e.cap === MEASURED_CAP && e.source === 'public-rpc');
});

test('openDestinationCaller and refusalNote: the warning from the bytes; what a refusal left behind, in one sentence', () => {
  assert.equal(openDestinationCaller(circleMessageFor({ messageHex: circleMsg({ caller: ZERO32_HEX }), attestationHex: 'aa', recipient: ME, pinned: PINNED })), true);
  // the bytes decide, not a flag on the object
  assert.equal(openDestinationCaller({ ...circleMessageFor({ messageHex: circleMsg({ caller: ZERO32_HEX }), attestationHex: 'aa', recipient: ME, pinned: PINNED }), exposed: false }), true);
  assert.equal(openDestinationCaller({ ...circleM(), exposed: true }), false);
  assert.equal(openDestinationCaller(rehearsalM()), false);
  assert.equal(parseMessage(rehearsalM().messageHex).destinationCaller === ZERO32_HEX, true); // a rehearsal is open, but lands on the mock forwarder: no warning
  const refusal = (extra) => new WalletRefusal('NetworkFeeAboveCheck', 'x', extra);
  assert.equal(refusalNote(refusal({})), ' Nothing was signed or released.');
  assert.equal(refusalNote(refusal({ released: 0 })), ' Nothing was signed or released.');
  assert.equal(refusalNote(refusal({ released: 1 })), ' Nothing was released for these terms; the signed entry released before went to the relayer, which answered with a re-quote instead of landing it.');
  assert.equal(refusalNote(refusal({ released: 2 })), ' Nothing was released for these terms; the 2 signed entries released before went to the relayer, which answered with a re-quote instead of landing them.');
  assert.equal(refusalNote(refusal({ released: 1, requote: true })), ''); // a re-quote's refusal says it itself
  assert.equal(refusalNote(Object.assign(new Error('rate limited'), { code: 'RateLimited' })), ''); // the relayer's errors: their own text
});

test('landFlow: needs the API and the question before any call; passes its bounds; a refusal carries how many entries earlier rounds released', async () => {
  const r = rehearsalM();
  const first = prepFor(r, { recentCost: 140_000n }); // 175,000
  const up = prepFor(r, { asked: 140_000n, session: 'up' }); // 175,323: within the tab's cap of 203,167
  const calls = [];
  const api = (answers) => async (path, body) => {
    calls.push([path, body?.session ?? null]);
    const a = answers.shift();
    if (a instanceof Error) throw a;
    return a;
  };
  const rpc = publicRpc();
  const base = { m: r, config: config(), kp, pinned: PINNED, fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: rpc.fetchImpl, priceCheck: async () => ({ checked: false, note: '' }) };
  await assert.rejects(landFlow({ ...base, api: api([first]) }), (e) => e instanceof TypeError && /confirm/.test(e.message));
  await assert.rejects(landFlow({ ...base, confirm: async () => true }), (e) => e instanceof TypeError && /api/.test(e.message));
  assert.deepEqual(calls, []);
  // maxRequotes 0: the first 409 is refused without asking (TooManyRequotes), one entry released
  let asked = 0;
  await assert.rejects(landFlow({ ...base, api: api([first, requoteError(up)]), confirm: async () => (asked++, true), maxRequotes: 0 }), (e) => e.code === 'TooManyRequotes' && e.released === 1 && refusalNote(e) === '');
  assert.equal(asked, 0);
  // a refusal while signing the re-quoted terms (here the price check of that round): the note names the entry released before
  let n = 0;
  const priceCheck = async () => {
    if (++n === 2) throw new WalletRefusal('PriceAboveMarket', 'the price moved');
    return { checked: false, note: '' };
  };
  calls.length = 0;
  await assert.rejects(landFlow({ ...base, priceCheck, api: api([first, requoteError(up)]), confirm: async () => true }), (e) => e.code === 'PriceAboveMarket' && e.released === 1 && /released before went to the relayer/.test(refusalNote(e)));
  assert.deepEqual(calls.map((c) => c[0]), [LAND_PATHS.prepare, LAND_PATHS.submit]);
  // refused before the entry left the tab (here by the page itself as it shows the submit step): nothing released
  await assert.rejects(
    landFlow({ ...base, api: api([first]), confirm: async () => true, ui: { submitting: () => { throw new WalletRefusal('Cancelled', 'the visitor left'); } } }),
    (e) => e.code === 'Cancelled' && e.released === 0,
  );
  // refused at the first signing: nothing released
  await assert.rejects(landFlow({ ...base, priceCheck: async () => { throw new WalletRefusal('PriceAboveMarket', 'no'); }, api: api([first]), confirm: async () => true }), (e) => e.released === 0 && refusalNote(e) === ' Nothing was signed or released.');
});

test('landFlow: a 503 Busy at prepare (nothing signed) is asked again once after its short Retry-After, the page told first; a second one, or a long wait, is the answer', async () => {
  const r = rehearsalM();
  const first = prepFor(r, { recentCost: 140_000n });
  const busy = (retryAfterSec) => Object.assign(new Error('the rehearsal relayer has 60 landings to send before this one'), { status: 503, code: 'Busy', limit: 'queue', retryAfterSec });
  const calls = [];
  const api = (answers) => async (path, body) => {
    calls.push(path);
    const a = answers.shift();
    if (a instanceof Error) throw a;
    return a;
  };
  const rpc = publicRpc();
  const slept = [];
  const shown = [];
  const base = { m: r, config: config(), kp, pinned: PINNED, fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: rpc.fetchImpl, priceCheck: async () => ({ checked: false, note: '' }), confirm: async () => true, sleep: async (ms) => slept.push(ms), ui: { busy: (e, wait) => shown.push([e.code, wait]) } };
  // once: waited, asked again, landed
  const done = await landFlow({ ...base, api: api([busy(12), first, { hash: 'ab'.repeat(32), ledger: 7 }]) });
  assert.equal(done.landed.ledger, 7);
  assert.deepEqual([calls, slept, shown], [[LAND_PATHS.prepare, LAND_PATHS.prepare, LAND_PATHS.submit], [12_000], [['Busy', 12]]]);
  // twice: the second is the answer, nothing signed or released
  calls.length = 0;
  await assert.rejects(landFlow({ ...base, api: api([busy(5), busy(5)]) }), (e) => e.code === 'Busy' && e.status === 503 && !e.afterRelease);
  assert.deepEqual(calls, [LAND_PATHS.prepare, LAND_PATHS.prepare]);
  // a wait longer than BUSY_RETRY_MAX_SEC, or another 503: answered at once
  for (const e of [busy(BUSY_RETRY_MAX_SEC + 1), Object.assign(new Error('x'), { status: 503, code: 'RelayerLow', retryAfterSec: 5 })]) {
    calls.length = 0;
    await assert.rejects(landFlow({ ...base, api: api([e]) }), (x) => x === e);
    assert.deepEqual(calls, [LAND_PATHS.prepare]);
  }
  assert.equal(BUSY_RETRY_MAX_SEC, 30);
});

test('signForLanding: with one relayer account per instance, the recipient signs for the landing instance\'s own relayer, and the tab measures the transaction from that account', async () => {
  const R2 = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(14)).publicKey();
  const pinned = withRelayers(REAL_PINNED, RELAYER, R2);
  const net = fakeRpc({ deployments: { ...REAL_DEPLOYMENTS, relayer: RELAYER, landing: { ...REAL_DEPLOYMENTS.landing, relayer: RELAYER }, mock_rehearsal: { ...REAL_DEPLOYMENTS.mock_rehearsal, relayer: R2 } } });
  const rpc = fakePublicRpc(net);
  const cfg = { ...config(), instances: { circle: { ...config().instances.circle }, rehearsal: { ...config().instances.rehearsal, relayer: R2 } } };
  const m = rehearsalM();
  const prep = prepFor(m, { recentCost: 140_000n });
  prep.entryXdr = entryFor({ contract: pinned.instances.rehearsal.contract, token: pinned.instances.rehearsal.token, fee: prep.terms.fee7, xlm: 16_000_000n, relayer: R2 });
  const signed = await signForLanding({ m, prep, config: cfg, kp, pinned, fetchImpl: horizonWith(REAL_HISTORY, { relayer: R2 }).fetchImpl, rpcFetch: rpc.fetchImpl });
  assert.equal(signed.expect.relayer, R2);
  assert.equal(signed.feeCheck.source, 'public-rpc');
  const measured = TransactionBuilder.fromXDR(rpc.calls.find((c) => c.method === 'simulateTransaction').tx, PINNED.networkPassphrase);
  assert.equal(measured.source, R2);
  // an entry for the Circle-bound instance's relayer, on the rehearsal instance: refused before signing
  const wrong = { ...prep, entryXdr: entryFor({ contract: pinned.instances.rehearsal.contract, token: pinned.instances.rehearsal.token, fee: prep.terms.fee7, xlm: 16_000_000n, relayer: RELAYER }) };
  await assert.rejects(signForLanding({ m, prep: wrong, config: cfg, kp, pinned, fetchImpl: horizonWith(REAL_HISTORY, { relayer: R2 }).fetchImpl, rpcFetch: rpc.fetchImpl }), (e) => e instanceof AuthMismatchError);
  // a config that gives the rehearsal instance the Circle-bound relayer: refused, nothing read or signed
  await assert.rejects(signForLanding({ m, prep, config: config(), kp, pinned, fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: rpc.fetchImpl }), (e) => e instanceof WalletRefusal && e.code === 'ConfigMismatch' && /rehearsal\.relayer/.test(e.message));
  // the tab's history cap reads that instance's relayer's landings
  const h = horizonWith({ rehearsal: [140_000] }, { relayer: R2 });
  const c = await networkFeeCheck({ pinned, instance: 'rehearsal', fetchImpl: h.fetchImpl });
  assert.deepEqual([c.basis, c.landings], ['history', 1]);
  for (const url of h.calls) assert.ok(url.includes(`/accounts/${R2}/transactions`), url);
});

test("app.js's footer (A02): the limits as the relayer words them (limits.text), and each instance's relayer account", () => {
  const names = ['state', '$', 'el', 'link', 'explorer', 'short', 'contractItem', 'priceSourceText', 'PINNED', 'instanceRelayer'];
  const draw = (pinned, limits) => {
    let drawn = null;
    const el = (tag, attrs, ...kids) => kids.flat().filter((k) => k !== null && k !== undefined).join('');
    const make = new Function(...names, `${appFunction('footer')}\nreturn footer;`);
    const footer = make(
      { config: { ...config(), limits, price: null } },
      () => ({ replaceChildren: (...kids) => (drawn = kids.filter((k) => k !== null)) }),
      el,
      (href, text) => `[${text}](${href})`,
      (kind, id) => `x/${kind}/${id}`,
      (x) => x,
      (label, id) => `${label} ${id}`,
      () => '',
      pinned,
      (p, i) => p.instances[i].relayer ?? p.relayer,
    );
    footer();
    return drawn;
  };
  const text = '5 landings an hour per visitor (an IPv4 address, or an IPv6 /64), 10 per IPv6 /48, and 720 an hour per instance for everyone together';
  const two = withRelayers(REAL_PINNED, RELAYER, OTHER);
  const out = draw(two, { landingsPerHourPerIp: 5, text });
  assert.ok(out.some((x) => x.includes(`Limits: ${text}.`)), out.join('\n'));
  assert.ok(out.includes(`Relayer (Circle-bound) [${RELAYER}](x/account/${RELAYER})`));
  assert.ok(out.includes(`Relayer (rehearsal) [${OTHER}](x/account/${OTHER})`));
  // a relayer without the text (older): the count it gives; one account for both: one entry
  const old = draw(PINNED, { landingsPerHourPerIp: 5 });
  assert.ok(old.some((x) => x.includes('Limits: 5 landings per hour per visitor.')));
  assert.deepEqual(old.filter((x) => x.startsWith('Relayer')), [`Relayer [${RELAYER}](x/account/${RELAYER})`]);
});

test('the title of a re-quote question or refusal follows the direction: rose (a 409), changed (on this tab\'s measurement), lower', () => {
  assert.deepEqual(REQUOTE_TITLES, { up: 'Network costs rose', measured: 'Network costs changed', down: 'Re-quoted lower', downRefused: 'Lower quote refused', refused: 'New terms refused' });
  assert.ok(Object.isFrozen(REQUOTE_TITLES));
  const r = rehearsalM();
  const was = prepFor(r, { recentCost: 140_000n }); // 175,000
  // a 409: asked, or refused above the cap, past the bound, without terms: "rose"
  const within = requoteError(prepFor(r, { recentCost: 160_000n }));
  const above = requoteError(prepFor(r, { recentCost: 800_000n }));
  for (const d of [
    requoteDecision({ e: within, was, requotes: 0, lastCheck: measured(MEASURED_CAP), asset: 'TESTUSD' }),
    requoteDecision({ e: above, was, requotes: 0, lastCheck: measured(MEASURED_CAP), asset: 'TESTUSD' }),
    requoteDecision({ e: within, was, requotes: 2, lastCheck: measured(MEASURED_CAP), asset: 'TESTUSD' }),
    requoteDecision({ e: { session: 'x' }, was, requotes: 0, lastCheck: measured(MEASURED_CAP), asset: 'TESTUSD' }),
  ]) assert.equal(d.title, 'Network costs rose', d.code ?? d.action);
  // re-quoted on this tab's fresh measurement (the N3 numbers): asked, signed or refused: "changed"
  const floorWas = prepFor(r);
  const up3 = requoteError(prepFor(r, { asked: 160_000n, session: 'up' }));
  const low3 = prepFor(r, { hint: 120_000n, session: 'low' });
  const same = { ...low3, terms: { ...low3.terms, fee7: floorWas.terms.fee7 } };
  const outcomes = [
    requoteOnMeasurement({ e: up3, fresh: low3, was: floorWas, lastCheck: fresh(120_000n), asset: 'TESTUSD' }),
    requoteOnMeasurement({ e: up3, fresh: same, was: floorWas, lastCheck: fresh(120_000n), asset: 'TESTUSD' }),
    requoteOnMeasurement({ e: up3, fresh: low3, was: floorWas, lastCheck: fresh(60_000n), asset: 'TESTUSD' }),
    requoteOnMeasurement({ e: up3, fresh: up3, was: floorWas, lastCheck: fresh(120_000n), asset: 'TESTUSD' }),
  ];
  assert.deepEqual(outcomes.map((d) => [d.action, d.title]), [['ask', 'Network costs changed'], ['sign', 'Network costs changed'], ['refuse', 'Network costs changed'], ['refuse', 'Network costs changed']]);
  // a lower re-quote: "Re-quoted lower", or refused
  const lower = prepFor(r, { hint: 100_000n, session: 'low' });
  assert.deepEqual([lowerDecision({ fresh: lower, was, asset: 'TESTUSD' }).title, lowerDecision({ fresh: was, was, asset: 'TESTUSD' }).title], ['Re-quoted lower', 'Lower quote refused']);
});

test('refusalNote for the relayer\'s answers: after release, a 429, a 503 or `sent: false` says the entry went out and nothing was sent; anything else, or before release, says nothing', () => {
  const relayerError = (status, extra = {}) => Object.assign(new Error('x'), { status, ...extra });
  const sentNothing = ' The signed entry was released to the relayer, but nothing was sent: no transaction, so nothing moved and no fee was paid.';
  for (const e of [relayerError(429, { afterRelease: true }), relayerError(503, { afterRelease: true }), relayerError(400, { afterRelease: true, sent: false }), relayerError(409, { afterRelease: true, sent: false, code: 'SessionUsed' })]) {
    assert.equal(refusalNote(e), sentNothing, `${e.status}`);
  }
  // before anything was released (a 429 at prepare), or an answer that may have sent something (a failed or
  // unconfirmed transaction, a 400 that does not say), or no relayer answer at all: their own text only
  for (const e of [relayerError(429), relayerError(503), relayerError(422, { afterRelease: true, hash: 'ab' }), relayerError(504, { afterRelease: true }), relayerError(400, { afterRelease: true }), relayerError(400, { afterRelease: true, sent: true }), null, undefined]) {
    assert.equal(refusalNote(e), '', String(e?.status));
  }
});

test('landFlow: a relayer refusal of a released entry is marked (afterRelease, released) for refusalNote; one at prepare is not', async () => {
  const r = rehearsalM();
  const first = prepFor(r, { recentCost: 140_000n }); // 175,000
  const api = (answers) => async () => {
    const a = answers.shift();
    if (a instanceof Error) throw a;
    return a;
  };
  const rpc = publicRpc();
  const base = { m: r, config: config(), kp, pinned: PINNED, fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: rpc.fetchImpl, priceCheck: async () => ({ checked: false, note: '' }), confirm: async () => true };
  const limited = () => Object.assign(new Error('the relayer has sent 60 rehearsal landings in the last hour'), { code: 'RateLimited', status: 429, sent: false });
  // at submit: released, nothing sent
  const e = await landFlow({ ...base, api: api([first, limited()]) }).catch((x) => x);
  assert.deepEqual([e.code, e.status, e.afterRelease, e.released], ['RateLimited', 429, true, 1]);
  assert.match(refusalNote(e), /^ The signed entry was released to the relayer, but nothing was sent/);
  // at prepare: nothing released, nothing to add
  const p = await landFlow({ ...base, api: api([limited()]) }).catch((x) => x);
  assert.deepEqual([p.code, p.afterRelease, p.released], ['RateLimited', undefined, undefined]);
  assert.equal(refusalNote(p), '');
  // a 409 Requote is not a refusal: it goes on to the re-quote (here refused in the tab, past maxRequotes 0)
  const up = prepFor(r, { asked: 140_000n, session: 'up' });
  const q = await landFlow({ ...base, api: api([first, requoteError(up)]), maxRequotes: 0 }).catch((x) => x);
  assert.deepEqual([q.code, q.afterRelease, q.released], ['TooManyRequotes', undefined, 1]);
});

test("app.js titles the question and the outcome by the decision's direction, and adds the note for a relayer refusal after release", async () => {
  let run = await runLandMessage(async (o) => {
    await o.ui.quoting();
    assert.equal(await o.confirm({ text: 'The relayer re-quoted ...', title: 'Network costs changed' }, { terms: { fee7: '98' } }), true);
    await o.ui.lowered({ text: 'one line', title: 'Network costs changed' }, { terms: { fee7: '97' } });
    return { stopped: true, text: 'Changed: X.', title: 'Network costs changed', requotes: 1, down: 1, rounds: [] };
  });
  assert.deepEqual(run.asked, [['Network costs changed', 'The relayer re-quoted ...', 'terms 98']]);
  assert.deepEqual(run.steps.at(-1).updates.at(-2), ['ok', 'Network costs changed', 'one line', 'terms 97']);
  assert.deepEqual(run.steps.at(-1).updates.at(-1), ['skip', 'Network costs changed', 'Changed: X. Stopped: nothing was signed for the new terms.']);
  // a refusal of a re-quote carries its title
  run = await runLandMessage(async () => {
    throw new WalletRefusal('NetworkFeeAboveCheck', 'still above', { requote: true, title: 'Network costs changed', released: 2 });
  });
  assert.deepEqual(run.steps.at(-1).updates.at(-1), ['skip', 'Network costs changed', 'still above [NetworkFeeAboveCheck]']);
  // the relayer at its limit after the entry was released
  run = await runLandMessage(async () => {
    throw Object.assign(new Error('the relayer has sent 60 rehearsal landings in the last hour'), { code: 'RateLimited', status: 429, afterRelease: true, released: 1 });
  });
  assert.deepEqual(run.steps.at(-1).updates.at(-1), ['fail', undefined, 'the relayer has sent 60 rehearsal landings in the last hour [RateLimited] The signed entry was released to the relayer, but nothing was sent: no transaction, so nothing moved and no fee was paid.']);
});

test('first review needs an explicit yes and sees the net amount from the local message', async () => {
  const m = circleM();
  const prep = prepFor(m);
  for (const answer of [false, null, 'yes', 1, undefined, true]) {
    const events = [];
    const run = landFlow({
      m, config: config(), kp, pinned: PINNED,
      fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: publicRpc().fetchImpl,
      priceCheck: async () => ({ checked: false, note: '' }),
      confirm: async () => assert.fail('not a re-quote'),
      reviewFirst: async (r) => {
        events.push('review');
        assert.equal(r.net7 + r.fee7, m.parsed.arrival7);
        assert.equal(r.recipient, ME);
        assert.equal(r.nonce, m.parsed.nonce);
        assert.equal(r.asset, PINNED.instances.circle.asset);
        assert.ok(Object.isFrozen(r));
        return answer;
      },
      api: async (path) => {
        events.push(path);
        return path === LAND_PATHS.prepare ? prep : { ledger: 5001 };
      },
      ui: { signing: () => events.push('sign') },
    });
    if (answer === true) {
      assert.equal((await run).landed.ledger, 5001);
      assert.deepEqual(events, [LAND_PATHS.prepare, 'review', 'sign', LAND_PATHS.submit]);
    } else {
      await assert.rejects(run, (e) => e.code === 'ReviewCancelled' && e.released === 0);
      assert.deepEqual(events, [LAND_PATHS.prepare, 'review']);
    }
  }
});

test('an inconsistent receipt, including a one-unit difference, stops before review and before signing', async () => {
  const m = rehearsalM();
  const unexpected = () => assert.fail('no review, price check or signature');
  for (const change of [
    (p) => p.terms.net7++,
    (p) => p.terms.arrival7++,
    (p) => p.terms.fee7++,
    (p) => p.terms.breakdown.networkFee7++,
    (p) => { p.terms.breakdown.keep7 = '0'; },
    (p) => {
      const b = p.terms.breakdown;
      b.advanceValue7 = String(BigInt(b.advanceValue7) + 1n);
      b.margin7 = String(BigInt(b.margin7) - 1n);
    },
    (p) => { p.terms.breakdown.marginBps = '100'; },
    (p) => { p.validUntilLedger = 0; },
    (p) => { p.contract = OTHER; },
    (p) => { p.bind = '1'.repeat(64); },
    (p) => { p.terms.asset = PINNED.instances.circle.asset; },
    (p) => { p.terms.xlmAdvance = null; },
    (p) => { p.recipient = OTHER; },
  ]) {
    const prep = prepFor(m);
    change(prep);
    await assert.rejects(landFlow({
      m, config: config(), kp, pinned: PINNED, api: async () => prep, confirm: unexpected,
      reviewFirst: unexpected, priceCheck: unexpected, sign: unexpected,
    }), (e) => e.code === 'ReceiptMismatch' && e.released === 0);
  }
});

test('a receipt whose network fee the relayer pays: reviewed with that said, and refused when the total does not agree with it', async () => {
  const m = circleM();
  const run = (prep, reviewFirst) => landFlow({
    m, config: config(), kp, pinned: PINNED, api: async (path) => (path === LAND_PATHS.prepare ? prep : { ledger: 5001 }),
    fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: publicRpc().fetchImpl,
    priceCheck: async () => ({ checked: false, note: '' }), confirm: () => assert.fail('no re-quote'), reviewFirst,
  });
  let seen;
  const see = async (r) => {
    seen = r;
    return true;
  };
  assert.equal((await run(prepFor(m, { covered: true }), see)).landed.ledger, 5001);
  assert.deepEqual([seen.networkFeeCovered, seen.fee7, seen.networkFee7, seen.margin7], [true, 2_420_000n, 18_000n, 500_000n]);
  assert.equal(seen.net7, m.parsed.arrival7 - 2_420_000n);
  assert.equal((await run(prepFor(m), see)).landed.ledger, 5001);
  assert.deepEqual([seen.networkFeeCovered, seen.fee7], [false, 2_438_000n]);
  // either way the total and the flag must agree
  for (const [covered, change, code] of [
    [true, (t) => delete t.breakdown.networkFeeCovered, 'ReceiptMismatch'],
    [true, (t) => ((t.fee7 = '2438000'), (t.net7 = String(m.parsed.arrival7 - 2_438_000n))), 'ReceiptMismatch'],
    [true, (t) => (t.breakdown.networkFee7 = '0'), 'ReceiptMismatch'],
    [true, (t) => (t.breakdown.networkFeeCovered = 'true'), 'BadQuote'],
    [false, (t) => (t.breakdown.networkFeeCovered = true), 'ReceiptMismatch'],
  ]) {
    const prep = prepFor(m, { covered });
    change(prep.terms);
    await assert.rejects(run(prep, () => assert.fail('not shown')), (e) => e.code === code && e.released === 0, code);
  }
});

test('too small before signing and too small after a network re-price carry the local release count', async () => {
  const m = rehearsalM();
  for (const atPrepare of [true, false]) {
    const prep = prepFor(m, { recentCost: 140_000n });
    const err = Object.assign(new Error('arrival too small'), { code: 'ArrivalTooSmall', status: 422, released: 900 });
    let approvals = 0;
    await assert.rejects(landFlow({
      m, config: config(), kp, pinned: PINNED,
      fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: publicRpc().fetchImpl,
      priceCheck: async () => ({ checked: true, note: '' }),
      confirm: async () => assert.fail('no new terms were offered'),
      reviewFirst: async () => { approvals++; return true; },
      api: async (path) => {
        if (path === LAND_PATHS.prepare && !atPrepare) return prep;
        assert.equal(path, atPrepare ? LAND_PATHS.prepare : LAND_PATHS.submit);
        throw err;
      },
    }), (e) => e === err && e.released === (atPrepare ? 0 : 1));
    assert.equal(approvals, atPrepare ? 0 : 1);
  }
});

test('budget is pinned at entry, enforced on first terms, and blocks a higher re-quote before a second signature', async () => {
  const m = rehearsalM();
  const first = prepFor(m, { recentCost: 140_000n });
  const higher = prepFor(m, { asked: 140_000n, session: 'up' });
  const fee = BigInt(first.terms.fee7);
  const net = m.parsed.arrival7 - fee;
  assert.ok(BigInt(higher.terms.fee7) > fee);
  for (const [limits, released, code] of [
    [{ minNet7: net + 1n }, 0, 'BelowMinimum'], [{ maxFee7: fee - 1n }, 0, 'AboveFeeLimit'],
    [{ minNet7: net }, 1, 'BelowMinimum'], [{ maxFee7: fee }, 1, 'AboveFeeLimit'],
    [{ maxFeeBps: 0n }, 0, 'AboveFeeLimit'],
  ]) {
    let submits = 0;
    let signs = 0;
    const flow = landFlow({
      m, config: config(), kp, pinned: PINNED, limits,
      fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: publicRpc().fetchImpl,
      priceCheck: async () => ({ checked: false, note: '' }),
      confirm: async () => assert.fail('an unaffordable re-quote must never be offered'),
      reviewFirst: async () => {
        // Changing the original options after prepare cannot relax the budget.
        limits.minNet7 = 0n;
        limits.maxFee7 = m.parsed.arrival7;
        return true;
      },
      api: async (path) => {
        if (path === LAND_PATHS.prepare) return first;
        assert.equal(path, LAND_PATHS.submit);
        submits++;
        throw requoteError(higher);
      },
      ui: { signing: () => signs++ },
    });
    await assert.rejects(flow, (e) => e.code === code && e.released === released);
    assert.equal(submits, released);
    assert.equal(signs, released);
  }
});

test('signForLanding also enforces a caller budget without the web UI', async () => {
  const m = rehearsalM();
  const prep = prepFor(m);
  await assert.rejects(signForLanding({
    m, prep, config: config(), kp, pinned: PINNED, rpcFetch: publicRpc().fetchImpl,
    fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, limits: { maxFee7: BigInt(prep.terms.fee7) - 1n },
  }), (e) => e.code === 'AboveFeeLimit');
});

test('the authorized terms cannot change while review is open', async () => {
  const m = circleM();
  const prep = prepFor(m);
  const unexpected = () => assert.fail('changed terms require a new review');
  await assert.rejects(landFlow({
    m, kp, config: config(), pinned: PINNED, priceCheck: unexpected, confirm: unexpected, sign: unexpected,
    api: async () => prep, reviewFirst: async (r) => {
      assert.equal(r.validUntilLedger, prep.validUntilLedger);
      assert.equal(r.contract, prep.contract);
      assert.equal(r.relayer, RELAYER);
      prep.validUntilLedger -= 5;
      return true;
    },
  }), (e) => e.code === 'ReceiptMismatch' && e.released === 0);
});

test('explicit review: a lower price for the same landing goes on without a second review; a lower fee that changes anything else is reviewed again', async () => {
  const m = rehearsalM();
  // [the first quote's advance, the lower one's, the answer to a second review (null: none is asked)]
  for (const [before, after, answer] of [[16_000_000n, 16_000_000n, null], [6_000_000n, 1_000_000n, null], [6_000_000n, 6_500_000n, true], [6_000_000n, 6_500_000n, false]]) {
    const prep = prepFor(m, { recentCost: 900_000n, xlm: before });
    const lower = prepFor(m, { hint: 135_229n, session: 'lower', xlm: after });
    assert.ok(BigInt(lower.terms.fee7) < BigInt(prep.terms.fee7));
    const fees = [];
    const told = [];
    let sends = 0;
    const flow = landFlow({
      m, kp, config: config(), pinned: PINNED,
      fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: publicRpc().fetchImpl,
      priceCheck: async () => ({ checked: false, note: '' }),
      confirm: () => assert.fail('this is a downward revision'),
      api: async (path, body) => {
        if (path === LAND_PATHS.prepare) return prep;
        if (path === LAND_PATHS.requote) return lower;
        assert.equal(path, LAND_PATHS.submit);
        assert.equal(body.session, 'lower');
        sends++;
        return { ledger: 5001 };
      },
      reviewFirst: async (r, exposed, change) => {
        fees.push(r.fee7);
        assert.equal(exposed, false);
        assert.equal(change, fees.length === 1 ? undefined : 'lower');
        assert.equal(sends, 0);
        return fees.length === 1 || answer;
      },
      ui: { lowered: (d, fresh) => told.push(fresh.terms.fee7) },
    });
    if (answer !== false) assert.equal((await flow).landed.ledger, 5001);
    else await assert.rejects(flow, (e) => e.code === 'ReviewCancelled' && e.released === 0);
    assert.deepEqual(fees, answer === null ? [BigInt(prep.terms.fee7)] : [BigInt(prep.terms.fee7), BigInt(lower.terms.fee7)]);
    assert.deepEqual(told, [lower.terms.fee7]); // the page is told of the lower price either way
    assert.equal(sends, Number(answer !== false));
  }
});

test('an open destination caller is told before the quote is judged, and stays on the refusal: nobody is told to wait with that message', async () => {
  const open = circleMessageFor({ messageHex: circleMsg({ caller: ZERO32_HEX }), attestationHex: 'aa', recipient: ME, pinned: PINNED });
  const refusal = async (m, limits, prep = prepFor(m)) => {
    const told = [];
    let error = null;
    await assert.rejects(landFlow({
      m, kp, config: config(), pinned: PINNED, limits, api: async () => prep, confirm: assert.fail, sign: assert.fail,
      reviewFirst: async () => false,
      ui: { exposed: () => told.push('exposed'), quoted: () => told.push('quoted') },
    }), (e) => ((error = e), true));
    return [error.code, error.exposed, told];
  };
  assert.deepEqual(await refusal(open, { minNet7: open.parsed.arrival7 }), ['BelowMinimum', true, ['exposed']]);
  assert.deepEqual(await refusal(open, {}), ['ReviewCancelled', true, ['exposed', 'quoted']]);
  // the relayer's flag alone adds the warning too; without either there is none, and no mark on the refusal
  assert.deepEqual(await refusal(circleM(), { maxFee7: 1n }, { ...prepFor(circleM()), exposed: true }), ['AboveFeeLimit', true, ['exposed']]);
  assert.deepEqual(await refusal(circleM(), { maxFee7: 1n }), ['AboveFeeLimit', undefined, []]);
  // the relayer refuses to prepare it at all: the error says it is open too
  for (const code of ['ArrivalTooSmall', 'NetworkFeeTooHigh', 'RelayerLow', 'Busy']) {
    const refused = (m) => landFlow({
      m, kp, config: config(), pinned: PINNED, sleep: async () => {}, confirm: assert.fail, sign: assert.fail,
      api: async () => { throw Object.assign(new Error(code), { code, status: 503, retryAfterSec: 5 }); },
    });
    await assert.rejects(refused(open), (e) => e.code === code && e.exposed === true, code);
    await assert.rejects(refused(circleM()), (e) => e.code === code && e.exposed === undefined, code);
  }
});

test('limits: anything but the three it knows is refused before the relayer is asked, so a misspelt one is never no limit', async () => {
  const m = rehearsalM();
  for (const limits of [null, 'minNet7', [1n], { minNet: 1n }, { maxFee7: 1n, maxFeePercent: 2n }, { MaxFeeBps: 1n }]) {
    await assert.rejects(landFlow({ m, kp, config: config(), pinned: PINNED, limits, api: assert.fail, confirm: assert.fail }), (e) => e instanceof WalletRefusal && e.code === 'Integration' && /minNet7, maxFee7, maxFeeBps/.test(e.message));
    await assert.rejects(signForLanding({ m, prep: prepFor(m), config: config(), kp, pinned: PINNED, rpcFetch: publicRpc().fetchImpl, fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, limits }), (e) => e.code === 'Integration');
  }
});

test('every error that leaves landFlow after prepare says how many signed entries had gone to the relayer, a caller\'s own error included', async () => {
  const m = rehearsalM();
  const mine = () => Object.assign(new Error('my own'), { code: 'Mine' });
  for (const [stage, released] of [['review', 0], ['sign', 0], ['confirm', 1]]) {
    const at = (s) => { if (s === stage) throw mine(); };
    await assert.rejects(landFlow({
      m, kp, config: config(), pinned: PINNED,
      fetchImpl: horizonWith(REAL_HISTORY).fetchImpl, rpcFetch: publicRpc().fetchImpl,
      priceCheck: async () => { at('sign'); return { checked: false, note: '' }; },
      reviewFirst: async () => { at('review'); return true; },
      confirm: async () => { at('confirm'); return true; },
      api: async (path) => {
        if (path === LAND_PATHS.prepare) return prepFor(m, { recentCost: 140_000n });
        throw requoteError(prepFor(m, { asked: 140_000n, session: 'up' }));
      },
    }), (e) => e.code === 'Mine' && e.released === released, stage);
  }
});
