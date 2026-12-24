#!/usr/bin/env node
// Read-only daily health check of everything a testnet landing needs (run it every day while the
// demo is up): it only reads public testnet RPC and Horizon and the mainnet order book, and only
// simulates; it never signs as the relayer, sends a transaction or reads a secret.
//
//   node scripts/testnet-health.mjs            # a report; exit 1 when something would stop a landing
//   node scripts/testnet-health.mjs --json     # the same, as JSON on stdout
//   (--rpc, --horizon, --mainnet-horizon <url> and --retry-ms <ms> point it elsewhere, for the tests)
//
// What it reports:
//   1. testnet's Soroban state window average vs its target, the rent fee per KB written now
//      (soroban-env-host fees.rs compute_rent_write_fee_per_1kb over the average of the
//      live-state-size window, as the network computes it), the growth over the last ~24 h, the
//      forecast crossing of the target at that pace, and the rent fee per KB that pace gives on each
//      forecast date (FORECAST_DATES). With the contract for deposits signed in advance pinned, also whether a fee
//      signed now still pays for a delivery on its last day at that pace (offerRentCheck): WARN when it may not;
//   2. a rehearsal landing's cost, read-only: the recording simulation, the quote the relayer would
//      give from its own landings on Horizon (those of the last 6 h; none: its floor), a throwaway
//      recipient's signature and the enforcing simulation of the signed landing (what the page
//      measures), and whether the default rehearsal amount still covers it at the market price. Both
//      rest on the rehearsal relayer's recent landings: with its rehearsal keeper on
//      (apps/relayer/keeper.mjs; the public demo's Worker sets KEEPER_IDLE_MIN=150) the relayer lands
//      one test-token rehearsal of its own after 2.5 h without a landing, so the newest stays under
//      about 2.5 h old; older than 4 h means the keeper is not running or not landing (WARN;
//      deploy/cloudflare/check.mjs --ops shows which);
//   3. the XLM balance of each relayer account (the Circle-bound instance's and the rehearsal instance's
//      own): WARN under 2,000 XLM or 20 landings, FAIL under 200 XLM or 2 landings, whichever is more
//      (scripts/topup.mjs topUpLevels, and the command that fixes it). Anyone can make rehearsal landings with
//      fresh keys at no cost to themselves, each costing the rehearsal relayer 1.6 XLM and the network fee; the
//      relayer service tops an account up by itself at the first threshold (testnet Friendbot, at most every 10
//      minutes) and stops that instance's landings at the second;
//   4. the TTL of every persistent entry and Wasm both landing paths read (the selection
//      scripts/extend-ttl.mjs extends: the footprints of two real landings per path, intersected),
//      plus the pinned contracts' instances, and that both landing instances run the pinned Wasm:
//      FAIL under 7 days (archived before a week is out: landings stop until it is restored), WARN
//      under 30, with the extend-ttl command that fixes it. Both real Circle landings carried Base
//      Sepolia (CCTP domain 6) messages, so this covers every rehearsal landing and every Circle landing
//      of a Base Sepolia message.
//      With the contract for deposits signed in advance pinned (deployments/testnet.json sign_first), its Wasm and
//      both of its instances too, and that both run that Wasm. These WARN under 37 days, not 30: every delivery
//      extends an entry of its contract that has under 30 days left to 30, and pays the rent for it; a recipient
//      signs the fee up to 7 days before the delivery. Signed with 37 days or more left, no delivery pays that rent;
//      with less, one may have to, and is then refused when the signed fee does not cover it (FeeTooLow: nothing is
//      sent, the recipient signs again);
//   5. the two entries Circle's TokenMessengerMinter reads per source domain (RemoteTokenMessenger and
//      RemoteTokenToLocal) for every domain it is configured for, the main source chains first: a
//      Circle message from that chain reads them. WARN under 30 days or archived, not FAIL, because no
//      landing stops: the landing that reads such an entry restores or extends it and pays for that
//      (re-quoted upward, for that landing alone). Its cost then sits in the relayer's recent cost for up to
//      6 hours and can price later visitors above what their tabs measure; each of those is re-quoted lower
//      once, on its own measurement (one more signature), so it is not locked out. A deposit signed in advance
//      cannot be re-quoted: its delivery is refused when the signed fee does not cover the extension. Fix WARNs anyway;
//   6. Circle's testnet CctpForwarder paused() flag, and whether Circle's USDC SAC answers.
// Exit 1 on any FAIL (a landing, or a delivery of a deposit signed in advance, would stop); WARN lines need attention soon.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Account, Address, Keypair, Operation, TransactionBuilder, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { MAIN_SOURCE_DOMAINS, SIGN_FIRST, circleDomainEntries, describe as describeKey, instanceKey, landingEntries, liveEntry, signFirstEntries } from './extend-ttl.mjs';
import { TOPUP_FIX, relayersOf, topUpLevels } from './topup.mjs';
import { prepareLanding, signRecipientEntries, submitLanding } from '../packages/sdk/src/land.mjs';
import { readRecentLandings } from '../packages/sdk/src/history.mjs';
import { REHEARSAL_DEFAULT_AMOUNT, rehearsalAmount6, rehearsalDefaultAmount } from '../packages/sdk/src/page.mjs';
import { buildMessage, hex } from '../packages/sdk/src/message.mjs';
import { RPC_BY_NETWORK } from '../packages/sdk/src/measure.mjs';
import { OFFER_VALID_LEDGERS, offerNetworkFee } from '../packages/sdk/src/offer.mjs';
import {
  DEFAULT_MARGIN_BPS,
  DEFAULT_MIN_FEE7,
  HORIZON_MAINNET,
  MAX_TX_FEE_STROOPS,
  ORDER_BOOK_PATH,
  measuredNetworkFeeCap,
  midpointPrice7,
  minimumArrival7,
  networkFeeFloor,
  pageNetworkFeeCap,
  recentCostPoint,
} from '../packages/sdk/src/quote.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
export const D = JSON.parse(readFileSync(join(ROOT, 'deployments/testnet.json'), 'utf8'));
const PASS = D.passphrase;
export const DEFAULTS = Object.freeze({
  rpcUrl: RPC_BY_NETWORK.testnet,
  horizonUrl: 'https://horizon-testnet.stellar.org',
  mainnetHorizonUrl: HORIZON_MAINNET,
  retryMs: 1500,
});
/** Where this run reads from (runHealth sets it; the sections read it). */
const RUN = { ...DEFAULTS, server: null };

