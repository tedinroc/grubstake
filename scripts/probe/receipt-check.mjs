// What `npm run proof` checks. The caller supplies archived testnet data. This module has no transport or signer.
import { Address, Keypair, Networks, TransactionBuilder, scValToNative, xdr, hash as sdkHash } from '@stellar/stellar-sdk';
import { hex } from '../../packages/sdk/src/message.mjs';
import { PINNED } from '../../apps/web/deployment.mjs';
import { CIRCLE_ERRORS, LAND_ERRORS, OFFER_ERRORS, SAC_ERRORS, checkRecipientInvocation, recipientSignatureValid } from '../../packages/sdk/src/land.mjs';
import { quoteFee } from '../../packages/sdk/src/quote.mjs';
import { decimal7, netReceipt, receiptAmount } from '../../packages/sdk/src/receipt.mjs';
import { inspectBaseReceipt } from './inspect.mjs';

function requireMatch(ok, message = 'Mismatched Stellar testnet evidence.') {
  if (!ok) throw new Error(message);
}
const same = (actual, expected, message) => requireMatch(actual === expected, message);
const hash = (x) => hex(sdkHash(x));
const address = (v) => Address.fromScAddress(v).toString();
const circle = PINNED.instances.circle;
const network = Networks.TESTNET;
const { rehearsal } = PINNED.instances;
const { signFirst } = PINNED; // null until its contracts are pinned
/** Circle's testnet MessageTransmitter, which its forwarder calls (docs/evidence/circle-testnet-2/evidence.json). */
const transmitter = 'CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY';
/** What the messages call the contract of contracts/sign-first. */
export const SIGN_FIRST_NAME = 'Grubstake, sign first';
const tokens = [circle.token, circle.xlmSac, rehearsal.token];
const contractNames = {
  [circle.contract]: 'Grubstake', [circle.token]: "Circle's USDC", [circle.forwarder]: "Circle's forwarder",
  [transmitter]: "Circle's MessageTransmitter", [circle.xlmSac]: 'XLM contract',
  [rehearsal.contract]: 'Grubstake, rehearsal', [rehearsal.token]: 'test token', [rehearsal.forwarder]: 'mock forwarder',
  ...(signFirst?.circle ? { [signFirst.circle]: SIGN_FIRST_NAME } : {}),
  ...(signFirst?.rehearsal ? { [signFirst.rehearsal]: SIGN_FIRST_NAME + ', rehearsal' } : {}),
};
// Each refusal: the first error on the ledger, the contract that was running, and the host's words where it gives any.
const controls = {
  b0: { error: { contract: 13 }, contract: circle.token, said: 'trustline entry is missing for account' },
  r1: { error: { auth: 'invalid_action' }, contract: circle.contract, said: 'Unauthorized function call for address' },
  r2: { error: { auth: 'invalid_input' }, contract: circle.contract, said: 'signature has expired' },
  r5: { error: { contract: 6002 }, contract: transmitter },
  r6: { error: { contract: 107 }, contract: circle.contract },
  r7: { error: { contract: 5 }, contract: circle.contract, said: 'signer does not belong to account' },
  r8: { error: { contract: 105 }, contract: circle.contract },
  r3: { error: { contract: 6908 }, contract: transmitter },
  r4: { error: { auth: 'existing_value' }, contract: circle.contract, said: 'nonce already exists for address' },
};
export const series = [
  ['1', ['b0', 'r1', 'ok']], ['web', ['landing']],
  ['2', ['b0', 'r1', 'r2', 'r5', 'r6', 'r7', 'r8', 'c6', 'r3', 'r4']], ['fast', ['landing']],
  ['flat', ['b0', 'r1', 'ok']],
];

/**
 * Why a transaction failed: its first error event, from the base64 diagnostic events, with the error's name. Null when
 * there is none. `text` is one line for people. Codes below 100 come from Stellar itself (an asset contract, or account
 * authentication), which also says in words what was wrong; the other contracts give only a code. `names`: contracts by
 * name, besides the pinned ones.
 */
