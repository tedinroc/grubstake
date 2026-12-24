#!/usr/bin/env node
// Top up the relayers' testnet XLM. Testnet only.
//
//   node scripts/topup.mjs            # dry run: each relayer account's balance and what --send would do; sends nothing
//   node scripts/topup.mjs --send     # each relayer account under TOPUP_WARN_XLM: a fresh account from Friendbot, merged in
//   --instance circle|rehearsal       # only that instance's relayer account (deployments/testnet.json: landing.relayer,
//                                     # mock_rehearsal.relayer; "relayer" when an instance names none; or DEPLOYMENTS_FILE)
//   --relayer G...                    # another account
//   --force                           # send even when the account holds TOPUP_WARN_XLM or more
//
// Why: every landing advances 1.6 XLM to the new account and pays the network fee, and anyone can make
// rehearsal landings with fresh keys at no cost to themselves, up to the relayer's limits. Deliveries of deposits
// signed in advance (apps/relayer/offers.mjs) are paid from the same accounts and cost the same. The relayer
// service does the same top-up by itself (apps/relayer/server.mjs, testnet only: at most once every 10
// minutes per account, when one falls under topUpLevels: TOPUP_WARN_XLM, or 20 landings when that is more);
// this script is the manual way.
// node scripts/testnet-health.mjs WARNs and FAILs at the same two thresholds, naming this script.
//
// How: a fresh keypair made in this process (never printed or written anywhere), its account created by
// Friendbot (10,000 testnet XLM), then one accountMerge from it into the relayer. The relayer's own key is
// not needed: a merge is signed by the account merged away. The merge is signed once; the same envelope is
// sent again only while its hash is not found, so it can never apply twice. If the run stops between
// Friendbot and the merge, only that testnet XLM is lost: run it again.
import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Keypair, Networks, Operation, StrKey, TransactionBuilder, rpc } from '@stellar/stellar-sdk';
import { FRIENDBOT, HORIZON_TESTNET, RPC_TESTNET, ensureAccount } from './demo.mjs';

export const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
/** Under this the daily health check WARNs and --send runs without --force. The least the thresholds ever are: topUpLevels. */
export const TOPUP_WARN_XLM = 2_000;
/** Under this the daily health check FAILs: about 120 landings left at 1.6 XLM and a network fee of 0.02 each. */
export const TOPUP_FAIL_XLM = 200;
/** An account is topped up while it can still pay for this many landings, and stops under the second number of them. */
export const TOPUP_WARN_LANDINGS = 20n;
export const TOPUP_FAIL_LANDINGS = 2n;
/**
 * The two thresholds (stroops) for an account whose landings cost `perLanding` stroops each (advance and network
 * fee): { warn, fail }. At today's cost they are TOPUP_WARN_XLM and TOPUP_FAIL_XLM. A landing can cost hundreds of
 * XLM once testnet's state is well past its target, more than 200 XLM would cover: then they follow the cost. One
 * Friendbot account (10,000 XLM) lifts an empty account over `warn` at any fee a transaction can declare.
 */
export function topUpLevels(perLanding = 0n) {
  const n = BigInt(perLanding);
  const most = (a, b) => (a > b ? a : b);
  return { warn: most(BigInt(TOPUP_WARN_XLM) * 10_000_000n, n * TOPUP_WARN_LANDINGS), fail: most(BigInt(TOPUP_FAIL_XLM) * 10_000_000n, n * TOPUP_FAIL_LANDINGS) };
}
/** What the health check prints as the fix (the relayer service also does it by itself, at most every 10 minutes per account). */
export const TOPUP_FIX = 'node scripts/topup.mjs (dry run: each relayer account\'s balance), then node scripts/topup.mjs --send (a fresh Friendbot account merged into each relayer account under 2000 XLM; with --force at 2000 XLM or more; testnet only)';

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (g) => `${g.slice(0, 6)}…${g.slice(-4)}`;

/** The native balance of a Horizon account JSON, in stroops (bigint). */
export function nativeStroops(account) {
  const b = account?.balances?.find((x) => x.asset_type === 'native')?.balance;
  if (typeof b !== 'string' || !/^\d+(\.\d{1,7})?$/.test(b)) throw new Error('no native balance in the account');
  const [i, f = ''] = b.split('.');
  return BigInt(i) * 10_000_000n + BigInt(f.padEnd(7, '0'));
}

