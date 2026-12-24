# Grubstake SDK

Plain JavaScript modules for sending a first CCTP deposit to a new Stellar `G...` address and receiving it there. The page, the
relayer and the wallet examples in this repository all run this code. It is for Stellar testnet only and has not been audited.

It is not on npm. Install it from a clone of this repository:

```sh
npm pack ./grubstake/packages/sdk                                          # writes grubstake-sdk-0.1.0.tgz
npm install ./grubstake-sdk-0.1.0.tgz @stellar/stellar-sdk@17.5.0
```

It needs Node 22.12 or later, or a current browser with a bundler. It accepts `@stellar/stellar-sdk` 17.5.0 and later 17.x versions,
and the tests here run with 17.5.0 only. The wallet-facing modules have TypeScript declarations.

## From the burn to the deposit

```js
import { receiveWithWallet } from 'grubstake-sdk';
import { BASE_SEPOLIA_DOMAIN, BASE_SEPOLIA_USDC, TOKEN_MESSENGER_V2, burnCalldata } from 'grubstake-sdk/burn';
import { waitForAttestation } from 'grubstake-sdk/iris';
import { relayerApi } from 'grubstake-sdk/page';
import { PINNED } from 'grubstake-sdk/testnet';

// 1. On Base Sepolia, burn 25 USDC for a Stellar address that may not have an account yet.
const { forwarderHex, contract } = PINNED.instances.circle;
const data = burnCalldata({
  recipient, forwarderHex, token: BASE_SEPOLIA_USDC,
  amount6: 25_000_000n, maxFee6: 25_000n, landingContracts: [contract],
});
await approveUsdc({ token: BASE_SEPOLIA_USDC, spender: TOKEN_MESSENGER_V2, amount6: 25_000_000n });
const txHash = await sendTransaction({ to: TOKEN_MESSENGER_V2, data });

// 2. Wait until Circle has attested the burn.
const { message, attestation } = await waitForAttestation({ sourceDomain: BASE_SEPOLIA_DOMAIN, txHash, intervalMs: 3_000 });

// 3. On Stellar, receive it with one signature.
const { route, landed } = await receiveWithWallet({
  pinned: PINNED, recipient, wallet,
  messageHex: message, attestationHex: attestation,
  api: relayerApi({ base: RELAYER_URL }),
  checkProvider: async (transfer) => offersRoute(transfer),
  review: async (receipt) => showAndConfirm(receipt),
  limits: { minNet7: 240_000_000n, maxFee7: 5_000_000n },
});
```

Amounts ending in `6` are bigints with 6 decimals, as USDC has on the source chain. Amounts ending in `7` have 7, as on Stellar, so
`240_000_000n` is 24 USDC.

The burn cannot be taken back. Save `txHash` before you wait: with it, steps 2 and 3 can be run again after a crash or a closed tab.
`burnCalldata` refuses a recipient that is not a `G...` address, because Grubstake opens and pays only those. Circle's forwarder pays a
contract account directly.

`receiveWithWallet` checks whether the account needs Grubstake at all, asks the relayer for a quote, shows it to the user through your
`review`, asks the wallet for one signature, measures the signed transaction on a public RPC, and lets the relayer submit it.

## What your wallet supplies

| Name | What it is |
|---|---|
| `wallet` | a [SEP-43](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0043.md) object with `getAddress`, `getNetwork` and `signAuthEntry`. It must sign an authorization entry for an address that has no account yet, and be on testnet |
| `recipient` | the wallet's `G...` address, the same one the burn named |
| `approveUsdc`, `sendTransaction` | your own source-chain wallet: an ERC-20 approval for `TOKEN_MESSENGER_V2`, then the burn. It pays the gas there |
| `review` | your screen for the terms. The wallet signs only after it returns `true` |
| `checkProvider` | whether your product supports this transfer (`recipient`, `nonce`, `arrival7`). Only `true` goes on |
| `limits` | optional: the least to keep (`minNet7`), the most to pay (`maxFee7`) and the most in basis points (`maxFeeBps`). They hold for every quote |
| `pinned` | the deployment you trust, shipped inside your app and never fetched. Anyone can deploy the same contract bound to another token, so it pins addresses as well as the code hash |
| `api` | a relayer: `relayerApi`, or any function with the same shape, `api(path)` for GET and `api(path, body)` for POST |

