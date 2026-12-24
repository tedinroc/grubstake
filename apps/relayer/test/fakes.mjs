// Fakes of soroban-rpc and Horizon for the relayer's tests (and for driving the page
// locally without touching testnet). No network.
import { createHash } from 'node:crypto';
import { Account, Address, Keypair, Networks, Operation, SorobanDataBuilder, StrKey, TransactionBuilder, buildAuthorizationEntryPreimage, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import { buildLandOperation } from '../../../packages/sdk/src/land.mjs';
import { buildMessage, hex, parseMessage } from '../../../packages/sdk/src/message.mjs';

const PASS = Networks.TESTNET;
const i128 = (v) => nativeToScVal(BigInt(v), { type: 'i128' });
const addr = (a) => new Address(a).toScVal();

// ---------------------------------------------------------------- fake RPC

export function invocation(contractId, fn, args, subs = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contractId).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: subs,
  });
}

export function landedScVal({ recipient, fee, xlm, minted }) {
  const e = (k, v) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v });
  return xdr.ScVal.scvMap([
    e('account_created', xdr.ScVal.scvBool(true)),
    e('fee', i128(fee)),
    e('minted', i128(minted)),
    e('recipient', addr(recipient)),
    e('xlm', i128(xlm)),
  ]);
}

/**
 * Behaves like soroban-rpc for the landing contract: record/enforce simulation (the
 * enforcing one checks, as the host does, that the recipient's signed invocation is the call the
 * transaction makes, from its own arguments, and the ed25519 signature over the real preimage),
 * send with sequence checks, getTransaction, getLatestLedger. `onLanded(hash, landing, tx, ledger)`
 * sees each success. Resource fees, shaped like testnet's (measured 2026-12-19/20 on the rehearsal
 * instance): a recording simulation declares `recordFee` 909,249 (it charges rent on the
 * recipient's nonce entry as if it lived to the maximum TTL), an enforcing one `enforceFee` 135,229,
 * so the transaction asks 135,229 + 223 padding + 100 = 135,552. Both can be changed in `st`, and either
 * may be a function: `recordFee` of the message being landed; `enforceFee` of how many enforcing
 * simulations ran before (0, 1, ...) and of that message (parseMessage: its sourceDomain, say),
 * for a network whose cost rises between them or
 * a source chain whose Circle entries cost more to read. A simulation with `{ peek: true }` (what a wallet's own
 * measurement through fakePublicRpc does) sees the same network but is not counted or recorded.
 */
export const RECORD_FEE_TESTNET = 909_249;
export const ENFORCE_FEE_TESTNET = 135_229;
/**
 * Every relayer account of the deployment (top-level, landing.relayer, mock_rehearsal.relayer) has its own
 * sequence number (`st.seqs`) and XLM (`st.xlm`, stroops: `relayerXlm`, default 10,000 XLM; each landing
 * takes its fee and its XLM advance). `paced`: as testnet, one pending transaction per source account
 * (another gets TRY_AGAIN_LATER) until `closeLedger()` applies them all and advances the ledger; otherwise
 * a send applies at once. Other accounts (`st.others`, stroops; Friendbot's in tests) can be read and merged
 * into a relayer (accountMerge), as scripts/topup.mjs does. A landing whose recipient signature expired
 * before the ledger it applies in fails (FAILED, `st.expiredOnApply`), as on the network, unless its ledger
 * bounds end before that ledger: then it is dropped, never found and never charged (`st.droppedByBounds`).
 *
 * The sign-first contract (deployments.sign_first, contracts/sign-first/src/lib.rs `land_presigned`) is simulated too, in the
 * contract's own order: #106, #113, #114 (the recipient has the trustline: `st.trustlines`), #108, the recipient's
 * signature over (relayer, fee, xlm, min_arrival) with address credentials V2, a spent nonce, a transfer already received,
 * #109, #112. Once in simulation and again when the transaction applies, which fails then (`st.failedOnApply`, its fee charged).
 */
