// A relayer on the fake testnet in virtual time, for the capacity tests (budget.test.mjs): the API is
// called without sockets (createRelayer's request), every sleep and every ledger close is a timer on one
// virtual clock, and the driver moves the clock to the next timer only when everything else is idle. So a
// simulated day runs in seconds, and "within 3 minutes" is measured on the clock the relayer itself reads.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Keypair, Networks, StrKey, scValToNative, xdr } from '@stellar/stellar-sdk';
import { DESTINATION_CALLER_OFF, MINT_RECIPIENT_OFF, buildMessage, hex } from '../../../packages/sdk/src/message.mjs';
import { signRecipientEntries } from '../../../packages/sdk/src/land.mjs';
import { circleMessageFor, landFlow, rehearsalAmount6, rehearsalMessageFor, relayerApi } from '../../../packages/sdk/src/page.mjs';
import { PINNED as REAL_PINNED } from '../../web/deployment.mjs';
import { ROOT, createRelayer, makePriceSource } from '../server.mjs';
import { fakeHorizon, fakePublicRpc, fakeRpc, horizonTxRecord, landingEffects } from './fakes.mjs';

export const PASS = Networks.TESTNET;
export const circleKp = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(21));
export const rehearsalKp = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(22));
const REAL = JSON.parse(readFileSync(join(ROOT, 'deployments/testnet.json'), 'utf8'));
/**
 * The published contracts with test relayer keys, one account per instance (as deployments/testnet.json has). Without the
 * sign-first ones, whatever is pinned: these tests measure the present flow alone (withSignFirst has both).
 */
export const DEPLOYMENTS = {
  ...REAL,
  relayer: circleKp.publicKey(),
  landing: { ...REAL.landing, relayer: circleKp.publicKey() },
  mock_rehearsal: { ...REAL.mock_rehearsal, relayer: rehearsalKp.publicKey() },
  sign_first: undefined,
};
export const PINNED = Object.freeze({
  ...REAL_PINNED,
  signFirst: null,
  relayer: circleKp.publicKey(),
  instances: Object.freeze({
    circle: Object.freeze({ ...REAL_PINNED.instances.circle, relayer: circleKp.publicKey() }),
    rehearsal: Object.freeze({ ...REAL_PINNED.instances.rehearsal, relayer: rehearsalKp.publicKey() }),
  }),
});
/** Made-up sign-first contracts, for tests that switch the feature on whether or not real ones are pinned. */
export const SIGN_FIRST = Object.freeze({ circle: StrKey.encodeContract(new Uint8Array(32).fill(0x51)), rehearsal: StrKey.encodeContract(new Uint8Array(32).fill(0x52)) });
/** `deployments` / `pinned` with those contracts (`only`: with one of them), and without any. */
export const withSignFirst = (deployments = DEPLOYMENTS, only = null) => ({
  ...deployments,
  sign_first: { circle: { contract: only === 'rehearsal' ? null : SIGN_FIRST.circle }, rehearsal: { contract: only === 'circle' ? null : SIGN_FIRST.rehearsal } },
});
export const signFirstPinned = (pinned = PINNED) => Object.freeze({ ...pinned, signFirst: SIGN_FIRST });
export const withoutSignFirst = (deployments = DEPLOYMENTS) => ({ ...deployments, sign_first: undefined });
const FWD_HEX = hex(StrKey.decodeContract(DEPLOYMENTS.landing.forwarder));
export const CIRCLE_ATT = 'aa'.repeat(65);
export const XLM = 10_000_000n;

const xlm7 = (s) => `${s / XLM}.${(s % XLM).toString().padStart(7, '0')}`;

let nonces = 0;
/** A Circle message to `recipient` routed through Circle's forwarder (Base Sepolia, a fresh nonce). */
export function circleMessageHex(recipient, amount6 = 25_000_000n) {
  const msg = buildMessage({ nonce: (++nonces).toString(16).padStart(64, 'c'), recipient, amount6, sourceDomain: 6 });
  msg.set(Buffer.from(FWD_HEX, 'hex'), DESTINATION_CALLER_OFF);
  msg.set(Buffer.from(FWD_HEX, 'hex'), MINT_RECIPIENT_OFF);
  return hex(msg);
}

