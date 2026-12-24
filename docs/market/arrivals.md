# CCTP V2 arrivals on Stellar mainnet

When USDC reached Stellar mainnet through Circle's CCTP V2, did the recipient's account and USDC trustline exist
yet? If not, who created them, and how long before the mint?

Every number below comes from `docs/market/arrivals-summary.json`, which `scripts/probe/mainnet-arrivals.mjs`
computes from the cached responses in `docs/market/arrivals-raw.json`. There are two exceptions. Numbers marked
*(spot check)* come from single Horizon requests made on 2026-12-19. Numbers marked *(raw cache)* were added during
an independent check, recomputed directly from `arrivals-raw.json`, and are not fields of the summary file.

All data was collected read-only on 2026-12-19 (UTC), and nothing is extrapolated. When a source covers only part of
the picture, the text says which part. Account addresses are shortened here to their first 8 characters; the full
addresses are in the summary file.

## Contracts (from Circle's documentation)

| Contract | Mainnet id | Source |
|---|---|---|
| CctpForwarder | `CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T` | https://developers.circle.com/cctp/references/stellar-contracts.md ("Mainnet contract addresses") |
| TokenMessengerMinter | `CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL` | same page |
| MessageTransmitter | `CACMENFFJPJMSDAJQLX4R7K3SFZIW2LJSE3R2UMLGSWHFHS353FVXAZV` | same page |
| USDC (classic asset) | `USDC-GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN` | https://developers.circle.com/stablecoins/usdc-contract-addresses.md |
| USDC Stellar Asset Contract | `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75` | derived from the asset above with `Asset.contractId(Networks.PUBLIC)`; Circle's page does not print it. It matches the `token` field of every forwarder event in the window. |
| TokenMessengerV2 on the scanned EVM chains | `0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d` | https://developers.circle.com/cctp/references/contract-addresses.md |

Stellar's CCTP domain is 27. Which source chains support Fast Transfer was taken from
https://developers.circle.com/cctp/concepts/supported-chains-and-domains.md (on 2026-12-19 that URL
redirects to https://developers.circle.com/crosschain-transfers/supported-blockchains.md, same table).

## Sources, windows and coverage

