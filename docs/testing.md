# Checking the code

The checks on this page need no key and send nothing. Transactions are sent only by `npm run demo`, by the page test with
`UI_LAND=1`, and by the deposit, burn and upkeep [scripts](#scripts), all on testnets.

## Without installing anything

Node 22.12 or later:

```sh
npm run wallet               # six kinds of recipient, and which of them need Grubstake
npm run study                # what two mainnet sponsors funded before a first deposit
```

## After `npm ci`

```sh
npm run wallet:signer        # a SEP-43 wallet reviews and signs a first deposit on a simulated network
npm run study:setup          # sponsor-then-forward against one transaction, replayed from a local ledger archive
npm run proof                # the five Circle deposits, the thirteen refusals and the deposit signed first, offline (-- --live also reads testnet)
npm test                     # SDK, page logic and its five catalogs, relayer, scripts, hosting files, market data
```

One test in `npm test` type-checks the SDK's example. It needs a copy of TypeScript, named with `TYPESCRIPT_DIR`, and is skipped without
one.

If your Node is set to use a proxy (`NODE_USE_ENV_PROXY=1`), also set `NO_PROXY=127.0.0.1,localhost`: the tests talk to servers on your own
machine.

## The contract tests, with Rust alone

```sh
cargo test                   # the tests of the two contracts, 70 and 66, on a fresh clone too
```

This needs Rust through [`rustup`](https://rustup.rs), which installs the toolchain pinned in `rust-toolchain.toml`. You don't need
stellar-cli or a build first. Some tests load the contracts as Wasm. They use your own build in `target/` if there is one, and otherwise
the files committed in [`wasm/`](../wasm), after checking them against the hashes next to them. With the crates already downloaded, the
first run took 46 seconds when I timed it.

## Everything CI checks

This needs Node 22.12 or later, Rust, stellar-cli 30.1.0, Python 3, bash and perl. Install the CLI with:

```sh
cargo install --locked stellar-cli@30.1.0
```

It has to be exactly 30.1.0, because the CLI writes its version into the Wasm. Another version (30.0.1, for example) builds a different
hash and the hash pin fails.

```sh
npm ci
npm run verify              # everything CI checks except the secret scan, including the 80 mutants (about 20 to 30 minutes)
npm run verify -- --quick   # the same without the mutation check
```

[`scripts/verify.sh`](../scripts/verify.sh) prints one PASS, FAIL or SKIPPED line for each step: rustfmt, clippy, the committed Wasm
files against their hashes, a fresh Wasm build against those files, the contract tests natively and against the Wasm, the JavaScript
tests, the fixture and differential corpus checks, the pinned page deployment check, and the mutation check. Without stellar-cli 30.1.0
it skips the rebuild, and without Rust every contract step. The summary names what was skipped and why. It needs no keys and sends no
transactions. The secret scan (gitleaks) runs in CI only.

| Variable | Use |
|---|---|
| `STELLAR` | path to stellar-cli 30.1.0 when it is not on `PATH` |
| `CARGO_NET_OFFLINE=true` | build from crates already in `~/.cargo` |

### Single steps

```sh
stellar contract build                       # Wasm into target/wasm32v1-none/release/
cargo test -p sign-first                     # the tests of one contract (-p gangway for the first one)
GANGWAY_TEST_MODE=wasm cargo test -p gangway -p sign-first  # the contract tests with the contracts themselves run as Wasm
npm run test:stress                          # heavy socket floods, run alone (not part of npm test)
python3 -I scripts/mutants.py                # 26 breakages of the first contract and 54 of the second, each must be caught
python3 -I scripts/mutants.py sign-first     # those of one contract only
node scripts/testnet-health.mjs              # read-only check of everything a testnet deposit needs
```

`gangway` was the project's working name, and is still the name of the first contract's crate. The crate, the file paths and the test
switch keep it so the deployed Wasm and its pinned hash stay exactly as built.

## What the contract tests cover

- 70 contract tests of the first contract run natively and again against the Wasm. Every deposit delivered in them is authorized with
  real ed25519 signatures. `mock_all_auths` is never used on a `land` call.
- A 500-case seeded randomized check has a model that predicts every outcome, including the reason for a refusal.
- 1,984 cases compare the Rust and JavaScript message parsers.
- Every CCTP message received on Stellar mainnet in the 7-day window of the [arrivals study](market/arrivals.md) goes through the
  contract's parser and the Wasm. That is 4,012 messages from eleven source chains. Each `G...` message parses to exactly the address
  Circle's forwarder paid.
- `scripts/mutants.py` breaks the first contract in 26 ways, and the tests catch each one.

The second contract, for [signing first](how-it-works.md#signing-first), has 66 tests of its own. They run natively and against the
Wasm too. The recipient's signatures in them are real ed25519 ones, and `mock_all_auths` is never used on a `land_presigned` call. They
cover:

- the deposit itself, to an address with no account and to an account without a trustline;
- a signature used twice, given to two relayers, made twice for one, shared by two entries with the same nonce, and used after the
  trustline was removed;
- deposits below the minimum, and a stranger's deposit above it;
- changed fees, minimums, recipients and relayers, and a token or a forwarder that misbehaves;
- that the contract is left with no money after a delivery, stores only its three addresses, and has no functions besides
  `land_presigned`, `config` and its constructor.

One of the 66 runs 600 random cases against a model that predicts each outcome. `scripts/mutants.py` breaks this contract in 54 ways, and
the tests catch each one.

[Relayer limits](relayer-limits.md#how-the-limits-are-tested) says how those limits are tested.

## The page in a browser

```sh
npm i --no-save playwright-core     # all three drive an installed Chrome with it; without it they say so and skip
npm run test:receipt                # isolated browser checks with a simulated ledger and local test keys
npm run test:sign                   # the "Sign first" tab in headless Chrome, 30 checks, about 5 minutes
npm run test:ui                     # the page in headless Chrome, every language, phone to desktop widths
UI_LAND=1 npm run test:ui           # also sends one rehearsal through the page (testnet)
node scripts/ui/i18n/build.mjs      # after editing apps/web/i18n-*.mjs: rewrites them and index.html
```

`npm run test:receipt` starts its own loopback server on a simulated ledger and intercepts external calls. `npm run test:sign` starts
the relayer on the test suite's fake networks, so nothing leaves the machine. It goes through closing and reopening the page, a relayer
that restarts, stops answering or answers wrongly, two tabs at once, a visitor's own burn, a fee that has become too low and a browser
that stores nothing. `npm run test:sign -- <word>` runs only the checks whose name has that word, and `SHOTS=<folder>` keeps pictures.
`npm run test:ui` needs a running page (`npm run demo` in another terminal, or `UI_URL`). `PLAYWRIGHT_CORE` and `CHROME_PATH` point all
three at another copy of `playwright-core` or Chrome.
One `test:ui` run looks up about 17 accounts and the relayer allows 60 lookups an hour per visitor, so run it at most three times an hour
against the same relayer, or restart the relayer. The limits hold on your own machine too. After many page loads in a row the relayer
answers 429 or closes connections until its window has passed ([relayer limits](relayer-limits.md)).

## Scripts

| Script | What it does |
|---|---|
| `scripts/rehearsal-message.mjs` | a fresh recipient and a rehearsal message for the mock forwarder |
| `scripts/land.mjs` | deliver one message from the command line (`--simulate-only` sends nothing) |
| `scripts/burn-and-attest.mjs` | burn on Base Sepolia toward a `G...` address (`--fast` for Fast Transfer) and wait for Circle's attestation; needs a Base Sepolia test key with ETH and Circle faucet USDC |
| `scripts/real-run.mjs` | one whole Circle run: the Horizon 404 check, the burn, the attestation, two attempts that must fail and the deposit |
| `scripts/relayer-land.mjs` | deliver an attested Circle message exactly as the relayer service prices and submits it |
| `apps/relayer/e2e-circle.mjs` | deliver an attested Circle message through a running relayer with the page's own flow and the recipient's limits |
| `scripts/evidence.mjs` | send the attempts that must be refused, for one attested message (resumable) |
| `scripts/sign-first-run.mjs` | one whole run of signing first: one signature made before any burn, then three deposits, of which one uses it. Resumable |
| `scripts/archive-evidence.mjs` | archive raw transactions before the RPC drops them |
| `scripts/horizon-absent.mjs` | strict check that an address has no account (only HTTP 404 counts) |
| `scripts/testnet-health.mjs` | daily read-only health: rent forecast, cost of a deposit, balances, TTLs |
| `scripts/extend-ttl.mjs` | extend every ledger entry a deposit reads (dry run unless `--send`) |
| `scripts/topup.mjs` | testnet only: a fresh Friendbot account merged into the relayer (dry run unless `--send`; no secret is printed or needed) |
| `scripts/pin-deployment.mjs` | write the deployment the page and the SDK pin, from `deployments/testnet.json` |
| `scripts/probe/why-failed.mjs` | decode why a testnet transaction failed ([how](evidence/README.md#decode-a-failure-yourself)) |
| `scripts/probe/mainnet-arrivals.mjs` | the [arrivals study](market/arrivals.md) (`--offline` recomputes from the cache) |
| `docs/market/first-deposit/reproduce.mjs` | the [first-deposit study](market/first-deposit/README.md), offline |
| `scripts/probe/sponsored-openings.mjs` | the [sponsored openings study](market/sponsored-openings.md) (`npm run study`) |
| `scripts/probe/receipt-proof.mjs` | the offline check of the Circle evidence (`npm run proof`) |

Keys live in `.testnet/` (gitignored) and are never printed.
