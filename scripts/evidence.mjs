// Puts the evidence plan on the ledger for one attested message. The steps run in this order
// (pick them with --only; the default is the original three, b0,r1,ok):
//   B0  the plain forward: Circle's forwarder called directly fails because there is no USDC
//       trustline (the address has no account);
//   R1  the relayer submits a higher fee than the recipient signed;
//   R2  the recipient's signature has expired: its signatureExpirationLedger had already passed
//       when the transaction was submitted;
//   R5  the attestation has one byte flipped; the recipient's signature is honest;
//   R6  the recipient signed, and the relayer submits, a fee above what arrives;
//   R7  the auth entry for the recipient's address is signed by a different key;
//   R8  bind is not the message's nonce (the recipient signed that bind, consistently);
//   OK  the honest landing by the relayer, or
//   C6  the honest landing by a second, unrelated relayer (--relayer2-secret-file), whose
//       address is what the recipient signs;
//   R3  after the landing: the same message again, with a freshly signed entry;
//   R4  after C6: C6's exact signed auth entries, sent again by C6's relayer.
//
// Every refusal is a failed transaction submitted on purpose. Failed transactions cannot be
// simulated, so they reuse the footprint and resources of the honest enforcing simulation
// (R4: those of C6's own transaction), with margins, and are sent as they are. A failed
// transaction changes no state: it consumes neither the CCTP nonce nor the recipient's auth
// nonce, so every refusal can use the one message before it lands. Each verdict is decoded
// from the diagnostic events and checked against the reason the step is meant to show
// (`asIntended`); a refusal that failed for another reason (resources, footprint) is reported.
//
// Before anything, the recipient must be absent on Horizon (HTTP 404 only, see
// scripts/horizon-absent.mjs); the check and its time are part of the output.
// With --state FILE the evidence is written after every step and a rerun resumes: steps already
// recorded are skipped (--redo r5,r7 forgets them first), and a transaction whose verdict is
// unknown is looked up by hash before anything new is built. A transaction is never sent twice
// except as the identical signed envelope, which the network applies at most once.
//
//   node scripts/evidence.mjs --contract C... --forwarder C... --message @file --attestation @file \
//        --fee N --xlm N --relayer-secret-file PATH --recipient-secret-file PATH \
//        [--relayer2-secret-file PATH] [--only b0,r1,ok] [--state FILE] [--redo r5]
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  Account,
  Contract,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  inspectAuthEntry,
  nativeToScVal,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import { hex, parseMessage } from '../packages/sdk/src/message.mjs';
import {
  CIRCLE_ERRORS,
  LAND_ERRORS,
  SAC_ERRORS,
  buildLandOperation,
  describeResources,
  entryAddress,
  landAuthArgs,
  prepareLanding,
  signRecipientEntries,
  submitLanding,
} from '../packages/sdk/src/land.mjs';
import { strictHorizonAbsent } from './horizon-absent.mjs';

const { values: a } = parseArgs({
  options: {
    contract: { type: 'string' },
    forwarder: { type: 'string' },
    message: { type: 'string' },
    attestation: { type: 'string' },
    fee: { type: 'string' },
    xlm: { type: 'string' },
    'relayer-secret-file': { type: 'string' },
    'recipient-secret-file': { type: 'string' },
    'relayer2-secret-file': { type: 'string' },
    only: { type: 'string', default: 'b0,r1,ok' },
    state: { type: 'string' },
    redo: { type: 'string', default: '' },
    rpc: { type: 'string', default: 'https://soroban-testnet.stellar.org' },
  },
});
const ORDER = ['b0', 'r1', 'r2', 'r5', 'r6', 'r7', 'r8', 'ok', 'c6', 'r3', 'r4'];
const arg = (v) => (v.startsWith('@') ? readFileSync(v.slice(1), 'utf8') : v).trim().replace(/^0x/, '');
const messageHex = arg(a.message);
const attestationHex = arg(a.attestation);
const fee = BigInt(a.fee);
const xlm = BigInt(a.xlm);
const readKey = (p) => Keypair.fromSecret(readFileSync(p, 'utf8').trim());
const relayerKp = readKey(a['relayer-secret-file']);
const recipientKp = readKey(a['recipient-secret-file']);
const relayer2Kp = a['relayer2-secret-file'] ? readKey(a['relayer2-secret-file']) : null;
const parsed = parseMessage(messageHex);
if (parsed.recipient !== recipientKp.publicKey()) throw new Error('recipient key does not match the message');
const steps = new Set(a.only.split(',').filter(Boolean));
for (const s of steps) if (!ORDER.includes(s)) throw new Error(`unknown step ${s}`);
if (steps.has('ok') && steps.has('c6')) throw new Error('one landing per message: ok or c6, not both');
if ((steps.has('c6') || steps.has('r4')) && !relayer2Kp) throw new Error('c6 and r4 need --relayer2-secret-file');
if (relayer2Kp && relayer2Kp.publicKey() === relayerKp.publicKey()) throw new Error('relayer2 must be a different account');