| Source | What was read | Window | Coverage |
|---|---|---|---|
| Stellar RPC `getEvents` (https://mainnet.sorobanrpc.com; rpc.lightsail.network and soroban-rpc.mainnet.stellar.gateway.fm as fallbacks) | forwarder `mint_and_forward`, TokenMessengerMinter `mint_and_withdraw`, MessageTransmitter `message_received` | ledgers 65,959,479 to 66,080,437; events 2026-12-12T15:25:30Z to 2026-12-19T15:15:56Z | Complete for inbound mints inside the window. This is the RPC's whole retention of 120,960 ledgers, about 7 days. |
| Horizon (https://horizon.stellar.org) operations of Circle's fee recipient `GBICEF24…` | every Fast-transfer mint also mints Circle's fee to this account, so its history lists every Fast arrival | 2026-04-27T21:16:44Z (first forwarder mint in the history; the account's own history starts with its creation on 2026-03-31) to 2026-12-19T15:28:41Z | Complete for Fast arrivals that paid a fee. Standard (finalized) transfers pay no fee and are not in this history. In the RPC window the check matches exactly: 3,013 Fast mints via RPC and 3,013 in the fee history, 0 missing, 0 extra. |
| Horizon operation history of each G recipient (ascending, `include_failed=true`) | account creation and funder, USDC trustline, CCTP calls | from account creation to the first CCTP arrival, at most 6 pages of 200 | 12,469 recipients. For 48 of them the 6-page cap was reached before the first arrival. Horizon history started at ledger 59,773,681, closed 2025-11-09, which is before the first CCTP mint seen in this data *(spot check; retention is rolling, so this ledger advances over time)*. |
| Horizon operation history of every submitter that minted for someone else (`include_failed=true`) | all CCTP calls (failed ones too) and the accounts it created | from 2026-04-27T21:16:44Z (the first forwarder mint seen in the data) | 176 submitters and 522,729 operations scanned. Two submitters were capped: `GAFCZUU7…` was scanned up to 2026-07-29T15:02:06Z and `GBCMRI2A…` up to 2026-08-04T11:38:59Z. 4 submitters that minted for others were not scanned. |
| EVM JSON-RPC `eth_getLogs` for `DepositForBurn` with destination domain 27 | Base (base-rpc.publicnode.com), Polygon PoS (polygon-bor-rpc.publicnode.com), Arbitrum (arb1.arbitrum.io/rpc), Avalanche (avalanche-c-chain-rpc.publicnode.com), OP Mainnet (mainnet.optimism.io) | burns 2026-12-12T15:27:45Z to 2026-12-19T09:19:18Z. Burns in the last 6 h of the Stellar window were left out so they had time to settle. | Complete for these 5 chains in this window. Ethereum, Solana, Arc, Monad, Ink and Plume were not scanned. |
| Circle Iris (`https://iris-api.circle.com/v2/messages/{domain}?transactionHash=`) | attestation status of burns that were never minted | as of 2026-12-19 | Only the 3 unmatched burns. |
| `stellar.toml` of each self-declared `home_domain` (SEP-1 `ACCOUNTS`) | whether the domain lists the account | as of 2026-12-19 | 5 domains. |

The stellar.expert mainnet API was not used, because it answers HTTP 402 (x402 payment required).

## Results

### 1. Volume

**7-day RPC window (first to last event: 2026-12-12T15:25:30Z to 2026-12-19T15:15:56Z)**

- There were 4,012 inbound CCTP mints on Stellar mainnet: 4,006 through the CctpForwarder and 6 minted
  directly to one contract (`CDV2Z4NV…`).
- The forwarder delivered 16,497,363.82 USDC: 3,013 Fast and 993 Standard arrivals. The USDC total
  is dominated by one recipient: `GCUWWSND…` received 12,569,889.10 USDC (76.2%) in 3 arrivals, one
  of them a single 10,000,000 USDC Standard arrival (60.6% of the window total) *(raw cache)*.
- By source chain: Base 2,781, Solana 521, Polygon PoS 455, Ethereum 96, Arbitrum 87,
  Avalanche 52, OP Mainnet 8, Arc 3, Monad 1, Ink 1, Plume 1.
- 323 distinct recipients (4,002 arrivals to G addresses, 4 to C addresses); 225 of them received
  exactly one arrival.
- One recipient, `GAMNA2Q6…`, received 3,219 of the 4,006 forwarder arrivals (80.35%) but only
  10.29% of the USDC. It submits its own mints.
- Amount per arrival: p10 10.93, p50 99.71, p90 1,385.24, max 10,000,000 USDC.

**Lifetime Fast arrivals (Circle fee-recipient history; complete for arrivals that paid a fee)**

- 60,261 Fast arrivals through the forwarder from 2026-04-27T21:16:44Z to 2026-12-19T15:28:41Z,
  delivering 41,791,708.96 USDC to 6,712 distinct recipients (6,702 G, 10 C).
- 3,624 of those recipients received exactly one Fast arrival.
- 139 more fee-bearing CCTP mints went to other contracts, not the forwarder
  (`receive_cctp_message`, `call_receive_message`, `mint_and_stake`, `receive_tokens` and others).
- By source chain: Base 54,132, Ethereum 2,514, Solana 2,081, Arbitrum 1,508, OP Mainnet 13, and
  13 across nine other chains (Ink 5; Unichain, Linea, Codex, World Chain, Plume, Starknet, EDGE and
  Morph 1 each). Circle's table lists Fast Transfer as N/A for Polygon PoS and
  Avalanche, so those chains do not appear in this list.
- Concentration: `GAMNA2Q6…` received 45,714 of the 60,261 (75.86%) and 63.22% of the Fast USDC.
  The other recipients account for 14,547 Fast arrivals and 15,370,769.14 USDC.

| Month (UTC) | Fast arrivals | Fast arrivals excluding `GAMNA2Q6…` | All known arrivals (lower bound, see below) | Distinct recipients among all known arrivals |
|---|---:|---:|---:|---:|
| 2026-04 | 1 | 1 | 1 | 1 |
| 2026-05 | 107 | 107 | 270 | 80 |
| 2026-06 | 103 | 103 | 825 | 273 |
| 2026-07 | 6,798 | 6,798 | 7,977 | 4,157 |
| 2026-08 | 8,708 | 4,170 | 18,513 | 6,245 |
| 2026-09 | 11,510 | 846 | 25,148 | 6,584 |
| 2026-10 | 11,020 | 758 | 21,810 | 5,601 |
| 2026-11 | 13,503 | 1,101 | 15,210 | 863 |
| 2026-12 (to the 19th) | 8,511 | 663 | 10,196 | 716 |

"All known arrivals" is the union of the fee history, the RPC window, the recipient histories and
the relayer histories: 99,950 arrivals to 12,481 distinct recipients. Fast arrivals are complete.
Standard arrivals are complete only inside the RPC window and for the scanned relayers, so the
39,688 Standard arrivals counted are a lower bound. The fall in distinct recipients from October
to November matches one relayer, `GB4CMW3I…`, all but stopping. It submitted 12,374 mints in
2026-08, 12,118 in 2026-09, 9,118 in 2026-10, 3 in 2026-11 and 1 in 2026-12 (last on
2026-12-08T20:11:32Z). Its history was scanned completely. The data does not say why it stopped.

### 2. Who submits the mint

- 99,950 arrivals have a known submitter. 50,061 were submitted by the recipient itself, and
  46,114 of those by a single account, `GAMNA2Q6…`.
- 417 distinct submitters, of which 180 minted for someone other than themselves.
- Largest relayers:

| Submitter | Mints | For other recipients | Distinct recipients | Self-declared home_domain |
|---|---:|---:|---:|---|
| `GB4CMW3I…` | 40,184 | 40,174 | 9,455 | lobstr.co (not listed in lobstr.co's stellar.toml `ACCOUNTS`) |
| `GC3XQ7GM…` | 4,420 | 4,420 | 937 | none |
| `GCJ67NUV…` | 1,990 | 1,987 | 1,173 | none |
| `GAYGQAVN…` | 510 | 510 | 5 | none |
| `GCJL4Z7E…` | 496 | 496 | 82 | none |
| `GCGOWY6X…` | 270 | 270 | 100 | none |
| `GAZWI3FY…` | 254 | 254 | 77 | lobstr.co (not listed) |

"Distinct recipients" counts every recipient, including the submitter itself when it minted to
itself: `GB4CMW3I…` minted for 9,454 recipients other than itself, and `GCJ67NUV…` for 1,172
*(raw cache)*.

A `home_domain` is set by the account owner and proves nothing on its own. None of the accounts that
declare lobstr.co appear in that domain's `stellar.toml`, which lists 2 accounts. So the data does
not tie any of them to that service.

### 3. Recipient readiness: did the account exist before the first arrival?

12,469 G recipients with a known arrival were profiled. C addresses are excluded, and M addresses
are folded into their base G. The table counts each recipient once, timed against its first known
CCTP arrival. The population is every G recipient seen in the data. It is complete for recipients of
fee-paying Fast arrivals, but recipients that only received Standard transfers outside the 7-day
window appear only if a scanned relayer or a fetched recipient history shows them.

| Account created … before the first arrival | Recipients | USDC trustline added … before | Recipients |
|---|---:|---|---:|
| ≤ 1 min | 194 | ≤ 1 min | 212 |
| 1 to 10 min | 333 | 1 to 10 min | 341 |
| 10 to 60 min | 969 | 10 to 60 min | 981 |
| 1 to 24 h | 768 | 1 to 24 h | 754 |
| 1 to 7 d | 869 | 1 to 7 d | 866 |
| 7 to 30 d | 1,072 | 7 to 30 d | 1,072 |
| > 30 d | 4,563 | > 30 d | 4,568 |
| before Horizon history (before 2025-11-09) | 3,701 | before Horizon history | 3,672 |
| | | unknown | 3 |

- 2,264 of 12,469 recipients (18.2%) had no account 24 hours before their first CCTP arrival.
  1,496 (12.0%) had none 1 hour before, and 527 had none 10 minutes before.
- No recipient's account was created in the same transaction as its mint. A classic `create_account`
  operation cannot share a transaction with the `InvokeHostFunction` that calls `mint_and_forward`.
  Since CAP-73 a contract can create the account itself, with an XLM asset-contract transfer, and
  open the trustline through the USDC asset contract, all inside one invocation.
  [Grubstake does this on testnet](../how-it-works.md#what-the-transaction-does).
- The account and its USDC trustline were created in the same transaction for 8,311 of the 8,768
  recipients whose creation is in Horizon history. For the 2,264 created within 24 hours, the figure
  is 2,027.
- For the 2,264 created within 24 hours, the time from account creation to first arrival was:
  p10 100 s, p25 650 s, p50 1,600 s, p75 8,536 s, p90 51,315 s. The minimum was 15 s.
- 1,939 of those 2,264 started with less than 1 XLM; the median starting balance was 0.1 XLM. With a
  0.5 XLM base reserve, a new account needs 1 XLM unless another account sponsors its reserves, so
  these accounts were created with sponsored reserves. Across all 8,768 creations in history, 8,285
  started below 1 XLM.
- Who submitted the first mint for the 2,264: the recipient itself in 166 cases, the account that
  created the recipient in 293 cases, and a third account in the remaining 1,805.
- 98 distinct accounts created the 2,264. The largest:

| Funder | Recipients created < 24 h before first arrival | First mint submitted by | Reserve entries it sponsored when read on 2026-12-19 (Horizon `num_sponsoring`) | Self-declared home_domain |
|---|---:|---|---:|---|
| `GAMYNQ6E…` | 1,527 | `GB4CMW3I…` for all 1,527 | 90,062 | none |
| `GC3XQ7GM…` | 137 | itself for all 137 | 163,984 | none |
| `GAKJQCSO…` | 117 | 117 different accounts | 2 | lobstr.co (not listed) |
| `GAZWI3FY…` | 68 | itself for all 68 | 0 | lobstr.co (not listed) |
| `GCMZMAC3…` | 42 | `GCP2VLIU…` 33, `GADYRPQO…` 9 | 9,350 | none |
| `GD6VUV45…` | 42 | `GD5ODVL7…` 29, `GBNBJVV3…` 12, other 1 | 3,114 | none |

Across all 8,768 creations in history, `GAMYNQ6E…` created 4,542, `GDE6DE57…` 1,640 and
`GC3XQ7GM…` 711. For 4,541 of the 4,542 recipients created by `GAMYNQ6E…`, and 1,639 of the 1,640
created by `GDE6DE57…`, the first mint was submitted by `GB4CMW3I…`. One such account,
`GDCT6GI5…`, had these operations in one transaction *(spot check)*:
`begin_sponsoring_future_reserves`, `create_account` with 0.1 XLM, USDC and EURC `change_trust`, a
0.01 USDC `payment` from `GAMYNQ6E…`, and `end_sponsoring_future_reserves`. Its first forwarder mint
followed 6 min 45 s later.

#### First-time recipients by month

Each of the 12,469 is counted once, in the month of its first known arrival *(raw cache)*.

| Month (UTC) | First-time recipients | First arrival submitted by `GB4CMW3I…` | By anyone else | Account less than 24 h old | Of those, not opened by `GAMYNQ6E…` |
|---|---:|---:|---:|---:|---:|
| 2026-04 (from the 27th) | 1 | 0 | 1 | 0 | 0 |
| 2026-05 | 79 | 0 | 79 | 6 | 6 |
| 2026-06 | 226 | 1 | 225 | 22 | 22 |
| 2026-07 | 4,017 | 3,750 | 267 | 319 | 80 |
| 2026-08 | 3,298 | 2,920 | 378 | 471 | 69 |
| 2026-09 | 2,251 | 1,666 | 585 | 637 | 140 |
| 2026-10 | 1,594 | 1,115 | 479 | 528 | 139 |
| 2026-11 | 567 | 0 | 567 | 151 | 151 |
| 2026-12 (to the 19th) | 436 | 1 | 435 | 130 | 130 |

The total fell by 86% from July to November. Nearly all of the rise and the fall is one relayer, `GB4CMW3I…`. The others more than
doubled over the same months, from a small base. Standard arrivals are known only in part before 12 December, so the earlier months are
lower bounds.

#### Where the first deposit came from

The source chain of the first known arrival, for accounts less than 24 hours old at the time *(raw cache)*.

| Source chain | All 2,264 | The 737 not opened by `GAMYNQ6E…` | The 46 of the week to 19 December |
|---|---:|---:|---:|
| Solana | 1,343 | 195 | 16 |
| Base | 804 | 425 | 25 |
| Polygon PoS | 65 | 65 | 4 |
| Ethereum | 25 | 25 | 0 |
| Arbitrum | 19 | 19 | 0 |
| OP Mainnet | 4 | 4 | 0 |
| Avalanche | 3 | 3 | 1 |
| Sonic | 1 | 1 | 0 |

### 4. EVM burn to Stellar mint (5 chains, 2026-12-12T15:27:45Z to 2026-12-19T09:19:18Z)

There were 3,285 `DepositForBurn` events to Stellar: Base 2,694, Polygon PoS 448, Arbitrum 85,
Avalanche 51, OP Mainnet 7. Of these, 3,282 were matched to a Stellar mint.

Burns were matched to mints by this key: source domain, mint recipient, amount, depositor, max fee and
hook data. The mint also had to come no earlier than 5 s before the burn. The CCTP V2 nonce cannot be
used, because Circle assigns it after the burn.

| Source chain | Fast: n, p50, p90, max latency (s) | Standard: n, p50, p90, max latency (s) |
|---|---|---|
| Base | 2,626, 14, 19, 35,982 | 65, 1,093, 1,987, 31,513 |
| Polygon PoS | (Fast not offered) | 448, 19, 25, 12,774 |
| Arbitrum | 76, 14, 18, 617 | 9, 1,031, 1,117, 1,288 |
| Avalanche | (Fast not offered) | 51, 12, 102, 112 |
| OP Mainnet | 0 | 7, 1,210, 1,418, 1,426 |

- Across all 3,282 matched burns, latency was p50 14 s, p90 22 s and p99 1,210 s. By bucket: 3,120
  within 1 min, 26 in 1 to 10 min, 119 in 10 to 60 min, and 17 over 1 h. Of the 17 slow ones, 14 went
  to `GAMNA2Q6…`.
- Readiness at burn time: recipient history was available for 3,275 of the 3,282.
  - 0 recipient accounts were created between the burn and the mint.
  - 1 recipient added its USDC trustline between the burn and the mint. That was `GD56GBFV…`
    (Avalanche, 68.738523 USDC): the trustline was added 7 s after the burn with reserves
    sponsored by `GBCMRI2A…`, and that account submitted the mint 27 s after the burn. The account
    itself had been created by `GBCMRI2A…` 1 h 31 min before the burn *(spot check)*.
  - For 3,091 of the 3,275 burns (2,909 of them to `GAMNA2Q6…`), the recipient's history was not
    read to the end: it stopped around the first arrival or at the page cap. For 3,086 of these the
    first arrival came before the burn, so the result rests on the account and trustline already
    existing at that first arrival. An account merged and re-created
    later, or a trustline removed and re-added later, would not be seen *(raw cache)*.
- 3 burns on Base (59.211357 USDC in total) were not minted as of 2026-12-19T16:27:20Z. Circle Iris
  reports each one `complete` with an attestation and expiration block 0. Their recipients
  (`GCKRNOKS…`, and `GDTGWZNZ…` twice; 2 accounts) have existed with USDC trustlines since August 2026. So
  these are attested transfers with no successful mint on Stellar yet, not accounts that were missing.
  Whether anyone tried to submit them is not visible in this data: a call that fails in simulation
  leaves no record, and failed transactions are found only for scanned submitters.

### 5. Failed CCTP transactions on chain

The search covered 12,469 recipient histories and 176 relayer histories (522,729 operations), all
with failed transactions included. It found 2 failed CCTP calls. Both are `mint_and_forward` on
2026-07-16, and both decode to `tx_failed` / `invoke_host_function: trapped`:

- `be06808e…` submitted by `GBWJHDLD…` for `GDWWVGSX…`: 184.648 USDC from Avalanche.
- `ef4eab2f…` submitted by `GCHCHABG…` for `GDP573YI…`: 6.96 USDC from Base.

Both recipients already existed with a USDC trustline when the calls failed. RPC diagnostics are no
longer retained for July, so the cause is undetermined. No later successful mint of the same nonce
was found in the data. 0 recipients had a failed forwarder call before their first arrival.

This counts the failures I found. It is not a failure rate, because a failed call appears only in its submitter's
history. The relayer scans cover the submitters of about 52,600 of the 99,950 known arrivals. Up to
46,955 more were submitted by recipients whose own history was not read to the end (it stopped
around their first arrival or at the page cap), so their later failed calls are not covered. 46,114 of those were submitted by `GAMNA2Q6…`,
whose history hit the page cap before its first arrival *(raw cache)*.

## What the data does not show

- Transfers that never reached Stellar because the recipient had no account. A Soroban client
  simulates a call before it submits it, and on testnet I saw the forwarder fail when the
  recipient had no account or trustline. A call that fails in simulation is normally never
  submitted, so it leaves no on-chain record, and the count of failed transactions above cannot
  measure this case. I infer that from how Soroban submission works; I did not measure it. The
  burn side catches it only as a burn that was never minted, and only for the 5 chains and 7 days
  scanned. That scan found 3, all to accounts that existed.
- Demand that never turned into a burn, such as users who did not bridge because they had no
  Stellar account. No public data source covers this.
- Recipients who never got a mint. Recipient readiness is profiled only for recipients that eventually received a
  mint. A recipient whose funds were never minted is not in the 12,469.
- Standard arrivals outside the 7-day window are seen only when they appear in a scanned relayer
  history or in the pages of a recipient history that were fetched. The 39,688 Standard arrivals are
  a lower bound, and so are the monthly "all known" figures.
- Failed transactions from unscanned submitters. A failed call carries no balance changes, so
  Horizon lists it only in the submitter's history. Submitters that never minted for someone else
  were scanned only if they were also recipients, and then only up to their first arrival. The 4
  unscanned relayers are not covered. `GAFCZUU7…` is covered only up to 2026-07-29 and `GBCMRI2A…`
  only up to 2026-08-04. Horizon has no endpoint that lists operations by contract, and
  stellar.expert's mainnet API is paywalled.
- Recipient histories are capped at 6 pages, so for 48 recipients the first arrival was not
  reached and earlier failed calls could be missed. Account creation timing comes from the first page
  and is unaffected. Trustline timing is not fully covered: for 36 of the 48, the account predates
  Horizon history and no USDC `change_trust` appeared in the pages read, so the trustline is counted
  as "before Horizon history" *(raw cache)*. That is an assumption. It holds for `GAMNA2Q6…`, which was already
  receiving USDC at the start of Horizon history *(spot check)*, but the other 35 were not checked.
- The EVM scan covers 5 source chains. In the RPC window those chains account for 3,386 of the
  4,012 inbound mints. Ethereum (97 of the window's inbound mints, 96 of them via the forwarder),
  Solana (523; 521 via the forwarder), Arc (3), Monad, Ink and Plume (1 each) were not scanned
  *(raw cache)*. Ethereum was skipped because the free public Ethereum RPCs that were tried either
  limited `eth_getLogs` to very small block ranges or required a key.
- Lifetime Fast completeness relies on Circle minting a fee to `GBICEF24…` on every Fast
  transfer. That is verified exactly only inside the 7-day window.
- Who the accounts belong to. `home_domain` is self-declared, and no declared domain lists these accounts in its
  `stellar.toml`. The data names accounts, not organizations.
- Exact times. Stellar times are ledger close times, to the second, and EVM times are block
  timestamps. Latency therefore includes attestation wait plus relayer submission time.

## Method notes

- CCTP messages are decoded from `mint_and_forward` call parameters (via Horizon) and from
  `message_received` event bodies (via RPC). Full-message offsets: mint recipient at bytes 184 to
  216, amount 216 to 248, message sender 260 to 280, max fee 280 to 312, fee executed 312 to 344.
  The hook (forward recipient strkey) starts at byte 408.
- A Fast arrival is one where Circle's fee was minted (fee executed > 0). In the RPC window this
  matches `finalityThresholdExecuted` = 1000. Over the lifetime fee history it matches for 60,247 of
  the 60,261. The other 14 requested Fast (`minFinalityThreshold` = 1000) and paid a fee, but were
  executed at 2000. They are counted as Fast here *(raw cache)*.
- "Created … before the first arrival" compares the `create_account` operation's `created_at` with
  the first successful forwarder transfer to that address, using Horizon times.
- Horizon's oldest retained ledger on 2026-12-19 was 59,773,681, closed on 2025-11-09
  *(spot check)*. Retention is rolling: the oldest ledger moves forward continuously and was
  59,774,401 about 20 minutes later *(spot check)*. An account is shown as "before Horizon history" when its history
  does not start with its own `create_account`. All such accounts predate the first CCTP mint seen in
  this data (2026-04-27) by more than 5 months.

## Reproduce

After `npm ci`:

```sh
node scripts/probe/mainnet-arrivals.mjs --offline             # recompute arrivals-summary.json from the cache
node scripts/probe/mainnet-arrivals.mjs --offline --profiles  # per-recipient rows as JSON lines
node scripts/probe/mainnet-arrivals.mjs --selftest            # cache round-trip check
node scripts/probe/mainnet-arrivals.mjs                       # fetch missing stages, then analyze
node scripts/probe/mainnet-arrivals.mjs --refresh=rpc,feeops  # refetch chosen stages
```

The cache stores each response cut down to the fields the analysis reads (see `_note` in the file).
An offline run gives the same numbers as the online run that filled the cache; this was checked by
comparing the two summaries.
