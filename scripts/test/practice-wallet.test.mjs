// scripts/practice-wallet.mjs: the practice wallet's key file, status and one approval, on a fake Base Sepolia
// (apps/relayer/test/fake-base.mjs). Nothing reaches a network; the key is never printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BASE_SEPOLIA_USDC, BROADCAST_MS, PRACTICE_RPCS, TOKEN_MESSENGER_V2, addressWord, encodeCall, evmKey } from '../../apps/relayer/practice.mjs';
import { decodeTx, dropped, fakeBase } from '../../apps/relayer/test/fake-base.mjs';
import { APPROVE_USDC, KEY_FILE, ROOT, main, transfersLeft, usdc6From } from '../practice-wallet.mjs';

/** A test value, on no network. */
const SECRET = `0x${'4c'.repeat(32)}`;
const WALLET = evmKey(SECRET).address;
const [H1] = PRACTICE_RPCS.map((u) => new URL(u).host);

/** The script in an empty folder with its own chain; every line it prints is checked for the key. */
function bench(t, { base: baseOpts, env = { PRACTICE_EVM_SECRET: SECRET }, auto = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'practice-wallet-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = fakeBase({ wallet: WALLET, gas: 55_000n, ...baseOpts });
  const lines = [];
  let clock = 0;
  const b = { root, base, lines, now: () => clock };
  b.run = async (...argv) => {
    lines.length = 0;
    try {
      return await main({
        argv,
        env: { ...env },
        root,
        fetchImpl: base.fetchImpl,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          if (auto) base.mine();
        },
        log: (m) => lines.push(m),
      });
    } catch (e) {
      lines.push(`${e.message}\n${e.stack}`);
      throw e;
    } finally {
      for (const l of lines) assert.ok(!/4c4c4c/i.test(l), 'the key was printed');
    }
  };
  return b;
}

test('--new: a key file only its owner can read, with a valid key; the address is printed, the key is not; never overwritten', async (t) => {
  const b = bench(t, { env: {} });
  const { address } = await b.run('--new');
  const file = join(b.root, KEY_FILE);
  const secret = readFileSync(file, 'utf8');
  assert.match(secret, /^0x[0-9a-f]{64}\n$/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(b.root, '.testnet')).mode & 0o077, 0);
  assert.equal(evmKey(secret).address, address);
  assert.deepEqual(readdirSync(join(b.root, '.testnet')).sort(), ['practice-evm.address', 'practice-evm.secret']);
  assert.equal(readFileSync(join(b.root, '.testnet/practice-evm.address'), 'utf8'), `${address}\n`);
  assert.ok(b.lines.some((l) => l.includes(address)));
  assert.ok(!b.lines.join('\n').includes(secret.trim().slice(2, 20)));
  assert.equal(b.base.calls.length, 0);
  await assert.rejects(b.run('--new'), /exists already and is not overwritten/);
  assert.equal(readFileSync(file, 'utf8'), secret);
  // the relayer and --status read what it wrote
  const other = await b.run('--status');
  assert.equal(other.address, address);
  // a link where the file would be is not followed
  const c = bench(t, { env: { PRACTICE_EVM_SECRET_FILE: 'mine.secret' } });
  symlinkSync(join(c.root, 'elsewhere'), join(c.root, 'mine.secret'));
  await assert.rejects(c.run('--new'), /not overwritten/);
  assert.equal(existsSync(join(c.root, 'elsewhere')), false);
  // two keys are never the same
  const d = bench(t, { env: { PRACTICE_EVM_SECRET_FILE: 'mine.secret' } });
  assert.notEqual((await d.run('--new')).address, address);
  assert.equal(statSync(join(d.root, 'mine.secret')).mode & 0o777, 0o600);
  // a key given in the environment: no second one is made
  await assert.rejects(bench(t).run('--new'), /PRACTICE_EVM_SECRET is set/);
});

