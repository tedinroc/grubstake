// What `npm run proof` checks of the run in which the recipient signed first. Two kinds of data:
//   fixtures/sign-first-small   REAL: one signature and one Circle deposit of 0.09 USDC on testnet, 24 December 2026. It has no
//                               refusals, so it is not a whole run and is not in docs/evidence.
//   made-up-network.mjs         MADE UP: a whole run with refusals, by the script itself, on networks that do not exist.
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair, Memo, Networks, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { PINNED } from '../../apps/web/deployment.mjs';
import { verifyOffer } from '../../packages/sdk/src/offer.mjs';
import { attestersOf, checkBurn, headerHash } from '../probe/burn-check.mjs';
import { SIGN_FIRST_DIR, compareBurn, earlierAttesters, printSignFirst, signFirstWasmSha256, verifySignFirstRun } from '../probe/receipt-proof.mjs';
import { STEPS, checkAttempt, checkCommit, checkDeposit, loadSignFirst, notOffline, pinnedFor, sumsOf, transfers, verifySignFirst } from '../probe/sign-first-check.mjs';
import { PLAN, makeRun } from '../sign-first-run.mjs';
import { MADE_UP_ATTESTERS, MADE_UP_CONTRACT, madeUpNetwork } from './made-up-network.mjs';

const flip = (text, at) => text.slice(0, at) + (text[at] === '1' ? '2' : '1') + text.slice(at + 1);

// ---------------------------------------------------------------- the real deposit of 0.09 USDC

const small = (() => {
  const dir = new URL('./fixtures/sign-first-small/', import.meta.url);
  const text = (f) => readFileSync(new URL(f, dir), 'utf8').trim();
  const json = (f) => JSON.parse(text(f));
  return {
    offer: json('offer.json'), deposit: { message: text('message.hex'), attestation: text('attestation.hex') },
    commit: json('tx-5f1147aaec064997c1698a71fccaa753b1791f8fcabd9cf8ca191c25b3a1967b.json'),
    ok: json('tx-636e5625aa68f36531eb7b58cb36341d936a48bf598e964689c4f9b8004c33cb.json'),
    burn: json('burn-0x4974e9a63b026656226c886992a51cc01da29bf83bbf8677f64f32d7a621d449.json'),
  };
})();
// The pin may still be missing, and this deposit is on the contract that will be pinned.
const checkedSmall = verifyOffer(small.offer, { pinned: pinnedFor(small.offer.relayer, small.offer), latestLedger: small.commit.ledger });

test('real, 0.09 USDC: the memo is the hash of the signed entry in the delivery, and was on the ledger before the burn', () => {
  const [entry] = xdr.TransactionEnvelope.fromXDR(small.ok.rpc.envelopeXdr, 'base64').v1.tx.operations[0].body.invokeHostFunctionOp.auth.filter((e) => e.credentials.type === 'sorobanCredentialsAddressV2');
  assert.equal(entry.toXDR('base64'), small.offer.entryXdr);
  checkCommit(small.commit, { offer: small.offer, entryHash: checkedSmall.id });
  assert.throws(() => checkCommit(small.commit, { offer: small.offer, entryHash: flip(checkedSmall.id, 5) }), /memo is not the hash of the signed entry/);
  const { burn } = checkDeposit(small.deposit, small.burn, { offer: small.offer, pin: checkedSmall, ledger: small.ok.ledger, attesters: earlierAttesters() });
  assert.equal(burn.time - Number(small.commit.rpc.createdAt), 25);
  assert.equal(burn.amount6, 90_000n);
});

test('real, 0.09 USDC: the delivery, its amounts, and the Wasm it ran', () => {
  const about = { checked: checkedSmall, deposit: small.deposit, arrival7: 899_890n, wasmSha256: signFirstWasmSha256 };
  const { kept, sender } = checkAttempt(small.ok, 'ok', about);
  assert.deepEqual([kept, sender], ['0.0399890', small.offer.relayer]);
  assert.throws(() => checkAttempt(small.ok, 'ok', { ...about, wasmSha256: PINNED.wasmSha256 }), /does not load the published Wasm/);
  assert.throws(() => checkAttempt(small.ok, 'ok', { ...about, checked: { ...checkedSmall, fee7: checkedSmall.fee7 + 1n } }), /Another call/);
  assert.throws(() => checkAttempt(small.ok, 'ok', { ...about, deposit: { ...small.deposit, message: flip(small.deposit.message, 40) } }), /Another call/);
  // it went through, so it is none of the refusals
  for (const step of ['dust', 'other', 'used']) assert.throws(() => checkAttempt(small.ok, step, about));
});