export function fakeRpc({ deployments, enforceError, sendDrops = 0, onLanded = () => {}, recordFee = RECORD_FEE_TESTNET, enforceFee = ENFORCE_FEE_TESTNET, paced = false, relayerXlm = 10_000_0000000n }) {
  const CIRCLE = deployments.landing;
  const REHEARSAL = deployments.mock_rehearsal;
  const relayers = [...new Set([deployments.relayer, CIRCLE.relayer, REHEARSAL.relayer].filter(Boolean))];
  const st = {
    seqs: new Map(relayers.map((g) => [g, 9000n])),
    xlm: new Map(relayers.map((g) => [g, BigInt(relayerXlm)])),
    others: new Map(),
    pending: new Map(), // source -> [{ tx, hash, apply }]
    latestLedger: 5000,
    txs: new Map(),
    drops: sendDrops,
    recordFee,
    enforceFee,
    addressV2: false,
    enforced: 0,
    paced,
    landed: 0,
    expiredOnApply: 0,
    droppedByBounds: 0,
    exclude: false,
    accounts: new Set(), // existing recipients (land_presigned; none by default: a new G account)
    trustlines: new Set(), // recipients holding the token: set by every landing and delivery, or by the test
    nonces: new Set(), // recipients' nonces spent by deliveries
    received: new Set(), // CCTP nonces minted by deliveries
    failedOnApply: 0,
    failNext: 0, // the next deliveries that fail on the ledger although they passed the simulation
  };
  const calls = { simulate: [], send: [], getAccount: 0, latest: 0, tryAgainLater: 0 };
  const token = (contractId) => ([CIRCLE.contract, deployments.sign_first?.circle?.contract].includes(contractId) ? CIRCLE.usdc_sac : REHEARSAL.test_token_sac);
  /** What land_presigned answers to this call: an error text, or null (it would succeed). `args`: its six arguments. */
  function presignedError(contractId, args, op, ledger) {
    const [fee, xlm, min] = [1, 2, 3].map((i) => scValToNative(args[i]));
    const parsed = parseMessage(scValToNative(args[4]));
    const { recipient } = parsed;
    const contractError = (code) => `HostError: Error(Contract, #${code})\n\nland_presigned`;
    if (fee < 0n || xlm < 0n) return contractError(106);
    if (min <= fee) return contractError(113);
    if (st.trustlines.has(recipient)) return contractError(114);
    if (xlm === 0n && !st.accounts.has(recipient)) return contractError(108);
    const me = addr(recipient);
    const below = [invocation(token(contractId), 'trust', [me])];
    if (fee > 0n) below.push(invocation(token(contractId), 'transfer', [me, args[0], args[1]]));
    const tree = invocation(contractId, 'land_presigned', args.slice(0, 4), below);
    const c = op.auth.find((e) => e.credentials.type === 'sorobanCredentialsAddressV2');
    if (!c || c.rootInvocation.toXDR('base64') !== tree.toXDR('base64')) return 'HostError: Error(Auth, InvalidAction)\n\nthe recipient authorized another invocation than the call require_auth_for_args checks';
    const { nonce, signatureExpirationLedger, signature } = c.credentials.addressV2;
    if (st.nonces.has(`${recipient}:${nonce}`)) return 'HostError: Error(Auth, ExistingValue)\n\nnonce already exists for address';
    if (signatureExpirationLedger < ledger) return 'HostError: Error(Auth, InvalidInput)\n\nsignature has expired';
    const sig = scValToNative(signature)?.[0];
    const payload = createHash('sha256').update(buildAuthorizationEntryPreimage(c, signatureExpirationLedger, PASS).toXDR()).digest();
    if (!sig || StrKey.encodeEd25519PublicKey(sig.public_key) !== recipient || !Keypair.fromPublicKey(recipient).verify(payload, sig.signature)) return 'HostError: Error(Auth, InvalidInput)';
    if (st.received.has(parsed.nonce)) return 'HostError: Error(Contract, #6908)\n\nthe transfer was received before';
    if (parsed.arrival7 <= 0n) return contractError(109);
    if (parsed.arrival7 < min) return contractError(112);
    return null;
  }
  function apply(tx, hash) {
    const source = tx.source;
    // ledger bounds (valid only before maxLedger): past them the network never includes it: no fee, no
    // sequence number used, never found
    const maxLedger = Number(tx.ledgerBounds?.maxLedger ?? 0);
    if (maxLedger && st.latestLedger >= maxLedger) {
      st.droppedByBounds++;
      return;
    }
    st.seqs.set(source, BigInt(tx.sequence));
    const op = tx.operations[0];
    if (op.type === 'accountMerge') {
      const amount = st.others.get(source) ?? 0n;
      st.others.delete(source);
      st.xlm.set(op.destination, (st.xlm.get(op.destination) ?? 0n) + amount - BigInt(tx.fee));
      st.txs.set(hash, { ledger: st.latestLedger, returnValue: null });
      return;
    }
    const call = op.func.invokeContract;
    const parsed = parseMessage(scValToNative(call.args[4]));
    const contractId = Address.fromScAddress(call.contractAddress).toString();
    // the recipient's signature must still be valid in the ledger the transaction applies in (as on the
    // network): a landing sent too late fails, and only its fee is charged
    const signedEntry = op.auth.find((e) => ['sorobanCredentialsAddress', 'sorobanCredentialsAddressV2'].includes(e.credentials.type));
    const signer = signedEntry?.credentials;
    const fields = signer?.type === 'sorobanCredentialsAddressV2' ? signer.addressV2 : signer?.address;
    if (fields && fields.signatureExpirationLedger < st.latestLedger) {
      st.xlm.set(source, (st.xlm.get(source) ?? 0n) - BigInt(tx.fee));
      st.txs.set(hash, { ledger: st.latestLedger, failed: 'the recipient\'s signature expired before the transaction applied' });
      st.expiredOnApply++;
      return;
    }
    const presigned = call.functionName.toString() === 'land_presigned';
    if (presigned) {
      const failed = st.failNext > 0 ? (st.failNext--, 'something the simulation did not see') : presignedError(contractId, call.args, op, st.latestLedger);
      if (failed) {
        st.xlm.set(source, (st.xlm.get(source) ?? 0n) - BigInt(tx.fee));
        st.txs.set(hash, { ledger: st.latestLedger, failed });
        st.failedOnApply++;
        return;
      }
      st.nonces.add(`${parsed.recipient}:${fields.nonce}`);
      st.received.add(parsed.nonce);
    }
    const at = presigned ? 1 : 2; // the fee's place in the arguments, the XLM advance after it
    const landing = { contractId, recipient: parsed.recipient, fee: scValToNative(call.args[at]), xlm: scValToNative(call.args[at + 1]), minted: parsed.arrival7 };
    st.trustlines.add(parsed.recipient);
    st.accounts.add(parsed.recipient);
    st.xlm.set(source, (st.xlm.get(source) ?? 0n) - BigInt(tx.fee) - BigInt(landing.xlm));
    st.txs.set(hash, { ledger: st.latestLedger, returnValue: landedScVal(landing) });
    st.landed++;
    onLanded(hash, landing, tx, st.latestLedger);
  }
  return {
    st,
    calls,
    relayers,
    /**
     * Paced mode: the next ledger closes with every pending transaction in it. While `st.exclude` is set, the
     * ledgers close without them (as when the network is too busy to include them): they stay pending until
     * their ledger bounds end, then they are dropped (never found, nothing charged).
     */
    closeLedger() {
      st.latestLedger += 1;
      const all = [...st.pending.values()].flat();
      st.pending.clear();
      for (const p of all) {
        if (!st.exclude) {
          apply(p.tx, p.hash);
          continue;
        }
        const maxLedger = Number(p.tx.ledgerBounds?.maxLedger ?? 0);
        if (maxLedger && st.latestLedger >= maxLedger) st.droppedByBounds++;
        else st.pending.set(p.tx.source, [...(st.pending.get(p.tx.source) ?? []), p]);
      }
      return all.length;
    },
    async getLatestLedger() {
      calls.latest++;
      return { id: 'fake', sequence: st.latestLedger, protocolVersion: 23 };
    },
    async getAccount(g) {
      calls.getAccount++;
      if (st.seqs.has(g)) return new Account(g, st.seqs.get(g).toString());
      if (st.others.has(g)) return new Account(g, '4294967296');
      throw new Error('Account not found');
    },
    async simulateTransaction(tx, _addl, mode, { peek = false } = {}) {
      if (!peek) calls.simulate.push(mode);
      const op = tx.operations[0];
      const call = op.func.invokeContract;
      const contractId = Address.fromScAddress(call.contractAddress).toString();
      const args = call.args;
      const parsed = parseMessage(scValToNative(args[4]));
      const recipient = parsed.recipient;
      const RELAYER = scValToNative(args[0]); // land(relayer, ...): the relayer account the transaction is from
      const base = { _parsed: true, id: '1', latestLedger: st.latestLedger, events: [] };
      if (!st.seqs.has(RELAYER) || tx.source !== RELAYER) return { ...base, error: 'HostError: Error(Auth, InvalidAction)\n\nthe relayer is not the transaction source or has no account' };
      const presigned = call.functionName.toString() === 'land_presigned';
      const [feeArg, xlmArg] = presigned ? [args[1], args[2]] : [args[2], args[3]];
      const advance = presigned && scValToNative(xlmArg) === 0n ? [] : [invocation(CIRCLE.xlm_sac, 'transfer', [addr(RELAYER), addr(recipient), xlmArg])];
      const relayerEntry = new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        rootInvocation: invocation(contractId, presigned ? 'land_presigned' : 'land', args, advance),
      });
      if (presigned && mode === 'record') return { ...base, error: 'HostError: the relayer never records a land_presigned: the recipient signed before' };
      // The fixture models a new G account. As in the contract, the
      // recipient authorizes no repayment transfer when the fee is zero.
      const recipientCalls = [invocation(token(contractId), 'trust', [addr(recipient)])];
      if (scValToNative(args[2]) > 0n) {
        recipientCalls.push(invocation(token(contractId), 'transfer', [addr(recipient), addr(RELAYER), args[2]]));
      }
      const tree = invocation(contractId, 'land', args.slice(0, 4), recipientCalls);
      if (mode === 'record') {
        const rf = typeof st.recordFee === 'function' ? st.recordFee(parsed) : st.recordFee;
        const c = new xdr.SorobanAddressCredentials({ address: new Address(recipient).toScAddress(), nonce: 77n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() });
        const recipientEntry = new xdr.SorobanAuthorizationEntry({
          credentials: st.addressV2 ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(c) : xdr.SorobanCredentials.sorobanCredentialsAddress(c),
          rootInvocation: tree,
        });
        return {
          ...base,
          transactionData: new SorobanDataBuilder().setResources(3_000_000, 400, 900).setResourceFee(rf),
          minResourceFee: String(rf),
          result: { auth: [relayerEntry, recipientEntry], retval: xdr.ScVal.scvVoid() },
        };
      }
      if (enforceError) return { ...base, error: enforceError };
      // the relayer's own authorization must be exactly the invocation the host records (as on testnet)
      const own = op.auth.filter((e) => e.credentials.type === 'sorobanCredentialsSourceAccount');
      if (own.length !== 1 || own[0].toXDR('base64') !== relayerEntry.toXDR('base64')) {
        return { ...base, error: 'HostError: Error(Auth, InvalidAction)\n\nthe source-account authorization does not match the invocation' };
      }
      if (presigned) {
        const refused = presignedError(contractId, args, op, st.latestLedger + 1);
        if (refused) return { ...base, error: refused };
        const ef = typeof st.enforceFee === 'function' ? st.enforceFee(st.enforced, parsed) : st.enforceFee;
        if (!peek) st.enforced++;
        return {
          ...base,
          transactionData: new SorobanDataBuilder().setResources(3_100_000, 412, 912).setResourceFee(ef),
          minResourceFee: String(ef),
          result: { auth: [], retval: landedScVal({ recipient, fee: scValToNative(feeArg), xlm: scValToNative(xlmArg), minted: parsed.arrival7 }) },
        };
      }
      // check the recipient's signature the way the host would
      const entry = op.auth.find((e) => e.credentials.type === (st.addressV2 ? 'sorobanCredentialsAddressV2' : 'sorobanCredentialsAddress'));
      // the host matches the authorized invocation against the call it makes: the contract's
      // require_auth_for_args((relayer, bind, fee, xlm)) with trust and any repayment transfer under it, all
      // from this transaction's arguments; a signature over any other tree is refused (testnet R1: 0.10
      // submitted, 0.05 signed), however valid the signature
      if (!entry || entry.rootInvocation.toXDR('base64') !== tree.toXDR('base64')) {
        return { ...base, error: 'HostError: Error(Auth, InvalidAction)\n\nthe recipient authorized another invocation than the call require_auth_for_args checks' };
      }
      const c = st.addressV2 ? entry.credentials.addressV2 : entry.credentials.address;
      const preimage = st.addressV2 ? buildAuthorizationEntryPreimage(entry, c.signatureExpirationLedger, PASS) : xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
        new xdr.HashIdPreimageSorobanAuthorization({
          networkId: createHash('sha256').update(PASS).digest(),
          nonce: c.nonce,
          signatureExpirationLedger: c.signatureExpirationLedger,
          invocation: entry.rootInvocation,
        }),
      );
      const sig = scValToNative(c.signature)[0];
      const ok =
        StrKey.encodeEd25519PublicKey(sig.public_key) === recipient &&
        Keypair.fromPublicKey(recipient).verify(createHash('sha256').update(preimage.toXDR()).digest(), sig.signature) &&
        c.signatureExpirationLedger > st.latestLedger;
      if (!ok) return { ...base, error: 'HostError: Error(Auth, InvalidInput)' };
      const ef = typeof st.enforceFee === 'function' ? st.enforceFee(st.enforced, parsed) : st.enforceFee;
      if (!peek) st.enforced++;
      return {
        ...base,
        transactionData: new SorobanDataBuilder().setResources(3_100_000, 412, 912).setResourceFee(ef),
        minResourceFee: String(ef),
        result: { auth: [], retval: landedScVal({ recipient, fee: scValToNative(args[2]), xlm: scValToNative(args[3]), minted: parsed.arrival7 }) },
      };
    },
    async sendTransaction(tx) {
      calls.send.push(tx);
      const hash = hex(tx.hash());
      if (st.drops > 0) {
        st.drops--;
        throw Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' });
      }
      if (st.txs.has(hash)) return { status: 'DUPLICATE', hash };
      const source = tx.source;
      const queued = st.pending.get(source);
      if (queued?.some((p) => p.hash === hash)) return { status: 'DUPLICATE', hash };
      if (queued?.length) {
        calls.tryAgainLater++;
        return { status: 'TRY_AGAIN_LATER', hash };
      }
      const current = st.seqs.get(source) ?? (st.others.has(source) ? 4294967296n : null);
      if (current === null || BigInt(tx.sequence) !== current + 1n) return { status: 'ERROR', hash, errorResult: { result: { type: 'txBadSeq' } } };
      if (st.paced) {
        st.pending.set(source, [{ tx, hash }]);
        return { status: 'PENDING', hash };
      }
      st.latestLedger += 1;
      apply(tx, hash);
      return { status: 'PENDING', hash };
    },
    async getTransaction(hash) {
      const t = st.txs.get(hash);
      const latestLedger = st.latestLedger;
      if (!t) return { status: 'NOT_FOUND', latestLedger };
      if (t.failed) return { status: 'FAILED', ledger: t.ledger, latestLedger, resultXdr: { result: { type: 'txFailed' } } };
      return { status: 'SUCCESS', ledger: t.ledger, latestLedger, returnValue: t.returnValue };
    },
  };
}

