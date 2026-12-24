import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { xdr } from '@stellar/stellar-sdk';
import { PINNED } from '../../apps/web/deployment.mjs';
import { verifyReceipts, checkRecord, loadArchive } from '../probe/receipt-proof.mjs';
import { checkFeeSplit, failureReason, verifyArchive } from '../probe/receipt-check.mjs';

const get = (f) => readFileSync(new URL('../../docs/evidence/circle-testnet-2/' + f, import.meta.url), 'utf8').trim();
const meta = JSON.parse(get('evidence.json'));
const record = (id) => JSON.parse(get('tx-' + meta.steps[id].hash + '.json'));
const options = (step) => ({
  step, recipient: meta.recipient, expectedNonce: meta.cctp_nonce,
  message: get('message.hex').replace(/^0x/, ''), attestation: get('attestation.hex').replace(/^0x/, ''),
});

test('five Circle receipts, thirteen control transactions and published Wasm check without any RPC', async () => {
  const { attempts, liveLedger, wasm } = await verifyReceipts();
  assert.equal(liveLedger, null);
  assert.equal(wasm, '1a6f41c743ad256e7332056e47eb78dfd67367abf555ffd31cf02124a0717b33');
  assert.equal(attempts.filter((x) => !x.net).length, 13);
  assert.deepEqual(attempts.filter((x) => x.net).map((x) => x.net), ['0.9500000', '0.9500000', '0.9500000', '1.7459344', '4.6809715']);
  assert.equal(attempts[0].step, 'b0');
  assert.equal(attempts[1].step, 'r1');
  assert.equal(attempts[2].time - attempts[0].time, 10);
});

test('every refusal carries its reason, decoded from the ledger data, and a changed fee the submitted and the signed one', async () => {
  const { attempts } = await verifyReceipts();
  const trustline = "trustline entry is missing for account (Circle's USDC, #13)";
  const changedFee = 'Unauthorized function call for address (Stellar, Auth InvalidAction)';
  assert.deepEqual(attempts.filter((x) => x.reason).map((x) => [x.set, x.step, x.reason.text]), [
    ['1', 'b0', trustline],
    ['1', 'r1', changedFee],
    ['2', 'b0', trustline],
    ['2', 'r1', changedFee],
    ['2', 'r2', 'signature has expired (Stellar, Auth InvalidInput)'],
    ['2', 'r5', "SignerNotAttester (Circle's MessageTransmitter, #6002)"],
    ['2', 'r6', 'FeeExceedsArrival (Grubstake, #107)'],
    ['2', 'r7', 'signer does not belong to account (Stellar, #5)'],
    ['2', 'r8', 'BindMismatch (Grubstake, #105)'],
    ['2', 'r3', "NonceAlreadyUsed (Circle's MessageTransmitter, #6908)"],
    ['2', 'r4', 'nonce already exists for address (Stellar, Auth ExistingValue)'],
    ['flat', 'b0', trustline],
    ['flat', 'r1', changedFee],
  ]);
  assert.ok(attempts.every((x) => (x.status === 'FAILED') === Boolean(x.reason)));
  assert.deepEqual(attempts.filter((x) => x.fee !== x.signedFee).map((x) => [x.set, x.step, x.fee, x.signedFee]), [
    ['1', 'r1', '0.1000000', '0.0500000'], ['2', 'r1', '0.1000000', '0.0500000'], ['flat', 'r1', '0.6400000', '0.3200000'],
  ]);
  assert.equal(failureReason(record('c6').rpc.diagnosticEventsXdr), null);
  assert.equal(failureReason([]), null);
});

