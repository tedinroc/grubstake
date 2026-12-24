// Verify archived Stellar testnet evidence without a key or an active relayer.
// --live adds Horizon transaction GETs and read-only getLedgerEntries calls.
// --sign-first DIR checks the run in which the recipient signed first in another folder than docs/evidence.
// There is deliberately no code for transaction submission here.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Address, xdr } from '@stellar/stellar-sdk';
import { PINNED } from '../../apps/web/deployment.mjs';
import { lookup } from '../../packages/sdk/src/iris.mjs';
import { parseMessage } from '../../packages/sdk/src/message.mjs';
import { attestersOf } from './burn-check.mjs';
import { series, verifyArchive, compareHorizon } from './receipt-check.mjs';
import { STEPS, loadSignFirst, notOffline, verifySignFirst } from './sign-first-check.mjs';
export { checkRecord } from './receipt-check.mjs';

const root = new URL('../../', import.meta.url);
const read = (f) => readFileSync(new URL(f, root), 'utf8').trim();
const json = (f) => JSON.parse(read(f));
const bytes = (file) => read(file).replace(/^0x/i, '').toLowerCase();
const wasm = readFileSync(new URL('wasm/gangway.wasm', root));
export const signFirstWasm = readFileSync(new URL('wasm/sign_first.wasm', root));
export const signFirstWasmSha256 = read('wasm/sign_first.wasm.sha256').slice(0, 64);
/** Where the archived run of contracts/sign-first is, once there is one. */
export const SIGN_FIRST_DIR = fileURLToPath(new URL('docs/evidence/circle-testnet-sign-first', root));

/** A live check could not be made. It says nothing about the archived files. */
class NoAnswer extends Error {}

/** One question to a public testnet service, asked again after a lost connection, a busy answer or a failing service. `missing`: what a 404 stands for, if it may. */
async function publicRead(url, options = {}, { missing, tries = 5, waitMs = 2500 } = {}) {
  const failed = (why) => 'Public testnet lookup failed (' + new URL(url).hostname + ': ' + why + '). Retain the local evidence.';
  let last;
  for (let i = 0; i < tries; i++) {
    if (i) await delay(waitMs);
    let r;
    try {
      r = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20_000) });
      if (r.ok) return await r.json();
      last = 'HTTP ' + r.status;
    } catch (e) {
      last = e.cause?.code ?? e.message;
      continue;
    }
    if (r.status === 404 && missing !== undefined) return missing;
    if (r.status !== 429 && r.status < 500) throw new Error(failed(last)); // an answer: it does not have what was asked for
  }
  throw new NoAnswer(failed(last));
}

/** Reads contracts on testnet: the Wasm they run, byte for byte, and the token, XLM contract and forwarder they are bound to. */
export async function checkDeployment(contracts = Object.values(PINNED.instances), wasmSha256 = PINNED.wasmSha256, code = wasm) {
  const keys = contracts.map((v) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: new Address(v.contract).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: xdr.ContractDataDurability.persistent,
  })));
  keys.push(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmSha256, 'hex') })));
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
    assert.equal(state.executable.wasm, wasmSha256);
    const settings = Object.fromEntries(state.storage.map(({ key, val }) => [key.vec[0].symbol, val.address]));
    assert.deepEqual(settings, { Forwarder: c.forwarder, Usdc: c.token, Xlm: c.xlmSac });
  });
  assert(Buffer.from(entry(contracts.length).contract_code.code, 'hex').equals(code));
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

/** The addresses that signed the attestations of the five earlier deposits: the same two, in the same order, every time. */
export function earlierAttesters() {
  const all = loadArchive().groups.map((g) => attestersOf(g.message, g.attestation));
  for (const one of all) assert.deepEqual(one, all[0], 'The earlier deposits were attested by different keys.');
  return all[0];
}

/** Asks Base Sepolia for an archived burn and its block, and Circle which message it became. False when Circle's API no longer has it. */
export async function compareBurn(b, message) {
  const ask = async (method, ...params) => {
    const { result } = await publicRead('https://sepolia.base.org', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!result) throw new NoAnswer('The public Base Sepolia node has no answer about the burn ' + b.hash + ' (' + method + '). Retain the local evidence.');
    return result;
  };
  const receipt = await ask('eth_getTransactionReceipt', b.hash);
  assert.equal(receipt.blockHash, b.block.hash, 'Base Sepolia has the burn ' + b.hash + ' in another block.');
  assert.equal(receipt.status, '0x1');
  assert.equal((await ask('eth_getBlockByNumber', b.block.number, false)).hash, b.block.hash, 'Base Sepolia has another block ' + b.block.number + '.');
  const told = await lookup({ sourceDomain: 6, txHash: b.hash, fetchImpl: async (url) => new Response(JSON.stringify(await publicRead(url, {}, { missing: {} }))) }).catch((e) => {
    if (e instanceof NoAnswer) return { status: 'unknown' };
    throw e;
  });
  if (told.status !== 'complete') return false;
  assert.equal(told.parsed.nonce, parseMessage(message).nonce, "Circle's API has another message for the burn " + b.hash + '.');
  return true;
}

