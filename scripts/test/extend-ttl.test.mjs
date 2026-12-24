// scripts/extend-ttl.mjs: which entries it extends, from the archived landings, and what it does with
// them on a fake RPC (no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Account, Address, Keypair, SorobanDataBuilder, StrKey, scValToNative, xdr } from '@stellar/stellar-sdk';
import {
  BATCH,
  CIRCLE_TESTNET_DOMAINS,
  CIRCLE_TESTNET_TMM,
  DEFAULT_CODE_MIN_DAYS,
  DEFAULT_MAX_XLM,
  DEFAULT_MIN_DAYS,
  LEDGER_SECONDS,
  MAIN_SOURCE_DOMAINS,
  PAIRS,
  ROOT,
  SIGN_FIRST,
  circleDomainEntries,
  daysToLedgers,
  describe,
  domainKeys,
  footprintKeys,
  landingEntries,
  liveEntry,
  main,
  minLedgersFor,
  signFirstEntries,
} from '../extend-ttl.mjs';

const D = JSON.parse(readFileSync(join(ROOT, 'deployments/testnet.json'), 'utf8'));
/** The deployments without and with a contract for deposits signed in advance, whatever testnet.json pins now (made-up ids). */
const OFF = { ...D, sign_first: { wasm_sha256: null, circle: { contract: null }, rehearsal: { contract: null } } };
const ON = { ...D, sign_first: { wasm_sha256: 'cd'.repeat(32), circle: { contract: StrKey.encodeContract(Buffer.alloc(32, 0xc1)) }, rehearsal: { contract: StrKey.encodeContract(Buffer.alloc(32, 0xc2)) } } };
/** Circle's testnet MessageTransmitter (docs/evidence/circle-testnet-2/evidence.json): its UsedNonce entries are per message. */
const CIRCLE_MESSAGE_TRANSMITTER = JSON.parse(readFileSync(join(ROOT, 'docs/evidence/circle-testnet-2/evidence.json'), 'utf8')).circle_message_transmitter;
const b64 = (k) => k.toXDR('base64');
const contractOf = (k) => (k.type === 'contractData' ? Address.fromScAddress(k.contractData.contract).toString() : null);
const isInstance = (k) => k.type === 'contractData' && k.contractData.key.type === 'scvLedgerKeyContractInstance';
const symbolOf = (k) => {
  const v = k.contractData.key.type === 'scvVec' ? scValToNative(k.contractData.key)[0] : null;
  return typeof v === 'string' ? v : null;
};
const codeHex = (k) => Buffer.from(k.contractCode.hash.toBytes ? k.contractCode.hash.toBytes() : k.contractCode.hash).toString('hex');

test('the fixtures: two archived real landings per path, each with a Soroban footprint', () => {
  assert.deepEqual(PAIRS.map(([label, files]) => [label, files.length]), [['Circle-routed', 2], ['rehearsal', 2]]);
  for (const [, files] of PAIRS) for (const f of files) assert.ok(existsSync(join(ROOT, f)), f);
  assert.equal(LEDGER_SECONDS, 5);
});

test('footprintKeys: only contract code and persistent contract data (no accounts, trustlines or temporary entries)', () => {
  for (const [, files] of PAIRS) {
    for (const f of files) {
      const ev = JSON.parse(readFileSync(join(ROOT, f), 'utf8'));
      const fp = xdr.TransactionEnvelope.fromXdr(ev.rpc.envelopeXdr, 'base64').v1.tx.ext.sorobanData.resources.footprint;
      const all = [...fp.readOnly, ...fp.readWrite];
      const kept = footprintKeys(f);
      assert.ok(kept.length > 0 && kept.length < all.length, f); // the relayer's account, trustlines, the recipient's nonce are dropped
      for (const k of kept) assert.ok(k.type === 'contractCode' || (k.type === 'contractData' && k.contractData.durability.name === 'persistent'), describe(k));
      const dropped = all.filter((k) => !kept.some((x) => b64(x) === b64(k)));
      for (const k of dropped) assert.ok(k.type === 'account' || k.type === 'trustline' || (k.type === 'contractData' && k.contractData.durability.name === 'temporary'), `${k.type} dropped`);
      assert.ok(dropped.some((k) => k.type === 'contractData' && k.contractData.durability.name === 'temporary')); // the recipient's signature nonce
    }
  }
});

