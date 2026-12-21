import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { lookup, waitForAttestation } from '../src/iris.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const real = '0x' + readFileSync(`${root}fixtures/real-testnet-message.hex`, 'utf8').trim();
const TX = '0x' + 'ab'.repeat(32);
const reply = (status, body) => async () => ({ status, ok: status < 400, json: async () => body });

test('pending while Iris has no message, or the attestation is not ready', async () => {
  assert.deepEqual(await lookup({ sourceDomain: 6, txHash: TX, fetchImpl: reply(404, {}) }), { status: 'pending' });
  const notYet = { messages: [{ status: 'pending_confirmations', attestation: 'PENDING', message: '0x' }] };
  assert.deepEqual(await lookup({ sourceDomain: 6, txHash: TX, fetchImpl: reply(200, notYet) }), { status: 'pending' });
});

test('complete message is parsed with the same rules as the contract', async () => {
  const body = { messages: [{ status: 'complete', attestation: '0x' + '11'.repeat(65), message: real }] };
  const r = await lookup({ sourceDomain: 0, txHash: TX, fetchImpl: reply(200, body) });
  assert.equal(r.status, 'complete');
  assert.equal(r.parsed.recipient, 'GCQ3EFKKMOVPXPXIOSJY6FGSZEFFRDRSMGXEKWLF2Y7FO6X72XW2LXJD');
  assert.equal(r.parsed.nonce, '2e1172228f2e3e4d82033bf8a55dd927cc0fa17750900b2ae1df660a8060328c');
});

test('the request goes to the sandbox with the source domain and tx hash', async () => {
  let seen;
  await lookup({ sourceDomain: 6, txHash: TX, fetchImpl: async (u) => ((seen = u), { status: 404, ok: false }) });
  assert.equal(seen, `https://iris-api-sandbox.circle.com/v2/messages/6?transactionHash=${TX}`);
  await assert.rejects(lookup({ sourceDomain: 6, txHash: '0x12', fetchImpl: reply(404, {}) }));
  await assert.rejects(lookup({ sourceDomain: 6, txHash: TX, fetchImpl: reply(500, {}) }), /iris 500/);
});

test('waitForAttestation polls until complete', async () => {
  let n = 0;
  const body = { messages: [{ status: 'complete', attestation: '0x' + '11'.repeat(65), message: real }] };
  const fetchImpl = async () => (++n < 3 ? { status: 404, ok: false } : { status: 200, ok: true, json: async () => body });
  const r = await waitForAttestation({ sourceDomain: 0, txHash: TX, fetchImpl, intervalMs: 1, sleep: async () => {} });
  assert.equal(r.status, 'complete');
  assert.equal(n, 3);
});

// ---------------------------------------------------------------- re-attestation (Fast transfers past expirationBlock)

import { IRIS_MAINNET, ReattestError, reattest } from '../src/iris.mjs';

const NONCE = '2e1172228f2e3e4d82033bf8a55dd927cc0fa17750900b2ae1df660a8060328c';

/** A fetch that records each request and answers with `status` and a JSON (or raw) body. */
function recorder(status, body, raw) {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url, method: init.method ?? 'GET', body: init.body, headers: init.headers });
    return new Response(raw ?? JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  return { seen, fetchImpl };
}

test("reattest: POST /v2/reattest/0x<nonce> on Iris, no body; Circle's answer comes back", async () => {
  const r = recorder(200, { message: 'Re-attestation successfully requested for nonce.', nonce: `0x${NONCE}` });
  const out = await reattest({ nonce: NONCE, fetchImpl: r.fetchImpl });
  assert.deepEqual(out, { requested: true, nonce: `0x${NONCE}`, message: 'Re-attestation successfully requested for nonce.' });
  assert.equal(r.seen.length, 1);
  assert.equal(r.seen[0].url, `https://iris-api-sandbox.circle.com/v2/reattest/0x${NONCE}`);
  assert.equal(r.seen[0].method, 'POST');
  assert.equal(r.seen[0].body, undefined);
  // the same nonce in other spellings, and the mainnet host
  const m = recorder(200, { message: 'ok' });
  await reattest({ nonce: `0X${NONCE.toUpperCase()}`, base: IRIS_MAINNET, fetchImpl: m.fetchImpl });
  assert.equal(m.seen[0].url, `https://iris-api.circle.com/v2/reattest/0x${NONCE}`);
  assert.equal((await reattest({ nonce: NONCE, fetchImpl: recorder(200, {}).fetchImpl })).nonce, `0x${NONCE}`); // no echo: ours
});

test('reattest: Circle refusals become ReattestError with its code and message; a bad nonce never reaches the network', async () => {
  await assert.rejects(reattest({ nonce: NONCE, fetchImpl: recorder(404, { code: 404, message: 'Not found.' }).fetchImpl }), (e) => {
    assert.ok(e instanceof ReattestError);
    assert.deepEqual([e.status, e.circleCode, e.circleMessage], [404, 404, 'Not found.']);
    assert.match(e.message, /iris reattest 404: Not found\./);
    return true;
  });
  await assert.rejects(reattest({ nonce: NONCE, fetchImpl: recorder(400, { code: 400, message: 'Bad request.' }).fetchImpl }), (e) => e.status === 400 && e.circleMessage === 'Bad request.');
  await assert.rejects(reattest({ nonce: NONCE, fetchImpl: recorder(502, null, '<html>').fetchImpl }), (e) => e.status === 502 && e.circleMessage === null);
  for (const bad of ['12', 'zz'.repeat(32), NONCE + '00', undefined, 42]) {
    const r = recorder(200, {});
    await assert.rejects(reattest({ nonce: bad, fetchImpl: r.fetchImpl }), /32-byte CCTP nonce/, String(bad));
    assert.equal(r.seen.length, 0);
  }
});

test('lookup by nonce (after a re-attestation): GET /v2/messages/<domain>?nonce=0x<nonce>', async () => {
  const body = { messages: [{ status: 'complete', attestation: '0x' + '22'.repeat(65), message: real }] };
  const r = recorder(200, body);
  const out = await lookup({ sourceDomain: 0, nonce: NONCE, fetchImpl: r.fetchImpl });
  assert.equal(r.seen[0].url, `https://iris-api-sandbox.circle.com/v2/messages/0?nonce=0x${NONCE}`);
  assert.equal(out.status, 'complete');
  assert.equal(out.parsed.nonce, NONCE);
  await assert.rejects(lookup({ sourceDomain: 0, fetchImpl: r.fetchImpl }), /txHash or nonce is required/);
  await assert.rejects(lookup({ sourceDomain: 0, nonce: 'abc', fetchImpl: r.fetchImpl }), /32-byte CCTP nonce/);
});
