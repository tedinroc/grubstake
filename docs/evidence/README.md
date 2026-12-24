# Contracts and transactions on Stellar testnet

Every transaction below is public. The testnet RPC keeps transactions for only 7 days, so this folder archives their raw XDR
(envelope, result, meta, diagnostic events) and Horizon's effects, next to the CCTP message and Circle's attestation. Only the
[ten in a row](#ten-in-a-row-signed-first) and the first transaction, named next, are linked without a copy here.

The project's first transaction on Stellar is from 2026-12-19 at 14:32:30 UTC, when
[Friendbot opened the relayer's account](https://stellar.expert/explorer/testnet/tx/23e2a847c27917b4ea1a3acfcd84009544ce622521856d41abe36bbdde02564b).
The first Circle message was delivered at 17:00:00 UTC that day.

You can check the archive offline, after `npm ci`:

```sh
npm run proof             # the five Circle deposits, the thirteen refusals and the deposit signed first, with every reason
npm run proof -- --live   # also compares them with Horizon and reads the deployed contracts
```

[`receipt-check.mjs`](../../scripts/probe/receipt-check.mjs) decodes the archived envelopes and results,
verifies hashes and signatures, checks what the recipient authorized, and reconciles the ledger balances with
Horizon's effects. It does not verify Circle's attestation or finality on the source chain.
[`sign-first-check.mjs`](../../scripts/probe/sign-first-check.mjs) does the same for the deposit that was signed first, with its burns.

## Contracts

| | Contract | Bound to |
|---|---|---|
| Circle | [`CCV64D4IPVNAYZ7OF23P6UAB4OWDQ4OPRRQX327ZT5G4TPELTLY5TKIG`](https://stellar.expert/explorer/testnet/contract/CCV64D4IPVNAYZ7OF23P6UAB4OWDQ4OPRRQX327ZT5G4TPELTLY5TKIG) | Circle's testnet USDC (`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`) and Circle's testnet `CctpForwarder` (`CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ`) |
| Rehearsal | [`CCTUYITZW2RNLMPOLZUFRKH4M4NXLKS6UG7XFQYA27QIBYKZZRYEES62`](https://stellar.expert/explorer/testnet/contract/CCTUYITZW2RNLMPOLZUFRKH4M4NXLKS6UG7XFQYA27QIBYKZZRYEES62) | a test token, TESTUSD (`CBEFMLDD6E6VZU5MIYF46ASHPTJOSMUZP6JO5NAMPVVD7NQSQCR66TKB`), and this repository's mock forwarder (`CB6HFE77QQ36IMNQHW4QVXTX4FPRG3KQJJA7Z32NTRQY5VFAI2SZMYKV`, attestation = sha256(message)), so the flow can be tried without a burn |
| Sign first, Circle | [`CCKO4J5FW6KVVY7UFOLM4W2FIM3YHBJ3UURJNECTSPEGIUNKSIJ5KXZQ`](https://stellar.expert/explorer/testnet/contract/CCKO4J5FW6KVVY7UFOLM4W2FIM3YHBJ3UURJNECTSPEGIUNKSIJ5KXZQ) | the same as the Circle contract |
| Sign first, rehearsal | [`CC27VDXY6QIMBIIRKKTHIEMKAUNJEDYSFTY6OPXD7ASZFOSNTTAJENFX`](https://stellar.expert/explorer/testnet/contract/CC27VDXY6QIMBIIRKKTHIEMKAUNJEDYSFTY6OPXD7ASZFOSNTTAJENFX) | the same as the rehearsal contract |

- The page pins two relayers. The Circle contract's is
  [`GBQEH76F5Q5PQU5HB4UC5TV5PHJVRRU472PJC4AOW7QQSIZK44OQDLWV`](https://stellar.expert/explorer/testnet/account/GBQEH76F5Q5PQU5HB4UC5TV5PHJVRRU472PJC4AOW7QQSIZK44OQDLWV).
  A second account,
  [`GAYBJQX456YNPMHEME6XL7KKBP6KDNHDOLCKEHP7JIWQ3DLKGBMZLWXY`](https://stellar.expert/explorer/testnet/account/GAYBJQX456YNPMHEME6XL7KKBP6KDNHDOLCKEHP7JIWQ3DLKGBMZLWXY),
  sent one of the deposits below and paid the TTL extensions. Since 2026-12-20 it is also the rehearsal contract's relayer.
- The first two run the same Wasm, sha256
  `1a6f41c743ad256e7332056e47eb78dfd67367abf555ffd31cf02124a0717b33`. The two of [`contracts/sign-first`](../../contracts/sign-first)
  run `25f97547fc774d990a7ff89cf1a5b5534b0d122f28d9cf27929ff1d8cc53ed82`, with the same relayers. That Wasm and both contracts are
  live until ledger 9,011,821 (about 2027-05-23).
- The first Wasm is live until about ledger 8,407,139 (about 2027-04-18) and its two contracts until about ledger 9,449,839 (about
  2027-06-17). Each deposit keeps them alive for at least 30 more days.
- [`deployments/testnet.json`](../../deployments/testnet.json) has every id.

## Deposits

Five archived Circle CCTP V2 transfers from Base Sepolia, each to an address that had no account (`account_created: true`). All went
through the Circle contract, which calls Circle's own testnet forwarder.

| What | Burn (Base Sepolia) | Deposit (Stellar testnet) | Ledger | Result | Files |
|---|---|---|---|---|---|
| Standard, 5 USDC, at today's pricing. Sent by a third relayer account, made by `npm run demo` | [`0x77c0e918…c806`](https://sepolia.basescan.org/tx/0x77c0e918084b3c58ebbe3b91e990a9f2142eb4e80a33d7fca8f65ac4f839c806) | [`a602c122…18f6`](https://stellar.expert/explorer/testnet/tx/a602c122b99b5f69f8f79887d826b082161d9fa59009c222608a722145e918f6) | 6,382,399 | account with 1.6 XLM, USDC trustline, 5.0 USDC in, 0.3190285 USDC to the relayer; the recipient keeps 4.6809715 USDC and 1.6 XLM | [`circle-testnet-flat`](circle-testnet-flat/) |
| Standard, 1 USDC | [`0x2a0a682f…f509`](https://sepolia.basescan.org/tx/0x2a0a682f493c607a0d9804be323bac4c172ef55f2ebd27ad9a4a5a3faf01f509) | [`51c394d2…6ec6`](https://stellar.expert/explorer/testnet/tx/51c394d21d0e987d104255d60321445b5bc4ef99206158e7f66ab0eafd2b6ec6) | 6,335,189 | account with 1.6 XLM, USDC trustline, 1.0 USDC in, 0.05 USDC to the relayer | [`circle-testnet-1`](circle-testnet-1/) |
| 1 USDC, from the page. The browser made the key and signed with it | [`0x1bfe232a…e235`](https://sepolia.basescan.org/tx/0x1bfe232a9795e818dbd26d472e1cb83eab946657ed492a70f5d9e9238e14e235) | [`ec46200d…7e93`](https://stellar.expert/explorer/testnet/tx/ec46200d6793a398dee7769ebf932aee6537596dc992c88788af09879fb07e93) | 6,335,498 | account with 1.6 XLM, USDC trustline, 1.00 USDC in, 0.05 USDC to the relayer | [`circle-testnet-web`](circle-testnet-web/) |
| 1 USDC, sent by a second relayer account, which the recipient's signature names | [`0x17b3b6db…0dbc`](https://sepolia.basescan.org/tx/0x17b3b6db2c2dcab4f81d9450c338a379f9752f955c3068cfe35871c2698f0dbc) | [`69d10e1c…8747`](https://stellar.expert/explorer/testnet/tx/69d10e1c0aad7f310a1a2f0b23702e963154cbe68607c78208607ecbc8168747) | 6,335,841 | account with 1.6 XLM, USDC trustline, 1.0 USDC in, 0.05 USDC to the second relayer | [`circle-testnet-2`](circle-testnet-2/) |
| Fast Transfer, 2 USDC (attestation available within 9 s of the burn block) | [`0xd7565650…fb40`](https://sepolia.basescan.org/tx/0xd756565026a7da00ed3b2de38bc0dbbd79f7c78a7a9e467604599e52dc81fb40) | [`8e372552…322f`](https://stellar.expert/explorer/testnet/tx/8e372552b5c156d692dfc35db9cad36d36bc27a03c95e7d33884f1e5d5a5322f) | 6,337,031 | Circle's Fast fee (0.00026 USDC) taken at mint, 1.99974 USDC in, 0.2538056 USDC to the relayer; the recipient keeps 1.7459344 USDC and 1.6 XLM | [`circle-testnet-fast`](circle-testnet-fast/) |

Together they delivered 9.2769059 USDC out of 10 burned, after the relayers' fees and the Fast fee.

### What the relayer got back

| Deposit | Fronted | Fee | Did the fee cover the XLM? |
|---|---|---|---|
| `a602c122` | 1.6 XLM, worth 0.1776719 USDC at 0.1110449 USD per XLM | 0.3190285 USDC | Yes. 0.1776719 for the XLM, 0.0913566 for the network fee and 0.05 for the service. |
| `51c394d2`, `ec46200d`, `69d10e1c` | 1.6 XLM each | 0.05 USDC each | No. These charged only the service fee. 1.6 XLM was worth about 0.19 USDC that day. |
| `8e372552` | 1.6 XLM, worth 0.1904228 USDC at 0.1190142 USD per XLM | 0.2538056 USDC | Yes. 0.1904228 for the XLM, 0.0133828 for the network fee and 0.05 for the service. |

In `a602c122` the relayer quoted a network fee of 0.8226988 XLM and the ledger charged 0.5872860 XLM. The relayer kept the difference.
Both are far above the deposits of 19 December, because [testnet's storage rent had started to climb](../limits.md#testnet) that morning.

The network-fee part of `8e372552` was about 0.011 USDC too high. It was priced on the network-fee quote then in use, since replaced, and
sent with a raised network-fee ceiling. The ledger charged 0.0140686 XLM. Each `evidence.json` records the fee actually used, and the
[fee policy](../fee-policy.md) has today's formula.

## Signed first, burned afterwards

On 24 December 2026 a recipient signed before any USDC was sent. The hash of that signature went on the ledger as a memo, and three
burns for the address followed. The [folder](circle-testnet-sign-first/) has the files, the times to the second, and what they cannot show.

| What was sent | Transaction | Ledger | Result |
|---|---|---|---|
| The hash of the signature, as a memo | [`1a003554…3d74`](https://stellar.expert/explorer/testnet/tx/1a003554f0ca372315a2390592d340394229bc77728acd974d6f8cfc39793d74) | 6,420,889 | on the ledger 126 s before the first burn |
| A deposit of 0.01 USDC ([burn](https://sepolia.basescan.org/tx/0x2337806b08a7e5d1df773b02c25dd39eabb1b74720409bf658d682c1715fe204)), under the signature | [`c8cb5688…f0dd`](https://stellar.expert/explorer/testnet/tx/c8cb5688fd61e079d37f48c6c0e4ea4c20f89ae802b8a1445eaab5b5b022f0dd) | 6,420,917 | refused by the contract, `ArrivalBelowMinimum` (#112): the signature asks for at least 0.999 |
| 1 USDC ([burn](https://sepolia.basescan.org/tx/0x05d585c1138773f3acf6c0a6a5a1ee5cebddcc5f82445b5f29745ce6d82b0242)), sent by a relayer the signature does not name | [`63540381…3797`](https://stellar.expert/explorer/testnet/tx/63540381788e8d4662476645ee95084e1542cad97920c05afa64423cb4133797) | 6,420,925 | refused by Stellar: Auth InvalidAction |
| The same 1 USDC, sent by the relayer it names | [`de5c1e5a…08b8`](https://stellar.expert/explorer/testnet/tx/de5c1e5aec4701a2407a5f441b162e56b5d3930ad64e4a519c01e9b7dbdd08b8) | 6,420,928 | arrived: account with 1.6 XLM, USDC trustline, 0.9998700 USDC in, 0.2436155 to the relayer; the recipient keeps 0.7562545 USDC and 1.6 XLM |
| Another 1 USDC ([burn](https://sepolia.basescan.org/tx/0x12ddc96488621da4b98c0c8c09209abb0aed7c75df54c09509ec49eadfb2435f)), under the same signature | [`823564f2…3afb`](https://stellar.expert/explorer/testnet/tx/823564f27b307ac005218c823f0df5f6f5eef1a1cf17e3dcb5ac0794b2553afb) | 6,420,936 | refused by the contract, `AlreadySetUp` (#114): the address has its trustline now |
| That last deposit, by Circle's forwarder without Grubstake | [`952a55ae…e5d4`](https://stellar.expert/explorer/testnet/tx/952a55ae97618d0b8ab5d4f5c95a292ca070134da7d925fa6eff2a41e8f3e5d4) | 6,420,938 | arrived in full, 0.9998700 USDC |

A script did the relayer's part in this run, with the relayer service's formula for the fee. The three refusals here come on top of the 13
below. The last one is about the address and comes before the contract looks at the signature. That the network takes a signature only once
is shown by R4 below, on the other contract.

## Ten in a row, signed first

On 24 December 2026, between 20:49 and 20:57 UTC, I made ten one-click deposits in a row in the tab "Sign first". They went through the page
in Chrome, the relayer service and Circle's testnet. A script pressed the buttons. The relayer ran on my machine, with its own test accounts
and test USDC. In five of them the tab was closed as soon as the page said it could be. All ten arrived. The network fee was not charged to the
recipient, as in every one-click Circle deposit. Each new account has 1.6 XLM and the USDC in the last column.

| | Page | Tab after signing | Burn | Delivery | Ledger | USDC kept |
|---|---|---|---|---|---|---|
| 1 | English, 1440 px | open | [`0xeed89148`](https://sepolia.basescan.org/tx/0xeed89148fc3ce0e9ef6ee437dc7f115da6e6b9beebd7892300b9ef79dd323cf4) | [`40fcdade`](https://stellar.expert/explorer/testnet/tx/40fcdadeaabf4ba265ed94de88d7f4f3c9dc031daa4d4717a4e29c083d16a06f) | 6,424,349 | 0.7618808 |
| 2 | Chinese (Taiwan), 1440 px | closed, opened again after 45 s | [`0x8d9ba07b`](https://sepolia.basescan.org/tx/0x8d9ba07b2fb9bb3cf15e66f712d8f13e6f151e357aff19cc84a51da4e8057148) | [`a6484bc8`](https://stellar.expert/explorer/testnet/tx/a6484bc89c379884b3d5765b624dc24cb089d5ec5e27c337c52da604306ae561) | 6,424,355 | 0.7618808 |
| 3 | Spanish, 1440 px | open | [`0x7575e230`](https://sepolia.basescan.org/tx/0x7575e230c12f8a0a815ed1967013555135057e4ae78cf6f105ee6311b374a471) | [`276321b0`](https://stellar.expert/explorer/testnet/tx/276321b0ade5a540748241ea51be9ec6b691c293903a07f1cd0311ecec82efbb) | 6,424,368 | 0.7618808 |
| 4 | Chinese (simplified), 1440 px | closed, opened again after 45 s | [`0x53715561`](https://sepolia.basescan.org/tx/0x53715561169fd1af7e76b0f06a9ae6338d58f7985bdb0fb6aab7df13618ca02e) | [`f4fb83c1`](https://stellar.expert/explorer/testnet/tx/f4fb83c1e5a4c9811fbbdccebaff98845d539c143b3402c31ef4d7b5fcaacaf6) | 6,424,374 | 0.7618808 |
| 5 | Portuguese, 1440 px | open | [`0x1d02d573`](https://sepolia.basescan.org/tx/0x1d02d573e68e42d81d47d7b52ccdd06767f013856817b5aeeaf54982d615cd00) | [`1fff1106`](https://stellar.expert/explorer/testnet/tx/1fff1106166afe3a6319c628a7e350d61d08e4c204aa06d7a9551432c2eaad49) | 6,424,386 | 0.7618808 |
| 6 | English, 390 px | closed, opened again after 45 s | [`0x64ea1a87`](https://sepolia.basescan.org/tx/0x64ea1a87c752a8e19bd0eca69527646d8241bbb260200878fdb0499864cabca9) | [`318bd253`](https://stellar.expert/explorer/testnet/tx/318bd2537e92ccc53cd9adb5c50472c0531c3d6648399685e55b323b9c883b85) | 6,424,392 | 0.7618808 |
| 7 | Chinese (Taiwan), 390 px | open | [`0x1cc8b06e`](https://sepolia.basescan.org/tx/0x1cc8b06ebd2d95a6f1d826d12c5de64d47c63e8f63c71a522f88e4297563023d) | [`ef192595`](https://stellar.expert/explorer/testnet/tx/ef192595aca22f82aef5f884b8989a2df376d49f60e6ecbd5e8ecb49b8259f93) | 6,424,404 | 0.7618808 |
| 8 | Spanish, 390 px | closed, opened again after 45 s | [`0x0923d1c0`](https://sepolia.basescan.org/tx/0x0923d1c0f74c8330771f7b2ed26832bec823697236e77cbf9e1189e9c8ade6e3) | [`5f63c3e9`](https://stellar.expert/explorer/testnet/tx/5f63c3e9bdd6f94f77857cddc473b2a50dfabc24635d1a70430f96d549081cb9) | 6,424,410 | 0.7613226 |
| 9 | Chinese (simplified), 390 px | open | [`0x68b9a7e8`](https://sepolia.basescan.org/tx/0x68b9a7e86130429349d5cdab6d31cee63c23111e9902dcbfb1e960af7042eeaf) | [`11048c84`](https://stellar.expert/explorer/testnet/tx/11048c840b97d7342aeb01af5ff8f721a30dc7085341905def886ce5a6f0bf5c) | 6,424,423 | 0.7613226 |
| 10 | Portuguese, 390 px | closed, opened again after 45 s | [`0xe2e4b2a3`](https://sepolia.basescan.org/tx/0xe2e4b2a3519caeec4b6ffa83904631a0eca837c76852875645dc1f5ec03ab1b1) | [`af2e0245`](https://stellar.expert/explorer/testnet/tx/af2e024512327e2dd833b564d71661fd82f28a61b7cd0144a6cbecd484e6b839) | 6,424,429 | 0.7613226 |

These ten are not in the archive, so `npm run proof` does not check them. The links lead to the public record.

## Refusals

I sent these 13 transactions, all carrying real Circle messages, to be refused. A failed transaction changes no contract state (the submitter
still pays its network fee), so the same message can fail several times and then go through. The step names are the ones the archived files
use.

They are not my only failed transactions. Twelve more used the test token and the mock forwarder, when I tried all but one of these cases
(R4) there first ([list](rehearsal-mock/README.md#refusals)).

| Step | Transaction | Refused by | What it shows |
|---|---|---|---|
| B0: Circle's forwarder called directly, without Grubstake | [`45eb6f0c…ef82`](https://stellar.expert/explorer/testnet/tx/45eb6f0cb19c4f80c27222a1c401021c23a3bcddc2257b29f62d57543ad5ef82), and [`b6fbd7fd…b375`](https://stellar.expert/explorer/testnet/tx/b6fbd7fdbcafcac7e2f52aa5fb9d84fe727cf6bfbe774e8a47836b34ac0bb375) on the first message | Circle's USDC asset contract, #13 "trustline entry is missing", via the forwarder | The plain forward cannot pay an address with no account |
| R1: the relayer submits a 0.10 fee, the recipient signed 0.05 | [`08e25c89…8681`](https://stellar.expert/explorer/testnet/tx/08e25c8912d329d0a66c8376d97d3bd8f75344b76edeeec69625030095a48681), and [`4f11f0d5…156a`](https://stellar.expert/explorer/testnet/tx/4f11f0d59104f6546ed86ca2111693ebfb15d81a9823b9c440e935328a46156a) on the first message | Stellar: Auth InvalidAction in `require_auth_for_args` | The relayer cannot change the fee |
| R2: the signature expired before submission | [`7d780578…7a3e`](https://stellar.expert/explorer/testnet/tx/7d780578c806db9ebe1ac1266a2ab1965fb9681235159b92377faee9d3b27a3e) | Stellar: "signature has expired" | An old signature cannot be used |
| R5: attestation with one byte flipped, honest signature | [`1936934d…cb5c`](https://stellar.expert/explorer/testnet/tx/1936934da25f5a6f0587fb9b7d77d553a9318469b5b93ca25f2180150cd8cb5c) | Circle's MessageTransmitter, SignerNotAttester (#6002) | Circle's attestation check still applies inside the transaction |
| R6: a fee of 1.0000001 signed and submitted for a 1.0 arrival | [`470b3c0b…810d`](https://stellar.expert/explorer/testnet/tx/470b3c0b6bf83441ab2db26d4968c186c60e213bcfe0105490f23e8aed5c810d) | the Grubstake contract, `FeeExceedsArrival` (#107), after Circle minted; everything rolled back | The fee can never exceed what arrived |
| R7: the entry signed by a key that is not the recipient's | [`381574d7…ff00`](https://stellar.expert/explorer/testnet/tx/381574d7c1186567bb066a3dabc2a5758eb20b00a1f334491aeed5818ef0ff00) | Stellar: AuthenticationError (#5) "signer does not belong to account" | Only the recipient's key authorizes |
| R8: `bind` is not the message's nonce | [`40fa026e…151c`](https://stellar.expert/explorer/testnet/tx/40fa026e00f96acdf3b7b4674c5f3627d2cacf017badd4706527d39667b0151c) | the Grubstake contract, `BindMismatch` (#105) | A signature is good for one transfer |
| C6: the deposit, sent by the second relayer | [`69d10e1c…8747`](https://stellar.expert/explorer/testnet/tx/69d10e1c0aad7f310a1a2f0b23702e963154cbe68607c78208607ecbc8168747) | nobody, it arrived | Any relayer the recipient names can deliver it |
| R3: the same message again after C6, freshly signed | [`edad81b8…0773`](https://stellar.expert/explorer/testnet/tx/edad81b89a6fae180555d7dbfd84443955a268fafc01dbc1714b692052300773) | Circle's MessageTransmitter, NonceAlreadyUsed (#6908) | A message can be used once. Circle's replay check does this; the contract keeps no state |
| R4: C6's exact signed entries sent again | [`a8699eda…d123`](https://stellar.expert/explorer/testnet/tx/a8699edad870d1fa77ff7cc11fae2c5b128cb9deed99d8d6e23080c15e72d123) | Stellar: Auth ExistingValue "nonce already exists for address" | A signature can be used once, even inside its window |

The reasons are decoded from the diagnostic events. B0 called Circle's forwarder directly, and every other refusal went through the Circle
contract. R1, R2, R4, R7 and R8 stopped before the forwarder was called.

Three messages were used:

- The first ran B0 and R1 before its deposit, on ledgers 6,335,187 and 6,335,188 ([`circle-testnet-1`](circle-testnet-1/)). Ten seconds passed
  between B0 and the deposit.
- The second ran B0, R1, R2, R5, R6, R7 and R8, then C6 delivered it, then came R3 and R4, on ledgers 6,335,828 to 6,335,844
  ([`circle-testnet-2`](circle-testnet-2/)).
- The 5 USDC message ran B0
  ([`dec4df7e…a370`](https://stellar.expert/explorer/testnet/tx/dec4df7e556ab6459994e90bc595cb0fe27678d4dd80077776d5c30b15a8a370)) and R1
  ([`1d88c204…2268`](https://stellar.expert/explorer/testnet/tx/1d88c2047db9ad62ebbe8fb162ba94e2f38c07ee3937f9f06456864538fb2268), 0.64
  submitted, 0.32 signed) before its deposit, on ledgers 6,382,393 and 6,382,395 ([`circle-testnet-flat`](circle-testnet-flat/)). Thirty
  seconds passed between B0 and the deposit. B0 and R1 were sent by a separate test account,
  [`GC7F6ZPGY7G4UPNM2R7KAELFPZRRXSYULAFHN2TUVGKQUYWDRBUE2FBT`](https://stellar.expert/explorer/testnet/account/GC7F6ZPGY7G4UPNM2R7KAELFPZRRXSYULAFHN2TUVGKQUYWDRBUE2FBT),
  and for R1 the recipient signed a fee of exactly 0.32 to that account. The deposit was sent by the relayer
  [`GCRF44GO4TXMYKHINMHLDJQYZU64W6V4RDKVKGFLFZDRJ7XOZRBBBSUY`](https://stellar.expert/explorer/testnet/account/GCRF44GO4TXMYKHINMHLDJQYZU64W6V4RDKVKGFLFZDRJ7XOZRBBBSUY)
  on a new signature for its own quote.

## Rehearsal (test token and mock forwarder, not Circle)

The page in a browser made this one on 19 December,
[`6a836081…7f8c`](https://stellar.expert/explorer/testnet/tx/6a836081cd7206040d6d9ce7007c4d84f096c1b1aac7fe763854ae3379dc7f8c)
(ledger 6,338,970). It created the account with 1.6 XLM, opened a TESTUSD trustline, credited 5 TESTUSD and took a fee of 0.2944253 TESTUSD,
with the network cost measured in the tab. That fee used the policy of that day ([worked through here](../fee-policy.md#earlier-policies)).

Since 2026-12-20 the rehearsal contract has its own relayer account, `GAYBJQ…LWXY`. One of its deposits is
[`b46a9d63…dbd6`](https://stellar.expert/explorer/testnet/tx/b46a9d6399214958a61faaadb01bb5935d87cddff92d96a2def3b460ab59dbd6)
(ledger 6,344,718), sent through the relayer service with the page's own flow.

[`rehearsal-mock/`](rehearsal-mock/README.md) has screenshots and more rehearsals.

## Decode a failure yourself

```sh
node scripts/probe/why-failed.mjs <hash>
```

It asks the testnet RPC first. The RPC keeps a transaction for 7 days, so those of 19 December are gone around 2026-12-26 and those of 22
December around 2026-12-29. For a transaction it no longer has, or when it cannot be reached, the script reads the file archived here. Its
output says which of the two it used.

`npm run proof` prints the reason for each of the 13 refusals too, and recomputes the fee of `a602c122`. The XLM price, the quoted network
fee and the recipient's limits in that calculation come from [my own record of the run](circle-testnet-flat/evidence.json), because the
ledger does not hold them.

To decode the events with Stellar's own tool instead, take them from the archived file, where they are `rpc.diagnosticEventsXdr`:

```sh
stellar xdr decode --type DiagnosticEvent --input single-base64 \
  $(node -p 'require("./docs/evidence/<folder>/tx-<hash>.json").rpc.diagnosticEventsXdr.join(" ")')
```