test("landingEntries: the footprints' intersection per path drops the per-message keys (Circle's UsedNonce, the mock forwarder's Used) and keeps the rest", () => {
  const sel = landingEntries();
  const keys = new Set(sel.map((e) => b64(e.key)));
  assert.equal(keys.size, sel.length); // each key once
  for (const [label, files] of PAIRS) {
    const [k1, k2] = files.map((f) => footprintKeys(f));
    for (const ks of [k1, k2]) {
      const out = ks.filter((k) => !keys.has(b64(k)));
      // exactly one per landing: the nonce that makes the message single-use, different in every landing
      assert.equal(out.length, 1, label);
      assert.equal(symbolOf(out[0]), label === 'Circle-routed' ? 'UsedNonce' : 'Used');
      assert.equal(contractOf(out[0]), label === 'Circle-routed' ? CIRCLE_MESSAGE_TRANSMITTER : D.mock_rehearsal.mock_forwarder);
    }
    // everything else of either landing is selected, labelled with the path
    for (const k of k1) if (keys.has(b64(k))) assert.ok(sel.find((e) => b64(e.key) === b64(k)).paths.has(label));
  }
  // the same selection whichever landing comes first
  const swapped = landingEntries(PAIRS.map(([l, [a, b]]) => [l, [b, a]]));
  assert.deepEqual(new Set(swapped.map((e) => b64(e.key))), keys);
});

test('landingEntries: what both paths read, by kind (the 2026-12-19 extension covered these 25)', () => {
  const sel = landingEntries();
  const code = sel.filter((e) => e.key.type === 'contractCode');
  const instances = sel.filter((e) => isInstance(e.key));
  const data = sel.filter((e) => e.key.type === 'contractData' && !isInstance(e.key));
  assert.deepEqual([sel.length, code.length, instances.length, data.length], [25, 6, 11, 8]);
  // our landing contract's Wasm and the XLM SAC are read by both paths
  const ours = code.find((e) => codeHex(e.key) === D.wasm_sha256);
  assert.ok(ours, 'the pinned Wasm is selected');
  assert.deepEqual([...ours.paths].sort(), ['Circle-routed', 'rehearsal']);
  assert.deepEqual([...instances.find((e) => contractOf(e.key) === D.landing.xlm_sac).paths].sort(), ['Circle-routed', 'rehearsal']);
  // every pinned contract instance a landing calls is selected
  for (const id of [D.landing.contract, D.mock_rehearsal.contract, D.mock_rehearsal.mock_forwarder, D.mock_rehearsal.test_token_sac, D.landing.usdc_sac, D.landing.forwarder]) {
    assert.ok(instances.some((e) => contractOf(e.key) === id), id);
  }
  // Circle's TokenMessengerMinter config entries are data, not instances, and are selected
  assert.deepEqual(data.map((e) => symbolOf(e.key)).filter((s) => s && s !== 'Balance').sort(), ['RemoteTokenMessenger', 'RemoteTokenToLocal', 'SwapMinterConfig', 'TokenDecimalConfig']);
  assert.equal(data.filter((e) => symbolOf(e.key) === 'Balance').length, 4); // contract-held balances (not the recipient's: a G account holds a trustline)
  // labels as the CLI prints them
  assert.match(describe(ours.key), /^Wasm [0-9a-f]{8}…$/);
  assert.match(describe(instances[0].key), /^C[A-Z2-7]{5}…[A-Z2-7]{4} instance$/);
  assert.match(describe(data[0].key), /^C[A-Z2-7]{5}…[A-Z2-7]{4} data Vec/);
});

