// What `npm run proof` checks of the run in which the recipient signed first (docs/evidence/circle-testnet-sign-first, made
// by scripts/sign-first-run.mjs). It reads the archived files and nothing else: no network, no key.
//
// One signature, made before any USDC was burned, meets three deposits:
//   commit   sha256 of the signed entry goes on the ledger as a memo, before the first burn
//   dust     a deposit of 0.01 USDC under it is refused, ArrivalBelowMinimum
//   other    another relayer sends the real deposit under it for itself, and is refused
//   ok       the relayer the signature names delivers that deposit
//   used     the same relayer sends a second deposit under it, and is refused, AlreadySetUp
//   direct   Circle's forwarder alone delivers the second deposit, sent by an account that has no part in this
//
// What the files cannot show by themselves is in LIMITS.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Contract, Operation, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import { PINNED } from '../../apps/web/deployment.mjs';
import { hexBytes } from '../../packages/sdk/src/land.mjs';
import { hex, parseMessage, rehearsalLayoutDifference } from '../../packages/sdk/src/message.mjs';
import { OFFER_FUNCTION, deliveryOperation, verifyOffer } from '../../packages/sdk/src/offer.mjs';
import { quoteFee } from '../../packages/sdk/src/quote.mjs';
import { decimal7, receiptAmount } from '../../packages/sdk/src/receipt.mjs';
import { attestersOf, checkBurn } from './burn-check.mjs';
import { inspectBaseReceipt } from './inspect.mjs';
import { SIGN_FIRST_NAME, compareBalances, failureReason, openRecord, settlement } from './receipt-check.mjs';

/** The attempts in the order they were made, with the deposit each one carries. */
export const STEPS = Object.freeze({ commit: null, dust: 'dust', other: 'first', ok: 'first', used: 'second', direct: 'second' });
export const DEPOSITS = Object.freeze(['dust', 'first', 'second']);
const REFUSALS = {
  dust: { error: { contract: 112 } },
  other: { error: { auth: 'invalid_action' }, said: 'Unauthorized function call for address' },
  used: { error: { contract: 114 } },
};
/** Said in the proof's output and in the folder's README. `circle`: only of a run with Circle, `rehearsal`: only of a rehearsal. */
const LIMITS = [
  ['circle', 'That both networks have these transactions, with these results, in these ledgers and blocks and at these times. The envelopes and the burns carry valid signatures and the block headers hash to the names of their blocks. The results, the ledger numbers, the times on Stellar and the block each burn is in are what the public nodes answered when this was archived. `npm run proof -- --live` asks them again.'],
  ['rehearsal', 'That the network has these transactions, with these results, in these ledgers and at these times. The envelopes carry valid signatures. The rest is what the public nodes answered when this was archived. `npm run proof -- --live` asks Horizon again.'],
  ['both', 'Why a refused transaction failed, beyond that its contract call did. The ledger keeps only that. The reason is in the diagnostic events the public node recorded, and no hash covers them. The rest of each transaction fits its reason: the amount is below the signed minimum, the sender is not the one the signature names, the address already had the trustline from the delivery in an earlier ledger.'],
  ['both', 'That the network refuses a used signature. The contract turned the second deposit away because of the trustline, before it looked at the signature.'],
  ['circle', 'Which of the two burns of 1 USDC became which message. They asked for the same, and Circle numbers a message only afterwards. Both burns came after the memo, and `npm run proof -- --live` asks Circle\'s API.'],
  ['both', "The ledger entries the two deposits that arrived changed. The amounts in their events are covered by the hash in each result, and so is what the delivery returned. The entries themselves are the public node's record, and Horizon's effects agree with them."],
  ['both', 'Which code the contract ran. Every call of it loaded the published Wasm among others, but only `npm run proof -- --live` reads from the network that the contract runs it.'],
  ['circle', "That the two keys behind every attestation are Circle's. They are the ones that signed the five earlier deposits, which Circle's contract accepted."],
  ['circle', 'That the burns were final on Base when Circle attested them. They asked for Fast Transfers, which Circle attests before that.'],
  ['both', 'When exactly the recipient signed, and that its key was dropped afterwards. The memo shows that the signature existed by then. The rest is what scripts/sign-first-run.mjs does and recorded.'],
  ['both', 'The XLM price and the network fee in the quote. They come from the record of the script, which made the quote itself.'],
];
/** What the files of one run cannot show: a rehearsal has no burns and no attesters. */
export const notOffline = (instance) => LIMITS.filter(([of]) => of === 'both' || of === instance).map(([, text]) => text);