export function failureReason(diagnosticEventsXdr, names = {}) {
  for (const encoded of diagnosticEventsXdr) {
    const { contract_id: contract, body } = xdr.DiagnosticEvent.fromXDR(encoded, 'base64').toJson().event;
    const { topics, data } = body.v0;
    const error = topics[1]?.error;
    if (topics[0]?.symbol !== 'error' || !error) continue;
    const [[kind, code]] = Object.entries(error);
    const said = [data?.vec ?? data].flat().find((v) => typeof v?.string === 'string')?.string ?? null;
    const own = kind === 'contract' && code >= 100;
    const pascal = (v) => String(v).split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('');
    const name = kind !== 'contract' ? pascal(kind) + ' ' + pascal(code)
      : (own ? LAND_ERRORS[code] ?? OFFER_ERRORS[code] ?? CIRCLE_ERRORS[code] : SAC_ERRORS[code]) ?? 'Contract error';
    const by = own || tokens.includes(contract) ? names[contract] ?? contractNames[contract] ?? contract : 'Stellar';
    const label = kind === 'contract' ? '#' + code : name;
    return { contract, error, name, said, text: (own ? name : said ?? name) + ' (' + by + ', ' + label + ')' };
  }
  return null;
}

export function compareHorizon(t, h) {
  same(h.hash, t.hash);
  same(h.ledger, t.ledger);
  same(h.operation_count, 1);
  same(h.envelope_xdr, t.rpc.envelopeXdr);
  same(h.result_xdr, t.rpc.resultXdr);
  same(h.successful, t.status === 'SUCCESS');
  same(Date.parse(h.created_at), t.rpc.createdAt * 1000);
}

/** The effects of a delivery on Horizon: the account, the trustline, the arrival, the fee and the advance, each once. Returns what is kept. */
export function settlement(effects, recipient, relayer, gross, fee, advance, asset = circle.asset) {
  const [code, issuer] = asset.split(':');
  const usdc = (e) => e.asset_code === code && e.asset_issuer === issuer;
  const native = (e) => e.asset_type === 'native';
  const amount = (actor, type, asset) => {
    const matched = effects.filter((e) => e.type === type && e.account === actor && asset(e));
    same(matched.length, 1);
    return receiptAmount(matched[0].amount);
  };
  same(effects.filter((e) => e.account === recipient && e.type === 'account_created').length, 1);
  same(effects.filter((e) => e.account === recipient && e.type === 'trustline_created' && usdc(e)).length, 1);
  same(amount(recipient, 'account_credited', native), advance);
  same(amount(relayer, 'account_debited', native), advance);
  const paid = amount(recipient, 'account_debited', usdc);
  const arrived = amount(recipient, 'account_credited', usdc);
  same(arrived, gross);
  same(paid, fee);
  same(amount(relayer, 'account_credited', usdc), paid);
  same(advance, 16_000_000n);
  requireMatch(paid > 0n && paid < arrived);
  return decimal7(arrived - paid);
}

/**
 * The same from the ledger entries the operation changed. `net`: what the recipient holds afterwards. In every archived
 * deposit the operation creates both entries of the recipient. The source's sequence and network fee are outside its changes.
 */
export function compareBalances(changes, recipient, relayer, net, fee, advance, asset = circle.asset) {
  const [code, issuer] = asset.split(':');
  const relevant = (item) => {
    const held = item?.asset?.credit_alphanum4 ?? item?.asset?.credit_alphanum12;
    return held?.asset_code === code && held.issuer === issuer;
  };
  const pick = (change, owner, kind) => {
    const rows = changes.map((e) => e[change]?.data?.[kind]).filter((x) =>
      x?.account_id === owner && (kind === 'account' || relevant(x)));
    same(rows.length, 1, 'Expected one ledger balance.');
    return rows[0];
  };
  const opened = pick('created', recipient, 'account');
  same(BigInt(opened.balance), advance);
  same(opened.num_sub_entries, 1);
  const line = pick('created', recipient, 'trustline');
  same(line.flags & 1, 1);
  same(BigInt(line.balance), net, 'USDC ledger credit differs from Horizon.');
  same(BigInt(line.limit), (1n << 63n) - 1n);
  const recipientEntries = changes.flatMap((change) => Object.values(change))
    .filter((entry) => entry?.data?.account?.account_id === recipient || entry?.data?.trustline?.account_id === recipient);
  same(recipientEntries.length, 2);
  const delta = (kind) => BigInt(pick('updated', relayer, kind).balance) - BigInt(pick('state', relayer, kind).balance);
  same(delta('account'), -advance, 'XLM advance mismatch.');
  same(delta('trustline'), fee, 'USDC reimbursement mismatch.');
}

