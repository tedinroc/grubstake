# Running and hosting

## On your own machine

```sh
npm ci          # once, after cloning
npm run demo
```

This uses the network and sends Stellar testnet transactions. On a fresh clone it makes a testnet relayer key for each of the two
contracts, has Friendbot fund their accounts, opens the trustlines they need to be paid (TESTUSD for the rehearsal, Circle's testnet USDC
for the Circle contract), starts the relayer on `127.0.0.1:8787` and prints the page URL. That first start took 39 seconds when I timed
it. Later runs reuse the same keys and start in a few seconds. `PORT=8900 npm run demo` uses another port, and Ctrl-C stops it. The
published pins are not changed, and a note at the top of the page says it is a local demo, not the published site.

### What you see

The page makes a key in the tab and shows that its address has no account yet (Horizon answers 404). You can use your own Varial
wallet on testnet instead, and then the wallet signs ([how far that has been tested](limits.md#wallets-and-signing)).

Then you choose what to deposit. The rehearsal asks the relayer for a rehearsal message of the amount in the field, and the page
labels it "Test token and mock forwarder, not Circle." The field offers 100 TESTUSD
([how that is chosen](fee-policy.md#rehearsal-amount)). For a Circle deposit the page shows the hook data for a burn of your own,
and takes the message and attestation from Iris. With a [practice wallet](#the-practice-wallet) it starts with a button that sends
you 1 test USDC, and the steps for your own burn are folded away.

With a key made in the tab, you can then [try the deposit the wrong way](how-it-works.md#trying-a-deposit-the-wrong-way). The page asks
testnet to simulate it with Circle's forwarder alone, with another fee or from another relayer, and shows the answer. Last, the page shows
the quote and every check, signs in the tab, and shows what the transaction did.

The page is in English, Traditional Chinese, Simplified Chinese, Spanish and Brazilian Portuguese. It follows the browser, and
the menu at the top switches it.

The [hosted demo](https://grubstake-demo.pages.dev) can differ from this checkout.

## The relayer by itself

`npm run demo` sets up and starts the relayer for you. The relayer service on its own (`npm run relayer`) serves the page
and its API on `http://127.0.0.1:8787`.

Circle deposits and rehearsals each have their own funded testnet relayer account, so rehearsal traffic never queues behind or in front of a Circle
deposit. The service starts only with the keys of the relayers named in `deployments/testnet.json`, which are `landing.relayer`
for the Circle contract and `mock_rehearsal.relayer` for the rehearsal one. The page trusts only the relayers pinned in
`apps/web/deployment.mjs`, which is generated from that file. To set it up by hand:

```sh
mkdir -p .testnet                                          # gitignored; keys are written 0600
node scripts/new-relayer.mjs my-relayer                    # Friendbot account + Circle testnet USDC trustline
node scripts/new-relayer.mjs my-rehearsal TESTUSD:GCRO55IESRJDYHMSJDZIXMWFTGQFZQXFWNC7JZF3ISV73N7I6R5Y5E4Z
# put the addresses from .testnet/my-relayer.address and .testnet/my-rehearsal.address into
# "landing"."relayer" and "mock_rehearsal"."relayer" in deployments/testnet.json, then
node scripts/pin-deployment.mjs                            # writes apps/web/deployment.mjs and the SDK's copy
RELAYER_SECRET_FILE=.testnet/my-relayer.secret REHEARSAL_RELAYER_SECRET_FILE=.testnet/my-rehearsal.secret npm run relayer
```

| Variable | Default | Use |
|---|---|---|
| `RELAYER_SECRET_FILE` | `.testnet/gw-relayer.secret` | the Circle contract's relayer key file; never logged or returned |
| `REHEARSAL_RELAYER_SECRET_FILE` | `.testnet/gw-relayer2.secret` | the rehearsal contract's relayer key file; never logged or returned |
| `RELAYER_SECRET`, `REHEARSAL_RELAYER_SECRET` | unset | the same keys as values (a container's secrets) instead of files: dropped from `process.env` once read and never logged (the process's start environment still holds them, readable only from inside the container); setting both a key and its `*_FILE` is refused; `npm run demo` ignores them (it runs on its own keys) |
| `PRACTICE_EVM_SECRET_FILE`, or `PRACTICE_EVM_SECRET` as a value | unset (off) | the practice wallet's Base Sepolia key ([below](#the-practice-wallet)): read once, the value dropped from `process.env`, never logged or returned; setting both is refused. `npm run demo` takes it too |
| `PRACTICE_EVM_RPC` | three public Base Sepolia nodes | other nodes for the practice wallet, separated by commas |
| `SIGN_FIRST` | unset (on) | `0` turns off [signing first](#signing-first); it also needs its contracts in `deployments/testnet.json` (`sign_first`) |
| `AUTO_TOPUP` | unset (on) | `0` turns off the automatic testnet top-up |
| `PORT`, `HOST` | `8787`, `127.0.0.1` | where to listen |
| `RPC_URL`, `HORIZON_URL` | the public testnet endpoints | other providers |
| `XLM_USD` | unset | fixed XLM price instead of the mainnet order book |
| `TRUST_PROXY` | unset (0) | the number of trusted reverse proxies in front of the relayer (0-5; `1` for one), so the per-visitor limits see client addresses; only safe when clients cannot reach the relayer's port directly |
| `KEEPER_IDLE_MIN` | unset (off) | a positive number of minutes turns on the rehearsal keeper (`apps/relayer/keeper.mjs`): after that long without a deposit on the rehearsal contract the relayer makes one test-token rehearsal of its own ([why](fee-policy.md#rehearsal-amount)); the public demo sets 150 |
| `KEEPER_CHECK_MIN` | `10` | minutes between the keeper's looks at the newest deposit (each 20% more or less; at least 0.1, at most 1,440) |

The limits it enforces, how it queues deposits and what a restart does are in [relayer limits](relayer-limits.md).

### The practice wallet

This is optional. With a Base Sepolia wallet of its own, the relayer can send a visitor 1 test USDC through Circle in one click
([what happens](how-it-works.md#a-real-circle-transfer-in-one-click)). Each transfer costs you 1 test USDC, some test ETH and the
network fee of the deposit on Stellar. While the wallet can send, the page starts with the Circle deposit instead of the rehearsal.

```sh
node scripts/practice-wallet.mjs --new        # makes the key (.testnet/practice-evm.secret, 0600) and prints its address
# send that address Base Sepolia test ETH, and test USDC from Circle's faucet, then
node scripts/practice-wallet.mjs --approve    # one transaction: Circle's TokenMessengerV2 may take its USDC
node scripts/practice-wallet.mjs --status     # what it holds, and how many transfers that is
PRACTICE_EVM_SECRET_FILE=.testnet/practice-evm.secret npm run demo      # or npm run relayer
```

Use a key made for this and nothing else, on testnet only, and give it to one running relayer. When the wallet runs low, the
relayer account that would deliver the transfer is low on XLM, the limits for the hour or the day are used up, or a burn has not
been mined for over a minute, the button is off and says why.
The relayer needs to reach the Base Sepolia nodes and `iris-api-sandbox.circle.com` (the second also without a practice wallet, for
[signing first](#signing-first) with a burn of the visitor's own). `GET /api/config` shows the state as
`practice` (`null` without a wallet).

### Signing first

When `deployments/testnet.json` names the `sign_first` contracts, the page has a third tab, **Sign first**. The recipient signs
before the USDC is sent. The relayer makes the deposit once it has been told of the burn and Circle has attested it, up to 7 days after
the signature. With `SIGN_FIRST=0` the tab is gone and `/api/offer/...` answers 404.

- Deposits that wait are kept in memory only. When the relayer stops, it finishes the one it is sending. The others go on when their
  page asks again with the same signature. The page does that by itself while it is open and waiting, and when it is opened again in the
  same browser. If nobody opens it, the deposit is not made.
- So look before you restart, deploy or turn it off. On the relayer's own machine `curl -s http://127.0.0.1:8787/healthz` shows
  `offers.waiting`. On the hosted demo it is in `GET /__ops/status`, under `health`.
- A signature names the contract and the relayer account. If you replace either, earlier signatures cannot be used and their
  recipients sign again.
- The signed fee stays the same for those 7 days, and the network's costs do not. When the fee no longer covers them, the relayer
  makes no deposit. The recipient signs a new quote, or tries the same signature again when costs have fallen.
  `node scripts/testnet-health.mjs` says when rent is rising that fast.
- It also warns when the Wasm or an instance of these contracts has less than 37 days to live. Each deposit extends what has less
  than 30 days left, and the relayer pays for that. The other 7 days are the life of a signature.
  `node scripts/extend-ttl.mjs` lists what to extend and the cost, and `--send --secret-file <key file>` does it.

## Hosting it

The hosted demo runs this relayer, page included, in one Cloudflare Container behind a Pages project and a Worker.
[`deploy/cloudflare/README.md`](../deploy/cloudflare/README.md) lists the files and says how a visitor's address reaches the
per-visitor limits and how to check an image on your own machine first.

It is deployed from a staged copy that holds only the files the image needs. The page's own address (`og:url`, `og:image`, for link
previews), its source links and its run block are set only in that copy. `--live` sets the address and `--repo` the repository
links. Without `--repo` the page keeps its no-link wording:

```sh
node deploy/cloudflare/stage.mjs --live <demo URL> [--repo <repository URL>]
```

After a deploy, `check.mjs` looks at the site from the outside. It asks for quotes and hands over wrong offers, and sends nothing.
With `--sign-first` it also makes one whole deposit that was signed first, with 1 test USDC from the practice wallet:

```sh
node deploy/cloudflare/check.mjs <demo URL> [--sign-first]
```

The repository's `apps/web/index.html` keeps its placeholders, and the i18n build refuses a page whose links were set in place.