test('signFirstEntries: the Wasm and both instances of the sign-first contract, whichever is pinned; none of them is an entry of a landing', () => {
  const on = signFirstEntries(ON);
  assert.deepEqual(on.map((e) => [e.key.type, contractOf(e.key)]), [['contractCode', null], ['contractData', ON.sign_first.circle.contract], ['contractData', ON.sign_first.rehearsal.contract]]);
  assert.equal(codeHex(on[0].key), ON.sign_first.wasm_sha256);
  assert.ok(on.slice(1).every((e) => isInstance(e.key) && e.key.contractData.durability.name === 'persistent'));
  assert.ok(on.every((e) => [...e.paths].join() === SIGN_FIRST));
  const landing = new Set(landingEntries().map((e) => b64(e.key)));
  assert.ok(on.every((e) => !landing.has(b64(e.key))));
  // built as the network has them: the keys of the landing contract's Wasm and instance come out as in the archived footprints
  const same = signFirstEntries({ sign_first: { wasm_sha256: D.wasm_sha256, circle: { contract: D.landing.contract }, rehearsal: { contract: D.mock_rehearsal.contract } } });
  assert.ok(same.every((e) => landing.has(b64(e.key))));
  for (const none of [OFF, {}, null]) assert.deepEqual(signFirstEntries(none), []);
  assert.deepEqual(signFirstEntries({ sign_first: { ...ON.sign_first, circle: { contract: null } } }).map((e) => contractOf(e.key)), [null, ON.sign_first.rehearsal.contract]);
  // by default, what deployments/testnet.json pins: nothing yet, or all three
  assert.equal(signFirstEntries().length, D.sign_first?.wasm_sha256 ? 3 : 0);
});

test('minLedgersFor: code and data have their own threshold (Wasm rent is far dearer)', () => {
  assert.deepEqual([DEFAULT_MIN_DAYS, DEFAULT_CODE_MIN_DAYS], [150, 60]);
  assert.equal(daysToLedgers(1), 17_280);
  const [code] = landingEntries().filter((e) => e.key.type === 'contractCode');
  const [data] = landingEntries().filter((e) => e.key.type === 'contractData');
  assert.equal(minLedgersFor(code.key), 60 * 17_280);
  assert.equal(minLedgersFor(data.key), 150 * 17_280);
  // the CLI passes its options as strings
  assert.equal(minLedgersFor(code.key, { minDays: '170', codeMinDays: '100' }), 100 * 17_280);
  assert.equal(minLedgersFor(data.key, { minDays: '170', codeMinDays: '100' }), 170 * 17_280);
  // a code entry with 92 days left is not extended by default, a data entry with 149.9 days is
  assert.ok(92 * 17_280 >= minLedgersFor(code.key));
  assert.ok(Math.round(149.9 * 17_280) < minLedgersFor(data.key));
});

const MAX_TTL = 3_110_400;
const LATEST = 6_340_000;

/**
 * A fake testnet RPC for extend-ttl: entries by key (base64) -> liveUntilLedgerSeq (below LATEST:
 * archived); simulations priced per key (1,000 stroops a key to extend, 200 to restore), and a sent
 * transaction applies when polled (an extend lifts live entries to LATEST + extendTo, a restore makes
 * archived ones live for 120,960 ledgers). Records every simulated and sent transaction.
 */