const server = new rpc.Server(a.rpc);
const networkPassphrase = Networks.TESTNET;
const contractId = a.contract;
const relayer = relayerKp.publicKey();
const recipient = parsed.recipient;
const nonce = parsed.nonce;
const explorer = (h) => `https://stellar.expert/explorer/testnet/tx/${h}`;
const log = (...m) => console.error(new Date().toISOString().slice(11, 19), ...m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? String(x) : x), 2) + '\n';

// The token contracts of this deployment, to name Stellar Asset Contract errors.
const deployments = JSON.parse(readFileSync(new URL('../deployments/testnet.json', import.meta.url), 'utf8'));
const instance = [deployments.landing, deployments.mock_rehearsal].find((d) => d?.contract === contractId) ?? {};
const SACS = new Set([instance.xlm_sac, instance.usdc_sac, instance.test_token_sac].filter(Boolean));
const USDC_SAC = instance.usdc_sac ?? instance.test_token_sac;
// The recipient's wallet pins the token it signs for (signRecipientEntries requires expect.usdc).
if (!USDC_SAC) throw new Error(`--contract ${contractId} is not an instance in deployments/testnet.json: its token is unknown`);

// Circle's contract errors (packages/sdk/src/circle.mjs, checked against Circle's source).

// ------------------------------------------------------------------ state

const statePath = a.state;
const st = statePath && existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
if (st.recipient && st.recipient !== recipient) throw new Error(`state ${statePath} is for another recipient`);
Object.assign(st, { recipient, nonce, arrival7: String(parsed.arrival7), landingContract: contractId, forwarder: a.forwarder });
st.steps ??= {};
st.pending ??= {};
for (const r of a.redo.split(',').filter(Boolean)) {
  if (['ok', 'c6'].includes(r)) throw new Error('a landing cannot be redone');
  delete st.steps[r];
}
const save = () => statePath && writeFileSync(statePath, json(st));
const publicView = () => Object.fromEntries(Object.entries(st).filter(([k]) => !k.startsWith('_') && k !== 'pending'));

/** Read-only network calls (never sends) retried through this machine's flaky TLS. */
async function retry(label, f, n = 10) {
  let err;
  for (let i = 0; i < n; i++) {
    try {
      return await f();
    } catch (e) {
      err = e;
      log(`${label}: ${e.cause?.code ?? e.message} (retry ${i + 1}/${n})`);
      await sleep(2500);
    }
  }
  throw err;
}
const seqOf = (g) => retry(`load ${g.slice(0, 6)}`, async () => (await server.getAccount(g)).sequenceNumber());
const latestLedger = () => retry('latest ledger', async () => (await server.getLatestLedger()).sequence);
const txb = (source, s) => new TransactionBuilder(new Account(source, s), { fee: '10000', networkPassphrase }).setTimeout(180);

/** true / false from Horizon (200 / 404 only), null when it could not be told. */
async function horizonExists(g) {
  for (let i = 0; i < 6; i++) {
    try {
      const r = await fetch(`https://horizon-testnet.stellar.org/accounts/${g}`);
      if (r.status === 404) return false;
      if (r.status === 200) return true;
    } catch {}
    await sleep(2500);
  }
  return null;
}

// ------------------------------------------------------------------ verdicts

