// The evidence run of "sign first, send later" (contracts/sign-first) on testnet: one signature, made before any USDC is
// burned, meets three deposits. Each step is a process of its own.
//
//   accounts     three throwaway accounts: relayer A, which the signature names, relayer B, and somebody with no part in it
//   sign         makes the recipient's key, signs one offer for relayer A, and writes the offer; the key ends with the process
//   commit       A puts sha256 of the signed entry on the ledger as a memo. Nothing has been burned yet
//   burn-dust    somebody burns 0.01 USDC for that address
//   dust         A sends that deposit under the offer: refused on the ledger, ArrivalBelowMinimum (#112)
//   burn-first   the real burn, 1 USDC
//   other        B sends the deposit under the same offer for itself: refused, the signature names A
//   ok           A delivers it
//   burn-second  1 USDC more for the same address
//   used         A sends that one under the used offer: refused, AlreadySetUp (#114)
//   direct       the third account has Circle's forwarder deliver it, without Grubstake
//   archive      docs/evidence/circle-testnet-sign-first: every transaction and burn, checked as `npm run proof` does
//
//   node scripts/sign-first-run.mjs <name>                 every step that is not done yet, in order
//   node scripts/sign-first-run.mjs <name> <step>          one step
//     --until STEP            stop after that step (accounts, sign and commit need no USDC)
//     --rehearsal             the test token and the mock forwarder instead of Circle: no burn, and nothing goes to docs/
//     --contract C...         the sign-first contract, while deployments/testnet.json names none
//     --burner-key-file FILE  the Base Sepolia test key that burns (.testnet/evm.secret); scripts/burn.sh gets it, and only it
//
// Resumable: every step writes .testnet/<name>/<step>.json when it is done and is then never run again. Nothing is sent
// twice. A Stellar transaction is written down, signed, before it is sent; afterwards only that envelope is looked up and
// sent again, until the ledger has it or its time has passed. A burn is written down the same way by scripts/burn.sh.
//
// Nothing is burned unless the rest can still be done and archived: the signature has time left, the raw record of every
// earlier transaction is in .testnet/<name>/archive already (the RPC keeps them for 7 days), and the burner holds enough.
//
// The refusals are failed transactions sent on purpose. The simulation refuses each of them, so no honest relayer would
// send it, and it is sent only when the simulation names the reason it is meant to show. The footprint comes from the same
// deposit under terms that would go through ('used': from the delivery), with margins. One that still fails for another
// reason on the ledger is kept apart, and the step has to be run again.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Account, Asset, Contract, Keypair, Memo, Networks, Operation, SorobanDataBuilder, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { PINNED } from '../apps/web/deployment.mjs';
import { makeCostHistory } from '../apps/relayer/costs.mjs';
import { FEE_BPS, FEE_MIN7, NETWORK_FEE_FLOOR, makePriceSource, quoteLanding } from '../apps/relayer/fees.mjs';
import { addressWord, evmKey } from '../apps/relayer/practice.mjs';
import { BASE_SEPOLIA_DOMAIN, BASE_SEPOLIA_USDC } from '../packages/sdk/src/burn.mjs';
import { lookup, reattest } from '../packages/sdk/src/iris.mjs';
import { assembleLanding, enforceLanding, hexBytes } from '../packages/sdk/src/land.mjs';
import { buildMessage, expiresBy, hex, parseMessage } from '../packages/sdk/src/message.mjs';
import { OFFER_FUNCTION, OFFER_VALID_LEDGERS, OFFER_VERSION, ONE_CLICK_MIN_ARRIVAL7, OfferError, checkTransfer, deliveryOperation, deliverySession, offerNetworkFee, offerPin, offerReadings, quoteChecks, signOffer, verifyOffer } from '../packages/sdk/src/offer.mjs';
import { quoteAdvance } from '../packages/sdk/src/quote.mjs';
import { decimal7 } from '../packages/sdk/src/receipt.mjs';
import { BASE_SEPOLIA_RPC, HORIZON, RPC, archiveBurn, archiveTransaction, writeWhole } from './archive-evidence.mjs';
import { strictHorizonAbsent } from './horizon-absent.mjs';
import { checkDeployment, earlierAttesters, signFirstWasm, signFirstWasmSha256 as WASM_SHA256 } from './probe/receipt-proof.mjs';
import { DEPOSITS, STEPS, loadSignFirst, notOffline, pinnedFor, sumsOf, verifySignFirst } from './probe/sign-first-check.mjs';
import { verdict } from './verdict.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const PLAN = Object.freeze(['accounts', 'sign', 'commit', 'burn-dust', 'dust', 'burn-first', 'other', 'ok', 'burn-second', 'used', 'direct', 'archive']);
/** What is burned for each deposit, in USDC's 6 decimals. */
export const AMOUNTS6 = Object.freeze({ dust: 10_000n, first: 1_000_000n, second: 1_000_000n });
const PASSPHRASE = Networks.TESTNET;
/** burn.sh offers Circle a fifth more than its fee; above this, 1 USDC could bring less than the signed 0.999. */
const MOST_FAST_BPS = 8;
const REHEARSAL_LABEL = 'Test token and mock forwarder, not Circle.';
/** The commitment can be applied for this long; the first burn waits until that has passed. */
const COMMIT_LIFE_SEC = 90;
const TX_LIFE_SEC = 180;
/** A message that expires within this many ledgers is attested again first. */
const EXPIRY_MARGIN = 120;
const ATTEST_WAIT_MS = 60 * 60_000;
/** The signature has to be good for this much longer when something is burned for it: a day before the first burn, an hour after it. */
const LIFE_LEFT = Object.freeze({ dust: 17_280, first: 720, second: 720 });
/** One process waits this long for the ledger's verdict; the next one goes on with the same transaction. */
const VERDICT_WAIT_MS = 15 * 60_000;

const asJson = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? String(x) : x), 1) + '\n';
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const iso = (sec) => new Date(Number(sec) * 1000).toISOString();
const bytesVal = (h) => nativeToScVal(hexBytes(h, 'bytes'), { type: 'bytes' });
const why = (e) => e.cause?.code ?? e.message;
const stepOf = (d) => Object.keys(STEPS).filter((s) => STEPS[s] === d);
/** The finality a message was asked for and attested at (1000: fast, 2000: final on the source chain). */
const finalityOf = (message) => [280, 288].map((at) => parseInt(message.slice(at, at + 8), 16));

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/** The ledger key of the nonce a signed entry uses up. */
function nonceKey(entry) {
  const { address, nonce } = entry.credentials.addressV2;
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract: address, key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce })), durability: xdr.ContractDataDurability.temporary }));
}