function must(ok, message) {
  if (!ok) throw new Error(message);
}
const same = (actual, expected, message) => must(actual === expected, message);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const text = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? String(x) : x));

/** An error with the place it was found in front. */
function at(where, check) {
  try {
    return check();
  } catch (cause) {
    throw new Error(`${where}: ${cause.message}`, { cause });
  }
}

// ---------------------------------------------------------------- the folder

const SUMS = 'SHA256SUMS';
/** Every archived file, not the page about them and not the list itself. */
const listed = (dir) => readdirSync(dir).filter((f) => f !== SUMS && f !== 'README.md').sort();
/** The text of SHA256SUMS for `dir`, as `shasum -a 256` writes it. */
export const sumsOf = (dir) => listed(dir).map((f) => `${sha256(readFileSync(join(dir, f)))}  ${f}\n`).join('');

/** The archived run in `dir`, after comparing every file with SHA256SUMS. A file no check looks at has no place among them. */
export function loadSignFirst(dir) {
  const read = (f) => readFileSync(join(dir, f), 'utf8');
  const wanted = read(SUMS).split('\n');
  const found = sumsOf(dir).split('\n');
  for (let i = 0; i < Math.max(wanted.length, found.length); i++) same(found[i], wanted[i], `${(wanted[i] ?? found[i]).slice(66) || SUMS} is not the file listed in ${SUMS}.`);
  const evidence = JSON.parse(read('evidence.json'));
  const known = new Set(['evidence.json', ...Object.keys(STEPS).map((s) => `tx-${evidence.steps[s].hash}.json`),
    ...DEPOSITS.flatMap((d) => [`message-${d}.hex`, `attestation-${d}.hex`, ...(evidence.burns ? [`burn-${evidence.burns[d].tx}.json`] : [])])]);
  for (const f of listed(dir)) must(known.has(f), `${f} does not belong to the run in evidence.json, and nothing checks it.`);
  const bytes = (f) => read(f).trim();
  const pick = (names, f) => Object.fromEntries(names.map((n) => [n, f(n)]));
  return {
    evidence,
    records: pick(Object.keys(STEPS), (s) => JSON.parse(read(`tx-${evidence.steps[s].hash}.json`))),
    burns: evidence.burns ? pick(DEPOSITS, (d) => JSON.parse(read(`burn-${evidence.burns[d].tx}.json`))) : null,
    messages: pick(DEPOSITS, (d) => ({ message: bytes(`message-${d}.hex`), attestation: bytes(`attestation-${d}.hex`) })),
  };
}

// ---------------------------------------------------------------- the parts

/** The pinned deployment with `relayer` as the one an offer names, and `contract` where no sign-first contract is pinned. */
export function pinnedFor(relayer, { instance, contract }, pinned = PINNED) {
  const known = pinned.signFirst?.[instance] ?? null;
  must(known === null || known === contract, `${contract} is not the pinned sign-first contract of the ${instance} instance.`);
  return {
    ...pinned,
    relayer,
    instances: Object.fromEntries(Object.entries(pinned.instances).map(([name, inst]) => [name, { ...inst, relayer }])),
    signFirst: { circle: null, rehearsal: null, ...pinned.signFirst, [instance]: contract },
  };
}