/**
 * One archived transaction that was meant to succeed (`success`) or to fail: the RPC's record and Horizon's agree, the
 * envelope hashes to the transaction's hash and carries its source's signature, and the result and the ledger changes are of
 * that kind. Returns { tx, result, meta (the ledger changes, as JSON) }.
 */
export function openRecord(t, success) {
  same(t.status, success ? 'SUCCESS' : 'FAILED');
  same(t.rpc.status, t.status);
  same(t.rpc.txHash, t.hash);
  same(t.rpc.ledger, t.ledger);
  compareHorizon(t, t.horizon.transaction);
  const tx = TransactionBuilder.fromXDR(t.rpc.envelopeXdr, network);
  same(hex(tx.hash()), t.hash);
  same(tx.operations.length, 1);
  same(t.rpc.feeBump, false);
  same(tx.signatures.length, 1);
  const signer = Keypair.fromPublicKey(tx.source);
  same(hex(tx.signatures[0].hint.value), hex(signer.signatureHint()), 'Envelope signer hint mismatch.');
  requireMatch(signer.verify(tx.hash(), tx.signatures[0].signature), 'Envelope signature mismatch.');
  same(tx.source, t.horizon.transaction.source_account);
  const result = xdr.TransactionResult.fromXDR(t.rpc.resultXdr, 'base64');
  same(result.result.type, success ? 'txSuccess' : 'txFailed');
  requireMatch(result.feeCharged > 0n);
  same(String(result.feeCharged), t.horizon.transaction.fee_charged);
  const encodedMeta = xdr.TransactionMeta.fromXDR(t.rpc.resultMetaXdr, 'base64');
  const diagnostics = encodedMeta.v4.diagnosticEvents;
  const told = t.rpc.diagnosticEventsXdr ?? []; // the RPC leaves the field out when there are none (no contract was called)
  same(diagnostics.length, told.length);
  for (const [i, e] of diagnostics.entries()) same(e.toXdr('base64'), told[i]);
  const meta = encodedMeta.toJson().v4;
  same(meta.operations.length, success ? 1 : 0, 'Unexpected number of committed operation records.');
  same(meta.tx_changes_after.length, 0);
  return { tx, result, meta };
}

/** Read the envelope, result, diagnostic reason and account effects independently of the summary files. */
export function checkRecord(t, { step, message, attestation, recipient, expectedNonce }) {
  const isControl = Object.hasOwn(controls, step);
  const success = !isControl;
  requireMatch(!!isControl || ['landing', 'ok', 'c6'].includes(step));
  const { tx, result, meta } = openRecord(t, success);
  const { arrival7 } = inspectBaseReceipt({ message, recipient, expectedNonce, ledger: t.ledger });
  const op = tx.operations[0];
  const invoke = op.func.invokeContract;
  const direct = step === 'b0';
  same(address(invoke.contractAddress), direct ? circle.forwarder : circle.contract);
  same(invoke.functionName.toString(), direct ? 'mint_and_forward' : 'land');
  const args = invoke.args.map((v) => scValToNative(v));
  same(args.length, direct ? 2 : 6);
  same(hex(args.at(-2)), message);
  same(hex(args.at(-1)) === attestation, step !== 'r5');
  let authorized = null;
  let net = null;
  let terms = {};
  if (!direct) {
    const [relayer, bind, fee, advance] = args;
    same(relayer, tx.source);
    const entries = op.auth.filter((a) => a.credentials.type === 'sorobanCredentialsAddressV2');
    same(entries.length, 1);
    const entry = entries[0];
    same(address(entry.credentials.addressV2.address), recipient);
    same(recipientSignatureValid(entry, recipient, network), step !== 'r7');
    same(hex(bind) === expectedNonce, step !== 'r8');
    // the fee inside the entry the recipient signed; every R1 submitted twice that, every other call exactly that
    const signedFee = scValToNative(entry.rootInvocation.function.contractFn.args[2]);
    same(fee, step === 'r1' ? signedFee * 2n : signedFee, 'Submitted and signed fee differ from what this step sent.');
    requireMatch(signedFee > 0n);
    if (step === 'r2') requireMatch(entry.credentials.addressV2.signatureExpirationLedger < t.ledger);
    if (step === 'r6') same(fee, arrival7 + 1n);
    checkRecipientInvocation(entry.rootInvocation,
      { contractId: circle.contract, relayer, fee: signedFee, xlm: advance, bindHex: hex(bind), usdc: circle.token }, recipient);
    authorized = hash(entry.toXDR());
    terms = { fee: decimal7(fee), signedFee: decimal7(signedFee), advanceXlm: decimal7(advance) };
    if (success) {
      requireMatch(entry.credentials.addressV2.signatureExpirationLedger >= t.ledger);
      net = settlement(t.horizon.effects, recipient, relayer, arrival7, fee, advance);
      compareBalances(meta.operations[0].changes, recipient, relayer, receiptAmount(net), fee, advance);
    }
  }
  let reason = null;
  if (isControl) {
    requireMatch(Array.isArray(t.horizon.effects) && t.horizon.effects.length === 0, 'Unexpected effect in a failure.');
    reason = failureReason(t.rpc.diagnosticEventsXdr);
    requireMatch(reason, 'No error event in the archived diagnostics.');
    const expected = controls[step];
    same(JSON.stringify(reason.error), JSON.stringify(expected.error), 'Refused for another reason: ' + reason.text);
    same(reason.contract, expected.contract, 'Refused by another contract: ' + reason.text);
    if (expected.said) same(reason.said, expected.said, 'Refused for another reason: ' + reason.text);
    if (step === 'r6') {
      const events = t.rpc.diagnosticEventsXdr.map((v) => xdr.DiagnosticEvent.fromXDR(v, 'base64').toJson());
      const topic = ({ event }, n) => event.body.v0.topics[n]?.symbol;
      const forward = events.findIndex((e) => e.event.type === 'contract' && e.event.contract_id === circle.forwarder &&
        topic(e, 0) === 'mint_and_forward');
      const returned = events.findIndex((e) => e.event.contract_id === circle.forwarder &&
        topic(e, 0) === 'fn_return' && topic(e, 1) === 'mint_and_forward');
      requireMatch(forward >= 0 && forward < returned && returned < events.findIndex((e) => topic(e, 0) === 'error'));
      same(events[forward].in_successful_contract_call, false);
    }
  }
  return { hash: t.hash, step, ledger: t.ledger, time: t.rpc.createdAt, networkXlm: decimal7(result.feeCharged),
    declaredXlm: decimal7(BigInt(tx.fee)), status: t.status, reason, postCircle: decimal7(arrival7), ...terms, net, authorized };
}