/** TTL thresholds, in days, for every entry a landing reads: under FAIL a landing stops within a week. */
export const TTL_FAIL_DAYS = 7;
export const TTL_WARN_DAYS = 30;
/** How long an offer (a deposit signed in advance) lives: its signature, and the fee in it, stay as signed for this long. */
export const OFFER_DAYS = Math.round((OFFER_VALID_LEDGERS * 5) / 86_400);
/**
 * The threshold of the sign-first contract's own entries. A delivery extends its contract's instance and Wasm to 30 days
 * when they have less (contracts/sign-first KEEP_ALIVE_LEDGERS) and the relayer pays; the fee was signed up to 7 days before.
 */
export const TTL_WARN_SIGN_FIRST_DAYS = TTL_WARN_DAYS + OFFER_DAYS;
/** The same in ledgers, as the contract and an offer count: this many left, whatever a ledger takes in seconds. */
export const TTL_WARN_SIGN_FIRST_LEDGERS = TTL_WARN_DAYS * 17_280 + OFFER_VALID_LEDGERS;
/** What fixes a short TTL: extending is permissionless; the dry run lists what it would extend and the cost. */
export const EXTEND_TTL_FIX =
  'node scripts/extend-ttl.mjs (dry run: what and at what cost), then node scripts/extend-ttl.mjs --send --secret-file .testnet/<a funded testnet key>.secret';

/**
 * The page's own rehearsal default, 7 decimals: 100 TESTUSD (apps/relayer/parse.mjs REHEARSAL_AMOUNT6). With the rehearsal
 * relayer's landings on Horizon the page offers more when costs are up (packages/sdk/src/page.mjs rehearsalDefaultAmount).
 */
const DEFAULT_REHEARSAL7 = rehearsalAmount6(REHEARSAL_DEFAULT_AMOUNT) * 10n;
/** The public demo's rehearsal keeper lands after this long without a landing (deploy/cloudflare containerEnv KEEPER_IDLE_MIN). */
export const KEEPER_IDLE_H = 2.5;
/**
 * A newest rehearsal landing older than this means the keeper is not running or not landing: after 2.5 h idle, its
 * next look (~10 min) and a landing's time, a running keeper that lands is well under it; one that failed twice in a
 * row (60 + 120 min of waiting), or is held back by visitors' work, the relayer's limits or a low balance, can be over.
 */
export const KEEPER_STALE_H = 4;
/** How long the relayer's quote counts a landing (apps/relayer/costs.mjs COST_WINDOW_MS), hours. */
export const QUOTE_WINDOW_H = 6;
/** The most a rehearsal may carry (apps/relayer/parse.mjs REHEARSAL_MAX_AMOUNT6), 6 decimals. */
const REHEARSAL_MAX6 = 1_000_000_000n;
const XLM_ADVANCE7 = 16_000_000n; // a recipient with no account: 1.6 XLM
const DAY = 86_400_000;
/** Forecast date in UTC, followed by a one-week stress case. */
const FORECAST_FROM = Date.parse('2026-12-29T20:00:00Z');
const FORECAST_DATES = Object.freeze([FORECAST_FROM, FORECAST_FROM + 7 * DAY]);

let out = null;
function report(level, item, detail, data = {}) {
  out.checks.push({ level, item, detail, ...data });
  out.lines.push(`${level.padEnd(4)}  ${item}: ${detail}`);
}

/** 0 when no check FAILed, 1 otherwise (the process exit code). */
export const exitCodeFor = (checks) => (checks.some((c) => c.level === 'FAIL') ? 1 : 0);

/** What the FAILs of a run stop: landings, or only the deliveries of deposits signed in advance (each such check has data `signFirst`). */
export function stopped(checks) {
  const fails = checks.filter((c) => c.level === 'FAIL');
  return fails.length && fails.every((c) => c.signFirst) ? 'a deposit signed in advance would not be delivered' : 'a landing would stop';
}
const j = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)));
const mb = (b) => `${(Number(b) / 1e6).toFixed(1)} MB`;
const gb = (b) => `${(Number(b) / 1e9).toFixed(3)} GB`;
const utc = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const xlm = (stroops) => `${(Number(stroops) / 1e7).toFixed(7).replace(/0+$/, '').replace(/\.$/, '')} XLM`;
const usd7 = (v) => (Number(v) / 1e7).toFixed(4);

/** Reads retried (dropped connections, a slow proxy); nothing here is ever sent, so a retry is always safe. */
async function retry(what, fn, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, RUN.retryMs * (i + 1)));
    }
  }
  throw new Error(`${what}: ${last?.message ?? last}`);
}

async function rpcPost(method, params) {
  return retry(method, async () => {
    const res = await fetch(RUN.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(45_000) });
    if (!res.ok) throw new Error(`RPC ${res.status}`);
    const body = await res.json();
    if (body.error) throw new Error(body.error.message ?? JSON.stringify(body.error));
    return body.result;
  });
}

async function getJson(url) {
  return retry(url.split('?')[0], async () => {
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  });
}

// ---------------------------------------------------------------- 1. state size and rent

/**
 * soroban-env-host fees.rs compute_rent_write_fee_per_1kb (protocol 23): below the target the fee rises
 * linearly from `low` to `high`; above it, `high` plus (high - low) x growth for each target-size of
 * excess, so about (high - low) x growth / target per byte. Never below 1,000.
 */
export function rentFeePer1Kb(size, { target, low, high, growth }) {
  const s = BigInt(size);
  const mult = high - low;
  const ceilDiv = (a, b) => (a + b - 1n) / b;
  let fee;
  if (s < target) fee = ceilDiv(mult * s, target > 0n ? target : 1n) + low;
  else fee = high + ceilDiv(mult * (s - target) * growth, target > 0n ? target : 1n);
  return fee > 1000n ? fee : 1000n;
}

const configKey = (name) => xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId[name] }));

async function readConfig() {
  const r = await retry('config settings', () =>
    RUN.server.getLedgerEntries(configKey('configSettingContractLedgerCostV0'), configKey('configSettingStateArchival'), configKey('configSettingLiveSorobanStateSizeWindow')),
  );
  const byId = {};
  for (const e of r.entries) {
    const cs = e.val.toXdrObject().configSetting;
    Object.assign(byId, cs);
  }
  const c = byId.contractLedgerCost;
  const window = byId.liveSorobanStateSizeWindow.map(BigInt);
  return {
    latestLedger: r.latestLedger,
    rent: { target: BigInt(c.sorobanStateTargetSizeBytes), low: BigInt(c.rentFee1KbSorobanStateSizeLow), high: BigInt(c.rentFee1KbSorobanStateSizeHigh), growth: BigInt(c.sorobanStateRentFeeGrowthFactor) },
    window,
    average: window.reduce((a, b) => a + b, 0n) / BigInt(window.length),
    samplePeriod: byId.stateArchivalSettings.liveSorobanStateSizeWindowSamplePeriod,
  };
}