function errorName(contract, error) {
  if (!error) return null;
  if (typeof error.contract === 'number') {
    const n = error.contract;
    // Codes below 100 are the host's built-in contract errors, shared by the Stellar Asset
    // Contract and account authentication (#5 AuthenticationError); the landing's own start at 101.
    if (n < 100) return SAC_ERRORS[n] ?? `Contract#${n}`;
    // A Circle error passed up through the landing frame keeps Circle's code.
    return (contract === contractId ? LAND_ERRORS[n] : null) ?? CIRCLE_ERRORS[n] ?? `Contract#${n}`;
  }
  const [type, code] = Object.entries(error)[0] ?? [];
  return type ? `${type}:${code}` : null;
}

/** Error events of a transaction, in emission order (the first is where it failed). */
function decodeErrors(g) {
  const out = [];
  for (const ev of g.diagnosticEventsXdr ?? []) {
    const j = ev.toJson ? ev.toJson() : ev;
    const v0 = j?.event?.body?.v0;
    if (!v0 || v0.topics?.[0]?.symbol !== 'error') continue;
    const error = v0.topics[1]?.error ?? null;
    const items = Array.isArray(v0.data?.vec) ? v0.data.vec : [v0.data];
    const text = items.find((x) => x && typeof x === 'object' && 'string' in x)?.string ?? null;
    const contract = j.event.contract_id ?? null;
    out.push({ contract, error, name: errorName(contract, error), text });
  }
  return out;
}