function fakeServer(ttls) {
  const st = { ttls: new Map(ttls), sims: [], sent: [], applied: new Map() };
  const sorobanData = (tx) => tx.toEnvelope().v1.tx.ext.sorobanData;
  const footprint = (tx) => sorobanData(tx).resources.footprint;
  const opOf = (tx) => tx.operations[0];
  return {
    st,
    async getLedgerEntries(...keys) {
      const settings = keys.find((k) => k.type === 'configSetting');
      if (settings) {
        const val = { toXdrObject: () => ({ configSetting: { stateArchivalSettings: { maxEntryTtl: MAX_TTL } } }) };
        return { latestLedger: LATEST, entries: [{ key: settings, val }] };
      }
      const entries = [];
      for (const key of keys) {
        const b64 = key.toXDR('base64');
        if (st.ttls.has(b64)) entries.push({ key, liveUntilLedgerSeq: st.ttls.get(b64), lastModifiedLedgerSeq: 1 });
      }
      return { latestLedger: LATEST, entries };
    },
    async getAccount(g) {
      return new Account(g, '100');
    },
    async simulateTransaction(tx) {
      const op = opOf(tx);
      const fp = footprint(tx);
      const keys = [...fp.readOnly, ...fp.readWrite];
      st.sims.push({ type: op.type, extendTo: op.extendTo, keys: keys.map((k) => k.toXDR('base64')) });
      const archived = keys.filter((k) => !(st.ttls.get(k.toXDR('base64')) >= LATEST));
      const per = op.type === 'restoreFootprint' ? 200 : 1_000;
      const fee = per * keys.length; // as the RPC does, the transaction data carries the resource fee
      const sim = { _parsed: true, latestLedger: LATEST, events: [], minResourceFee: String(fee), transactionData: new SorobanDataBuilder(sorobanData(tx).toXDR('base64')).setResourceFee(fee) };
      if (op.type === 'extendFootprintTtl' && archived.length) sim.restorePreamble = { minResourceFee: String(200 * archived.length), transactionData: sim.transactionData };
      return sim;
    },
    async sendTransaction(tx) {
      const hash = Buffer.from(tx.hash()).toString('hex');
      st.sent.push({ hash, type: opOf(tx).type, fee: tx.fee, signed: tx.signatures.length, keys: (() => { const fp = footprint(tx); return [...fp.readOnly, ...fp.readWrite].map((k) => k.toXDR('base64')); })() });
      st.applied.set(hash, tx);
      return { status: 'PENDING', hash };
    },
    async getTransaction(hash) {
      const tx = st.applied.get(hash);
      if (!tx) return { status: 'NOT_FOUND' };
      st.applied.delete(hash);
      const op = opOf(tx);
      const fp = footprint(tx);
      if (op.type === 'extendFootprintTtl') for (const k of fp.readOnly) { const b = k.toXDR('base64'); if (st.ttls.get(b) >= LATEST) st.ttls.set(b, LATEST + op.extendTo); }
      if (op.type === 'restoreFootprint') for (const k of fp.readWrite) { const b = k.toXDR('base64'); if (st.ttls.has(b) && st.ttls.get(b) < LATEST) st.ttls.set(b, LATEST + 120_959); }
      return { status: 'SUCCESS' };
    },
  };
}

/** Run the CLI's main on a fake server, capturing what it prints. */
async function runCli(t, argv, server, secret, deployments = OFF) {
  const lines = [];
  t.mock.method(console, 'log', (m) => lines.push(String(m)));
  const failures = await main(argv, { server, sleep: async () => {}, readSecret: () => secret, deployments });
  t.mock.restoreAll();
  return { failures, lines };
}

