# How new is the account when the first CCTP deposit arrives?

We looked at one complete week of Circle CCTP mints on Stellar mainnet, 12 Dec 2026 15:25:30 to
19 Dec 15:15:56 UTC. In that week 139 `G...` addresses received their first known CCTP deposit.
**46 of 139 had an account less than 24 hours old.** Every one of the 46 was opened in an
earlier, separate transaction. 22 different funding addresses opened them.

These are other teams' completed transfers. They show that account setup comes first today. They do
not measure failed transfers, demand, or what anyone would pay.

## Read it with care

- **Addresses are not people.** One team can control many addresses.
- **Ten of the 46 accounts no longer existed on 22 Dec 2026** (Horizon answered 404). Nine of the
  ten were opened by one funder, `GAKJQCSO…`, which uses short-lived accounts. Without that funder the
  count is 37 of 130 (28.5%).
- **One funder opened 11 of the 46**, `GC3XQ7GM…`. Without it the count is 35 of 116 (30.2%). Without any one
  funder the share is at least 28.5%.
- **"First known" depends on the cache.** Standard transfers outside the week are only partly covered
  ([coverage notes](../arrivals.md#sources-windows-and-coverage)). A missed earlier deposit would mean
  the address was not a first-time recipient, so it could only make the 139 too large.
- The shortest gap between opening and deposit is 15 seconds.

The longer history, 27 Apr to 19 Dec 2026, gives 2,264 of 12,469 addresses (18.2%). One funding address,
`GAMYNQ6E…`, opened 1,527 of those. Without it the share is 737 of 7,927 (9.3%). That address opened
none of the 46 in this week. See [arrivals.md](../arrivals.md).

## A stricter count

How many of the 46 had nothing but a simple setup, and then the deposit? We kept a case only if:

1. its setup transaction holds just `create_account` and a Circle USDC `change_trust`, optionally
   inside one sponsorship block, and
2. no other successful transaction touched the account before the deposit.

**16 of the 46 pass.** The median deposit among them is 14.70 USDC.

- 14 of the 16 were sponsored, and all 14 accounts were still open on 22 Dec 2026.
- The other 2 (cases 28 and 29) were throwaway accounts. They were opened 8 and 10 seconds before the
  burn, and merged back into their funder 90 and 50 seconds after the deposit. An account like that
  should keep its existing route.
- `GC3XQ7GM…` opened 11 of the 16. Without it, 5 cases remain.
- In all 16 the account was set up before the burn on the source chain: 12 burns were on Solana, 2 on
  Base and 2 on Polygon PoS. The median gap from setup to burn is 3,339 seconds, and from burn to
  deposit 22 seconds. Without `GC3XQ7GM…` the medians are 34 and 51 seconds. These are block times on
  separate chains. They are not time saved.
- One more case (37) passes if two sponsorship blocks in one setup transaction are allowed.

Eleven of these 16 are also in the [sponsored openings study](../sponsored-openings.md). The two studies
overlap, so do not add their numbers.

## Other services that need the account first

- [Soroswap's bridge API](https://docs.soroswap.finance/api/bridge-transfer) documents a readiness
  check before it builds a transfer.
- [Xebra's Sui to Stellar route](https://github.com/xebra-org/xebra/blob/1126c71b5d59c322527e79b2d5028ce5eeab2b9a/docs/sui.md#L13-L20)
  refuses a recipient without a USDC trustline.

These are examples of the same rule. No integration or endorsement is implied.

## Recompute it

Node 22.12 or later, no install, no network:

```sh
node docs/market/first-deposit/reproduce.mjs           # the counts above
node docs/market/first-deposit/reproduce.mjs --cases   # one row per account
node docs/market/first-deposit/reproduce.mjs --json    # everything, with full transaction hashes
```

It reads two files and checks their SHA-256 first:

- [`../arrivals-raw.json`](../arrivals-raw.json), the cached mainnet data collected on 19 Dec 2026;
- [`window.json`](window.json), the setup transaction and account history of each of the 46, read from
  Horizon on 21 Dec 2026, and the source burn of each of the 16.

`--live-sources` also rechecks the 16 burns against Circle's Iris API and the public Solana, Base and
Polygon RPCs. It only reads. A provider error is inconclusive. All 16 agreed on 22 Dec 2026.

The account states of 22 Dec (still open, merged, 404) come from single Horizon reads that day and are not
in the pinned files. To check one, take the `mint` hash from `--json` and open the recipient on any
Stellar explorer.
