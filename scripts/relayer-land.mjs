// Land one attested Circle message (from burn-and-attest.mjs or real-run.mjs) through the
// Circle-bound landing contract exactly as the relayer service prices and submits it, with the
// recipient's key signing locally in this process (the role the page's tab plays).
//
//   node scripts/relayer-land.mjs <name> [--simulate-only]
//
// Reads .testnet/<name>.{msg,att,secret} and .testnet/gw-relayer.secret; writes
// .testnet/<name>.landing.json. Never prints secrets. --simulate-only stops after the enforcing
// simulation of the signed landing and sends nothing.
// (The Fast landing of 2026-12-20 ran an earlier version with a raised network-fee ceiling, because
// the quote then came from the recording simulation alone; the quote now follows the relayer's recent
// landings, see quote.mjs.)
//
// The same steps as apps/relayer/server.mjs prepare + submit:
// - the recipient's account from Horizon (describeAccount: landingNeeded, quoteAdvance);
// - the XLM price from the relayer's price source (mainnet order-book midpoint, XLM_USD to override);
// - prepareLanding with the relayer's fee function: the network fee quoted from the relayer's recent
//   landings on Horizon (makeCostHistory: max(floor, 1.25 x recent cost, an eighth of this landing's
//   recording-simulation estimate), capped by that estimate), priced with quoteLanding (FEE_BPS, FEE_MIN7), refused with
//   ArrivalTooSmall when the arrival cannot cover it;
// - the recipient checks the terms with walletExpect (the page's checks: its own parse of the
//   message, the pinned deployment, the published formula, and the network-fee cap the page reads
//   from Horizon itself, networkFeeCheck) and signs only its own entry;
// - submitLanding with refreshSequence, maxFeeStroops = the quoted network fee, networkRetries
//   (an unconfirmed send is looked up by hash before the same envelope goes again); a landing the
//   network asks more for is re-quoted on what it asked (ceil(1.25 x the asked resource fee) plus the
//   inclusion fee and padding, never the recent cost) and signed again, at most MAX_REQUOTES times.
// A rerun after a landing cannot land twice: Circle's nonce is spent (#6908 NonceAlreadyUsed).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Keypair, Networks, StrKey, rpc } from '@stellar/stellar-sdk';
import { assertForwarderRoute, parseMessage } from '../packages/sdk/src/message.mjs';
import { LandError, prepareLanding, signRecipientEntries, submitLanding } from '../packages/sdk/src/land.mjs';
import { networkFeeCheck } from '../packages/sdk/src/page.mjs';
import { MAX_REQUOTES } from '../packages/sdk/src/quote.mjs';
import { walletExpect } from '../packages/sdk/src/wallet.mjs';
import { PINNED } from '../apps/web/deployment.mjs';
import {
  FEE_BPS,
  FEE_MIN7,
  HORIZON_TESTNET,
  NETWORK_FEE_FLOOR,
  RPC_TESTNET,
  STELLAR_DOMAIN,
  describeAccount,
  makeCostHistory,
  makePriceSource,
  quoteLanding,
  withReadRetries,
} from '../apps/relayer/server.mjs';

const args = process.argv.slice(2);
const simulateOnly = args.includes('--simulate-only');
const [name, ...extra] = args.filter((a) => a !== '--simulate-only');
if (!/^[a-z0-9-]+$/.test(name ?? '') || extra.length) throw new Error('usage: relayer-land.mjs <name> [--simulate-only]');
const log = (...m) => console.error(new Date().toISOString().slice(11, 19), ...m);
const out = `.testnet/${name}.landing.json`;
if (existsSync(out) && JSON.parse(readFileSync(out, 'utf8')).hash) throw new Error(`${out} already records a landing`);

const d = JSON.parse(readFileSync('deployments/testnet.json', 'utf8'));
if (d.network !== 'testnet' || d.passphrase !== Networks.TESTNET) throw new Error('testnet only');
const inst = { name: 'circle', contract: d.landing.contract, token: d.landing.usdc_sac, asset: d.landing.usdc_asset, forwarder: d.landing.forwarder };
const circleRelayer = d.landing.relayer ?? d.relayer; // the Circle-bound instance's own relayer account
if (PINNED.instances.circle.contract !== inst.contract || (PINNED.instances.circle.relayer ?? PINNED.relayer) !== circleRelayer) throw new Error('apps/web/deployment.mjs is stale: run node scripts/pin-deployment.mjs');
const forwarderHex = Buffer.from(StrKey.decodeContract(inst.forwarder)).toString('hex');
const networkPassphrase = Networks.TESTNET;

