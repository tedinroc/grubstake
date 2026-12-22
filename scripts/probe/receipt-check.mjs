// The archived receipts use exactly this checker in Node and the offline browser page.
// The caller supplies archived testnet data. This module has no transport or signer.
import { Address, Keypair, Networks, TransactionBuilder, scValToNative, xdr, hash as sdkHash } from '@stellar/stellar-sdk';
import { hex } from '../../packages/sdk/src/message.mjs';
import { PINNED } from '../../apps/web/deployment.mjs';
import { checkRecipientInvocation, recipientSignatureValid } from '../../packages/sdk/src/land.mjs';
import { decimal7, receiptAmount } from '../../packages/sdk/src/receipt.mjs';
import { inspectBaseReceipt } from './inspect.mjs';

function requireMatch(ok, message = 'Mismatched Stellar testnet evidence.') {
  if (!ok) throw new Error(message);
}
const same = (actual, expected, message) => requireMatch(actual === expected, message);
const hash = (x) => hex(sdkHash(x));
const address = (v) => Address.fromScAddress(v).toString();
const circle = PINNED.instances.circle;
const network = Networks.TESTNET;
const issuer = circle.asset.split(':')[1];
const controls = {
  b0: { contract: 13 }, r1: { auth: 'invalid_action' }, r2: { auth: 'invalid_input' }, r5: { contract: 6002 },
  r6: { contract: 107 }, r7: { contract: 5 }, r8: { contract: 105 }, r3: { contract: 6908 }, r4: { auth: 'existing_value' },
};
export const series = [
  ['1', ['b0', 'r1', 'ok']], ['web', ['landing']],
  ['2', ['b0', 'r1', 'r2', 'r5', 'r6', 'r7', 'r8', 'c6', 'r3', 'r4']], ['fast', ['landing']],
  ['flat', ['b0', 'r1', 'ok']],
];

export function compareHorizon(t, h) {
  same(h.hash, t.hash);
  same(h.ledger, t.ledger);
  same(h.operation_count, 1);
  same(h.envelope_xdr, t.rpc.envelopeXdr);
  same(h.result_xdr, t.rpc.resultXdr);
  same(h.successful, t.status === 'SUCCESS');
  same(Date.parse(h.created_at), t.rpc.createdAt * 1000);
}

function settlement(effects, recipient, relayer, gross, fee, advance) {
  const usdc = (e) => e.asset_code === 'USDC' && e.asset_issuer === issuer;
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

// In the five pinned transfers, the operation creates both recipient entries.
// The source's sequence and network fee are outside the operation's XLM delta.
function compareBalances(changes, recipient, relayer, net, fee, advance) {
  const relevant = (item) => {
    const asset = item?.asset?.credit_alphanum4;
    return asset?.asset_code === 'USDC' && asset.issuer === issuer;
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

/** Read the envelope, result, diagnostic reason and account effects independently of the summary files. */
export function checkRecord(t, { step, message, attestation, recipient, expectedNonce }) {
  const isControl = Object.hasOwn(controls, step);
  const success = !isControl;
  requireMatch(!!isControl || ['landing', 'ok', 'c6'].includes(step));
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
  same(diagnostics.length, t.rpc.diagnosticEventsXdr.length);
  for (const [i, e] of diagnostics.entries()) same(e.toXdr('base64'), t.rpc.diagnosticEventsXdr[i]);
  const meta = encodedMeta.toJson().v4;
  same(meta.operations.length, success ? 1 : 0, 'Unexpected number of committed operation records.');
  same(meta.tx_changes_after.length, 0);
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
  if (!direct) {
    const [relayer, bind, fee, advance] = args;
    same(relayer, tx.source);
    const entries = op.auth.filter((a) => a.credentials.type === 'sorobanCredentialsAddressV2');
    same(entries.length, 1);
    const entry = entries[0];
    same(address(entry.credentials.addressV2.address), recipient);
    same(recipientSignatureValid(entry, recipient, network), step !== 'r7');
    same(hex(bind) === expectedNonce, step !== 'r8');
    if (step === 'r1') requireMatch(fee > 0n && fee % 2n === 0n); // every R1 submitted twice the fee the recipient signed
    const signedFee = step === 'r1' ? fee / 2n : fee;
    if (step === 'r2') requireMatch(entry.credentials.addressV2.signatureExpirationLedger < t.ledger);
    if (step === 'r6') same(fee, arrival7 + 1n);
    checkRecipientInvocation(entry.rootInvocation,
      { contractId: circle.contract, relayer, fee: signedFee, xlm: advance, bindHex: hex(bind), usdc: circle.token }, recipient);
    authorized = hash(entry.toXDR());
    if (success) {
      requireMatch(entry.credentials.addressV2.signatureExpirationLedger >= t.ledger);
      net = settlement(t.horizon.effects, recipient, relayer, arrival7, fee, advance);
      compareBalances(meta.operations[0].changes, recipient, relayer, receiptAmount(net), fee, advance);
    }
  }
  if (isControl) {
    requireMatch(Array.isArray(t.horizon.effects) && t.horizon.effects.length === 0, 'Unexpected effect in a failure.');
    const events = t.rpc.diagnosticEventsXdr.map((v) => xdr.DiagnosticEvent.fromXDR(v, 'base64').toJson());
    const diagnostics = events.map((e) => e.event);
    const first = diagnostics.find((e) => e.body.v0.topics[0]?.symbol === 'error');
    const diagnostic = first.body.v0.topics[1].error;
    const [field] = Object.keys(controls[step]);
    same(Object.keys(diagnostic).length, 1);
    same(diagnostic[field], controls[step][field]);
    if (direct) same(first.contract_id, circle.token);
    if (step === 'r6') {
      same(first.contract_id, circle.contract);
      const forward = diagnostics.findIndex((e) => e.type === 'contract' && e.contract_id === circle.forwarder &&
        e.body.v0.topics[0]?.symbol === 'mint_and_forward');
      const returned = diagnostics.findIndex((e) => e.contract_id === circle.forwarder &&
        e.body.v0.topics[0]?.symbol === 'fn_return' && e.body.v0.topics[1]?.symbol === 'mint_and_forward');
      requireMatch(forward >= 0 && forward < returned && returned < diagnostics.indexOf(first));
      same(events[forward].in_successful_contract_call, false);
    }
  }
  return { hash: t.hash, step, ledger: t.ledger, time: t.rpc.createdAt, networkXlm: decimal7(result.feeCharged),
    status: t.status, postCircle: decimal7(arrival7), net, authorized };
}

// Use one fixed order for the CLI, the local browser and exported JSON.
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
    const { id, records, message, attestation, recipient, expectedNonce, burn } = groups[i];
    same(id, set);
    same(records.length, steps.length);
    nonces.add(expectedNonce);
    requireMatch(/^0x[0-9a-f]{64}$/.test(burn));
    recipients.add(recipient);
    burns.add(burn);
    const group = [];
    for (const [j, step] of steps.entries()) {
      const t = records[j];
      const receipt = checkRecord(t, { step, message, attestation, recipient, expectedNonce });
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
  return { attempts, wasm: PINNED.wasmSha256, liveLedger: null };
}