test('main (landing entries): at the threshold is OK, under it EXTEND (priced, nothing sent in a dry run), archived or absent a failure; --send extends to the furthest a TTL can go', async (t) => {
  const sel = landingEntries();
  const b = (e) => e.key.toXDR('base64');
  const ttls = new Map(sel.map((e) => [b(e), LATEST + minLedgersFor(e.key)])); // exactly at the threshold: OK
  const short = sel.find((e) => e.key.type === 'contractData');
  ttls.set(b(short), LATEST + minLedgersFor(short.key) - 1); // one ledger under it
  const [archived, absent] = sel.filter((e) => e !== short && e.key.type === 'contractData').slice(0, 2);
  ttls.set(b(archived), LATEST - 10);
  ttls.delete(b(absent));
  let server = fakeServer(ttls);
  let r = await runCli(t, [], server);
  assert.equal(r.failures, 2); // the archived and the absent entry
  assert.equal(r.lines.filter((l) => /^OK {4}/.test(l)).length, sel.length - 3);
  assert.deepEqual(r.lines.filter((l) => /^SKIP /.test(l)).length, 2);
  assert.ok(r.lines.some((l) => l.startsWith('SKIP  ') && l.includes(describe(archived.key)) && /not live \(archived or absent\)$/.test(l)));
  const ext = r.lines.filter((l) => l.startsWith('EXTEND '));
  assert.equal(ext.length, 1);
  assert.match(ext[0], /: 150\.0 days left; would cost ~0\.0001 XLM$/);
  // the extension asked for is the furthest a TTL can go (max entry TTL - 2), over that entry alone
  assert.deepEqual(server.st.sims, [{ type: 'extendFootprintTtl', extendTo: MAX_TTL - 2, keys: [b(short)] }]);
  assert.equal(server.st.sent.length, 0); // a dry run sends nothing
  assert.match(r.lines[0], new RegExp(`extending anything under 150 days to ${MAX_TTL - 2} ledgers`));

  // --send: the same, then the one short entry is extended (signed by the --secret-file key) and re-read
  const payer = Keypair.random();
  server = fakeServer(ttls);
  r = await runCli(t, ['--send', '--secret-file', 'x.secret'], server, `${payer.secret()}\n`);
  assert.equal(r.failures, 2, r.lines.join('\n'));
  assert.equal(server.st.sent.length, 1);
  assert.deepEqual([server.st.sent[0].type, server.st.sent[0].keys, server.st.sent[0].signed, server.st.sent[0].fee], ['extendFootprintTtl', [b(short)], 1, '1100']);
  assert.ok(r.lines.some((l) => l.startsWith('DONE  ') && new RegExp(`SUCCESS; live until ledger ${LATEST + MAX_TTL - 2} \\(~180 days\\)`).test(l)), r.lines.join('\n'));
  assert.ok(!r.lines.join('\n').includes(payer.secret()));
  assert.equal(server.st.ttls.get(b(archived)), LATEST - 10); // archived entries are not touched here
  assert.ok(r.lines.includes('sign first: no contract pinned in deployments/testnet.json; the entries of a landing only'));
  await assert.rejects(main(['--send'], { server: fakeServer(ttls), sleep: async () => {} }), /--send needs --secret-file/);
});

test("main with the sign-first contract pinned: its Wasm and instances too, at the same thresholds; what is under the health check's 37 days is always under them", async (t) => {
  const b = (e) => e.key.toXDR('base64');
  const own = signFirstEntries(ON);
  const all = [...landingEntries(), ...own];
  const ttls = new Map(all.map((e) => [b(e), LATEST + daysToLedgers(160)]));
  let server = fakeServer(ttls);
  let r = await runCli(t, [], server, undefined, ON);
  assert.deepEqual([r.failures, r.lines.filter((l) => l.startsWith('OK ')).length, server.st.sims.length], [0, all.length, 0], r.lines.join('\n'));
  assert.ok(r.lines.includes('OK    Wasm cdcdcdcd… [sign first]: 160.0 days left'));
  assert.ok(!r.lines.some((l) => /no contract pinned/.test(l)));

  // all three at 36.9 days: extended, each on its own; the landing entries are left alone
  for (const e of own) ttls.set(b(e), LATEST + daysToLedgers(36.9));
  const payer = Keypair.random();
  server = fakeServer(ttls);
  r = await runCli(t, ['--send', '--secret-file', 'x'], server, payer.secret(), ON);
  assert.equal(r.failures, 0, r.lines.join('\n'));
  assert.deepEqual(server.st.sent.map((s) => [s.type, s.keys]), own.map((e) => ['extendFootprintTtl', [b(e)]]));
  assert.ok(own.every((e) => server.st.ttls.get(b(e)) === LATEST + MAX_TTL - 2));

  // one of them gone: a failure, as for a landing entry
  ttls.delete(b(own[1]));
  r = await runCli(t, [], fakeServer(ttls), undefined, ON);
  assert.equal(r.failures, 1);
  assert.ok(r.lines.some((l) => /^SKIP {2}C[A-Z2-7]{5}….{4} instance \[sign first\]: not live \(archived or absent\)$/.test(l)), r.lines.join('\n'));
});