const secret = (f) => Keypair.fromSecret(readFileSync(f, 'utf8').trim());
const relayerKeypair = secret('.testnet/gw-relayer.secret');
if (relayerKeypair.publicKey() !== circleRelayer) throw new Error(`the relayer key is not the Circle-bound instance's relayer ${circleRelayer}`);
const recipientKeypair = secret(`.testnet/${name}.secret`);
const messageHex = readFileSync(`.testnet/${name}.msg`, 'utf8').trim().replace(/^0x/, '');
const attestationHex = readFileSync(`.testnet/${name}.att`, 'utf8').trim().replace(/^0x/, '');

// The message, as the relayer checks it.
const parsed = assertForwarderRoute(parseMessage(messageHex), forwarderHex);
if (parsed.destinationDomain !== STELLAR_DOMAIN) throw new Error(`destination domain ${parsed.destinationDomain} is not Stellar`);
if (parsed.recipient !== recipientKeypair.publicKey()) throw new Error('the message lands in another address than this key');
if (parsed.arrival7 <= 0n) throw new Error('the message delivers nothing after Circle fees');
const msg = Buffer.from(messageHex, 'hex');
const finality = { min: msg.readUInt32BE(140), executed: msg.readUInt32BE(144) };
log(`message: nonce ${parsed.nonce}, amount6 ${parsed.amount6}, feeExecuted6 ${parsed.feeExecuted6}, arrival7 ${parsed.arrival7}, finality ${finality.executed}, expirationBlock ${parsed.expirationBlock}${parsed.exposed ? ', EXPOSED' : ''}`);

