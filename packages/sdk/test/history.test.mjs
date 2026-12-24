// The relayer's recent landings read from Horizon (packages/sdk/src/history.mjs): real testnet
// records (fixtures/horizon-relayer-transactions.json) and made-up ones; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import { PINNED } from '../../../apps/web/deployment.mjs';
import { fakeHorizon, landingRecord } from '../../../apps/relayer/test/fakes.mjs';
import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { buildMessage } from '../src/message.mjs';
import { HORIZON_BY_NETWORK, highestMaxFee, highestPaidFee, horizonFor, landingFromRecord, latestLedgerFromHorizon, readRecentLandings, sourceDomainOf } from '../src/history.mjs';

const REAL = JSON.parse(readFileSync(new URL('./fixtures/horizon-relayer-transactions.json', import.meta.url), 'utf8'));
const RELAYER = PINNED.relayer; // the real relayer: the fixture is its account's history
const REHEARSAL = PINNED.instances.rehearsal.contract;
const CIRCLE = PINNED.instances.circle.contract;
const opts = { relayer: RELAYER, contracts: [CIRCLE, REHEARSAL], networkPassphrase: PINNED.networkPassphrase };
const byHash = (h) => REAL._embedded.records.find((r) => r.hash.startsWith(h));
const pageOf = (records) => async () => new Response(JSON.stringify({ _embedded: { records } }), { status: 200 });

test('landingFromRecord: the real testnet landings, with what they declared and were charged; other transactions are not landings', () => {
  const r = landingFromRecord(byHash('4e03c562'), opts);
  assert.deepEqual(
    { ...r, hash: r.hash.slice(0, 8) },
    { hash: '4e03c562', ledger: 6_337_418, contract: REHEARSAL, sourceDomain: 6, maxFee: 136_039n, feeCharged: 117_004n, createdAt: '2026-12-19T20:05:46Z', at: Date.parse('2026-12-19T20:05:46Z'), pagingToken: byHash('4e03c562').paging_token },
  );
  const c = landingFromRecord(byHash('8e372552'), opts);
  assert.deepEqual([c.contract, c.maxFee, c.feeCharged], [CIRCLE, 161_831n, 140_686n]);
  // the relayer is also the deployer: a TTL extension, an upload, a trustline, an account creation, and
  // a land call on the superseded instance (909,904,276 stroops) are none of them landings here
  for (const h of ['6a98d668', '383113e0', '49860065', '23e2a847', 'faa401b9']) assert.equal(landingFromRecord(byHash(h), opts), null, h);
  assert.equal(landingFromRecord(byHash('faa401b9'), { ...opts, contracts: ['CAT4IP7YP2AKAH53VOOO33OGTHSYSJ6OLZB5GPMIZ63W5FVSHUX6WQ6B'] })?.maxFee, 909_904_276n);
});

test('landingFromRecord: refuses failed, foreign, fee-bumped, mismatched and malformed records', () => {
  const good = byHash('4e03c562');
  const no = (patch, why) => assert.equal(landingFromRecord({ ...good, ...patch }, opts), null, why);
  no({ successful: false }, 'failed');
  no({ successful: 'true' }, 'not a boolean');
  no({ source_account: Keypair.random().publicKey() }, 'another source');
  no({ fee_account: Keypair.random().publicKey() }, 'paid by another account (fee bump)');
  no({ max_fee: '999999' }, 'max_fee not the envelope fee');
  no({ max_fee: 136039 }, 'max_fee not a string');
  no({ max_fee: '1e6' }, 'max_fee not digits');
  no({ ledger: '6337418' }, 'ledger not a number');
  no({ envelope_xdr: 'AAAA' }, 'garbage envelope');
  assert.equal(landingFromRecord(null, opts), null);
  assert.equal(landingFromRecord(good, { ...opts, relayer: Keypair.random().publicKey() }), null);
  assert.equal(landingFromRecord(good, { ...opts, contracts: [CIRCLE] }), null);
  // made-up records: another function, two operations, another contract
  const mk = (extra) => landingRecord({ relayer: RELAYER, contract: REHEARSAL, maxFee: 140_000n, ledger: 1, ...extra });
  assert.equal(landingFromRecord(mk({}), opts).maxFee, 140_000n);
  assert.equal(landingFromRecord(mk({ fn: 'land2' }), opts), null);
  assert.equal(landingFromRecord(mk({ extraOps: 1 }), opts), null);
  assert.equal(landingFromRecord(mk({ contract: PINNED.instances.rehearsal.token }), opts), null);
  // fee_charged missing or odd: still a landing, its charged fee unknown
  assert.equal(landingFromRecord({ ...mk({}), fee_charged: undefined }, opts).feeCharged, null);
});

