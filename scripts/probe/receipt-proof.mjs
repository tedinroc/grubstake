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
    const summaries = steps.map((step) => (step === 'landing' ? evidence.landing : evidence.steps[step]));
    const records = summaries.map((target) => {
      assert.match(target.hash, /^[0-9a-f]{64}$/);
      const tx = json(dir + 'tx-' + target.hash + '.json');
      assert.equal(tx.hash, target.hash);
      assert.equal(tx.ledger, target.ledger);
      return tx;
    });
    return { id, recipient: evidence.recipient, expectedNonce, records, summaries, record: evidence, burn: evidence.burn.tx,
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

const COLUMNS = [['set', 6], ['step', 9], ['ledger', 9], ['hash', 10], ['network XLM', 13], ['kept USDC', 11]];
const line = (cells) => cells.map((cell, i) => String(cell).padEnd(COLUMNS[i][1])).join('');

function printAttempts(attempts) {
  console.log(line(COLUMNS.map(([name]) => name)) + 'result');
  for (const t of attempts) {
    console.log(line([t.set, t.step, t.ledger, t.hash.slice(0, 8), t.networkXlm, t.net ?? '-']) + (t.reason ? 'FAILED   ' + t.reason.text : 'SUCCESS'));
    const note = t.fee !== t.signedFee ? 'fee submitted ' + t.fee + ', fee signed ' + t.signedFee
      : t.step === 'r6' ? 'fee signed and submitted ' + t.fee + ', arrival ' + t.postCircle : null;
    if (note) console.log(line(COLUMNS.map(() => '')) + '         ' + note);
  }
  console.log('The steps are explained in docs/evidence/README.md, under Refusals.');
}

function printFeeSplit({ hash, arrival, fee, net, advanceXlm, declaredXlm, chargedXlm, advanceValue, networkFee, service, fromEvidenceFile: own }) {
  const row = (what, usdc, from) => console.log('  ' + what.padEnd(44) + usdc + '   ' + from);
  console.log('\nThe fee of deposit ' + hash.slice(0, 8) + ', recomputed. ' + arrival + ' USDC arrived.');
  row(advanceXlm + ' XLM at ' + own.xlmUsd + ' USD', advanceValue, "XLM from the ledger, price from the relayer's own record");
  row('network fee as quoted, ' + own.quotedNetworkXlm + ' XLM', networkFee, "quote and price from the relayer's own record");
  row('service fee', service, 'the published flat fee');
  row('total', fee, 'equals the fee on the ledger, signed by the recipient');
  console.log('  Of the quoted network fee the transaction declared ' + declaredXlm + ' XLM and the ledger charged ' + chargedXlm + ' XLM.');
  console.log("  The recipient's two limits, from its own record:");
  console.log('    keep at least ' + own.leastKept + ' USDC. It kept ' + net + '.');
  console.log('    pay a fee of at most ' + own.highestFee + ' USDC. It paid ' + fee + '.');
  console.log('  The price, the quoted network fee and the limits are not on the ledger. They come from');
  console.log('  docs/evidence/circle-testnet-flat/evidence.json.');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  let result;
  try {
    result = await verifyReceipts({ live: process.argv.includes('--live') });
  } catch (e) {
    console.error('proof FAILED: ' + e.message);
    process.exit(1);
  }
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else {
    printAttempts(result.attempts);
    printFeeSplit(result.feeSplit);
    console.log('\n5 deposits and 13 refusals match the archived ledger data: hashes, signatures, results, reasons and balances.');
    console.log('Set 1 took 10 seconds from the first refusal to the deposit, set flat 30 seconds.');
    console.log("Not checked: Circle's attestation, and finality on Base.");
    if (result.liveLedger) console.log('Horizon matched 18 transactions. Both contract instances and Wasm matched at ledger', result.liveLedger);
  }
}
