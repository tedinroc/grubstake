// "Sign first, send later" (offer.mjs) without a relayer: the quote's checks, the entry built and signed here, what a
// relayer accepts as an offer, which transfer fits it, and the delivery against the simulated ledger's land_presigned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Address, Keypair, Networks, StrKey, authorizeEntry, buildAuthorizationEntryPreimage, contract, nativeToScVal, rpc as sdkRpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { quoteLanding } from '../../../apps/relayer/fees.mjs';
import { fakeHorizon, fakeRpc, horizonTxRecord, landingRecord } from '../../../apps/relayer/test/fakes.mjs';
import { CIRCLE_ATT, DEPLOYMENTS, PINNED as SIM_PINNED, SIGN_FIRST, circleKp, circleMessageHex, rehearsalKp, signFirstPinned, withSignFirst } from '../../../apps/relayer/test/sim.mjs';
import { LandError, OFFER_ERRORS, assembleLanding, decodeContractError, enforceLanding, recipientSignatureValid } from '../src/land.mjs';
import { buildMessage, hex, parseMessage } from '../src/message.mjs';
import { MAINNET_USDC_ISSUER, networkFeeFloor } from '../src/quote.mjs';
import { PINNED as PUBLISHED } from '../src/testnet.mjs';
import { walletSigner } from '../src/wallet-signer.mjs';
import { WalletRefusal } from '../src/wallet.mjs';
import {
  OFFER_FIELDS,
  OFFER_LIFE_SLACK_LEDGERS,
  OFFER_MAX_LEDGERS,
  OFFER_MEASURED_STROOPS,
  OFFER_VALID_LEDGERS,
  ONE_CLICK_MIN_ARRIVAL7,
  OfferError,
  REHEARSAL_ARRIVAL7,
  askOffer,
  buildOfferEntry,
  checkTransfer,
  deliveryFromRecord,
  deliverySession,
  offerId,
  offerNetworkFee,
  offerNetworkFeeCap,
  offerPin,
  quoteChecks,
  readDelivery,
  signOffer,
  verifyOffer,
} from '../src/offer.mjs';

const PASS = Networks.TESTNET;
const PINNED = signFirstPinned();
const LATEST = 5_000;
const kp = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(31));
const ME = kp.publicKey();
const OTHER = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(32));
const RELAYER = { circle: circleKp.publicKey(), rehearsal: rehearsalKp.publicKey() };
const POLICY = { bps: '0', min7: '500000' };
const CAP = 300_000n;
const wire = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? String(x) : x)));

/** A relayer's quote as it arrives over the wire. */
function quoteFor({ instance = 'circle', recipient = ME, min7 = 250_000_000n, xlm7 = 16_000_000n, stroops = 100_000n, xlmUsd = '0.1200000', covered = false, latest = LATEST } = {}) {
  const pin = offerPin(PINNED, instance);
  const { q, breakdown } = quoteLanding({ arrival7: min7, xlmAdvance7: xlm7, price: { xlmUsd, source: 'env', fetchedAt: null, label: 'test' }, networkFeeStroops: stroops, networkFeeCovered: covered });
  return wire({
    v: 1, network: 'testnet', instance, contract: pin.contract, recipient, relayer: pin.relayer, asset: pin.asset,
    fee7: q.fee7, xlm7, minArrival7: min7, keep7: q.keep7, validUntilLedger: latest + OFFER_VALID_LEDGERS, latestLedger: latest,
    breakdown, price: breakdown.price, coversNetworkFee: covered,
  });
}
const checked = (over = {}, opts = {}) =>
  quoteChecks({ quote: quoteFor(over), pinned: PINNED, recipient: ME, latestLedger: LATEST, price: { market7: 1_200_000n }, caps: { networkFeeStroops: CAP }, policy: POLICY, ...opts });
const offerFor = (over = {}, opts = {}) => signOffer({ terms: checked(over, opts).terms, signer: kp });
const verify = (offer, opts = {}) => verifyOffer(offer, { pinned: PINNED, latestLedger: LATEST, ...opts });
const refusal = (code) => (e) => e instanceof WalletRefusal && e.code === code;
const refused = (code, field) => (e) => e instanceof OfferError && e.code === code && (field === undefined || e.field === field);

test('offerPin: the pinned contract with the token, forwarder and relayer of that instance; null while none is pinned', () => {
  for (const instance of ['circle', 'rehearsal']) {
    const pin = offerPin(PINNED, instance);
    assert.equal(pin.contract, SIGN_FIRST[instance]);
    assert.equal(pin.relayer, RELAYER[instance]);
    assert.equal(pin.token, PINNED.instances[instance].token);
    assert.equal(pin.forwarder, PINNED.instances[instance].forwarder);
  }
  assert.equal(offerPin({ ...PINNED, signFirst: null }, 'circle'), null);
  assert.equal(offerPin({ ...SIM_PINNED, signFirst: undefined }, 'circle'), null);
  assert.equal(offerPin({ ...PINNED, signFirst: { circle: null, rehearsal: SIGN_FIRST.rehearsal } }, 'circle'), null);
  assert.equal(offerPin(PINNED, 'mainnet'), null);
  assert.equal(offerPin(PINNED, '__proto__'), null);
});

