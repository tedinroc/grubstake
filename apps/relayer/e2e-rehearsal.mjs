#!/usr/bin/env node
// One rehearsal landing on testnet through a running relayer, driven by the page's own flow
// (packages/sdk/src/page.mjs landFlow, against the pinned deployment): a fresh recipient key, a
// rehearsal message of the chosen amount, then exactly what the page does: the config check, prepare,
// the price check against the mainnet order book, the page's checks and local signature with its own
// enforcing simulation of the signed landing on the public testnet RPC (the history cap only when that
// RPC cannot be reached), a quote above that measurement re-quoted lower on it (once), submit, and a
// 409 Requote measured again in the tab and asked only within its cap (this script answers yes). Then
// the effects are read back. Rehearsal instance only (test token and the mock forwarder); it never
// touches the Circle-bound instance. The pinned deployment is the one the page would load from that
// relayer (/deployment.mjs): the published pin, or npm run demo's local pin, which it says.
//
//   npm run relayer &   (or npm run demo &)      # then
//   node apps/relayer/e2e-rehearsal.mjs [http://127.0.0.1:8787] [amount, default 100]
//
// The recipient secret lives only in memory. Each submission is sent once: a session is single-use,
// and the relayer itself never resends without looking the hash up first.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import { REHEARSAL_DEFAULT_AMOUNT, landFlow, rehearsalAmount6, rehearsalMessageFor, relayerApi } from '../../packages/sdk/src/page.mjs';

const jsonOut = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2);
const defaultLog = (...m) => console.error(new Date().toISOString().slice(11, 19), ...m);

/**
 * Lands one rehearsal of `amount` TESTUSD through the relayer at `base` with the page's landFlow.
 * Returns a summary { ok, recipient, pin, signatures, requotes, hash, ledger, quotes, ... }; a refusal
 * comes back as { ok: false, refused } (nothing was sent for it).
 */
export async function rehearsalLanding({ base = 'http://127.0.0.1:8787', amount = REHEARSAL_DEFAULT_AMOUNT, log = defaultLog, fetchImpl = globalThis.fetch } = {}) {
  base = base.replace(/\/$/, '');
  const api = relayerApi({ base, fetchImpl });
  // the pin the page loads from this relayer (a module without imports), evaluated like the page's own import
  const pinText = await (await fetchImpl(`${base}/deployment.mjs`)).text();
  const { PINNED } = await import(`data:text/javascript;base64,${Buffer.from(pinText).toString('base64')}`);
  log(PINNED.local ? `local pin: ${PINNED.local.note}` : 'published pin');
  const config = await api('/api/config');
  if (config.network !== 'testnet') throw new Error('not testnet');
  const relayer = config.instances.rehearsal.relayer ?? config.relayer; // the rehearsal instance's own relayer account
  log('rehearsal relayer', relayer, 'rehearsal contract', config.instances.rehearsal.contract);

  const kp = Keypair.random();
  const me = kp.publicKey();
  const before = await api(`/api/account/${me}`);
  log('recipient', me, before.exists ? 'EXISTS' : 'no account (Horizon 404)');
  if (before.exists) throw new Error('a fresh key should have no account');

  const r = await api('/api/rehearsal/message', { recipient: me, amount });
  const m = rehearsalMessageFor(r, me, { amount6: rehearsalAmount6(amount) }); // byte for byte the layout and amount asked for
  log('rehearsal message: nonce', m.parsed.nonce, 'arrival7', String(m.parsed.arrival7));

  const quotes = [];
  const lowered = [];
  const rose = [];
  let out;
  try {
    out = await landFlow({
      m,
      config,
      kp,
      pinned: PINNED,
      api,
      fetchImpl,
      confirm: async (d) => {
        log(`re-quoted (the page would ask): ${d.text}`);
        rose.push({ quoted: d.quoted, cap: d.cap, text: d.text });
        return true;
      },
      ui: {
        quoted: (p) => log(`quoted: network fee ${p.terms.breakdown.networkFeeStroops} (${p.terms.breakdown.networkFeeParts?.basis}), fee7 ${p.terms.fee7}`),
        signed: (p, signed, price) => {
          const b = p.terms.breakdown;
          const f = signed.feeCheck;
          log(`page price check: relayer ${b.price.xlmUsd} (${b.price.source}); ${price.note}`);
          log(`page check: cap ${f.cap} (${f.basis}, ${f.source}); ${f.note}`);
          quotes.push({
            networkFeeStroops: b.networkFeeStroops,
            networkFeeParts: b.networkFeeParts,
            fee7: p.terms.fee7,
            price: { relayer: b.price, market7: price.market7, checked: price.checked },
            history: p.networkFeeHistory,
            pageCheck: { cap: f.cap, basis: f.basis, source: f.source, measured: f.measured, resourceFee: f.resourceFee, latestLedger: f.latestLedger, latestFrom: f.latestFrom, highest: f.highest, landings: f.landings, note: f.note },
            validUntilLedger: p.validUntilLedger,
          });
        },
        lowered: (d, fresh) => {
          log(`re-quoted lower: ${d.text}`);
          lowered.push({ was: d.was, now: d.quoted, text: d.text, measuredResourceFee: fresh.requote?.measuredResourceFee, basis: fresh.terms.breakdown.networkFeeParts?.basis });
        },
      },
    });
  } catch (e) {
    log(`refused: ${e.code ?? ''} ${e.message}`);
    return { ok: false, recipient: me, pin: PINNED.local ? 'local' : 'published', quotes, lowered, rose, refused: { code: e.code, status: e.status, message: e.message, quoted: e.quoted, cap: e.cap, released: e.released } };
  }
  if (out.stopped) return { ok: false, recipient: me, stopped: true, quotes, lowered, rose };
  const sub = out.landed;
  log('landed', sub.hash, 'ledger', sub.ledger);

  let fx = null;
  for (let i = 0; i < 30 && !fx; i++) {
    try {
      fx = await api(`/api/tx/${sub.hash}?instance=rehearsal&recipient=${me}`);
    } catch {
      await new Promise((res) => setTimeout(res, 2000));
    }
  }
  const after = await api(`/api/account/${me}`);
  const last = out.rounds.at(-1).prep;
  return {
    ok: true,
    recipient: me,
    pin: PINNED.local ? 'local' : 'published',
    relayer,
    signatures: out.rounds.length,
    requotes: { up: out.requotes, down: out.down, lowered, rose },
    hash: sub.hash,
    ledger: sub.ledger,
    explorer: sub.explorer,
    landed: sub.landed,
    quotes,
    terms: last.terms,
    steps: fx?.steps.map((s) => ({ step: s.title, done: s.done, amount: s.amount })) ?? 'Horizon effects not available yet',
    effects: fx?.effects,
    accountAfter: { exists: after.exists, xlm: after.xlm, trustlines: after.trustlines },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const base = process.argv[2] ?? process.env.RELAYER_URL ?? 'http://127.0.0.1:8787';
  const amount = process.argv[3] ?? process.env.REHEARSAL_AMOUNT ?? REHEARSAL_DEFAULT_AMOUNT;
  const out = await rehearsalLanding({ base, amount });
  console.log(jsonOut(out));
  process.exit(out.ok ? 0 : 1);
}