test('real, 0.09 USDC: a changed burn, block, message or signature is noticed', () => {
  const about = { message: small.deposit.message, recipient: small.offer.recipient, forwarderHex: PINNED.instances.circle.forwarderHex };
  checkBurn(small.burn, about);
  const changed = (change, why) => {
    const copy = structuredClone(small.burn);
    change(copy);
    assert.throws(() => checkBurn(copy, about), why);
  };
  for (const f of ['nonce', 'gas', 'maxFeePerGas', 'maxPriorityFeePerGas', 'r', 's']) changed((b) => { b.transaction[f] = flip(b.transaction[f], 3); }, /does not hash to its transaction hash/);
  changed((b) => { b.transaction.input = flip(b.transaction.input, 70); }, /does not hash to its transaction hash/);
  changed((b) => { b.transaction.from = flip(b.transaction.from, 9); }, /another sender/);
  // an earlier or later time, alone or with a block hash made for it
  changed((b) => { b.block.timestamp = '0x6b2d2d00'; }, /does not hash to its block hash/);
  changed((b) => { b.block.timestamp = '0x6b2d2d00'; b.block.hash = headerHash(b.block); }, /do not belong together/);
  changed((b) => { b.receipt.status = '0x0'; }, /not of a burn that went through/);
  changed((b) => { const l = b.receipt.logs.find((x) => x.data.length > 900); l.data = flip(l.data, 200); }, /not the one this burn sent/);
  // Circle fills four fields in after the burn; anything else in the message is the burn's
  const at = (byte) => ({ ...about, message: flip(small.deposit.message, byte * 2 + 1) });
  assert.doesNotThrow(() => checkBurn(small.burn, at(20))); // the nonce: the attestation covers it, not the burn
  for (const byte of [5, 50, 110, 143, 185, 247, 279, 400]) assert.throws(() => checkBurn(small.burn, at(byte)), undefined, `byte ${byte}`);
  const [one, two] = earlierAttesters();
  assert.deepEqual(attestersOf(small.deposit.message, small.deposit.attestation), [one, two]);
  assert.notDeepEqual(attestersOf(flip(small.deposit.message, 41), small.deposit.attestation), [one, two]);
});

test('real: a refusal after the mint records the arrival the way the check of the small deposit reads it', () => {
  // the archived refusal R6, by the project's other contract: Circle had minted and forwarded, then all of it was undone
  const { rpc } = JSON.parse(readFileSync(new URL('../../docs/evidence/circle-testnet-2/tx-470b3c0b6bf83441ab2db26d4968c186c60e213bcfe0105490f23e8aed5c810d.json', import.meta.url), 'utf8'));
  const events = rpc.diagnosticEventsXdr.map((e) => xdr.DiagnosticEvent.fromXDR(e, 'base64').toJson().event);
  const { token, forwarder } = PINNED.instances.circle;
  assert.deepEqual(transfers(events, token), [`${forwarder} GDVULPX6Q54EK2SULU23ANXDEHOCXS5IRSRWG3DYQ35FLQAVRYRUWA3U 10000000`]);
});

test('real, 0.09 USDC: --live tells a lost connection from an answer that differs', async (t) => {
  const { burn, deposit } = small;
  const good = () => ({ receipt: { blockHash: burn.block.hash, status: '0x1' }, block: { hash: burn.block.hash }, iris: [200, { messages: [{ status: 'complete', message: `0x${deposit.message}`, attestation: `0x${deposit.attestation}` }] }] });
  const ask = async (change, lose = 0) => {
    const now = good();
    change(now);
    const m = mock.method(globalThis, 'fetch', async (url, { body } = {}) => {
      if (lose-- > 0) throw new TypeError('fetch failed');
      if (String(url).includes('circle.com')) return new Response(JSON.stringify(now.iris[1]), { status: now.iris[0] });
      return new Response(JSON.stringify({ result: JSON.parse(body).method === 'eth_getTransactionReceipt' ? now.receipt : now.block }));
    });
    t.after(() => m.mock.restore());
    try {
      return await compareBurn(burn, deposit.message);
    } finally {
      m.mock.restore();
    }
  };
  assert.equal(await ask(() => {}, 1), true); // asked again
  assert.equal(await ask((x) => { x.iris = [404, {}]; }), false); // Circle no longer has it: not a difference, and the proof says of how many it was asked
  await assert.rejects(ask((x) => { x.receipt.blockHash = flip(burn.block.hash, 9); }), /in another block/);
  await assert.rejects(ask((x) => { x.block.hash = flip(burn.block.hash, 9); }), /has another block/);
  await assert.rejects(ask((x) => { x.receipt = null; }), /has no answer about the burn/);
  await assert.rejects(ask((x) => { x.iris[1].messages[0].message = `0x${flip(deposit.message, 41)}`; }), /has another message for the burn/);
});

