// How new were the accounts that received a first CCTP deposit in one week? Recomputes README.md in
// this folder from two pinned files. Offline, no dependencies, Node 22.12 or later.
//
//   node docs/market/first-deposit/reproduce.mjs                  # the counts
//   node docs/market/first-deposit/reproduce.mjs --cases          # one row per recent account
//   node docs/market/first-deposit/reproduce.mjs --json           # everything, with full hashes
//   node docs/market/first-deposit/reproduce.mjs --live-sources   # also recheck the 16 burns at Circle and
//                                                                 # on their source chains (public reads only)
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export const WEEK = { start: '2026-12-12T15:25:30Z', end: '2026-12-19T15:15:56Z' };
const DAY_SECONDS = 86_400;
const USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const FORWARDER_HEX = '72bd20ff2f8281801bb05b7c29179026933256fabafeb13e94efd8ddbcfcf291';
const CHAIN = { 0: 'Ethereum', 1: 'Avalanche', 2: 'OP Mainnet', 3: 'Arbitrum', 5: 'Solana', 6: 'Base', 7: 'Polygon PoS' };

const BEGIN = 'begin_sponsoring_future_reserves';
const END = 'end_sponsoring_future_reserves';
const PLAIN = 'create_account,change_trust';
const SPONSORED = [BEGIN, 'create_account', 'change_trust', END].join(',');
const SPONSORED_TWICE = [BEGIN, 'create_account', END, BEGIN, 'change_trust', END].join(',');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const seconds = (iso) => Date.parse(iso) / 1000;
const inWeek = (at) => at >= WEEK.start && at <= WEEK.end;

function pinned(path, hash) {
  const bytes = readFileSync(new URL(path, import.meta.url));
  assert.equal(sha256(bytes), hash, `${path} is not the pinned snapshot`);
  return JSON.parse(bytes);
}

/** Decimal text to 7-decimal units. */
function units(text) {
  assert.match(String(text), /^\d+(\.\d{1,7})?$/);
  const [whole, frac = ''] = String(text).split('.');
  return BigInt(whole + frac.padEnd(7, '0'));
}

function median(values) {
  const v = [...values].sort((a, b) => a - b);
  return (v[(v.length - 1) >> 1] + v[v.length >> 1]) / 2;
}

function countBy(rows, key) {
  const out = {};
  for (const r of rows) out[key(r)] = (out[key(r)] ?? 0) + 1;
  return out;
}

const largest = (counts) => Object.entries(counts).sort((a, b) => b[1] - a[1])[0];

/** The pinned mainnet cache (layout: scripts/probe/mainnet-arrivals.mjs, "Packing"), reduced to what is needed here. */
function readCache(raw) {
  const address = raw.addrs;
  const first = new Map(); // G address -> its first known CCTP arrival
  const opened = new Map(); // G address -> its create_account rows
  const mintCall = new Map(); // transaction hash -> forwarder call row
  const arrive = (g, at, tx, amount7) => {
    if (!g?.startsWith('G')) return;
    const known = first.get(g);
    if (!known || at < known.at) first.set(g, { g, at, tx, amount7 });
    else if (tx === known.tx) assert.equal(amount7, known.amount7);
  };
  for (const row of raw.ops) {
    if (!Array.isArray(row) || row[4] !== 1) continue; // successful operations only
    if (row[0] === 'f') {
      mintCall.set(row[3], row);
      arrive(address[row[6]], row[2], row[3], units(row[7]));
    } else if (row[0] === 'c') {
      const g = address[row[7]];
      opened.set(g, [...(opened.get(g) ?? []), { id: row[1], at: row[2], tx: row[3], funder: address[row[6]], startXlm: row[8] }]);
    }
  }
  const events = raw.stages.rpc.packedEvents;
  for (const e of events) if (e[0] === 'F') arrive(address[e[6]], e[3], e[4], BigInt(e[5]));
  return { address, first: [...first.values()], opened, mintCall, events };
}

/** Each recipient's first arrival with the account creation before it, when that is in Horizon's history. */
function withSetup({ first, opened }) {
  return first.map((arrival) => {
    const setup = (opened.get(arrival.g) ?? []).filter((c) => c.at <= arrival.at).sort((a, b) => b.at.localeCompare(a.at))[0];
    return setup ? { ...arrival, setup, gapSeconds: seconds(arrival.at) - seconds(setup.at) } : arrival;
  });
}

