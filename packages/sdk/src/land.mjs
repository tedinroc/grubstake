// Build, authorize and submit one `land` call on the landing contract.
//
// Contract interface (contracts/gangway):
//   land(relayer: Address, bind: BytesN<32>, fee: i128, xlm: i128, message: Bytes, attestation: Bytes)
//     -> Result<Landed, Error>
//
// Authorization:
//   - relayer (the transaction source): `land(all six args)`, with the XLM SAC
//     `transfer(relayer, recipient, xlm)` below it when xlm > 0. Source-account
//     credentials, covered by the envelope signature.
//   - recipient (read from the message, never an argument): root `land` with
//     args [relayer, bind, fee, xlm], below it `usdc.trust(recipient)` when the
//     trustline is missing and `usdc.transfer(recipient, relayer, fee)` when fee > 0.
//
// The recipient account usually does not exist yet when this runs: the XLM
// transfer inside the call creates it (CAP-73). Simulation therefore runs twice:
// once in recording mode to learn the auth entries (and the recipient's nonce),
// then, after the recipient has signed, in enforcing mode so the footprint and
// instruction count include the real signature check. The transaction is
// assembled from the second simulation.
//
// prepareLanding (record) and submitLanding (check, enforce, send) are the two
// halves, so the recipient key can stay in a browser or wallet between them;
// land() runs both around a local signer.
//
// The network fee is quoted per landing (quoteNetworkFee in quote.mjs): max(floor, 1.25 x the recent
// cost the caller observed, an eighth of an estimate from the recording simulation), capped by that
// estimate (which overstates the cost: it charges rent on the recipient's nonce entry as if it lived to
// the maximum TTL, ~909,000 stroops against ~135,000 on testnet). The enforcing simulation at submit decides: a
// transaction that asks for more than the quote is never signed (NetworkFeeAboveQuote, carrying what
// was asked, so the caller can re-quote on that ask, `askedResourceFee`; land() does, at most
// MAX_REQUOTES times).
// The declared disk-read bytes are padded when the landing is assembled, so a recipient account or
// trustline that appears between simulation and ledger cannot fail it.
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Operation,
  SorobanDataBuilder,
  StrKey,
  Keypair,
  TransactionBuilder,
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  hash,
  inspectAuthEntry,
  nativeToScVal,
  scValToNative,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import { MessageError, contractRecipientError, expiresBy, parseMessage, hex } from './message.mjs';
import { CIRCLE_ERRORS, CIRCLE_HINTS } from './circle.mjs';
import { DISK_READ_PAD_BYTES, MAX_REQUOTES, MAX_TX_FEE_STROOPS, diskReadPadFee, networkFeeFloor, quoteNetworkFee } from './quote.mjs';

export { CIRCLE_ERRORS } from './circle.mjs';

/** The contract's `Error` enum (contracts/gangway/src/error.rs). */
export const LAND_ERRORS = Object.freeze({
  101: 'BadMessage',
  102: 'BadHookVersion',
  103: 'NotNeeded',
  104: 'MuxedNotSupported',
  105: 'BindMismatch',
  106: 'NegativeAmount',
  107: 'FeeExceedsArrival',
  108: 'AdvanceRequired',
  109: 'NothingArrived',
});

/** What the sign-first contract (contracts/sign-first/src/error.rs) refuses besides; its other numbers mean the same as above. */
export const OFFER_ERRORS = Object.freeze({
  112: 'ArrivalBelowMinimum',
  113: 'MinimumNotAboveFee',
  114: 'AlreadySetUp',
});

/**
 * Stellar Asset Contract errors (soroban-env-host 30, builtin_contracts/contract_error.rs).
 * They reach us through the same `Error(Contract, #n)` form, e.g. when the relayer
 * cannot cover the XLM advance (#10) or the advance is below the account reserve (#14).
 */
export const SAC_ERRORS = Object.freeze({
  2: 'OperationNotSupportedError',
  3: 'AlreadyInitializedError',
  4: 'UnauthorizedError',
  5: 'AuthenticationError',
  6: 'AccountMissingError',
  7: 'AccountIsNotClassic',
  8: 'NegativeAmountError',
  9: 'AllowanceError',
  10: 'BalanceError',
  11: 'BalanceDeauthorizedError',
  12: 'OverflowError',
  13: 'TrustlineMissingError',
  14: 'InsufficientAccountReserve',
  15: 'TooManyAccountSubentries',
});

/** Every failure of `land()` after the message parsed. `code` is the contract error name when there is one. */
export class LandError extends Error {
  constructor(stage, code, message, extra = {}) {
    super(message);
    this.name = 'LandError';
    this.stage = stage;
    this.code = code;
    Object.assign(this, extra);
  }
}

/** A recipient auth entry that does not say what the wallet expects. Never signed. */
export class AuthMismatchError extends Error {
  constructor(field, message) {
    super(`refusing to sign: ${field}: ${message}`);
    this.name = 'AuthMismatchError';
    this.field = field;
  }
}

/** The error tables by code (they do not overlap: SAC 1-15, landing 101-109, sign-first 112-114, Circle 1000+). */
function describeCode(contractCode) {
  return {
    contractCode,
    name: LAND_ERRORS[contractCode] ?? OFFER_ERRORS[contractCode] ?? null,
    sacName: SAC_ERRORS[contractCode] ?? null,
    circleName: CIRCLE_ERRORS[contractCode] ?? null,
    hint: CIRCLE_HINTS[contractCode] ?? null,
  };
}

/**
 * Finds the first `Error(Contract, #N)` in a host error string (the top-level
 * error comes first in the RPC's simulation error text; a Circle error passed up
 * through the landing frame keeps Circle's code).
 * Returns { contractCode, name, sacName, circleName, hint } or null.
 */
export function decodeContractError(text) {
  if (typeof text !== 'string') return null;
  const m = /Error\(Contract, #(\d+)\)/.exec(text);
  if (!m) return null;
  return describeCode(Number(m[1]));
}

/** The code a LandError carries: the landing's or Circle's error name, else Contract#N. */
function contractErrorCode(d) {
  return d.name ?? d.circleName ?? `Contract#${d.contractCode}`;
}

function contractErrorLabel(d) {
  if (d.name) return d.name;
  if (d.circleName) return `${d.circleName} (Circle #${d.contractCode})${d.hint ? `: ${d.hint}` : ''}`;
  if (d.sacName) return `Contract#${d.contractCode} (if raised by a Stellar Asset Contract: ${d.sacName})`;
  return `Contract#${d.contractCode}`;
}

/** Contract error codes carried in diagnostic events (topics ["error", Error(Contract, #N)]). */
export function contractErrorsFromEvents(events = []) {
  const out = [];
  for (const ev of events) {
    const body = ev?.event?.body;
    const topics = body?.type === 'v0' ? body.v0.topics : [];
    for (const t of topics) {
      if (t.type === 'scvError' && t.error.type === 'sceContract') out.push(t.error.contractCode);
    }
  }
  return out;
}

// ---------------------------------------------------------------- encoding

export function hexBytes(input, what) {
  if (input instanceof Uint8Array) return Uint8Array.from(input);
  if (typeof input !== 'string') throw new TypeError(`${what} must be a hex string or Uint8Array`);
  const h = input.trim().replace(/^0x/i, '');
  if (h.length % 2 !== 0 || /[^0-9a-fA-F]/.test(h)) throw new TypeError(`${what} is not hex`);
  return Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
}

const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;

function toBigInt(v, what) {
  let b;
  if (typeof v === 'bigint') b = v;
  else if (typeof v === 'number' && Number.isSafeInteger(v)) b = BigInt(v);
  else if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) b = BigInt(v.trim());
  else throw new TypeError(`${what} must be an integer (bigint, safe number or decimal string)`);
  if (b < I128_MIN || b > I128_MAX) throw new RangeError(`${what} is outside i128`);
  return b;
}

