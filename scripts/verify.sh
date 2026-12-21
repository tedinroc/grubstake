#!/usr/bin/env bash
# Run the CI checks (.github/workflows/ci.yml) locally: one PASS/FAIL line per step
# with its time, then a summary table. Exits non-zero if any step fails.
#
#   npm run verify                 # everything (mutants take several minutes)
#   npm run verify -- --quick      # skip the mutation check
#   STELLAR=/path/to/stellar npm run verify          # stellar-cli 30.1.0 not on PATH
#   CARGO_NET_OFFLINE=true npm run verify            # crates already in ~/.cargo, no network
#
# Not run here: the gitleaks job (CI only).
set -u -o pipefail

cd "$(dirname "$0")/.." || exit 2
ROOT=$(pwd)

QUICK=0
for arg in "$@"; do
  case "$arg" in
    --quick) QUICK=1 ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg (use --quick)" >&2; exit 2 ;;
  esac
done

STELLAR=${STELLAR:-stellar}
WASM_OUT="$ROOT/target/wasm32v1-none/release"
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
    RESULTS+=("PASS")
    # one line of what was counted, when the tool prints it (tests passed, mutants killed)
    local note
    note=$(grep -hoE '^test result: ok\. [0-9]+ passed|^(# |ℹ )pass [0-9]+|^[0-9]+/[0-9]+ mutants killed' "$log" | head -n 1 |
      sed -E 's/^test result: ok\. //; s/^(# |ℹ )pass ([0-9]+)/\2 passed/')
    printf 'PASS  %-22s %8ss  %s\n' "$name" "$secs" "$note"
  else
    RESULTS+=("FAIL")
    FAILED=1
    printf 'FAIL  %-22s %8ss  (exit %d, log %s)\n' "$name" "$secs" "$rc" "$log"
    tail -n 25 "$log" | sed 's/^/      | /'
  fi
}

skip_step() {
  NAMES+=("$1"); RESULTS+=("SKIP"); TIMES+=("-")
  printf 'SKIP  %-22s %8s   (%s)\n' "$1" "-" "$2"
}

WASM_BUILT=0
wasm_build() {
  "$STELLAR" --version && "$STELLAR" contract build && WASM_BUILT=1
}

# Every wasm/<name>.sha256 must match the freshly built target/.../<name>; a
# committed wasm/<name> must also be byte-identical to the build.
wasm_hashes() {
  local f want name got bad=0
  if [ $WASM_BUILT -ne 1 ]; then echo "the Wasm build failed; nothing fresh to compare"; return 1; fi
  for f in wasm/*.sha256; do
    read -r want name <"$f"
    if [ ! -f "$WASM_OUT/$name" ]; then echo "missing build output $WASM_OUT/$name"; bad=1; continue; fi
    got=$(sha256_of "$WASM_OUT/$name")
    if [ "$got" = "$want" ]; then echo "ok        $name $got"
    else echo "MISMATCH  $name built $got, pinned $want ($f)"; bad=1; fi
    if [ -f "wasm/$name" ]; then
      if cmp "$WASM_OUT/$name" "wasm/$name"; then echo "ok        wasm/$name is byte-identical to the build"
      else echo "MISMATCH  wasm/$name differs from the build"; bad=1; fi
    fi
  done
  return $bad
}

fixtures_fresh() {
  node packages/sdk/scripts/make-fixtures.mjs --check &&
    node packages/sdk/scripts/make-differential.mjs --check &&
    node fixtures/make-mainnet-messages.mjs --check
}

echo "verify: $ROOT$([ $QUICK -eq 1 ] && echo ' (--quick: mutants skipped)')"
T_START=$(now)

run_step "fmt"            cargo fmt --all -- --check
run_step "clippy"         cargo clippy --locked -p gangway -p mock-forwarder --all-targets -- -D warnings
run_step "wasm build"     wasm_build
run_step "wasm hashes"    wasm_hashes
run_step "test native"    cargo test --locked -p gangway
run_step "test wasm"      env GANGWAY_TEST_MODE=wasm cargo test --locked -p gangway
run_step "npm test"       npm test
run_step "fixtures fresh" fixtures_fresh
run_step "pinned fresh"   node scripts/pin-deployment.mjs --check
if [ $QUICK -eq 1 ]; then
  skip_step "mutants" "--quick"
else
  run_step "mutants"      python3 -I scripts/mutants.py
fi

T_END=$(now)
echo
echo "summary"
printf '  %-22s %-6s %9s\n' "step" "result" "time"
for i in "${!NAMES[@]}"; do
  t=${TIMES[$i]}; [ "$t" != "-" ] && t="${t}s"
  printf '  %-22s %-6s %9s\n' "${NAMES[$i]}" "${RESULTS[$i]}" "$t"
done
TOTAL=$(elapsed "$T_START" "$T_END")
if [ $FAILED -eq 0 ]; then
  printf '  %-22s %-6s %9s\n' "total" "PASS" "${TOTAL}s"
  rm -rf "$LOGS"
  exit 0
fi
printf '  %-22s %-6s %9s\n' "total" "FAIL" "${TOTAL}s"
echo "logs: $LOGS"
exit 1
