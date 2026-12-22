// node examples/wallet-first-receipt/index.mjs [--live] [--amount 14.70] [--min 14.40] [--bps 200]
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { PINNED } from '../../apps/web/deployment.mjs';
import { encodeG } from '../../packages/sdk/src/strkey.mjs';
import { receiptAmount, decimal7, percentText, readTestnetAccount } from '../../packages/sdk/src/receipt.mjs';
import { inspectBaseReceipt } from '../../scripts/probe/inspect.mjs';
import { decide } from './decide.mjs';

const read = (path) => readFileSync(new URL('../../docs/evidence/' + path, import.meta.url), 'utf8').trim();
const { values } = parseArgs({ options: {
  live: { type: 'boolean' }, stress: { type: 'boolean' }, amount: { type: 'string', default: '14.70' },
  min: { type: 'string', default: '14.40' }, bps: { type: 'string', default: '200' },
} });
if (!/^\d{1,5}$/.test(values.bps) || Number(values.bps) > 10000) throw new RangeError('Enter 0..10000 basis points.');
const arrival7 = receiptAmount(values.amount);
if (!arrival7 || arrival7 % 10n) throw new RangeError('Enter a positive post-Circle amount with at most six decimals.');
const minNet7 = receiptAmount(values.min);
const maxFeeBps = BigInt(values.bps);
const issuer = PINNED.instances.circle.asset.split(':')[1];
const recipient = JSON.parse(read('circle-testnet-1/evidence.json')).recipient;
const input = {
  recipient, issuer, arrival7, minNet7, maxFeeBps,
  providerReady: true, canAuthorize: true, // assumed for comparison, never inferred from a G address
  xlmUsd: values.stress ? '0.1116049' : '0.1111375',
  networkFeeStroops: values.stress ? 494_620_049n : 197_879n,
};

function show(label, patch) {
  const decision = decide({ ...input, ...patch });
  if (decision.route === 'stop') return console.log(label, 'STOP', decision.reason);
  if (decision.route === 'direct') return console.log(label, 'DIRECT candidate, no Grubstake charge.');
  console.log(label, 'REVIEW', decision.setup, '· XLM bought', decimal7(decision.xlmAdvance7));
  const { price } = decision;
  // the fee pays for the XLM too, and the recipient keeps that: only the rest is a cost
  console.log(' ', price.ok ? 'fits limits' : 'STOP ' + price.reason,
    '· fee signed', decimal7(price.fee7), '· USDC kept', price.fee7 > arrival7 ? 'none' : decimal7(price.net7),
    '· cost', decimal7(price.fee7 - price.advanceValue7));
}

console.log('Offline testnet illustration: the published fee at fixed prices. No row authorizes a burn.');
console.log('USDC after Circle', decimal7(arrival7), '· this wallet\'s own limits: keep at least', decimal7(minNet7) + ', sign a fee of at most', percentText(maxFeeBps) + '% of the arrival');
const funded = { account_id: recipient, num_sponsored: 0, num_sponsoring: 0, subentry_count: 0,
  balances: [{ asset_type: 'native', balance: '2.0000000', selling_liabilities: '0.0000000' }] };
const line = { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: issuer, is_authorized: true,
  balance: '0.0000000', limit: decimal7(arrival7), buying_liabilities: '0.0000000' };
const ready = { ...funded, subentry_count: 1, balances: [...funded.balances, line] };
show('New account', { account: null });
show('Funded, missing line', { account: funded });
show('Ready', { account: ready });
show('Reserved capacity', { account: { ...ready, balances: [...funded.balances, { ...line, buying_liabilities: '0.0000001' }] } });
show('Needs a signer', { account: null, canAuthorize: false });
show('Provider refuses', { account: null, providerReady: false });

console.log('\nArchived receipts at their original ledgers. No signatures checked or messages replayed.');
for (const id of ['flat', '1', 'web', '2', 'fast']) {
  const dir = 'circle-testnet-' + id + '/';
  const record = JSON.parse(read(dir + 'evidence.json'));
  const landed = record.landing ?? record.steps.ok ?? record.steps.c6;
  const receipt = inspectBaseReceipt({
    message: read(dir + 'message.hex'), recipient: record.recipient, ledger: landed.ledger,
    expectedNonce: record.cctp_nonce ?? record.message.cctp_nonce,
  });
  console.log(landed.hash.slice(0, 8), '· post-Circle', decimal7(receipt.arrival7), 'USDC');
}

if (values.live) {
  // Public test fixtures only. No secrets, keys, or signing. The account states can change.
  console.log('\nRead-only Horizon testnet lookups with the same hypothetical prices. No key control implied.');
  const prior = JSON.parse(read('rehearsal-mock/tx-552d62f73345b73b723c5072947991ee8d441e59eec33938c77468b7e9c7cfeb.json'));
  for (const address of [encodeG(new Uint8Array(32).fill(190)),
    prior.horizon.effects.find((item) => item.type === 'account_created').account, recipient]) {
    try {
      const account = await readTestnetAccount(address);
      show(address.slice(0, 8), { recipient: address, account });
    } catch (error) {
      console.error(address.slice(0, 8), 'STOP', error.message);
      process.exitCode = 1;
    }
  }
}