test('a refusal for another reason, or by another contract, is not accepted', () => {
  // the same change in the diagnostic events and in the result meta, so that only the reason is wrong
  const alter = (step, mutate) => {
    const tx = record(step);
    const all = xdr.TransactionMeta.fromXDR(tx.rpc.resultMetaXdr, 'base64').toJson();
    mutate(all.v4.diagnostic_events.find((e) => e.event.body.v0.topics[0]?.symbol === 'error').event);
    const changed = xdr.TransactionMeta.fromJson(all);
    tx.rpc.resultMetaXdr = changed.toXdr('base64');
    tx.rpc.diagnosticEventsXdr = changed.v4.diagnosticEvents.map((e) => e.toXdr('base64'));
    return () => checkRecord(tx, options(step));
  };
  assert.doesNotThrow(alter('r1', () => {}));
  assert.throws(alter('r1', (e) => { e.body.v0.data.vec[0].string = 'signature has expired'; }), /another reason: signature has expired/);
  assert.throws(alter('r3', (e) => { e.body.v0.topics[1].error.contract = 6002; }), /another reason: SignerNotAttester/);
  assert.throws(alter('b0', (e) => { e.contract_id = PINNED.instances.circle.contract; }), /another contract/);
});

test('the fee of the current deposit adds up from its recorded parts and stays inside the recipient’s limits', async () => {
  const { attempts, feeSplit } = await verifyReceipts();
  const { arrival, fee, net, advanceValue, networkFee, service, fromEvidenceFile: own } = feeSplit;
  assert.deepEqual({ arrival, fee, net, advanceValue, networkFee, service }, {
    arrival: '5.0000000', fee: '0.3190285', net: '4.6809715', advanceValue: '0.1776719', networkFee: '0.0913566', service: '0.0500000',
  });
  assert.deepEqual([own.xlmUsd, own.quotedNetworkXlm, own.leastKept, own.highestFee], ['0.1110449', '0.8226988', '4.5000000', '0.5000000']);

  const receipt = attempts.at(-1);
  const recorded = loadArchive().groups.at(-1).record;
  assert.deepEqual(checkFeeSplit(receipt, recorded), feeSplit);
  const refuses = (change, why) => {
    const copy = structuredClone(recorded);
    change(copy);
    assert.throws(() => checkFeeSplit(receipt, copy), why);
  };
  refuses((r) => { r.quote.price.xlmUsd = '0.1110450'; }, /do not add up/);
  refuses((r) => { r.quote.networkFeeStroops = '8226900'; }, /do not add up/);
  refuses((r) => { r.quote.policy.service_fee7 = '400000'; }, /not 0\.05/);
  refuses((r) => { r.quote.policy.bps = '200'; }, /not flat/);
  refuses((r) => { r.quote.networkFee7 = '913567'; }, /another amount/);
  refuses((r) => { r.network_fee.charged_stroops = '5872861'; }, /another amount/);
  refuses((r) => { r.recipient_limits.least_kept7 = '46809716'; }, /limits/);
  refuses((r) => { r.recipient_limits.highest_fee7 = '3190284'; }, /limits/);
  // another fee on the ledger, with the same record
  assert.throws(() => checkFeeSplit({ ...receipt, fee: '0.3190286' }, recorded), /do not add up/);
});

test('receipt check refuses changed charges and effects, mixed records, missing diagnostics and a false control label', () => {
  const c = record('c6');
  const r = record('r6');
  const saved = options('c6');
  for (const alter of [
    (t) => { t.horizon.transaction.fee_charged = '0'; },
    (t) => { t.horizon.effects = []; },
    (t) => { t.horizon.effects.find((x) => x.type === 'account_credited' && x.asset_code === 'USDC').amount = '1.0000001'; },
    (t) => { t.rpc.envelopeXdr = r.rpc.envelopeXdr; },
    (t) => { t.horizon.transaction.result_xdr = r.horizon.transaction.result_xdr; },
  ]) {
    const copy = structuredClone(c);
    alter(copy);
    assert.throws(() => checkRecord(copy, saved));
  }
  assert.throws(() => checkRecord(r, options('b0')));
  assert.throws(() => checkRecord(r, saved));
  r.horizon.effects.push(c.horizon.effects[0]);
  assert.throws(() => checkRecord(r, options('r6')));
  r.horizon.effects = [];
  r.rpc.diagnosticEventsXdr = [];
  assert.throws(() => checkRecord(r, options('r6')));
});

