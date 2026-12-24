# Hosting the demo on Cloudflare

The public demo (Stellar testnet only) runs the same relayer as `npm run relayer`, in one
Cloudflare Container. The relayer serves both the page (`apps/web`) and its JSON API, so the
page and the deployment it trusts always come from the same build.

```
visitor ──https──> Pages project (functions/[[path]].js)
                     sets X-Forwarded-For to the visitor's address (CF-Connecting-IP)
                   ──service binding──> Worker grubstake-relayer (worker/src/index.js)
                     no public URL of its own; operator endpoints; edge rate limit
                   ──> Durable Object "relayer" ──> container, port 8787
                         node apps/relayer/server.mjs   (TRUST_PROXY=1, KEEPER_IDLE_MIN=150 from the Worker, HOST=0.0.0.0)
```

- One container, always: the relayer keeps sessions, per-visitor limits and its send queues in
  memory, and each relayer account must have a single sender (`max_instances: 1`).
- No key is in the image or its build context. The demo is deployed from a staged copy
  (`stage.mjs`) that holds only the files the relayer runs and serves, the hosting files and the
  repository's `.dockerignore` at its root. wrangler builds the image with the Dockerfile on stdin
  (`docker build -f - <context>`), and Docker then reads only `<context>/.dockerignore`: that
  allowlist keeps everything else out even if a stray file lands in the copy. The two relayer keys
  are Worker secrets, passed to the container as `RELAYER_SECRET` and `REHEARSAL_RELAYER_SECRET`
  when it starts. The relayer drops them from `process.env` once read, never logs them, and
  refuses to start when a key is given both this way and as a `*_FILE`; the container's start
  environment still holds them, readable only from inside the container.
- A third key is optional: `PRACTICE_EVM_SECRET`, the demo's own Base Sepolia wallet (testnet only,
  made for this and nothing else; [docs/hosting.md](../../docs/hosting.md#the-practice-wallet) says
  how to make, fund and approve it). With it a visitor can ask for a real Circle transfer of 1 test
  USDC in one click, and the relayer pays that landing's network fee. It is handled like the other
  two. When the Worker secret is not set, `containerEnv` passes nothing, the relayer's
  `/api/config` says `practice: null` and the page shows only the steps for a visitor's own burn.
  With it the container also calls three public Base Sepolia RPC nodes and Circle's sandbox
  attestation API.