test('--status: the address, what it holds and allows, and how many transfers are left; nothing is sent', async (t) => {
  const b = bench(t, { base: { usdc6: 42_500_000n, allowance6: 9_999_000_000n, ethWei: 50_000_000_000_000_000n } });
  const s = await b.run('--status');
  assert.deepEqual([s.address, s.usdc6, s.left.left], [WALLET, 42_500_000n, 42n]);
  const text = b.lines.join('\n');
  assert.match(text, new RegExp(`^practice wallet ${WALLET} on Base Sepolia\nETH +0\\.05 \\(gas for about \\d+ transfers\\)\nUSDC +42\\.5\nallowance +9999 USDC to Circle's TokenMessengerV2\ntransfers left +42$`));
  assert.equal(b.base.count('eth_sendRawTransaction'), 0);
  // nothing in it yet: what to do
  const poor = bench(t, { base: { usdc6: 0n, allowance6: 0n, ethWei: 0n } });
  assert.equal((await poor.run('--status')).left.left, 0n);
  assert.match(poor.lines.join('\n'), /transfers left +0\nsend it Circle faucet USDC on Base Sepolia\nsend it test ETH on Base Sepolia\napprove once/);
  // gas prices unread: the rest is still shown
  const b2 = bench(t);
  b2.base.everywhere(({ method }) => (method === 'eth_getBlockByNumber' ? new Response('', { status: 503 }) : undefined));
  assert.equal((await b2.run('--status')).left.left, 100n);
  assert.match(b2.lines.join('\n'), /gas prices could not be read[^]*\(gas not counted\)/);
  // gas above the relayer's cap
  const dear = bench(t, { base: { baseFee: 1_500_000_000n } });
  await dear.run('--status');
  assert.match(dear.lines.join('\n'), /gas is dear now: a transfer would allow 3\.001 gwei, and none is made above 2 gwei/);
  // no key: how to make one, without naming a path that was typed
  await assert.rejects(bench(t, { env: {} }).run('--status'), /ENOENT\); --new makes \.testnet\/practice-evm\.secret/);
  await assert.rejects(bench(t, { env: { PRACTICE_EVM_SECRET_FILE: SECRET } }).run('--status'), /PRACTICE_EVM_SECRET_FILE/);
});

test('transfersLeft: the least of USDC, allowance and gas', () => {
  const fees = { baseFee: 5_000_000n, maxPriorityFeePerGas: 1_000_000n, maxFeePerGas: 20_000_000n };
  const at = (o) => transfersLeft({ usdc6: 5_900_000n, allowance6: 100_000_000n, ethWei: 10n ** 17n, ...o }, fees);
  assert.equal(at({}).left, 5n);
  assert.equal(at({ allowance6: 2_000_000n }).left, 2n);
  const held = 160_000n * 20_000_000n + 10_000_000_000_000n; // what one burn must find in the account
  assert.deepEqual([at({ ethWei: held - 1n }).left, at({ ethWei: held }).left, at({ ethWei: held + 160_000n * 6_000_000n }).left], [0n, 1n, 2n]);
  assert.equal(transfersLeft({ usdc6: 3_000_000n, allowance6: 9_000_000n, ethWei: 0n }).left, 3n);
});

test('--approve: one transaction on the USDC contract for Circle\'s TokenMessengerV2; a second run sends nothing', async (t) => {
  const b = bench(t, { base: { allowance6: 0n } });
  const r = await b.run('--approve');
  assert.equal(r.sent, true);
  const txs = [...new Set(b.base.delivered.map((d) => d.raw))].map(decodeTx);
  assert.equal(txs.length, 1);
  const [tx] = txs;
  assert.deepEqual([tx.hash, tx.to, tx.value, tx.chainId, tx.nonce, tx.gasLimit], [r.hash, BASE_SEPOLIA_USDC, 0n, 84_532n, 5n, 68_750n]);
  assert.equal(tx.data, encodeCall('approve(address,uint256)', [addressWord(TOKEN_MESSENGER_V2), BigInt(APPROVE_USDC) * 1_000_000n]));
  assert.equal(b.base.st.allowance6, 10_000_000_000n);
  assert.ok(b.lines.includes(`https://sepolia.basescan.org/tx/${r.hash}`) && b.lines.at(-1) === 'approved');
  const sent = b.base.delivered.length;
  assert.deepEqual(await b.run('--approve'), { address: WALLET, sent: false });
  // some of it used since: still enough for what the wallet holds
  b.base.st.allowance6 -= 40_000_000n;
  assert.equal((await b.run('--approve')).sent, false);
  assert.equal(b.base.delivered.length, sent);
  // an amount asked for is that amount
  assert.equal((await b.run('--approve', '20000.5')).sent, true);
  assert.equal(b.base.st.allowance6, 20_000_500_000n);
  assert.equal((await b.run('--approve', '20000.5')).sent, false);
});

