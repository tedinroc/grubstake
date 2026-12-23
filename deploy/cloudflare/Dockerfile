# syntax=docker/dockerfile:1
# The Grubstake relayer and its page as one image, for Cloudflare Containers (deploy/cloudflare/README.md). Stellar
# testnet only. On another Docker host, put a reverse proxy in front that overwrites X-Forwarded-For with the
# client's address, publish the port only to that proxy, and run with -e TRUST_PROXY=1; without TRUST_PROXY every
# client counts as the address Docker connects from (one shared set of limits, nothing forgeable).
# Build it the way wrangler does, with this file on stdin, from the staged copy (deploy/cloudflare/stage.mjs) or
# the repository root:
#   docker build --platform linux/amd64 -t grubstake-relayer -f - <stage or repository root> < deploy/cloudflare/Dockerfile
# No key is ever in the image or its build context: the context's root .dockerignore (the only one Docker reads
# when the Dockerfile comes on stdin; the staged copy has the same one) lets in only the files below, and the
# staged copy holds nothing else. The two relayer keys arrive at start as RELAYER_SECRET and
# REHEARSAL_RELAYER_SECRET, and the practice wallet's testnet key, if there is one, as PRACTICE_EVM_SECRET (or all
# three as *_FILE paths on other hosts); the relayer drops them from process.env once read
# (the container's start environment still holds them: readable only from inside the container). SIGTERM drains:
# landings already taken in, and a practice burn being sent, finish (at most 90 s), then it exits; give it that long
# (docker stop -t 100; Docker's default is 10 s).
# node:22-bookworm-slim, pinned by digest (the multi-platform index as published on 2026-12-19, Node 22.24.0).
FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# @stellar/stellar-sdk, @stellar/varial-sdk, @noble/hashes, @noble/secp256k1 and their dependencies are plain JavaScript:
# no install scripts are needed.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

# What apps/relayer/server.mjs imports, reads and serves; nothing else.
COPY apps/relayer/ apps/relayer/
COPY apps/web/ apps/web/
COPY packages/sdk/src/ packages/sdk/src/
COPY scripts/topup.mjs scripts/demo.mjs scripts/pin-deployment.mjs scripts/
COPY deployments/testnet.json deployments/

# Every module the relayer imports is in the image (main() does not run on import, so no key is needed here).
RUN node --input-type=module -e "await import('/app/apps/relayer/server.mjs')"

# HOST 0.0.0.0: inside the container the port is reached only by its Durable Object, never from the Internet.
# TRUST_PROXY is not set here (the relayer's default, 0: X-Forwarded-For is ignored). The Worker starts the
# container with TRUST_PROXY=1 (worker/src/edge.js containerEnv): there the one X-Forwarded-For entry is the
# visitor's address, written by the Pages Function. An image run some other way trusts no header it did not set.
ENV HOST=0.0.0.0 PORT=8787 NODE_OPTIONS=--max-old-space-size=640
EXPOSE 8787
USER node
CMD ["node", "apps/relayer/server.mjs"]