function opResult(g) {
  const r = JSON.stringify(g.resultXdr?.toJson?.() ?? null);
  return r.match(/"invoke_host_function":\{?"(\w+)"/)?.[1] ?? r.slice(0, 120);
}

/** How far the call got: contract calls, returns, token events and errors, in order. */
function trace(g) {
  const short = (c) => (c ? `${c.slice(0, 6)}…` : '-');
  const out = [];
  for (const ev of g.diagnosticEventsXdr ?? []) {
    const j = ev.toJson ? ev.toJson() : ev;
    const t = j?.event?.body?.v0?.topics ?? [];
    const sym = t[0]?.symbol;
    if (sym === 'fn_call') {
      let callee = '?';
      try {
        callee = StrKey.encodeContract(Buffer.from(t[1].bytes, 'hex'));
      } catch {}
      out.push(`call ${short(callee)}.${t[2]?.symbol}`);
    } else if (sym === 'fn_return') out.push(`return ${short(j.event.contract_id)}.${t[1]?.symbol}`);
    else if (j.event.type === 'contract' && sym) out.push(`event ${short(j.event.contract_id)} ${sym}`);
    else if (sym === 'error') out.push(`error ${short(j.event.contract_id)} ${JSON.stringify(t[1]?.error)}`);
  }
  return out.slice(0, 60);
}

/** What each refusal must show; checked against the first error event. */
const INTENDED = {
  b0: { what: "Circle's USDC SAC: trustline missing (#13), reached through the forwarder",
    ok: (r) => r.contract === USDC_SAC && r.error?.contract === 13 },
  r1: { what: 'recipient auth does not match the submitted fee (Auth InvalidAction in require_auth_for_args)',
    ok: (r) => r.contract === contractId && r.error?.auth === 'invalid_action' && /Unauthorized function call/.test(r.text ?? '') },
  r2: { what: 'recipient signature expired (Auth InvalidInput "signature has expired")',
    ok: (r) => r.error?.auth === 'invalid_input' && /expired/.test(r.text ?? '') },
  r5: { what: "Circle's MessageTransmitter refuses the attestation (AttestationError 6000-6013)",
    ok: (r) => typeof r.error?.contract === 'number' && r.error.contract >= 6000 && r.error.contract <= 6013 },
  r6: { what: 'landing contract FeeExceedsArrival (#107), after Circle minted',
    ok: (r) => r.contract === contractId && r.error?.contract === 107 },
  r7: { what: "the signing key is not a signer of the recipient's account (host AuthenticationError #5, then Auth InvalidAction)",
    ok: (r) => r.error?.contract === 5 && /signer does not belong to account/.test(r.text ?? '') },
  r8: { what: 'landing contract BindMismatch (#105)',
    ok: (r) => r.contract === contractId && r.error?.contract === 105 },
  r3: { what: "Circle's MessageTransmitter NonceAlreadyUsed (#6908)",
    ok: (r) => r.error?.contract === 6908 },
  r4: { what: 'recipient auth nonce already used (Auth ExistingValue "nonce already exists")',
    ok: (r) => r.error?.auth === 'existing_value' && /nonce already exists/.test(r.text ?? '') },
};

function verdict(label, hash, g, meta = {}) {
  const errors = g.status === 'FAILED' ? decodeErrors(g) : [];
  const reason = errors[0] ?? null;
  const op = opResult(g);
  const intended = INTENDED[label];
  const resourceFailure = op !== 'trapped' || errors.some((e) => e.error?.budget !== undefined || e.error?.storage !== undefined);
  const out = {
    hash,
    ledger: g.ledger,
    status: g.status,
    explorer: explorer(hash),
    ...meta,
    opResult: op,
    reason,
    errorChain: errors.slice(0, 6),
    trace: trace(g),
  };
  if (intended) {
    out.intended = intended.what;
    out.asIntended = g.status === 'FAILED' && !resourceFailure && !!reason && intended.ok(reason);
  }
  return out;
}

/**
 * Sends a signed envelope and waits for the ledger's verdict. Before every (re)send it looks the
 * hash up; it only ever re-sends the identical envelope, which the network applies at most once.
 */
async function deliver(label, tx, hash, meta) {
  const deadline = (Number(tx.timeBounds.maxTime) + 30) * 1000;
  let attempts = 0;
  for (let i = 0; ; i++) {
    let g = null;
    try {
      g = await server.getTransaction(hash);
    } catch (e) {
      log(`${label}: lookup failed (${e.cause?.code ?? e.message})`);
    }
    if (g && g.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) return finish(label, hash, g, meta);
    if (Date.now() > deadline) {
      delete st.pending[label];
      save();
      throw new Error(`${label}: ${hash} is not on the ledger and its time bound has passed (it can no longer apply)`);
    }
    if (attempts === 0 || i % 6 === 0) {
      attempts++;
      try {
        const s = await server.sendTransaction(tx);
        if (s.status === 'ERROR') {
          const code = JSON.stringify(s.errorResult?.toJson?.() ?? s.errorResult ?? null);
          if (attempts === 1) {
            delete st.pending[label];
            save();
            throw new Error(`${label}: rejected before reaching the ledger: ${code}`);
          }
          log(`${label}: re-send returned ERROR ${code}; an earlier copy may have applied, looking it up`);
        }
      } catch (e) {
        if (/rejected before/.test(e.message)) throw e;
        log(`${label}: send failed (${e.cause?.code ?? e.message}); will look the hash up before sending the same envelope`);
      }
    }
    await sleep(2500);
  }
}

function finish(label, hash, g, meta) {
  const v = verdict(label, hash, g, meta);
  st.steps[label] = v;
  delete st.pending[label];
  save();
  log(`${label.toUpperCase()} ${v.status} ${hash} ledger ${v.ledger}${v.reason ? ` ${v.reason.name} "${v.reason.text}"` : ''}${v.asIntended === false ? '  <-- NOT AS INTENDED' : ''}`);
  return v;
}

/** A transaction whose verdict was unknown when a previous run stopped: settle it first. */
async function settlePending() {
  for (const [label, p] of Object.entries(st.pending)) {
    log(`${label}: looking up ${p.hash} from the previous run`);
    for (;;) {
      let g = null;
      try {
        g = await server.getTransaction(p.hash);
      } catch {}
      if (g && g.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
        finish(label, p.hash, g, p.meta);
        break;
      }
      if (g && Date.now() > (p.maxTime + 30) * 1000) {
        log(`${label}: ${p.hash} never applied and can no longer apply; the step will be built again`);
        delete st.pending[label];
        save();
        break;
      }
      await sleep(3000);
    }
  }
}

/** Send `op` without simulating, with a stored footprint (+ margins), from `kp`. */
async function sendAsIs(label, kp, op, foot, meta = {}) {
  const base = xdr.SorobanTransactionData.fromXdr(foot.sorobanData, 'base64');
  const r = base.resources;
  // Margins: instructions x1.5; disk reads +2 KiB because after a landing the recipient's
  // account and trustline exist and count as disk reads (they did not exist when the honest
  // simulation ran); writes +1 KiB. A refusal must fail for its reason, never for resources.
  const data = new SorobanDataBuilder(base)
    .setResources(Math.ceil(r.instructions * 1.5), r.diskReadBytes + 2048, r.writeBytes + 1024)
    .setResourceFee(BigInt(foot.resourceFee) * 2n + 100000n)
    .build();
  const tx = txb(kp.publicKey(), await seqOf(kp.publicKey())).addOperation(op).setSorobanData(data).build();
  tx.sign(kp);
  const hash = hex(tx.hash());
  st.pending[label] = { hash, maxTime: Number(tx.timeBounds.maxTime), meta };
  save();
  return deliver(label, tx, hash, meta);
}

// ------------------------------------------------------------------ the honest simulation

const expectFor = (o = {}) => ({ contractId, relayer, bindHex: nonce, fee, xlm, usdc: USDC_SAC, ...o });

/** Record + sign + enforce, as a relayer would before landing; stored so a rerun (and R3,
 *  after the landing, when this can no longer be simulated) reuses the same footprint. */
async function honest() {
  if (st._honest) return st._honest;
  const call = { contractId, relayer, bindHex: nonce, fee, xlm, messageHex, attestationHex };
  const s = await seqOf(relayer);
  const sim1 = await retry('honest record simulation', () =>
    server.simulateTransaction(txb(relayer, s).addOperation(buildLandOperation(call)).build(), undefined, 'record'));
  if (rpc.Api.isSimulationError(sim1)) throw new Error(`honest record simulation failed: ${sim1.error}`);
  const signed = await signRecipientEntries(sim1.result.auth, recipientKp, sim1.latestLedger + 60, networkPassphrase, expectFor());
  const sim2 = await retry('honest enforce simulation', () =>
    server.simulateTransaction(txb(relayer, s).addOperation(buildLandOperation({ ...call, auth: signed })).build(), undefined, 'enforce'));
  if (rpc.Api.isSimulationError(sim2)) throw new Error(`honest enforce simulation failed: ${sim2.error}`);
  const recipientEntry = sim1.result.auth.find((e) => entryAddress(e) === recipient);
  st._honest = {
    simulatedAtLedger: sim2.latestLedger,
    recipientAuthNonce: String(inspectAuthEntry(recipientEntry).nonce ?? ''),
    recordEntries: sim1.result.auth.map((e) => e.toXdr('base64')),
    sorobanData: sim2.transactionData.build().toXdr('base64'),
    resourceFee: String(sim2.minResourceFee),
    resources: describeResources(sim2),
  };
  save();
  return st._honest;
}

/**
 * The honest unsigned entries, rewritten for a variant of the call: the relayer's entry (source
 * account, root args = all six) and the recipient's (root args [relayer, bind, fee, xlm], and the
 * fee in usdc.transfer below it). The recipient's auth nonce stays the honest one, which is in the
 * stored footprint and is never consumed (every refusal fails).
 */
function variantEntries({ bindHex = nonce, fee: f = fee, attestation = attestationHex } = {}) {
  return st._honest.recordEntries.map((b64) => {
    const e = xdr.SorobanAuthorizationEntry.fromXdr(b64, 'base64');
    const args = e.rootInvocation.function.contractFn.args;
    landAuthArgs({ relayer, bindHex, fee: f, xlm }).forEach((v, i) => (args[i] = v));
    if (args.length === 6) args[5] = nativeToScVal(Buffer.from(attestation, 'hex'), { type: 'bytes' });
    if (entryAddress(e) === recipient) {
      for (const sub of e.rootInvocation.subInvocations) {
        const c = sub.function.contractFn;
        if (c.functionName.toString() === 'transfer') c.args[2] = nativeToScVal(f, { type: 'i128' });
      }
    }
    return e;
  });
}
const landOp = (o, auth) =>
  buildLandOperation({ contractId, relayer, bindHex: o.bindHex ?? nonce, fee: o.fee ?? fee, xlm, messageHex, attestationHex: o.attestation ?? attestationHex, auth });
const signHonestly = async (entries, o = {}, validUntil) =>
  signRecipientEntries(entries, recipientKp, validUntil ?? (await latestLedger()) + 60, networkPassphrase, expectFor(o));
const recipientExp = (entries) => inspectAuthEntry(entries.find((e) => entryAddress(e) === recipient)).signatureExpirationLedger;

// ------------------------------------------------------------------ steps

await settlePending();

if (!st.horizon404) {
  if (Object.keys(st.steps).length) throw new Error('state has steps but no Horizon pre-check');
  st.horizon404 = await strictHorizonAbsent(recipient, { log });
  save();
  log(`Horizon 404 for ${recipient} at ${st.horizon404.checkedAt} (Horizon ledger ${st.horizon404.horizonLedger})`);
}

const landed = () => ['ok', 'c6'].map((k) => st.steps[k]).find((s) => s?.status === 'SUCCESS');
const todo = (k) => steps.has(k) && !st.steps[k];
for (const k of ['b0', 'r1', 'r2', 'r5', 'r6', 'r7', 'r8']) {
  if (todo(k) && landed()) throw new Error(`${k} must run before the landing; the message has already landed`);
}

if (ORDER.slice(0, 7).some(todo) || todo('r3')) await honest();
const H = st._honest;

if (todo('b0')) {
  const op = new Contract(a.forwarder).call(
    'mint_and_forward',
    nativeToScVal(Buffer.from(messageHex, 'hex'), { type: 'bytes' }),
    nativeToScVal(Buffer.from(attestationHex, 'hex'), { type: 'bytes' }),
  );
  await sendAsIs('b0', relayerKp, op, H);
  st.steps.b0.recipientExistsAfter = await horizonExists(recipient);
  save();
}

if (todo('r1')) {
  // The relayer keeps the recipient's honest signature (fee F) but submits 2F.
  const cheat = fee * 2n;
  const signed = await signHonestly(variantEntries());
  const auth = variantEntries({ fee: cheat }).map((e) => (entryAddress(e) === recipient ? signed.find((x) => entryAddress(x) === recipient) : e));
  await sendAsIs('r1', relayerKp, landOp({ fee: cheat }, auth), H, { submittedFee: String(cheat), signedFee: String(fee) });
  st.steps.r1.recipientExistsAfter = await horizonExists(recipient);
  save();
}

if (todo('r2')) {
  // Honest arguments, but the signature's expiration ledger is already behind the ledger.
  const now = await latestLedger();
  const auth = await signHonestly(variantEntries(), {}, now - 1);
  await sendAsIs('r2', relayerKp, landOp({}, auth), H, { signatureExpirationLedger: recipientExp(auth), latestLedgerAtSigning: now });
  st.steps.r2.recipientExistsAfter = await horizonExists(recipient);
  save();
}

if (todo('r5')) {
  // One byte of the attestation flipped: the low bit of the last byte of the first signature's s
  // (byte 63), so the signature stays well-formed (low s, same r) and recovers some other key.
  // (The mock's 32-byte attestation gets its last byte flipped.)
  const att = Buffer.from(attestationHex, 'hex');
  const flip = Math.min(63, att.length - 1);
  att[flip] ^= 0x01;
  const tampered = att.toString('hex');
  const auth = await signHonestly(variantEntries({ attestation: tampered }));
  await sendAsIs('r5', relayerKp, landOp({ attestation: tampered }, auth), H, {
    flippedByte: flip,
    attestationSubmitted: tampered,
  });
  st.steps.r5.recipientExistsAfter = await horizonExists(recipient);
  save();
}

if (todo('r6')) {
  // The recipient signs, and the relayer submits, a fee one unit above what arrives.
  const over = parsed.arrival7 + 1n;
  const auth = await signHonestly(variantEntries({ fee: over }), { fee: over });
  await sendAsIs('r6', relayerKp, landOp({ fee: over }, auth), H, { signedFee: String(over), submittedFee: String(over), arrival7: String(parsed.arrival7) });
  st.steps.r6.recipientExistsAfter = await horizonExists(recipient);
  save();
}

if (todo('r7')) {
  // The recipient's entry (honest arguments and nonce), signed by an unrelated key.
  const other = Keypair.random();
  const exp = (await latestLedger()) + 60;
  const auth = await Promise.all(variantEntries().map((e) => (entryAddress(e) === recipient ? authorizeEntry(e, other, exp, networkPassphrase) : e)));
  await sendAsIs('r7', relayerKp, landOp({}, auth), H, { wrongSigner: other.publicKey() });
  st.steps.r7.recipientExistsAfter = await horizonExists(recipient);
  save();
}

if (todo('r8')) {
  // bind = the message nonce with its last byte changed; the recipient signs that bind.
  const b = Buffer.from(nonce, 'hex');
  b[31] ^= 0x01;
  const bindHex = b.toString('hex');
  const auth = await signHonestly(variantEntries({ bindHex }), { bindHex });
  await sendAsIs('r8', relayerKp, landOp({ bindHex }, auth), H, { bindSubmitted: bindHex, messageNonce: nonce });
  st.steps.r8.recipientExistsAfter = await horizonExists(recipient);
  save();
}

/** The honest landing through the SDK (prepareLanding, the recipient signs, submitLanding). */
async function honestLanding(label, kp, validForLedgers) {
  const who = kp.publicKey();
  const prep = await retry(`${label} record simulation`, () =>
    prepareLanding({ server, networkPassphrase, contractId, relayer: who, messageHex, attestationHex, fee, xlm, usdc: USDC_SAC, validForLedgers }));
  // The recipient's wallet checks the entry names this relayer, this bind, fee and advance.
  const signed = await signRecipientEntries(prep.entries, recipientKp, prep.validUntilLedger, networkPassphrase, expectFor({ relayer: who }));
  let r;
  try {
    r = await submitLanding({ server, relayerKeypair: kp, session: prep.session, signedEntries: signed, networkRetries: 6, pollAttempts: 60, log });
  } catch (e) {
    if (e.hash && e.stage !== 'failed') {
      st.pending[label] = { hash: e.hash, maxTime: Math.floor(Date.now() / 1000) + 200, meta: { relayer: who } };
      save();
    }
    throw e;
  }
  const g = await retry(`${label} lookup`, () => server.getTransaction(r.hash));
  st.steps[label] = {
    ...verdict(label, r.hash, g, { relayer: who }),
    landed: r.landed,
    signatureExpirationLedger: prep.validUntilLedger,
    recipientAuthNonce: String(inspectAuthEntry(signed.find((e) => entryAddress(e) === recipient)).nonce),
    asIntended: r.landed?.minted === parsed.arrival7 && r.landed?.fee === fee && r.landed?.xlm === xlm,
  };
  save();
  log(`${label.toUpperCase()} SUCCESS ${r.hash} ledger ${r.ledger} relayer ${who}`);
}

if (todo('ok')) await honestLanding('ok', relayerKp, 60);
// C6's entry is signed for 240 ledgers (about 20 minutes), so that R4, sent right after it,
// shows the auth nonce check and not the expiration check.
if (todo('c6')) await honestLanding('c6', relayer2Kp, 240);

if (todo('r3')) {
  if (!landed()) throw new Error('r3 needs the landing first');
  // Relayer 1, the stored pre-landing footprint, the honest arguments, a fresh signature on an
  // auth nonce that was never consumed: everything a landing needs, except that the message is spent.
  const auth = await signHonestly(variantEntries());
  await sendAsIs('r3', relayerKp, landOp({}, auth), H, { signatureExpirationLedger: recipientExp(auth), landedBy: landed().hash });
}

if (todo('r4')) {
  const c6 = st.steps.c6;
  if (c6?.status !== 'SUCCESS') throw new Error('r4 needs c6 first');
  // C6's own transaction: the same host function and the same signed auth entries, a new sequence.
  const g = await retry('c6 envelope', () => server.getTransaction(c6.hash));
  const t = g.envelopeXdr.v1.tx;
  const ihf = t.operations[0].body.invokeHostFunctionOp;
  const op = Operation.invokeHostFunction({ func: ihf.hostFunction, auth: ihf.auth });
  const foot = { sorobanData: t.ext.sorobanData.toXdr('base64'), resourceFee: String(t.ext.sorobanData.resourceFee) };
  const exp = inspectAuthEntry(ihf.auth.find((e) => entryAddress(e) === recipient)).signatureExpirationLedger;
  await sendAsIs('r4', relayer2Kp, op, foot, { replayOf: c6.hash, signatureExpirationLedger: exp });
}

console.log(json(publicView()).trimEnd());
