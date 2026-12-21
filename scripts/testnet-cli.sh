# Source me: wraps the pinned stellar CLI with retries (this machine's TLS to RPC is flaky).
STELLAR="${STELLAR:-stellar}"  # stellar-cli 30.1.0; set STELLAR=/path/to/stellar if it is not on PATH
export STELLAR_NETWORK=testnet
st() {
  local n out rc
  for n in 1 2 3 4 5 6; do
    out=$(timeout 180 "$STELLAR" "$@" 2>&1); rc=$?
    if [ $rc -eq 0 ]; then printf '%s\n' "$out" | grep -v -E 'dotenv|settings\]|^\s*\+|config.toml|^$'; return 0; fi
    printf '%s\n' "$out" | grep -E 'error' | tail -1 >&2
    case "$out" in *"client error"*|*"tls"*|*"timed out"*|*"Connect"*) sleep 5;; *) return $rc;; esac
  done
  return 1
}
