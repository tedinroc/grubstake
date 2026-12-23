import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Account,
  Address,
  Keypair,
  Networks,
  SorobanDataBuilder,
  StrKey,
  Transaction,
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  buildWithDelegatesEntry,
  hash,
  inspectAuthEntry,
  scValToNative,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';
import { buildMessage, hex } from '../src/message.mjs';
import {
  buildLandOperation,
  signRecipientEntries,
  recipientSignerFromKeypair,
  land,
  prepareLanding,
  submitLanding,
  decodeContractError,
  contractErrorsFromEvents,
  LandError,
  AuthMismatchError,
  LAND_ERRORS,
} from '../src/land.mjs';
import { deployedToken } from '../../../scripts/land.mjs';
import { PINNED } from '../../../apps/web/deployment.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const PASS = Networks.TESTNET;
const seedKp = (n) => Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const relayerKp = seedKp(1);
const recipientKp = seedKp(2);
const strangerKp = seedKp(3);
const RELAYER = relayerKp.publicKey();
const RECIPIENT = recipientKp.publicKey();
const CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0xc1));
const OTHER_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0xc2));
const USDC = StrKey.encodeContract(new Uint8Array(32).fill(0xd1));
const XLM_SAC = StrKey.encodeContract(new Uint8Array(32).fill(0xd2));
const NONCE = 'ab'.repeat(32);
const MESSAGE = hex(buildMessage({ nonce: NONCE, recipient: RECIPIENT, amount6: 5_000_000n }));
const ATTESTATION = 'cd'.repeat(65);
const FEE = 2_000_000n;
const XLM = 25_000_000n;

const sha256 = (b) => createHash('sha256').update(b).digest();
const i128 = (v) => nativeToScVal(BigInt(v), { type: 'i128' });
const addr = (a) => new Address(a).toScVal();

function invocation(contractId, fn, args, subs = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contractId).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: subs,
  });
}

function recipientTree({ contract = CONTRACT, fn = 'land', relayer = RELAYER, bind = NONCE, fee = FEE, xlm = XLM, subs } = {}) {
  const children =
    subs ??
    [
      invocation(USDC, 'trust', [addr(RECIPIENT)]),
      ...(BigInt(fee) > 0n ? [invocation(USDC, 'transfer', [addr(RECIPIENT), addr(relayer), i128(fee)])] : []),
    ];
  return invocation(
    contract,
    fn,
    [addr(relayer), nativeToScVal(Buffer.from(bind, 'hex'), { type: 'bytes' }), i128(fee), i128(xlm)],
    children,
  );
}

function relayerTree(args) {
  return invocation(CONTRACT, 'land', args, [invocation(XLM_SAC, 'transfer', [addr(RELAYER), addr(RECIPIENT), i128(XLM)])]);
}

function addressEntry(kind, who, nonce, rootInvocation) {
  const creds = new xdr.SorobanAddressCredentials({
    address: new Address(who).toScAddress(),
    nonce,
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials:
      kind === 'v2' ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds) : xdr.SorobanCredentials.sorobanCredentialsAddress(creds),
    rootInvocation,
  });
}

const sourceEntry = (rootInvocation) =>
  new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation });

const EXPECT = { contractId: CONTRACT, relayer: RELAYER, bindHex: NONCE, fee: FEE, xlm: XLM, usdc: USDC };

const credsOf = (e) =>
  e.credentials.type === 'sorobanCredentialsAddress' ? e.credentials.address : e.credentials.addressV2;

// Independent of the SDK's signing code: the preimage bytes are laid out by hand
// from the XDR definitions, hashed with node:crypto and checked with node's ed25519.
function int64be(n) {
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(BigInt(n));
  return b;
}
function uint32be(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}
function preimageBytes(kind, { nonce, expiration, invocation: inv, address }) {
  const networkId = sha256(PASS);
  if (kind === 'v1') {
    // ENVELOPE_TYPE_SOROBAN_AUTHORIZATION = 9: networkID, nonce, signatureExpirationLedger, invocation
    return Buffer.concat([uint32be(9), networkId, int64be(nonce), uint32be(expiration), Buffer.from(inv.toXdr())]);
  }
  // ENVELOPE_TYPE_SOROBAN_AUTHORIZATION_WITH_ADDRESS = 10: networkID, nonce, expiration, address, invocation
  return Buffer.concat([
    uint32be(10),
    networkId,
    int64be(nonce),
    uint32be(expiration),
    Buffer.from(new Address(address).toScAddress().toXdr()),
    Buffer.from(inv.toXdr()),
  ]);
}
function ed25519Verify(publicG, message, signature) {
  const raw = StrKey.decodeEd25519PublicKey(publicG);
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(raw)]),
    format: 'der',
    type: 'spki',
  });
  return edVerify(null, message, key, signature);
}
function signatureParts(scv) {
  assert.equal(scv.type, 'scvVec');
  assert.equal(scv.vec.length, 1);
  const m = scv.vec[0];
  assert.equal(m.type, 'scvMap');
  const kv = Object.fromEntries(m.map.map((e) => [e.key.sym.toString(), e.val]));
  assert.deepEqual(Object.keys(kv).sort(), ['public_key', 'signature']);
  return { publicKey: kv.public_key.bytes.value, signature: kv.signature.bytes.value };
}

// ------------------------------------------------------------------ operation

test('buildLandOperation: exact argument types, decoded back from XDR', () => {
  const big = (1n << 126n) + 12345n;
  const op = buildLandOperation({
    contractId: CONTRACT,
    relayer: RELAYER,
    bindHex: '0x' + NONCE,
    fee: big,
    xlm: '25000000',
    messageHex: MESSAGE,
    attestationHex: ATTESTATION,
  });
  const back = xdr.Operation.fromXdr(op.toXdr('base64'), 'base64');
  assert.equal(back.body.type, 'invokeHostFunction');
  assert.deepEqual(back.body.invokeHostFunctionOp.auth, []);
  const hf = back.body.invokeHostFunctionOp.hostFunction;
  assert.equal(hf.type, 'hostFunctionTypeInvokeContract');
  const call = hf.invokeContract;
  assert.equal(Address.fromScAddress(call.contractAddress).toString(), CONTRACT);
  assert.equal(call.functionName.toString(), 'land');
  assert.deepEqual(
    call.args.map((a) => a.type),
    ['scvAddress', 'scvBytes', 'scvI128', 'scvI128', 'scvBytes', 'scvBytes'],
  );
  const [relayer, bind, fee, xlm, message, attestation] = call.args.map(scValToNative);
  assert.equal(relayer, RELAYER);
  assert.equal(call.args[0].address.type, 'scAddressTypeAccount');
  assert.equal(bind.length, 32); // BytesN<32>
  assert.equal(hex(bind), NONCE);
  assert.equal(fee, big);
  assert.equal(xlm, 25_000_000n);
  assert.equal(hex(message), MESSAGE);
  assert.equal(hex(attestation), ATTESTATION);
});

test('buildLandOperation: refusals and auth attachment', () => {
  const base = { contractId: CONTRACT, relayer: RELAYER, bindHex: NONCE, fee: 1n, xlm: 1n, messageHex: MESSAGE, attestationHex: ATTESTATION };
  assert.throws(() => buildLandOperation({ ...base, bindHex: 'ab'.repeat(31) }), /32 bytes/);
  assert.throws(() => buildLandOperation({ ...base, messageHex: 'abc' }), /not hex/);
  assert.throws(() => buildLandOperation({ ...base, fee: 1n << 127n }), /i128/);
  assert.throws(() => buildLandOperation({ ...base, xlm: 1.5 }), /integer/);
  assert.throws(() => buildLandOperation({ ...base, contractId: RELAYER }), /contract/i);
  // negative amounts still encode; the contract refuses them with NegativeAmount
  const neg = buildLandOperation({ ...base, fee: -1n });
  assert.equal(scValToNative(neg.body.invokeHostFunctionOp.hostFunction.invokeContract.args[2]), -1n);
  const entry = sourceEntry(recipientTree());
  const withAuth = buildLandOperation({ ...base, auth: [entry] });
  const back = xdr.Operation.fromXdr(withAuth.toXdr());
  assert.equal(back.body.invokeHostFunctionOp.auth.length, 1);
  assert.equal(back.body.invokeHostFunctionOp.auth[0].toXdr('hex'), entry.toXdr('hex'));
  assert.equal(
    back.body.invokeHostFunctionOp.hostFunction.toXdr('hex'),
    buildLandOperation(base).body.invokeHostFunctionOp.hostFunction.toXdr('hex'),
  );
});

// ------------------------------------------------------------------ signing

for (const kind of ['v1', 'v2']) {
  test(`signRecipientEntries (${kind} credentials): signs only the recipient, signature verifies over the preimage`, async () => {
    const relayerEntry = sourceEntry(relayerTree([addr(RELAYER)]));
    const recipientEntry = addressEntry(kind, RECIPIENT, 123456789012345n, recipientTree());
    const strangerEntry = addressEntry(kind, strangerKp.publicKey(), 42n, recipientTree());
    const validUntil = 1_000_060;
    const out = await signRecipientEntries([relayerEntry, recipientEntry, strangerEntry], recipientKp, validUntil, PASS, EXPECT);
    assert.equal(out.length, 3);
    assert.equal(out[0].toXdr('hex'), relayerEntry.toXdr('hex'));
    assert.equal(out[2].toXdr('hex'), strangerEntry.toXdr('hex'));

    const signed = out[1];
    assert.equal(signed.credentials.type, recipientEntry.credentials.type);
    assert.equal(signed.rootInvocation.toXdr('hex'), recipientEntry.rootInvocation.toXdr('hex'));
    const c = credsOf(signed);
    assert.equal(c.nonce, 123456789012345n);
    assert.equal(c.signatureExpirationLedger, validUntil);
    assert.equal(Address.fromScAddress(c.address).toString(), RECIPIENT);
    const { publicKey, signature } = signatureParts(c.signature);
    assert.equal(StrKey.encodeEd25519PublicKey(publicKey), RECIPIENT);
    assert.equal(signature.length, 64);

    const pre = preimageBytes(kind, { nonce: c.nonce, expiration: validUntil, invocation: signed.rootInvocation, address: RECIPIENT });
    // the hand-laid bytes equal the XDR HashIdPreimage the SDK types produce
    const typed =
      kind === 'v1'
        ? xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
            new xdr.HashIdPreimageSorobanAuthorization({
              networkId: sha256(PASS),
              nonce: c.nonce,
              signatureExpirationLedger: validUntil,
              invocation: signed.rootInvocation,
            }),
          )
        : xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
            new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
              networkId: sha256(PASS),
              nonce: c.nonce,
              signatureExpirationLedger: validUntil,
              address: new Address(RECIPIENT).toScAddress(),
              invocation: signed.rootInvocation,
            }),
          );
    assert.equal(Buffer.from(typed.toXdr()).toString('hex'), pre.toString('hex'));
    const payload = sha256(pre);
    assert.equal(ed25519Verify(RECIPIENT, payload, signature), true);
    // a different key, a different network or a different expiration must not verify
    assert.equal(ed25519Verify(RELAYER, payload, signature), false);
    const otherNet = createHash('sha256')
      .update(Buffer.concat([pre.subarray(0, 4), sha256(Networks.PUBLIC), pre.subarray(36)]))
      .digest();
    assert.equal(ed25519Verify(RECIPIENT, otherNet, signature), false);
    const otherExp = sha256(preimageBytes(kind, { nonce: c.nonce, expiration: validUntil + 1, invocation: signed.rootInvocation, address: RECIPIENT }));
    assert.equal(ed25519Verify(RECIPIENT, otherExp, signature), false);
  });
}

