// Why a Stellar testnet transaction failed: its first error event, decoded, then the raw error events.
//
//   node scripts/probe/why-failed.mjs [rpc-url] <hash> [<hash> ...]
//
// The testnet RPC keeps a transaction for 7 days. When it no longer has one, or cannot be reached, the copy archived in
// docs/evidence is read instead ("source" says which). Exits non-zero when a transaction is in neither place.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { rpc, xdr } from '@stellar/stellar-sdk';
import { failureReason } from './receipt-check.mjs';

const isHash = (v) => /^[0-9a-f]{64}$/.test(v);
const args = process.argv.slice(2);
const url = args.length && !isHash(args[0]) ? args.shift() : 'https://soroban-testnet.stellar.org';
if (!args.length || !args.every(isHash)) {
  console.error('use: node scripts/probe/why-failed.mjs [rpc-url] <transaction hash, 64 hex digits> [...]');
  process.exit(2);
}
const evidence = new URL('../../docs/evidence/', import.meta.url);

async function fromRpc(hash) {
  const t = await new rpc.Server(url).getTransaction(hash);
  if (t.status === 'NOT_FOUND') throw new Error('not in the RPC (it keeps 7 days)');
  return { source: 'rpc', status: t.status, ledger: t.ledger, result: t.resultXdr, events: (t.diagnosticEventsXdr ?? []).map((e) => e.toXdr('base64')) };
}

function fromArchive(hash) {
  const file = readdirSync(evidence).map((dir) => new URL(dir + '/tx-' + hash + '.json', evidence)).find((f) => existsSync(f));
  if (!file) return null;
  const { rpc: t } = JSON.parse(readFileSync(file, 'utf8'));
  return { source: file.pathname.slice(file.pathname.lastIndexOf('/docs/evidence/') + 1), status: t.status, ledger: t.ledger,
    result: xdr.TransactionResult.fromXDR(t.resultXdr, 'base64'), events: t.diagnosticEventsXdr ?? [] };
}

for (const hash of args) {
  let t;
  try {
    t = await fromRpc(hash);
  } catch (e) {
    t = fromArchive(hash);
    if (!t) {
      console.error(hash.slice(0, 10) + ': ' + e.message + ', and not archived in docs/evidence');
      process.exitCode = 1;
      continue;
    }
  }
  const raw = t.events.map((v) => JSON.stringify(xdr.DiagnosticEvent.fromXDR(v, 'base64').toJson())).filter((j) => j.includes('"error"'));
  console.log(JSON.stringify({
    hash: hash.slice(0, 10), source: t.source, status: t.status, ledger: t.ledger, txResult: t.result?.result?.type,
    reason: t.status === 'FAILED' ? failureReason(t.events)?.text ?? null : null,
    events: raw.slice(0, 4).map((j) => (j.length > 400 ? j.slice(0, 400) + '…' : j)),
  }, null, 1));
}
