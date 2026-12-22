#!/usr/bin/env node
// One real Circle landing on testnet through a running relayer, driven by the page's own flow
// (packages/sdk/src/page.mjs landFlow, against the pin that relayer serves). The message, Circle's attestation
// and the recipient's key come from burn-and-attest.mjs; the key signs in this process, the role the page's tab
// plays, and is never printed. The recipient sets two limits before it sees a quote: the least it must keep and
// the most the fee may be. A quote outside them is refused before anything is signed.
//
//   npm run demo &                                                 # or npm run relayer
//   node apps/relayer/e2e-circle.mjs <name> [--min-keep N] [--max-fee N] [--url http://127.0.0.1:8787]
//
// Reads .testnet/<name>.{msg,att,secret}; writes .testnet/<name>.landing.json. A second run cannot land twice:
// Circle's nonce is spent.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Keypair } from '@stellar/stellar-sdk';
import { circleMessageFor, landFlow, relayerApi } from '../../packages/sdk/src/page.mjs';
import { decimal7, receiptAmount } from '../../packages/sdk/src/receipt.mjs';

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: { url: { type: 'string', default: 'http://127.0.0.1:8787' }, 'min-keep': { type: 'string' }, 'max-fee': { type: 'string' } },
});
const [name] = positionals;
if (!/^[a-z0-9-]+$/.test(name ?? '') || positionals.length > 1) throw new Error('usage: e2e-circle.mjs <name> [--min-keep N] [--max-fee N] [--url URL]');
const out = `.testnet/${name}.landing.json`;
if (existsSync(out)) throw new Error(`${out} already records a landing`);
const file = (ext) => readFileSync(`.testnet/${name}.${ext}`, 'utf8').trim().replace(/^0x/, '');
const log = (...m) => console.error(new Date().toISOString().slice(11, 19), ...m);
const json = (v) => `${JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? String(x) : x), 2)}\n`;

const base = opt.url.replace(/\/$/, '');
const api = relayerApi({ base });
const pinText = await (await fetch(`${base}/deployment.mjs`)).text(); // a module without imports, as the page loads it
const { PINNED } = await import(`data:text/javascript;base64,${Buffer.from(pinText).toString('base64')}`);
const config = await api('/api/config');
if (config.network !== 'testnet' || PINNED.network !== 'testnet') throw new Error('testnet only');

const kp = Keypair.fromSecret(file('secret'));
const recipient = kp.publicKey();
const before = await api(`/api/account/${recipient}`);
log(`recipient ${recipient}: ${before.exists ? 'has an account' : 'no account (Horizon 404)'}`);
const m = circleMessageFor({ messageHex: file('msg'), attestationHex: file('att'), recipient, pinned: PINNED });
const limits = {
  ...(opt['min-keep'] ? { minNet7: receiptAmount(opt['min-keep']) } : {}),
  ...(opt['max-fee'] ? { maxFee7: receiptAmount(opt['max-fee']) } : {}),
};

const rounds = [];
const result = await landFlow({
  m,
  config,
  kp,
  pinned: PINNED,
  api,
  limits,
  confirm: async (d) => {
    log(`re-quoted: ${d.text}`);
    return true;
  },
  ui: {
    quoted: (p) => log(`quoted: fee ${decimal7(BigInt(p.terms.fee7))}, network fee ${p.terms.breakdown.networkFeeStroops} stroops (${p.terms.breakdown.networkFeeParts?.basis})`),
    signed: (p, s, price) => {
      log(`signed: ${price.note}; ${s.feeCheck.note}`);
      rounds.push({ terms: p.terms, validUntilLedger: p.validUntilLedger, latestLedger: p.latestLedger, feeCheck: s.feeCheck, market7: price.market7 });
    },
    lowered: (d) => log(`re-quoted lower: ${d.text}`),
  },
});
if (result.stopped) throw new Error('stopped before landing; nothing was sent');
const { hash, ledger, landed } = result.landed;
log(`landed ${hash} in ledger ${ledger}`);
const record = {
  hash,
  ledger,
  landed,
  recipient,
  recipientExistedBefore: before.exists,
  relayer: PINNED.instances.circle.relayer,
  contract: PINNED.instances.circle.contract,
  forwarder: PINNED.instances.circle.forwarder,
  limits,
  feePolicy: config.feePolicy,
  signatures: result.rounds.length,
  rounds,
  landedAt: new Date().toISOString(),
};
writeFileSync(out, json(record));
process.stdout.write(json(record));
