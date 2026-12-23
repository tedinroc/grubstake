# Running the page and the relayer

## On your own machine

```sh
npm ci          # once, after cloning
npm run demo
```

This uses the network and sends Stellar testnet transactions. On a fresh clone it makes one testnet relayer key per
instance locally, has Friendbot fund their accounts, opens the trustlines they need to be paid (TESTUSD for the
rehearsal, Circle's testnet USDC for the Circle instance), starts the relayer on `127.0.0.1:8787` and prints the page
URL. Later runs reuse the same keys. The published pins are not changed: the page says it runs on a local pin.

### What you see

- A badge shows that the fresh key's address has no account (Horizon answers 404).
- **Use my Varial wallet (testnet)** lands at your own wallet's testnet address, with the wallet signing. Otherwise the page
  uses a key it makes in the tab. The wallet option is new and has been tested with a simulated extension only.
- **Send a rehearsal transfer** asks the relayer for a rehearsal message of the amount in the field. The page labels it
  "Test token and mock forwarder, not Circle." The field offers 100 TESTUSD
  ([how that is chosen](fee-policy.md#rehearsal-amount)).
- **Land it** shows the terms and every check, signs in the tab, and draws what the single transaction did.
- The **Circle** panel shows the hook data for a real burn, and takes the message and attestation from Iris to land on
  the Circle instance. With a [practice wallet](#the-practice-wallet) it starts with a button, **Send me 1 real test USDC**, and
  these steps are folded under **Burn it yourself instead**.

The page is in five languages: English, Traditional Chinese, Simplified Chinese, Spanish and Brazilian Portuguese. It
follows the browser, and the menu at the top switches it.

The [hosted demo](https://grubstake-demo.pages.dev) can differ from this checkout.

## The relayer by itself

`npm run demo` sets up and starts the relayer for you. The relayer service on its own (`npm run relayer`) serves the page
and its API on `http://127.0.0.1:8787`.

Each contract instance sends from its own funded testnet relayer account, so rehearsal traffic never queues behind or in
front of a Circle landing. The service starts only with the keys of the relayers named in `deployments/testnet.json`:
`landing.relayer` for the Circle-bound instance, `mock_rehearsal.relayer` for the rehearsal one. The page trusts only the
relayers pinned in `apps/web/deployment.mjs`, which is generated from that file. By hand:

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
| `PRACTICE_EVM_SECRET_FILE`, or `PRACTICE_EVM_SECRET` as a value | unset (off) | the practice wallet's Base Sepolia key ([below](#the-practice-wallet)): read once, the value dropped from `process.env`, never logged or returned; setting both is refused. `npm run demo` takes it too |
| `PRACTICE_EVM_RPC` | three public Base Sepolia nodes | other nodes for the practice wallet, separated by commas |
| `AUTO_TOPUP` | unset (on) | `0` turns off the automatic testnet top-up |
| `PORT`, `HOST` | `8787`, `127.0.0.1` | where to listen |
| `RPC_URL`, `HORIZON_URL` | the public testnet endpoints | other providers |
| `XLM_USD` | unset | fixed XLM price instead of the mainnet order book |
| `TRUST_PROXY` | unset (0) | the number of trusted reverse proxies in front of the relayer (0-5; `1` for one), so the per-visitor limits see client addresses; only safe when clients cannot reach the relayer's port directly |
| `KEEPER_IDLE_MIN` | unset (off) | a positive number of minutes turns on the rehearsal keeper (`apps/relayer/keeper.mjs`): after that long without a landing on the rehearsal contract the relayer lands one test-token rehearsal of its own ([why](fee-policy.md#rehearsal-amount)); the public demo sets 150 |
| `KEEPER_CHECK_MIN` | `10` | minutes between the keeper's looks at the newest landing (each 20% more or less; at least 0.1, at most 1,440) |

The limits it enforces, how it queues landings and what a restart does are in [limits](limits.md).

### The practice wallet

Optional. With a Base Sepolia wallet of its own, the relayer can send a visitor 1 real test USDC through Circle in one click
([what happens](how-it-works.md#a-real-circle-transfer-in-one-click)). You pay for it: 1 test USDC and some test ETH a transfer,
and the network fee of its landing on Stellar. While the wallet can send, the page opens on the Circle tab instead of the rehearsal.

```sh
node scripts/practice-wallet.mjs --new        # makes the key (.testnet/practice-evm.secret, 0600) and prints its address
# send that address Base Sepolia test ETH, and test USDC from Circle's faucet, then
node scripts/practice-wallet.mjs --approve    # one transaction: Circle's TokenMessengerV2 may take its USDC
node scripts/practice-wallet.mjs --status     # what it holds, and how many transfers that is
PRACTICE_EVM_SECRET_FILE=.testnet/practice-evm.secret npm run demo      # or npm run relayer
```

Use a key made for this and nothing else, on testnet only, and give it to one running relayer. When the wallet runs low, the
relayer account that would land the transfer is low on XLM, the limits for the hour or the day are used up, or a burn has not
been mined for over a minute, the button is off and says why.
The relayer needs to reach the Base Sepolia nodes and `iris-api-sandbox.circle.com`. `GET /api/config` shows the state as
`practice` (`null` without a wallet).

## Hosting it

The hosted setup runs this relayer, page included, in one Cloudflare Container behind a Pages project and a Worker. It is
deployed from a staged copy (`deploy/cloudflare/stage.mjs`) that holds only the files the image needs and has the page's
publish-time links set: with `--live` alone, its own address for link previews; with `--repo` too, the repository links.

The files, how a visitor's address reaches the per-visitor limits, and how to check an image on your own machine first are in
[`deploy/cloudflare/README.md`](../deploy/cloudflare/README.md).

The page's own address (`og:url`, `og:image`), its source links and its run block are set only in that deployed copy. Without
`--repo` the page keeps its no-link wording:

```sh
node deploy/cloudflare/stage.mjs --live <demo URL> [--repo <repository URL>]
```

The repository's `apps/web/index.html` keeps its placeholders, and the i18n build refuses a page whose links were set in place.
