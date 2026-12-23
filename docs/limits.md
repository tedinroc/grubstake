# Limits

Two parts: [what Grubstake does not do yet, or cannot do](#known-limits), and
[the limits the public demo's relayer enforces](#the-relayers-limits).

## Known limits

- **Testnet only, not audited.**
- **Mainnet steps are not done.** There is no mainnet instance. The mainnet network-fee floor (500,000 stroops) is an
  estimate, to be calibrated with a simulate-only mainnet landing before any mainnet use. No public mainnet RPC is
  pinned for the page's own measurement, so on mainnet the page would use the history cap. The base reserve (0.5 XLM)
  is a constant to check against the network.
- **Circle's mainnet forwarder is a different build.** Circle's mainnet `CctpForwarder` runs a different Wasm from the
  testnet one the evidence used.
- **Wallet support is not proven.** The page can sign with a Varial wallet, and the SDK takes any SEP-43 wallet. Both have
  been tested with simulated signers only. A wallet must be able to sign an authorization entry for an address that has no
  account yet, and we have not checked which ones do.
- **Someone must still hold XLM.** The relayer fronts 1.6 XLM per landing and is repaid in USDC, so it has to buy XLM
  again. A service should not wait for a deposit if its users need the account before one arrives.
- **Testnet rent can climb steeply.** Stellar charges rent on stored data, and the rate rises with how much data the
  network holds. In the week to 2026-12-19 testnet's fee went from 2,572 to 7,077 stroops per KB. On 2026-12-22 its data
  passed the target size of 7.0 GB, and the fee was 142,439 at 10:00 UTC. The network fee of a rehearsal landing went from
  0.0151 XLM at 07:55 UTC to 4.57 XLM at 17:09 UTC. The target was then raised to 11.0 GB: at 19:45 UTC a landing cost
  0.0088 XLM, and at 01:31 UTC the next day the fee was 1,020 stroops per KB. Testnet was still growing by about 21 MB an
  hour. At that pace it reaches the new target around 2026-12-30, and costs would climb again.
  - The page measures each landing and the relayer can re-quote. When the amount no longer covers the fee, the landing is
    refused before anything is sent (`ArrivalTooSmall`), and the page says how much must arrive. A Circle test transfer
    of a few USDC can end that way. The Circle panel shows about how much must arrive now, before you burn.
  - `node scripts/testnet-health.mjs` prints today's rate, a conditional forecast for the rehearsal, and the default
    amount the page would offer.
  - Mainnet is not in this state. At 10:00 UTC on 2026-12-22 it held 1.63 GB of its 3.00 GB target and charged the
    minimum, 1,000 stroops per KB. `node scripts/testnet-health.mjs --rpc https://mainnet.sorobanrpc.com` prints that rate in its first
    lines. The rest of that run fails, because the contracts are on testnet only. A rate is not a landing's cost, which
    has not been measured on mainnet.
- **Look-alike instances.** Anyone can deploy the same Wasm bound to another token or forwarder. A wallet must pin the
  contract address of the instance, not only the Wasm hash: a look-alike could take a signed fee out of a USDC balance
  the recipient already had. The page pins both instances (`apps/web/deployment.mjs`, generated from
  `deployments/testnet.json`).
- **Direct sends to a landing contract are unrecoverable** ([how it works](how-it-works.md)).
- **The `landed` event** records the landing and `account_created`. Whether `trust()` opened a new trustline is not in
  the event, although the event's doc comment suggests it is. Changing that would change the Wasm.
- **Rehearsal messages** carry an authentication code made with a key the relayer process draws at start, and can be
  landed for an hour after they are issued. After a restart the page asks for a new one.
- **Fast Transfer attestations expire** (about a day on the message used here). Circle re-attests on request.
- **Destination caller 0.** A burn with destination caller 0 can be submitted by anyone. A direct call to Circle's
  MessageTransmitter then mints to the forwarder and forwards nothing, and only Circle can move that USDC on. The page
  still lands such a message and warns "anyone can submit this message; land it now". If it cannot land yet, the page says
  to try again as soon as it can. Set Circle's forwarder as destination caller.
- **A landing that fails when it applies costs the relayer its network fee.** Nothing else moves. A landing the network
  does not include before the recipient's signature expires is dropped by its ledger bounds and costs nothing.
- **Rehearsal landings cost the relayer XLM, and nothing to whoever asks for them.** Each one advances 1.6 XLM to a new
  account and pays the network fee (about 0.014 XLM on 19 and 20 December 2026). The TESTUSD fee it collects is a test
  token. A party with 16 IPv4 addresses and four /48s can have about 120 landed an hour (about 200 XLM an hour). The
  instance's 720 an hour is about 1,160 XLM an hour. The automatic top-up adds about 10,000 XLM in one go, at most every
  10 minutes, so it stays ahead as long as Friendbot answers. If Friendbot is down or refuses for long enough, the
  rehearsal instance stops at 200 XLM (503 `RelayerLow`, nothing signed) until a top-up succeeds. The Circle-bound
  instance has its own account. The rehearsal keeper adds at most about 10 landings a day, only after 2.5 hours without
  one, and none while the account is under its top-up threshold.
- **Practice transfers are a gift with a budget.** When the relayer has a
  [practice wallet](hosting.md#the-practice-wallet), each one-click transfer costs it 1 test USDC, a little test ETH and,
  once landed, the network fee of the landing. At most 10 are made an hour and 40 a day, for everyone together. A visitor
  gets 2 an hour and 4 a day, so it takes a party with several addresses to use up the hour or the day for the others: the
  button is then off and says so, and the steps for your own burn still work. While the relayer account that would land them
  is low on XLM, none are made. The burns, and these counts, are kept in memory. After a restart the counts start again. The relayer then
  finds the burns of the last 15 minutes on Base Sepolia, but an address that asks again later than that can be sent a second
  transfer. A burn already made can still be followed and landed: the page keeps its hash, and the relayer finds it at Circle.
- **A practice transfer is a Fast Transfer.** Circle takes its fee from the 1 USDC (0.00013 at the rate read on 22 December
  2026; the burn allows at most 0.001). Its attestation expires like any other.
- **The practice wallet's key belongs to one relayer process.** Two processes, or someone sending from the same
  account by hand while a burn is under way, would compete for its nonces. One of the two is then refused.
- **Limits are per visitor address and per /48.** Beyond 16 IPv4 addresses and four /48s, a party can take more of an
  instance's 720 landings an hour. The queue still takes groups in turn, but each waiting group adds about 5 s to a
  round. With more than about 34 groups waiting, an honest landing can take longer than 3 minutes. With about 57, a new
  group is told to wait, more than once if the party keeps them full.
  - A party that holds the Circle instance's places this way needs a message for each place, but a message need not
    land. One burn and attestation can be prepared again and again without ever being submitted. So the Circle instance
    can be held with about 57 groups and about 57 attestations, which is beyond this budget.
  - Visitors behind one shared address (a carrier NAT, an office) share one visitor's limits, its request and connection
    limits and its 2 landings waiting. A busy one gets them blocked for all. They are also one visitor to the relayer's
    replay of open sessions: one of them preparing the same message and attestation as another is given the other's open
    session back, session id included. A session lands only with the recipient's signature, and stays its preparer's.
  - Visitors in the same /48 as a busy party share its group limits, its bad-submission budget, its turn in the queue
    and its blocks.
  - A visitor with more than 2 landings at once has its oldest unsubmitted one replaced after 30 s.
  - Anyone who needs more can run their own relayer (`npm run demo`).
- **Floods the relayer cannot see past.** The limits count what reaches the relayer process. A party can open
  connections faster than the operating system and Node can accept and close them (each costs some microseconds even when
  refused), fill the network link, or send from more addresses than the budget. That needs filtering in front of the
  relayer: a firewall, or a proxy or CDN that caps connections and requests per client (then set `TRUST_PROXY`). Behind
  such a proxy the relayer answers 429 instead of closing connections, and relies on the proxy for connection limits.
- **Testnet congestion.** The relayer offers the minimum inclusion fee (100 stroops). When testnet ledgers are full and
  charge more to get in (surge pricing), a landing can be left out until its signature expires. It is then dropped
  without any fee, and the page says to prepare it again.
- **One relayer process.** The limits, sessions and queue are in memory. A restart forgets them and the issued rehearsal
  messages. Two processes for the same relayer account would compete for its sequence numbers.
- **RPC nodes that read far apart.** An upward re-quote is 1.25 x what the relayer's RPC node asks for the landing, and
  the page accepts up to 1.5 x what its own RPC node measures. Above that it has the terms re-quoted at 1.25 x its own
  measurement, which covers what the relayer's node asks while that reads at most 1.25 x the page's. So a landing that
  needs an upward re-quote lands only while the relayer's node reads at most about 1.25 x the page's (from 1.2 x, with one
  more signature and a question). Above that the page refuses it without sending anything, and the visitor can start
  again.
- **Requests to Horizon and the RPC** are budgeted: see [upstream requests](#upstream-requests).

## The relayer's limits

The demo is public, so anyone can script against it. A **visitor** is an IPv4 address or an IPv6 /64 (one host commonly
holds a whole /64). Its **group** is its IPv6 /48 (an IPv4 address is its own group). Each instance has its own relayer
account, send queue, session table and limits. Per hour:

| Limit | Default | Counts |
|---|---|---|
| landings | 5 per visitor, 10 per /48, 720 per instance | transactions sent; taken when a landing joins the send queue. The 720 is a safety valve at the queue's own speed (one landing per ledger) |
| refused submissions | 20 per visitor, 40 per /48 | submissions of an open session refused or re-quoted without a transaction (the relayer's own errors and limits do not count); holds back only that visitor or /48 |
| bad submissions | 20 per visitor, 40 per /48 | submissions that name no open session or are malformed (both instances together); past the limit the relayer answers 429 before reading the body. A body that was being read meanwhile is checked again once read, and counted only while its visitor and /48 are under the limit |
| prepares | 30 per visitor, 60 per /48 | landing sessions asked for |
| rehearsal messages | 30 per visitor, 60 per /48 | test messages issued |
| practice transfers (with a practice wallet) | 2 per visitor, 4 per /48, 10 for everyone together; a day: 4, 8 and 40 | burns made. Asking again for an address that has its burn takes none, and neither does a refusal: every refusal means that nothing was burned |
| reads | 60 per visitor, 120 per /48 | account and transaction lookups. The relayer reuses an account it read in the last 5 s, and a transaction Horizon already had, without asking Horizon again. Each page load reads its own account once, so about 60 loads an hour from one address (120 from one /48) use them up; the badge then says when to try again |
| upstream requests | testnet Horizon: 3,000 in all, 2,400 for visitors' work, 60 per group; 0.83 a second with bursts of 20, 8 in flight. Testnet RPC: 7,200 in all, 6,000 for visitors' work, 150 per group; 4 a second with bursts of 20, 16 in flight. A group: 2 in flight, 4 waiting | every request the relayer makes to them, its own included ([below](#upstream-requests)). Past a group's share or the visitors' total, or after 20 s waiting for its turn, prepare and reads answer 503 `Busy` with a wait, before anything is signed or read |
| prepares in progress | 2 per group (both instances together) | prepares and lower re-quotes being worked on; past it, 503 `Busy` |
| landings waiting | 2 messages per group (per instance) | a message prepared and not yet sent (being prepared, an open session, or in verification or the queue) counts once, for its owner: the group that prepared it while nothing of it was waiting. More sessions of the same message, from anyone, add nothing. A visitor's newer prepare replaces its own oldest unsubmitted session once that is 30 s old; otherwise prepare answers 503 `Busy` for that group only |
| open landing sessions | 5 per visitor, 20 per /48, 1,000 per instance | a visitor's sixth replaces its own oldest; when the table is full, a session of the group holding the most goes first |
| requests | API: 120 at once and 2 a second per visitor, 240 and 4 per /48. The page's own files (`GET`/`HEAD` of what the page loads, and `/healthz`): 600 at once and 10 a second per visitor, 1,200 and 20 per /48 | token buckets, the page's files in their own, so reloading the page never uses up the API's. Past either, the visitor (or /48) is blocked for 30 s, doubled for each repeat within 30 minutes up to 15 minutes, for page files and API alike: reached directly, its open connections are closed at once and new ones are closed before anything is read; behind a trusted proxy, it is answered 429. A block is lifted on time even if the visitor never comes back |
| API requests in progress | 8 per visitor, 16 per /48 | reading a body or waiting on the network; past it, 429 at once. `GET /api/config` (from memory) takes none. The same account or transaction read asked again while it is in progress (a reload) joins it: one slot, one read. A read whose visitor has gone gives its slot back at once |
| connections | 16 open per visitor, 32 per /48, 1,024 in all; new ones 16 at once and 1 every 2 s per visitor, 32 and 1 a second per /48 | sockets (without a trusted proxy, which must cap its clients' connections itself). An idle kept-alive connection stays open 15 s, so a reload within that can reuse the browser's connections, and one after it finds the new-connection allowance refilled. A reload while requests are still in flight closes their connections, so about 20 reloads in a few seconds straight to the relayer use up the 16 new connections, and the page's files are refused until the allowance refills (1 every 2 s; a page load opens about 6); behind a proxy this does not apply |

6to4 (`2002::/16`) and Teredo (`2001:0::/32`) addresses count as the IPv4 address they carry, like IPv4-mapped ones.

The landing limits are checked at prepare without taking anything, so the page says a limit is reached before anything is
signed. If one is reached between signing and sending (another of the visitor's landings went first), the relayer sends
nothing, and the page says the signed entry was released but nothing was sent.

## How a submitted landing is sent

- **A landing is its preparer's.** The session id is what lets a landing be submitted, so anyone holding it can submit
  it. But the landing stays the visitor's that prepared it: its landing limits, its slot and its turn in the queue are
  that visitor's and its message owner's, never the submitter's. Handing sessions to other addresses adds nothing to the
  queue.
- **Checked before it waits.** The signed entry's form and the recipient's ed25519 signature are checked locally. Then
  the landing is simulated with the signature enforced. Only then may it join the send queue, and only then are its
  landing limits taken. A wrong signature costs the relayer one local check and is refused (and counted as a refusal)
  without a simulation. Verification runs 6 at a time, groups in turn.
- **One queue per relayer account, groups in turn.** Stellar takes one pending transaction per source account, so each
  instance sends at most one landing per ledger (about 5 s). The queue is round-robin over groups in the order they
  joined: each waiting group sends one landing a round, and a group that joins goes at the end of the round. Nothing is
  remembered between rounds, so a visitor who has landed before waits no longer than a new one. A visitor has at most one
  landing in verification or the queue at once, a /48 two. Sequence numbers are kept locally and read again after a
  `tx_bad_seq`.
- **Told before signing.** The signature on a landing is good for 180 ledgers (about 15 minutes). A group may own at most
  2 waiting messages. A group owning none joins only while fewer groups own one than two rounds of the queue can send
  after 4 minutes to sign and submit, with a minute to spare. That is about 57 groups at 5 s a ledger and 1 s a check. The
  relayer measures its sends and its checks as it goes, and admits fewer groups when they slow down. Otherwise prepare
  answers 503 `Busy` with a wait: nothing is signed and no limit is taken. The page waits once (up to 30 s) and asks
  again. So an admitted landing is sent within its signature's window while the network keeps the pace the relayer
  measured. If it slows down more than that later, a landing still in the queue two ledgers before its signature expires
  is dropped unsent with 503 `ExpiredInQueue`, and its landing limits are given back.
- **Valid only within the signature's window.** Each landing transaction carries ledger bounds that end at the recipient
  signature's expiry. One the network has not included by then is dropped, never applied and never charged. Once the
  network is past that ledger, the relayer answers 503 `NotApplied` (nothing landed, no fee), gives back the landing
  limits, and the visitor can prepare it again.
- **Bounded memory.** Each counter keeps at most its limit's count of times, and a new visitor key is stored only while
  its group is under the same limit, so a /48 cannot create more keys than its group limit allows. At most 200,000
  visitors and groups are counted at once (past that, a new one is told 503 `Busy` for a minute). The request and
  connection buckets keep only those active in the last minute or so. The request log keeps to 600 lines a minute and then
  says how many it left out. Account lookups are kept 5 s (at most 10,000). Transaction reads keep at most 2,000
  transactions and 20,000 effect records, trimmed to the fields the summary reads, each cut at 120 characters (about 25 MB
  at the very most).
- **Request floods.** The relayer runs on one event loop, so every request and connection is counted before any work is
  done for it. Node parses every request already read on a connection, even after the connection is closed. So when a
  visitor or /48 is blocked, all its open connections are closed before more is read from them, and the listening socket's
  BlockList closes its new ones before any JavaScript runs for them. Measured here with 16 addresses (16 connections each)
  and four /48s (32 each, every one from a fresh /64) pipelining requests as fast as one machine can send them: about one
  64 KB read per blocked key was parsed (about 43,000 requests), the longest event-loop stall was about 0.15 s, and an
  honest visitor's landing was answered in tens of milliseconds throughout. With no request limits the same flood held the
  event loop for about 11 s.
- **The relayer accounts stay funded.** Each relayer account's balance is read every minute. On testnet, an account under
  2,000 XLM is topped up automatically: a fresh Friendbot account is merged into it (about 10,000 XLM), at most once in 10
  minutes per account, logged without any key. Under 200 XLM its instance answers 503 `RelayerLow` before anything is
  signed; the other instance keeps landing. When landings are expensive both thresholds rise: to 20 landings and 2 landings
  at their current cost, whichever is more. `node scripts/testnet-health.mjs` warns and fails at the same two thresholds.
- **Restarts let landings already taken in finish, for up to 90 s.** On SIGTERM (or Ctrl-C) the relayer stops taking new
  work. Prepares, rehearsal messages, submissions, re-quotes and practice transfers are answered 503 `Busy` (`restarting`:
  the relayer did not sign or submit a transaction). Landings already in verification or the send queue go on, and so does a
  practice burn already being sent, for at most 90 s. Then it closes
  its connections and exits. A landing still waiting when the 90 s run out (for example behind a long pause Horizon asked
  for), or one in progress when the process is killed or crashes, loses its answer: its transaction may or may not have
  been sent, so look the recipient up on an explorer before trying again.
- **Health.** `GET /healthz` answers from memory (`{ ok, draining, uptimeSec }`, 503 while draining) without asking testnet
  anything, for a host's readiness check. Asked from the relayer's own machine (or, behind a trusted proxy, without
  `X-Forwarded-For`, as the hosting's own status request is), it also carries the rehearsal keeper's status when
  `KEEPER_IDLE_MIN` is set and, with a practice wallet, what that wallet holds, how many burns it made and how long the
  oldest one not mined yet has waited. A visitor's never does.

## Upstream requests

Every request the relayer makes to these services is counted over a sliding hour and paced over seconds:

- testnet Horizon (balances, recent landings, top-ups, visitors' reads and lookups): at most 3,000 an hour, below public
  Horizon's 3,600 per address, and at most 0.83 a second with bursts of 20 and 8 in flight. Public Horizon allows one a
  second with bursts of 100;
- the testnet RPC (simulations, sends, polls): at most 7,200 an hour, 4 a second with bursts of 20 and 16 in flight;
- mainnet Horizon (the XLM price only): at most 240 an hour;
- Circle's sandbox attestation API (only with a practice wallet): at most 3,600 an hour and 4 a second, with bursts of 20 and 8 in
  flight. Circle allows 35 a second. A burn this relayer made is looked up at most every 2 s, however many pages wait for it.

The practice wallet's requests to the Base Sepolia nodes are in none of these budgets. They are few because of what they are for:
burns are prepared one at a time, with at most three waiting. A burn without a receipt is sent again and looked up every 2 s for a
minute, then at most every 2 s while a page follows it and every 10 s while pages read the settings. The balances are read again
around a burn, and otherwise at most once a minute. A node that answers 429 or not at all is asked after the others for 30 s.

Of the 3,000 and 7,200, 600 and 1,200 are kept for the relayer's own requests. Each group (an IPv4 address or an IPv6 /48)
may use 1/40 of the rest, so 16 IPv4 addresses and four /48s can take at most half. A prepare also counts the 8 RPC requests
its landing may make once signed: they are kept while its session is open and charged to its group when it is submitted.

**Turns.** Every request waits for its turn. The relayer's own go first. Then landings already signed and visitors' requests
take turns, each the group that has used the service least first (counting what it has in flight and waiting). A group has at
most 2 requests in flight and 4 waiting, and a visitor's request waits at most 20 s. Past that, prepares and reads answer 503
`Busy` before anything is signed or read. A landing already signed is never refused for the budget, but its requests wait for
their turn like any other.

**When Horizon or the RPC answers 429**, the relayer pauses that service until its Retry-After has passed, or for 30 s if none
is given, and does not retry the request at once. Answers to requests sent together make one pause. Only a 429 to a request
sent after a pause ended, within 10 minutes of the last, doubles the next one (at most 10 minutes). During a pause, prepares
and reads answer 503 `Busy` before anything is signed, the relayer's own requests are not made, and a landing already signed
waits up to 30 s for each of its requests and is then sent anyway.

**What fits.** With that party using all of its share, about 300 honest page landings an hour still fit (each is about 3
Horizon and 10 RPC requests). The test runs 300 alongside the attack: none is told to wait, all land within 3 minutes, Horizon
peaks at about 2,200 and the RPC at about 4,200. Beyond that, visitors are told to try again later. So are visitors in a /48
that has used its share, which is about 13 landings an hour.

Driven in bursts instead (all 20 of the party's groups reading 10 fresh accounts at once, 8 times an hour), the relayer asks
testnet Horizon at most 20 requests in any second and 28 in any 10 s, and is never answered 429 by a limiter like public
Horizon's. An honest visitor's read is answered within about a second and its landing within about 20 s. The party's reads past
their turn are told 503 `Busy`. A burst of prepares asks the RPC at most 24 requests in any second.

The RPC's own rate limit is not published. A relayer under steady load should use its own providers (`RPC_URL`, `HORIZON_URL`).

## How the limits are tested

`apps/relayer/test/budget.test.mjs` and `day.test.mjs` run on a fake testnet in virtual time, against a party with 16 IPv4
addresses, four IPv6 /48s (any number of /64s in them) and 10 real Circle attestations an hour. They cover:

- session fill, floods of malformed or wrong-signature submissions, rehearsal floods beside a Circle landing, and limit
  exhaustion;
- armed landings (prepared and held back, or signed and sent together just before an honest visitor's);
- sessions handed to fresh addresses to be submitted, and one Circle message prepared from 60 groups;
- a landing the network leaves out until its signature expires, and an account drain with the top-up;
- a whole simulated day of all of them.

In that day every honest visitor lands within 3 minutes of pressing Land, and so does a returning visitor with its 5 landings
an hour. Each waits at most once, briefly, and is told before signing. (The returning visitor's first landing of an hour can
be told to wait up to about 30 s: its hour counts from when each of its landings joined the send queue, a little after it
pressed Land.) Every honest Circle landing lands.

`upstream.test.mjs` runs an hour of that party driving every Horizon and RPC request it can (reads of fresh accounts, prepares
for fresh recipients, every landing) beside 300 honest page landings. `pace.test.mjs` drives it in bursts against a limiter like
public Horizon's. `door.test.mjs` floods the relayer over real sockets (requests, and bad submissions whose bodies arrive after
their headers) while an honest visitor lands. `npm run test:stress` runs the same floods at full size (1,200 connections at once;
20 attacking addresses from another process). It is kept out of `npm test` because a busy machine can fail it.