/** The four arguments the recipient signs, in contract order: [relayer, bind, fee, xlm]. */
export function landAuthArgs({ relayer, bindHex, fee, xlm }) {
  const bind = hexBytes(bindHex, 'bind');
  if (bind.length !== 32) throw new TypeError(`bind must be 32 bytes, got ${bind.length}`);
  return [
    new Address(relayer).toScVal(),
    nativeToScVal(bind, { type: 'bytes' }),
    nativeToScVal(toBigInt(fee, 'fee'), { type: 'i128' }),
    nativeToScVal(toBigInt(xlm, 'xlm'), { type: 'i128' }),
  ];
}

/**
 * The `land` invokeHostFunction operation with typed arguments:
 * address, bytes (32, for BytesN<32>), i128, i128, bytes, bytes.
 * Pass `auth` (SorobanAuthorizationEntry[]) to attach authorization.
 */
export function buildLandOperation({ contractId, relayer, bindHex, fee, xlm, messageHex, attestationHex, auth }) {
  const args = [
    ...landAuthArgs({ relayer, bindHex, fee, xlm }),
    nativeToScVal(hexBytes(messageHex, 'message'), { type: 'bytes' }),
    nativeToScVal(hexBytes(attestationHex, 'attestation'), { type: 'bytes' }),
  ];
  const op = new Contract(contractId).call('land', ...args);
  if (!auth) return op;
  return Operation.invokeHostFunction({ func: op.body.invokeHostFunctionOp.hostFunction, auth });
}

// ---------------------------------------------------------------- signing

function asEntry(e) {
  return typeof e === 'string' ? xdr.SorobanAuthorizationEntry.fromXdr(e, 'base64') : e;
}

function addressCredentials(cred) {
  switch (cred.type) {
    case 'sorobanCredentialsAddress':
      return cred.address;
    case 'sorobanCredentialsAddressV2':
      return cred.addressV2;
    case 'sorobanCredentialsAddressWithDelegates':
      return cred.addressWithDelegates.addressCredentials;
    default:
      return null;
  }
}

/** The G/C address an entry asks to sign, or null for source-account credentials. */
export function entryAddress(entry) {
  const a = addressCredentials(asEntry(entry).credentials);
  return a ? Address.fromScAddress(a.address).toString() : null;
}

const scvHex = (v) => v.toXdr('hex');

function contractCall(inv, where) {
  const fn = inv.function;
  if (fn.type !== 'sorobanAuthorizedFunctionTypeContractFn') {
    throw new AuthMismatchError(where, `not a contract call (${fn.type})`);
  }
  const c = fn.contractFn;
  return { contract: Address.fromScAddress(c.contractAddress).toString(), fn: c.functionName.toString(), args: c.args };
}

/**
 * Checks a recipient authorization tree before anything signs it.
 * Root: `land` on expect.contractId with exactly [relayer, bind, fee, xlm].
 * Below it only `trust(recipient)` and `transfer(recipient, relayer, fee)`
 * (fee > 0), each at most once, on expect.usdc, nothing deeper. expect.usdc is
 * required: a tree whose token calls are not pinned is never signed.
 */
export function checkRecipientInvocation(inv, expect, recipient) {
  for (const k of ['contractId', 'relayer', 'bindHex', 'fee', 'xlm', 'usdc']) {
    if (expect?.[k] === undefined || expect?.[k] === null) throw new TypeError(`expect.${k} is required`);
  }
  const root = contractCall(inv, 'root');
  if (root.contract !== expect.contractId) throw new AuthMismatchError('contract', `${root.contract} != ${expect.contractId}`);
  if (root.fn !== 'land') throw new AuthMismatchError('function', `${root.fn} != land`);
  const want = landAuthArgs(expect);
  if (root.args.length !== want.length) {
    throw new AuthMismatchError('args', `${root.args.length} arguments, expected ${want.length}`);
  }
  ['relayer', 'bind', 'fee', 'xlm'].forEach((name, i) => {
    if (scvHex(root.args[i]) !== scvHex(want[i])) {
      let got;
      try {
        got = JSON.stringify(scValToNative(root.args[i]), (_, v) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? hex(v) : v));
      } catch {
        got = root.args[i].type;
      }
      throw new AuthMismatchError(name, `got ${got}`);
    }
  });

  const fee = toBigInt(expect.fee, 'fee');
  const me = new Address(recipient).toScVal();
  const relayerVal = new Address(expect.relayer).toScVal();
  const feeVal = nativeToScVal(fee, { type: 'i128' });
  const seen = new Set();
  for (const sub of inv.subInvocations) {
    const c = contractCall(sub, 'sub-invocation');
    if (c.contract !== expect.usdc) throw new AuthMismatchError('sub-invocation', `call on ${c.contract}, expected USDC ${expect.usdc}`);
    if (sub.subInvocations.length) throw new AuthMismatchError('sub-invocation', `${c.fn} has nested calls`);
    if (seen.has(c.fn)) throw new AuthMismatchError('sub-invocation', `${c.fn} appears twice`);
    seen.add(c.fn);
    const a = c.args.map(scvHex);
    if (c.fn === 'trust' && a.length === 1 && a[0] === scvHex(me)) continue;
    if (
      c.fn === 'transfer' &&
      fee > 0n &&
      a.length === 3 &&
      a[0] === scvHex(me) &&
      a[1] === scvHex(relayerVal) &&
      a[2] === scvHex(feeVal)
    ) {
      continue;
    }
    throw new AuthMismatchError('sub-invocation', `unexpected ${c.fn} on ${c.contract}`);
  }
}

/**
 * Signs every auth entry whose address credentials belong to `recipientKeypair`,
 * after checking it against `expect` ({contractId, relayer, bindHex, fee, xlm, usdc}, all required).
 * Other entries come back unchanged. Throws when no entry belongs to the recipient.
 * Entries may be xdr objects or base64 strings; xdr objects are returned.
 */
export async function signRecipientEntries(authEntries, recipientKeypair, validUntilLedger, networkPassphrase, expect) {
  if (!expect) throw new TypeError('expect is required: a wallet must not blind-sign');
  if (!Number.isInteger(validUntilLedger) || validUntilLedger <= 0) throw new TypeError('validUntilLedger must be a positive integer');
  if (typeof networkPassphrase !== 'string' || !networkPassphrase) throw new TypeError('networkPassphrase is required');
  const me = recipientKeypair.publicKey();
  const out = [];
  let signed = 0;
  for (const raw of authEntries) {
    const entry = asEntry(raw);
    const cred = entry.credentials;
    const a = addressCredentials(cred);
    if (!a || Address.fromScAddress(a.address).toString() !== me) {
      out.push(entry);
      continue;
    }
    if (cred.type === 'sorobanCredentialsAddressWithDelegates') {
      throw new AuthMismatchError('credentials', 'delegated credentials are not expected for a plain G account');
    }
    checkRecipientInvocation(entry.rootInvocation, expect, me);
    out.push(await authorizeEntry(entry, recipientKeypair, validUntilLedger, networkPassphrase));
    signed++;
  }
  if (signed === 0) throw new Error(`no authorization entry for the recipient ${me}`);
  return out;
}

/**
 * The recipient entry exactly as a wallet signs it (signRecipientEntries / authorizeEntry): the
 * recorded entry's credentials type (address or address V2), address and nonce, the given expiry, and
 * one ed25519 signature as the usual vec of one { public_key, signature } map; the recorded root
 * invocation. Anything else (delegates, more signatures, other fields) is a different byte string.
 */