/** The transaction that carries sha256 of the signed entry as its memo. Returns when it could last have been applied, too. */
export function checkCommit(t, { offer, entryHash }) {
  const { tx, result } = openRecord(t, true);
  same(tx.memo.type, 'hash', 'The memo is not a hash.');
  same(hex(tx.memo.value), entryHash, 'The memo is not the hash of the signed entry in the delivery.');
  same(tx.source, offer.relayer, 'Sent by another account than the relayer.');
  same(tx.operations[0].type, 'changeTrust', 'Not the transaction that opens the relayer trustline.');
  same(text(result.toJson().result), text({ tx_success: [{ op_inner: { change_trust: 'success' } }] }), 'The result is of another operation.');
  return { lastPossible: Number(tx.timeBounds.maxTime) };
}

/** One deposit: the burn (none in a rehearsal), what Circle attested and who signed that. Returns { arrival7, nonce, burn }. */
export function checkDeposit({ message, attestation }, burn, { offer, pin, ledger, attesters }) {
  const parsed = parseMessage(message);
  if (offer.instance === 'rehearsal') {
    same(rehearsalLayoutDifference(message, { recipient: offer.recipient }), null, 'Not a rehearsal message for this recipient.');
    same(sha256(hexBytes(message, 'message')), attestation, "Not the mock forwarder's attestation.");
    return { arrival7: parsed.arrival7, nonce: parsed.nonce, burn: null };
  }
  inspectBaseReceipt({ message, recipient: offer.recipient, expectedNonce: parsed.nonce, ledger });
  same(attestersOf(message, attestation).join(), attesters.join(), 'Attested by other keys than the earlier deposits.');
  return { arrival7: parsed.arrival7, nonce: parsed.nonce, burn: checkBurn(burn, { message, recipient: offer.recipient, forwarderHex: pin.forwarderHex }) };
}

const operationOf = (tx) => tx.toEnvelope().v1.tx.operations[0].body.invokeHostFunctionOp;
const sameOperation = (tx, wanted, message) => same(operationOf(tx).toXDR('base64'), wanted.body.invokeHostFunctionOp.toXDR('base64'), message);
const topicsOf = (e) => e.event.body.v0.topics;
const codeHashes = (tx) => {
  const { readOnly, readWrite } = tx.toEnvelope().v1.tx.ext.sorobanData.resources.footprint;
  return [...readOnly, ...readWrite].filter((k) => k.type === 'contractCode').map((k) => hex(k.contractCode.hash.toBytes()));
};

/** What a successful call returned, after checking that the result, which the ledger keeps, is the hash of it and of the events. */
function returned(meta4, result) {
  const { returnValue } = meta4.sorobanMeta;
  const { events } = meta4.operations[0];
  const success = result.result.results[0].tr.invokeHostFunctionResult.success;
  same(sha256(new xdr.InvokeHostFunctionSuccessPreImage({ returnValue, events }).toXDR()), hex(success.toBytes?.() ?? success), 'The return value and the events are not the ones in the result.');
  return { value: scValToNative(returnValue), events: events.map((e) => e.toJson()) };
}
/** What moved on `contract` by the events of a call, one line for each transfer: "from to amount". */
export const transfers = (events, contract) => events.filter((e) => e.contract_id === contract && e.body.v0.topics[0]?.symbol === 'transfer')
  .map(({ body: { v0: { topics, data } } }) => [topics[1].address, topics[2].address, data.i128 ?? data.map?.find((x) => x.key.symbol === 'amount')?.val.i128].join(' '));

/**
 * One call of `land_presigned`. `checked`: the offer (verifyOffer). The operation has to be, byte for byte, the one that the
 * signed entry, its terms and this deposit give; for the step 'other' with the sender put in as the relayer.
 */