// ---------------------------------------------------------------- a whole run, made up

let root;
let whole;
const PIN = { ...PINNED, signFirst: { circle: MADE_UP_CONTRACT, rehearsal: null } };
const about = { attesters: MADE_UP_ATTESTERS, wasmSha256: signFirstWasmSha256, pinned: PIN };
const key = (role) => Keypair.fromSecret(readFileSync(join(root, 'run', `${role}.secret`), 'utf8').trim());

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'sign-first-proof-'));
  whole = join(root, 'docs');
  const net = madeUpNetwork(join(root, 'net'), { wasmSha256: signFirstWasmSha256 });
  const run = makeRun({ ...net.options, dir: join(root, 'run'), docs: whole, pinned: PIN });
  for (const s of PLAN) await run.step(s);
});
after(() => rmSync(root, { recursive: true, force: true }));

/** Changes a copy of the loaded run, as somebody could who also wrote SHA256SUMS anew. */
function forged(change, why) {
  const copy = loadSignFirst(whole);
  change(copy);
  assert.throws(() => verifySignFirst(copy, about), why);
}
/** `t` with its envelope rebuilt by `change(builder options)` and signed by `kp`, and every hash of it to match. */
function resigned(run, step, kp, change) {
  const t = run.records[step];
  const env = xdr.TransactionEnvelope.fromXDR(t.rpc.envelopeXdr, 'base64').toJson();
  change(env.tx.tx);
  env.tx.signatures = [];
  const tx = TransactionBuilder.fromXDR(xdr.TransactionEnvelope.fromJson(env).toXDR('base64'), Networks.TESTNET);
  tx.sign(kp);
  t.rpc.envelopeXdr = t.horizon.transaction.envelope_xdr = tx.toEnvelope().toXDR('base64');
  t.hash = t.rpc.txHash = t.horizon.transaction.hash = run.evidence.steps[step].hash = Buffer.from(tx.hash()).toString('hex');
}
/** The recorded meta of a step changed, with the diagnostic events beside it. */
function meta(run, step, change) {
  const { rpc } = run.records[step];
  const m = xdr.TransactionMeta.fromXDR(rpc.resultMetaXdr, 'base64').toJson();
  change(m.v4);
  rpc.resultMetaXdr = xdr.TransactionMeta.fromJson(m).toXDR('base64');
  if (rpc.diagnosticEventsXdr) rpc.diagnosticEventsXdr = m.v4.diagnostic_events.map((e) => xdr.DiagnosticEvent.fromJson(e).toXDR('base64'));
}

test('made up: a whole run is checked from its folder, with and without a pinned contract', () => {
  for (const pinned of [PIN, { ...PINNED, signFirst: null }]) {
    const r = verifySignFirst(loadSignFirst(whole), { ...about, pinned });
    assert.deepEqual(r.attempts.map((a) => [a.step, a.status, a.reason?.text ?? null]), [
      ['commit', 'SUCCESS', null],
      ['dust', 'FAILED', 'ArrivalBelowMinimum (Grubstake, sign first, #112)'],
      ['other', 'FAILED', 'Unauthorized function call for address (Stellar, Auth InvalidAction)'],
      ['ok', 'SUCCESS', null],
      ['used', 'FAILED', 'AlreadySetUp (Grubstake, sign first, #114)'],
      ['direct', 'SUCCESS', null],
    ]);
    assert.ok(r.deposits.every((d) => d.burn.afterCommit > 90));
    assert.equal(r.held, (Number(r.attempts[3].kept) + Number(r.attempts[5].kept)).toFixed(7));
  }
  assert.throws(() => verifySignFirst(loadSignFirst(whole), { ...about, pinned: { ...PINNED, signFirst: { circle: PINNED.instances.circle.contract, rehearsal: null } } }), /not the pinned sign-first contract/);
});