test('readRecentLandings: the real page, sorted per contract, newest first; highest declared', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push([url, init]);
    return pageOf(REAL._embedded.records)();
  };
  const r = await readRecentLandings({ horizonUrl: HORIZON_BY_NETWORK.testnet, ...opts, fetchImpl });
  assert.deepEqual(r.byContract[REHEARSAL].map((l) => l.maxFee), [136_039n, 134_526n]);
  assert.deepEqual(r.byContract[CIRCLE].map((l) => l.maxFee), [161_831n]);
  assert.deepEqual([r.scanned, r.pages], [8, 1]);
  assert.equal(highestMaxFee(r.byContract[REHEARSAL]), 136_039n);
  assert.equal(highestMaxFee([]), null);
  // what a relayer was ready to pay: a fee it only declared counts up to 1.25 x the charged one
  assert.deepEqual([highestPaidFee([]), highestPaidFee([{ maxFee: 100n, feeCharged: 86n }]), highestPaidFee([{ maxFee: 100n, feeCharged: 86n }, { maxFee: 450_000_000n, feeCharged: 80n }]), highestPaidFee([{ maxFee: 1_000n, feeCharged: 200n }]), highestPaidFee([{ maxFee: 1_000n, feeCharged: null }])], [null, 100n, 100n, 250n, null]);
  assert.equal(calls[0][0], `https://horizon-testnet.stellar.org/accounts/${RELAYER}/transactions?order=desc&limit=100`);
  assert.ok(calls[0][1].signal instanceof AbortSignal); // a read that hangs is given up
});

test('readRecentLandings: pages with the cursor until every contract has n, at most maxPages; 404 is no landings; errors throw', async () => {
  const relayer = Keypair.random().publicKey();
  const h = fakeHorizon();
  for (let i = 0; i < 30; i++) h.addTx(landingRecord({ relayer, contract: i % 3 ? REHEARSAL : CIRCLE, maxFee: BigInt(100_000 + i), ledger: 1000 + i }));
  const o = { horizonUrl: HORIZON_BY_NETWORK.testnet, relayer, contracts: [CIRCLE, REHEARSAL], networkPassphrase: Networks.TESTNET, fetchImpl: h.fetchImpl };
  const r = await readRecentLandings({ ...o, n: 3, pageSize: 4 });
  assert.deepEqual(r.byContract[REHEARSAL].map((l) => l.maxFee), [100_029n, 100_028n, 100_026n]);
  assert.deepEqual(r.byContract[CIRCLE].map((l) => l.maxFee), [100_027n, 100_024n, 100_021n]);
  assert.equal(r.pages, 3); // stopped once both had 3
  assert.match(h.calls[1], /&cursor=\d+$/);
  // at most maxPages pages
  const capped = await readRecentLandings({ ...o, n: 10, pageSize: 2, maxPages: 2 });
  assert.equal(capped.scanned, 4);
  // an account Horizon does not know: no landings
  const none = await readRecentLandings({ ...o, relayer: Keypair.random().publicKey() });
  assert.deepEqual([none.byContract[REHEARSAL], none.byContract[CIRCLE]], [[], []]);
  // errors are the caller's to handle
  await assert.rejects(readRecentLandings({ ...o, fetchImpl: async () => new Response('{}', { status: 429 }) }), /Horizon answered 429/);
  await assert.rejects(readRecentLandings({ ...o, fetchImpl: async () => new Response('{"x":1}', { status: 200 }) }), /no transaction records/);
  const noToken = [{ ...landingRecord({ relayer, contract: REHEARSAL, maxFee: 1n, ledger: 1 }), paging_token: undefined }];
  await assert.rejects(readRecentLandings({ ...o, pageSize: 1, fetchImpl: pageOf(noToken) }), /without a paging token/);
  await assert.rejects(readRecentLandings({ ...o, contracts: [] }), /contracts is required/);
});

