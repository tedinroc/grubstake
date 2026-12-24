#!/usr/bin/env node
// Extend the TTL of every persistent ledger entry and Wasm a landing reads (ours and Circle's),
// so the demo keeps working while testnet rent rises. Extending is permissionless and paid up
// front at the current rent rate, so it is cheapest done early.
//
// Which entries (default): the read footprints of two real landings per path (Circle-routed and
// rehearsal), intersected so per-message and per-recipient entries drop out; only persistent
// contract data and contract code (classic entries and temporary data have no rent to prepay).
// Both archived Circle landings carried messages from Base Sepolia (CCTP domain 6), so this covers
// every entry a rehearsal landing reads and every entry a Circle landing of a Base Sepolia message
// reads; a Circle message from another chain also reads that chain's two entries below.
// With the contract for deposits signed in advance pinned (deployments/testnet.json sign_first), its
// Wasm and both of its instances too: with what a landing reads, that is all a delivery reads.
//
// --circle-domains: instead, the two entries Circle's testnet TokenMessengerMinter keeps per source
// domain and reads (extending or restoring them on the landing's account when they run low) for every
// message from that domain: RemoteTokenMessenger(domain) and RemoteTokenToLocal((domain, remote
// token)), for every domain it is configured for (CIRCLE_TESTNET_DOMAINS). It reports each one's TTL,
// or that it is archived, and what extending (live) or restoring and extending (archived) costs.
// With --send it extends the live ones in batches, then restores and extends the archived ones, each
// batch only while the run's simulated total stays within --max-xlm (default 50).
//
// Dry run by default (reads and simulations only). --send signs with --secret-file, which is read but
// never printed. Each transaction is simulated, signed, sent once (a dropped connection resends the same
// signed envelope, never a new one) and polled.
//
//   node scripts/extend-ttl.mjs [--min-days 150] [--code-min-days 60] [--send --secret-file .testnet/<key>.secret]
//   node scripts/extend-ttl.mjs --circle-domains [--min-days 150] [--max-xlm 50] [--send --secret-file .testnet/<key>.secret]
//
// The selections (PAIRS, footprintKeys, landingEntries, signFirstEntries, minLedgersFor; CIRCLE_TESTNET_DOMAINS,
// domainKeys, circleDomainEntries) are exported for the tests and for scripts/testnet-health.mjs,
// which checks the TTL of the same entries every day.
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Address, Keypair, Networks, Operation, SorobanDataBuilder, TransactionBuilder, rpc, xdr } from '@stellar/stellar-sdk';

export const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const RPC = 'https://soroban-testnet.stellar.org';
export const LEDGER_SECONDS = 5;
export const DEFAULT_MIN_DAYS = 150;
// Wasm costs far more rent than data; extend code only when it would lapse soon.
export const DEFAULT_CODE_MIN_DAYS = 60;
/** Two real landings per path (archived transactions): what every landing of that path reads. */
export const PAIRS = [
  ['Circle-routed', [
    'docs/evidence/circle-testnet-fast/tx-8e372552b5c156d692dfc35db9cad36d36bc27a03c95e7d33884f1e5d5a5322f.json',
    'docs/evidence/circle-testnet-web/tx-ec46200d6793a398dee7769ebf932aee6537596dc992c88788af09879fb07e93.json',
  ]],
  ['rehearsal', [
    'docs/evidence/rehearsal-mock/tx-6a836081cd7206040d6d9ce7007c4d84f096c1b1aac7fe763854ae3379dc7f8c.json',
    'docs/evidence/rehearsal-mock/tx-67684734db447fb3ab0b4faebcd3dbb1d86b7c51bfc374150f325469a5b3a686.json',
  ]],
];

/** The path label of the sign-first contract's own entries (signFirstEntries). */
export const SIGN_FIRST = 'sign first';

/**
 * Circle's testnet TokenMessengerMinter (CCTP V2 on Stellar testnet). For every message it mints, it reads
 * two persistent entries of the message's source domain (Circle's token controller and remote token
 * messenger storage, contracts/token-messenger-minter-v2 and packages/cctp-roles): the remote token
 * messenger registered for that domain, and the local token linked to the domain's burn token.
 */
