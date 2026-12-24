#!/usr/bin/env node
// npm run demo: the relayer and its page on this machine, against Stellar testnet, from a fresh clone.
//
//   1. Two testnet relayer keys of its own, one per instance (each instance sends from its own account,
//      so rehearsal landings never wait behind or ahead of Circle ones): .testnet/demo-relayer.secret (the
//      Circle-bound instance) and .testnet/demo-relayer-rehearsal.secret (the rehearsal instance), 0600
//      each; the secrets are never printed. Reused when they are already there.
//   2. Their testnet accounts from Friendbot, and the trustline each needs to be paid a landing's fee:
//      Circle's testnet USDC for the Circle-bound one, TESTUSD (the rehearsal token) for the rehearsal
//      one; one transaction per account, only while a line is missing.
//   3. A local pin for them: .testnet/demo-deployments.json (deployments/testnet.json with these relayers)
//      and .testnet/demo-deployment.mjs (what the page trusts, marked local). deployments/testnet.json and
//      the published apps/web/deployment.mjs are never changed.
//   4. The relayer on http://127.0.0.1:8787/ (PORT to change it) with those keys, serving the page with
//      the local pin; the page says that it runs on a local pin. Ctrl-C stops it.
//
// "Sign first, send later" (apps/relayer/offers.mjs) is on when deployments/testnet.json names its contracts: they have
// no admin and name no relayer, so the accounts made here deliver through the published ones. Signed offers name these
// accounts, and only they can deliver them. SIGN_FIRST=0 turns it off, as for any relayer.
//
// Testnet only. What it sends: Friendbot's account creation (first run only) and one changeTrust
// transaction per account (only while a trustline is missing), signed once; before the same envelope is
// sent again its hash is looked up, so it can never apply twice.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Asset, Keypair, Networks, Operation, TransactionBuilder, rpc } from '@stellar/stellar-sdk';
import { renderPinned, signFirstFrom } from './pin-deployment.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const HORIZON_TESTNET = 'https://horizon-testnet.stellar.org';
export const RPC_TESTNET = 'https://soroban-testnet.stellar.org';
export const FRIENDBOT = 'https://friendbot.stellar.org';
export const DEMO_PORT = 8787;

/** Where the demo keeps its files (all under .testnet/, which git ignores). */
export function demoFiles(root = ROOT) {
  const dir = join(root, '.testnet');
  return {
    dir,
    secret: join(dir, 'demo-relayer.secret'),
    address: join(dir, 'demo-relayer.address'),
    rehearsalSecret: join(dir, 'demo-relayer-rehearsal.secret'),
    rehearsalAddress: join(dir, 'demo-relayer-rehearsal.address'),
    deployments: join(dir, 'demo-deployments.json'),
    pin: join(dir, 'demo-deployment.mjs'),
  };
}

const short = (g) => `${g.slice(0, 6)}…${g.slice(-4)}`;
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The demo relayer's key: read from `files.secret` when it is there, else a fresh one written there with
 * mode 0600 (the folder 0700), never overwriting a file. Returns { keypair, created }.
 */
export function ensureKey(files) {
  if (existsSync(files.secret)) {
    let keypair;
    try {
      keypair = Keypair.fromSecret(readFileSync(files.secret, 'utf8').trim());
    } catch {
      throw new Error('the demo relayer secret file does not hold a valid S... secret; move it away to make a new key'); // never echo its content
    }
    writeFileSync(files.address, `${keypair.publicKey()}\n`);
    return { keypair, created: false };
  }
  mkdirSync(files.dir, { recursive: true, mode: 0o700 });
  const keypair = Keypair.random();
  const fd = openSync(files.secret, 'wx', 0o600);
  try {
    writeSync(fd, `${keypair.secret()}\n`);
  } finally {
    closeSync(fd);
  }
  chmodSync(files.secret, 0o600); // whatever the umask
  writeFileSync(files.address, `${keypair.publicKey()}\n`);
  return { keypair, created: true };
}