test('signRecipientEntries: base64 entries in, xdr entries out; fee 0 has no transfer', async () => {
  const e = addressEntry('v2', RECIPIENT, 7n, recipientTree({ fee: 0n }));
  const out = await signRecipientEntries([e.toXdr('base64')], recipientKp, 500, PASS, { ...EXPECT, fee: 0n });
  assert.equal(out[0].credentials.type, 'sorobanCredentialsAddressV2');
  assert.equal(credsOf(out[0]).signatureExpirationLedger, 500);
});

test('signRecipientEntries: refuses roots that differ from what the wallet expects', async () => {
  const sign = (tree, expect = EXPECT) => signRecipientEntries([addressEntry('v2', RECIPIENT, 1n, tree)], recipientKp, 100, PASS, expect);
  const refused = async (tree, field, expect) => {
    await assert.rejects(sign(tree, expect), (e) => e instanceof AuthMismatchError && e.field === field, field);
  };
  await refused(recipientTree({ fee: FEE + 1n }), 'fee');
  await refused(recipientTree({ relayer: strangerKp.publicKey() }), 'relayer');
  await refused(recipientTree({ contract: OTHER_CONTRACT }), 'contract');
  await refused(recipientTree({ fn: 'land2' }), 'function');
  await refused(recipientTree({ bind: 'cd'.repeat(32) }), 'bind');
  await refused(recipientTree({ xlm: XLM - 1n }), 'xlm');
  // a root with an extra argument (e.g. the message) is not the 4-arg auth shape
  const extra = invocation(CONTRACT, 'land', [addr(RELAYER), nativeToScVal(Buffer.from(NONCE, 'hex')), i128(FEE), i128(XLM), i128(0)], []);
  await refused(extra, 'args');
  // a root that is a plain USDC transfer out of the recipient
  await refused(invocation(USDC, 'transfer', [addr(RECIPIENT), addr(strangerKp.publicKey()), i128(FEE)]), 'contract');
  // sub-invocations: a transfer to someone else, a bigger fee, nesting, a wrong token, an unknown call
  await refused(recipientTree({ subs: [invocation(USDC, 'transfer', [addr(RECIPIENT), addr(strangerKp.publicKey()), i128(FEE)])] }), 'sub-invocation');
  await refused(recipientTree({ subs: [invocation(USDC, 'transfer', [addr(RECIPIENT), addr(RELAYER), i128(FEE + 1n)])] }), 'sub-invocation');
  await refused(recipientTree({ subs: [invocation(USDC, 'transfer', [addr(RECIPIENT), addr(CONTRACT), i128(FEE)])] }), 'sub-invocation');
  await refused(
    recipientTree({ subs: [invocation(USDC, 'trust', [addr(RECIPIENT)], [invocation(USDC, 'approve', [])])] }),
    'sub-invocation',
  );
  await refused(recipientTree({ subs: [invocation(USDC, 'approve', [addr(RECIPIENT)])] }), 'sub-invocation');
  await refused(recipientTree(), 'sub-invocation', { ...EXPECT, usdc: OTHER_CONTRACT });
  await refused(recipientTree({ fee: 0n, subs: [invocation(USDC, 'transfer', [addr(RECIPIENT), addr(RELAYER), i128(0)])] }), 'sub-invocation', {
    ...EXPECT,
    fee: 0n,
  });
  // the expected tree with the USDC id pinned signs fine
  const ok = await sign(recipientTree(), { ...EXPECT, usdc: USDC });
  assert.equal(signatureParts(credsOf(ok[0]).signature).signature.length, 64);
  // the token is not optional: an expectation without it signs nothing, whatever the tree
  const { usdc: _omit, ...noUsdc } = EXPECT;
  await assert.rejects(sign(recipientTree(), noUsdc), (e) => e instanceof TypeError && /expect\.usdc is required/.test(e.message));
  await assert.rejects(sign(recipientTree(), { ...EXPECT, usdc: null }), /expect\.usdc is required/);
});

test('signRecipientEntries: no recipient entry, no expect, delegated credentials', async () => {
  const relayerEntry = sourceEntry(relayerTree([addr(RELAYER)]));
  await assert.rejects(signRecipientEntries([relayerEntry], recipientKp, 100, PASS, EXPECT), /no authorization entry for the recipient/);
  const strangerOnly = addressEntry('v2', strangerKp.publicKey(), 1n, recipientTree());
  await assert.rejects(signRecipientEntries([strangerOnly], recipientKp, 100, PASS, EXPECT), /no authorization entry/);
  const mine = addressEntry('v2', RECIPIENT, 1n, recipientTree());
  await assert.rejects(signRecipientEntries([mine], recipientKp, 100, PASS), /blind-sign/);
  await assert.rejects(signRecipientEntries([mine], recipientKp, 0, PASS, EXPECT), /validUntilLedger/);
  const delegated = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressWithDelegates(
      new xdr.SorobanAddressCredentialsWithDelegates({ addressCredentials: credsOf(mine), delegates: [] }),
    ),
    rootInvocation: mine.rootInvocation,
  });
  await assert.rejects(signRecipientEntries([delegated], recipientKp, 100, PASS, EXPECT), (e) => e.field === 'credentials');
  assert.throws(() => recipientSignerFromKeypair(recipientKp, { networkPassphrase: PASS }), /blind-sign/);
});

// ------------------------------------------------------------------ error names

test('decodeContractError: every contract error, SAC codes, other host errors', () => {
  for (const [code, name] of Object.entries(LAND_ERRORS)) {
    const d = decodeContractError(`HostError: Error(Contract, #${code})\n\nEvent log (newest first):\n   0: [Diagnostic Event] topics:[error, Error(Contract, #${code})]`);
    assert.deepEqual([d.contractCode, d.name], [Number(code), name]);
  }
  assert.deepEqual(Object.values(LAND_ERRORS), [
    'BadMessage', 'BadHookVersion', 'NotNeeded', 'MuxedNotSupported', 'BindMismatch',
    'NegativeAmount', 'FeeExceedsArrival', 'AdvanceRequired', 'NothingArrived',
  ]);
  const sac = decodeContractError('HostError: Error(Contract, #10)');
  assert.deepEqual([sac.contractCode, sac.name, sac.sacName], [10, null, 'BalanceError']);
  assert.equal(decodeContractError('HostError: Error(Contract, #7301)').name, null);
  assert.equal(decodeContractError('HostError: Error(Auth, InvalidAction)'), null);
  assert.equal(decodeContractError(undefined), null);
});

test('contractErrorsFromEvents reads Error(Contract, #N) topics from diagnostic events', () => {
  const ev = (topics) =>
    new xdr.DiagnosticEvent({
      inSuccessfulContractCall: false,
      event: new xdr.ContractEvent({
        ext: xdr.ExtensionPoint.v0(),
        contractId: null,
        type: xdr.ContractEventType.diagnostic,
        body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data: xdr.ScVal.scvVoid() })),
      }),
    });
  const events = [
    ev([xdr.ScVal.scvSymbol('fn_call')]),
    ev([xdr.ScVal.scvSymbol('error'), xdr.ScVal.scvError(xdr.ScError.sceContract(107))]),
  ];
  assert.deepEqual(contractErrorsFromEvents(events.map((e) => xdr.DiagnosticEvent.fromXdr(e.toXdr()))), [107]);
});

// ------------------------------------------------------------------ land() against a fake RPC

const HASH = 'ef'.repeat(32);

function landedScVal({ fee = FEE, xlm = XLM } = {}) {
  const e = (k, v) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v });
  return xdr.ScVal.scvMap([
    e('account_created', xdr.ScVal.scvBool(true)),
    e('fee', i128(fee)),
    e('minted', i128(50_000_000n)),
    e('recipient', addr(RECIPIENT)),
    e('xlm', i128(xlm)),
  ]);
}

const accountKey = (g) =>
  xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(g)) }));

/**
 * Resource fees shaped like testnet's (measured on the rehearsal instance, 2026-12-19/20): the recording
 * simulation declares about 909,000 (rent on the recipient's nonce entry priced as if it lived to the
 * maximum TTL), the enforcing simulation of the signed landing about 135,000.
 */
const RECORD_FEE = 909_249;
const ENFORCE_FEE = 135_229;