test('the entry is land_presigned(relayer, fee, xlm, min) with trust and the repayment below it, spelled out by hand', async () => {
  const { terms } = checked();
  const e = buildOfferEntry(terms, { nonce: 42n });
  const call = (id, fn, args, subInvocations = []) =>
    new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({ contractAddress: new Address(id).toScAddress(), functionName: fn, args })),
      subInvocations,
    });
  const a = (g) => new Address(g).toScVal();
  const n = (v) => nativeToScVal(BigInt(v), { type: 'i128' });
  const usdc = PINNED.instances.circle.token;
  const want = call(SIGN_FIRST.circle, 'land_presigned', [a(RELAYER.circle), n(terms.fee7), n(16_000_000), n(250_000_000)], [
    call(usdc, 'trust', [a(ME)]),
    call(usdc, 'transfer', [a(ME), a(RELAYER.circle), n(terms.fee7)]),
  ]);
  assert.equal(e.rootInvocation.toXDR('base64'), want.toXDR('base64'));
  assert.equal(e.credentials.type, 'sorobanCredentialsAddressV2');
  assert.equal(e.credentials.addressV2.signatureExpirationLedger, LATEST + OFFER_VALID_LEDGERS);
  assert.equal(e.credentials.addressV2.signature.type, 'scvVoid');
  // the network's nonce is random: two signatures over the same terms are two offers
  assert.notEqual(buildOfferEntry(terms).credentials.addressV2.nonce, buildOfferEntry(terms).credentials.addressV2.nonce);
  const free = buildOfferEntry({ ...terms, fee7: '0' });
  assert.equal(free.rootInvocation.subInvocations.length, 1); // no transfer of nothing: the contract makes none
});

test('signOffer: the offer has exactly its fields, amounts as strings, the recipient\'s signature, and an id that is the entry\'s hash', async () => {
  const { terms, receipt } = checked();
  const offer = await signOffer({ terms, signer: kp });
  assert.deepEqual(Object.keys(offer), OFFER_FIELDS);
  assert.deepEqual({ ...offer, entryXdr: null }, {
    v: 1, network: 'testnet', instance: 'circle', contract: SIGN_FIRST.circle, recipient: ME, relayer: RELAYER.circle,
    fee7: String(receipt.fee7), xlm7: '16000000', minArrival7: '250000000', validUntilLedger: LATEST + OFFER_VALID_LEDGERS, entryXdr: null,
  });
  assert.ok(Object.isFrozen(offer));
  const c = verify(offer);
  assert.equal(c.id, createHash('sha256').update(Buffer.from(offer.entryXdr, 'base64')).digest('hex'));
  assert.equal(offerId(offer), c.id);
  assert.equal(c.keep7, 250_000_000n - receipt.fee7);
  assert.equal(receipt.keep7, c.keep7);
  assert.ok(recipientSignatureValid(c.entry, ME, PASS));
  assert.deepEqual(verify(JSON.parse(JSON.stringify(offer))).offer, offer); // as it comes back from localStorage or a request
  assert.ok(offer.entryXdr.length < 1_000, `${offer.entryXdr.length} characters`);
});

test('signOffer: a connected wallet signs the same offer; one that signs something else, or for another account, gives none', async () => {
  const { terms } = checked();
  const { signAuthEntry } = contract.basicNodeSigner(kp, PASS);
  const wallet = {
    getAddress: async () => ({ address: ME }),
    getNetworkDetails: async () => ({ networkPassphrase: PASS }),
    signAuthEntry,
  };
  const offer = await signOffer({ terms, signer: walletSigner({ wallet, address: ME }) });
  assert.equal(verify(offer).recipient, ME);

  const byOther = contract.basicNodeSigner(OTHER, PASS).signAuthEntry;
  await assert.rejects(signOffer({ terms, signer: walletSigner({ wallet: { ...wallet, signAuthEntry: async (e, o) => ({ signedAuthEntry: (await byOther(e, o)).signedAuthEntry }) }, address: ME }) }), refusal('WalletReply'));
  // a signature over a longer life than the terms'
  const longer = async (_e, o) => {
    const entry = buildOfferEntry({ ...terms, validUntilLedger: terms.validUntilLedger + 1 }, { nonce: 1n });
    return { signedAuthEntry: (await signAuthEntry(buildAuthorizationEntryPreimage(entry, terms.validUntilLedger + 1, PASS).toXDR('base64'), o)).signedAuthEntry };
  };
  await assert.rejects(signOffer({ terms, signer: walletSigner({ wallet: { ...wallet, signAuthEntry: longer }, address: ME }) }), refusal('WalletReply'));
  await assert.rejects(signOffer({ terms, signer: walletSigner({ wallet: { ...wallet, signAuthEntry: async () => ({ signedAuthEntry: null, error: { code: -4, message: 'no' } }) }, address: ME }) }), WalletRefusal);
  await assert.rejects(signOffer({ terms, signer: OTHER }), refusal('AnotherAddress'));
  await assert.rejects(signOffer({ terms, signer: null }), refusal('AnotherAddress'));
});

