// check.mjs, the part about deposits signed in advance (/api/offer/..., apps/relayer/offers.mjs): the four routes from the
// outside, on a site that has them and on one that has them switched off. In a module of its own so the tests can run it.
//
// Without --sign-first nothing it asks for can burn or deliver anything: it signs with throwaway keys made here, and every
// offer it hands over is wrong in one way and has to be refused. It takes at most 3 of the 30 quotes and 4 of the 20
// offers the relayer allows an address in an hour, so it can run five times in an hour; past that the relayer answers 429
// and the line is a note.
// With --sign-first one whole deposit goes through: signed first, then sent by the demo, then delivered with nobody there.
//   circle      a real burn of 1 test USDC from the demo's Base Sepolia wallet (2 an hour per visitor, 40 a day for all)
//   rehearsal   the test token and the mock forwarder
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const LABEL = 'Test token and mock forwarder, not Circle.';
const VALID_LEDGERS = 120_960; // 7 days
const ADVANCE = '16000000'; // 1.6 XLM, for an address that has no account
/** The least that arrives in each quote asked for, 7 decimals: the two one-click deposits as the page asks for them, and 25 USDC of a visitor's own. */
const ONE_CLICK_USDC = '9990000';
const ONE_CLICK_TEST = '1000000000';
const OWN_USDC = '250000000';
/** The most network fee (stroops) the check itself accepts in a quote; the page has a tighter cap from public transactions. */
const FEE_CAP = 4_294_967_295n;
const WAIT_MS = { circle: 20 * 60_000, rehearsal: 5 * 60_000 };
const LOOK_MS = 5_000;
/** How often an offer is handed over again when no answer came (a lost connection, a relayer that restarts), and the wait between. */
const HAND_TRIES = 6;
const HAND_WAIT_MS = 10_000;

/** The wallet's side of the feature (packages/sdk, which needs `npm ci` in the repository), or null where it cannot be loaded. */
export async function loadSdk(repo) {
  try {
    const at = (f) => import(pathToFileURL(join(repo, 'packages/sdk/src', f)).href);
    const [offer, page, history] = await Promise.all([at('offer.mjs'), at('page.mjs'), at('history.mjs')]);
    // the Stellar SDK those modules use, resolved from where they are
    const { Keypair } = createRequire(join(repo, 'packages/sdk/src/offer.mjs'))('@stellar/stellar-sdk');
    return { ...offer, relayerApi: page.relayerApi, horizonFor: history.horizonFor, Keypair };
  } catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND' || e?.code === 'MODULE_NOT_FOUND') return null;
    throw e;
  }
}

const f7 = (v) => {
  const s = String(v).padStart(8, '0');
  return `${s.slice(0, -7)}.${s.slice(-7)}`.replace(/\.?0+$/, '');
};
const plain = (e) => String(e?.message ?? e).split('\n')[0].slice(0, 200);
const coded = (e) => `${e?.code ?? ''} ${plain(e)}`.trim();
/** An answer as an object, whatever the site sent: this check also runs against a site that is broken. */
const objectOf = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
/** No answer from the relayer itself: whether it has the request is not known. */
const lost = (e) => ['Offline', 'RelayerUnavailable', 'Starting'].includes(e?.code) || (e?.code === 'Busy' && e.limit === 'restarting') || (e?.status >= 500 && !e.code);
const realSleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/**
 * Runs the checks. `get(path, init)`: one request to the site; `config`: its /api/config; `pinned`: the deployment pin;
 * `sdk`: loadSdk(); `check(ok, what, detail)` and `note(what)` take the results. `deposit`: null, 'circle' or 'rehearsal'
 * (one whole deposit). `fetchImpl` reads public Horizon and RPC, `sleep` and `now` are for the tests.
 */
