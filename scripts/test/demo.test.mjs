// scripts/demo.mjs (npm run demo): a relayer key of its own, its testnet account and trustlines, a local
// pin, then the relayer on 127.0.0.1. All network parts are fakes here; the published pin never changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair, Networks, StrKey, TransactionBuilder } from '@stellar/stellar-sdk';
import { DEMO_PORT, demoFiles, ensureKey, main, missingTrustlines, openTrustlines } from '../demo.mjs';
import { DEFAULT_OUT, renderPinned, signFirstFrom } from '../pin-deployment.mjs';
import { ROOT } from '../extend-ttl.mjs';

const REAL = JSON.parse(readFileSync(join(ROOT, 'deployments/testnet.json'), 'utf8'));
const ASSETS = [REAL.mock_rehearsal.test_token_asset, REAL.landing.usdc_asset];
const line = (asset) => {
  const [code, issuer] = asset.split(':');
  return { asset_type: 'credit_alphanum4', asset_code: code, asset_issuer: issuer, balance: '0.0000000' };
};

/** A scratch root holding only what the demo reads: deployments/testnet.json. */
function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'demo-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'deployments'));
  cpSync(join(ROOT, 'deployments/testnet.json'), join(root, 'deployments/testnet.json'));
  return root;
}

/**
 * Friendbot and Horizon over any number of accounts: each appears after Friendbot answers for it (after
 * `lag` more reads). `exists`: every account is already there.
 */