/** One Horizon account read: the JSON, or null for a 404; retried on network errors and 5xx. */
async function readAccount(g, { horizonUrl, fetchImpl, sleep, tries = 6 }) {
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
    await sleep(1500 * (i + 1));
  }
  throw new Error(`Horizon unreachable (${last?.message})`);
}

/**
 * One accountMerge of `source` (a keypair) into `destination`, signed once. It is sent, then looked up by hash;
 * the identical envelope is sent again only while that lookup finds nothing. Returns { hash, ledger }.
 */
export async function mergeInto({ source, destination, server, sleep = defaultSleep, log = () => {}, attempts = 60, resendEvery = 5 }) {
  // the RPC can lag Horizon by a few ledgers right after Friendbot: read the account again until it has it
  let account;
  for (let i = 0; !account; i++) {
    try {
      account = await server.getAccount(source.publicKey());
    } catch (e) {
      if (i >= 20) throw e;
      await sleep(3000);
    }
  }
  const tx = new TransactionBuilder(account, { fee: '1000', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.accountMerge({ destination }))
    .setTimeout(300)
    .build();
  tx.sign(source);
  const hash = Buffer.from(tx.hash()).toString('hex');
  log(`accountMerge ${short(source.publicKey())} -> ${short(destination)}: transaction ${hash}`);
  for (let i = 0; i < attempts; i++) {
    let seen = null;
    try {
      seen = await server.getTransaction(hash);
    } catch {
      // a failed read: look again
    }
    if (seen && seen.status !== 'NOT_FOUND') {
      if (seen.status !== 'SUCCESS') throw new Error(`accountMerge ${hash}: ${seen.status}`);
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
  throw new Error(`accountMerge ${hash}: not seen on the ledger`);
}

/**
 * One top-up of `relayer`: a fresh key made here (in memory only, never printed or written), its account from
 * Friendbot, then all of it merged into `relayer` (mergeInto). The relayer service calls this by itself when an
 * account runs low. Returns { fresh (the merged account's address), hash, ledger }.
 */
export async function topUp({ relayer, horizonUrl = HORIZON_TESTNET, friendbot = FRIENDBOT, fetchImpl = globalThis.fetch, server, makeKey = () => Keypair.random(), sleep = defaultSleep, log = () => {} }) {
  if (!server) throw new TypeError('server (an RPC client) is required');
  const fresh = makeKey(); // in memory only: never printed or written
  log(`fresh account ${fresh.publicKey()} (its key stays in this process)`);
  await ensureAccount(fresh.publicKey(), { horizonUrl, friendbot, fetchImpl, sleep, log: (m) => log(`  ${m}`) });
  const { hash, ledger } = await mergeInto({ source: fresh, destination: relayer, server, sleep, log: (m) => log(`  ${m}`) });
  return { fresh: fresh.publicKey(), hash, ledger };
}

/** Every relayer account a deployment names, once each: [{ instance, relayer }] (circle first). */
export function relayersOf(deployments) {
  const list = [
    ['circle', deployments.landing?.relayer ?? deployments.relayer],
    ['rehearsal', deployments.mock_rehearsal?.relayer ?? deployments.relayer],
  ];
  const out = [];
  for (const [instance, relayer] of list) {
    const same = out.find((x) => x.relayer === relayer);
    if (same) same.instance = `${same.instance}, ${instance}`;
    else out.push({ instance, relayer });
  }
  return out;
}

/**
 * The whole top-up. `argv` as on the command line; `env` for DEPLOYMENTS_FILE, HORIZON_URL, RPC_URL and
 * FRIENDBOT_URL; `fetchImpl`, `server`, `makeKey` and `sleep` are for tests. Returns { results: [{ instance,
 * relayer, before, after, sent, skipped?, hash?, ledger? }] } (balances in stroops), one per relayer account,
 * or throws. Without --relayer or --instance every relayer account of the deployment is covered, and one not
 * under TOPUP_WARN_XLM is skipped (with --relayer or --instance it is an error, unless --force).
 */
export async function main({ argv = process.argv.slice(2), env = process.env, root = ROOT, fetchImpl = globalThis.fetch, server = null, makeKey = () => Keypair.random(), sleep = defaultSleep, log = (m) => console.log(m) } = {}) {
  const { values: a } = parseArgs({ args: argv, options: { send: { type: 'boolean', default: false }, force: { type: 'boolean', default: false }, relayer: { type: 'string' }, instance: { type: 'string' } } });
  const deployments = JSON.parse(readFileSync(env.DEPLOYMENTS_FILE ? resolve(root, env.DEPLOYMENTS_FILE) : join(root, 'deployments/testnet.json'), 'utf8'));
  if (deployments.network !== 'testnet' || deployments.passphrase !== Networks.TESTNET) throw new Error('topup runs on testnet only (Friendbot); this deployment is not testnet');
  let targets = relayersOf(deployments);
  const chosen = a.relayer !== undefined || a.instance !== undefined;
  if (a.relayer !== undefined) targets = [{ instance: 'given', relayer: a.relayer }];
  else if (a.instance !== undefined) {
    targets = targets.filter((x) => x.instance.split(', ').includes(a.instance));
    if (!targets.length) throw new Error(`--instance must be circle or rehearsal, got ${JSON.stringify(a.instance)}`);
  }
  for (const { relayer } of targets) if (!StrKey.isValidEd25519PublicKey(relayer ?? '')) throw new Error('the relayer must be a G... account address');
  const horizonUrl = env.HORIZON_URL ?? HORIZON_TESTNET;
  const xlm = (s) => `${s / 10_000_000n}.${(s % 10_000_000n).toString().padStart(7, '0')} XLM`;
  const results = [];
  for (const { instance, relayer } of targets) {
    const account = await readAccount(relayer, { horizonUrl, fetchImpl, sleep });
    if (!account) throw new Error(`relayer ${relayer} has no account on testnet: nothing to merge into (create it first, e.g. scripts/new-relayer.mjs)`);
    const before = nativeStroops(account);
    const low = before < BigInt(TOPUP_WARN_XLM) * 10_000_000n;
    log(`relayer ${relayer}${instance === 'given' ? '' : ` (${instance})`} holds ${xlm(before)} on testnet (${low ? 'under' : 'at or above'} ${TOPUP_WARN_XLM} XLM)`);
    if (!a.send) {
      log(`dry run: --send would create a fresh account with Friendbot and merge all of it into the relayer${low ? '' : `; it holds ${TOPUP_WARN_XLM} XLM or more, so --send also needs --force`}`);
      results.push({ instance, relayer, before, after: before, sent: false });
      continue;
    }
    if (!low && !a.force) {
      if (chosen) throw new Error(`the relayer holds ${xlm(before)}, not under ${TOPUP_WARN_XLM} XLM: not topped up (add --force to do it anyway)`);
      log(`not under ${TOPUP_WARN_XLM} XLM: skipped (--force to top it up anyway)`);
      results.push({ instance, relayer, before, after: before, sent: false, skipped: true });
      continue;
    }
    const rpcUrl = env.RPC_URL ?? RPC_TESTNET;
    const rpcServer = server ?? new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
    const { hash, ledger } = await topUp({ relayer, horizonUrl, friendbot: env.FRIENDBOT_URL ?? FRIENDBOT, fetchImpl, server: rpcServer, makeKey, sleep, log });
    // Horizon may show the merge a few seconds after the RPC does
    let after = before;
    for (let i = 0; i < 6 && after <= before; i++) {
      if (i) await sleep(3000);
      after = nativeStroops(await readAccount(relayer, { horizonUrl, fetchImpl, sleep }));
    }
    log(`merged in ledger ${ledger}: the relayer now holds ${xlm(after)} (+${xlm(after - before)}); transaction ${hash}`);
    results.push({ instance, relayer, before, after, sent: true, hash, ledger });
  }
  return { results };
}

const isMain = (() => {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) {
  main().catch((e) => {
    console.error(`topup: ${e.message}`);
    process.exitCode = 1;
  });
}
