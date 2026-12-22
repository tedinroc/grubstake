# Checking the code

The checks on this page need no key and send nothing. Transactions are sent only by `npm run demo`, by a rehearsal sent on
purpose (`UI_LAND=1`) and by the landing, burn and upkeep [scripts](#scripts), all on testnets.

## Without installing anything

Node 22.12 or later:

```sh
npm run wallet               # six recipient states: which need Grubstake, which do not
npm run study                # what two mainnet sponsors funded before a first deposit
```

## After `npm ci`

```sh
npm run wallet:signer        # a SEP-43 wallet reviews and signs a first deposit on a simulated network
npm run study:setup          # sponsor-then-forward against one transaction, replayed from a local ledger archive
npm run proof                # the five Circle receipts and thirteen refusals, offline (-- --live also reads the testnet)
npm test                     # SDK, page logic and its five catalogs, relayer, scripts, hosting files, market data
```

## Everything CI checks

Requirements: Node 22.12 or later, Rust through `rustup` (the toolchain and the `wasm32v1-none` target are pinned in
`rust-toolchain.toml`), stellar-cli exactly 30.1.0, Python 3, bash and perl. Use exactly stellar-cli 30.1.0: the CLI version is
embedded in the Wasm, so another version (30.0.1, for example) builds a different hash and the hash pin fails.

```sh
npm ci
npm run verify              # everything CI checks except the secret scan, including the 26 mutants (a few minutes)
npm run verify -- --quick   # the same without the mutation check
```

[`scripts/verify.sh`](../scripts/verify.sh) runs, with one PASS or FAIL line each: rustfmt, clippy, the Wasm build and its hash
pin, the contract tests natively and against the Wasm, the JavaScript tests, the fixture and differential corpus checks, the
pinned page deployment check, and the mutation check. It needs no keys and sends no transactions. The secret scan (gitleaks) runs
in CI only.

| Variable | Use |
|---|---|
| `STELLAR` | path to stellar-cli 30.1.0 when it is not on `PATH` |
| `CARGO_NET_OFFLINE=true` | build from crates already in `~/.cargo` |

Neither is a secret.

### Single steps

```sh
stellar contract build                       # Wasm into target/wasm32v1-none/release/
cargo test -p gangway                        # 70 contract tests
GANGWAY_TEST_MODE=wasm cargo test -p gangway # the same tests against the built Wasm
npm run test:stress                          # heavy socket floods, run alone (not part of npm test)
python3 -I scripts/mutants.py                # 26 breakages of the contract, each must be caught
node scripts/testnet-health.mjs              # read-only check of everything a testnet landing needs
```

Crate names, file paths and the test switch keep the project's working codename, `gangway` (`contracts/gangway`,
`wasm/gangway.wasm`, `-p gangway`, `GANGWAY_TEST_MODE`), so the deployed Wasm and its pinned hash stay exactly as built.

## What the contract tests cover

- 70 contract tests, run natively and again against the built Wasm. Every landing in them is authorized with real ed25519
  signatures. There is no `mock_all_auths` on any landing under test.
- A 500-case seeded randomized check. Its model predicts every outcome, including the reason for a refusal.
- A 1,984-case differential check of the Rust and JavaScript message parsers.
- Every CCTP message received on Stellar mainnet in the 7-day window of the [arrivals study](market/arrivals.md), run through the
  contract's parser and the built Wasm. Each `G...` message parses to exactly the address Circle's forwarder paid.
- 26 deliberate breakages of the contract (`scripts/mutants.py`), each caught by the tests.

How the relayer's limits are tested is in [limits](limits.md#how-the-limits-are-tested).

## The page in a browser

```sh
npm i --no-save playwright-core     # both tests drive an installed Chrome with it; without it they say so and skip
npm run test:receipt                # isolated browser checks with a simulated ledger and local test keys
npm run test:ui                     # the page in headless Chrome, every language, phone to desktop widths
UI_LAND=1 npm run test:ui           # also lands one rehearsal transfer through the page (testnet)
node scripts/ui/i18n/build.mjs      # after editing apps/web/i18n-*.mjs: rewrites them and index.html
```

`npm run test:receipt` starts its own loopback server on a simulated ledger and intercepts external calls. `npm run test:ui` needs a
running page (`npm run demo` in another terminal, or `UI_URL`). `PLAYWRIGHT_CORE` and `CHROME_PATH` point both
at another copy of `playwright-core` or Chrome.
One `test:ui` run looks up about 17 accounts and the relayer allows 60 lookups an hour per visitor, so run it at most three times an hour
against the same relayer, or restart the relayer.

## Scripts

| Script | What it does |
|---|---|
| `scripts/rehearsal-message.mjs` | a fresh recipient and a rehearsal message for the mock forwarder |
| `scripts/land.mjs` | land one message from the command line (`--simulate-only` sends nothing) |
| `scripts/burn-and-attest.mjs` | burn on Base Sepolia toward a `G...` address (`--fast` for Fast Transfer) and wait for Circle's attestation; needs a Base Sepolia test key with ETH and Circle faucet USDC |
| `scripts/real-run.mjs` | the whole real path: Horizon 404 check, burn, attestation, B0, R1 and the landing |
| `scripts/relayer-land.mjs` | land an attested Circle message exactly as the relayer service prices and submits it |
| `apps/relayer/e2e-circle.mjs` | land an attested Circle message through a running relayer with the page's own flow and the recipient's limits |
| `scripts/evidence.mjs` | put the refusal plan on the ledger for one attested message (resumable) |
| `scripts/archive-evidence.mjs` | archive raw transactions before the RPC drops them |
| `scripts/horizon-absent.mjs` | strict check that an address has no account (only HTTP 404 counts) |
| `scripts/testnet-health.mjs` | daily read-only health: rent forecast, landing cost, balances, TTLs |
| `scripts/extend-ttl.mjs` | extend every ledger entry a landing reads (dry run unless `--send`) |
| `scripts/topup.mjs` | testnet only: a fresh Friendbot account merged into the relayer (dry run unless `--send`; no secret is printed or needed) |
| `scripts/pin-deployment.mjs` | write the deployment the page trusts from `deployments/testnet.json` |
| `scripts/probe/why-failed.mjs` | decode why a testnet transaction failed ([how](evidence/README.md#decode-a-failure-yourself)) |
| `scripts/probe/mainnet-arrivals.mjs` | the [arrivals study](market/arrivals.md) (`--offline` recomputes from the cache) |
| `docs/market/first-deposit/reproduce.mjs` | the [first-deposit study](market/first-deposit/README.md), offline |
| `scripts/probe/sponsored-openings.mjs` | the [sponsored openings study](market/sponsored-openings.md) (`npm run study`) |
| `scripts/probe/receipt-proof.mjs` | the offline check of the Circle evidence (`npm run proof`) |

Keys live in `.testnet/` (gitignored) and are never printed.
