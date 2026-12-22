#!/usr/bin/env node
// One rehearsal landing on testnet down the page's lower re-quote path, against the real chain:
// the relayer runs in this process (startRelayer, the deployment's own key file), its recent-cost
// window is seeded high through the same hook the tests use (app.costs.landed: in-memory points
// that never reach Horizon and are gone when this process ends), and the page's own flow
// (page.mjs landFlow, via e2e-rehearsal.mjs) lands a rehearsal through it. The relayer then quotes
// from the seeded window, the tab measures the signed landing on the public testnet RPC, drops that
// signature as quoted above its measurement, the relayer re-quotes lower on the measurement, and the
// tab signs, measures and submits again.
//
//   node apps/relayer/e2e-lower-requote.mjs [seeded max_fee, default 600000] [amount, default 100]
//
// Rehearsal instance only (TESTUSD and the mock forwarder). Sends at most one transaction (each
// session is single-use); the relayer is stopped before this exits.
import { randomBytes } from 'node:crypto';
import { rpc } from '@stellar/stellar-sdk';
import { RPC_TESTNET, startRelayer } from './server.mjs';
import { rehearsalLanding } from './e2e-rehearsal.mjs';

const seeded = BigInt(process.argv[2] ?? '600000');
const amount = process.argv[3] ?? '100';
const log = (...m) => console.error(new Date().toISOString().slice(11, 19), ...m);
const lines = [];
const r = await startRelayer({ env: { ...process.env, PORT: '0', HOST: '127.0.0.1' }, log: (m) => (lines.push(m), log(`[relayer] ${m}`)) });
let out;
try {
  await r.app.costs.refresh();
  const contract = r.app.config.instances.rehearsal.contract;
  const latest = (await new rpc.Server(RPC_TESTNET).getLatestLedger()).sequence;
  // five points newer than any real landing: they are at least half of the newest ten, so the upper
  // median (the recent cost) is the seeded fee
  for (let i = 1; i <= 5; i++) r.app.costs.landed(contract, { ledger: latest + i, maxFee: seeded, hash: randomBytes(32).toString('hex'), sourceDomain: 6 });
  const inputs = await r.app.costs.quoteInputs(contract, 6);
  log(`seeded: recent cost ${inputs.recentCost} (${inputs.landings} points), ceiling ${inputs.ceiling}`);
  out = await rehearsalLanding({ base: r.url, amount, log });
  out.seeded = { maxFee: seeded, recentCost: inputs.recentCost, ceiling: inputs.ceiling };
  out.relayerQuotes = lines.filter((l) => /^quote /.test(l));
} finally {
  await r.close();
}
console.log(JSON.stringify(out, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2));
process.exit(out?.ok && out.requotes?.down === 1 ? 0 : 1);