export async function signFirstChecks({ get, config, pinned, sdk, check, note, deposit = null, fetchImpl = globalThis.fetch, sleep = realSleep, now = Date.now, waitMs = WAIT_MS }) {
  const live = config?.signFirst ?? null;
  const pins = pinned?.signFirst ?? null;
  const post = (path, body) => get(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const read = async (r) => ({ status: r.status, body: objectOf(await r.json().catch(() => null)) });
  const said = ({ status, body }) => `${status} ${body.code ?? ''}${body.error ? `: ${String(body.error).slice(0, 160)}` : ''}`.trim();
  const unknown = '0'.repeat(64);

  // ---- off: by the deployment (no contract pinned) or by the operator (SIGN_FIRST=0). Then the routes do not exist.
  if (!live) {
    check(true, pins ? 'deposits signed in advance are switched off (SIGN_FIRST=0)' : 'deposits signed in advance: this deployment pins no contract for them');
    const answers = [await read(await post('/api/offer/quote', {})), await read(await get(`/api/offer/${unknown}`))];
    check(answers.every((a) => a.status === 404 && a.body.code === 'NotFound'), 'and /api/offer/... is no endpoint', answers.map((a) => `${a.status} ${a.body.code ?? ''}`.trim()).join(', '));
    if (deposit) check(false, '--sign-first: a deposit signed in advance goes through', 'the feature is off on this site');
    return;
  }

  // ---- on: the pinned contracts, taking offers
  check(!!pins && ['circle', 'rehearsal'].every((i) => (live[i]?.contract ?? null) === (pins[i] ?? null)), '/api/config: the contracts for deposits signed in advance match the pin', pins ? '' : 'the pin names none');
  if (!pins) {
    if (deposit) check(false, '--sign-first: a deposit signed in advance goes through', 'the page pins no contract, so nothing can be signed');
    return;
  }
  check(live.validDays === 7 && live.keptHours === 24, '/api/config: a signed deposit is good for 7 days', `validDays ${live.validDays}, keptHours ${live.keptHours}`);
  const on = ['circle', 'rehearsal'].filter((i) => pins[i]);
  for (const i of on) check(live[i]?.available === true, `/api/config: deposits signed in advance are taken on the ${i} instance`, live[i]?.available ? '' : 'its relayer account is low on XLM, or the relayer is stopping');

  // ---- what needs no signature
  const id = await read(await get(`/api/offer/${unknown}`));
  check(id.status === 404 && id.body.code === 'UnknownOffer', 'an unknown offer id is 404 UnknownOffer', said(id));
  const bad = await read(await get('/api/offer/abc'));
  check(bad.status === 400 && bad.body.code === 'BadId', 'a malformed offer id is 400 BadId', said(bad));
  const method = await read(await get('/api/offer/quote'));
  check(method.status === 405, 'GET /api/offer/quote is 405', said(method));
  const large = await read(await post('/api/offer/send', { instance: 'rehearsal', offer: { entryXdr: 'A'.repeat(20_000) } }));
  check(large.status === 413, 'a body of 20 KB is 413 (an offer is about 1.5 KB)', said(large));

  if (!sdk) {
    note('the quotes and the refusals of signed offers are not checked: they need the SDK (npm ci), so run this check in the repository');
    if (deposit) check(false, '--sign-first: a deposit signed in advance goes through', 'needs the SDK (npm ci): run this check in the repository');
    return;
  }

  // ---- quotes, checked as a wallet checks them before it signs, and by the amounts they must have
  const kp = sdk.Keypair.random(); // made here, used by nobody again
  const recipient = kp.publicKey();
  const limited = (r, what) => {
    if (r.status !== 429) return false;
    note(`${what}: not checked, this address has asked too often (${r.body.error ?? r.body.code})`);
    return true;
  };
  const quote = async (instance, min7, asked, what) => {
    const r = await read(await post('/api/offer/quote', { instance, recipient, ...(asked ? { minArrival7: min7 } : {}) }));
    if (limited(r, what)) return null;
    if (r.status !== 200) {
      check(false, what, said(r));
      return null;
    }
    const q = r.body;
    const pays = instance === 'circle' && !asked; // the demo pays the network fee of its own one-click transfer
    const wrong = [];
    const want = (ok, name) => ok || wrong.push(name);
    want(q.minArrival7 === min7, 'minArrival7');
    want(q.xlm7 === ADVANCE, 'xlm7');
    want(/^[1-9]\d*$/.test(q.fee7 ?? '') && BigInt(q.fee7) + BigInt(/^\d+$/.test(q.keep7 ?? '') ? q.keep7 : -1) === BigInt(min7), 'fee7 + keep7 = minArrival7');
    want(q.validUntilLedger - q.latestLedger === VALID_LEDGERS, 'good for 120,960 ledgers');
    want(q.coversNetworkFee === pays, 'who pays the network fee');
    want(q.asset === pinned.instances[instance].asset, 'asset');
    want((q.label ?? null) === (instance === 'rehearsal' ? LABEL : null), 'label');
    let terms = null;
    try {
      ({ terms } = sdk.quoteChecks({ quote: q, pinned, instance, recipient, minArrival7: min7, latestLedger: q.latestLedger, price: { market7: null }, caps: { networkFeeStroops: FEE_CAP }, policy: config.feePolicy }));
    } catch (e) {
      wrong.push(`refused by the wallet's checks: ${plain(e)}`);
    }
    const code = String(q.asset).split(':')[0];
    check(!wrong.length, what, wrong.length ? `wrong: ${wrong.join('; ')}` : `at least ${f7(q.minArrival7)} ${code} arrives, fee ${f7(q.fee7)}, ${f7(q.keep7)} left, ${f7(q.xlm7)} XLM${pays ? ', the demo pays the network fee' : ''}`);
    return wrong.length ? null : terms;
  };
  const terms = {};
  if (pins.rehearsal) terms.rehearsal = await quote('rehearsal', ONE_CLICK_TEST, false, 'a quote for the one-click test deposit');
  if (pins.circle) {
    terms.circle = await quote('circle', OWN_USDC, true, "a quote for 25 USDC of the visitor's own");
    if (live.circle?.oneClick) await quote('circle', ONE_CLICK_USDC, false, 'a quote for the one-click Circle deposit');
    else note(`the one-click Circle deposit is not offered now (${config.practice ? `practice wallet: ${config.practice.reason ?? 'not available'}` : 'no practice wallet'}); a visitor can send from a wallet of their own`);
  }

  // ---- refusals. A Circle offer goes to /deliver with a made-up burn, never to /send: nothing here could cause a burn
  const wire = (instance, offer) => (instance === 'circle' ? post('/api/offer/deliver', { offer, sourceDomain: 6, txHash: `0x${'0'.repeat(63)}1` }) : post('/api/offer/send', { instance, offer }));
  const refused = async (instance, offer, code, what) => {
    const r = await read(await wire(instance, offer));
    if (limited(r, what)) return;
    check(r.status === 400 && r.body.code === code, `${what} is refused (${code})`, said(r));
  };
  const first = on[0];
  await refused(first, { v: 1, instance: first }, 'BadOffer', 'a malformed offer');
  const someone = sdk.Keypair.random().publicKey();
  for (const [instance, change, code, what] of [
    [on.at(-1), { relayer: someone }, 'AnotherRelayer', 'an offer signed for another relayer'],
    [first, { contract: pinned.instances[first].contract }, 'AnotherContract', 'an offer signed for another contract'],
  ]) {
    if (!terms[instance]) continue; // its quote was not to be had: said above
    await refused(instance, await sdk.signOffer({ terms: { ...terms[instance], ...change }, signer: kp }), code, what);
  }
  if (terms[on.at(-1)]) {
    const signed = await sdk.signOffer({ terms: terms[on.at(-1)], signer: kp });
    await refused(on.at(-1), { ...signed, fee7: String(BigInt(signed.fee7) + 1n) }, 'EntryMismatch', 'an offer whose fee was changed after signing');
  }

  if (deposit) await wholeDeposit({ get, config, pinned, sdk, check, note, instance: deposit, fetchImpl, sleep, now, waitMs: waitMs[deposit] ?? waitMs });
}

/** One deposit as the page makes it: quote, sign, send; then only waiting. The key is gone before the money moves. */
async function wholeDeposit({ get, config, pinned, sdk, check, note, instance, fetchImpl, sleep, now, waitMs }) {
  const what = instance === 'circle' ? 'a real Circle deposit signed first' : 'a rehearsal deposit signed first';
  const api = sdk.relayerApi({ fetchImpl: (path, init) => get(path, init) });
  if (!pinned.signFirst?.[instance] || !config.signFirst?.[instance]?.oneClick) {
    check(false, `${what} goes through`, 'the site does not offer it in one click now');
    return;
  }
  let offer = null;
  let id = null;
  let recipient;
  const burns = new Set(); // every burn the site named for this offer, in any answer
  const told = (answer) => {
    const s = objectOf(answer);
    if (typeof s.burnTx === 'string') burns.add(s.burnTx);
    return s;
  };
  /**
   * Hands the offer over, with the burn the site named for it. Where no answer comes the relayer may have it already, and a
   * burn may be under way: as the page does, the same offer again, which is the same deposit. A refusal is thrown.
   */
  const hand = async () => {
    for (let i = 1; ; i++) {
      try {
        const burnTx = [...burns].at(-1);
        return told(await api(sdk.OFFER_PATHS.send, { instance, offer, ...(burnTx ? { burnTx } : {}) }));
      } catch (e) {
        if (!lost(e) || i >= HAND_TRIES) throw e;
        note(`no answer to the offer (${coded(e)}): the same offer again`);
        await sleep(Math.min(60_000, Math.max(HAND_WAIT_MS, (Number(e.retryAfterSec) || 0) * 1000)));
      }
    }
  };
  let s;
  try {
    const kp = sdk.Keypair.random();
    recipient = kp.publicKey();
    // the page's own readings of the network, the relayer's public fees and the market
    const { terms, receipt } = await sdk.askOffer({ api, config, pinned, instance, recipient, fetchImpl });
    offer = await sdk.signOffer({ terms, signer: kp });
    id = sdk.offerId(offer);
    note(`signed by ${recipient}: at least ${f7(receipt.minArrival7)} arrives, ${f7(receipt.keep7)} left after the fee; the key is not used again`);
    s = await hand();
    check(s.id === id, `${what} is taken in`, s.id === id ? `offer ${id}, ${s.state}` : `offer ${id} was handed over, and the answer names ${s.id ?? 'none'}`);
    if (s.id !== id) return;
    const again = await hand();
    check(again.id === id, 'the same offer handed over twice is one offer', `${again.state}`);
  } catch (e) {
    // handed over without an answer: it may be on its way all the same
    check(false, `${what} goes through`, `${coded(e)}${offer && lost(e) ? `; the relayer may have the offer: GET ${sdk.OFFER_PATHS.status(id)}, recipient ${recipient}` : ''}`);
    return;
  }

  const until = now() + waitMs;
  const seen = [];
  let trouble = null;
  while (s.state !== 'arrived' && s.state !== 'failed' && now() < until) {
    if (s.state && seen.at(-1) !== s.state) seen.push(s.state);
    await sleep(LOOK_MS);
    try {
      s = told(await api(sdk.OFFER_PATHS.status(id)));
      trouble = null;
    } catch (e) {
      trouble = coded(e);
      if (e.code === 'UnknownOffer') {
        // the relayer restarted and forgot it: the same offer again, with the burn it had named, as the page does
        note('the relayer no longer knows the offer (a restart?): sent again');
        try {
          s = await hand();
        } catch (x) {
          trouble = coded(x);
          if (!lost(x) && x.status < 500 && x.status !== 429) s = { state: 'failed', reason: x.code ?? `HTTP ${x.status}`, detail: plain(x) }; // refused: asking on changes nothing
        }
      } else if (e.retryAfterSec > 5) await sleep(Math.min(60, e.retryAfterSec) * 1000 - LOOK_MS);
    }
  }
  const took = [...seen, s.state].join(' > ');
  if (s.state !== 'arrived') {
    check(false, `${what} arrives`, s.state === 'failed' ? `${s.reason}: ${s.detail ?? ''}; offer ${id}, recipient ${recipient}` : `still ${s.state ?? 'without a state'} after ${Math.round(waitMs / 60_000)} minutes (GET /api/offer/${id} has the rest)${trouble ? `; last answer: ${trouble}` : ''}`);
    return;
  }
  const minted = /^\d{1,19}$/.test(String(s.minted7)) ? BigInt(s.minted7) : 0n;
  check(minted >= BigInt(offer.minArrival7), `${what} arrives, with at least what was signed`, `${f7(minted)}; ${took}; ${s.burnTx ? `burn ${s.burnTx}, ` : ''}delivery ${s.landingTx} in ledger ${s.ledger}`);
  if (instance === 'circle') check(burns.size === 1, 'one burn was named for it, however often it was handed over', [...burns].join(', ') || 'none');
  // not the relayer's word: the recipient's balance on public Horizon
  const keep = minted - BigInt(offer.fee7);
  const [code, issuer] = pinned.instances[instance].asset.split(':');
  let have = null;
  for (let i = 0; i < 12 && have === null; i++) {
    if (i) await sleep(LOOK_MS);
    const r = await fetchImpl(`${sdk.horizonFor(pinned.network)}/accounts/${recipient}`, { signal: AbortSignal.timeout(30_000) }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    have = r?.balances?.find((b) => b.asset_code === code && b.asset_issuer === issuer)?.balance ?? null;
  }
  check(/^\d+\.\d{7}$/.test(have ?? '') && BigInt(have.replace('.', '')) === keep, 'the recipient holds what arrived less the signed fee (public Horizon)', have === null ? 'the account or its trustline could not be read' : `${have} ${code}, ${f7(minted)} - ${f7(offer.fee7)}`);
}