test('verifyOffer: any field changed after signing is refused, and named', async () => {
  const offer = await offerFor();
  const cases = [
    [{ v: 2 }, 'BadOffer', 'v'],
    [{ v: '1' }, 'BadOffer', 'v'],
    [{ network: 'mainnet' }, 'AnotherNetwork', 'network'],
    [{ instance: 'rehearsal' }, 'AnotherContract', 'contract'],
    [{ instance: 'other' }, 'BadOffer', 'instance'],
    [{ contract: SIGN_FIRST.rehearsal }, 'AnotherContract', 'contract'],
    [{ contract: PINNED.instances.circle.contract }, 'AnotherContract', 'contract'],
    [{ relayer: RELAYER.rehearsal }, 'AnotherRelayer', 'relayer'],
    [{ relayer: OTHER.publicKey() }, 'AnotherRelayer', 'relayer'],
    [{ recipient: OTHER.publicKey() }, 'EntryMismatch', 'rootInvocation'],
    [{ recipient: 'GABC' }, 'BadOffer', 'recipient'],
    [{ recipient: StrKey.encodeEd25519PublicKey(new Uint8Array(32)) }, 'BadOffer', 'recipient'],
    [{ fee7: String(BigInt(offer.fee7) + 1n) }, 'EntryMismatch', 'rootInvocation'],
    [{ fee7: '0' }, 'EntryMismatch', 'rootInvocation'],
    [{ fee7: `0${offer.fee7}` }, 'BadOffer', 'fee7'],
    [{ fee7: Number(offer.fee7) }, 'BadOffer', 'fee7'],
    [{ fee7: '-1' }, 'BadOffer', 'fee7'],
    [{ fee7: '9'.repeat(40) }, 'BadOffer', 'fee7'],
    [{ xlm7: '15999999' }, 'EntryMismatch', 'rootInvocation'],
    [{ xlm7: '16000001' }, 'BadTerms', 'xlm7'],
    [{ minArrival7: '249999999' }, 'EntryMismatch', 'rootInvocation'],
    [{ minArrival7: offer.fee7 }, 'BadTerms', 'minArrival7'],
    [{ validUntilLedger: offer.validUntilLedger + 1 }, 'EntryMismatch', 'validUntilLedger'],
    [{ validUntilLedger: String(offer.validUntilLedger) }, 'BadOffer', 'validUntilLedger'],
    [{ validUntilLedger: 2 ** 40 }, 'BadOffer', 'validUntilLedger'],
    [{ validUntilLedger: LATEST + OFFER_MAX_LEDGERS + 1 }, 'ExpiryTooLong'],
    [{ entryXdr: '' }, 'BadOffer', 'entryXdr'],
    [{ entryXdr: null }, 'BadOffer', 'entryXdr'],
    [{ entryXdr: offer.entryXdr.slice(4) }, 'BadOffer', 'entryXdr'],
    [{ entryXdr: `${offer.entryXdr}\n` }, 'BadOffer', 'entryXdr'],
    [{ entryXdr: `${offer.entryXdr.replace(/=+$/, '')}AAAA` }, 'BadOffer', 'entryXdr'],
    [{ entryXdr: 'A'.repeat(1_000_000) }, 'BadOffer', 'entryXdr'],
    [{ note: 'hello' }, 'BadOffer'],
  ];
  for (const [change, code, field] of cases) assert.throws(() => verify({ ...offer, ...change }), refused(code, field), JSON.stringify(change).slice(0, 80));
  for (const field of OFFER_FIELDS) {
    const { [field]: _gone, ...rest } = offer;
    assert.throws(() => verify(rest), refused('BadOffer'), field);
  }
  for (const junk of [null, undefined, 'x', 7, [], [offer], {}]) assert.throws(() => verify(junk), refused('BadOffer'));
  // an unknown field's name is the sender's text: it never comes back in the answer
  assert.throws(() => verify({ ...offer, '<b>x</b>': 1 }), (e) => !e.message.includes('<b>'));
  assert.throws(() => verify(offer, { relayer: OTHER.publicKey() }), refused('AnotherRelayer'));
  assert.throws(() => verify(offer, { pinned: { ...PINNED, signFirst: null } }), refused('AnotherContract'));
  assert.throws(() => verifyOffer(offer, { pinned: PINNED }), TypeError); // no reading of the network, no answer
});