test('--approve: lost answers and a node that is down: the same bytes until it is mined', async (t) => {
  const b = bench(t, { base: { allowance6: 0n } });
  let lost = 4;
  b.base.everywhere(async ({ host, method, deliver }) => {
    if (method !== 'eth_sendRawTransaction' || lost-- <= 0) return undefined;
    if (host === H1) deliver();
    throw dropped();
  });
  assert.equal((await b.run('--approve')).sent, true);
  assert.equal(new Set(b.base.delivered.map((d) => d.raw)).size, 1);
  assert.equal(b.base.st.allowance6, 10_000_000_000n);
});

test('--approve: never mined, reverted, no ETH, dear gas or no node: said so, and not called approved', async (t) => {
  let b = bench(t, { base: { allowance6: 0n }, auto: false });
  await assert.rejects(b.run('--approve'), /not seen mined in 60 s and may still be/);
  assert.ok(b.now() >= BROADCAST_MS && b.now() <= BROADCAST_MS + 4_000);
  assert.equal(new Set(b.base.delivered.map((d) => d.raw)).size, 1);
  b = bench(t, { base: { allowance6: 0n } });
  b.base.everywhere(({ method, params }) => (method === 'eth_getTransactionReceipt' ? b.base.reply({ result: { transactionHash: params[0], status: '0x0' } }) : undefined));
  await assert.rejects(b.run('--approve'), /the approval reverted/);
  for (const [base, why] of [[{ ethWei: 10_000_000_000_000n }, /too little test ETH/], [{ baseFee: 1_000_000_000n }, /above 2 gwei now: nothing sent/]]) {
    b = bench(t, { base: { allowance6: 0n, ...base } });
    await assert.rejects(b.run('--approve'), why);
    assert.equal(b.base.delivered.length, 0);
  }
  b = bench(t);
  b.base.everywhere(() => {
    throw dropped();
  });
  await assert.rejects(b.run('--approve'), /no Base Sepolia node answered/);
});

test('anything else is refused before a key is read or a node is asked, and never repeated (a key pasted by mistake)', async (t) => {
  const b = bench(t);
  for (const argv of [[], ['--new', '--status'], ['--status', SECRET], ['--new', SECRET], [`--${SECRET}`], [SECRET], ['--approve', '1', '2']]) await assert.rejects(b.run(...argv), /^Error: usage: node scripts\/practice-wallet\.mjs --new \| --status \| --approve \[USDC\]$/);
  for (const amount of ['0', '0.5', '1e6', '-1', '1.0000001', 'all', SECRET, '']) await assert.rejects(b.run('--approve', ...(amount.startsWith('-') ? ['--', amount] : [amount])), /a number of USDC, at least 1/);
  assert.equal(b.base.calls.length, 0);
  assert.deepEqual([usdc6From('1'), usdc6From('2.5'), usdc6From('10000')], [1_000_000n, 2_500_000n, 10_000_000_000n]);
  // from the shell: the message alone, exit code 1
  writeFileSync(join(b.root, 'bad.secret'), 'not a key 4c4c4c');
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts/practice-wallet.mjs'), '--status'], { env: { PATH: process.env.PATH, PRACTICE_EVM_SECRET_FILE: join(b.root, 'bad.secret') }, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.equal(r.stderr, 'practice-wallet: the file PRACTICE_EVM_SECRET_FILE names does not hold a valid EVM private key (32 bytes of hex)\n');
  assert.equal(r.stdout, '');
});
