#!/usr/bin/env bash
# Burn test USDC on Base Sepolia toward Stellar testnet through Circle's forwarder
# (CCTP V2, Standard finality by default). TESTNET ONLY: a testnet-only EVM key with Base
# Sepolia ETH and Circle faucet USDC.
#
#   EVM_PRIVATE_KEY=0x...  RECIPIENT=G...  AMOUNT=1000000  scripts/burn.sh
#   FAST=1 EVM_PRIVATE_KEY=0x...  RECIPIENT=G...  AMOUNT=2000000  scripts/burn.sh
#
# FAST=1 (opt-in) burns as a Fast Transfer: minFinalityThreshold 1000 and a maxFee read from
# Circle's fee API just before signing. Without it: Standard, minFinalityThreshold 2000, maxFee 0.
# The key is read from the environment and passed through cast's env, never echoed.
set -euo pipefail

: "${EVM_PRIVATE_KEY:?set a testnet-only EVM key}"
: "${RECIPIENT:?set the Stellar G address that should receive the USDC}"
AMOUNT="${AMOUNT:-1000000}"                      # 6 decimals: 1 USDC
RPC="${EVM_RPC:-https://sepolia.base.org}"

# Circle testnet addresses (Base Sepolia, domain 6 -> Stellar, domain 27).
# Check against https://developers.circle.com/cctp before the first burn.
USDC=0x036CbD53842c5426634e7929541eC2318f3dCF7e
TOKEN_MESSENGER_V2=0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA
# Circle's Stellar testnet CctpForwarder CA66Q2WF...T4VSZ as bytes32. It is both the mint
# recipient and the destination caller, exactly as in fixtures/real-testnet-message.hex.
FORWARDER=0x3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e
BASE_SEPOLIA_DOMAIN=6
STELLAR_DOMAIN=27
STANDARD_FINALITY=2000
FAST_FINALITY=1000
FAST="${FAST:-0}"
# Fast-transfer fee, read from Circle: GET /v2/burn/USDC/fees/{sourceDomainId}/{destDomainId}
# answers [{"finalityThreshold":1000,"minimumFee":...},{"finalityThreshold":2000,"minimumFee":0}],
# minimumFee in basis points (1 = 0.01%):
#   https://developers.circle.com/api-reference/cctp/all/get-burn-usdc-fees
# maxFee as in "Maximum fee parameter" of https://developers.circle.com/cctp/concepts/fees:
# amount x minimumFee bps (Circle's example scales it as Math.round(minimumFee * 100) / 1,000,000),
# plus a 20% buffer; here rounded up at both steps. Circle charges what the route costs, at most
# maxFee (the message's feeExecuted); a maxFee below the current fee can revert the burn or
# leave it attested as Standard. A route above FAST_MAX_BPS (default 10 bps) is refused.
IRIS="${IRIS_API:-https://iris-api-sandbox.circle.com}"
FEES_URL="$IRIS/v2/burn/USDC/fees/$BASE_SEPOLIA_DOMAIN/$STELLAR_DOMAIN"
FAST_MAX_BPS="${FAST_MAX_BPS:-10}"
case "$FAST" in
  1) FINALITY=$FAST_FINALITY ;;
  0|"") FINALITY=$STANDARD_FINALITY; MAX_FEE=0 ;;
  *) echo "FAST must be 1 (Fast Transfer) or 0/unset (Standard)" >&2; exit 1 ;;
esac

if ! [[ "$RECIPIENT" =~ ^G[A-Z2-7]{55}$ ]]; then
  echo "RECIPIENT must be a 56-character G address" >&2; exit 1
fi
if ! [[ "$AMOUNT" =~ ^[1-9][0-9]*$ ]]; then
  echo "AMOUNT must be a positive integer (6 decimals)" >&2; exit 1
fi
if ! [[ "$FAST_MAX_BPS" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
  echo "FAST_MAX_BPS must be a number of basis points" >&2; exit 1
fi

# hookData: 24 zero bytes, u32 version 0, u32 length 56, the strkey in ASCII.
HOOK="0x$(printf '%056x' 0)$(printf '%08x' 56)$(printf '%s' "$RECIPIENT" | xxd -p | tr -d '\n')"

export ETH_RPC_URL="$RPC"
# This machine's TLS drops often, so every network call is retried, and each transaction is
# signed first and stored: its hash is known before it is broadcast, and a retry rebroadcasts
# the identical signed transaction (same nonce), so a burn can never happen twice.
# BURN_PREFIX (e.g. .testnet/real-1) keeps <prefix>.burn.raw so a rerun resumes the same burn.
retry() { local i; for i in 1 2 3 4 5 6 7 8; do "$@" 2>/dev/null && return 0; sleep 4; done; return 1; }
send_raw() { # raw -> hash; broadcast (idempotent) and wait for a successful receipt
  local raw="$1" h st i
  h=$(cast keccak "$raw")
  for i in $(seq 1 40); do
    cast publish "$raw" >/dev/null 2>&1 || true
    st=$(cast receipt "$h" status --async 2>/dev/null || true)
    case "$st" in true|1|"1 (success)") echo "$h"; return 0;; false|0|"0 (failed)") echo "reverted: $h" >&2; return 1;; esac
    sleep 6
  done
  echo "no receipt for $h" >&2; return 1
}