export function standardRecipientEntry(recorded, { signatureExpirationLedger, publicKey, signature }) {
  const r = asEntry(recorded);
  const type = r.credentials.type;
  if (type !== 'sorobanCredentialsAddress' && type !== 'sorobanCredentialsAddressV2') throw new TypeError(`no standard form for ${type}`);
  const a = addressCredentials(r.credentials);
  const sig = nativeToScVal({ public_key: publicKey, signature }, { type: { public_key: ['symbol', null], signature: ['symbol', null] } });
  const creds = new xdr.SorobanAddressCredentials({ address: a.address, nonce: a.nonce, signatureExpirationLedger, signature: xdr.ScVal.scvVec([sig]) });
  return new xdr.SorobanAuthorizationEntry({
    credentials: type === 'sorobanCredentialsAddressV2' ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds) : xdr.SorobanCredentials.sorobanCredentialsAddress(creds),
    rootInvocation: r.rootInvocation,
  });
}

/**
 * Why `signed` is not the standard signed form of the recorded recipient entry `recorded` for
 * `recipient` (standardRecipientEntry), as [field, detail]; null when it is. A signed entry is part
 * of the landing transaction, so anything beyond the standard form (an unused delegate, extra
 * signatures, padding) only makes the landing cost more, and through the relayer's recent costs, every
 * later quote. An unsigned entry (void signature) is left to the caller's NotSigned.
 */
export function nonStandardEntry(signed, recorded, recipient) {
  const s = asEntry(signed);
  const r = asEntry(recorded);
  const want = r.credentials.type;
  if (s.credentials.type !== want || (want !== 'sorobanCredentialsAddress' && want !== 'sorobanCredentialsAddressV2')) {
    return ['credentials', `${s.credentials.type}, expected ${want} with no delegates`];
  }
  const a = addressCredentials(s.credentials);
  const ra = addressCredentials(r.credentials);
  if (a.address.toXDR('hex') !== ra.address.toXDR('hex')) return ['address', 'not the recorded address'];
  if (a.nonce.toString() !== ra.nonce.toString()) return ['nonce', `${a.nonce} is not the recorded nonce ${ra.nonce}`];
  if (a.signature.type === 'scvVoid') return null;
  let parts;
  try {
    parts = scValToNative(a.signature);
  } catch {
    return ['signature', 'not a signature vec'];
  }
  if (!Array.isArray(parts) || parts.length !== 1) return ['signature', `expected exactly one signature, got ${Array.isArray(parts) ? parts.length : a.signature.type}`];
  const one = parts[0];
  if (!one || typeof one !== 'object' || Object.keys(one).sort().join() !== 'public_key,signature') {
    return ['signature', 'expected one map with exactly public_key and signature'];
  }
  const pk = one?.public_key;
  const sig = one?.signature;
  if (!(pk instanceof Uint8Array) || pk.length !== 32 || !(sig instanceof Uint8Array) || sig.length !== 64) {
    return ['signature', 'expected one { public_key: 32 bytes, signature: 64 bytes } map'];
  }
  const mine = StrKey.decodeEd25519PublicKey(recipient);
  if (!pk.every((x, i) => x === mine[i])) return ['signature', 'signed by another key than the recipient'];
  const canon = standardRecipientEntry(r, { signatureExpirationLedger: a.signatureExpirationLedger, publicKey: pk, signature: sig });
  if (canon.toXDR('base64') !== s.toXDR('base64')) return ['entry', 'not byte-identical to the standard signed form (extra fields or padding)'];
  return null;
}

/**
 * A `recipientSign` callback for `land()` backed by a Keypair. `expect` is the
 * signer's own idea of the landing (not the relayer's), so it is required here.
 */
export function recipientSignerFromKeypair(keypair, { expect, networkPassphrase, validForLedgers = 60 } = {}) {
  if (!expect) throw new TypeError('expect is required: a wallet must not blind-sign');
  return (entries, latestLedger, ctx = {}) =>
    signRecipientEntries(
      entries,
      keypair,
      ctx.validUntilLedger ?? latestLedger + validForLedgers,
      networkPassphrase ?? ctx.networkPassphrase,
      expect,
    );
}

// ---------------------------------------------------------------- resources

function describeLedgerKey(k) {
  try {
    switch (k.type) {
      case 'account':
        return `account ${StrKey.encodeEd25519PublicKey(k.account.accountId.ed25519.toBytes())}`;
      case 'trustline': {
        const acct = StrKey.encodeEd25519PublicKey(k.trustLine.accountId.ed25519.toBytes());
        const as = k.trustLine.asset;
        const an = as.type === 'assetTypeCreditAlphanum4' ? as.alphaNum4 : as.type === 'assetTypeCreditAlphanum12' ? as.alphaNum12 : null;
        if (!an) return `trustline ${acct} ${as.type}`;
        const code = new TextDecoder().decode(an.assetCode.toBytes()).replace(/\0+$/, '');
        return `trustline ${acct} ${code}:${StrKey.encodeEd25519PublicKey(an.issuer.ed25519.toBytes())}`;
      }
      case 'contractData': {
        const cd = k.contractData;
        return `contractData ${Address.fromScAddress(cd.contract).toString()} ${cd.durability.name} ${cd.key.type}`;
      }
      case 'contractCode':
        return `contractCode ${hex(k.contractCode.hash.toBytes())}`;
      default:
        return k.type;
    }
  } catch {
    return k.type;
  }
}

/** Resource summary of a successful simulation (instructions, bytes, footprint, fees). */
export function describeResources(sim) {
  const data = sim.transactionData.build();
  const r = data.resources;
  const archived = data.ext?.type === 'resourceExt' ? data.ext.resourceExt.archivedSorobanEntries.length : 0;
  return {
    instructions: r.instructions,
    diskReadBytes: r.diskReadBytes,
    writeBytes: r.writeBytes,
    footprintReadOnly: r.footprint.readOnly.length,
    footprintReadWrite: r.footprint.readWrite.length,
    readOnly: r.footprint.readOnly.map(describeLedgerKey),
    readWrite: r.footprint.readWrite.map(describeLedgerKey),
    archivedEntries: archived,
    resourceFee: data.resourceFee.toString(),
    minResourceFee: String(sim.minResourceFee),
  };
}

/**
 * A copy of a successful simulation whose declared disk-read bytes are `bytes` higher, with the
 * resource fee (and minResourceFee) raised by what those bytes cost (diskReadPadFee). The
 * recipient's account and trustline count toward disk reads only if they exist when the
 * transaction applies; one that appears after the simulation would otherwise exceed the
 * declared bytes and fail the landing. Footprint, instructions and write bytes are unchanged.
 */
export function padDiskRead(sim, bytes = DISK_READ_PAD_BYTES) {
  if (!bytes) return sim;
  const data = sim.transactionData.build();
  const r = data.resources;
  const extra = diskReadPadFee(bytes);
  const padded = new SorobanDataBuilder(data)
    .setResources(r.instructions, r.diskReadBytes + bytes, r.writeBytes)
    .setResourceFee(BigInt(data.resourceFee) + extra);
  return { ...sim, transactionData: padded, minResourceFee: String(BigInt(sim.minResourceFee ?? data.resourceFee) + extra) };
}

// ---------------------------------------------------------------- land

function simulationError(stage, sim) {
  const d = decodeContractError(sim.error);
  const firstLine = String(sim.error).split('\n')[0];
  if (d) {
    return new LandError(stage, contractErrorCode(d), `${stage}: ${contractErrorLabel(d)} (${firstLine})`, {
      contractCode: d.contractCode,
      sacName: d.sacName,
      circleName: d.circleName,
      detail: sim.error,
    });
  }
  return new LandError(stage, 'SimulationFailed', `${stage}: ${firstLine}`, { detail: sim.error });
}


const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SESSION_VERSION = 1;

/** A Fast-transfer message whose attestation expires before a landing signed now could apply. */
function expiredError(parsed, latestLedger, margin) {
  return new LandError(
    'check',
    'MessageExpired',
    `Circle's attestation expires at ledger ${parsed.expirationBlock}, and the network is at ${latestLedger} (a landing signed now may apply up to ${margin} ledgers later): ${CIRCLE_HINTS[7117]}`,
    { expirationBlock: parsed.expirationBlock, latestLedger, nonce: parsed.nonce },
  );
}