test('made up: one changed byte in any archived file is found, and so is a missing or an added file', () => {
  const copy = join(root, 'copy');
  cpSync(whole, copy, { recursive: true });
  const files = readdirSync(copy).filter((f) => f !== 'README.md');
  assert.equal(files.length, 6 + 3 + 6 + 2);
  for (const f of files) {
    const good = readFileSync(join(copy, f));
    for (const share of [0, 0.31, 0.77, 1]) {
      const bad = Buffer.from(good);
      bad[Math.floor((bad.length - 1) * share)] ^= 1;
      writeFileSync(join(copy, f), bad);
      assert.throws(() => loadSignFirst(copy), /is not the file listed in SHA256SUMS/, `${f} at ${share}`);
    }
    writeFileSync(join(copy, f), good);
  }
  writeFileSync(join(copy, 'more.json'), '{}');
  assert.throws(() => loadSignFirst(copy), /more\.json is not the file|is not the file/);
  // also when it is listed: nobody should take a file for checked that no check looks at
  writeFileSync(join(copy, 'SHA256SUMS'), sumsOf(copy));
  assert.throws(() => loadSignFirst(copy), /^Error: more\.json does not belong to the run/);
  rmSync(join(copy, 'more.json'));
  writeFileSync(join(copy, 'SHA256SUMS'), sumsOf(copy));
  loadSignFirst(copy);
  rmSync(join(copy, 'message-dust.hex'));
  assert.throws(() => loadSignFirst(copy), /is not the file listed/);
});

test('made up: with new sums, a changed byte of an envelope or a result is still found', () => {
  let tried = 0;
  for (const step of Object.keys(STEPS)) {
    for (const [field, theirs] of [['envelopeXdr', 'envelope_xdr'], ['resultXdr', 'result_xdr']]) {
      const { length } = Buffer.from(loadSignFirst(whole).records[step].rpc[field], 'base64');
      const every = Math.max(1, Math.floor(length / 12));
      for (let at = 0; at < length; at += every) {
        forged((run) => {
          const t = run.records[step];
          const b = Buffer.from(t.rpc[field], 'base64');
          b[at] ^= 1;
          t.rpc[field] = t.horizon.transaction[theirs] = b.toString('base64');
        });
        tried++;
      }
    }
  }
  assert.ok(tried > 120, String(tried));
  // the one byte of the results that was not looked at once: which operation the memo's transaction made
  forged((run) => {
    const t = run.records.commit;
    const r = xdr.TransactionResult.fromXDR(t.rpc.resultXdr, 'base64').toJson();
    r.result.tx_success[0].op_inner = { allow_trust: 'success' };
    t.rpc.resultXdr = t.horizon.transaction.result_xdr = xdr.TransactionResult.fromJson(r).toXDR('base64');
  }, /commit: The result is of another operation/);
});

test('made up: the commitment has to be this entry, by this relayer, and out of time before the first burn', () => {
  const a = key('relayer-a');
  forged((run) => resigned(run, 'commit', a, (tx) => { tx.memo = { hash: flip(run.evidence.offer_id, 9) }; }), /commit: The memo is not the hash of the signed entry/);
  forged((run) => resigned(run, 'commit', a, (tx) => { tx.memo = 'none'; }), /commit: The memo is not a hash/);
  forged((run) => resigned(run, 'commit', key('relayer-b'), (tx) => { tx.source_account = key('relayer-b').publicKey(); run.records.commit.horizon.transaction.source_account = tx.source_account; }), /commit: Sent by another account/);
  // on the ledger only after the burn, or possibly so
  const move = (run, sec) => { const t = run.records.commit; t.rpc.createdAt = String(sec); t.horizon.transaction.created_at = new Date(sec * 1000).toISOString(); };
  forged((run) => move(run, Number(run.burns.dust.block.timestamp)), /burn dust: not after the commitment on the ledger/);
  forged((run) => resigned(run, 'commit', a, (tx) => { tx.cond.time.max_time = String(Number(run.burns.dust.block.timestamp) + 1); }), /burn dust: the commitment could still have been applied after it/);
  forged((run) => { run.evidence.signed.at_ledger = run.records.commit.ledger + 1; }, /commit: before the signature/);
});

