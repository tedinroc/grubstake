# Relayer limits

The demo is public, so anyone can script against its relayer. This page says what the relayer accepts from one visitor, how it sends
what it accepted, and how it paces its own requests. You need it if you run a relayer.

A visitor is an IPv4 address or an IPv6 /64 (one host commonly holds a whole /64). Its group is its IPv6 /48, and an IPv4 address is
its own group. Circle deposits and the rehearsal each have their own relayer account, send queue, session table and limits. A deposit
[signed first](how-it-works.md#signing-first) goes through a contract of its own, and uses the relayer account, the queue and the limits
of its kind, Circle or rehearsal.

## The limits per hour

| Limit | Default | Counts |
|---|---|---|
| deposits | 5 per visitor, 10 per /48, 720 for Circle deposits and 720 for rehearsals | transactions sent; taken when a deposit joins the send queue. The 720 is a safety valve at the queue's own speed (one deposit per ledger) |
| refused submissions | 20 per visitor, 40 per /48 | submissions of an open session refused or quoted again without a transaction (the relayer's own errors and limits do not count); holds back only that visitor or /48 |
| bad submissions | 20 per visitor, 40 per /48 | submissions that name no open session or are malformed (both contracts together); past the limit the relayer answers 429 before reading the body. A body that was being read meanwhile is checked again once read, and counted only while its visitor and /48 are under the limit |
| prepares | 30 per visitor, 60 per /48 | sessions asked for |
| rehearsal messages | 30 per visitor, 60 per /48 | test messages issued |
| practice transfers (with a practice wallet) | 2 per visitor, 4 per /48, 10 for everyone together; a day: 4, 8 and 40 | burns made. Asking again for an address that has its burn takes none, and neither does a refusal, because every refusal means that nothing was burned |
| sign-first quotes | 30 per visitor, 60 per /48 | quotes asked for |
| offers taken in | 20 per visitor, 40 per /48, 240 for everyone together | signed offers handed to the relayer. A refused one counts for its visitor and /48 only. One that ends with nothing burned or sent gives its place among the 240, and its deposit, back. The exception is an offer whose burn Circle never knew: its visitor's deposit stays counted, so a visitor can end 5 that way in an hour. Correcting the hash while the offer waits takes no further deposit. The delivery also takes one of the deposits above, and the demo's burn one of the practice transfers. Asking again for an offer that is being worked on takes none. An offer told that there is no place for it counts for nobody, unless the relayer had to read Base Sepolia to say so. Past the limit a quote is refused too, so that nobody signs for nothing |
| offers being worked on | 2 per visitor, 4 per /48, 40 for everyone together | offers waiting for a burn, for Circle or for their turn; past it, 503 `Busy`, for a quote as well. Offers with a burn hash that a visitor gave take at most 25 of the 40. While all of those are taken, a new one gets the place of the offer that has waited longest for a hash Circle does not know, if that has had 2 minutes and Circle, asked again, still does not know it. An offer whose burn Circle knows does not give way like that. At most 2 offers wait for the same burn, and a third is answered 503 `Busy` with `limit: 'burn'`. If the burn pays the third one's address and not that of one of the two, that one gives way. For a burn on Base Sepolia, a relayer with a practice wallet reads in the burn's receipt whom it pays. Otherwise the relayer asks Circle, which says it once it has attested the burn. The demo's own burn, named by the page after a restart, is not among the 25, because the relayer finds it on Base Sepolia. One waits up to 30 minutes for Circle, or 10 when Circle knows no transaction with that hash, and can then be handed over again |
| reads | 60 per visitor, 120 per /48 | account and transaction lookups. The relayer reuses an account it read in the last 5 s, and a transaction Horizon already had, without asking Horizon again. Each page load reads its own account once, so about 60 loads an hour from one address (120 from one /48) use them up; the badge then says when to try again |
| upstream requests | testnet Horizon: 3,000 in all, 2,400 for visitors' work, 60 per group; 0.83 a second with bursts of 20, 8 in flight. Testnet RPC: 7,200 in all, 6,000 for visitors' work, 150 per group; 4 a second with bursts of 20, 16 in flight. A group: 2 in flight, 4 waiting | every request the relayer makes to them, its own included ([below](#upstream-requests)). Past a group's share or the visitors' total, or after 20 s waiting for its turn, prepare and reads answer 503 `Busy` with a wait, before anything is signed or read |
| prepares in progress | 2 per group (both contracts together) | prepares and lower quotes being worked on; past it, 503 `Busy` |
| deposits waiting | 2 messages per group (per contract) | a message prepared and not yet sent (being prepared, an open session, or in verification or the queue) counts once, for its owner: the group that prepared it while nothing of it was waiting. More sessions of the same message, from anyone, add nothing. A visitor's newer prepare replaces its own oldest unsubmitted session once that is 30 s old; otherwise prepare answers 503 `Busy` for that group only |
| open sessions | 5 per visitor, 20 per /48, 1,000 per contract | a visitor's sixth replaces its own oldest; when the table is full, a session of the group holding the most goes first |
| requests | API: 120 at once and 2 a second per visitor, 240 and 4 per /48. The page's own files (`GET`/`HEAD` of what the page loads, and `/healthz`): 600 at once and 10 a second per visitor, 1,200 and 20 per /48 | token buckets, the page's files in their own, so reloading the page never uses up the API's. Past either, the visitor (or /48) is blocked for 30 s, doubled for each repeat within 30 minutes up to 15 minutes, for page files and API alike: reached directly, its open connections are closed at once and new ones are closed before anything is read; behind a trusted proxy, it is answered 429. A block is lifted on time even if the visitor never comes back |
| API requests in progress | 8 per visitor, 16 per /48 | reading a body or waiting on the network; past it, 429 at once. `GET /api/config` (from memory) takes none. The same account or transaction read asked again while it is in progress (a reload) joins it: one slot, one read. A read whose visitor has gone gives its slot back at once |
| connections | 16 open per visitor, 32 per /48, 1,024 in all; new ones 16 at once and 1 every 2 s per visitor, 32 and 1 a second per /48 | sockets (without a trusted proxy, which must cap its clients' connections itself). An idle kept-alive connection stays open 15 s, so a reload within that can reuse the browser's connections, and one after it finds the new-connection allowance refilled. A reload while requests are still in flight closes their connections, so about 20 reloads in a few seconds straight to the relayer use up the 16 new connections, and the page's files are refused until the allowance refills (1 every 2 s; a page load opens about 6); behind a proxy this does not apply |

6to4 (`2002::/16`) and Teredo (`2001:0::/32`) addresses count as the IPv4 address they carry, like IPv4-mapped ones.

The deposit limits are checked at prepare without taking anything, so the page says a limit is reached before anything is signed. If
one is reached between signing and sending (another of the visitor's deposits went first), the relayer sends nothing, and the page
says the signature was released but nothing was sent.

## How a submitted deposit is sent

- A deposit belongs to the visitor who prepared it. The session id is what lets it be submitted, so anyone holding the id can submit
  it. But its limits, its slot and its turn in the queue stay with the visitor who prepared it and the message's owner, never the
  submitter. Handing sessions to other addresses adds nothing to the queue.
- It is checked before it waits. The signed entry's form and the recipient's ed25519 signature are checked locally. Then the
  transaction is simulated with the signature enforced. Only then may it join the send queue, and only then are its deposit limits
  taken. A wrong signature costs the relayer one local check and is refused (and counted as a refusal) without a simulation.
  Verification runs 6 at a time, groups in turn.
- Each relayer account has one queue, and groups take turns in it. Stellar takes one pending transaction per source account, so each
  account sends at most one deposit per ledger (about 5 s). The queue is round-robin over groups in the order they joined. Each waiting
  group sends one deposit a round, and a group that joins goes at the end of the round. Nothing is remembered between rounds, so a
  visitor who has been here before waits no longer than a new one. A visitor has at most one deposit in verification or the queue at
  once, a /48 two. Sequence numbers are kept locally and read again after a `tx_bad_seq`.
- A visitor who would wait too long is told before signing. The signature is good for 180 ledgers (about 15 minutes). A group may own
  at most 2 waiting messages. A group owning none joins only while fewer groups own one than two rounds of the queue can send after 4
  minutes to sign and submit, with a minute to spare. That is about 57 groups at 5 s a ledger and 1 s a check. The relayer measures its
  sends and its checks as it goes, and admits fewer groups when they slow down. Otherwise prepare answers 503 `Busy` with a wait, with
  nothing signed and no limit taken. The page waits once (up to 30 s) and asks again. So an admitted deposit is sent within its
  signature's window while the network keeps the pace the relayer measured. If it slows down more than that later, a deposit still in
  the queue two ledgers before its signature expires is dropped unsent with 503 `ExpiredInQueue`, and its limits are given back.
- Deposits signed first share this queue. All of them together count as one group, so they get one turn a round however many wait, and one
  of the 57 places above is theirs. Their signatures last for days, so they can wait longer than the others.
- Each transaction is valid only within the signature's window. Its ledger bounds end when the recipient's signature expires. If the
  network has not included it by then it is dropped, never applied and never charged. Once the network is past that ledger, the relayer
  answers 503 `NotApplied` (nothing delivered, no fee) and gives back the limits, and the visitor can prepare it again.
- Memory is bounded. Each counter keeps at most its limit's count of times, and a new visitor key is stored only while its group is
  under the same limit, so a /48 cannot create more keys than its group limit allows. At most 200,000 visitors and groups are counted at
  once (past that, a new one is told 503 `Busy` for a minute). The request and connection buckets keep only those active in the last
  minute or so. The request log keeps to 600 lines a minute and then says how many it left out. Account lookups are kept 5 s (at most
  10,000). Transaction reads keep at most 2,000 transactions and 20,000 effect records, trimmed to the fields the summary reads, each
  cut at 120 characters (about 25 MB at the very most).
- Floods are cut off early. The relayer runs on one event loop, so every request and connection is counted before any work is done for
  it. Node parses every request already read on a connection, even after the connection is closed. So when a visitor or /48 is blocked,
  all its open connections are closed before more is read from them, and the listening socket's BlockList closes its new ones before any
  JavaScript runs for them. I measured this with 16 addresses (16 connections each) and four /48s (32 each, every one from a fresh /64)
  pipelining requests as fast as one machine can send them. About one 64 KB read per blocked key was parsed (about 43,000 requests), the
  longest event-loop stall was about 0.15 s, and an honest visitor's deposit was answered in tens of milliseconds throughout. With no
  request limits the same flood held the event loop for about 11 s.
- The relayer accounts stay funded. Each one's balance is read every minute. On testnet, an account under 2,000 XLM is topped up
  automatically: a fresh Friendbot account is merged into it (about 10,000 XLM), at most once in 10 minutes per account, logged without
  any key. Under 200 XLM the relayer answers 503 `RelayerLow` for that contract before anything is signed, and the other contract goes
  on. When deposits are expensive both thresholds rise, to 20 deposits and 2 deposits at their current cost, whichever is more.
  `node scripts/testnet-health.mjs` warns and fails at the same two thresholds.
- A deposit signed first is valid on the network for at most 60 ledgers, about 5 minutes. If an attempt does not go through, the relayer
  tries again, up to 8 times. One that failed on the ledger is tried once more, because it cost the network fee.
- A restart lets deposits already taken in finish, for up to 90 s. On SIGTERM (or Ctrl-C) the relayer stops taking new work. Prepares,
  rehearsal messages, submissions, new quotes and practice transfers are answered 503 `Busy` (`restarting`: the relayer did not sign or
  submit a transaction). Deposits already in verification or the send queue go on, and so does a practice burn already being sent, for
  at most 90 s. Then it closes its connections and exits. A deposit still waiting when the 90 s run out (for example behind a long pause
  Horizon asked for), or one in progress when the process is killed or crashes, loses its answer. Its transaction may or may not have
  been sent, so look the recipient up on an explorer before trying again. Of the deposits signed first, the one being sent is finished.
  The ones still waiting are dropped, and go on when their page hands the offer over again ([below](#the-api-for-signing-first)).
- `GET /healthz` answers from memory (`{ ok, draining, uptimeSec }`, 503 while draining) without asking testnet anything, for a host's
  readiness check. Asked from the relayer's own machine (or, behind a trusted proxy, without `X-Forwarded-For`, as the hosting's own
  status request is), it also carries the rehearsal keeper's status when `KEEPER_IDLE_MIN` is set and, with a practice wallet, what that
  wallet holds, how many burns it made and how long the oldest one not mined yet has waited. With the sign-first contracts it carries
  `offers`: how many are waiting, kept, arrived and failed, and the last reason. A visitor's never does.

## The API for signing first

The four requests exist when `deployments/testnet.json` names the `sign_first` contracts and `SIGN_FIRST` is not `0`
([hosting](hosting.md#signing-first)). `GET /api/config` then has a `signFirst` part: for each kind the contract, whether offers are taken
now and whether the demo can send the deposit itself.

| Request | What it does |
|---|---|
| `POST /api/offer/quote` with `instance`, `recipient`, `minArrival7` | the terms to sign, with every line of the fee. Without `minArrival7` it quotes the one-click deposit: 0.999 USDC, with the network fee paid by the demo, or 100 TESTUSD for the rehearsal |
| `POST /api/offer/send` with `instance`, `offer`, `burnTx` | takes a signed offer in, and the demo sends the deposit: one practice transfer, or a rehearsal message. `burnTx` is only for asking again after a restart, and names the burn an earlier answer gave. If Base Sepolia does not show it as the demo's burn for this address, the relayer waits for it as for a burn the visitor made |
| `POST /api/offer/deliver` with `offer`, `sourceDomain`, `txHash` | takes a signed offer in for a burn the visitor made. The relayer looks it up at Circle for up to 30 minutes, and gives up after 10 if Circle does not know the hash, or after 2 when another offer needs the place |
| `GET /api/offer/<id>` | where it is: `sending`, `attesting`, `delivering`, `arrived` with the transaction and the amounts, or `failed` with a `reason` and with `again`, which says whether the same offer can still be delivered |

The id is the SHA-256 of the signed entry. The answers to `send` and `deliver` come at once and have it. The relayer then works alone.
Amounts are strings that count units of 0.0000001, so `250000000` is 25 USDC.

| Code | Meaning |
|---|---|
| 409 `AlreadySetUp` | the address has a USDC trustline. Circle's forwarder can pay it directly |
| 422 `ArrivalTooSmall` | the least that must arrive would not cover the fee |
| 409 `FeeTooLow` | the signed fee no longer covers the XLM and the network fee. Sign a new quote, or send the same offer again when costs have fallen |
| 409 `ArrivalBelowMinimum` | the demo's 1 USDC is less than this offer asks for |
| 409 `AdvanceTooSmall` | the signed XLM no longer opens an account. Nothing was burned or sent. Sign a new quote |
| 409 `OfferBusy` | the offer is already waiting for another transfer: the demo's own, or one Circle knows, when somebody else names a second. The visitor who gave a hash can replace it |
| 409 `SendUnsure` | the relayer cannot tell, after a restart, whether it has burned for this offer. It burns nothing |
| 410 `Expired` | the last ledger of the signature has passed, and the recipient's public transactions have no delivery with it. If they have one, the answer is `arrived` |
| 503 `Busy` with `limit: 'burn'` | two waiting offers name this transfer already, and the relayer does not know yet that it pays another address. Ask again in 3 minutes |
| 503 `Busy` with `limit: 'price'` | no market price of XLM is known, so the relayer cannot tell what the signed fee covers. It burns and sends nothing |
| 404 `UnknownOffer` | the relayer does not have it. It keeps at most 500, for a day, and a restart forgets them. Hand the offer over again |

`FeeTooLow`, `ArrivalBelowMinimum` and `Expired` can also come later, as the `reason` of an offer that failed. So can `NotAttested`
(Circle has not attested the burn within 30 minutes), `BurnUnknown` (Circle knows no transaction with that hash after 10, or after 2 when
another offer needs the place), `BadDomain` (Circle has no chain with that `sourceDomain`), `AnotherTransfer` (the burn does not pay this
address through Circle's forwarder) and `BurnFailed` (the demo's burn did not go through). After any of these eight nothing was delivered
and the signature was not used.

## Upstream requests

Every request the relayer makes to these services is counted over a sliding hour and paced over seconds:

- testnet Horizon (balances, recent deposits, top-ups, visitors' reads and lookups): at most 3,000 an hour, below public Horizon's
  3,600 per address, and at most 0.83 a second with bursts of 20 and 8 in flight. Public Horizon allows one a second with bursts of 100;
- the testnet RPC (simulations, sends, polls): at most 7,200 an hour, 4 a second with bursts of 20 and 16 in flight;
- mainnet Horizon (the XLM price only): at most 240 an hour;
- Circle's sandbox attestation API (for the practice wallet's burns and for deposits signed first): at most 3,600 an hour and 4 a
  second, with bursts of 20 and 8 in flight. Circle allows 35 a second. A burn this relayer made is looked up at most every 2 s, however
  many pages wait for it.

The practice wallet's requests to the Base Sepolia nodes are in none of these budgets, because there are few of them. Burns are
prepared one at a time, with at most three waiting. A burn without a receipt is sent again and looked up every 2 s for a minute, then
at most every 2 s while a page follows it and every 10 s while pages read the settings. The balances are read again around a burn, and
otherwise at most once a minute. A third offer for one burn costs one read of the burn's receipt, and counts as an offer taken in for
whoever sent it. A node that answers 429 or not at all is asked after the others for 30 s.

Of the 3,000 and 7,200, 600 and 1,200 are kept for the relayer's own requests. Each group (an IPv4 address or an IPv6 /48) may use 1/40
of the rest, so 16 IPv4 addresses and four /48s can take at most half. A prepare also counts the 8 RPC requests its deposit may make
once signed. They are kept while its session is open and charged to its group when it is submitted.

Every request waits for its turn. The relayer's own go first. Then deposits already signed and visitors' requests take turns, each time
the group that has used the service least (counting what it has in flight and waiting). A group has at most 2 requests in flight and 4
waiting, and a visitor's request waits at most 20 s. Past that, prepares and reads answer 503 `Busy` before anything is signed or read.
A deposit already signed is never refused for the budget, but its requests wait for their turn like any other.

When Horizon or the RPC answers 429, the relayer pauses that service until its Retry-After has passed, or for 30 s if none is given, and
does not retry the request at once. Answers to requests sent together make one pause. Only a 429 to a request sent after a pause ended,
within 10 minutes of the last, doubles the next one (at most 10 minutes). During a pause, prepares and reads answer 503 `Busy` before
anything is signed, the relayer's own requests are not made, and a deposit already signed waits up to 30 s for each of its requests and is
then sent anyway.

With 16 IPv4 addresses and four /48s using all of their share, about 300 honest page deposits an hour still fit (each is about 3 Horizon
and 10 RPC requests). The test runs 300 alongside the attack. None is told to wait, all are delivered within 3 minutes, Horizon peaks at
about 2,200 and the RPC at about 4,200. Beyond that, visitors are told to try again later. So are visitors in a /48 that has used its
share, which is about 13 deposits an hour.

When the attack comes in bursts instead (all 20 of the party's groups reading 10 fresh accounts at once, 8 times an hour), the relayer
asks testnet Horizon at most 20 requests in any second and 28 in any 10 s, and is never answered 429 by a limiter like public Horizon's.
An honest visitor's read is answered within about a second and its deposit within about 20 s. The party's reads past their turn are told
503 `Busy`. A burst of prepares asks the RPC at most 24 requests in any second.

The RPC's own rate limit is not published. A relayer under steady load should use its own providers (`RPC_URL`, `HORIZON_URL`).

## What the limits do not stop

The limits are sized for one party with 16 IPv4 addresses and four /48s. A bigger one can take more of a contract's 720 deposits an hour.
The queue still takes groups in turn, but each waiting group adds about 5 s to a round. With more than about 34 groups waiting, an honest
deposit can take longer than 3 minutes. With about 57, a new group is told to wait, more than once if the party keeps them full.

- Holding the Circle contract's places this way takes a message for each place, but a message need not be delivered. One burn and
  attestation can be prepared again and again without ever being submitted. So the Circle contract can be held with about 57 groups and
  about 57 attestations, more than [the tests](#how-the-limits-are-tested) assume.
- Invented burn hashes can still fill the 25 places of offers signed first for minutes at a time. In an hour I simulated with a party of
  this size, a visitor asking for a quote for their own transfer was told to wait during about 10 minutes of it.
- An offer whose burn Circle knows keeps its place until Circle has attested the burn. Circle does not say whom a burn pays before
  that. Because at most 2 offers wait for one burn, holding all 25 places takes 13 burns that wait for finality at the same time, and 13
  addresses. The burns can be strangers' or the party's own, and small ones cost it little. It then holds the places for as long as the
  burns take, up to 30 minutes, and can go on with new ones. The demo's own transfers and the rehearsals go on beside them.
- Two strangers can name a visitor's burn before the visitor does. The visitor gets in all the same when the relayer can read the burn's
  receipt, which says whom it pays. That takes a burn on Base Sepolia, a practice wallet and a Base node that answers. Otherwise the
  visitor is told to wait until Circle has attested the burn, about 20 minutes with normal finality, and gets in by asking again after
  that. The burn and the signature stay good meanwhile.
- A transaction can pay more than two addresses. The offers past the first two have to be handed over again once one of those is over.
- Visitors behind one shared address (a carrier NAT, an office) share one visitor's limits, its request and connection limits and its 2
  waiting deposits. A busy one gets them blocked for all. They are also one visitor to the relayer's replay of open sessions. If one of
  them prepares the same message and attestation as another, it is given the other's open session back, session id included. A session is
  delivered only with the recipient's signature, and stays its preparer's.
- Visitors in the same /48 as a busy party share its group limits, its bad-submission budget, its turn in the queue and its blocks.
- A visitor with more than 2 deposits at once has its oldest unsubmitted one replaced after 30 s.
- The limits count only what reaches the relayer process. A party can open connections faster than the operating system and Node can accept
  and close them (each costs some microseconds even when refused), fill the network link, or send from more addresses than the limits are
  sized for. That needs filtering in front of the relayer, with a firewall, or a proxy or CDN that caps connections and requests per client
  (then set `TRUST_PROXY`). Behind such a proxy the relayer answers 429 instead of closing connections, and relies on the proxy for
  connection limits.

Anyone who needs more than the demo allows can run their own relayer (`npm run demo`).

## How the limits are tested

`apps/relayer/test/budget.test.mjs` and `day.test.mjs` run on a fake testnet in virtual time, against a party with 16 IPv4 addresses, four
IPv6 /48s (any number of /64s in them) and 10 real Circle attestations an hour. They cover:

- session fill, floods of malformed or wrong-signature submissions, rehearsal floods beside a Circle deposit, and limit exhaustion;
- deposits prepared and held back, or signed and sent together just before an honest visitor's;
- sessions handed to fresh addresses to be submitted, and one Circle message prepared from 60 groups;
- a deposit the network leaves out until its signature expires, and an account drain with the top-up;
- a whole simulated day of all of them.

In that day every honest visitor's deposit is delivered within 3 minutes of the visitor pressing the button, and so are a returning
visitor's 5 an hour. Each waits at most once, briefly, and is told before signing. (The returning visitor's first deposit of an hour can
be told to wait up to about 30 s, because its hour counts from when each of its deposits joined the send queue, a little after the button
was pressed.) Every honest Circle deposit is delivered.

`upstream.test.mjs` runs an hour of that party driving every Horizon and RPC request it can (reads of fresh accounts, prepares for fresh
recipients, every deposit) beside 300 honest page deposits. `pace.test.mjs` drives it in bursts against a limiter like public Horizon's.
`door.test.mjs` floods the relayer over real sockets (requests, and bad submissions whose bodies arrive after their headers) while an
honest visitor makes a deposit. `npm run test:stress` runs the same floods at full size (1,200 connections at once; 20 attacking addresses
from another process). It is kept out of `npm test` because a busy machine can fail it.