export const CIRCLE_TESTNET_TMM = 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP';
const evm = (address) => `${'0'.repeat(24)}${address}`;
/**
 * Every source domain Circle's testnet TokenMessengerMinter is configured for: [domain, chain, the
 * domain's USDC (the remote token, 32 bytes hex)], from its token controller's link_token_pair calls
 * on Horizon (GC3G4Q…XCJV; 33 domains, none unlinked as of 2026-12-20), the same domains as its
 * RemoteTokenMessenger entries. Chain names from Circle's CCTP domain list; "domain N" where unsure.
 */
export const CIRCLE_TESTNET_DOMAINS = Object.freeze([
  [0, 'Ethereum Sepolia', evm('1c7d4b196cb0c7b01d743fbc6116a902379c7238')],
  [1, 'Avalanche Fuji', evm('5425890298aed601595a70ab815c96711a31bc65')],
  [2, 'OP Sepolia', evm('5fd84259d66cd46123540766be93dfe6d43130d7')],
  [3, 'Arbitrum Sepolia', evm('75faf114eafb1bdbe2f0316df893fd58ce46aa4d')],
  [5, 'Solana Devnet', '3b442cb3912157f13a933d0134282d032b5ffecd01a2dbf1b7790608df002ea7'],
  [6, 'Base Sepolia', evm('036cbd53842c5426634e7929541ec2318f3dcf7e')],
  [7, 'Polygon PoS Amoy', evm('41e94eb019c0762f9bfcf9fb1e58725bfb0e7582')],
  [8, 'Sui Testnet', 'ba0aeb4444ae728084b1536f72ce7f6424c5e59a1d63b7c3af70e9bff3ed3823'],
  [9, 'Aptos Testnet', '69091fbab5f7d635ee7ac5098cf0c1efbe31d68fec0f2cd565e8d168daf52832'],
  [10, 'Unichain Sepolia', evm('31d0220469e10c4e71834a79b1f276d740d3768f')],
  [11, 'Linea Sepolia', evm('fece4462d57bd51a6a552365a011b95f0e16d9b7')],
  [12, 'Codex Testnet', evm('6d7f141b6819c2c9cc2f818e6ad549e7ca090f8f')],
  [13, 'Sonic Testnet', evm('0ba304580ee7c9a980cf72e55f5ed2e9fd30bc51')],
  [14, 'World Chain Sepolia', evm('66145f38cbac35ca6f1dfb4914df98f1614aea88')],
  [15, 'Monad Testnet', evm('534b2f3a21130d7a60830c2df862319e593943a3')],
  [16, 'Sei Testnet', evm('4fcf1784b31630811181f670aea7a7bef803eaed')],
  [18, 'XDC Apothem', evm('b5ab69f7bbada22b28e79c8ffaece55ef1c771d4')],
  [19, 'HyperEVM Testnet', evm('2b3370ee501b4a559b57d449569354196457d8ab')],
  [21, 'Ink Testnet', evm('fabab97dce620294d2b0b0e46c68964e326300ac')],
  [22, 'Plume Testnet', evm('cb5f30e335672893c7eb944b374c196392c19d18')],
  [23, 'domain 23', evm('1c04fcb3581e494f2a1614054cda1b298ea7c239')],
  [24, 'domain 24', '239a235e9173040ff6be3ecef08666207dd4f7d99f7f90813393917f06787e8d'],
  [25, 'domain 25', '0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343'],
  [26, 'Arc Testnet', evm('3600000000000000000000000000000000000000')],
  [28, 'domain 28', evm('2d9f7cad728051aa35ecdc472a14cf8cdf5cfd6b')],
  [29, 'domain 29', evm('0c382e685bbeefe5d3d9c29e29e341fee8e84c5d')],
  [30, 'domain 30', evm('7433b41c6c5e1d58d4da99483609520255ab661b')],
  [31, 'domain 31', evm('cfc8330f4bcab529c625d12781b1c19466a9fc8b')],
  [32, 'domain 32', evm('eb33dc5fac03833e132593659e1de7256ab59794')],
  [33, 'domain 33', evm('e67fb267022cba8064dd388cc2fed724f3120d9d')],
  [35, 'domain 35', evm('2fd79307e37ff0d60ae26a108fba5b22bfc34b12')],
  [36, 'domain 36', evm('3ea54b3b71f32a66501a58d69740cc82be6b7da6')],
  [37, 'domain 37', evm('dec90b78111ba2fc6fc6d84d8b9ec159a2d4b9b3')],
].map(Object.freeze));
/** The testnet source chains most visitors bridge from (health reports these by name first). */
export const MAIN_SOURCE_DOMAINS = Object.freeze([0, 1, 2, 3, 6, 7]);
/** Any funded testnet account serves as the source of a read-only simulation (Circle evidence relayer 2). */
const SIMULATION_SOURCE = 'GAYBJQX456YNPMHEME6XL7KKBP6KDNHDOLCKEHP7JIWQ3DLKGBMZLWXY';
export const DEFAULT_MAX_XLM = 50;
/** Keys per extend or restore transaction (testnet allows 200 footprint entries per transaction). */
export const BATCH = 40;