test("made up: the recipient's signature and the signed arguments", () => {
  const a = key('relayer-a');
  const signature = (entry) => entry.credentials.address_v2.signature.vec[0].map.find((x) => x.key.symbol === 'signature').val;
  /** The same change in the offer and in the entry of the delivery, which the relayer signs again. */
  const both = (run, change) => {
    const e = xdr.SorobanAuthorizationEntry.fromXDR(run.evidence.offer.entryXdr, 'base64').toJson();
    change(e);
    run.evidence.offer.entryXdr = xdr.SorobanAuthorizationEntry.fromJson(e).toXDR('base64');
    resigned(run, 'ok', a, (tx) => { const { auth } = tx.operations[0].body.invoke_host_function; auth[auth.findIndex((x) => x.credentials.address_v2)] = e; });
  };
  forged((run) => both(run, (e) => { signature(e).bytes = flip(signature(e).bytes, 20); }), /^Error: offer: .*signature/i);
  forged((run) => both(run, (e) => { e.root_invocation.function.contract_fn.args[1].i128 = '1'; }), /^Error: offer: /);
  // another entry in the offer than in the delivery, or other terms beside the same entry
  forged((run) => { run.evidence.offer.fee7 = String(BigInt(run.evidence.offer.fee7) - 1n); }, /^Error: offer: /);
  forged((run) => { run.evidence.offer.minArrival7 = '1'; }, /^Error: offer: /);
  // the delivery called with other arguments than the signed ones
  for (const [arg, value] of [[1, { i128: '1' }], [2, { i128: '15999999' }], [3, { i128: '1' }]])
    forged((run) => resigned(run, 'ok', a, (tx) => { tx.operations[0].body.invoke_host_function.host_function.invoke_contract.args[arg] = value; }), /ok \w+: Another call than the signed terms/);
});

test('made up: the message delivered is the one attested, and what its burn asked for', () => {
  const a = key('relayer-a');
  forged((run) => { run.messages.first.message = flip(run.messages.first.message, 60); }, /deposit first: Attested by other keys/);
  forged((run) => { run.messages.first.attestation = flip(run.messages.first.attestation, 60); }, /deposit first: /);
  forged((run) => { [run.messages.first, run.messages.second] = [run.messages.second, run.messages.first]; }, /other \w+: Another call/);
  forged((run) => { [run.messages.dust, run.messages.first] = [run.messages.first, run.messages.dust]; }, /deposit dust: The burn and the attested message differ/);
  forged((run) => { [run.burns.first, run.burns.second] = [run.burns.second, run.burns.first]; }, /burn first: out of order/);
  forged((run) => resigned(run, 'ok', a, (tx) => { tx.operations[0].body.invoke_host_function.host_function.invoke_contract.args[4].bytes = run.messages.second.message; }), /ok \w+: Another call/);
  forged((run) => { run.burns = null; }, /Burns belong to a Circle deposit/);
  assert.throws(() => verifySignFirst(loadSignFirst(whole), { ...about, attesters: earlierAttesters() }), /Attested by other keys than the earlier deposits/);
});

test('made up: a refusal counts only for its own reason, by the sign-first contract, as far as it got', () => {
  const error = (m) => m.diagnostic_events.find((e) => e.event.body.v0.topics[0].symbol === 'error').event;
  const code = (n) => (m) => { error(m).body.v0.topics[1].error = { contract: n }; };
  forged((run) => meta(run, 'dust', code(109)), /dust \w+: Refused for another reason: NothingArrived/);
  forged((run) => meta(run, 'dust', code(114)), /dust \w+: Refused for another reason: AlreadySetUp/);
  forged((run) => meta(run, 'used', code(112)), /used \w+: Refused for another reason/);
  forged((run) => meta(run, 'other', (m) => { error(m).body.v0.data.string = 'signature has expired'; }), /other \w+: Refused for another reason: signature has expired/);
  forged((run) => meta(run, 'dust', (m) => { error(m).contract_id = PINNED.instances.circle.contract; }), /dust \w+: Refused by another contract/);
  forged((run) => meta(run, 'dust', (m) => { m.diagnostic_events = m.diagnostic_events.filter((e) => e.event.contract_id !== PIN.instances.circle.token); }), /dust \w+: USDC moved to the recipient, or did not/);
  forged((run) => { run.records.used.horizon.effects.push({ type: 'account_credited' }); }, /used \w+: Unexpected effect in a failure/);
  forged((run) => { const t = run.records.dust; t.status = t.rpc.status = 'SUCCESS'; }, /dust \w+: /);
  forged((run) => { [run.records.dust, run.records.used] = [run.records.used, run.records.dust]; }, /dust \w+: /);
  // failed for its resources: a result of another kind
  forged((run) => {
    const t = run.records.dust;
    const r = xdr.TransactionResult.fromXDR(t.rpc.resultXdr, 'base64').toJson();
    r.result.tx_failed[0].op_inner.invoke_host_function = 'resource_limit_exceeded';
    t.rpc.resultXdr = t.horizon.transaction.result_xdr = xdr.TransactionResult.fromJson(r).toXDR('base64');
  }, /dust \w+: Failed for its resources, not refused/);
});