export function checkAttempt(t, step, { checked, deposit, arrival7, wasmSha256 }) {
  const refusal = REFUSALS[step] ?? null;
  const { tx, result, meta } = openRecord(t, !refusal);
  if (step === 'other') must(tx.source !== checked.relayer && tx.source !== checked.recipient, 'Not sent by another relayer.');
  else same(tx.source, checked.relayer, 'Not sent by the relayer the signature names.');
  sameOperation(tx, deliveryOperation({ ...checked, relayer: tx.source }, deposit.message, deposit.attestation), 'Another call than the signed terms and this deposit give.');
  must(checked.validUntilLedger >= t.ledger, 'The signature had expired.');
  if (wasmSha256) must(codeHashes(tx).includes(wasmSha256), 'The transaction does not load the published Wasm.');
  const out = { hash: t.hash, step, ledger: t.ledger, time: Number(t.rpc.createdAt), sender: tx.source, status: t.status, reason: null, kept: null, networkXlm: decimal7(result.feeCharged), declaredXlm: decimal7(BigInt(tx.fee)) };

  if (refusal) {
    same(t.horizon.effects.length, 0, 'Unexpected effect in a failure.');
    same(result.result.results[0].tr.invokeHostFunctionResult.type, 'invokeHostFunctionTrapped', 'Failed for its resources, not refused.');
    out.reason = failureReason(t.rpc.diagnosticEventsXdr, { [checked.contract]: SIGN_FIRST_NAME });
    must(out.reason, 'No error event in the archived diagnostics.');
    same(text(out.reason.error), text(refusal.error), `Refused for another reason: ${out.reason.text}`);
    same(out.reason.contract, checked.contract, `Refused by another contract: ${out.reason.text}`);
    if (refusal.said) same(out.reason.said, refusal.said, `Refused for another reason: ${out.reason.text}`);
    // how far it got: only the dust was minted and forwarded (and all of it was undone)
    const events = meta.diagnostic_events;
    const error = events.findIndex((e) => topicsOf(e)[0]?.symbol === 'error');
    const forwarded = events.slice(0, error).filter((e) => e.event.contract_id === checked.token && topicsOf(e)[0]?.symbol === 'transfer' && topicsOf(e)[2]?.address === checked.recipient);
    same(forwarded.length, step === 'dust' ? 1 : 0, 'USDC moved to the recipient, or did not, against what this refusal shows.');
    if (step === 'dust') {
      same(transfers([forwarded[0].event], checked.token).join(), `${checked.forwarder} ${checked.recipient} ${arrival7}`, 'Another amount was forwarded.');
      must(arrival7 < checked.minArrival7, 'The deposit was not below the signed minimum.');
    }
    return out;
  }

  must(arrival7 >= checked.minArrival7, 'Less arrived than was signed for.');
  const { value, events } = returned(xdr.TransactionMeta.fromXDR(t.rpc.resultMetaXdr, 'base64').v4, result);
  const landed = { account_created: true, fee: checked.fee7, minted: arrival7, recipient: checked.recipient, xlm: checked.xlm7 };
  same(text(value), text(landed), 'The contract returned something else.');
  same(transfers(events, checked.xlmSac).join(), `${checked.relayer} ${checked.recipient} ${checked.xlm7}`, 'The events show another XLM advance.');
  same(transfers(events, checked.token).join(), [`${checked.forwarder} ${checked.recipient} ${arrival7}`, `${checked.recipient} ${checked.relayer} ${checked.fee7}`].join(), 'The events show other transfers.');
  const said = events.filter((e) => e.contract_id === checked.contract);
  same(said.length, 1, 'Not one event of the contract.');
  same(said[0].body.v0.topics.map((v) => v.symbol ?? v.address ?? v.bytes).join(), ['landed', checked.recipient, parseMessage(deposit.message).nonce].join(), 'Another event.');
  out.kept = settlement(t.horizon.effects, checked.recipient, checked.relayer, arrival7, checked.fee7, checked.xlm7, checked.asset);
  compareBalances(meta.operations[0].changes, checked.recipient, checked.relayer, receiptAmount(out.kept), checked.fee7, checked.xlm7, checked.asset);
  return out;
}

