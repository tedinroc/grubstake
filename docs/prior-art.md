# Earlier ideas and similar projects

Parts of Grubstake were proposed or built by others first. This page says who did what, read from public code and pages on
24 December 2026 (UTC). Links go to the commit I read.

## What came first

**A wrapper that also opens the trustline.** Elliot Voris's [`stellar-cctp-demo`](https://github.com/ElliotFriend/stellar-cctp-demo) has a
contract that calls Circle's forwarder.
[Its talk notes of 7 August 2026](https://github.com/ElliotFriend/stellar-cctp-demo/blob/4419e81c1c68181a815bfbdf44dc7ef6308c8a8f/docs/eng-talk/qa.md#could-the-wrapper-also-add-the-trustline)
propose the next step, one invocation that runs `usdc.trust(...)` and `mint_and_forward` together, so that a brand-new account needs no
setup before a transfer arrives. The notes say it was not built yet, and I found no `trust` call in the contract at the
[newest commit](https://github.com/ElliotFriend/stellar-cctp-demo/tree/e4f0ca6ff545e106d53473dafc873d418e5e511c), of 16 October. The
[Stellar developer meeting of 30 July 2026](https://developers.stellar.org/meetings/2026/07/30) has the same step on its roadmap for that
demo: make sure the destination `G...` address has a trustline before the mint. That is the core of what `land` does.

**An account, its trustlines and a payment in one call.** Kaan Kacar's
[`yardstick-demo`](https://github.com/kaankacar/yardstick-demo/blob/ddd3dc26b998982596dfd22afdcb278df97aceeb/contracts/onboard_swap/src/lib.rs),
from 7 May 2026, shows CAP-73 the day after it reached mainnet. Its `onboard` sends 1 XLM, which creates a missing account, opens two
trustlines and pays starter tokens. It asks for the new user's authorization first. The
[testnet run its README links](https://stellar.expert/explorer/testnet/tx/761b0892086c464c65cf28a8cd4730c5be7457739651e445039dfed925b52ad7)
used an account that already existed, so it shows the trustlines and the payment. The tokens are the project's own, and CCTP is not
involved.

**Someone else opening a trustline for you.**
[SEP-61](https://github.com/stellar/stellar-protocol/blob/7a59fafa2e2a3efc3119a4b42cae7d15aa37e330/ecosystem/sep-0061.md), a draft from 4
June 2026, describes how an exchange or wallet can bring a user into an asset with at most one signature. It says that CAP-73's `trust`
cannot bring in a new account with no XLM, because that account has no reserve to pay, and uses a sponsored classic transaction for it.
In Grubstake the relayer's XLM opens the account first, in the same call. `yardstick-demo`, above, does that too.
[`authline`](https://github.com/theahaco/authline/blob/c1cf46e74629713cbcda306c9b47fd690c67ba13/contracts/trustline-onboard/src/lib.rs)
implements the draft. Its contract opens a trustline with CAP-73 for an account that exists, and delivers no payment. New accounts go
through a classic sponsored transaction. For a user who is not ready, its
[SDK](https://github.com/theahaco/authline/blob/c1cf46e74629713cbcda306c9b47fd690c67ba13/packages/authline-sdk/src/claimable.ts) sends a
claimable balance, and one classic transaction opens the trustline and claims it.

**The same service in two transactions.**
[`cctpgate`](https://github.com/Foreveranka/cctpgate/tree/2d0d8a9cfa9001cabc2e4a58b114e110daf7f15e), from August 2026, is the earliest
project I know of that sends CCTP USDC to a Stellar address with no account and lets the deposit pay for the setup. It takes its fee on
the source chain, before the burn. On 22 August it
[created an account with a trustline](https://stellar.expert/explorer/testnet/tx/117e924ea2c63900be5a6e5e46caf1e2f72a1db57ed8016ec5df91dc189b192b)
and 40 seconds later the recipient
[took the delivery](https://stellar.expert/explorer/testnet/tx/d3d957058e9c798e4643107026bdb9b20498957ca0e4606e6ad283483c4b3c76) in a
second transaction.

## What Grubstake adds

- The account is created in the same transaction that delivers Circle's USDC. If the delivery fails, there is no account to clean up.
- The relayer is repaid from the deposit in that transaction, after Circle's mint.
- The recipient's one signature covers the relayer, the Circle message, the fee and the XLM. The contract checks it right after the XLM
  creates the account, because it cannot be checked before. With the [second contract](how-it-works.md#signing-first) the recipient can
  sign before the burn. That signature covers the least that must arrive in place of the message.
- The burn is the one Circle documents for its Stellar forwarder, so nothing on the source chain has to know about Grubstake.
- It has been run on testnet with real Circle messages, to addresses that had no account before the delivery
  ([evidence](evidence/README.md#deposits)).

As of 24 December 2026 I have found no other code that creates the recipient's account and trustline inside the transaction that calls
Circle's forwarder.

## Project by project

| Project | What it does | How Grubstake differs |
|---|---|---|
| Circle's `CctpForwarder` ([`circlefin/stellar-cctp`](https://github.com/circlefin/stellar-cctp/tree/45746f2c803198bc6cd586475eb3c925f12bb488)) | Circle's Stellar contract. `mint_and_forward` receives a CCTP V2 message, Circle mints the USDC to the forwarder, and the forwarder sends it on to the recipient named in the hook data. It pays contract (`C...`) addresses and `G...` accounts that already have a USDC trustline. | `land` calls this forwarder, in the same transaction that first creates the account and opens the trustline. |
| Portico ([`Techkeyy/portico`](https://github.com/Techkeyy/portico/tree/a9c63cc13993246732f6d4b8bfe9eb13e767f309)) | Its own contract on Circle's MessageTransmitter, which does not use the forwarder. The [delivery transaction](https://github.com/Techkeyy/portico/blob/23a05e5aa83129cf07e2946c38a91649d0dce49e/contracts/portico/src/lib.rs#L238) sends a missing recipient 2 XLM, which creates the account, and charges its price to the deposit. The contract holds the USDC. The recipient then signs `claim`, a second transaction that opens the trustline with CAP-73 and pays out. An unclaimed payment goes back to the sender on its source chain. It takes payments from four source chains on testnet. | This is the closest one on chain, because there too the delivery creates the account and the deposit pays for it. Grubstake opens the trustline and delivers in the same transaction, through Circle's forwarder, and its contract never holds the money. Portico does not need the recipient when the money arrives, and can return it. Grubstake cannot deliver without their signature, which they give after the burn or [before it](how-it-works.md#signing-first), and it cannot return the money. |
| cctpgate ([`Foreveranka/cctpgate`](https://github.com/Foreveranka/cctpgate/tree/2d0d8a9cfa9001cabc2e4a58b114e110daf7f15e)) | Described above. A contract on Avalanche takes a setup charge and a service fee, then burns the rest. A watcher opens the account and trustline in a classic transaction, and the delivery is a second one. | Grubstake uses one transaction and an ordinary burn, and is repaid from what arrives. In cctpgate the wallet knows the whole price before the burn. |
| ArriveSafe ([`Anekenonso/ArriveSafe`](https://github.com/Anekenonso/ArriveSafe/tree/d143b41354adc076330d7f66d37db4cedb88ebc15b7f998a2fd761a43ec5cb48)) | Published on 23 December 2026, for MetaMask users on mainnet. A sponsor opens the account and trustline in one classic transaction that the recipient signs once, and a relayer then calls Circle's forwarder in another. Its README says the mainnet run is still to come. | There the sponsor pays and keeps the reserves locked. With Grubstake the deposit pays, in one transaction. |
| PinkBunny ([`Ari-o12code/pinkbunny`](https://github.com/Ari-o12code/pinkbunny/tree/315f69508a6eaf162b022b0c414427c0869e336a)) | A [classic sponsored transaction](https://github.com/Ari-o12code/pinkbunny/blob/55585893f78fa2f9c889da02f623549961889ca5/packages/core/src/sponsor.ts#L7-L19) opens a zero-XLM account with its trustline. A relayer then pays for a separate `mint_and_forward`. | Grubstake uses one transaction instead of two, and the relayer is repaid from the arrival. |
| First Claim ([`imagine2do/first-claim-stellar`](https://github.com/imagine2do/first-claim-stellar/tree/9b6236e788ff10897da678ff67cc3aae0b128140)) | A router contract opens a trustline with CAP-73 and pays out a claim in one invocation. An operator can add up to 0.5 XLM. The payout is the project's own test asset. The recipient's account must already exist, because it authorizes the call first. | Grubstake uses CAP-73 the same way, in a single invocation. It also creates the account, so the authorization has to come after the XLM transfer, and the payout is Circle's mint. |
| Onderhaus ([`ASCTP/onderhaus`](https://github.com/ASCTP/onderhaus/tree/f835a8f420daf1ecdac3e175cfc8963ee1e4adfa)) | A settlement contract that is itself the mint recipient. Any relayer can deliver, and is paid on chain out of the USDC. The recipient needs an account and a trustline first. | Grubstake also pays its relayer from the arrival. It creates the account and trustline, and uses Circle's forwarder as the mint recipient. |
| Skyhook ([`rakinghiyat/skyhook-cctp`](https://github.com/rakinghiyat/skyhook-cctp/tree/3327edfa4a2b466633bb19b5a4fe408e3463a433)) | Receives from Circle's forwarder itself, then runs an instruction from the end of the hook data, such as a deposit into a vault. If the recipient cannot receive yet, the contract holds the money for a later claim. | Grubstake makes the recipient able to receive instead of holding the money. |
| Cuota ([`Jacksonx28/cuota`](https://github.com/Jacksonx28/cuota/tree/c705698be7a0827fb770ed9032586df909923518)) | An adapter calls Circle's real testnet forwarder and moves the arrival into an escrow pool. The beneficiary's account and trustline are created later, at claim time, in a separate sponsored (CAP-33) classic transaction. | The USDC goes straight into the recipient's new account, in the same transaction. |
| ClearRail ([`NunaLabsDev/clearrail`](https://github.com/NunaLabsDev/clearrail/tree/a8f0b123de386c8150dc91b861840b55b1ca820e)) | Its own router on Circle's MessageTransmitter ([`receive_message`](https://github.com/NunaLabsDev/clearrail/blob/a8f0b123de386c8150dc91b861840b55b1ca820e/contracts/clearrail/src/lib.rs#L320-L337)), not on the forwarder. The relayer's fee is taken from the arrival. Accounts that are ready are paid directly. A payment to a `G...` address without a trustline is held in escrow (`ClaimableCredit`). | Grubstake also takes its fee from the arrival. It creates the account and trustline instead of holding the funds. |
| Rillo ([`Boluson-sei/rillo`](https://github.com/Boluson-sei/rillo/tree/49ea677e457a8cd844a278461c09c70e9e960855)) | `settle_cctp` wraps Circle's forwarder and, in one call, pays the seller, Rillo's fee and an optional referral share. The seller must already have a USDC trustline. | Grubstake is also a contract around `mint_and_forward`, but it creates the account and trustline inside the call. |
| StellarRoute ([`StellarRoute/StellarRoute`](https://github.com/StellarRoute/StellarRoute/tree/63fa36d55b82ec2bc64eba3dec759c830a759875)) | An off-chain builder, older than Grubstake. It looks for the recipient's trustline, adds a `changeTrust` if it is missing, then calls `mint_and_forward`, in separate transactions. The account must already exist. | Grubstake uses one transaction, and the account need not exist. |
| OneStroke ([`FredericAtlan/onestroke`](https://github.com/FredericAtlan/onestroke/tree/c415ac5fec08e5637d7c85560a2d3c9b5841f3d7)) | A funded manager account creates guest accounts and their trustline in a classic transaction before the burn. The mint is forwarded afterwards. | With Grubstake nothing is set up or funded before the burn. The relayer is repaid from the arrival in the same transaction. |
| sendstables ([Base to Stellar](https://sendstables.com/swap/base-to-stellar)) | A wallet product. The first move into the user's own Stellar wallet adds a one-time setup cost to that transfer's fee: 1.5 XLM of reserves and the network fee. Any other `G...` address must already be active with a USDC trustline. I read only its page, on 22 December, and did not check how it settles on chain. | sendstables also charges setup to the first transfer, but as a service for its own wallet. Grubstake is an open contract that any wallet or relayer can use. |

There are two other ways around the problem. CAP-33 sponsorship can make onboarding free to a recipient. Contract (`C...`) smart
accounts can hold tokens without a classic trustline, and the forwarder pays them directly. The README says
[when each is the better choice](../README.md#when-to-use-it).

## Where I looked

The statement that I found no other such code rests on:

- about 20 searches of public code on GitHub on 24 December 2026, for the forwarder's name and its `mint_and_forward` function, alone and
  together with `trust`, `StellarAssetClient` and account creation, and repository searches for CCTP on Stellar;
- the code those searches named. I searched the matching files of 106 repositories that mention Circle's forwarder or CCTP on Stellar, and
  the whole source of 36. The one file I found with both `mint_and_forward` and a `trust` call, in
  [`tsuna`](https://github.com/CHAAIISE/tsuna/blob/fe25151c2d8b422188ad8726183132d8480b0e1d/web/lib/cctp/stellar.ts), makes them in
  separate transactions, for an account that already exists;
- the projects in the table, at the commits it links.

GitHub's code search covers only public repositories, and only the default branch. So this is not proof that there is none. If I missed
one, please open an issue and I will add it.
