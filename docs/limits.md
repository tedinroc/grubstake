# Known limits

Grubstake runs on Stellar testnet only and has not been audited. This page lists what it cannot do yet, or cannot do at all. How
many deposits the public demo's relayer accepts, and how it paces them, is in [relayer limits](relayer-limits.md).

## Mainnet

- There is no mainnet contract, and no deposit has been made there. The mainnet network-fee floor (500,000 stroops) is an estimate, to be
  calibrated with a simulate-only mainnet deposit before any mainnet use. The base reserve (0.5 XLM) is a constant to check against the
  network.
- Circle's mainnet `CctpForwarder` runs a different Wasm from the testnet one used for the evidence.
- No public mainnet RPC is pinned for the page's own measurement. On mainnet the page would fall back to the cap it derives from the
  relayer's past deposits.

## Wallets and signing

- Wallet support is not proven. The page can sign with a Varial wallet, and the SDK takes any SEP-43 wallet, but both have been tested
  with simulated signers only. A wallet must be able to sign an authorization entry for an address that has no account yet, and I
  have not confirmed that with any wallet.
- The recipient has to be online once, to sign. In the page's first two tabs and with `receiveWithWallet` that is after Circle has
  attested the burn. With [signing first](#signing-first) it is before the USDC is sent, and they can be offline when it arrives. If
  they need the account before a deposit arrives, open it in advance.
- A wallet must pin the Grubstake contract's address, because the Wasm hash alone proves too little. Anyone can deploy the same Wasm
  bound to another token or forwarder, and such a look-alike could take a signed fee out of a USDC balance the recipient already
  had. The page pins every contract it uses (`apps/web/deployment.mjs`, generated from `deployments/testnet.json`).

## Signing first

These hold for a signature made before the USDC is sent ([how it works](how-it-works.md#signing-first)).

- Only the relayer named in the signature can use it, and nothing obliges that relayer to deliver. If it is not running when the USDC
  is there, nothing is delivered. The burn stands, and the USDC can still be received another way: with a signature for the first
  contract, with a new one for another relayer, or through Circle's forwarder once the address has an account and a trustline.
- The relayer does not watch the chains for deposits. It knows of the one it sends itself, in the demo's one-click deposit. For any
  other, someone who has the signed offer has to hand it over with the burn's transaction hash. The relayer then asks Circle about that
  burn for up to 30 minutes.
- A signature cannot be withdrawn. Signing again does not cancel an earlier one. It ends when it has been used, or after about 7 days.
  While the address has a USDC trustline it cannot be used, but it can be again if the trustline is removed before then.
- A stranger's deposit of at least the minimum can use the signature up. The fee is then paid out of that deposit, and the recipient
  keeps the rest. The deposit they were waiting for can afterwards be delivered through Circle's forwarder, without Grubstake.
- A recipient who removes the trustline after a delivery can be charged again by another signature that is still unused and not expired.
  The page says until when an earlier signature stays good, as long as this browser knows of it.
- The fee and the XLM are fixed when the recipient signs, and the network's costs can rise for days after that. A delivery is sent only
  while the signed fee covers them. Otherwise it ends as `FeeTooLow` and nothing is sent. The recipient can sign a new quote, for
  which they have to be online, or the same signature can be tried again when costs have fallen.
- The relayer keeps signatures in memory. After a restart it goes on only when the page is opened again in the browser that signed. If
  that browser no longer has the key and the signature, the recipient cannot sign again for that address either.
- The key is kept in the browser's `localStorage`, where every script of the page's origin can read it. It is a test key for test money.
  A private window forgets it when it is closed.
- The minimum counts what arrives after Circle's own fee. A burn of exactly the minimum with a Fast Transfer fee is below it and is refused.
- The page's tab signs only with the key it makes. The SDK can also sign an offer with a SEP-43 wallet, tested with a simulated
  wallet only.

## Circle messages

- USDC sent straight to a Grubstake contract's address cannot be recovered ([how it works](how-it-works.md)).
- Only deposits from Base Sepolia have been made. The contract does not look at the source chain, but no other chain has been tried end
  to end.
- Set Circle's forwarder as destination caller. A burn with destination caller 0 can be submitted by anyone. A direct call to Circle's
  MessageTransmitter then mints to the forwarder and forwards nothing, and only Circle can move that USDC on. The page still accepts
  such a message, warns that anyone can submit it, and asks you to finish at once, or as soon as it can go through.
- Fast Transfer attestations expire, after about a day on the message used here. Circle re-attests on request.
- A deposit that fails on the ledger leaves the burn as it was, so the same message can be sent again. The relayer loses the network
  fee and nothing else moves. If the network does not include the transaction before the recipient's signature expires, its ledger
  bounds drop it and it costs nothing.
- The `landed` event records the deposit and `account_created`. It does not say whether `trust()` opened a new trustline, although
  the event's doc comment suggests it does. Correcting that would change the Wasm.

## Testnet

Testnet's storage rent can climb steeply. Stellar charges rent on stored data, and the rate rises with how much data the network holds.

- On 2026-12-24 at 07:04 UTC testnet held 8.01 GB of its 13.0 GB target and charged 1,000 stroops per KB, the minimum. The last
  rehearsal's network fee was 0.0041 XLM. Testnet was growing by about 23 MB an hour. At that pace it passes the target around 2027-01-02,
  and costs would then climb steeply, as they did on 22 December.
- In the week to 2026-12-19 the fee had gone from 2,572 to 7,077 stroops per KB. On 2026-12-22 the data passed the target of that day,
  7.0 GB, and the fee was 142,439 at 10:00 UTC. A rehearsal's network fee went from 0.0151 XLM at 07:55 UTC
  ([`b1785770`](https://stellar.expert/explorer/testnet/tx/b17857702d5445502eecb566622ef37feee46687570318505f0cb9338e2982f9)) to 4.57 XLM
  at 17:09 UTC ([`4590ae3a`](https://stellar.expert/explorer/testnet/tx/4590ae3a0003f0d54cc08146f3d0ccc76dac08a11d32f5ec7e4ed39d1380f942)).
  The target was raised that evening, and at 19:45 UTC a rehearsal cost 0.0088 XLM
  ([`b8b0ca6e`](https://stellar.expert/explorer/testnet/tx/b8b0ca6eb57e697e0336802b5a53c35df2e95407aab9ed51f8a8b97a07654d9f)).
- At 10:00 UTC on 2026-12-22 mainnet held 1.63 GB of its 3.00 GB target and charged the minimum, 1,000 stroops per KB.
  `node scripts/testnet-health.mjs --rpc https://mainnet.sorobanrpc.com` prints that rate in its first lines, and then fails, because
  the contracts are on testnet only. What a deposit would cost on mainnet has not been measured.
- The page measures each deposit and the relayer can quote again. When the amount no longer covers the fee, the deposit is refused
  before anything is sent (`ArrivalTooSmall`), and the page says how much must arrive. A Circle test transfer of a few USDC can end
  that way. The page shows about how much must arrive now, before you burn.
- `node scripts/testnet-health.mjs` prints today's rate, a conditional forecast for the rehearsal, and the default amount the page
  would offer.

When testnet ledgers are full and charge more to get in (surge pricing), a deposit can be left out until its signature expires. The
relayer offers the minimum inclusion fee, 100 stroops. The transaction is then dropped without any fee, and the page says to prepare
it again.

A deposit can also stop when two RPC nodes disagree about its cost. When the network asks more than was quoted, the relayer quotes
1.25 x what its own RPC node asks, and the page accepts up to 1.5 x what the page's node measures. Above that, the page has it quoted
again at 1.25 x its own measurement, which covers what the relayer's node asks while that reads at most 1.25 x the page's. So a
deposit that needs a higher quote goes through only while the relayer's node reads at most about 1.25 x the page's (from 1.2 x, with
one more signature and a question). Beyond that the page refuses it without sending anything, and the visitor can start again.

## The public demo

- A one-click Circle deposit costs the demo 1 test USDC and a little test ETH from its [practice wallet](hosting.md#the-practice-wallet)
  and, once delivered, the network fee. It makes at most 10 an hour and 40 a day, for everyone together. A visitor gets 2 an hour and 4 a
  day, so it takes a party with several addresses to use up the hour or the day for the others. The button is then off and says so, and
  the steps for your own burn still work. No burns are made while the relayer account that would deliver them is low on XLM.
- The one-click transfer is a Fast Transfer. Circle takes its fee from the 1 USDC (0.00013 at the rate read on 22 December 2026; the
  burn allows at most 0.001), and its attestation expires like any other.
- Burns and their counts are kept in memory. After a restart the counts start again. The relayer then finds the burns of the last 15
  minutes on Base Sepolia, but an address that asks again later than that can be sent a second transfer. A burn already made can
  still be followed and delivered, because the page keeps its hash and the relayer finds it at Circle.
- Rehearsal messages carry an authentication code made with a key the relayer process draws at start, and can be used for an hour
  after they are issued. After a restart the page asks for a new one.

## If you run a relayer

- You must hold XLM. The relayer fronts 1.6 XLM per new account and is repaid in USDC, so it has to buy XLM again.
- Give each relayer account to one process. Two processes would compete for its sequence numbers. The limits, sessions and queue are in
  memory, and a restart forgets them along with the issued rehearsal messages and the [offers signed first](hosting.md#signing-first).
- The practice wallet's key also belongs to one relayer process. Two processes, or someone sending from the same account by hand while
  a burn is under way, would compete for its nonces, and one of the two is refused.
- Each rehearsal costs the relayer XLM and costs nothing to whoever asks for it. It sends 1.6 XLM to a new account and pays the network
  fee (about 0.014 XLM on 19 and 20 December 2026), and the TESTUSD fee it collects is a test token. Someone with 16 IPv4 addresses and
  four /48s can have about 120 delivered an hour (about 200 XLM an hour). The rehearsal contract's limit of 720 an hour is about
  1,160 XLM an hour. The automatic top-up adds about 10,000 XLM in one go, at most every 10 minutes, so it stays ahead as long as
  Friendbot answers. If Friendbot is down or refuses for long enough, the rehearsal stops at 200 XLM (503 `RelayerLow`, nothing signed)
  until a top-up succeeds. The Circle contract's relayer has its own account. The rehearsal keeper adds at most about 10 deposits a day,
  only after 2.5 hours without one, and none while the account is under its top-up threshold.
- The per-visitor limits slow one party down. A party with enough addresses can still fill the queue or flood the server
  ([details](relayer-limits.md#what-the-limits-do-not-stop)).