/** GET a Horizon account: the JSON, or null for a 404; retried on network errors and 5xx. */
async function horizonAccount(g, { horizonUrl, fetchImpl, sleep, tries = 8 }) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetchImpl(`${horizonUrl}/accounts/${g}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
      if (r.status === 404) return null;
      if (r.ok) return await r.json();
      last = new Error(`Horizon answered ${r.status}`);
    } catch (e) {
      last = e;
    }
    await sleep(2000 * (i + 1));
  }
  throw new Error(`Horizon unreachable (${last?.message})`);
}

/**
 * The relayer's testnet account: read from Horizon; when it does not exist, Friendbot creates it (asked
 * again only while Horizon still shows no account). Returns { account, funded }.
 */
export async function ensureAccount(g, { horizonUrl = HORIZON_TESTNET, friendbot = FRIENDBOT, fetchImpl = globalThis.fetch, sleep = defaultSleep, log = () => {}, tries = 10 } = {}) {
  let account = await horizonAccount(g, { horizonUrl, fetchImpl, sleep });
  if (account) return { account, funded: false };
  for (let i = 0; i < tries && !account; i++) {
    try {
      const r = await fetchImpl(`${friendbot}/?addr=${g}`, { signal: AbortSignal.timeout(60_000) });
      log(`Friendbot answered ${r.status}`);
    } catch (e) {
      log(`Friendbot did not answer (${e.cause?.code ?? e.message}); Horizon decides`);
    }
    // Horizon may lag the ledger by a few seconds: look a few times before asking Friendbot again
    for (let j = 0; j < 5 && !account; j++) {
      await sleep(3000);
      account = await horizonAccount(g, { horizonUrl, fetchImpl, sleep });
    }
  }
  if (!account) throw new Error('Friendbot did not create the account');
  return { account, funded: true };
}

/** The assets (CODE:ISSUER) of `assets` the account holds no trustline to. */
export function missingTrustlines(account, assets) {
  const have = new Set((account?.balances ?? []).filter((b) => b.asset_code).map((b) => `${b.asset_code}:${b.asset_issuer}`));
  return assets.filter((a) => !have.has(a));
}

/**
 * One changeTrust transaction for `assets` (CODE:ISSUER each), signed once. It is sent, then looked up by
 * hash; the identical envelope is sent again only while that lookup finds nothing (a send that was lost on
 * the way), so it can never apply twice. Returns { hash, ledger }.
 */
export async function openTrustlines({ keypair, assets, server, sleep = defaultSleep, log = () => {}, attempts = 60, resendEvery = 5 }) {
  // the RPC can lag Horizon by a few ledgers right after Friendbot: read the account again until it has it
  let source;
  for (let i = 0; !source; i++) {
    try {
      source = await server.getAccount(keypair.publicKey());
    } catch (e) {
      if (i >= 20) throw e;
      await sleep(3000);
    }
  }
  const b = new TransactionBuilder(source, { fee: '1000', networkPassphrase: Networks.TESTNET });
  for (const a of assets) {
    const [code, issuer] = a.split(':');
    b.addOperation(Operation.changeTrust({ asset: new Asset(code, issuer) }));
  }
  const tx = b.setTimeout(300).build();
  tx.sign(keypair);
  const hash = Buffer.from(tx.hash()).toString('hex');
  log(`changeTrust ${assets.map((a) => a.split(':')[0]).join(', ')}: transaction ${hash}`);
  for (let i = 0; i < attempts; i++) {
    let seen = null;
    try {
      seen = await server.getTransaction(hash);
    } catch {
      // a failed read: look again
    }
    if (seen && seen.status !== 'NOT_FOUND') {
      if (seen.status !== 'SUCCESS') throw new Error(`changeTrust ${hash}: ${seen.status}`);
      return { hash, ledger: seen.ledger };
    }
    if (i % resendEvery === 0) {
      try {
        const s = await server.sendTransaction(tx); // the same signed envelope every time
        if (s.status === 'ERROR') log('the send answered ERROR (an earlier copy may have applied); the hash lookup decides');
      } catch (e) {
        log(`send failed (${e.cause?.code ?? e.message}); the hash lookup decides`);
      }
    }
    await sleep(3000);
  }
  throw new Error(`changeTrust ${hash}: not seen on the ledger`);
}

/**
 * The local pin: deployments (the published contracts, these relayers: `relayer` for the Circle-bound
 * instance, `rehearsalRelayer` for the rehearsal one) and the page module, marked local. Returns the two
 * file paths.
 */
export function writeLocalPin({ deployments, relayer, rehearsalRelayer = relayer, files }) {
  const local = {
    ...deployments,
    relayer,
    landing: { ...deployments.landing, relayer },
    mock_rehearsal: { ...deployments.mock_rehearsal, relayer: rehearsalRelayer },
    note_local: 'npm run demo: relayer keys made on this machine; not the published deployment',
  };
  const who = rehearsalRelayer === relayer ? `the relayer ${short(relayer)}` : `the relayers ${short(relayer)} (Circle-bound) and ${short(rehearsalRelayer)} (rehearsal)`;
  const note = `Local demo: this page trusts ${who} that npm run demo made on this machine (a local pin), not the published deployment.`;
  mkdirSync(files.dir, { recursive: true, mode: 0o700 });
  writeFileSync(files.deployments, `${JSON.stringify(local, null, 2)}\n`);
  writeFileSync(files.pin, renderPinned(local, { local: { note } }));
  return { deploymentsFile: files.deployments, pinFile: files.pin };
}

/**
 * Everything above, then the relayer (startRelayer, apps/relayer/server.mjs) on 127.0.0.1. `start`,
 * `fetchImpl` and `server` are for tests. Returns { relayer, url, accounts: { circle, rehearsal } }, each
 * account { address, created, funded, trustlines } (trustlines null when none was missing).
 */
export async function main({
  env = process.env,
  root = ROOT,
  fetchImpl = globalThis.fetch,
  server = null,
  start = null,
  sleep = defaultSleep,
  log = (m) => console.log(m),
} = {}) {
  const name = (p) => relative(root, p) || p; // never print an absolute local path
  const files = demoFiles(root);
  const deployments = JSON.parse(readFileSync(join(root, 'deployments/testnet.json'), 'utf8'));
  if (deployments.network !== 'testnet') throw new Error('the demo runs on testnet only');
  const horizonUrl = env.HORIZON_URL ?? HORIZON_TESTNET;
  let rpcServer = server;
  const rpcOf = () => (rpcServer ??= new rpc.Server(env.RPC_URL ?? RPC_TESTNET, { allowHttp: String(env.RPC_URL ?? '').startsWith('http://') }));

  const plan = [
    ['circle', 'Circle-bound', { dir: files.dir, secret: files.secret, address: files.address }, [deployments.landing.usdc_asset]],
    ['rehearsal', 'rehearsal', { dir: files.dir, secret: files.rehearsalSecret, address: files.rehearsalAddress }, [deployments.mock_rehearsal.test_token_asset]],
  ];
  const accounts = {};
  for (const [instance, label, keyFiles, assets] of plan) {
    const { keypair, created } = ensureKey(keyFiles);
    const g = keypair.publicKey();
    log(`demo relayer (${label}) ${g} (${created ? 'new key' : 'key reused'}: ${name(keyFiles.secret)}, never printed)`);
    const { account, funded } = await ensureAccount(g, { horizonUrl, friendbot: env.FRIENDBOT_URL ?? FRIENDBOT, fetchImpl, sleep, log: (m) => log(`  ${m}`) });
    const xlm = account.balances?.find((b) => b.asset_type === 'native')?.balance;
    log(`  account ${funded ? 'created by Friendbot' : 'already on testnet'}: ${xlm ?? '?'} XLM`);
    const missing = missingTrustlines(account, assets);
    let trustlines = null;
    if (missing.length) {
      trustlines = await openTrustlines({ keypair, assets: missing, server: rpcOf(), sleep, log: (m) => log(`  ${m}`) });
      log(`  trustline opened (${missing.map((a) => a.split(':')[0]).join(', ')}) in ledger ${trustlines.ledger}`);
    } else {
      log(`  trustline already open (${assets.map((a) => a.split(':')[0]).join(', ')})`);
    }
    accounts[instance] = { address: g, created, funded, trustlines };
  }

  const { deploymentsFile, pinFile } = writeLocalPin({ deployments, relayer: accounts.circle.address, rehearsalRelayer: accounts.rehearsal.address, files });
  log(`local pin ${name(pinFile)} (the published apps/web/deployment.mjs is unchanged)`);
  const signFirst = signFirstFrom(deployments);
  const contracts = Object.entries(signFirst ?? {}).filter(([, c]) => c);
  log(`sign first, send later: ${!signFirst ? 'off (deployments/testnet.json names no contract for it)' : env.SIGN_FIRST === '0' ? 'off (SIGN_FIRST=0)' : `on, with the published ${contracts.map(([n, c]) => `${n} contract ${c}`).join(' and the ')}`}`);

  const startRelayer = start ?? (await import(pathToFileURL(join(root, 'apps/relayer/server.mjs')).href)).startRelayer;
  // local only: no proxy in front; and always its own keys: a relayer key exported in this shell (for a container,
  // say) is ignored and dropped from the environment, never used, never printed
  const { TRUST_PROXY: _ignored, RELAYER_SECRET: _key, REHEARSAL_RELAYER_SECRET: _rehearsalKey, ...rest } = env;
  for (const k of ['RELAYER_SECRET', 'REHEARSAL_RELAYER_SECRET']) {
    if (env[k] === undefined) continue;
    delete env[k];
    log(`${k} is set in this shell: ignored (npm run demo runs on its own keys in ${name(files.dir)}/)`);
  }
  // a practice wallet's key (optional; docs/hosting.md) is the relayer's to use: it stays in `rest`, which the relayer
  // clears once read, and not in this process's own environment
  delete env.PRACTICE_EVM_SECRET;
  const relayer = await startRelayer({
    env: {
      ...rest,
      HOST: '127.0.0.1',
      PORT: env.PORT ?? String(DEMO_PORT),
      DEPLOYMENTS_FILE: deploymentsFile,
      RELAYER_SECRET_FILE: files.secret,
      REHEARSAL_RELAYER_SECRET_FILE: files.rehearsalSecret,
      PIN_FILE: pinFile,
    },
    root,
  });
  log(`open ${relayer.url}  (the page runs on the local pin and says so; Ctrl-C stops the relayer)`);
  return { relayer, url: relayer.url, accounts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
    .then(({ relayer }) => {
      // the first Ctrl-C drains (landings already taken finish, at most 90 s); a second one exits at once
      let stopping = false;
      const stop = () => {
        if (stopping) process.exit(0);
        stopping = true;
        relayer.stop().then(() => process.exit(0), () => process.exit(1));
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    })
    .catch((e) => {
      console.error(`demo: ${e.message}`);
      process.exit(1);
    });
}
