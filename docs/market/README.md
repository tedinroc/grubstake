# Market data

Three read-only studies of public Stellar mainnet data. They show how other teams' users get an account before a CCTP deposit
today. They do not cover failed transfers or say anything about demand for Grubstake.

## What a new user meets today

MetaMask made Stellar a default network in its mobile app and extension
[on 29 October 2026](https://metamask.com/news/metamask-makes-stellar-a-default-network-bringing-global-payments-into-the-open-money-platform),
and every MetaMask account now includes a Stellar address. [Its help page](https://support.metamask.com/configure/networks/stellar/), read
on 24 December 2026, says that:

- a new address needs at least 1 XLM before anything else can be sent to it;
- each token needs a trustline, which locks another 0.5 XLM;
- a swap from another chain cannot open that trustline, so the user has to do it first, and MetaMask asks for it before the swap.

I have not checked whether MetaMask's own swaps use CCTP.

## What the studies found

| Study | Starts from | Main result |
|---|---|---|
| [First deposits](first-deposit/README.md) | one complete week of mints, 12 to 19 Dec 2026 | 46 of 139 first-time addresses had an account less than a day old, opened by 22 funding addresses |
| [CCTP arrivals](arrivals.md) | every CCTP mint I could find, 27 Apr to 19 Dec 2026 | 2,264 of 12,469 `G...` addresses (18.2%) had no account 24 hours before their first known deposit |
| [Sponsored openings](sponsored-openings.md) | accounts opened in advance by two sponsors, 12 to 18 Dec 2026 | 168 of 209 had no further activity in the next 24 hours |

The samples overlap, so their numbers cannot be added.

How to read them:

- The numbers are small. At Grubstake's fee of 0.05 USDC, 46 deposits a week would bring in 2.30 USDC. Ten of those 46 accounts were gone by
  22 December, nine of them one funder's short-lived accounts.
- First-time addresses fell from 4,017 in July to 567 in November. One relayer, `GB4CMW3I…`, delivered to 3,750 of the July ones and has since
  all but stopped. Without it the count went from 267 to 567 ([by month](arrivals.md#first-time-recipients-by-month)).
- The first deposits came from several chains. Of the 46, 25 came from Base, 16 from Solana, 4 from Polygon and 1 from Avalanche. Of the
  2,264, 59% came from Solana and 36% from Base ([by chain](arrivals.md#where-the-first-deposit-came-from)).
- CCTP on Stellar is concentrated. One address, `GAMNA2Q6…`, received 3,219 of the 4,006 forwarder deliveries in that week and 45,714 of the
  60,261 Fast Transfers since 27 April. All 60,261 together delivered 41.8 million USDC to 6,712 addresses.

Opening accounts for others ties up XLM. On 24 December 2026 at 06:59 UTC,
[Horizon](https://horizon.stellar.org/accounts/GC3XQ7GM6XO36MORCS2SRHHEC2G52FMO4FHPLKUG76EKMTF73ZRH4HWR) showed `num_sponsoring` 164,363
for `GC3XQ7GM…`, an account that opens others' accounts in all three studies. At 0.5 XLM for each, that is about 82,000 XLM. It covers
everything the account sponsors, also for people who never used CCTP, and it comes back when a reserve is released.

I read a [sample of 1,200 of the accounts it sponsors](sponsored-sample.json) the same day. 992 of them (83%) had never been used: they
had sent no transaction, held nothing, and had not changed since the hour they were opened. It depends on the sponsor. Of seven other
large ones I checked in the same way, two were about as high (84% and 93%) and five were between 0% and 9%.

Two selected sponsors opened 209 accounts from 12 to 18 December, in the third study. 168 of them did nothing more in their first
24 hours. The 1.5 XLM reserve behind each is refundable, and seven became active later. One sponsor opened 137 of the 209.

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

One funding address, `GAMYNQ6E…`, opened 1,527 of the 2,264. Leaving out all 4,542 of the 12,469 that it
opened, the count is 737 of 7,927 (9.3%) and the median gap is 973 seconds (about 16 minutes).
[`first-deposit/reproduce.mjs`](first-deposit/reproduce.mjs) computes both.

The first forwarder mint in the data is from 2026-04-27T21:16:44Z.

## Recompute everything offline

Node 22.12 or later. The first command needs `npm ci`, the other two need no install:

```sh
npm ci
node scripts/probe/mainnet-arrivals.mjs --offline   # rewrites arrivals-summary.json from the cache
node docs/market/first-deposit/reproduce.mjs        # the week, and the figures without the largest funder
npm run study                                       # the sponsored openings
```