PREFIX="${BURN_PREFIX:-}"
if [ -n "$PREFIX" ] && [ -s "$PREFIX.burn.raw" ]; then
  BURN_RAW=$(cat "$PREFIX.burn.raw")
else
  if [ "$FAST" = 1 ]; then
    FEES_JSON=$(retry curl -fsS --max-time 20 -H 'accept: application/json' "$FEES_URL") \
      || { echo "cannot read Circle's fee API ($FEES_URL)" >&2; exit 1; }
    # -> maxFee on stdout; with BURN_PREFIX, the fee API's answer and the computation in <prefix>.fee.json.
    MAX_FEE=$(FEES_JSON="$FEES_JSON" FEES_URL="$FEES_URL" AMOUNT="$AMOUNT" FAST_MAX_BPS="$FAST_MAX_BPS" \
      FEE_RECORD="${BURN_PREFIX:+$BURN_PREFIX.fee.json}" node -e '
      const e = process.env;
      const fees = JSON.parse(e.FEES_JSON);
      const fast = Array.isArray(fees) ? fees.find((f) => f && f.finalityThreshold === 1000) : null;
      const bps = fast ? fast.minimumFee : undefined;
      if (typeof bps !== "number" || !Number.isFinite(bps) || bps < 0) throw new Error("no Fast (finalityThreshold 1000) minimumFee in the answer");
      if (bps > Number(e.FAST_MAX_BPS)) throw new Error(`Fast fee ${bps} bps is above FAST_MAX_BPS ${e.FAST_MAX_BPS}`);
      const ceil = (a, b) => (a + b - 1n) / b;
      const amount = BigInt(e.AMOUNT);
      const centiBps = BigInt(Math.round(bps * 100));
      const protocolFee = ceil(amount * centiBps, 1_000_000n);
      const maxFee = ceil(protocolFee * 120n, 100n);
      if (maxFee >= amount) throw new Error(`maxFee ${maxFee} is not below the amount ${amount}`);
      const record = { mode: "fast", minFinalityThreshold: 1000, feesUrl: e.FEES_URL, feesAnswer: fees, readAt: new Date().toISOString(),
        minimumFeeBps: bps, amount6: String(amount), protocolFee6: String(protocolFee), bufferPercent: 120, maxFee6: String(maxFee) };
      if (e.FEE_RECORD) require("node:fs").writeFileSync(e.FEE_RECORD, JSON.stringify(record, null, 2) + "\n");
      console.error(`fast transfer: Circle fee ${bps} bps -> fee ${protocolFee}, maxFee ${maxFee} (6 decimals) on ${amount}`);
      console.log(String(maxFee));
    ') || exit 1
  fi
  ALLOW=$(retry cast call "$USDC" "allowance(address,address)(uint256)" \
    "$(cast wallet address --private-key "$EVM_PRIVATE_KEY")" "$TOKEN_MESSENGER_V2" | cut -d' ' -f1)
  if [ "${ALLOW:-0}" -lt "$AMOUNT" ]; then
    APPROVE_RAW=$(retry cast mktx "$USDC" "approve(address,uint256)" "$TOKEN_MESSENGER_V2" "$AMOUNT" \
      --private-key "$EVM_PRIVATE_KEY")
    send_raw "$APPROVE_RAW" >/dev/null
  fi
  BURN_RAW=$(retry cast mktx "$TOKEN_MESSENGER_V2" \
    "depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)" \
    "$AMOUNT" "$STELLAR_DOMAIN" "$FORWARDER" "$USDC" "$FORWARDER" "$MAX_FEE" "$FINALITY" "$HOOK" \
    --private-key "$EVM_PRIVATE_KEY")
  [ -n "$PREFIX" ] && (umask 077; printf '%s\n' "$BURN_RAW" > "$PREFIX.burn.raw")
fi
send_raw "$BURN_RAW"
