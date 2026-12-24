use soroban_sdk::contracterror;

/// Every refusal this contract decides itself. The host refuses a bad, used or
/// expired signature with `Error(Auth, ..)`, and a `G...` address with a wrong
/// checksum with `Error(Value, InvalidInput)`. The asset contracts refuse with codes
/// 1 to 15, for example 14 when the advance does not cover the account's reserve.
/// Circle's forwarder refuses with its own codes (7300-7318, 6000+).
/// Numbers 101 to 109 mean the same as in the `gangway` contract, whose message
/// parser this contract shares. 105, 110 and 111 are not used here.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The message is too short, or its hook does not hold a 56-character `G...` strkey.
    BadMessage = 101,
    /// The hook's version field is not 0 (the only layout Circle's forwarder accepts).
    BadHookVersion = 102,
    /// The recipient is a contract (`C...`). Circle's forwarder already pays it
    /// without any trustline, so there is nothing to set up.
    NotNeeded = 103,
    /// The recipient is a muxed `M...` address. `trust()` has no muxed form.
    MuxedNotSupported = 104,
    /// `fee` or `xlm` is negative.
    NegativeAmount = 106,
    /// Never returned by this contract. `min_arrival` is above `fee`, so an arrival
    /// smaller than the fee is refused as `ArrivalBelowMinimum`. The number is
    /// listed so that it keeps the meaning it has in `gangway`.
    FeeExceedsArrival = 107,
    /// The recipient account does not exist and `xlm` is 0, so nobody would create it.
    AdvanceRequired = 108,
    /// Circle's forwarder credited nothing to the recipient, so the relayer's
    /// advance would buy nothing.
    NothingArrived = 109,
    /// The USDC that arrived is less than the `min_arrival` the recipient signed.
    /// Everything is undone and the signature stays unused.
    ArrivalBelowMinimum = 112,
    /// `min_arrival` is not above `fee`, so the recipient could be left with nothing.
    MinimumNotAboveFee = 113,
    /// The recipient already has a USDC trustline, so Circle's forwarder can pay it
    /// without a relayer, unless Circle has frozen that trustline. Every delivery
    /// leaves a trustline behind. While it is there, no other signature of the same
    /// recipient can be used.
    AlreadySetUp = 114,
}