function fakeServer({ recordError, enforceError, txStatus = 'SUCCESS', notFoundPolls = 1, sendStatus = 'PENDING', failedEvents = [], recordFee = RECORD_FEE, enforceFee = ENFORCE_FEE, latest = 1000 } = {}) {
  const calls = { simulate: [], send: [], get: 0, latest: 0 };
  const base = { _parsed: true, id: '1', latestLedger: 1000, events: [] };
  let records = 0;
  let enforced = 0;
  return {
    calls,
    async getLatestLedger() {
      calls.latest++;
      if (latest instanceof Error) throw latest;
      return { id: 'x', sequence: latest, protocolVersion: 23 };
    },
    async getAccount(g) {
      if (g !== RELAYER) throw new Error('Account not found');
      return new Account(g, '4242');
    },
    async simulateTransaction(tx, _addl, mode) {
      calls.simulate.push({ tx, mode });
      const op = tx.operations[0];
      const args = op.func.invokeContract.args;
      if (mode === 'record') {
        if (recordError) return { ...base, error: recordError };
        assert.equal(op.auth.length, 0);
        const rf = typeof recordFee === 'function' ? recordFee(records++) : recordFee;
        const relayerEntry = sourceEntry(relayerTree(args));
        const tree = invocation(CONTRACT, 'land', args.slice(0, 4), [
          invocation(USDC, 'trust', [addr(RECIPIENT)]),
          invocation(USDC, 'transfer', [addr(RECIPIENT), addr(RELAYER), args[2]]),
        ]);
        return {
          ...base,
          transactionData: new SorobanDataBuilder().setResources(4_000_000, 1000, 800).setResourceFee(rf),
          minResourceFee: String(rf),
          result: { auth: [relayerEntry, addressEntry('v2', RECIPIENT, 99n, tree)], retval: xdr.ScVal.scvVoid() },
        };
      }
      assert.equal(mode, 'enforce');
      if (enforceError) return { ...base, error: enforceError };
      const ef = typeof enforceFee === 'function' ? enforceFee(enforced++) : enforceFee;
      // what the host would check: the recipient entry carries a valid signature
      const entry = op.auth.find((e) => e.credentials.type === 'sorobanCredentialsAddressV2');
      const c = credsOf(entry);
      const { signature } = signatureParts(c.signature);
      const pre = preimageBytes('v2', { nonce: c.nonce, expiration: c.signatureExpirationLedger, invocation: entry.rootInvocation, address: RECIPIENT });
      assert.equal(ed25519Verify(RECIPIENT, sha256(pre), signature), true);
      return {
        ...base,
        transactionData: new SorobanDataBuilder()
          .setResources(5_000_000, 2000, 1500)
          .setResourceFee(ef)
          .setFootprint([], [accountKey(RELAYER), accountKey(RECIPIENT)]),
        minResourceFee: String(ef),
        result: { auth: [], retval: landedScVal() },
      };
    },
    async sendTransaction(tx) {
      calls.send.push(tx);
      return { status: sendStatus, hash: HASH, latestLedger: 1001, latestLedgerCloseTime: 0 };
    },
    async getTransaction(hash) {
      assert.equal(hash, HASH);
      calls.get++;
      if (calls.get <= notFoundPolls) return { status: 'NOT_FOUND' };
      if (txStatus === 'FAILED') return { status: 'FAILED', ledger: 1003, diagnosticEventsXdr: failedEvents, resultXdr: undefined };
      return { status: 'SUCCESS', ledger: 1003, returnValue: landedScVal(), resultMetaXdr: { toXdr: () => 'META' } };
    },
  };
}

const landArgs = (server, extra = {}) => ({
  server,
  networkPassphrase: PASS,
  contractId: CONTRACT,
  relayerKeypair: relayerKp,
  recipientSign: recipientSignerFromKeypair(recipientKp, { expect: EXPECT, networkPassphrase: PASS }),
  messageHex: MESSAGE,
  attestationHex: ATTESTATION,
  fee: FEE,
  xlm: XLM,
  usdc: USDC,
  sleep: async () => {},
  ...extra,
});

test('land(): record -> sign -> enforce -> assemble -> send -> poll', async () => {
  const server = fakeServer({ notFoundPolls: 2 });
  const r = await land(landArgs(server));
  assert.deepEqual(server.calls.simulate.map((c) => c.mode), ['record', 'enforce']);
  assert.equal(r.hash, HASH);
  assert.equal(r.ledger, 1003);
  assert.equal(r.recipient, RECIPIENT);
  assert.equal(r.bind, NONCE);
  assert.deepEqual(r.landed, { account_created: true, fee: FEE, minted: 50_000_000n, recipient: RECIPIENT, xlm: XLM });
  assert.equal(r.resultMetaXdr, 'META');
  assert.equal(r.resources.instructions, 5_000_000);
  assert.equal(server.calls.get, 3);

  // the sent transaction: assembled from the enforcing simulation, signed auth kept, signed by the relayer
  assert.equal(server.calls.send.length, 1);
  const sent = server.calls.send[0];
  assert.equal(sent.source, RELAYER);
  assert.equal(sent.sequence, '4243');
  // the enforcing simulation's resources, with the declared disk reads padded by 1 KB (223 stroops)
  assert.equal(sent.fee, String(100 + ENFORCE_FEE + 223));
  const data = sent.toEnvelope().value.tx.ext.sorobanData;
  assert.equal(data.resources.instructions, 5_000_000);
  assert.equal(data.resources.diskReadBytes, 2000 + 1024);
  assert.equal(data.resources.writeBytes, 1500);
  assert.equal(data.resourceFee, BigInt(ENFORCE_FEE) + 223n);
  assert.equal(data.resources.footprint.readWrite.length, 2); // footprint unchanged
  const auth = sent.operations[0].auth;
  assert.equal(auth.length, 2);
  assert.equal(auth[0].credentials.type, 'sorobanCredentialsSourceAccount');
  assert.equal(credsOf(auth[1]).signatureExpirationLedger, 1060);
  assert.equal(sent.signatures.length, 1);
  assert.equal(relayerKp.verify(sent.hash(), sent.signatures[0].signature.toBytes?.() ?? sent.signatures[0].signature), true);
  // both simulations carried the same sequence (no double bump)
  assert.deepEqual(server.calls.simulate.map((c) => c.tx.sequence), ['4243', '4243']);
});

test('land(): --simulate-only stops after the enforcing simulation', async () => {
  const server = fakeServer();
  const r = await land(landArgs(server, { simulateOnly: true }));
  assert.equal(r.simulated, true);
  assert.equal(server.calls.send.length, 0);
  assert.equal(r.resources.record.instructions, 4_000_000);
  assert.equal(r.resources.enforce.instructions, 5_000_000);
  assert.equal(r.resources.enforce.diskReadBytes, 2000);
  assert.equal(r.resources.enforce.writeBytes, 1500);
  assert.equal(r.resources.enforce.footprintReadWrite, 2);
  assert.deepEqual(r.resources.enforce.readWrite, [`account ${RELAYER}`, `account ${RECIPIENT}`]);
  assert.equal(r.resources.enforce.minResourceFee, String(ENFORCE_FEE));
  assert.equal(r.resources.record.minResourceFee, String(RECORD_FEE)); // the recording simulation overstates
  assert.equal(r.wouldReturn.recipient, RECIPIENT);
});

test('land(): simulation errors surface the contract error name', async () => {
  const cases = [
    [{ recordError: 'HostError: Error(Contract, #105)\n\nEvent log (newest first): ...' }, 'simulate-record', 'BindMismatch', 105],
    [{ recordError: 'HostError: Error(Contract, #108)' }, 'simulate-record', 'AdvanceRequired', 108],
    [{ enforceError: 'HostError: Error(Contract, #107)' }, 'simulate-enforce', 'FeeExceedsArrival', 107],
    [{ recordError: 'HostError: Error(Contract, #10)' }, 'simulate-record', 'Contract#10', 10],
    [{ enforceError: 'HostError: Error(Auth, InvalidAction)' }, 'simulate-enforce', 'SimulationFailed', undefined],
  ];
  for (const [opts, stage, code, contractCode] of cases) {
    await assert.rejects(land(landArgs(fakeServer(opts))), (e) => {
      assert.ok(e instanceof LandError);
      assert.deepEqual([e.stage, e.code, e.contractCode], [stage, code, contractCode]);
      if (contractCode === 10) assert.match(e.message, /BalanceError/);
      return true;
    });
  }
});

test('land(): failed transaction decodes the contract error from diagnostic events', async () => {
  const failedEvents = [
    new xdr.DiagnosticEvent({
      inSuccessfulContractCall: false,
      event: new xdr.ContractEvent({
        ext: xdr.ExtensionPoint.v0(),
        contractId: null,
        type: xdr.ContractEventType.diagnostic,
        body: xdr.ContractEventBody.v0(
          new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol('error'), xdr.ScVal.scvError(xdr.ScError.sceContract(109))], data: xdr.ScVal.scvVoid() }),
        ),
      }),
    }),
  ];
  await assert.rejects(land(landArgs(fakeServer({ txStatus: 'FAILED', failedEvents }))), (e) => {
    assert.deepEqual([e.stage, e.code, e.contractCode, e.hash], ['failed', 'NothingArrived', 109, HASH]);
    return true;
  });
  await assert.rejects(land(landArgs(fakeServer({ notFoundPolls: 99 }), { pollAttempts: 3 })), (e) => e.code === 'Timeout');
  await assert.rejects(land(landArgs(fakeServer({ sendStatus: 'TRY_AGAIN_LATER' }))), (e) => e.stage === 'send');
});

test('land(): refuses a signer that tampers, a mismatched relayer, and a wallet expecting other terms', async () => {
  const tamper = async (entries) => entries.slice(1);
  await assert.rejects(land(landArgs(fakeServer(), { recipientSign: tamper })), (e) => e.code === 'SignerChangedEntries');
  const unsigned = async (entries) => entries;
  await assert.rejects(land(landArgs(fakeServer(), { recipientSign: unsigned })), (e) => e.code === 'NotSigned');
  const wallet = recipientSignerFromKeypair(recipientKp, { expect: { ...EXPECT, fee: FEE - 1n }, networkPassphrase: PASS });
  await assert.rejects(land(landArgs(fakeServer(), { recipientSign: wallet })), (e) => e instanceof AuthMismatchError && e.field === 'fee');
  await assert.rejects(land(landArgs(fakeServer(), { relayerKeypair: strangerKp })), (e) => e.code === 'RelayerMissing');
  const server = fakeServer();
  await assert.rejects(land(landArgs(server, { messageHex: hex(buildMessage({ nonce: NONCE, recipient: CONTRACT })) })), (e) => e.code === 'ContractRecipient');
  assert.equal(server.calls.simulate.length, 0);
});

// ------------------------------------------------------------------ CLI (no network: every case fails before any RPC call)

