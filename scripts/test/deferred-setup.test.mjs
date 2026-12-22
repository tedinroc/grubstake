// These are isolated lab controls. The normal test suite never starts Docker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { xdr } from '@stellar/stellar-sdk';
import { loadComparison } from '../../examples/deferred-setup/replay.mjs';
import { verifyComparison, pinnedComparison } from '../../examples/deferred-setup/check.mjs';

const { comparison: data, report, mockHash } = loadComparison();
const wasm = readFileSync(new URL('../../wasm/gangway.wasm', import.meta.url));
function reject(mutator) {
  const other = structuredClone(data);
  mutator(other);
  // Exercise the consistency checks directly, even if an outer file digest was recomputed.
  assert.throws(() => verifyComparison(other, wasm, mockHash));
}
test('separate local ledger covers eight setup transactions, one warm-up and eleven comparisons', () => {
  assert.equal(report.sha256, pinnedComparison);
  assert.equal(report.network.rpc.protocolVersion, 30);
  assert.equal(report.archiveTransactions, 20);
  assert.equal(report.comparisonTransactions, 11);
  assert.equal(report.excludedWarmup.networkXlm, '1.5007107');
  assert.deepEqual(
    report.results.map((x) => x.transactions),
    [2, 1, 1, 3, 2, 2],
  );
  assert.deepEqual(
    report.results.map((x) => x.networkXlm),
    ['0.0023660', '0.0040209', '0.0043279', '0.0032120', '0.0059648', '0.0065519'],
  );
});
test('all controls preserve the same original message and one recipient approval', () => {
  for (const [i, r] of report.results.entries()) {
    assert.equal(r.recipientApprovals, 1);
    assert.equal(r.stoppedDuplicateInSimulation, true);
    assert.equal(r.userTestUsd, i % 3 === 2 ? '14.4699808' : '14.7000000');
    assert.equal(r.userXlm, i % 3 === 0 ? '0.0000000' : '1.6000000');
    assert.equal(r.recoverableReserveXlm, i % 3 === 0 ? '1.5000000' : '0.0000000');
  }
  const probes = report.results.slice(3).map((x) => x.transitions.find((v) => v.kind === 'Rejected'));
  assert.deepEqual(
    probes.map((x) => x.committed),
    [0, 0, 0],
  );
  assert.deepEqual(
    probes.map((x) => x.exists),
    [true, false, false],
  );
  assert.deepEqual(
    probes.map((x) => x.token),
    ['0.0000000', null, null],
  );
  assert.deepEqual(
    probes.map((x) => x.sponsoredUnits),
    [3, 0, 0],
  );
  assert.deepEqual(
    probes.map((x) => x.chargedXlm),
    ['0.0008460', '0.0019402', '0.0022128'],
  );
});
test('wrong network, deployment, asset and missing or duplicated transaction records fail closed', () => {
  reject((b) => {
    b.network.rpc.passphrase = 'test';
  });
  reject((b) => {
    b.network.networkMode = 'host';
  });
  reject((b) => {
    b.network.baseReserveStroops--;
  });
  reject((b) => {
    b.asset = 'USDC';
  });
  reject((b) => {
    b.gangway.hash = b.mock.hash;
  });
  reject((b) => {
    b.mock.contract = b.gangway.contract;
  });
  reject((b) => {
    b.setup.pop();
  });
  reject((b) => {
    b.flows[2] = b.flows[1];
  });
  reject((b) => {
    b.flows[4].txs.pop();
  });
  assert.throws(() => verifyComparison(data, new Uint8Array(), mockHash));
  assert.throws(() => verifyComparison(data, wasm, '0'.repeat(64)));
});
test('a changed recipient signature fails even if the transaction hash is preserved', () => {
  reject((b) => {
    const raw = b.flows[0].txs[0].raw;
    const env = xdr.TransactionEnvelope.fromXdr(raw.envelopeXdr, 'base64');
    env.v1.signatures[1].signature.value[0] ^= 1;
    raw.envelopeXdr = env.toXdr('base64');
  });
});
test('a different fault or a missing fee is not evidence for a matched failure', () => {
  reject((b) => {
    b.flows[3].txs[1].raw.diagnosticEventsXdr = [];
  });
  reject((b) => {
    b.flows[4].txs[0].charged = '0';
  });
  reject((b) => {
    b.flows[4].txs[0].raw.status = 'SUCCESS';
  });
  reject((b) => {
    b.flows[5].txs[0].raw.resultMetaXdr = b.flows[5].txs[1].raw.resultMetaXdr;
  });
  reject((b) => {
    b.flows[5].expectedFee7 = '0';
  });
  reject((b) => {
    b.flows[5].expires--;
  });
});
test('reserves, empty accounts and balances must match both RPC XDR and Horizon projections', () => {
  reject((b) => {
    b.flows[3].states[2].user = null;
  });
  reject((b) => {
    b.flows[3].states[1].user.lineSponsor = null;
  });
  reject((b) => {
    b.flows[3].states[1].wallet.numSponsoring--;
  });
  reject((b) => {
    b.flows[4].states[1].user = b.flows[3].states[1].user;
  });
  reject((b) => {
    b.flows[4].states[2].data.entries.pop();
  });
  reject((b) => {
    b.flows[5].states[2].user.balance = '14.7000000';
  });
  reject((b) => {
    b.flows[5].states[2].wallet.native = '1.6000000';
  });
});
test('a transaction replay is a distinct simulation after final delivery', () => {
  reject((b) => {
    b.flows[0].duplicateSimulation = 'HostError: Error(Contract, #9003)';
  });
  reject((b) => {
    b.flows[1].states.pop();
  });
  reject((b) => {
    b.flows[3].nonce = b.flows[0].nonce;
  });
  reject((b) => {
    b.flows[4].recipient = b.flows[2].recipient;
  });
});
