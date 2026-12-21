// Archive evidence transactions before the testnet RPC window (7 days) drops them: raw
// getTransaction XDR (envelope, result, meta, diagnostic events), the decoded failure reason,
// and Horizon's transaction, operations and effects.
//   node scripts/archive-evidence.mjs <dir> <hash>...
import { mkdirSync, writeFileSync } from 'node:fs';
import { rpc } from '@stellar/stellar-sdk';

const [dir, ...hashes] = process.argv.slice(2);
const server = new rpc.Server('https://soroban-testnet.stellar.org');
const HORIZON = 'https://horizon-testnet.stellar.org';
const retry = async (f) => { let e; for (let i = 0; i < 8; i++) { try { return await f(); } catch (x) { e = x; await new Promise((r) => setTimeout(r, 2500)); } } throw e; };
const getJson = (u) => retry(async () => { const r = await fetch(u); if (!r.ok) throw new Error(`${r.status} ${u}`); return r.json(); });
const b64 = (x) => (x?.toXDR ? x.toXDR('base64') : x ?? null);

mkdirSync(dir, { recursive: true });
for (const h of hashes) {
  const raw = await retry(async () => {
    const r = await server._getTransaction(h);
    if (r.status === 'NOT_FOUND') throw new Error('not found');
    return r;
  });
  const parsed = await retry(() => server.getTransaction(h));
  const diag = [...(parsed.diagnosticEventsXdr ?? [])];
  const errors = diag.map((e) => JSON.stringify(e.toJson ? e.toJson() : e)).filter((j) => /"error"/.test(j))
    .map((j) => {
      const c = j.match(/"contract_id":"(\w+)"/)?.[1];
      const code = j.match(/"error":(\{[^}]*\})/)?.[1];
      const text = j.match(/"string":"([^"]*)"/)?.[1];
      return { contract: c ?? null, error: code ? JSON.parse(code) : null, text: text ?? null };
    });
  const tx = await getJson(`${HORIZON}/transactions/${h}`);
  const ops = await getJson(`${HORIZON}/transactions/${h}/operations?limit=50`);
  const effects = await getJson(`${HORIZON}/transactions/${h}/effects?limit=100`);
  const out = {
    hash: h, status: parsed.status, ledger: parsed.ledger, createdAt: parsed.createdAt,
    failureReason: parsed.status === 'FAILED' ? errors.slice(0, 2) : null,
    rpc: raw, horizon: { transaction: tx, operations: ops._embedded.records, effects: effects._embedded.records },
    archivedAt: new Date().toISOString(),
  };
  writeFileSync(`${dir}/tx-${h}.json`, JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? String(v) : v), 1) + '\n');
  console.log(h.slice(0, 10), parsed.status, parsed.ledger, out.failureReason ? JSON.stringify(out.failureReason[0]) : '');
}