test('horizonFor: the public Horizon of the pinned network only', () => {
  assert.equal(horizonFor('testnet'), 'https://horizon-testnet.stellar.org');
  assert.equal(horizonFor(Networks.TESTNET), 'https://horizon-testnet.stellar.org');
  assert.equal(horizonFor(Networks.PUBLIC), 'https://horizon.stellar.org');
  assert.throws(() => horizonFor('futurenet'), RangeError);
  assert.ok(Object.isFrozen(HORIZON_BY_NETWORK));
});

test('latestLedgerFromHorizon: the newest ledger\'s sequence, a positive safe integer; any other answer throws (never a ledger the caller could mistake for the network\'s)', async () => {
  const horizonUrl = HORIZON_BY_NETWORK.testnet;
  const calls = [];
  const answer = (body, status = 200) => async (url, init) => {
    calls.push([url, init]);
    return new Response(JSON.stringify(body), { status });
  };
  const rec = (sequence) => ({ _embedded: { records: [{ id: 'x', sequence }] } });
  assert.equal(await latestLedgerFromHorizon({ horizonUrl, fetchImpl: answer(rec(6_340_000)) }), 6_340_000);
  assert.equal(calls[0][0], 'https://horizon-testnet.stellar.org/ledgers?order=desc&limit=1');
  assert.ok(calls[0][1].signal instanceof AbortSignal);
  for (const bad of [rec(undefined), rec(null), rec('6340000'), rec(0), rec(-1), rec(1.5), rec(2 ** 53), rec(Number.MAX_VALUE), { _embedded: { records: [] } }, { _embedded: {} }, {}, null, []]) {
    await assert.rejects(latestLedgerFromHorizon({ horizonUrl, fetchImpl: answer(bad) }), /^Error: Horizon sent no latest ledger$/, JSON.stringify(bad));
  }
  await assert.rejects(latestLedgerFromHorizon({ horizonUrl, fetchImpl: answer(rec(6_340_000), 503) }), /Horizon answered 503/);
});

test('sourceDomainOf / landingFromRecord: the CCTP source domain of the landed message (byte 4 of its header), and when the landing was made', () => {
  const bytes = (b) => nativeToScVal(Buffer.from(b));
  for (const d of [0, 1, 6, 27, 37, 0xffffffff]) assert.equal(sourceDomainOf(bytes(buildMessage({ nonce: '11'.repeat(32), recipient: Keypair.random().publicKey(), sourceDomain: d }))), d);
  assert.equal(sourceDomainOf(bytes([0, 0, 0, 1, 0, 0, 0, 7, 0, 0, 0, 27])), 7); // 12 bytes: enough for version, source, destination
  assert.equal(sourceDomainOf(bytes([0, 0, 0, 1, 0, 0, 0, 7, 0, 0, 0])), null); // too short
  assert.equal(sourceDomainOf(xdr.ScVal.scvU32(6)), null); // not bytes
  assert.equal(sourceDomainOf(xdr.ScVal.scvVoid()), null);
  // the real landings: Base Sepolia (6) for the Circle one, the rehearsal layout (6) for the others
  assert.equal(landingFromRecord(byHash('8e372552'), opts).sourceDomain, 6);
  const r = landingFromRecord(byHash('4e03c562'), opts);
  assert.deepEqual([r.sourceDomain, r.at], [6, Date.parse('2026-12-19T20:05:46Z')]);
  // made up: a Fuji (1) landing, and a record without created_at (its time unknown)
  const fuji = landingRecord({ relayer: RELAYER, contract: CIRCLE, maxFee: 600_000n, ledger: 9, sourceDomain: 1, createdAt: '2026-12-20T01:02:03Z' });
  assert.deepEqual([landingFromRecord(fuji, opts).sourceDomain, landingFromRecord(fuji, opts).at], [1, Date.parse('2026-12-20T01:02:03Z')]);
  assert.equal(landingFromRecord({ ...fuji, created_at: undefined }, opts).at, null);
  assert.equal(landingFromRecord({ ...fuji, created_at: 'yesterday' }, opts).at, null);
});
