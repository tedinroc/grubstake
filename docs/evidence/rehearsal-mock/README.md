# Rehearsal landings (test token and mock forwarder, not Circle)

Records of rehearsal transactions on Stellar testnet, and screenshots of the page that sent them.
Every call to the landing contract here went to the current rehearsal instance, `CCTUYITZ…ES62`
(the Wasm in [`wasm/`](../../../wasm/)), with one exception: the first landing, `tx-faa401b9…`
(2026-12-19), went to the superseded rehearsal instance `CAT4IP7Y…WQ6B` on the older Wasm
`5f51fa80…`, replaced because that landing paid about 79 testnet XLM of rent
([`deployments/testnet.json`](../../../deployments/testnet.json): `superseded` and
`rehearsal_evidence.first_landing_old_wasm`). One record, `tx-b5732c1f…`, calls no landing
instance at all: it is the mock forwarder `CB6HFE77…MYKV` called directly (see below).

The rehearsal instance uses a test token, TESTUSD, which has no value, and this repository's mock
forwarder ([`contracts/mock-forwarder`](../../../contracts/mock-forwarder), attestation =
sha256(message)). No Circle contract, burn or attestation is involved. The landings with Circle's
real testnet CCTP are in the `circle-testnet-*` folders next to this one.

- `tx-<hash>.json`: one transaction per file, written by
  `node scripts/archive-evidence.mjs docs/evidence/rehearsal-mock <hash>`: the testnet RPC's raw
  record (envelope, result, meta, diagnostic events) and Horizon's transaction, operations and
  effects. Each is a landing into an address that had no account, except two refusals from
  2026-12-19: `tx-b5732c1f…` (the mock forwarder called directly; the TESTUSD contract refused it,
  #13, no trustline) and `tx-64f15d5c…` (refused by the host's authorization check, Auth
  InvalidAction).
- `page-*.jpg`: the page after a landing. The 8 hex digits in each name are the start of that
  landing's transaction hash; its record is the matching `tx-*.json`.
  - `page-measured-landing-6a836081.jpg`, `page-landflow-landing-2391019b.jpg` and
    `page-landflow-landing-b01cc0ef.jpg` (landed between 22:15 UTC on 2026-12-19 and 02:55 UTC
    on 2026-12-20) show the page before it was named Grubstake and redesigned.
  - `page-live-*.jpg` shows the public demo: `page-live-552d62f7.jpg` is the result card after a
    phone-width browser (390 px) landed 5 TESTUSD into an address made in that tab, in ledger
    6,354,428 on 2026-12-20.
