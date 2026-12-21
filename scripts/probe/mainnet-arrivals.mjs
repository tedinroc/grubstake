#!/usr/bin/env node
// Read-only market probe: real Circle CCTP V2 arrivals on Stellar MAINNET.
//
// What it does (no keys, no accounts, no transactions; GET/POST reads only):
//   1. circle   - fetch Circle's docs pages and extract the mainnet Stellar contract ids.
//   2. rpc      - Stellar RPC getEvents for the forwarder, TokenMessengerMinter and
//                 MessageTransmitter over the RPC's whole retention window (all inbound mints).
//   3. feeops   - Horizon operations of Circle's fee recipient account. Every Fast-transfer mint
//                 also mints Circle's fee to that account, so its history lists every Fast
//                 arrival since the first one (Standard arrivals carry no fee and are not in it).
//   4. rpctx    - RPC getTransaction for window arrivals not in feeops, to learn the submitter.
//   5. accounts - Horizon operation history (ascending, include_failed) of every G recipient,
//                 up to a page cap: account creation (funder), USDC trustline, first arrival.
//   6. relayers - Horizon operation history (include_failed) of every account that submitted a
//                 mint for someone else, from the forwarder's first use; keeps forwarder/CCTP
//                 calls (failed ones too) and the create_account ops it made.
//   7. failed   - for each failed CCTP call: Horizon tx result, RPC diagnostics when still
//                 retained, and the target recipient's account history and current state.
//   8. funders  - Horizon account record (home_domain, sponsoring count) of funders and relayers,
//                 and each home_domain's stellar.toml ACCOUNTS list (SEP-1).
//   9. evm      - DepositForBurn logs to Stellar (domain 27) on Base, Polygon PoS, Arbitrum,
//                 Avalanche and OP Mainnet over the RPC window, matched to Stellar receptions;
//                 Circle's Iris API for burns that were not minted.
//
// Raw responses are cached (projected to the fields used; see RAW_NOTE) in
// docs/market/arrivals-raw.json so the numbers can be recomputed offline:
//   node scripts/probe/mainnet-arrivals.mjs            # fetch what is missing, then analyze
//   node scripts/probe/mainnet-arrivals.mjs --offline  # analyze the cache only
//   node scripts/probe/mainnet-arrivals.mjs --refresh=rpc,feeops   # refetch some stages
//   node scripts/probe/mainnet-arrivals.mjs --stages=circle,rpc     # fetch only these, no analysis
//   node scripts/probe/mainnet-arrivals.mjs --offline --profiles     # per-recipient rows (JSON lines)
//   node scripts/probe/mainnet-arrivals.mjs --selftest               # cache packing round-trip check
// The analysis is written to docs/market/arrivals-summary.json and printed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Asset, Networks, StrKey, TransactionBuilder, scValToNative, xdr } from '@stellar/stellar-sdk';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = path.join(ROOT, 'docs', 'market');
const RAW_FILE = path.join(OUT_DIR, 'arrivals-raw.json');
const SUMMARY_FILE = path.join(OUT_DIR, 'arrivals-summary.json');

const ARGS = process.argv.slice(2);
const OFFLINE = ARGS.includes('--offline');
const REFRESH = new Set((ARGS.find((a) => a.startsWith('--refresh=')) ?? '').slice(10).split(',').filter(Boolean));

// ---------------------------------------------------------------------------------------------
// Sources
const CIRCLE_PAGES = {
  contracts: 'https://developers.circle.com/cctp/references/stellar-contracts.md',
  usdc: 'https://developers.circle.com/stablecoins/usdc-contract-addresses.md',
  evm: 'https://developers.circle.com/cctp/references/contract-addresses.md',
  domains: 'https://developers.circle.com/cctp/concepts/supported-chains-and-domains.md',
};
const HORIZON = 'https://horizon.stellar.org';
// Public mainnet RPC endpoints, tried in order (they report the same 120,960-ledger window).
const RPCS = ['https://mainnet.sorobanrpc.com', 'https://rpc.lightsail.network', 'https://soroban-rpc.mainnet.stellar.gateway.fm'];

// Expected ids (asserted against Circle's page and the chain; the run fails if they differ).
const EXPECT = {
  TokenMessengerMinter: 'CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL',
  MessageTransmitter: 'CACMENFFJPJMSDAJQLX4R7K3SFZIW2LJSE3R2UMLGSWHFHS353FVXAZV',
  CctpForwarder: 'CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T',
  usdcIssuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
};
const USDC_SAC = new Asset('USDC', EXPECT.usdcIssuer).contractId(Networks.PUBLIC);
const USDC_KEY = `USDC:${EXPECT.usdcIssuer}`;
const FWD = EXPECT.CctpForwarder;
const TMM = EXPECT.TokenMessengerMinter;
const MT = EXPECT.MessageTransmitter;
const CCTP_CONTRACTS = new Set([FWD, TMM, MT]);
const contractHex = (c) => Buffer.from(StrKey.decodeContract(c)).toString('hex');
const FWD_HEX = contractHex(FWD);
// Circle's fee recipient on Stellar mainnet: the G account that receives the fee mint on every
// Fast transfer. Found in the balance changes of Fast mints; re-checked from the data below.
const FEE_RECIPIENT = 'GBICEF24L2X36FCOAQ4WNYPUK5M3R4XJKWRIX4MECTG3RKMLUM7GOHOR';

const ACCOUNT_PAGE_CAP = 6; // x200 ops, ascending, per recipient
const RELAYER_PAGE_CAP = 150; // x200 ops per relayer, from the first forwarder mint onward
const RELAYER_PAGE_CAP_BIG = 450; // for relayers that minted for others at least 100 times
const RAW_NOTE =
  'Responses projected to the fields the analysis reads: Horizon operation records keep id, type, ' +
  'created_at, transaction_hash, transaction_successful, source_account and the type fields ' +
  '(funder/account/starting_balance, asset/trustor/limit, from/to/asset/amount); invoke_host_function ' +
  'parameters are decoded to contract id, function name and the parsed CCTP message header/body/hook; ' +
  'asset_balance_changes keep USDC rows. RPC events keep id, ledger, close time, tx hash, contract, ' +
  'topics and value as returned (xdrFormat=json). _links and envelope/attestation bytes are dropped. ' +
  'Recipient histories keep only create_account/account_merge of the account, USDC change_trust and inbound ' +
  'CCTP calls; relayer histories keep only inbound CCTP calls and successful create_account ops for accounts ' +
  'that received a forwarder mint; every other operation is counted (otherOps, createFailed, ' +
  'createOkNotRecipient). Operations are stored once in the ops table and referenced by index.';

// ---------------------------------------------------------------------------------------------
// Cache. Large lists are packed into rows with an address table (see pack/unpack below) to keep
// the file small; unpack() restores the exact objects the analysis reads.
let raw = fs.existsSync(RAW_FILE) ? unpack(JSON.parse(fs.readFileSync(RAW_FILE, 'utf8'))) : {};
raw._note = RAW_NOTE;
raw.stages ??= {};
let S = raw.stages;
let lastSave = 0;
function save(force = false) {
  if (OFFLINE) return;
  if (!force && Date.now() - lastSave < 15000) return;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(RAW_FILE + '.tmp', JSON.stringify(pack(raw)));
  fs.renameSync(RAW_FILE + '.tmp', RAW_FILE);
  lastSave = Date.now();
}

