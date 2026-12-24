// The SDK's own manifest: what a consumer can import, checked through the package's name as a consumer writes it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

const at = (path) => new URL(path, import.meta.url);
const read = (path) => JSON.parse(readFileSync(at(path), 'utf8'));
const pkg = read('../package.json');
const root = read('../../../package.json');
const modules = readdirSync(at('../src')).filter((f) => f.endsWith('.mjs')).map((f) => f.slice(0, -4)).sort();

/** The entry of module `m`: its file, and its declarations when it has some. */
const entry = (m) => (existsSync(at(`../types/${m}.d.ts`)) ? { types: `./types/${m}.d.ts`, default: `./src/${m}.mjs` } : `./src/${m}.mjs`);

test('every module in src is exported under its own name, with its types, and imports by it', async () => {
  assert.deepEqual(pkg.exports, { '.': entry('deposit-wallet'), ...Object.fromEntries(modules.map((m) => [`./${m}`, entry(m)])) });
  for (const m of modules) {
    const byName = await import(`grubstake-sdk/${m}`);
    assert.ok(Object.keys(byName).length > 0, m);
    assert.equal(byName, await import(`../src/${m}.mjs`)); // the same module, not a second copy
  }
  assert.equal(typeof (await import('grubstake-sdk')).receiveWithWallet, 'function');
});

test('the manifest: the Stellar SDK from the version this repository pins, src and types in the package, and the same licence', () => {
  // the lowest version a consumer may bring is the one every test here runs with
  assert.deepEqual(pkg.peerDependencies, { '@stellar/stellar-sdk': `^${root.dependencies['@stellar/stellar-sdk']}` });
  assert.deepEqual([pkg.type, pkg.license, pkg.files], ['module', 'MIT', ['src', 'types']]);
  assert.deepEqual(pkg.engines, root.engines);
  assert.equal(readFileSync(at('../LICENSE'), 'utf8'), readFileSync(at('../../../LICENSE'), 'utf8'));
  // no module reaches outside src, or for a package that is not declared
  for (const f of readdirSync(at('../src'))) {
    for (const [, from] of readFileSync(at(`../src/${f}`), 'utf8').matchAll(/^(?:import|export)[^;]*? from '([^']+)'/gms)) {
      assert.match(from, /^(?:\.\/[a-z-]+\.mjs|@stellar\/stellar-sdk)$/, `${f} imports ${from}`);
    }
  }
});