`grubstake-sdk/testnet` is this repository's deployment, with the demo's relayer accounts in it. The demo's API sends no CORS headers,
so a web page on another origin cannot call it. Run your own relayer ([hosting](../../docs/hosting.md)) and pass a pin that names your
relayer's accounts; the SDK refuses a relayer that the pin does not name.

## What comes back

| `route.route` | Meaning | What to do |
|---|---|---|
| `'review'`, with `landed` | the deposit arrived. `landed.hash` is the Stellar transaction | show it |
| `'review'`, with `stopped: true` | the network asked for more and the user said no. `text` says why | offer to try again |
| `'direct'` | the account already has a trustline with room | deliver with Circle's forwarder. Nothing was signed |
| `'stop'` | this route does not fit. `route.reason` says why | keep your existing route. Nothing was signed |

Anything that goes wrong after that throws. A refusal has a `code` ([the list](types/wallet.d.ts)), and `released` says how many signed
authorizations had already left the wallet. If it is above zero, look the recipient up on the ledger before trying again. If a deposit
fails, do not burn again. The same message stays valid. When a Fast Transfer's attestation has expired, `reattest` asks Circle for a
new one.

## What your `review` should show

The receipt is frozen. Show these three separately, because the XLM is not a cost:

| Show | From the receipt |
|---|---|
| USDC you keep | `net7` |
| XLM you keep | `xlmAdvance7` |
| What it costs | `margin7 + networkFee7`, or `margin7` alone when `networkFeeCovered` is `true` |

`fee7` is the total the user signs. It is the cost plus `advanceValue7`, the price of the XLM they keep. The SDK recomputes it and
refuses a quote that does not add up.

When `networkFeeCovered` is `true`, the relayer pays `networkFee7` itself and it is left out of `fee7`. A relayer sets this per deposit.
The one in this repository does so only for a transfer it burned from its own test wallet.

`change` is `'first'` for the first quote and `'higher'` when the network asked for more than was quoted. A later quote that costs the
user no more is signed without another review, for example when the relayer pays the network fee and the XLM and the fee are no worse.

`npm run wallet:signer` runs this on a simulated ledger. The [walkthrough](../../examples/wallet-first-receipt/README.md) lists every rule
and time limit.

## Sign first, send later

The recipient can also sign before the USDC is sent, and can be offline when it arrives. This uses a second contract, named in
`PINNED.signFirst`. If a deployment has none, that is `null` and `askOffer` refuses.

```js
import { BASE_SEPOLIA_DOMAIN } from 'grubstake-sdk/burn';
import { askOffer, signOffer } from 'grubstake-sdk/offer';
import { relayerApi } from 'grubstake-sdk/page';
import { PINNED } from 'grubstake-sdk/testnet';

// 1. The recipient reads the terms and signs. Nothing has been sent yet.
const api = relayerApi({ base: RELAYER_URL });
const { terms, receipt } = await askOffer({
  api, config: await api('/api/config'), pinned: PINNED, instance: 'circle', recipient, minArrival7: 240_000_000n,
});
if (!(await showAndConfirm(receipt))) return;
const offer = await signOffer({ terms, signer });
await save(offer);

// 2. Whoever pays burns the USDC for that address, as above.
const txHash = await burnFor(recipient);

// 3. The relayer waits for Circle and delivers. Ask how far it is with the id.
const { id } = await api('/api/offer/deliver', { offer, sourceDomain: BASE_SEPOLIA_DOMAIN, txHash });
const { state, landingTx, reason } = await api(`/api/offer/${id}`);
```

`signer` is a `Keypair` or what `connectWallet` and `walletSigner` give. Signing an offer with a wallet has been tested with a simulated
wallet only. The signature allows one relayer to deliver one transfer that brings at least `minArrival7`, for exactly `fee7`, until
`validUntilLedger` (about seven days).

