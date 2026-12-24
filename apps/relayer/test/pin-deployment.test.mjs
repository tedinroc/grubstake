// scripts/pin-deployment.mjs: the deployment the wallet page trusts is generated from
// deployments/testnet.json, and --check (run by scripts/verify.sh and CI) catches a stale copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { StrKey } from '@stellar/stellar-sdk';
import { DEFAULT_DEPLOYMENTS, DEFAULT_OUT, SDK_OUT, pinnedFromDeployments, renderPinned } from '../../../scripts/pin-deployment.mjs';
import { PINNED } from '../../web/deployment.mjs';

const SCRIPT = new URL('../../../scripts/pin-deployment.mjs', import.meta.url).pathname;
const REAL = JSON.parse(readFileSync(DEFAULT_DEPLOYMENTS, 'utf8'));
const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

test('the two committed copies, the page\'s and the SDK\'s, are what the script renders from deployments/testnet.json', () => {
  for (const f of [DEFAULT_OUT, SDK_OUT]) assert.equal(readFileSync(f, 'utf8'), renderPinned(REAL));
  const r = run(['--check']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^apps\/web\/deployment\.mjs matches deployments\/testnet\.json\npackages\/sdk\/src\/testnet\.mjs matches deployments\/testnet\.json\n$/);
  assert.ok(!r.stdout.includes('/Users/') && !r.stderr.includes('/Users/')); // no local paths printed
});

test('the pinned values are the deployment ones, and the forwarder id is derived, not typed in', () => {
  const p = pinnedFromDeployments(REAL);
  assert.deepEqual(p, JSON.parse(JSON.stringify(PINNED)));
  assert.equal(p.networkPassphrase, 'Test SDF Network ; September 2015');
  assert.deepEqual(
    [p.instances.circle.contract, p.instances.circle.token, p.instances.circle.forwarder],
    [REAL.landing.contract, REAL.landing.usdc_sac, REAL.landing.forwarder],
  );
  assert.deepEqual(
    [p.instances.rehearsal.contract, p.instances.rehearsal.token, p.instances.rehearsal.forwarder],
    [REAL.mock_rehearsal.contract, REAL.mock_rehearsal.test_token_sac, REAL.mock_rehearsal.mock_forwarder],
  );
  assert.equal(p.instances.circle.forwarderHex, '3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e');
  // the relayer whose public landings the page reads to bound the network fee (and whose config must name it)
  assert.equal(p.relayer, REAL.relayer);
  assert.match(p.relayer, /^G[A-Z2-7]{55}$/);
  assert.equal(renderPinned(REAL), renderPinned(JSON.parse(JSON.stringify(REAL)))); // deterministic
});

test('--check fails on a stale or missing copy; a run rewrites it; bad deployments are refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pin-'));
  try {
    const dep = join(dir, 'testnet.json');
    const out = join(dir, 'deployment.mjs');
    writeFileSync(dep, JSON.stringify(REAL));
    let r = run(['--check', '--deployments', dep, '--out', out]);
    assert.equal(r.status, 1); // missing
    assert.match(r.stderr, /is stale/);
    assert.equal(run(['--deployments', dep, '--out', out]).status, 0);
    assert.equal(run(['--check', '--deployments', dep, '--out', out]).status, 0);
    // the deployment moves on (a redeployed Circle-bound instance): the copy is stale
    const moved = { ...REAL, landing: { ...REAL.landing, contract: REAL.mock_rehearsal.contract } };
    writeFileSync(dep, JSON.stringify(moved));
    r = run(['--check', '--deployments', dep, '--out', out]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /is stale: run node scripts\/pin-deployment\.mjs/);
    // a forwarder that is not a contract id: refused, nothing written
    writeFileSync(dep, JSON.stringify({ ...REAL, landing: { ...REAL.landing, forwarder: 'GABC' } }));
    const before = readFileSync(out, 'utf8');
    r = run(['--deployments', dep, '--out', out]);
    assert.equal(r.status, 2);
    assert.equal(readFileSync(out, 'utf8'), before);
    // a relayer that is not an account address: refused, nothing written
    for (const relayer of [undefined, REAL.landing.contract, 'GABC']) {
      writeFileSync(dep, JSON.stringify({ ...REAL, relayer }));
      r = run(['--deployments', dep, '--out', out]);
      assert.equal(r.status, 2, String(relayer));
      assert.match(r.stderr, /relayer is not a G\.\.\. account address/);
      assert.equal(readFileSync(out, 'utf8'), before);
    }
    // another relayer: the copy is stale
    writeFileSync(dep, JSON.stringify(REAL));
    assert.equal(run(['--deployments', dep, '--out', out]).status, 0);
    writeFileSync(dep, JSON.stringify({ ...REAL, relayer: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7' }));
    r = run(['--check', '--deployments', dep, '--out', out]);
    assert.equal(r.status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sign_first: its contracts are pinned as signFirst, null while the deployment names none; what is no contract id is refused, nothing written', async () => {
  const id = (n) => StrKey.encodeContract(new Uint8Array(32).fill(n));
  const pinOf = (sign_first) => pinnedFromDeployments({ ...REAL, sign_first }).signFirst;
  assert.deepEqual(pinOf({ wasm_sha256: 'x', circle: { contract: id(8) }, rehearsal: { contract: id(9) } }), { circle: id(8), rehearsal: id(9) });
  assert.deepEqual(pinOf({ rehearsal: { contract: id(9) } }), { circle: null, rehearsal: id(9) });
  for (const none of [undefined, null, {}, { circle: { contract: null }, rehearsal: { contract: null } }, { circle: {}, rehearsal: null }]) assert.equal(pinOf(none), null);
  for (const bad of ['GABC', '', 7, id(8).toLowerCase(), REAL.relayer, `${id(8)} `]) assert.throws(() => pinOf({ circle: { contract: bad } }), /sign_first\.circle\.contract is not a C\.\.\. contract id/);

  const dir = mkdtempSync(join(tmpdir(), 'pin-'));
  try {
    const [dep, out] = [join(dir, 'testnet.json'), join(dir, 'deployment.mjs')];
    const write = (sign_first) => writeFileSync(dep, JSON.stringify({ ...REAL, sign_first }));
    write({ circle: { contract: id(8) }, rehearsal: { contract: id(9) } });
    assert.equal(run(['--deployments', dep, '--out', out]).status, 0);
    const { PINNED: made } = await import(`data:text/javascript;base64,${readFileSync(out).toString('base64')}`);
    assert.deepEqual(made.signFirst, { circle: id(8), rehearsal: id(9) });
    assert.ok(Object.isFrozen(made.signFirst));
    // the rest is what it is without the feature
    assert.deepEqual({ ...made, signFirst: null }, JSON.parse(JSON.stringify({ ...pinnedFromDeployments({ ...REAL, sign_first: null }) })));
    const before = readFileSync(out, 'utf8');
    write({ circle: { contract: id(8) }, rehearsal: { contract: 'CABC' } });
    const r = run(['--deployments', dep, '--out', out]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /sign_first\.rehearsal\.contract is not/);
    assert.equal(readFileSync(out, 'utf8'), before);
    write({ circle: { contract: id(7) }, rehearsal: { contract: id(9) } }); // redeployed: the copy is stale
    assert.equal(run(['--check', '--deployments', dep, '--out', out]).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