/**
 * One virtual clock: now(), sleep(ms) (a timer), every(ms, fn) (a repeating timer, stopped by stop()), and
 * runUntil(t): fires timers in order up to t, letting everything that is not waiting on a timer finish
 * between two of them.
 */
export function virtualClock(start = 1_766_000_000_000, { quiet = 2, turns = 2 } = {}) {
  let t = start;
  let seq = 0;
  let stopped = false;
  const timers = [];
  const push = (at, fire) => {
    timers.push({ at, seq: seq++, fire });
  };
  const now = () => t;
  const sleep = (ms) => new Promise((resolve) => push(t + Math.max(0, Math.floor(Number(ms) || 0)), resolve));
  const every = (ms, fn, first = null) => {
    const next = () => (typeof ms === 'function' ? ms() : ms);
    const tick = () => {
      if (stopped) return;
      fn();
      push(t + next(), tick);
    };
    push(t + (first ?? next()), tick);
  };
  const idle = async () => {
    // everything that does not wait on a timer runs to its next timer (or ends): microtasks and the
    // immediates of Response bodies; idle when no new timer appeared over `quiet` rounds of `turns` turns
    let last = -1;
    for (let q = 0; q < quiet; ) {
      for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
      if (timers.length === last) q++;
      else {
        q = 0;
        last = timers.length;
      }
    }
  };
  async function runUntil(target) {
    for (;;) {
      await idle();
      let best = -1;
      for (let i = 0; i < timers.length; i++) {
        const x = timers[i];
        if (best < 0 || x.at < timers[best].at || (x.at === timers[best].at && x.seq < timers[best].seq)) best = i;
      }
      if (best < 0 || timers[best].at > target) break;
      const [x] = timers.splice(best, 1);
      t = Math.max(t, x.at);
      x.fire();
    }
    t = Math.max(t, target);
  }
  return { now, sleep, every, runUntil, idle, stop: () => (stopped = true), pending: () => timers.length };
}

/**
 * A relayer (createRelayer, real limits unless `limits` overrides) on a paced fake testnet in virtual time.
 * Ledgers close every `ledgerMs()` (5-6 s by default, as testnet); the relayer reads its accounts' XLM every
 * minute, as startRelayer does; Friendbot (mocked) creates a 10,000 XLM account that the auto top-up merges
 * in (`st.friendbotDown` makes it unreachable). `xlm`: { circle, rehearsal } starting balances (stroops).
 */