/** Core writes getAverageSorobanStateSize() here. Despite the XDR name, this
 * is already the sliding-window mean, the same input used to calculate rent.
 * https://github.com/stellar/stellar-core/blob/c4e35bff4335adde8cffa817db2cce77d7e9319a/src/ledger/LedgerCloseMetaFrame.cpp#L181-L185
 */
async function stateAt(ledger) {
  const r = await rpcPost('getLedgers', { startLedger: ledger, pagination: { limit: 1 } });
  const L = r.ledgers[0];
  const meta = xdr.LedgerCloseMeta.fromXDR(L.metadataXdr, 'base64').toXdrObject();
  const v = meta.v2 ?? meta.v1;
  if (!v?.totalByteSizeOfLiveSorobanState) throw new Error(`ledger ${L.sequence}: no live state size in its close meta`);
  return { ledger: L.sequence, closeMs: Number(L.ledgerCloseTime) * 1000, size: BigInt(v.totalByteSizeOfLiveSorobanState) };
}

/** Extrapolate the two observed averages from their close times. A second
 * half-window delay would count the smoothing twice. Use the current config
 * average for the level as the window may advance after the sampled ledger. */
export function projectStateWindow({ now, back, average, rent }, dates = FORECAST_DATES) {
  if (!(now.closeMs > back.closeMs && now.ledger > back.ledger)) throw new Error('Expected ascending ledger samples');
  const hours = (now.closeMs - back.closeMs) / 3_600_000;
  const perHour = Number(now.size - back.size) / hours;
  const secPerLedger = (now.closeMs - back.closeMs) / 1000 / (now.ledger - back.ledger);
  const left = Number(rent.target - average);
  const crossMs = perHour > 0 && left > 0 ? now.closeMs + (left / perHour) * 3_600_000 : null;
  const projected = dates.map((ms) => {
    const size = BigInt(Math.max(0, Math.round(Number(average) + (perHour * (ms - now.closeMs)) / 3_600_000)));
    return { at: new Date(ms).toISOString(), size, fee: rentFeePer1Kb(size, rent) };
  });
  return { hours, perHour, secPerLedger, left, crossMs, projected };
}

async function stateSection() {
  const cfg = await readConfig();
  const now = await stateAt(cfg.latestLedger - 2);
  const back = await stateAt(now.ledger - 17_280); // ~24 h at ~5 s a ledger
  const { hours, perHour, secPerLedger, left, crossMs, projected } = projectStateWindow({ now, back, ...cfg });
  const rentNow = rentFeePer1Kb(cfg.average, cfg.rent);
  const [first, week] = projected;
  const crossing = crossMs == null ? null : new Date(crossMs).toISOString();
  const data = {
    latestLedger: cfg.latestLedger,
    liveState: now.size, // retained for readers of earlier reports. The field is a window mean.
    observation: 'ledger-window-mean',
    observedAt: new Date(now.closeMs).toISOString(),
    windowSamples: cfg.window.length,
    samplePeriodLedgers: cfg.samplePeriod,
    windowAverage: cfg.average,
    target: cfg.rent.target,
    rentConfig: cfg.rent,
    rentFeePer1KbNow: rentNow,
    growthPerHour: Math.round(perHour),
    over: { fromLedger: back.ledger, toLedger: now.ledger, hours: Number(hours.toFixed(2)), secondsPerLedger: Number(secPerLedger.toFixed(3)) },
    atOrAboveTarget: left <= 0,
    crossing,
    feeReactsAbout: crossing,
    projected,
  };
  report('INFO', 'live state', `window average ${gb(cfg.average)} of the ${gb(cfg.rent.target)} target, ${mb(Math.abs(left))} ${left >= 0 ? 'left' : 'over'}`, j(data));
  report('INFO', 'rent fee per KB', `${rentNow} now (low ${cfg.rent.low}, high ${cfg.rent.high}, growth x${cfg.rent.growth}: past the target it rises ~${Math.round(Number(((cfg.rent.high - cfg.rent.low) * cfg.rent.growth * 1_000_000n) / cfg.rent.target))} per MB over)`);
  const pace = `${mb(perHour)}/h over the last ${hours.toFixed(1)} h (ledgers ${back.ledger}-${now.ledger})`;
  if (left <= 0) report('WARN', 'state growth', `${pace}. Rent window at or above the target. Check actual costs.`);
  else if (crossMs == null) report('OK', 'state growth', `${pace}. Window average is not growing.`);
  else report(crossMs - Date.now() < 3 * DAY ? 'WARN' : 'INFO', 'state growth',
    `${pace}. At this pace the rent window reaches the target about ${utc(crossMs)}.`);
  if (perHour > 0) {
    report(
      first.fee > rentNow * 2n ? 'WARN' : 'INFO',
      'rent forecast',
      `at this pace the rent fee per KB is ~${first.fee} on ${utc(FORECAST_DATES[0])} (x${(Number(first.fee) / Number(rentNow)).toFixed(1)} of now) and ~${week.fee} a week later (x${(Number(week.fee) / Number(rentNow)).toFixed(1)}). Recheck the actual simulation before signing.`,
    );
  }
  if (signFirstPinned()) {
    const [week] = projectStateWindow({ now, back, ...cfg }, [Date.now() + OFFER_DAYS * DAY]).projected;
    const c = offerRentCheck({ now: rentNow, later: week.fee, at: Date.parse(week.at), price7: (await marketPrice()).price7 });
    report(c.level, c.item, c.detail, j(c.data));
  }
  return data;
}

/** The rent fee per KB when the network fee a quote starts from was measured (OFFER_MEASURED_STROOPS, 2026-12-24): the network's lowest. */
const OFFER_MEASURED_RENT = 1000n;
/**
 * What rising rent does to a deposit signed now: its fee stays as signed for OFFER_DAYS, the cost of delivering it does
 * not. `now`, `later`: the rent fee per KB now and, at the present pace, on the offer's last day (`at`); `price7`: the price
 * of XLM, 7 decimals. WARN when a delivery on that day may cost more than the fee signed now leaves for it:
 *   mostStroops   what it may cost at most: the network fee a quote starts from, as if all of it were rent (most is not)
 *   paysStroops   what the relayer accepts under that fee (apps/relayer/offers.mjs mostStroops): the network fee in it and
 *                 its flat service fee, so rent can rise many times over before a delivery is refused
 */