test('domainKeys: rebuilt for Base Sepolia (6), the two per-domain entries both archived Circle landings read, byte for byte', () => {
  const [a, b] = PAIRS.find(([l]) => l === 'Circle-routed')[1].map((f) => footprintKeys(f));
  const tmm = (ks) => ks.filter((k) => contractOf(k) === CIRCLE_TESTNET_TMM && /^RemoteToken/.test(symbolOf(k) ?? '')).map(b64).sort();
  const six = CIRCLE_TESTNET_DOMAINS.find(([d]) => d === 6);
  const k = domainKeys(six[0], six[2]);
  assert.deepEqual(tmm(a), [b64(k.messenger), b64(k.token)].sort());
  assert.deepEqual(tmm(b), tmm(a));
  assert.deepEqual(scValToNative(k.messenger.contractData.key), ['RemoteTokenMessenger', 6]);
  const [sym, [dom, token]] = scValToNative(k.token.contractData.key);
  assert.deepEqual([sym, dom, Buffer.from(token).toString('hex')], ['RemoteTokenToLocal', 6, '000000000000000000000000036cbd53842c5426634e7929541ec2318f3dcf7e']);
  for (const [d, t] of [[-1, six[2]], [2 ** 32, six[2]], [1.5, six[2]], [6, six[2].slice(2)], [6, six[2].toUpperCase()], [6, `0x${six[2].slice(2)}`]]) assert.throws(() => domainKeys(d, t), /domain/);
});

test("CIRCLE_TESTNET_DOMAINS: each domain's remote token is the one Circle's token controller linked on testnet (every domain, not only 6)", () => {
  // scripts/test/fixtures/circle-testnet-token-links.json: the token controller's link_token_pair calls
  // on the TokenMessengerMinter, read from Horizon (2026-12-20, read-only), with their transactions.
  // domainKeys builds RemoteTokenToLocal(domain, token) from these; a wrong byte gives a key nobody reads
  // (archived landings only cover domain 6), so the extension would quietly miss that domain.
  const f = JSON.parse(readFileSync(join(ROOT, 'scripts/test/fixtures/circle-testnet-token-links.json'), 'utf8'));
  assert.equal(f.tokenMessengerMinter, CIRCLE_TESTNET_TMM);
  assert.deepEqual(f.localToken, [D.landing.usdc_sac]);
  const linked = new Map();
  for (const l of [...f.links].sort((x, y) => x.at.localeCompare(y.at))) {
    assert.match(l.tx, /^[0-9a-f]{64}$/);
    linked.set(l.domain, l.remoteToken); // a later link for a domain replaces the earlier one
  }
  assert.ok(!f.otherCalls.some((c) => /unlink|remove_remote/.test(c.fn)));
  assert.deepEqual(CIRCLE_TESTNET_DOMAINS.map(([d, , t]) => [d, t]), [...linked].sort(([x], [y]) => x - y));
  for (const [d, , t] of CIRCLE_TESTNET_DOMAINS) {
    const [sym, [dom, token]] = scValToNative(domainKeys(d, t).token.contractData.key);
    assert.deepEqual([sym, dom, Buffer.from(token).toString('hex')], ['RemoteTokenToLocal', d, linked.get(d)]);
  }
});

