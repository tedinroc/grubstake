# Prior art

Others work on the same gap, and Grubstake builds on Circle's own contract. This page says what each project
does, as read from its public code or pages. All were read or read again on 2026-12-22 (UTC).

| Project | What it does when CCTP USDC arrives | How Grubstake differs |
|---|---|---|
| Circle's `CctpForwarder` ([`circlefin/stellar-cctp`](https://github.com/circlefin/stellar-cctp)) | Circle's Stellar contract. `mint_and_forward` receives a CCTP V2 message, Circle mints the USDC to the forwarder, and the forwarder sends it on to the recipient named in the hook data. It pays contract (`C...`) addresses and `G...` accounts that already have a USDC trustline. | Grubstake does not replace it. `land` calls the same forwarder, inside the same transaction that first creates the account and opens the trustline. |
| Cuota ([`Jacksonx28/cuota`](https://github.com/Jacksonx28/cuota)) | An adapter calls Circle's real testnet forwarder and moves the arrival into an escrow pool. The beneficiary's account and trustline are created later, at claim time, in a separate sponsored (CAP-33) classic transaction. | No escrow and no second transaction. The USDC goes straight into the recipient's new account. |
| ClearRail ([`NunaLabsDev/clearrail`](https://github.com/NunaLabsDev/clearrail)) | Its own router on Circle's MessageTransmitter ([`receive_message`](https://github.com/NunaLabsDev/clearrail/blob/a8f0b123de386c8150dc91b861840b55b1ca820e/contracts/clearrail/src/lib.rs#L320-L337)), not on the forwarder. The relayer's fee is taken from the arrival. Accounts that are ready are paid directly. A payment to a `G...` address without a trustline is held in escrow (`ClaimableCredit`). | Same idea of a fee from the arrival. Grubstake creates the account and trustline instead of holding the funds. |
| Rillo ([`Boluson-sei/rillo`](https://github.com/Boluson-sei/rillo)) | `settle_cctp` wraps Circle's forwarder and, in one call, pays the seller, Rillo's fee and an optional referral share. The seller must already have a USDC trustline. | The same pattern of a contract around `mint_and_forward`. Grubstake's recipient needs no account or trustline beforehand: both are created inside the call. |
| Portico ([`Techkeyy/portico`](https://github.com/Techkeyy/portico)) | Its own contract on Circle's MessageTransmitter, not on the forwarder. The [delivery transaction](https://github.com/Techkeyy/portico/blob/23a05e5aa83129cf07e2946c38a91649d0dce49e/contracts/portico/src/lib.rs#L238) sends a missing recipient 2 XLM, which creates the account, and charges its price to the deposit. The contract holds the USDC. The recipient then signs `claim`, a second transaction that opens the trustline with CAP-73 and pays out. An unclaimed payment goes back to the sender on its source chain. | The nearest in purpose: there too the deposit pays for the account. Grubstake opens the trustline and delivers in the same transaction, through Circle's forwarder, and its contract never holds the money. Portico does not need the recipient when the money lands, and can return it. Grubstake needs their signature to land at all. |
| StellarRoute ([`StellarRoute/StellarRoute`](https://github.com/StellarRoute/StellarRoute)) | Earlier work: an off-chain builder that looks for the recipient's trustline, adds a `changeTrust` if it is missing, then calls `mint_and_forward`, in separate transactions. The account must already exist. | One transaction, and the account need not exist. |
| OneStroke ([`FredericAtlan/onestroke`](https://github.com/FredericAtlan/onestroke)) | A funded manager account creates guest accounts and their trustline in a classic transaction before the burn. The mint is forwarded afterwards. | Nothing is set up or funded before the burn. The relayer's XLM advance is repaid from the arrival in the same transaction. |
| First Claim ([`imagine2do/first-claim-stellar`](https://github.com/imagine2do/first-claim-stellar)) | A router contract opens a trustline with CAP-73 and pays out a claim in one invocation. An operator can add up to 0.5 XLM. The payout is the project's own test asset, not CCTP. The recipient's account must already exist, because it authorizes the call first. | The same single-invocation use of CAP-73. Grubstake also creates the account, so the authorization has to come after the XLM transfer, and the payout is Circle's mint. |
| PinkBunny ([`Ari-o12code/pinkbunny`](https://github.com/Ari-o12code/pinkbunny)) | A [classic sponsored transaction](https://github.com/Ari-o12code/pinkbunny/blob/55585893f78fa2f9c889da02f623549961889ca5/packages/core/src/sponsor.ts#L7-L19) opens a zero-XLM account with its trustline. A relayer then pays for a separate `mint_and_forward`. | One transaction instead of two, and the relayer is repaid from the arrival. |
| sendstables ([Base to Stellar](https://sendstables.com/swap/base-to-stellar)) | A wallet product. The first move into the user's own Stellar wallet adds a one-time setup cost to that transfer's fee: 1.5 XLM of reserves and the network fee. Any other `G...` address must already be active with a USDC trustline. We read its page only and did not check how it settles on chain. | The same idea of charging setup to the first transfer, as a service for its own wallet. Grubstake is an open contract that any wallet or relayer can use. |

Other projects avoid the problem altogether. CAP-33 sponsorship can make onboarding free to a recipient. Contract
(`C...`) smart accounts can hold tokens without a classic trustline, and the forwarder pays them directly.

## What we did not find

**As of 2026-12-22 (UTC) we found no other code that creates the recipient's account and trustline inside the
transaction that calls Circle's forwarder.**

What that rests on:

- a search on 2026-12-19 of public GitHub repositories created after 2026-12-13 that match CCTP, Stellar and
  account-onboarding search terms, plus a watch list of related repositories;
- on 2026-12-22, the public source of Cuota, ClearRail, Rillo, Portico, StellarRoute, OneStroke, First Claim and
  PinkBunny. Only First Claim and Portico call the asset contract's `trust`, and neither calls `mint_and_forward`.

It is not proof that none exists. If we missed one, please open an issue and we will credit it here.
