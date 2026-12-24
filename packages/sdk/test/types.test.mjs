// types/*.d.ts are written by hand, so they are held to the code: every declared name exists, the refusal codes are the
// ones the code throws, and the README's snippets type-check as a TypeScript project would see it. That last test needs
// a TypeScript package: this repository does not install one, so it is skipped unless `typescript` can be found or
// TYPESCRIPT_DIR names the directory of one (node_modules/typescript of any project).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SDK = fileURLToPath(new URL('..', import.meta.url));
const ROOT = resolve(SDK, '../..');
const typed = readdirSync(join(SDK, 'types')).map((f) => f.replace(/\.d\.ts$/, ''));
const types = (m) => readFileSync(join(SDK, 'types', `${m}.d.ts`), 'utf8');
const source = (m) => readFileSync(join(SDK, 'src', `${m}.mjs`), 'utf8');

/** Modules whose declarations leave names out on purpose: page words the demo page, wallet and message hold its inner checks. */
const PARTIAL = ['message', 'page', 'wallet', 'wallet-signer'];

test('every declared function, class and constant exists, and no export of a wholly declared module is missing', async () => {
  for (const m of typed) {
    const real = await import(`../src/${m}.mjs`);
    const declared = [...types(m).matchAll(/^export (function|class|const) (\w+)/gm)].map(([, kind, name]) => [name, kind]);
    for (const [, names] of types(m).matchAll(/^export \{([^}]+)\}/gm)) declared.push(...names.split(',').map((n) => [n.trim(), 'const']));
    assert.ok(declared.length > 0, m);
    for (const [name, kind] of declared) {
      assert.ok(name in real, `${m} has no ${name}`);
      assert.equal(typeof real[name] === 'function', kind !== 'const', `${m}.${name}`);
    }
    if (!PARTIAL.includes(m)) assert.deepEqual(declared.map(([n]) => n).sort(), Object.keys(real).sort(), m);
  }
});

test('the constants in the declarations are the real ones', async () => {
  for (const m of typed) {
    const real = await import(`../src/${m}.mjs`);
    for (const [, name, value] of types(m).matchAll(/^export const (\w+): (\d+n?);/gm)) assert.equal(real[name], value.endsWith('n') ? BigInt(value.slice(0, -1)) : Number(value), name);
  }
});

const union = (text, name) => {
  const body = new RegExp(`export type ${name} =([^;]*);`).exec(text)[1].replace(/\/\/.*$/gm, '');
  return [...body.matchAll(/'(\w+)'/g)].map(([, code]) => code).sort();
};
const codesIn = (modules, patterns) => [...new Set(modules.flatMap((m) => patterns.flatMap((p) => [...source(m).matchAll(p)].map(([, code]) => code))))].sort();

