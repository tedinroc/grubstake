# How it works

Grubstake delivers Circle CCTP USDC to a Stellar `G...` address that has no account yet. One Stellar transaction opens the
account and its USDC trustline, runs Circle's mint and repays the relayer. The relayer is the service that sends the transaction
and fronts the XLM a new account needs.

The code calls that transaction a landing, so the contract function is `land` and its event is `landed`. These documents mostly
call it a deposit.

There are two ways to sign. In the page's first two tabs the recipient signs after the burn, once Circle has attested it. This page
describes that way first. In the third tab they sign before the USDC is sent, for a second contract. That is
[signing first](#signing-first).

> **Never send anything straight to a Grubstake contract's address.** The contract has no admin and no function that pays
> out, so USDC sent or forwarded to its address cannot be recovered. The forward recipient in the CCTP hook must be the
> user's `G...` address.

## Why the account normally comes first

Circle's Stellar forwarder can pay a `G...` address only if it already has an account and a USDC trustline. For a new address the
plain forward fails ([an example on testnet](evidence/README.md#refusals)).

The usual fix is to create both first. That cannot be done in the mint's own transaction, because a Soroban transaction carries
exactly one `InvokeHostFunction` operation, and a classic `create_account` is a second one. So whoever onboards the user pays for
the account up front, before the USDC exists on Stellar.

[CAP-73](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0073.md) changed what a contract can do. It came with
Protocol 26, on [mainnet since 6 May 2026](https://developers.stellar.org/docs/networks/software-versions). An XLM transfer
through the asset contract can now create a `G...` account, and `trust` can open a trustline. Both can run inside the same
invocation as Circle's mint.

## What the transaction does

The relayer calls `land(relayer, bind, fee, xlm, message, attestation)` on the first Grubstake contract
([`contracts/gangway/src/lib.rs`](../contracts/gangway/src/lib.rs)).

1. The relayer sends `xlm` to the recipient. If the account is missing, this transfer through the Stellar Asset Contract creates
   it (CAP-73).
2. The recipient, now an account, authorizes exactly `(relayer, bind, fee, xlm)`.
3. The recipient's USDC trustline is opened with the asset contract's `trust` (CAP-73).
4. Circle's forwarder runs `mint_and_forward(message, attestation)`. Circle mints to the forwarder, which sends what arrived to
   the recipient. The contract measures the arrival as the change in the recipient's USDC balance.
5. The recipient pays the relayer `fee` USDC, never more than what arrived.

If any step fails, all five are undone. Only the network fee is spent, and the relayer pays it. The burn on the source chain is a
separate transaction and is not undone, so the same message can be tried again.

The XLM has to be sent before the recipient's authorization is checked, because Stellar cannot check a signature for an account
that does not exist.

### Inputs

`message` and `attestation` are what Circle's Iris API returns for a CCTP V2 `depositForBurnWithHook`. Circle's Stellar forwarder
is both mint recipient and destination caller, and the recipient's `G...` address is in the hook data. The contract does not look at
the source chain. Its tests run every message Stellar mainnet received in one week through it, from eleven chains
([testing](testing.md#what-the-contract-tests-cover)). End to end, only Base Sepolia has been shown.

A new account gets 1.6 XLM. That is two base reserves for the account, one for the trustline, and 0.1 XLM to spend
(`quoteAdvance` in [`packages/sdk/src/quote.mjs`](../packages/sdk/src/quote.mjs)). The XLM stays in the recipient's account, and
the fee prices it in USDC ([fee policy](fee-policy.md)).

### Which addresses need it

| Recipient | What to do |
|---|---|
| `G...` with no account | Grubstake |
| `G...` with an account but no USDC trustline | Grubstake |
| `G...` with an authorized trustline and enough free capacity | Circle's forwarder directly |
| `G...` with an unauthorized or full trustline | resolve the trustline first |
| `C...` contract | Circle's forwarder directly. `land` refuses it (`NotNeeded`) |
| `M...` muxed | `land` refuses it (`MuxedNotSupported`) |

`landingNeeded` in the SDK answers the first question, whether an account needs this at all. The
[wallet example](../examples/wallet-first-receipt/README.md) checks every state, including capacity for the full arrival before
the relayer is repaid.

### What each side does

A wallet or app no longer has to create or sponsor an account for each new user before the transfer. It must let the recipient
sign an authorization entry.

A relayer quotes its costs in USDC and can refuse a deposit too small to cover them. Its XLM moves only in a transaction that
repays it. A submission that fails still costs it the network fee.

Senders and bridges call Circle's `depositForBurnWithHook`, with the user's `G...` address in the forwarder hook, as
[Circle documents it for Stellar](https://developers.circle.com/cctp/references/stellar). That is the burn they would make for an
account that is ready, and nothing in it names Grubstake. A Standard or a Fast Transfer will do. They should keep their own checks on
who can receive.

## What the contract checks

This is the contract for a signature made after the burn. The other one is [below](#signing-first).

- The recipient signs the exact numbers. Its authorization covers `(relayer, bind, fee, xlm)`, and `bind` must equal the message's
  CCTP nonce (`BindMismatch`). So a signature works for one transfer and one named relayer, and a copy of it is useless to anyone
  else.
- The fee never exceeds what arrived. The arrival is measured, whatever the message says. A larger signed fee is refused
  (`FeeExceedsArrival`), and so is a call where Circle credits nothing (`NothingArrived`). A fee exactly equal to a positive
  arrival can pass this check. The wallet adds its own rule that something must be left, and optional limits on amount and fee.
- The contract holds nothing. The XLM goes from the relayer to the recipient, and the fee from the recipient to the relayer. The
  contract stores only the three addresses its constructor sets, which are the XLM asset contract, the USDC asset contract and
  Circle's forwarder.
- Nobody can change or pause the contract. It has no admin and no upgrade path.
- The Wasm can be rebuilt. [`wasm/gangway.wasm`](../wasm/gangway.wasm) is 7,048 bytes, sha256
  `1a6f41c743ad256e7332056e47eb78dfd67367abf555ffd31cf02124a0717b33`, built with stellar-cli 30.1.0. CI rebuilds it and compares
  the bytes. Two contracts on testnet run this hash, one for Circle's USDC and one for the rehearsal
  ([`deployments/testnet.json`](../deployments/testnet.json)).
- Its errors are numbered 101 to 109 ([`contracts/gangway/src/error.rs`](../contracts/gangway/src/error.rs)). The Stellar Asset
  Contract uses 1 to 13, so the two cannot be confused.

The tests behind these are listed in [testing.md](testing.md#what-the-contract-tests-cover).

## Signing first

A signature for `land` names the Circle message, so it can only be made once Circle has attested the burn, and the recipient has to be
online then. With a second contract, [`contracts/sign-first`](../contracts/sign-first/src/lib.rs), they sign before anything is sent,
and the relayer makes the deposit without them. The first contract stays as it was. Both read the message with the same source file.

| | Signed after the burn | Signed first |
|---|---|---|
| Function | `land` in `contracts/gangway` | `land_presigned` in `contracts/sign-first` |
| Contract for Circle's USDC | [`CCV64D4I…TKIG`](https://stellar.expert/explorer/testnet/contract/CCV64D4IPVNAYZ7OF23P6UAB4OWDQ4OPRRQX327ZT5G4TPELTLY5TKIG) | [`CCKO4J5F…KXZQ`](https://stellar.expert/explorer/testnet/contract/CCKO4J5FW6KVVY7UFOLM4W2FIM3YHBJ3UURJNECTSPEGIUNKSIJ5KXZQ) |
| Contract for the rehearsal | [`CCTUYITZ…ES62`](https://stellar.expert/explorer/testnet/contract/CCTUYITZW2RNLMPOLZUFRKH4M4NXLKS6UG7XFQYA27QIBYKZZRYEES62) | [`CC27VDXY…ENFX`](https://stellar.expert/explorer/testnet/contract/CC27VDXY6QIMBIIRKKTHIEMKAUNJEDYSFTY6OPXD7ASZFOSNTTAJENFX) |
| Wasm | [`gangway.wasm`](../wasm/gangway.wasm), 7,048 bytes, sha256 `1a6f41c7…7b33` | [`sign_first.wasm`](../wasm/sign_first.wasm), 8,006 bytes, sha256 `25f97547…ed82` |
| The signature covers | relayer, Circle message, fee, XLM | relayer, fee, XLM, the least that must arrive |
| It is good for | 180 ledgers, about 15 minutes | 120,960 ledgers, about 7 days |
| Real Circle deposits, all on testnet | [five](evidence/README.md#deposits) archived | [one](evidence/README.md#signed-first-burned-afterwards) archived, with a script as the relayer, and [ten in a row](evidence/README.md#ten-in-a-row-signed-first) through the page and the relayer service on my own machine |

### What the second contract does

The relayer calls `land_presigned(relayer, fee, xlm, min_arrival, message, attestation)`. The contract first refuses a minimum that is
not above the fee (`MinimumNotAboveFee`) and a recipient that already has a USDC trustline (`AlreadySetUp`). Then it takes the same
five steps as `land`: XLM, signature, trustline, Circle's mint, repayment. After the mint it measures what arrived and refuses less than
the minimum (`ArrivalBelowMinimum`). If a step fails, all of them are undone and the signature stays unused.

Like the first contract, it cannot be changed or paused, it stores only the three addresses its constructor sets, and it never holds
money. Its errors have the numbers of the first contract where they mean the same, and 112 to 114 for the three above
([`error.rs`](../contracts/sign-first/src/error.rs)). Its `landed` event has the same fields.

### What the recipient signs

One authorization entry for `land_presigned(relayer, fee, xlm, min_arrival)`, with the two calls on their USDC that it needs:
`trust(recipient)` and `transfer(recipient, relayer, fee)`. In words: this relayer may deliver to me one deposit that brings at least
this much, for this fee and with this XLM, until this ledger. The entry names no deposit, because there is none yet.

The page builds the entry itself, from the quote it has checked. It never signs one that came from the relayer. The code calls the
signed entry with its terms an *offer*. An offer is not a secret, because the contract also needs the authorization of the relayer it
names.

### Why it can be used once

- The network accepts the nonce of a signed entry once.
- The contract refuses an address that already has a USDC trustline, and every delivery leaves one behind. So a recipient who has signed
  for two relayers, or twice for one, pays once.

A signature cannot be withdrawn. Signing again does not cancel an earlier one, and the relayer may use either. If the recipient removes
the trustline after a delivery, another signature that is still unused can be used until it expires, and its fee is paid too.

### What the minimum is for

Anyone can send USDC to any address. Without a minimum, a stranger could use the signature up with a tiny deposit that leaves the
recipient next to nothing after the fee. A deposit below the minimum is refused and the signature stays good. Because the minimum is
above the fee, something is always left.

A stranger's deposit of at least the minimum can use the signature up, if the relayer delivers it. The recipient then has that money, an
account and a trustline, and Circle's forwarder can pay later deposits to them directly.

For the demo's 1 test USDC the minimum is 0.999, because its burn lets Circle take at most 0.001.

### What the relayer does

1. It quotes. The page checks the quote against what it reads itself ([fee policy](fee-policy.md#signing-first)), shows it, and signs.
2. The page hands over the offer. For a one-click deposit the relayer then burns 1 test USDC for the address, under the same limits as
   [in the first tab](#a-real-circle-transfer-in-one-click). For a burn of their own the visitor gives its transaction hash. For the rehearsal,
   which the tab uses while the demo has no test USDC to send, the relayer makes the test message.
3. It asks Circle about the burn until it is attested, for up to 30 minutes, or 10 if Circle knows no such transaction (2 when all
   places are taken and another transfer needs this one). A Standard Transfer takes about 20 minutes. The relayer checks that the
   message pays this address through Circle's forwarder and brings at least the minimum. If Circle's attestation has expired, it asks
   for a new one.
4. It simulates the delivery with the signature enforced, and sends it through the same queue as the other deposits of its account. If
   the signed fee no longer covers the XLM and the network fee, it sends nothing (`FeeTooLow`). The signature stays unused, and the
   recipient can sign a new quote for the same transfer, or try again when costs have fallen.

The requests are listed in [relayer limits](relayer-limits.md#the-api-for-signing-first).

### Closing the page, and a relayer that restarts

This tab keeps the address's key in the browser's `localStorage` before it asks for anything, and the offer as soon as it is signed. Once
the relayer has answered that it has the offer, the page says that it can be closed. Opened again in the same browser, it asks about the
offer and shows where the deposit is, or the receipt. If the browser stores nothing, the page says instead that the tab has to stay open
or the key be copied. If the relayer cannot be asked at all, the tab still shows the address and lets you copy its key.

The page does not take the relayer's word for the end of it. That a deposit has arrived, or that the signature's time is over, it reads
from public Horizon and the public RPC. An offer that was delivered while nobody looked is found again there, by its signature.

The relayer keeps offers in memory, and a restart clears them. The page hands the same offer over again, by itself, while it is open or
when it is opened. The relayer then looks for what was already done:

- a delivery, in the recipient's public transactions;
- the demo's burn, by the hash the page kept, or on Base Sepolia if it is less than 15 minutes old.

If it cannot tell whether it has burned for this offer, it burns nothing and says so (`SendUnsure`). If nobody opens the page again, the
deposit is not made. The burn still stands, and can be delivered later with the same offer or, once that has expired, with a new one.

## The parts

```
source chain (Base Sepolia)              Circle Iris               Stellar testnet
depositForBurnWithHook ---------------> attestation ---+
  mint recipient + destination caller                  |
  = Circle's Stellar forwarder                         v
  hook data = recipient G address         page (browser)  <-->  relayer service
                                          signs the entry        prepares, submits
                                                                    |
                                                                    v
                                         Grubstake contract  land(relayer, bind, fee, xlm, message, attestation)
                                           1 XLM asset contract: relayer -> recipient   (creates the account)
                                           2 recipient authorizes (relayer, bind, fee, xlm)
                                           3 USDC asset contract: trust(recipient)
                                           4 Circle CctpForwarder: mint_and_forward     (USDC -> recipient)
                                           5 USDC asset contract: recipient -> relayer  (fee <= arrival)
```

| Part | Where | What |
|---|---|---|
| Grubstake contract | `contracts/gangway` | Rust, soroban-sdk 30.0.0. `land`, `config`; errors 101-109; one `landed` event per deposit |
| Sign-first contract | `contracts/sign-first` | Rust, soroban-sdk 30.0.0. `land_presigned`, `config`; errors 101-104, 106-109 and 112-114; the same `landed` event |
| Mock forwarder | `contracts/mock-forwarder` | this repository's stand-in for Circle's contract, used in tests and the rehearsal. It has Circle's entry point, and its attestation is sha256(message) |
| SDK | [`packages/sdk`](../packages/sdk/README.md) | the burn's calldata, message parser and strkeys, Iris poller, `prepareLanding`/`submitLanding`, fee and network-fee quotes, the wallet client and its checks, offers signed first, the page's decisions, the tab's own measurement |
| Relayer service | `apps/relayer` (entry point `server.mjs`) | JSON API (config, account, rehearsal message, practice transfer, prepare, submit, offers, transaction effects) and the static page; limits per visitor and per contract ([relayer limits](relayer-limits.md)) |
| Practice wallet (optional) | `apps/relayer/practice.mjs` | burns 1 test USDC on Base Sepolia for a visitor's address, from the relayer's own testnet wallet ([below](#a-real-circle-transfer-in-one-click)) |
| Page | `apps/web` | the DOM around `packages/sdk/src/page.mjs`; the key it makes lives in the tab's `sessionStorage` and never leaves it. A Varial wallet can sign instead. "Sign first" (`sign-first.mjs`) makes a key of its own and keeps it in the browser's `localStorage` |
| Fixtures | `fixtures/` | parser fixtures, the 1,984-case differential corpus, the mainnet message corpus |
| Evidence and data | [`docs/evidence`](evidence/README.md), [`docs/market`](market/README.md) | archived transactions; the mainnet studies |

`gangway` was the working name. Crates, file paths and the test switch keep it so the deployed Wasm and its pinned hash stay
exactly as built.

### A real Circle transfer in one click

Trying Circle's route normally takes a Base Sepolia wallet, test ETH, faucet USDC and a pasted message. A relayer that has a Base
Sepolia wallet of its own (the *practice wallet*, [how to set one up](hosting.md#the-practice-wallet)) can do that part for a
visitor.

1. The visitor clicks once. The relayer burns 1 test USDC with `depositForBurnWithHook`, as any other sender would. Circle's
   Stellar forwarder is mint recipient and destination caller, and the visitor's `G...` address is in the hook data. The address
   needs no account yet.
2. The page asks the relayer how far the burn is until Circle has attested it. It then checks the message exactly as it checks a
   pasted one. It must be for this tab's address, through the pinned forwarder.
3. From there it is an ordinary deposit. The visitor reads the quote and signs it in the tab.

The relayer's wallet gives the 1 USDC and the Base gas. Circle takes its Fast Transfer fee from the USDC, so slightly less than 1
arrives. The visitor's fee is the 1.6 XLM at its price plus the 0.05 service fee. The relayer pays the network fee itself, and the
quote says so (`networkFeeCovered`). It is still computed, checked and shown. Without this, a deposit could cost more than 1 USDC
covers while testnet's storage rent is high ([fee policy](fee-policy.md#the-formula)).

The relayer signs each burn once and only ever sends those same bytes again. For as long as it remembers the burn (a day, in
memory), an address that asks again gets the one it already has. In its first 15 minutes a relayer that was restarted also looks on
Base Sepolia for a burn made for the address in the last 15 minutes. The page never asks for a second one by itself. After a reload
it goes on with the burn it has, and it repeats a request only when the answer was lost, for the same address.

### Trying a deposit the wrong way

Before you accept a deposit to an address made in the tab, the page can show what testnet answers to the ones you should not get. As
soon as the message is ready it asks about Circle's forwarder on its own, which testnet refuses while the address has no trustline. If you
press the button, the tab gets the relayer's quote and signs it, and then asks about the same deposit with twice the fee, with any fee you
type, or from another relayer's address. The deposit exactly as signed stands above them, to compare.

Each try is one `simulateTransaction` call to the public testnet RPC, built in the tab by
[`trial.mjs`](../packages/sdk/src/trial.mjs). Nothing is sent to the network, and the result shown is the RPC's answer. The signature goes to
that RPC only, and nobody but the relayer it names could use it.

## What is real and what is simulated

The five Circle deposits on the [evidence page](evidence/README.md#deposits), and the one that was signed first, went through Circle's
testnet CCTP V2 end to end, with burns on Base Sepolia, Iris attestations, and Circle's MessageTransmitter, `CctpForwarder` and USDC on
Stellar testnet. For the one signed first a script did the relayer's part. The ten in a row went the same way through the page and the
relayer service. The rehearsal deposits listed there used the test token and the mock forwarder. The contracts, the relayer service and
the page all run on testnet. The mainnet studies and the XLM price are read from public mainnet sources, read-only.

The rehearsal uses a test token (TESTUSD) and this repository's mock forwarder, so the page can be tried without a burn. The
page's first tab delivers real Circle messages through the Circle contract, from the visitor's own burn or from one the
relayer's practice wallet made. "Sign first" does the same through its own contract, and falls back to the rehearsal, with its label,
while the practice wallet cannot send.

The tries the page offers before you accept the quote ([above](#trying-a-deposit-the-wrong-way)) are simulations and send nothing. How
far signing with a wallet has been tested is in [known limits](limits.md#wallets-and-signing). The
[README](../README.md#what-is-real-and-what-is-simulated) has all of this in one table.

There is no mainnet deployment. The page cannot burn your own USDC. Make your burns with Circle's tools or
`scripts/burn-and-attest.mjs`. The other open points are in [known limits](limits.md#known-limits).