test('scripts/land.mjs: never prints secrets; refuses before touching the network', () => {
  const dir = mkdtempSync(join(tmpdir(), 'land-cli-'));
  try {
    const relayerFile = join(dir, 'relayer.secret');
    const recipientFile = join(dir, 'recipient.secret');
    const msgFile = join(dir, 'message.hex');
    writeFileSync(relayerFile, relayerKp.secret() + '\n');
    writeFileSync(recipientFile, strangerKp.secret()); // not the message's recipient
    writeFileSync(msgFile, '0x' + MESSAGE + '\n');
    const run = (extra) =>
      spawnSync(process.execPath, [join(root, 'scripts/land.mjs'), ...extra], { encoding: 'utf8', timeout: 20_000 });
    const args = [
      '--network', 'testnet', '--contract', CONTRACT, '--message', '@' + msgFile, '--attestation', ATTESTATION,
      '--fee', '2000000', '--xlm', '25000000', '--relayer-secret-file', relayerFile, '--recipient-secret-file', recipientFile,
    ];
    const secrets = [relayerKp.secret(), strangerKp.secret(), recipientKp.secret()];
    const noSecrets = (r) => secrets.forEach((s) => assert.ok(!(r.stdout + r.stderr).includes(s)));

    const mismatch = run(args);
    assert.equal(mismatch.status, 2);
    assert.match(mismatch.stderr, /message lands in G/);
    noSecrets(mismatch);

    const mainnet = run(['--network', 'mainnet', ...args.slice(2)]);
    assert.equal(mainnet.status, 2);
    assert.match(mainnet.stderr, /not supported/);

    // the right recipient, but a contract that is not a deployed instance and no --usdc: the
    // wallet's expectation would not pin the token, so nothing runs
    writeFileSync(recipientFile, recipientKp.secret());
    const noToken = run(args);
    assert.equal(noToken.status, 2);
    assert.match(noToken.stderr, /--usdc C\.\.\. is required/);
    noSecrets(noToken);
    const badToken = run([...args, '--usdc', 'GBAD']);
    assert.equal(badToken.status, 2);
    assert.match(badToken.stderr, /--usdc C\.\.\. is required/);

    writeFileSync(recipientFile, 'not-a-secret ' + recipientKp.secret().slice(0, 20));
    const bad = run(args);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /does not hold a valid S\.\.\. secret/);
    noSecrets(bad);
    assert.ok(!bad.stderr.includes('not-a-secret'));

    const missing = run(args.filter((a, i) => a !== '--fee' && args[i - 1] !== '--fee'));
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /--fee is required/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scripts/land.mjs deployedToken: each deployed instance maps to its own token, anything else to none', () => {
  const d = JSON.parse(readFileSync(join(root, 'deployments/testnet.json'), 'utf8'));
  assert.equal(deployedToken(d.landing.contract), d.landing.usdc_sac); // Circle-bound: Circle's USDC SAC
  assert.equal(deployedToken(d.mock_rehearsal.contract), d.mock_rehearsal.test_token_sac); // rehearsal: the test token
  assert.notEqual(d.landing.usdc_sac, d.mock_rehearsal.test_token_sac);
  // the same pairs the wallet page pins
  for (const inst of Object.values(PINNED.instances)) assert.equal(deployedToken(inst.contract), inst.token);
  for (const other of [CONTRACT, d.landing.usdc_sac, d.landing.forwarder, d.mock_rehearsal.mock_forwarder, '', undefined]) assert.equal(deployedToken(other), undefined);
  // a deployment passed in is read instead of the file
  assert.equal(deployedToken(CONTRACT, { landing: { contract: CONTRACT, usdc_sac: USDC } }), USDC);
});

// ------------------------------------------------------------------ prepareLanding / submitLanding (the browser split)

const prepArgs = (server, extra = {}) => ({
  server,
  networkPassphrase: PASS,
  contractId: CONTRACT,
  relayer: RELAYER,
  messageHex: MESSAGE,
  attestationHex: ATTESTATION,
  fee: FEE,
  xlm: XLM,
  usdc: USDC,
  ...extra,
});

// What a browser does with the entry: decode, sign with the SDK's authorizeEntry, encode.
const browserSign = async (entryXdr, validUntil = 1060, kp = recipientKp) =>
  (await authorizeEntry(xdr.SorobanAuthorizationEntry.fromXdr(entryXdr, 'base64'), kp, validUntil, PASS)).toXdr('base64');

test('prepareLanding: record only, returns the unsigned recipient entry, expect and an opaque session', async () => {
  const server = fakeServer();
  const p = await prepareLanding(prepArgs(server, { usdc: USDC }));
  assert.deepEqual(server.calls.simulate.map((c) => c.mode), ['record']);
  assert.equal(server.calls.send.length, 0);
  assert.equal(p.recipient, RECIPIENT);
  assert.equal(p.bind, NONCE);
  assert.equal(p.relayer, RELAYER);
  assert.equal(p.latestLedger, 1000);
  assert.equal(p.validUntilLedger, 1060);
  assert.deepEqual(p.expect, { contractId: CONTRACT, relayer: RELAYER, bindHex: NONCE, fee: FEE, xlm: XLM, usdc: USDC });
  assert.equal(p.fee, FEE);
  // an integer fee: one recording simulation, and its quote: min(max(150,000, 1.25 x 0), ceil(909,249 x 1.2) + 100 + 223)
  assert.equal(p.networkFeeStroops, 150_000n);
  assert.equal(p.session.networkFeeStroops, 150_000n);
  assert.deepEqual([p.networkFeeParts.simulationEstimate, p.networkFeeParts.floor, p.networkFeeParts.basis], [1_091_422n, 150_000n, 'floor']);
  assert.ok(Object.isFrozen(p.session.networkFeeParts));
  assert.equal(p.session.diskReadPad, 1024);
  const entry = xdr.SorobanAuthorizationEntry.fromXdr(p.recipientEntryXdr, 'base64');
  assert.equal(credsOf(entry).signature.type, 'scvVoid'); // unsigned
  assert.equal(Address.fromScAddress(credsOf(entry).address).toString(), RECIPIENT);
  assert.deepEqual(p.recipientEntriesXdr, [p.recipientEntryXdr]);
  assert.equal(p.entries.length, 2);
  assert.ok(Object.isFrozen(p.session) && Object.isFrozen(p.session.entries));
  assert.equal(p.session.relayer, RELAYER);
  // a wallet holding its own expectations can sign it
  const signed = await signRecipientEntries([p.recipientEntryXdr], recipientKp, p.validUntilLedger, PASS, p.expect);
  assert.equal(inspectAuthEntry(signed[0]).signed, true);
  // the token is pinned on the relayer's side too: no usdc, no simulation
  const none = fakeServer();
  await assert.rejects(prepareLanding(prepArgs(none, { relayer: relayerKp, usdc: undefined })), /usdc is required/);
  assert.equal(none.calls.simulate.length, 0);
});

test('prepareLanding: refusals before and during the recording simulation', async () => {
  // a C forward recipient is never quoted; the landing contract itself is named as such
  const toLanding = prepareLanding(prepArgs(fakeServer(), { messageHex: hex(buildMessage({ nonce: NONCE, recipient: CONTRACT })) }));
  await assert.rejects(toLanding, (e) => e.code === 'ContractRecipient' && e.message.includes(CONTRACT) && /landing contract, not a deposit address/.test(e.message) && /unrecoverable/.test(e.message));
  const toOther = prepareLanding(prepArgs(fakeServer(), { messageHex: hex(buildMessage({ nonce: NONCE, recipient: OTHER_CONTRACT })) }));
  await assert.rejects(toOther, (e) => e.code === 'ContractRecipient' && e.message.includes(OTHER_CONTRACT) && /contract \(C\.\.\.\) address/.test(e.message));
  await assert.rejects(prepareLanding(prepArgs(fakeServer(), { relayer: strangerKp.publicKey() })), (e) => e.code === 'RelayerMissing');
  await assert.rejects(
    prepareLanding(prepArgs(fakeServer({ recordError: 'HostError: Error(Contract, #105)' }))),
    (e) => e instanceof LandError && e.stage === 'simulate-record' && e.code === 'BindMismatch',
  );
  await assert.rejects(prepareLanding(prepArgs(fakeServer(), { networkPassphrase: '' })), /networkPassphrase/);
});

test('submitLanding: a browser-signed entry lands, and sends exactly what land() sends', async (t) => {
  // Both transactions carry a time limit, so the clock stands still while the two are built.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const server = fakeServer({ notFoundPolls: 1 });
  const p = await prepareLanding(prepArgs(server));
  const r = await submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr: await browserSign(p.recipientEntryXdr), sleep: async () => {} });
  assert.deepEqual(server.calls.simulate.map((c) => c.mode), ['record', 'enforce']);
  assert.equal(r.hash, HASH);
  assert.equal(r.ledger, 1003);
  assert.deepEqual(r.landed, { account_created: true, fee: FEE, minted: 50_000_000n, recipient: RECIPIENT, xlm: XLM });
  assert.equal(r.validUntilLedger, 1060);

  const viaLand = fakeServer({ notFoundPolls: 1 });
  await land(landArgs(viaLand));
  assert.equal(server.calls.send.length, 1);
  assert.equal(server.calls.send[0].toXDR(), viaLand.calls.send[0].toXDR());
});

test('submitLanding: a network fee above the quote is refused before signing; at the quote it lands', async () => {
  const server = fakeServer({ notFoundPolls: 1 });
  const p = await prepareLanding(prepArgs(server));
  const signedEntryXdr = await browserSign(p.recipientEntryXdr);
  // Learn what the assembled transaction asks for, without sending.
  const probe = fakeServer({ notFoundPolls: 1 });
  const pp = await prepareLanding(prepArgs(probe));
  await submitLanding({ server: probe, relayerKeypair: relayerKp, session: pp.session, signedEntryXdr: await browserSign(pp.recipientEntryXdr), sleep: async () => {} });
  const asked = BigInt(probe.calls.send[0].fee);
  await assert.rejects(
    submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr, maxFeeStroops: asked - 1n, sleep: async () => {} }),
    (e) => e instanceof LandError && e.code === 'NetworkFeeAboveQuote',
  );
  assert.equal(server.calls.send.length, 0);
  const r = await submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr, maxFeeStroops: asked, sleep: async () => {} });
  assert.equal(r.hash, HASH);
});