test('verifyOffer: only the standard signed form, by the recipient, over exactly these terms, and only while it is good', async () => {
  const { terms } = checked();
  const offer = await signOffer({ terms, signer: kp });
  const withEntry = (entry) => ({ ...offer, entryXdr: entry.toXDR('base64') });
  const sign = (entry, who = kp, until = terms.validUntilLedger, pass = PASS) => authorizeEntry(entry, who, until, pass);

  assert.throws(() => verify(withEntry(buildOfferEntry(terms))), refused('NotSigned'));
  // signed under another network's passphrase
  await assert.rejects(async () => verify(withEntry(await sign(buildOfferEntry(terms), kp, terms.validUntilLedger, Networks.PUBLIC))), refused('BadSignature'));
  // another key's signature over the recipient's terms (authorizeEntry itself would refuse the pair)
  const bySomeoneElse = await sign(buildOfferEntry({ ...terms, recipient: OTHER.publicKey() }), OTHER);
  const forged = buildOfferEntry(terms);
  forged.credentials.addressV2.signature = bySomeoneElse.credentials.addressV2.signature;
  assert.throws(() => verify(withEntry(forged)), refused('NonStandardEntry', 'signature'));
  // the same entry written another way: an offer has one text, so its id is one
  const spare = Buffer.from(offer.entryXdr, 'base64');
  assert.throws(() => verify({ ...offer, entryXdr: Buffer.concat([spare, Buffer.alloc(3)]).toString('base64') }), refused('BadOffer', 'entryXdr'));
  if (offer.entryXdr.endsWith('=')) assert.throws(() => verify({ ...offer, entryXdr: offer.entryXdr.replace(/=+$/, '') }), refused('BadOffer', 'entryXdr'));
  // one flipped bit
  const good = xdr.SorobanAuthorizationEntry.fromXDR(offer.entryXdr, 'base64');
  const raw = Buffer.from(offer.entryXdr, 'base64');
  raw[raw.indexOf(Buffer.from(scValToNative(good.credentials.addressV2.signature)[0].signature)) + 5] ^= 1;
  assert.throws(() => verify({ ...offer, entryXdr: raw.toString('base64') }), refused('BadSignature'));
  // address credentials of the older kind: this SDK never builds them, so an offer has one form and one id
  const c = good.credentials.addressV2;
  assert.throws(() => verify(withEntry(new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(c), rootInvocation: good.rootInvocation }))), refused('NonStandardEntry', 'credentials'));
  // properly signed, but for more than the offer says: a longer life, a higher fee, one more call below
  assert.throws(() => verify({ ...offer, entryXdr: '' }), refused('BadOffer'));
  await assert.rejects(async () => verify(withEntry(await sign(buildOfferEntry({ ...terms, validUntilLedger: terms.validUntilLedger + 5 }), kp, terms.validUntilLedger + 5))), refused('EntryMismatch', 'validUntilLedger'));
  await assert.rejects(async () => verify(withEntry(await sign(buildOfferEntry({ ...terms, fee7: String(BigInt(terms.fee7) + 1n) })))), refused('EntryMismatch', 'rootInvocation'));
  const wide = buildOfferEntry(terms);
  wide.rootInvocation.subInvocations.push(wide.rootInvocation.subInvocations[1]);
  await assert.rejects(async () => verify(withEntry(await sign(wide))), refused('EntryMismatch', 'rootInvocation'));

  // its life, at the reader's own ledger
  assert.ok(verify(offer, { latestLedger: offer.validUntilLedger - 1 }));
  assert.throws(() => verify(offer, { latestLedger: offer.validUntilLedger }), refused('Expired'));
  const longest = await signOffer({ terms: { ...terms, validUntilLedger: LATEST + OFFER_MAX_LEDGERS }, signer: kp });
  assert.ok(verify(longest));
  assert.throws(() => verify(longest, { latestLedger: LATEST - 1 }), refused('ExpiryTooLong'));
  await assert.rejects(signOffer({ terms: { ...terms, validUntilLedger: LATEST + OFFER_MAX_LEDGERS + 1 }, signer: kp }), refused('ExpiryTooLong'));
});