test("CIRCLE_TESTNET_DOMAINS: 33 domains, ascending, the main source chains by name, each domain's USDC as 32 bytes", () => {
  const ds = CIRCLE_TESTNET_DOMAINS.map(([d]) => d);
  assert.equal(ds.length, 33);
  assert.deepEqual(ds, [...ds].sort((x, y) => x - y));
  assert.equal(new Set(ds).size, ds.length);
  const name = new Map(CIRCLE_TESTNET_DOMAINS.map(([d, c]) => [d, c]));
  assert.deepEqual(MAIN_SOURCE_DOMAINS.map((d) => name.get(d)), ['Ethereum Sepolia', 'Avalanche Fuji', 'OP Sepolia', 'Arbitrum Sepolia', 'Base Sepolia', 'Polygon PoS Amoy']);
  for (const [, , t] of CIRCLE_TESTNET_DOMAINS) assert.match(t, /^[0-9a-f]{64}$/);
  assert.ok(!ds.includes(4) && !ds.includes(27)); // 27 is Stellar itself; 4 has no pair linked
  const entries = circleDomainEntries();
  assert.equal(entries.length, 66);
  assert.equal(new Set(entries.map((e) => b64(e.key))).size, 66);
  assert.deepEqual(entries.slice(2, 4).map((e) => e.name), ['RemoteTokenMessenger(1) Avalanche Fuji', 'RemoteTokenToLocal(1) Avalanche Fuji']);
  assert.ok(entries.every((e) => contractOf(e.key) === CIRCLE_TESTNET_TMM && e.key.contractData.durability.name === 'persistent'));
  assert.equal(liveEntry({ liveUntilLedgerSeq: 10 }, 10)?.liveUntilLedgerSeq, 10);
  assert.equal(liveEntry({ liveUntilLedgerSeq: 9 }, 10), undefined);
  assert.equal(liveEntry({ liveUntilLedgerSeq: 0 }, 10), undefined);
  assert.equal(liveEntry(undefined, 10), undefined);
});

test('main --circle-domains: priced per entry; --send extends the live ones in one batch, then restores and extends the archived ones, within --max-xlm', async (t) => {
  const entries = circleDomainEntries();
  const b = (e) => e.key.toXDR('base64');
  const ttls = () => {
    const m = new Map(entries.map((e) => [b(e), LATEST + daysToLedgers(170)]));
    for (const e of entries.filter((x) => x.domain === 1)) m.set(b(e), LATEST + daysToLedgers(12.5)); // short
    for (const e of entries.filter((x) => x.domain === 15)) m.set(b(e), LATEST + daysToLedgers(150)); // at the threshold: OK
    for (const e of entries.filter((x) => x.domain === 8 || x.domain === 9)) m.set(b(e), 0); // archived
    return m;
  };
  const counts = (lines) => Object.fromEntries(['OK ', 'EXTEND ', 'ARCHIVED ', 'ABSENT '].map((p) => [p.trim(), lines.filter((l) => l.startsWith(p)).length]));
  // dry run: what each costs, nothing sent
  let server = fakeServer(ttls());
  let r = await runCli(t, ['--circle-domains'], server);
  assert.equal(r.failures, 0);
  assert.deepEqual(counts(r.lines), { OK: 60, EXTEND: 2, ARCHIVED: 4, ABSENT: 0 });
  assert.ok(r.lines.includes('EXTEND  RemoteTokenToLocal(1) Avalanche Fuji: 12.5 days left; ~0.0001 XLM'), r.lines.join('\n'));
  assert.ok(r.lines.includes('ARCHIVED RemoteTokenMessenger(8) Sui Testnet: restore ~0.0000 + extend ~0.0001 XLM'));
  assert.ok(r.lines.includes('total: extend 2 live entries ~0.0002 XLM; restore and extend 4 archived ~0.0005 XLM; limit 50 XLM'));
  assert.equal(server.st.sent.length, 0);
  assert.ok(server.st.sims.every((s) => s.type === 'extendFootprintTtl' && s.extendTo === MAX_TTL - 2 && s.keys.length === 1), JSON.stringify(server.st.sims.slice(0, 3)));

  // --send: one extend of the live ones, one restore and one extend of the archived ones; all live after
  const payer = Keypair.random();
  server = fakeServer(ttls());
  r = await runCli(t, ['--circle-domains', '--send', '--secret-file', 'x'], server, payer.secret());
  assert.equal(r.failures, 0, r.lines.join('\n'));
  const domainsOf = (keys) => keys.map((k) => entries.find((e) => b(e) === k).domain);
  assert.deepEqual(server.st.sent.map((s) => [s.type, domainsOf(s.keys)]), [['extendFootprintTtl', [1, 1]], ['restoreFootprint', [8, 8, 9, 9]], ['extendFootprintTtl', [8, 8, 9, 9]]]);
  assert.ok(entries.every((e) => server.st.ttls.get(b(e)) >= LATEST + daysToLedgers(150)));
  assert.ok(r.lines.some((l) => /^after: 66 of 66 entries live \(the shortest ~150\.0 days\), 0 not live; declared 0\.0007 XLM in all$/.test(l)), r.lines.join('\n'));

  // a limit the live ones fit in but not the archived too: only the live ones; one they do not fit in: nothing
  server = fakeServer(ttls());
  r = await runCli(t, ['--circle-domains', '--send', '--secret-file', 'x', '--max-xlm', '0.0003'], server, payer.secret());
  assert.deepEqual(server.st.sent.map((s) => s.type), ['extendFootprintTtl']);
  assert.ok(r.lines.some((l) => /^SKIP {4}the 4 archived entries: restoring and extending them costs ~0\.0005 XLM, more than --max-xlm 0\.0003/.test(l)));
  server = fakeServer(ttls());
  r = await runCli(t, ['--circle-domains', '--send', '--secret-file', 'x', '--max-xlm', '0.0001'], server, payer.secret());
  assert.equal(server.st.sent.length, 0);
  assert.equal(r.failures, 1);
  assert.equal(r.lines.at(-1), 'STOP    extending the live entries costs ~0.0002 XLM, more than --max-xlm 0.0001; nothing sent');
  // an entry missing from the ledger: the domain list is out of date, a failure
  const m = ttls();
  m.delete(b(entries[0]));
  r = await runCli(t, ['--circle-domains'], fakeServer(m));
  assert.equal(r.failures, 1);
  assert.ok(r.lines.includes('ABSENT  RemoteTokenMessenger(0) Ethereum Sepolia: no such entry (the domain list is out of date)'));
  assert.deepEqual([BATCH, DEFAULT_MAX_XLM], [40, 50]);
});