test('submitLanding: simulateOnly reports both simulations and sends nothing', async () => {
  const server = fakeServer();
  const p = await prepareLanding(prepArgs(server));
  const r = await submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr: await browserSign(p.recipientEntryXdr), simulateOnly: true });
  assert.equal(r.simulated, true);
  assert.equal(r.resources.record.instructions, 4_000_000);
  assert.equal(r.resources.enforce.instructions, 5_000_000);
  assert.equal(server.calls.send.length, 0);
});

test('submitLanding: refuses unsigned, expired, altered, foreign and garbage entries before the enforcing simulation', async () => {
  const server = fakeServer();
  const p = await prepareLanding(prepArgs(server, { usdc: USDC }));
  const submit = (signedEntryXdr, extra = {}) =>
    submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr, sleep: async () => {}, ...extra });
  const refused = async (promise, code) => {
    await assert.rejects(promise, (e) => e instanceof LandError && e.code === code, code);
  };
  await refused(submit(p.recipientEntryXdr), 'NotSigned');
  await refused(submit(await browserSign(p.recipientEntryXdr, 1000)), 'Expired'); // expiration == latestLedger
  // an expiry past the session's validUntilLedger (1060): the network would charge rent on the nonce until
  // then, so the enforcing simulation would ask far more than the landing costs; refused before it runs
  assert.equal(p.session.validUntilLedger, 1060);
  for (const until of [1061, 1060 + 535_680]) {
    await assert.rejects(
      submit(await browserSign(p.recipientEntryXdr, until)),
      (e) => e instanceof LandError && e.stage === 'sign' && e.code === 'ExpiryTooLong' && e.signatureExpirationLedger === until && e.validUntilLedger === 1060,
      String(until),
    );
  }
  // a valid signature over a different root (fee raised by one stroop)
  const otherTree = addressEntry('v2', RECIPIENT, 99n, recipientTree({ fee: FEE + 1n }));
  await refused(submit(await browserSign(otherTree.toXdr('base64'))), 'SignerChangedEntries');
  // signed by someone else for their own address
  const stranger = addressEntry('v2', strangerKp.publicKey(), 99n, recipientTree());
  await refused(submit(await browserSign(stranger.toXdr('base64'), 1060, strangerKp)), 'SignerChangedEntries');
  await refused(submit('not-xdr'), 'BadEntry');
  await refused(submit(await browserSign(p.recipientEntryXdr), { relayerKeypair: strangerKp }), 'RelayerMismatch');
  await assert.rejects(submitLanding({ server, relayerKeypair: relayerKp, session: { ...p.session, version: 0 }, signedEntryXdr: 'x' }), /prepareLanding/);
  await assert.rejects(submitLanding({ server, relayerKeypair: relayerKp, session: p.session }), /signedEntries or signedEntryXdr/);
  assert.deepEqual(server.calls.simulate.map((c) => c.mode), ['record']); // nothing above reached the network

  // the session pins USDC; a tree that touches another token is refused as AuthMismatch, naming the field
  const pinned = await prepareLanding(prepArgs(fakeServer(), { usdc: OTHER_CONTRACT }));
  await assert.rejects(
    submitLanding({ server, relayerKeypair: relayerKp, session: pinned.session, signedEntryXdr: await browserSign(pinned.recipientEntryXdr) }),
    (e) => e instanceof LandError && e.code === 'AuthMismatch' && e.field === 'sub-invocation',
  );
});

test('submitLanding: only the standard signed form; a CAP-71 delegate, a second signature, another shape, nonce or credential type is NonStandardEntry before any simulation', async () => {
  const server = fakeServer();
  const p = await prepareLanding(prepArgs(server));
  const submit = (signedEntryXdr) => submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr, sleep: async () => {} });
  const nonStandard = (field) => (e) => e instanceof LandError && e.stage === 'sign' && e.code === 'NonStandardEntry' && e.field === field && /nothing was simulated or sent/.test(e.message);
  const unsigned = xdr.SorobanAuthorizationEntry.fromXdr(p.recipientEntryXdr, 'base64');
  const until = 1060;
  const sigVal = (kp, preimage) =>
    nativeToScVal({ public_key: StrKey.decodeEd25519PublicKey(kp.publicKey()), signature: kp.sign(hash(preimage.toXDR())) }, { type: { public_key: ['symbol', null], signature: ['symbol', null] } });
  // the verifier's attack: the recipient's own valid signature over an entry padded with an unused delegate
  // carrying 5,300 bytes (CAP-71); the network accepts it and charges the relayer for every byte
  const junk = [{ address: strangerKp.publicKey(), signature: xdr.ScVal.scvBytes(Buffer.alloc(5300, 9)) }];
  const pre = buildAuthorizationEntryPreimage(buildWithDelegatesEntry({ entry: unsigned, validUntilLedgerSeq: until, delegates: junk }), until, PASS);
  const padded = buildWithDelegatesEntry({ entry: unsigned, validUntilLedgerSeq: until, delegates: junk, signature: xdr.ScVal.scvVec([sigVal(recipientKp, pre)]) });
  assert.ok(padded.toXDR().length > 5300);
  await assert.rejects(submit(padded.toXDR('base64')), nonStandard('credentials'));
  // the standard entry with a second signature, an extra field, a bare map, or signed by another key in the vec
  const std = xdr.SorobanAuthorizationEntry.fromXdr(await browserSign(p.recipientEntryXdr, until), 'base64');
  const withSignature = (scv) => {
    const e = xdr.SorobanAuthorizationEntry.fromXDR(std.toXDR());
    credsOf(e).signature = scv;
    return e.toXDR('base64');
  };
  const [good] = credsOf(std).signature.vec;
  await assert.rejects(submit(withSignature(xdr.ScVal.scvVec([good, good]))), nonStandard('signature'));
  const extra = xdr.ScVal.scvMap([...good.map, new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('zz_pad'), val: xdr.ScVal.scvBytes(Buffer.alloc(4000, 1)) })]);
  await assert.rejects(submit(withSignature(xdr.ScVal.scvVec([extra]))), nonStandard('signature'));
  await assert.rejects(submit(withSignature(good)), nonStandard('signature'));
  await assert.rejects(submit(withSignature(xdr.ScVal.scvVec([xdr.ScVal.scvMap([...good.map].reverse())]))), nonStandard('entry')); // same values, not the canonical bytes
  await assert.rejects(submit(withSignature(xdr.ScVal.scvVec([sigVal(strangerKp, pre)]))), nonStandard('signature'));
  // another nonce (re-signed): not the entry the relayer recorded
  const renonced = xdr.SorobanAuthorizationEntry.fromXDR(unsigned.toXDR());
  credsOf(renonced).nonce = 12_345n;
  await assert.rejects(submit(await browserSign(renonced.toXDR('base64'), until)), nonStandard('nonce'));
  // the same entry as legacy address credentials (not what was recorded), validly signed
  assert.equal(unsigned.credentials.type, 'sorobanCredentialsAddressV2'); // what the network records
  const legacy = addressEntry('v1', RECIPIENT, credsOf(unsigned).nonce, unsigned.rootInvocation);
  await assert.rejects(submit(await browserSign(legacy.toXDR('base64'), until)), nonStandard('credentials'));
  // nothing above reached the enforcing simulation, nothing was sent
  assert.deepEqual(server.calls.simulate.map((x) => x.mode), ['record']);
  assert.equal(server.calls.send.length, 0);
  // the standard form itself lands
  const ok = await submit(std.toXDR('base64'));
  assert.equal(ok.hash, HASH);
});

test('submitLanding: a signature that expires while waiting is refused after the enforcing simulation', async () => {
  const server = fakeServer();
  const p = await prepareLanding(prepArgs(server));
  const enforce = server.simulateTransaction;
  server.simulateTransaction = async (tx, a, mode) => ({ ...(await enforce(tx, a, mode)), latestLedger: 1061 });
  await assert.rejects(
    submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr: await browserSign(p.recipientEntryXdr) }),
    (e) => e.code === 'Expired' && /1061/.test(e.message),
  );
  assert.equal(server.calls.send.length, 0);
});

test('submitLanding: refreshSequence reloads the relayer sequence for a later submission', async () => {
  const server = fakeServer();
  const p = await prepareLanding(prepArgs(server));
  server.getAccount = async (g) => new Account(g, '5000');
  await submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr: await browserSign(p.recipientEntryXdr), refreshSequence: true, sleep: async () => {} });
  assert.equal(server.calls.send[0].sequence, '5001');
  const again = fakeServer();
  const p2 = await prepareLanding(prepArgs(again));
  again.getAccount = async (g) => new Account(g, '5000');
  await submitLanding({ server: again, relayerKeypair: relayerKp, session: p2.session, signedEntryXdr: await browserSign(p2.recipientEntryXdr), sleep: async () => {} });
  assert.equal(again.calls.send[0].sequence, '4243'); // default: the sequence from prepare
});

// A connection that drops on send: the relayer must look the hash up before sending again,
// and may only ever resend the identical envelope.
function droppingServer({ drops, landedAlready = false }) {
  const server = fakeServer();
  const sent = [];
  const lookups = [];
  let left = drops;
  server.sendTransaction = async (tx) => {
    sent.push(tx.toXDR());
    if (left-- > 0) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    return { status: 'PENDING', hash: hex(tx.hash()) };
  };
  server.getTransaction = async (hash) => {
    lookups.push(hash);
    if (landedAlready || lookups.length > drops) return { status: 'SUCCESS', ledger: 1004, returnValue: landedScVal() };
    return { status: 'NOT_FOUND' };
  };
  return { server, sent, lookups };
}

test('submitLanding: a dropped send is looked up first, then the same envelope is resent', async () => {
  const { server, sent, lookups } = droppingServer({ drops: 1 });
  const p = await prepareLanding(prepArgs(server));
  const r = await submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr: await browserSign(p.recipientEntryXdr), networkRetries: 2, sleep: async () => {} });
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]); // identical bytes, same hash, same sequence
  const hash = hex(new Transaction(sent[0], PASS).hash());
  assert.equal(lookups[0], hash); // looked up before resending
  assert.equal(r.hash, hash);
  assert.equal(r.ledger, 1004);
});

