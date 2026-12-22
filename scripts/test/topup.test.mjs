// scripts/topup.mjs: a fresh Friendbot account merged into the relayer, testnet only. All network parts are
// fakes here; the fresh key is never printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair, Networks, TransactionBuilder } from '@stellar/stellar-sdk';
import { TOPUP_FAIL_XLM, TOPUP_FIX, TOPUP_WARN_XLM, main, mergeInto, nativeStroops, relayersOf, topUp } from '../topup.mjs';
import { ROOT } from '../extend-ttl.mjs';

const REAL = JSON.parse(readFileSync(join(ROOT, 'deployments/testnet.json'), 'utf8'));
const FRIENDBOT_XLM = 100_000_000_000n; // 10,000 XLM

function scratch(t, deployments = REAL) {
  const root = mkdtempSync(join(tmpdir(), 'topup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'deployments'));
  if (deployments === REAL) cpSync(join(ROOT, 'deployments/testnet.json'), join(root, 'deployments/testnet.json'));
  else writeFileSync(join(root, 'deployments/testnet.json'), JSON.stringify(deployments));
  return root;
}

const xlm7 = (s) => `${s / 10_000_000n}.${(s % 10_000_000n).toString().padStart(7, '0')}`;

const CIRCLE_RELAYER = REAL.landing.relayer;
const REHEARSAL_RELAYER = REAL.mock_rehearsal.relayer;

/**
 * Friendbot, Horizon and the RPC over one small ledger of native balances. `relayers`: G -> stroops (null: no
 * account); by default both relayer accounts of the deployment, the rehearsal one low. `lost`: sends that
 * vanish first.
 */
function fakeNet({ relayers = { [CIRCLE_RELAYER]: 9_000_0000000n, [REHEARSAL_RELAYER]: 1_500_0000000n }, lost = 0, result = 'SUCCESS', horizonLag = 0 } = {}) {
  const st = { balances: new Map(Object.entries(relayers).filter(([, v]) => v !== null)), friendbot: [], sends: [], lag: 0, shown: new Map() };
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.startsWith('https://friendbot.stellar.org/')) {
      const g = new URL(u).searchParams.get('addr');
      st.friendbot.push(g);
      if (st.balances.has(g)) return new Response('{"detail":"account already funded"}', { status: 400 });
      st.balances.set(g, FRIENDBOT_XLM);
      return new Response('{}', { status: 200 });
    }
    const m = /\/accounts\/(G[A-Z2-7]{55})$/.exec(u);
    if (m) {
      if (!st.balances.has(m[1])) return new Response('{}', { status: 404 });
      if (st.shown.has(m[1]) && st.lag > 0) {
        st.lag--;
        return new Response(JSON.stringify({ id: m[1], balances: [{ asset_type: 'native', balance: xlm7(st.shown.get(m[1])) }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: m[1], balances: [{ asset_type: 'native', balance: xlm7(st.balances.get(m[1])) }] }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const landed = new Map();
  const server = {
    getAccount: async (g) => {
      if (!st.balances.has(g)) throw new Error(`Account not found: ${g}`);
      return { accountId: () => g, sequenceNumber: () => '100', incrementSequenceNumber() {} };
    },
    sendTransaction: async (tx) => {
      st.sends.push(tx.toXDR());
      if (st.sends.length <= lost) return { status: 'PENDING' };
      const hash = Buffer.from(tx.hash()).toString('hex');
      if (!landed.has(hash)) {
        landed.set(hash, tx);
        const op = tx.operations[0];
        st.shown.set(op.destination, st.balances.get(op.destination));
        st.lag = horizonLag;
        st.balances.set(op.destination, st.balances.get(op.destination) + st.balances.get(tx.source) - BigInt(tx.fee));
        st.balances.delete(tx.source);
      }
      return { status: 'PENDING' };
    },
    getTransaction: async (hash) => (landed.has(hash) ? { status: result, ledger: 4242 } : { status: 'NOT_FOUND' }),
  };
  return { st, fetchImpl, server };
}

test('the thresholds and the fix the health check prints', () => {
  assert.deepEqual([TOPUP_WARN_XLM, TOPUP_FAIL_XLM], [2000, 200]);
  assert.equal(TOPUP_FIX, "node scripts/topup.mjs (dry run: each relayer account's balance), then node scripts/topup.mjs --send (a fresh Friendbot account merged into each relayer account under 2000 XLM; with --force at 2000 XLM or more; testnet only)");
  assert.equal(nativeStroops({ balances: [{ asset_type: 'credit_alphanum4', balance: '5.0' }, { asset_type: 'native', balance: '9840.1234567' }] }), 98_401_234_567n);
  assert.throws(() => nativeStroops({ balances: [] }), /no native balance/);
  // every relayer account of the deployment, once each, Circle-bound first
  assert.deepEqual(relayersOf(REAL), [{ instance: 'circle', relayer: CIRCLE_RELAYER }, { instance: 'rehearsal', relayer: REHEARSAL_RELAYER }]);
  const one = { ...REAL, landing: { ...REAL.landing, relayer: undefined }, mock_rehearsal: { ...REAL.mock_rehearsal, relayer: undefined } };
  assert.deepEqual(relayersOf(one), [{ instance: 'circle, rehearsal', relayer: REAL.relayer }]);
});

test('dry run: reads each relayer account\'s balance, sends nothing, asks Friendbot for nothing', async (t) => {
  const root = scratch(t);
  const net = fakeNet();
  const logs = [];
  const { results } = await main({ argv: [], env: {}, root, fetchImpl: net.fetchImpl, server: net.server, sleep: async () => {}, log: (m) => logs.push(m) });
  assert.deepEqual(results.map((r) => [r.instance, r.relayer, r.sent, r.before]), [['circle', CIRCLE_RELAYER, false, 9_000_0000000n], ['rehearsal', REHEARSAL_RELAYER, false, 1_500_0000000n]]);
  assert.deepEqual([net.st.friendbot, net.st.sends], [[], []]);
  assert.equal(logs[0], `relayer ${CIRCLE_RELAYER} (circle) holds 9000.0000000 XLM on testnet (at or above 2000 XLM)`);
  assert.match(logs[1], /^dry run: --send would create a fresh account with Friendbot and merge all of it into the relayer; it holds 2000 XLM or more, so --send also needs --force$/);
  assert.equal(logs[2], `relayer ${REHEARSAL_RELAYER} (rehearsal) holds 1500.0000000 XLM on testnet (under 2000 XLM)`);
  assert.match(logs[3], /^dry run: --send would create a fresh account with Friendbot and merge all of it into the relayer$/);
});

test('--send: the low account only: a fresh Friendbot account, one accountMerge into it signed by that account; the key is never printed; a lost send goes again as the same envelope', async (t) => {
  const root = scratch(t);
  const net = fakeNet({ lost: 1, horizonLag: 2 });
  const fresh = Keypair.random();
  const logs = [];
  const { results } = await main({ argv: ['--send'], env: {}, root, fetchImpl: net.fetchImpl, server: net.server, makeKey: () => fresh, sleep: async () => {}, log: (m) => logs.push(m) });
  const [circle, r] = results;
  assert.deepEqual([circle.sent, circle.skipped], [false, true]); // 9,000 XLM: not topped up
  assert.equal(r.sent, true);
  assert.deepEqual(net.st.friendbot, [fresh.publicKey()]);
  assert.equal(net.st.sends.length, 2);
  assert.equal(new Set(net.st.sends).size, 1); // the identical signed envelope
  const tx = TransactionBuilder.fromXDR(net.st.sends[0], Networks.TESTNET);
  assert.deepEqual([tx.source, tx.operations.length, tx.operations[0].type, tx.operations[0].destination], [fresh.publicKey(), 1, 'accountMerge', REHEARSAL_RELAYER]);
  assert.equal(tx.signatures.length, 1);
  assert.ok(fresh.verify(tx.hash(), Buffer.from(tx.signatures[0].signature.value)));
  assert.equal(r.hash, Buffer.from(tx.hash()).toString('hex'));
  // Horizon lagged twice behind the merge: read again until it shows it
  assert.deepEqual([r.before, r.after, r.ledger], [1_500_0000000n, 1_500_0000000n + FRIENDBOT_XLM - 1000n, 4242]);
  assert.equal(net.st.balances.has(fresh.publicKey()), false);
  const text = logs.join('\n');
  assert.ok(!text.includes(fresh.secret()), 'the fresh secret was printed');
  assert.ok(!text.includes(root), text);
  assert.match(logs.at(-1), /^merged in ledger 4242: the relayer now holds 11499\.9999000 XLM \(\+9999\.9999000 XLM\); transaction [0-9a-f]{64}$/);
  // topUp, as the relayer service calls it: the same steps for one account
  const net2 = fakeNet();
  const fresh2 = Keypair.random();
  const logs2 = [];
  const up = await topUp({ relayer: CIRCLE_RELAYER, fetchImpl: net2.fetchImpl, server: net2.server, makeKey: () => fresh2, sleep: async () => {}, log: (m) => logs2.push(m) });
  assert.deepEqual([up.fresh, up.ledger, net2.st.balances.get(CIRCLE_RELAYER)], [fresh2.publicKey(), 4242, 9_000_0000000n + FRIENDBOT_XLM - 1000n]);
  assert.ok(!logs2.join('\n').includes(fresh2.secret()));
});

test('--send refuses when the chosen relayer is not low (unless --force), on a non-testnet deployment, and without a relayer account', async (t) => {
  const root = scratch(t);
  const rich = fakeNet({ relayers: { [CIRCLE_RELAYER]: 2_000_0000000n, [REHEARSAL_RELAYER]: 2_000_0000000n } });
  await assert.rejects(main({ argv: ['--send', '--instance', 'rehearsal'], env: {}, root, fetchImpl: rich.fetchImpl, server: rich.server, sleep: async () => {}, log: () => {} }), /holds 2000\.0000000 XLM, not under 2000 XLM: not topped up \(add --force/);
  assert.deepEqual([rich.st.friendbot, rich.st.sends], [[], []]);
  // every account (no --instance): neither low, both skipped, nothing sent
  const all = await main({ argv: ['--send'], env: {}, root, fetchImpl: rich.fetchImpl, server: rich.server, sleep: async () => {}, log: () => {} });
  assert.deepEqual(all.results.map((r) => [r.sent, r.skipped]), [[false, true], [false, true]]);
  const forced = await main({ argv: ['--send', '--force', '--instance', 'circle'], env: {}, root, fetchImpl: rich.fetchImpl, server: rich.server, sleep: async () => {}, log: () => {} });
  assert.deepEqual(forced.results.map((r) => [r.relayer, r.sent]), [[CIRCLE_RELAYER, true]]);
  await assert.rejects(main({ argv: ['--instance', 'mainnet'], env: {}, root, fetchImpl: rich.fetchImpl, log: () => {} }), /--instance must be circle or rehearsal/);
  // another relayer by flag
  const other = Keypair.random().publicKey();
  const net2 = fakeNet({ relayers: { [other]: 1_500_0000000n } });
  const r2 = await main({ argv: ['--relayer', other], env: {}, root, fetchImpl: net2.fetchImpl, server: net2.server, sleep: async () => {}, log: () => {} });
  assert.equal(r2.results[0].relayer, other);
  await assert.rejects(main({ argv: ['--relayer', 'GNOPE'], env: {}, root, fetchImpl: net2.fetchImpl, log: () => {} }), /G\.\.\. account address/);
  // no account to merge into
  const none = fakeNet({ relayers: { [CIRCLE_RELAYER]: 9_000_0000000n, [REHEARSAL_RELAYER]: null } });
  await assert.rejects(main({ argv: ['--send'], env: {}, root, fetchImpl: none.fetchImpl, server: none.server, sleep: async () => {}, log: () => {} }), /has no account on testnet: nothing to merge into/);
  assert.deepEqual(none.st.friendbot, []);
  // mainnet: refused before any read
  const main2 = scratch(t, { ...REAL, network: 'mainnet', passphrase: Networks.PUBLIC });
  await assert.rejects(main({ argv: ['--send'], env: {}, root: main2, fetchImpl: () => assert.fail('fetched'), log: () => {} }), /testnet only/);
});

test('mergeInto: failed on the ledger is an error and is never sent again', async () => {
  const net = fakeNet({ result: 'FAILED' });
  const fresh = Keypair.random();
  net.st.balances.set(fresh.publicKey(), FRIENDBOT_XLM);
  await assert.rejects(mergeInto({ source: fresh, destination: REAL.relayer, server: net.server, sleep: async () => {} }), /FAILED/);
  assert.equal(net.st.sends.length, 1);
});
