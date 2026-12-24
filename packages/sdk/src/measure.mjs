// What a signed landing costs, measured by the wallet itself against the pinned network's public RPC
// (read-only: getHealth and simulateTransaction in enforcing mode; nothing is ever sent).
//
// The wallet page signs the recipient's entry locally, then, before that signed entry leaves the tab
// for the relayer, builds the very transaction the relayer will send (source = the pinned relayer, the
// pinned landing contract, the same six arguments, the relayer's own source-account authorization and
// the signed entry) and simulates it in enforcing mode. The resource fee that simulation reports is
// what the network will ask the relayer for; the page bounds the relayer's quoted network fee by it
// (quote.mjs measuredNetworkFeeCap) instead of taking the relayer's word or its history.
//
// Sending the signed entry to a public RPC is safe. The entry authorizes only
// land(relayer = the pinned relayer, bind = this message's nonce, fee, xlm) on the pinned contract;
// the contract also requires the relayer's own authorization of the call (relayer.require_auth over
// all six arguments), which only the relayer's signature on the transaction envelope gives. Whoever
// sees the entry (the RPC operator included) cannot land it, change its fee or pay the fee to anyone
// else; only the pinned relayer could submit it, at the terms the visitor already signed.
import { Account, Address, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { buildLandOperation, landAuthArgs } from './land.mjs';
import { networkName } from './quote.mjs';

/** The public Soroban RPC of each network the page may measure against (none pinned for mainnet yet). */
export const RPC_BY_NETWORK = Object.freeze({
  testnet: 'https://soroban-testnet.stellar.org',
  mainnet: null, // SDF runs no public mainnet RPC: pin a provider's URL before any mainnet use
});

/** The public RPC for a network, by name or passphrase; null when none is pinned. */
export const rpcFor = (network) => RPC_BY_NETWORK[networkName(network)] ?? null;

/** How long one RPC call may take before the page treats the RPC as unreachable (this link: 1-8 s). */
export const RPC_TIMEOUT_MS = 20_000;
/** A lost connection is tried once more after this pause: every call here only reads. */
export const RPC_RETRY_MS = 500;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The public RPC could not be asked: the request got no answer (a network failure or a timeout), or,
 * for getHealth only, an error answer (getHealth carries nothing from the relayer, so an error there
 * means the RPC is not usable right now). The page then falls back to the relayer's public history.
 */
export class RpcUnreachable extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'RpcUnreachable';
    Object.assign(this, extra);
  }
}

/**
 * The public RPC answered, but not with a result: an HTTP error status (a 5xx included), something that
 * is not JSON, a JSON-RPC error, or no result. For the simulation of a signed landing this is a refusal,
 * never a reason to fall back: the transaction carries what the relayer served (the rehearsal message),
 * and an oversized or odd one can make the RPC answer 500 instead of a resource fee.
 */
export class RpcRefused extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'RpcRefused';
    this.code = 'RpcRefused';
    Object.assign(this, extra);
  }
}

/** The public RPC simulated the signed landing and the network would refuse it. */
export class LandingWouldFail extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'LandingWouldFail';
    this.code = 'LandingWouldFail';
    Object.assign(this, extra);
  }
}

/**
 * One JSON-RPC call. No answer at all (a network failure twice in a row, a timeout, no RPC pinned) is
 * RpcUnreachable; an answer without a result (an HTTP error status, not JSON, a JSON-RPC error) is RpcRefused.
 * `timeoutMs` covers both tries.
 */
export async function rpcCall({ rpcUrl, method, params, fetchImpl = globalThis.fetch, timeoutMs = RPC_TIMEOUT_MS, retryMs = RPC_RETRY_MS }) {
  if (!rpcUrl) throw new RpcUnreachable('no public RPC is pinned for this network');
  const init = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
    signal: AbortSignal.timeout(timeoutMs),
  };
  let res;
  for (let tries = 1; ; tries++) {
    try {
      res = await fetchImpl(rpcUrl, init);
      break;
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new RpcUnreachable('timeout');
      if (tries > 1) throw new RpcUnreachable(e?.message ?? String(e));
      await pause(retryMs);
    }
  }
  if (!res.ok) throw new RpcRefused(`the RPC answered ${res.status}`, { status: res.status });
  let body;
  try {
    body = await res.json();
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new RpcUnreachable('timeout');
    throw new RpcRefused('the RPC answered something that is not JSON');
  }
  if (body?.error) throw new RpcRefused(`the RPC refused ${method}: ${body.error.message ?? JSON.stringify(body.error)}`);
  if (!body || typeof body.result !== 'object' || body.result === null) throw new RpcRefused(`the RPC sent no result for ${method}`);
  return body.result;
}

/**
 * The public RPC's latest ledger (getHealth: a small answer). Any failure here is RpcUnreachable: the
 * request carries nothing from the relayer, so an error answer only says the RPC is not usable now. It is
 * asked once more after an error answer too.
 */