test('quoteChecks: an honest quote gives the terms and every line of the receipt; the network fee may be the demo\'s', () => {
  const r = checked();
  assert.equal(r.priceChecked, true);
  assert.equal(r.terms.token, PINNED.instances.circle.token);
  assert.equal(r.terms.networkPassphrase, PASS);
  assert.deepEqual(
    { fee7: r.receipt.fee7, sum: r.receipt.advanceValue7 + r.receipt.networkFee7 + r.receipt.margin7, min: r.receipt.minArrival7, keep: r.receipt.keep7, xlm: r.receipt.xlmAdvance7, life: r.receipt.validForLedgers },
    { fee7: r.receipt.fee7, sum: r.receipt.fee7, min: 250_000_000n, keep: 250_000_000n - r.receipt.fee7, xlm: 16_000_000n, life: OFFER_VALID_LEDGERS },
  );
  assert.ok(!('nonce' in r.receipt) && !('arrival7' in r.receipt) && !('net7' in r.receipt)); // nothing has arrived yet
  const c = checked({ min7: 9_990_000n, covered: true });
  assert.equal(c.receipt.networkFeeCovered, true);
  assert.equal(c.receipt.fee7, c.receipt.advanceValue7 + c.receipt.margin7);
  assert.equal(checked({}, { price: null }).priceChecked, false);
  assert.equal(checked({ instance: 'rehearsal', min7: 1_000_000_000n }, { instance: 'rehearsal' }).terms.contract, SIGN_FIRST.rehearsal);
});

test('quoteChecks: a quote that is not the pinned deployment\'s, not for this address, or does not add up is refused before anything is signed', () => {
  const q = quoteFor();
  const run = (change, opts = {}) => () => checked({}, { quote: { ...q, ...change }, ...opts });
  const b = (change) => ({ breakdown: { ...q.breakdown, ...change } });
  const cases = [
    [{ contract: PINNED.instances.circle.contract }, 'AnotherContract'],
    [{ relayer: OTHER.publicKey() }, 'ConfigMismatch'],
    [{ network: 'mainnet' }, 'ConfigMismatch'],
    [{ v: 2 }, 'ConfigMismatch'],
    [{ recipient: OTHER.publicKey() }, 'AnotherAddress'],
    [{ minArrival7: '0' }, 'BadQuote'],
    [{ minArrival7: 'lots' }, 'BadQuote'],
    [{ minArrival7: 250_000_000 }, 'BadQuote'],
    [{ coversNetworkFee: true }, 'BadQuote'],
    [{ fee7: String(BigInt(q.fee7) + 1n) }, 'FeeNotPublished'],
    [{ xlm7: '16000001' }, 'AdvanceTooLarge'],
    [{ keep7: String(BigInt(q.keep7) - 1n) }, 'ReceiptMismatch'],
    [{ asset: `USDC:${OTHER.publicKey()}` }, 'ReceiptMismatch'],
    [{ validUntilLedger: LATEST + OFFER_VALID_LEDGERS + OFFER_LIFE_SLACK_LEDGERS + 1 }, 'ValidTooLong'], // longer than the published seven days
    [{ validUntilLedger: LATEST + 10 }, 'WindowTooShort'],
    [{ breakdown: null }, 'NoBreakdown'],
    [b({ advanceValue7: '1' }), 'ReceiptMismatch'],
    [b({ margin7: '1' }), 'ReceiptMismatch'],
    [b({ networkFeeStroops: '0' }), 'NetworkFeeImplausible'],
  ];
  for (const [change, code] of cases) assert.throws(run(change), refusal(code), `${code}: ${JSON.stringify(change).slice(0, 80)}`);
  assert.throws(() => checked({ min7: BigInt(q.fee7) }), refusal('NoNetReceipt')); // the fee is all that would arrive
  assert.throws(() => checked({ stroops: CAP + 1n }), refusal('NetworkFeeAboveCheck'));
  assert.throws(() => checked({ xlmUsd: '0.1300000' }), refusal('PriceAboveMarket')); // 8% above the market the wallet read
  assert.throws(run({}, { minArrival7: 260_000_000n }), refusal('BadQuote')); // not what was asked for
  assert.throws(run({}, { caps: { networkFeeStroops: CAP, maxFee7: 1_000_000n } }), refusal('AboveFeeLimit'));
  assert.throws(run({}, { caps: { networkFeeStroops: CAP, minNet7: 250_000_000n } }), refusal('BelowMinimum'));
  assert.throws(run({}, { policy: { bps: '100', min7: '500000' } }), refusal('PolicyAbovePublished'));
  assert.throws(run({}, { latestLedger: undefined }), refusal('LedgerUnknown'));
  assert.throws(run({}, { pinned: { ...PINNED, signFirst: null } }), refusal('AnotherContract'));
  assert.throws(run({}, { caps: {} }), TypeError);
  assert.throws(run({}, { price: undefined }), TypeError);
});