test('submitLanding: a dropped send that already landed is not sent again', async () => {
  const { server, sent } = droppingServer({ drops: 1, landedAlready: true });
  const p = await prepareLanding(prepArgs(server));
  const r = await submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr: await browserSign(p.recipientEntryXdr), networkRetries: 2, sleep: async () => {} });
  assert.equal(sent.length, 1);
  assert.equal(r.ledger, 1004);
});

test('submitLanding: without networkRetries a dropped send throws as before; with them it gives up naming the hash', async () => {
  const a = droppingServer({ drops: 1 });
  const p = await prepareLanding(prepArgs(a.server));
  const signedEntryXdr = await browserSign(p.recipientEntryXdr);
  await assert.rejects(submitLanding({ server: a.server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr }), /socket hang up/);
  assert.equal(a.sent.length, 1);
  const b = droppingServer({ drops: 9 });
  const p2 = await prepareLanding(prepArgs(b.server));
  await assert.rejects(
    submitLanding({ server: b.server, relayerKeypair: relayerKp, session: p2.session, signedEntryXdr: await browserSign(p2.recipientEntryXdr), networkRetries: 2, sleep: async () => {} }),
    (e) => e.code === 'SendUncertain' && /^[0-9a-f]{64}$/.test(e.hash) && e.message.includes(e.hash),
  );
  assert.equal(new Set(b.sent).size, 1); // three sends, one envelope
  assert.equal(b.sent.length, 3);
});

// ------------------------------------------------------------------ per-landing network fee (HS-1), disk-read padding (HS-2)

import { padDiskRead } from '../src/land.mjs';

/** The fee and xlm args a recorded recipient entry carries (root args [relayer, bind, fee, xlm], transfer amount). */
function feeInEntry(entryXdr) {
  const e = xdr.SorobanAuthorizationEntry.fromXdr(entryXdr, 'base64');
  const args = e.rootInvocation.function.contractFn.args;
  const transfer = e.rootInvocation.subInvocations.map((x) => x.function.contractFn).find((c) => c.functionName.toString() === 'transfer');
  return { fee: scValToNative(args[2]), transferAmount: transfer ? scValToNative(transfer.args[2]) : null };
}

test('prepareLanding with a fee function: quote simulation, the fee priced on it, then the entry recorded with exactly that fee', async () => {
  const server = fakeServer({ recordFee: 125_000 });
  const asked = [];
  const p = await prepareLanding(
    prepArgs(server, {
      recentCostStroops: 136_039n, // 1.25 x that (170,049) is above the simulation's estimate: the simulation decides
      fee: ({ networkFeeStroops, parts, latestLedger }) => {
        asked.push({ networkFeeStroops, parts, latestLedger });
        return 1_000_000n + networkFeeStroops; // any pricing: here 0.1 USDC plus the stroops
      },
    }),
  );
  // two recording simulations: the first with the placeholder fee 1, the second with the final fee
  assert.deepEqual(server.calls.simulate.map((c) => c.mode), ['record', 'record']);
  const feeArg = (c) => scValToNative(c.tx.operations[0].func.invokeContract.args[2]);
  assert.deepEqual(server.calls.simulate.map(feeArg), [1n, 1_150_323n]);
  // ceil(125,000 x 1.2) + 100 inclusion + 223 for 1 KB of disk-read padding
  assert.equal(asked.length, 1);
  assert.equal(asked[0].networkFeeStroops, 150_323n);
  assert.deepEqual(asked[0].parts, {
    minResourceFee: 125_000n,
    bufferPercent: 120n,
    bufferedResourceFee: 150_000n,
    inclusionFee: 100n,
    diskReadPadBytes: 1024n,
    diskReadPadFee: 223n,
    simulationEstimate: 150_323n,
    floor: 150_000n, // testnet's, from the passphrase
    recentCost: 136_039n,
    recentSource: 'landing', // prepareLanding's default label for a recent cost it is given
    recentPercent: 125n,
    fromRecent: 170_049n,
    recordingDivisor: 8n,
    fromRecording: 18_791n, // ceil(150,323 / 8)
    ceiling: null,
    basis: 'simulation',
  });
  assert.equal(asked[0].latestLedger, 1000);
  assert.equal(p.fee, 1_150_323n);
  assert.equal(p.networkFeeStroops, 150_323n);
  assert.equal(p.networkFeeParts.minResourceFee, 125_000n);
  assert.equal(p.expect.fee, 1_150_323n);
  assert.equal(p.session.fee, 1_150_323n);
  assert.equal(p.session.networkFeeStroops, 150_323n);
  // the entry to sign says the final fee, in the root args and in the transfer under it
  assert.deepEqual(feeInEntry(p.recipientEntryXdr), { fee: 1_150_323n, transferAmount: 1_150_323n });
  // and it is what a wallet expecting that fee signs
  const signed = await signRecipientEntries([p.recipientEntryXdr], recipientKp, p.validUntilLedger, PASS, p.expect);
  assert.equal(inspectAuthEntry(signed[0]).signed, true);
});

test('prepareLanding with a fee function: a refusal from the pricing stops after the quote; a costlier second simulation is refused', async () => {
  const s1 = fakeServer();
  const tooSmall = Object.assign(new Error('ArrivalTooSmall'), { code: 'ArrivalTooSmall' });
  await assert.rejects(prepareLanding(prepArgs(s1, { fee: () => { throw tooSmall; } })), (e) => e === tooSmall);
  assert.deepEqual(s1.calls.simulate.map((c) => c.mode), ['record']); // nothing recorded to sign
  await assert.rejects(prepareLanding(prepArgs(fakeServer(), { fee: () => -1.5 })), /fee must be an integer/);
  // the second run must fit in the quote it was priced on: quote ceil(100,000 x 1.2) + 323 = 120,323;
  // a 1-stroop rise between the runs is absorbed by the buffer (100,001 + 323 = 100,324 fits) ...
  const s2 = fakeServer({ recordFee: (i) => (i === 0 ? 100_000 : 100_001) });
  assert.equal((await prepareLanding(prepArgs(s2, { fee: () => FEE }))).networkFeeStroops, 120_323n);
  // ... and so is everything up to the quote itself (120,000 + 323)
  const s2b = fakeServer({ recordFee: (i) => (i === 0 ? 100_000 : 120_000) });
  assert.equal((await prepareLanding(prepArgs(s2b, { fee: () => FEE }))).networkFeeStroops, 120_323n);
  // a second run that costs more than the quote is refused (120,001 + 323 = 120,324)
  const s3 = fakeServer({ recordFee: (i) => (i === 0 ? 100_000 : 120_001) });
  await assert.rejects(
    prepareLanding(prepArgs(s3, { fee: () => FEE })),
    (e) =>
      e instanceof LandError && e.code === 'NetworkFeeAboveQuote' && e.stage === 'simulate-record' && e.asked === 120_324n && e.quoted === 120_323n && /120324 stroops, above the quoted 120323/.test(e.message),
  );
  // less is fine
  const s4 = fakeServer({ recordFee: (i) => (i === 0 ? 100_000 : 99_000) });
  assert.equal((await prepareLanding(prepArgs(s4, { fee: () => FEE }))).networkFeeStroops, 120_323n);
  // testnet's shape: both recording runs far above the quote (floor or recent cost); quoted at it, never refused here
  const s5 = fakeServer({ recordFee: (i) => (i === 0 ? 909_249 : 936_789) });
  assert.equal((await prepareLanding(prepArgs(s5, { fee: () => FEE }))).networkFeeStroops, 150_000n);
  const s6 = fakeServer({ recordFee: (i) => (i === 0 ? 909_249 : 936_789) });
  assert.equal((await prepareLanding(prepArgs(s6, { fee: () => FEE, recentCostStroops: 161_831n }))).networkFeeStroops, 202_289n);
});

test('prepareLanding: the floor comes from the network, or is given; the recent cost and ceiling move the quote; an unknown network without a floor is refused before any call', async () => {
  const mainnet = fakeServer();
  const m = await prepareLanding(prepArgs(mainnet, { networkPassphrase: Networks.PUBLIC }));
  assert.equal(m.networkFeeStroops, 500_000n); // the mainnet floor estimate (the recording figure is 1,091,422)
  const given = await prepareLanding(prepArgs(fakeServer(), { networkFeeFloorStroops: 140_000n }));
  assert.deepEqual([given.networkFeeStroops, given.networkFeeParts.floor], [140_000n, 140_000n]);
  // a floor below an eighth of the recording estimate, ceil(1,091,422 / 8): that decides
  const under = await prepareLanding(prepArgs(fakeServer(), { networkFeeFloorStroops: 120_000n }));
  assert.deepEqual([under.networkFeeStroops, under.networkFeeParts.basis], [136_428n, 'recording']);
  const recent = await prepareLanding(prepArgs(fakeServer(), { recentCostStroops: 136_039n }));
  assert.deepEqual([recent.networkFeeStroops, recent.networkFeeParts.basis, recent.session.networkFeeStroops], [170_049n, 'recent', 170_049n]);
  const capped = await prepareLanding(prepArgs(fakeServer(), { recentCostStroops: 190_000n, ceilingStroops: 210_000n }));
  assert.deepEqual([capped.networkFeeStroops, capped.networkFeeParts.basis], [210_000n, 'ceiling']);
  const local = fakeServer();
  await assert.rejects(prepareLanding(prepArgs(local, { networkPassphrase: 'Standalone Network ; February 2017' })), (e) => e instanceof TypeError && /pass networkFeeFloorStroops/.test(e.message));
  assert.equal(local.calls.simulate.length, 0);
  await assert.rejects(prepareLanding(prepArgs(fakeServer(), { networkFeeFloorStroops: 0n })), /above zero/);
  await assert.rejects(prepareLanding(prepArgs(fakeServer(), { recentCostStroops: -1n })), /must not be negative/);
  const withOne = await prepareLanding(prepArgs(fakeServer(), { networkPassphrase: 'Standalone Network ; February 2017', networkFeeFloorStroops: 300_000n }));
  assert.equal(withOne.networkFeeStroops, 300_000n);
});

