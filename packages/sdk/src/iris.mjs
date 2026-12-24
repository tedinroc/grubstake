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
 * Iris gave no usable answer. `status` is the HTTP status (null when there was none), `retryAfterMs` the wait it
 * asked for (0: none), and `retry` whether asking again can help: a busy or failing service or a lost connection,
 * never a refused request.
 */
export class IrisError extends Error {
  constructor(message, { status = null, retryAfterMs = 0, retry = false, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'IrisError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.retry = retry;
  }
}

/** A Retry-After header in seconds, as ms; 0 without one (or with a date). */
function retryAfterMs(res) {
  const v = res.headers?.get?.('retry-after')?.trim() ?? '';
  return /^\d{1,6}$/.test(v) ? Number(v) * 1000 : 0;
}

/** Whether an answer's message is one that `fits` takes; one in another format is not. */
function fitting(m, fits) {
  try {
    return fits(parseMessage(m.message));
  } catch {
    return false;
  }
}

/**
 * One lookup, by the burn's transaction hash or by the CCTP nonce (after a re-attestation).
 * Returns { status: 'pending' } until Circle has attested (with `unknown: true` while it knows no such burn), then
 * { status: 'complete', message, attestation, parsed }. A transaction can hold several burns: the first attested one, or,
 * with `fits(parsed)`, the first that fits, and one that does not only once all are attested. An HTTP error is an
 * IrisError; what `fetchImpl` throws is thrown as it is.
 */
export async function lookup({ sourceDomain, txHash, nonce, base = IRIS_SANDBOX, fetchImpl = fetch, fits }) {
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
  if (res.status === 404) return { status: 'pending', unknown: true };
  if (!res.ok) throw new IrisError(`iris ${res.status}`, { status: res.status, retryAfterMs: retryAfterMs(res), retry: res.status === 429 || res.status >= 500 });
  let body;
  try {
    body = await res.json();
  } catch (e) {
    throw new IrisError(`iris: the answer could not be read (${e.message})`, { status: res.status, retry: true, cause: e }); // cut off, or a proxy's page
  }
  const all = body?.messages ?? [];
  const done = all.filter((x) => x.status === 'complete' && x.attestation && x.attestation !== 'PENDING');
  const m = fits ? (done.find((x) => fitting(x, fits)) ?? (done.length === all.length ? done[0] : undefined)) : done[0];
  if (!m) return { status: 'pending', ...(all.length ? {} : { unknown: true }) };
  return { status: 'complete', message: m.message, attestation: m.attestation, parsed: parseMessage(m.message) };
}

/**
 * Poll until complete or until `timeoutMs` passes. Standard finality on Base Sepolia takes minutes.
 * A 429, a 5xx and a lost connection are asked again like "not yet" (after the wait Iris named, when that is longer
 * than `intervalMs`). A refused request, a message that does not parse, and a fetch that throws an AbortError end the
 * wait. So does `signal`, at once and with its reason, also between two requests.
 */
export async function waitForAttestation({ intervalMs = 10_000, timeoutMs = 30 * 60_000, sleep, fetchImpl = fetch, signal, ...q }) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  const nap =
    sleep ??
    ((ms) =>
      new Promise((resolve, reject) => {
        const stop = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', stop);
          resolve();
        }, ms);
        signal?.addEventListener('abort', stop, { once: true });
      }));
  const until = Date.now() + timeoutMs;
  const asked = async (url, init) => {
    try {
      return await fetchImpl(url, signal ? { ...init, signal } : init);
    } catch (e) {
      signal?.throwIfAborted();
      if (e?.name === 'AbortError') throw e;
      throw new IrisError(`iris: no answer (${e?.message ?? e})`, { retry: true, cause: e });
    }
  };
  for (;;) {
    signal?.throwIfAborted();
    let wait = intervalMs;
    let last = '';
    try {
      const r = await lookup({ ...q, fetchImpl: asked });
      if (r.status === 'complete') return r;
    } catch (e) {
      signal?.throwIfAborted(); // also when it ended the reading of an answer
      if (!(e instanceof IrisError && e.retry)) throw e;
      wait = Math.max(intervalMs, e.retryAfterMs);
      last = `; the last request got ${e.message}`;
    }
    if (Date.now() + wait > until) throw new Error(`attestation not ready before timeout${last}`);
    await nap(wait);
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
