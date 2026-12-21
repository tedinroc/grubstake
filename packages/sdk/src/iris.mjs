// Poll Circle's Iris attestation service for a burn's message and attestation, and ask it to
// re-attest an expired Fast-transfer message.
// Sandbox (testnet) by default. `fetchImpl` is injectable so tests never touch the network.
import { parseMessage } from './message.mjs';

export const IRIS_SANDBOX = 'https://iris-api-sandbox.circle.com';
export const IRIS_MAINNET = 'https://iris-api.circle.com';

/** A CCTP V2 nonce (bytes32, hex with or without 0x) -> the "0x..." form Iris takes. */
function nonceParam(nonce) {
  const h = typeof nonce === 'string' ? nonce.trim().toLowerCase().replace(/^0x/, '') : '';
  if (!/^[0-9a-f]{64}$/.test(h)) throw new Error('nonce must be the 32-byte CCTP nonce in hex');
  return `0x${h}`;
}

/**
 * One lookup, by the burn's transaction hash or by the CCTP nonce (after a re-attestation).
 * Returns { status: 'pending' } until Circle has attested, then
 * { status: 'complete', message, attestation, parsed }.
 */
export async function lookup({ sourceDomain, txHash, nonce, base = IRIS_SANDBOX, fetchImpl = fetch }) {
  let query;
  if (txHash !== undefined) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new Error('txHash must be 0x + 64 hex digits');
    query = `transactionHash=${txHash}`;
  } else if (nonce !== undefined) {
    query = `nonce=${nonceParam(nonce)}`;
  } else {
    throw new Error('txHash or nonce is required');
  }
  const url = `${base}/v2/messages/${Number(sourceDomain)}?${query}`;
  const res = await fetchImpl(url, { headers: { accept: 'application/json' } });
  if (res.status === 404) return { status: 'pending' };
  if (!res.ok) throw new Error(`iris ${res.status}`);
  const body = await res.json();
  const m = (body.messages ?? []).find((x) => x.status === 'complete' && x.attestation && x.attestation !== 'PENDING');
  if (!m) return { status: 'pending' };
  return { status: 'complete', message: m.message, attestation: m.attestation, parsed: parseMessage(m.message) };
}

/** Poll until complete or until `timeoutMs` passes. Standard finality on Base Sepolia takes minutes. */
export async function waitForAttestation({ intervalMs = 10_000, timeoutMs = 30 * 60_000, sleep, ...q }) {
  const nap = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const until = Date.now() + timeoutMs;
  for (;;) {
    const r = await lookup(q);
    if (r.status === 'complete') return r;
    if (Date.now() + intervalMs > until) throw new Error('attestation not ready before timeout');
    await nap(intervalMs);
  }
}

/** Iris refused a re-attestation; `status` is the HTTP status, `circleCode`/`circleMessage` Circle's body. */
export class ReattestError extends Error {
  constructor(status, circleCode, circleMessage) {
    super(`iris reattest ${status}${circleMessage ? `: ${circleMessage}` : ''}`);
    this.name = 'ReattestError';
    this.status = status;
    this.circleCode = circleCode;
    this.circleMessage = circleMessage;
  }
}

/**
 * Ask Circle to re-attest a message, which revives an expired Fast-transfer burn with a fresh
 * expirationBlock (the CCTP nonce, and so the landing's `bind`, stays the same).
 *
 * Circle's API: POST /v2/reattest/{nonce} on the Iris host, no body; 200 answers
 * { message: "Re-attestation successfully requested for nonce.", nonce }, 400 and 404 answer
 * { code, message }. Sources: https://developers.circle.com/api-reference/cctp/all/reattest-message
 * (OpenAPI: post /v2/reattest/{nonce}, servers iris-api-sandbox / iris-api) and the section on
 * expired Fast Transfer burns in https://developers.circle.com/cctp/references/technical-guide
 * (re-attestation has no deadline while the burn exists on the source chain; afterwards the new
 * attestation is read from GET /v2/messages). The nonce is the message's bytes32 nonce.
 * This only starts the process: poll `lookup({ sourceDomain, nonce })` for the new message and
 * attestation, quote it again (the fee Circle took may differ) and have the recipient sign again.
 *
 * Returns { requested: true, nonce, message } (Circle's echo of the nonce and its text).
 */
export async function reattest({ nonce, base = IRIS_SANDBOX, fetchImpl = fetch }) {
  const n = nonceParam(nonce);
  const res = await fetchImpl(`${base}/v2/reattest/${n}`, { method: 'POST', headers: { accept: 'application/json' } });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) throw new ReattestError(res.status, body?.code ?? null, typeof body?.message === 'string' ? body.message : null);
  return { requested: true, nonce: body?.nonce ?? n, message: typeof body?.message === 'string' ? body.message : null };
}
