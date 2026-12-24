// TESTS ONLY. A made-up Stellar testnet, Base Sepolia and Circle for scripts/sign-first-run.mjs: accounts, keys, attesters,
// ledgers and burns that never existed, on a clock that only moves when somebody waits. Its records have the shape of the
// real ones, so a whole archived run can be made and checked without a network. Nothing made here belongs in docs/evidence.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getPublicKey, sign } from '@noble/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { Account, Address, SorobanDataBuilder, StrKey, scValToNative, xdr } from '@stellar/stellar-sdk';
import { PINNED } from '../../apps/web/deployment.mjs';
import { evmKey } from '../../apps/relayer/practice.mjs';
import { decodeBurn, decodeTx } from '../../apps/relayer/test/fake-base.mjs';
import { horizonAccount, horizonTxRecord, landedScVal, landingEffects } from '../../apps/relayer/test/fakes.mjs';
import { AMOUNT_OFF, EXPIRATION_OFF, FEE_EXECUTED_OFF, MAX_FEE_OFF, MESSAGE_SENDER_OFF, NONCE_OFF, STRKEY_OFF, hex, parseMessage, toBytes } from '../../packages/sdk/src/message.mjs';
import { decimal7 } from '../../packages/sdk/src/receipt.mjs';
import { HEADER_FIELDS, MESSAGE_TRANSMITTER_V2, headerHash } from '../probe/burn-check.mjs';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
/** A key for tests: the hash of what it is for. */
const madeUpKey = (what) => sha256(`made up for tests: ${what}`);
const ATTESTER_KEYS = ['attester one', 'attester two'].map((x) => toBytes(madeUpKey(x)));
/** The addresses of the made-up attesters. */
export const MADE_UP_ATTESTERS = ATTESTER_KEYS.map((k) => hex(keccak_256(getPublicKey(k, false).subarray(1)).subarray(12)));
export const MADE_UP_BURNER = madeUpKey('burner');
export const MADE_UP_CONTRACT = StrKey.encodeContract(toBytes(madeUpKey('contract')));
/** A real message (the 0.09 USDC deposit): every field the route fixes is in it. */
const REAL_MESSAGE = readFileSync(new URL('./fixtures/sign-first-small/message.hex', import.meta.url), 'utf8').trim();
const PIN = PINNED.instances.circle;
const TRANSMITTER = 'CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY';
const LEDGER_MS = 5000;
const FAST_LIFE = 17_280;

const word = (n) => toBytes(BigInt(n).toString(16).padStart(64, '0'));
const q = (n) => `0x${BigInt(n).toString(16)}`;
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Two 65-byte signatures over a message, as Circle's attesters give them. */
export function attest(message, keys = ATTESTER_KEYS) {
  return keys.map((k) => {
    const s = sign(keccak_256(toBytes(message)), k, { prehash: false, format: 'recovered' });
    return hex(s.subarray(1)) + (27 + s[0]).toString(16);
  }).join('');
}

/**
 * `dir`: a scratch folder. Returns what makeRun takes ({ server, fetchImpl, now, sleep, env, burnerKeyFile, ... }) and
 * `st`, where a test can change what happens: `st.loseSends` (the next sends get no answer, though they arrive),
 * `st.swallow` (the next sends never reach a ledger), `st.oddFailures` (the next calls run out of their resources),
 * `st.badWord` (Circle's next attestations are not its attesters'), `st.loseReattests` (the next requests for a new one get
 * no answer, though they arrive), `st.finalWord` (a new attestation has no last ledger, as one made after finality), `st.wei`
 * (the burner's ETH), `st.forget` (hashes the RPC has dropped).
 */