test('prepareLanding: a re-quote on a measurement (hint) or on what the network asked (asked): ceil(1.25 x it) + 323, no recent cost; zero, negative or both are refused before any call', async () => {
  const hinted = await prepareLanding(prepArgs(fakeServer(), { recentCostStroops: 807_944n, hintResourceFeeStroops: 161_508n }));
  assert.deepEqual([hinted.networkFeeStroops, hinted.networkFeeParts.basis], [202_208n, 'hint']); // ceil(1.25 x 161,508) + 323
  // an upward re-quote: on this landing's own ask, never on the recent cost (even a far higher one)
  const asked = await prepareLanding(prepArgs(fakeServer(), { recentCostStroops: 807_944n, askedResourceFeeStroops: 209_960n }));
  assert.deepEqual([asked.networkFeeStroops, asked.networkFeeParts.basis, asked.networkFeeParts.asked, asked.networkFeeParts.fromAsked], [262_773n, 'asked', 209_960n, 262_773n]);
  // lowered to the ceiling (what a wallet checking the landings accepts) while that still covers the ask
  const ceiled = await prepareLanding(prepArgs(fakeServer(), { askedResourceFeeStroops: 189_677n, ceilingStroops: 210_000n }));
  assert.deepEqual([ceiled.networkFeeStroops, ceiled.networkFeeParts.basis], [210_000n, 'ceiling']);
  const above = await prepareLanding(prepArgs(fakeServer(), { askedResourceFeeStroops: 209_678n, ceilingStroops: 210_000n }));
  assert.deepEqual([above.networkFeeStroops, above.networkFeeParts.basis], [262_421n, 'asked']); // 209,678 + 323 > 210,000
  for (const [k, v] of [['hintResourceFeeStroops', 0n], ['hintResourceFeeStroops', -1n], ['askedResourceFeeStroops', 0n], ['askedResourceFeeStroops', -5n]]) {
    const server = fakeServer();
    await assert.rejects(prepareLanding(prepArgs(server, { [k]: v })), (e) => e instanceof TypeError && /must be above zero/.test(e.message), `${k} ${v}`);
    assert.equal(server.calls.simulate.length, 0);
  }
  await assert.rejects(prepareLanding(prepArgs(fakeServer(), { hintResourceFeeStroops: 1n, askedResourceFeeStroops: 1n })), (e) => e instanceof TypeError && /not both/.test(e.message));
});

test('padDiskRead: +1024 declared disk-read bytes and +223 stroops of resource fee, nothing else changes', () => {
  const footprint = [accountKey(RELAYER), accountKey(RECIPIENT)];
  const sim = {
    _parsed: true,
    latestLedger: 7,
    minResourceFee: '156169',
    transactionData: new SorobanDataBuilder().setResources(14_330_000, 416, 1420).setResourceFee(156_169).setFootprint([], footprint),
  };
  const before = sim.transactionData.build().toXdr('base64');
  const p = padDiskRead(sim);
  const d = p.transactionData.build();
  assert.deepEqual([d.resources.instructions, d.resources.diskReadBytes, d.resources.writeBytes], [14_330_000, 1440, 1420]);
  assert.equal(d.resourceFee, 156_392n);
  assert.equal(p.minResourceFee, '156392');
  assert.deepEqual(d.resources.footprint.readWrite.map((k) => k.toXdr('base64')), footprint.map((k) => k.toXdr('base64')));
  assert.equal(p.latestLedger, 7);
  assert.equal(sim.transactionData.build().toXdr('base64'), before); // the simulation itself is untouched
  assert.equal(padDiskRead(sim, 0), sim);
  assert.equal(padDiskRead(sim, 2048).transactionData.build().resourceFee, 156_169n + 446n);
});

test('testnet shape: record ~909,000 vs enforce ~135,000; prepare quotes the floor of 150,000 and the signed landing goes through under it', async () => {
  const server = fakeServer({ notFoundPolls: 1 });
  const p = await prepareLanding(prepArgs(server, { fee: ({ networkFeeStroops }) => 1_000_000n + networkFeeStroops }));
  assert.equal(p.networkFeeStroops, 150_000n);
  assert.equal(p.networkFeeParts.basis, 'floor');
  assert.equal(p.fee, 1_150_000n); // priced on the quote, not on the recording figure
  const r = await submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr: await browserSign(p.recipientEntryXdr), maxFeeStroops: p.session.networkFeeStroops, sleep: async () => {} });
  assert.equal(r.hash, HASH);
  assert.equal(r.declaredFeeStroops, BigInt(ENFORCE_FEE + 223 + 100)); // what Horizon will show as max_fee
  assert.deepEqual(server.calls.simulate.map((c) => c.mode), ['record', 'record', 'enforce']);
  assert.equal(server.calls.send[0].fee, String(ENFORCE_FEE + 223 + 100)); // 135,552
  assert.equal(server.calls.send[0].toEnvelope().value.tx.ext.sorobanData.resources.diskReadBytes, 3024);
});

test('submitLanding: a real cost above the quote (rent charged inside the landing) is refused before signing, naming what was asked and what to do', async () => {
  // the quote is the 150,000 floor; the signed landing asks 149,678 + 223 padding + 100 = 150,001
  const server = fakeServer({ enforceFee: 149_678 });
  const p = await prepareLanding(prepArgs(server));
  const signedEntryXdr = await browserSign(p.recipientEntryXdr);
  await assert.rejects(
    submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr, maxFeeStroops: p.session.networkFeeStroops, sleep: async () => {} }),
    (e) =>
      e instanceof LandError &&
      e.code === 'NetworkFeeAboveQuote' &&
      e.stage === 'sign' &&
      e.asked === 150_001n &&
      e.quoted === 150_000n &&
      e.latestLedger === 1000 &&
      /the relayer did not sign or submit a transaction/.test(e.message) &&
      /prepare the landing again to re-quote it/.test(e.message) &&
      /stellar contract extend/.test(e.message),
  );
  assert.equal(server.calls.send.length, 0); // refused before signing or sending
  // exactly the quote lands, padded
  const ok = fakeServer({ enforceFee: 149_677 });
  const q = await prepareLanding(prepArgs(ok));
  const r = await submitLanding({ server: ok, relayerKeypair: relayerKp, session: q.session, signedEntryXdr: await browserSign(q.recipientEntryXdr), maxFeeStroops: q.session.networkFeeStroops, sleep: async () => {} });
  assert.equal(r.hash, HASH);
  assert.equal(ok.calls.send[0].fee, '150000');
});

test('a rent rate that jumped since the last landings: quoted from this landing\'s own recording simulation, and it lands under that quote without a re-quote', async () => {
  // testnet's cost model of 2026-12-22 at a rent rate r: recording 123.5 r + 33,900, landing 14.3 r + 33,900
  for (const rate of [9_885, 20_000, 98_850, 1_000_000, 10_000_000, 80_000_000]) {
    const server = fakeServer({ notFoundPolls: 1, recordFee: Math.ceil(123.5 * rate) + 33_900, enforceFee: Math.ceil(14.3 * rate) + 33_900 });
    // the relayer's landings of the last hours, from before the jump
    const p = await prepareLanding(prepArgs(server, { recentCostStroops: 175_622n, ceilingStroops: 263_433n, fee: () => FEE }));
    const r = await submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr: await browserSign(p.recipientEntryXdr), maxFeeStroops: p.session.networkFeeStroops, sleep: async () => {} });
    assert.equal(r.hash, HASH, String(rate));
    assert.ok(p.networkFeeStroops * 100n <= BigInt(server.calls.send[0].fee) * 135n, `${rate}: quoted ${p.networkFeeStroops}, declared ${server.calls.send[0].fee}`);
  }
});

test('submitLanding: a landing that costs more than a transaction can declare is refused as NetworkFeeTooHigh, before anything is signed', async () => {
  const at = async (enforceFee) => {
    const server = fakeServer({ notFoundPolls: 1, recordFee: 40_000_000_000, enforceFee });
    const p = await prepareLanding(prepArgs(server, { fee: () => FEE }));
    assert.deepEqual([p.networkFeeStroops, p.networkFeeParts.basis], [4_294_967_295n, 'limit']);
    const sent = submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr: await browserSign(p.recipientEntryXdr), maxFeeStroops: p.networkFeeStroops, sleep: async () => {} });
    return { server, sent };
  };
  // the fee field is a uint32: 4,294,967,295 = the resource fee + 223 padding + 100
  const most = await at(4_294_966_972);
  assert.equal((await most.sent).hash, HASH);
  assert.equal(most.server.calls.send[0].fee, '4294967295');
  const over = await at(4_294_966_973);
  await assert.rejects(over.sent, (e) => e instanceof LandError && e.stage === 'simulate-enforce' && e.code === 'NetworkFeeTooHigh' && e.asked === 4_294_967_296n);
  assert.equal(over.server.calls.send.length, 0);
});

// ---------------------------------------------------------------- land(): guarded and re-quoted like the relayer path

/** A recipientSign that records each call's context, signing with the recipient key against EXPECT. */
function recordingSigner() {
  const ctxs = [];
  const inner = recipientSignerFromKeypair(recipientKp, { expect: EXPECT, networkPassphrase: PASS });
  const fn = (entries, latestLedger, ctx) => {
    ctxs.push(ctx);
    return inner(entries, latestLedger, ctx);
  };
  return { fn, ctxs };
}

test('land(): the transaction is never signed above its quote; costs that rose are re-quoted from what the network asked, and it lands', async () => {
  // first quote: the floor (150,000); the network asks 160,000 + 323 = 160,323 -> re-quoted on that ask's resource fee at
  // ceil(1.25 x 160,000) + 323 = 200,323; the network now asks 170,323, under it: lands
  const server = fakeServer({ enforceFee: (i) => [160_000, 170_000][i] });
  const signer = recordingSigner();
  const logs = [];
  const r = await land(landArgs(server, { recipientSign: signer.fn, log: (m) => logs.push(m) }));
  assert.equal(r.hash, HASH);
  assert.deepEqual([r.requotes, r.networkFeeStroops, r.declaredFeeStroops], [1, 200_323n, 170_323n]);
  assert.deepEqual(signer.ctxs.map((c) => [c.networkFeeStroops, c.requote]), [[150_000n, 0], [200_323n, 1]]); // signed again for the new quote
  assert.deepEqual(server.calls.simulate.map((c) => c.mode), ['record', 'enforce', 'record', 'enforce']);
  assert.deepEqual(server.calls.send.map((t) => t.fee), ['170323']); // one transaction, under its quote
  assert.ok(logs.some((m) => /asks 160323 stroops, above the quoted 150000; re-quoting \(1\/2\)/.test(m)));
});

