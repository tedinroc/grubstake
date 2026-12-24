# Working in this repository

A map of the repository for developers. The [README](README.md) explains what Grubstake is for, and
[how it works](docs/how-it-works.md) explains the design.

Grubstake delivers Circle CCTP USDC to a Stellar `G...` address that has no account yet. One transaction creates the account and its
USDC trustline, calls Circle's forwarder and repays the relayer out of the deposit. It runs on Stellar testnet only.

There are two contracts. With the first the recipient signs after Circle has attested the burn. With the second they
[sign before the USDC is sent](docs/how-it-works.md#signing-first), and the relayer delivers without them.

## Start it

```sh
npm ci              # needs Node 22.12 or later
npm run demo        # the page and a relayer on http://127.0.0.1:8787/ (PORT changes the port)
```

The first start makes two throwaway testnet accounts and takes about 40 seconds. It writes their keys to `.testnet/`, which git ignores.

## Check it

| Command | What it checks | Needs |
|---|---|---|
| `npm test` | the JavaScript, the documents and the archived data | `npm ci` |
| `npm run proof` | the archived Circle transactions, offline | `npm ci` |
| `cargo test` | the two contracts, 70 and 66 tests | Rust through rustup |
| `npm run verify -- --quick` | all of these, clippy, and a fresh Wasm build against the committed files | `npm ci`, Rust, stellar-cli 30.1.0 |
| `npm run verify` | the same, and that the tests catch 26 and 54 broken versions of the two contracts. It takes about 20 to 30 minutes | the same, and Python 3 |

`npm run verify` runs what CI runs, except the secret scan. Without stellar-cli 30.1.0 it skips the Wasm rebuild and says so.
[Checking the code](docs/testing.md) lists the browser tests and the single steps.

## Where things are

| Path | What is there |
|---|---|
| `contracts/gangway` | the first Grubstake contract, in Rust. `gangway` was the working name |
| `contracts/sign-first` | the second one, for a signature made before the burn. It reads messages with `contracts/gangway/src/message.rs` |
| `contracts/mock-forwarder` | a stand-in for Circle's forwarder, for tests and the rehearsal |
| `wasm/` | the committed builds of the three, with their SHA-256 |
| `packages/sdk` | JavaScript modules for wallets and relayers: burn, attestation, quote, checks, signing. `offer.mjs` is for signing first |
| `apps/relayer` | the relayer service. `server.mjs` is its entry point, `settings.mjs` holds its limits and `offers.mjs` delivers what was signed first |
| `apps/web` | the page, plain HTML and JavaScript. `index.html` is generated. `sign-first.mjs` is the tab "Sign first" |
| `examples/` | a wallet's flow on a simulated ledger, and a comparison with sponsored accounts |
| `deployments/testnet.json` | every testnet contract and account id |
| `docs/evidence` | archived testnet transactions |
| `docs/market` | the mainnet studies and their data |
| `deploy/cloudflare` | how the public demo is hosted |

## Testnet contracts

| | Id |
|---|---|
| Grubstake, for Circle's USDC | `CCV64D4IPVNAYZ7OF23P6UAB4OWDQ4OPRRQX327ZT5G4TPELTLY5TKIG` |
| Circle's forwarder | `CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ` |
| Grubstake, for the rehearsal | `CCTUYITZW2RNLMPOLZUFRKH4M4NXLKS6UG7XFQYA27QIBYKZZRYEES62` |
| The rehearsal's mock forwarder | `CB6HFE77QQ36IMNQHW4QVXTX4FPRG3KQJJA7Z32NTRQY5VFAI2SZMYKV` |
| Sign first, for Circle's USDC | `CCKO4J5FW6KVVY7UFOLM4W2FIM3YHBJ3UURJNECTSPEGIUNKSIJ5KXZQ` |
| Sign first, for the rehearsal | `CC27VDXY6QIMBIIRKKTHIEMKAUNJEDYSFTY6OPXD7ASZFOSNTTAJENFX` |

A Circle deposit uses Circle's testnet contracts and test USDC. The rehearsal uses a test token and the mock forwarder. The README has
[the full table](README.md#what-is-real-and-what-is-simulated) of what is real and what is simulated.

## What must not change

- The contract sources and `wasm/*.wasm`. The first two Grubstake contracts on testnet run `wasm/gangway.wasm`, SHA-256
  `1a6f41c743ad256e7332056e47eb78dfd67367abf555ffd31cf02124a0717b33`. The two for signing first run `wasm/sign_first.wasm`, SHA-256
  `25f97547fc774d990a7ff89cf1a5b5534b0d122f28d9cf27929ff1d8cc53ed82`. CI rebuilds both. A changed doc comment is enough to move a hash,
  because the Wasm stores it. `contracts/gangway/src/message.rs` is part of both.
- The order in `land` and `land_presigned`: the XLM transfer comes before the recipient's authorization, because an account that does
  not exist cannot authorize anything.
- The archived files in `docs/evidence/*/` and the pinned data in `docs/market`. Tests compare the documents with them.
- The label "Test token and mock forwarder, not Circle." on everything the rehearsal shows.
- Keys stay in `.testnet/` and are never printed. No command here sends anything on a mainnet.

## What is generated

| File | Edit instead | Then run |
|---|---|---|
| `apps/web/index.html` | `scripts/ui/i18n/page.template.mjs` and `apps/web/i18n-*.mjs`, in all five languages. What is true only with signing first is in `data-sign="on"`, and what replaces it in `data-sign="off"` | `node scripts/ui/i18n/build.mjs` |
| `apps/web/deployment.mjs` | `deployments/testnet.json` | `node scripts/pin-deployment.mjs` |
| `packages/sdk/src/testnet.mjs` | `deployments/testnet.json` | `node scripts/pin-deployment.mjs`, which writes both |