const OPTIONS = {
  'min-days': { type: 'string', default: String(DEFAULT_MIN_DAYS) },
  'code-min-days': { type: 'string', default: String(DEFAULT_CODE_MIN_DAYS) },
  'circle-domains': { type: 'boolean', default: false },
  'max-xlm': { type: 'string', default: String(DEFAULT_MAX_XLM) },
  send: { type: 'boolean', default: false },
  'secret-file': { type: 'string' },
};

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** What a run talks to (main sets it; the tests pass a fake RPC server, a sleep that returns at once and `deployments`). */
const IO = { server: null, sleep: realSleep };
const sleep = (ms) => IO.sleep(ms);
/** Reads and simulations retried; a send is retried only with the same signed envelope (same hash and sequence). */
async function retry(fn, tries = 6) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) { if (i >= tries) throw e; await sleep(1500 * i); }
  }
}

/**
 * The two persistent entries Circle's TokenMessengerMinter reads for a message from `domain`:
 * RemoteTokenMessenger(domain) and RemoteTokenToLocal((domain, remote token)), as Soroban encodes a
 * contracttype enum variant (a Vec of its name and its one field; a tuple field is a Vec).
 */
export function domainKeys(domain, remoteTokenHex, tmm = CIRCLE_TESTNET_TMM) {
  if (!Number.isInteger(domain) || domain < 0 || domain > 0xffffffff) throw new Error(`domain ${domain}: not a u32`);
  if (!/^[0-9a-f]{64}$/.test(remoteTokenHex)) throw new Error(`domain ${domain}: the remote token must be 32 bytes of lowercase hex`);
  const data = (key) =>
    xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract: new Address(tmm).toScAddress(), key, durability: xdr.ContractDataDurability.persistent }));
  return {
    messenger: data(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('RemoteTokenMessenger'), xdr.ScVal.scvU32(domain)])),
    token: data(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('RemoteTokenToLocal'), xdr.ScVal.scvVec([xdr.ScVal.scvU32(domain), xdr.ScVal.scvBytes(Buffer.from(remoteTokenHex, 'hex'))])])),
  };
}

/** Both entries of every configured domain: [{ key, domain, chain, which, name }], two per domain in domain order. */
export function circleDomainEntries(domains = CIRCLE_TESTNET_DOMAINS, tmm = CIRCLE_TESTNET_TMM) {
  return domains.flatMap(([domain, chain, token]) => {
    const k = domainKeys(domain, token, tmm);
    return [
      { key: k.messenger, domain, chain, which: 'RemoteTokenMessenger', name: `RemoteTokenMessenger(${domain}) ${chain}` },
      { key: k.token, domain, chain, which: 'RemoteTokenToLocal', name: `RemoteTokenToLocal(${domain}) ${chain}` },
    ];
  });
}

/** An entry getLedgerEntries returned, if it is live at `latest` (an archived one comes back with a TTL in the past). */
export const liveEntry = (found, latest) => (found && found.liveUntilLedgerSeq >= latest ? found : undefined);