- Deposits signed in advance (`/api/offer/...`, the page's "Sign first" tab;
  [docs/hosting.md](../../docs/hosting.md#signing-first)) are on when the deployment pins their
  contracts. They take the same way as every other request: nothing in front of the relayer looks at
  the path, the method or the body, so its own limits hold (a body of 16 KB, 30 quotes and 20 signed
  offers an hour per visitor, status requests from the visitor's API allowance). For a visitor's own
  burn the container asks Circle's sandbox attestation API, with or without the practice wallet.
  To switch them off without a deploy, set `SIGN_FIRST` to 0 on the Worker and restart:

  ```sh
  echo 0 | npx wrangler@4 secret put SIGN_FIRST      # on again: npx wrangler@4 secret delete SIGN_FIRST
  ```

  It is no secret, only set like one: `containerEnv` passes it to the container, and
  `/__ops/status` then shows `config.signFirst` as null. Do it while nothing waits
  (`health.offers.waiting` is 0).
- The container has no inbound network path except through its Durable Object, and the Worker
  has no route, `workers.dev` address or preview URL, so the only way in is the Pages project.
  That is why the relayer can trust exactly one `X-Forwarded-For` entry. The Worker sets
  `TRUST_PROXY=1` when it starts the container; the image itself leaves it unset (0), so an image
  run any other way believes no forwarded address. Elsewhere, run it behind a reverse proxy that
  overwrites `X-Forwarded-For` with the client's address, publish the port only to that proxy,
  and pass `-e TRUST_PROXY=1`: with it and a port anyone can reach, a client could name any
  address and dodge the per-visitor limits.
- The Worker also sets `KEEPER_IDLE_MIN=150` (`worker/src/edge.js` `containerEnv`; the image leaves
  it unset, so the keeper is off in an image run any other way). With it, after 150 minutes without
  a landing on the rehearsal contract the relayer lands one test-token rehearsal of its own
  (`apps/relayer/keeper.mjs`): a throwaway recipient key, the rehearsal message, the page's own
  flow, through the relayer's API on the container's loopback address. It looks every 10 minutes and
  skips while any visitor's work is in progress or queued (a prepare, a landing being sent or
  waiting, another API request, and an open session until the newest landing is 5 hours old), while
  the relayer drains, while admission or an upstream budget is near its limit and while the
  rehearsal account is under 2,000 XLM; after a failure (a refusal by the relayer, such as a 429 or
  a 503, included) it waits 60 minutes, doubled per failure in a row, at most 6 hours. Its requests
  carry a token the process makes at start and count under their own key, never a visitor's address
  (a request that only copies the header is the visitor's); the upstream requests its landings cause
  still count in each upstream budget's hour, the visitors' share included. So after an idle stretch
  the relayer's rehearsal quotes and the page's suggested amount still follow current testnet costs
  (Circle-instance quotes rest on Circle landings and are not refreshed by it). `/__ops/status`
  shows it as `health.keeper`: `enabled`, `idleMin`, `checkMin`, `running`, `lastRunAt`,
  `lastResult` (`landed` with its hash, `skipped` with the reason, or `failed` with the error and
  code), `lastLanded`, `newestLandingAt`, `nextCheckAt`, `consecutiveFailures`, `backoffUntil`,
  `landedLast24h`; no key and no recipient. Only the operator sees it: the relayer adds it to
  `/healthz` only for a request without `X-Forwarded-For` (the Durable Object's own status request);
  a visitor's `/healthz` is `{ ok, draining, uptimeSec }`.
- A cron trigger (every 5 minutes) starts the container if it stopped and keeps it from sleeping.
- The Durable Object waits for `GET /healthz` (answered from memory, no upstream request) before
  it forwards anything. Until then a visitor gets 503 `Starting`: JSON on `/api/*`, elsewhere a
  short page in the visitor's language (the page's own `err.Starting` text) that reloads itself.
- On SIGTERM (`/__ops/restart`, or Cloudflare stopping the container) the relayer drains: it
  refuses new prepares, submissions, re-quotes and practice transfers with 503 `Busy`/`restarting`
  (nothing signed or sent), lets landings it already took and a practice burn being sent finish for
  at most 90 s, then exits. A deposit signed in advance that is being delivered finishes too; one
  that still waits for Circle goes on when its page asks the new container with the same offer. A
  landing still waiting after the 90 s, or one cut off by a crash, loses its answer (its transaction
  may or may not have been sent). On a plain Docker host use `docker stop -t 100`: Docker kills
  after 10 s by default.
- The Worker's edge limit (`EDGE_LIMIT`: 1,200 requests a minute per IPv4 address or IPv6 /64,
  page files and API together) sits above the relayer's own limits, so it only stops floods: a
  page load is about 32 requests, and 3 more when the "Sign first" tab is opened.

## Run your own copy

You need a Cloudflare account with Workers Paid (Containers), Docker, and two funded testnet
relayer accounts named in `deployments/testnet.json` (see [The relayer by itself](../../docs/hosting.md#the-relayer-by-itself);
`apps/web/deployment.mjs` must be regenerated for them with `node scripts/pin-deployment.mjs`, which
also writes the SDK's copy).

Deploy only from a staged copy, never from the repository: `stage.mjs` writes it (by default to
`.stage/`, which git and Docker ignore; `--out` puts it anywhere outside the repository) and sets
the page's publish-time links in the copy only. The repository's `apps/web/index.html` keeps its
placeholders, which `npm test` and the i18n build expect. Stage again after any change.

The links come in two parts. `--live` sets the page's own address (`og:url`, `og:image`, so a shared
link gets its preview; an https origin without a path). `--repo` sets the repository links; without
it the page keeps its no-link wording ("This build omits the repository link.", a run block without
`git clone`), so the site can go out before its repository is public. `--repo` alone is refused.

```sh
node deploy/cloudflare/stage.mjs --out <stage> --live https://<project>.pages.dev [--repo <repository https URL>]
cd <stage>/deploy/cloudflare/worker
npx wrangler@4 deploy                                    # builds the image from <stage> (Dockerfile on stdin)
npx wrangler@4 secret put RELAYER_SECRET < <circle-instance key file>
npx wrangler@4 secret put REHEARSAL_RELAYER_SECRET < <rehearsal-instance key file>
npx wrangler@4 secret put OPS_TOKEN < <file with 64 random hex characters>
npx wrangler@4 secret put PRACTICE_EVM_SECRET < <practice wallet key file>   # optional: the one-click Circle transfer
cd ../pages
npx wrangler@3 pages project create <project> --production-branch main
npx wrangler@3 pages deploy --project-name <project> --branch main
cd <repository>
node deploy/cloudflare/check.mjs https://<project>.pages.dev
```

For a later version, stage and deploy again, then `POST /__ops/restart` (below): a container that is
already running keeps its old image, and with it the old page, until it restarts. `check.mjs` fails
while the old page is still served.

`check.mjs` checks the deployment from the outside: the page and its CSP, that the page's own
address is set (`og:url` is the checked site, `og:image` is served there), that the repository
links are set or, as a `note` line that is not a failure, consistently pending (every link hidden,
the no-link wording shown), that `/app.js` and `/style.css` are this repository's (so the new image is
running; the files of the "Sign first" tab too), `/healthz` (ready, and without the operator's
keeper status), that `/api/config` names the pinned deployment, caching, that nothing
outside the page's files is served, with `--ops` that the container runs the pinned relayer and that the
rehearsal keeper is on and has no failed landing in a row (and a `note keeper:` line with the newest
landing's age and what the keeper last did), with `--practice` that the demo's own Base Sepolia
wallet can send a visitor test USDC right now (`practice.available` in `/api/config`; the check only
reads and never asks for a burn), and with `--limits` that the per-visitor API limits count
the address Cloudflare saw.

It also checks deposits signed in advance (`check-offers.mjs`). Where they are on: the pinned
contracts, three quotes with every amount, and that a malformed offer, one for another relayer or
contract and one changed after signing are refused. It signs with throwaway keys, and no offer it
hands over there can be delivered. That takes 3 quotes and 4 offers of this address's hour, so it
can run five times an hour. Where they are off: that there is no such endpoint. The signing needs
the SDK's packages (`npm ci`), so run it in the repository; from a staged copy elsewhere it skips
that part and says so.
`--sign-first` makes one whole deposit as well, signed first, and waits until the recipient's
account has it: 1 test USDC from the practice wallet, one of this address's 2 transfers an hour.
`--sign-first rehearsal` does it with the test token.

Operator endpoints, with `Authorization: Bearer <OPS_TOKEN>` (for anyone else the request goes on to
the relayer like any other path, which answers its own 404):
`GET /__ops/status`, `POST /__ops/restart` (SIGTERM, up to 2 minutes for landings in flight,
then a fresh container with the current secrets), `POST /__ops/probe`. Before a restart or a deploy,
look at `health.offers.waiting` in the status: those deposits go on only when their page asks again.

## Check the image on this machine first

`local-edge.mjs` stands in for the Pages Function and the Worker (it writes the connection's
address as the only `X-Forwarded-For` entry, adds HSTS and answers the operator endpoints). Build
the image from a staged copy the way wrangler does (the Dockerfile on stdin) and run it with keys
made by `npm run demo` (never the keys of the published deployment):

```sh
node deploy/cloudflare/stage.mjs --out <stage> [--live <url> [--repo <url>]]
docker build --platform linux/amd64 -t grubstake-relayer -f - <stage> < <stage>/deploy/cloudflare/Dockerfile
RELAYER_SECRET="$(cat .testnet/demo-relayer.secret)" \
REHEARSAL_RELAYER_SECRET="$(cat .testnet/demo-relayer-rehearsal.secret)" \
docker run --rm -d --name grubstake-local -p 127.0.0.1:8851:8787 -e TRUST_PROXY=1 -e KEEPER_IDLE_MIN=150 \
  -e RELAYER_SECRET -e REHEARSAL_RELAYER_SECRET \
  -e DEPLOYMENTS_FILE=/run/demo/demo-deployments.json -e PIN_FILE=/run/demo/demo-deployment.mjs \
  -v "$PWD/.testnet/demo-deployments.json:/run/demo/demo-deployments.json:ro" \
  -v "$PWD/.testnet/demo-deployment.mjs:/run/demo/demo-deployment.mjs:ro" grubstake-relayer
node deploy/cloudflare/local-edge.mjs --to http://127.0.0.1:8851 --port 8852 --ops .testnet/local-ops.header &
node deploy/cloudflare/check.mjs http://127.0.0.1:8852 --ops .testnet/local-ops.header --limits \
  --pin .testnet/demo-deployment.mjs
docker stop -t 100 grubstake-local; kill %1
```

Staged without `--live`, the page keeps its placeholders and the check of the page's own address
fails; everything else should pass. (`KEEPER_IDLE_MIN=150` as the Worker sets it: left running for
150 minutes with no landing, this local container lands one rehearsal from the `npm run demo`
rehearsal key.) Staged with `--live`, that check passes too and a note says
which site `og:url` names (the local check runs against `http://127.0.0.1`). `npm test` runs the same check against a relayer on a
simulated testnet (`scripts/test/deploy-cloudflare.test.mjs`), and checks the staged copy and the
allowlist.