/** The fee placeholder of the quote simulation: any amount above zero records the same tree and costs the same. */
const QUOTE_PLACEHOLDER_FEE = 1n;

/**
 * Phase 1 of a landing, the part that needs no recipient key: parse the message,
 * load the relayer's sequence, run the recording simulation and pick out the
 * recipient's unsigned auth entry. A browser (or any wallet) can then sign that
 * entry and hand it to `submitLanding`.
 *
 * `relayer` is the relayer's G address (or a Keypair; only its public key is read).
 * `usdc` (required) pins the token contract the recipient's sub-invocations may touch.
 *
 * `fee` is either the fee (an integer) or a function `({ networkFeeStroops, parts }) => fee`
 * that prices the landing from its network fee. With a function, a first recording simulation
 * (with a placeholder fee) quotes the network fee (quoteNetworkFee: max(floor, 1.25 x
 * `recentCostStroops`, an eighth of the estimate), capped by the estimate (the resource fee x 1.2, rounded
 * up, plus the inclusion fee and the cost of the disk-read padding), and lowered to `ceilingStroops` when
 * that still covers the recent cost and the eighth; the floor is `networkFeeFloorStroops`, by default networkFeeFloor(networkPassphrase); a downward
 * re-quote passes `hintResourceFeeStroops`, the resource fee the wallet measured, and is quoted at
 * ceil(1.25 x that) + the inclusion fee + the padding instead, with no floor and no ceiling; an upward
 * re-quote passes `askedResourceFeeStroops`, the resource fee a NetworkFeeAboveQuote asked for this very
 * landing (its `askedResourceFee`), and is quoted the same way on it, never on the recent cost), the
 * function returns the fee (or throws to refuse), and a second recording simulation records the
 * entry with exactly that fee. That second run must fit in the quote: quoted again from it without
 * the buffer, it must not be more than the quote (else NetworkFeeAboveQuote). A small rise between
 * the two runs that the buffer absorbs is fine. With an integer fee, the one recording simulation
 * gives the quote.
 *
 * A Fast-transfer message whose `expirationBlock` is at or below the latest ledger plus
 * `expiryMargin` (default: the signature's validity, validForLedgers) is refused with
 * MessageExpired before any simulation: Circle would refuse it (#7117) and only a
 * re-attestation (iris.mjs reattest) revives it. A C forward recipient is refused with
 * ContractRecipient, naming `contractId` when it is the landing contract itself.
 *
 * Returns {
 *   recipient, bind, relayer, latestLedger, validUntilLedger, networkPassphrase,
 *   fee,                  // the fee in the entry (the function's answer, or the integer given)
 *   networkFeeStroops,    // the quoted network fee (bigint); networkFeeParts: its terms
 *   expect,               // { contractId, relayer, bindHex, fee, xlm, usdc }: what the entry must say
 *   entries,              // every auth entry, unsigned xdr objects (for signing locally)
 *   recipientEntryXdr,    // the recipient's unsigned entry, base64, when there is exactly one (else null)
 *   recipientEntriesXdr,  // all recipient entries, base64
 *   session,              // opaque, frozen: keep it server-side and pass it to submitLanding
 * }
 */
