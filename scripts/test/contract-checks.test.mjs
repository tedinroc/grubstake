// CI and `npm run verify` name the contracts one by one. A crate added to the workspace has to be added there too:
// linted, tested natively and as Wasm, and its committed Wasm hashed and compared with a fresh build.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

const at = (path) => new URL(`../../${path}`, import.meta.url);
const read = (path) => readFileSync(at(path), 'utf8');

const members = [...read('Cargo.toml').match(/^members = \[(.*)\]$/m)[1].matchAll(/"([^"]+)"/g)].map(([, dir]) => dir);
const crates = members.map((dir) => ({
  dir,
  name: read(`${dir}/Cargo.toml`).match(/^name = "(.+)"$/m)[1],
  tested: existsSync(at(`${dir}/src/test/mod.rs`)),
}));
const verify = read('scripts/verify.sh');
const ci = read('.github/workflows/ci.yml');

test('every contract crate is linted and tested, in CI and by npm run verify', () => {
  assert.deepEqual(crates.filter((c) => c.tested).map((c) => c.name), ['gangway', 'sign-first']);
  for (const [path, text, testRuns] of [['scripts/verify.sh', verify, 2], ['.github/workflows/ci.yml', ci, 3]]) {
    const packages = (line) => [...line.matchAll(/ -p (\S+)/g)].map(([, name]) => name).sort();
    const lint = text.split('\n').filter((line) => line.includes('cargo clippy --locked'));
    assert.equal(lint.length, 1, path);
    assert.deepEqual(packages(lint[0]), crates.map((c) => c.name).sort(), path);
    const runs = text.split('\n').filter((line) => line.includes('cargo test --locked'));
    assert.equal(runs.length, testRuns, path);
    for (const line of runs) assert.deepEqual(packages(line), crates.filter((c) => c.tested).map((c) => c.name).sort(), `${path}: ${line}`);
  }
});

test('every contract has its committed Wasm, which has the hash next to it, and CI compares it with the build', () => {
  const files = crates.map((c) => `${c.name.replaceAll('-', '_')}.wasm`).sort();
  assert.deepEqual(readdirSync(at('wasm')).sort(), files.flatMap((f) => [f, `${f}.sha256`]));
  for (const f of files) {
    const hash = createHash('sha256').update(readFileSync(at(`wasm/${f}`))).digest('hex');
    assert.equal(read(`wasm/${f}.sha256`), `${hash}  ${f}\n`);
    assert.ok(ci.includes(`cmp target/wasm32v1-none/release/${f} wasm/${f}\n`), f);
    assert.match(ci, new RegExp(`sha256sum -c .*\\b${f}\\.sha256`), f);
  }
});

test('wasm/gangway.wasm is still the file the present testnet contracts run', () => {
  const pinned = JSON.parse(read('deployments/testnet.json')).wasm_sha256;
  assert.match(pinned, /^[0-9a-f]{64}$/);
  assert.equal(read('wasm/gangway.wasm.sha256').split(' ')[0], pinned);
});

test('the mutation check covers every tested contract', () => {
  const mutants = read('scripts/mutants.py');
  const [, covered] = mutants.match(/^MUTANTS = \{(.*)\}$/m);
  assert.deepEqual([...covered.matchAll(/"([^"]+)":/g)].map(([, name]) => name), crates.filter((c) => c.tested).map((c) => c.name));
});