export function simRelayer({ clock = virtualClock(), xlm = {}, limits, ledgerMs, paced = true, friendbotDown = false, horizonGate = null, indexEffects = false, ...opts } = {}) {
  const st = { friendbot: [], friendbotDown, topUpAt: [], lowest: new Map(), closed: 0 };
  // eslint-disable-next-line prefer-const
  let rpc;
  const account = (g) => {
    const v = rpc.st.xlm.get(g) ?? rpc.st.others.get(g);
    return v === undefined ? null : { id: g, sequence: '1', balances: [{ asset_type: 'native', balance: xlm7(v) }] };
  };
  const horizon = fakeHorizon({
    latestLedger: () => rpc.st.latestLedger,
    account,
    friendbot: async (g) => {
      if (st.friendbotDown) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
      st.friendbot.push({ g, at: clock.now() });
      if (!rpc.st.xlm.has(g) && !rpc.st.others.has(g)) rpc.st.others.set(g, 10_000n * XLM);
    },
  });
  const iso = () => new Date(clock.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  rpc = fakeRpc({
    deployments: DEPLOYMENTS, paced,
    onLanded: (hash, landing, tx, at) => {
      horizon.addTx(horizonTxRecord(tx, { ledger: at, createdAt: iso() }));
      // The browser needs indexed effects. Some capacity tests deliberately
      // model reads while Horizon still says 404, so leave indexing opt-in.
      if (indexEffects) {
        const instance = Object.values(PINNED.instances).find((v) => v.contract === landing.contractId);
        horizon.effects.set(hash, landingEffects({ ...landing, relayer: instance.relayer, asset: instance.asset }));
      }
    },
  });
  rpc.st.xlm.set(circleKp.publicKey(), xlm.circle ?? 10_000n * XLM);
  rpc.st.xlm.set(rehearsalKp.publicKey(), xlm.rehearsal ?? 10_000n * XLM);
  const logs = [];
  const app = createRelayer({
    deployments: DEPLOYMENTS,
    relayerKeypair: circleKp,
    rehearsalRelayerKeypair: rehearsalKp,
    rpcServer: rpc,
    // horizonGate(url): awaited before each Horizon request (a slow Horizon, in tests that need one)
    fetchImpl: horizonGate
      ? async (u, init) => {
          await horizonGate(String(u));
          return horizon.fetchImpl(u, init);
        }
      : horizon.fetchImpl,
    now: clock.now,
    sleep: clock.sleep,
    limits,
    log: (m) => {
      logs.push([clock.now(), m]);
      if (/topping up/.test(m)) st.topUpAt.push([m.match(/relayer (G\w+)/)?.[1], clock.now()]);
    },
    priceSource: makePriceSource({ xlmUsd: '0.1200000' }),
    autoTopUp: { everyMs: 10 * 60_000 },
    ...opts,
  });
  let n = 0;
  const nextLedgerMs = ledgerMs ?? (() => (n++ % 2 ? 6000 : 5000));
  const watch = () => {
    for (const [g, v] of rpc.st.xlm) if (!st.lowest.has(g) || v < st.lowest.get(g)) st.lowest.set(g, v);
  };
  if (paced) {
    clock.every(nextLedgerMs, () => {
      rpc.closeLedger();
      st.closed++;
      watch();
    });
  }
  clock.every(60_000, () => app.balances.refresh().catch(() => {}), 0);
  const publicRpc = fakePublicRpc(rpc);

  /** One API call as the socket address `ip`: { status, body, headers }. */
  const req = (path, { body, ip = '127.0.0.1' } = {}) => app.request({ method: body === undefined ? 'GET' : 'POST', path, body, ip });
  const apiFor = (ip) =>
    relayerApi({
      base: 'http://relayer.test',
      fetchImpl: async (url, init = {}) => {
        const u = new URL(url);
        const r = await app.request({ method: init.method ?? 'GET', path: u.pathname + u.search, body: init.body ? JSON.parse(init.body) : undefined, ip });
        return new Response(JSON.stringify(r.body, (_, v) => (typeof v === 'bigint' ? v.toString() : v)), { status: r.status, headers: r.headers });
      },
    });

  /**
   * An honest visitor with the page's own flow (landFlow): a fresh key, a rehearsal message (or a Circle
   * message), then Land. `signer` is what the flow signs with (default: the key itself; a wallet's signer for
   * the same address, say), `limits` the visitor's own, `amount6` a Circle message's amount. Returns { ok, ms (pressing Land to the answer), busy
   * (Retry-After waits shown), asked (the re-quotes the visitor was asked to accept), out, err }.
   */
  async function pageLanding(ip, { instance = 'rehearsal', kp = Keypair.random(), signer = kp, limits: own = {}, amount6 } = {}) {
    let m;
    if (instance === 'rehearsal') {
      const raw = await req('/api/rehearsal/message', { body: { recipient: kp.publicKey() }, ip });
      if (raw.status !== 200) return { ok: false, stage: 'message', err: raw.body };
      m = rehearsalMessageFor(raw.body, kp.publicKey(), { amount6: rehearsalAmount6() });
    } else {
      m = circleMessageFor({ messageHex: circleMessageHex(kp.publicKey(), amount6), attestationHex: CIRCLE_ATT, recipient: kp.publicKey(), pinned: PINNED });
    }
    const config = (await req('/api/config', { ip })).body;
    const t0 = clock.now();
    const busy = [];
    const asked = [];
    try {
      const out = await landFlow({
        m,
        config,
        kp: signer,
        limits: own,
        pinned: PINNED,
        api: apiFor(ip),
        fetchImpl: horizon.fetchImpl,
        rpcFetch: publicRpc.fetchImpl,
        priceCheck: async () => ({ checked: false, market7: null, note: '' }),
        confirm: async (d) => (asked.push(d), true),
        sleep: clock.sleep,
        ui: { busy: (e, wait) => busy.push(wait) },
      });
      return { ok: Boolean(out.landed?.hash), ms: clock.now() - t0, busy, asked, out };
    } catch (err) {
      return { ok: false, ms: clock.now() - t0, busy, asked, err };
    }
  }

  /**
   * A scripted visitor (no page checks): message, prepare, then as `mode` says: 'land' (signs and submits),
   * 'badsig' (submits a signature that does not verify), 'hold' (keeps the session, never submits).
   * `retryUntil` (a clock time): a prepare answered 503 (Busy) or 429 TooManySessions is asked again after
   * its Retry-After while that is before then (the same message).
   */
  async function scriptVisit(ip, { instance = 'rehearsal', mode = 'land', retryUntil = 0 } = {}) {
    const kp = Keypair.random();
    let messageHex;
    let attestationHex;
    if (instance === 'rehearsal') {
      const raw = await req('/api/rehearsal/message', { body: { recipient: kp.publicKey() }, ip });
      if (raw.status !== 200) return { stage: 'message', status: raw.status, body: raw.body };
      ({ messageHex, attestationHex } = raw.body);
    } else {
      messageHex = circleMessageHex(kp.publicKey());
      attestationHex = CIRCLE_ATT;
    }
    let p;
    for (;;) {
      p = await req('/api/land/prepare', { body: { instance, messageHex, attestationHex }, ip });
      const again = p.status === 503 || (p.status === 429 && p.body.code === 'TooManySessions');
      const wait = (p.body.retryAfterSec ?? 10) * 1000;
      if (!again || clock.now() + wait > retryUntil) break;
      await clock.sleep(wait);
    }
    if (p.status !== 200) return { stage: 'prepare', status: p.status, body: p.body };
    if (mode === 'hold') return { stage: 'held', status: 200, body: p.body, kp, ip };
    return submitPrepared({ ip, kp, prepared: p.body, badsig: mode === 'badsig' });
  }

  /** Signs a prepare answer as `kp` (or with a signature that does not verify) and submits it as `ip`. */
  async function submitPrepared({ ip, kp, prepared, badsig = false }) {
    const expect = { ...prepared.expect, fee: BigInt(prepared.expect.fee), xlm: BigInt(prepared.expect.xlm) };
    const [entry] = await signRecipientEntries([prepared.entryXdr], kp, prepared.validUntilLedger, PASS, expect);
    const signedEntryXdr = badsig ? corruptSignature(entry) : entry.toXDR('base64');
    const s = await req('/api/land/submit', { body: { session: prepared.session, signedEntryXdr }, ip });
    return { stage: 'submit', status: s.status, body: s.body, prepared };
  }

  return { clock, app, rpc, horizon, publicRpc, logs, st, req, apiFor, pageLanding, scriptVisit, submitPrepared, watch };
}

/** The signed entry with one bit of its ed25519 signature flipped: well formed, signed by no one. */
export function corruptSignature(entry) {
  const raw = Buffer.from(entry.toXDR('base64'), 'base64');
  const e = xdr.SorobanAuthorizationEntry.fromXDR(raw);
  const sig = Buffer.from(scValToNative((e.credentials.type === 'sorobanCredentialsAddressV2' ? e.credentials.addressV2 : e.credentials.address).signature)[0].signature);
  const at = raw.indexOf(sig);
  if (at < 0) throw new Error('signature not found in the entry');
  raw[at + 63] ^= 1;
  return raw.toString('base64');
}

export const sha256hex = (b) => createHash('sha256').update(b).digest('hex');