// Packing. Every kept Horizon operation is stored once in the global table `ops` (deduplicated,
// since feeops, recipient and relayer histories overlap); histories hold `refs` into it, in order.
// Row layouts (# = index into the address table `addrs`):
//   f = forwarder call: ['f', id, at, tx, ok, src#, to#, amount, feeTo#, fee, srcDomain, nonce, minFin,
//        finExec, amount6, fee6, maxFee6, depositor#, hookRecipient#, route, dstDomain, hookVersion,
//        hookLen, trailing]   (route = 1 when mintRecipient and destinationCaller are both the
//        forwarder, else the hex pair; amount = forwarded USDC, fee = Circle's fee mint; the last
//        four are omitted when they are 27, 0, 56, 0)
//   c = create_account: ['c', id, at, tx, ok, src#, funder#, account#, starting_balance]
//   t = change_trust:   ['t', id, at, tx, ok, src#, trustor#, limit, asset ('U' = Circle USDC)]
//   anything else is kept as the projected object. A row is used only if it decodes back to the
//   identical object; pack(unpack(file)) reproduces the file byte for byte (--selftest).
// RPC event rows:  F = mint_and_forward [id, ledger, at, tx, amount7, recipient#, token#]
//                  W = mint_and_withdraw [id, ledger, at, tx, mintRecipient#, token#, amount6, fee6]
//                  R = message_received [id, ledger, at, tx, caller#, nonce, finExec, srcDomain, sender, body]
function decodeOp(w, G) {
  if (!Array.isArray(w)) return w;
  const [kind, id, at, tx, ok, src] = w;
  if (kind === 'c') return { id, t: 'create_account', at, tx, ok: ok === 1, src: G(src), funder: G(w[6]), account: G(w[7]), start: w[8] };
  if (kind === 't') return { id, t: 'change_trust', at, tx, ok: ok === 1, src: G(src), asset: w[8] === 'U' ? USDC_KEY : w[8], trustor: G(w[6]), limit: w[7] };
  const [, , , , , , to, amount, feeTo, fee, srcDomain, nonce, minFin, finExec, amount6, fee6, maxFee6, dep, rcp, route, dstDomain = 27, hookVersion = 0, hookLen = 56, trailing = 0] = w;
  const msg = { srcDomain, dstDomain, nonce, destCaller: route === 1 ? FWD_HEX : route[1], minFin, finExec, mintRecipient: route === 1 ? FWD_HEX : route[0], amount6, depositor: G(dep), maxFee6, fee6, hookVersion, hookLen };
  if (G(rcp) !== undefined) msg.recipient = G(rcp);
  msg.trailing = trailing;
  const o = { id, t: 'invoke_host_function', at, tx, ok: ok === 1, src: G(src), contract: FWD, fn: 'mint_and_forward', msg };
  if (ok === 1) {
    o.usdc = [{ type: 'mint', to: FWD, amount }];
    if (G(feeTo) !== undefined) o.usdc.push({ type: 'mint', to: G(feeTo), amount: fee });
    o.usdc.push({ type: 'transfer', from: FWD, to: G(to), amount });
  }
  return o;
}
function encodeOp(o, A) {
  const b = [o.id, o.at, o.tx, o.ok ? 1 : 0, A(o.src)];
  if (o.t === 'create_account') return ['c', ...b, A(o.funder), A(o.account), o.start];
  if (o.t === 'change_trust') return ['t', ...b, A(o.trustor), o.limit, o.asset === USDC_KEY ? 'U' : o.asset];
  if (o.t !== 'invoke_host_function' || o.contract !== FWD || o.fn !== 'mint_and_forward' || !o.msg || o.msg.bad) return null;
  const m = o.msg;
  const tr = (o.usdc ?? []).find((c) => c.type === 'transfer' && c.from === FWD);
  const fee = (o.usdc ?? []).find((c) => c.type === 'mint' && c.to !== FWD);
  const route = m.mintRecipient === FWD_HEX && m.destCaller === FWD_HEX ? 1 : [m.mintRecipient, m.destCaller];
  const row = ['f', ...b, A(tr?.to), tr?.amount ?? null, A(fee?.to), fee?.amount ?? null, m.srcDomain, m.nonce, m.minFin, m.finExec, m.amount6, m.fee6, m.maxFee6, A(m.depositor), A(m.recipient), route];
  // the usual tail (destination domain 27, hook version 0, 56-byte G strkey, nothing trailing) is left out
  return m.dstDomain === 27 && m.hookVersion === 0 && m.hookLen === 56 && m.trailing === 0 ? row : [...row, m.dstDomain, m.hookVersion, m.hookLen, m.trailing];
}
function pack(r) {
  const addrs = [];
  const ix = new Map();
  const A = (a) => {
    if (a == null) return -1;
    if (!ix.has(a)) ix.set(a, addrs.push(a) - 1);
    return ix.get(a);
  };
  const G = (i) => (i === -1 || i == null ? undefined : addrs[i]);
  const table = [];
  const seen = new Map();
  const ref = (o) => {
    const key = JSON.stringify(o);
    if (seen.has(key)) return seen.get(key);
    const row = encodeOp(o, A);
    const entry = row && JSON.stringify(decodeOp(row, G)) === key ? row : o;
    seen.set(key, table.push(entry) - 1);
    return seen.get(key);
  };
  const packEvents = (evs) =>
    evs.map((e) => {
      const sym = e.topics?.[0]?.symbol;
      const v = Object.fromEntries((e.value?.map ?? []).map((x) => [x.key.symbol, x.val]));
      if (sym === 'mint_and_forward' && e.contract === FWD && e.topics.length === 1 && Object.keys(v).length === 3)
        return ['F', e.id, e.ledger, e.at, e.tx, v.amount.i128, A(v.forward_recipient.address), A(v.token.address)];
      if (sym === 'mint_and_withdraw' && e.contract === TMM && e.topics.length === 3 && Object.keys(v).length === 2)
        return ['W', e.id, e.ledger, e.at, e.tx, A(e.topics[1].address), A(e.topics[2].address), v.amount.i128, v.fee_collected.i128];
      if (sym === 'message_received' && e.contract === MT && e.topics.length === 4 && Object.keys(v).length === 3)
        return ['R', e.id, e.ledger, e.at, e.tx, A(e.topics[1].address), e.topics[2].bytes, e.topics[3].u32, v.source_domain.u32, v.sender.bytes, v.message_body.bytes];
      return e;
    });
  const prune = (ent, keep) => {
    const kept = ent.ops.filter(keep);
    return { ...ent, ops: undefined, otherOps: (ent.otherOps ?? 0) + ent.ops.length - kept.length, refs: kept.map(ref) };
  };
  let recips = null;
  const recipients = () => {
    if (recips) return recips;
    recips = new Set(Object.keys(r.stages.accounts?.byAccount ?? {}));
    const lists = [r.stages.feeops?.records ?? [], ...Object.values(r.stages.accounts?.byAccount ?? {}).map((e) => e.ops), ...Object.values(r.stages.relayers?.byAccount ?? {}).map((e) => e.ops)];
    for (const list of lists) for (const o of list) for (const c of o.usdc ?? []) if (c.type === 'transfer' && c.from === FWD) recips.add(baseG(c.to));
    for (const e of r.stages.rpc?.events ?? []) for (const x of e.value?.map ?? []) if (x.key.symbol === 'forward_recipient') recips.add(baseG(x.val.address));
    return recips;
  };
  const out = structuredClone({ ...r, stages: {} });
  const st = (out.stages = {});
  for (const [k, v] of Object.entries(r.stages ?? {})) {
    if (k === 'feeops') st[k] = { ...v, records: undefined, refs: v.records.map(ref) };
    else if (k === 'rpc') st[k] = { ...v, events: undefined, packedEvents: packEvents(v.events) };
    else if (k === 'accounts') st[k] = { ...v, byAccount: Object.fromEntries(Object.entries(v.byAccount ?? {}).map(([g, ent]) => [g, prune(ent, (o) => keepAccountOp(o, g))])) };
    else if (k === 'relayers')
      st[k] = {
        ...v,
        byAccount: Object.fromEntries(
          Object.entries(v.byAccount ?? {}).map(([g, ent]) => {
            // creates are kept only for accounts that received a forwarder mint in the data; the rest are counted
            const isRecipient = (a) => recipients().has(a);
            const failedCreates = ent.ops.filter((o) => o.t === 'create_account' && !o.ok && o.funder === g).length;
            const otherCreates = ent.ops.filter((o) => o.t === 'create_account' && o.ok && o.funder === g && !isRecipient(o.account)).length;
            const e2 = { ...ent };
            if (failedCreates) e2.createFailed = (ent.createFailed ?? 0) + failedCreates;
            if (otherCreates) e2.createOkNotRecipient = (ent.createOkNotRecipient ?? 0) + otherCreates;
            const packed = prune(e2, (o) => keepRelayerOp(o, g) && (o.t !== 'create_account' || isRecipient(o.account)));
            packed.otherOps -= failedCreates + otherCreates;
            return [g, packed];
          }),
        ),
      };
    else st[k] = v;
  }
  out.addrs = addrs;
  out.ops = table;
  out._packing = 'See pack()/unpack() in scripts/probe/mainnet-arrivals.mjs for the row layouts.';
  return out;
}
function unpack(p) {
  if (!p.addrs) return p;
  const addrs = p.addrs;
  const G = (i) => (i === -1 || i == null ? undefined : addrs[i]);
  const table = (p.ops ?? []).map((w) => decodeOp(w, G));
  const deref = (refs) => refs.map((i) => table[i]);
  const unpackEvent = (e) => {
    if (!Array.isArray(e)) return e;
    const [kind, id, ledger, at, tx] = e;
    const kv = (pairs) => ({ map: pairs.map(([k, v]) => ({ key: { symbol: k }, val: v })) });
    if (kind === 'F')
      return { id, ledger, at, tx, contract: FWD, topics: [{ symbol: 'mint_and_forward' }], value: kv([['amount', { i128: e[5] }], ['forward_recipient', { address: G(e[6]) }], ['token', { address: G(e[7]) }]]) };
    if (kind === 'W')
      return { id, ledger, at, tx, contract: TMM, topics: [{ symbol: 'mint_and_withdraw' }, { address: G(e[5]) }, { address: G(e[6]) }], value: kv([['amount', { i128: e[7] }], ['fee_collected', { i128: e[8] }]]) };
    return {
      id, ledger, at, tx, contract: MT,
      topics: [{ symbol: 'message_received' }, { address: G(e[5]) }, { bytes: e[6] }, { u32: e[7] }],
      value: kv([['message_body', { bytes: e[10] }], ['sender', { bytes: e[9] }], ['source_domain', { u32: e[8] }]]),
    };
  };
  const out = { ...p, stages: {} };
  delete out.addrs;
  delete out.ops;
  delete out._packing;
  for (const [k, v] of Object.entries(p.stages ?? {})) {
    if (k === 'feeops') {
      const { refs, ...rest } = v;
      out.stages[k] = { ...rest, records: deref(refs) };
    } else if (k === 'rpc') {
      const { packedEvents, ...rest } = v;
      out.stages[k] = { ...rest, events: packedEvents.map(unpackEvent) };
    } else if (k === 'accounts' || k === 'relayers')
      out.stages[k] = { ...v, byAccount: Object.fromEntries(Object.entries(v.byAccount ?? {}).map(([g, { refs, ...ent }]) => [g, { ...ent, ops: deref(refs) }])) };
    else out.stages[k] = v;
  }
  return out;
}
const ONLY = ARGS.find((a) => a.startsWith('--stages='))?.slice(9).split(',');
const need = (stage) => !OFFLINE && (!ONLY || ONLY.includes(stage)) && (REFRESH.has(stage) || !S[stage]?.complete);
const log = (...a) => console.error(new Date().toISOString().slice(11, 19), ...a);

// ---------------------------------------------------------------------------------------------
// HTTP with retries (this machine's TLS is flaky) and a small global concurrency limit.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let active = 0;
const waiters = [];
async function slot(fn, max = 4) {
  while (active >= max) await new Promise((r) => waiters.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiters.shift()?.();
  }
}
async function getJson(url, { allow404 = false, tries = 10 } = {}) {
  for (let a = 0; ; a++) {
    try {
      const r = await slot(() => fetch(url, { signal: AbortSignal.timeout(90_000), headers: { Accept: 'application/json' } }));
      if (r.status === 404 && allow404) return { __status: 404 };
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`);
      if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status} ${url}`), { fatal: true });
      return await r.json();
    } catch (e) {
      if (e.fatal || a >= tries - 1) throw e;
      const wait = Math.min(60_000, 1500 * 2 ** a) * (/429/.test(e.message) ? 4 : 1);
      log('retry', a + 1, url.slice(0, 110), e.message.slice(0, 80), `wait ${wait}ms`);
      await sleep(wait);
    }
  }
}
async function getText(url, tries = 8) {
  for (let a = 0; ; a++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.text();
    } catch (e) {
      if (a >= tries - 1) throw e;
      await sleep(1500 * (a + 1));
    }
  }
}
let rpcIdx = 0;
async function rpcCall(method, params, tries = 12) {
  for (let a = 0; ; a++) {
    const url = RPCS[(rpcIdx + a) % RPCS.length];
    try {
      const r = await slot(
        () =>
          fetch(url, {
            method: 'POST',
            signal: AbortSignal.timeout(90_000),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          }),
        6,
      );
      const j = await r.json();
      if (j.error) throw new Error(JSON.stringify(j.error));
      return j.result;
    } catch (e) {
      if (a >= tries - 1) throw e;
      log('rpc retry', a + 1, method, url, e.message.slice(0, 120));
      await sleep(Math.min(30_000, 1000 * 2 ** a));
    }
  }
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        await fn(items[k], k);
      }
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// CCTP V2 message parsing (lenient: also G/M/C hooks; offsets as in packages/sdk/src/message.mjs).
const u32 = (b, o) => b.readUInt32BE(o);
const u256 = (b, o) => BigInt('0x' + b.subarray(o, o + 32).toString('hex'));
function parseCctp(buf) {
  if (!buf || buf.length < 376) return { bad: `short ${buf?.length}` };
  const m = {
    srcDomain: u32(buf, 4),
    dstDomain: u32(buf, 8),
    nonce: buf.subarray(12, 44).toString('hex'),
    destCaller: buf.subarray(108, 140).toString('hex'),
    minFin: u32(buf, 140),
    finExec: u32(buf, 144),
    mintRecipient: buf.subarray(184, 216).toString('hex'),
    amount6: u256(buf, 216).toString(),
    depositor: '0x' + buf.subarray(260, 280).toString('hex'),
    maxFee6: u256(buf, 280).toString(),
    fee6: u256(buf, 312).toString(),
  };
  if (buf.length >= 408) {
    const len = u32(buf, 404);
    m.hookVersion = u32(buf, 400);
    m.hookLen = len;
    if (len > 0 && len <= 69 && 408 + len <= buf.length) m.recipient = buf.subarray(408, 408 + len).toString('latin1');
    m.trailing = Math.max(0, buf.length - 408 - len);
  }
  return m;
}

function decodeParams(params) {
  try {
    const vals = (params ?? []).map((p) => scValToNative(xdr.ScVal.fromXDR(p.value, 'base64')));
    const out = { contract: typeof vals[0] === 'string' ? vals[0] : null, fn: typeof vals[1] === 'string' ? vals[1] : null };
    if (CCTP_CONTRACTS.has(out.contract) && vals[2] instanceof Uint8Array) out.msg = parseCctp(Buffer.from(vals[2]));
    return out;
  } catch (e) {
    return { decodeError: e.message.slice(0, 100) };
  }
}
function compactOp(r) {
  const o = { id: r.id, t: r.type, at: r.created_at, tx: r.transaction_hash, ok: r.transaction_successful, src: r.source_account };
  switch (r.type) {
    case 'create_account':
      Object.assign(o, { funder: r.funder, account: r.account, start: r.starting_balance });
      break;
    case 'change_trust':
      Object.assign(o, { asset: r.asset_code ? `${r.asset_code}:${r.asset_issuer}` : r.asset_type, trustor: r.trustor, limit: r.limit });
      break;
    case 'payment':
      Object.assign(o, { from: r.from, to: r.to, asset: r.asset_code ? `${r.asset_code}:${r.asset_issuer}` : r.asset_type, amount: r.amount });
      break;
    case 'account_merge':
      Object.assign(o, { account: r.account, into: r.into });
      break;
    case 'begin_sponsoring_future_reserves':
      o.sponsored = r.sponsored_id;
      break;
    case 'invoke_host_function': {
      Object.assign(o, decodeParams(r.parameters));
      const abc = (r.asset_balance_changes ?? []).filter((c) => c.asset_code === 'USDC' && c.asset_issuer === EXPECT.usdcIssuer);
      if (abc.length) o.usdc = abc.map((c) => ({ type: c.type, from: c.from, to: c.to, amount: c.amount }));
      break;
    }
  }
  return o;
}
const isFwdCall = (o) => o.t === 'invoke_host_function' && o.contract === FWD;
const isCctpCall = (o) => o.t === 'invoke_host_function' && CCTP_CONTRACTS.has(o.contract);