export async function prepareLanding({
  server,
  networkPassphrase,
  contractId,
  relayer,
  messageHex,
  attestationHex,
  fee,
  xlm,
  usdc,
  validForLedgers = 60,
  expiryMargin,
  inclusionFee = BASE_FEE,
  diskReadPad = DISK_READ_PAD_BYTES,
  networkFeeFloorStroops,
  recentCostStroops = 0n,
  recentCostSource = 'landing',
  ceilingStroops = null,
  hintResourceFeeStroops = null,
  askedResourceFeeStroops = null,
  timeoutSec = 180,
  log = () => {},
}) {
  if (!server) throw new TypeError('server is required');
  if (!networkPassphrase) throw new TypeError('networkPassphrase is required');
  if (!usdc) throw new TypeError('usdc is required: the token the recipient signs for must be pinned');
  let floor;
  try {
    floor = toBigInt(networkFeeFloorStroops ?? networkFeeFloor(networkPassphrase), 'networkFeeFloorStroops');
  } catch (e) {
    throw new TypeError(`${e.message}: pass networkFeeFloorStroops for this network`);
  }
  if (floor <= 0n) throw new TypeError('networkFeeFloorStroops must be above zero');
  const recentCost = toBigInt(recentCostStroops ?? 0n, 'recentCostStroops');
  if (recentCost < 0n) throw new TypeError('recentCostStroops must not be negative');
  const ceiling = ceilingStroops === null || ceilingStroops === undefined ? null : toBigInt(ceilingStroops, 'ceilingStroops');
  const hint = hintResourceFeeStroops === null || hintResourceFeeStroops === undefined ? null : toBigInt(hintResourceFeeStroops, 'hintResourceFeeStroops');
  if (hint !== null && hint <= 0n) throw new TypeError('hintResourceFeeStroops must be above zero');
  const asked = askedResourceFeeStroops === null || askedResourceFeeStroops === undefined ? null : toBigInt(askedResourceFeeStroops, 'askedResourceFeeStroops');
  if (asked !== null && asked <= 0n) throw new TypeError('askedResourceFeeStroops must be above zero');
  if (hint !== null && asked !== null) throw new TypeError('pass hintResourceFeeStroops or askedResourceFeeStroops, not both');
  const quoteOf = (minResourceFee, how = {}) =>
    quoteNetworkFee({ minResourceFee, inclusionFee: BigInt(inclusionFee), padBytes: diskReadPad, floor, recentCost, recentSource: recentCostSource, ceiling, hint, asked, ...how });
  let parsed;
  try {
    parsed = parseMessage(messageHex); // MessageError with the contract's error name
  } catch (e) {
    if (e instanceof MessageError && e.code === 'NotNeeded' && e.recipient) throw contractRecipientError(e.recipient, [contractId]);
    throw e;
  }
  const recipient = parsed.recipient;
  const bindHex = parsed.nonce;
  const relayerAddress = typeof relayer === 'string' ? relayer : relayer.publicKey();
  const feeFn = typeof fee === 'function' ? fee : null;
  const callArgs = { contractId, relayer: relayerAddress, bindHex, fee: feeFn ? QUOTE_PLACEHOLDER_FEE : fee, xlm, messageHex, attestationHex };
  buildLandOperation(callArgs); // fail fast on bad arguments before any network call
  const margin = expiryMargin ?? validForLedgers;
  if (!Number.isInteger(margin) || margin < 0) throw new TypeError('expiryMargin must be a non-negative integer');
  if (!Number.isInteger(diskReadPad) || diskReadPad < 0) throw new TypeError('diskReadPad must be a non-negative integer');

  // Fast transfers expire; Standard ones carry 0 and need no ledger lookup.
  if (parsed.expirationBlock !== 0n) {
    let latest;
    try {
      latest = (await server.getLatestLedger()).sequence;
    } catch (e) {
      throw new LandError('check', 'LedgerUnknown', `cannot read the latest ledger to check the message's expiry: ${e.message}`);
    }
    if (expiresBy(parsed, latest, margin)) throw expiredError(parsed, latest, margin);
  }

  let seq;
  try {
    seq = (await server.getAccount(relayerAddress)).sequenceNumber();
  } catch (e) {
    throw new LandError('load-relayer', 'RelayerMissing', `cannot load relayer ${relayerAddress}: ${e.message}`);
  }

  // A recording simulation of `land` with this fee: learn the auth entries and the recipient's nonce.
  const record = async (f, what) => {
    // A fresh Account per build: TransactionBuilder.build() bumps the sequence it is given.
    const tx = new TransactionBuilder(new Account(relayerAddress, seq), { fee: String(inclusionFee), networkPassphrase })
      .addOperation(buildLandOperation({ ...callArgs, fee: f }))
      .setTimeout(timeoutSec)
      .build();
    log(`simulate (record${what})`);
    const sim = await server.simulateTransaction(tx, undefined, 'record');
    if (rpc.Api.isSimulationError(sim)) throw simulationError('simulate-record', sim);
    if (rpc.Api.isSimulationRestore(sim)) {
      throw new LandError('simulate-record', 'RestoreNeeded', 'some ledger entries are archived; restore them first');
    }
    const entries = (sim.result?.auth ?? []).map(asEntry);
    const strangers = entries.map(entryAddress).filter((a) => a !== null && a !== recipient);
    if (strangers.length) {
      throw new LandError('simulate-record', 'UnexpectedSigner', `simulation asks authorization from ${[...new Set(strangers)].join(', ')}`);
    }
    if (!entries.some((e) => entryAddress(e) === recipient)) {
      throw new LandError('simulate-record', 'NoRecipientAuth', `simulation returned no auth entry for the recipient ${recipient}`);
    }
    if (sim.minResourceFee === undefined || sim.minResourceFee === null) {
      throw new LandError('simulate-record', 'NoResourceFee', 'the simulation reported no resource fee to quote from');
    }
    return { sim, entries, quote: quoteOf(sim.minResourceFee) };
  };

  let rec;
  let quote;
  let finalFee;
  if (feeFn) {
    const first = await record(QUOTE_PLACEHOLDER_FEE, ', quote');
    quote = first.quote;
    finalFee = toBigInt(await feeFn({ networkFeeStroops: quote.networkFeeStroops, parts: quote.parts, latestLedger: first.sim.latestLedger }), 'fee');
    buildLandOperation({ ...callArgs, fee: finalFee });
    rec = await record(finalFee, '');
    // The second run must fit in the quote the fee was priced on: quoted again from it without the
    // buffer, on the same inputs (the recording figure overstates; submit enforces). A rent rate that rose
    // between the two runs is not refused here: submit measures it and re-quotes.
    const second = quoteOf(rec.sim.minResourceFee, { bufferPercent: 100n, recordingDivisor: null });
    if (second.networkFeeStroops > quote.networkFeeStroops) {
      throw new LandError(
        'simulate-record',
        'NetworkFeeAboveQuote',
        `the landing with the final fee simulates at ${second.networkFeeStroops} stroops, above the quoted ${quote.networkFeeStroops}`,
        { asked: second.networkFeeStroops, askedResourceFee: toBigInt(rec.sim.minResourceFee, 'minResourceFee'), quoted: quote.networkFeeStroops },
      );
    }
  } else {
    finalFee = fee;
    rec = await record(fee, '');
    quote = rec.quote;
  }
  const { sim: sim1, entries } = rec;

  const latestLedger = sim1.latestLedger;
  if (expiresBy(parsed, latestLedger, margin)) throw expiredError(parsed, latestLedger, margin);
  const validUntilLedger = latestLedger + validForLedgers;
  const expect = { contractId, relayer: relayerAddress, bindHex, fee: finalFee, xlm, usdc };
  let recordResources = null;
  try {
    recordResources = describeResources(sim1);
  } catch {
    // only reported with simulateOnly; a missing footprint is not a reason to stop here
  }
  const entriesXdr = entries.map((e) => e.toXdr('base64'));
  const recipientEntriesXdr = entriesXdr.filter((_, i) => entryAddress(entries[i]) === recipient);
  const session = Object.freeze({
    version: SESSION_VERSION,
    networkPassphrase,
    contractId,
    relayer: relayerAddress,
    recipient,
    bindHex,
    fee: finalFee,
    xlm,
    messageHex,
    attestationHex,
    sequence: seq,
    inclusionFee: String(inclusionFee),
    timeoutSec,
    entries: Object.freeze(entriesXdr),
    latestLedger,
    validUntilLedger,
    expect: Object.freeze({ ...expect }),
    recordResources,
    networkFeeStroops: quote.networkFeeStroops,
    networkFeeParts: Object.freeze({ ...quote.parts }),
    diskReadPad,
  });
  return {
    recipient,
    bind: bindHex,
    relayer: relayerAddress,
    latestLedger,
    validUntilLedger,
    networkPassphrase,
    fee: finalFee,
    networkFeeStroops: quote.networkFeeStroops,
    networkFeeParts: quote.parts,
    expect,
    entries: entriesXdr.map(asEntry), // fresh objects: a signer cannot alter the session's copy
    recipientEntryXdr: recipientEntriesXdr.length === 1 ? recipientEntriesXdr[0] : null,
    recipientEntriesXdr,
    session,
  };
}

/**
 * Whether the ed25519 signature in the recipient's signed entry `signed` verifies, under the recipient's
 * own key, over the Soroban authorization preimage the host checks (network id of `networkPassphrase`, the
 * entry's nonce, its signatureExpirationLedger and root invocation; for address-V2 credentials the address
 * too: buildAuthorizationEntryPreimage). Only meaningful for an entry in the standard form
 * (nonStandardEntry is null: one { public_key, signature } map whose key is the recipient's). For an account
 * whose master key decides (a new account, or one with only its master key) a signature that does not verify
 * here is refused by the host as well; for an account with other signers or thresholds the enforcing
 * simulation decides the rest. Returns true or false; never throws for a malformed signature.
 */
export function recipientSignatureValid(signed, recipient, networkPassphrase) {
  try {
    const e = asEntry(signed);
    const a = addressCredentials(e.credentials);
    if (!a || a.signature.type !== 'scvVec') return false;
    const parts = scValToNative(a.signature);
    if (!Array.isArray(parts) || parts.length !== 1) return false;
    const { public_key: pk, signature: sig } = parts[0] ?? {};
    if (!(pk instanceof Uint8Array) || !(sig instanceof Uint8Array) || sig.length !== 64) return false;
    if (StrKey.encodeEd25519PublicKey(pk) !== recipient) return false;
    const payload = hash(buildAuthorizationEntryPreimage(e, a.signatureExpirationLedger, networkPassphrase).toXDR());
    return Keypair.fromPublicKey(recipient).verify(payload, sig);
  } catch {
    return false;
  }
}

/**
 * Every check submitLanding makes on the signed entries before any network call, as a function of its own
 * (the relayer service runs it before an entry may wait for anything). Pass `signedEntries` (one per entry of
 * the session, in order) or `signedEntryXdr` (the recipient's signed entry, base64, when the session has
 * exactly one). Throws LandError (stage 'sign'): BadEntry, SeveralRecipientEntries, SignerChangedEntries,
 * AuthMismatch, NonStandardEntry, NotSigned, Expired (at or before the session's latestLedger), ExpiryTooLong,
 * and with `verifySignature`, BadSignature (recipientSignatureValid is false). Returns
 * { signed (xdr entries), expirations (the recipient's signature expiry ledgers) }.
 */
