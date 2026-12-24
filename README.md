# Grubstake

Grubstake lets you receive USDC on Stellar before you have an account.

When USDC is sent to Stellar from another chain through Circle's CCTP, a user's address (`G...`) can receive it only if it already has
an account and a USDC trustline. A new user has neither, so today someone opens the account for them first, and pays for it.

Grubstake opens the account when the money arrives. One Stellar transaction creates the account and its trustline, takes the delivery
from Circle, and pays the relayer back out of the deposit. The relayer is the service that sends the transaction and fronts the 1.6
XLM a new account needs. If the delivery fails, the account is not opened either.

**[Try it on testnet](https://grubstake-demo.pages.dev).** The page makes a new address in your browser tab and sends it 1 test USDC
from Base Sepolia. You read the quote and sign, and the deposit arrives. Before you accept the quote, you can change the fee yourself
and see a testnet simulation refuse it. In the tab "Sign first" you sign [before the USDC is sent](#sign-first-send-later). You don't
need a wallet or test tokens. If you work on a wallet, start with the [wallet example](examples/wallet-first-receipt/README.md).
[The film](https://youtu.be/QwVWbTRhWEU), 2 minutes 27 seconds, shows a deposit that is signed after the burn:

<a href="https://youtu.be/QwVWbTRhWEU"><img src="docs/film.png" width="560" alt="Watch the film. USDC to a new Stellar address: without Grubstake it failed, with Grubstake it arrived."></a>

It runs on Stellar testnet only and has not been audited. The contract is
[`CCV64D4IPVNAYZ7OF23P6UAB4OWDQ4OPRRQX327ZT5G4TPELTLY5TKIG`](https://stellar.expert/explorer/testnet/contract/CCV64D4IPVNAYZ7OF23P6UAB4OWDQ4OPRRQX327ZT5G4TPELTLY5TKIG).
Signing first has a second one. A grubstake was the supplies a backer gave a prospector, paid back out of whatever was found.

## One deposit, sent three times

I burned 5 USDC on Base Sepolia for a new address. On 22 December 2026 I sent Circle's message to Stellar three times in 30 seconds.

| UTC | What I sent | Result |
|---|---|---|
| 10:33:42 | Circle's forwarder on its own ([`dec4df7e`](https://stellar.expert/explorer/testnet/tx/dec4df7e556ab6459994e90bc595cb0fe27678d4dd80077776d5c30b15a8a370)) | Failed. The address has no USDC trustline |
| 10:33:52 | Grubstake, with a fee of 0.64 ([`1d88c204`](https://stellar.expert/explorer/testnet/tx/1d88c2047db9ad62ebbe8fb162ba94e2f38c07ee3937f9f06456864538fb2268)) | Refused. The recipient had signed 0.32 |
| 10:34:12 | Grubstake, on the quote the recipient signed ([`a602c122`](https://stellar.expert/explorer/testnet/tx/a602c122b99b5f69f8f79887d826b082161d9fa59009c222608a722145e918f6)) | Arrived. The new account holds 4.6809715 USDC and 1.6 XLM |

I sent the first two from a separate test account, and the recipient signed the 0.32 for that test only. After both, the address still
had no account. The relayer sent the third and was paid 0.3190285 USDC. Of that, 0.1776719 bought the 1.6 XLM, which the recipient
keeps, 0.0913566 was the network fee as quoted (0.8226988 XLM) and 0.05 the service fee. The ledger charged 0.5872860 XLM in the end,
and the relayer kept the difference. `npm run proof` rechecks this offline from archived ledger data, with four earlier Circle deposits,
the 13 Circle deliveries I sent to be refused and the deposit signed first. The XLM price and the quoted network fee come from my record
of the run, because the ledger does not hold them. The [evidence page](docs/evidence/README.md) lists every transaction.

## How to run

```sh
git clone https://github.com/tedinroc/grubstake.git && cd grubstake
npm ci              # needs Node 22.12 or later
npm run demo        # then open http://127.0.0.1:8787/ (for another port: PORT=8900 npm run demo)
```

This runs the page and a relayer on testnet. The first start took me 39 seconds, as it funds two new accounts. Later ones take a few.

| Command | What it does | What it needs |
|---|---|---|
| `npm run wallet` | shows which recipients need Grubstake | Node |
| `npm run proof` | checks the archived Circle deposits, offline | Node, `npm ci` |
| `npm test` | runs the JavaScript tests | Node, `npm ci` |
| `cargo test` | runs the tests of the two contracts (70 and 66), with the Wasm files committed in `wasm/` | Rust, through [rustup](https://rustup.rs) |
| `npm run verify` | runs every check, rebuilds the Wasm to the same hashes, and breaks the two contracts in 26 and 54 ways the tests must catch | Node, `npm ci`, Rust, Python 3, and stellar-cli 30.1.0 for the rebuild |

Install that CLI with `cargo install --locked stellar-cli@30.1.0`. The version is written into the Wasm, so 30.0.1 builds a different
hash. Without it `verify` skips the rebuild, and its summary names every step it skipped. More in [checking the code](docs/testing.md) and [running and hosting](docs/hosting.md).

## What is real and what is simulated

| Part | What it uses |
|---|---|
| A Circle deposit | Circle's own CCTP V2 on Base Sepolia and Stellar testnet: the burn, the attestation, the forwarder and test USDC |
| The one-click deposit | The same, with 1 test USDC from the demo's wallet. The demo also pays the network fee. The limit is 2 an hour and 4 a day for you, 10 an hour and 40 a day for everyone together. Your own copy needs [a Base Sepolia wallet](docs/hosting.md#the-practice-wallet) for this |
| The rehearsal | A test token, TESTUSD, and this repository's mock forwarder, on Stellar testnet. "Sign first" uses it while the demo has no test USDC to send. The page labels it "Test token and mock forwarder, not Circle." |
| "Try it the wrong way first" on the page | Your own deposit, simulated on the public testnet RPC with Circle's forwarder alone, another fee or another relayer. No transaction is sent to the network |
| Signing on the page | A key made in your browser. The option to sign with a Varial wallet, which "Sign first" does not have, has only been tested with a simulated extension |
| `npm run wallet:signer` | A simulated ledger and a simulated wallet |

## How it works

![USDC is burned on Base and Circle attests the burn. Then one Stellar transaction takes five steps. The relayer sends 1.6 XLM, which creates the account. The recipient's signature is checked. The USDC trustline is opened. Circle's forwarder delivers the USDC. The relayer is repaid from it. If all five succeed, the recipient is paid. If any step fails, all five are undone.](docs/flow.svg)

The recipient has to approve the fee, but Stellar cannot check a signature for an account that does not exist. So the contract sends
the XLM first and checks the signature after that ([`lib.rs`](contracts/gangway/src/lib.rs), shortened):

```rust
// 1. Advance the signed XLM. To a missing account this creates it (CAP-73).
token::TokenClient::new(&env, &xlm_sac).transfer(&relayer, &recipient, &xlm);
// 2. The recipient authorizes. This must come after step 1.
recipient.require_auth_for_args((relayer.clone(), bind.clone(), fee, xlm).into_val(&env));
// 3. Open the USDC trustline. 4. Circle mints and forwards. 5. Repay the relayer.
```

The signature is good for one relayer, one Circle message, one fee and one XLM amount. The contract measures what arrived and refuses
a fee above it. It has no admin and no upgrade path, and the money never sits in it. The sender's burn is Circle's
`depositForBurnWithHook`, made out to Circle's Stellar forwarder with the user's address in the hook. It does not mention Grubstake.
[How it works](docs/how-it-works.md) goes through each check. Since Protocol 26, on Stellar mainnet from
[6 May 2026](https://developers.stellar.org/docs/networks/software-versions), a contract can create a `G...` account and open its trustline
([CAP-73](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0073.md)). Before that, the account took its own transaction.

> Never send funds to a Grubstake contract's own address. They cannot be recovered.

## Sign first, send later

In the tab "Sign first" the recipient signs before the USDC is sent. Once the relayer has the signature and the transfer, they can
close the page. The relayer waits for Circle to attest that burn, for up to 30 minutes, and delivers with the signature through a second
contract ([how it works](docs/how-it-works.md#signing-first)).

| | Signed after the burn | Signed first |
|---|---|---|
| The recipient signs for | one Circle message, a relayer, a fee, an XLM amount | the least that must arrive, a relayer, a fee, an XLM amount |
| The signature is good for | that message, for about 15 minutes | one deposit of at least that much, for about 7 days |
| Real Circle deposits, all on testnet | [five](docs/evidence/README.md#deposits) archived | [one](docs/evidence/README.md#signed-first-burned-afterwards) archived, with a script as the relayer, and [ten in a row](docs/evidence/README.md#ten-in-a-row-signed-first) through the page and the relayer service on my own machine |

- Only the relayer the signature names can use it. It has to be running, and it has to be told of the burn: it does not watch for deposits. If it restarts before it delivers, open the page again in the same browser, and the page hands the signature over again.
- A signature cannot be withdrawn, and signing again does not cancel an earlier one. It pays for one deposit: the network takes it once, and the contract refuses an address that already has a USDC trustline, which every delivery leaves behind.
- A deposit below the minimum is refused, and the signature stays good. A larger one from a stranger can use it up. The fee then comes out of that deposit, and the recipient keeps the rest.
- If the signed fee no longer covers the costs, nothing is sent. The recipient can sign a new quote for the same transfer, or try again when costs have fallen.

## What it costs

Each deposit costs a flat 0.05 USDC plus the network fee. The recipient also buys the 1.6 XLM at its market price, and keeps it.

| Arrives | USDC you keep | XLM you keep | What it costs, in USDC |
|---:|---:|---:|---:|
| 25 USDC | 24.7699808 | 1.6 | 0.0521992 |
| 100 USDC | 99.7699808 | 1.6 | 0.0521992 |

The fee to sign is 0.2300192 USDC in both rows. Of that, 0.1778200 buys the 1.6 XLM (1.5 is the account's minimum balance and 0.1 can
be spent), 0.05 is the service fee and 0.0021992 the network fee. I used 0.1111375 USD per XLM and a testnet network fee of 197,879
stroops, both read on 21 December 2026. The network fee is [quoted with headroom](docs/fee-policy.md#the-formula), and the page shows
current figures before you accept. Testnet's network fee can jump, as it did [on 22 December](docs/limits.md#testnet).

## When to use it

Grubstake is for self-custody wallets whose users receive USDC from another chain. The wallet, or a relayer it works with, fronts 1.6
XLM and is repaid in the same transaction. All it risks is the network fee of a delivery that fails. The contract takes Circle
messages from any source chain, but I have only shown it with Base.

| Way to open the account | Who pays | Stellar transactions | Left if delivery fails | Advantage | Drawback |
|---|---|---:|---|---|---|
| In advance | wallet, for every account | 1 + 1 | the account | recipient can be offline, any first payment works | reserves tied up in accounts nobody uses yet |
| Sponsor when a deposit arrives | wallet | 2 | an empty account and trustline | lowest network fees | the wallet's XLM stays locked, and a failed delivery leaves an account to clean up |
| Grubstake | the deposit | 1 | nothing | wallet is repaid in the same transaction. Recipient can be offline if they sign first | higher network fees |

- **Why not sponsor the account?** Sponsoring is cheaper: 0.0024 XLM in network fees against 0.0043 in
  [my local comparison](examples/deferred-setup/README.md). Done in advance, it takes any first payment while the recipient is offline.
  It is the better choice if the wallet is happy to lock 1.5 XLM per user until the reserve is released. A sponsor on mainnet had about
  82,000 XLM locked on 24 December 2026, and 83% of 1,200 accounts I sampled from those it sponsors had never been used ([other sponsors:
  0% to 93%](docs/market/README.md#what-the-studies-found)).
- **Why not a contract account?** Circle's forwarder pays a `C...` address directly, without a trustline. Then you don't need Grubstake.
- **What if Circle adds this?** Then use Circle's. Its Forwarding Service can already open a recipient's token account
  [on Solana, for a fee](https://developers.circle.com/cctp/concepts/forwarding-service). As of 24 December 2026 it does
  [not deliver to Stellar](https://developers.circle.com/crosschain-transfers/supported-blockchains). Grubstake works with today's forwarder.

## Limits

- Nothing is deployed on mainnet, and Circle's mainnet forwarder is a different build from the one tested here.
- The recipient has to sign: after Circle attests the burn, usually once, or [before the burn](#sign-first-send-later).
- Someone still has to hold XLM, because the relayer is repaid in USDC.
- A small deposit can be refused. It must cover the XLM, the network fee and 0.05.
- If the delivery fails, the burn on the source chain still stands. Send the same message again, and never burn twice.
- The page cannot burn USDC from your wallet. Circle's tools or `scripts/burn-and-attest.mjs` can.
- [The full list](docs/limits.md) also covers Circle messages, testnet costs and running a relayer.

## Add it to a wallet

The wallet needs three [SEP-43](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0043.md) methods, `getAddress`,
`getNetwork` and `signAuthEntry`, and its key never leaves it. The code is in [`packages/sdk`](packages/sdk/README.md), with a helper
for the burn and one for [signing first](packages/sdk/README.md#sign-first-send-later). It is not on npm.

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

## How often an account is missing

MetaMask made Stellar a default network [on 29 October 2026](https://metamask.com/news/metamask-makes-stellar-a-default-network-bringing-global-payments-into-the-open-money-platform),
so every MetaMask account now has a Stellar address. [Its help page](https://support.metamask.com/configure/networks/stellar/) says the
address needs at least 1 XLM first, and a swap from another chain cannot open the trustline. I have not checked if MetaMask's swaps use CCTP.

I counted CCTP deposits on Stellar mainnet. In the week of 12 to 19 December 2026, 46 of 139 first-time addresses had an account less
than a day old. Someone had opened each one in an earlier transaction. Of the 46, 25 came from Base and 16 from Solana. 46 in
a week is a small number. CCTP on Stellar began in April, and one address took 3,219 of the 4,006 deliveries that week. First-time
addresses fell from 4,017 in July to 567 in November. One relayer, which has since all but stopped, delivered to 3,750 of the July
ones. Without it the count rose from 267 to 567. Since 27 April, 2,264 of 12,469 addresses (18.2%) had no account 24 hours before
their first known deposit. One funding address opened 1,527 of them. Leaving out everything it opened, the share is 737 of 7,927
(9.3%). These are other teams' transfers, so they say nothing about demand for Grubstake. The [market data](docs/market/README.md) has
the methods and the caveats.

## Earlier ideas and similar projects

| Project | What it does |
|---|---|
| [stellar-cctp-demo](https://github.com/ElliotFriend/stellar-cctp-demo/blob/4419e81c1c68181a815bfbdf44dc7ef6308c8a8f/docs/eng-talk/qa.md#could-the-wrapper-also-add-the-trustline) | Its notes of 7 August 2026 propose opening the trustline and calling Circle's forwarder in one invocation, not built at the time. A [Stellar developer meeting](https://developers.stellar.org/meetings/2026/07/30) had named the same next step on 30 July |
| [yardstick-demo](https://github.com/kaankacar/yardstick-demo/blob/ddd3dc26b998982596dfd22afdcb278df97aceeb/contracts/onboard_swap/src/lib.rs) | A contract from 7 May 2026, written to create an account, open two trustlines and pay test tokens in one call. It does not use CCTP |
| [cctpgate](https://github.com/Foreveranka/cctpgate/tree/2d0d8a9cfa9001cabc2e4a58b114e110daf7f15e) | The same service, from August 2026: USDC to a Stellar address with no account, paid by the deposit. Two Stellar transactions, and the fee is taken on the source chain |
| [Portico](https://github.com/Techkeyy/portico/tree/a9c63cc13993246732f6d4b8bfe9eb13e767f309) | Delivery creates the account and charges the deposit, and its contract holds the USDC. The recipient's signature opens the trustline and pays out in a second transaction |
| [ArriveSafe](https://github.com/Anekenonso/ArriveSafe/tree/d143b41354adc076330d7f66d37db4cedb88ebc15b7f998a2fd761a43ec5cb48), [PinkBunny](https://github.com/Ari-o12code/pinkbunny/tree/315f69508a6eaf162b022b0c414427c0869e336a) | Sponsor the account and trustline in one transaction, call Circle's forwarder in another |

What Grubstake adds is doing it all in Circle's delivery transaction, and repaying the relayer there. As of 24 December 2026 I have
found no other code that creates the recipient's account and trustline inside the transaction that calls Circle's forwarder.
[This page](docs/prior-art.md) covers more projects, and says where I looked.

## License

[MIT](LICENSE). The fonts are under the SIL Open Font License 1.1 ([IBM Plex](apps/web/ofl-ibm-plex.txt),
[Barlow Condensed](apps/web/ofl-barlow-condensed.txt)), and the page's libraries under
[their own licenses](apps/web/third-party-licenses.txt). Written with AI coding assistance (Claude, Codex).
