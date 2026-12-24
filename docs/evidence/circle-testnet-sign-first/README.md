# The recipient signed first

One signature, made on 2026-12-24 at 16:01:40 UTC, before the deposit it is for was sent. It says: one deposit that
brings at least 0.9990000 USDC may be delivered by `GDTIBZ…CKSP` for a fee of 0.2436155 USDC, with 1.6000000 XLM for the account, until ledger
6541847. The process that made the key signed once and ended; every later step had only the public offer. A script
(`scripts/sign-first-run.mjs`) did the relayer's part here, with the relayer service's own formula for the fee. The service itself was not used.

| UTC | What | Transaction | Result |
|---|---|---|---|
| 2026-12-24 16:01:44 | The relayer writes the SHA-256 of the signed entry on the ledger, as the memo of the transaction that opens its own trustline | [`1a003554`](https://stellar.expert/explorer/testnet/tx/1a003554f0ca372315a2390592d340394229bc77728acd974d6f8cfc39793d74) | Written before any of the three burns |
| 2026-12-24 16:03:50 | 0.01 USDC is burned on Base Sepolia for the address (the small deposit) | [`0x2337806b`](https://sepolia.basescan.org/tx/0x2337806b08a7e5d1df773b02c25dd39eabb1b74720409bf658d682c1715fe204) | 0.0099990 USDC to arrive |
| 2026-12-24 16:04:04 | The relayer sends the small deposit under the signature | [`c8cb5688`](https://stellar.expert/explorer/testnet/tx/c8cb5688fd61e079d37f48c6c0e4ea4c20f89ae802b8a1445eaab5b5b022f0dd) | Refused. ArrivalBelowMinimum (Grubstake, sign first, #112) |
| 2026-12-24 16:04:27 | 1 USDC is burned on Base Sepolia for the address (the first deposit) | [`0x05d585c1`](https://sepolia.basescan.org/tx/0x05d585c1138773f3acf6c0a6a5a1ee5cebddcc5f82445b5f29745ce6d82b0242) | 0.9998700 USDC to arrive |
| 2026-12-24 16:04:44 | Another relayer sends the first deposit under the same signature, for itself | [`63540381`](https://stellar.expert/explorer/testnet/tx/63540381788e8d4662476645ee95084e1542cad97920c05afa64423cb4133797) | Refused. Unauthorized function call for address (Stellar, Auth InvalidAction) |
| 2026-12-24 16:04:59 | The relayer sends the first deposit | [`de5c1e5a`](https://stellar.expert/explorer/testnet/tx/de5c1e5aec4701a2407a5f441b162e56b5d3930ad64e4a519c01e9b7dbdd08b8) | Arrived. The recipient keeps 0.7562545 USDC and 1.6000000 XLM |
| 2026-12-24 16:05:22 | 1 USDC is burned on Base Sepolia for the address (the second deposit) | [`0x12ddc964`](https://sepolia.basescan.org/tx/0x12ddc96488621da4b98c0c8c09209abb0aed7c75df54c09509ec49eadfb2435f) | 0.9998700 USDC to arrive |
| 2026-12-24 16:05:39 | The relayer sends the second deposit under the same signature | [`823564f2`](https://stellar.expert/explorer/testnet/tx/823564f27b307ac005218c823f0df5f6f5eef1a1cf17e3dcb5ac0794b2553afb) | Refused. AlreadySetUp (Grubstake, sign first, #114) |
| 2026-12-24 16:05:49 | An account with no part in it calls Circle's forwarder with the second deposit | [`952a55ae`](https://stellar.expert/explorer/testnet/tx/952a55ae97618d0b8ab5d4f5c95a292ca070134da7d925fa6eff2a41e8f3e5d4) | Arrived. 0.9998700 USDC, with no fee |

The recipient is `GACSORFX736SQTDTG2USPR76NMFE7RF6A5ZOVE4UTBQU65TVXCYFCF5V`. The contract is `CCKO4J5FW6KVVY7UFOLM4W2FIM3YHBJ3UURJNECTSPEGIUNKSIJ5KXZQ`
([`contracts/sign-first`](../../../contracts/sign-first)). I ran every account here myself. The ones on Stellar were made for this run.

The last refusal is about the address, not about the signature: the contract refuses an address that already has the USDC trustline, which
every delivery leaves behind, and it does so before it looks at any signature. That the network accepts a signature's nonce only once is shown
by step R4 in the [earlier refusals](../README.md#refusals), with this project's other contract.

`npm run proof` checks the files in this folder without a network: that the memo is the hash of the entry in the delivery, that by the recorded
times it was on the ledger before each burn, the signature and what it covers, that each message is what its burn asked for and carries signatures of the two attester keys of the
earlier deposits, the recorded reason of each refusal, and the balances.

What the files cannot show by themselves:

- That both networks have these transactions, with these results, in these ledgers and blocks and at these times. The envelopes and the burns carry valid signatures and the block headers hash to the names of their blocks. The results, the ledger numbers, the times on Stellar and the block each burn is in are what the public nodes answered when this was archived. `npm run proof -- --live` asks them again.
- Why a refused transaction failed, beyond that its contract call did. The ledger keeps only that. The reason is in the diagnostic events the public node recorded, and no hash covers them. The rest of each transaction fits its reason: the amount is below the signed minimum, the sender is not the one the signature names, the address already had the trustline from the delivery in an earlier ledger.
- That the network refuses a used signature. The contract turned the second deposit away because of the trustline, before it looked at the signature.
- Which of the two burns of 1 USDC became which message. They asked for the same, and Circle numbers a message only afterwards. Both burns came after the memo, and `npm run proof -- --live` asks Circle's API.
- The ledger entries the two deposits that arrived changed. The amounts in their events are covered by the hash in each result, and so is what the delivery returned. The entries themselves are the public node's record, and Horizon's effects agree with them.
- Which code the contract ran. Every call of it loaded the published Wasm among others, but only `npm run proof -- --live` reads from the network that the contract runs it.
- That the two keys behind every attestation are Circle's. They are the ones that signed the five earlier deposits, which Circle's contract accepted.
- That the burns were final on Base when Circle attested them. They asked for Fast Transfers, which Circle attests before that.
- When exactly the recipient signed, and that its key was dropped afterwards. The memo shows that the signature existed by then. The rest is what scripts/sign-first-run.mjs does and recorded.
- The XLM price and the network fee in the quote. They come from the record of the script, which made the quote itself.

`evidence.json` has the summary and the quote, `tx-*.json` and `burn-*.json` the raw records, and `SHA256SUMS` the hash of each
file except this page.
