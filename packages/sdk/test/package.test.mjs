// The SDK's own manifest: what a consumer can import, checked through the package's name as a consumer writes it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const at = (path) => new URL(path, import.meta.url);
const read = (path) => JSON.parse(readFileSync(at(path), 'utf8'));
const pkg = read('../package.json');
const root = read('../../../package.json');

test('every module in src is exported under its own name, and imports by it', async () => {
  const modules = readdirSync(at('../src')).filter((f) => f.endsWith('.mjs')).map((f) => f.slice(0, -4)).sort();
  assert.deepEqual(Object.keys(pkg.exports).sort(), ['.', ...modules.map((m) => `./${m}`)].sort());
  for (const m of modules) {
    assert.equal(pkg.exports[`./${m}`], `./src/${m}.mjs`);
    const byName = await import(`grubstake-sdk/${m}`);
    assert.ok(Object.keys(byName).length > 0, m);
    assert.equal(byName, await import(`../src/${m}.mjs`)); // the same module, not a second copy
  }
  assert.equal(typeof (await import('grubstake-sdk')).receiveWithWallet, 'function');
});

test('the manifest: the Stellar SDK version this repository pins, only src in the package, and the same licence', () => {
  assert.deepEqual(pkg.peerDependencies, { '@stellar/stellar-sdk': root.dependencies['@stellar/stellar-sdk'] });
  assert.deepEqual([pkg.type, pkg.license, pkg.files], ['module', 'MIT', ['src']]);
  assert.deepEqual(pkg.engines, root.engines);
  assert.equal(readFileSync(at('../LICENSE'), 'utf8'), readFileSync(at('../../../LICENSE'), 'utf8'));
  // no module reaches outside src, or for a package that is not declared
  for (const f of readdirSync(at('../src'))) {
    for (const [, from] of readFileSync(at(`../src/${f}`), 'utf8').matchAll(/^(?:import|export)[^;]*? from '([^']+)'/gms)) {
      assert.match(from, /^(?:\.\/[a-z-]+\.mjs|@stellar\/stellar-sdk)$/, `${f} imports ${from}`);
    }
  }
});
