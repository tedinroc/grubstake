# Grubstake

USDC sent over Circle CCTP to a Stellar address that has no account yet lands in one
transaction: the account is created, the USDC trustline is opened, Circle's forwarder mints,
and the relayer is repaid a fee the recipient signed.

The name: a grubstake was what a backer advanced a prospector, paid back out of what turned up.
Here the relayer advances the XLM a new account needs and is paid back out of the USDC that
arrives. It has nothing to do with staking.

Runs on Stellar testnet against Circle's testnet CCTP (Base Sepolia to Stellar). Not audited.
Mainnet steps are not done ([Known limits](#known-limits)).

- Live page: https://grubstake-demo.pages.dev (Stellar testnet)
- Run it locally: `npm run demo` ([How to run](#how-to-run))
- Contracts and transactions: [On Stellar testnet](#on-stellar-testnet)

## The problem

Circle's Stellar forwarder can pay a `G...` address only if it already has an account and a
USDC trustline; for a new address the plain forward fails
([B0](#refusals)). On Stellar mainnet, Circle CCTP delivered 4,012 USDC mints in the 7 days to
2026-12-19. Of the 12,469 `G...` addresses with a known CCTP arrival between 2026-04-27 and
2026-12-19, 2,264 (18.2%) had no account 24 hours before their first arrival. Someone set those
up in a separate transaction first, a median of 1,600 seconds (about 27 minutes) before the
first arrival: for 2,027 of the 2,264 the account and its USDC trustline were created together
in one classic transaction, and 1,939 of the 2,264 started with less than 1 XLM, so another
account sponsored their reserves. That setup cannot ride in the mint's transaction: a Soroban
transaction carries exactly one `InvokeHostFunction` operation, so a classic `create_account`
and Circle's `mint_and_forward` cannot be combined. Whoever onboards the user pays for the
account up front, before the USDC exists on Stellar.

<details>
<summary>Where each number comes from</summary>

All from public mainnet data read on 2026-12-19, written up with method and coverage limits in
[`docs/market/arrivals.md`](docs/market/arrivals.md) and computed into
[`docs/market/arrivals-summary.json`](docs/market/arrivals-summary.json):

| Number | Field in `arrivals-summary.json` |
|---|---|
| 4,012 inbound CCTP mints, 2026-12-12T15:25:30Z to 2026-12-19T15:15:56Z | `rpcWindow.inboundMints` |
| 12,469 `G...` recipients with a known arrival | `recipients.gRecipientsWithKnownArrival` |
| 2,264 (18.2%) with no account 24 h before the first arrival | `recipients.createdWithin24hOfFirstArrival` |
| 2,027 of those 2,264 with account and trustline created in one transaction | `recipients.createAndTrustlineSameTxAmongFresh24h` |
| median 1,600 s from account creation to first arrival, over those 2,264 | `recipients.createDelaySecondsFresh24h.p50` |
| 1,939 of those 2,264 that started below 1 XLM | `recipients.freshStartingBalanceBelow1Xlm` |

Recompute from the cached responses: `node scripts/probe/mainnet-arrivals.mjs --offline`.
</details>

## Prior art

Others work on the same gap, and this project builds on Circle's own contract. What each does,
as read from its public code on 2026-12-19 (UTC):

| Project (repository) | What it does when CCTP USDC arrives | How Grubstake differs |
|---|---|---|
| Circle's `CctpForwarder` ([`circlefin/stellar-cctp`](https://github.com/circlefin/stellar-cctp)) | Circle's Stellar contract. `mint_and_forward` receives a CCTP V2 message, Circle mints the USDC to the forwarder, and the forwarder sends it on to the recipient named in the hook data. It pays contract (`C...`) addresses and `G...` accounts that already have a USDC trustline. | Grubstake does not replace it. `land` calls the same forwarder, inside the same transaction that first creates the account and opens the trustline. |
| Cuota ([`Jacksonx28/cuota`](https://github.com/Jacksonx28/cuota)) | An adapter calls Circle's real testnet forwarder and moves the arrival into an escrow pool. The beneficiary's account and trustline are created later, at claim time, in a separate sponsored (CAP-33) classic transaction. | No escrow and no second transaction: the USDC goes straight into the recipient's new account. |
| ClearRail ([`NunaLabsDev/clearrail`](https://github.com/NunaLabsDev/clearrail)) | A router on Circle's forwarder; the relayer's fee is taken from the arrival. A payment to a `G...` address without a trustline is held in escrow (`ClaimableCredit`). | Same fee-from-the-arrival idea. Grubstake creates the account and trustline instead of holding the funds. |
| Rillo ([`Boluson-sei/rillo`](https://github.com/Boluson-sei/rillo)) | `settle_cctp` wraps Circle's forwarder and splits the arrival to sellers in one call. The sellers must already have USDC trustlines. | The same pattern of a contract around `mint_and_forward`. Grubstake's recipient needs no account or trustline beforehand: both are created inside the call. |
| StellarRoute ([`StellarRoute/StellarRoute`](https://github.com/StellarRoute/StellarRoute)) | Earlier work: an off-chain builder that probes for the recipient's trustline, adds a `changeTrust` if it is missing, then calls `mint_and_forward`, in separate transactions. The account must already exist. | One transaction, and the account need not exist. |
| OneStroke ([`FredericAtlan/onestroke`](https://github.com/FredericAtlan/onestroke)) | A funded manager account creates guest accounts (and their trustline) in a classic transaction before the burn; the mint is forwarded afterwards. | Nothing is set up or pre-funded before the burn. The relayer's XLM advance is repaid from the arrival in the same transaction. |

Other projects avoid the problem with CAP-33 sponsored onboarding or with contract (`C...`)
smart accounts, which the forwarder pays without a trustline. As of 2026-12-19 (UTC) we found no
other code that creates the recipient's account and trustline inside the transaction that calls
Circle's forwarder. That search covered public GitHub repositories created after 2026-12-13 that
match CCTP, Stellar and account-onboarding search terms, a watch list of related repositories,
and the builds listed for Stellar Hacks: Full Orbit on DoraHacks. If we missed one, please open
an issue and we will credit it here.

**Never send anything straight to a landing contract's address.** The contract has no admin and
no function that pays out, so USDC sent or forwarded to its address is unrecoverable by design.
The forward recipient in the CCTP hook must be the user's `G...` address. The contract's own
flows never hold funds.

## What it does, in one transaction

`land(relayer, bind, fee, xlm, message, attestation)` on the landing contract
([`contracts/gangway/src/lib.rs`](contracts/gangway/src/lib.rs)):

1. The relayer advances `xlm` to the recipient. To a missing account this XLM transfer through
   the Stellar Asset Contract creates the account (CAP-73).
2. The recipient, now an account, authorizes exactly `(relayer, bind, fee, xlm)`.
3. The recipient's USDC trustline is opened (the asset contract's `trust`, CAP-73).
4. Circle's forwarder runs `mint_and_forward(message, attestation)`: Circle mints to the
   forwarder, which forwards what arrived to the recipient. The contract measures the arrival as
   the recipient's USDC balance difference.
5. The recipient pays the relayer `fee` USDC, never more than what arrived.

All or nothing: if any step fails, the whole transaction is rolled back and nothing moves
except the network fee, which the submitting relayer pays either way.

- **The sending side does nothing new.** `message` and `attestation` are what Circle's Iris API
  returns for a standard CCTP V2 `depositForBurnWithHook` with Circle's Stellar forwarder as mint
  recipient and destination caller and the recipient's `G...` address in the hook data.
- **A new account gets 1.6 XLM**: two base reserves for the account, one for the trustline, and
  0.1 XLM to spend (`quoteAdvance`, [`packages/sdk/src/quote.mjs`](packages/sdk/src/quote.mjs)).
  That XLM stays in the recipient's account; the fee prices it in USDC.
- **Who can be landed:** a `G...` address with no account, or an account without a USDC
  trustline. `C...` recipients are refused (`NotNeeded`): the forwarder already pays them.
  Muxed `M...` recipients are refused (`MuxedNotSupported`). An account that already has the
  trustline needs no landing; anyone can call Circle's forwarder directly (`landingNeeded` in the
  SDK).

## Why it is safe

- **The recipient signs the exact terms.** Its authorization covers `(relayer, bind, fee, xlm)`,
  and `bind` must equal the message's CCTP nonce (`BindMismatch`). A signature is good for one
  transfer and one named relayer; a copied entry is useless to anyone else.
- **The fee never exceeds what arrived.** The arrival is measured, not read from the message;
  a larger signed fee is refused (`FeeExceedsArrival`), and so is a landing where Circle credits
  nothing (`NothingArrived`).
- **The contract holds nothing.** The XLM goes from the relayer to the recipient and the fee
  from the recipient to the relayer; a landing never passes USDC or XLM through the contract.
  Its only storage is
  the three addresses set by its constructor: the XLM asset contract, the USDC asset contract
  and Circle's forwarder.
- **No admin and no upgrade path.** Nobody can change or pause it.
- **Reproducible Wasm.** [`wasm/gangway.wasm`](wasm/gangway.wasm), 7,048 bytes, sha256
  `1a6f41c743ad256e7332056e47eb78dfd67367abf555ffd31cf02124a0717b33`, built with stellar-cli
  30.1.0. CI rebuilds it and byte-compares it; both testnet instances run this hash
  ([`deployments/testnet.json`](deployments/testnet.json)).
- **Fixed error numbers** 101-109 ([`contracts/gangway/src/error.rs`](contracts/gangway/src/error.rs)),
  above the Stellar Asset Contract's 1-13, so a contract refusal is never mistaken for a token
  error.
- **Tests:** 70 contract tests, run natively and again against the built Wasm; every landing in
  them is authorized with real ed25519 signatures (no `mock_all_auths` on any landing under
  test); a 500-case seeded randomized check whose model predicts every outcome including the
  refusal reason; a 1,984-case differential check of the Rust and JavaScript message parsers;
  every CCTP message received on mainnet in the 7-day window run through the contract's parser
  (and the built Wasm), each `G...` message parsing to exactly the address Circle's forwarder
  paid; and 26 deliberate breakages of the contract (`scripts/mutants.py`), each caught by the
  tests.

## On Stellar testnet

| Instance | Contract | Bound to |
|---|---|---|
| Circle | [`CCV64D4IPVNAYZ7OF23P6UAB4OWDQ4OPRRQX327ZT5G4TPELTLY5TKIG`](https://stellar.expert/explorer/testnet/contract/CCV64D4IPVNAYZ7OF23P6UAB4OWDQ4OPRRQX327ZT5G4TPELTLY5TKIG) | Circle's testnet USDC (`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`) and Circle's testnet `CctpForwarder` (`CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ`) |
| Rehearsal | [`CCTUYITZW2RNLMPOLZUFRKH4M4NXLKS6UG7XFQYA27QIBYKZZRYEES62`](https://stellar.expert/explorer/testnet/contract/CCTUYITZW2RNLMPOLZUFRKH4M4NXLKS6UG7XFQYA27QIBYKZZRYEES62) | a test token, TESTUSD (`CBEFMLDD6E6VZU5MIYF46ASHPTJOSMUZP6JO5NAMPVVD7NQSQCR66TKB`), and this repository's mock forwarder (`CB6HFE77QQ36IMNQHW4QVXTX4FPRG3KQJJA7Z32NTRQY5VFAI2SZMYKV`, attestation = sha256(message)), so the flow can be tried without a burn |

- Relayers (both pinned by the page): the Circle-bound instance's
  [`GBQEH76F5Q5PQU5HB4UC5TV5PHJVRRU472PJC4AOW7QQSIZK44OQDLWV`](https://stellar.expert/explorer/testnet/account/GBQEH76F5Q5PQU5HB4UC5TV5PHJVRRU472PJC4AOW7QQSIZK44OQDLWV),
  and a second account, used in C6 and to pay the TTL extensions, which since 2026-12-20 is also
  the rehearsal instance's relayer:
  [`GAYBJQX456YNPMHEME6XL7KKBP6KDNHDOLCKEHP7JIWQ3DLKGBMZLWXY`](https://stellar.expert/explorer/testnet/account/GAYBJQX456YNPMHEME6XL7KKBP6KDNHDOLCKEHP7JIWQ3DLKGBMZLWXY).
- The Wasm is live until about ledger 8,407,139 (about 2027-04-18) and both instances until
  about ledger 9,449,839 (about 2027-06-17); each landing keeps them alive for at least 30 more
  days.
- Every id: [`deployments/testnet.json`](deployments/testnet.json).

### Evidence

Every landing in the two tables below, and every refusal but B0, went through the Circle-bound
instance, which calls Circle's real testnet forwarder; B0 called that forwarder directly. Five
of the refusals (R1, R2, R4, R7 and R8) stopped before the forwarder was called. Failure reasons are decoded from the diagnostic events. The testnet RPC keeps only 7 days, so the raw
XDR (envelope, result, meta, diagnostic events) and Horizon's effects of each one are archived
in [`docs/evidence/`](docs/evidence/), next to the CCTP message and attestation.

#### Landings

Real Circle CCTP V2 transfers from Base Sepolia, each into an address with no account
(`account_created: true`):

| What | Burn (Base Sepolia) | Landing | Ledger | Result | Files |
|---|---|---|---|---|---|
| Standard, 1 USDC | [`0x2a0a682f…f509`](https://sepolia.basescan.org/tx/0x2a0a682f493c607a0d9804be323bac4c172ef55f2ebd27ad9a4a5a3faf01f509) | [`51c394d2…6ec6`](https://stellar.expert/explorer/testnet/tx/51c394d21d0e987d104255d60321445b5bc4ef99206158e7f66ab0eafd2b6ec6) | 6,335,189 | account with 1.6 XLM, USDC trustline, 1.0 USDC in, 0.05 USDC to the relayer | [`circle-testnet-1`](docs/evidence/circle-testnet-1/) |
| From the page: key made in the browser, entry signed there | [`0x1bfe232a…e235`](https://sepolia.basescan.org/tx/0x1bfe232a9795e818dbd26d472e1cb83eab946657ed492a70f5d9e9238e14e235) | [`ec46200d…7e93`](https://stellar.expert/explorer/testnet/tx/ec46200d6793a398dee7769ebf932aee6537596dc992c88788af09879fb07e93) | 6,335,498 | account with 1.6 XLM, USDC trustline, 1.00 USDC in, 0.05 USDC to the relayer | [`circle-testnet-web`](docs/evidence/circle-testnet-web/) |
| C6: a second relayer account, not the Circle-bound instance's own (since 2026-12-20 the rehearsal instance's relayer), named in the recipient's signature | [`0x17b3b6db…0dbc`](https://sepolia.basescan.org/tx/0x17b3b6db2c2dcab4f81d9450c338a379f9752f955c3068cfe35871c2698f0dbc) | [`69d10e1c…8747`](https://stellar.expert/explorer/testnet/tx/69d10e1c0aad7f310a1a2f0b23702e963154cbe68607c78208607ecbc8168747) | 6,335,841 | account with 1.6 XLM, USDC trustline, 1.0 USDC in, 0.05 USDC to the second relayer | [`circle-testnet-2`](docs/evidence/circle-testnet-2/) |
| Fast Transfer, 2 USDC (attestation available within 9 s of the burn block) | [`0xd7565650…fb40`](https://sepolia.basescan.org/tx/0xd756565026a7da00ed3b2de38bc0dbbd79f7c78a7a9e467604599e52dc81fb40) | [`8e372552…322f`](https://stellar.expert/explorer/testnet/tx/8e372552b5c156d692dfc35db9cad36d36bc27a03c95e7d33884f1e5d5a5322f) | 6,337,031 | Circle's Fast fee (0.00026 USDC) taken at mint; 1.99974 USDC in; 0.2538056 USDC fee to the relayer, priced on the network-fee quote then in use (since replaced; about 0.011 USDC high), landed with a raised network-fee ceiling; the recipient keeps 1.7459344 USDC and 1.6 XLM | [`circle-testnet-fast`](docs/evidence/circle-testnet-fast/) |

#### Refusals

Failed transactions, submitted on purpose. A failed transaction changes no contract state
(the submitter still pays its network fee), so every refusal before C6 used the same attested
message, whose CCTP nonce was still unused. The second message ran B0, R1, R2, R5, R6, R7, R8,
then C6 landed it, then R3 and R4, on ledgers 6,335,828-6,335,844 ([`circle-testnet-2`](docs/evidence/circle-testnet-2/)). The first message
ran B0 and R1 before its landing, on ledgers 6,335,187-6,335,188
([`circle-testnet-1`](docs/evidence/circle-testnet-1/)).

| Step | Transaction | Refused by | What it shows |
|---|---|---|---|
| B0: Circle's forwarder called directly, no landing contract | [`45eb6f0c…ef82`](https://stellar.expert/explorer/testnet/tx/45eb6f0cb19c4f80c27222a1c401021c23a3bcddc2257b29f62d57543ad5ef82), and [`b6fbd7fd…b375`](https://stellar.expert/explorer/testnet/tx/b6fbd7fdbcafcac7e2f52aa5fb9d84fe727cf6bfbe774e8a47836b34ac0bb375) on the first message | Circle's USDC asset contract, #13 "trustline entry is missing", via the forwarder | The plain forward cannot pay an address with no account |
| R1: the relayer submits a 0.10 fee, the recipient signed 0.05 | [`08e25c89…8681`](https://stellar.expert/explorer/testnet/tx/08e25c8912d329d0a66c8376d97d3bd8f75344b76edeeec69625030095a48681), and [`4f11f0d5…156a`](https://stellar.expert/explorer/testnet/tx/4f11f0d59104f6546ed86ca2111693ebfb15d81a9823b9c440e935328a46156a) on the first message | the host: Auth InvalidAction in `require_auth_for_args` | The relayer cannot change the fee |
| R2: the signature expired before submission | [`7d780578…7a3e`](https://stellar.expert/explorer/testnet/tx/7d780578c806db9ebe1ac1266a2ab1965fb9681235159b92377faee9d3b27a3e) | the host: "signature has expired" | An old signature cannot be used |
| R5: attestation with one byte flipped, honest signature | [`1936934d…cb5c`](https://stellar.expert/explorer/testnet/tx/1936934da25f5a6f0587fb9b7d77d553a9318469b5b93ca25f2180150cd8cb5c) | Circle's MessageTransmitter, SignerNotAttester (#6002) | Circle's attestation check still applies inside a landing |
| R6: a fee of 1.0000001 signed and submitted for a 1.0 arrival | [`470b3c0b…810d`](https://stellar.expert/explorer/testnet/tx/470b3c0b6bf83441ab2db26d4968c186c60e213bcfe0105490f23e8aed5c810d) | the landing contract, `FeeExceedsArrival` (#107), after Circle minted; everything rolled back | The fee can never exceed what arrived |
| R7: the entry signed by a key that is not the recipient's | [`381574d7…ff00`](https://stellar.expert/explorer/testnet/tx/381574d7c1186567bb066a3dabc2a5758eb20b00a1f334491aeed5818ef0ff00) | the host: AuthenticationError (#5) "signer does not belong to account" | Only the recipient's key authorizes |
| R8: `bind` is not the message's nonce | [`40fa026e…151c`](https://stellar.expert/explorer/testnet/tx/40fa026e00f96acdf3b7b4674c5f3627d2cacf017badd4706527d39667b0151c) | the landing contract, `BindMismatch` (#105) | A signature is good for one transfer |
| C6: the honest landing, by the second relayer | [`69d10e1c…8747`](https://stellar.expert/explorer/testnet/tx/69d10e1c0aad7f310a1a2f0b23702e963154cbe68607c78208607ecbc8168747) | landed | Any relayer the recipient names can land it |
| R3: the same message again after C6, freshly signed | [`edad81b8…0773`](https://stellar.expert/explorer/testnet/tx/edad81b89a6fae180555d7dbfd84443955a268fafc01dbc1714b692052300773) | Circle's MessageTransmitter, NonceAlreadyUsed (#6908) | A message lands once; Circle's replay check does this, the contract keeps no state |
| R4: C6's exact signed entries sent again | [`a8699eda…d123`](https://stellar.expert/explorer/testnet/tx/a8699edad870d1fa77ff7cc11fae2c5b128cb9deed99d8d6e23080c15e72d123) | the host: Auth ExistingValue "nonce already exists for address" | A signed entry lands once, even inside its signature window |

#### Rehearsal (test token and mock forwarder, not Circle)

On the rehearsal instance, which uses TESTUSD and this repository's mock forwarder, the page
in a browser landed
[`6a836081…7f8c`](https://stellar.expert/explorer/testnet/tx/6a836081cd7206040d6d9ce7007c4d84f096c1b1aac7fe763854ae3379dc7f8c)
(ledger 6,338,970): account created with 1.6 XLM, TESTUSD trustline, 5 TESTUSD credited,
0.2944253 TESTUSD fee, with the network cost measured in the tab. Its screenshot and more
rehearsal landings are in [`docs/evidence/rehearsal-mock/`](docs/evidence/rehearsal-mock/).
Since 2026-12-20 the rehearsal instance sends from its own relayer account, `GAYBJQ…LWXY`, for
example
[`b46a9d63…dbd6`](https://stellar.expert/explorer/testnet/tx/b46a9d6399214958a61faaadb01bb5935d87cddff92d96a2def3b460ab59dbd6)
(ledger 6,344,718), landed through the relayer service with the page's own flow.

#### Decoding a failure yourself

While a transaction is in the testnet RPC's 7-day window:
`node scripts/probe/why-failed.mjs https://soroban-testnet.stellar.org <hash>`. The evidence
ledgers leave that window around 2026-12-26; after that, decode the archived diagnostic events
offline. Each `docs/evidence/<folder>/tx-<hash>.json` keeps them as `rpc.diagnosticEventsXdr`
(`circle-testnet-2/evidence.json` also lists each refusal's decoded reason and call trace):

```sh
stellar xdr decode --type DiagnosticEvent --input single-base64 \
  $(node -p 'require("./docs/evidence/<folder>/tx-<hash>.json").rpc.diagnosticEventsXdr.join(" ")')
```

## Who it is for

- **Wallets and apps** that receive USDC over CCTP for users who are new to Stellar. They no
  longer have to create or sponsor an account per user before the transfer: the account is
  created when the money arrives and paid for out of it.
- **Relayer operators.** The XLM advance moves only in a transaction that repays it: a landing
  repays the advance and the network fee from the arrival, at a published price, and the relayer
  can refuse a transfer too small to cover its costs. A submission that fails still costs the
  relayer its network fee.
- **Senders and bridges on the source chain.** Nothing changes for them: a standard CCTP V2 burn
  to Circle's Stellar forwarder.

## How to run

Demo: https://grubstake-demo.pages.dev (nothing to install).

Locally, with Node 22.12 or later, one command after installing the dependencies:

```sh
npm ci          # once, after cloning
npm run demo
```

On a fresh clone, `npm run demo` makes a testnet relayer key locally, has Friendbot fund its
account, opens the
relayer's TESTUSD and USDC trustlines, starts the relayer on `127.0.0.1:8787` and prints the
page URL. Everything it sends is on Stellar testnet.

The page is in five languages (English, Traditional Chinese, Simplified Chinese, Spanish and
Brazilian Portuguese): it follows the browser, and the menu at the top switches it.

```sh
npm run test:ui                     # the page in headless Chrome, every language, phone to desktop widths
UI_LAND=1 npm run test:ui           # also lands one rehearsal transfer through the page (testnet)
node scripts/ui/i18n/build.mjs      # after editing apps/web/i18n-*.mjs: rewrites them and index.html
```

The page's own address (`og:url`, `og:image`) and its source links and run block are set only in
the copy that is deployed (`node deploy/cloudflare/stage.mjs --live <demo URL> [--repo <repository
URL>]`; see Hosting; without `--repo` the page keeps its no-link wording): the repository's
`apps/web/index.html` keeps its placeholders, and the i18n build refuses a page whose links were
set in place.

`npm run test:ui` needs a running page (`npm run demo` in another terminal, or `UI_URL`) and
`playwright-core` (`npm i --no-save playwright-core`, or `PLAYWRIGHT_CORE`) with Chrome
(`CHROME_PATH`).

### Checks

Requirements: Node 22.12 or later, Rust through `rustup` (the toolchain and the
`wasm32v1-none` target are pinned in `rust-toolchain.toml`), stellar-cli exactly 30.1.0,
Python 3, bash and perl. Use exactly stellar-cli 30.1.0: the CLI version is embedded in the
Wasm, so another version (30.0.1, for example) builds a different hash and the hash pin fails.

```sh
npm ci
npm run verify              # everything CI checks except the secret scan, including the 26 mutants (a few minutes)
npm run verify -- --quick   # the same without the mutation check
```

`npm run verify` ([`scripts/verify.sh`](scripts/verify.sh)) runs, with one PASS or FAIL line
each: rustfmt, clippy, the Wasm build and its hash pin, the contract tests natively and against
the Wasm, the JavaScript tests, the fixture and differential corpus checks, the pinned page
deployment check, and the mutation check. It needs no keys and sends no transactions. The secret
scan (gitleaks) runs in CI only.

Crate names, file paths and the test switch keep the project's working codename, `gangway`
(`contracts/gangway`, `wasm/gangway.wasm`, `-p gangway`, `GANGWAY_TEST_MODE`), so the deployed
Wasm and its pinned hash stay exactly as built.

Environment variables (none are secrets):

| Variable | Use |
|---|---|
| `STELLAR` | path to stellar-cli 30.1.0 when it is not on `PATH` |
| `CARGO_NET_OFFLINE=true` | build from crates already in `~/.cargo` |

Single steps:

```sh
stellar contract build                       # Wasm into target/wasm32v1-none/release/
cargo test -p gangway                        # 70 contract tests
GANGWAY_TEST_MODE=wasm cargo test -p gangway # the same tests against the built Wasm
npm test                                     # SDK, page logic and its five catalogs, relayer, scripts, hosting files
npm run test:stress                          # heavy socket floods, run alone (not part of npm test)
python3 -I scripts/mutants.py                # 26 breakages of the contract, each must be caught
node scripts/testnet-health.mjs              # read-only check of everything a testnet landing needs
```

### The relayer and the page

`npm run demo` sets up and starts the relayer for you. The relayer service on its own
(`npm run relayer`) serves the page and its API on `http://127.0.0.1:8787`. Each contract
instance sends from its own funded testnet relayer account, so rehearsal traffic never queues
behind or in front of a Circle landing: the service starts only with the keys of the relayers
named in `deployments/testnet.json` (`landing.relayer` for the Circle-bound instance,
`mock_rehearsal.relayer` for the rehearsal one), and the page trusts only the relayers pinned
in `apps/web/deployment.mjs`, which is generated from that file. By hand:

```sh
mkdir -p .testnet                                          # gitignored; keys are written 0600
node scripts/new-relayer.mjs my-relayer                    # Friendbot account + Circle testnet USDC trustline
node scripts/new-relayer.mjs my-rehearsal TESTUSD:GCRO55IESRJDYHMSJDZIXMWFTGQFZQXFWNC7JZF3ISV73N7I6R5Y5E4Z
# put the addresses from .testnet/my-relayer.address and .testnet/my-rehearsal.address into
# "landing"."relayer" and "mock_rehearsal"."relayer" in deployments/testnet.json, then
node scripts/pin-deployment.mjs                            # regenerates apps/web/deployment.mjs
RELAYER_SECRET_FILE=.testnet/my-relayer.secret REHEARSAL_RELAYER_SECRET_FILE=.testnet/my-rehearsal.secret npm run relayer
```

| Variable | Default | Use |
|---|---|---|
| `RELAYER_SECRET_FILE` | `.testnet/gw-relayer.secret` | the Circle-bound instance's relayer key file; never logged or returned |
| `REHEARSAL_RELAYER_SECRET_FILE` | `.testnet/gw-relayer2.secret` | the rehearsal instance's relayer key file; never logged or returned |
| `RELAYER_SECRET`, `REHEARSAL_RELAYER_SECRET` | unset | the same keys as values (a container's secrets) instead of files: dropped from `process.env` once read and never logged (the process's start environment still holds them, readable only from inside the container); setting both a key and its `*_FILE` is refused; `npm run demo` ignores them (it runs on its own keys) |
| `AUTO_TOPUP` | unset (on) | `0` turns off the automatic testnet top-up |
| `PORT`, `HOST` | `8787`, `127.0.0.1` | where to listen |
| `RPC_URL`, `HORIZON_URL` | the public testnet endpoints | other providers |
| `XLM_USD` | unset | fixed XLM price instead of the mainnet order book |
| `TRUST_PROXY` | unset (0) | the number of trusted reverse proxies in front of the relayer (0-5; `1` for one), so the per-visitor limits see client addresses; only safe when clients cannot reach the relayer's port directly |
| `KEEPER_IDLE_MIN` | unset (off) | a positive number of minutes turns on the rehearsal keeper (`apps/relayer/keeper.mjs`): after that long without a landing on the rehearsal contract the relayer lands one test-token rehearsal of its own (see "Rehearsal amount"); the public demo sets 150 |
| `KEEPER_CHECK_MIN` | `10` | minutes between the keeper's looks at the newest landing (each 20% more or less; at least 0.1, at most 1,440) |

#### Limits

The relayer's demo is public, so anyone can script against it. A visitor is an IPv4 address or
an IPv6 /64 (one host commonly holds a whole /64); its group is its IPv6 /48 (an IPv4 address is
its own group). Each instance has its own relayer account, send queue, session table and limits.
Per hour:

| Limit | Default | Counts |
|---|---|---|
| landings | 5 per visitor, 10 per /48, 720 per instance | transactions sent; taken when a landing joins the send queue. The 720 is a safety valve at the queue's own speed (one landing per ledger) |
| refused submissions | 20 per visitor, 40 per /48 | submissions of an open session refused or re-quoted without a transaction (the relayer's own errors and limits do not count); holds back only that visitor or /48 |
| bad submissions | 20 per visitor, 40 per /48 | submissions that name no open session or are malformed (both instances together); past the limit the relayer answers 429 before reading the body. A body that was being read meanwhile is checked again once read, and counted only while its visitor and /48 are under the limit |
| prepares | 30 per visitor, 60 per /48 | landing sessions asked for |
| rehearsal messages | 30 per visitor, 60 per /48 | test messages issued |
| reads | 60 per visitor, 120 per /48 | account and transaction lookups. The relayer reuses an account it read in the last 5 s, and a transaction Horizon already had, without asking Horizon again. Each page load reads its own account once, so about 60 loads an hour from one address (120 from one /48) use them up; the badge then says when to try again |
| upstream requests | testnet Horizon: 3,000 in all, 2,400 for visitors' work, 60 per group; 0.83 a second with bursts of 20, 8 in flight. Testnet RPC: 7,200 in all, 6,000 for visitors' work, 150 per group; 4 a second with bursts of 20, 16 in flight. A group: 2 in flight, 4 waiting | every request the relayer makes to them, its own included (below). Past a group's share or the visitors' total, or after 20 s waiting for its turn, prepare and reads answer 503 `Busy` with a wait, before anything is signed or read |
| prepares in progress | 2 per group (both instances together) | prepares and lower re-quotes being worked on; past it, 503 `Busy` |
| landings waiting | 2 messages per group (per instance) | a message prepared and not yet sent (being prepared, an open session, or in verification or the queue) counts once, for its owner: the group that prepared it while nothing of it was waiting. More sessions of the same message, from anyone, add nothing. A visitor's newer prepare replaces its own oldest unsubmitted session once that is 30 s old; otherwise prepare answers 503 `Busy` for that group only |
| open landing sessions | 5 per visitor, 20 per /48, 1,000 per instance | a visitor's sixth replaces its own oldest; when the table is full, a session of the group holding the most goes first |
| requests | API: 120 at once and 2 a second per visitor, 240 and 4 per /48. The page's own files (`GET`/`HEAD` of what the page loads, and `/healthz`): 600 at once and 10 a second per visitor, 1,200 and 20 per /48 | token buckets, the page's files in their own, so reloading the page never uses up the API's. Past either, the visitor (or /48) is blocked for 30 s, doubled for each repeat within 30 minutes up to 15 minutes, for page files and API alike: reached directly, its open connections are closed at once and new ones are closed before anything is read; behind a trusted proxy, it is answered 429. A block is lifted on time even if the visitor never comes back |
| API requests in progress | 8 per visitor, 16 per /48 | reading a body or waiting on the network; past it, 429 at once. `GET /api/config` (from memory) takes none. The same account or transaction read asked again while it is in progress (a reload) joins it: one slot, one read. A read whose visitor has gone gives its slot back at once |
| connections | 16 open per visitor, 32 per /48, 1,024 in all; new ones 16 at once and 1 every 2 s per visitor, 32 and 1 a second per /48 | sockets (without a trusted proxy, which must cap its clients' connections itself). An idle kept-alive connection stays open 15 s, so a reload within that can reuse the browser's connections, and one after it finds the new-connection allowance refilled. A reload while requests are still in flight closes their connections, so about 20 reloads in a few seconds straight to the relayer use up the 16 new connections, and the page's files are refused until the allowance refills (1 every 2 s; a page load opens about 6); behind a proxy this does not apply |

6to4 (`2002::/16`) and Teredo (`2001:0::/32`) addresses count as the IPv4 address they carry, like
IPv4-mapped ones.

How a submitted landing is sent:

- **A landing is its preparer's.** The session id is what lets a landing be submitted, so anyone
  holding it can submit it, but the landing stays the visitor's that prepared it: its landing
  limits, its slot and its turn in the queue are that visitor's and its message owner's, never
  the submitter's. Handing sessions to other addresses adds nothing to the queue.
- **Checked before it waits.** The signed entry's form and the recipient's ed25519 signature are
  checked locally, then the landing is simulated with the signature enforced; only then may it
  join the send queue, and only then are its landing limits taken. A wrong signature costs the
  relayer one local check and is refused (and counted as a refusal) without a simulation.
  Verification runs 6 at a time, groups in turn.
- **One queue per relayer account, groups in turn.** Stellar takes one pending transaction per
  source account, so each instance sends at most one landing per ledger (about 5 s). The queue
  is round-robin over groups in the order they joined: each waiting group sends one landing a
  round, and a group that joins goes at the end of the round. Nothing is remembered between
  rounds, so a visitor who has landed before waits no longer than a new one. A visitor has at
  most one landing in verification or the queue at once, a /48 two. Sequence numbers are kept
  locally and read again after a `tx_bad_seq`.
- **Told before signing.** The signature on a landing is good for 180 ledgers (about 15
  minutes). A group may own at most 2 waiting messages. A group owning none joins only while
  fewer groups own one than two rounds of the queue can send after 4 minutes to sign and
  submit, with a minute to spare (about 57 groups at 5 s a ledger and 1 s a check; the relayer
  measures its sends and its checks as it goes, and admits fewer groups when they slow down).
  Otherwise prepare answers 503 `Busy` with a wait: nothing is signed and no limit is taken.
  The page waits once (up to 30 s) and asks again. So an admitted landing is sent within its
  signature's window while the network keeps the pace the relayer measured. If it slows down
  more than that later, a landing still in the queue two ledgers before its signature expires
  is dropped unsent with 503 `ExpiredInQueue` and its landing limits given back.
- **Valid only within the signature's window.** Each landing transaction carries ledger bounds
  that end at the recipient signature's expiry. One the network has not included by then is
  dropped, never applied and never charged; once the network is past that ledger, the relayer
  answers 503 `NotApplied` (nothing landed, no fee), gives back the landing limits, and the
  visitor can prepare it again.
- **Bounded memory.** Each counter keeps at most its limit's count of times, and a new visitor
  key is stored only while its group is under the same limit, so a /48 cannot create more keys
  than its group limit allows. At most 200,000 visitors and groups are counted at once (past
  that, a new one is told 503 `Busy` for a minute); the request and connection buckets keep only
  those active in the last minute or so. The request log keeps to 600 lines a minute and then
  says how many it left out. Account lookups are kept 5 s (at most 10,000); transaction reads
  keep at most 2,000 transactions and 20,000 effect records, trimmed to the fields the summary
  reads, each cut at 120 characters (about 25 MB at the very most).
- **Request floods.** The relayer runs on one event loop, so every request and connection is
  counted before any work is done for it (the limits above). Node parses every request already
  read on a connection, even after the connection is closed, so when a visitor or /48 is
  blocked, all its open connections are closed before more is read from them, and the listening
  socket's BlockList closes its new ones before any JavaScript runs for them. Measured here with
  16 addresses (16 connections each) and four /48s (32 each, every one from a fresh /64)
  pipelining requests as fast as one machine can send them: about one 64 KB read per blocked key
  was parsed (about 43,000 requests), the longest event-loop stall was about 0.15 s, and an honest
  visitor's landing was answered in tens of milliseconds throughout. With no request limits the
  same flood held the event loop for about 11 s.
- **The relayer accounts stay funded.** Each relayer account's balance is read every minute. On
  testnet, an account under 2,000 XLM is topped up automatically: a fresh Friendbot account is
  merged into it (about 10,000 XLM), at most once in 10 minutes per account, logged without any
  key. Under 200 XLM its instance answers 503 `RelayerLow` before anything is signed; the other
  instance keeps landing. `node scripts/testnet-health.mjs` WARNs under 2,000 XLM and FAILs
  under 200 XLM for each relayer.

- **Restarts let landings already taken in finish, for up to 90 s.** On SIGTERM (or Ctrl-C) the
  relayer stops taking new work: prepares, rehearsal messages, submissions and re-quotes are
  answered 503 `Busy` (`restarting`: nothing was signed or sent), while landings already in
  verification or the send queue go on, for at most 90 s; then it closes its connections and
  exits. A landing still waiting when the 90 s run out (for example behind a long pause Horizon
  asked for), or one in progress when the process is killed or crashes, loses its answer: its
  transaction may or may not have been sent, so look the recipient up on an explorer before
  trying again. `GET /healthz` answers from memory (`{ ok, draining, uptimeSec }`, 503 while
  draining) without asking testnet anything, for a host's readiness check. Asked from the relayer's
  own machine (or, behind a trusted proxy, without `X-Forwarded-For`, as the hosting's own status
  request is), it also carries the rehearsal keeper's status when `KEEPER_IDLE_MIN` is set; a
  visitor's never does.

The landing limits are checked at prepare without taking anything, so the page says a limit is
reached before anything is signed. If one is reached between signing and sending (another of the
visitor's landings went first), the relayer sends nothing and the page says the signed entry was
released but nothing was sent.

Tested in `apps/relayer/test/budget.test.mjs` and `day.test.mjs`, on a fake testnet in virtual
time, against a party with 16 IPv4 addresses, four IPv6 /48s (any number of /64s in them) and 10
real Circle attestations an hour. The cases are session fill, floods of malformed or wrong-signature
submissions, rehearsal floods beside a Circle landing, and limit exhaustion. They also cover armed
landings (prepared and held back, or signed and sent together just before an honest visitor's),
sessions handed to fresh addresses to be submitted, one Circle message prepared from 60 groups,
a landing the network leaves out until its signature expires, an account drain with the top-up,
and a whole simulated day of all of them. `upstream.test.mjs` runs an hour of that party driving
every Horizon and RPC request it can (reads of fresh accounts, prepares for fresh recipients,
every landing) beside 300 honest page landings; `pace.test.mjs` drives it in bursts against a
limiter like public Horizon's. `door.test.mjs` floods the relayer over real
sockets (requests, and bad submissions whose bodies arrive after their headers) while an honest
visitor lands; `npm run test:stress` runs the same floods at full size (1,200 connections at
once; 20 attacking addresses from another process). It is kept out of `npm test` because a busy
machine can fail it. In that day, every
honest visitor lands within 3 minutes of pressing Land, and so does a returning visitor with its
5 landings an hour; each waits at most once, briefly, and is told before signing. (The returning
visitor's first landing of an hour can be told to wait up to about 30 s: its hour counts from
when each of its landings joined the send queue, a little after it pressed Land.) Every honest
Circle landing lands.

In the page: the badge shows that the fresh key's address has no account (Horizon answers 404);
**Send a rehearsal transfer** asks the relayer for a rehearsal message of the amount in the field,
which the page labels "Test token and mock forwarder, not Circle."; the field offers 5 TESTUSD, or
more when testnet costs are up (see "Rehearsal amount" below); **Land it** shows the terms
and every check, signs in the tab, and draws what the single transaction did. The **Circle** panel shows the hook data for a real burn and takes the message
and attestation from Iris to land on the Circle instance.

### Hosting

The hosted setup runs this relayer, page included, in one Cloudflare Container behind a Pages
project and a Worker, deployed from a staged copy (`deploy/cloudflare/stage.mjs`) that holds only
the files the image needs and has the page's publish-time links set (with `--live` alone, its own
address for link previews; with `--repo` too, the repository links). The files, how a visitor's
address reaches the per-visitor limits, and how to check an image on your own machine first are in
[`deploy/cloudflare/README.md`](deploy/cloudflare/README.md).

### Scripts

| Script | What it does |
|---|---|
| `scripts/rehearsal-message.mjs` | a fresh recipient and a rehearsal message for the mock forwarder |
| `scripts/land.mjs` | land one message from the command line (`--simulate-only` sends nothing) |
| `scripts/burn-and-attest.mjs` | burn on Base Sepolia toward a `G...` address (`--fast` for Fast Transfer) and wait for Circle's attestation; needs a Base Sepolia test key with ETH and Circle faucet USDC |
| `scripts/real-run.mjs` | the whole real path: Horizon 404 check, burn, attestation, B0, R1 and the landing |
| `scripts/relayer-land.mjs` | land an attested Circle message exactly as the relayer service prices and submits it |
| `scripts/evidence.mjs` | put the refusal plan on the ledger for one attested message (resumable) |
| `scripts/archive-evidence.mjs` | archive raw transactions before the RPC drops them |
| `scripts/horizon-absent.mjs` | strict check that an address has no account (only HTTP 404 counts) |
| `scripts/testnet-health.mjs` | daily read-only health: rent forecast, landing cost, balances, TTLs |
| `scripts/extend-ttl.mjs` | extend every ledger entry a landing reads (dry run unless `--send`) |
| `scripts/topup.mjs` | testnet only: a fresh Friendbot account merged into the relayer (dry run unless `--send`; no secret is printed or needed) |
| `scripts/pin-deployment.mjs` | write the deployment the page trusts from `deployments/testnet.json` |
| `scripts/probe/mainnet-arrivals.mjs` | the mainnet arrivals study (`--offline` recomputes from the cache) |

Keys live in `.testnet/` (gitignored) and are never printed.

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
| SDK | `packages/sdk/src` | message parser and strkeys, Iris poller, `prepareLanding`/`submitLanding`, fee and network-fee quotes, the wallet's checks, the page's decisions, the tab's own measurement |
| Relayer service | `apps/relayer/server.mjs` | JSON API (config, account, rehearsal message, prepare, submit, transaction effects) and the static page; landing limits per visitor and per instance ([Limits](#limits)) |
| Page | `apps/web` | the DOM around `packages/sdk/src/page.mjs`; the recipient key lives in the tab's `sessionStorage` and never leaves it |
| Fixtures | `fixtures/` | parser fixtures, the 1,984-case differential corpus, the mainnet message corpus |
| Evidence and data | `docs/evidence`, `docs/market` | archived transactions; the mainnet arrivals study |

## Fee policy

The relayer publishes its policy at `GET /api/config`, and the page recomputes every line before
the recipient signs. In USDC, 7 decimals
([`packages/sdk/src/quote.mjs`](packages/sdk/src/quote.mjs), `quoteFee`):

```
fee = ceil(xlmAdvance x price)          what the XLM advance is worth
    + ceil(networkFee x price)          what the network fee is worth
    + max(0.05, floor(2% x arrival))    the relayer's margin
```

- `price` is XLM in USD: the midpoint of the Stellar mainnet order book XLM/USDC (Circle's USDC),
  read-only, cached 5 minutes; `XLM_USD` overrides it; a labelled fallback is used when the book
  cannot be read.
- Costs round up and the margin rounds down. When the fee would exceed the arrival the landing is
  refused (`ArrivalTooSmall`, with the least amount that must arrive), never capped.
- Example, the rehearsal landing
  [`6a836081…7f8c`](https://stellar.expert/explorer/testnet/tx/6a836081cd7206040d6d9ce7007c4d84f096c1b1aac7fe763854ae3379dc7f8c)
  above: arrival 5 TESTUSD, price 0.1202335; advance 1.6 XLM = 0.1923736, network fee as quoted
  (170,640 stroops) = 0.0020517, margin max(0.05, 0.1) = 0.1; fee 0.2944253; the recipient keeps
  4.7055747 TESTUSD and the 1.6 XLM.
- The Circle evidence landings above used earlier policies: a flat 0.05 fee, and for the Fast
  landing a network-fee quote since replaced. Each `evidence.json` records the fee actually used.

How the network fee is settled for each landing:

1. The relayer quotes a network fee for this landing; its parameters are published at
   `GET /api/config`.
2. Before the signed entry leaves the tab, the page builds the same landing transaction and runs
   its own enforcing simulation on the public testnet RPC. The quote is checked against that
   measurement, not against anything the relayer reports.
3. If the quote is above what the measurement accepts, the signature never leaves the tab: the
   relayer re-quotes lower on the tab's measurement (1.25 x the measured resource fee, plus the
   inclusion fee and padding; once per landing), and the page signs the lower terms again on its
   own, with a one-line notice.
4. If the network asks more than the quote when the relayer submits, nothing is sent: the
   relayer re-quotes on what the network asked for this landing (1.25 x that resource fee, plus
   the inclusion fee and padding, capped by the simulation estimate; lowered to the history
   ceiling, what a page checking the relayer's public landings accepts, when that still covers
   the ask; never the recent cost), at the XLM price of the terms already signed. The page
   measures the landing again and asks the recipient to sign the new terms only if they are
   within 1.5 x that fresh measurement. If they are above it, its own node reads the landing
   lower than the relayer's did: unless this landing was already re-quoted lower, the relayer
   re-quotes those terms on the fresh measurement (as in step 3), and the page signs them,
   asking first if they cost more than the terms signed before. Otherwise it refuses without
   asking. If the measurement cannot be repeated (the public RPC unreachable or refusing), the
   cap of the signing measurement stands, and the question says so.
5. A landing usually takes one signature. When network costs move between the quote and the
   submission the page signs again, at most four signatures in all (one lower re-quote and two
   upward ones; a re-quote taken lower on a fresh measurement counts as one of each and needs
   one signature). If the new terms do not pass the checks, nothing is sent.
6. The measurement the tab gives for a lower re-quote is its own word. A client that gives one
   too low only chooses a network fee between what the network asks and the honest quote: the
   relayer still never sends a transaction above its quote, so it stays covered, and the
   landing is re-quoted upward at submit if the network asks more. Nothing a re-quote is priced
   on enters the relayer's cost history; only landed transactions do.

**Rehearsal amount.** The visitor chooses it (0.10 to 1,000 TESTUSD). The amount the field offers
follows current costs, worked out in the tab (`rehearsalDefaultAmount` in
`packages/sdk/src/page.mjs`) from the rehearsal relayer's last 10 landings on the rehearsal
contract, read from public Horizon, and the fee policy and XLM price in the relayer's `/api/config`:

```
networkFee = max(floor, ceil(1.25 x highest max_fee of those landings))   at least the relayer's first quote
need       = the least arrival the formula above accepts, with a 1.6 XLM advance (an address with no account)
default    = ceil(2 x need / 5) x 5 TESTUSD, at least 5, at most the relayer's maximum (1,000)
```

The network fee line is an upper bound, not the relayer's quote itself: the relayer quotes 1.25 x
the upper median of its landings from the last 6 hours (the floor when there are none), never above
its own simulation of the landing. Twice the need, because testnet costs rise by the hour once its
state passes the target and the landings the estimate rests on can be hours old. On 2026-12-21
(03:06 UTC) a landing needed about 0.24 TESTUSD, so the default was 5; at the cost the health check
forecasts for 2026-12-29 (~3.8 needed) it would be 10, and 20 a week later. The tab starts that
Horizon read with the page, beside the config; a first click before it answers waits at most 3 s
(the status says it is checking current costs), then asks for the field's amount. An amount the
visitor typed is never replaced, and the field is not changed while the cursor is in it (the
default goes in when the cursor leaves the untouched field, or with the send). Without those
landings, a price or the config's numbers (Horizon unreachable, a config the page does not trust)
the field keeps 5.

The estimate is only as fresh as the newest of those landings: with no landing for days while
costs rise, the default can fall short. Then the landing is refused before anything is sent
(`ArrivalTooSmall`; usually at the re-quote after the visitor's first signature, which is never
sent), the page says how much must arrive and offers that amount in one click, and that landing
brings the default up to date. `node scripts/testnet-health.mjs` gives the newest landing's age and
WARNs while the default is less than twice what a landing needs now; one rehearsal landed through
the page then refreshes it before it falls short.

On the public demo the relayer does that itself: after 2.5 hours without a landing on the
rehearsal contract it lands one test-token rehearsal of its own (`apps/relayer/keeper.mjs`), so
its rehearsal quotes and the page's suggested amount follow current testnet costs. These landings
use the test token, the mock forwarder and a throwaway recipient key made for each one and never
kept; they go through the relayer's own API as the page sends them, wait while anyone else is
landing, and appear in the rehearsal relayer's history like any other landing. The health check
WARNs when the newest rehearsal landing is older than 4 hours: the keeper is then not running or
not landing (failing, waiting after a failure, or held back; `deploy/cloudflare/check.mjs --ops`
shows which).

The page's own checks, all before the signed entry leaves the tab
([`packages/sdk/src/page.mjs`](packages/sdk/src/page.mjs),
[`packages/sdk/src/wallet.mjs`](packages/sdk/src/wallet.mjs)):

- the relayer's config must match the pinned deployment: relayer, both contracts, tokens,
  forwarders and network (`ConfigMismatch`);
- it parses the message itself; a rehearsal message must be exactly the layout for this address
  and the amount the tab asked for (`NotCanonical`);
- it recomputes the fee from the published formula and refuses a margin above the published one,
  a fee above the arrival, or an XLM advance larger than any account needs (`FeeNotPublished`,
  `PolicyAbovePublished`, `FeeAboveArrival`, `AdvanceTooLarge`);
- it reads the mainnet order book itself and will not sign when the relayer's price is more than
  5% above it (`PriceAboveMarket`); if the book cannot be read it says the price was not checked;
- it runs its own enforcing simulation of the signed landing on the public testnet RPC and does
  not release the signature for a quoted network fee above max(floor, ceil(1.5 x measured
  resource fee) + 100 + 223), or for a landing that would fail (`LandingWouldFail`); only when
  that RPC cannot be reached does it fall back: to the same cap on its own earlier measurement of
  this landing when it has one, otherwise to a cap from the relayer's public landings; it says
  so, also when it asks about a re-quote;
- the signature window must be 6 to 200 ledgers from the latest ledger it reads itself
  (`WindowTooShort`, `ValidTooLong`).

## What is real, stood in, and not built

- **Real:** Circle's testnet CCTP V2 end to end (burns on Base Sepolia, Iris attestations,
  Circle's MessageTransmitter, `CctpForwarder` and USDC on Stellar testnet); the landing
  contract as deployed; the relayer service and the page against testnet; the mainnet arrivals
  study and the XLM price, both read-only from public mainnet sources.
- **Stood in:** the rehearsal instance uses a test token (TESTUSD) and this repository's mock
  forwarder, so the page can be tried without a burn. The page's Circle panel lands real Circle
  messages on the Circle instance.
- **Not built:** a mainnet deployment and mainnet landings; signing through a wallet extension
  (the page makes its own key in the browser); burning from the page (burns are made with
  Circle's tools or `scripts/burn-and-attest.mjs`).

## Known limits

- **Testnet only, not audited.**
- **Mainnet steps are not done.** There is no mainnet instance. The mainnet network-fee floor
  (500,000 stroops) is an estimate, to be calibrated with a simulate-only mainnet landing before
  any mainnet use. No public mainnet RPC is pinned for the page's own measurement, so on mainnet
  the page would use the history cap. The base reserve (0.5 XLM) is a constant to check against
  the network.
- **Circle's mainnet forwarder is a different build.** Circle's mainnet `CctpForwarder` runs a
  different Wasm from the testnet one the evidence used.
- **Testnet rent is rising.** In the week to 2026-12-19 testnet's rent fee per KB went from 2,572
  to 7,077 as its live state grew toward its target size, and it rises steeply past the
  target. The page keeps landing, since it measures each landing and the relayer re-quotes from
  what the landing costs, but a small rehearsal amount stops covering the cost. The page raises
  the rehearsal amount it offers from the relayer's recent landings (see "Rehearsal amount"); if
  costs have outrun those landings, the landing is refused before anything is sent
  (`ArrivalTooSmall`), the page says how much must arrive and offers that amount in one click. A
  real Circle transfer must carry at least that much. `node scripts/testnet-health.mjs` prints the
  current forecast, the default the page would offer and the age of the landings it rests on.
- **Look-alike instances.** Anyone can deploy the same Wasm bound to another token or forwarder.
  A wallet must pin the contract address of the instance, not only the Wasm hash: a look-alike
  could take a signed fee out of a USDC balance the recipient already had. The page pins both
  instances (`apps/web/deployment.mjs`, generated from `deployments/testnet.json`).
- **Direct sends to a landing contract are unrecoverable** (see [Prior art](#prior-art)).
- **The `landed` event** records the landing and `account_created`; whether `trust()` opened a
  new trustline is not in the event, although the event's doc comment suggests it is. Changing
  that would change the Wasm.
- **Rehearsal messages** carry an authentication code made with a key the relayer process draws
  at start, and land for an hour after they are issued; after a restart the page asks for a new
  one.
- **Fast Transfer attestations expire** (about a day on the message used here); Circle
  re-attests on request.
- **Destination caller 0.** A burn with destination caller 0 can be submitted by anyone: a
  direct call to Circle's MessageTransmitter mints to the forwarder and forwards nothing, and
  only Circle can move that USDC on. The page still lands such a message and warns "anyone can
  submit this message; land it now". Set Circle's forwarder as destination caller.
- **A landing that fails when it applies costs the relayer its network fee.** Nothing else
  moves, but a relayer that submits a landing which then fails pays for it. A landing the
  network does not include before the recipient's signature expires is dropped by its ledger
  bounds and costs nothing.
- **Rehearsal landings cost the relayer XLM, and nothing to whoever asks for them.** Each one
  advances 1.6 XLM to a new account and pays the network fee (about 0.014 XLM in December 2026); the
  TESTUSD fee it collects is a test token. A party with 16 IPv4 addresses and four /48s can have
  about 120 landed an hour (about 200 XLM an hour); the instance's 720 an hour is about 1,160 XLM
  an hour. The automatic top-up adds about 10,000 XLM in one go, at most every 10 minutes, so it
  stays ahead as long as Friendbot answers. If Friendbot is down or refuses for long enough, the
  rehearsal instance stops at 200 XLM (503 `RelayerLow`, nothing signed) until a top-up succeeds;
  the Circle-bound instance has its own account. The rehearsal keeper adds at most about 10 landings
  a day, only after 2.5 hours without one, and none while the account is under 2,000 XLM.
- **Limits are per visitor address and per /48.** Beyond 16 IPv4 addresses and four /48s, a party
  can take more of an instance's 720 landings an hour. The queue still takes groups in turn, but
  each waiting group adds about 5 s to a round. With more than about 34 groups waiting, an honest
  landing can take longer than 3 minutes; with about 57, a new group is told to wait, more than
  once if the party keeps them full. A party that holds the Circle instance's places this way
  needs a message for each place, but a message need not land: one burn and attestation can be
  prepared again and again without ever being submitted, so the Circle instance can be held
  with about 57 groups and about 57 attestations, which is beyond this budget. Visitors behind one
  shared address (a carrier NAT, an office) share one visitor's limits, its request and
  connection limits and its 2 landings waiting; a busy one gets them blocked for all. They are
  also one visitor to the relayer's replay of open sessions: one of them preparing the same
  message and attestation as another is given the other's open session back, session id
  included (a session lands only with the recipient's signature, and stays its preparer's).
  Visitors in the same /48 as a busy party share its group limits, its bad-submission budget,
  its turn in the queue and its blocks. A visitor with more than 2 landings at once has its oldest
  unsubmitted one replaced after 30 s. Anyone who needs more can run their own relayer
  (`npm run demo`).
- **Floods the relayer cannot see past.** The limits count what reaches the relayer process.
  A party that opens connections faster than the operating system and Node can accept and close
  them (each costs some microseconds even when refused), fills the network link, or sends from
  more addresses than the budget, needs filtering in front of the relayer: a firewall, or a
  proxy or CDN that caps connections and requests per client (then set `TRUST_PROXY`). Behind
  such a proxy the relayer answers 429 instead of closing connections, and relies on the proxy
  for connection limits.
- **Upstream requests.** Every request the relayer makes is counted over a sliding hour and
  paced over seconds:
  - testnet Horizon (balances, recent landings, top-ups, visitors' reads and lookups): at most
    3,000 an hour, below public Horizon's 3,600 per address, and at most 0.83 a second with
    bursts of 20 and 8 in flight. Public Horizon allows one a second with bursts of 100;
  - the testnet RPC (simulations, sends, polls): at most 7,200 an hour, 4 a second with bursts
    of 20 and 16 in flight;
  - mainnet Horizon (the XLM price only): at most 240 an hour.

  Of the 3,000 and 7,200, 600 and 1,200 are kept for the relayer's own requests. Each group
  (an IPv4 address or an IPv6 /48) may use 1/40 of the rest, so 16 IPv4 addresses and four /48s
  can take at most half. A prepare also counts the 8 RPC requests its landing may make once
  signed: they are kept while its session is open and charged to its group when it is submitted.

  Every request waits for its turn. The relayer's own go first; then landings already signed and
  visitors' requests take turns, each the group that has used the service least (counting what it
  has in flight and waiting) first. A group has at most 2 requests in flight and 4 waiting, and a
  visitor's request waits at most 20 s; past that, prepares and reads answer 503 `Busy` before
  anything is signed or read. A landing already signed is never refused for the budget, but its
  requests wait for their turn like any other.

  When Horizon or the RPC answers 429, the relayer pauses that service until its Retry-After has
  passed, or for 30 s if none is given, and does not retry the request at once. Answers to
  requests sent together make one pause; only a 429 to a request sent after a pause ended,
  within 10 minutes of the last, doubles the next one (at most 10 minutes). During a pause,
  prepares and reads answer 503 `Busy` before anything is signed, the relayer's own requests are
  not made, and a landing already signed waits up to 30 s for each of its requests and is then
  sent anyway.

  With that party using all of its share, about 300 honest page landings an hour still fit (each
  is about 3 Horizon and 10 RPC requests). The test runs 300 alongside the attack: none is told to
  wait, all land within 3 minutes, Horizon peaks at about 2,200 and the RPC at about 4,200. Beyond
  that, visitors are told to try again later. So are visitors in a /48 that has used its share,
  which is about 13 landings an hour. Driven in bursts instead (all 20 of the party's groups
  reading 10 fresh accounts at once, 8 times an hour), the relayer asks testnet Horizon at most
  20 requests in any second and 28 in any 10 s, and is never answered 429 by a limiter like
  public Horizon's. An honest visitor's read is answered within about a second and its landing
  within about 20 s; the party's reads past their turn are told 503 `Busy`. A burst of prepares
  asks the RPC at most 24 requests in any second.

  The RPC's own rate limit is not published. A relayer under steady load should use its own
  providers (`RPC_URL`, `HORIZON_URL`).
- **Testnet congestion.** The relayer offers the minimum inclusion fee (100 stroops). When
  testnet ledgers are full and charge more to get in (surge pricing), a landing can be left out
  until its signature expires. It is then dropped without any fee, and the page says to prepare
  it again.
- **One relayer process.** The limits, sessions and queue are in memory: a restart forgets them
  (and the issued rehearsal messages), and two processes for the same relayer account would
  compete for its sequence numbers.
- **RPC nodes that read far apart.** An upward re-quote is 1.25 x what the relayer's RPC node
  asks for the landing, and the page accepts up to 1.5 x what its own RPC node measures; above
  that it has the terms re-quoted at 1.25 x its own measurement, which covers what the
  relayer's node asks while that reads at most 1.25 x the page's. A landing that needs an
  upward re-quote therefore lands only while the relayer's node reads at most about 1.25 x the
  page's (from 1.2 x, with one more signature and a question); above that the page refuses it
  without sending anything, and the visitor can start again.

## License

MIT ([`LICENSE`](LICENSE)).

AI coding assistance (Claude).