- It cannot be withdrawn, and a second signature does not cancel the first. Each stays good until it is used or `validUntilLedger` has
  passed. While the address has the trustline, none of them can be used.
- Any transfer that brings enough can use it up, also one from a stranger. `minArrival7` is after Circle's own fee, so ask for a little
  less than you will burn.
- The relayer has to be running, and nothing obliges it to deliver. It refuses when the fee no longer covers its costs (`FeeTooLow`). The
  recipient can then sign a new offer for the same transfer, or the same one can be sent again when costs have fallen.
- Save the offer. A relayer forgets its offers when it restarts. Send the same one again, and it goes on where it was.
- Before you tell the recipient that it arrived, or that it did not, ask the public record: `await readDelivery({ pinned: PINNED, offer })`
  is the delivery, or `null`.

[How it works](../../docs/how-it-works.md#signing-first) has the design and its [limits](../../docs/limits.md#signing-first), and
[relayer limits](../../docs/relayer-limits.md#the-api-for-signing-first) has the requests and the error codes.

## Only connect a wallet

If your page already runs `landFlow`, use `connectWallet` and `walletSigner` from
[`wallet-signer.mjs`](src/wallet-signer.mjs) to sign with an extension in place of a key held by the page. The wallet is shown the
whole authorization, never only a hash. Its account and network are read again before and after each prompt. The page in
[`apps/web`](../../apps/web/app.js) does this with the Varial wallet's client, `@stellar/varial-sdk`. It has been tested with a
simulated extension only.

## Modules

Each file is exported under its own name, for example `grubstake-sdk/quote`. `grubstake-sdk` itself is `deposit-wallet`. The modules
marked TS have declarations in [`types/`](types); in `page` they cover what a wallet calls.

| Module | What it is for |
|---|---|
| [`burn.mjs`](src/burn.mjs) TS | the calldata of the burn that starts a deposit |
| [`iris.mjs`](src/iris.mjs) TS | fetch a message and attestation from Circle, wait for them, and ask for a new attestation |
| [`deposit-wallet.mjs`](src/deposit-wallet.mjs) TS | `receiveWithWallet`, the whole flow for a wallet |
| [`testnet.mjs`](src/testnet.mjs) TS | this repository's testnet deployment, generated from `deployments/testnet.json` |
| [`wallet-signer.mjs`](src/wallet-signer.mjs) TS | a connected SEP-43 wallet as the signer |
| [`receipt.mjs`](src/receipt.mjs) TS | which route an account needs, exact amounts, and a wallet's limits |
| [`message.mjs`](src/message.mjs) TS, [`strkey.mjs`](src/strkey.mjs) | read and build CCTP V2 messages and the forwarder hook; `G...` addresses |
| [`wallet.mjs`](src/wallet.mjs) TS | the checks before a signature: pinned deployment, published fee, signature window |
| [`page.mjs`](src/page.mjs) TS | the whole deposit without a DOM: `landFlow`, `relayerApi`, new quotes, the rehearsal amount |
| [`offer.mjs`](src/offer.mjs) TS | sign before the USDC is sent: the checks of a quote, the signed offer, and what a relayer checks and delivers |
| [`quote.mjs`](src/quote.mjs) | the fee formula, the XLM advance and the network-fee quote. No network access |
| [`measure.mjs`](src/measure.mjs) | simulate the signed transaction on a public RPC. It never sends |
| [`trial.mjs`](src/trial.mjs) | simulate the same deposit another way, for example with a different fee, and read the network's answer. It never sends |
| [`history.mjs`](src/history.mjs) | what a relayer's recent deposits declared, from Horizon |
| [`land.mjs`](src/land.mjs) | for relayers: `prepareLanding` and `submitLanding`, which sends and waits until the transaction is in a ledger or can no longer be |
| [`circle.mjs`](src/circle.mjs) | names for Circle's contract errors |

The documents cover [how it works](../../docs/how-it-works.md), the [fee policy](../../docs/fee-policy.md) and the
[known limits](../../docs/limits.md).

MIT, see [`LICENSE`](../../LICENSE).