async function horizonPages(startUrl, { cap = Infinity, onPage, cursor } = {}) {
  let url = cursor ? startUrl.replace(/([?&])cursor=[^&]*/, '') + `&cursor=${cursor}` : startUrl;
  let pages = 0;
  for (;;) {
    const j = await getJson(url, { allow404: true });
    if (j.__status === 404) return { status: 404, pages };
    const recs = j._embedded?.records ?? [];
    pages++;
    const stop = await onPage(recs, pages);
    if (recs.length < 200) return { done: true, pages, cursor: recs.at(-1)?.paging_token };
    const last = recs.at(-1).paging_token;
    if (stop) return { done: false, stopped: true, pages, cursor: last };
    if (pages >= cap) return { done: false, capped: true, pages, cursor: last };
    url = url.replace(/([?&])cursor=[^&]*/, '') + `&cursor=${last}`;
  }
}

// ---------------------------------------------------------------------------------------------
// Stage 1: Circle docs
async function stageCircle() {
  if (!need('circle')) return;
  log('circle: fetching docs');
  const page = await getText(CIRCLE_PAGES.contracts);
  const main = page.split(/^## Mainnet contract addresses/m)[1]?.split(/^## /m)[0] ?? '';
  const ids = {};
  for (const m of main.matchAll(/\|\s*`(\w+)`\s*\|\s*(\d+)\s*\|\s*\[`(C[A-Z2-7]{55})`\]/g)) ids[m[1]] = { domain: Number(m[2]), id: m[3] };
  const usdc = await getText(CIRCLE_PAGES.usdc);
  const usdcRow = usdc.split('\n').find((l) => /^\|\s*Stellar\s*\|/.test(l));
  const issuer = usdcRow?.match(/USDC-(G[A-Z2-7]{55})/)?.[1];
  const evm = await getText(CIRCLE_PAGES.evm);
  const tmSection = evm.split(/^## Mainnet contract addresses/m)[1]?.split(/^### /m)[1] ?? '';
  const tokenMessengerV2 = {};
  if (/^TokenMessengerV2\s*$/m.test(tmSection.split('\n')[0]))
    for (const m of tmSection.matchAll(/\|\s*\*\*([^*]+)\*\*\s*\|\s*(\d+)\s*\|\s*\[`(0x[0-9a-fA-F]{40})`\]/g)) tokenMessengerV2[m[2]] = { chain: m[1], address: m[3] };
  // domain table: | Blockchain | Domain ID | Standard Transfer | Fast Transfer | ... (first table under "## CCTP")
  const dom = await getText(CIRCLE_PAGES.domains);
  const cctpTable = dom.split(/^## CCTP\s*$/m)[1]?.split(/^## /m)[0] ?? '';
  const domains = {};
  for (const line of cctpTable.split('\n')) {
    const c = line.split('|').map((x) => x.trim());
    if (c.length > 5 && /^\d+$/.test(c[2])) domains[c[2]] = { chain: c[1], standard: c[3], fast: c[4] };
  }
  S.circle = { complete: true, fetched_at: new Date().toISOString(), urls: CIRCLE_PAGES, mainnet: ids, usdcRow: usdcRow?.trim(), usdcIssuer: issuer, tokenMessengerV2, domains };
  save(true);
}

// Stage 2: RPC events over the whole retention window
async function stageRpc() {
  if (!need('rpc')) return;
  const h = await rpcCall('getHealth', {});
  const startLedger = h.oldestLedger + 2;
  log('rpc: window', startLedger, '->', h.latestLedger);
  const keep = new Set(['mint_and_forward', 'mint_and_withdraw', 'message_received']);
  const events = [];
  let outbound = 0;
  let params = { startLedger, filters: [{ type: 'contract', contractIds: [FWD, TMM, MT] }], pagination: { limit: 1000 }, xdrFormat: 'json' };
  let endLedger = startLedger;
  for (;;) {
    const res = await rpcCall('getEvents', params);
    for (const e of res.events ?? []) {
      const sym = e.topicJson?.[0]?.symbol;
      if (!keep.has(sym)) {
        outbound++;
        continue;
      }
      events.push({ id: e.id, ledger: e.ledger, at: e.ledgerClosedAt, tx: e.txHash, contract: e.contractId, topics: e.topicJson, value: e.valueJson });
    }
    const cursorLedger = Number(BigInt(res.cursor.split('-')[0]) >> 32n);
    endLedger = Math.max(endLedger, cursorLedger);
    log('rpc: events', events.length, 'cursor ledger', cursorLedger, 'latest', res.latestLedger);
    if (cursorLedger >= res.latestLedger - 1) {
      endLedger = res.latestLedger;
      break;
    }
    params = { filters: params.filters, pagination: { limit: 1000, cursor: res.cursor }, xdrFormat: 'json' };
  }
  S.rpc = { complete: true, endpoint: RPCS[0], health: h, startLedger, endLedger, fetched_at: new Date().toISOString(), outboundEventsSkipped: outbound, events };
  save(true);
}

// Stage 3: Horizon history of Circle's fee recipient (every Fast arrival)
async function stageFeeOps() {
  if (!need('feeops')) return;
  if (REFRESH.has('feeops') || !S.feeops) S.feeops = { account: FEE_RECIPIENT, records: [], cursor: '' };
  const st = S.feeops;
  const res = await horizonPages(`${HORIZON}/accounts/${FEE_RECIPIENT}/operations?order=asc&limit=200`, {
    cursor: st.cursor,
    onPage: (recs, n) => {
      for (const r of recs) st.records.push(compactOp(r));
      st.cursor = recs.at(-1)?.paging_token ?? st.cursor;
      if (n % 10 === 0) log('feeops: records', st.records.length, recs.at(-1)?.created_at);
      save();
    },
  });
  st.complete = !!res.done;
  st.fetched_at = new Date().toISOString();
  save(true);
}

// Arrivals helpers
function rpcArrivals() {
  const byTx = new Map();
  for (const e of S.rpc.events) {
    const sym = e.topics[0].symbol;
    const a = byTx.get(e.tx) ?? { tx: e.tx, ledger: e.ledger, at: e.at };
    const v = Object.fromEntries((e.value?.map ?? []).map((x) => [x.key.symbol, x.val]));
    if (sym === 'mint_and_forward') {
      a.forward = true;
      a.recipient = v.forward_recipient?.address;
      a.amount7 = v.amount?.i128;
      a.token = v.token?.address;
    } else if (sym === 'mint_and_withdraw') {
      a.mintRecipient = e.topics[1]?.address;
      a.mint6 = v.amount?.i128;
      a.fee6 = v.fee_collected?.i128;
    } else if (sym === 'message_received') {
      a.mtCaller = e.topics[1]?.address;
      a.nonce = e.topics[2]?.bytes;
      a.finExec = e.topics[3]?.u32;
      a.srcDomain = v.source_domain?.u32;
      const body = v.message_body?.bytes;
      if (body) {
        const b = Buffer.from(body, 'hex');
        a.depositor = '0x' + b.subarray(112, 132).toString('hex');
        if (b.length >= 260) {
          const len = b.readUInt32BE(256);
          if (len > 0 && 260 + len <= b.length) a.hookRecipient = b.subarray(260, 260 + len).toString('latin1');
        }
      }
    }
    byTx.set(e.tx, a);
  }
  return [...byTx.values()].sort((x, y) => x.ledger - y.ledger);
}
function feeArrivals() {
  return S.feeops.records
    .filter((o) => isFwdCall(o) && o.ok && o.fn === 'mint_and_forward')
    .map((o) => {
      const fwd = (o.usdc ?? []).find((c) => c.type === 'transfer' && c.from === FWD);
      const fee = (o.usdc ?? []).find((c) => c.type === 'mint' && c.to === FEE_RECIPIENT);
      return { tx: o.tx, at: o.at, src: o.src, recipient: fwd?.to, amount: fwd?.amount, fee: fee?.amount, msg: o.msg };
    });
}
const baseG = (addr) => (addr?.[0] === 'M' ? StrKey.encodeEd25519PublicKey(StrKey.decodeMed25519PublicKey(addr).subarray(0, 32)) : addr);

// Stage 4: submitters of window arrivals that are not in feeops (Standard transfers)
async function stageRpcTx() {
  if (!need('rpctx')) return;
  S.rpctx ??= { txs: {} };
  const known = new Set(feeArrivals().map((a) => a.tx));
  const todo = rpcArrivals().filter((a) => !known.has(a.tx) && !S.rpctx.txs[a.tx]);
  log('rpctx: fetching', todo.length);
  let n = 0;
  await pool(todo, 6, async (a) => {
    const r = await rpcCall('getTransaction', { hash: a.tx });
    let src = null;
    let feeSrc = null;
    try {
      const t = TransactionBuilder.fromXDR(r.envelopeXdr, Networks.PUBLIC);
      if (t.innerTransaction) {
        feeSrc = t.feeSource;
        src = t.innerTransaction.source;
      } else src = t.source;
    } catch (e) {
      src = 'decode-error';
    }
    S.rpctx.txs[a.tx] = { status: r.status, ledger: r.ledger, src, feeSrc };
    if (++n % 100 === 0) {
      log('rpctx', n);
      save();
    }
  });
  S.rpctx.complete = true;
  save(true);
}

// Stage 5: recipient histories. Kept per account: its creation, USDC trustline changes, merges, and
// every inbound CCTP contract call (failed ones too); everything else is only counted (otherOps).
const OUTBOUND_FNS = new Set(['deposit_for_burn', 'deposit_for_burn_with_hook', 'send_message']);
const isInboundCctpCall = (o) => isCctpCall(o) && !OUTBOUND_FNS.has(o.fn);
function keepAccountOp(o, g) {
  if (o.t === 'create_account' || o.t === 'account_merge') return o.account === g;
  if (o.t === 'change_trust') return o.asset === USDC_KEY;
  if (o.t === 'invoke_host_function') return isInboundCctpCall(o);
  return false;
}
// Relayer histories keep the accounts the relayer created (successful create_account) and its
// inbound CCTP calls, failed ones included.
function keepRelayerOp(o, s) {
  if (o.t === 'create_account') return o.ok && o.funder === s;
  return o.t === 'invoke_host_function' && isInboundCctpCall(o);
}
async function fetchAccountHistory(g, { cap = ACCOUNT_PAGE_CAP, knownFirst } = {}) {
  const ent = { ops: [], pages: 0 };
  const res = await horizonPages(`${HORIZON}/accounts/${g}/operations?order=asc&limit=200&include_failed=true`, {
    cap,
    onPage: (recs) => {
      if (!ent.firstOp && recs[0]) ent.firstOp = { t: recs[0].type, at: recs[0].created_at, account: recs[0].account ?? null };
      for (const r of recs) {
        const o = compactOp(r);
        if (keepAccountOp(o, g)) ent.ops.push(o);
        else ent.otherOps = (ent.otherOps ?? 0) + 1;
      }
      // stop once the first successful arrival to g is seen and the trustline + creation are known
      const arrived = ent.ops.find((o) => isFwdCall(o) && o.ok && (o.usdc ?? []).some((c) => c.type === 'transfer' && c.from === FWD && c.to === g));
      return !!arrived && (!knownFirst || arrived.at <= knownFirst);
    },
  });
  ent.status = res.status ?? 200;
  ent.pages = res.pages;
  ent.capped = !!res.capped;
  ent.exhausted = !!res.done;
  return ent;
}
async function stageAccounts() {
  if (!need('accounts')) return;
  S.accounts ??= { byAccount: {} };
  const firstSeen = new Map();
  for (const a of S.relayers ? allArrivals() : [...feeArrivals(), ...rpcArrivals()]) {
    const g = baseG(a.recipient);
    if (!g || g[0] !== 'G') continue;
    if (!firstSeen.has(g) || a.at < firstSeen.get(g)) firstSeen.set(g, a.at);
  }
  const todo = [...firstSeen.keys()].filter((g) => !S.accounts.byAccount[g]);
  log('accounts: recipients', firstSeen.size, 'to fetch', todo.length);
  let n = 0;
  await pool(todo, 4, async (g) => {
    S.accounts.byAccount[g] = await fetchAccountHistory(g, { knownFirst: firstSeen.get(g) });
    if (++n % 25 === 0) {
      log('accounts', n, '/', todo.length);
      save();
    }
  });
  S.accounts.complete = true;
  save(true);
}

// Who submitted each known arrival
function allArrivals() {
  const map = new Map();
  for (const a of feeArrivals()) map.set(a.tx, { ...a, fast: true, via: 'feeops' });
  for (const a of rpcArrivals()) {
    if (!a.forward) continue;
    const m = map.get(a.tx) ?? { tx: a.tx, at: a.at, via: 'rpc' };
    m.inWindow = true;
    m.recipient ??= a.recipient;
    m.amount ??= (Number(a.amount7) / 1e7).toFixed(7);
    m.fast = a.fee6 !== '0';
    m.srcDomain = a.srcDomain;
    m.finExec = a.finExec;
    m.nonce = a.nonce;
    m.src ??= S.rpctx?.txs?.[a.tx]?.src;
    map.set(a.tx, m);
  }
  const histories = [
    ...Object.values(S.accounts?.byAccount ?? {}).map((ent) => ['recipient-history', ent]),
    ...Object.values(S.relayers?.byAccount ?? {}).map((ent) => ['relayer-history', ent]),
  ];
  for (const [via, ent] of histories) {
    for (const o of ent.ops) {
      if (!(isFwdCall(o) && o.ok)) continue;
      const t = (o.usdc ?? []).find((c) => c.type === 'transfer' && c.from === FWD);
      if (!t) continue;
      const fast = (o.usdc ?? []).some((c) => c.type === 'mint' && c.to !== FWD);
      const m = map.get(o.tx) ?? { tx: o.tx, at: o.at, via, fast };
      m.src ??= o.src;
      m.recipient ??= t.to;
      m.amount ??= t.amount;
      m.msg ??= o.msg;
      map.set(o.tx, m);
    }
  }
  for (const m of map.values()) {
    m.srcDomain ??= m.msg?.srcDomain;
    m.nonce ??= m.msg?.nonce;
    m.finExec ??= m.msg?.finExec;
  }
  return [...map.values()].sort((x, y) => (x.at < y.at ? -1 : 1));
}

let _byTx = null;
function allArrivalsByTx() {
  _byTx ??= new Map(allArrivals().map((a) => [a.tx, a]));
  return _byTx;
}

// Stage 6: relayer histories (submitters that minted for someone else)
async function stageRelayers() {
  if (!need('relayers')) return;
  S.relayers ??= { byAccount: {} };
  const counts = new Map();
  for (const a of allArrivals()) {
    if (!a.src || !a.recipient) continue;
    const c = counts.get(a.src) ?? { total: 0, forOthers: 0 };
    c.total++;
    if (baseG(a.recipient) !== a.src) c.forOthers++;
    counts.set(a.src, c);
  }
  // Scan from the ledger of the first forwarder mint (Circle's own test, 2026-04-27), not from the
  // account's creation, so the page cap is spent on the CCTP era.
  const firstFwd = S.feeops.records.find((o) => isFwdCall(o));
  const launchCursor = ((BigInt(firstFwd.id) >> 32n) << 32n).toString();
  S.relayers.fromCursor = launchCursor;
  S.relayers.fromTime = firstFwd.at;
  for (const [s, ent] of Object.entries(S.relayers.byAccount)) if (ent.fromCursor !== launchCursor) delete S.relayers.byAccount[s];
  const capOf = (s) => ((counts.get(s)?.forOthers ?? 0) >= 100 ? RELAYER_PAGE_CAP_BIG : RELAYER_PAGE_CAP);
  for (const [s, ent] of Object.entries(S.relayers.byAccount))
    if (ent.capped && (ent.pagesScanned ?? Math.ceil(ent.scanned / 200)) < capOf(s)) ent.complete = false;
  const todo = [...counts].filter(([s, c]) => c.forOthers > 0 && !S.relayers.byAccount[s]?.complete).map(([s]) => s);
  log('relayers: submitters', counts.size, 'minting for others', [...counts.values()].filter((c) => c.forOthers > 0).length, 'to fetch', todo.length);
  await pool(todo, 3, async (s) => {
    const ent = (S.relayers.byAccount[s] ??= { ops: [], scanned: 0, cursor: launchCursor, fromCursor: launchCursor });
    ent.pagesScanned ??= Math.ceil(ent.scanned / 200);
    const res = await horizonPages(`${HORIZON}/accounts/${s}/operations?order=asc&limit=200&include_failed=true`, {
      cap: capOf(s) - ent.pagesScanned,
      cursor: ent.cursor,
      onPage: (recs) => {
        for (const r of recs) {
          ent.scanned++;
          if (r.type === 'create_account' || r.type === 'invoke_host_function') {
            const o = compactOp(r);
            if (keepRelayerOp(o, s)) ent.ops.push(o);
            else if (o.t === 'create_account' && !o.ok && o.funder === s) ent.createFailed = (ent.createFailed ?? 0) + 1;
          }
        }
        ent.first ??= recs[0]?.created_at;
        ent.last = recs.at(-1)?.created_at ?? ent.last;
        ent.cursor = recs.at(-1)?.paging_token ?? ent.cursor;
        ent.pagesScanned++;
        save();
      },
    });
    ent.status = res.status ?? 200;
    ent.capped = !!res.capped;
    ent.complete = true;
    log('relayer', s.slice(0, 8), 'scanned', ent.scanned, 'kept', ent.ops.length, res.capped ? 'CAPPED' : '');
  });
  S.relayers.complete = true;
  save(true);
}

// Stage 7: failed forwarder calls
function failedCalls() {
  const out = new Map();
  const add = (o, from) => {
    if (o.t === 'invoke_host_function' && CCTP_CONTRACTS.has(o.contract) && o.ok === false) out.set(o.tx, { ...o, foundIn: from });
  };
  for (const [g, ent] of Object.entries(S.accounts?.byAccount ?? {})) for (const o of ent.ops) add(o, `recipient:${g}`);
  for (const [s, ent] of Object.entries(S.relayers?.byAccount ?? {})) for (const o of ent.ops) add(o, `relayer:${s}`);
  return [...out.values()].sort((x, y) => (x.at < y.at ? -1 : 1));
}
async function stageFailed() {
  if (!need('failed')) return;
  S.failed ??= { txs: {}, targets: {} };
  const fails = failedCalls();
  log('failed: calls', fails.length);
  const lo = S.rpc.health.oldestLedger;
  await pool(fails, 3, async (f) => {
    if (S.failed.txs[f.tx] && !S.failed.txs[f.tx].decodeError) return;
    const t = await getJson(`${HORIZON}/transactions/${f.tx}`);
    const rec = { ledger: t.ledger, at: t.created_at, src: t.source_account, fee_charged: t.fee_charged, result_xdr: t.result_xdr };
    try {
      // stellar-sdk 17 decodes XDR to plain objects, e.g. {tx_failed:[{op_inner:{invoke_host_function:'trapped'}}]}
      const tr = JSON.parse(JSON.stringify(xdr.TransactionResult.fromXDR(t.result_xdr, 'base64'), (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
      rec.txCode = typeof tr.result === 'string' ? tr.result : Object.keys(tr.result)[0];
      rec.opCode = JSON.stringify(tr.result[rec.txCode] ?? null).slice(0, 200);
    } catch (e) {
      rec.decodeError = e.message.slice(0, 80);
    }
    if (t.ledger >= lo) {
      try {
        const g = await rpcCall('getTransaction', { hash: f.tx, xdrFormat: 'json' });
        const evs = JSON.stringify(g);
        rec.rpcStatus = g.status;
        rec.rpcDiag = [...new Set(evs.match(/"string":"[^"]{0,200}"/g) ?? [])].slice(0, 8);
        rec.rpcErrors = [...new Set(evs.match(/"error":\{[^}]{0,120}\}/g) ?? [])].slice(0, 6);
      } catch (e) {
        rec.rpcDiagError = e.message.slice(0, 80);
      }
    }
    S.failed.txs[f.tx] = rec;
  });
  // recipient state for each failed call's target
  const targets = [...new Set(fails.map((f) => baseG(f.msg?.recipient)).filter((g) => g && g[0] === 'G'))];
  await pool(targets, 3, async (g) => {
    if (S.failed.targets[g]) return;
    const acct = await getJson(`${HORIZON}/accounts/${g}`, { allow404: true });
    const cur =
      acct.__status === 404
        ? { exists: false }
        : { exists: true, usdcTrustline: (acct.balances ?? []).some((b) => b.asset_code === 'USDC' && b.asset_issuer === EXPECT.usdcIssuer), home_domain: acct.home_domain ?? null };
    const hist = S.accounts.byAccount[g] ?? (await fetchAccountHistory(g, { cap: 3 }));
    S.failed.targets[g] = { now: cur, fetched_at: new Date().toISOString() };
    if (!S.accounts.byAccount[g]) S.accounts.byAccount[g] = { ...hist, addedFor: 'failed-target' };
  });
  S.failed.complete = true;
  save(true);
}

// Stage 8: funders
// Also the submitters that minted for others. A home_domain is self-declared, so each domain's
// stellar.toml is read to see whether it lists the account in ACCOUNTS (SEP-1).
async function stageFunders() {
  // entries from before num_sponsoring was recorded are fetched again
  const stale = Object.values(S.funders?.byAccount ?? {}).some((x) => x.exists && !('sponsoring' in x));
  if (!need('funders') && !(stale && !OFFLINE && (!ONLY || ONLY.includes('funders')))) return;
  S.funders ??= { byAccount: {}, tomls: {} };
  S.funders.tomls ??= {};
  const who = new Set();
  for (const [g, ent] of Object.entries(S.accounts.byAccount)) for (const o of ent.ops) if (o.t === 'create_account' && o.account === g) who.add(o.funder);
  for (const s of Object.keys(S.relayers?.byAccount ?? {})) who.add(s);
  const todo = [...who].filter((f) => !S.funders.byAccount[f] || (S.funders.byAccount[f].exists && !('sponsoring' in S.funders.byAccount[f])));
  log('funders/relayers:', who.size, 'to fetch', todo.length);
  await pool(todo, 4, async (f) => {
    const a = await getJson(`${HORIZON}/accounts/${f}`, { allow404: true });
    S.funders.byAccount[f] = a.__status === 404 ? { exists: false } : { exists: true, home_domain: a.home_domain ?? null, subentries: a.subentry_count, sponsoring: a.num_sponsoring ?? 0, sponsored: a.num_sponsored ?? 0, at: new Date().toISOString() };
  });
  const domains = [...new Set(Object.values(S.funders.byAccount).map((x) => x.home_domain).filter(Boolean))];
  await pool(domains, 3, async (d) => {
    if (S.funders.tomls[d]) return;
    if (!/^[a-z0-9.-]+$/i.test(d)) return void (S.funders.tomls[d] = { error: 'not a hostname' });
    try {
      const t = await getText(`https://${d}/.well-known/stellar.toml`, 3);
      const block = t.match(/^\s*ACCOUNTS\s*=\s*\[([\s\S]*?)\]/m)?.[1] ?? '';
      S.funders.tomls[d] = { fetched_at: new Date().toISOString(), accounts: block.match(/G[A-Z2-7]{55}/g) ?? [], orgName: t.match(/^\s*ORG_NAME\s*=\s*"([^"]{0,80})"/m)?.[1] ?? null };
    } catch (e) {
      S.funders.tomls[d] = { error: e.message.slice(0, 80) };
    }
  });
  S.funders.complete = true;
  save(true);
}
function identity(g) {
  const f = S.funders?.byAccount?.[g];
  if (!f?.home_domain) return null;
  const t = S.funders.tomls?.[f.home_domain];
  return { home_domain: f.home_domain, listedInStellarToml: t?.accounts ? t.accounts.includes(g) : null, orgName: t?.orgName ?? null };
}

// Stage 9: EVM burns toward Stellar (domain 27) during the RPC window, to find burns that never
// arrived. Public EVM RPCs that serve eth_getLogs over these ranges without a key; Ethereum and
// Solana are not covered (no keyless log source found for Ethereum; Solana is not EVM).
const TOKEN_MESSENGER_V2 = '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d';
// keccak256("DepositForBurn(address,uint256,address,bytes32,uint32,bytes32,bytes32,uint256,uint32,bytes)")
const DEPOSIT_FOR_BURN = '0x0c8c1cbdc5190613ebd485511d4e2812cfa45eecb79d845893331fedad5130a5';
const EVM_CHAINS = [
  { domain: 6, name: 'Base', rpc: 'https://base-rpc.publicnode.com', range: 50000 },
  { domain: 7, name: 'Polygon PoS', rpc: 'https://polygon-bor-rpc.publicnode.com', range: 10000 },
  { domain: 3, name: 'Arbitrum', rpc: 'https://arb1.arbitrum.io/rpc', range: 50000 },
  { domain: 1, name: 'Avalanche', rpc: 'https://avalanche-c-chain-rpc.publicnode.com', range: 50000 },
  { domain: 2, name: 'OP Mainnet', rpc: 'https://mainnet.optimism.io', range: 10000 },
];
const IRIS = 'https://iris-api.circle.com';
const EVM_SETTLE_HOURS = 6; // burns younger than this at the Stellar fetch are not judged
async function evmCall(rpcUrl, method, params, tries = 10) {
  for (let a = 0; ; a++) {
    try {
      const r = await slot(
        () => fetch(rpcUrl, { method: 'POST', signal: AbortSignal.timeout(90_000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }),
        6,
      );
      const j = await r.json();
      if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 200));
      return j.result;
    } catch (e) {
      if (a >= tries - 1) throw e;
      log('evm retry', a + 1, rpcUrl, method, e.message.slice(0, 100));
      await sleep(Math.min(30_000, 1000 * 2 ** a));
    }
  }
}
const hexN = (h) => parseInt(h, 16);
async function blockAt(chain, ts, latest) {
  // binary search: first block with timestamp >= ts
  const tsOf = async (n) => hexN((await evmCall(chain.rpc, 'eth_getBlockByNumber', ['0x' + n.toString(16), false])).timestamp);
  let lo = 1;
  let hi = latest;
  const tHi = await tsOf(hi);
  const probe = hi - 200000;
  const tP = await tsOf(probe);
  const per = (tHi - tP) / 200000;
  let guess = Math.max(1, Math.min(hi, Math.round(hi - (tHi - ts) / per)));
  lo = Math.max(1, guess - 200000);
  hi = Math.min(latest, guess + 200000);
  while ((await tsOf(lo)) > ts) lo = Math.max(1, lo - 400000);
  while (hi < latest && (await tsOf(hi)) < ts) hi = Math.min(latest, hi + 400000);
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await tsOf(mid)) < ts) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
function decodeBurn(l) {
  const d = Buffer.from(l.data.slice(2), 'hex');
  const word = (i) => d.subarray(32 * i, 32 * i + 32);
  const big = (i) => BigInt('0x' + word(i).toString('hex'));
  const domain = Number(big(2));
  if (domain !== 27) return null;
  const off = Number(big(6));
  const len = Number(BigInt('0x' + d.subarray(off, off + 32).toString('hex')));
  const hook = d.subarray(off + 32, off + 32 + len);
  let recipient = null;
  if (hook.length >= 32) {
    const rl = hook.readUInt32BE(28);
    if (rl > 0 && 32 + rl <= hook.length) recipient = hook.subarray(32, 32 + rl).toString('latin1');
  }
  return {
    tx: l.transactionHash,
    logIndex: hexN(l.logIndex),
    block: hexN(l.blockNumber),
    ts: l.blockTimestamp && hexN(l.blockTimestamp) > 0 ? hexN(l.blockTimestamp) : null,
    burnToken: '0x' + l.topics[1].slice(26),
    depositor: '0x' + l.topics[2].slice(26),
    minFin: hexN(l.topics[3]),
    amount6: big(0).toString(),
    mintRecipient: word(1).toString('hex'),
    destCaller: word(4).toString('hex'),
    maxFee6: big(5).toString(),
    hook: hook.toString('hex'),
    recipient,
  };
}
async function stageEvm() {
  if (!need('evm')) return;
  S.evm ??= { chains: {} };
  const t0 = Number(S.rpc.health.oldestLedgerCloseTime) + 600; // 10 min inside the Stellar window
  const t1 = Math.floor(Date.parse(S.rpc.fetched_at) / 1000) - EVM_SETTLE_HOURS * 3600;
  S.evm.window = { from: new Date(t0 * 1000).toISOString(), to: new Date(t1 * 1000).toISOString(), settleHours: EVM_SETTLE_HOURS };
  for (const chain of EVM_CHAINS) {
    if (REFRESH.has('evmscan')) S.evm.chains[chain.domain] = { name: chain.name, rpc: chain.rpc, burns: [] };
    const st = (S.evm.chains[chain.domain] ??= { name: chain.name, rpc: chain.rpc, burns: [] });
    if (st.complete && !REFRESH.has('evmscan')) {
      // some RPCs (arb1) return blockTimestamp 0x0 with the log: read those from the block header
      const noTs = st.burns.filter((b) => !(b.ts > 0));
      const cache = new Map();
      await pool(noTs, 4, async (b) => {
        if (!cache.has(b.block)) cache.set(b.block, hexN((await evmCall(chain.rpc, 'eth_getBlockByNumber', ['0x' + b.block.toString(16), false])).timestamp));
        b.ts = cache.get(b.block);
      });
      if (noTs.length) log('evm', chain.name, 'block timestamps read for', noTs.length);
      continue;
    }
    try {
      const latest = hexN(await evmCall(chain.rpc, 'eth_blockNumber', []));
      st.fromBlock ??= await blockAt(chain, t0, latest);
      st.toBlock ??= (await blockAt(chain, t1, latest)) - 1;
      st.next ??= st.fromBlock;
      log('evm', chain.name, 'blocks', st.fromBlock, '->', st.toBlock);
      st.logsScanned ??= 0;
      while (st.next <= st.toBlock) {
        const to = Math.min(st.toBlock, st.next + chain.range - 1);
        const logs = await evmCall(chain.rpc, 'eth_getLogs', [{ fromBlock: '0x' + st.next.toString(16), toBlock: '0x' + to.toString(16), address: TOKEN_MESSENGER_V2, topics: [DEPOSIT_FOR_BURN] }]);
        st.logsScanned += logs.length;
        for (const l of logs) {
          const b = decodeBurn(l);
          if (b) st.burns.push(b);
        }
        st.next = to + 1;
        save();
      }
      // block timestamps when the RPC does not return them with the log
      const noTs = st.burns.filter((b) => !(b.ts > 0));
      const cache = new Map();
      await pool(noTs, 4, async (b) => {
        if (!cache.has(b.block)) cache.set(b.block, hexN((await evmCall(chain.rpc, 'eth_getBlockByNumber', ['0x' + b.block.toString(16), false])).timestamp));
        b.ts = cache.get(b.block);
      });
      st.complete = true;
      log('evm', chain.name, 'DepositForBurn logs', st.logsScanned, 'to Stellar', st.burns.length);
    } catch (e) {
      st.error = e.message.slice(0, 200);
      log('evm', chain.name, 'FAILED', st.error);
    }
    save(true);
  }
  // Iris lookups and Stellar state for burns with no matching mint
  const { unmatched } = matchBurns();
  S.evm.iris ??= {};
  S.evm.targets ??= {};
  await pool(unmatched, 2, async (b) => {
    if (S.evm.iris[b.tx]) return;
    const j = await getJson(`${IRIS}/v2/messages/${b.domain}?transactionHash=${b.tx}`, { allow404: true });
    if (j.__status === 404) {
      S.evm.iris[b.tx] = { status404: true };
      return;
    }
    S.evm.iris[b.tx] = (j.messages ?? []).map((m) => ({
      status: m.status,
      nonce: m.eventNonce ?? m.decodedMessage?.nonce ?? null,
      hasAttestation: !!m.attestation && m.attestation !== 'PENDING',
      delayReason: m.delayReason ?? null,
      finExec: m.decodedMessage?.finalityThresholdExecuted ?? null,
      destinationDomain: m.decodedMessage?.destinationDomain ?? null,
      expirationBlock: m.decodedMessage?.decodedMessageBody?.expirationBlock ?? null,
      feeExecuted: m.decodedMessage?.decodedMessageBody?.feeExecuted ?? null,
      amount: m.decodedMessage?.decodedMessageBody?.amount ?? null,
    }));
    await sleep(300);
  });
  const targets = [...new Set(unmatched.map((b) => baseG(b.recipient)).filter((g) => g && g[0] === 'G' && StrKey.isValidEd25519PublicKey(g)))];
  await pool(targets, 3, async (g) => {
    if (S.evm.targets[g]) return;
    const acct = await getJson(`${HORIZON}/accounts/${g}`, { allow404: true });
    const now =
      acct.__status === 404
        ? { exists: false }
        : { exists: true, usdcTrustline: (acct.balances ?? []).some((x) => x.asset_code === 'USDC' && x.asset_issuer === EXPECT.usdcIssuer) };
    const hist = S.accounts?.byAccount?.[g] ?? (acct.__status === 404 ? { status: 404, ops: [] } : await fetchAccountHistory(g, { cap: 3 }));
    S.evm.targets[g] = { now, fetched_at: new Date().toISOString(), firstOp: hist.firstOp ?? null, ops: hist.ops.filter((o) => o.t === 'create_account' || o.t === 'change_trust' || isFwdCall(o)) };
  });
  // late check: were any unmatched messages minted after the main RPC fetch?
  const nonces = new Set(Object.values(S.evm.iris).flatMap((v) => (Array.isArray(v) ? v.map((m) => m.nonce?.replace(/^0x/, '')) : [])).filter(Boolean));
  if (nonces.size) {
    const h = await rpcCall('getHealth', {});
    let params = { startLedger: S.rpc.endLedger, filters: [{ type: 'contract', contractIds: [MT] }], pagination: { limit: 1000 }, xdrFormat: 'json' };
    const late = [];
    for (;;) {
      const res = await rpcCall('getEvents', params);
      for (const e of res.events ?? []) if (e.topicJson?.[0]?.symbol === 'message_received' && nonces.has(e.topicJson[2]?.bytes)) late.push({ nonce: e.topicJson[2].bytes, tx: e.txHash, at: e.ledgerClosedAt });
      const cl = Number(BigInt(res.cursor.split('-')[0]) >> 32n);
      if (cl >= res.latestLedger - 1) break;
      params = { filters: params.filters, pagination: { limit: 1000, cursor: res.cursor }, xdrFormat: 'json' };
    }
    S.evm.lateCheck = { fromLedger: S.rpc.endLedger, toLedger: h.latestLedger, at: new Date().toISOString(), mintedLate: late };
  }
  S.evm.complete = EVM_CHAINS.every((c) => S.evm.chains[c.domain]?.complete);
  save(true);
}
function stellarReceptions() {
  const out = [];
  for (const e of S.rpc.events) {
    if (e.topics[0].symbol !== 'message_received') continue;
    const v = Object.fromEntries((e.value?.map ?? []).map((x) => [x.key.symbol, x.val]));
    const b = Buffer.from(v.message_body?.bytes ?? '', 'hex');
    if (b.length < 228) continue;
    out.push({
      domain: v.source_domain?.u32,
      at: e.at,
      tx: e.tx,
      nonce: e.topics[2]?.bytes,
      key: [v.source_domain?.u32, b.subarray(36, 68).toString('hex'), BigInt('0x' + b.subarray(68, 100).toString('hex')).toString(), '0x' + b.subarray(112, 132).toString('hex'), BigInt('0x' + b.subarray(132, 164).toString('hex')).toString(), b.subarray(228).toString('hex')].join('|'),
    });
  }
  return out;
}
function matchBurns() {
  const burns = [];
  for (const [dom, st] of Object.entries(S.evm?.chains ?? {})) for (const b of st.burns ?? []) burns.push({ ...b, domain: Number(dom) });
  burns.sort((a, b) => a.ts - b.ts);
  const pools = new Map();
  for (const r of stellarReceptions().sort((a, b) => (a.at < b.at ? -1 : 1))) {
    if (!pools.has(r.key)) pools.set(r.key, []);
    pools.get(r.key).push(r);
  }
  const matched = [];
  const unmatched = [];
  for (const b of burns) {
    const key = [b.domain, b.mintRecipient, b.amount6, b.depositor.toLowerCase(), b.maxFee6, b.hook].join('|');
    const list = pools.get(key) ?? [];
    const i = list.findIndex((r) => Date.parse(r.at) / 1000 >= b.ts - 5);
    if (i >= 0) {
      const [r] = list.splice(i, 1);
      matched.push({ ...b, mint: r });
    } else unmatched.push(b);
  }
  return { burns, matched, unmatched };
}

// ---------------------------------------------------------------------------------------------
// Analysis
const sec = (a, b) => (Date.parse(b) - Date.parse(a)) / 1000;
function bucket(s) {
  if (s == null) return 'unknown';
  if (s < 0) return 'after (negative)';
  if (s <= 60) return '<= 1 min';
  if (s <= 600) return '1-10 min';
  if (s <= 3600) return '10-60 min';
  if (s <= 86400) return '1-24 h';
  if (s <= 7 * 86400) return '1-7 d';
  if (s <= 30 * 86400) return '7-30 d';
  return '> 30 d';
}
const BUCKETS = ['<= 1 min', '1-10 min', '10-60 min', '1-24 h', '1-7 d', '7-30 d', '> 30 d', 'before Horizon history', 'not found within page cap', 'unknown'];
const tally = (arr, key = (x) => x) => arr.reduce((m, x) => ((m[key(x)] = (m[key(x)] ?? 0) + 1), m), {});
const ordered = (obj, keys) => Object.fromEntries(keys.filter((k) => obj[k]).map((k) => [k, obj[k]]).concat(Object.entries(obj).filter(([k]) => !keys.includes(k))));
function quantiles(nums, qs = [0, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 1]) {
  const s = [...nums].sort((a, b) => a - b);
  return Object.fromEntries(qs.map((q) => [`p${Math.round(q * 100)}`, s.length ? s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))] : null]));
}
const amtBucket = (x) => (x < 1 ? '< 1' : x < 10 ? '1-10' : x < 100 ? '10-100' : x < 1000 ? '100-1k' : x < 10000 ? '1k-10k' : x < 100000 ? '10k-100k' : '>= 100k');
const AMT_KEYS = ['< 1', '1-10', '10-100', '100-1k', '1k-10k', '10k-100k', '>= 100k'];
const domainName = (d) => S.circle?.domains?.[d]?.chain ?? `domain ${d}`;
const byDomain = (list, f) => Object.fromEntries(Object.entries(tally(list, f)).sort((a, b) => b[1] - a[1]).map(([k, v]) => [`${k} ${domainName(k)}`, v]));

function recipientProfile(g, first) {
  const ent = S.accounts.byAccount[g];
  if (!ent) return { g, missing: true };
  if (ent.status === 404) return { g, status: 404 };
  const arrivals = ent.ops.filter((o) => isFwdCall(o) && o.ok && (o.usdc ?? []).some((c) => c.type === 'transfer' && c.from === FWD && c.to === g));
  const firstArrival = [arrivals[0]?.at, first].filter(Boolean).sort()[0];
  const firstArrivalOp = arrivals[0] && arrivals[0].at === firstArrival ? arrivals[0] : null;
  const before = (o) => o.at <= firstArrival;
  const creates = ent.ops.filter((o) => o.t === 'create_account' && o.ok && o.account === g && before(o));
  const create = creates.at(-1);
  const trusts = ent.ops.filter((o) => o.t === 'change_trust' && o.ok && o.asset === USDC_KEY && o.trustor === g && before(o) && Number(o.limit) > 0);
  const trust = trusts.at(-1);
  const firstOpAt = ent.firstOp?.at;
  // created before Horizon's history if the oldest op we can see is not its creation
  const createdBeforeHistory = !create && !!ent.firstOp && !(ent.firstOp.t === 'create_account' && ent.firstOp.account === g) && firstOpAt <= firstArrival;
  const createClass = create ? bucket(sec(create.at, firstArrival)) : createdBeforeHistory ? 'before Horizon history' : ent.capped ? 'not found within page cap' : 'unknown';
  let trustClass;
  if (trust) trustClass = bucket(sec(trust.at, firstArrival));
  else if (createClass === 'before Horizon history') trustClass = 'before Horizon history';
  else if (ent.capped) trustClass = 'not found within page cap';
  else trustClass = 'unknown';
  const sameTxCreateTrust = !!(create && trust && create.tx === trust.tx);
  const failedBefore = ent.ops.filter((o) => isFwdCall(o) && o.ok === false && o.at <= firstArrival);
  return {
    g,
    firstArrival,
    firstArrivalSrc: firstArrivalOp?.src,
    created: create ? { at: create.at, funder: create.funder, start: create.start, tx: create.tx } : null,
    createClass,
    trust: trust ? { at: trust.at, tx: trust.tx, src: trust.src } : null,
    trustClass,
    sameTxCreateTrust,
    capped: ent.capped,
    failedBefore: failedBefore.length,
  };
}

function analyze() {
  const out = {
    generated_at: new Date().toISOString(),
    sources: {
      circleDocs: CIRCLE_PAGES,
      horizon: HORIZON,
      stellarRpc: RPCS,
      evmRpc: Object.fromEntries(Object.entries(S.evm?.chains ?? {}).map(([k, c]) => [k, c.rpc])),
      iris: `${IRIS}/v2/messages/{sourceDomain}?transactionHash=`,
      stellarTomls: Object.keys(S.funders?.tomls ?? {}).map((d) => `https://${d}/.well-known/stellar.toml`),
      notUsed: { 'https://api.stellar.expert/explorer/public': 'answers HTTP 402 (x402 payment required); paying is out of scope for a read-only probe' },
    },
  };
  // --- Circle ids
  const c = S.circle;
  out.circle = { fetched_at: c.fetched_at, urls: c.urls, mainnet: c.mainnet, usdcIssuer: c.usdcIssuer, usdcSac: USDC_SAC };
  for (const k of ['TokenMessengerMinter', 'MessageTransmitter', 'CctpForwarder'])
    if (c.mainnet[k]?.id !== EXPECT[k]) throw new Error(`Circle page ${k} = ${c.mainnet[k]?.id}, expected ${EXPECT[k]}`);
  if (c.usdcIssuer !== EXPECT.usdcIssuer) throw new Error('USDC issuer mismatch');
  for (const ch of EVM_CHAINS)
    if (c.tokenMessengerV2?.[ch.domain]?.address?.toLowerCase() !== TOKEN_MESSENGER_V2.toLowerCase()) throw new Error(`Circle page TokenMessengerV2 for domain ${ch.domain} differs`);
  out.circle.tokenMessengerV2ForScannedChains = Object.fromEntries(EVM_CHAINS.map((ch) => [ch.domain, c.tokenMessengerV2[ch.domain]]));

  // --- RPC window (all inbound mints)
  const R = S.rpc;
  const ra = rpcArrivals();
  const fwd = ra.filter((a) => a.forward);
  const direct = ra.filter((a) => !a.forward && a.mintRecipient);
  const tokens = new Set(fwd.map((a) => a.token));
  if (tokens.size !== 1 || !tokens.has(USDC_SAC)) throw new Error('forwarder token is not the USDC SAC: ' + [...tokens]);
  const firstAt = ra[0]?.at;
  const lastAt = ra.at(-1)?.at;
  const rpcTx = S.rpctx?.txs ?? {};
  const feeByTx = new Map(feeArrivals().map((a) => [a.tx, a]));
  const amounts = fwd.map((a) => Number(a.amount7) / 1e7);
  const byRecipient = new Map();
  for (const a of fwd) {
    const r = byRecipient.get(a.recipient) ?? { n: 0, usdc: 0 };
    r.n++;
    r.usdc += Number(a.amount7) / 1e7;
    byRecipient.set(a.recipient, r);
  }
  const top = [...byRecipient].sort((x, y) => y[1].n - x[1].n);
  const totalUsdc = amounts.reduce((s, x) => s + x, 0);
  const srcOf = (a) => feeByTx.get(a.tx)?.src ?? rpcTx[a.tx]?.src;
  const selfSub = fwd.filter((a) => srcOf(a) && srcOf(a) === baseG(a.recipient)).length;
  const subKnown = fwd.filter((a) => srcOf(a)).length;
  const submitters = tally(fwd.filter((a) => srcOf(a)), srcOf);
  // Fast set equality check between RPC (fee_collected > 0) and the fee recipient's history
  const fastRpc = new Set(fwd.filter((a) => a.fee6 !== '0').map((a) => a.tx));
  const feeInWindow = new Set(feeArrivals().filter((a) => a.at >= R.events[0]?.at && a.at <= lastAt).map((a) => a.tx));
  const missingFromFee = [...fastRpc].filter((t) => !feeInWindow.has(t));
  const extraInFee = [...feeInWindow].filter((t) => !fastRpc.has(t));
  out.rpcWindow = {
    endpoint: R.endpoint,
    ledgers: [R.startLedger, R.endLedger],
    retentionLedgers: R.health.ledgerRetentionWindow,
    firstEventAt: firstAt,
    lastEventAt: lastAt,
    inboundMints: ra.filter((a) => a.mintRecipient).length,
    viaForwarder: fwd.length,
    directToContract: direct.length,
    directMintRecipients: tally(direct, (a) => a.mintRecipient),
    usdcDeliveredViaForwarder: Number(totalUsdc.toFixed(2)),
    fast: fwd.filter((a) => a.fee6 !== '0').length,
    standard: fwd.filter((a) => a.fee6 === '0').length,
    bySourceDomain: byDomain(fwd, (a) => a.srcDomain),
    recipientType: tally(fwd, (a) => a.recipient?.[0]),
    uniqueRecipients: byRecipient.size,
    recipientsWithOneArrival: [...byRecipient.values()].filter((r) => r.n === 1).length,
    topRecipients: top.slice(0, 8).map(([g, r]) => ({ g, arrivals: r.n, usdc: Number(r.usdc.toFixed(2)) })),
    topRecipientShare: { arrivals: +(top[0][1].n / fwd.length).toFixed(4), usdc: +(top[0][1].usdc / totalUsdc).toFixed(4) },
    amountQuantilesUsdc: quantiles(amounts),
    amountBuckets: ordered(tally(amounts, amtBucket), AMT_KEYS),
    perDay: tally(fwd, (a) => a.at.slice(0, 10)),
    submitterKnown: subKnown,
    selfSubmitted: selfSub,
    distinctSubmitters: Object.keys(submitters).length,
    topSubmitters: Object.entries(submitters).sort((a, b) => b[1] - a[1]).slice(0, 8),
    fastSetCheck: { rpcFast: fastRpc.size, feeHistoryInWindow: feeInWindow.size, missingFromFeeHistory: missingFromFee.length, extraInFeeHistory: extraInFee.length },
  };

  // --- Lifetime Fast arrivals (fee recipient history)
  const fa = feeArrivals();
  const otherFeeMints = S.feeops.records.filter((o) => o.t === 'invoke_host_function' && o.ok && !isFwdCall(o));
  const faAmt = fa.map((a) => Number(a.amount));
  const faRec = tally(fa, (a) => a.recipient);
  out.lifetimeFast = {
    account: FEE_RECIPIENT,
    complete: S.feeops.complete,
    fetched_at: S.feeops.fetched_at,
    records: S.feeops.records.length,
    forwarderMints: fa.length,
    otherCctpMintsWithFee: otherFeeMints.length,
    firstAt: fa[0]?.at,
    lastAt: fa.at(-1)?.at,
    perMonth: tally(fa, (a) => a.at.slice(0, 7)),
    usdcDelivered: Number(faAmt.reduce((s, x) => s + x, 0).toFixed(2)),
    uniqueRecipients: Object.keys(faRec).length,
    recipientType: tally(Object.keys(faRec), (g) => g?.[0]),
    bySourceDomain: byDomain(fa, (a) => a.msg?.srcDomain),
    fastTransferSupportByCircleTable: Object.fromEntries(Object.entries(S.circle?.domains ?? {}).map(([d, x]) => [`${d} ${x.chain}`, x.fast])),
    selfSubmitted: fa.filter((a) => a.src === baseG(a.recipient)).length,
    distinctSubmitters: new Set(fa.map((a) => a.src)).size,
    amountQuantilesUsdc: quantiles(faAmt),
    amountBuckets: ordered(tally(faAmt, amtBucket), AMT_KEYS),
    topRecipients: Object.entries(faRec).sort((a, b) => b[1] - a[1]).slice(0, 5),
    recipientsWithOneFastArrival: Object.values(faRec).filter((n) => n === 1).length,
  };
  {
    const [topG, topN] = out.lifetimeFast.topRecipients[0] ?? [];
    const topUsdc = fa.filter((a) => a.recipient === topG).reduce((s, a) => s + Number(a.amount), 0);
    out.lifetimeFast.topRecipientShare = { recipient: topG, arrivals: topN, usdc: Number(topUsdc.toFixed(2)), arrivalShare: +(topN / fa.length).toFixed(4), usdcShare: +(topUsdc / out.lifetimeFast.usdcDelivered).toFixed(4) };
    const rest = fa.filter((a) => a.recipient !== topG);
    const months = [...new Set(fa.map((a) => a.at.slice(0, 7)))].sort();
    out.lifetimeFast.excludingTopRecipient = {
      arrivals: rest.length,
      usdc: Number(rest.reduce((s, a) => s + Number(a.amount), 0).toFixed(2)),
      perMonth: Object.fromEntries(
        months.map((m) => {
          const inM = rest.filter((a) => a.at.startsWith(m));
          const subs = Object.entries(tally(inM, (a) => a.src)).sort((a, b) => b[1] - a[1]);
          return [m, { arrivals: inM.length, distinctRecipients: new Set(inM.map((a) => a.recipient)).size, newRecipients: inM.filter((a) => fa.find((x) => x.recipient === a.recipient) === a).length, usdc: Number(inM.reduce((s, a) => s + Number(a.amount), 0).toFixed(2)), topSubmitter: subs[0] ? { submitter: subs[0][0], mints: subs[0][1], identity: identity(subs[0][0]) } : null }];
        }),
      ),
    };
  }
  // checks: fee mints in recipient histories all go to FEE_RECIPIENT; histories contain arrivals
  const feeTargets = {};
  let histWithArrival = 0;
  for (const [g, ent] of Object.entries(S.accounts?.byAccount ?? {})) {
    let has = false;
    for (const o of ent.ops) {
      if (!(isFwdCall(o) && o.ok)) continue;
      if ((o.usdc ?? []).some((c) => c.type === 'transfer' && c.from === FWD && c.to === g)) has = true;
      for (const c of o.usdc ?? []) if (c.type === 'mint' && c.to !== FWD) feeTargets[c.to] = (feeTargets[c.to] ?? 0) + 1;
    }
    if (has) histWithArrival++;
  }
  out.checks = {
    feeMintTargetsSeenInRecipientHistories: feeTargets,
    recipientHistoriesFetched: Object.keys(S.accounts?.byAccount ?? {}).length,
    recipientHistoriesContainingAnArrival: histWithArrival,
  };

  // --- Recipients: account and trustline timing relative to first known arrival
  const arr = allArrivals();
  const first = new Map();
  for (const a of arr) {
    const g = baseG(a.recipient);
    if (g?.[0] === 'G' && !first.has(g)) first.set(g, a);
  }
  const profiles = [...first].map(([g, a]) => ({ ...recipientProfile(g, a.at), firstArrivalSrcKnown: a.src }));
  for (const p of profiles) p.firstArrivalSrc ??= p.firstArrivalSrcKnown;
  const resolved = profiles.filter((p) => !p.missing && p.status !== 404);
  const createTally = ordered(tally(resolved, (p) => p.createClass), BUCKETS);
  const trustTally = ordered(tally(resolved, (p) => p.trustClass), BUCKETS);
  const fresh = (p, s) => p.created && sec(p.created.at, p.firstArrival) <= s;
  const freshDay = resolved.filter((p) => fresh(p, 86400));
  const freshHour = resolved.filter((p) => fresh(p, 3600));
  const funderIsSubmitter = (p) => p.created && p.firstArrivalSrc && p.created.funder === p.firstArrivalSrc;
  const funders = S.funders?.byAccount ?? {};
  const funderTally = (list) =>
    Object.entries(tally(list, (p) => p.created.funder))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([f, n]) => ({
        funder: f,
        recipients: n,
        identity: identity(f),
        exists: funders[f]?.exists ?? null,
        reserveEntriesSponsoredNow: funders[f]?.sponsoring ?? null,
        alsoSubmittedTheirFirstMint: list.filter((p) => p.created.funder === f && funderIsSubmitter(p)).length,
        firstMintSubmitters: Object.entries(tally(list.filter((p) => p.created.funder === f), (p) => p.firstArrivalSrc ?? 'unknown'))
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([sub, k]) => ({ submitter: sub, recipients: k, identity: identity(sub) })),
      }));
  const createdInHistory = resolved.filter((p) => p.created);
  out.recipients = {
    gRecipientsWithKnownArrival: first.size,
    profiled: resolved.length,
    horizon404: profiles.filter((p) => p.status === 404).length,
    pageCapHit: resolved.filter((p) => p.capped).length,
    accountCreatedBeforeFirstArrival: createTally,
    usdcTrustlineBeforeFirstArrival: trustTally,
    createdWithinHistory: createdInHistory.length,
    createdWithin1hOfFirstArrival: freshHour.length,
    createdWithin24hOfFirstArrival: freshDay.length,
    createAndTrustlineSameTx: createdInHistory.filter((p) => p.sameTxCreateTrust).length,
    createAndTrustlineSameTxAmongFresh24h: freshDay.filter((p) => p.sameTxCreateTrust).length,
    freshFirstArrivalSelfSubmitted: freshDay.filter((p) => p.firstArrivalSrc === p.g).length,
    freshFunderAlsoSubmittedFirstMint: freshDay.filter(funderIsSubmitter).length,
    freshDistinctFunders: new Set(freshDay.map((p) => p.created.funder)).size,
    freshTopFunders: funderTally(freshDay),
    freshStartingBalanceXlm: quantiles(freshDay.map((p) => Number(p.created.start))),
    // below the 1 XLM minimum balance of a bare account: only possible with sponsored reserves
    freshStartingBalanceBelow1Xlm: freshDay.filter((p) => Number(p.created.start) < 1).length,
    createdBelow1XlmAll: createdInHistory.filter((p) => Number(p.created.start) < 1).length,
    funderSubmittedFirstMintAll: createdInHistory.filter(funderIsSubmitter).length,
    funderSubmittedFirstMintCreateToMintSeconds: quantiles(createdInHistory.filter(funderIsSubmitter).map((p) => sec(p.created.at, p.firstArrival))),
    createDelaySecondsFresh24h: quantiles(freshDay.map((p) => sec(p.created.at, p.firstArrival))),
    trustDelaySecondsFresh24h: quantiles(freshDay.filter((p) => p.trust).map((p) => sec(p.trust.at, p.firstArrival))),
    allCreatedTopFunders: funderTally(createdInHistory),
    recipientsWithFailedForwardBeforeFirstArrival: resolved.filter((p) => p.failedBefore > 0).length,
  };
  out._profiles = profiles;

  const subs = new Map();
  for (const a of arr) {
    if (!a.src) continue;
    const x = subs.get(a.src) ?? { submitter: a.src, mints: 0, forOthers: 0, recipients: new Set() };
    x.mints++;
    if (baseG(a.recipient) !== a.src) x.forOthers++;
    x.recipients.add(baseG(a.recipient));
    subs.set(a.src, x);
  }
  // --- Failed forwarder / CCTP calls
  const fails = failedCalls();
  const okByNonce = new Map();
  for (const a of arr) if (a.nonce) okByNonce.set(a.nonce, okByNonce.has(a.nonce) ? okByNonce.get(a.nonce) : a);
  for (const g of Object.values(S.accounts.byAccount)) for (const o of g.ops) if (isCctpCall(o) && o.ok && o.msg?.nonce && !okByNonce.has(o.msg.nonce)) okByNonce.set(o.msg.nonce, { tx: o.tx, at: o.at, src: o.src });
  for (const r of Object.values(S.relayers?.byAccount ?? {})) for (const o of r.ops) if (isCctpCall(o) && o.ok && o.msg?.nonce && !okByNonce.has(o.msg.nonce)) okByNonce.set(o.msg.nonce, { tx: o.tx, at: o.at, src: o.src });
  const failRows = fails.map((f) => {
    const tx = S.failed?.txs?.[f.tx] ?? {};
    const target = baseG(f.msg?.recipient);
    const prof = target && target[0] === 'G' ? recipientProfile(target, f.at) : null;
    const ent = target ? S.accounts.byAccount[target] : null;
    const createdAt = ent?.ops?.filter((o) => o.t === 'create_account' && o.account === target).map((o) => o.at) ?? [];
    const trustAt = ent?.ops?.filter((o) => o.t === 'change_trust' && o.ok && o.asset === USDC_KEY && o.trustor === target && Number(o.limit) > 0).map((o) => o.at) ?? [];
    const existedAt = (t) => (createdAt.length ? createdAt.some((c) => c < t) : ent?.firstOp?.at && ent.firstOp.at < t ? true : ent?.status === 404 ? false : null);
    const trustedAt = (t) => (trustAt.length ? trustAt.some((c) => c < t) : null);
    const ok = f.msg?.nonce ? okByNonce.get(f.msg.nonce) : null;
    let cls;
    if (ok && ok.at < f.at) cls = 'message already minted earlier (duplicate submit)';
    else if (target && existedAt(f.at) === false) cls = 'recipient account did not exist';
    else if (target && existedAt(f.at) && trustedAt(f.at) === false) cls = 'recipient had no USDC trustline';
    else if (target && createdAt.length === 0 && ent?.status === 404) cls = 'recipient account did not exist';
    else cls = 'other / undetermined';
    return {
      tx: f.tx,
      at: f.at,
      src: f.src,
      fn: f.fn,
      contract: f.contract,
      recipient: f.msg?.recipient ?? null,
      amount6: f.msg?.amount6 ?? null,
      srcDomain: f.msg?.srcDomain ?? null,
      txCode: tx.txCode,
      opCode: tx.opCode,
      rpcDiag: tx.rpcDiag,
      recipientNow: target ? S.failed?.targets?.[target]?.now ?? null : null,
      recipientCreatedAt: createdAt,
      recipientTrustlineAt: trustAt,
      laterMintedBy: ok && ok.at > f.at ? { tx: ok.tx, at: ok.at, src: ok.src, delaySec: sec(f.at, ok.at) } : null,
      class: cls,
      _prof: prof ? { createClass: prof.createClass } : null,
      foundIn: f.foundIn,
    };
  });
  const relayers = S.relayers?.byAccount ?? {};
  out.failures = {
    searched: {
      recipientHistories: Object.keys(S.accounts.byAccount).length,
      relayerHistories: Object.keys(relayers).length,
      relayerOpsScanned: Object.values(relayers).reduce((s, r) => s + r.scanned, 0),
      relayersCapped: Object.entries(relayers).filter(([, r]) => r.capped).map(([s, r]) => ({ relayer: s, scannedUpTo: r.last, opsScanned: r.scanned })),
      relayerScanFrom: S.relayers?.fromTime,
      submittersMintingForOthersNotScanned: [...subs.values()].filter((x) => x.forOthers > 0 && !relayers[x.submitter]).length,
    },
    failedCctpCalls: failRows.length,
    byClass: tally(failRows, (r) => r.class),
    byFunction: tally(failRows, (r) => `${r.fn}`),
    rows: failRows,
  };
  // relayers that created accounts which later received a CCTP mint they submitted
  const relCreates = [];
  for (const [s, r] of Object.entries(relayers)) for (const o of r.ops) if (o.t === 'create_account') relCreates.push({ relayer: s, account: o.account, at: o.at });
  const recSet = new Set(first.keys());
  out.relayerCreatedRecipients = {
    createAccountOpsByRelayers: relCreates.length + Object.values(relayers).reduce((s, r) => s + (r.createOkNotRecipient ?? 0), 0),
    failedCreateAccountOpsByRelayers: Object.values(relayers).reduce((s, r) => s + (r.createFailed ?? 0), 0),
    ofWhichLaterCctpRecipients: relCreates.filter((c) => recSet.has(c.account)).length,
    byRelayer: tally(relCreates.filter((c) => recSet.has(c.account)), (c) => c.relayer),
  };
  out.submitters = {
    distinct: subs.size,
    mintingForOthers: [...subs.values()].filter((x) => x.forOthers > 0).length,
    arrivalsWithKnownSubmitter: arr.filter((a) => a.src).length,
    selfSubmitted: arr.filter((a) => a.src && baseG(a.recipient) === a.src).length,
    top: [...subs.values()]
      .sort((a, b) => b.mints - a.mints)
      .slice(0, 15)
      .map((x, i) => ({
        submitter: x.submitter,
        mints: x.mints,
        forOthers: x.forOthers,
        distinctRecipients: x.recipients.size,
        identity: identity(x.submitter),
        existsNow: S.funders?.byAccount?.[x.submitter]?.exists ?? null,
        ...(i < 5 ? { perMonth: tally(arr.filter((a) => a.src === x.submitter), (a) => a.at.slice(0, 7)), lastMint: arr.filter((a) => a.src === x.submitter).at(-1)?.at } : {}),
      })),
  };
  out.allKnownArrivals = { count: arr.length, fast: arr.filter((a) => a.fast).length, notFast: arr.filter((a) => !a.fast).length, first: arr[0]?.at, last: arr.at(-1)?.at, via: tally(arr, (a) => a.via) };
  {
    const topG = out.lifetimeFast.topRecipientShare?.recipient;
    const seen = new Set();
    const pm = {};
    for (const a of arr) {
      const m = a.at.slice(0, 7);
      const x = (pm[m] ??= { arrivals: 0, fast: 0, notFast: 0, excludingTopRecipient: 0, distinctRecipients: new Set(), firstTimeRecipients: 0, usdc: 0 });
      x.arrivals++;
      a.fast ? x.fast++ : x.notFast++;
      if (a.recipient !== topG) x.excludingTopRecipient++;
      x.distinctRecipients.add(a.recipient);
      if (!seen.has(a.recipient)) (seen.add(a.recipient), x.firstTimeRecipients++);
      x.usdc += Number(a.amount ?? 0);
      if (!x.largest || Number(a.amount) > Number(x.largest.amount)) x.largest = { amount: a.amount, tx: a.tx, at: a.at, recipient: a.recipient, fast: a.fast, via: a.via };
    }
    for (const [m, x] of Object.entries(pm)) {
      x.distinctRecipients = x.distinctRecipients.size;
      x.usdc = Number(x.usdc.toFixed(2));
      x.topSubmitters = Object.entries(tally(arr.filter((a) => a.at.startsWith(m)), (a) => a.src ?? 'unknown'))
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([sub, n]) => ({ submitter: sub, mints: n, identity: identity(sub) }));
    }
    out.allKnownArrivals.perMonth = pm;
    out.allKnownArrivals.distinctRecipients = seen.size;
    out.allKnownArrivals.topRecipientArrivals = arr.filter((a) => a.recipient === topG).length;
  }
  if (S.evm) out.evm = analyzeEvm();
  return out;
}