// The recipient's account, as the relayer reads it (404 = no account).
const horizonGet = async (path) => {
  let last;
  for (let i = 0; i < 8; i++) {
    try {
      const r = await fetch(`${HORIZON_TESTNET}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
      if (r.status === 404) return null;
      if (r.ok) return r.json();
      last = new Error(`Horizon answered ${r.status}`);
    } catch (e) {
      last = e;
    }
    await new Promise((res) => setTimeout(res, 2500));
  }
  throw last;
};
const accountJson = await horizonGet(`/accounts/${parsed.recipient}`);
const account = describeAccount(parsed.recipient, accountJson, { circle: inst });
const forInst = account.instances.circle;
if (!forInst.landingNeeded) throw new Error(`${parsed.recipient} already has the USDC trustline: no landing needed`);
const xlm = forInst.quoteAdvance;
log(`recipient account exists: ${account.exists}; XLM advance ${xlm} stroops`);

const price = await makePriceSource({ xlmUsd: process.env.XLM_USD ?? null, log: (m) => log(m) }).get();
// as the service: nobody signs a fee in USDC on the fixed stand-in price
if (price.source === 'fallback') throw new Error('the XLM price could not be read from the mainnet order book: try again, or set XLM_USD');
let priced = null;
const priceIt = ({ networkFeeStroops, parts }) => {
  priced = quoteLanding({ arrival7: parsed.arrival7, xlmAdvance7: xlm, price, networkFeeStroops, networkFeeParts: parts });
  if (!priced.q.ok) throw new Error(`ArrivalTooSmall: ${parsed.arrival7} arrives, the landing costs ${priced.q.fee7}`);
  return priced.q.fee7;
};

const server = withReadRetries(new rpc.Server(RPC_TESTNET), { log: (m) => log(m) });
const validForLedgers = 60;
const costs = makeCostHistory({ horizonUrl: HORIZON_TESTNET, relayer: relayerKeypair.publicKey(), contracts: [inst.contract], networkPassphrase, floor: NETWORK_FEE_FLOOR, log: (m) => log(m) });
let prep;
let terms;
let basis;
let r;
let asked = null; // a re-quote is priced on the resource fee the network asked for this landing; the ask never enters the history
for (let requote = 0; ; requote++) {
  basis = await costs.quoteInputs(inst.contract, parsed.sourceDomain);
  prep = await prepareLanding({
    server,
    networkPassphrase,
    contractId: inst.contract,
    relayer: relayerKeypair.publicKey(),
    messageHex,
    attestationHex,
    fee: priceIt,
    xlm,
    usdc: inst.token,
    validForLedgers,
    networkFeeFloorStroops: basis.floor,
    recentCostStroops: basis.recentCost,
    recentCostSource: basis.recentSource ?? 'landing',
    ceilingStroops: basis.ceiling,
    askedResourceFeeStroops: asked,
    log: (m) => log(m),
  });
  terms = { asset: inst.asset, accountExists: account.exists, arrival7: parsed.arrival7, fee7: priced.q.fee7, xlmAdvance: xlm, breakdown: priced.breakdown, net7: priced.q.keep7 };
  log(`quote: fee7 ${terms.fee7} (advance ${priced.breakdown.advanceValue7} + network ${priced.breakdown.networkFee7} + service ${priced.breakdown.margin7}) at XLM ${price.xlmUsd} (${price.source}); network fee ${prep.networkFeeStroops} stroops (${prep.networkFeeParts.basis}; recent cost ${basis.recentCost} from ${basis.landings} landings); keep7 ${terms.net7}`);

  // The recipient's side: the page's checks on the relayer's answer (with the cap it reads from Horizon itself), then sign its own entry.
  const feeCheck = await networkFeeCheck({ pinned: PINNED, instance: 'circle' });
  log(`page check: network fee cap ${feeCheck.cap} (${feeCheck.basis}): ${feeCheck.note}`);
  const expect = walletExpect({
    parsed,
    prep: { recipient: prep.recipient, contract: inst.contract, bind: prep.bind, validUntilLedger: prep.validUntilLedger, latestLedger: prep.latestLedger, terms },
    pinned: PINNED,
    instance: 'circle',
    recipient: recipientKeypair.publicKey(),
    relayer: PINNED.instances.circle.relayer ?? PINNED.relayer,
    policy: { bps: FEE_BPS, min7: FEE_MIN7 },
    networkFeeCap: feeCheck.cap,
    latestLedger: (await server.getLatestLedger()).sequence, // the window is checked against the network, as the page does
  });
  const signedEntries = await signRecipientEntries(prep.entries, recipientKeypair, prep.validUntilLedger, networkPassphrase, expect);
  log(`signed by the recipient; valid until ledger ${prep.validUntilLedger} (prepared at ${prep.latestLedger}); expirationBlock ${parsed.expirationBlock}`);
  try {
    r = await submitLanding({
      server,
      relayerKeypair,
      session: prep.session,
      signedEntries,
      simulateOnly,
      refreshSequence: true,
      maxFeeStroops: prep.networkFeeStroops,
      networkRetries: 3,
      pollIntervalMs: 2000,
      log: (m) => log(m),
    });
    break;
  } catch (e) {
    if (!(e instanceof LandError && e.code === 'NetworkFeeAboveQuote') || requote >= MAX_REQUOTES) throw e;
    asked = BigInt(e.askedResourceFee);
    log(`the network asks ${e.asked} stroops, above the quoted ${e.quoted}: re-quoting (${requote + 1}/${MAX_REQUOTES})`);
  }
}
const json = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2) + '\n';
if (simulateOnly) {
  log('simulate-only: nothing sent');
  process.stdout.write(json({ simulated: true, wouldReturn: r.wouldReturn, quote: { fee7: terms.fee7, keep7: terms.net7, networkFeeStroops: prep.networkFeeStroops, breakdown: priced.breakdown }, resources: r.resources }));
  process.exit(0);
}
const record = {
  hash: r.hash,
  ledger: r.ledger,
  landed: r.landed,
  contract: inst.contract,
  forwarder: inst.forwarder,
  relayer: relayerKeypair.publicKey(),
  recipient: parsed.recipient,
  nonce: parsed.nonce,
  message: {
    amount6: parsed.amount6,
    maxFee6: parsed.maxFee6,
    feeExecuted6: parsed.feeExecuted6,
    arrival7: parsed.arrival7,
    minFinalityThreshold: finality.min,
    finalityThresholdExecuted: finality.executed,
    expirationBlock: parsed.expirationBlock,
    exposed: parsed.exposed,
  },
  prepare: { latestLedger: prep.latestLedger, validUntilLedger: prep.validUntilLedger, accountExists: account.exists },
  quote: {
    policy: { marginBps: FEE_BPS, minFee7: FEE_MIN7, networkFeeFloorStroops: basis.floor },
    fee7: terms.fee7,
    keep7: terms.net7,
    xlmAdvance7: xlm,
    networkFeeStroops: prep.networkFeeStroops,
    networkFeeParts: prep.networkFeeParts,
    recentCostBasis: { recentCost: basis.recentCost, landings: basis.landings, highestLanded: basis.highestLanded, ceiling: basis.ceiling },
    breakdown: priced.breakdown,
  },
  declaredFeeStroops: r.declaredFeeStroops,
  resources: { instructions: r.resources?.instructions, diskReadBytes: r.resources?.diskReadBytes, writeBytes: r.resources?.writeBytes, resourceFee: r.resources?.resourceFee },
  landedAt: new Date().toISOString(),
};
writeFileSync(out, json(record));
log(`landed ${r.hash} at ledger ${r.ledger}`);
process.stdout.write(json(record));
