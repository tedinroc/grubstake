import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { xdr } from '@stellar/stellar-sdk';
import { verifyReceipts, checkRecord, loadArchive } from '../probe/receipt-proof.mjs';
import { verifyArchive } from '../probe/receipt-check.mjs';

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

test('offline browser and CLI use the same archive and reject duplicate or missing groups', async () => {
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
});
