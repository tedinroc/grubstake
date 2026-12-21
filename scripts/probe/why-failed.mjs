// Decode why a transaction failed: result code, plus error events/diagnostics if the RPC kept them.
import { rpc } from '@stellar/stellar-sdk';
const s = new rpc.Server(process.argv[2] ?? 'https://soroban-testnet.stellar.org');
for (const h of process.argv.slice(3)) {
  const g = await s.getTransaction(h);
  const res = g.resultXdr;
  const opRes = res?.result?.results?.[0];
  const line = { hash: h.slice(0, 10), status: g.status, ledger: g.ledger, txResult: res?.result?.type, op: JSON.stringify(opRes?.tr ?? opRes ?? null).slice(0, 160) };
  const evs = [...(g.diagnosticEventsXdr ?? [])];
  const meta = g.resultMetaXdr;
  try {
    const v = meta?.type ? meta[meta.type] : null;
    for (const e of v?.diagnosticEvents ?? v?.sorobanMeta?.diagnosticEvents ?? []) evs.push(e);
  } catch {}
  line.events = evs.map((e) => {
    const j = JSON.stringify(e.toJson ? e.toJson() : e);
    return j.length > 400 ? j.slice(0, 400) + '…' : j;
  }).filter((j) => /error|Error/.test(j)).slice(0, 4);
  console.log(JSON.stringify(line, null, 1));
}