test('main --circle-domains --send: each transaction is checked against what is left of --max-xlm before it is sent, not only the estimate before the run', async (t) => {
  const entries = circleDomainEntries();
  const b = (e) => e.key.toXDR('base64');
  const m = new Map(entries.map((e) => [b(e), LATEST + daysToLedgers(170)]));
  for (const e of entries.filter((x) => x.domain === 1)) m.set(b(e), LATEST + daysToLedgers(12.5));
  for (const e of entries.filter((x) => x.domain === 8 || x.domain === 9)) m.set(b(e), 0);
  // priced one entry at a time: 2 x 1,000 to extend the live ones, 4 x (200 + 1,000) for the archived ones,
  // 6,800 stroops, within 0.0007 XLM; but each transaction also declares the 100-stroop inclusion fee:
  // 2,100 + 900 + 4,100 = 7,100. The third does not fit in what is left (7,000 - 3,000): not sent.
  const server = fakeServer(m);
  const r = await runCli(t, ['--circle-domains', '--send', '--secret-file', 'x', '--max-xlm', '0.0007'], server, Keypair.random().secret());
  assert.ok(r.lines.includes('total: extend 2 live entries ~0.0002 XLM; restore and extend 4 archived ~0.0005 XLM; limit 0.0007 XLM'), r.lines.join('\n'));
  assert.deepEqual(server.st.sent.map((x) => [x.type, Number(x.fee)]), [['extendFootprintTtl', 2_100], ['restoreFootprint', 900]]);
  assert.ok(r.lines.includes('STOP    extend the 4 restored entries: ~0.0004 XLM would take the run past 0.0007 XLM; not sent'), r.lines.join('\n'));
  assert.equal(r.failures, 1);
  assert.ok(r.lines.some((l) => /declared 0\.0003 XLM in all$/.test(l)));
});