export function checkSignedEntries(session, { signedEntries, signedEntryXdr, verifySignature = false } = {}) {
  if (!session || session.version !== SESSION_VERSION) throw new TypeError('session must come from prepareLanding');
  const { recipient } = session;
  const entries = session.entries.map(asEntry);
  let returned;
  if (signedEntries !== undefined) {
    returned = signedEntries;
  } else if (signedEntryXdr !== undefined) {
    let one;
    try {
      one = asEntry(signedEntryXdr);
    } catch (e) {
      throw new LandError('sign', 'BadEntry', `the signed entry is not a base64 SorobanAuthorizationEntry (${e.message})`);
    }
    const mine = entries.flatMap((e, i) => (entryAddress(e) === recipient ? [i] : []));
    if (mine.length !== 1) {
      throw new LandError('sign', 'SeveralRecipientEntries', `the session has ${mine.length} recipient entries; pass signedEntries`);
    }
    returned = entries.map((e, i) => (i === mine[0] ? one : e));
  } else {
    throw new TypeError('signedEntries or signedEntryXdr is required');
  }
  if (!Array.isArray(returned) || returned.length !== entries.length) {
    throw new LandError('sign', 'SignerChangedEntries', 'recipientSign must return one entry per entry it was given');
  }
  const signed = returned.map(asEntry);
  const expirations = [];
  signed.forEach((e, i) => {
    if (e.rootInvocation.toXdr('hex') !== entries[i].rootInvocation.toXdr('hex') || entryAddress(e) !== entryAddress(entries[i])) {
      throw new LandError('sign', 'SignerChangedEntries', `recipientSign changed auth entry ${i}`);
    }
    if (entryAddress(e) === recipient) {
      try {
        checkRecipientInvocation(e.rootInvocation, session.expect, recipient);
      } catch (err) {
        if (!(err instanceof AuthMismatchError)) throw err;
        throw new LandError('sign', 'AuthMismatch', `the recipient entry does not match the landing: ${err.field}`, { field: err.field });
      }
      // Only the standard form a wallet signs: the recorded credentials (no delegates, same nonce) and
      // one ed25519 signature. Padding would make the landing, and the relayer's recent cost, larger.
      const odd = nonStandardEntry(e, entries[i], recipient);
      if (odd) {
        throw new LandError(
          'sign',
          'NonStandardEntry',
          `the recipient entry is not in the standard signed form (${odd[0]}: ${odd[1]}); nothing was simulated or sent: sign the entry as prepared, with one ed25519 signature`,
          { field: odd[0] },
        );
      }
      const info = inspectAuthEntry(e);
      if (!info.signed) throw new LandError('sign', 'NotSigned', 'the recipient entry came back unsigned');
      if (info.signatureExpirationLedger <= session.latestLedger) throw new LandError('sign', 'Expired', 'the recipient signature has already expired');
      if (info.signatureExpirationLedger > session.validUntilLedger) {
        throw new LandError(
          'sign',
          'ExpiryTooLong',
          `the recipient signature expires at ledger ${info.signatureExpirationLedger}, after the ${session.validUntilLedger} this landing was prepared for; sign with that expiry or earlier`,
          { signatureExpirationLedger: info.signatureExpirationLedger, validUntilLedger: session.validUntilLedger },
        );
      }
      if (verifySignature && !recipientSignatureValid(e, recipient, session.networkPassphrase)) {
        throw new LandError('sign', 'BadSignature', "the recipient's signature does not verify under the recipient's key over this landing's authorization; nothing was simulated or sent: sign the entry as prepared");
      }
      expirations.push(info.signatureExpirationLedger);
    }
  });
  return { signed, expirations };
}

/**
 * The landing transaction of `session` with auth `signed`, from `sequence` (the relayer's current sequence
 * number). `maxLedger` (optional): the transaction is valid only in ledgers before it (ledger bounds), so the
 * network never includes it once the recipient's signature has expired (maxLedger = expiry + 1), and a landing
 * that waited too long is dropped without a fee instead of failing on the ledger with one.
 * A session that brings its own `operation(signed)` (offer.mjs deliverySession: a call of the sign-first contract) is
 * built with that; everything around it, here and in the relayer's send queue, is the same.
 */
function landingTx(session, signed, sequence, maxLedger = null) {
  const { networkPassphrase, contractId, relayer, bindHex, fee, xlm, messageHex, attestationHex } = session;
  const operation = session.operation ? session.operation(signed) : buildLandOperation({ contractId, relayer, bindHex, fee, xlm, messageHex, attestationHex, auth: signed });
  const b = new TransactionBuilder(new Account(relayer, String(sequence)), { fee: session.inclusionFee, networkPassphrase })
    .addOperation(operation)
    .setTimeout(session.timeoutSec);
  if (maxLedger) b.setLedgerbounds(0, maxLedger);
  return b.build();
}

/**
 * The enforcing simulation of a landing whose entries passed checkSignedEntries (`signed`, `expirations`),
 * and the quote check, without signing or sending anything. The simulation ignores the sequence number,
 * so `sequence` may be any (the relayer service runs this before the entry waits for its turn to send).
 * Throws LandError: simulate-enforce errors (the contract's or Circle's refusal, decoded), RestoreNeeded,
 * Expired (the network passed a signature's expiry), NetworkFeeTooHigh when the network asks more than any
 * transaction can declare (MAX_TX_FEE_STROOPS), and NetworkFeeAboveQuote when the assembled, padded
 * transaction asks for more than `maxFeeStroops` (with `asked`, `askedResourceFee`, `quoted`, `latestLedger`).
 * `maxLedger`: the ledger bound the sent transaction will carry (landingTx), so the simulation measures the
 * transaction as it will be sent; assembleLanding must be given the same.
 * Returns { sim (padded: what the transaction is assembled from), fee (the transaction's fee, bigint),
 * resources (describeResources of the simulation), latestLedger, raw (the unpadded simulation) }.
 */
export async function enforceLanding({ server, session, signed, expirations = [], sequence = '0', maxFeeStroops = null, maxLedger = null, log = () => {} }) {
  log('simulate (enforce)');
  const tx2 = landingTx(session, signed, sequence, maxLedger);
  const sim2 = await server.simulateTransaction(tx2, undefined, 'enforce');
  if (rpc.Api.isSimulationError(sim2)) throw simulationError('simulate-enforce', sim2);
  if (rpc.Api.isSimulationRestore(sim2)) {
    throw new LandError('simulate-enforce', 'RestoreNeeded', 'some ledger entries are archived; restore them first');
  }
  if (Number.isInteger(sim2.latestLedger) && expirations.some((x) => x <= sim2.latestLedger)) {
    throw new LandError('sign', 'Expired', `the recipient signature expired before submission (ledger ${sim2.latestLedger})`);
  }
  const padded = padDiskRead(sim2, session.diskReadPad ?? DISK_READ_PAD_BYTES);
  // The fee field of a transaction is a uint32: past it there is no transaction to build at any price.
  const total = BigInt(padded.minResourceFee) + BigInt(session.inclusionFee);
  if (total > MAX_TX_FEE_STROOPS) {
    throw new LandError(
      'simulate-enforce',
      'NetworkFeeTooHigh',
      `the network asks ${total} stroops for this landing, more than a Stellar transaction can declare (${MAX_TX_FEE_STROOPS}, 429.4967295 XLM): no one can land it until the network's rent falls. The relayer did not sign or submit a transaction`,
      { asked: total, latestLedger: sim2.latestLedger },
    );
  }
  const tx = rpc.assembleTransaction(tx2, padded).build();
  // The relayer quoted a network fee into the USDC fee it charges (prepareLanding's
  // networkFeeStroops). If the enforced transaction asks for more (network costs rose since the
  // quote, or rent on a contract whose lifetime ran low), refuse before signing rather than pay the
  // difference silently; the caller can re-quote with what was asked.
  if (maxFeeStroops != null && BigInt(tx.fee) > BigInt(maxFeeStroops)) {
    throw new LandError(
      'sign',
      'NetworkFeeAboveQuote',
      `the network asks for ${tx.fee} stroops, above the quoted ${maxFeeStroops}; the relayer did not sign or submit a transaction. ` +
        'Network costs rose since the quote (prepare the landing again to re-quote it), or an entry this landing touches ' +
        'is close to expiry and the network is charging rent to extend it (extend the landing contract instances and their Wasm: stellar contract extend)',
      { asked: BigInt(tx.fee), askedResourceFee: BigInt(sim2.minResourceFee), quoted: BigInt(maxFeeStroops), latestLedger: sim2.latestLedger },
    );
  }
  return { sim: padded, raw: sim2, fee: BigInt(tx.fee), resources: describeResources(sim2), latestLedger: sim2.latestLedger };
}

