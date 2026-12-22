# Is it enough to sponsor when the deposit arrives?

A wallet can wait for a deposit, sponsor the new account and trustline in one classic transaction, then forward in a second
one. That works, and it had the lowest network fees here. **Keep that route when the account should survive an unsuccessful
delivery.** Grubstake makes the account depend on the delivery. Both routes needed one approval from the recipient.

## Replay it in under a minute

With Node 22.12 or later and `npm ci` done, run `npm run study:setup`. No Docker, wallet or network is needed.

The [archive](archive.json) came from a disposable [Stellar Quickstart](https://github.com/stellar/quickstart) node, Core 30.0.0
in local mode. The asset is a local TESTUSD, the source messages are synthetic, and the
[mock forwarder](../../contracts/mock-forwarder/src/lib.rs) checks a test digest. The contract under test is the same
[Grubstake Wasm](../../wasm/gangway.wasm) as in the [Circle testnet evidence](../../docs/evidence/README.md). These six runs do
not measure Circle's reliability, customer behavior or public network prices.

## One deposit of 14.70 TESTUSD per run

Each run starts from a fresh, empty `G...` address, and the wallet pays the network fees. Each of the three routes ran twice:
once with immediate success, once with an injected rejection followed by a retry of the same message.

| Route | Transactions | Network fee, XLM | Reserve sponsored, XLM | XLM owned by recipient | TESTUSD delivered |
|---|---:|---:|---:|---:|---:|
| Sponsor when the deposit arrives | 2 | 0.0023660 | 1.5 | 0 | 14.7000000 |
| Grubstake, wallet gives the XLM away | 1 | 0.0040209 | 0 | 1.6 | 14.7000000 |
| Grubstake with the flat fee | 1 | 0.0043279 | 0 | 1.6 | 14.4699808 |

- The 1.5 XLM of sponsored reserve lowers the sponsor's available balance. It can be released later, so it is not a permanent
  expense.
- In both Grubstake runs the recipient owns the 1.6 XLM, including the minimum balance.
- In the second row the wallet is not repaid. In the third it receives 0.2300192 TESTUSD. That is the
  [published flat fee](../../docs/fee-policy.md) at 0.1111375 USD per XLM and a network fee of 197,879 stroops
  (`referenceQuote` in [check.mjs](check.mjs)). It does not depend on the local ledger's own, lower network fees.

## What remains after delivery fails

| Route | State just after rejection | Fee for rejected transaction in XLM | Transactions including retry | Network XLM including retry |
|---|---|---:|---:|---:|
| Sponsor when the deposit arrives | Empty account and trustline, three sponsored reserve units | 0.0008460 | 3 | 0.0032120 |
| Grubstake, wallet gives the XLM away | No account, no trustline | 0.0019402 | 2 | 0.0059648 |
| Grubstake with the flat fee | No account, no trustline | 0.0022128 | 2 | 0.0065519 |

How the rejection was made: the [runner](run.mjs) first simulates a valid call, then sends an invalid **mock** proof of the same
length. The first diagnostic error must come from MockForwarder with code 9003. This is a controlled contract failure. An
ordinary wallet should stop a known error before sending.

- **Sponsoring.** One setup transaction holds the sponsorship, the account with zero balance, the trustline and the end of the
  sponsorship. The user signs it once. The wallet can retry the forward into the existing account.
- **Grubstake.** The user approves the payer, nonce, fee and advance, and the matching trustline and payment calls.
- **Retries.** Both reuse the exact unexpired approval from the rejected call. After success, forwarding the same message again
  returns 9002. A later retry, after expiry or with a new quote, may need another approval. A burn on a source chain is outside
  any Stellar rollback.

## What is checked

The [checker](check.mjs) decodes the local receipts and ledger entries, verifies the transaction signatures and the recipient's
authorizations, checks both uploaded programs against the project's digests, reconciles state and fee changes, and compares the
mock error with the recorded receipt.

Setting up the lab used eight transactions. One earlier Grubstake call, costing 1.5007107 XLM, warmed the contracts. Neither is in
the tables. They and the 11 compared transactions can all be verified from the same file. A local archive shows only that the
record is consistent with itself. For independent reproduction, use a fresh node.

## Optional fresh run

Build both Wasm files with the [project toolchain](../../docs/testing.md#everything-ci-checks). Use a local Docker engine with a Unix socket, bash and space for the Quickstart image. The first pull needs internet access. The runner pins the image manifest, selects local Protocol 30 with testnet resource limits, disables container networking and exposes no ports or host files. The SDK calls the local RPC through `docker exec`. Every key is new, held only in memory by the runner. The container is removed on exit. Docker may retain the image.

```sh
npm ci --ignore-scripts --no-fund --no-audit
stellar contract build
lab="$(mktemp -d)"
bash examples/deferred-setup/node.sh "$PWD" "$lab/observed.json"
node examples/deferred-setup/replay.mjs "$lab/observed.json" --json > "$lab/checked.json"
```

A different run should have fresh addresses, signatures, hashes and ledger numbers. Expect some network fee variation as ledger distances change. Compare the state transitions, recipient amounts, error codes and operation counts. The bundled archive is pinned separately. Fresh runs must pass all consistency checks before the runner writes an output file. No public node or Circle credential is required.