test('offerNetworkFee: 1.25 x the new contract\'s own cost, else the landings\' and 10% more, never under the first measured delivery', () => {
  assert.deepEqual(offerNetworkFee(), { networkFeeStroops: 77_399n, basis: 'floor' }); // ceil(61,919 x 1.25)
  assert.equal(OFFER_MEASURED_STROOPS, 61_919n);
  assert.deepEqual(offerNetworkFee({ landCost: 100_000n }), { networkFeeStroops: 137_500n, basis: 'land' });
  assert.deepEqual(offerNetworkFee({ ownCost: 80_000n, landCost: 100_000n }), { networkFeeStroops: 100_000n, basis: 'own' });
  assert.deepEqual(offerNetworkFee({ ownCost: 1_000n, landCost: 100_000n }), { networkFeeStroops: 77_399n, basis: 'floor' });
  // the wallet's cap holds what the rule quotes, from the same public record
  const floor = networkFeeFloor('testnet');
  for (const [ownCost, landCost] of [[0n, 135_552n], [61_919n, 135_552n], [400_000n, 100_000n], [0n, 900_000n], [0n, 0n]]) {
    const { cap } = offerNetworkFeeCap({ floor, ownHighest: ownCost || null, landHighest: landCost || null });
    assert.ok(cap >= offerNetworkFee({ ownCost, landCost }).networkFeeStroops, `${ownCost} ${landCost}: ${cap}`);
  }
  // and nothing in that record lifts it over ten published floors
  assert.equal(offerNetworkFeeCap({ floor, ownHighest: 450_000_000n }).cap, 10n * floor);
  assert.equal(offerNetworkFeeCap({ floor }).cap, 2n * floor);
});

/** askOffer with everything it reads made up: `quote` is the relayer's answer, `config` what its /api/config says. */
function asker() {
  const horizon = fakeHorizon();
  const relayer = RELAYER.circle;
  const land = (maxFee, more = {}) => horizon.addTx({ ...landingRecord({ relayer, contract: DEPLOYMENTS.landing.contract, maxFee, ledger: 4_000 + horizon.calls.length }), ...more }, [relayer]);
  const book = { base: { asset_type: 'native' }, counter: { asset_code: 'USDC', asset_issuer: MAINNET_USDC_ISSUER }, asks: [{ price_r: { n: 121, d: 1_000 } }], bids: [{ price_r: { n: 119, d: 1_000 } }] };
  const good = { network: 'testnet', networkPassphrase: PASS, relayer, instances: PINNED.instances, feePolicy: { ...POLICY, networkFeeFloorStroops: '150000', maxDownRequotes: 1 }, signFirst: { circle: { contract: SIGN_FIRST.circle }, rehearsal: { contract: SIGN_FIRST.rehearsal } } };
  const asked = [];
  const ask = (quote, { config = {}, instance = 'circle', ...more } = {}) =>
    askOffer({
      api: async (path, body) => (asked.push([path, body]), quote),
      config: { ...good, ...config },
      pinned: PINNED,
      instance,
      recipient: ME,
      fetchImpl: async (url, init) => {
        const { hostname } = new URL(url);
        if (hostname === 'horizon.stellar.org') return new Response(JSON.stringify(book));
        if (hostname.startsWith('soroban')) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { status: 'healthy', latestLedger: LATEST } }));
        return horizon.fetchImpl(url, init);
      },
      ...more,
    });
  return { ask, asked, land };
}

test('askOffer: a relayer that only declared a high fee, which it got back, does not lift the network fee this wallet accepts', async () => {
  const { ask, land } = asker();
  for (let i = 0; i < 9; i++) land(61_919n);
  const high = quoteFor({ stroops: 1_000_000n });
  await assert.rejects(ask(high, { minArrival7: 250_000_000n }), refusal('NetworkFeeAboveCheck'));
  land(450_000_000n, { fee_charged: '52000' });
  await assert.rejects(ask(high, { minArrival7: 250_000_000n }), refusal('NetworkFeeAboveCheck'));
  assert.equal((await ask(quoteFor({ stroops: 85_139n }), { minArrival7: 250_000_000n })).priceChecked, true); // 1.25 x 1.1 x what those landings declared
  land(450_000_000n, { fee_charged: '390000000' }); // one it did pay counts, up to ten floors
  await ask(high, { minArrival7: 250_000_000n });
  await assert.rejects(ask(quoteFor({ stroops: 1_500_001n }), { minArrival7: 250_000_000n }), refusal('NetworkFeeAboveCheck'));
});

test('askOffer: when no amount is asked for, the least that arrives is the known one, not whatever the relayer puts there', async () => {
  const { ask, asked } = asker();
  const covered = { covered: true };
  const { terms } = await ask(quoteFor({ min7: ONE_CLICK_MIN_ARRIVAL7, ...covered }));
  assert.equal(terms.minArrival7, String(ONE_CLICK_MIN_ARRIVAL7));
  assert.deepEqual(asked[0][1], { instance: 'circle', recipient: ME }); // and it is not sent: that would be another kind of offer
  await assert.rejects(ask(quoteFor({ min7: 3_000_000n, ...covered })), refusal('BadQuote'));
  assert.equal((await ask(quoteFor({ instance: 'rehearsal', min7: REHEARSAL_ARRIVAL7 }), { instance: 'rehearsal' })).terms.minArrival7, String(REHEARSAL_ARRIVAL7));
  await assert.rejects(ask(quoteFor({ instance: 'rehearsal', min7: 20_000_000n }), { instance: 'rehearsal' }), refusal('BadQuote'));
});

