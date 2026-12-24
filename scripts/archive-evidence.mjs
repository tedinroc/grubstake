// Archive evidence transactions before the testnet RPC window (7 days) drops them: raw
// getTransaction XDR (envelope, result, meta, diagnostic events), the decoded failure reason,
// and Horizon's transaction, operations and effects.
//   node scripts/archive-evidence.mjs <dir> <hash>...
// A hash with 0x in front is a burn on Base Sepolia: burn-<hash>.json gets its transaction, its receipt and the header of
// its block, as a public Base Sepolia node answers them.
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rpc } from '@stellar/stellar-sdk';
import { HEADER_FIELDS, headerHash, transactionHash } from './probe/burn-check.mjs';

export const RPC = 'https://soroban-testnet.stellar.org';
export const HORIZON = 'https://horizon-testnet.stellar.org';
export const BASE_SEPOLIA_RPC = 'https://sepolia.base.org';

const again = async (f, { tries = 8, waitMs = 2500, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) => {
  let e;
  for (let i = 0; i < tries; i++) {
    try {
      return await f();
    } catch (x) {
      e = x;
      await sleep(waitMs);
    }
  }
  throw e;
};
const getJson = (u, how, fetchImpl) => again(async () => { const r = await fetchImpl(u); if (!r.ok) throw new Error(`${r.status} ${u}`); return r.json(); }, how);

/** Written beside its place and then renamed, so that a broken-off run leaves no half file. */
export function writeWhole(file, text) {
  writeFileSync(`${file}.part`, text);
  renameSync(`${file}.part`, file);
}
const asJson = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? String(x) : x), 1) + '\n';

/** tx-<hash>.json in `dir`. Returns what was written. */
export async function archiveTransaction(dir, h, { server = new rpc.Server(RPC), horizon = HORIZON, fetchImpl = fetch, how } = {}) {
  const raw = await again(async () => {
    const r = await server._getTransaction(h);
    if (r.status === 'NOT_FOUND') throw new Error(`${h} is not in the RPC (it keeps 7 days)`);
    return r;
  }, how);
  const parsed = await again(() => server.getTransaction(h), how);
  const diag = [...(parsed.diagnosticEventsXdr ?? [])];
  const errors = diag.map((e) => JSON.stringify(e.toJson ? e.toJson() : e)).filter((j) => /"error"/.test(j))
    .map((j) => {
      const c = j.match(/"contract_id":"(\w+)"/)?.[1];
      const code = j.match(/"error":(\{[^}]*\})/)?.[1];
      const text = j.match(/"string":"([^"]*)"/)?.[1];
      return { contract: c ?? null, error: code ? JSON.parse(code) : null, text: text ?? null };
    });
  const tx = await getJson(`${horizon}/transactions/${h}`, how, fetchImpl);
  const ops = await getJson(`${horizon}/transactions/${h}/operations?limit=50`, how, fetchImpl);
  const effects = await getJson(`${horizon}/transactions/${h}/effects?limit=100`, how, fetchImpl);
  const out = {
    hash: h, status: parsed.status, ledger: parsed.ledger, createdAt: parsed.createdAt,
    failureReason: parsed.status === 'FAILED' ? errors.slice(0, 2) : null,
    rpc: raw, horizon: { transaction: tx, operations: ops._embedded.records, effects: effects._embedded.records },
    archivedAt: new Date().toISOString(),
  };
  writeWhole(join(dir, `tx-${h}.json`), asJson(out));
  return out;
}

/** burn-<hash>.json in `dir`: the burn, its receipt and its block's header, after checking that both hashes come out of them. */
export async function archiveBurn(dir, h, { rpcUrl = BASE_SEPOLIA_RPC, fetchImpl = fetch, how } = {}) {
  const ask = (method, ...params) => again(async () => {
    const r = await fetchImpl(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    if (!r.ok) throw new Error(`${r.status} from the Base Sepolia node`);
    const { result, error } = await r.json();
    if (error || !result) throw new Error(`the Base Sepolia node has no answer to ${method} (${error?.message ?? 'nothing found'})`);
    return result;
  }, how);
  const transaction = await ask('eth_getTransactionByHash', h);
  const receipt = await ask('eth_getTransactionReceipt', h);
  const block = await ask('eth_getBlockByHash', receipt.blockHash, false);
  const header = Object.fromEntries(['hash', ...HEADER_FIELDS].map((k) => [k, block[k]]));
  if (transactionHash(transaction) !== h) throw new Error(`the node's transaction does not hash to ${h}`);
  if (headerHash(header) !== receipt.blockHash) throw new Error(`the header of block ${receipt.blockHash} does not hash to it: Base Sepolia's headers have a field that scripts/probe/burn-check.mjs does not know (${Object.keys(block).join(', ')})`);
  const out = { hash: h, chain: 'Base Sepolia', transaction, receipt, block: header, archivedAt: new Date().toISOString() };
  writeWhole(join(dir, `burn-${h}.json`), asJson(out));
  return out;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [dir, ...hashes] = process.argv.slice(2);
  if (!dir || !hashes.length || !hashes.every((h) => /^(0x)?[0-9a-f]{64}$/.test(h))) throw new Error('usage: archive-evidence.mjs <dir> <hash>...');
  mkdirSync(dir, { recursive: true });
  for (const h of hashes) {
    const burn = h.startsWith('0x');
    const file = join(dir, `${burn ? 'burn' : 'tx'}-${h}.json`);
    if (existsSync(file)) {
      console.log(h.slice(0, 10), 'archived already, left as it is');
      continue;
    }
    const out = await (burn ? archiveBurn : archiveTransaction)(dir, h);
    if (burn) console.log(h.slice(0, 10), out.receipt.status === '0x1' ? 'SUCCESS' : 'REVERTED', BigInt(out.block.number), new Date(Number(out.block.timestamp) * 1000).toISOString());
    else console.log(h.slice(0, 10), out.status, out.ledger, out.failureReason ? JSON.stringify(out.failureReason[0]) : '');
  }
}
