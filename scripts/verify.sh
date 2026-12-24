#!/usr/bin/env bash
# Run the CI checks (.github/workflows/ci.yml) locally: one PASS, FAIL or SKIPPED line per step
# with its time, then a summary table. Exits non-zero if any step fails.
#
#   npm run verify                 # everything (mutants take several minutes)
#   npm run verify -- --quick      # skip the mutation check
#   STELLAR=/path/to/stellar npm run verify          # stellar-cli 30.1.0 not on PATH
#   CARGO_NET_OFFLINE=true npm run verify            # crates already in ~/.cargo, no network
#
# Without stellar-cli 30.1.0 the Wasm is not rebuilt, and the contract tests use the files in wasm/.
# Without Rust no contract step runs. The summary names every step that was skipped, and why.
# Not run here: the gitleaks job (CI only).
set -u -o pipefail

cd "$(dirname "$0")/.." || exit 2
ROOT=$(pwd)

QUICK=0
for arg in "$@"; do
  case "$arg" in
    --quick) QUICK=1 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg (use --quick)" >&2; exit 2 ;;
  esac
done

STELLAR=${STELLAR:-stellar}
STELLAR_VERSION=30.1.0
TARGET=${CARGO_TARGET_DIR:-target}
case "$TARGET" in /*) ;; *) TARGET="$ROOT/$TARGET" ;; esac
export CARGO_TARGET_DIR=$TARGET
WASM_OUT="$TARGET/wasm32v1-none/release"
LOGS=$(mktemp -d "${TMPDIR:-/tmp}/verify.XXXXXX")

now() { perl -MTime::HiRes=time -e 'printf("%.2f\n", time)'; }
elapsed() { perl -e 'printf("%.1f", $ARGV[1] - $ARGV[0])' "$1" "$2"; }
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

NAMES=()
RESULTS=()
TIMES=()
SKIPS=()
PASSED=0
FAILED=0

# run_step <name> <command...>: output goes to a log; the log's tail is shown on failure.
run_step() {
  local name=$1; shift
  local log="$LOGS/$(echo "$name" | tr ' /' '__').log"
  local t0 t1 rc
  t0=$(now)
  "$@" >"$log" 2>&1
  rc=$?
  t1=$(now)
  local secs; secs=$(elapsed "$t0" "$t1")
  NAMES+=("$name"); TIMES+=("$secs")
  if [ $rc -eq 0 ]; then
    RESULTS+=("PASS"); PASSED=$((PASSED + 1))
    # one line of what was counted, when the tool prints it (tests passed, mutants killed); cargo prints one
    # count per contract, shown as "70 + 66 passed"
    local note
    note=$(grep -hoE '^test result: ok\. [0-9]+ passed|^(# |ℹ )pass [0-9]+|^[0-9]+/[0-9]+ mutants killed' "$log" |
      sed -E 's/^test result: ok\. //; s/^(# |ℹ )pass ([0-9]+)/\2 passed/' | grep -v '^0 passed' | paste -s -d '+' - |
      sed 's/ passed+/ + /g')
    printf 'PASS     %-22s %8ss  %s\n' "$name" "$secs" "$note"
  else
    RESULTS+=("FAIL"); FAILED=$((FAILED + 1))
    printf 'FAIL     %-22s %8ss  (exit %d, log %s)\n' "$name" "$secs" "$rc" "$log"
    tail -n 25 "$log" | sed 's/^/      | /'
  fi
}

skip_step() {
  NAMES+=("$1"); RESULTS+=("SKIPPED"); TIMES+=("-"); SKIPS+=("$1: $2")
  printf 'SKIPPED  %-22s %8s   (%s)\n' "$1" "-" "$2"
}

# step <name> <reason to skip, or empty> <command...>
step() {
  local name=$1 reason=$2; shift 2
  if [ -n "$reason" ]; then skip_step "$name" "$reason"; else run_step "$name" "$@"; fi
}

# Every file in wasm/ is the one its .sha256 names. Needs no build.
wasm_files() {
  local f want name got bad=0
  for f in wasm/*.sha256; do
    read -r want name <"$f"
    got=$([ -f "wasm/$name" ] && sha256_of "wasm/$name")
    if [ "$got" = "$want" ]; then echo "ok        wasm/$name $got"
    else echo "MISMATCH  wasm/$name is ${got:-missing}, pinned $want ($f)"; bad=1; fi
  done
  return $bad
}

WASM_BUILT=0
wasm_build() {
  "$STELLAR" --version && "$STELLAR" contract build && WASM_BUILT=1
}

# Every committed wasm/<name>.wasm is byte-identical to the fresh build.
wasm_hashes() {
  local f name bad=0
  if [ $WASM_BUILT -ne 1 ]; then echo "the Wasm build failed; nothing fresh to compare"; return 1; fi
  for f in wasm/*.sha256; do
    read -r _ name <"$f"
    if [ ! -f "$WASM_OUT/$name" ]; then echo "missing build output $WASM_OUT/$name"; bad=1
    elif cmp "$WASM_OUT/$name" "wasm/$name"; then echo "ok        wasm/$name is byte-identical to the build, $(sha256_of "$WASM_OUT/$name")"
    else echo "MISMATCH  wasm/$name differs from the build, $(sha256_of "$WASM_OUT/$name")"; bad=1; fi
  done
  return $bad
}

fixtures_fresh() {
  node packages/sdk/scripts/make-fixtures.mjs --check &&
    node packages/sdk/scripts/make-differential.mjs --check &&
    node fixtures/make-mainnet-messages.mjs --check
}

# ---------------------------------------------------------------- the tools, before anything runs
# NO_RUST, NO_BUILD, NO_PYTHON: why the steps that need the tool are skipped; empty when they can run.
NO_RUST="" NO_BUILD="" NO_PYTHON=""
if [ ! -d node_modules/@stellar/stellar-sdk ]; then
  echo "verify: node_modules is missing. Run: npm ci" >&2
  exit 2
fi
RUST_VERSION=$(sed -n 's/^channel = "\(.*\)"/\1/p' rust-toolchain.toml)
RUST_FOUND=$(command -v rustc >/dev/null && rustc --version | cut -d' ' -f2)  # rustup may install the pinned toolchain here
if [ -z "$RUST_FOUND" ] || ! cargo --version >/dev/null 2>&1; then
  NO_RUST="Rust not found"
  echo "Rust not found. Install rustup from https://rustup.rs, then: rustup toolchain install $RUST_VERSION"
fi
STELLAR_FOUND=$("$STELLAR" --version 2>/dev/null | sed -n 's/^stellar \([^ ]*\).*/\1/p' | head -n 1)
if [ "$STELLAR_FOUND" != "$STELLAR_VERSION" ]; then
  NO_BUILD="needs stellar-cli $STELLAR_VERSION, found ${STELLAR_FOUND:-none}"
  echo "stellar-cli $STELLAR_VERSION not found at '$STELLAR' (found: ${STELLAR_FOUND:-none}). Install it with: cargo install --locked stellar-cli@$STELLAR_VERSION (or set STELLAR to its path)"
