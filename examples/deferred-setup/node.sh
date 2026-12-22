#!/usr/bin/env bash
# Disposable local Core. The host does not bind ports or mount files into the container.
set -eu
if [ "$#" -ne 2 ] || [ -e "$2" ] || [ -L "$2" ]; then
  echo 'Usage: bash node.sh /absolute/path/to/grubstake /absolute/path/to/new-run.json' >&2
  exit 2
fi
image=stellar/quickstart@sha256:f71acf58972277966ca954ae24c8cec4c028b1dd7e0ee2d588d50e099e6ae14c
case "$(docker context inspect --format '{{.Endpoints.docker.Host}}')" in
  unix://*) ;;
  *) echo "A local Docker Unix socket is required." >&2; exit 2;;
esac
case "${DOCKER_HOST:-}" in ''|unix://*) ;; *) exit 2;; esac
root="$(cd "$1" && pwd -P)"
here="$(cd "$(dirname "$0")" && pwd -P)"
test "$root/examples/deferred-setup" = "$here"
test -f "$root/node_modules/@stellar/stellar-sdk/package.json"
test -r "$root/target/wasm32v1-none/release/gangway.wasm"
test -r "$root/target/wasm32v1-none/release/mock_forwarder.wasm"
instance=$(docker run -d --rm --network none --cpus 3 --memory 4g --pids-limit 640 \
  --log-opt max-size=4m --log-opt max-file=1 "$image" --local --enable rpc,horizon --protocol-version 30 --limits testnet --core-log-level WARNING)
cleanup() { docker stop -t 8 "$instance" >/dev/null || true; }
trap cleanup EXIT
trap 'exit 130' INT TERM
node "$here/run.mjs" "$root" "$instance" "$2"