/** The persistent contract data and contract code keys in an archived landing's footprint (read-only and read-write). */
export function footprintKeys(file, { root = ROOT } = {}) {
  const ev = JSON.parse(readFileSync(join(root, file), 'utf8'));
  let env = xdr.TransactionEnvelope.fromXdr(ev.rpc.envelopeXdr, 'base64');
  if (env.feeBump) env = env.feeBump.tx.innerTx;
  const fp = env.v1.tx.ext.sorobanData.resources.footprint;
  return [...fp.readOnly, ...fp.readWrite].filter((k) =>
    k.type === 'contractCode' || (k.type === 'contractData' && k.contractData.durability.name === 'persistent'));
}

/** A short label for a key: `CCV64D…XXXX instance`, `CDNG7H…XXXX data Vec RemoteTokenMessenger/U32`, `Wasm 1a6f41c7…`. */
export function describe(k) {
  if (k.type === 'contractCode') return `Wasm ${Buffer.from(k.contractCode.hash.toBytes()).toString('hex').slice(0, 8)}…`;
  const cd = k.contractData;
  const id = Address.fromScAddress(cd.contract).toString();
  let what = cd.key.type === 'scvLedgerKeyContractInstance' ? 'instance' : `data ${cd.key.type.replace('scv', '')}`;
  try { if (cd.key.type === 'scvVec') what += ` ${cd.key.vec.map((v) => (v.type === 'scvSymbol' ? new TextDecoder().decode(v.sym.toBytes ? v.sym.toBytes() : v.sym) : v.type.replace('scv', ''))).join('/')}`; } catch { /* label only */ }
  return `${id.slice(0, 6)}…${id.slice(-4)} ${what}`;
}

/**
 * Keys every landing of a path reads (present in both of its landings): [{ key, paths: Set<label> }], in
 * footprint order, each key once. Per-message entries (Circle's UsedNonce, the mock forwarder's Used)
 * and per-recipient ones differ between the two landings and drop out.
 */
export function landingEntries(pairs = PAIRS, { root = ROOT } = {}) {
  const wanted = new Map();
  for (const [label, files] of pairs) {
    const [k1, k2] = files.map((f) => footprintKeys(f, { root }));
    const in2 = new Set(k2.map((k) => k.toXdr('base64')));
    for (const k of k1) if (in2.has(k.toXdr('base64'))) {
      const b64 = k.toXdr('base64');
      if (!wanted.has(b64)) wanted.set(b64, { key: k, paths: new Set() });
      wanted.get(b64).paths.add(label);
    }
  }
  return [...wanted.values()];
}

/** The ledger key of a contract's instance, and of a Wasm by its hash (hex). */
export const instanceKey = (id) =>
  xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract: new Address(id).toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: xdr.ContractDataDurability.persistent }));
export const codeKey = (wasmHex) => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHex, 'hex') }));

/**
 * The entries of the contract for deposits signed in advance, as landingEntries gives them: its Wasm, the Circle-bound
 * instance and the rehearsal one, whichever `deployments.sign_first` pins (none: an empty list). A delivery reads these in
 * place of the landing contract's instance and Wasm, and otherwise the persistent entries a landing of the same path reads
 * (checked against two real deliveries of 2026-12-24).
 */
export function signFirstEntries(deployments = readDeployments()) {
  const s = deployments?.sign_first;
  const keys = [s?.wasm_sha256 && codeKey(s.wasm_sha256), s?.circle?.contract && instanceKey(s.circle.contract), s?.rehearsal?.contract && instanceKey(s.rehearsal.contract)];
  return keys.filter(Boolean).map((key) => ({ key, paths: new Set([SIGN_FIRST]) }));
}
const readDeployments = () => JSON.parse(readFileSync(join(ROOT, 'deployments/testnet.json'), 'utf8'));

/** Days -> ledgers at LEDGER_SECONDS a ledger. */
export const daysToLedgers = (days) => Math.round(Number(days) * 86400 / LEDGER_SECONDS);

/** The fewest ledgers a key must have left not to be extended: code and data have their own threshold. */
export function minLedgersFor(key, { minDays = DEFAULT_MIN_DAYS, codeMinDays = DEFAULT_CODE_MIN_DAYS } = {}) {
  return daysToLedgers(key.type === 'contractCode' ? codeMinDays : minDays);
}

const stroopsToXlm = (n) => (Number(n) / 1e7).toFixed(4);

