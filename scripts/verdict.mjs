// What the ledger said about a transaction: its error events with their names, the operation's result, and how far the
// call got. Used by the scripts that send refusals on purpose (evidence.mjs, sign-first-run.mjs).
// `g` is the testnet RPC's parsed getTransaction answer.
import { StrKey } from '@stellar/stellar-sdk';
import { CIRCLE_ERRORS, LAND_ERRORS, OFFER_ERRORS, SAC_ERRORS } from '../packages/sdk/src/land.mjs';

export const explorer = (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`;

/** The name of a contract or host error; `own`: the Grubstake contract the transaction called. */
export function errorName(contract, error, own) {
  if (!error) return null;
  if (typeof error.contract === 'number') {
    const n = error.contract;
    // Codes below 100 are the host's built-in contract errors, shared by the Stellar Asset
    // Contract and account authentication (#5 AuthenticationError); Grubstake's own start at 101.
    if (n < 100) return SAC_ERRORS[n] ?? `Contract#${n}`;
    // A Circle error passed up through the landing frame keeps Circle's code.
    return (contract === own ? (LAND_ERRORS[n] ?? OFFER_ERRORS[n]) : null) ?? CIRCLE_ERRORS[n] ?? `Contract#${n}`;
  }
  const [type, code] = Object.entries(error)[0] ?? [];
  return type ? `${type}:${code}` : null;
}

const jsonOf = (ev) => (ev.toJson ? ev.toJson() : ev);

/** Error events of a transaction, in emission order (the first is where it failed). */
export function decodeErrors(g, own) {
  const out = [];
  for (const ev of g.diagnosticEventsXdr ?? []) {
    const j = jsonOf(ev);
    const v0 = j?.event?.body?.v0;
    if (!v0 || v0.topics?.[0]?.symbol !== 'error') continue;
    const error = v0.topics[1]?.error ?? null;
    const items = Array.isArray(v0.data?.vec) ? v0.data.vec : [v0.data];
    const text = items.find((x) => x && typeof x === 'object' && 'string' in x)?.string ?? null;
    const contract = j.event.contract_id ?? null;
    out.push({ contract, error, name: errorName(contract, error, own), text });
  }
  return out;
}

/** The result of the contract call: "trapped" when a contract or the host refused, another word when resources ran out. */
export function opResult(g) {
  const r = JSON.stringify(g.resultXdr?.toJson?.() ?? null);
  return r.match(/"invoke_host_function":\{?"(\w+)"/)?.[1] ?? r.slice(0, 120);
}

/** How far the call got: contract calls, returns, token events and errors, in order. */
export function trace(g) {
  const short = (c) => (c ? `${c.slice(0, 6)}…` : '-');
  const out = [];
  for (const ev of g.diagnosticEventsXdr ?? []) {
    const j = jsonOf(ev);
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

/**
 * The record of one attempt. `intended` ({ what, ok(reason) }): what a refusal has to show, checked against the first error
 * event; `asIntended` is false for one that failed for its resources or its footprint, or did not fail.
 */
export function verdict(hash, g, { own, intended = null, meta = {} } = {}) {
  const errors = g.status === 'FAILED' ? decodeErrors(g, own) : [];
  const reason = errors[0] ?? null;
  const op = opResult(g);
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
