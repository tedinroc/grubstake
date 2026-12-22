# Are accounts opened in advance used at once?

A wallet can open and sponsor a Stellar account, with its USDC trustline, when it creates the address.
That works, also for a recipient who will be offline. We checked how many such accounts were used on
their first day.

**Two Stellar mainnet sponsors opened 209 accounts between 12 and 18 Dec 2026. 168 of them had no
further successful operation in the next 24 hours.**

These are other teams' accounts. A quiet account can still be a useful one, and at least 7 of the 168 were
used later. Nothing here shows lost money, an abandoned wallet, or demand for Grubstake.

## What we counted

| Sponsor | Opened | CCTP deposit within 24 h | Only other activity within 24 h | Quiet for 24 h | Quiet and still sponsored at the later read | Reserve behind those |
|---|---:|---:|---:|---:|---:|---:|
| [`GC3XQ7GM…`](https://horizon.stellar.org/accounts/GC3XQ7GM6XO36MORCS2SRHHEC2G52FMO4FHPLKUG76EKMTF73ZRH4HWR) | 137 | 10 | 16 | 111 | 111 | 166.5 XLM |
| [`GCMZMAC3…`](https://horizon.stellar.org/accounts/GCMZMAC356JWPEH5QQ7A3RRVZYNHEIYGWN42DSQWGT7FG45WSFD6L2E3) | 72 | 1 | 14 | 57 | 57 | 85.5 XLM |
| **Total** | **209** | **11** | **30** | **168** | **168** | **252 XLM** |

- The openings run from 12 Dec 2026 16:00 to 18 Dec 15:00 UTC, end excluded.
- The later read was on 21 Dec, 18:20:56 to 18:38:26 UTC. All 209 accounts and USDC trustlines still had
  the same sponsor. 161 of the 168 quiet accounts had no operation at all up to that read. The other 7 did.
- **The reserve is refundable.** It is three base reserves of 0.5 XLM per account (two for the account, one
  for the trustline). A sponsor gets it back when the entries are removed or their sponsorship moves
  ([sponsored reserves](https://developers.stellar.org/docs/build/guides/transactions/sponsored-reserves)).
  It is a balance the sponsor cannot use meanwhile, not money spent.
- Of the 30 accounts with only other activity, the first operation was a payment in 29 and a strict-send
  path payment in one.

## What the first use was

| Since opening | No further operation | Active | CCTP deposit first | USDC payment first | XLM payment first |
|---|---:|---:|---:|---:|---:|
| Under 24 hours | 168 | 41 | 11 | 28 | 2 |
| Under 48 hours | 161 | 48 | 13 | 33 | 2 |
| Under 72 hours | 161 | 48 | 13 | 33 | 2 |

Each row covers the same 209 accounts once. For 35 of the 48 accounts active within three days, the first
use was an ordinary payment, not a CCTP deposit. A wallet that opened accounts only on CCTP deposits would
have missed those. For the first sponsor 11 of 30 active accounts started with a CCTP deposit, for the
second 2 of 18.

## What opening them cost in fees

Network fees are small and separate from the reserve. We checked 248 successful transactions against
Horizon on 21 Dec 2026.

| Transactions | Count | Network fees | Paid by |
|---|---:|---:|---|
| The 209 openings | 209 | 0.0583166 XLM | the sponsor, all 209 |
| The openings followed by a CCTP deposit within 24 h | 11 | 0.0004500 XLM | the sponsor, all 11 |
| The first CCTP delivery to those accounts | 11 | 0.2755947 XLM | the sponsor in 10 |
| All first-day CCTP deliveries to those accounts | 14 | 0.3506676 XLM | the sponsor in 12 |
| Openings in the later window (below) | 25 | 0.0011100 XLM | the sponsor, all 25 |

The median opening cost 0.0000400 XLM. So opening accounts early is cheap in fees, and Grubstake does not
claim to save them. What it changes is when the account is opened and who pays for it. Of the 11 accounts
with a CCTP deposit within a day, 3 received a second one and 8 did not. A second deposit to a ready
account should use Circle's forwarder directly.

## The same check a few days later

Same two sponsors, same rule, openings from 19 Dec 16:00 to 20 Dec 16:00 UTC, read on 21 Dec 18:45:57 to
18:48:04 UTC:

| Sponsor | Opened | Active within 24 h | Quiet for 24 h | Quiet and still sponsored |
|---|---:|---:|---:|---:|
| `GC3XQ7GM…` | 14 | 2 | 12 | 12 |
| `GCMZMAC3…` | 11 | 0 | 11 | 11 |
| **Total** | **25** | **2** | **23** | **23** |

The 23 quiet accounts correspond to 34.5 XLM of reserve. We have no complete CCTP event set for this window,
so it has no CCTP count.

## How the sample was chosen, and its limits

1. We started from four funding addresses seen in the [first-deposit study](first-deposit/README.md) and kept
   the two that both funded and sponsored a zero-XLM account with its USDC trustline in one sponsorship
   block. So this is a selected sample. Two addresses need not be two organizations.
2. For each sponsor we read every successful operation in the window. An opening counts only if the
   transaction starts with these four operations in order: begin sponsorship, create the account with
   0 XLM, open the Circle USDC trustline, end sponsorship. The read stops if one differs.
3. For each account we read the first successful operation after the opening. It counts if it came less than
   86,400 seconds later. Off-chain work, failed transactions and operations Horizon does not index to the
   account are not seen.
4. CCTP deposits are matched by address against all 4,006 forwarded mints in the
   [pinned cache](arrivals-raw.json). That window ends sooner than 72 hours after some openings, so the 48 h
   and 72 h rows classify only the first operation.
5. Horizon answers were read over about 18 minutes, not at one ledger. A matching sponsor at the later read
   does not prove it never changed in between.

The base reserve was 5,000,000 stroops both at [the first ledger](https://horizon.stellar.org/ledgers/65959479)
and at [the later checkpoint](https://horizon.stellar.org/ledgers/66117000).

## Recompute it

Node 22.12 or later, no install, no network:

```sh
npm run study                                                  # recompute every table from the pinned files
node scripts/probe/sponsored-openings.mjs --json               # the same, as JSON
node scripts/probe/sponsored-openings.mjs --verify-first       # recheck the 48 first uses against Horizon
node scripts/probe/sponsored-openings.mjs --verify-fees        # recheck the 248 fees and payers against Horizon
node scripts/probe/sponsored-openings.mjs --collect [--later]  # read everything again; prints a new projection
```

The last three send only public GET requests. A provider error is inconclusive. Horizon records can expire.

| File | Holds |
|---|---|
| [`sponsored-openings.json`](sponsored-openings.json) | the 209 openings: IDs, setup hashes, first later operation, sponsorship at the later read |
| [`sponsored-follow-up.json`](sponsored-follow-up.json) | the 25 later openings |
| [`first-use.json`](first-use.json) | the 48 first uses: operation ID, transaction hash, kind |
| [`charged-fees.json`](charged-fees.json) | the 248 transactions: `[hash, fee_charged in stroops, operation_count, fee account is the sponsor, source account is the sponsor]` |

Accounts are stored as SHA-256 digests of their addresses. The operation IDs are public and still identify
them. Three examples to open: [an account with no later operation](https://horizon.stellar.org/operations/283300037164199938),
[a later payment](https://horizon.stellar.org/operations/283317259982737409) and
[a later CCTP deposit](https://horizon.stellar.org/operations/283396317446488065). One full pair:
[the four-operation opening](https://horizon.stellar.org/transactions/5b0b3463d6ad2ead730009edce1831dc5fd2f9828bf87f875dbf27b4ca04ccf7)
and [the deposit that followed](https://horizon.stellar.org/transactions/683f969e8c7fd775362108535d6daed23d1d05516cfe56c027156a4f3a438950).