/** Reads one recent account's setup transaction and history: its setup shape and what happened before the mint. */
function classify(account, row, { address, mintCall }) {
  assert.equal(row.setup, account.setup.tx);
  assert.equal(row.creationId, account.setup.id);
  assert.notEqual(account.setup.tx, account.tx, 'the setup and the mint are separate transactions');
  const call = mintCall.get(account.tx);
  assert.equal(address[call[18]], account.g);
  assert.equal(call[19], 1, 'routed through the forwarder');
  assert.equal((BigInt(call[14]) - BigInt(call[15])) * 10n, account.amount7);
  const ids = [row.creationId, ...row.throughMint.map(([id]) => id)].map(BigInt);
  assert(ids.every((id, i) => i === 0 || id > ids[i - 1]), 'history in order');
  assert.deepEqual(row.throughMint.at(-1).slice(0, 2), [call[1], account.tx], 'history ends at the mint');

  const lines = row.opening.filter((o) => o.type === 'change_trust' && o.forRecipient && o.code === 'USDC' && o.issuer === USDC_ISSUER && units(o.limit) > 0n);
  const sponsorship = row.opening.filter((o) => o.type === BEGIN || o.type === END);
  const clean = lines.length === 1 && sponsorship.every((o) => o.forRecipient);
  const shape = row.opening.map((o) => o.type).join(',');
  const setupType = !clean ? 'other' : shape === PLAIN ? 'plain' : shape === SPONSORED ? 'sponsored' : shape === SPONSORED_TWICE ? 'sponsored twice' : 'other';
  const between = new Set(row.throughMint.map(([, tx]) => tx).filter((tx) => tx !== account.tx && tx !== account.setup.tx));
  return {
    id: row.sample,
    chain: CHAIN[call[10]] ?? `domain ${call[10]}`,
    funder: account.setup.funder.slice(0, 8),
    setupType,
    setup: account.setup.tx,
    openedAt: account.setup.at,
    mint: account.tx,
    receivedAt: account.at,
    amount: Number(account.amount7) / 1e7,
    gapSeconds: account.gapSeconds,
    otherTransactions: between.size,
    strict: (setupType === 'plain' || setupType === 'sponsored') && between.size === 0,
  };
}

/** The source burn of each strict case, matched to its Stellar mint by nonce, route, amount and hook. */
function sourceBurns(rows, cases, { address, mintCall, events }, evmBurns) {
  const received = new Map(events.filter((e) => e[0] === 'R').map((e) => [e[4], e]));
  return rows.filter((r) => r.source).map(({ sample, arrival, source }) => {
    const found = cases.find((c) => c.id === sample);
    const event = received.get(arrival);
    const call = mintCall.get(arrival);
    const body = Buffer.from(event[10], 'hex');
    const uint = (from) => BigInt('0x' + body.subarray(from, from + 32).toString('hex'));
    assert(found.strict);
    assert.deepEqual([event[8], event[6], call[10], call[11]], [source.domain, source.nonce, source.domain, source.nonce]);
    assert.equal(body.subarray(36, 68).toString('hex'), FORWARDER_HEX);
    assert.equal(body.subarray(260).toString('ascii'), address[call[6]]);
    assert.deepEqual([uint(68), uint(164)], [BigInt(call[14]), BigInt(call[15])]);
    if (source.domain !== 5) {
      const matches = evmBurns[String(source.domain)].burns.filter((b) =>
        b.tx === source.tx && b.recipient === address[call[6]] && b.hook === body.subarray(228).toString('hex') &&
        b.amount6 === call[14] && b.maxFee6 === call[16] && b.depositor.toLowerCase() === address[call[17]].toLowerCase() &&
        b.mintRecipient === FORWARDER_HEX && b.destCaller === FORWARDER_HEX);
      assert.deepEqual(matches.map((b) => [b.block, b.ts]), [[source.slotOrBlock, source.unix]]);
    }
    return {
      id: sample, funder: found.funder, ...source,
      sender: event[9], body: event[10],
      setupToBurn: source.unix - seconds(found.openedAt),
      burnToReceipt: seconds(found.receivedAt) - source.unix,
    };
  });
}

const gaps = (burns) => ({
  cases: burns.length,
  setupBeforeBurn: burns.filter((b) => b.setupToBurn > 0).length,
  medianSetupToBurn: median(burns.map((b) => b.setupToBurn)),
  medianBurnToReceipt: median(burns.map((b) => b.burnToReceipt)),
});

