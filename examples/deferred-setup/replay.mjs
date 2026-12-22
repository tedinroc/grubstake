// Reads one comparison archive. No wallet, Docker daemon or network is required.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { verifyComparison, pinnedComparison } from './check.mjs';

const data = (url) => readFileSync(new URL(url, import.meta.url));
export function loadComparison(file) {
  const comparison = JSON.parse(file ? readFileSync(file) : data('archive.json'));
  const mockHash = data('../../wasm/mock_forwarder.wasm.sha256').toString('utf8').slice(0, 64);
  const report = verifyComparison(comparison, data('../../wasm/gangway.wasm'), mockHash);
  if (!file) assert.equal(report.sha256, pinnedComparison, 'Unexpected bundled local comparison.');
  return { comparison, mockHash, report };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  const paths = args.filter((v) => v !== '--json');
  if (paths.length > 1 || paths.some((v) => v.startsWith('-')))
    throw Error('Use npm run study:setup -- [local-run.json] [--json]');
  const { report } = loadComparison(paths[0]);
  if (args.includes('--json')) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else {
    console.log('Checked', report.archiveTransactions, 'transactions on a disposable standalone Stellar ledger.');
    console.log(
      'Eight setup transactions and one warm-up excluded. Warm-up fee',
      report.excludedWarmup.networkXlm,
      'XLM.',
    );
    console.table(
      report.results.map(
        ({ mode, fault, transactions, networkXlm, recoverableReserveXlm, userXlm, userTestUsd }) => ({
          mode,
          fault,
          transactions,
          networkXlm,
          recoverableReserveXlm,
          userXlm,
          userTestUsd,
        }),
      ),
    );
    console.log(
      'One recipient approval in each run. A rejected forward leaves the sponsored account and line in place.',
    );
    console.log('Grubstake rolls both back. Both routes pay network fees and permit a retry.');
    console.log('Only TESTUSD and MockForwarder. No public settlement, Circle transfer or market outcome.');
  }
}