test('askOffer: a relayer whose settings are not the pinned deployment\'s is not even asked for a quote', async () => {
  const { ask, asked } = asker();
  const honest = quoteFor({ min7: ONE_CLICK_MIN_ARRIVAL7, covered: true });
  for (const config of [{ relayer: OTHER.publicKey() }, { networkPassphrase: Networks.PUBLIC }, { signFirst: null }, { signFirst: { circle: { contract: SIGN_FIRST.rehearsal } } }]) await assert.rejects(ask(honest, { config }), refusal('ConfigMismatch'), JSON.stringify(config));
  assert.equal(asked.length, 0);
});

const refund = (recipient, amount6) => circleMessageHex(recipient, amount6);

test('checkTransfer: only a transfer to this recipient, through the pinned forwarder, bringing at least the minimum, not expired', async () => {
  const c = verify(await offerFor());
  const ok = checkTransfer(c, refund(ME, 25_000_000n), { latestLedger: LATEST });
  assert.equal(ok.arrival7, 250_000_000n);
  assert.throws(() => checkTransfer(c, refund(ME, 24_999_999n), { latestLedger: LATEST }), (e) => refused('ArrivalBelowMinimum')(e) && e.arrival7 === 249_999_990n);
  assert.throws(() => checkTransfer(c, refund(ME, 1n), { latestLedger: LATEST }), refused('ArrivalBelowMinimum')); // dust
  assert.throws(() => checkTransfer(c, refund(OTHER.publicKey(), 25_000_000n)), refused('AnotherTransfer'));
  assert.throws(() => checkTransfer(c, hex(buildMessage({ nonce: '77'.repeat(32), recipient: ME, amount6: 25_000_000n, sourceDomain: 6 }))), refused('AnotherTransfer')); // not through Circle's forwarder
  const elsewhere = Buffer.from(refund(ME, 25_000_000n), 'hex');
  elsewhere.writeUInt32BE(3, 8); // the destination domain
  assert.throws(() => checkTransfer(c, elsewhere.toString('hex')), refused('AnotherTransfer'));
  assert.throws(() => checkTransfer(c, 'zz'), refused('AnotherTransfer'));
  assert.throws(() => checkTransfer(c, ''), refused('AnotherTransfer'));
  const r = verify(await offerFor({ instance: 'rehearsal', min7: 1_000_000_000n }, { instance: 'rehearsal' }));
  assert.throws(() => checkTransfer(r, refund(ME, 100_000_000n)), refused('AnotherTransfer')); // a Circle message on the rehearsal contract
  assert.equal(checkTransfer(r, hex(buildMessage({ nonce: '78'.repeat(32), recipient: ME, amount6: 100_000_000n }))).arrival7, 1_000_000_000n);
});

/** The simulated ledger with the sign-first contracts, and one enforced and applied delivery on it. */
function ledger() {
  const seen = [];
  const rpc = fakeRpc({ deployments: withSignFirst(DEPLOYMENTS), onLanded: (hash, landing, tx, at) => seen.push({ hash, landing, record: horizonTxRecord(tx, { ledger: at }) }) });
  const deliver = async (c, messageHex, relayerKp = circleKp) => {
    const { session, signed, expirations } = deliverySession(c, messageHex, CIRCLE_ATT);
    const enforced = await enforceLanding({ server: rpc, session, signed, expirations, maxFeeStroops: null, maxLedger: 6_000 });
    const tx = assembleLanding({ session, signed, sim: enforced.sim, sequence: rpc.st.seqs.get(session.relayer), maxLedger: 6_000 });
    tx.sign(relayerKp);
    await rpc.sendTransaction(tx);
    return { enforced, tx, got: await rpc.getTransaction(hex(tx.hash())) };
  };
  return { rpc, seen, deliver };
}