test('the refusal codes are the ones the code throws', () => {
  const thrown = codesIn(['deposit-wallet', 'offer', 'page', 'wallet', 'wallet-signer'], [/(?:new WalletRefusal|\bstop)\(\s*'(\w+)'/g, /action: 'refuse',\s*code: '(\w+)'/g, /replyBefore\([^'+]*'(\w+)'/g]);
  // status() in deposit-wallet.mjs names its two by what did not answer
  const timeouts = [...source('deposit-wallet').matchAll(/status\('(\w+)'/g)].map(([, kind]) => `${kind}Timeout`);
  assert.ok(thrown.length > 35 && timeouts.length === 2);
  assert.deepEqual(union(types('wallet'), 'RefusalCode'), [...new Set([...thrown, ...timeouts])].sort());

  assert.deepEqual(union(types('offer'), 'OfferErrorCode'), codesIn(['offer'], [/\bno\('(\w+)'/g]));
  assert.deepEqual(union(types('receipt'), 'LimitReason'), codesIn(['receipt'], [/reason = '(\w+)'/g]));
  assert.deepEqual(union(types('receipt'), 'StopReason'), codesIn(['receipt'], [/\bstop\('(\w+)'\)/g]));
  assert.deepEqual(union(types('message'), 'MessageErrorCode'), codesIn(['message', 'page'], [/new MessageError\(\s*'(\w+)'/g]));
});

/** The TypeScript package to check with, or null. */
function typescript() {
  const dir = process.env.TYPESCRIPT_DIR;
  if (dir) return createRequire(join(resolve(dir), 'package.json'))('./lib/typescript.js');
  try {
    return createRequire(import.meta.url)('typescript');
  } catch {
    return null;
  }
}
const ts = typescript();

/** What the README leaves to the integration. */
const YOURS = `
import type { AuthEntryWallet, Receipt, Transfer } from 'grubstake-sdk';
declare const recipient: string;
declare const wallet: AuthEntryWallet;
declare const RELAYER_URL: string;
declare function approveUsdc(a: { token: string; spender: string; amount6: bigint }): Promise<void>;
declare function sendTransaction(t: { to: \`0x\${string}\`; data: \`0x\${string}\` }): Promise<string>;
declare function offersRoute(t: Transfer): Promise<boolean>;
declare function showAndConfirm(r: Receipt): Promise<boolean>;
`;

/** The same for its second snippet (sign first), which runs inside a function of the integration's: it can end early. */
const YOURS_FIRST = `
import type { Offer, OfferReceipt } from 'grubstake-sdk/offer';
import type { RecipientSigner } from 'grubstake-sdk/wallet-signer';
declare const recipient: string;
declare const signer: RecipientSigner;
declare const RELAYER_URL: string;
declare function showAndConfirm(r: OfferReceipt): Promise<boolean>;
declare function save(o: Offer): Promise<void>;
declare function burnFor(g: string): Promise<string>;
`;
const signFirstSnippet = (code) => {
  const imports = code.match(/^import .*$/gm).join('\n');
  return `${imports}\n${YOURS_FIRST}\nexport async function signFirst() {\n${code.replace(/^import .*$/gm, '')}\nreturn { id, state, landingTx, reason };\n}\n// @ts-expect-error an amount is a bigint or a decimal string\naskOffer({ api: relayerApi(), config: {}, pinned: PINNED, instance: 'circle', recipient, minArrival7: 5 });\n`;
};

/** Every use here must be what its comment says: an error where one is expected, none elsewhere. */
const USES = `
import * as varial from '@stellar/varial-sdk';
import { WalletRefusal, walletLimits, type RefusalCode } from 'grubstake-sdk/wallet';
import { connectWallet, walletSigner } from 'grubstake-sdk/wallet-signer';
import { landFlow, rehearsalMessageFor } from 'grubstake-sdk/page';
import { netReceipt, receiptAmount } from 'grubstake-sdk/receipt';

// Varial's client is a wallet as it is
const address: string = await connectWallet(varial);
const kp = walletSigner({ wallet: varial, address });
const api = relayerApi();
const m = rehearsalMessageFor(await api('/api/rehearsal/message', { recipient: address }), address, { amount6: 1n });
const outcome = await landFlow({ m, config: await api('/api/config'), kp, pinned: PINNED, api, confirm: () => false });
if (outcome.landed) outcome.landed.hash.length;
else outcome.text.length;

if (route.route === 'stop') { const why: string = route.reason; void why; }
if (route.route === 'direct') { const room: bigint = route.room7; void room; }
const kept: bigint = netReceipt({ arrival7: receiptAmount('25'), fee7: 1n }).net7;
try { walletLimits({}); } catch (e) { if (e instanceof WalletRefusal) { const code: RefusalCode = e.code; void code; } }

// @ts-expect-error a misspelt limit
walletLimits({ maxFee: 1n });
// @ts-expect-error a number is not an amount
walletLimits({ maxFee7: 5 });
// @ts-expect-error the burn needs its token
burnCalldata({ recipient, forwarderHex, amount6: 1n, maxFee6: 0n });
// @ts-expect-error no such code
new WalletRefusal('Nope', '');
// @ts-expect-error a wallet that cannot sign an authorization entry
walletSigner({ wallet: { getAddress: varial.getAddress, getNetwork: varial.getNetwork }, address });
// @ts-expect-error what arrives is arrival7
const checks = (t: Transfer) => t.amount6 > 0n;
export { kept, checks };
`;

test("the README's snippets and the declared API type-check", { skip: ts ? false : 'no typescript package here; set TYPESCRIPT_DIR to one' }, () => {
  const snippets = [...readFileSync(join(SDK, 'README.md'), 'utf8').matchAll(/^```js\n([\s\S]*?)^```$/gm)].map(([, code]) => code);
  assert.equal(snippets.length, 2);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sdk-types-')));
  try {
    mkdirSync(join(dir, 'node_modules'));
    symlinkSync(SDK, join(dir, 'node_modules/grubstake-sdk'));
    symlinkSync(join(ROOT, 'node_modules/@stellar'), join(dir, 'node_modules/@stellar'));
    writeFileSync(join(dir, 'package.json'), '{ "type": "module" }');
    writeFileSync(join(dir, 'readme.ts'), snippets[0] + YOURS + 'export { route, landed };\n');
    writeFileSync(join(dir, 'uses.ts'), snippets[0] + YOURS + USES);
    writeFileSync(join(dir, 'first.ts'), signFirstSnippet(snippets[1]));
    // the declarations themselves are checked too (no skipLibCheck for them): listed as roots of the program
    const program = ts.createProgram([join(dir, 'readme.ts'), join(dir, 'uses.ts'), join(dir, 'first.ts'), ...typed.map((m) => join(SDK, 'types', `${m}.d.ts`))], {
      strict: true, noEmit: true, exactOptionalPropertyTypes: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
      lib: ['lib.es2023.d.ts', 'lib.dom.d.ts'], types: [],
    });
    const mine = (d) => !d.file || !/node_modules\/@stellar\//.test(d.file.fileName);
    const said = ts.getPreEmitDiagnostics(program).filter(mine).map((d) => {
      const at = d.file ? `${d.file.fileName.split('/').pop()}:${d.file.getLineAndCharacterOfPosition(d.start).line + 1} ` : '';
      return at + ts.flattenDiagnosticMessageText(d.messageText, ' ');
    });
    assert.deepEqual(said, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
