# Grubstake SDK

Plain JavaScript modules for landing a first CCTP deposit at a new Stellar `G...` address. The page, the relayer and the wallet
examples in this repository all run this code. **Stellar testnet only, not audited, and not published to npm.**

It needs Node 22.12 or later, or a current browser with a bundler, and `@stellar/stellar-sdk` 17.5.0. To use it in another project,
pack it from a clone:

```sh
npm pack ./grubstake/packages/sdk                                          # writes grubstake-sdk-0.1.0.tgz
npm install ./grubstake-sdk-0.1.0.tgz @stellar/stellar-sdk@17.5.0
```

The examples in this repository import the files in `src/` directly.

## Receive a deposit with a wallet

`receiveWithWallet` takes one attested Circle message and does the rest: it checks whether the account needs Grubstake at all, asks
the relayer for terms, shows them to the user through your `review`, asks the wallet for one signature, measures the signed
landing on a public RPC, and lets the relayer submit it.

```js
import { receiveWithWallet } from 'grubstake-sdk';
import { relayerApi } from 'grubstake-sdk/page';
import { PINNED } from './deployment.mjs'; // your copy of apps/web/deployment.mjs

const { route, landed } = await receiveWithWallet({
  pinned: PINNED, recipient, messageHex, attestationHex, wallet,
  api: relayerApi({ base: RELAYER_URL }),
  checkProvider: async (transfer) => offersRoute(transfer),
  review: async (receipt) => showAndConfirm(receipt),
  limits: { minNet7: 240_000_000n, maxFee7: 5_000_000n },
});
```

Amounts ending in `7` are bigints with 7 decimals, so `240_000_000n` is 24 USDC.

**What comes back**

| `route.route` | Meaning | What to do |
|---|---|---|
| `'review'`, with `landed` | it landed. `landed.hash` is the Stellar transaction | show it |
| `'review'`, with `stopped: true` | the network asked for more and the user said no. `text` says why | offer to try again |
| `'direct'` | the account already has a trustline with room | deliver with Circle's forwarder. Nothing was signed |
| `'stop'` | this route does not fit. `route.reason` says why | keep your existing route. Nothing was signed |

Anything that goes wrong after that throws. A refusal has a `code`, and `released` says how many signed authorizations had already
left the wallet. If it is above zero, look the recipient up on the ledger before trying again. **A failed landing is never a reason
to burn again.** The same message stays valid.

**What your `review` should show.** The receipt is frozen. Keep these three apart, because the XLM is not a cost:

| Show | From the receipt |
|---|---|
| USDC you keep | `net7` |
| XLM you keep | `xlmAdvance7` |
| What it cost you | `margin7 + networkFee7`, or `margin7` alone when `networkFeeCovered` is `true` |

`fee7` is the total the user signs. It is the cost plus `advanceValue7`, the price of the XLM they keep. When `networkFeeCovered` is
`true`, the relayer pays the network fee itself: the cost is `margin7` alone, and `networkFee7` is what the relayer pays, not part of
`fee7`. The SDK recomputes the fee either way and refuses terms that do not add up. A relayer sets this per landing; the one in this
repository does so only for a transfer it burned from its own test wallet. `change` is `'first'` for the first terms and `'higher'`
when the network asked for more than was quoted. If the relayer pays the network fee and the advance and the fee are no worse, those
new terms are signed without another review. Only a returned `true` lets the wallet sign.

**What to supply yourself**

- **`pinned`**: the deployment, shipped inside your app and never fetched. Anyone can deploy the same contract bound to another
  token, so the contract address matters, not only the code hash.
- **`api`**: a relayer. The hosted demo's API sends no CORS headers, so a web page on another origin cannot call it. Run your own
  ([hosting](../../docs/hosting.md)), or pass any function with the same shape: `api(path)` for GET, `api(path, body)` for POST.
- **`checkProvider`**: your own answer to "does our product support this transfer?".
- **`wallet`**: a [SEP-43](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0043.md) object with `getAddress`,
  `getNetwork` and `signAuthEntry`. It must be able to sign an authorization entry for an address that has no account yet.

Run it on a simulated ledger with `npm run wallet:signer`. The [walkthrough](../../examples/wallet-first-receipt/README.md) lists every
rule and time limit.

## Only connect a wallet

If your page already runs `landFlow`, use `connectWallet` and `walletSigner` from
[`wallet-signer.mjs`](src/wallet-signer.mjs) to sign with an extension in place of a key held by the page. The wallet is shown the
whole authorization, never only a hash. Its account and network are read again before and after each prompt. The page in
[`apps/web`](../../apps/web/app.js) does this with the Varial wallet's client, `@stellar/varial-sdk`. It has been tested with a
simulated extension only.

## Modules

Each file is exported under its own name, for example `grubstake-sdk/quote`. `grubstake-sdk` itself is `deposit-wallet`.

| Module | What it is for |
|---|---|
| [`deposit-wallet.mjs`](src/deposit-wallet.mjs) | `receiveWithWallet`, the whole flow for a wallet |
| [`wallet-signer.mjs`](src/wallet-signer.mjs) | a connected SEP-43 wallet as the signer |
| [`receipt.mjs`](src/receipt.mjs) | which route an account needs, exact amounts, and a wallet's limits |
| [`quote.mjs`](src/quote.mjs) | the fee formula, the XLM advance and the network-fee quote. No network access |
| [`message.mjs`](src/message.mjs), [`strkey.mjs`](src/strkey.mjs) | read and build CCTP V2 messages and the forwarder hook; `G...` addresses |
| [`iris.mjs`](src/iris.mjs) | fetch a message and attestation from Circle, and ask for a new attestation |
| [`page.mjs`](src/page.mjs) | the landing flow without a DOM: `landFlow`, `relayerApi`, re-quotes, the rehearsal amount |
| [`wallet.mjs`](src/wallet.mjs) | the checks before a signature: pinned deployment, published fee, signature window |
| [`measure.mjs`](src/measure.mjs) | simulate the signed landing on a public RPC. It never sends |
| [`history.mjs`](src/history.mjs) | what a relayer's recent landings declared, from Horizon |
| [`land.mjs`](src/land.mjs) | for relayers: `prepareLanding` and `submitLanding` |
| [`circle.mjs`](src/circle.mjs) | names for Circle's contract errors |

[How a landing works](../../docs/how-it-works.md) · [Fee policy](../../docs/fee-policy.md) · [Known limits](../../docs/limits.md)

MIT, see [`LICENSE`](../../LICENSE).