test('an envelope signature is verified in addition to the transaction hash', () => {
  const changed = record('c6');
  // The envelope signature is outside the transaction hash. An identical
  // archived hash and two matching envelope copies cannot attest to it.
  const bytes = Buffer.from(changed.rpc.envelopeXdr, 'base64');
  bytes[bytes.length - 1] ^= 1;
  changed.rpc.envelopeXdr = changed.horizon.transaction.envelope_xdr = bytes.toString('base64');
  assert.throws(() => checkRecord(changed, options('c6')), /Envelope signature mismatch/);
});

test('the XDR ledger changes must match the Horizon statement and failure controls', () => {
  const alter = (step, mutate) => {
    const tx = record(step);
    const meta = xdr.TransactionMeta.fromXDR(tx.rpc.resultMetaXdr, 'base64').toJson();
    mutate(meta.v4);
    tx.rpc.resultMetaXdr = xdr.TransactionMeta.fromJson(meta).toXdr('base64');
    assert.throws(() => checkRecord(tx, options(step)));
  };
  const pick = (m, kind, asset) => m.operations[0].changes.find((x) => x[kind]?.data?.[asset])[kind].data[asset];
  alter('c6', (m) => { pick(m, 'created', 'account').balance = '15999999'; });
  alter('c6', (m) => { pick(m, 'created', 'trustline').balance = '9500001'; });
  alter('c6', (m) => { pick(m, 'created', 'trustline').flags = 0; });
  alter('c6', (m) => { pick(m, 'created', 'trustline').limit = '9500000'; });
  alter('c6', (m) => { pick(m, 'updated', 'account').balance = '0'; });
  alter('c6', (m) => { pick(m, 'updated', 'trustline').balance = '500001'; });
  alter('c6', (m) => { m.operations = []; });
  alter('r6', (m) => { m.operations = xdr.TransactionMeta.fromXDR(record('c6').rpc.resultMetaXdr, 'base64').toJson().v4.operations; });
  alter('r6', (m) => { m.diagnostic_events.pop(); });
});

test('the archive check rejects duplicate or missing groups and a summary that differs from the transactions', async () => {
  const { groups, wasm } = loadArchive();
  const report = await verifyReceipts();
  assert.deepEqual(verifyArchive(groups, new Uint8Array(wasm)), report);
  assert.throws(() => verifyArchive(groups.slice(1), wasm));
  assert.throws(() => verifyArchive(groups, new Uint8Array()));
  assert.throws(() => verifyArchive([...groups].reverse(), wasm));
  const sample = structuredClone(groups);
  sample[2].burn = sample[0].burn;
  assert.throws(() => verifyArchive(sample, wasm));
  assert.throws(() => verifyArchive(groups.map((g) => ({ ...g, records: g.records.slice(1) })), wasm));
  // an evidence.json that says something else than the transactions, and the error names the transaction
  for (const change of [(s) => { s.signedFee = '3190285'; }, (s) => { s.reason.error = { contract: 13 }; }]) {
    const edited = structuredClone(groups);
    change(edited.at(-1).summaries[1]);
    assert.throws(() => verifyArchive(edited, wasm), /^Error: flat\/r1 1d88c204: evidence\.json /);
  }
});

test('why-failed reads the archive when the RPC does not answer, and says so', () => {
  const script = fileURLToPath(new URL('../probe/why-failed.mjs', import.meta.url));
  const run = (...hashes) => spawnSync(process.execPath, [script, 'http://127.0.0.1:1', ...hashes], { encoding: 'utf8' });
  const { hash } = record('r3');
  const { status, stdout } = run(hash);
  assert.equal(status, 0);
  const shown = JSON.parse(stdout);
  assert.equal(shown.source, 'docs/evidence/circle-testnet-2/tx-' + hash + '.json');
  assert.equal(shown.reason, "NonceAlreadyUsed (Circle's MessageTransmitter, #6908)");
  assert.equal(run('a'.repeat(64)).status, 1);
  assert.equal(run('nothing').status, 2);
});