/** The summary in evidence.json says what the archived transaction says. */
function compareSummary(receipt, { submittedFee, signedFee, reason, landed }) {
  const amount = (recorded, onLedger, what) => {
    if (recorded !== undefined) same(BigInt(recorded), receiptAmount(onLedger), 'evidence.json records another ' + what + '.');
  };
  amount(submittedFee, receipt.fee, 'submitted fee');
  amount(signedFee, receipt.signedFee, 'signed fee');
  if (landed) {
    amount(landed.fee, receipt.fee, 'fee');
    amount(landed.minted, receipt.postCircle, 'arrival');
    amount(landed.xlm, receipt.advanceXlm, 'XLM advance');
  }
  if (reason) {
    same(reason.contract, receipt.reason.contract, 'evidence.json names another contract.');
    same(JSON.stringify(reason.error), JSON.stringify(receipt.reason.error), 'evidence.json records another error.');
  }
}

/**
 * The fee of the deposit at the current pricing, worked out again from its parts.
 * On the ledger: the arrival, the XLM advance, the fee the recipient signed and paid, and the network fee the transaction
 * declared and was charged. Only in evidence.json: the XLM price and the network fee the relayer quoted (its own
 * record), and the two limits the recipient's client was started with.
 */
export function checkFeeSplit(receipt, { quote, recipient_limits: limits, network_fee: network }) {
  const arrival7 = receiptAmount(receipt.postCircle);
  const fee7 = receiptAmount(receipt.fee);
  const net7 = receiptAmount(receipt.net);
  const xlmAdvance7 = receiptAmount(receipt.advanceXlm);
  const networkFeeStroops = BigInt(quote.networkFeeStroops);
  same(quote.policy.service_fee7, '500000', 'The recorded service fee is not 0.05 USDC.');
  same(quote.policy.bps, '0', 'The recorded service fee is not flat.');
  const split = quoteFee({ arrival7, xlmAdvance7, xlmUsd: quote.price.xlmUsd, networkFeeStroops,
    marginBps: 0n, minFee7: BigInt(quote.policy.service_fee7) });
  const { advanceValue7, networkFee7, margin7: service7 } = split.breakdown;
  same(advanceValue7 + networkFee7 + service7, fee7,
    'The recorded price, quoted network fee and service fee do not add up to the fee on the ledger.');
  same(split.keep7, net7, 'The arrival minus the recomputed fee is not what the recipient kept.');
  for (const [recorded, value] of [[quote.xlmAdvance7, xlmAdvance7], [quote.advanceValue7, advanceValue7], [quote.networkFee7, networkFee7],
    [quote.service7, service7], [quote.fee7, fee7], [quote.keep7, net7], [network.declared_stroops, receiptAmount(receipt.declaredXlm)],
    [network.charged_stroops, receiptAmount(receipt.networkXlm)]]) {
    same(BigInt(recorded), value, 'evidence.json records another amount in the quote.');
  }
  requireMatch(receiptAmount(receipt.networkXlm) <= receiptAmount(receipt.declaredXlm) && receiptAmount(receipt.declaredXlm) <= networkFeeStroops,
    'The transaction declared more than the quoted network fee.');
  const leastKept7 = BigInt(limits.least_kept7);
  const highestFee7 = BigInt(limits.highest_fee7);
  requireMatch(netReceipt({ arrival7, fee7, minNet7: leastKept7, maxFee7: highestFee7 }).ok, "Outside the recipient's recorded limits.");
  return {
    hash: receipt.hash, arrival: receipt.postCircle, fee: receipt.fee, net: receipt.net, advanceXlm: receipt.advanceXlm,
    declaredXlm: receipt.declaredXlm, chargedXlm: receipt.networkXlm,
    advanceValue: decimal7(advanceValue7), networkFee: decimal7(networkFee7), service: decimal7(service7),
    fromEvidenceFile: { xlmUsd: quote.price.xlmUsd, priceSource: quote.price.source, priceReadAt: quote.price.fetchedAt,
      quotedNetworkXlm: decimal7(networkFeeStroops), leastKept: decimal7(leastKept7), highestFee: decimal7(highestFee7) },
  };
}

