# Grubstake

Grubstake lets you receive USDC on Stellar before you have an account.

When USDC is sent to Stellar from another chain through Circle's CCTP, a user's address (`G...`) can receive it only if it already
has an account and a USDC trustline. A new user has neither, so today someone opens the account for them first, and pays for it.

Grubstake opens the account when the money arrives. One Stellar transaction creates the account and its trustline, takes the
delivery from Circle, and pays the relayer back out of the deposit. The relayer is the service that sends the transaction and fronts
the 1.6 XLM a new account needs. If the delivery fails, the account is not opened either.

**[Try it on testnet](https://grubstake-demo.pages.dev).** The page makes a new address in your browser tab and sends it 1 test
USDC from Base Sepolia. You read the quote and sign, and the deposit arrives. You don't need a wallet or test tokens. If you
work on a wallet, start with the [wallet example](examples/wallet-first-receipt/README.md).

[The film](https://youtu.be/QwVWbTRhWEU) shows it in 2 minutes 27 seconds:

<a href="https://youtu.be/QwVWbTRhWEU"><img src="docs/film.png" width="560" alt="Watch the film. USDC to a new Stellar address: without Grubstake it failed, with Grubstake it arrived."></a>

It runs on Stellar testnet only and has not been audited.

A grubstake was the supplies a backer gave a prospector, paid back out of whatever was found.

## One deposit, sent three times

I burned 5 USDC on Base Sepolia for a new address. On 22 December 2026 I sent Circle's message for that burn to Stellar three
times within 30 seconds.

| UTC | What I sent | Result |
|---|---|---|
| 10:33:42 | Circle's forwarder on its own ([`dec4df7e`](https://stellar.expert/explorer/testnet/tx/dec4df7e556ab6459994e90bc595cb0fe27678d4dd80077776d5c30b15a8a370)) | Failed. The address has no USDC trustline |
| 10:33:52 | Grubstake, with the relayer raising the fee from 0.32 to 0.64 ([`1d88c204`](https://stellar.expert/explorer/testnet/tx/1d88c2047db9ad62ebbe8fb162ba94e2f38c07ee3937f9f06456864538fb2268)) | Refused. The recipient had signed 0.32 |
| 10:34:12 | Grubstake, on the quote the recipient signed ([`a602c122`](https://stellar.expert/explorer/testnet/tx/a602c122b99b5f69f8f79887d826b082161d9fa59009c222608a722145e918f6)) | Arrived. The new account holds 4.6809715 USDC and 1.6 XLM |

After the first two, the address still had no account. The third paid the relayer 0.3190285 USDC:

| What the fee paid for | USDC |
|---|---:|
| The 1.6 XLM it fronted, which the recipient keeps | 0.1776719 |
| The network fee it quoted, 0.8226988 XLM | 0.0913566 |
| The service fee | 0.0500000 |

The ledger charged 0.5872860 XLM in the end, and the relayer kept the difference. Before asking for the quote, the recipient had
set two limits, to keep at least 4.5 USDC and to pay a fee of at most 0.5.

`npm run proof` rechecks this offline from archived ledger data. It also covers four earlier Circle deposits, which were priced
differently, and all 13 transactions I sent to be refused. The [evidence page](docs/evidence/README.md) lists every transaction
and contract, and shows how to decode a failure.

## How it works

![USDC is burned on Base and Circle attests the burn. Then one Stellar transaction takes five steps. The relayer sends 1.6 XLM, which creates the account. The recipient's signature is checked. The USDC trustline is opened. Circle's forwarder delivers the USDC. The relayer is repaid from it. If all five succeed, the recipient is paid. If any step fails, all five are undone.](docs/flow.svg)

The recipient has to approve the fee, but Stellar cannot check a signature for an account that does not exist. So the contract
sends the XLM first and checks the signature after that ([`lib.rs`](contracts/gangway/src/lib.rs), shortened):

```rust
// 1. Advance the signed XLM. To a missing account this creates it (CAP-73).
token::TokenClient::new(&env, &xlm_sac).transfer(&relayer, &recipient, &xlm);
// 2. The recipient authorizes. This must come after step 1.
recipient.require_auth_for_args((relayer.clone(), bind.clone(), fee, xlm).into_val(&env));
// 3. Open the USDC trustline. 4. Circle mints and forwards. 5. Repay the relayer.
```

The signature is good for one relayer, one Circle message, one fee and one XLM amount. The contract measures what arrived and
refuses a fee above it. It has no admin and no upgrade path, and the money never sits in it. The sender makes a standard CCTP
burn. [How it works](docs/how-it-works.md) goes through each check.

Until May 2026 this could not be done in one transaction on Stellar mainnet. A Soroban transaction carries exactly one
`InvokeHostFunction` operation, so the classic `create_account` cannot go in with Circle's `mint_and_forward`.
[CAP-73](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0073.md) lets a contract create a `G...` account and
open its trustline itself. It reached mainnet with Protocol 26 on
[6 May 2026](https://developers.stellar.org/docs/networks/software-versions).

> Never send funds to a Grubstake contract's own address. They cannot be recovered.

## What it costs

Each deposit costs a flat 0.05 USDC plus the network fee. The recipient also buys the 1.6 XLM at its market price, and keeps
it.

| Arrives | USDC you keep | XLM you keep | What it costs, in USDC |
|---:|---:|---:|---:|
| 25 USDC | 24.7699808 | 1.6 | 0.0521992 |
| 100 USDC | 99.7699808 | 1.6 | 0.0521992 |

The fee to sign is 0.2300192 USDC in both rows. Of that, 0.1778200 buys the 1.6 XLM (1.5 is the account's minimum balance and 0.1
can be spent), 0.05 is the service fee and 0.0021992 the network fee. I used 0.1111375 USD per XLM and a testnet network fee of
197,879 stroops, both read on 21 December 2026. The page shows current figures before you sign.

The network fee is quoted with some headroom. In three deposits I compared, the quote was 40% to 48% above what the ledger then
charged ([figures](docs/fee-policy.md#the-formula)). When the network is cheap the quote is the 0.015 XLM floor, which can be
several times the charge, though still a fraction of a cent.

Testnet's network fee can jump. On 22 December its stored data passed the network's target size, and within ten hours a deposit
went from 0.015 to 4.57 XLM. The target was then raised, and that evening a deposit cost less than 0.01 XLM again
([details](docs/limits.md#testnet)). Mainnet was well under its own target that day. No deposit has been
made there.

## When to use it

Grubstake is for self-custody wallets whose users receive USDC from Base. The wallet, or a relayer it works with, fronts 1.6 XLM
and is repaid in the same transaction. All it risks is the network fee of a delivery that fails.

If the recipient will be offline, open the account in advance. If the wallet is happy to pay, it can sponsor the account when the
deposit arrives. For an account that already has a USDC trustline, use Circle's forwarder directly.

| Way to open the account | Who pays | Stellar transactions | Left if delivery fails | Advantage | Drawback |
|---|---|---:|---|---|---|
| In advance | wallet, for every account | 1 + 1 | the account | recipient can be offline, any first payment works | reserves tied up in accounts nobody uses yet |
| Sponsor when a deposit arrives | wallet | 2 | an empty account and trustline | lowest network fees | a second transaction, and an empty account to clean up if it fails |
| Grubstake | the deposit | 1 | nothing | wallet is repaid in the same transaction | higher network fees |

I ran the last two side by side on a local ledger with a mock forwarder. Sponsoring took 0.0024 XLM in network fees and Grubstake
0.0043, a difference of about 0.0002 USD ([the comparison](examples/deferred-setup/README.md)). Both needed one approval from the
recipient after the deposit arrived.

## Limits

- Nothing is deployed on mainnet, and Circle's mainnet forwarder is a different build from the one tested here.
- Wallet signing has only been tested with simulated wallets. The page has an option to try it with a Varial wallet.
- The recipient has to be online to sign, usually once, after Circle attests the burn.
- Someone still has to hold XLM, because the relayer is repaid in USDC.
- A small deposit can be refused. It must cover the XLM, the network fee and 0.05.
- If the delivery fails, the burn on Base still stands. Send the same message again, and never burn twice.
- The page cannot burn USDC from your wallet. Circle's tools or `scripts/burn-and-attest.mjs` can. The one-click deposits come
  from the demo's own wallet, 1 test USDC at a time. They are limited per hour and per day, and the demo pays their network fee.

The full list is in [docs/limits.md](docs/limits.md).

## Add it to a wallet

The wallet needs three [SEP-43](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0043.md) methods,
`getAddress`, `getNetwork` and `signAuthEntry`, and its key never leaves it. The code is in
[`packages/sdk`](packages/sdk/README.md). It is not on npm.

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

`npm run wallet:signer` runs this on a simulated ledger. The [wallet example](examples/wallet-first-receipt/README.md) covers six
cases, from an address with no account to a provider that does not support the route.

## Run it yourself

Node 22.12 or later:

```sh
npm run wallet      # which recipients need this, no install needed
npm ci
npm run proof       # check the archived Circle deposits, offline
npm test            # the JavaScript tests
npm run demo        # the page and a relayer on your machine, on Stellar testnet
```

`npm run verify` also checks the contract. It runs 70 contract tests, rebuilds the Wasm to the same hash and breaks the contract
in 26 ways that the tests must catch. It needs Rust and stellar-cli 30.1.0. See [checking the code](docs/testing.md).

On the page you choose between test USDC from Circle and a rehearsal. The rehearsal uses a test token, TESTUSD, and is labelled
"Test token and mock forwarder, not Circle." For the other choice, the hosted demo burns 1 test USDC from its own Base Sepolia
wallet to your new address, and also pays that deposit's network fee. You sign for the XLM and the 0.05. Your own copy needs
[a Base Sepolia wallet](docs/hosting.md#the-practice-wallet) to do that. Without one, the page shows how to make the burn
yourself. [Running and hosting](docs/hosting.md) has the settings.

## How often an account is missing

[MetaMask's help page](https://support.metamask.com/configure/networks/stellar/) shows what a new user meets today. It says a new
Stellar address needs at least 1 XLM first, and that a swap from another chain cannot open the trustline for you.

On Stellar mainnet, 2,264 of 12,469 addresses (18.2%) had no account 24 hours before their first known CCTP deposit, between 27
April and 19 December 2026. One funding address opened 1,527 of them. Leaving out all 4,542 of the 12,469 that it
opened, the share is 737 of 7,927 (9.3%).

In the week of 12 to 19 December, 46 of 139 first-time addresses had an account less than a day old. 22 funding addresses opened
them, each time in an earlier, separate transaction. Ten of the 46 accounts were gone by 22 December, nine of them one funder's
short-lived accounts.

Circle's forwarder is new on Stellar. The first mint I found is from 27 April 2026. By 19 December it had delivered 41.8 million
USDC in 60,261 Fast Transfers to 6,712 addresses. It made 4,006 mints of both kinds in the last seven of those days, 3,219 of them
to one address.

These are other teams' transfers, so they say nothing about demand for Grubstake. The [market data](docs/market/README.md) has the
methods, the caveats and a third study, of accounts opened in advance.

## Similar projects

| Project | How the first deposit is handled |
|---|---|
| [Circle's `CctpForwarder`](https://github.com/circlefin/stellar-cctp) | Pays accounts that are ready. Grubstake calls it |
| [First Claim](https://github.com/imagine2do/first-claim-stellar) | Opens a trustline with CAP-73 and pays its own test asset in one invocation. The account must exist |
| [Portico](https://github.com/Techkeyy/portico) | Its own contract on Circle's MessageTransmitter. Delivery creates the account and charges the deposit for it, and the contract holds the USDC. The recipient's signature then opens the trustline and pays out in a second transaction. Unclaimed money goes back to the sender |
| [PinkBunny](https://github.com/Ari-o12code/pinkbunny) | Sponsors the account in one transaction, forwards CCTP in another |
| [Cuota](https://github.com/Jacksonx28/cuota) | Holds the arrival in an escrow pool. The recipient claims it later |
| [ClearRail](https://github.com/NunaLabsDev/clearrail) | Its own router on Circle's MessageTransmitter. Pays accounts that are ready, and holds the payment in escrow when the trustline is missing |
| [Rillo](https://github.com/Boluson-sei/rillo), [StellarRoute](https://github.com/StellarRoute/StellarRoute), [OneStroke](https://github.com/FredericAtlan/onestroke) | Need the account and trustline before delivery. StellarRoute adds the trustline, and OneStroke both, in an earlier transaction |
| [sendstables](https://sendstables.com/swap/base-to-stellar) | A wallet service. It adds a one-time setup cost to the first move into its user's own Stellar wallet |

As of 22 December 2026 I have found no other code that creates the recipient's account and trustline inside the transaction that
calls Circle's forwarder. [This page](docs/prior-art.md) says where I looked and how each project differs.

## License

MIT, see [`LICENSE`](LICENSE). The fonts in `apps/web` are under the SIL Open Font License 1.1, see
[IBM Plex](apps/web/ofl-ibm-plex.txt) and [Barlow Condensed](apps/web/ofl-barlow-condensed.txt). Written with AI coding assistance (Claude, Codex).