/** The run in which the recipient signed first, or null while none is archived. `live` asks both networks for it again. */
export async function verifySignFirstRun({ dir = SIGN_FIRST_DIR, live = false } = {}) {
  if (!existsSync(dir)) return null;
  const run = loadSignFirst(dir);
  const result = verifySignFirst(run, { attesters: earlierAttesters(), wasmSha256: signFirstWasmSha256 });
  if (!live) return result;
  for (const t of Object.values(run.records)) {
    await delay(1100);
    compareHorizon(t, await publicRead('https://horizon-testnet.stellar.org/transactions/' + t.hash));
  }
  result.circleNamed = 0;
  for (const [name, b] of Object.entries(run.burns ?? {})) result.circleNamed += Number(await compareBurn(b, run.messages[name].message));
  const { instance, contract } = result;
  result.liveLedger = await checkDeployment([{ ...PINNED.instances[instance], contract }], signFirstWasmSha256, signFirstWasm);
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

const clock = (sec) => new Date(sec * 1000).toISOString().slice(0, 19).replace('T', ' ');
const SAID = {
  commit: 'hash of the signed entry on the ledger, as a memo', dust: 'the small deposit, under the signature', other: 'the first deposit, sent by another relayer for itself',
  ok: 'the first deposit, sent by the relayer the signature names', used: 'the second deposit, under the same signature', direct: 'the second deposit, by the forwarder alone',
};

/** What the proof says about the run in which the recipient signed first: verifySignFirst's answer, printed. */
export function printSignFirst(r) {
  const unit = r.instance === 'circle' ? 'USDC' : 'TESTUSD';
  console.log('\nOne signature made before the deposit' + (r.instance === 'circle' ? '.' : '. Test token and mock forwarder, not Circle.'));
  console.log('  signed at ledger ' + r.terms.signedAtLedger + ': at least ' + r.terms.minArrival + ' ' + unit + ', fee ' + r.terms.fee + ', ' + r.terms.advanceXlm + ' XLM, until ledger ' + r.terms.validUntilLedger);
  console.log('  for relayer ' + r.relayer + '\n  on contract ' + r.contract + (PINNED.signFirst?.[r.instance] ? '' : ' (as evidence.json has it; none is pinned yet)') + '\n  entry ' + r.offerId + '\n');
  const rows = r.attempts.map((a) => [a.time, a.step, a.ledger, a.hash.slice(0, 8), SAID[a.step], a.reason ? 'FAILED   ' + a.reason.text : 'SUCCESS' + (a.kept ? '  ' + a.kept + ' ' + unit + ' to the recipient' : '')]);
  for (const d of r.deposits) if (d.burn) rows.push([d.burn.time, 'burn', 'Base', d.burn.hash.slice(2, 10), Number(d.burn.amount6) / 1e6 + ' USDC, ' + d.burn.afterCommit + ' s after the memo', 'SUCCESS']);
  for (const [t, ...cells] of rows.sort((a, b) => a[0] - b[0])) console.log('  ' + [clock(t), ...cells].map((c, i) => String(c).padEnd([21, 8, 9, 10, 60, 0][i])).join('').trimEnd());
  const circle = r.instance === 'circle';
  console.log('\n  Checked from the files alone:');
  for (const t of [
    'the memo is the hash of the signed entry in the delivery', circle && 'by the recorded times it was on the ledger before each of the three burns, and by its own time bound it could not have been applied after them',
    'the recipient signed exactly the arguments the delivery was called with', circle && 'each message is what its burn asked for, signed by the attester keys of the five earlier deposits',
    'the recorded reason of each refusal, and that by the record it left nothing behind', 'what the delivery created and paid, and that the forwarder alone credited the second deposit in full',
  ]) if (t) console.log('  - ' + t);
  if (r.unchecked) console.log('  evidence.json lists ' + r.unchecked + ' more on the ledger that had to be repeated. The records of these are not archived, and nothing of them was checked.');
  console.log('  The files cannot show:');
  for (const t of notOffline(r.instance)) console.log('  - ' + t.replaceAll('`', ''));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { values: o } = parseArgs({ options: { live: { type: 'boolean', default: false }, json: { type: 'boolean', default: false }, 'sign-first': { type: 'string' } } });
  let result;
  let signFirst;
  try {
    result = await verifyReceipts({ live: o.live });
    if (o['sign-first'] && !existsSync(o['sign-first'])) throw new Error('there is no folder ' + o['sign-first']);
    signFirst = await verifySignFirstRun({ live: o.live, ...(o['sign-first'] ? { dir: o['sign-first'] } : {}) });
  } catch (e) {
    console.error((e instanceof NoAnswer ? 'proof NOT FINISHED: ' : 'proof FAILED: ') + e.message);
    process.exit(1);
  }
  if (o.json) console.log(JSON.stringify({ ...result, signFirst }, (_, x) => (typeof x === 'bigint' ? String(x) : x), 2));
  else {
    printAttempts(result.attempts);
    printFeeSplit(result.feeSplit);
    console.log('\n5 deposits and 13 refusals match the archived ledger data: hashes, signatures, results, reasons and balances.');
    console.log('Set 1 took 10 seconds from the first refusal to the deposit, set flat 30 seconds.');
    console.log("Not checked for these five: Circle's attestation, and finality on Base.");
    if (result.liveLedger) console.log('Horizon matched 18 transactions. Both contract instances and Wasm matched at ledger', result.liveLedger);
    if (signFirst) printSignFirst(signFirst);
    else console.log('\nNo run of contracts/sign-first is archived in docs/evidence yet, so nothing of it was checked.');
    if (signFirst?.liveLedger) console.log('  Horizon matched its ' + Object.keys(STEPS).length + ' transactions' + (signFirst.instance === 'circle' ? ', Base Sepolia its 3 burns and their blocks, Circle\'s API the messages of ' + signFirst.circleNamed + ' of the 3' : '') + ', and the contract and its Wasm matched at ledger ' + signFirst.liveLedger + '.');
  }
}