/**
 * The resources a refusal is sent with: those of `data` with `entry`'s nonce for whatever nonce a recording made up, and
 * margins as in evidence.mjs (instructions x1.5, disk reads +2 KiB, writes +1 KiB), so that it fails for its reason only.
 */
export function forced(data, entry) {
  const r = data.resources;
  const others = r.footprint.readWrite.filter((k) => !(k.type === 'contractData' && k.contractData.key.type === 'scvLedgerKeyNonce'));
  return new SorobanDataBuilder(data)
    .setReadWrite([...others, nonceKey(entry)])
    .setResources(Math.ceil(r.instructions * 1.5), r.diskReadBytes + 2048, r.writeBytes + 1024)
    .setResourceFee(BigInt(data.resourceFee) * 3n + 1_000_000n)
    .build();
}

const now = () => Date.now();

/**
 * The run in `dir` (.testnet/<name>). Everything that reaches a network can be given (tests). Returns { step(name),
 * todo() }: step runs one step, or returns at once when it is done.
 */
export function makeRun({
  dir, rehearsal = false, contract = null, burnerKeyFile = join(ROOT, '.testnet/evm.secret'), docs = join(ROOT, 'docs/evidence/circle-testnet-sign-first'),
  pinned = PINNED, server = new rpc.Server(RPC), horizon = HORIZON, fetchImpl = globalThis.fetch, burnScript = join(ROOT, 'scripts/burn.sh'), env = process.env,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, deployment = checkDeployment, absent = strictHorizonAbsent, attesters = earlierAttesters,
}) {
  const file = (f) => join(dir, f);
  const have = (f) => existsSync(file(f));
  const rd = (f) => JSON.parse(readFileSync(file(f), 'utf8'));
  const wr = (f, v) => writeWhole(file(f), asJson(v));
  /** A step is done when its record is there; `sign` also has to have handed the offer over. */
  const finished = (step) => have(`${step}.json`) && (step !== 'sign' || have('offer.json'));

  async function again(what, f, tries = 12) {
    let last;
    for (let i = 0; i < tries; i++) {
      try {
        return await f();
      } catch (e) {
        last = e;
        log(`${what}: ${why(e)}`);
        await sleep(2500);
      }
    }
    throw last;
  }
  const latest = async () => (await again('latest ledger', () => server.getLatestLedger())).sequence;

  // -------------------------------------------------------------- what the run is about

  /** { instance, contract }, fixed by the first step: a later call may leave the options out, and may not change them. */
  function settings() {
    const asked = { instance: rehearsal ? 'rehearsal' : 'circle', contract };
    const kept = have('run.json') ? rd('run.json') : null;
    if (kept) {
      if (rehearsal && kept.instance !== 'rehearsal') throw new Error('this run is with Circle; use another name for a rehearsal');
      if (contract && contract !== kept.contract) throw new Error(`this run is on ${kept.contract}`);
      return kept;
    }
    const id = pinned.signFirst?.[asked.instance] ?? contract;
    if (!id) throw new Error('deployments/testnet.json names no sign-first contract yet: pass --contract C...');
    if (contract && contract !== id) throw new Error(`--contract is not the pinned one, ${id}`);
    const made = { instance: asked.instance, contract: id, ...(rehearsal ? { label: REHEARSAL_LABEL } : {}) };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    wr('run.json', made);
    return made;
  }
  const run = settings();
  const onCircle = run.instance === 'circle';
  /** The deployment with the pinned relayer, whose public record a quote goes by, and with ours. */
  const theirs = pinnedFor(pinned.instances[run.instance].relayer ?? pinned.relayer, run, pinned);
  const key = (role) => Keypair.fromSecret(readFileSync(file(`${role}.secret`), 'utf8').trim());
  const ours = () => pinnedFor(rd('accounts.json').relayer_a, run, pinned);
  const inst = pinned.instances[run.instance];
  const [assetCode, assetIssuer] = inst.asset.split(':');

  /** The public offer, checked as a relayer checks one. A relayer's step knows nothing else about the recipient. */
  async function offerNow() {
    return verifyOffer(rd('offer.json'), { pinned: ours(), latestLedger: await latest() });
  }

  // -------------------------------------------------------------- one transaction, once

  /** Whether `p` can never be applied any more: its time has passed, and the RPC would still know it if it had been. */
  const expired = (p, g) => Number(g.latestLedgerCloseTime) > p.maxTime && Number(g.oldestLedgerCloseTime) < p.builtAt;

  /**
   * The verdict of the ledger on the transaction of `step`: the one written down by an earlier process, else the one `build`
   * makes, signed by `kp`, written down first. Only that envelope is ever sent, however often this is run; another is built
   * only when the first can never be applied.
   */
  async function put(step, kp, build, rebuilt = 0) {
    const pending = `${step}.pending.json`;
    if (!have(pending)) {
      const tx = await build();
      tx.sign(kp);
      wr(pending, { hash: hex(tx.hash()), maxTime: Number(tx.timeBounds.maxTime), builtAt: Math.floor(now() / 1000), envelope: tx.toEnvelope().toXDR('base64') });
    }
    const p = rd(pending);
    const tx = TransactionBuilder.fromXDR(p.envelope, PASSPHRASE);
    const until = now() + VERDICT_WAIT_MS;
    for (let i = 0; ; i++) {
      if (now() > until) throw new Error(`${step}: no verdict on ${p.hash} yet; run the step again, it goes on with the same transaction`);
      const g = await server.getTransaction(p.hash).catch((e) => void log(`${step}: ${why(e)}`));
      if (g && g.status !== 'NOT_FOUND') {
        log(`${step}: ${g.status} ${p.hash} ledger ${g.ledger}`);
        return { p, g };
      }
      if (g && expired(p, g)) {
        renameSync(file(pending), file(`${step}.never-applied-${p.hash.slice(0, 8)}.json`));
        if (rebuilt === 2) throw new Error(`${step}: three transactions in a row ran out of time before a ledger took them; is this machine's clock right? The network's is at ${iso(g.latestLedgerCloseTime)}`);
        log(`${step}: ${p.hash} was never applied and no longer can be; building it again`);
        return put(step, kp, build, rebuilt + 1);
      }
      if (g && Number(g.latestLedgerCloseTime) > p.maxTime) throw new Error(`${step}: the RPC no longer knows whether ${p.hash} was applied; look it up on an explorer before doing anything else`);
      if (i % 5 === 0) {
        try {
          const sent = await server.sendTransaction(tx);
          // An error can also mean that an earlier copy was applied (a used sequence number). The lookups decide.
          if (sent.status === 'ERROR') log(`${step}: the network answered ${JSON.stringify(sent.errorResult?.toJson?.() ?? null)}; waiting for its verdict or its end`);
        } catch (e) {
          log(`${step}: sending: ${why(e)}`);
        }
      }
      await sleep(2000);
    }
  }
  const settled = (step) => {
    if (have(`${step}.pending.json`)) renameSync(file(`${step}.pending.json`), file(`${step}.sent.json`));
  };
  const done = (step, v) => {
    wr(`${step}.json`, v);
    settled(step);
    return v;
  };
  /** Sets the transaction of `step` aside, on the ledger but not what the step is for, so that the step can be run again. */
  function setAside(step, p, v, how) {
    wr(`${step}.${how}-${p.hash.slice(0, 8)}.json`, v);
    renameSync(file(`${step}.pending.json`), file(`${step}.odd-${p.hash.slice(0, 8)}.json`));
  }
  /** A transaction that has to go through. A failed one changed nothing but its sender's XLM, and another may be sent. */
  async function carry(step, kp, build) {
    const { p, g } = await put(step, kp, build);
    const v = { ...verdict(p.hash, g, { own: run.contract, meta: { sent_by: kp.publicKey() } }), at: iso(g.createdAt) };
    if (g.status === 'SUCCESS') return { p, g, v };
    setAside(step, p, v, 'failed');
    throw new Error(`${step}: ${p.hash} failed on the ledger (${v.reason?.name ?? v.opResult}); it changed nothing, and the step can be run again`);
  }
  const account = async (kp) => new Account(kp.publicKey(), (await again('account', () => server.getAccount(kp.publicKey()))).sequenceNumber());
  const plain = async (kp, op, { memo, life = TX_LIFE_SEC } = {}) => {
    const b = new TransactionBuilder(await account(kp), { fee: '10000', networkPassphrase: PASSPHRASE }).addOperation(op).setTimeout(life);
    return (memo ? b.addMemo(memo) : b).build();
  };
  const simulate = async (kp, op, mode) => again('simulation', async () => server.simulateTransaction(await plain(kp, op), undefined, mode));

  /** Sends `op` although its simulation refuses it, and takes only the refusal it is meant to show. */
  async function refuse(step, kp, { op, data, entry, meta = {} }) {
    const { what, ok, simulated } = INTENDED[step];
    if (!have(`${step}.pending.json`)) {
      const s = await simulate(kp, op, 'enforce');
      if (!rpc.Api.isSimulationError(s)) throw new Error(`${step}: this would go through, so it is not sent as a refusal`);
      const [said] = s.error.split('\n');
      if (!simulated.test(said)) throw new Error(`${step}: the simulation refuses it for another reason than intended (${said}), so it is not sent`);
      log(`${step}: the simulation refuses it: ${said}`);
    }
    const { p, g } = await put(step, kp, async () =>
      new TransactionBuilder(await account(kp), { fee: '10000', networkPassphrase: PASSPHRASE }).addOperation(op).setSorobanData(forced(await data(), entry)).setTimeout(TX_LIFE_SEC).build());
    const v = { ...verdict(p.hash, g, { own: run.contract, intended: { what, ok: (r) => ok(r, run.contract) }, meta: { sent_by: kp.publicKey(), ...meta } }), at: iso(g.createdAt) };
    if (v.asIntended) return done(step, v);
    setAside(step, p, v, 'not-as-intended');
    throw new Error(`${step}: ${p.hash} was not refused as intended (${v.opResult}, ${v.reason?.name ?? 'no reason'}); it changed nothing, and the step can be run again`);
  }
  /** Footprint and resources of a call of the contract that would go through, had the recipient signed those terms. */
  async function recorded(kp, checked, deposit) {
    const s = await simulate(kp, unsigned(deliveryOperation(checked, deposit.message, deposit.attestation)), 'record');
    if (rpc.Api.isSimulationError(s)) throw new Error(`the recording simulation failed: ${s.error.split('\n')[0]}`);
    return s.transactionData.build();
  }
  const unsigned = (op) => Operation.invokeHostFunction({ func: op.body.invokeHostFunctionOp.hostFunction, auth: [] });

  // -------------------------------------------------------------- the steps

  const steps = {
    async accounts() {
      const ledger = await again('the contract', () => deployment([{ ...inst, contract: run.contract }], WASM_SHA256, signFirstWasm), 4);
      log(`the contract on testnet runs the Wasm ${WASM_SHA256.slice(0, 8)} and is bound to the pinned token and forwarder (ledger ${ledger})`);
      const made = {};
      for (const role of ['relayer-a', 'relayer-b', 'passer-by']) {
        if (!have(`${role}.secret`)) {
          writeFileSync(file(`${role}.secret.part`), `${Keypair.random().secret()}\n`, { mode: 0o600 });
          renameSync(file(`${role}.secret.part`), file(`${role}.secret`));
        }
        const g = key(role).publicKey();
        made[role.replace('-', '_')] = g;
        const exists = async () => (await again('Horizon', async () => {
          const r = await fetchImpl(`${horizon}/accounts/${g}`);
          if (r.status !== 200 && r.status !== 404) throw new Error(`Horizon answered ${r.status}`);
          return r;
        })).status === 200;
        for (let i = 0; !(await exists()); i++) {
          if (i === 10) throw new Error(`Friendbot did not create ${g}`);
          await fetchImpl(`https://friendbot.stellar.org?addr=${g}`).catch((e) => log(`Friendbot: ${why(e)}`));
          await sleep(4000);
        }
        log(`${role}: ${g}`);
      }
      // B can be paid like A, so only the signature stands in its way.
      const b = key('relayer-b');
      const { p } = await carry('trustline-b', b, () => plain(b, Operation.changeTrust({ asset: new Asset(assetCode, assetIssuer) })));
      const all = done('accounts', { ...made, trustline_b: p.hash, contract_checked_at_ledger: ledger });
      settled('trustline-b');
      return all;
    },

    async sign() {
      const kept = have('sign.json') ? rd('sign.json') : await signed();
      wr('offer.json', kept.offer); // what the relayers get: all they need, and no secret
      return kept;
    },

    async commit() {
      const a = key('relayer-a');
      const { id } = await offerNow();
      // The transaction has a use of its own: it opens the trustline A is paid its fee on.
      const { p, v } = await carry('commit', a, () => plain(a, Operation.changeTrust({ asset: new Asset(assetCode, assetIssuer) }), { memo: Memo.hash(id), life: COMMIT_LIFE_SEC }));
      const { hash, ledger, status, explorer, at, sent_by } = v;
      return done('commit', { hash, ledger, status, explorer, at, memo_hash: id, sent_by, could_be_applied_until: iso(p.maxTime) });
    },

    'burn-dust': () => burn('dust'),
    async dust() {
      const [a, checked, deposit] = [key('relayer-a'), await offerNow(), await transfer('dust')];
      const { arrival7 } = parseMessage(deposit.message);
      try {
        checkTransfer(checked, deposit.message);
        throw new Error('dust: this deposit fits the offer');
      } catch (e) {
        if (!(e instanceof OfferError && e.code === 'ArrivalBelowMinimum')) throw e;
      }
      return refuse('dust', a, {
        op: deliveryOperation(checked, deposit.message, deposit.attestation), entry: checked.entry, meta: { arrival7, minArrival7: checked.minArrival7 },
        data: () => recorded(a, { ...checked, fee7: 0n, minArrival7: 1n }, deposit),
      });
    },

    'burn-first': () => burn('first'),
    async other() {
      const [b, checked, deposit] = [key('relayer-b'), await offerNow(), await transfer('first')];
      const forB = { ...checked, relayer: b.publicKey() };
      return refuse('other', b, { op: deliveryOperation(forB, deposit.message, deposit.attestation), entry: checked.entry, meta: { signed_for: checked.relayer }, data: () => recorded(b, forB, deposit) });
    },
    async ok() {
      const [a, checked, deposit] = [key('relayer-a'), await offerNow(), await transfer('first')];
      if (!have('ok.pending.json')) wr('absent-before-ok.json', await absent(checked.recipient, { horizon, log }));
      const { p, g, v: { reason, errorChain, ...v } } = await carry('ok', a, async () => {
        const latestLedger = await latest();
        checkTransfer(checked, deposit.message, { latestLedger, margin: TX_LIFE_SEC / 5 });
        const { session, signed: entries, expirations } = deliverySession(checked, deposit.message, deposit.attestation, { timeoutSec: TX_LIFE_SEC });
        const { sim } = await again('simulation', () => enforceLanding({ server, session, signed: entries, expirations, log }));
        return assembleLanding({ session, signed: entries, sim, sequence: (await account(a)).sequenceNumber() });
      });
      const tx = TransactionBuilder.fromXDR(p.envelope, PASSPHRASE);
      return done('ok', { ...v, landed: scValToNative(g.returnValue), declared_stroops: tx.fee, charged_stroops: g.resultXdr.feeCharged });
    },

    'burn-second': () => burn('second'),
    async used() {
      const [a, checked, deposit] = [key('relayer-a'), await offerNow(), await transfer('second')];
      return refuse('used', a, {
        op: deliveryOperation(checked, deposit.message, deposit.attestation), entry: checked.entry, meta: { used_by: rd('ok.json').hash },
        data: async () => TransactionBuilder.fromXDR(rd(have('ok.sent.json') ? 'ok.sent.json' : 'ok.pending.json').envelope, PASSPHRASE).toEnvelope().v1.tx.ext.sorobanData,
      });
    },
    async direct() {
      const [who, deposit] = [key('passer-by'), await transfer('second')];
      const op = new Contract(inst.forwarder).call('mint_and_forward', bytesVal(deposit.message), bytesVal(deposit.attestation));
      const { v: { reason, errorChain, ...v } } = await carry('direct', who, async () => {
        const tx = await plain(who, op);
        const s = await again('simulation', () => server.simulateTransaction(tx));
        if (rpc.Api.isSimulationError(s)) throw new Error(`direct: ${s.error.split('\n')[0]}`);
        return rpc.assembleTransaction(tx, s).build();
      });
      return done('direct', { ...v, arrival7: parseMessage(deposit.message).arrival7 });
    },

    archive: () => archiveRun(),
  };

  // -------------------------------------------------------------- sign

  /** What a relayer would ask today: the formula, the market price and the public record of the pinned relayer that its service quotes by. */
  async function quoteFor(recipient, relayer) {
    const pin = offerPin(ours(), run.instance);
    const price = await makePriceSource({ xlmUsd: env.XLM_USD ?? null, fetchImpl, sleep, log }).get();
    if (price.source === 'fallback') throw new Error('the XLM price could not be read from the mainnet order book; run the step again');
    const costOf = async (id, functionName) => (await makeCostHistory({ horizonUrl: horizon, relayer: theirs.relayer, contracts: [id], functionName, networkPassphrase: PASSPHRASE, floor: NETWORK_FEE_FLOOR, fetchImpl, log }).quoteInputs(id)).recentCost;
    const { networkFeeStroops, basis } = offerNetworkFee({ ownCost: await costOf(run.contract, OFFER_FUNCTION), landCost: await costOf(inst.contract, 'land') });
    const min7 = ONE_CLICK_MIN_ARRIVAL7;
    const { q, breakdown } = quoteLanding({ arrival7: min7, xlmAdvance7: quoteAdvance(null), price, networkFeeStroops });
    if (!q.ok || q.fee7 >= min7) throw new Error('at least 0.999 USDC does not cover the fee at today’s prices');
    const latestLedger = await latest();
    return {
      v: OFFER_VERSION, network: pin.network, instance: run.instance, contract: run.contract, recipient, relayer, asset: pin.asset, fee7: q.fee7, xlm7: quoteAdvance(null), minArrival7: min7, keep7: q.keep7,
      validUntilLedger: latestLedger + OFFER_VALID_LEDGERS, latestLedger, coversNetworkFee: false, networkFeeBasis: basis, breakdown,
    };
  }

  /** The recipient's part, all of it: a key, the quote checked as a wallet checks one, one signature. The key is in this call only. */
  async function signed() {
    const me = Keypair.random();
    const recipient = me.publicKey();
    const horizon_404 = await absent(recipient, { horizon, log });
    const quote = JSON.parse(asJson(await quoteFor(recipient, rd('accounts.json').relayer_a)));
    const { xlmUsd } = quote.breakdown.price;
    const readings = await offerReadings({ pinned: theirs, instance: run.instance, xlmUsd, fetchImpl });
    const { terms, receipt, priceChecked } = quoteChecks({ quote, pinned: ours(), instance: run.instance, recipient, minArrival7: ONE_CLICK_MIN_ARRIVAL7, latestLedger: readings.latestLedger, price: readings.price, caps: { networkFeeStroops: readings.networkFeeCap } });
    const offer = await signOffer({ terms, signer: me });
    const { id } = verifyOffer(offer, { pinned: ours(), latestLedger: readings.latestLedger });
    log(`signed by ${recipient} at ledger ${readings.latestLedger}: at least ${decimal7(receipt.minArrival7)} ${assetCode}, fee ${decimal7(BigInt(offer.fee7))}, until ledger ${offer.validUntilLedger}; offer ${id}`);
    const { price, advanceValue7, networkFeeStroops, networkFee7, margin7 } = quote.breakdown;
    const out = {
      offer_id: id, offer, signed: { at: new Date(now()).toISOString(), at_ledger: readings.latestLedger, horizon_404, key: 'made for this signature and gone with the process that made it' },
      quote: { policy: { service_fee7: FEE_MIN7, bps: FEE_BPS }, price, xlmAdvance7: offer.xlm7, advanceValue7, networkFeeStroops, networkFeeBasis: quote.networkFeeBasis, networkFee7, service7: margin7, fee7: offer.fee7, keep7: quote.keep7 },
      wallet_checks: { network_fee_cap_stroops: readings.networkFeeCap, market_price_read: priceChecked },
    };
    wr('sign.json', out);
    return out;
  }

  // -------------------------------------------------------------- deposits

  const ofBase = (method, params, shape) => again('Base Sepolia', async () => {
    const r = await fetchImpl(BASE_SEPOLIA_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const { result } = await r.json();
    if (!shape.test(result ?? '')) throw new Error('no balance in the answer');
    return BigInt(result);
  });

  /** Throws unless the burn of `d`, everything after it and the archive can still be done. Reads only. */
  async function readyToBurn(d, checked, secret) {
    const nothing = 'nothing was burned';
    const left = checked.validUntilLedger - (await latest());
    if (left < LIFE_LEFT[d]) throw new Error(`the signature is good for only ${left} more ledgers, and what comes after this burn needs ${LIFE_LEFT[d]}: ${nothing}`);
    await keepRecords().catch((e) => { throw new Error(`the raw record of an earlier transaction could not be archived (${why(e)}): ${nothing}`, { cause: e }); });
    if (spawnSync('bash', ['-c', 'command -v cast && command -v curl'], { env }).status !== 0) throw new Error(`scripts/burn.sh needs Foundry's cast, and curl, on the PATH: ${nothing}`);
    const { address } = evmKey(secret, 'the burner key file');
    const need = DEPOSITS.filter((x) => !have(`${x}.burn.raw`)).reduce((n, x) => n + AMOUNTS6[x], 0n);
    const has = await ofBase('eth_call', [{ to: BASE_SEPOLIA_USDC, data: `0x70a08231${addressWord(address)}` }, 'latest'], /^0x[0-9a-f]{64}$/i);
    if (has < need) throw new Error(`${address} has ${Number(has) / 1e6} test USDC on Base Sepolia and this run still burns ${Number(need) / 1e6}: ${nothing}`);
    if ((await ofBase('eth_getBalance', [address, 'latest'], /^0x[0-9a-f]+$/i)) === 0n) throw new Error(`${address} has no ETH on Base Sepolia to pay for gas: ${nothing}`);
  }

  /** scripts/burn.sh, which first writes itself into this process's lock: should this one be killed, no other starts a second burn beside it. */
  async function runBurnScript(more) {
    const noted = '[ "$(cat "$0")" = "$PPID" ] && printf " %s" $$ >> "$0" && exec bash "$1"';
    const child = spawn('bash', ['-c', noted, locked, burnScript], { env: { ...env, ...more }, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (x) => { out += x; });
    const ended = await new Promise((ok, no) => child.on('error', no).on('close', (code, signal) => ok(code ?? signal)));
    const txHash = out.trim().split('\n').at(-1);
    if (ended !== 0 || !/^0x[0-9a-f]{64}$/.test(txHash)) {
      throw new Error(`scripts/burn.sh did not see the burn go through (${ended}). Run the step again: once a burn is signed it is in ${more.BURN_PREFIX}.burn.raw, and only that one is ever sent. If the script says "reverted", nothing was burned, and that file has to be moved away before another can be signed`);
    }
    return txHash;
  }

  /** Waits until the commitment could no longer be applied, by the network's clock: the ledger order then follows from its envelope. */
  async function commitmentOutOfTime() {
    const { hash, could_be_applied_until } = rd('commit.json');
    const until = Date.parse(could_be_applied_until) / 1000 + 10;
    for (;;) {
      const left = until - Number((await again('latest ledger', () => server.getTransaction(hash))).latestLedgerCloseTime);
      if (left < 0) return;
      log(`waiting about ${left + 5} s, until the commitment could no longer be applied`);
      await sleep((left + 5) * 1000);
    }
  }

  /** One deposit for the recipient: burned once (scripts/burn.sh, a Fast Transfer) and attested. */
  async function burn(d) {
    const checked = await offerNow();
    const { recipient } = checked;
    if (!onCircle) {
      const message = hex(buildMessage({ nonce: randomBytes(32).toString('hex'), recipient, amount6: AMOUNTS6[d] }));
      return done(`burn-${d}`, { label: REHEARSAL_LABEL, amount6: AMOUNTS6[d], ...attested(message, sha256(Buffer.from(message, 'hex'))) });
    }
    await commitmentOutOfTime();
    const sent = `burn-${d}.sent.json`;
    if (!have(sent)) {
      if (!existsSync(burnerKeyFile)) throw new Error('the key file of the Base Sepolia test account is not there; name it with --burner-key-file');
      const secret = readFileSync(burnerKeyFile, 'utf8').trim();
      if (!have(`${d}.burn.raw`)) {
        await readyToBurn(d, checked, secret);
        if (d === 'dust') wr('absent-before-burn.json', await absent(recipient, { horizon, log }));
      }
      const txHash = await runBurnScript({ FAST: '1', FAST_MAX_BPS: String(MOST_FAST_BPS), EVM_PRIVATE_KEY: secret, RECIPIENT: recipient, AMOUNT: String(AMOUNTS6[d]), BURN_PREFIX: file(d) });
      wr(sent, { txHash, at: new Date(now()).toISOString() });
    }
    const { txHash } = rd(sent);
    log(`burn ${d}: ${txHash}`);
    const r = await circleAnswer({ txHash }, () => true);
    const parsed = parseMessage(r.message);
    if (parsed.recipient !== recipient || parsed.amount6 !== AMOUNTS6[d]) throw new Error("Circle's answer is about another transfer than this burn; run the step again");
    return done(`burn-${d}`, { txHash, amount6: AMOUNTS6[d], ...attested(r.message, r.attestation) });
  }
  const attested = (message, attestation) => ({ attested_at: new Date(now()).toISOString(), message: message.replace(/^0x/, ''), attestation: attestation.replace(/^0x/, '') });

  /** Circle's answer for a burn (by its hash, or by its nonce), waited for until `fits`. */
  async function circleAnswer(query, fits) {
    const until = now() + ATTEST_WAIT_MS;
    for (;;) {
      const r = await lookup({ sourceDomain: BASE_SEPOLIA_DOMAIN, ...query, fetchImpl }).catch((e) => void log(`Circle: ${why(e)}`));
      if (r?.status === 'complete' && fits(r.parsed)) return r;
      if (now() > until) throw new Error('Circle has not attested the burn within an hour; run the step again, it goes on waiting');
      await sleep(4000);
    }
  }

  /** A deposit to send now. Circle's word for a Fast Transfer expires after a day: then it is asked for again, and a refusal sent with the old one is sent again. */
  async function transfer(d) {
    const rec = rd(`burn-${d}.json`);
    const old = parseMessage(rec.message);
    const ledger = await latest();
    // one that was attested anew after the burn became final may carry no last ledger at all
    const fresh = (p) => p.nonce === old.nonce && !expiresBy(p, ledger, EXPIRY_MARGIN);
    if (fresh(old)) return rec;
    const users = stepOf(d);
    if (users.some((s) => have(`${s}.pending.json`))) return rec; // it is out with the old one: its verdict comes first
    log(`Circle's attestation of the deposit '${d}' has expired; asking for a new one`);
    const r = await again('Circle', async () => {
      // looked up first: an earlier request may have gone through although its answer was lost, and Circle refuses a second one
      const known = await lookup({ sourceDomain: BASE_SEPOLIA_DOMAIN, nonce: old.nonce, fetchImpl });
      if (known.status === 'complete' && fresh(known.parsed)) return known;
      await reattest({ nonce: old.nonce, fetchImpl });
      return null;
    }) ?? await circleAnswer({ nonce: old.nonce }, fresh);
    const outdated = users.filter((s) => have(`${s}.json`));
    for (const s of outdated) renameSync(file(`${s}.json`), file(`${s}.outdated-${rd(`${s}.json`).hash.slice(0, 8)}.json`));
    wr(`burn-${d}.json`, { ...rec, ...attested(r.message, r.attestation) });
    if (outdated.length) throw new Error(`the deposit '${d}' has a new attestation, so '${outdated.join("', '")}' has to be sent again: run this again without a step`);
    return rd(`burn-${d}.json`);
  }

  // -------------------------------------------------------------- archive

  /** Transactions that are not part of the run's story, still on the ledger: said in evidence.json and on its page. */
  const besides = () => readdirSync(dir).filter((f) => /\.(not-as-intended|outdated|failed)-/.test(f)).map((f) => {
    const { hash, ledger, status, reason } = rd(f);
    return { hash, ledger, status, reason, why: f.includes('.outdated-') ? 'sent before Circle attested the deposit anew, and repeated' : f.includes('.failed-') ? 'meant to go through, and repeated' : 'failed for another reason than intended, and repeated' };
  });

  /** The raw record of every transaction of the run that is on the ledger, in `archive`: fetched while the RPC still has it. */
  async function keepRecords() {
    const out = file('archive');
    mkdirSync(out, { recursive: true });
    for (const s of Object.keys(STEPS)) {
      if (!have(`${s}.json`)) continue;
      const { hash } = rd(`${s}.json`);
      if (!existsSync(join(out, `tx-${hash}.json`))) await archiveTransaction(out, hash, { server, horizon, fetchImpl, how: { sleep } });
    }
  }

  async function archiveRun() {
    const check = (folder) => verifySignFirst(loadSignFirst(folder), { attesters: attesters(), wasmSha256: WASM_SHA256, pinned });
    const written = (folder, place) => done('archive', { place, files: readdirSync(folder).length });
    const out = file('archive');
    const place = onCircle ? 'docs/evidence/circle-testnet-sign-first' : out;
    if (existsSync(docs) && onCircle) {
      if (check(docs).offerId !== rd('sign.json').offer_id) throw new Error(`${docs} has another run already, and archived files never change`);
      return written(docs, place);
    }
    await keepRecords();
    const at = Object.fromEntries(Object.keys(STEPS).map((s) => [s, rd(`${s}.json`)]));
    // the record of a refusal that was repeated since, or half a file
    const ours = new Set(Object.values(at).map((v) => `tx-${v.hash}.json`));
    for (const f of readdirSync(out)) if (f.endsWith('.part') || (f.startsWith('tx-') && !ours.has(f))) rmSync(join(out, f));
    const deposits = {};
    const burns = {};
    for (const d of DEPOSITS) {
      const rec = rd(`burn-${d}.json`);
      const p = parseMessage(rec.message);
      writeFileSync(join(out, `message-${d}.hex`), `${rec.message}\n`);
      writeFileSync(join(out, `attestation-${d}.hex`), `${rec.attestation}\n`);
      deposits[d] = { cctp_nonce: p.nonce, amount6: p.amount6, maxFee6: p.maxFee6, feeExecuted6: p.feeExecuted6, arrival7: p.arrival7, attested_at: rec.attested_at, files: [`message-${d}.hex`, `attestation-${d}.hex`] };
      if (!onCircle) continue;
      const burnFile = join(out, `burn-${rec.txHash}.json`);
      const b = existsSync(burnFile) ? JSON.parse(readFileSync(burnFile, 'utf8')) : await archiveBurn(out, rec.txHash, { fetchImpl, how: { sleep } });
      burns[d] = { chain: 'Base Sepolia', tx: rec.txHash, explorer: `https://sepolia.basescan.org/tx/${rec.txHash}`, amount_usdc6: p.amount6, finality_asked_for: finalityOf(rec.message)[0], finality_attested_at: finalityOf(rec.message)[1], block: Number(b.block.number), time: iso(b.block.timestamp), sent_by: b.transaction.from };
    }
    const { offer, offer_id, signed: when, quote, wallet_checks } = rd('sign.json');
    const who = rd('accounts.json');
    const optional = (f) => (have(f) ? rd(f) : null);
    const evidence = {
      what: onCircle
        ? 'One signature, made before any USDC was burned, and three real Circle CCTP V2 transfers from Base Sepolia (domain 6) to Stellar testnet (domain 27). A deposit of 0.01 USDC, another relayer and a second use were refused on the ledger; the relayer the signature names delivered 1 USDC to an address with no account; Circle\'s forwarder alone delivered the next one'
        : `A rehearsal of the sign-first run. ${REHEARSAL_LABEL}`,
      ...(onCircle ? {} : { label: REHEARSAL_LABEL }),
      sign_first_contract: run.contract, wasm_sha256: WASM_SHA256, forwarder: inst.forwarder,
      offer_id, offer, signed: when, quote, wallet_checks,
      recipient: offer.recipient, relayer: who.relayer_a, other_relayer: who.relayer_b, last_sender: who.passer_by,
      accounts_note: 'All three senders are throwaway testnet accounts made for this run (Friendbot), and the same person runs them. None is the public demo\'s relayer.' + (onCircle ? ' One test account on Base Sepolia sent all three burns.' : ''),
      recipient_absent: { before_the_first_burn: optional('absent-before-burn.json'), before_the_delivery: optional('absent-before-ok.json') },
      ...(onCircle ? { burns } : {}), deposits, steps: at, other_attempts: besides(),
      method: 'Refusals are failed transactions sent on purpose, which no honest relayer would send: the simulation refuses them. Their footprint is that of a call that would go through (used: of the delivery itself), with margins (instructions x1.5, disk reads +2 KiB, writes +1 KiB). A failed transaction changes no contract state, so the signature stayed unused until the delivery. reason = the first error event; trace = the calls before it.',
      not_shown_offline: notOffline(run.instance), scripts: ['scripts/sign-first-run.mjs', ...(onCircle ? ['scripts/burn.sh'] : [])],
    };
    writeWhole(join(out, 'evidence.json'), asJson(evidence));
    writeWhole(join(out, 'SHA256SUMS'), sumsOf(out));
    const proof = check(out);
    writeWhole(join(out, 'README.md'), pageOf(proof, evidence));
    log('the archive is checked: signature, commitment, burns, refusals, reasons and balances fit together');
    if (onCircle) renameSync(out, docs);
    log(`written to ${place}`);
    return written(onCircle ? docs : out, place);
  }

  /**
   * One process at a time: two could each write a transaction down. The lock names the process, and scripts/burn.sh while that
   * runs, and appears with that in it. One whose processes have all ended is taken over.
   */
  const locked = file('lock');
  const readLock = (f) => {
    try {
      return readFileSync(f, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return '';
      throw e;
    }
  };
  function lock() {
    const mine = file(`lock.${process.pid}`);
    writeFileSync(mine, String(process.pid));
    try {
      for (let i = 0; ; i++) {
        try {
          linkSync(mine, locked);
          return () => rmSync(locked, { force: true });
        } catch (e) {
          if (e.code !== 'EEXIST' || i === 5) throw e;
        }
        const names = readLock(locked);
        const busy = names.split(' ').map(Number).filter((pid) => pid > 0 && alive(pid));
        if (busy.length) throw new Error(`process ${busy.join(' and ')} is working on this run (if that is something else since a restart, delete ${locked})`);
        // taken away under a name of its own: should another process have taken it over in between, it gets its lock back
        try {
          renameSync(locked, `${mine}.old`);
          if (readLock(`${mine}.old`) !== names) linkSync(`${mine}.old`, locked);
        } catch (e) {
          if (e.code !== 'ENOENT' && e.code !== 'EEXIST') throw e;
        }
      }
    } finally {
      for (const f of [mine, `${mine}.old`]) rmSync(f, { force: true });
    }
  }

  return {
    todo: () => PLAN.filter((s) => !finished(s)),
    async step(name) {
      const i = PLAN.indexOf(name);
      if (i < 0) throw new Error(`no step ${name}; the steps are ${PLAN.join(', ')}`);
      const was = () => {
        if (!finished(name)) return null;
        log(`${name}: done already`);
        return rd(`${name}.json`);
      };
      if (finished(name)) return was();
      const missing = PLAN.slice(0, i).find((s) => !finished(s));
      if (missing) throw new Error(`${name} comes after ${missing}, which is not done`);
      const release = lock();
      try {
        // stopped between the record of a step and putting its transaction away: put away now
        for (const s of PLAN.slice(0, i + 1)) if (finished(s)) settled(s === 'accounts' ? 'trustline-b' : s);
        return was() ?? (await steps[name]()); // another process may have done it a moment ago
      } finally {
        release();
      }
    },
  };
}

/** What each refusal has to show: `simulated` in the simulation, before it is sent, and `ok` in its first error event. */
const INTENDED = {
  dust: { what: 'ArrivalBelowMinimum (#112) by the sign-first contract, after Circle minted: the deposit is below the signed minimum', simulated: /Error\(Contract, #112\)/, ok: (r, own) => r.contract === own && r.error?.contract === 112 },
  other: { what: 'the recipient signed for another relayer (Auth InvalidAction in require_auth_for_args)', simulated: /Error\(Auth, InvalidAction\)/, ok: (r, own) => r.contract === own && r.error?.auth === 'invalid_action' && /Unauthorized function call/.test(r.text ?? '') },
  used: { what: 'AlreadySetUp (#114) by the sign-first contract: the delivery left the trustline', simulated: /Error\(Contract, #114\)/, ok: (r, own) => r.contract === own && r.error?.contract === 114 },
};

/** README.md of the archived folder, from what the check returned. */
export function pageOf(proof, evidence) {
  // with the day: a run can go on for a week, and its order is the point
  const clock = (sec) => new Date(sec * 1000).toISOString().slice(0, 19).replace('T', ' ');
  const token = evidence.label ? 'TESTUSD' : 'USDC';
  const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
  const row = (sec, what, link, result) => ({ sec, text: `| ${clock(sec)} | ${what} | ${link} | ${result} |` });
  const said = {
    commit: ['The relayer writes the SHA-256 of the signed entry on the ledger, as the memo of the transaction that opens its own trustline', evidence.label ? 'Written' : 'Written before any of the three burns'],
    dust: ['The relayer sends the small deposit under the signature', 'Refused. '],
    other: ['Another relayer sends the first deposit under the same signature, for itself', 'Refused. '],
    ok: ['The relayer sends the first deposit', `Arrived. The recipient keeps ${proof.attempts[3].kept} ${token} and ${proof.terms.advanceXlm} XLM`],
    used: ['The relayer sends the second deposit under the same signature', 'Refused. '],
    direct: [`An account with no part in it calls ${evidence.label ? 'the mock forwarder' : "Circle's forwarder"} with the second deposit`, `Arrived. ${proof.attempts[5].arrival} ${token}, with no fee`],
  };
  const rows = proof.attempts.map((a) => row(a.time, said[a.step][0], `[\`${a.hash.slice(0, 8)}\`](https://stellar.expert/explorer/testnet/tx/${a.hash})`, said[a.step][1] + (a.reason?.text ?? '')));
  for (const d of proof.deposits) if (d.burn) rows.push(row(d.burn.time, `${Number(d.burn.amount6) / 1e6} USDC is burned on Base Sepolia for the address (${d.name === 'dust' ? 'the small deposit' : `the ${d.name} deposit`})`, `[\`${d.burn.hash.slice(0, 10)}\`](https://sepolia.basescan.org/tx/${d.burn.hash})`, `${d.arrival} USDC to arrive`));
  rows.sort((a, b) => a.sec - b.sec);
  return `# The recipient signed first${evidence.label ? ` (rehearsal: ${evidence.label})` : ''}

One signature, made on ${evidence.signed.at.slice(0, 10)} at ${evidence.signed.at.slice(11, 19)} UTC, before the deposit it is for was sent. It says: one deposit that
brings at least ${proof.terms.minArrival} ${token} may be delivered by \`${short(proof.relayer)}\` for a fee of ${proof.terms.fee} ${token}, with ${proof.terms.advanceXlm} XLM for the account, until ledger
${proof.terms.validUntilLedger}. The process that made the key signed once and ended; every later step had only the public offer. A script
(\`scripts/sign-first-run.mjs\`) did the relayer's part here, with the relayer service's own formula for the fee. The service itself was not used.

| UTC | What | Transaction | Result |
|---|---|---|---|
${rows.map((r) => r.text).join('\n')}

The recipient is \`${proof.recipient}\`. The contract is \`${proof.contract}\`
([\`contracts/sign-first\`](../../../contracts/sign-first)). I ran every account here myself. The ones on Stellar were made for this run.

The last refusal is about the address, not about the signature: the contract refuses an address that already has the ${token} trustline, which
every delivery leaves behind, and it does so before it looks at any signature. That the network accepts a signature's nonce only once is shown
by step R4 in the [earlier refusals](../README.md#refusals), with this project's other contract.
${evidence.other_attempts.length ? `\nThis run also put ${evidence.other_attempts.length} more on the ledger that had to be repeated. \`evidence.json\` lists that under \`other_attempts\`. The raw records are not in this folder, and nothing checks them.\n` : ''}
\`npm run proof\` checks the files in this folder without a network: that the memo is the hash of the entry in the delivery${evidence.label ? '' : `, that by the recorded
times it was on the ledger before each burn`}, the signature and what it covers, ${evidence.label ? '' : 'that each message is what its burn asked for and carries signatures of the two attester keys of the\nearlier deposits, '}the recorded reason of each refusal, and the balances.

What the files cannot show by themselves:

${notOffline(proof.instance).map((t) => `- ${t}`).join('\n')}

\`evidence.json\` has the summary and the quote, ${evidence.label ? '\`tx-*.json\`' : '\`tx-*.json\` and \`burn-*.json\`'} the raw records, and \`SHA256SUMS\` the hash of each
file except this page.
`;
}

// ---------------------------------------------------------------- the command

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { values: o, positionals: [name, step, ...extra] } = parseArgs({
    allowPositionals: true,
    options: { until: { type: 'string' }, rehearsal: { type: 'boolean', default: false }, contract: { type: 'string' }, 'burner-key-file': { type: 'string' } },
  });
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name ?? '') || extra.length || (o.until && !PLAN.includes(o.until)) || (step && o.until)) {
    console.error(`usage: sign-first-run.mjs <name> [step] [--until STEP] [--rehearsal] [--contract C...] [--burner-key-file FILE]\nsteps: ${PLAN.join(', ')}`);
    process.exit(2);
  }
  const log = (m) => console.error(new Date().toISOString().slice(11, 19), m);
  try {
    const run = makeRun({ dir: join(ROOT, '.testnet', name), rehearsal: o.rehearsal, contract: o.contract ?? null, ...(o['burner-key-file'] ? { burnerKeyFile: o['burner-key-file'] } : {}), log });
    if (step) await run.step(step);
    else {
      const last = PLAN.indexOf(o.until ?? PLAN.at(-1));
      for (const s of run.todo()) {
        if (PLAN.indexOf(s) > last) break;
        log(`--- ${s}`);
        const { status } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), name, s, ...(o['burner-key-file'] ? ['--burner-key-file', o['burner-key-file']] : [])], { stdio: 'inherit' });
        if (status !== 0) process.exit(status ?? 1);
      }
      log(run.todo().length ? `next: ${run.todo()[0]}` : 'every step is done');
    }
  } catch (e) {
    console.error(`${step ?? name}: ${e.message}`);
    process.exit(1);
  }
}