export function offerRentCheck({ now, later, at, price7 }) {
  const { networkFeeStroops } = offerNetworkFee();
  const rent = later > OFFER_MEASURED_RENT ? later : OFFER_MEASURED_RENT;
  const mostStroops = (networkFeeStroops * rent + OFFER_MEASURED_RENT - 1n) / OFFER_MEASURED_RENT;
  const paysStroops = networkFeeStroops + (DEFAULT_MIN_FEE7 * 10_000_000n) / price7;
  const what = `a deposit signed in advance keeps its fee for ${OFFER_DAYS} days; at this pace the rent fee per KB is ~${later} on the last of them, ${utc(at)} (x${(Number(later) / Number(now)).toFixed(1)} of now). A delivery then costs at most ~${xlm(mostStroops)}, and a fee signed now pays for up to ~${xlm(paysStroops)}`;
  const data = { rentFeePer1KbNow: now, rentFeePer1KbThen: later, at: new Date(at).toISOString(), mostStroops, paysStroops };
  return mostStroops > paysStroops
    ? { level: 'WARN', item: 'sign first and rent', detail: `${what}: one late in that time may be refused before anything is sent (FeeTooLow), and the recipient signs again.`, data }
    : { level: 'INFO', item: 'sign first and rent', detail: `${what}: covered.`, data };
}

/** Whether this deployment has a contract for deposits signed in advance. */
export const signFirstPinned = (d = D) => Boolean(d.sign_first?.circle?.contract || d.sign_first?.rehearsal?.contract);

// ---------------------------------------------------------------- 2. a rehearsal landing's cost

async function marketPrice() {
  try {
    const book = await getJson(`${RUN.mainnetHorizonUrl}${ORDER_BOOK_PATH}`);
    return { price7: midpointPrice7(book), source: 'mainnet order book' };
  } catch (e) {
    return { price7: 2_500_000n, source: `fallback 0.25 (order book unreadable: ${e.message})` };
  }
}

// Diagnostic only. On the first 10 of 19 testnet rehearsals the declared
// fee rose by 10,825 stroops as the rent rate rose by 755. Re-anchor each
// run at its own enforcing simulation. Do not extrapolate a discount or
// apply the model to a Circle transfer. 10,825 / 755 = 14.34.
export function rehearsalStressFee(declared, currentRent, futureRent) {
  if (![declared, currentRent, futureRent].every((n) => typeof n === 'bigint' && n > 0n)) {
    throw new RangeError('Expected a positive rehearsal fee and rent rates');
  }
  const rise = futureRent > currentRent ? futureRent - currentRent : 0n;
  return declared + (rise * 1434n + 99n) / 100n;
}

async function costSection(state) {
  const inst = D.mock_rehearsal;
  const relayer = inst.relayer ?? D.relayer; // the rehearsal instance's own relayer account
  const floor = networkFeeFloor(PASS);
  const read = await retry('Horizon landings', () => readRecentLandings({ horizonUrl: RUN.horizonUrl, relayer, contracts: [inst.contract], networkPassphrase: PASS }));
  const landings = read.byContract[inst.contract];
  const highest = landings.reduce((m, l) => (m === null || l.maxFee > m ? l.maxFee : m), null);
  const { inWindow, recent } = quoteBasis(landings); // the relayer's basis: the upper median of the last 6 h
  const pageCap = pageNetworkFeeCap({ floor, highest });
  const kp = Keypair.random(); // a throwaway recipient: no account, the costliest path; its key is never kept
  const msg = buildMessage({ nonce: hex(randomBytes(32)), recipient: kp.publicKey(), amount6: 1_000_000_000n }); // 1,000: the cost does not depend on it
  const messageHex = hex(msg);
  const attestationHex = createHash('sha256').update(msg).digest('hex');
  const prep = await retry('recording simulation', () =>
    prepareLanding({
      server: RUN.server,
      networkPassphrase: PASS,
      contractId: inst.contract,
      relayer,
      messageHex,
      attestationHex,
      fee: 1_000_000n,
      xlm: XLM_ADVANCE7,
      usdc: inst.test_token_sac,
      recentCostStroops: recent?.maxFee ?? 0n,
      ceilingStroops: pageCap.cap,
    }),
  );
  const signed = await signRecipientEntries(prep.entries, kp, prep.validUntilLedger, PASS, prep.expect);
  // simulateOnly: the relayer's own path up to (not including) its signature; a stand-in, no key
  const sim = await retry('enforcing simulation', () => submitLanding({ server: RUN.server, relayerKeypair: { publicKey: () => relayer }, session: prep.session, signedEntries: signed, simulateOnly: true }));
  const measuredResource = BigInt(sim.resources.enforce.resourceFee);
  const declared = BigInt(sim.resources.assembled.resourceFee) + 100n;
  const quoted = prep.networkFeeStroops;
  const requote = declared > quoted;
  const lands = requote ? (declared * 125n + 99n) / 100n : quoted; // what the relayer would re-quote at (1.25 x asked)
  const pageCap2 = measuredNetworkFeeCap({ measuredResourceFee: measuredResource, floor });
  const price = await marketPrice();
  const xlmUsd = `${price.price7 / 10_000_000n}.${(price.price7 % 10_000_000n).toString().padStart(7, '0')}`;
  const needed = minimumArrival7({ xlmAdvance7: XLM_ADVANCE7, xlmUsd, networkFeeStroops: lands, marginBps: DEFAULT_MARGIN_BPS, minFee7: DEFAULT_MIN_FEE7 });
  // what the page offers by default from the same landings (it reads them from Horizon too), at this price and policy
  const pageDefault = (h) => rehearsalDefaultAmount({ highest: h, feePolicy: { bps: DEFAULT_MARGIN_BPS, min7: DEFAULT_MIN_FEE7 }, price: { xlmUsd }, maxAmount6: REHEARSAL_MAX6, floor });
  const offered = pageDefault(highest);
  const data = {
    recordResourceFee: prep.networkFeeParts.minResourceFee,
    history: { landings: landings.length, inWindow, highestDeclared: highest, recentCost: recent?.maxFee ?? null, pageCap: pageCap.cap },
    quoted,
    quoteBasis: prep.networkFeeParts.basis,
    measuredResourceFee: measuredResource,
    declared,
    requote,
    networkFeeLanded: lands,
    pageMeasuredCap: pageCap2.cap,
    price: { xlmUsd, source: price.source },
    neededArrival7: needed,
    defaultAmount7: offered.amount7,
    defaultBasis: offered.basis,
  };
  if (state) {
    const project = (p) => {
      const estimate = rehearsalStressFee(declared, state.rentFeePer1KbNow, p.fee);
      // Use the same rounding, floor and maximum as the page. Its default
      // assumes it has already seen a landing at the projected cost.
      const offer = pageDefault(estimate);
      if (offer.basis !== 'cost') throw new Error('Could not price the rehearsal stress case');
      return { at: p.at, rentFeePer1Kb: p.fee, declared: estimate, networkFee: offer.networkFeeStroops,
        neededArrival7: offer.need7, pageDefault7: offer.amount7, covers: offer.amount7 >= offer.need7 };
    };
    data.projectionModel = 'testnet-rehearsal-delta-14.34';
    data.projected = state.projected.map(project);
  }
  report('INFO', 'rehearsal cost', `recording simulation ${prep.networkFeeParts.minResourceFee}; enforcing (what the page measures) ${measuredResource} -> declares ${declared} (${xlm(declared)}); quoted ${quoted} (${prep.networkFeeParts.basis}, from ${inWindow} of its last ${landings.length} landings in the last ${QUOTE_WINDOW_H} h: median ${recent?.maxFee ?? 'none'}, highest declared ${highest ?? 'none'})`, j(data));
  if (state) {
    const [a, b] = data.projected;
    const tooDear = data.projected.find((row) => row.networkFee >= MAX_TX_FEE_STROOPS);
    const worst = tooDear || data.projected.some((row) => row.neededArrival7 > DEFAULT_REHEARSAL7) ? 'WARN' : 'INFO';
    const note = data.projected.every((row) => row.covers)
      ? `The page starts at ${REHEARSAL_DEFAULT_AMOUNT} when its recent history is missing or stale. Recheck before use.`
      : 'The maximum rehearsal amount would be insufficient. Stop and review the actual network cost.';
    report(
      worst,
      'rehearsal forecast',
      `conditional TESTUSD stress estimate under the observed growth rate and current price. ~${xlm(a.networkFee)} and ~${usd7(a.neededArrival7)} TESTUSD needed on ${utc(Date.parse(a.at))}, ~${xlm(b.networkFee)} and ~${usd7(b.neededArrival7)} a week later. Defaults after history catches up ~${usd7(a.pageDefault7)} and ~${usd7(b.pageDefault7)}. ${note}${tooDear ? ` By ${utc(Date.parse(tooDear.at))} that passes the most a transaction can declare (${xlm(MAX_TX_FEE_STROOPS)}): no landing would be possible.` : ''}`,
    );
  }
  const times = landings.map((l) => l.at).filter((t) => Number.isFinite(t));
  const newestAt = times.length ? Math.max(...times) : null;
  data.newestLandingAt = newestAt === null ? null : new Date(newestAt).toISOString();
  const q = quoteCheck({ quoted, declared, lands, pageCap: pageCap2.cap, newestAt });
  report(q.level, q.item, q.detail);
  const c = amountCheck({ needed, pageDefault7: offered.amount7, basis: offered.basis, xlmUsd, source: price.source, newestAt });
  report(c.level, c.item, c.detail);
  return data;
}