// ---------------------------------------------------------------- fake public RPC (JSON-RPC over fetch)

/**
 * The pinned network's public Soroban RPC as the wallet page reaches it (JSON-RPC POSTs through fetch),
 * backed by a fakeRpc: getHealth reports its latest ledger; simulateTransaction decodes the envelope and
 * runs the fake's simulation (enforcing mode checks the recipient's signed invocation against the
 * transaction's arguments and the signature, like the host) as a peek, so the page
 * measures the same network the relayer sees without moving the fake's counters. `down()` makes every
 * call fail like an unreachable host; `cost(fn)` overrides the measured resource fee (fn(fee) -> fee).
 * Records each call as { method, mode, tx (the envelope, base64) } in `calls`.
 */
export function fakePublicRpc(rpc, { url = 'https://soroban-testnet.stellar.org' } = {}) {
  const calls = [];
  let down = false;
  let costFn = null;
  const reply = (body) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }), { status: 200, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (u, init = {}) => {
    if (String(u) !== url) throw new TypeError(`fakePublicRpc: unexpected URL ${u}`);
    if (down) throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND soroban-testnet.stellar.org'), { code: 'ENOTFOUND' }) });
    const req = JSON.parse(init.body);
    calls.push({ method: req.method, mode: req.params?.authMode ?? null, tx: req.params?.transaction ?? null });
    if (req.method === 'getHealth') return reply({ result: { status: 'healthy', latestLedger: rpc.st.latestLedger, oldestLedger: 1, ledgerRetentionWindow: 120960 } });
    if (req.method !== 'simulateTransaction') return reply({ error: { code: -32601, message: 'method not found' } });
    const tx = TransactionBuilder.fromXDR(req.params.transaction, PASS);
    const sim = await rpc.simulateTransaction(tx, undefined, req.params.authMode ?? 'enforce', { peek: true });
    if (sim.error) return reply({ result: { error: sim.error, latestLedger: sim.latestLedger, events: [] } });
    let fee = BigInt(sim.minResourceFee);
    if (costFn) fee = BigInt(costFn(fee));
    return reply({ result: { latestLedger: sim.latestLedger, minResourceFee: String(fee), transactionData: sim.transactionData.build().toXDR('base64'), events: [] } });
  };
  return { url, calls, fetchImpl, down: (on = true) => (down = on), cost: (fn) => (costFn = fn) };
}