/** The second deposit, by Circle's forwarder alone: all of it arrives, and nobody is paid out of it. */
export function checkDirect(t, { checked, deposit, arrival7 }) {
  const { tx, result, meta } = openRecord(t, true);
  const bytes = (h) => nativeToScVal(hexBytes(h, 'bytes'), { type: 'bytes' });
  const call = new Contract(checked.forwarder).call('mint_and_forward', bytes(deposit.message), bytes(deposit.attestation));
  sameOperation(tx, Operation.invokeHostFunction({ func: call.body.invokeHostFunctionOp.hostFunction, auth: [] }), "Not a plain call of Circle's forwarder with this deposit.");
  const { events } = returned(xdr.TransactionMeta.fromXDR(t.rpc.resultMetaXdr, 'base64').v4, result);
  same(transfers(events, checked.token).join(), `${checked.forwarder} ${checked.recipient} ${arrival7}`, 'The events show other transfers.');
  const [code, issuer] = checked.asset.split(':');
  const own = t.horizon.effects.filter((e) => e.account === checked.recipient);
  same(own.length, 1, 'The recipient has more than one effect.');
  same([own[0].type, own[0].asset_code, own[0].asset_issuer, receiptAmount(own[0].amount)].join(), ['account_credited', code, issuer, arrival7].join(), 'The recipient was not credited the whole deposit.');
  const line = (kind) => meta.operations[0].changes.map((c) => c[kind]?.data?.trustline).filter((x) => x?.account_id === checked.recipient);
  same(line('state').length, 1);
  same(line('updated').length, 1);
  same(BigInt(line('updated')[0].balance) - BigInt(line('state')[0].balance), arrival7, 'The ledger credited another amount.');
  same(meta.operations[0].changes.some((c) => Object.values(c)[0]?.data?.account?.account_id === checked.relayer), false, 'The relayer has a part in it.');
  return { hash: t.hash, step: 'direct', ledger: t.ledger, time: Number(t.rpc.createdAt), sender: tx.source, status: t.status, reason: null, kept: decimal7(arrival7), held: decimal7(BigInt(line('updated')[0].balance)), networkXlm: decimal7(result.feeCharged), declaredXlm: decimal7(BigInt(tx.fee)) };
}

/** The signed fee, worked out again from the relayer's recorded quote by the published formula. */
export function checkQuote(quote, checked) {
  const q = quoteFee({ arrival7: checked.minArrival7, xlmAdvance7: checked.xlm7, xlmUsd: quote.price.xlmUsd, networkFeeStroops: BigInt(quote.networkFeeStroops), marginBps: BigInt(quote.policy.bps), minFee7: BigInt(quote.policy.service_fee7) });
  same(q.fee7, checked.fee7, 'The recorded price, network fee and service fee do not give the signed fee.');
  same(text([quote.advanceValue7, quote.networkFee7, quote.service7]), text([q.breakdown.advanceValue7, q.breakdown.networkFee7, q.breakdown.margin7]), 'evidence.json records other parts of the fee.');
  return { fee: decimal7(q.fee7), advance: decimal7(q.breakdown.advanceValue7), network: decimal7(q.breakdown.networkFee7), service: decimal7(q.breakdown.margin7), xlmUsd: quote.price.xlmUsd };
}

// ---------------------------------------------------------------- the whole run

/**
 * Checks a whole run (loadSignFirst). `attesters`: the addresses that signed the earlier Circle deposits, in order.
 * `wasmSha256`: the published Wasm of the contract. Throws at the first thing that does not fit, with its place.
 * Returns { instance, contract, offerId, recipient, relayer, terms, quote, deposits, attempts, order }.
 */