/**
 * The relayer's quote basis from its landings (`at` in ms), as its cost history takes it (costs.mjs makeCostHistory
 * quoteInputs): the upper median of those of the last QUOTE_WINDOW_H; none when there is none in it (it then quotes
 * its floor). Returns { inWindow (how many), recent (that point, or null) }.
 */
export function quoteBasis(landings, now = Date.now()) {
  const inWindow = landings.filter((l) => Number.isFinite(l.at) && l.at > now - QUOTE_WINDOW_H * 3_600_000);
  return { inWindow: inWindow.length, recent: recentCostPoint(inWindow.map((l) => ({ ...l, landed: true }))) };
}

/**
 * How old the newest rehearsal landing is, against the rehearsal keeper: { stale (older than KEEPER_STALE_H),
 * hours, text }. null when there is none to go by.
 */
export function keeperAge(newestAt, now = Date.now()) {
  if (!Number.isFinite(newestAt)) return null;
  const h = Math.max(0, (now - newestAt) / 3_600_000);
  const when = `the newest rehearsal landing is from ${utc(newestAt)} (${h.toFixed(1)} h ago)`;
  const how = `it lands one test-token rehearsal of its own after ${KEEPER_IDLE_H} h without a landing`;
  return h > KEEPER_STALE_H
    ? { stale: true, hours: h, text: `${when}: older than ${KEEPER_STALE_H} h, so the relayer's rehearsal keeper is not running or not landing (${how}, unless it is failing, waiting after a failure, or held back by visitors' work, the relayer's limits or a low balance; deploy/cloudflare/check.mjs --ops shows which)` }
    : { stale: false, hours: h, text: `${when}; while the relayer's rehearsal keeper runs, that stays under about ${KEEPER_IDLE_H} h (${how})` };
}

/**
 * Whether the relayer's quote for a rehearsal landing covers what the network asks for it now (`declared`); WARN
 * when it does not (the first landing is re-quoted at `lands`, one more signature) or when the newest rehearsal
 * landing is older than KEEPER_STALE_H (the keeper is not running or not landing). The quote rests on the landings of
 * the last QUOTE_WINDOW_H; with none in it, on the floor.
 */
export function quoteCheck({ quoted, declared, lands, pageCap, newestAt = null, now = Date.now() }) {
  const requote = declared > quoted;
  const age = keeperAge(newestAt, now);
  const what = requote
    ? `the quote ${quoted} is below what the network asks (${declared}): the first landing will be re-quoted at ~${lands}, within the page's measured cap ${pageCap}`
    : `the quote ${quoted} covers what the network asks (${declared}); the page's measured cap is ${pageCap}`;
  const basis = !age
    ? "; no rehearsal landing to rest on: the relayer quotes its floor and a landing above it is re-quoted"
    : age.hours <= QUOTE_WINDOW_H
      ? `; it rests on the rehearsal relayer's landings of the last ${QUOTE_WINDOW_H} h: ${age.text}`
      : `; the rehearsal relayer has no landing in the last ${QUOTE_WINDOW_H} h, so it quotes its floor and a landing above it is re-quoted: ${age.text}`;
  return { level: requote || age?.stale ? 'WARN' : 'OK', item: 'rehearsal quote', detail: `${what}${basis}` };
}

/**
 * Whether the rehearsal amount the page offers by default covers what a landing needs to arrive (7 decimals):
 * FAIL above it (the first rehearsal is refused before anything is sent), WARN above half of it, OK otherwise.
 * `pageDefault7`: what the page offers from the rehearsal relayer's landings on Horizon (`basis` 'cost'), or its own 100
 * when it has none to go by (`basis` 'none'); 100 when not given. `newestAt` (ms): the newest of those landings; the
 * page's estimate is only as fresh as it, so the line gives its age against the rehearsal keeper (keeperAge: WARN at
 * least when it is older than KEEPER_STALE_H, the keeper not running or not landing), and on WARN or FAIL what brings it
 * up to date.
 */
