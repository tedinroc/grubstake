// What the network answers when a deposit is tried in another way, asked before its owner accepts it:
//
//   - Circle's forwarder called on its own, for an address that cannot hold the token yet;
//   - the same deposit from a relayer that takes another fee than the one that was signed, or from another
//     relayer's address, next to a run with exactly what was signed.
//
// Every try is one simulateTransaction on the pinned network's public RPC. Nothing is sent to the network and nothing
// is written to the ledger. The verdict is the RPC's: this module builds the transaction, asks, and names the error
// that came back. It never decides by itself that a fee is wrong, which is what the run with the signed fee shows:
// the same code with the signed number is answered with a success.
//
// The signature used here is the one the wallet would give for the relayer's quote (page.mjs signForLanding, with all
// its checks). The RPC sees it; only the relayer it names could use it, for that message, fee and XLM (measure.mjs).
import { Account, Contract, TransactionBuilder, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import { decodeContractError } from './land.mjs';
import { RpcRefused, RpcUnreachable, measuredLandingTx, rpcCall, rpcFor } from './measure.mjs';
import { lowerDecision, lowerWanted, signForLanding } from './page.mjs';
import { instanceRelayer } from './wallet.mjs';

/** How long one try may take. A deposit never waits for it. */
export const TRIAL_TIMEOUT_MS = 12_000;

/** The largest fee that can be tried: what an i128 holds. */
const I128_MAX = (1n << 127n) - 1n;

/** The first error in a simulation's text, as the host prints it: "Error(Contract, #13)", "Error(Auth, InvalidAction)". */
const HOST_ERROR = /Error\((\w+), (#?\w+)\)/;

/**
 * A failed simulation in terms of what refused it, from the RPC's own text (`said`: hostSentence's, when it gave one).
 * Returns { reason, error, name }:
 *   noTrustline  the token contract: the address has no trustline (SAC #13)
 *   noAccount    the token contract: the address has no account (SAC #6)
 *   signature    the host: the signature does not cover this call
 *   expired      the host: the signature was for this call, and its ledger window is over
 *   received     Circle: this message has been received already
 *   circle       another of Circle's errors, by name
 *   contract     another contract error: Grubstake's own by name, else its number
 *   other        anything else: `error` is what the host printed, null when it printed none
 */
export function explainRefusal(text, said = null) {
  const error = HOST_ERROR.exec(typeof text === 'string' ? text : '')?.[0] ?? null;
  const d = decodeContractError(error);
  if (d) {
    const name = d.name ?? d.circleName ?? d.sacName ?? null;
    const reason = d.sacName === 'TrustlineMissingError' ? 'noTrustline'
      : d.sacName === 'AccountMissingError' ? 'noAccount'
      : d.circleName === 'NonceAlreadyUsed' ? 'received'
      : d.circleName ? 'circle'
      : 'contract';
    return { reason, error, name };
  }
  if (error?.startsWith('Error(Auth, ')) return { reason: /signature has expired/.test(`${text} ${said}`) ? 'expired' : 'signature', error, name: null };
  return { reason: 'other', error, name: null };
}

/**
 * The network's own sentence about a failure: the message of the first error among the simulation's diagnostic events
 * ("trustline entry is missing for account G…"), or null. The events are there to be read by people, so anything odd in
 * them is left out rather than guessed at.
 */
export function hostSentence(events) {
  if (!Array.isArray(events)) return null;
  for (const raw of events) {
    try {
      const { topics, data } = xdr.DiagnosticEvent.fromXDR(raw, 'base64').event.body.v0;
      if (scValToNative(topics[0]) !== 'error') continue;
      const said = [scValToNative(data)].flat();
      if (typeof said[0] !== 'string') return null;
      return said.filter((x) => typeof x === 'string' || typeof x === 'number' || typeof x === 'bigint').join(' ');
    } catch {
      // not an event this module can read
    }
  }
  return null;
}

const arrives = (ledger) => ({ outcome: 'arrives', reason: null, error: null, name: null, said: null, ledger });
const unknown = (reason, said) => ({ outcome: 'unknown', reason, error: null, name: null, said, ledger: null });

/**
 * One try: `tx` simulated on the public RPC. The answer is { outcome, reason, error, name, said, ledger }:
 *   arrives  the network would accept it as it is
 *   refused  the network would refuse it: `reason`, `error` and `name` from explainRefusal, `said` the network's sentence
 *   unknown  nobody decided: 'noAnswer' (the RPC could not be reached in time) or 'noResult' (it answered without one)
 */
async function simulate(tx, authMode, { pinned, rpcUrl = rpcFor(pinned.network), fetchImpl = globalThis.fetch, timeoutMs = TRIAL_TIMEOUT_MS }) {
  let r;
  try {
    r = await rpcCall({ rpcUrl, method: 'simulateTransaction', params: { transaction: tx.toXDR(), authMode }, fetchImpl, timeoutMs });
  } catch (e) {
    if (e instanceof RpcUnreachable) return unknown('noAnswer', e.message);
    if (e instanceof RpcRefused) return unknown('noResult', e.message);
    throw e;
  }
  const ledger = r.latestLedger ?? null;
  if (typeof r.error === 'string' && r.error) {
    const said = hostSentence(r.events);
    return { outcome: 'refused', ...explainRefusal(r.error, said), said, ledger };
  }
  if (r.restorePreamble || typeof r.minResourceFee !== 'string') return unknown('noResult', r.restorePreamble ? 'archived ledger entries' : 'no resource fee');
  return arrives(ledger);
}

const bytesOf = (h) => nativeToScVal(Uint8Array.from(String(h).replace(/^0x/i, '').match(/../g) ?? [], (x) => parseInt(x, 16)), { type: 'bytes' });

/** The pinned forwarder's own call, from the instance's relayer (an account that exists and holds the token). */
export function forwarderAloneTx({ m, pinned }) {
  const inst = pinned.instances[m.instance];
  return new TransactionBuilder(new Account(instanceRelayer(pinned, m.instance), '0'), { fee: '100', networkPassphrase: pinned.networkPassphrase })
    .addOperation(new Contract(inst.forwarder).call('mint_and_forward', bytesOf(m.messageHex), bytesOf(m.attestationHex)))
    .setTimeout(0)
    .build();
}

/**
 * The forwarder's mint_and_forward with this message and attestation, and nothing else in the transaction. The call needs
 * nobody's authorization; recording mode makes sure that a refusal is not about a missing one.
 */
export async function tryForwarderAlone({ m, pinned, ...rpc }) {
  return simulate(forwarderAloneTx({ m, pinned }), 'record', { pinned, ...rpc });
}

/**
 * Signs the relayer's quote as the wallet would, and runs the deposit with exactly that: the control every other try is
 * compared with. `sign` is page.mjs signForLanding: it checks the quote against the pinned deployment and the fee policy,
 * signs, and simulates the signed deposit on the public RPC. What it refuses to sign is thrown (WalletRefusal), like
 * before a real deposit. A quote from a costlier hour, above what the tab measures now, is replaced once by the lower one
 * the relayer gives (`requoteDown(prep, measuredResourceFee)`), also like a real deposit. Returns { signed, answer }:
 * `signed` is what the other tries reuse.
 */
export async function signQuote({ m, prep, requoteDown = null, config, kp, pinned, fetchImpl = globalThis.fetch, rpcFetch = fetchImpl, rpcUrl = rpcFor(pinned.network), timeoutMs = TRIAL_TIMEOUT_MS, sign = signForLanding }) {
  const signing = (quote) => sign({ m, prep: quote, config, kp, pinned, fetchImpl, rpcFetch, rpcUrl, rpcTimeoutMs: timeoutMs });
  let quote = prep;
  let s;
  try {
    s = await signing(quote);
  } catch (e) {
    if (!requoteDown || !lowerWanted({ e, down: 0 })) throw e;
    quote = await requoteDown(prep, e.resourceFee);
    if (lowerDecision({ fresh: quote, was: prep, asset: pinned.instances[m.instance].asset.split(':')[0] }).action !== 'sign') throw e;
    s = await signing(quote);
  }
  const signed = { fee7: BigInt(s.expect.fee), relayer: instanceRelayer(pinned, m.instance), expect: s.expect, entryXdr: s.signedEntryXdr, recipient: kp.publicKey(), validUntilLedger: Number(quote.validUntilLedger) };
  // signForLanding falls back to public Horizon when the RPC gives no answer: then nobody has run the deposit yet
  return { signed, answer: s.feeCheck.source === 'public-rpc' ? arrives(s.feeCheck.latestLedger ?? null) : unknown('noAnswer', null) };
}

/**
 * The deposit as a relayer would send it with `fee7` (stroops of the token) instead of the signed fee, or from the
 * address `relayer` instead of the relayer that was signed for, always with the signature for the original quote.
 */
export async function tryLanding({ m, pinned, signed, fee7 = signed.fee7, relayer = signed.relayer, ...rpc }) {
  const fee = BigInt(fee7);
  if (fee < 0n || fee > I128_MAX) throw new RangeError('the fee must be 0 or more, and fit the contract');
  const as = { ...pinned, instances: { ...pinned.instances, [m.instance]: { ...pinned.instances[m.instance], relayer } } };
  const tx = measuredLandingTx({ pinned: as, instance: m.instance, expect: { ...signed.expect, fee }, recipient: signed.recipient, messageHex: m.messageHex, attestationHex: m.attestationHex, signedEntry: signed.entryXdr });
  return simulate(tx, 'enforce', { pinned, ...rpc });
}

/** An account that exists and is not the relayer of `instance`: the other instance's relayer, null when both are one. */
export function otherRelayer(pinned, instance) {
  const mine = instanceRelayer(pinned, instance);
  return Object.keys(pinned.instances).map((k) => instanceRelayer(pinned, k)).find((g) => g !== mine) ?? null;
}