export async function publicLatestLedger({ rpcUrl, fetchImpl, timeoutMs, retryMs = RPC_RETRY_MS }) {
  let r;
  for (let tries = 1; ; tries++) {
    try {
      r = await rpcCall({ rpcUrl, method: 'getHealth', fetchImpl, timeoutMs, retryMs });
      break;
    } catch (e) {
      if (!(e instanceof RpcRefused)) throw e;
      if (tries > 1) throw new RpcUnreachable(e.message, { status: e.status });
      await pause(retryMs);
    }
  }
  if (!Number.isSafeInteger(r.latestLedger) || r.latestLedger <= 0) throw new RpcUnreachable('the RPC reported no latest ledger');
  return r.latestLedger;
}

/** One contract call in an authorization tree, with the calls below it. */
export const invocation = (contractId, fn, args, subs = []) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contractId).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: subs,
  });

/**
 * The relayer's own authorization of a landing, as a recording simulation returns it (source-account
 * credentials): `land` with all six arguments and, when xlm > 0, the XLM SAC transfer of the advance
 * from the relayer to the recipient below it (contracts/gangway: `relayer.require_auth()`, then
 * `xlm_sac.transfer(relayer, recipient, xlm)`). Built here so the wallet needs nothing from the relayer.
 */
export function relayerAuthEntry({ contractId, xlmSac, relayer, recipient, bindHex, fee, xlm, messageHex, attestationHex }) {
  const args = [
    ...landAuthArgs({ relayer, bindHex, fee, xlm }),
    nativeToScVal(hexToBytes(messageHex), { type: 'bytes' }),
    nativeToScVal(hexToBytes(attestationHex), { type: 'bytes' }),
  ];
  return sourceAuthEntry({ contractId, fn: 'land', args, xlmSac, relayer, recipient, xlm });
}

/** The source account's entry for `fn(args)` on `contractId` (land, or land_presigned: offer.mjs), with the XLM advance below it. */
export function sourceAuthEntry({ contractId, fn, args, xlmSac, relayer, recipient, xlm }) {
  const subs = BigInt(xlm) > 0n ? [invocation(xlmSac, 'transfer', [new Address(relayer).toScVal(), new Address(recipient).toScVal(), nativeToScVal(BigInt(xlm), { type: 'i128' })])] : [];
  return new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: invocation(contractId, fn, args, subs) });
}

function hexToBytes(h) {
  const s = String(h).replace(/^0x/i, '');
  return Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
}

/**
 * The transaction the relayer will send for this landing, as the wallet builds it from the pinned
 * deployment and its own expectation (never from the relayer's answer): source = the pinned relayer,
 * one `land` call on the pinned contract with the expected arguments, authorized by the relayer's
 * source-account entry and the recipient's signed entry. Simulation ignores the sequence number.
 */
export function measuredLandingTx({ pinned, instance, expect, recipient, messageHex, attestationHex, signedEntry, inclusionFee = '100' }) {
  const inst = pinned.instances[instance];
  if (!inst?.xlmSac) throw new TypeError(`the pinned instance '${instance}' names no XLM SAC`);
  const relayer = inst.relayer ?? pinned.relayer; // the instance's own relayer account (wallet.mjs instanceRelayer)
  const call = { contractId: inst.contract, relayer, bindHex: expect.bindHex, fee: expect.fee, xlm: expect.xlm, messageHex, attestationHex };
  const auth = [relayerAuthEntry({ ...call, xlmSac: inst.xlmSac, recipient }), typeof signedEntry === 'string' ? xdr.SorobanAuthorizationEntry.fromXDR(signedEntry, 'base64') : signedEntry];
  return new TransactionBuilder(new Account(relayer, '0'), { fee: String(inclusionFee), networkPassphrase: pinned.networkPassphrase })
    .addOperation(buildLandOperation({ ...call, auth }))
    .setTimeout(0)
    .build();
}

/**
 * Enforcing simulation of the signed landing on the public RPC. Returns { resourceFee (bigint),
 * latestLedger }. Throws RpcUnreachable only when the request got no answer (network failure,
 * timeout); RpcRefused when the RPC answered without a resource fee (an HTTP 5xx for an oversized
 * transaction, a JSON-RPC error, no fee); LandingWouldFail (with the contract error decoded by the
 * caller from `detail`) when the network would refuse the landing.
 */
export async function simulateSignedLanding({ tx, rpcUrl, fetchImpl, timeoutMs }) {
  const r = await rpcCall({ rpcUrl, method: 'simulateTransaction', params: { transaction: tx.toXDR(), authMode: 'enforce' }, fetchImpl, timeoutMs });
  if (typeof r.error === 'string' && r.error) {
    throw new LandingWouldFail(`the public RPC's enforcing simulation of the signed landing failed: ${r.error.split('\n')[0]}`, { detail: r.error, latestLedger: r.latestLedger });
  }
  if (r.restorePreamble) throw new LandingWouldFail('some ledger entries the landing reads are archived; they must be restored first', { latestLedger: r.latestLedger });
  if (typeof r.minResourceFee !== 'string' || !/^\d+$/.test(r.minResourceFee)) throw new RpcRefused('the RPC reported no resource fee for the simulation');
  return { resourceFee: BigInt(r.minResourceFee), latestLedger: r.latestLedger };
}