/** Every number in README.md, from the pinned files. */
export function reproduce() {
  const raw = pinned('../arrivals-raw.json', 'c30d67dbbe342b348ac84993cf6489deedbc82fce1deade58054d17cf35a113b');
  const window = pinned('window.json', '64bae4404b0863a4dea7512eaf5b43a5ae11e7d5be34cbcd6d21d19ff8f5704f');
  const cache = readCache(raw);
  const recipients = withSetup(cache);
  const recent = recipients.filter((r) => r.gapSeconds <= DAY_SECONDS);
  const [topFunder, topCount] = largest(countBy(recent, (r) => r.setup.funder));

  const weekFirst = recipients.filter((r) => inWeek(r.at));
  const week = recent.filter((r) => inWeek(r.at));
  assert.equal(window.rows.length, week.length);
  // The week without one funder at all: neither its recent openings nor its older accounts.
  const funders = [...new Set(week.map((r) => r.setup.funder))];
  const withoutFunder = Object.fromEntries(funders.map((f) => [f.slice(0, 8), [week, weekFirst].map((rows) => rows.filter((r) => r.setup?.funder !== f).length)]));
  const cases = week.map((r) => classify(r, window.rows.find((x) => x.arrival === r.tx), cache)).sort((a, b) => a.id - b.id);
  const strict = cases.filter((c) => c.strict);
  const burns = sourceBurns(window.rows, cases, cache, raw.stages.evm.chains);
  assert.equal(burns.length, strict.length);
  const [strictFunder, strictFunderCount] = largest(countBy(strict, (c) => c.funder));

  return {
    history: {
      recipients: recipients.length,
      openedWithinDay: recent.length,
      topFunder: topFunder.slice(0, 8),
      openedByTopFunder: topCount,
      withoutTopFunder: [recent.length - topCount, recipients.filter((r) => r.setup?.funder !== topFunder).length],
      medianGapSeconds: median(recent.map((r) => r.gapSeconds)),
      medianGapWithoutTopFunder: median(recent.filter((r) => r.setup.funder !== topFunder).map((r) => r.gapSeconds)),
    },
    week: {
      firstArrivals: weekFirst.length,
      openedWithinDay: week.length,
      funders: funders.length,
      byFunder: countBy(cases, (c) => c.funder),
      withoutFunder,
      shortestGapSeconds: Math.min(...week.map((r) => r.gapSeconds)),
    },
    strict: {
      cases: strict.length,
      sponsored: strict.filter((c) => c.setupType === 'sponsored').length,
      topFunder: strictFunder,
      openedByTopFunder: strictFunderCount,
      medianAmount: median(strict.map((c) => c.amount)),
      byChain: countBy(strict, (c) => c.chain),
      gaps: gaps(burns),
      gapsWithoutTopFunder: gaps(burns.filter((b) => b.funder !== strictFunder)),
    },
    cases,
    burns,
  };
}

async function getJson(url, options) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(18_000) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered HTTP ${res.status}; the result is inconclusive`);
  return res.json();
}

const PUBLIC_RPC = { 5: 'https://api.mainnet-beta.solana.com', 6: 'https://base-rpc.publicnode.com', 7: 'https://polygon-bor-rpc.publicnode.com' };
async function chainRead(domain, method, params) {
  const out = await getJson(PUBLIC_RPC[domain], {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert(!out.error && out.result, `no public result for ${method}`);
  return out.result;
}

/** Circle's record of the burn, then the source chain's own. Read-only. */
async function recheckLive(b) {
  const { messages } = await getJson(`https://iris-api.circle.com/v2/messages/${b.domain}?transactionHash=${b.tx}`);
  const [m, ...more] = messages.filter((x) => x.eventNonce.replace(/^0x/, '') === b.nonce);
  assert(m && !more.length);
  const bytes = Buffer.from(m.message.replace(/^0x/, ''), 'hex');
  assert.equal(m.status, 'complete');
  assert.equal(sha256(bytes), b.messageSha256);
  assert.deepEqual([bytes.readUInt32BE(4), bytes.readUInt32BE(8)], [b.domain, 27]);
  assert.equal(bytes.subarray(44, 76).toString('hex'), b.sender);
  assert.equal(bytes.subarray(148).toString('hex'), b.body);
  if (b.domain === 5) {
    const tx = await chainRead(5, 'getTransaction', [b.tx, { encoding: 'base64', commitment: 'finalized', maxSupportedTransactionVersion: 0 }]);
    assert.deepEqual([tx.slot, tx.blockTime, tx.meta.err], [b.slotOrBlock, b.unix, null]);
    return;
  }
  const receipt = await chainRead(b.domain, 'eth_getTransactionReceipt', [b.tx]);
  assert.deepEqual([Number(receipt.blockNumber), Number(receipt.status)], [b.slotOrBlock, 1]);
  const block = await chainRead(b.domain, 'eth_getBlockByNumber', [receipt.blockNumber, false]);
  assert.equal(Number(block.timestamp), b.unix);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = reproduce();
  const { cases, burns, ...summary } = result;
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else if (process.argv.includes('--cases')) {
    console.table(cases.map((c) => ({ id: c.id, from: c.chain, usdc: c.amount, setup: c.setupType, funder: c.funder, gapSeconds: c.gapSeconds, otherTx: c.otherTransactions, strict: c.strict, mint: c.mint.slice(0, 8) })));
  } else console.log(summary);
  if (process.argv.includes('--live-sources')) {
    for (const b of burns) {
      await recheckLive(b);
      console.error(`case ${b.id}: Circle and ${CHAIN[b.domain]} agree with the pinned burn`);
      await delay(1_500);
    }
  }
}