export function amountCheck({ needed, pageDefault7 = DEFAULT_REHEARSAL7, basis = null, xlmUsd = '?', source = '?', newestAt = null, now = Date.now() }) {
  const how = basis === 'cost' ? ' (from the rehearsal relayer\'s recent landings: twice what they say a landing needs, a multiple of 5, at least 100)' : basis === 'none' ? ' (its own 100: no landing to go by)' : '';
  const age = basis === 'cost' ? keeperAge(newestAt, now) : null;
  const short = needed > pageDefault7 ? 'FAIL' : needed * 2n > pageDefault7 ? 'WARN' : 'OK';
  const level = short === 'OK' && age?.stale ? 'WARN' : short;
  const next = {
    FAIL: '; the first rehearsal would be refused before anything is sent (ArrivalTooSmall), with a one-click larger amount; one landing at that amount brings the default up to date',
    WARN: "; less than twice what a landing needs now; one rehearsal landing (the keeper's next, or one through the page) brings the default up to date before it falls short",
    OK: '',
  }[short];
  return { level, item: 'rehearsal amount', detail: `at ${xlmUsd} USD/XLM (${source}) a landing needs at least ${usd7(needed)} TESTUSD to arrive; the page's default is ${usd7(pageDefault7)}${how}${age ? `; ${age.text}` : ''}${next}` };
}

// ---------------------------------------------------------------- 3. balances

/**
 * A relayer account that sends landings ('relayer'): FAIL and WARN under the thresholds of scripts/topup.mjs topUpLevels
 * (200 and 2,000 XLM, or 2 and 20 landings at `perLanding` stroops when that is more; `stroops`: its XLM balance); any
 * other account is INFO only.
 */
export function balanceLevel(name, stroops, perLanding = 0n) {
  if (name !== 'relayer') return 'INFO';
  const have = BigInt(stroops);
  const at = topUpLevels(perLanding);
  return have < at.fail ? 'FAIL' : have < at.warn ? 'WARN' : 'OK';
}

/** The relayer's balance line: how many landings it covers, and the top-up command when it is low. */
export function balanceDetail(g, balance, stroops, perLanding, level) {
  const n = perLanding > 0n ? stroops / perLanding : 0n;
  const at = topUpLevels(perLanding);
  const fix = level === 'WARN' || level === 'FAIL' ? `; under ${xlm(level === 'FAIL' ? at.fail : at.warn)}: top it up with ${TOPUP_FIX}` : '';
  return `${g.slice(0, 6)}… holds ${balance} XLM, about ${n} landings at ${xlm(perLanding)} each (1.6 XLM advance + network fee)${fix}`;
}

/** Every relayer account that sends landings (topup.mjs relayersOf: the Circle-bound instance's, the rehearsal instance's), each WARN/FAIL on its own. */
async function balanceSection(perLanding) {
  for (const { instance, relayer: g } of relayersOf(D)) {
    const item = `relayer balance (${instance})`;
    const a = await getJson(`${RUN.horizonUrl}/accounts/${g}`);
    if (!a) {
      report('FAIL', item, `${g} has no account on testnet`);
      continue;
    }
    const native = a.balances.find((b) => b.asset_type === 'native');
    const stroops = BigInt(Math.round(Number(native.balance) * 1e7));
    const n = perLanding > 0n ? stroops / perLanding : 0n;
    const level = balanceLevel('relayer', stroops, perLanding);
    report(level, item, balanceDetail(g, native.balance, stroops, perLanding, level), { account: g, instance, xlm: native.balance, landings: Number(n) });
  }
}

// ---------------------------------------------------------------- 4. TTLs

/** FAIL under TTL_FAIL_DAYS, WARN under TTL_WARN_DAYS, OK otherwise (days left, a number). */
export function ttlLevel(days) {
  return days < TTL_FAIL_DAYS ? 'FAIL' : days < TTL_WARN_DAYS ? 'WARN' : 'OK';
}
/** The threshold in words, for a list of entries. */
const thresholds = (entries) => (entries.some((e) => e.paths.has(SIGN_FIRST)) ? `${TTL_WARN_DAYS} days (${TTL_WARN_SIGN_FIRST_DAYS} for the sign-first contract)` : `${TTL_WARN_DAYS} days`);

/** The pinned contracts by id, for readable names. */
export function pinnedNames(d = D) {
  return new Map(
    [
      [d.landing.contract, 'landing instance (Circle-bound)'],
      [d.mock_rehearsal.contract, 'landing instance (rehearsal)'],
      [d.mock_rehearsal.mock_forwarder, 'mock forwarder (rehearsal)'],
      [d.mock_rehearsal.test_token_sac, 'TESTUSD SAC (rehearsal)'],
      [d.landing.xlm_sac, 'XLM SAC'],
      [d.landing.usdc_sac, "Circle's USDC SAC"],
      [d.landing.forwarder, "Circle's CctpForwarder"],
      [d.sign_first?.circle?.contract, 'sign-first instance (Circle-bound)'],
      [d.sign_first?.rehearsal?.contract, 'sign-first instance (rehearsal)'],
    ].filter(([id]) => id),
  );
}

/**
 * Every entry the TTL check covers: what scripts/extend-ttl.mjs selects (persistent data and code in
 * both landings of each path, and the Wasm and instances of the sign-first contract when it is pinned)
 * plus the instances of the pinned contracts, each once: [{ key, paths: Set, name }].
 */
export function ttlEntries(d = D, selection = [...landingEntries(), ...signFirstEntries(d)]) {
  const names = pinnedNames(d);
  const all = new Map();
  for (const e of selection) all.set(e.key.toXDR('base64'), { key: e.key, paths: new Set(e.paths), name: null });
  for (const id of names.keys()) {
    const k = instanceKey(id);
    const b64 = k.toXDR('base64');
    if (!all.has(b64)) all.set(b64, { key: k, paths: new Set(['pinned']), name: null });
  }
  for (const e of all.values()) {
    const cd = e.key.type === 'contractData' ? e.key.contractData : null;
    const id = cd ? Address.fromScAddress(cd.contract).toString() : null;
    const isInstance = cd?.key.type === 'scvLedgerKeyContractInstance';
    const code = e.key.type === 'contractCode' && e.paths.has(SIGN_FIRST) ? `sign-first ${describeKey(e.key)}` : describeKey(e.key);
    e.name = `${id && isInstance && names.has(id) ? `${names.get(id)} ${id.slice(0, 6)}…` : code} [${[...e.paths].join(', ')}]`;
  }
  return [...all.values()];
}

