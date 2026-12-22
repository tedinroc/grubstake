# Market data

Three read-only studies of public Stellar mainnet data. They look at other teams' transfers. They show how
accounts are set up before a CCTP deposit today. They do not measure demand, failed transfers, or what
anyone would pay for Grubstake.

| Study | Starts from | Main result |
|---|---|---|
| [CCTP arrivals](arrivals.md) | every CCTP mint we could find, 27 Apr to 19 Dec 2026 | 2,264 of 12,469 `G...` addresses (18.2%) had no account 24 hours before their first known arrival |
| [First deposits](first-deposit/README.md) | one complete week of mints, 12 to 19 Dec 2026 | 46 of 139 first-time addresses had an account less than a day old, opened by 22 funding addresses |
| [Sponsored openings](sponsored-openings.md) | accounts opened in advance by two sponsors, 12 to 18 Dec 2026 | 168 of 209 had no further activity in the next 24 hours |

The samples overlap. Do not add their numbers.

**Accounts opened in advance often wait.** Two selected sponsors opened 209 accounts from 12 to 18 December. 168 of them
did nothing more in their first 24 hours. That is not lost money: the 1.5 XLM reserve behind each is refundable, and
seven became active later. One sponsor opened 137 of the 209.

## Where each number comes from

From the arrivals study, computed into [`arrivals-summary.json`](arrivals-summary.json):

| Number | Field |
|---|---|
| 4,012 inbound CCTP mints, 2026-12-12T15:25:30Z to 2026-12-19T15:15:56Z | `rpcWindow.inboundMints` |
| 12,469 `G...` recipients with a known arrival | `recipients.gRecipientsWithKnownArrival` |
| 2,264 (18.2%) with no account 24 h before the first arrival | `recipients.createdWithin24hOfFirstArrival` |
| 2,027 of those 2,264 with account and trustline created together in one classic transaction | `recipients.createAndTrustlineSameTxAmongFresh24h` |
| median 1,600 s (about 27 minutes) from account creation to first arrival, over those 2,264 | `recipients.createDelaySecondsFresh24h.p50` |
| 1,939 of those 2,264 that started below 1 XLM, so another account sponsored their reserves | `recipients.freshStartingBalanceBelow1Xlm` |

One funding address, `GAMYNQ6E…`, opened 1,527 of the 2,264. Without it the count is 737 of 7,927 (9.3%)
and the median gap is 973 seconds (about 16 minutes). [`first-deposit/reproduce.mjs`](first-deposit/reproduce.mjs)
computes both.

The first forwarder mint in the data is from 2026-04-27T21:16:44Z.

## Recompute everything offline

Node 22.12 or later. The first command needs `npm ci`, the other two need no install:

```sh
npm ci
node scripts/probe/mainnet-arrivals.mjs --offline   # rewrites arrivals-summary.json from the cache
node docs/market/first-deposit/reproduce.mjs        # the week, and the figures without the largest funder
npm run study                                       # the sponsored openings
```
