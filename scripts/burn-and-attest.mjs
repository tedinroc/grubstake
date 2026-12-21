// Burn on Base Sepolia toward a given Stellar address (for example one made in the demo page,
// whose key stays in the browser) and wait for Circle's attestation. No landing here.
//   node scripts/burn-and-attest.mjs <name> <G...> [amount6=1000000] [--fast]
// --fast (or FAST=1) burns as a Fast Transfer (scripts/burn.sh FAST=1: minFinalityThreshold 1000,
// maxFee from Circle's fee API, recorded in .testnet/<name>.fee.json); the default is Standard.
// Writes .testnet/<name>.{json,msg,att}; resumable (never burns twice for the same name).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { lookup } from '../packages/sdk/src/iris.mjs';
import { assertForwarderRoute } from '../packages/sdk/src/message.mjs';

const FORWARDER_HEX = '3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e';
const argv = process.argv.slice(2);
const fast = argv.includes('--fast') || process.env.FAST === '1';
const [name, recipient, amount6 = '1000000'] = argv.filter((a) => a !== '--fast');
if (!/^[a-z0-9-]+$/.test(name ?? '') || !/^G[A-Z2-7]{55}$/.test(recipient ?? '') || !/^[1-9]\d*$/.test(amount6)) {
  throw new Error('usage: burn-and-attest.mjs <name> <G...> [amount6] [--fast]');
}
const mode = fast ? 'fast' : 'standard';
const log = (...m) => console.error(new Date().toISOString().slice(11, 19), ...m);
const statePath = `.testnet/${name}.json`;
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
if (state.recipient && state.recipient !== recipient) throw new Error('name already used for another recipient');
// Older state files carry no mode: those burns were Standard.
if (state.burnTx && (state.mode ?? 'standard') !== mode) throw new Error(`name already used for a ${state.mode ?? 'standard'} burn`);
let burnTx = state.burnTx;
if (!burnTx) {
  const evmKey = readFileSync('.testnet/evm.secret', 'utf8').trim();
  burnTx = execFileSync('bash', ['scripts/burn.sh'], {
    env: { ...process.env, EVM_PRIVATE_KEY: evmKey, RECIPIENT: recipient, AMOUNT: amount6, BURN_PREFIX: `.testnet/${name}`, FAST: fast ? '1' : '0' },
    encoding: 'utf8',
  }).trim().split('\n').pop();
  if (!/^0x[0-9a-f]{64}$/i.test(burnTx)) throw new Error(`burn did not return a tx hash: ${burnTx}`);
  writeFileSync(statePath, JSON.stringify({ recipient, burnTx, amount6, mode }, null, 2) + '\n');
}
log('burn', burnTx, `(${mode})`);
const deadline = Date.now() + 60 * 60_000;
let att;
for (;;) {
  try {
    const r = await lookup({ sourceDomain: 6, txHash: burnTx });
    if (r.status === 'complete') { att = r; break; }
  } catch (e) {
    log('iris lookup error (retrying):', e.message);
  }
  if (Date.now() > deadline) throw new Error('attestation not ready after 60 minutes; rerun to resume');
  await new Promise((res) => setTimeout(res, fast ? 5_000 : 15_000));
}
const parsed = assertForwarderRoute(att.parsed, FORWARDER_HEX);
if (parsed.recipient !== recipient) throw new Error('attested recipient differs');
// What Circle attested: the finality it executed at (1000 Fast, 2000 Standard), the fee it took
// (feeExecuted, at most maxFee) and, for Fast, the Stellar ledger the attestation expires at.
const msg = Buffer.from(att.message.replace(/^0x/, ''), 'hex');
const attested = {
  minFinalityThreshold: msg.readUInt32BE(140),
  finalityThresholdExecuted: msg.readUInt32BE(144),
  maxFee6: String(parsed.maxFee6),
  feeExecuted6: String(parsed.feeExecuted6),
  expirationBlock: String(parsed.expirationBlock),
};
writeFileSync(`.testnet/${name}.msg`, att.message.replace(/^0x/, ''));
writeFileSync(`.testnet/${name}.att`, att.attestation.replace(/^0x/, ''));
writeFileSync(
  statePath,
  JSON.stringify({ recipient, burnTx, amount6, mode, nonce: parsed.nonce, arrival7: String(parsed.arrival7), ...attested }, null, 2) + '\n',
);
log('attested; nonce', parsed.nonce, 'arrival7', String(parsed.arrival7), JSON.stringify(attested));
if (fast && attested.finalityThresholdExecuted !== 1000) log(`warning: burned as Fast but attested at finality ${attested.finalityThresholdExecuted}`);