/** An extend (readOnly) or restore (readWrite) transaction over `keys`, from `source` (an Account). */
function footprintTx(source, keys, op) {
  const data = op === 'restore' ? new SorobanDataBuilder().setReadWrite(keys) : new SorobanDataBuilder().setReadOnly(keys);
  return new TransactionBuilder(source, { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(op === 'restore' ? Operation.restoreFootprint({}) : Operation.extendFootprintTtl({ extendTo: op.extendTo }))
    .setSorobanData(data.build())
    .setTimeout(120).build();
}

/**
 * Simulate, sign, send once, poll: { hash, status, fee } (status SUCCESS, FAILED, NOT_FOUND or the send
 * error). A dropped connection resends the same signed envelope (same hash and sequence, so it cannot
 * apply twice); nothing is rebuilt or re-signed after a send.
 */
async function sendSigned(server, kp, tx, sim) {
  const ready = rpc.assembleTransaction(tx, sim).build();
  ready.sign(kp);
  const hash = Buffer.from(ready.hash()).toString('hex');
  const sent = await retry(() => server.sendTransaction(ready));
  if (sent.status === 'ERROR') return { hash, status: `send ${sent.status}`, fee: BigInt(ready.fee) };
  let got;
  for (let i = 0; i < 40; i++) {
    await sleep(2500);
    got = await retry(() => server.getTransaction(hash));
    if (got.status !== 'NOT_FOUND') break;
  }
  return { hash, status: got.status, fee: BigInt(ready.fee) };
}

async function readArchival(server) {
  const cfg = await retry(() => server.getLedgerEntries(xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId.configSettingStateArchival }))));
  return Number(cfg.entries[0].val.toXdrObject().configSetting.stateArchivalSettings.maxEntryTtl);
}

/** Read keys in pages of 100 (the RPC's limit per call): Map base64 key -> entry, and the ledger read at. */
async function readEntries(server, keys) {
  const byKey = new Map();
  let latest = null;
  for (let i = 0; i < keys.length; i += 100) {
    const r = await retry(() => server.getLedgerEntries(...keys.slice(i, i + 100)));
    latest = latest === null ? r.latestLedger : Math.min(latest, r.latestLedger);
    for (const e of r.entries) byKey.set(e.key.toXdr('base64'), e);
  }
  return { byKey, latest };
}

export async function main(argv = process.argv.slice(2), io = {}) {
const { values: a } = parseArgs({ args: argv, options: OPTIONS });
const server = (IO.server = io.server ?? new rpc.Server(RPC));
IO.sleep = io.sleep ?? realSleep;
const readSecret = io.readSecret ?? ((file) => readFileSync(file, 'utf8'));

let kp = null;
if (a.send) {
  if (!a['secret-file']) throw new Error('--send needs --secret-file');
  kp = Keypair.fromSecret(readSecret(a['secret-file']).trim());
}
const maxEntryTtl = await readArchival(server);
const extendTo = maxEntryTtl - 2; // the furthest a TTL can be extended (relative to the current ledger)
if (a['circle-domains']) return circleDomains(a, server, kp, extendTo);

const signFirst = signFirstEntries(io.deployments);
const entries = [...landingEntries(), ...signFirst];
const live = await retry(() => server.getLedgerEntries(...entries.map((e) => e.key)));
const latest = live.latestLedger;
const byKey = new Map(live.entries.map((e) => [e.key.toXdr('base64'), e]));
console.log(`testnet ledger ${latest}; max entry TTL ${maxEntryTtl} ledgers (~${(maxEntryTtl * LEDGER_SECONDS / 86400).toFixed(0)} days); extending anything under ${a['min-days']} days to ${extendTo} ledgers`);
if (!signFirst.length) console.log('sign first: no contract pinned in deployments/testnet.json; the entries of a landing only');
if (kp) console.log(`paying from ${kp.publicKey().slice(0, 6)}…`);

let failures = 0;
for (const e of entries) {
  const b64 = e.key.toXdr('base64');
  const found = liveEntry(byKey.get(b64), latest);
  const name = `${describe(e.key)} [${[...e.paths].join(', ')}]`;
  if (!found) { console.log(`SKIP  ${name}: not live (archived or absent)`); failures++; continue; }
  const left = found.liveUntilLedgerSeq - latest;
  const days = (left * LEDGER_SECONDS / 86400).toFixed(1);
  const floor = minLedgersFor(e.key, { minDays: a['min-days'], codeMinDays: a['code-min-days'] });
  if (left >= floor) { console.log(`OK    ${name}: ${days} days left`); continue; }
  const source = await retry(() => server.getAccount(kp ? kp.publicKey() : SIMULATION_SOURCE));
  const tx = footprintTx(source, [e.key], { extendTo });
  const sim = await retry(() => server.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(sim)) { console.log(`FAIL  ${name}: simulation: ${sim.error}`); failures++; continue; }
  const cost = stroopsToXlm(sim.minResourceFee);
  if (!kp) { console.log(`EXTEND ${name}: ${days} days left; would cost ~${cost} XLM`); continue; }
  const { hash, status } = await sendSigned(server, kp, tx, sim);
  const after = await retry(() => server.getLedgerEntries(e.key));
  const until = after.entries[0]?.liveUntilLedgerSeq;
  console.log(`${status === 'SUCCESS' ? 'DONE ' : 'FAIL '} ${name}: tx ${hash} ${status}; live until ledger ${until} (~${((until - after.latestLedger) * LEDGER_SECONDS / 86400).toFixed(0)} days); cost ~${cost} XLM`);
  if (status !== 'SUCCESS') failures++;
}
return failures;
}