/**
 * The TTL checks, from what was read: `live` maps a key (base64 XDR) to its ledger entry
 * ({ liveUntilLedgerSeq, val }); `latest` is the ledger it was read at. Returns [{ level, item, detail,
 * data }]: one per entry (FAIL when it is not live), a FAIL when a landing instance does not run
 * `pinnedWasm` or a sign-first instance not `signFirst.wasm_sha256`, and one WARN or FAIL line with the command
 * that fixes the TTLs. `data.signFirst`: the check is about the sign-first contract only.
 */
export function ttlChecks({ entries, live, latest, secPerLedger = 5, pinnedWasm = D.wasm_sha256, landingContracts = [D.landing.contract, D.mock_rehearsal.contract], signFirst = D.sign_first, now = Date.now() }) {
  const checks = [];
  const add = (level, item, detail, data = {}) => checks.push({ level, item, detail, data });
  const days = (until) => ((until - latest) * secPerLedger) / 86_400;
  const runs = new Map(landingContracts.map((id) => [instanceKey(id).toXDR('base64'), pinnedWasm])); // instance -> the Wasm it must run
  for (const id of [signFirst?.circle?.contract, signFirst?.rehearsal?.contract].filter(Boolean)) runs.set(instanceKey(id).toXDR('base64'), signFirst.wasm_sha256);
  for (const e of entries) {
    const b64 = e.key.toXDR('base64');
    const found = liveEntry(live.get(b64), latest); // an archived one may come back with a TTL in the past
    const own = e.paths.has(SIGN_FIRST) ? { signFirst: true } : {};
    if (!found) {
      add('FAIL', `TTL ${e.name}`, own.signFirst ? 'not live (archived or missing): no deposit signed in advance is delivered through it until it is restored' : 'not live (archived or missing): a landing that reads it fails until it is restored', own);
      continue;
    }
    const d = days(found.liveUntilLedgerSeq);
    const soon = own.signFirst && found.liveUntilLedgerSeq - latest < TTL_WARN_SIGN_FIRST_LEDGERS;
    const level = soon && ttlLevel(d) === 'OK' ? 'WARN' : ttlLevel(d);
    const why = soon ? `; under ${TTL_WARN_SIGN_FIRST_DAYS} days (${TTL_WARN_SIGN_FIRST_LEDGERS} ledgers) a delivery may have to pay rent for it that its signed fee does not cover, and is then refused (FeeTooLow)` : '';
    add(level, `TTL ${e.name}`, `live until ledger ${found.liveUntilLedgerSeq}, ~${d.toFixed(1)} days (${utc(now + d * DAY)})${why}`, {
      liveUntil: found.liveUntilLedgerSeq,
      days: Number(d.toFixed(2)),
      ...own,
    });
    if (runs.has(b64)) {
      const exe = found.val.toXdrObject().contractData.val.instance.executable;
      const wasm = exe.wasmHash ? Buffer.from(exe.wasmHash).toString('hex') : null;
      if (wasm !== runs.get(b64)) add('FAIL', `Wasm of ${e.name}`, `${wasm} is not the pinned ${runs.get(b64)}`, own);
    }
  }
  const short = checks.filter((c) => c.item.startsWith('TTL ') && c.level !== 'OK');
  if (short.length) {
    const worst = short.some((c) => c.level === 'FAIL') ? 'FAIL' : 'WARN';
    add(worst, 'TTL fix', `${short.length} of ${entries.length} entries under ${thresholds(entries)} (or not live); extend them (a testnet transaction from any funded key): ${EXTEND_TTL_FIX}`, short.every((c) => c.data.signFirst) ? { signFirst: true } : {});
  }
  return checks;
}

async function ttlSection(secPerLedger) {
  const entries = ttlEntries();
  const live = new Map();
  let latest = null;
  for (let i = 0; i < entries.length; i += 100) {
    const r = await retry('TTLs', () => RUN.server.getLedgerEntries(...entries.slice(i, i + 100).map((e) => e.key)));
    latest = latest === null ? r.latestLedger : Math.min(latest, r.latestLedger);
    for (const e of r.entries) live.set(e.key.toXDR('base64'), e);
  }
  for (const c of ttlChecks({ entries, live, latest, secPerLedger })) report(c.level, c.item, c.detail, c.data);
  const ok = out.checks.filter((c) => c.item.startsWith('TTL ') && c.level === 'OK').length;
  const own = signFirstPinned()
    ? "; with the sign-first contract's Wasm and instances, also what delivering a deposit signed in advance reads"
    : '; no sign-first contract is pinned (deployments/testnet.json sign_first)';
  report('INFO', 'TTL coverage', `${entries.length} entries (every persistent entry and Wasm in both landing paths' footprints, and the pinned instances): what a rehearsal landing and a Circle landing of a Base Sepolia (domain 6) message read${own}; a message from another chain also reads that chain's two entries (TTL domain lines); ${ok} at ${thresholds(entries)} or more`);
}

// ---------------------------------------------------------------- 5. Circle's per-source-domain entries

/** What fixes a short or archived per-domain entry (extending and restoring are permissionless). */
export const DOMAIN_TTL_FIX =
  'node scripts/extend-ttl.mjs --circle-domains (dry run: what and at what cost), then the same with --send --secret-file .testnet/<a funded testnet key>.secret';

/**
 * One check per source domain, from what was read (as ttlChecks): the shorter TTL of its two entries;
 * WARN under TTL_WARN_DAYS or when either is archived or missing, OK otherwise; not FAIL, because no landing
 * stops (the landing that restores an entry pays for it, re-quoted; later visitors that its cost prices too
 * high are re-quoted lower on their own tab's measurement, one more signature each). `signFirst`: a deposit signed
 * in advance has its fee already, so its delivery may be refused instead; the line says so. The main
 * source chains (MAIN_SOURCE_DOMAINS) first, then the rest in domain order; one fix line when any WARNs.
 */
