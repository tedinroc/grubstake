# Fee policy

**A landing costs a flat 0.05 USDC, plus the XLM advance at its market price and the network fee as quoted.** There is no
percentage. The recipient signs the exact fee before anything is sent.

Three things are easy to mix up, so the page and this document always show them apart:

| | What it is | In the example below |
|---|---|---|
| **USDC you keep** | the arrival minus the fee | 24.7699808 USDC of 25 |
| **XLM you keep** | the advance, now in your own account | 1.6 XLM |
| **What it cost you** | the service fee and the network fee | 0.0521992 USDC |

The 1.6 XLM is not a deduction. The fee pays for it in USDC and the recipient keeps it as XLM: 1.5 XLM is the
account's minimum balance and 0.1 XLM can be spent.

## The formula

The relayer publishes its policy at `GET /api/config`, and the page recomputes every line before the recipient
signs. In USDC, 7 decimals (`quoteFee` in [`packages/sdk/src/quote.mjs`](../packages/sdk/src/quote.mjs)):

```
fee = ceil(xlmAdvance x price)          what the XLM advance is worth
    + ceil(networkFee x price)          what the network fee is worth
    + 0.05                              the service fee
```

- `price` is XLM in USD: the midpoint of the Stellar mainnet order book XLM/USDC (Circle's USDC), read-only, cached
  5 minutes. `XLM_USD` overrides it. A labelled fallback is used when the book cannot be read.
- Costs round up.
- The network fee is a quote with headroom, about 1.25 x what recent landings declared. The relayer never sends a landing
  that costs more than its quote. The ledger usually charges less than a landing declares, so the quote ends up well above
  the charge, and the relayer keeps the difference. Three landings compared:

  | Landing | Quoted, XLM | Charged, XLM | Quote above charge |
  |---|---:|---:|---:|
  | [`6a836081`](https://stellar.expert/explorer/testnet/tx/6a836081cd7206040d6d9ce7007c4d84f096c1b1aac7fe763854ae3379dc7f8c), rehearsal, 19 December | 0.0170640 | 0.0117802 | 45% |
  | [`a602c122`](https://stellar.expert/explorer/testnet/tx/a602c122b99b5f69f8f79887d826b082161d9fa59009c222608a722145e918f6), Circle, 22 December | 0.8226988 | 0.5872860 | 40% |
  | [`93d0f186`](https://stellar.expert/explorer/testnet/tx/93d0f186c4719c9a8c9310a53332b9fca196ae25d6c18ff78d26b2248ad74749), rehearsal, 22 December | 1.6640696 | 1.1217745 | 48% |

  At ordinary testnet costs that difference is a fraction of a cent. While testnet's rent is high it can exceed the 0.05.
- When the fee would exceed the arrival, the landing is refused (`ArrivalTooSmall`, with the least amount that must
  arrive). The fee is never capped.

**When the relayer pays the network fee.** One kind of landing leaves the middle line out: a transfer the relayer burned from
[its own practice wallet](how-it-works.md#a-real-circle-transfer-in-one-click). Its terms say `networkFeeCovered: true`, and

```
fee = ceil(xlmAdvance x price) + 0.05
```

The network fee is still quoted, checked against the page's own measurement and shown, as what the relayer pays. If it rises after
the quote, the fee stays the same. The page accepts these terms only with exactly this fee, so the flag can only lower
what a recipient signs. Every other landing pays the fee above.

### Example

At 0.1111375 USD per XLM and a network fee of 197,879 stroops, read on Stellar testnet on 2026-12-21 at 15:42 UTC,
for a new account:

| Arrives | 1.6 XLM advance | Network fee | Service fee | Fee signed | USDC kept | XLM kept |
|---:|---:|---:|---:|---:|---:|---:|
| 25 | 0.1778200 | 0.0021992 | 0.05 | 0.2300192 | 24.7699808 | 1.6 |
| 100 | 0.1778200 | 0.0021992 | 0.05 | 0.2300192 | 99.7699808 | 1.6 |

The fee is the same for any amount. At those prices more than 0.2300192 USDC must arrive, or nothing would be left. An
account that already exists usually needs a smaller advance or none, and then its fee is lower.

This is a testnet network fee. It is not a mainnet price, and testnet's own cost
[can change quickly](limits.md#known-limits).

## Earlier policies

The Circle landing of 22 December (`a602c122`) uses the policy above. Receipts keep the policy they were made under. Each `evidence.json` in [`docs/evidence`](evidence/README.md) records
the fee actually used.

- **The first three Circle landings** charged a flat 0.05 and did not recover the advance.
- **The Fast Circle landing** (`8e372552`) covered the advance, the network fee and 0.05. Its network-fee quote has
  since been replaced and was about 0.011 USDC too high.
- **Until 2026-12-22** the service fee was `max(0.05, floor(2% x arrival))`. The rehearsal landing
  [`6a836081…7f8c`](https://stellar.expert/explorer/testnet/tx/6a836081cd7206040d6d9ce7007c4d84f096c1b1aac7fe763854ae3379dc7f8c)
  was priced that way: arrival 5 TESTUSD, price 0.1202335, advance 1.6 XLM = 0.1923736, network fee as quoted
  (170,640 stroops) = 0.0020517, service fee max(0.05, 0.1) = 0.1. The fee was 0.2944253, and the recipient kept
  4.7055747 TESTUSD and the 1.6 XLM.

## How the network fee is settled

The relayer cannot know the exact network fee before the recipient has signed, so it quotes one and the page checks
it. The parameters are published at `GET /api/config`.

1. **The relayer quotes.** The quote is the highest of three figures: the floor (0.015 XLM on testnet), 1.25 x the
   upper median of what its own recent landings declared, and an eighth of what this landing's recording simulation
   estimates. It is never above that estimate. "Recent" means its last 10 landings on that contract from the same
   source chain within 6 hours. With fewer than three of those, it uses the lower of their median and the median of all
   its recent landings on the contract. With none, it uses that contract-wide median. The eighth is there because the network's rent rate can multiply within minutes,
   faster than past landings show.
2. **The page measures.** Before releasing the entry to the relayer, the page builds the same landing transaction and
   runs its own enforcing simulation on the public testnet RPC. The quote is checked against that measurement, not
   against anything the relayer reports.
3. **If the quote is too high**, the entry is withheld from the relayer. The relayer re-quotes lower on the tab's
   measurement (1.25 x the measured resource fee, plus the inclusion fee and padding, once per landing). The page then
   signs the lower terms after a notice. If anything but the price changed, a reviewed landing asks for approval again.
4. **If the network asks more than the quote** when the relayer submits, nothing is sent. The relayer re-quotes on
   what the network asked for this landing: 1.25 x that resource fee, plus the inclusion fee and padding. That is
   capped by the simulation estimate. It is lowered to the history ceiling (what a page checking the relayer's
   public landings accepts) when that still covers the ask. It never uses the recent cost, and it keeps the XLM price
   of the terms already signed. The page measures the landing again and asks the recipient to sign the new terms only
   if they are within 1.5 x that fresh measurement. When the relayer pays the network fee, the recipient's fee stays as
   it was, so there is nothing to ask: the page makes the same checks, says what changed and signs the new terms.

   If they are above it, the page's own node reads the landing lower than the relayer's did. Unless this landing was
   already re-quoted lower, the relayer re-quotes on the fresh measurement as in step 3, and the page signs those
   terms, asking first whenever the total rises. Otherwise it refuses without asking. If the
   measurement cannot be repeated (the public RPC unreachable or refusing), the cap of the signing measurement stands,
   and the question says so.
5. **Number of signatures.** A landing usually takes one. When network costs move between the quote and the
   submission the page signs again, at most four signatures in all: one lower re-quote and two upward ones. A re-quote
   taken lower on a fresh measurement counts as one of each and needs one signature. If the new terms do not pass the
   checks, nothing is sent.
6. **The tab's measurement is its own word.** A client that gives one too low only chooses a network fee between what
   the network asks and the honest quote. The relayer still never sends a transaction above its quote, so it stays
   covered, and the landing is re-quoted upward at submit if the network asks more. Nothing a re-quote is priced on
   enters the relayer's cost history. Only landed transactions do.

If the network asks more than a Stellar transaction can declare at all (429.4967295 XLM), the landing is refused
(`NetworkFeeTooHigh`).

## What the page checks before it releases a signature

In [`packages/sdk/src/page.mjs`](../packages/sdk/src/page.mjs) and
[`packages/sdk/src/wallet.mjs`](../packages/sdk/src/wallet.mjs):

- **The receipt.** The first Circle quote needs a review. The tab checks the message amount, the fee components, the
  net and the expiry. It requires that something is left, and applies every limit in each round, the first quote
  included. A wallet can set the least it must keep, the most the fee may be, and the fee as a share of what arrived
  after Circle's own fee. A displayed share rounds up to a whole basis point. Comparisons use exact integers. The
  rehearsal turns review on when asked, or when a limit is entered. These are wallet checks, not contract checks.
- **The config** must match the pinned deployment: relayer, both contracts, tokens, forwarders and network
  (`ConfigMismatch`).
- **The message.** The page parses it itself. A rehearsal message must be exactly the layout for this address and the
  amount the tab asked for (`NotCanonical`).
- **The fee.** It is recomputed from the published formula. The page refuses a service fee above the published one, a
  fee above the arrival, or an XLM advance larger than any account needs (`FeeNotPublished`, `PolicyAbovePublished`,
  `FeeAboveArrival`, `AdvanceTooLarge`).
- **The XLM price.** The page reads the mainnet order book itself and will not sign when the relayer's price is more
  than 5% above it (`PriceAboveMarket`). If the book cannot be read it says the price was not checked.
- **The network fee.** The page simulates the signed landing on the public testnet RPC. It does not release the
  signature for a quoted network fee above max(floor, ceil(1.5 x measured resource fee) + 100 + 223), or for a landing
  that would fail (`LandingWouldFail`). Only when that RPC cannot be reached (a lost connection is tried once more)
  does it fall back: to the same cap on its own earlier measurement of this landing when it has one, otherwise to a cap
  from the relayer's public landings. It says so, also when it asks about a re-quote.
- **The time.** The signature window must be 6 to 200 ledgers from the latest ledger the page reads itself
  (`WindowTooShort`, `ValidTooLong`).

## Rehearsal amount

The visitor chooses it, from 0.10 to 1,000 TESTUSD. The field starts at **100 TESTUSD**, free test tokens. That covers
a landing even if testnet's network fee rises to several hundred XLM.

The page still checks that 100 is enough. It works this out in the tab (`rehearsalDefaultAmount` in
`packages/sdk/src/page.mjs`) from the rehearsal relayer's last 10 landings on the rehearsal contract, read from public
Horizon, and the fee policy and XLM price in the relayer's `/api/config`:

```
networkFee = max(floor, ceil(1.25 x highest max_fee of those landings))
need       = the least arrival the formula above accepts, with a 1.6 XLM advance (an address with no account)
default    = ceil(2 x need / 5) x 5 TESTUSD, at least 100, at most the relayer's maximum (1,000)
```

- On 2026-12-21 (03:06 UTC) a landing needed about 0.24 TESTUSD.
- The factor two is there because testnet costs can rise by the hour, and the landings the estimate rests on can be
  hours old.
- The network-fee line comes from landings only. The relayer's own quote uses the median, not the highest, and also
  looks at this landing's simulation.
- The tab starts the Horizon read with the page, beside the config. A first click before it answers waits at most 3 s
  (the status says it is checking current costs), then asks for the field's amount.
- An amount the visitor typed is never replaced. The field is not changed while the cursor is in it: the default goes
  in when the cursor leaves the untouched field, or with the send.
- Without those landings, a price or the config's numbers (Horizon unreachable, or a config the page does not trust)
  the field keeps 100.
- If costs have still outrun the amount, the landing is refused before anything is sent (`ArrivalTooSmall`). This
  usually happens at the re-quote after the visitor's first signature, which is never sent. The page says how much
  must arrive and offers that amount in one click.

**The keeper.** On the public demo, after 2.5 hours without a landing on the rehearsal contract, the relayer lands one
test-token rehearsal of its own (`apps/relayer/keeper.mjs`). So its rehearsal quotes and the page's suggested amount
follow current testnet costs. These landings use the test token, the mock forwarder and a throwaway recipient key made
for each one and never kept. They go through the relayer's own API as the page sends them, wait while anyone else is
landing, and appear in the rehearsal relayer's history like any other landing.

`node scripts/testnet-health.mjs` gives the newest landing's age and warns while the default is less than twice what a
landing needs now. It also warns when the newest rehearsal landing is older than 4 hours: the keeper is then not
running or not landing (failing, waiting after a failure, or held back). `deploy/cloudflare/check.mjs --ops` shows
which.
