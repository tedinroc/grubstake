// The real thing on testnet: burn Circle test USDC on Base Sepolia toward a fresh
// Stellar address that has no account (checked first: Horizon must answer HTTP 404),
// wait for Circle's attestation, check the
// message is routed through Circle's forwarder, then put B0, R1 and the landing on
// the ledger through Circle's real CctpForwarder.
//
//   node scripts/real-run.mjs <name> [amount6=1000000]
//
// Needs: .testnet/evm.secret funded with Base Sepolia ETH and Circle faucet USDC,
// .testnet/gw-relayer.secret (a funded testnet account with a USDC trustline).
// Writes .testnet/<name>.{secret,json,msg,att,evidence.json}. Never prints secrets.
import { execFileSync } from 'node:child_process';
import { existsSync, openSync, writeSync, closeSync, writeFileSync, readFileSync } from 'node:fs';
import { Keypair } from '@stellar/stellar-sdk';
import { lookup } from '../packages/sdk/src/iris.mjs';
import { assertForwarderRoute } from '../packages/sdk/src/message.mjs';
import { HORIZON_MAINNET, ORDER_BOOK_PATH, formatPrice7, midpointPrice7, quoteFee } from '../packages/sdk/src/quote.mjs';
import { FEE_BPS, FEE_MIN7, NETWORK_FEE_STROOPS } from '../apps/relayer/server.mjs';
import { strictHorizonAbsent } from './horizon-absent.mjs';

const deployments = JSON.parse(readFileSync('deployments/testnet.json', 'utf8'));
const LANDING = deployments.landing.contract;
const FORWARDER = deployments.landing.forwarder;
const FORWARDER_HEX = '3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e'; // CA66Q2WF...T4VSZ
const BASE_SEPOLIA_DOMAIN = 6;

const [name, amount6 = '1000000'] = process.argv.slice(2);
if (!name || !/^[a-z0-9-]+$/.test(name)) throw new Error('usage: real-run.mjs <name> [amount6]');
const log = (...m) => console.error(new Date().toISOString().slice(11, 19), ...m);

// Resumable: a rerun with the same name reuses the recipient and the burn, never burns twice.
const statePath = `.testnet/${name}.json`;
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};

// 1. A fresh recipient that has never had an account.
let kp;
if (existsSync(`.testnet/${name}.secret`)) {
  kp = Keypair.fromSecret(readFileSync(`.testnet/${name}.secret`, 'utf8').trim());
  log('resuming with recipient', kp.publicKey());
} else {
  kp = Keypair.random();
  const fd = openSync(`.testnet/${name}.secret`, 'wx', 0o600);
  writeSync(fd, kp.secret() + '\n');
  closeSync(fd);
  log('recipient', kp.publicKey());
}

// 2. Burn on Base Sepolia (scripts/burn.sh: approve + depositForBurnWithHook, Standard finality).
let burnTx = state.burnTx;
if (burnTx) {
  log('burn already sent', burnTx);
} else {
  // Strict pre-check: only Horizon's HTTP 404 counts as "no account"; network errors are
  // retried and never read as absent. Recorded with its time in .testnet/<name>.horizon404.json.
  const absent = await strictHorizonAbsent(kp.publicKey(), { log });
  writeFileSync(`.testnet/${name}.horizon404.json`, JSON.stringify(absent, null, 2) + '\n');
  log('Horizon 404 for the recipient at', absent.checkedAt);
  const evmKey = readFileSync('.testnet/evm.secret', 'utf8').trim();
  burnTx = execFileSync('bash', ['scripts/burn.sh'], {
    env: { ...process.env, EVM_PRIVATE_KEY: evmKey, RECIPIENT: kp.publicKey(), AMOUNT: amount6, BURN_PREFIX: `.testnet/${name}` },
    encoding: 'utf8',
  }).trim().split('\n').pop();
  if (!/^0x[0-9a-f]{64}$/i.test(burnTx)) throw new Error(`burn did not return a tx hash: ${burnTx}`);
  writeFileSync(statePath, JSON.stringify({ recipient: kp.publicKey(), burnTx, amount6 }, null, 2) + '\n');
}
log('burn', burnTx, `https://sepolia.basescan.org/tx/${burnTx}`);

// 3. Circle's attestation (Standard finality on Base Sepolia: expect 15-20 minutes).
// Network errors are retried; only the 60-minute deadline ends the wait.
const deadline = Date.now() + 60 * 60_000;
let att;
for (;;) {
  try {
    const r = await lookup({ sourceDomain: BASE_SEPOLIA_DOMAIN, txHash: burnTx });
    if (r.status === 'complete') { att = r; break; }
  } catch (e) {
    log('iris lookup error (retrying):', e.message);
  }
  if (Date.now() > deadline) throw new Error('attestation not ready after 60 minutes; rerun to resume');
  await new Promise((res) => setTimeout(res, 15_000));
}
const parsed = assertForwarderRoute(att.parsed, FORWARDER_HEX);
if (parsed.recipient !== kp.publicKey()) throw new Error('attested recipient differs from ours');
const strip = (h) => h.replace(/^0x/, '');
writeFileSync(`.testnet/${name}.msg`, strip(att.message));
writeFileSync(`.testnet/${name}.att`, strip(att.attestation));
writeFileSync(
  `.testnet/${name}.json`,
  JSON.stringify({ recipient: kp.publicKey(), burnTx, amount6, nonce: parsed.nonce, arrival7: String(parsed.arrival7) }, null, 2) + '\n',
);
log('attested; nonce', parsed.nonce, 'arrival7', String(parsed.arrival7));

// 4. B0, R1, then the landing, through Circle's forwarder.
// The relayer service's published policy (apps/relayer/server.mjs): the XLM advance and the
// network fee at the mainnet order-book price, plus the flat service fee; refused, never capped,
// when the arrival cannot cover it. (The 2026-12-19 evidence runs used an older service fee of
// max(0.05, 2%); their evidence.json files record the fee actually used.)
const XLM_ADVANCE7 = 16_000_000n;
const book = await (await fetch(`${HORIZON_MAINNET}${ORDER_BOOK_PATH}`)).json();
const q = quoteFee({
  arrival7: parsed.arrival7,
  xlmAdvance7: XLM_ADVANCE7,
  xlmUsd: formatPrice7(midpointPrice7(book)),
  networkFeeStroops: NETWORK_FEE_STROOPS,
  marginBps: FEE_BPS,
  minFee7: FEE_MIN7,
});
if (!q.ok) throw new Error(`the arrival does not cover the fee (${q.reason}); burn more`);
const fee = String(q.fee7);
const out = execFileSync(
  'node',
  [
    'scripts/evidence.mjs',
    '--contract', LANDING,
    '--forwarder', FORWARDER,
    '--message', `@.testnet/${name}.msg`,
    '--attestation', `@.testnet/${name}.att`,
    '--fee', fee,
    '--xlm', String(XLM_ADVANCE7),
    '--relayer-secret-file', '.testnet/gw-relayer.secret',
    '--recipient-secret-file', `.testnet/${name}.secret`,
  ],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
);
writeFileSync(`.testnet/${name}.evidence.json`, out);
console.log(out);
