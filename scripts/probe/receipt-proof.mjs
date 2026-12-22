// Verify archived Stellar testnet evidence without a key or an active relayer.
// --live adds Horizon transaction GETs and read-only getLedgerEntries calls.
// There is deliberately no code for transaction submission here.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Address, xdr } from '@stellar/stellar-sdk';
import { PINNED } from '../../apps/web/deployment.mjs';
import { series, verifyArchive, compareHorizon } from './receipt-check.mjs';
export { checkRecord } from './receipt-check.mjs';

const root = new URL('../../', import.meta.url);
const read = (f) => readFileSync(new URL(f, root), 'utf8').trim();
const json = (f) => JSON.parse(read(f));
const bytes = (file) => read(file).replace(/^0x/i, '').toLowerCase();
const wasm = readFileSync(new URL('wasm/gangway.wasm', root));

async function publicRead(url, options = {}) {
  const r = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error('Public testnet lookup failed with HTTP ' + r.status + '. Retain the local evidence.');
  return r.json();
}

async function checkDeployment() {
  const contracts = Object.values(PINNED.instances);
  const keys = contracts.map((v) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: new Address(v.contract).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: xdr.ContractDataDurability.persistent,
  })));
  keys.push(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(PINNED.wasmSha256, 'hex') })));
  const encoded = keys.map((k) => k.toXDR('base64'));
  const reply = await publicRead('https://soroban-testnet.stellar.org', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'getLedgerEntries', id: 1, params: { keys: encoded } }),
  });
  assert(!reply.error, 'The testnet RPC could not return the contract bindings.');
  const { entries, latestLedger } = reply.result;
  assert.equal(entries.length, encoded.length);
  const entry = (n) => xdr.LedgerEntryData.fromXDR(entries.find((v) => v.key === encoded[n]).xdr, 'base64').toJson();
  contracts.forEach((c, n) => {
    const state = entry(n).contract_data.val.contract_instance;
    assert.equal(state.executable.wasm, PINNED.wasmSha256);
    const settings = Object.fromEntries(state.storage.map(({ key, val }) => [key.vec[0].symbol, val.address]));
    assert.deepEqual(settings, { Forwarder: c.forwarder, Usdc: c.token, Xlm: c.xlmSac });
  });
  assert(Buffer.from(entry(contracts.length).contract_code.code, 'hex').equals(wasm));
  return latestLedger;
}

export function loadArchive() {
  const groups = series.map(([id, steps]) => {
    const dir = 'docs/evidence/circle-testnet-' + id + '/';
    const evidence = json(dir + 'evidence.json');
    const expectedNonce = evidence.cctp_nonce ?? evidence.message.cctp_nonce;
    const records = steps.map((step) => {
      const target = step === 'landing' ? evidence.landing : evidence.steps[step];
      assert.match(target.hash, /^[0-9a-f]{64}$/);
      const tx = json(dir + 'tx-' + target.hash + '.json');
      assert.equal(tx.hash, target.hash);
      assert.equal(tx.ledger, target.ledger);
      return tx;
    });
    return { id, recipient: evidence.recipient, expectedNonce, records, burn: evidence.burn.tx,
      message: bytes(dir + 'message.hex'), attestation: bytes(dir + 'attestation.hex') };
  });
  return { groups, wasm };
}

export async function verifyReceipts({ live = false } = {}) {
  const { groups } = loadArchive();
  const result = verifyArchive(groups, wasm);
  if (live) {
    for (const { records } of groups) {
      for (const t of records) {
        await delay(1100);
        const current = await publicRead('https://horizon-testnet.stellar.org/transactions/' + t.hash);
        compareHorizon(t, current);
      }
    }
    result.liveLedger = await checkDeployment();
  }
  return result;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = await verifyReceipts({ live: process.argv.includes('--live') });
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else {
    console.table(result.attempts.map(({ set, step, ledger, hash, status, networkXlm, net }) =>
      ({ set, step, ledger, hash: hash.slice(0, 8), status, networkXlm, netUSDC: net ?? '—' })));
    console.log('5 testnet receipts, 13 deliberate controls. Recipient authorizations and archived results checked.');
    console.log('Sets 1 and flat: one message each, 10 and 30 seconds from the direct call to the landing, with one refused fee change in between.');
    console.log('Historical receipts only. No Circle signature, source finality or future delivery guarantee assessed.');
    if (result.liveLedger) console.log('Horizon matched 18 transactions. Both contract instances and Wasm matched at ledger', result.liveLedger);
  }
}