export function verifySignFirst({ evidence, records, burns, messages }, { attesters, wasmSha256, pinned = PINNED }) {
  const { offer } = evidence;
  // the entry out of the delivery itself: everything below is compared with that one
  const delivered = at('ok', () => {
    const { tx } = openRecord(records.ok, true);
    return operationOf(tx).auth.filter((e) => e.credentials.type === 'sorobanCredentialsAddressV2').map((e) => e.toXDR());
  });
  same(delivered.length, 1, 'ok: not one signed entry in the delivery.');
  const entryHash = sha256(delivered[0]);
  const checked = at('offer', () => verifyOffer(offer, { pinned: pinnedFor(offer.relayer, offer, pinned), latestLedger: evidence.signed.at_ledger }));
  same(checked.id, entryHash, 'offer: another signed entry than the one in the delivery.');
  same(evidence.offer_id, entryHash, 'evidence.json: another offer id.');
  same(offer.instance === 'rehearsal', burns === null, 'Burns belong to a Circle deposit.');

  const deposits = Object.fromEntries(DEPOSITS.map((d) => [d, at(`deposit ${d}`, () => {
    const { ledger } = records[Object.keys(STEPS).findLast((s) => STEPS[s] === d)];
    return { name: d, ...checkDeposit(messages[d], burns?.[d], { offer, pin: checked, ledger, attesters }) };
  })]));
  same(new Set(DEPOSITS.map((d) => deposits[d].nonce)).size, 3, 'Two deposits have the same nonce.');

  const commit = at('commit', () => ({ hash: records.commit.hash, step: 'commit', ledger: records.commit.ledger, time: Number(records.commit.rpc.createdAt), sender: offer.relayer, status: 'SUCCESS', reason: null, kept: null, ...checkCommit(records.commit, { offer, entryHash }) }));
  const attempts = [commit];
  for (const [step, d] of Object.entries(STEPS)) {
    if (!d) continue;
    const t = records[step];
    attempts.push(at(`${step} ${t.hash.slice(0, 8)}`, () => {
      const about = { checked, deposit: messages[d], arrival7: deposits[d].arrival7, wasmSha256 };
      return { arrival: decimal7(about.arrival7), ...(step === 'direct' ? checkDirect(t, about) : checkAttempt(t, step, about)) };
    }));
  }
  const by = Object.fromEntries(attempts.map((a) => [a.step, a]));
  same(new Set([checked.recipient, checked.relayer, by.other.sender, by.direct.sender]).size, 4, 'The recipient, the relayers and the last sender are not four accounts.');
  same(receiptAmount(by.direct.held), receiptAmount(by.ok.kept) + deposits.second.arrival7, 'The recipient does not hold what both deposits left.');

  // the order: signed, on the ledger, then every burn; and each attempt after the one before it
  must(evidence.signed.at_ledger <= commit.ledger, 'commit: before the signature.');
  attempts.forEach((a, i) => must(i === 0 || a.ledger > attempts[i - 1].ledger, `${a.step}: not after the step before it.`));
  if (burns) {
    const lastBefore = { dust: commit, first: by.dust, second: by.ok };
    for (const d of DEPOSITS) {
      const { burn } = deposits[d];
      must(commit.time < burn.time, `burn ${d}: not after the commitment on the ledger.`);
      must(commit.lastPossible < burn.time, `burn ${d}: the commitment could still have been applied after it.`);
      must(lastBefore[d].time <= burn.time && burn.time <= by[Object.keys(STEPS).find((s) => STEPS[s] === d)].time, `burn ${d}: out of order.`);
    }
    same(new Set(DEPOSITS.map((d) => deposits[d].burn.hash)).size, 3, 'Two deposits have the same burn.');
  }

  const quote = at('quote', () => checkQuote(evidence.quote, checked));
  at('evidence.json', () => compareSummary(evidence, { attempts, deposits, checked }));
  return {
    instance: offer.instance, contract: checked.contract, offerId: entryHash, recipient: checked.recipient, relayer: checked.relayer, otherRelayer: by.other.sender, lastSender: by.direct.sender,
    terms: { fee: decimal7(checked.fee7), advanceXlm: decimal7(checked.xlm7), minArrival: decimal7(checked.minArrival7), validUntilLedger: checked.validUntilLedger, signedAtLedger: evidence.signed.at_ledger },
    quote, attempts, held: by.direct.held, unchecked: evidence.other_attempts.length,
    deposits: DEPOSITS.map((d) => ({ name: d, arrival: decimal7(deposits[d].arrival7), nonce: deposits[d].nonce, burn: deposits[d].burn && { ...deposits[d].burn, afterCommit: deposits[d].burn.time - commit.time } })),
  };
}