/**
 * --circle-domains: each configured domain's two entries, live (extended when under --min-days),
 * archived (restored, then extended) or absent (a failure: the domain list is wrong). Prices each one by
 * simulation; with --send, extends the live ones and then restores and extends the archived ones in
 * batches, as long as the run's total stays within --max-xlm (the archived ones only if they fit with
 * the live ones). Returns the number of failures.
 */
async function circleDomains(a, server, kp, extendTo) {
  const entries = circleDomainEntries();
  const minLedgers = daysToLedgers(a['min-days']);
  const maxStroops = BigInt(Math.round(Number(a['max-xlm']) * 1e7));
  if (!(maxStroops >= 0n)) throw new Error('--max-xlm must be a number of XLM');
  const { byKey, latest } = await readEntries(server, entries.map((e) => e.key));
  const sim1 = async (keys, op) => {
    const source = await retry(() => server.getAccount(kp ? kp.publicKey() : SIMULATION_SOURCE));
    const tx = footprintTx(source, keys, op);
    return { tx, sim: await retry(() => server.simulateTransaction(tx)) };
  };
  console.log(`testnet ledger ${latest}; Circle's TokenMessengerMinter ${CIRCLE_TESTNET_TMM.slice(0, 6)}…, ${entries.length / 2} source domains, 2 entries each; extending anything under ${a['min-days']} days to ${extendTo} ledgers (~${(extendTo * LEDGER_SECONDS / 86400).toFixed(0)} days)`);
  let failures = 0;
  const toExtend = [];
  const toRestore = [];
  let liveCost = 0n;
  let archivedCost = 0n;
  for (const e of entries) {
    const found = byKey.get(e.key.toXdr('base64'));
    if (!found) { console.log(`ABSENT  ${e.name}: no such entry (the domain list is out of date)`); failures++; continue; }
    if (!liveEntry(found, latest)) {
      const { sim } = await sim1([e.key], { extendTo });
      if (rpc.Api.isSimulationError(sim)) { console.log(`FAIL    ${e.name}: archived; simulation: ${sim.error.split('\n')[0]}`); failures++; continue; }
      let restore = sim.restorePreamble ? BigInt(sim.restorePreamble.minResourceFee) : null;
      if (restore === null) {
        const r = (await sim1([e.key], 'restore')).sim;
        if (rpc.Api.isSimulationError(r)) { console.log(`FAIL    ${e.name}: archived; restore simulation: ${r.error.split('\n')[0]}`); failures++; continue; }
        restore = BigInt(r.minResourceFee);
      }
      const extend = BigInt(sim.minResourceFee);
      archivedCost += restore + extend;
      toRestore.push(e);
      console.log(`ARCHIVED ${e.name}: restore ~${stroopsToXlm(restore)} + extend ~${stroopsToXlm(extend)} XLM`);
      continue;
    }
    const left = found.liveUntilLedgerSeq - latest;
    const days = (left * LEDGER_SECONDS / 86400).toFixed(1);
    if (left >= minLedgers) { console.log(`OK      ${e.name}: ${days} days left`); continue; }
    const { sim } = await sim1([e.key], { extendTo });
    if (rpc.Api.isSimulationError(sim)) { console.log(`FAIL    ${e.name}: simulation: ${sim.error.split('\n')[0]}`); failures++; continue; }
    liveCost += BigInt(sim.minResourceFee);
    toExtend.push(e);
    console.log(`EXTEND  ${e.name}: ${days} days left; ~${stroopsToXlm(sim.minResourceFee)} XLM`);
  }
  console.log(`total: extend ${toExtend.length} live entries ~${stroopsToXlm(liveCost)} XLM; restore and extend ${toRestore.length} archived ~${stroopsToXlm(archivedCost)} XLM; limit ${a['max-xlm']} XLM`);
  if (!kp) return failures;

  console.log(`paying from ${kp.publicKey().slice(0, 6)}…`);
  let spent = 0n;
  const run = async (what, keys, op) => {
    const { tx, sim } = await sim1(keys, op);
    if (rpc.Api.isSimulationError(sim)) { console.log(`FAIL    ${what}: simulation: ${sim.error.split('\n')[0]}`); failures++; return false; }
    const fee = BigInt(sim.minResourceFee) + 100n;
    if (spent + fee > maxStroops) { console.log(`STOP    ${what}: ~${stroopsToXlm(fee)} XLM would take the run past ${a['max-xlm']} XLM; not sent`); failures++; return false; }
    const r = await sendSigned(server, kp, tx, sim);
    spent += r.fee;
    console.log(`${r.status === 'SUCCESS' ? 'DONE  ' : 'FAIL  '}  ${what}: tx ${r.hash} ${r.status}; declared ${stroopsToXlm(r.fee)} XLM`);
    if (r.status !== 'SUCCESS') failures++;
    return r.status === 'SUCCESS';
  };
  const batches = (list) => Array.from({ length: Math.ceil(list.length / BATCH) }, (_, i) => list.slice(i * BATCH, (i + 1) * BATCH));
  if (liveCost > maxStroops) {
    console.log(`STOP    extending the live entries costs ~${stroopsToXlm(liveCost)} XLM, more than --max-xlm ${a['max-xlm']}; nothing sent`);
    return failures + 1;
  }
  for (const b of batches(toExtend)) await run(`extend ${b.length} live entries (${b.map((e) => `${e.which}(${e.domain})`).join(', ')})`, b.map((e) => e.key), { extendTo });
  if (toRestore.length && liveCost + archivedCost > maxStroops) {
    console.log(`SKIP    the ${toRestore.length} archived entries: restoring and extending them costs ~${stroopsToXlm(archivedCost)} XLM, more than --max-xlm ${a['max-xlm']} with the live ones; not restored`);
  } else {
    for (const b of batches(toRestore)) {
      const label = b.map((e) => `${e.which}(${e.domain})`).join(', ');
      if (await run(`restore ${b.length} archived entries (${label})`, b.map((e) => e.key), 'restore')) await run(`extend the ${b.length} restored entries`, b.map((e) => e.key), { extendTo });
    }
  }
  const after = await readEntries(server, entries.map((e) => e.key));
  const left = entries.map((e) => {
    const f = liveEntry(after.byKey.get(e.key.toXdr('base64')), after.latest);
    return f ? (f.liveUntilLedgerSeq - after.latest) * LEDGER_SECONDS / 86400 : null;
  });
  const lowest = Math.min(...left.filter((d) => d !== null));
  console.log(`after: ${left.filter((d) => d !== null).length} of ${entries.length} entries live (the shortest ~${lowest.toFixed(1)} days), ${left.filter((d) => d === null).length} not live; declared ${stroopsToXlm(spent)} XLM in all`);
  return failures;
}

const isMain = (() => {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) process.exit((await main()) ? 1 : 0);