test('a delivery: enforced, assembled and applied with no one there; found again in the public record by its offer id', async () => {
  const { rpc, seen, deliver } = ledger();
  const c = verify(await offerFor());
  const { tx, got } = await deliver(c, refund(ME, 30_000_000n));
  assert.equal(got.status, sdkRpc.Api.GetTransactionStatus.SUCCESS);
  const landed = scValToNative(got.returnValue);
  assert.deepEqual([landed.recipient, landed.minted, landed.fee, landed.xlm], [ME, 300_000_000n, c.fee7, 16_000_000n]); // more than the minimum is fine: the fee stays
  assert.equal(tx.ledgerBounds.maxLedger, 6_000);
  assert.equal(tx.source, RELAYER.circle);
  const at = { relayer: RELAYER.circle, contract: SIGN_FIRST.circle, networkPassphrase: PASS };
  const found = deliveryFromRecord(seen[0].record, at);
  assert.equal(found.offerId, c.id);
  assert.equal(found.recipient, ME);
  assert.equal(found.minted7, 300_000_000n);
  assert.equal(found.maxFee, BigInt(tx.fee));
  assert.equal(deliveryFromRecord({ ...seen[0].record, successful: false }, at), null);
  assert.equal(deliveryFromRecord(seen[0].record, { ...at, contract: SIGN_FIRST.rehearsal }), null);
  assert.equal(deliveryFromRecord(landingRecord({ relayer: RELAYER.circle, contract: SIGN_FIRST.circle, maxFee: 70_000, ledger: 5_001 }), at), null); // a plain landing is not a delivery
  // the wallet reads it itself, from the pinned network's Horizon, by the offer alone
  const asked = [];
  const horizon = (status, records) => async (url) => (asked.push(url), { ok: status === 200, status, json: async () => ({ _embedded: { records } }) });
  const mine = (status, records) => readDelivery({ pinned: PINNED, offer: c.offer, fetchImpl: horizon(status, records) });
  assert.deepEqual([(await mine(200, [{}, seen[0].record])).hash, asked[0]], [seen[0].record.hash, `https://horizon-testnet.stellar.org/accounts/${ME}/transactions?order=desc&limit=200`]);
  assert.equal(await mine(200, [{ ...seen[0].record, successful: false }]), null);
  assert.equal(await readDelivery({ pinned: PINNED, offer: await offerFor(), fetchImpl: horizon(200, [seen[0].record]) }), null); // another signature of the same key
  assert.equal(await mine(404, []), null);
  await assert.rejects(mine(429, []), /Horizon answered 429/);
  await assert.rejects(mine(200, null), /no transaction records/);
  // once: the recipient has the trustline now, and without it the nonce is spent
  await assert.rejects(deliver(c, refund(ME, 30_000_000n)), (e) => e instanceof LandError && e.code === 'AlreadySetUp' && e.contractCode === 114);
  rpc.st.trustlines.clear();
  await assert.rejects(deliver(c, refund(ME, 30_000_000n)), (e) => e.code === 'SimulationFailed' && /ExistingValue/.test(e.detail));
});

test('the delivery of 24 December 2026 is found by its offer in the archived record, though the page pins another relayer', async () => {
  const archived = (file) => JSON.parse(readFileSync(new URL(`../../../docs/evidence/circle-testnet-sign-first/${file}`, import.meta.url), 'utf8'));
  const { offer, offer_id } = archived('evidence.json');
  const hash = 'de5c1e5aec4701a2407a5f441b162e56b5d3930ad64e4a519c01e9b7dbdd08b8';
  const { transaction } = archived(`tx-${hash}.json`).horizon;
  assert.notEqual(offer.relayer, offerPin(PUBLISHED, 'circle').relayer);
  const d = await readDelivery({ pinned: PUBLISHED, offer, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ _embedded: { records: [transaction] } }) }) });
  assert.deepEqual([d.hash, d.offerId, d.recipient, d.minted7], [hash, offer_id, offer.recipient, 9_998_700n]);
});

test('the contract\'s refusals by name; none of them uses the signature up', async () => {
  const { deliver } = ledger();
  const c = verify(await offerFor());
  await assert.rejects(deliver(c, refund(ME, 20_000_000n)), (e) => e.code === 'ArrivalBelowMinimum' && e.contractCode === 112);
  await assert.rejects(deliver(c, refund(OTHER.publicKey(), 30_000_000n)), (e) => e.stage === 'simulate-enforce'); // somebody else's transfer
  assert.equal((await deliver(c, refund(ME, 25_000_000n))).got.status, 'SUCCESS');
  assert.deepEqual(OFFER_ERRORS, { 112: 'ArrivalBelowMinimum', 113: 'MinimumNotAboveFee', 114: 'AlreadySetUp' });
  assert.equal(decodeContractError('HostError: Error(Contract, #113)').name, 'MinimumNotAboveFee');
  assert.equal(decodeContractError('HostError: Error(Contract, #111)').name, null);
});

test('somebody else\'s relayer cannot use a copied offer: the transaction must come from the relayer it names', async () => {
  const { rpc } = ledger();
  const c = verify(await offerFor());
  const { session, signed, expirations } = deliverySession(c, refund(ME, 25_000_000n), CIRCLE_ATT);
  await assert.rejects(enforceLanding({ server: rpc, session: { ...session, relayer: RELAYER.rehearsal }, signed, expirations }), (e) => e.stage === 'simulate-enforce');
  assert.throws(() => deliverySession(c.offer, refund(ME, 25_000_000n), CIRCLE_ATT).session.operation(), TypeError); // a bare offer was never checked
  assert.equal(parseMessage(refund(ME)).recipient, ME);
});
