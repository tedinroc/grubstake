#!/usr/bin/env node
// Pins the deployment the wallet page trusts into a static module served with the page
// (apps/web/deployment.mjs), generated from deployments/testnet.json, and the same module into the SDK
// (packages/sdk/src/testnet.mjs) for wallets that use it. The page compares the
// relayer's /api/config with it and refuses to sign when they disagree, so a relayer API that
// is compromised cannot point the page at another relayer, other contracts, tokens or another
// network. The pinned relayer is also whose landings the page reads from Horizon to bound the
// network fee it accepts. The contracts of the "sign first" flow (contracts/sign-first) are pinned as
// signFirst: { circle, rehearsal }, or null while the deployment names none: the page then hides that part.
//
//   node scripts/pin-deployment.mjs            # (re)write both files
//   node scripts/pin-deployment.mjs --check    # exit 1 if one of them is not what the deployments give
//   [--deployments FILE] [--out FILE]          # other paths (tests); --out names one file instead of the two
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { StrKey } from '@stellar/stellar-sdk';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_DEPLOYMENTS = join(ROOT, 'deployments/testnet.json');
export const DEFAULT_OUT = join(ROOT, 'apps/web/deployment.mjs');
export const SDK_OUT = join(ROOT, 'packages/sdk/src/testnet.mjs');

const hexOf = (c) => Buffer.from(StrKey.decodeContract(c)).toString('hex');
const contractId = (c, what) => {
  if (typeof c !== 'string' || !StrKey.isValidContract(c)) throw new Error(`deployments: ${what} is not a C... contract id`);
  return c;
};

const accountId = (g, what) => {
  if (typeof g !== 'string' || !StrKey.isValidEd25519PublicKey(g)) throw new Error(`deployments: ${what} is not a G... account address`);
  return g;
};

/**
 * The sign-first contracts of a deployment, { circle, rehearsal } (a C... id each, null for one not deployed), or null
 * when it names neither. They are bound to the same token and forwarder as the landing contract of that instance and
 * their deliveries are sent by its relayer account. An id that is not a contract id is refused.
 */
export function signFirstFrom(d) {
  const id = (name) => {
    const c = d?.sign_first?.[name]?.contract ?? null;
    return c === null ? null : contractId(c, `sign_first.${name}.contract`);
  };
  const out = { circle: id('circle'), rehearsal: id('rehearsal') };
  return out.circle || out.rehearsal ? out : null;
}

/**
 * deployments/testnet.json -> the values the page pins (the same shape as /api/config's). Each instance has
 * its own relayer account (landing.relayer, mock_rehearsal.relayer; the top-level relayer when one names
 * none): the page refuses a config whose relayer for an instance differs, and the recipient's signed terms
 * name that instance's relayer.
 */
export function pinnedFromDeployments(d) {
  if (typeof d?.network !== 'string' || typeof d?.passphrase !== 'string') throw new Error('deployments: network and passphrase are required');
  const circle = d.landing;
  const rehearsal = d.mock_rehearsal;
  accountId(d.relayer, 'relayer');
  return {
    network: d.network,
    networkPassphrase: d.passphrase,
    wasmSha256: d.wasm_sha256,
    relayer: d.relayer,
    instances: {
      circle: {
        relayer: accountId(circle?.relayer ?? d.relayer, 'landing.relayer'),
        contract: contractId(circle?.contract, 'landing.contract'),
        token: contractId(circle.usdc_sac, 'landing.usdc_sac'),
        asset: circle.usdc_asset,
        forwarder: contractId(circle.forwarder, 'landing.forwarder'),
        forwarderHex: hexOf(circle.forwarder),
        xlmSac: contractId(circle.xlm_sac, 'landing.xlm_sac'),
      },
      rehearsal: {
        relayer: accountId(rehearsal?.relayer ?? d.relayer, 'mock_rehearsal.relayer'),
        contract: contractId(rehearsal?.contract, 'mock_rehearsal.contract'),
        token: contractId(rehearsal.test_token_sac, 'mock_rehearsal.test_token_sac'),
        asset: rehearsal.test_token_asset,
        forwarder: contractId(rehearsal.mock_forwarder, 'mock_rehearsal.mock_forwarder'),
        xlmSac: contractId(rehearsal.xlm_sac, 'mock_rehearsal.xlm_sac'),
      },
    },
    signFirst: signFirstFrom(d),
  };
}

const freeze = (v, depth) => (typeof v === 'object' && v !== null ? `Object.freeze(${render(v, depth)})` : JSON.stringify(v));
function render(o, depth) {
  const pad = '  '.repeat(depth + 1);
  const lines = Object.entries(o).map(([k, v]) => `${pad}${k}: ${freeze(v, depth + 1)},`);
  return `{\n${lines.join('\n')}\n${'  '.repeat(depth)}}`;
}

/**
 * The module text for a deployments object: deterministic, so --check can compare bytes. With `local`
 * ({ note }), a local pin for npm run demo (scripts/demo.mjs): the same values for a relayer key made on
 * this machine, plus PINNED.local.note, which the page shows; it is never written to apps/web/.
 */
export function renderPinned(d, { local = null } = {}) {
  const pinned = pinnedFromDeployments(d);
  if (local) pinned.local = { note: String(local.note) };
  const head = local
    ? [
        '// Generated by scripts/demo.mjs (npm run demo) for a relayer key made on this machine: a local pin,',
        '// served as /deployment.mjs only by the relayer that npm run demo starts. Not the published pin.',
      ]
    : ['// Generated by scripts/pin-deployment.mjs from deployments/testnet.json; do not edit.'];
  return [
    ...head,
    '// The deployment the wallet page trusts: it refuses to sign when the relayer\'s /api/config',
    '// names another relayer, other contracts, tokens, forwarders or another network.',
    `export const PINNED = ${freeze(pinned, 0)};`,
    '',
  ].join('\n');
}

export function main(argv = process.argv.slice(2)) {
  const { values: a } = parseArgs({
    args: argv,
    options: { check: { type: 'boolean', default: false }, deployments: { type: 'string' }, out: { type: 'string' } },
    strict: true,
  });
  const src = a.deployments ?? DEFAULT_DEPLOYMENTS;
  const outs = a.out ? [a.out] : [DEFAULT_OUT, SDK_OUT];
  const want = renderPinned(JSON.parse(readFileSync(src, 'utf8')));
  const name = (p) => relative(ROOT, p) || p; // never print an absolute local path
  let stale = 0;
  for (const out of outs) {
    if (!a.check) {
      writeFileSync(out, want);
      console.log(`wrote ${name(out)}`);
      continue;
    }
    let have = null;
    try {
      have = readFileSync(out, 'utf8');
    } catch {
      // missing counts as stale
    }
    if (have === want) console.log(`${name(out)} matches ${name(src)}`);
    else {
      stale = 1;
      console.error(`${name(out)} is stale: run node scripts/pin-deployment.mjs`);
    }
  }
  return stale;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(`pin-deployment: ${e.message}`);
    process.exitCode = 2;
  }
}