export function madeUpNetwork(dir, { wasmSha256, start = Date.UTC(2027, 0, 2, 9, 0, 0), firstLedger = 7_000_000 } = {}) {
  // the SDK builds a transaction's time bounds from Date, so Date itself is the clock
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: start });
  const later = (ms) => mock.timers.setTime(Date.now() + ms);
  const st = { sent: [], applied: [], friendbot: [], loseSends: 0, swallow: 0, oddFailures: 0, reattested: [], simulated: 0, usdc6: 5_000_000n, wei: 10n ** 16n, badWord: 0, loseReattests: 0, finalWord: false, forget: new Set() };
  const accounts = new Map(); // G -> { seq, xlm }
  const lines = new Map(); // G -> balance7
  const nonces = new Set();
  const received = new Set();
  const txs = new Map();
  const effects = new Map();
  const [code, issuer] = PIN.asset.split(':');
  const asset = { credit_alphanum4: { asset_code: code, issuer } };
  const ledgerAt = (ms) => firstLedger + Math.floor((ms - start) / LEDGER_MS);
  const closeOf = (ledger) => Math.floor((start + (ledger - firstLedger) * LEDGER_MS) / 1000);
  const latest = () => ledgerAt(Date.now());

  // ---------------------------------------------------------------- Stellar
  const transferEvent = (contract, from, to, amount) => ({ ext: 'v0', contract_id: contract, type: 'contract', body: { v0: { topics: [{ symbol: 'transfer' }, { address: from }, { address: to }, { string: contract === PIN.xlmSac ? 'native' : PIN.asset }], data: { i128: String(amount) } } } });
  const errorEvent = (contract, error, text) => ({ ext: 'v0', contract_id: contract, type: 'diagnostic', body: { v0: { topics: [{ symbol: 'error' }, { error }], data: { string: text } } } });
  const entry = (data) => ({ last_modified_ledger_seq: 1, data, ext: 'v0' });
  const accountEntry = (g, balance, subentries) => entry({ account: { account_id: g, balance: String(balance), seq_num: '1', num_sub_entries: subentries, inflation_dest: null, flags: 0, home_domain: '', thresholds: '01000000', signers: [], ext: 'v0' } });
  const lineEntry = (g, balance) => entry({ trustline: { account_id: g, asset, balance: String(balance), limit: '9223372036854775807', flags: 1, ext: 'v0' } });

  /** What a call does: { refused: { error, events } } or { changes, events, returnValue, effects, apply }. */
  function outcome(tx, ledger) {
    const op = tx.operations[0];
    if (op.type === 'changeTrust') return { classic: true, apply: () => lines.set(tx.source, 0n) };
    const call = op.func.invokeContract;
    const contract = Address.fromScAddress(call.contractAddress).toString();
    const refuse = (by, error, text, events = []) => ({ refused: { error, by, events: [...events, errorEvent(by, error, text)] } });
    const presigned = call.functionName.toString() === 'land_presigned';
    const args = call.args.map((v) => scValToNative(v));
    const [message, attestation] = args.slice(-2).map((b) => hex(b));
    const m = parseMessage(message);
    const mint = () => {
      if (attestation !== attest(message)) return refuse(TRANSMITTER, { contract: 6002 }, 'made-up network');
      if (received.has(m.nonce)) return refuse(TRANSMITTER, { contract: 6908 }, 'made-up network');
      if (m.expirationBlock && BigInt(ledger) >= m.expirationBlock) return refuse(TRANSMITTER, { contract: 6907 }, 'made-up network');
      return null;
    };
    const arrived = transferEvent(PIN.token, PIN.forwarder, m.recipient, m.arrival7);
    if (!presigned) {
      if (!lines.has(m.recipient)) return refuse(PIN.token, { contract: 13 }, 'trustline entry is missing for account');
      const held = lines.get(m.recipient);
      return mint() ?? {
        changes: [{ state: lineEntry(m.recipient, held) }, { updated: lineEntry(m.recipient, held + m.arrival7) }], events: [arrived], returnValue: xdr.ScVal.scvVoid(),
        effects: [{ account: m.recipient, type: 'account_credited', asset_type: 'credit_alphanum4', asset_code: code, asset_issuer: issuer, amount: decimal7(m.arrival7) }],
        apply: () => { received.add(m.nonce); lines.set(m.recipient, held + m.arrival7); },
      };
    }
    const [relayer, fee, xlm, min] = args;
    if (min <= fee) return refuse(contract, { contract: 113 }, 'escalating Ok(ScErrorType::Contract) frame-exit to Err');
    if (lines.has(m.recipient)) return refuse(contract, { contract: 114 }, 'escalating Ok(ScErrorType::Contract) frame-exit to Err');
    const advanced = transferEvent(PIN.xlmSac, relayer, m.recipient, xlm);
    const signed = op.auth?.find((e) => e.credentials.type === 'sorobanCredentialsAddressV2');
    if (signed) {
      const terms = signed.rootInvocation.function.contractFn.args.map((v) => scValToNative(v));
      const { nonce, signatureExpirationLedger } = signed.credentials.addressV2;
      if (String(terms) !== String([relayer, fee, xlm, min])) return refuse(contract, { auth: 'invalid_action' }, 'Unauthorized function call for address', [advanced]);
      if (nonces.has(String(nonce))) return refuse(contract, { auth: 'existing_value' }, 'nonce already exists for address');
      if (signatureExpirationLedger < ledger) return refuse(contract, { auth: 'invalid_input' }, 'signature has expired');
    }
    const no = mint();
    if (no) return no;
    if (m.arrival7 < min) return refuse(contract, { contract: 112 }, 'escalating Ok(ScErrorType::Contract) frame-exit to Err', [advanced, arrived]);
    const mine = accounts.get(relayer);
    const line = lines.get(relayer);
    const landed = { recipient: m.recipient, relayer, fee, xlm, minted: m.arrival7 };
    return {
      changes: [
        { created: accountEntry(m.recipient, xlm, 1) }, { created: lineEntry(m.recipient, m.arrival7 - fee) },
        { state: accountEntry(relayer, mine.xlm, 1) }, { updated: accountEntry(relayer, mine.xlm - xlm, 1) }, { state: lineEntry(relayer, line) }, { updated: lineEntry(relayer, line + fee) },
      ],
      events: [advanced, arrived, transferEvent(PIN.token, m.recipient, relayer, fee), { ext: 'v0', contract_id: contract, type: 'contract', body: { v0: { topics: [{ symbol: 'landed' }, { address: m.recipient }, { bytes: m.nonce }], data: 'void' } } }],
      returnValue: landedScVal(landed), effects: landingEffects({ ...landed, asset: PIN.asset }),
      apply: () => { received.add(m.nonce); nonces.add(String(signed.credentials.addressV2.nonce)); accounts.set(m.recipient, { seq: 1n, xlm }); lines.set(m.recipient, m.arrival7 - fee); mine.xlm -= xlm; lines.set(relayer, line + fee); },
    };
  }

  /** The nonce of a signed entry has to be in the footprint, as the host demands. */
  function footprintLacks(tx) {
    const signed = tx.operations[0].auth?.find((e) => e.credentials.type === 'sorobanCredentialsAddressV2');
    if (!signed) return false;
    const { readWrite } = tx.toEnvelope().v1.tx.ext.sorobanData.resources.footprint;
    const mine = String(signed.credentials.addressV2.nonce);
    return !readWrite.some((k) => k.type === 'contractData' && k.contractData.key.type === 'scvLedgerKeyNonce' && String(k.contractData.key.nonceKey.nonce) === mine);
  }

  function apply(tx, hash) {
    const ledger = latest() + 1;
    accounts.get(tx.source).seq = BigInt(tx.sequence);
    let r = outcome(tx, ledger);
    if (!r.classic && footprintLacks(tx)) r = { refused: { events: [errorEvent(null, { storage: 'exceeded_limit' }, 'trying to access contract data key outside of the footprint')] } };
    let trapped = 'trapped';
    if (st.oddFailures > 0) {
      st.oddFailures--;
      trapped = 'resource_limit_exceeded';
      r = { refused: { events: [errorEvent(null, { budget: 'exceeded_limit' }, 'operation instructions exceeds amount specified')] } };
    }
    const diagnostics = (r.refused ? r.refused.events : []).map((event) => ({ in_successful_contract_call: false, event }));
    const events = r.events ?? [];
    const success = !r.refused;
    let inner;
    if (r.classic) inner = { change_trust: 'success' };
    else if (!success) inner = { invoke_host_function: trapped };
    else inner = { invoke_host_function: { success: sha256(new xdr.InvokeHostFunctionSuccessPreImage({ returnValue: r.returnValue, events: events.map((e) => xdr.ContractEvent.fromJson(e)) }).toXDR()) } };
    const charged = Math.ceil(Number(tx.fee) * 0.8);
    const result = xdr.TransactionResult.fromJson({ fee_charged: String(charged), result: { [success ? 'tx_success' : 'tx_failed']: [{ op_inner: inner }] }, ext: 'v0' });
    const meta = xdr.TransactionMeta.fromJson({ v4: {
      ext: 'v0', tx_changes_before: [], operations: success ? [{ ext: 'v0', changes: r.changes ?? [], events }] : [], tx_changes_after: [],
      soroban_meta: r.classic ? null : { ext: 'v0', return_value: success ? r.returnValue.toJson() : null }, events: [], diagnostic_events: diagnostics,
    } });
    if (success) r.apply();
    const createdAt = closeOf(ledger);
    txs.set(hash, {
      ledger, createdAt, status: success ? 'SUCCESS' : 'FAILED', returnValue: success ? r.returnValue : undefined, tx, result, charged,
      raw: { status: success ? 'SUCCESS' : 'FAILED', txHash: hash, applicationOrder: 1, feeBump: false, envelopeXdr: tx.toEnvelope().toXDR('base64'), resultXdr: result.toXDR('base64'), resultMetaXdr: meta.toXDR('base64'), ...(diagnostics.length ? { diagnosticEventsXdr: diagnostics.map((e) => xdr.DiagnosticEvent.fromJson(e).toXDR('base64')) } : {}), ledger, createdAt: String(createdAt) },
    });
    effects.set(hash, r.effects ?? []);
    st.applied.push(hash);
  }

  const known = () => ({ latestLedger: latest(), latestLedgerCloseTime: String(closeOf(latest())), oldestLedger: firstLedger - 100_000, oldestLedgerCloseTime: String(closeOf(firstLedger - 100_000)) });
  const found = (hash) => (txs.has(hash) && !st.forget.has(hash) && txs.get(hash).ledger <= latest() ? txs.get(hash) : null);
  const broken = () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }); };
  const server = {
    getLatestLedger: async () => ({ sequence: latest() }),
    async getAccount(g) {
      if (!accounts.has(g)) throw new Error(`Account not found: ${g}`);
      return new Account(g, String(accounts.get(g).seq));
    },
    async simulateTransaction(tx, _resources, mode) {
      st.simulated++;
      const base = { _parsed: true, id: '1', latestLedger: latest(), events: [] };
      const r = outcome(tx, latest() + 1);
      if (r.refused) return { ...base, error: `HostError: Error(${Object.entries(r.refused.error).map(([k, v]) => (k === 'contract' ? `Contract, #${v}` : `Auth, ${{ invalid_action: 'InvalidAction', existing_value: 'ExistingValue', invalid_input: 'InvalidInput' }[v]}`))})\n\nmade-up network` };
      const op = tx.operations[0];
      const codeKey = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmSha256, 'hex') }));
      const recipient = parseMessage(scValToNative(op.func.invokeContract.args.at(-2))).recipient;
      const signed = op.auth?.find((e) => e.credentials.type === 'sorobanCredentialsAddressV2');
      const nonceKey = (nonce) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract: new Address(recipient).toScAddress(), key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce })), durability: xdr.ContractDataDurability.temporary }));
      const nonce = signed ? [nonceKey(signed.credentials.addressV2.nonce)] : mode === 'record' ? [nonceKey(77n)] : [];
      return { ...base, transactionData: new SorobanDataBuilder().setFootprint([codeKey], nonce).setResources(4_000_000, 4000, 2000).setResourceFee(60_000n), minResourceFee: '60000', result: { auth: op.auth ?? [], retval: xdr.ScVal.scvVoid() } };
    },
    async sendTransaction(tx) {
      const hash = hex(tx.hash());
      st.sent.push(hash);
      if (st.swallow > 0) {
        st.swallow--;
        return { status: 'PENDING', hash };
      }
      const again = txs.has(hash);
      if (!again && BigInt(tx.sequence) !== accounts.get(tx.source).seq + 1n) return { status: 'ERROR', hash, errorResult: xdr.TransactionResult.fromJson({ fee_charged: '0', result: 'tx_bad_seq', ext: 'v0' }) };
      if (!again && Number(tx.timeBounds.maxTime) >= closeOf(latest() + 1)) apply(tx, hash);
      if (st.loseSends > 0) {
        st.loseSends--;
        broken();
      }
      return { status: again ? 'DUPLICATE' : 'PENDING', hash };
    },
    async getTransaction(hash) {
      const x = found(hash);
      if (!x) return { ...known(), status: 'NOT_FOUND', txHash: hash };
      return { ...known(), status: x.status, txHash: hash, ledger: x.ledger, createdAt: x.createdAt, resultXdr: x.result, returnValue: x.returnValue, diagnosticEventsXdr: (x.raw.diagnosticEventsXdr ?? []).map((e) => xdr.DiagnosticEvent.fromXDR(e, 'base64')) };
    },
    async _getTransaction(hash) {
      const x = found(hash);
      return x ? { ...known(), ...x.raw } : { ...known(), status: 'NOT_FOUND', txHash: hash };
    },
  };

  // ---------------------------------------------------------------- Base Sepolia and Circle
  mkdirSync(join(dir, 'bin'), { recursive: true });
  const script = (name, body) => { writeFileSync(join(dir, 'bin', name), `#!/bin/sh\n${body}\n`); chmodSync(join(dir, 'bin', name), 0o755); };
  const cast = `exec '${process.execPath}' '${fileURLToPath(new URL('./made-up-cast.mjs', import.meta.url))}'`;
  script('cast', `${cast} "$@"`);
  script('burn', `${cast} burn`);
  const fastFee = (bps) => script('curl', `echo '[{"finalityThreshold":1000,"minimumFee":${bps}},{"finalityThreshold":2000,"minimumFee":0}]'`);
  fastFee(1.3);
  const burnerKeyFile = join(dir, 'made-up-burner.secret');
  writeFileSync(burnerKeyFile, `0x${MADE_UP_BURNER}\n`, { mode: 0o600 });
  const burner = evmKey(MADE_UP_BURNER, 'a test').address.toLowerCase();
  const chain = () => (existsSync(join(dir, 'chain.json')) ? JSON.parse(readFileSync(join(dir, 'chain.json'), 'utf8')).published : {});
  const mined = new Map();

  /** The burn, in a block of the moment somebody first asks for it, with the message it sent. */
  function burnOf(hash) {
    if (mined.has(hash)) return mined.get(hash);
    const raw = chain()[hash]?.raw;
    if (!raw) return null;
    later(2000); // the next block
    const tx = decodeTx(raw);
    const b = decodeBurn(tx.data);
    const message = toBytes(REAL_MESSAGE);
    for (const [at, v] of [[AMOUNT_OFF, b.amount6], [MAX_FEE_OFF, b.maxFee6], [MESSAGE_SENDER_OFF, burner], [NONCE_OFF, 0], [FEE_EXECUTED_OFF, 0], [EXPIRATION_OFF, 0]]) message.set(word(v), at);
    message.set(new TextEncoder().encode(b.recipient), STRKEY_OFF);
    message.set(new Uint8Array(4), 144); // the finality it was attested at
    const number = 70_000_000 + mined.size;
    const block = Object.fromEntries(HEADER_FIELDS.map((f) => [f, `0x${sha256(`made up ${f} ${number}`)}`]));
    Object.assign(block, { miner: `0x${'11'.repeat(20)}`, logsBloom: `0x${'00'.repeat(256)}`, nonce: '0x0000000000000000', extraData: '0x01', number: q(number), timestamp: q(Math.floor(Date.now() / 1000)) });
    for (const f of ['difficulty', 'gasLimit', 'gasUsed', 'baseFeePerGas', 'blobGasUsed', 'excessBlobGas']) block[f] = q(f === 'difficulty' ? 0 : 5_000_000);
    block.hash = headerHash(block);
    const place = { blockHash: block.hash, blockNumber: block.number };
    const data = hex(Uint8Array.of(...word(32), ...word(message.length), ...message, ...new Uint8Array(16)));
    const x = {
      block, message,
      transaction: { type: '0x2', chainId: q(tx.chainId), nonce: q(tx.nonce), gas: q(tx.gasLimit), maxFeePerGas: q(tx.maxFeePerGas), maxPriorityFeePerGas: q(tx.maxPriorityFeePerGas), to: tx.to.toLowerCase(), value: '0x0', accessList: [], input: tx.data, ...signatureOf(raw), hash, from: burner, ...place },
      receipt: { type: '0x2', status: '0x1', transactionHash: hash, from: burner, ...place, logs: [{ address: MESSAGE_TRANSMITTER_V2, topics: [`0x${hex(keccak_256(new TextEncoder().encode('MessageSent(bytes)')))}`], data: `0x${data}` }] },
    };
    mined.set(hash, x);
    return x;
  }
  /** Circle's answer for a burn: the four fields it fills in, and the attesters' signatures. */
  function attested(hash) {
    const x = burnOf(hash);
    if (!x) return null;
    if (!x.attested) {
      const message = x.message.slice();
      const m = parseMessage(message);
      message.set(toBytes(sha256(`made-up nonce ${hash}`)), NONCE_OFF);
      message.set([0, 0, 3, 232], 144);
      message.set(word((m.amount6 * 13n + 99_999n) / 100_000n), FEE_EXECUTED_OFF);
      message.set(word(latest() + FAST_LIFE), EXPIRATION_OFF);
      x.attested = hex(message);
    }
    const keys = st.badWord > 0 ? [toBytes(madeUpKey('nobody')), ATTESTER_KEYS[1]] : ATTESTER_KEYS;
    if (st.badWord > 0) st.badWord--;
    return { status: 'complete', message: `0x${x.attested}`, attestation: `0x${attest(x.attested, keys)}`, cctpVersion: 2 };
  }
  const byNonce = (nonce) => [...mined.values()].find((x) => x.attested && parseMessage(x.attested).nonce === nonce);

  async function fetchImpl(url, init = {}) {
    const u = new URL(url);
    if (u.hostname === 'friendbot.stellar.org') {
      const g = u.searchParams.get('addr');
      st.friendbot.push(g);
      accounts.set(g, { seq: BigInt(latest()) << 32n, xlm: 100_000_000_000n });
      return reply(200, { successful: true });
    }
    if (u.pathname.endsWith('/order_book')) return reply(200, { bids: [{ price: '0.1195000' }], asks: [{ price: '0.1196000' }] });
    if (u.hostname === 'horizon-testnet.stellar.org') {
      const [, kind, id, more] = u.pathname.split('/');
      if (kind === 'ledgers') return reply(200, { _embedded: { records: [{ sequence: latest(), closed_at: new Date().toISOString() }] } });
      if (kind === 'accounts' && more === 'transactions') return reply(200, { _embedded: { records: [] } });
      if (kind === 'accounts') return accounts.has(id) ? reply(200, { ...horizonAccount(id), sequence: String(accounts.get(id).seq) }) : reply(404, { status: 404, title: 'Resource Missing' });
      const x = kind === 'transactions' ? found(id) : null;
      if (!x) return reply(404, { status: 404 });
      if (more === 'effects') return reply(200, { _embedded: { records: effects.get(id) } });
      if (more === 'operations') return reply(200, { _embedded: { records: [{ type: x.tx.operations[0].type, transaction_hash: id }] } });
      return reply(200, { ...horizonTxRecord(x.tx, { ledger: x.ledger, feeCharged: x.charged, successful: x.status === 'SUCCESS', createdAt: new Date(x.createdAt * 1000).toISOString().replace('.000Z', 'Z') }), result_xdr: x.raw.resultXdr });
    }
    if (u.hostname === 'soroban-testnet.stellar.org') return reply(200, { jsonrpc: '2.0', id: 1, result: { status: 'healthy', latestLedger: latest(), oldestLedger: 1, ledgerRetentionWindow: 120_960 } });
    if (u.hostname === 'sepolia.base.org') {
      const { method, params } = JSON.parse(init.body);
      const byBlock = () => [...mined.values()].find((x) => x.block.hash === params[0])?.block;
      const result = { eth_call: () => `0x${st.usdc6.toString(16).padStart(64, '0')}`, eth_getBalance: () => q(st.wei), eth_getTransactionByHash: () => burnOf(params[0])?.transaction, eth_getTransactionReceipt: () => burnOf(params[0])?.receipt, eth_getBlockByHash: byBlock }[method]();
      return reply(200, { jsonrpc: '2.0', id: 1, result: result ?? null });
    }
    if (u.hostname === 'iris-api-sandbox.circle.com') {
      const again = /^\/v2\/reattest\/0x([0-9a-f]{64})$/.exec(u.pathname);
      if (again) {
        const x = byNonce(again[1]);
        const message = toBytes(x.attested);
        const { expirationBlock } = parseMessage(message);
        if (expirationBlock === 0n || expirationBlock > BigInt(latest())) return reply(400, { code: 400, message: 'made-up network: nothing to attest again' });
        message.set(word(st.finalWord ? 0 : latest() + FAST_LIFE), EXPIRATION_OFF);
        if (st.finalWord) message.set([0, 0, 7, 208], 144);
        x.attested = hex(message);
        st.reattested.push(again[1]);
        if (st.loseReattests > 0) {
          st.loseReattests--;
          broken();
        }
        return reply(200, { nonce: again[1] });
      }
      const hash = u.searchParams.get('transactionHash') ?? byNonce(u.searchParams.get('nonce').slice(2))?.transaction.hash;
      const m = attested(hash);
      return m ? reply(200, { messages: [m] }) : reply(404, {});
    }
    throw new Error(`the made-up network has no ${url}`);
  }

  return {
    st,
    castLog: () => (existsSync(join(dir, 'cast.log')) ? readFileSync(join(dir, 'cast.log'), 'utf8').trim().split('\n') : []),
    later,
    fastFee, // what Circle asks for a Fast Transfer, in bps (scripts/burn.sh reads it)
    options: { // without scripts/burn.sh; a test that is about it gives the real one
      server, fetchImpl, sleep: async (ms) => later(ms), burnerKeyFile, burnScript: join(dir, 'bin/burn'), attesters: () => MADE_UP_ATTESTERS, deployment: async () => latest(),
      absent: async (address) => {
        if (accounts.has(address)) throw new Error(`account ${address} exists`);
        return { address, httpStatus: 404, checkedAt: new Date().toISOString(), horizonLedger: latest(), attempts: 1 };
      },
      env: { ...process.env, XLM_USD: '0.1195500', PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`, MADE_UP_BASE: dir },
    },
  };
}

/** r, s and the y parity off the end of a signed type 2 transaction. */
function signatureOf(raw) {
  const b = toBytes(raw);
  const items = [];
  // the last three RLP items. Read from the start, since each has its length in front
  let i = 1 + (b[1] >= 0xf8 ? 1 + (b[1] - 0xf7) : 1);
  while (i < b.length) {
    const p = b[i];
    const long = p >= 0xb8 && p < 0xc0 ? p - 0xb7 : 0;
    const len = p < 0x80 ? 0 : long ? Number(BigInt(`0x${hex(b.subarray(i + 1, i + 1 + long))}`)) : p >= 0xc0 ? p - 0xc0 : p - 0x80;
    const from = p < 0x80 ? i : i + 1 + long;
    const to = p < 0x80 ? i + 1 : from + len;
    items.push(b.subarray(from, to));
    i = to;
  }
  const n = (x) => q(x.length ? BigInt(`0x${hex(x)}`) : 0n);
  const [parity, r, s] = items.slice(-3).map(n);
  return { yParity: parity, v: parity, r, s };
}
