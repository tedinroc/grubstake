// Pure checker for the separate, disposable ledger experiment. Used by Node and the offline page.
// This checks internal consistency. It cannot establish node provenance or independent consensus.
import {
  Address,
  Asset,
  Networks,
  Keypair,
  TransactionBuilder,
  scValToNative,
  xdr,
  hash,
} from '@stellar/stellar-sdk';
import { hex, buildMessage } from '../../packages/sdk/src/message.mjs';
import { recipientSignatureValid, checkRecipientInvocation } from '../../packages/sdk/src/land.mjs';
import { decimal7, netReceipt, receiptAmount } from '../../packages/sdk/src/receipt.mjs';
import { quoteFee } from '../../packages/sdk/src/quote.mjs';

const sha = (v) => hex(hash(typeof v === 'string' ? new TextEncoder().encode(v) : v));
function requireCondition(condition) {
  if (!condition) throw new Error('Local comparison failed its consistency check.');
}
function equal(a, b) {
  requireCondition(a === b);
}
// These are ordered JSON arrays and fixed-schema account views from the same run.
function sameRecord(a, b) {
  equal(JSON.stringify(a), JSON.stringify(b));
}

// The service margin published when this experiment was recorded (2% of the arrival, at least 0.05). It is a flat
// 0.05 since 2026-12-22, which is what the archive calls its fixed trial fee.
export const RECORDED_MARGIN_BPS = 200n;

// One wallet's illustrative limits (14.40 minimum, 2% total) at a fixed reference
// price. The margin of that time misses them. The flat 0.05 fits.
export function referenceQuote(marginBps = RECORDED_MARGIN_BPS) {
  const arrival7 = 147_000_000n;
  const { fee7 } = quoteFee({
    arrival7,
    xlmAdvance7: 16_000_000n,
    xlmUsd: '0.1111375',
    networkFeeStroops: 197_879n,
    marginBps,
  });
  return netReceipt({ arrival7, fee7, minNet7: 144_000_000n, maxFeeBps: 200n });
}

export const pinnedComparison = '922259fa459561ed42d39aa0e64b21879114d487f921dc30386a7c5c9ac1b912';