elif [ -n "$NO_RUST" ]; then
  NO_BUILD=$NO_RUST
elif [ "$RUST_FOUND" != "$RUST_VERSION" ]; then
  NO_BUILD="needs Rust $RUST_VERSION, found $RUST_FOUND"
  echo "The Wasm hash needs Rust $RUST_VERSION, found $RUST_FOUND. Install it with: rustup toolchain install $RUST_VERSION"
fi
if ! python3 -I -c '' >/dev/null 2>&1; then
  NO_PYTHON="python3 not found"
  echo "python3 not found. The mutation check needs it."
fi

echo "verify: $ROOT$([ $QUICK -eq 1 ] && echo ' (--quick: mutants skipped)')"
T_START=$(now)

step "fmt"            "$NO_RUST"  cargo fmt --all -- --check
step "clippy"         "$NO_RUST"  cargo clippy --locked -p gangway -p sign-first -p mock-forwarder --all-targets -- -D warnings
step "wasm files"     ""          wasm_files
step "wasm build"     "$NO_BUILD" wasm_build
step "wasm hashes"    "$NO_BUILD" wasm_hashes
# The contract tests load the build just made, or the committed files, never an older build left in target/.
if [ $WASM_BUILT -eq 1 ]; then export GANGWAY_WASM_DIR=$WASM_OUT; else export GANGWAY_WASM_DIR=$ROOT/wasm; fi
step "test native"    "$NO_RUST"  cargo test --locked -p gangway -p sign-first
step "test wasm"      "$NO_RUST"  env GANGWAY_TEST_MODE=wasm cargo test --locked -p gangway -p sign-first
step "npm test"       ""          npm test
step "fixtures fresh" ""          fixtures_fresh
step "pinned fresh"   ""          node scripts/pin-deployment.mjs --check
if [ $QUICK -eq 1 ]; then NO_MUTANTS="--quick"; else NO_MUTANTS=${NO_RUST:-$NO_PYTHON}; fi
step "mutants"        "$NO_MUTANTS" python3 -I scripts/mutants.py

T_END=$(now)
echo
echo "summary"
printf '  %-22s %-8s %9s\n' "step" "result" "time"
for i in "${!NAMES[@]}"; do
  t=${TIMES[$i]}; [ "$t" != "-" ] && t="${t}s"
  printf '  %-22s %-8s %9s\n' "${NAMES[$i]}" "${RESULTS[$i]}" "$t"
done
echo
echo "$PASSED passed, $FAILED failed, ${#SKIPS[@]} SKIPPED in $(elapsed "$T_START" "$T_END")s"
if [ ${#SKIPS[@]} -gt 0 ]; then
  echo "Not checked in this run:"
  printf '  %s\n' "${SKIPS[@]}"
  if [ -n "$NO_BUILD" ]; then echo "The committed Wasm was not rebuilt from the source."; fi
fi
if [ $FAILED -gt 0 ]; then
  echo "logs: $LOGS"
  exit 1
fi
rm -rf "$LOGS"
