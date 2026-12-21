import { rpc, xdr, Address } from '@stellar/stellar-sdk';
const s = new rpc.Server('https://soroban-testnet.stellar.org');
const latest = (await s.getLatestLedger()).sequence;
for (const id of process.argv.slice(2)) {
  const e = await s.getContractData(id, xdr.ScVal.scvLedgerKeyContractInstance(), rpc.Durability.Persistent);
  console.log(id.slice(0, 8), 'instance live until', e.liveUntilLedgerSeq, '=', ((e.liveUntilLedgerSeq - latest) / 17280).toFixed(1), 'days');
}
console.log('latest', latest);