test('land(): at most 2 re-quotes, then NetworkFeeAboveQuote with nothing sent; maxRequotes 0 refuses at once', async () => {
  // 150,000 -> asks 160,323 -> 200,323 -> asks 210,323 -> 262,823 -> asks 270,323: refused
  const server = fakeServer({ enforceFee: (i) => [160_000, 210_000, 270_000][i] });
  const signer = recordingSigner();
  await assert.rejects(
    land(landArgs(server, { recipientSign: signer.fn })),
    (e) => e instanceof LandError && e.code === 'NetworkFeeAboveQuote' && e.asked === 270_323n && e.askedResourceFee === 270_000n && e.quoted === 262_823n,
  );
  assert.deepEqual(signer.ctxs.map((c) => c.networkFeeStroops), [150_000n, 200_323n, 262_823n]);
  assert.equal(server.calls.send.length, 0);
  const once = fakeServer({ enforceFee: 160_000 });
  await assert.rejects(land(landArgs(once, { maxRequotes: 0 })), (e) => e instanceof LandError && e.code === 'NetworkFeeAboveQuote' && e.quoted === 150_000n);
  assert.deepEqual(once.calls.simulate.map((c) => c.mode), ['record', 'enforce']);
  assert.equal(once.calls.send.length, 0);
  await assert.rejects(land(landArgs(fakeServer(), { maxRequotes: -1 })), /maxRequotes/);
});

test('land(): the floor and recent cost it is given reach the quote (scripts keep working without them)', async () => {
  const signer = recordingSigner();
  await land(landArgs(fakeServer(), { recipientSign: signer.fn, networkFeeFloorStroops: 140_000n }));
  assert.equal(signer.ctxs[0].networkFeeStroops, 140_000n);
  const recent = recordingSigner();
  await land(landArgs(fakeServer(), { recipientSign: recent.fn, recentCostStroops: 136_039n }));
  assert.equal(recent.ctxs[0].networkFeeStroops, 170_049n);
  // a floor below the landing's cost: re-quoted from what it asked, then lands
  const low = recordingSigner();
  // (a recording simulation of 600,000: an eighth of its estimate, 90,041, is below the floor)
  const r = await land(landArgs(fakeServer({ recordFee: 600_000 }), { recipientSign: low.fn, networkFeeFloorStroops: 100_000n }));
  assert.deepEqual([low.ctxs.map((c) => c.networkFeeStroops), r.requotes], [[100_000n, 169_360n], 1]); // ceil(1.25 x 135,229) + 323
  // an unknown network without a floor: refused before any call
  const local = fakeServer();
  await assert.rejects(land(landArgs(local, { networkPassphrase: 'Standalone Network ; February 2017' })), /pass networkFeeFloorStroops/);
  assert.equal(local.calls.simulate.length, 0);
});

test('submitLanding simulateOnly reports the assembled (padded) resources next to the simulated ones', async () => {
  const server = fakeServer();
  const p = await prepareLanding(prepArgs(server));
  const r = await submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr: await browserSign(p.recipientEntryXdr), simulateOnly: true });
  assert.equal(r.resources.enforce.diskReadBytes, 2000);
  assert.equal(r.resources.assembled.diskReadBytes, 3024);
  assert.equal(r.resources.assembled.resourceFee, String(ENFORCE_FEE + 223));
});

// ------------------------------------------------------------------ Fast-transfer expiry (F1) and Circle's errors by name

/** MESSAGE with expirationBlock (u256 BE at body + 196) set. */
function fastMessage(expiration) {
  const b = buildMessage({ nonce: NONCE, recipient: RECIPIENT, amount6: 5_000_000n });
  let e = BigInt(expiration);
  for (let i = 148 + 196 + 31; i >= 148 + 196; i--) {
    b[i] = Number(e & 0xffn);
    e >>= 8n;
  }
  return hex(b);
}

test('prepareLanding: an expired (or soon expiring) Fast message is refused as MessageExpired before any simulation', async () => {
  // the network is at 1000 and the signature would be valid 60 ledgers: expiring at <= 1060 is refused
  for (const expiration of [900n, 1000n, 1060n]) {
    const server = fakeServer({ latest: 1000 });
    await assert.rejects(prepareLanding(prepArgs(server, { messageHex: fastMessage(expiration) })), (e) => {
      assert.ok(e instanceof LandError);
      assert.deepEqual([e.stage, e.code, e.expirationBlock, e.latestLedger, e.nonce], ['check', 'MessageExpired', expiration, 1000, NONCE]);
      assert.match(e.message, /re-attest/);
      assert.match(e.message, /POST \/v2\/reattest/);
      return true;
    });
    assert.equal(server.calls.simulate.length, 0);
    assert.equal(server.calls.latest, 1);
  }
  // 1061 is still valid when the signature runs out: prepared
  const fine = fakeServer({ latest: 940 });
  const p = await prepareLanding(prepArgs(fine, { messageHex: fastMessage(1061n) }));
  assert.equal(p.recipient, RECIPIENT);
  // ... unless the simulation shows the ledger moved on (1000 + 60 >= 1059)
  await assert.rejects(prepareLanding(prepArgs(fakeServer({ latest: 940 }), { messageHex: fastMessage(1059n) })), (e) => e.code === 'MessageExpired' && e.latestLedger === 1000);
  // a smaller margin, chosen by the caller
  assert.equal((await prepareLanding(prepArgs(fakeServer({ latest: 1000 }), { messageHex: fastMessage(1006n), expiryMargin: 5 }))).recipient, RECIPIENT);
  // Standard messages (expirationBlock 0) need no ledger lookup at all
  const standard = fakeServer();
  await prepareLanding(prepArgs(standard));
  assert.equal(standard.calls.latest, 0);
  // the ledger cannot be read: refused, not guessed
  await assert.rejects(prepareLanding(prepArgs(fakeServer({ latest: new Error('socket hang up') }), { messageHex: fastMessage(5000n) })), (e) => e.code === 'LedgerUnknown');
});

test("Circle's refusals read with their names: MessageExpired, NonceAlreadyUsed, SignerNotAttester", async () => {
  const cases = [
    [{ recordError: 'HostError: Error(Contract, #7117)\n\nEvent log (newest first): ...' }, 'MessageExpired', 7117, /re-attest/],
    [{ recordError: 'HostError: Error(Contract, #6908)' }, 'NonceAlreadyUsed', 6908, /already received/],
    [{ enforceError: 'HostError: Error(Contract, #6002)' }, 'SignerNotAttester', 6002, /attesters/],
    [{ recordError: 'HostError: Error(Contract, #7313)' }, 'InvalidHookVersion', 7313, /Circle #7313/],
  ];
  for (const [opts, code, contractCode, text] of cases) {
    await assert.rejects(land(landArgs(fakeServer(opts))), (e) => {
      assert.ok(e instanceof LandError);
      assert.deepEqual([e.code, e.contractCode, e.circleName], [code, contractCode, code]);
      assert.match(e.message, text);
      assert.ok(!e.message.includes('Contract#'));
      return true;
    });
  }
  // a failed transaction carries the Circle code in its diagnostic events
  const ev = new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: null,
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol('error'), xdr.ScVal.scvError(xdr.ScError.sceContract(6908))], data: xdr.ScVal.scvVoid() })),
    }),
  });
  await assert.rejects(land(landArgs(fakeServer({ txStatus: 'FAILED', failedEvents: [ev] }))), (e) => e.stage === 'failed' && e.code === 'NonceAlreadyUsed' && e.circleName === 'NonceAlreadyUsed');
});

test('submitLanding beforeSend: called once, after the enforcing simulation fits the quote and before signing; a throw sends nothing; never for a refusal, a costlier ask or simulateOnly', async () => {
  const order = [];
  const watched = (opts) => {
    const server = fakeServer(opts);
    const simulate = server.simulateTransaction.bind(server);
    server.simulateTransaction = async (tx, a, mode) => (order.push(`simulate ${mode}`), simulate(tx, a, mode));
    return server;
  };
  // lands: the hook runs once, after the enforcing simulation and before the send
  const server = watched({ notFoundPolls: 1 });
  const p = await prepareLanding(prepArgs(server));
  order.length = 0;
  let calls = 0;
  const r = await submitLanding({ server, relayerKeypair: relayerKp, session: p.session, signedEntryXdr: await browserSign(p.recipientEntryXdr), sleep: async () => {}, beforeSend: async () => (calls++, order.push(`beforeSend (sent ${server.calls.send.length})`)) });
  assert.equal(r.hash, HASH);
  assert.deepEqual([calls, order], [1, ['simulate enforce', 'beforeSend (sent 0)']]);
  // a throw from the hook is thrown as it is; no relayer transaction signed or submitted
  const s2 = watched();
  const p2 = await prepareLanding(prepArgs(s2));
  const stop = Object.assign(new Error('at the limit'), { status: 429 });
  await assert.rejects(submitLanding({ server: s2, relayerKeypair: relayerKp, session: p2.session, signedEntryXdr: await browserSign(p2.recipientEntryXdr), sleep: async () => {}, beforeSend: async () => { throw stop; } }), (e) => e === stop);
  assert.equal(s2.calls.send.length, 0);
  // never called for a refused entry, an ask above the quote, or a simulation only
  const never = () => assert.fail('beforeSend called');
  const s3 = watched();
  const p3 = await prepareLanding(prepArgs(s3));
  await assert.rejects(submitLanding({ server: s3, relayerKeypair: relayerKp, session: p3.session, signedEntryXdr: 'AAAA', beforeSend: never }), (e) => e.code === 'BadEntry');
  const signed3 = await browserSign(p3.recipientEntryXdr);
  await assert.rejects(submitLanding({ server: s3, relayerKeypair: relayerKp, session: p3.session, signedEntryXdr: signed3, maxFeeStroops: 1n, beforeSend: never }), (e) => e.code === 'NetworkFeeAboveQuote');
  const sim = await submitLanding({ server: s3, relayerKeypair: relayerKp, session: p3.session, signedEntryXdr: signed3, simulateOnly: true, beforeSend: never });
  assert.equal(sim.simulated, true);
  assert.equal(s3.calls.send.length, 0);
});
