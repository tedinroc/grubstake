# How it works

Grubstake delivers Circle CCTP USDC to a Stellar `G...` address that has no account yet. One Stellar transaction opens the
account and its USDC trustline, runs Circle's mint and repays the relayer. The relayer is the service that sends the transaction
and fronts the XLM a new account needs.

The code calls that transaction a landing, so the contract function is `land` and its event is `landed`. These documents mostly
call it a deposit.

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

The relayer calls `land(relayer, bind, fee, xlm, message, attestation)` on the Grubstake contract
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
  the bytes. Both testnet contracts run this hash ([`deployments/testnet.json`](../deployments/testnet.json)).
- Its errors are numbered 101 to 109 ([`contracts/gangway/src/error.rs`](../contracts/gangway/src/error.rs)). The Stellar Asset
  Contract uses 1 to 13, so the two cannot be confused.

The tests behind these are listed in [testing.md](testing.md#what-the-contract-tests-cover).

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
| Mock forwarder | `contracts/mock-forwarder` | this repository's stand-in for Circle's contract, used in tests and the rehearsal. It has Circle's entry point, and its attestation is sha256(message) |
| SDK | [`packages/sdk`](../packages/sdk/README.md) | the burn's calldata, message parser and strkeys, Iris poller, `prepareLanding`/`submitLanding`, fee and network-fee quotes, the wallet client and its checks, the page's decisions, the tab's own measurement |
| Relayer service | `apps/relayer` (entry point `server.mjs`) | JSON API (config, account, rehearsal message, practice transfer, prepare, submit, transaction effects) and the static page; limits per visitor and per contract ([relayer limits](relayer-limits.md)) |
| Practice wallet (optional) | `apps/relayer/practice.mjs` | burns 1 test USDC on Base Sepolia for a visitor's address, from the relayer's own testnet wallet ([below](#a-real-circle-transfer-in-one-click)) |
| Page | `apps/web` | the DOM around `packages/sdk/src/page.mjs`; the key it makes lives in the tab's `sessionStorage` and never leaves it. A Varial wallet can sign instead |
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

The five Circle deposits on the [evidence page](evidence/README.md#deposits) went through Circle's testnet CCTP V2 end to end,
with burns on Base Sepolia, Iris attestations, and Circle's MessageTransmitter, `CctpForwarder` and USDC on Stellar testnet. The
rehearsal deposits listed there used the test token and the mock forwarder. The contract, the relayer service and the page all run
on testnet. The mainnet studies and the XLM price are read from public mainnet sources, read-only.

The rehearsal uses a test token (TESTUSD) and this repository's mock forwarder, so the page can be tried without a burn. The
page's other choice delivers real Circle messages through the Circle contract, from the visitor's own burn or from one the
relayer's practice wallet made.

The tries the page offers before you accept the quote ([above](#trying-a-deposit-the-wrong-way)) are simulations and send nothing. How far signing with a
wallet has been tested is in [known limits](limits.md#wallets-and-signing). The [README](../README.md#what-is-real-and-what-is-simulated)
has all of this in one table.

There is no mainnet deployment. The page cannot burn your own USDC. Make your burns with Circle's tools or
`scripts/burn-and-attest.mjs`. The other open points are in [known limits](limits.md#known-limits).