/**
 * The landing transaction, unsigned, from `sequence` (the sequence number of the relayer's account; the
 * transaction uses sequence + 1), assembled from enforceLanding's padded simulation `sim`. Building it again
 * from another sequence gives another envelope for the same landing (only one can ever apply: the recipient's
 * nonce is spent by the first). `maxLedger`: as given to enforceLanding for that simulation.
 */
export function assembleLanding({ session, signed, sim, sequence, maxLedger = null }) {
  return rpc.assembleTransaction(landingTx(session, signed, sequence, maxLedger), sim).build();
}

/**
 * Phase 2: take the recipient's signature, check it, and put the landing on the ledger.
 *
 * Pass either `signedEntries` (one entry per entry of the session, in order, as
 * `land()`'s recipientSign returns them) or `signedEntryXdr` (just the recipient's
 * signed entry, base64, when the session has exactly one).
 *
 * Checks before anything is sent: the entries are the ones the session recorded
 * (same root invocation, same address), the recipient's tree has the expected root
 * args and sub-invocations (checkRecipientInvocation), it is the standard signed form
 * (NonStandardEntry otherwise: the recorded credentials type, address and nonce, no delegates, one
 * ed25519 signature by the recipient in the usual vec, byte for byte; nonStandardEntry; the only
 * other entry, the relayer's source-account one, cannot change without changing its root), it
 * carries a signature, and
 * that signature has not expired and expires no later than the session's validUntilLedger
 * (ExpiryTooLong: the network charges rent on the recipient's nonce entry until that expiry, so a
 * signer choosing a far expiry would make the landing ask many times its real cost and, through a
 * re-quote, raise the relayer's recent cost for everyone; refused before any simulation).
 * Then it simulates in enforcing mode with the signed auth, assembles from that simulation, signs as
 * the relayer, sends and polls. A NetworkFeeAboveQuote therefore always measures an entry that passed
 * every one of these checks.
 *
 * The transaction is assembled from the enforcing simulation with its declared disk-read bytes
 * padded (padDiskRead, the session's diskReadPad). `maxFeeStroops` (the quote: the session's
 * networkFeeStroops) refuses, before signing, a transaction that asks for more
 * (NetworkFeeAboveQuote with `asked` (the transaction's fee), `askedResourceFee` (the enforcing
 * simulation's resource fee, before the padding: what a re-quote is priced on), `quoted` and the
 * simulation's `latestLedger`: network costs rose since the quote, or rent to extend an entry whose
 * lifetime ran low). A landing returns
 * `declaredFeeStroops`, the fee the sent transaction declared (Horizon's max_fee).
 *
 * Options for a long-running relayer (all off by default, which is what land() uses):
 * - beforeSend: called (and awaited) once, after every check above, the enforcing simulation and the
 *   quote check, just before the relayer signs and sends: the only point where this landing is known to
 *   go on the ledger. Whatever it throws is thrown as it is, and nothing is signed or sent (the relayer
 *   service takes its landing rate-limit tokens here, so a refusal costs none);
 * - refreshSequence: reload the relayer's sequence instead of the one from prepare,
 *   so another landing in between does not make this one fail with txBadSeq;
 * - networkRetries: when sendTransaction throws (a dropped connection), look the
 *   transaction up by hash before sending the same signed
 *   envelope again, up to this many times. The envelope never changes, so it can
 *   be applied at most once; a new transaction is never built here.
 *
 * The transaction is valid only up to the ledger the recipient's signature expires in (ledger bounds) and for
 * the session's timeoutSec (time bounds), and it is polled until the network is past one of them
 * (confirmLanding): NotApplied then means that nothing landed and no fee was charged. Timeout means that the
 * RPC never got that far, so the transaction may still land: look its hash up before doing anything else.
 * `pollAttempts`: give up after this many polls instead (Timeout).
 */
export async function submitLanding({
  server,
  relayerKeypair,
  session,
  signedEntries,
  signedEntryXdr,
  simulateOnly = false,
  maxFeeStroops = null,
  pollAttempts = null,
  pollIntervalMs = 2000,
  refreshSequence = false,
  networkRetries = 0,
  beforeSend = null,
  sleep = defaultSleep,
  log = () => {},
}) {
  if (!server) throw new TypeError('server is required');
  if (!session || session.version !== SESSION_VERSION) throw new TypeError('session must come from prepareLanding');
  const { relayer, recipient, bindHex } = session;
  if (relayerKeypair.publicKey() !== relayer) {
    throw new LandError('sign', 'RelayerMismatch', `the session was prepared for relayer ${relayer}`);
  }
  const { signed, expirations } = checkSignedEntries(session, { signedEntries, signedEntryXdr });

  let seq = session.sequence;
  if (refreshSequence) {
    try {
      seq = (await server.getAccount(relayer)).sequenceNumber();
    } catch (e) {
      throw new LandError('load-relayer', 'RelayerMissing', `cannot load relayer ${relayer}: ${e.message}`);
    }
  }
  // past the signature's expiry the network drops the transaction: it cannot fail on the ledger and cost a fee
  const maxLedger = Math.min(...expirations) + 1;
  const enforced = await enforceLanding({ server, session, signed, expirations, sequence: seq, maxFeeStroops: simulateOnly ? null : maxFeeStroops, maxLedger, log });
  const sim2 = enforced.raw;
  const resources = enforced.resources;
  const common = { recipient, bind: bindHex, relayer, latestLedger: session.latestLedger, validUntilLedger: session.validUntilLedger };

  if (simulateOnly) {
    return {
      simulated: true,
      ...common,
      wouldReturn: sim2.result?.retval ? scValToNative(sim2.result.retval) : null,
      resources: { record: session.recordResources, enforce: resources, assembled: describeResources(enforced.sim) },
    };
  }

  // Assembled (with the disk-read padding) from the enforcing simulation; the quote was checked on it.
  const tx = assembleLanding({ session, signed, sim: enforced.sim, sequence: seq, maxLedger });
  // every check passed and the network asks no more than the quote: this one goes out
  if (beforeSend) await beforeSend();
  tx.sign(relayerKeypair);
  const localHash = hex(tx.hash());
  log('send');
  let sent;
  for (let attempt = 0; ; attempt++) {
    try {
      sent = await server.sendTransaction(tx);
    } catch (e) {
      if (networkRetries <= 0) throw e;
      if (attempt >= networkRetries) {
        throw new LandError(
          'send',
          'SendUncertain',
          `sendTransaction failed ${attempt + 1} times (${e.message}); transaction ${localHash} may still land: look it up before building another`,
          { hash: localHash },
        );
      }
      log(`send failed (${e.message}); looking up ${localHash} before sending the same envelope again`);
      await sleep(pollIntervalMs);
      let seen = null;
      try {
        seen = await server.getTransaction(localHash);
      } catch {
        // unknown: the identical envelope is safe to send again
      }
      if (seen && seen.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
        sent = { status: 'PENDING', hash: localHash };
        break;
      }
      continue;
    }
    if (sent.status === 'TRY_AGAIN_LATER' && attempt < networkRetries) {
      log('send: TRY_AGAIN_LATER; sending the same envelope again');
      await sleep(pollIntervalMs);
      continue;
    }
    break;
  }
  if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') {
    const code = sent.errorResult?.result?.type ?? sent.status;
    const fromEvents = contractErrorsFromEvents(sent.diagnosticEvents);
    throw new LandError('send', code, `sendTransaction ${sent.status}: ${code}`, {
      hash: sent.hash,
      contractCode: fromEvents[0],
      errorResult: sent.errorResult?.toJson?.(),
    });
  }
  const hash = sent.hash;

  // the RPC is asked for as long as the transaction can still get into a ledger, and a minute more
  const lifeMs = session.timeoutSec > 0 ? session.timeoutSec * 1000 : (maxLedger - session.latestLedger) * 10_000;
  const r = await confirmLanding({
    server,
    hash,
    maxLedger,
    maxTime: Number(tx.timeBounds?.maxTime ?? 0),
    pollAttempts: pollAttempts ?? Math.ceil((lifeMs + 60_000) / Math.max(1, pollIntervalMs)),
    pollIntervalMs,
    sleep,
    log,
  });
  return {
    hash,
    ledger: r.ledger,
    landed: r.returnValue ? scValToNative(r.returnValue) : null,
    resultMetaXdr: r.resultMetaXdr?.toXdr?.('base64') ?? null,
    declaredFeeStroops: BigInt(tx.fee),
    ...common,
    resources,
  };
}