function analyzeEvm() {
  const { burns, matched, unmatched } = matchBurns();
  const finOf = new Map(S.rpc.events.filter((e) => e.topics[0].symbol === 'message_received').map((e) => [e.tx, e.topics[3].u32]));
  const lat = (m) => Date.parse(m.mint.at) / 1000 - m.ts;
  const fastM = matched.filter((m) => finOf.get(m.mint.tx) === 1000);
  const stdM = matched.filter((m) => finOf.get(m.mint.tx) !== 1000);
  // created-after-burn: the recipient's account was created between the burn and the mint
  const createdAt = (g) => {
    const ent = S.accounts?.byAccount?.[g];
    return (ent?.ops ?? []).filter((o) => o.t === 'create_account' && o.account === g).map((o) => ({ at: o.at, funder: o.funder }));
  };
  const trustAt = (g) => {
    const ent = S.accounts?.byAccount?.[g];
    return (ent?.ops ?? []).filter((o) => o.t === 'change_trust' && o.ok && o.asset === USDC_KEY && o.trustor === g && Number(o.limit) > 0).map((o) => o.at);
  };
  // every matched burn: did the recipient's account / USDC trustline exist when the USDC was burned?
  const readiness = matched.map((m) => {
    const g = baseG(m.recipient);
    const burnIso = new Date(m.ts * 1000).toISOString();
    const known = !!S.accounts?.byAccount?.[g];
    const c = createdAt(g).filter((x) => x.at > burnIso && x.at <= m.mint.at);
    const t = trustAt(g).filter((x) => x > burnIso && x <= m.mint.at);
    return { m, g, known, createdAfterBurn: c[0] ?? null, trustAfterBurn: t[0] ?? null };
  });
  const notReady = readiness.filter((r) => r.createdAfterBurn || r.trustAfterBurn);
  const notReadyRows = notReady.map((r) => ({
    domain: r.m.domain,
    burnTx: r.m.tx,
    burnAt: new Date(r.m.ts * 1000).toISOString(),
    mintTx: r.m.mint.tx,
    mintAt: r.m.mint.at,
    delaySec: lat(r.m),
    recipient: r.m.recipient,
    amountUsdc: Number(r.m.amount6) / 1e6,
    accountCreatedAfterBurn: r.createdAfterBurn,
    trustlineAddedAfterBurn: r.trustAfterBurn,
    mintSubmitter: allArrivalsByTx().get(r.m.mint.tx)?.src ?? null,
  }));
  const slow = matched.filter((m) => lat(m) > 3600);
  const slowRows = slow.map((m) => {
    const g = baseG(m.recipient);
    const burnIso = new Date(m.ts * 1000).toISOString();
    const c = createdAt(g).filter((x) => x.at > burnIso && x.at <= m.mint.at);
    const t = trustAt(g).filter((x) => x > burnIso && x <= m.mint.at);
    return {
      domain: m.domain,
      burnTx: m.tx,
      burnAt: burnIso,
      mintTx: m.mint.tx,
      mintAt: m.mint.at,
      delaySec: lat(m),
      recipient: m.recipient,
      amountUsdc: Number(m.amount6) / 1e6,
      accountCreatedBetween: c[0] ?? null,
      trustlineAddedBetween: t[0] ?? null,
    };
  });
  const iris = S.evm.iris ?? {};
  const targets = S.evm.targets ?? {};
  const lateMinted = new Set((S.evm.lateCheck?.mintedLate ?? []).map((x) => x.nonce));
  const windowNonces = new Set(stellarReceptions().map((r) => r.nonce));
  const unRows = unmatched.map((b) => {
    const g = baseG(b.recipient);
    const ir = iris[b.tx];
    const msgs = Array.isArray(ir) ? ir : [];
    const tg = g ? targets[g] : null;
    const burnIso = new Date(b.ts * 1000).toISOString();
    const route = b.mintRecipient === FWD_HEX && b.destCaller === FWD_HEX ? 'forwarder' : b.mintRecipient === FWD_HEX ? 'forwarder mintRecipient, other destinationCaller' : 'not the forwarder';
    let cls;
    const nonce = msgs[0]?.nonce?.replace(/^0x/, '');
    if (nonce && windowNonces.has(nonce)) cls = 'minted in window (matching key differed)';
    else if (nonce && lateMinted.has(nonce)) cls = 'minted after the main fetch';
    else if (route !== 'forwarder') cls = `route: ${route}`;
    else if (!g || !StrKey.isValidEd25519PublicKey(g)) cls = 'hook recipient is not a valid G address';
    else if (tg?.now?.exists === false) cls = 'recipient account does not exist';
    else if (tg?.now?.exists && !tg.now.usdcTrustline) cls = 'recipient exists, no USDC trustline';
    else cls = 'recipient ready now, still not minted';
    const created = (tg?.ops ?? []).filter((o) => o.t === 'create_account' && o.account === g).map((o) => o.at);
    return {
      domain: b.domain,
      burnTx: b.tx,
      burnAt: burnIso,
      recipient: b.recipient,
      amountUsdc: Number(b.amount6) / 1e6,
      minFin: b.minFin,
      route,
      iris: Array.isArray(ir) ? msgs.map((m) => ({ status: m.status, hasAttestation: m.hasAttestation, nonce: m.nonce, delayReason: m.delayReason, expirationBlock: m.expirationBlock })) : ir ?? null,
      recipientNow: tg?.now ?? null,
      recipientCreatedAt: created,
      class: cls,
    };
  });
  const per = {};
  for (const [dom, st] of Object.entries(S.evm.chains)) {
    per[`${dom} ${st.name}`] = {
      rpc: st.rpc,
      blocks: [st.fromBlock, st.toBlock],
      complete: !!st.complete,
      error: st.error ?? null,
      depositForBurnLogsScanned: st.logsScanned,
      burnsToStellar: (st.burns ?? []).length,
      matched: matched.filter((m) => m.domain === Number(dom)).length,
      unmatched: unmatched.filter((m) => m.domain === Number(dom)).length,
    };
  }
  const windowRecv = stellarReceptions().filter((r) => r.at >= S.evm.window.from);
  return {
    window: S.evm.window,
    chains: per,
    burnsToStellar: burns.length,
    matched: matched.length,
    unmatched: unmatched.length,
    unmatchedUsdc: Number(unRows.reduce((s, r) => s + r.amountUsdc, 0).toFixed(6)),
    stellarReceptionsFromScannedDomainsInWindow: windowRecv.filter((r) => Object.keys(S.evm.chains).map(Number).includes(r.domain)).length,
    latencySeconds: { all: quantiles(matched.map(lat)), fast: quantiles(fastM.map(lat)), standard: quantiles(stdM.map(lat)), fastCount: fastM.length, standardCount: stdM.length },
    latencyBuckets: ordered(tally(matched, (m) => bucket(lat(m))), BUCKETS),
    latencyByChain: Object.fromEntries(
      Object.entries(S.evm.chains).map(([k, c]) => {
        const q = (list) => {
          const mine = list.filter((m) => m.domain === Number(k));
          const v = quantiles(mine.map(lat));
          return v ? { n: mine.length, p50: v.p50, p90: v.p90, max: v.p100 } : null;
        };
        return [`${k} ${c.name}`, { fast: q(fastM), standard: q(stdM) }];
      }),
    ),
    recipientReadinessAtBurn: {
      matchedBurns: matched.length,
      recipientHistoryAvailable: readiness.filter((r) => r.known).length,
      accountCreatedBetweenBurnAndMint: notReady.filter((r) => r.createdAfterBurn).length,
      trustlineAddedBetweenBurnAndMint: notReady.filter((r) => r.trustAfterBurn).length,
      notReadyAtBurn: notReady.length,
      notReadyUsdc: Number(notReadyRows.reduce((s, r) => s + r.amountUsdc, 0).toFixed(6)),
      notReadyDelaySeconds: quantiles(notReadyRows.map((r) => r.delaySec)),
      readyDelaySeconds: quantiles(readiness.filter((r) => !r.createdAfterBurn && !r.trustAfterBurn).map((r) => lat(r.m))),
      notReadyAccountFunders: tally(notReadyRows.filter((r) => r.accountCreatedAfterBurn), (r) => r.accountCreatedAfterBurn.funder),
      notReadyFunderIsMintSubmitter: notReadyRows.filter((r) => r.accountCreatedAfterBurn && r.accountCreatedAfterBurn.funder === r.mintSubmitter).length,
    },
    notReadyRows,
    slowOver1h: slowRows.length,
    slowWithAccountCreatedBetweenBurnAndMint: slowRows.filter((r) => r.accountCreatedBetween).length,
    slowWithTrustlineAddedBetweenBurnAndMint: slowRows.filter((r) => r.trustlineAddedBetween).length,
    slowRows,
    unmatchedByClass: tally(unRows, (r) => r.class),
    unmatchedRows: unRows,
    lateCheck: S.evm.lateCheck ? { fromLedger: S.evm.lateCheck.fromLedger, toLedger: S.evm.lateCheck.toLedger, at: S.evm.lateCheck.at, mintedLate: S.evm.lateCheck.mintedLate.length } : null,
  };
}

