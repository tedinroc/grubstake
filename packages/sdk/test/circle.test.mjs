// Circle's contract errors live in the SDK (packages/sdk/src/circle.mjs) so every refusal from
// Circle's side of a landing reads with its name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CIRCLE_ERRORS, CIRCLE_HINTS, circleErrorName } from '../src/circle.mjs';
import { LAND_ERRORS, SAC_ERRORS, CIRCLE_ERRORS as FROM_LAND, decodeContractError } from '../src/land.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));

test('the codes a landing meets on the real Circle path, by name', () => {
  assert.equal(CIRCLE_ERRORS[6002], 'SignerNotAttester'); // R5: one attestation byte flipped
  assert.equal(CIRCLE_ERRORS[6908], 'NonceAlreadyUsed'); // R3: the same message after it landed
  assert.equal(CIRCLE_ERRORS[7117], 'MessageExpired'); // a Fast transfer past its expirationBlock
  assert.equal(CIRCLE_ERRORS[6906], 'InvalidDestinationCaller');
  assert.equal(CIRCLE_ERRORS[7113], 'FeeEqualsOrExceedsAmount');
  assert.equal(CIRCLE_ERRORS[7301], 'InvalidMintRecipient');
  assert.equal(CIRCLE_ERRORS[7313], 'InvalidHookVersion');
  assert.equal(CIRCLE_ERRORS[7314], 'NoTokensMinted');
  assert.equal(CIRCLE_ERRORS[1000], 'EnforcedPause');
  assert.equal(circleErrorName(7117), 'MessageExpired');
  assert.equal(circleErrorName(7), null);
  assert.equal(FROM_LAND, CIRCLE_ERRORS); // land.mjs re-exports the same table
  assert.ok(Object.isFrozen(CIRCLE_ERRORS) && Object.isFrozen(CIRCLE_HINTS));
  assert.match(CIRCLE_HINTS[7117], /POST \/v2\/reattest\/\{nonce\}/);
});

test('Circle codes never collide with the landing contract or the Stellar Asset Contract', () => {
  for (const code of Object.keys(CIRCLE_ERRORS).map(Number)) {
    assert.ok(code >= 1000, code);
    assert.equal(LAND_ERRORS[code], undefined, code);
    assert.equal(SAC_ERRORS[code], undefined, code);
  }
  assert.equal(Object.keys(CIRCLE_ERRORS).length, 85); // 2 + 14 + 1 + 10 + 14 + 25 + 19, the enums listed in circle.mjs
});

test('the names agree with what the real Circle refusals on testnet were recorded as (circle-testnet-2)', () => {
  const ev = JSON.parse(readFileSync(`${root}docs/evidence/circle-testnet-2/evidence.json`, 'utf8'));
  let checked = 0;
  for (const step of Object.values(ev.steps)) {
    const code = step.reason?.error?.contract;
    if (typeof code === 'number' && code >= 1000) {
      assert.equal(CIRCLE_ERRORS[code], step.reason.name, `#${code}`);
      checked++;
    }
  }
  assert.equal(checked, 2); // R5 SignerNotAttester, R3 NonceAlreadyUsed
});

test('decodeContractError names a Circle error passed up through the landing frame', () => {
  const d = decodeContractError('HostError: Error(Contract, #7117)\n\nEvent log (newest first): ...');
  assert.deepEqual([d.contractCode, d.name, d.sacName, d.circleName], [7117, null, null, 'MessageExpired']);
  assert.match(d.hint, /re-attest/);
  assert.equal(decodeContractError('HostError: Error(Contract, #6908)').circleName, 'NonceAlreadyUsed');
  assert.equal(decodeContractError('HostError: Error(Contract, #107)').circleName, null);
});

test('scripts/evidence.mjs uses the SDK table instead of its own copy', () => {
  const src = readFileSync(`${root}scripts/evidence.mjs`, 'utf8');
  assert.ok(!/const CIRCLE_ERRORS\s*=/.test(src));
  assert.match(src, /import \{\s*CIRCLE_ERRORS,[\s\S]*?\} from '\.\.\/packages\/sdk\/src\/land\.mjs'/);
});