test('made up: what the delivery and the forwarder alone brought', () => {
  const pick = (m, kind, what) => m.operations[0].changes.find((c) => c[kind]?.data?.[what])[kind].data[what];
  forged((run) => meta(run, 'ok', (m) => { m.soroban_meta.return_value.map[1].val.i128 = '1'; }), /ok \w+: The return value and the events are not the ones in the result/);
  forged((run) => meta(run, 'ok', (m) => { m.operations[0].events[1].body.v0.data.i128 = '1'; }), /ok \w+: The return value and the events/);
  forged((run) => meta(run, 'ok', (m) => { pick(m, 'created', 'trustline').balance = '9999999'; }), /ok \w+: USDC ledger credit differs/);
  forged((run) => meta(run, 'ok', (m) => { pick(m, 'updated', 'trustline').balance = '0'; }), /ok \w+: USDC reimbursement mismatch/);
  forged((run) => { run.records.ok.horizon.effects.find((e) => e.type === 'account_debited' && e.asset_code === 'USDC').amount = '0.0000001'; }, /^Error: ok \w+: /);
  // the events and a result made to match them: the amounts are still those of the attested message
  const alike = (run, step, change) => {
    meta(run, step, (m) => change(m.operations[0].events));
    const t = run.records[step];
    const { sorobanMeta: { returnValue }, operations: [{ events }] } = xdr.TransactionMeta.fromXDR(t.rpc.resultMetaXdr, 'base64').v4;
    const r = xdr.TransactionResult.fromXDR(t.rpc.resultXdr, 'base64').toJson();
    r.result.tx_success[0].op_inner.invoke_host_function.success = createHash('sha256').update(new xdr.InvokeHostFunctionSuccessPreImage({ returnValue, events }).toXDR()).digest('hex');
    t.rpc.resultXdr = t.horizon.transaction.result_xdr = xdr.TransactionResult.fromJson(r).toXDR('base64');
  };
  const { circle } = PIN.instances;
  const move = (events, contract, change) => change(events.filter((e) => e.contract_id === contract && e.body.v0.topics[0].symbol === 'transfer').at(-1).body.v0);
  forged((run) => alike(run, 'ok', (e) => move(e, circle.token, (v) => { v.data.i128 = '1'; })), /ok \w+: The events show other transfers/);
  forged((run) => alike(run, 'ok', (e) => move(e, circle.xlmSac, (v) => { v.data.i128 = '1'; })), /ok \w+: The events show another XLM advance/);
  forged((run) => alike(run, 'direct', (e) => move(e, circle.token, (v) => { v.data.i128 = '1'; })), /direct \w+: The events show other transfers/);
  forged((run) => alike(run, 'direct', (e) => move(e, circle.token, (v) => { v.topics[1].address = run.evidence.relayer; })), /direct \w+: The events show other transfers/);
  forged((run) => { run.records.direct.horizon.effects[0].amount = '1.0000000'; }, /direct \w+: The recipient was not credited the whole deposit/);
  forged((run) => meta(run, 'direct', (m) => { pick(m, 'updated', 'trustline').balance = '1'; }), /direct \w+: The ledger credited another amount/);
});