// ---------------------------------------------------------------- fake Horizon

export const horizonAccount = (g, { xlm = '1.6000000', lines = [] } = {}) => ({
  id: g,
  account_id: g,
  subentry_count: lines.length,
  num_sponsoring: 0,
  num_sponsored: 0,
  balances: [
    ...lines.map(([assetKey, balance]) => {
      const [asset_code, asset_issuer] = assetKey.split(':');
      return { asset_type: asset_code.length > 4 ? 'credit_alphanum12' : 'credit_alphanum4', asset_code, asset_issuer, balance, limit: '922337203685.4775807', is_authorized: true, selling_liabilities: '0.0000000' };
    }),
    { asset_type: 'native', balance: xlm, selling_liabilities: '0.0000000' },
  ],
});

/**
 * A Horizon transaction record for a built transaction (the fields history.mjs reads, shaped as
 * testnet Horizon returns them): successful, source and fee account, max_fee = the envelope's fee,
 * created_at `createdAt` (ISO; default: now).
 */
let pagingSeq = 27_201_827_476_881_408n;
export function horizonTxRecord(tx, { ledger, feeCharged, successful = true, pagingToken, createdAt } = {}) {
  pagingSeq += 4096n;
  return {
    hash: hex(tx.hash()),
    ledger,
    successful,
    source_account: tx.source,
    fee_account: tx.source,
    max_fee: String(tx.fee),
    fee_charged: String(feeCharged ?? Math.floor(Number(tx.fee) * 0.86)),
    operation_count: tx.operations.length,
    envelope_xdr: tx.toEnvelope().toXDR('base64'),
    paging_token: pagingToken ?? String(pagingSeq),
    created_at: createdAt ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
}

/**
 * A successful landing by `relayer` on `contract` that declared `maxFee`, as Horizon lists it, of a
 * message from CCTP `sourceDomain` (default 6, Base Sepolia), created at `createdAt` (default now).
 * `fn` 'land_presigned': a delivery of the sign-first contract (without the recipient's entry); any other `fn`, and
 * `extraOps`, make records that are not landings (another function, more operations).
 */
export function landingRecord({ relayer, contract, maxFee, ledger, recipient, fn = 'land', extraOps = 0, successful = true, passphrase = PASS, source = relayer, sourceDomain = 6, createdAt }) {
  const to = recipient ?? Keypair.random().publicKey();
  const msg = buildMessage({ nonce: hex(Keypair.random().rawPublicKey()), recipient: to, sourceDomain });
  let op = buildLandOperation({ contractId: contract, relayer, bindHex: '11'.repeat(32), fee: 1n, xlm: 16_000_000n, messageHex: hex(msg), attestationHex: 'aa' });
  if (fn !== 'land') {
    op = Operation.invokeHostFunction({
      func: xdr.HostFunction.hostFunctionTypeInvokeContract(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(contract).toScAddress(),
          functionName: fn,
          args: fn === 'land_presigned' ? [addr(relayer), i128(1n), i128(16_000_000n), i128(2n), nativeToScVal(Buffer.from(msg), { type: 'bytes' }), nativeToScVal(Buffer.from('aa', 'hex'), { type: 'bytes' })] : [],
        }),
      ),
      auth: [],
    });
  }
  const ops = 1 + extraOps;
  const b = new TransactionBuilder(new Account(source, '100'), { fee: String(BigInt(maxFee) / BigInt(ops)), networkPassphrase: passphrase }).addOperation(op);
  for (let i = 0; i < extraOps; i++) b.addOperation(Operation.bumpSequence({ bumpTo: '1' }));
  const tx = b.setTimeout(0).build();
  return horizonTxRecord(tx, { ledger, successful, createdAt });
}

