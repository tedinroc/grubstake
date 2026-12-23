# How it works

Grubstake lands Circle CCTP USDC at a Stellar `G...` address that has no account yet. The account, its USDC
trustline, Circle's mint and the repayment of the relayer all happen in one Stellar transaction.

**The name.** A grubstake was what a backer advanced a prospector, paid back out of what turned up. Here the
relayer advances the XLM a new account needs and is paid back out of the USDC that arrives. It has nothing to
do with staking.

> **Never send anything straight to a landing contract's address.** The contract has no admin and no function
> that pays out, so USDC sent or forwarded to its address cannot be recovered. The forward recipient in the CCTP
> hook must be the user's `G...` address. The contract's own flows never hold funds.

## Why setup normally comes first

Circle's Stellar forwarder can pay a `G...` address only if it already has an account and a USDC trustline. For
a new address the plain forward fails ([shown on testnet as B0](evidence/README.md#refusals)).

The usual fix is to create both first. That setup cannot ride in the mint's transaction: a Soroban transaction
carries exactly one `InvokeHostFunction` operation, so a classic `create_account` and Circle's
`mint_and_forward` cannot be combined. Whoever onboards the user pays for the account up front, before the USDC
exists on Stellar.

[CAP-73](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0073.md) changed what a contract can
do. It came with Protocol 26, on [mainnet since 6 May 2026](https://developers.stellar.org/docs/networks/software-versions).
An XLM transfer through the asset contract can now create a `G...` account, and `trust` can open a trustline.
Both can run inside the same invocation as Circle's mint.

## What one landing does

`land(relayer, bind, fee, xlm, message, attestation)` on the landing contract
([`contracts/gangway/src/lib.rs`](../contracts/gangway/src/lib.rs)):

1. The relayer advances `xlm` to the recipient. If the account is missing, this XLM transfer through the
   Stellar Asset Contract creates it (CAP-73).
2. The recipient, now an account, authorizes exactly `(relayer, bind, fee, xlm)`.
3. The recipient's USDC trustline is opened (the asset contract's `trust`, CAP-73).
4. Circle's forwarder runs `mint_and_forward(message, attestation)`. Circle mints to the forwarder, which sends
   what arrived to the recipient. The contract measures the arrival as the change in the recipient's USDC
   balance.
5. The recipient pays the relayer `fee` USDC, never more than what arrived.

It is all or nothing. If any step fails, the whole transaction is rolled back. Nothing moves except the network
fee, which the submitting relayer pays either way. The burn on the source chain is a separate transaction and is
not undone: the same message can be tried again.

**The order matters.** The host cannot check a signature for an account that does not exist. So the XLM transfer
comes first and the recipient's authorization second, inside the same invocation.

### Inputs

- **The burn format is standard.** `message` and `attestation` are what Circle's Iris API returns for a CCTP V2
  `depositForBurnWithHook`. Circle's Stellar forwarder is both mint recipient and destination caller. The
  recipient's `G...` address is in the hook data.
- **A new account gets 1.6 XLM**: two base reserves for the account, one for the trustline, and 0.1 XLM to spend
  (`quoteAdvance` in [`packages/sdk/src/quote.mjs`](../packages/sdk/src/quote.mjs)). That XLM stays in the
  recipient's account. The fee prices it in USDC ([fee policy](fee-policy.md)).

### Who can be landed

| Recipient | What to do |
|---|---|
| `G...` with no account | Grubstake |
| `G...` with an account but no USDC trustline | Grubstake |
| `G...` with an authorized trustline and enough free capacity | Circle's forwarder directly |
| `G...` with an unauthorized or full trustline | resolve the trustline first |
| `C...` contract | Circle's forwarder directly. `land` refuses it (`NotNeeded`) |
| `M...` muxed | `land` refuses it (`MuxedNotSupported`) |

`landingNeeded` in the SDK answers the first question, whether an account needs a landing at all. The
[wallet example](../examples/wallet-first-receipt/README.md) checks every state, including capacity for the full
arrival before repayment.

### Who takes part

- **Wallets and apps** that receive USDC over CCTP for users who are new to Stellar. They no longer have to create or
  sponsor an account per user before the transfer. They must let the recipient sign an authorization entry.
- **Relayer operators.** The XLM advance moves only in a transaction that repays it. A relayer quotes its costs in USDC
  and can refuse a transfer too small to cover them. A submission that fails still costs it the network fee.
- **Senders and bridges on the source chain.** Nothing changes for them: a standard CCTP V2 burn to Circle's Stellar
  forwarder. They should keep their own checks on who can receive.

## What the contract checks

- **The recipient signs the exact terms.** Its authorization covers `(relayer, bind, fee, xlm)`, and `bind` must
  equal the message's CCTP nonce (`BindMismatch`). A signature is good for one transfer and one named relayer. A
  copied entry is useless to anyone else.
- **The fee never exceeds what arrived.** The arrival is measured, not read from the message. A larger signed fee
  is refused (`FeeExceedsArrival`), and so is a landing where Circle credits nothing (`NothingArrived`). A fee
  exactly equal to a positive arrival can pass this check. The wallet adds its own rule that something must be
  left, and optional limits on amount and fee.
- **The contract holds nothing.** The XLM goes from the relayer to the recipient, and the fee from the recipient
  to the relayer. A landing never passes USDC or XLM through the contract. Its only storage is the three addresses
  set by its constructor: the XLM asset contract, the USDC asset contract and Circle's forwarder.
- **No admin and no upgrade path.** Nobody can change or pause it.
- **Reproducible Wasm.** [`wasm/gangway.wasm`](../wasm/gangway.wasm) is 7,048 bytes, sha256
  `1a6f41c743ad256e7332056e47eb78dfd67367abf555ffd31cf02124a0717b33`, built with stellar-cli 30.1.0. CI rebuilds
  it and compares the bytes. Both testnet instances run this hash
  ([`deployments/testnet.json`](../deployments/testnet.json)).
- **Fixed error numbers** 101 to 109 ([`contracts/gangway/src/error.rs`](../contracts/gangway/src/error.rs)). They
  are above the Stellar Asset Contract's 1 to 13, so a contract refusal is never mistaken for a token error.

The tests behind these are listed in [testing.md](testing.md#what-the-contract-tests-cover).

## Architecture

```
source chain (Base Sepolia)              Circle Iris               Stellar testnet
depositForBurnWithHook ---------------> attestation ---+
  mint recipient + destination caller                  |
  = Circle's Stellar forwarder                         v
  hook data = recipient G address         page (browser)  <-->  relayer service
                                          signs the entry        prepares, submits
                                                                    |
                                                                    v
                                         landing contract  land(relayer, bind, fee, xlm, message, attestation)
                                           1 XLM asset contract: relayer -> recipient   (creates the account)
                                           2 recipient authorizes (relayer, bind, fee, xlm)
                                           3 USDC asset contract: trust(recipient)
                                           4 Circle CctpForwarder: mint_and_forward     (USDC -> recipient)
                                           5 USDC asset contract: recipient -> relayer  (fee <= arrival)
```

| Part | Where | What |
|---|---|---|
| Landing contract | `contracts/gangway` | Rust, soroban-sdk 30.0.0. `land`, `config`; errors 101-109; one `landed` event per landing |
| Mock forwarder | `contracts/mock-forwarder` | test and rehearsal only: Circle's entry point, attestation = sha256(message); not Circle's code |
| SDK | [`packages/sdk`](../packages/sdk/README.md) | message parser and strkeys, Iris poller, `prepareLanding`/`submitLanding`, fee and network-fee quotes, the wallet client and its checks, the page's decisions, the tab's own measurement |
| Relayer service | `apps/relayer/server.mjs` | JSON API (config, account, rehearsal message, practice transfer, prepare, submit, transaction effects) and the static page; landing limits per visitor and per instance ([limits](limits.md)) |
| Practice wallet (optional) | `apps/relayer/practice.mjs` | burns 1 test USDC on Base Sepolia for a visitor's address, from the relayer's own testnet wallet ([below](#a-real-circle-transfer-in-one-click)) |
| Page | `apps/web` | the DOM around `packages/sdk/src/page.mjs`; the key it makes lives in the tab's `sessionStorage` and never leaves it. A Varial wallet can sign instead |
| Fixtures | `fixtures/` | parser fixtures, the 1,984-case differential corpus, the mainnet message corpus |
| Evidence and data | [`docs/evidence`](evidence/README.md), [`docs/market`](market/README.md) | archived transactions; the mainnet studies |

### A real Circle transfer in one click

Trying the Circle path normally takes a Base Sepolia wallet, test ETH, faucet USDC and a pasted message. A relayer
that has a Base Sepolia wallet of its own (the *practice wallet*,
[how to set one up](hosting.md#the-practice-wallet)) can do that part for a visitor:

1. The visitor clicks once. The relayer burns 1 test USDC with the same call as any other sender,
   `depositForBurnWithHook`: Circle's Stellar forwarder is mint recipient and destination caller, and the visitor's
   `G...` address is in the hook data. The address needs no account yet.
2. The page asks the relayer how far the burn is until Circle has attested it. It then checks the message exactly as it
   checks a pasted one: it must be for this tab's address, through the pinned forwarder.
3. From there it is an ordinary landing. The visitor reviews the terms and signs them in the tab. Nothing in the
   contract is different.

**Who pays what.** The relayer's wallet gives the 1 USDC and the Base gas. Circle takes its Fast Transfer fee from the
USDC, so slightly less than 1 arrives. The visitor's fee is the XLM advance at its price plus the 0.05 service fee. The
relayer pays the network fee itself, and the quote says so (`networkFeeCovered` in the terms). It is still computed,
checked and shown. Without this, a landing could cost more than 1 USDC covers while testnet's storage rent is high
([fee policy](fee-policy.md#the-formula)).

**One click, one burn.** The relayer signs a burn once and only ever sends those same bytes again. For as long as it
remembers the burn (a day, in memory), an address that asks again gets the one it already has. In its first 15 minutes a
relayer that was restarted also looks on Base Sepolia for a burn made for the address in the last 15 minutes. The page
never asks for a second one by itself: after a reload it goes on with the burn it has, and only an answer that was lost
is asked for again, for the same address.

Crate names, file paths and the test switch keep the project's working codename, `gangway`, so the deployed Wasm
and its pinned hash stay exactly as built.

## What is real, stood in, and not built

- **Real:** Circle's testnet CCTP V2 end to end (burns on Base Sepolia, Iris attestations, Circle's
  MessageTransmitter, `CctpForwarder` and USDC on Stellar testnet); the landing contract as deployed; the relayer
  service and the page against testnet; the mainnet studies and the XLM price, both read-only from public mainnet
  sources.
- **Stood in:** the rehearsal instance uses a test token (TESTUSD) and this repository's mock forwarder, so the
  page can be tried without a burn. The page's Circle panel lands real Circle messages on the Circle instance, from
  the visitor's own burn or from one the relayer's practice wallet made.
- **New and lightly tested:** signing on the page with a Varial wallet. It has been tested with a simulated extension only,
  not with the real one.
- **Not built:** a mainnet deployment and mainnet landings; burning your own USDC from the page (your burns are made with
  Circle's tools or `scripts/burn-and-attest.mjs`).

The rest of the open points are in [known limits](limits.md#known-limits).