test('made up: evidence.json has to say what the transactions say', () => {
  for (const change of [
    (e) => { e.steps.ok.ledger += 1; }, (e) => { e.steps.dust.reason.error.contract = 109; }, (e) => { e.other_relayer = e.last_sender; }, (e) => { e.deposits.first.arrival7 = '1'; },
    (e) => { e.steps.commit.at = '2027-01-01T00:00:00.000Z'; }, (e) => { e.steps.dust.sent_by = e.other_relayer; }, (e) => { e.steps.ok.explorer = e.steps.dust.explorer; }, (e) => { e.steps.commit.memo_hash = flip(e.offer_id, 1); },
    (e) => { e.steps.commit.could_be_applied_until = '2027-01-01T00:00:00.000Z'; }, (e) => { e.steps.dust.arrival7 = '1'; }, (e) => { e.steps.dust.minArrival7 = '1'; }, (e) => { e.steps.direct.arrival7 = '1'; },
    (e) => { e.steps.other.signed_for = e.other_relayer; }, (e) => { e.steps.used.used_by = e.steps.dust.hash; }, (e) => { e.steps.ok.landed.minted = '1'; }, (e) => { e.steps.ok.landed.account_created = false; },
    (e) => { e.steps.ok.charged_stroops = '1'; }, (e) => { e.steps.ok.declared_stroops = '1'; }, (e) => { e.burns.first.finality_attested_at = 2000; }, (e) => { e.burns.first.sent_by = flip(e.burns.first.sent_by, 5); }, (e) => { e.burns.first.explorer = e.burns.second.explorer; },
    (e) => { e.burns.dust.time = '2027-01-01T00:00:00.000Z'; }, (e) => { e.burns.second.amount_usdc6 = '1'; }, (e) => { e.recipient = e.relayer; }, (e) => { e.offer_id = flip(e.offer_id, 1); },
  ]) forged((run) => change(run.evidence), /evidence\.json/);
  forged((run) => { run.evidence.quote.price.xlmUsd = '0.1300000'; }, /quote: The recorded price/);
  forged((run) => { run.evidence.quote.service7 = '1'; }, /quote: evidence\.json records other parts/);
});

test('made up: what the proof and the page say about a run, and what they say the files cannot show', (t) => {
  const run = loadSignFirst(whole);
  run.evidence.other_attempts = [{ hash: 'x' }];
  const lines = [];
  t.mock.method(console, 'log', (...a) => lines.push(a.join(' ')));
  printSignFirst(verifySignFirst(run, about));
  t.mock.restoreAll();
  const said = lines.join('\n');
  assert.equal([...said.matchAll(/^  2027-01-02 \d\d:\d\d:\d\d  \S/gm)].length, 9);
  assert.match(said, /1 more on the ledger that had to be repeated\. The records of these are not archived, and nothing of them was checked\./);
  const page = readFileSync(join(whole, 'README.md'), 'utf8');
  for (const limit of notOffline('circle')) {
    assert.ok(said.includes(limit.replaceAll('`', '')), limit);
    assert.ok(page.includes(limit), limit);
  }
  // the trustline is why the second deposit is refused, not the used signature; and no relayer service took part
  assert.match(page, /before it looks at any signature/);
  assert.match(page, /The service itself was not used/);
  assert.ok(notOffline('rehearsal').every((x) => !/burn|attest/i.test(x)));
});

test('made up: the command itself refuses it, since its attesters are not the ones of the earlier deposits', () => {
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../probe/receipt-proof.mjs', import.meta.url)), ...args], { encoding: 'utf8' });
  const { status, stderr } = run('--sign-first', whole);
  assert.equal(status, 1);
  assert.match(stderr, /proof FAILED: .*(Attested by other keys than the earlier deposits|is not the pinned sign-first contract)/);
  assert.match(run('--sign-first', join(root, 'nothing')).stderr, /proof FAILED: there is no folder/);
});

// ---------------------------------------------------------------- docs/evidence

test('docs/evidence: the archived run is checked by npm run proof, and while there is none, it says so', async () => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL('../probe/receipt-proof.mjs', import.meta.url))], { encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  if (!existsSync(SIGN_FIRST_DIR)) {
    assert.equal(await verifySignFirstRun(), null);
    assert.match(stdout, /No run of contracts\/sign-first is archived in docs\/evidence yet, so nothing of it was checked\./);
    return;
  }
  const { instance, attempts, deposits } = await verifySignFirstRun();
  assert.equal(instance, 'circle');
  assert.equal(attempts.filter((a) => a.reason).length, 3);
  assert.equal(deposits.length, 3);
  assert.equal(readFileSync(join(SIGN_FIRST_DIR, 'SHA256SUMS'), 'utf8'), sumsOf(SIGN_FIRST_DIR));
  assert.match(stdout, /One signature made before the deposit\.\n/);
});
