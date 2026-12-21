#!/usr/bin/env node
// Land one attested CCTP message through the landing contract.
//
//   node scripts/land.mjs --network testnet --contract C... \
//     --message <hex|@file> --attestation <hex|@file> --fee N --xlm N \
//     --relayer-secret-file PATH --recipient-secret-file PATH [--usdc C...] [--simulate-only]
//
// --fee is in USDC base units (7 decimals on Stellar), --xlm in stroops. --usdc is the token
// contract the recipient signs for; for an instance in deployments/testnet.json it is read from there.
// Secrets are read from files and never printed. Prints one JSON object on stdout;
// on failure prints {"error": ...} on stderr and exits 1 (2 for usage errors).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Keypair, Networks, rpc } from '@stellar/stellar-sdk';
import { parseMessage } from '../packages/sdk/src/message.mjs';
import { land, recipientSignerFromKeypair } from '../packages/sdk/src/land.mjs';

const NETWORKS = {
  testnet: {
    rpc: 'https://soroban-testnet.stellar.org',
    passphrase: Networks.TESTNET,
    explorer: 'https://stellar.expert/explorer/testnet/tx/',
  },
};

class UsageError extends Error {}

const USAGE = `usage: node scripts/land.mjs --network testnet --contract C... \\
  --message <hex|@file> --attestation <hex|@file> --fee N --xlm N \\
  --relayer-secret-file PATH --recipient-secret-file PATH \\
  [--usdc C...] [--simulate-only] [--rpc URL] [--valid-for-ledgers N] [--inclusion-fee N]`;

/** The token of a deployed instance (deployments/testnet.json, or `d`), or undefined. */
export function deployedToken(contractId, d = JSON.parse(readFileSync(fileURLToPath(new URL('../deployments/testnet.json', import.meta.url)), 'utf8'))) {
  if (d.landing?.contract === contractId) return d.landing.usdc_sac;
  if (d.mock_rehearsal?.contract === contractId) return d.mock_rehearsal.test_token_sac;
  return undefined;
}

function hexArg(value, name) {
  if (!value) throw new UsageError(`--${name} is required`);
  const text = value.startsWith('@') ? readFileSync(value.slice(1), 'utf8') : value;
  const h = text.trim().replace(/^0x/i, '');
  if (!h || h.length % 2 !== 0 || /[^0-9a-fA-F]/.test(h)) throw new UsageError(`--${name} is not hex`);
  return h;
}

function intArg(value, name) {
  if (value === undefined) throw new UsageError(`--${name} is required`);
  if (!/^\d+$/.test(value)) throw new UsageError(`--${name} must be a non-negative integer`);
  return BigInt(value);
}

function secretFile(path, name) {
  if (!path) throw new UsageError(`--${name} is required`);
  const text = readFileSync(path, 'utf8').trim();
  try {
    return Keypair.fromSecret(text);
  } catch {
    // Never echo the file's content.
    throw new UsageError(`--${name}: the file does not hold a valid S... secret`);
  }
}

const json = (v) =>
  JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? Buffer.from(x).toString('hex') : x), 2);

async function main(argv) {
  const { values: a } = parseArgs({
    args: argv,
    options: {
      network: { type: 'string', default: 'testnet' },
      rpc: { type: 'string' },
      contract: { type: 'string' },
      usdc: { type: 'string' },
      message: { type: 'string' },
      attestation: { type: 'string' },
      fee: { type: 'string' },
      xlm: { type: 'string' },
      'relayer-secret-file': { type: 'string' },
      'recipient-secret-file': { type: 'string' },
      'simulate-only': { type: 'boolean', default: false },
      'valid-for-ledgers': { type: 'string', default: '60' },
      'inclusion-fee': { type: 'string', default: '100' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (a.help) {
    console.log(USAGE);
    return;
  }
  const net = NETWORKS[a.network];
  if (!net) throw new UsageError(`--network ${a.network} is not supported (only: ${Object.keys(NETWORKS).join(', ')})`);
  if (!a.contract || !/^C[A-Z2-7]{55}$/.test(a.contract)) throw new UsageError('--contract must be a C... contract id');
  const messageHex = hexArg(a.message, 'message');
  const attestationHex = hexArg(a.attestation, 'attestation');
  const fee = intArg(a.fee, 'fee');
  const xlm = intArg(a.xlm, 'xlm');
  const validForLedgers = Number(intArg(a['valid-for-ledgers'], 'valid-for-ledgers'));
  const inclusionFee = intArg(a['inclusion-fee'], 'inclusion-fee').toString();
  const relayerKeypair = secretFile(a['relayer-secret-file'], 'relayer-secret-file');
  const recipientKeypair = secretFile(a['recipient-secret-file'], 'recipient-secret-file');

  // Everything below is checked before any network call.
  const parsed = parseMessage(messageHex);
  if (parsed.recipient !== recipientKeypair.publicKey()) {
    throw new UsageError(`the recipient secret is for ${recipientKeypair.publicKey()}, but the message lands in ${parsed.recipient}`);
  }
  const usdc = a.usdc ?? deployedToken(a.contract);
  if (!usdc || !/^C[A-Z2-7]{55}$/.test(usdc)) throw new UsageError('--usdc C... is required for a contract that is not in deployments/testnet.json');
  // The signer's own expectation, built from the CLI arguments rather than taken from land().
  const expect = { contractId: a.contract, relayer: relayerKeypair.publicKey(), bindHex: parsed.nonce, fee, xlm, usdc };
  const recipientSign = recipientSignerFromKeypair(recipientKeypair, {
    expect,
    networkPassphrase: net.passphrase,
    validForLedgers,
  });

  const rpcUrl = a.rpc ?? net.rpc;
  const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
  const r = await land({
    server,
    networkPassphrase: net.passphrase,
    contractId: a.contract,
    relayerKeypair,
    recipientSign,
    messageHex,
    attestationHex,
    fee,
    xlm,
    usdc,
    validForLedgers,
    inclusionFee,
    simulateOnly: a['simulate-only'],
    log: (s) => process.stderr.write(`.. ${s}\n`),
  });

  const head = { network: a.network, contract: a.contract, relayer: r.relayer, recipient: r.recipient, bind: r.bind };
  if (r.simulated) {
    console.log(json({ ...head, simulateOnly: true, latestLedger: r.latestLedger, validUntilLedger: r.validUntilLedger, wouldReturn: r.wouldReturn, resources: r.resources }));
    return;
  }
  console.log(
    json({
      ...head,
      hash: r.hash,
      ledger: r.ledger,
      landed: r.landed,
      explorer: `${net.explorer}${r.hash}`,
      resources: {
        instructions: r.resources.instructions,
        diskReadBytes: r.resources.diskReadBytes,
        writeBytes: r.resources.writeBytes,
        resourceFee: r.resources.resourceFee,
      },
    }),
  );
}

// Run as a script (tests import deployedToken without running anything).
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    const usage = e instanceof UsageError || String(e.code).startsWith('ERR_PARSE_ARGS');
    const out = { error: e.message };
    if (e.name && e.name !== 'Error') out.kind = e.name;
    for (const k of ['code', 'stage', 'contractCode', 'sacName', 'hash', 'ledger', 'result', 'errorResult', 'detail']) {
      if (e[k] !== undefined) out[k] = e[k];
    }
    if (usage) out.usage = USAGE;
    process.stderr.write(`${json(out)}\n`);
    process.exit(usage ? 2 : 1);
  });
}