/**
 * Polls a transaction the network accepted until its ledger: the getTransaction answer (SUCCESS), or throws the
 * reason it failed (failedLandingError). A dropped connection is polled again.
 * `maxLedger`, `maxTime` (Unix seconds): the transaction's own bounds; once the network is past one of them and
 * the transaction is in no ledger, it never will be (NotApplied: nothing landed, no fee charged). After
 * `pollAttempts` polls without either answer: Timeout, and the transaction may still land.
 * `onLedger(sequence)`: the network's latest ledger, as each answer reports it.
 */
export async function confirmLanding({ server, hash, maxLedger = null, maxTime = null, pollAttempts, pollIntervalMs = 2000, sleep = defaultSleep, log = () => {}, onLedger = () => {} }) {
  for (let i = 0; i < pollAttempts; i++) {
    let r;
    try {
      r = await server.getTransaction(hash);
    } catch (e) {
      log(`getTransaction failed (${e.message}); polling again`);
      await sleep(pollIntervalMs);
      continue;
    }
    if (Number.isInteger(r.latestLedger)) onLedger(r.latestLedger);
    if (r.status === 'NOT_FOUND') {
      if (maxLedger && Number.isInteger(r.latestLedger) && r.latestLedger >= maxLedger) {
        throw new LandError('poll', 'NotApplied', `transaction ${hash} is in no ledger up to ${r.latestLedger}, and its ledger bound (the recipient's signature) let it apply only before ${maxLedger}: nothing landed and no fee was charged; prepare the landing again`, { hash });
      }
      if (maxTime && Number(r.latestLedgerCloseTime) > maxTime) {
        throw new LandError('poll', 'NotApplied', `transaction ${hash} is in no ledger closed up to ${new Date(Number(r.latestLedgerCloseTime) * 1000).toISOString()}, and its time bound let it apply only until ${new Date(maxTime * 1000).toISOString()}: nothing landed and no fee was charged; prepare the landing again`, { hash });
      }
    }
    if (r.status === 'SUCCESS') return r;
    if (r.status === 'FAILED') throw failedLandingError(r, hash);
    await sleep(pollIntervalMs);
  }
  throw new LandError('poll', 'Timeout', `transaction ${hash} not seen after ${pollAttempts} polls`, { hash });
}

/** The LandError (stage 'failed') for a getTransaction answer with status FAILED: the contract error from its events, else the result code. */
export function failedLandingError(r, hash) {
  const metaEvents = r.resultMetaXdr?.type === 'v4' ? r.resultMetaXdr.v4?.diagnosticEvents ?? [] : [];
  const codes = contractErrorsFromEvents([...(r.diagnosticEventsXdr ?? []), ...metaEvents]);
  const d = codes.length ? describeCode(codes[0]) : null;
  const resultCode = r.resultXdr?.result?.type ?? 'txFailed';
  return new LandError('failed', d ? contractErrorCode(d) : resultCode, `transaction ${hash} failed: ${d ? contractErrorLabel(d) : resultCode}`, {
    hash,
    ledger: r.ledger,
    contractCode: d?.contractCode,
    circleName: d?.circleName ?? undefined,
    result: r.resultXdr?.toJson?.(),
  });
}

/**
 * Land one attested CCTP message: prepareLanding, the recipient signs locally,
 * submitLanding. `usdc` (required) is the token contract the recipient's entry may touch. Returns
 *   { hash, ledger, landed, resultMetaXdr (base64), recipient, bind, resources, declaredFeeStroops,
 *     networkFeeStroops (the quote it landed under), requotes }
 * or, with simulateOnly, { simulated: true, wouldReturn, resources: {record, enforce}, ... }
 * without submitting anything.
 *
 * The network fee is guarded like the relayer service's: the transaction is never signed when it asks
 * for more than the quote (prepareLanding's networkFeeStroops, from `recentCostStroops` and the floor).
 * When it does, the landing is re-quoted on what the network asked for it (prepared again with that
 * resource fee as `askedResourceFeeStroops`: ceil(1.25 x it) + the inclusion fee + the padding, and
 * signed again by recipientSign), at most `maxRequotes` times (MAX_REQUOTES; 0 refuses at once), then
 * NetworkFeeAboveQuote.
 *
 * recipientSign: (entries, latestLedger, ctx) => signedEntries (may be async).
 *   ctx = { validUntilLedger, networkPassphrase, recipient, expect, networkFeeStroops, requote } is
 *   advisory; a wallet should check against its own expectations (see signRecipientEntries).
 */
export async function land({
  server,
  networkPassphrase,
  contractId,
  relayerKeypair,
  recipientSign,
  messageHex,
  attestationHex,
  fee,
  xlm,
  usdc,
  validForLedgers = 60,
  inclusionFee = BASE_FEE,
  networkFeeFloorStroops,
  recentCostStroops = 0n,
  maxRequotes = MAX_REQUOTES,
  timeoutSec = 180,
  simulateOnly = false,
  pollAttempts = null,
  pollIntervalMs = 2000,
  sleep = defaultSleep,
  log = () => {},
}) {
  if (!server) throw new TypeError('server is required');
  if (!networkPassphrase) throw new TypeError('networkPassphrase is required');
  if (typeof recipientSign !== 'function') throw new TypeError('recipientSign must be a function');
  if (!Number.isInteger(maxRequotes) || maxRequotes < 0) throw new TypeError('maxRequotes must be a non-negative integer');
  const recent = toBigInt(recentCostStroops ?? 0n, 'recentCostStroops');
  let asked = null; // an upward re-quote is priced on what the network asked for this landing, never on the recent cost
  for (let requote = 0; ; requote++) {
    const prep = await prepareLanding({
      server,
      networkPassphrase,
      contractId,
      relayer: relayerKeypair,
      messageHex,
      attestationHex,
      fee,
      xlm,
      usdc,
      validForLedgers,
      inclusionFee,
      networkFeeFloorStroops,
      recentCostStroops: recent,
      askedResourceFeeStroops: asked,
      timeoutSec,
      log,
    });
    // The recipient signs (a wallet in production).
    const { latestLedger, validUntilLedger, recipient, expect, networkFeeStroops } = prep;
    const returned = await recipientSign(prep.entries, latestLedger, { validUntilLedger, networkPassphrase, recipient, expect, networkFeeStroops, requote });
    try {
      const r = await submitLanding({
        server,
        relayerKeypair,
        session: prep.session,
        signedEntries: returned,
        simulateOnly,
        maxFeeStroops: networkFeeStroops,
        pollAttempts,
        pollIntervalMs,
        sleep,
        log,
      });
      return { ...r, networkFeeStroops, requotes: requote };
    } catch (e) {
      if (!(e instanceof LandError && e.code === 'NetworkFeeAboveQuote') || requote >= maxRequotes) throw e;
      log(`network fee: the network asks ${e.asked} stroops, above the quoted ${e.quoted}; re-quoting (${requote + 1}/${maxRequotes})`);
      asked = e.askedResourceFee;
    }
  }
}