/**
 * Testnet Horizon for the relayer and the page: accounts, effects, an account's transactions and the
 * latest closed ledger (`latestLedger`, a number or a function, default 5000, the fake RPC's start).
 */
export function fakeHorizon({ latestLedger = 5000, account = null, friendbot = null } = {}) {
  const accounts = new Map();
  const effects = new Map();
  const transactions = new Map(); // G -> records, newest first
  const calls = [];
  let failNext = 0;
  let failTransactions = false;
  let failLedgers = false;
  let ledger = latestLedger;
  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url) => {
    calls.push(url);
    if (failNext > 0) {
      failNext--;
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
    }
    const u = new URL(url);
    let m;
    if (u.hostname === 'friendbot.stellar.org') {
      // `friendbot(g)`: creates the account (tests: in the fake RPC and here)
      if (!friendbot) return reply(404, {});
      await friendbot(u.searchParams.get('addr'));
      return reply(200, { successful: true });
    }
    if (u.pathname === '/ledgers') {
      if (failLedgers) throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }) });
      const seq = typeof ledger === 'function' ? ledger() : ledger;
      return reply(200, { _embedded: { records: [{ id: 'x', sequence: seq, closed_at: '2026-12-19T23:00:00Z' }] } });
    }
    if ((m = /^\/accounts\/(G[A-Z2-7]{55})\/transactions$/.exec(u.pathname))) {
      if (failTransactions) throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }) });
      const all = transactions.get(m[1]);
      if (!all && !accounts.has(m[1])) return reply(404, { status: 404, title: 'Resource Missing' });
      const limit = Number(u.searchParams.get('limit') ?? 10);
      const cursor = u.searchParams.get('cursor');
      const after = (all ?? []).filter((r) => cursor === null || BigInt(r.paging_token) < BigInt(cursor));
      return reply(200, { _embedded: { records: after.slice(0, limit) } });
    }
    if ((m = /^\/accounts\/(G[A-Z2-7]{55})$/.exec(u.pathname))) {
      const a = account?.(m[1]) ?? accounts.get(m[1]); // `account(g)`: live accounts (a fake RPC's), else the map
      return a ? reply(200, a) : reply(404, { status: 404, title: 'Resource Missing' });
    }
    if ((m = /^\/transactions\/([0-9a-f]{64})\/effects$/.exec(u.pathname))) {
      const e = effects.get(m[1]);
      return e ? reply(200, { _embedded: { records: e } }) : reply(404, { status: 404 });
    }
    return reply(404, {});
  };
  /** Adds a transaction record to the list of its source account, and of `others` it touched (newest first, by ledger). */
  const addTx = (record, others = []) => {
    for (const g of new Set([record.source_account, ...others])) {
      const list = transactions.get(g) ?? [];
      list.push(record);
      list.sort((a, b) => b.ledger - a.ledger || (BigInt(b.paging_token) > BigInt(a.paging_token) ? 1 : -1));
      transactions.set(g, list);
    }
  };
  return {
    accounts,
    effects,
    transactions,
    addTx,
    calls,
    fetchImpl,
    failTimes: (n) => (failNext = n),
    failTransactions: (on = true) => (failTransactions = on),
    failLedgers: (on = true) => (failLedgers = on),
    setLatestLedger: (v) => (ledger = v),
  };
}

/** The Horizon effects a landing produces (shape and order as Horizon returned them on testnet). */
export function landingEffects({ recipient, relayer, asset, xlm, minted, fee }) {
  const [asset_code, asset_issuer] = asset.split(':');
  const t = { asset_type: asset_code.length > 4 ? 'credit_alphanum12' : 'credit_alphanum4', asset_code, asset_issuer };
  const a7 = (v) => {
    const n = BigInt(v);
    return `${n / 10_000_000n}.${(n % 10_000_000n).toString().padStart(7, '0')}`;
  };
  return [
    { account: relayer, type: 'account_debited', asset_type: 'native', amount: a7(xlm) },
    { account: recipient, type: 'account_credited', asset_type: 'native', amount: a7(xlm) },
    { account: recipient, type: 'account_credited', ...t, amount: a7(minted) },
    { account: recipient, type: 'account_debited', ...t, amount: a7(fee) },
    { account: relayer, type: 'account_credited', ...t, amount: a7(fee) },
    { account: recipient, type: 'trustline_created', ...t, limit: '922337203685.4775807' },
    { account: recipient, type: 'account_created', starting_balance: a7(xlm) },
  ];
}
