# Rehearsals (test token and mock forwarder, not Circle)

Records of rehearsal transactions on Stellar testnet, and screenshots of the page that sent them.

The rehearsal contract uses a test token, TESTUSD, which has no value, and this repository's mock forwarder
([`contracts/mock-forwarder`](../../../contracts/mock-forwarder), attestation = sha256(message)). No Circle contract, burn or
attestation is involved. The deposits through Circle's testnet CCTP are in the `circle-testnet-*` folders next to this one.

All but three of these records call the current rehearsal contract, `CCTUYITZ…ES62` (the Wasm in [`wasm/`](../../../wasm/)). The
first deposit, `tx-faa401b9…` (2026-12-19), went to an earlier one, `CAT4IP7Y…WQ6B`, on the older Wasm `5f51fa80…`. I replaced it
because that deposit paid about 79 testnet XLM of rent ([`deployments/testnet.json`](../../../deployments/testnet.json): `superseded`
and `rehearsal_evidence.first_landing_old_wasm`). `tx-b5732c1f…` and `tx-ed35ef89…` call the mock forwarder `CB6HFE77…MYKV` directly
(see below).

- `tx-<hash>.json`: one transaction per file, written by
  `node scripts/archive-evidence.mjs docs/evidence/rehearsal-mock <hash>`: the testnet RPC's raw
  record (envelope, result, meta, diagnostic events) and Horizon's transaction, operations and
  effects. Each is a deposit to an address that had no account, except the twelve
  [refusals](#refusals) of 2026-12-19 listed below.
- `page-*.jpg`: the page after a deposit. The 8 hex digits in each name are the start of its
  transaction hash; its record is the matching `tx-*.json`.
  - `page-measured-landing-6a836081.jpg`, `page-landflow-landing-2391019b.jpg` and
    `page-landflow-landing-b01cc0ef.jpg` (landed between 22:15 UTC on 2026-12-19 and 02:55 UTC
    on 2026-12-20) show the page before it was named Grubstake and redesigned.
  - `page-live-*.jpg` shows the public demo: `page-live-552d62f7.jpg` is the result card after a
    phone-width browser (390 px) received 5 TESTUSD at an address made in that tab, in ledger
    6,354,428 on 2026-12-20.

## Refusals

I tried all but one of the [refusals](../README.md#refusals) with the test token before I sent them with a real Circle message. The one I did
not try here is R4, the same signed entries sent twice. These twelve transactions of 19 December 2026 failed on purpose, and all are
archived here. They are not among the 13 that `npm run proof` checks. I read their reasons with
[`why-failed.mjs`](../README.md#decode-a-failure-yourself).

| UTC | Transaction | Why it was refused |
|---|---|---|
| 14:44:30 | [`b5732c1f`](https://stellar.expert/explorer/testnet/tx/b5732c1f2c63095e79d34e4c35b9ab3e0fd6d4361897c4f0ab247e5cb50686a6) | the mock forwarder was called on its own, and the address had no trustline (TESTUSD contract, #13) |
| 14:44:35 | [`64f15d5c`](https://stellar.expert/explorer/testnet/tx/64f15d5c84ac66a81980fec2106f69c2b30ca7116561c59c3c31b52eb79cfe99) | the relayer submitted twice the fee that was signed (Stellar, Auth InvalidAction) |
| 17:40:40 | [`ed35ef89`](https://stellar.expert/explorer/testnet/tx/ed35ef8992af0664828be1844a42ff3384afee553894d5e748a0d9c7ca2273d1) | the mock forwarder was called on its own, and the address had no trustline (TESTUSD contract, #13) |
| 17:40:45 | [`6f26ef42`](https://stellar.expert/explorer/testnet/tx/6f26ef42a27d174e497f7f032a2194be5b38d53a74e7e670984ac9cc7d59c070) | the relayer submitted twice the fee that was signed (Stellar, Auth InvalidAction) |
| 17:40:55 | [`c21fa390`](https://stellar.expert/explorer/testnet/tx/c21fa390e1a84b52f6e84b73f3f8c7cc1344a392aa9d90e98f49374c809ea435) | the signature had expired (Stellar, Auth InvalidInput) |
| 17:41:00 | [`aa1683b9`](https://stellar.expert/explorer/testnet/tx/aa1683b9c2732322d77174786881d9bdf932e566ac7878cd5e8936c53d88df6f) | the attestation was wrong (mock forwarder, #9003) |
| 17:41:10 | [`59029808`](https://stellar.expert/explorer/testnet/tx/59029808438028856bf66b2af12877241e9aa3280fa8017432d19e5755603509) | the signed fee was above the arrival (`FeeExceedsArrival`, #107) |
| 17:41:45 | [`d2fde307`](https://stellar.expert/explorer/testnet/tx/d2fde3071bb0901401f7c0deea8ecf8b02d8e79ec6fe20247f2992eb9c965e8d) | the entry was signed by a key that is not the recipient's (Stellar, #5) |
| 17:41:55 | [`51c301c5`](https://stellar.expert/explorer/testnet/tx/51c301c57506f55bd2e07cab161254c73c34965edc79bdd025c2c51687b41aca) | `bind` was not the message's nonce (`BindMismatch`, #105) |
| 17:42:10 | [`c81bffb3`](https://stellar.expert/explorer/testnet/tx/c81bffb34e7d60bec019e9b337c2770d7f0de34a570848843e30fcf1b26998ef) | the message had already been used (mock forwarder, #9002) |
| 17:43:25 | [`5368e0d5`](https://stellar.expert/explorer/testnet/tx/5368e0d5d2762618cc5adda46daa4e7c04faa0289ef77275c1f66534ca153e7e) | the signed fee was above the arrival (`FeeExceedsArrival`, #107) |
| 17:43:35 | [`3106d494`](https://stellar.expert/explorer/testnet/tx/3106d494a10ae67eb6d859494c11dda1f5fa0e19c0d1fc9ad301c53dce6676b6) | the entry was signed by a key that is not the recipient's (Stellar, #5) |