// ---------------------------------------------------------------------------------------------
if (ARGS.includes('--selftest')) {
  // pack(unpack(file)) must reproduce the file byte for byte, and unpack must be stable.
  const file = fs.readFileSync(RAW_FILE, 'utf8');
  const again = JSON.stringify(pack(unpack(JSON.parse(file))));
  const a = JSON.stringify(unpack(JSON.parse(file)));
  const b = JSON.stringify(unpack(JSON.parse(again)));
  if (again !== file) fs.writeFileSync(process.env.SELFTEST_DUMP ?? "/dev/null", again);
  console.log(JSON.stringify({ repack_identical: again === file, unpack_stable: a === b, bytes: file.length }));
  process.exit(again === file && a === b ? 0 : 1);
}
await stageCircle();
await stageRpc();
await stageFeeOps();
await stageRpcTx();
await stageAccounts();
await stageRelayers();
await stageFailed();
await stageFunders();
await stageEvm();
save(true);
if (ONLY) process.exit(0);
// analyze what the cache holds, so an online run and an --offline run give identical numbers
if (!OFFLINE) {
  raw = unpack(JSON.parse(fs.readFileSync(RAW_FILE, 'utf8')));
  S = raw.stages;
}
const summary = analyze();
const { _profiles, ...printable } = summary;
fs.mkdirSync(OUT_DIR, { recursive: true });
// per-recipient profiles are left out of the file (12k rows); --profiles writes them to stdout as JSON lines
fs.writeFileSync(SUMMARY_FILE, JSON.stringify(printable, null, 1) + '\n');
if (ARGS.includes('--profiles')) {
  for (const p of _profiles) console.log(JSON.stringify(p));
  process.exit(0);
}
const rel = path.relative(ROOT, SUMMARY_FILE);
const brief = { ...printable, failures: { ...printable.failures, rows: `${printable.failures.rows.length} rows in ${rel}` } };
if (brief.evm)
  brief.evm = { ...brief.evm, slowRows: `${brief.evm.slowRows.length} rows in ${rel}`, unmatchedRows: `${brief.evm.unmatchedRows.length} rows in ${rel}`, notReadyRows: `${brief.evm.notReadyRows.length} rows in ${rel}` };
console.log(JSON.stringify(brief, null, 1));
