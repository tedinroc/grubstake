# Grubstake

**The first USDC deposit pays for opening the Stellar account it lands in.**

A new Stellar user can receive USDC from Base before they have an account or any XLM. Today someone must open that
account first, and pay for it, before Circle can deliver. Grubstake opens it when the money arrives, in the same Stellar
transaction as Circle's delivery, and repays whoever fronted the XLM out of the deposit. If delivery fails, no account
is left behind.

[Try it live](https://grubstake-demo.pages.dev) · [Proof on chain](#see-it-on-chain) · [Wallet example](examples/wallet-first-receipt/README.md) · [All docs](#more-detail)

On the live page, one click sends 1 real Circle testnet USDC to a brand-new address. You review the terms and sign, and it
lands in the account it opens. No wallet, no faucet.

*Stellar testnet only. Not audited.*

![USDC is burned on Base and Circle attests the burn. Then one Stellar transaction runs five steps: the relayer sends 1.6 XLM, which creates the account; the recipient's signature is checked; the USDC trustline is opened; Circle's forwarder delivers the USDC; the relayer is repaid from it. If any step fails, all five are undone.](docs/flow.svg)

## See it on chain

One real Circle message, 5 USDC burned on Base Sepolia, tried three times within 30 seconds:

| Attempt | Result |
|---|---|
| [`dec4df7e`](https://stellar.expert/explorer/testnet/tx/dec4df7e556ab6459994e90bc595cb0fe27678d4dd80077776d5c30b15a8a370) Circle's forwarder alone | **Failed.** The new address has no USDC trustline |
| [`1d88c204`](https://stellar.expert/explorer/testnet/tx/1d88c2047db9ad62ebbe8fb162ba94e2f38c07ee3937f9f06456864538fb2268) Grubstake, but the relayer raises the fee from 0.32 to 0.64 | **Refused.** The recipient signed 0.32 |
| [`a602c122`](https://stellar.expert/explorer/testnet/tx/a602c122b99b5f69f8f79887d826b082161d9fa59009c222608a722145e918f6) Grubstake with the signed terms | **Landed.** The new account kept 4.6809715 USDC and 1.6 XLM |

Nobody was left paying for the new account. The relayer took 0.3190285 USDC, which covered everything it put in:

| What the relayer was repaid for | USDC |
|---|---:|
| The 1.6 XLM it advanced, which the recipient keeps | 0.1776719 |
| The network fee it quoted (0.8226988 XLM; the ledger then charged 0.5872860) | 0.0913566 |
| The service | 0.0500000 |

Before asking for a quote, the recipient had set two limits: keep at least 4.5 USDC, and sign for no more than 0.5.

`npm run proof` checks this message, four other Circle landings and every deliberate refusal from archived ledger data,
offline: 5 landings, 13 refusals. The earlier landings used earlier pricing.
[Every transaction, contract and refusal](docs/evidence/README.md).

## The problem

Circle's Stellar forwarder can pay a `G...` address only if it already has an account and a USDC trustline. A new user has
neither. [MetaMask's help page](https://support.metamask.com/configure/networks/stellar/), for example, says a new Stellar
address needs at least 1 XLM first, and that a swap from another chain cannot open the trustline for you. (An example of
the rule, not an integration.) So someone opens the account first, and pays for it, before the USDC exists on Stellar. On
Stellar mainnet:

- **2,264 of 12,469 addresses (18.2%)** had no account 24 hours before their first known CCTP deposit, from April to
  December 2026. One funding address opened 1,527 of them. Without it the share is 737 of 7,927 (9.3%).
- **In one complete week, 12 to 19 December, 46 of 139** first-time addresses had an account less than a day old. 22
  funding addresses opened them, each time in an earlier, separate transaction. Ten of the 46 accounts were gone by 22
  December, nine of them one funder's short-lived accounts.
- **Charging setup to the first deposit already exists as a service.**
  [sendstables](https://sendstables.com/swap/base-to-stellar) adds a one-time setup cost to the first move into its
  user's own Stellar wallet.

These are other teams' transfers. They show how setup works today, not demand for Grubstake.
[Methods, caveats and data](docs/market/README.md), with a third study of accounts opened in advance.

**Why it was hard.** A Soroban transaction carries exactly one `InvokeHostFunction` operation. The classic
`create_account` operation cannot share a transaction with Circle's `mint_and_forward`.

**Why now.** [CAP-73](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0073.md) lets a contract create a
`G...` account and open its trustline. It reached mainnet with Protocol 26 on
[6 May 2026](https://developers.stellar.org/docs/networks/software-versions). The first forwarder mint we found on Stellar is
from 27 April 2026. By 19 December the forwarder had delivered 41.8 million USDC in 60,261 Fast Transfers to 6,712
addresses. It made 4,006 mints of both kinds in the last seven of those days, 3,219 of them to one address.

## Why the order matters

The recipient must approve the fee, but the host cannot check a signature for an account that does not exist. So the XLM
goes first, inside the same invocation ([`lib.rs`](contracts/gangway/src/lib.rs), shortened):

```rust
// 1. Advance the signed XLM. To a missing account this creates it (CAP-73).
token::TokenClient::new(&env, &xlm_sac).transfer(&relayer, &recipient, &xlm);
// 2. The recipient authorizes. This must come after step 1.
recipient.require_auth_for_args((relayer.clone(), bind.clone(), fee, xlm).into_val(&env));
// 3. Open the USDC trustline. 4. Circle mints and forwards. 5. Repay the relayer.
```

The signature covers one relayer, one Circle message, one fee and one XLM amount. The contract measures what arrived and
refuses a fee above it. It has no admin, no upgrade path, and holds no funds.
[What each step checks](docs/how-it-works.md).

> Never send funds to a landing contract's own address. They cannot be recovered.

## Who it is for

**Self-custody wallets whose users receive USDC from Base.** The wallet, or a relayer it works with, fronts 1.6 XLM in the
transaction that delivers the money, and gets its value back in that same transaction. Senders change nothing: it is a
standard CCTP burn.

The relayer and the recipient do not have to trust each other. The XLM moves only in the transaction that repays it, and the
relayer cannot change the fee the recipient signed. The relayer's own risk is the network fee of a landing that fails. Open
the account in advance if the recipient will be offline. Sponsor when a deposit arrives if the wallet is happy to pay.

| Way to open the account | Who pays | Stellar transactions | Left if delivery fails | Clear win | Clear cost |
|---|---|---:|---|---|---|
| In advance | wallet, for every account | 1 + 1 | the account | recipient can be offline, any first payment works | reserves tied up in accounts nobody uses yet |
| Sponsor when a deposit arrives | wallet | 2 | an empty account and trustline | lowest network fees | a second transaction, and an empty account to clean up if it fails |
| **Grubstake** | **the deposit** | **1** | **nothing** | wallet is repaid in the same transaction | higher network fees |

We ran the last two side by side on a local ledger with a mock forwarder: [0.0024 XLM of network fees for
sponsoring, 0.0043 for Grubstake](examples/deferred-setup/README.md). The gap was about 0.0002 USD. Both needed one
approval from the recipient after the deposit arrived. An account that already has a USDC trustline needs neither: use
Circle's forwarder directly.

## What it costs

A flat **0.05 USDC per landing**, plus the XLM at its market price and the network fee as quoted before signing. That quote has
headroom. In the three landings we compared, it was 40% to 48% above what the ledger then charged, and the relayer keeps the
difference ([measured](docs/fee-policy.md#the-formula)).

| Arrives | USDC you keep | XLM you keep | What it cost you, in USDC |
|---:|---:|---:|---:|
| 25 USDC | 24.7699808 | 1.6 | 0.0521992 |
| 100 USDC | 99.7699808 | 1.6 | 0.0521992 |

The recipient signs one fee, here 0.2300192 USDC. Of that, 0.1778200 buys the 1.6 XLM, which stays in their account
(1.5 as its minimum balance, 0.1 to spend). The rest is the cost: 0.05 for the service and 0.0021992 for the network.

This example uses 0.1111375 USD per XLM and a testnet network fee of 197,879 stroops, both read on 21 December 2026. The
page shows current figures before anyone signs. [Fee policy](docs/fee-policy.md).

**Testnet's network fee can jump.** On 22 December its stored data passed the network's target size, and within ten hours a
landing went from 0.015 to 4.57 XLM. The target was then raised, and that evening landings cost less than 0.01 XLM again
([details](docs/limits.md#known-limits)). Mainnet is well under its target. At 10:00 UTC that day the rent fee was 142,439
stroops per KB on testnet and 1,000, the minimum, on mainnet. That compares the two rates. No landing has been made on
mainnet.

## Add it to a wallet

The wallet needs the [SEP-43](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0043.md) methods
`getAddress`, `getNetwork` and `signAuthEntry`. No key leaves it. The code is in [`packages/sdk`](packages/sdk/README.md), not on npm.

```js
const { route, landed } = await receiveWithWallet({
  pinned: PINNED,                                  // the deployment your app trusts
  recipient, messageHex, attestationHex,           // your user's G address and one attested Circle message
  wallet,                                          // SEP-43 signer
  api: relayerApi({ base: RELAYER_URL }),          // the relayer you use
  checkProvider: async (transfer) => offersRoute(transfer),
  review: async (receipt) => showAndConfirm(receipt),   // true only if the user agrees
  limits: { minNet7: 240_000_000n, maxFee7: 5_000_000n }, // keep at least 24 USDC, sign at most 0.5
});
if (route.route === 'direct') useCircleForwarder(); // the account is ready, no fee needed
```

`npm run wallet:signer` runs this flow on a simulated ledger.
[Walkthrough with six recipient states](examples/wallet-first-receipt/README.md).

## Run it yourself

Node 22.12 or later:

```sh
npm run wallet      # which recipients need this, no install needed
npm ci
npm run proof       # check the archived Circle landings, offline
npm test            # the JavaScript tests
npm run demo        # the page and a relayer on your machine, on Stellar testnet
```

`npm run verify` adds the contract: 70 tests, a reproducible Wasm build and 26 deliberate breakages that must be caught.
It needs Rust and stellar-cli 30.1.0. [Checking the code](docs/testing.md) · [Running and hosting](docs/hosting.md).

**Two ways to try it on the page.** The rehearsal uses a test token, TESTUSD, and a mock forwarder. It is not Circle. The
Circle panel lands real Circle testnet messages. When the relayer has a Base Sepolia wallet of its own,
as the live demo's does ([setting one up](docs/hosting.md#the-practice-wallet)), one click there burns 1 test USDC from that wallet to your new
address through Circle, and the relayer also pays that landing's network fee. The page then opens on that panel. You still sign the fee for the XLM and the
service. Without such a wallet the panel shows how to make your own burn.

## Prior art

| Project | How the first deposit is handled |
|---|---|
| [Circle's `CctpForwarder`](https://github.com/circlefin/stellar-cctp) | Pays accounts that are ready. Grubstake calls it, and does not replace it |
| [First Claim](https://github.com/imagine2do/first-claim-stellar) | Opens a trustline with CAP-73 and pays its own test asset in one invocation. The account must exist |
| [Portico](https://github.com/Techkeyy/portico) | Its own contract on Circle's MessageTransmitter. Delivery creates the account and charges the deposit for it, and the contract holds the USDC. The recipient's signature then opens the trustline and pays out in a second transaction. Unclaimed money goes back to the sender |
| [PinkBunny](https://github.com/Ari-o12code/pinkbunny) | Sponsors the account in one transaction, forwards CCTP in another |
| [Cuota](https://github.com/Jacksonx28/cuota) | Holds the arrival in an escrow pool. The recipient claims it later |
| [ClearRail](https://github.com/NunaLabsDev/clearrail) | Its own router on Circle's MessageTransmitter. Pays accounts that are ready, and holds the payment in escrow when the trustline is missing |
| [Rillo](https://github.com/Boluson-sei/rillo), [StellarRoute](https://github.com/StellarRoute/StellarRoute), [OneStroke](https://github.com/FredericAtlan/onestroke) | Need the account and trustline before delivery. StellarRoute adds the trustline, and OneStroke both, in an earlier transaction |

As of 22 December 2026 we found no other code that creates the recipient's account and trustline inside the transaction
that calls Circle's forwarder. [What we searched, and how each differs](docs/prior-art.md).

## Limits

- Testnet only, not audited. Nothing is deployed on mainnet, and Circle's mainnet forwarder is a different build.
- Wallet signing has been tested with simulated wallets only. The page has a "Use my Varial wallet" option to try it.
- The recipient must sign, usually once, after the burn is attested. If they will be offline, open the account in
  advance.
- Someone still has to hold XLM. The relayer is repaid in USDC.
- A small deposit can be refused: it must cover the XLM, the network fee and 0.05.
- If a landing fails, Stellar rolls back but the burn on Base does not. The same message can be tried again. Never burn
  twice.
- The page cannot burn your USDC. Use Circle's tools or `scripts/burn-and-attest.mjs`. The one-click transfer is test USDC
  from the relayer's own wallet, 1 at a time and limited per hour and per day.

[All known limits](docs/limits.md)

## More detail

[How it works](docs/how-it-works.md) · [Fee policy](docs/fee-policy.md) · [Limits](docs/limits.md) ·
[Evidence, and how to decode a failure](docs/evidence/README.md) · [Market data](docs/market/README.md) ·
[Prior art](docs/prior-art.md) · [Checking the code](docs/testing.md) · [Running and hosting](docs/hosting.md)

## License

MIT ([`LICENSE`](LICENSE)). AI coding assistance: Claude, Codex.
