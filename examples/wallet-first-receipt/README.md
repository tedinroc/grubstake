# First USDC deposit in a wallet

Can a wallet leave a new `G...` address unopened until a CCTP deposit arrives? This example shows when Grubstake helps,
when it does not, and what a wallet has to provide. It never asks for a key and sends nothing to any chain.

## 1. Six recipient states

Node 22.12 or later, no install:

```sh
npm run wallet
npm run wallet -- --amount 25 --min 24.5   # your own amount and limit
npm run wallet -- --live                   # also reads three public testnet accounts from Horizon
```

The default is 14.70 USDC, counted after Circle's own fee. The wallet in the example wants to keep at least 14.40. It also
refuses a fee above 2% of the arrival (`--bps 200`). Both are the wallet's own limits, not part of the price. The XLM
price and network fee are fixed inputs, not live quotes, and the fee is the [published policy](../../docs/fee-policy.md).

| Recipient | Decision | USDC kept | XLM kept | Cost (service + network) |
|---|---|---:|---:|---:|
| No account | Review, then sign | 14.4699808 | 1.6 | 0.0521992 |
| Account with 2 XLM, no USDC trustline | Review, then sign | 14.6478008 | its own 2 | 0.0521992 |
| USDC trustline with room | Direct delivery | all | its own | none, Grubstake is not needed |
| Trustline one unit short of room | Stop | | | The trustline must have room for the full arrival first |
| Recipient cannot sign an authorization | Stop | | | Keep the wallet's pending or sponsored route |
| Provider does not offer this route | Stop | | | Keep the provider's decision |

In the first row the recipient signs a fee of 0.2300192 USDC. 0.1778200 of it buys the 1.6 XLM they keep.

The limits belong to the wallet. If a quote misses one, the code stops before asking for a signature. Try
`npm run wallet -- --min 14.60`: the new account then stops with `BelowMinimum`.

The command also decodes the five archived Circle messages and checks route, recipient and amounts
([`inspect.mjs`](../../scripts/probe/inspect.mjs)). It does not authenticate Circle's attestation.

## 2. Connect a wallet signer

```sh
npm ci
npm run wallet:signer
```

[`wallet-demo.mjs`](wallet-demo.mjs) runs the full sequence on a simulated ledger with temporary keys: prepare, review, one
`signAuthEntry`, one submit. A deposit of 25 is signed with a fee of 0.2438000 and leaves 24.7562000 USDC and 1.6 XLM, at the
simulator's own price and network fee.

[`receiveWithWallet`](../../packages/sdk/src/deposit-wallet.mjs) accepts a
[SEP-43](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0043.md) wallet with `getAddress`, `getNetwork`
and `signAuthEntry`. **Testnet only.** No private key crosses this interface. A wallet that signs only transactions, or cannot
sign for an address with no account, cannot use this route.

| Input | What the integration supplies |
|---|---|
| `pinned`, `recipient` | The app's pinned deployment and a `G...` address the wallet controls. |
| `messageHex`, `attestationHex` | One existing Circle message and its attestation. Circle verifies the attestation when it runs. |
| `checkProvider(transfer)` | Your own confirmation that this exact route is supported. Called before the review, before signing and before release. |
| `review(receipt)` | Show USDC kept, XLM kept, cost, recipient, network, relayer, contract, nonce and expiry. Only a returned `true` lets the wallet sign. |
| `limits` | `minNet7`, `maxFee7`, `maxFeeBps`: the least to keep, and the most the signed fee may be, in 7-decimal units or basis points. Any other key is refused. They hold for the whole attempt. |
| `api`, `fetchImpl`, `rpcFetch` | A relayer you trust and public endpoints. The demo injects fakes. |

What the adapter enforces:

- A ready account gets a direct handoff. An ineligible one stops. Neither is asked to sign.
- Provider checks and wallet reads time out after ten seconds. Review and signing share 60 seconds, and a late answer cannot
  release an expired receipt.
- A higher price needs a new approval. A new quote that only lowers the approved cost is signed without a second review. The
  limits are checked again on every quote.
- A refusal after signing can leave an earlier authorization at the RPC or relayer. Keep the original message and check its
  status before trying again. **Never burn twice for one deposit.** A Stellar rollback cannot reverse a burn on the source chain.

The [adapter tests](../../packages/sdk/test/deposit-wallet.test.mjs) cover both authorization formats, refusal, timeouts and
changed fees with a simulated signer. They do not show support from any third-party wallet. More on each module is in the
[SDK guide](../../packages/sdk/README.md).

## 3. Compare with sponsoring first

If the account should exist even when delivery fails, or the recipient will be offline, sponsor the account and trustline
instead. [The same deposit through both routes](../deferred-setup/README.md) shows the costs and what each leaves behind.