/** evidence.json says what the archived transactions say, in everything a reader would take from it. */
function compareSummary(evidence, { attempts, deposits, checked }) {
  const by = Object.fromEntries(attempts.map((a) => [a.step, a]));
  const iso = (sec) => new Date(sec * 1000).toISOString();
  const stroops = (xlm) => receiptAmount(xlm);
  const { commit, dust, other, ok, used, direct } = evidence.steps;
  for (const a of attempts) {
    const s = evidence.steps[a.step];
    same(text([s.hash, s.ledger, s.status, s.at, s.sent_by]), text([a.hash, a.ledger, a.status, iso(a.time), a.sender]), `another transaction, ledger, status, time or sender in ${a.step}.`);
    must(s.explorer.endsWith(`/${a.hash}`), `a link to another transaction in ${a.step}.`);
    if (a.reason) same(text([s.reason.contract, s.reason.error]), text([a.reason.contract, a.reason.error]), `another reason in ${a.step}.`);
  }
  const amounts = (o) => text(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'boolean' ? v : String(v)]).sort(([a], [b]) => (a < b ? -1 : 1))));
  same(text([commit.memo_hash, commit.could_be_applied_until]), text([checked.id, iso(by.commit.lastPossible)]), 'another memo or time bound in commit.');
  same(amounts({ a: dust.arrival7, b: dust.minArrival7, c: direct.arrival7 }), amounts({ a: deposits.dust.arrival7, b: checked.minArrival7, c: deposits.second.arrival7 }), 'another amount in dust or direct.');
  same(text([other.signed_for, used.used_by]), text([checked.relayer, by.ok.hash]), 'another relayer in other, or delivery in used.');
  same(amounts(ok.landed), amounts({ account_created: true, fee: checked.fee7, minted: deposits.first.arrival7, recipient: checked.recipient, xlm: checked.xlm7 }), 'another delivery in ok.');
  same(amounts({ a: ok.declared_stroops, b: ok.charged_stroops }), amounts({ a: stroops(by.ok.declaredXlm), b: stroops(by.ok.networkXlm) }), 'another network fee in ok.');
  same(text([evidence.recipient, evidence.relayer, evidence.other_relayer, evidence.last_sender, evidence.sign_first_contract]),
    text([checked.recipient, checked.relayer, by.other.sender, by.direct.sender, checked.contract]), 'another account or contract.');
  for (const d of DEPOSITS) {
    const said = evidence.deposits[d];
    same(text([said.cctp_nonce, said.arrival7]), text([deposits[d].nonce, deposits[d].arrival7]), `another nonce or amount in the deposit ${d}.`);
    const { burn } = deposits[d];
    if (!burn) continue;
    const b = evidence.burns[d];
    same(text([b.tx, b.block, b.time, b.amount_usdc6, b.finality_asked_for, b.finality_attested_at, b.sent_by.toLowerCase()]), text([burn.hash, burn.block, iso(burn.time), burn.amount6, burn.finality, burn.attestedAt, burn.sender]), `another burn in the deposit ${d}.`);
    must(b.explorer.endsWith(`/${burn.hash}`), `a link to another burn in the deposit ${d}.`);
  }
}