export function domainTtlChecks({ entries = circleDomainEntries(), live, latest, secPerLedger = 5, now = Date.now(), main = MAIN_SOURCE_DOMAINS, signFirst = Boolean(D.sign_first?.circle?.contract) }) {
  const checks = [];
  const add = (level, item, detail, data = {}) => checks.push({ level, item, detail, data });
  const byDomain = new Map();
  for (const e of entries) {
    if (!byDomain.has(e.domain)) byDomain.set(e.domain, { domain: e.domain, chain: e.chain, parts: [] });
    byDomain.get(e.domain).parts.push(e);
  }
  const order = [...main.filter((d) => byDomain.has(d)), ...[...byDomain.keys()].filter((d) => !main.includes(d))];
  for (const d of order) {
    const { chain, parts } = byDomain.get(d);
    const states = parts.map((e) => {
      const found = live.get(e.key.toXDR('base64'));
      if (!found) return { which: e.which, state: 'missing' };
      if (!(found.liveUntilLedgerSeq >= latest)) return { which: e.which, state: 'archived' };
      return { which: e.which, state: 'live', liveUntil: found.liveUntilLedgerSeq, days: ((found.liveUntilLedgerSeq - latest) * secPerLedger) / 86_400 };
    });
    const notLive = states.filter((x) => x.state !== 'live');
    const days = states.filter((x) => x.state === 'live').map((x) => x.days);
    const shortest = days.length ? Math.min(...days) : null;
    const level = notLive.length || shortest < TTL_WARN_DAYS ? 'WARN' : 'OK';
    const detail = notLive.length
      ? `${notLive.map((x) => `${x.which} ${x.state}`).join(', ')}: a Circle landing of a message from ${chain} restores ${notLive.length === 1 ? 'it' : 'them'} and pays for that (re-quoted); for up to 6 h after it, visitors it prices too high are re-quoted lower (one more signature each)${signFirst ? '; a deposit signed in advance is refused there (FeeTooLow) when its fee does not cover that' : ''}`
      : `both live, the shorter ~${shortest.toFixed(1)} days (${utc(now + shortest * DAY)})`;
    add(level, `TTL domain ${d} ${chain}`, detail, { domain: d, entries: states.map((x) => ({ which: x.which, state: x.state, ...(x.state === 'live' ? { liveUntil: x.liveUntil, days: Number(x.days.toFixed(2)) } : {}) })) });
  }
  const short = checks.filter((c) => c.level === 'WARN');
  if (short.length) add('WARN', 'TTL domain fix', `${short.length} of ${order.length} source domains under ${TTL_WARN_DAYS} days or archived; ${DOMAIN_TTL_FIX}`);
  return checks;
}

async function domainSection(secPerLedger) {
  const entries = circleDomainEntries();
  const live = new Map();
  let latest = null;
  for (let i = 0; i < entries.length; i += 100) {
    const r = await retry('per-domain TTLs', () => RUN.server.getLedgerEntries(...entries.slice(i, i + 100).map((e) => e.key)));
    latest = latest === null ? r.latestLedger : Math.min(latest, r.latestLedger);
    for (const e of r.entries) live.set(e.key.toXDR('base64'), e);
  }
  for (const c of domainTtlChecks({ entries, live, latest, secPerLedger })) report(c.level, c.item, c.detail, c.data);
}

// ---------------------------------------------------------------- 6. Circle's forwarder and USDC SAC

async function readCall(contractId, fn, args = []) {
  const tx = new TransactionBuilder(new Account(D.relayer, '0'), { fee: '100', networkPassphrase: PASS })
    .addOperation(Operation.invokeContractFunction({ contract: contractId, function: fn, args }))
    .setTimeout(0)
    .build();
  const sim = await retry(`${fn}()`, () => RUN.server.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error.split('\n')[0]);
  return scValToNative(sim.result.retval);
}

/** Circle's forwarder: OK only when paused() answered false; paused (or any other answer) stops Circle landings. */
export function forwarderCheck(paused, forwarder = D.landing.forwarder) {
  const checks = [];
  const report = (level, item, detail, data = {}) => checks.push({ level, item, detail, data });
  report(paused === false ? 'OK' : 'FAIL', "Circle's forwarder", `${forwarder.slice(0, 6)}… paused() = ${paused}${paused === false ? '' : ': Circle landings stop until Circle unpauses it'}`, { paused });
  return checks[0];
}

async function circleSection() {
  try {
    const c = forwarderCheck(await readCall(D.landing.forwarder, 'paused'));
    report(c.level, c.item, c.detail, c.data);
  } catch (e) {
    report('FAIL', "Circle's forwarder", `paused() could not be read: ${e.message}`);
  }
  try {
    const [decimals, name] = [await readCall(D.landing.usdc_sac, 'decimals'), await readCall(D.landing.usdc_sac, 'name')];
    report(decimals === 7 && name === D.landing.usdc_asset ? 'OK' : 'FAIL', "Circle's USDC SAC", `reachable: name() = ${name}, decimals() = ${decimals}`, { name, decimals });
  } catch (e) {
    report('FAIL', "Circle's USDC SAC", `not reachable: ${e.message}`);
  }
}

// ---------------------------------------------------------------- run

/**
 * One health run: every section, each FAIL when it cannot be checked. Returns { at, checks, lines,
 * summary: { fails, warns } }. Only reads and simulates.
 */
export async function runHealth(opts = {}) {
  Object.assign(RUN, DEFAULTS, Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)));
  RUN.server = new rpc.Server(RUN.rpcUrl, { allowHttp: RUN.rpcUrl.startsWith('http://') });
  out = { at: new Date().toISOString(), checks: [], lines: [] };
  let secPerLedger = 5;
  let perLanding = 16_000_000n + 500_000n;
  let state = null;
  for (const [name, run] of [
    ['state', async () => (secPerLedger = (state = await stateSection()).over.secondsPerLedger)],
    ['cost', async () => (perLanding = XLM_ADVANCE7 + (await costSection(state)).networkFeeLanded)],
    ['balances', () => balanceSection(perLanding)],
    ['ttl', () => ttlSection(secPerLedger)],
    ['domains', () => domainSection(secPerLedger)],
    ['circle', circleSection],
  ]) {
    try {
      await run();
    } catch (e) {
      report('FAIL', name, `could not be checked: ${e.message}`);
    }
  }
  const fails = out.checks.filter((c) => c.level === 'FAIL').length;
  const warns = out.checks.filter((c) => c.level === 'WARN').length;
  out.summary = { fails, warns };
  return out;
}

export async function main(argv = process.argv.slice(2)) {
  const { values: a } = parseArgs({
    args: argv,
    options: {
      json: { type: 'boolean', default: false },
      rpc: { type: 'string' },
      horizon: { type: 'string' },
      'mainnet-horizon': { type: 'string' },
      'retry-ms': { type: 'string' },
    },
  });
  const r = await runHealth({ rpcUrl: a.rpc, horizonUrl: a.horizon, mainnetHorizonUrl: a['mainnet-horizon'], retryMs: a['retry-ms'] === undefined ? undefined : Number(a['retry-ms']) });
  const { fails, warns } = r.summary;
  if (a.json) {
    const { lines, ...rest } = r;
    console.log(JSON.stringify(j(rest), null, 2));
  } else {
    console.log(`testnet health ${r.at} (read-only: ${RUN.rpcUrl}, ${RUN.horizonUrl})`);
    for (const l of r.lines) console.log(l);
    console.log(fails ? `${fails} FAIL: ${stopped(r.checks)}` : `no FAIL${warns ? `, ${warns} WARN` : ''}`);
  }
  return exitCodeFor(r.checks);
}

const isMain = (() => {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) process.exitCode = await main();