/** An error with the place it was found in front. */
function at(where, check) {
  try {
    return check();
  } catch (cause) {
    throw new Error(where + ': ' + cause.message, { cause });
  }
}

// One fixed order for the printed table and the exported JSON.
export function verifyArchive(groups, wasm) {
  same(PINNED.network, 'testnet');
  same(network, PINNED.networkPassphrase);
  same(hash(wasm), PINNED.wasmSha256, 'Bundled Wasm digest mismatch.');
  same(groups.length, series.length);
  const attempts = [];
  const nonces = new Set();
  const recipients = new Set();
  const burns = new Set();
  for (const [i, [set, steps]] of series.entries()) {
    const { id, records, summaries, message, attestation, recipient, expectedNonce, burn } = groups[i];
    same(id, set);
    same(records.length, steps.length);
    same(summaries.length, steps.length);
    nonces.add(expectedNonce);
    requireMatch(/^0x[0-9a-f]{64}$/.test(burn));
    recipients.add(recipient);
    burns.add(burn);
    const group = [];
    for (const [j, step] of steps.entries()) {
      const t = records[j];
      const receipt = at(set + '/' + step + ' ' + t.hash.slice(0, 8), () => {
        const checked = checkRecord(t, { step, message, attestation, recipient, expectedNonce });
        compareSummary(checked, summaries[j]);
        return checked;
      });
      if (group.length) requireMatch(receipt.ledger > group.at(-1).ledger);
      group.push({ set, ...receipt });
    }
    same(group.filter((r) => r.status === 'SUCCESS').length, 1);
    if (set === '1') same(group.at(-1).time - group[0].time, 10);
    if (set === 'flat') same(group.at(-1).time - group[0].time, 30);
    if (set === '2') {
      const auth = (id) => group.find((r) => r.step === id).authorized;
      same(auth('r4'), auth('c6'));
      requireMatch(auth('r3') !== auth('c6'));
    }
    attempts.push(...group);
  }
  same(nonces.size, 5);
  same(recipients.size, 5);
  same(burns.size, 5);
  same(new Set(attempts.map((t) => t.hash)).size, 18);
  const current = attempts.at(-1);
  const feeSplit = at('flat/ok ' + current.hash.slice(0, 8), () => checkFeeSplit(current, groups.at(-1).record));
  return { attempts, feeSplit, wasm: PINNED.wasmSha256, liveLedger: null };
}