export function verifyComparison(book, gangwayWasm, mockHash) {
  const pass = Networks.STANDALONE;
  equal(book.schema, 'grubstake/comparison-local-v1');
  equal(book.network.rpc.passphrase, pass);
  equal(book.network.rpc.protocolVersion, 30);
  equal(book.network.baseReserveStroops, 5_000_000);
  equal(book.network.networkMode, 'none');
  equal(book.network.exposedPorts, 0);
  equal(
    book.network.image,
    'stellar/quickstart@sha256:f71acf58972277966ca954ae24c8cec4c028b1dd7e0ee2d588d50e099e6ae14c',
  );
  equal(book.asset, 'TESTUSD');
  equal(book.reprice.maxPercent, '2');
  equal(book.reprice.min, '14.40');
  equal(book.reprice.xlmUsd, '0.1111375');
  equal(book.reprice.networkStroops, '197879');
  equal(book.reprice.current, 'stop');
  equal(book.amount7, '147000000');
  equal(book.advance7, '16000000');
  const coin = new Asset(book.asset, book.issuer);
  const sac = coin.contractId(pass),
    xlm = Asset.native().contractId(pass);
  const { wallet, gangway, mock } = book;
  equal(gangway.hash, sha(gangwayWasm));
  equal(mock.hash, mockHash);
  const flat = referenceQuote(0n);
  equal(referenceQuote().ok, false);
  equal(flat.ok, true);
  equal(book.reprice.fixed7, String(flat.fee7));
  equal(flat.fee7, 2300192n);
  const address = (v) => Address.fromScAddress(v).toString();
  // Every transaction has its own public envelope, result and metadata.
  const hashes = new Set(),
    users = new Set(),
    messages = new Set();
  let previousLedger = 0,
    previousWallet = null;
  function checkTransaction(item, keys, success) {
    const r = item.raw;
    equal(r.status, success ? 'SUCCESS' : 'FAILED');
    equal(r.feeBump, false);
    const tx = TransactionBuilder.fromXDR(r.envelopeXdr, pass);
    equal(item.hash, hex(tx.hash()));
    if (r.txHash) equal(r.txHash, item.hash);
    requireCondition(!hashes.has(item.hash));
    hashes.add(item.hash);
    requireCondition(r.ledger > previousLedger);
    previousLedger = r.ledger;
    equal(keys[0], tx.source);
    equal(keys.length, tx.signatures.length);
    for (const k of keys) {
      const pk = Keypair.fromPublicKey(k);
      const matched = tx.signatures.filter(
        (s) => hex(s.hint.value) === hex(pk.signatureHint()) && pk.verify(tx.hash(), s.signature),
      );
      equal(matched.length, 1);
    }
    const result = xdr.TransactionResult.fromXdr(r.resultXdr, 'base64');
    equal(result.result.type, success ? 'txSuccess' : 'txFailed');
    equal(String(result.feeCharged), item.charged);
    requireCondition(result.feeCharged > 0n && result.feeCharged <= BigInt(tx.fee));
    const meta = xdr.TransactionMeta.fromXdr(r.resultMetaXdr, 'base64');
    const info = meta.toJson().v4;
    equal(info.operations.length, success ? tx.operations.length : 0);
    const diagnostics = meta.v4.diagnosticEvents;
    sameRecord(
      diagnostics.map((e) => e.toXdr('base64')),
      r.diagnosticEventsXdr ?? [],
    );
    if (!success) {
      const errors = info.diagnostic_events.filter((e) => e.event.body.v0.topics[0]?.symbol === 'error');
      equal(errors[0].event.contract_id, mock.contract);
      equal(errors[0].event.body.v0.topics[1]?.error?.contract, 9003);
      equal(errors[0].in_successful_contract_call, false);
    }
    return { tx, info, meta };
  }
  // Reconcile Horizon balances and sponsorship counts with the underlying ledger entries.
  function validateFrame(f, g) {
    const items = new Map();
    requireCondition(f.data.latestLedger >= previousLedger);
    for (const entry of f.data.entries) {
      const raw = xdr.LedgerEntryData.fromXdr(entry.xdr, 'base64').toJson();
      const key = xdr.LedgerKey.fromXdr(entry.key, 'base64').toJson();
      const type = raw.account ? 'account' : 'trustline';
      const actual = raw[type];
      equal(actual.account_id, key[type].account_id);
      requireCondition([g, wallet].includes(actual.account_id));
      if (type === 'trustline') {
        sameRecord(actual.asset, key[type].asset);
        equal(actual.asset.credit_alphanum12.issuer, book.issuer);
        equal(actual.asset.credit_alphanum12.asset_code, book.asset);
      }
      const index = type + actual.account_id;
      requireCondition(!items.has(index));
      items.set(index, actual);
      requireCondition(entry.lastModifiedLedgerSeq <= f.data.latestLedger);
    }
    for (const [who, view] of [
      [g, f.user],
      [wallet, f.wallet],
    ]) {
      const account = items.get('account' + who),
        line = items.get('trustline' + who);
      if (!view) {
        requireCondition(!account && !line);
        continue;
      }
      equal(view.account, who);
      equal(account.num_sub_entries, view.entries);
      const v2 = account.ext?.v1?.ext?.v2;
      equal(v2?.num_sponsored ?? 0, view.numSponsored);
      equal(v2?.num_sponsoring ?? 0, view.numSponsoring);
      equal(BigInt(account.balance), receiptAmount(view.native));
      equal(BigInt(line.balance), receiptAmount(view.balance));
      equal(BigInt(line.limit), receiptAmount(view.limit));
      requireCondition(line.flags & 1 && view.authorized);
    }
  }

  equal(book.setup.length, 8);
  const stage = book.setup.map((x, i) =>
    checkTransaction(x, [i === 7 ? wallet : i === 6 ? book.issuer : book.deployer], true),
  );
  for (const [i, value, ids] of [
    [0, xlm],
    [1, sac],
    [2, mock.hash],
    [3, mock.contract, [sac]],
    [4, gangway.hash],
    [5, gangway.contract, [xlm, sac, mock.contract]],
  ]) {
    const { tx, meta } = stage[i];
    const op = tx.operations[0];
    equal(tx.operations.length, 1);
    const v = scValToNative(meta.v4.sorobanMeta.returnValue);
    equal(typeof v === 'string' ? v : hex(v), value);
    if (i === 2 || i === 4) equal(sha(op.func.wasm), value);
    if (ids) {
      const c = op.func.createContractV2;
      equal(hex(c.executable.wasmHash.value), i === 3 ? mock.hash : gangway.hash);
      sameRecord(
        c.constructorArgs.map((x) => scValToNative(x)),
        ids,
      );
    }
  }
  const control = stage[6].tx.operations[0].func.invokeContract;
  equal(address(control.contractAddress), sac);
  equal(control.functionName.toString(), 'set_admin');
  equal(scValToNative(control.args[0]), mock.contract);
  equal(stage[7].tx.operations[0].line.toString(), coin.toString());
  // Inspect one fresh address through failure, retry and the duplicate simulation.
  function checkFlow(r, mode, fault) {
    equal(r.mode, mode);
    equal(r.fault, fault);
    const isSplit = mode === 'defer',
      cost = mode === 'fixed' ? 2300192n : 0n;
    equal(r.expectedFee7, String(cost));
    const g = r.recipient,
      nonce = r.nonce;
    requireCondition(!users.has(g) && !messages.has(nonce));
    users.add(g);
    messages.add(nonce);
    const wire = buildMessage({ nonce, recipient: g, amount6: 14700000n });
    const names = [
      ...(isSplit ? ['Deferred setup'] : []),
      ...(fault ? ['Rejected', 'Retried'] : ['Delivered']),
    ];
    sameRecord(
      r.txs.map((x) => x.kind),
      names,
    );
    const expected = [
      'before',
      ...names.map((k) => (k === 'Deferred setup' ? 'enrolled' : k)),
      'duplicate stopped in simulation',
    ];
    sameRecord(
      r.states.map((t) => t.step),
      expected,
    );
    const first = r.states[0],
      last = r.states.at(-1);
    validateFrame(first, g);
    equal(first.user, null);
    if (previousWallet) sameRecord(first.wallet, previousWallet);
    let total = 0n,
      failPaid = 0n,
      authDigest = null;
    const transitions = [];
    for (const [idx, t] of r.txs.entries()) {
      const current = r.states[idx + 1],
        prior = r.states[idx];
      const enrolled = t.kind === 'Deferred setup',
        ok = t.kind !== 'Rejected',
        settled = ok && !enrolled;
      const { tx, info } = checkTransaction(t, enrolled ? [wallet, g] : [wallet], ok);
      validateFrame(current, g);
      requireCondition(t.raw.ledger > prior.data.latestLedger);
      const paid = BigInt(t.charged);
      total += paid;
      if (!ok) failPaid += paid;
      const advanced = !isSplit && settled ? 16000000n : 0n;
      equal(receiptAmount(prior.wallet.native) - receiptAmount(current.wallet.native), advanced + paid);
      equal(receiptAmount(current.wallet.balance) - receiptAmount(prior.wallet.balance), settled ? cost : 0n);
      equal(current.wallet.numSponsoring - first.wallet.numSponsoring, isSplit ? 3 : 0);
      if (!ok) sameRecord(current.user, prior.user);
      if (isSplit || settled) {
        const u = current.user;
        equal(u.sponsor, isSplit ? wallet : null);
        equal(u.lineSponsor, u.sponsor);
        equal(u.numSponsored, isSplit ? 3 : 0);
        equal(u.entries, 1);
        equal(u.native, decimal7(advanced));
        equal(u.balance, decimal7(settled ? 147000000n - cost : 0n));
      }
      const edits = info.operations
        .flatMap((op) => op.changes)
        .flatMap((e) => (e.created ? [e.created] : e.updated ? [e.updated] : []));
      const rows = edits.filter(
        (item) => item.data.account?.account_id === g || item.data.trustline?.account_id === g,
      );
      if (ok) {
        const a = rows.filter((e) => e.data.account).at(-1);
        const l = rows.filter((e) => e.data.trustline).at(-1);
        if (enrolled || !isSplit) {
          equal(a.ext?.v1?.sponsoring_id ?? null, current.user.sponsor);
          equal(BigInt(a.data.account.balance), advanced);
        }
        equal(l.ext?.v1?.sponsoring_id ?? null, current.user.lineSponsor);
        equal(l.data.trustline.asset.credit_alphanum12.issuer, book.issuer);
        equal(l.data.trustline.asset.credit_alphanum12.asset_code, book.asset);
        equal(BigInt(l.data.trustline.balance), receiptAmount(current.user.balance));
      } else equal(rows.length, 0);
      if (enrolled) {
        const [a, b, c, d] = tx.operations;
        sameRecord(
          tx.operations.map((v) => v.type),
          ['beginSponsoringFutureReserves', 'createAccount', 'changeTrust', 'endSponsoringFutureReserves'],
        );
        equal(a.sponsoredId, g);
        equal(b.destination, g);
        equal(receiptAmount(b.startingBalance), 0n);
        equal(c.line.toString(), coin.toString());
        equal(c.source, g);
        equal(d.source, g);
        equal(receiptAmount(c.limit), (1n << 63n) - 1n);
      } else {
        equal(tx.operations.length, 1);
        const op = tx.operations[0],
          fn = op.func.invokeContract;
        equal(address(fn.contractAddress), isSplit ? mock.contract : gangway.contract);
        equal(fn.functionName.toString(), isSplit ? 'mint_and_forward' : 'land');
        const args = fn.args.map((x) => scValToNative(x));
        equal(args.length, isSplit ? 2 : 6);
        equal(hex(args.at(-2)), hex(wire));
        equal(hex(args.at(-1)), ok ? sha(wire) : '0'.repeat(64));
        if (!isSplit) {
          const [relayer, bind, fee, advance] = args;
          const sources = op.auth.filter((a) => a.credentials.type === 'sorobanCredentialsSourceAccount');
          equal(sources.length, 1);
          equal(op.auth.length, 2);
          equal(hex(sources[0].rootInvocation.function.contractFn.toXdr()), hex(fn.toXdr()));
          equal(relayer, wallet);
          equal(hex(bind), nonce);
          equal(fee, cost);
          equal(advance, 16000000n);
          const entries = op.auth.filter((a) => a.credentials.type === 'sorobanCredentialsAddressV2');
          equal(entries.length, 1);
          const entry = entries[0];
          equal(address(entry.credentials.addressV2.address), g);
          requireCondition(recipientSignatureValid(entry, g, pass));
          equal(entry.credentials.addressV2.signatureExpirationLedger, r.expires);
          requireCondition(t.raw.ledger <= r.expires);
          checkRecipientInvocation(
            entry.rootInvocation,
            {
              contractId: gangway.contract,
              relayer,
              fee,
              xlm: advance,
              bindHex: nonce,
              usdc: sac,
            },
            g,
          );
          const digest = sha(entry.toXdr());
          if (authDigest) equal(digest, authDigest);
          authDigest = digest;
        }
      }
      transitions.push({
        kind: t.kind,
        hash: t.hash,
        ledger: t.raw.ledger,
        operations: tx.operations.length,
        committed: info.operations.length,
        chargedXlm: decimal7(paid),
        sponsoredUnits: current.wallet.numSponsoring - first.wallet.numSponsoring,
        exists: !!current.user,
        token: current.user?.balance ?? null,
        native: current.user?.native ?? null,
      });
    }
    equal(r.duplicateSimulation, 'HostError: Error(Contract, #9002)');
    validateFrame(last, g);
    sameRecord(last.user, r.states.at(-2).user);
    sameRecord(last.wallet, r.states.at(-2).wallet);
    previousWallet = last.wallet;
    return {
      mode,
      fault,
      transactions: r.txs.length,
      networkXlm: decimal7(total),
      failedNetworkXlm: decimal7(failPaid),
      reserveUnits: isSplit ? 3 : 0,
      recoverableReserveXlm: decimal7(isSplit ? 15000000n : 0n),
      userXlm: last.user.native,
      userTestUsd: last.user.balance,
      chargedTestUsd: decimal7(cost),
      recipientApprovals: 1,
      authorizationSha256: authDigest,
      stoppedDuplicateInSimulation: true,
      transitions,
    };
  }
  const warmup = checkFlow(book.warmup, 'grant', false);
  const results = [];
  for (const fault of [false, true])
    for (const mode of ['defer', 'grant', 'fixed'])
      results.push(checkFlow(book.flows[results.length], mode, fault));
  equal(book.flows.length, 6);
  equal(hashes.size, 20);
  return {
    sha256: sha(JSON.stringify(book)),
    started: book.start,
    finished: book.end,
    network: book.network,
    mock: book.mock,
    gangway: book.gangway,
    archiveTransactions: hashes.size,
    comparisonTransactions: 11,
    setupTransactions: book.setup.length,
    excludedWarmup: warmup,
    results,
  };
}