function fakeNet({ exists = false, lines = [], lag = 0, friendbotFails = 0 } = {}) {
  const st = { friendbot: 0, funded: [], reads: 0, accounts: new Map(), lines: new Map(), exists, initial: lines };
  const linesOf = (g) => {
    if (!st.lines.has(g)) st.lines.set(g, [...st.initial]);
    return st.lines.get(g);
  };
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.startsWith('https://friendbot.stellar.org/')) {
      st.friendbot++;
      if (st.friendbot <= friendbotFails) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } });
      const g = new URL(u).searchParams.get('addr');
      if (st.exists || st.accounts.has(g)) return new Response('{"detail":"account already funded"}', { status: 400 });
      st.funded.push(g);
      st.accounts.set(g, lag);
      return new Response('{}', { status: 200 });
    }
    const m = /\/accounts\/(G[A-Z2-7]{55})$/.exec(u);
    if (m) {
      st.reads++;
      const g = m[1];
      if (!st.exists) {
        if (!st.accounts.has(g)) return new Response('{}', { status: 404 });
        const left = st.accounts.get(g);
        if (left > 0) {
          st.accounts.set(g, left - 1);
          return new Response('{}', { status: 404 });
        }
      }
      return new Response(JSON.stringify({ id: g, sequence: '100', balances: [...linesOf(g), { asset_type: 'native', balance: '10000.0000000' }] }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  return { st, fetchImpl, linesOf };
}

/** The RPC the changeTrust transactions go to: `lost` sends vanish before one lands. */
function fakeRpc(net, { lost = 0, result = 'SUCCESS', lagReads = 0 } = {}) {
  const st = { sends: [], gets: 0, accountReads: 0 };
  const landed = new Map();
  return {
    st,
    getAccount: async (g) => {
      if (++st.accountReads <= lagReads) throw new Error(`Account not found: ${g}`); // behind Horizon for a moment
      return { accountId: () => g, sequenceNumber: () => '100', incrementSequenceNumber() {} };
    },
    sendTransaction: async (tx) => {
      st.sends.push(tx.toXDR());
      if (st.sends.length <= lost) return { status: 'PENDING' }; // accepted, then lost on the way
      landed.set(Buffer.from(tx.hash()).toString('hex'), tx);
      return { status: 'PENDING' };
    },
    getTransaction: async (hash) => {
      st.gets++;
      const tx = landed.get(hash);
      if (!tx) return { status: 'NOT_FOUND' };
      if (!tx.applied) {
        tx.applied = true;
        for (const op of tx.operations) net.linesOf(tx.source).push(line(`${op.line.code}:${op.line.issuer}`));
      }
      return { status: result, ledger: 777 };
    },
  };
}

test('ensureKey: a new key is written 0600 under a 0700 .testnet/ and reused after; the secret is never in what it returns besides the keypair', (t) => {
  const root = scratch(t);
  const files = demoFiles(root);
  const a = ensureKey(files);
  assert.equal(a.created, true);
  assert.equal(statSync(files.secret).mode & 0o777, 0o600);
  assert.equal(statSync(files.dir).mode & 0o777, 0o700);
  assert.equal(readFileSync(files.address, 'utf8'), `${a.keypair.publicKey()}\n`);
  const b = ensureKey(files);
  assert.deepEqual([b.created, b.keypair.publicKey()], [false, a.keypair.publicKey()]);
  // a file that is not a secret: refused without echoing it
  writeFileSync(files.secret, 'SOMETHING-PRIVATE\n');
  assert.throws(() => ensureKey(files), (e) => /does not hold a valid S\.\.\. secret/.test(e.message) && !e.message.includes('SOMETHING-PRIVATE'));
});

test('missingTrustlines: only the assets the account holds no line to', () => {
  assert.deepEqual(missingTrustlines({ balances: [{ asset_type: 'native' }] }, ASSETS), ASSETS);
  assert.deepEqual(missingTrustlines({ balances: [line(ASSETS[1])] }, ASSETS), [ASSETS[0]]);
  assert.deepEqual(missingTrustlines({ balances: ASSETS.map(line) }, ASSETS), []);
  assert.deepEqual(missingTrustlines({ balances: [{ ...line(ASSETS[0]), asset_issuer: Keypair.random().publicKey() }] }, ASSETS), ASSETS); // same code, other issuer
});

test('openTrustlines: one transaction, signed once; the same envelope is sent again only while its hash is not found', async () => {
  const net = fakeNet({ exists: true });
  const kp = Keypair.random();
  const rpc = fakeRpc(net, { lost: 1 });
  const r = await openTrustlines({ keypair: kp, assets: ASSETS, server: rpc, sleep: async () => {}, resendEvery: 2 });
  assert.equal(r.ledger, 777);
  assert.equal(rpc.st.sends.length, 2);
  assert.equal(new Set(rpc.st.sends).size, 1); // the identical signed envelope
  const tx = TransactionBuilder.fromXDR(rpc.st.sends[0], Networks.TESTNET);
  assert.equal(Buffer.from(tx.hash()).toString('hex'), r.hash);
  assert.deepEqual(tx.operations.map((o) => [o.type, `${o.line.code}:${o.line.issuer}`]), ASSETS.map((a) => ['changeTrust', a]));
  assert.equal(tx.signatures.length, 1);
  assert.ok(kp.verify(tx.hash(), Buffer.from(tx.signatures[0].signature.value)));
  // failed on the ledger: an error, never sent again
  const bad = fakeRpc(fakeNet({ exists: true }), { result: 'FAILED' });
  await assert.rejects(openTrustlines({ keypair: kp, assets: ASSETS, server: bad, sleep: async () => {} }), /FAILED/);
  assert.equal(bad.st.sends.length, 1);
});

test('main: fresh -> Friendbot, one relayer account per instance with the trustline it is paid in, a local pin, the relayer started on 127.0.0.1:8787; a second run reuses all of it', async (t) => {
  const root = scratch(t);
  const published = readFileSync(DEFAULT_OUT, 'utf8');
  const net = fakeNet({ lag: 2, friendbotFails: 1 });
  const rpc = fakeRpc(net, { lagReads: 2 });
  const started = [];
  const start = async ({ env, root: r }) => {
    started.push({ env, root: r });
    return { url: `http://${env.HOST}:${env.PORT}/`, close: async () => {} };
  };
  const logs = [];
  const shellEnv = { TRUST_PROXY: '1', XLM_USD: '0.12', RELAYER_SECRET: 'S-exported-in-the-shell', REHEARSAL_RELAYER_SECRET: 'S-another', PRACTICE_EVM_SECRET: 'S-practice' };
  const out = await main({ env: shellEnv, root, fetchImpl: net.fetchImpl, server: rpc, start, sleep: async () => {}, log: (m) => logs.push(m) });
  // a relayer key exported in the shell: ignored, dropped from the environment, never printed
  assert.deepEqual([shellEnv.RELAYER_SECRET, shellEnv.REHEARSAL_RELAYER_SECRET], [undefined, undefined]);
  assert.deepEqual(logs.filter((l) => /is set in this shell: ignored/.test(l)), ['RELAYER_SECRET is set in this shell: ignored (npm run demo runs on its own keys in .testnet/)', 'REHEARSAL_RELAYER_SECRET is set in this shell: ignored (npm run demo runs on its own keys in .testnet/)']);
  assert.doesNotMatch(logs.join('\n'), /S-exported|S-another|S-practice/);
  // a practice wallet's key is passed to the relayer (which clears its copy once read) and stays nowhere else
  assert.deepEqual([shellEnv.PRACTICE_EVM_SECRET, started[0].env.PRACTICE_EVM_SECRET], [undefined, 'S-practice']);
  const files = demoFiles(root);
  const { circle, rehearsal } = out.accounts;
  assert.notEqual(circle.address, rehearsal.address);
  assert.deepEqual([circle.created, circle.funded, rehearsal.created, rehearsal.funded, out.url], [true, true, true, true, `http://127.0.0.1:${DEMO_PORT}/`]);
  assert.deepEqual(net.st.funded, [circle.address, rehearsal.address]);
  assert.equal(net.st.friendbot, 3); // the first call failed on the way; Horizon decided
  assert.equal(rpc.st.sends.length, 2); // one changeTrust per account
  // each account: the one trustline its instance is paid in
  const sent = rpc.st.sends.map((x) => TransactionBuilder.fromXDR(x, Networks.TESTNET));
  assert.deepEqual(
    sent.map((tx) => [tx.source, tx.operations.map((o) => `${o.line.code}:${o.line.issuer}`)]),
    [[circle.address, [REAL.landing.usdc_asset]], [rehearsal.address, [REAL.mock_rehearsal.test_token_asset]]],
  );
  assert.deepEqual([circle.trustlines.ledger, rehearsal.trustlines.ledger], [777, 777]);
  for (const f of [files.secret, files.rehearsalSecret]) assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.equal(readFileSync(files.rehearsalAddress, 'utf8'), `${rehearsal.address}\n`);
  // the relayer: these keys, the local deployments and pin, local only (no proxy), port 8787 by default
  const { env } = started[0];
  assert.deepEqual(
    [env.HOST, env.PORT, env.RELAYER_SECRET_FILE, env.REHEARSAL_RELAYER_SECRET_FILE, env.DEPLOYMENTS_FILE, env.PIN_FILE, env.TRUST_PROXY, env.XLM_USD, env.RELAYER_SECRET, env.REHEARSAL_RELAYER_SECRET],
    ['127.0.0.1', '8787', files.secret, files.rehearsalSecret, files.deployments, files.pin, undefined, '0.12', undefined, undefined],
  );
  // the local pin: the published deployment with these relayers, marked local; the published pin unchanged
  const local = JSON.parse(readFileSync(files.deployments, 'utf8'));
  assert.deepEqual([local.relayer, local.landing.relayer, local.mock_rehearsal.relayer], [circle.address, circle.address, rehearsal.address]);
  assert.deepEqual({ ...local, relayer: REAL.relayer, landing: REAL.landing, mock_rehearsal: REAL.mock_rehearsal, note_local: undefined }, { ...REAL, note_local: undefined });
  assert.deepEqual({ ...local.landing, relayer: REAL.landing.relayer }, REAL.landing);
  assert.deepEqual({ ...local.mock_rehearsal, relayer: REAL.mock_rehearsal.relayer }, REAL.mock_rehearsal);
  const pin = readFileSync(files.pin, 'utf8');
  const { PINNED } = await import(`data:text/javascript;base64,${Buffer.from(pin).toString('base64')}`);
  assert.deepEqual([PINNED.relayer, PINNED.instances.circle.relayer, PINNED.instances.rehearsal.relayer], [circle.address, circle.address, rehearsal.address]);
  assert.match(PINNED.local.note, /^Local demo: this page trusts the relayers G\w{5}…\w{4} \(Circle-bound\) and G\w{5}…\w{4} \(rehearsal\) that npm run demo made on this machine \(a local pin\), not the published deployment\.$/);
  const publishedPin = (await import(`data:text/javascript;base64,${Buffer.from(published).toString('base64')}`)).PINNED;
  for (const name of ['circle', 'rehearsal']) assert.deepEqual({ ...PINNED.instances[name], relayer: null }, { ...publishedPin.instances[name], relayer: null });
  assert.equal(readFileSync(DEFAULT_OUT, 'utf8'), published);
  assert.equal(published, renderPinned(REAL));
  // nothing printed holds a secret or an absolute path
  const secrets = [files.secret, files.rehearsalSecret].map((f) => readFileSync(f, 'utf8').trim());
  const text = logs.join('\n');
  assert.ok(!secrets.some((x) => text.includes(x)) && !text.includes(root), text);
  assert.equal(logs.filter((l) => l === '  account created by Friendbot: 10000.0000000 XLM').length, 2, text);
  assert.ok(logs.some((l) => /^demo relayer \(Circle-bound\) G\w{55} \(new key: \.testnet\/demo-relayer\.secret, never printed\)$/.test(l)), text);
  assert.ok(logs.some((l) => /^demo relayer \(rehearsal\) G\w{55} \(new key: \.testnet\/demo-relayer-rehearsal\.secret, never printed\)$/.test(l)), text);
  // again: the keys, the accounts and the trustlines are reused; nothing sent, the pin rewritten the same
  const again = await main({ env: { PORT: '9999' }, root, fetchImpl: net.fetchImpl, server: rpc, start, sleep: async () => {}, log: () => {} });
  assert.deepEqual(
    [again.accounts.circle.address, again.accounts.rehearsal.address, again.accounts.circle.created, again.accounts.rehearsal.funded, again.accounts.circle.trustlines, again.accounts.rehearsal.trustlines, again.url],
    [circle.address, rehearsal.address, false, false, null, null, 'http://127.0.0.1:9999/'],
  );
  assert.deepEqual([net.st.friendbot, rpc.st.sends.length], [3, 2]);
  assert.equal(readFileSync(files.pin, 'utf8'), pin);
  // an account made by an older demo (one key, both trustlines): reused for the Circle-bound instance as it is
  const old = fakeNet({ exists: true, lines: ASSETS.map(line) });
  const r3 = await main({ root, fetchImpl: old.fetchImpl, server: fakeRpc(old), start, sleep: async () => {}, log: () => {} });
  assert.deepEqual([r3.accounts.circle.trustlines, r3.accounts.rehearsal.trustlines], [null, null]);
  // mainnet deployments: refused before anything
  writeFileSync(join(root, 'deployments/testnet.json'), JSON.stringify({ ...REAL, network: 'mainnet' }));
  await assert.rejects(main({ root, fetchImpl: () => assert.fail('fetched'), start, log: () => {} }), /testnet only/);
  assert.ok(existsSync(files.secret));
});

test('main: "sign first" is in the local pin and on when the deployment names its contracts, for these relayers; else it says off', async (t) => {
  const id = (n) => StrKey.encodeContract(new Uint8Array(32).fill(n));
  const run = async (sign_first, env = {}) => {
    const root = scratch(t);
    writeFileSync(join(root, 'deployments/testnet.json'), JSON.stringify({ ...REAL, sign_first }));
    const net = fakeNet({ exists: true, lines: ASSETS.map(line) });
    const logs = [];
    let given;
    const out = await main({ env, root, fetchImpl: net.fetchImpl, server: fakeRpc(net), start: async (o) => ((given = o.env), { url: 'http://127.0.0.1:1/' }), sleep: async () => {}, log: (m) => logs.push(m) });
    const files = demoFiles(root);
    const { PINNED } = await import(`data:text/javascript;base64,${readFileSync(files.pin).toString('base64')}`);
    const local = JSON.parse(readFileSync(files.deployments, 'utf8'));
    return { out, PINNED, local, env: given, said: logs.filter((l) => l.startsWith('sign first, send later: ')) };
  };
  const only = await run({ wasm_sha256: 'x', circle: { contract: null }, rehearsal: { contract: id(9) } });
  assert.deepEqual(only.PINNED.signFirst, { circle: null, rehearsal: id(9) });
  assert.deepEqual(signFirstFrom(only.local), { circle: null, rehearsal: id(9) }); // what the relayer reads
  assert.equal(only.PINNED.instances.rehearsal.relayer, only.out.accounts.rehearsal.address);
  assert.deepEqual(only.said, [`sign first, send later: on, with the published rehearsal contract ${id(9)}`]);
  const both = await run({ circle: { contract: id(8) }, rehearsal: { contract: id(9) } }, { SIGN_FIRST: '0' });
  assert.equal(both.env.SIGN_FIRST, '0');
  assert.deepEqual(both.said, ['sign first, send later: off (SIGN_FIRST=0)']);
  for (const none of [undefined, { circle: { contract: null }, rehearsal: { contract: null } }]) {
    const r = await run(none);
    assert.equal(r.PINNED.signFirst, null);
    assert.deepEqual(r.said, ['sign first, send later: off (deployments/testnet.json names no contract for it)']);
  }
});
