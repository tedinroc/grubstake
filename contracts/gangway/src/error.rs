use soroban_sdk::contracterror;

/// Every refusal the contract itself decides. Host-level refusals (a bad or
/// expired signature, a replayed authorization, a reserve the network will not
/// accept) surface as `Error(Auth, ..)` or `Error(Contract/Value, ..)` from the
/// host, and Circle's forwarder refuses with its own codes (7300-7318, 6000+).
/// The numbers below are fixed: tests, docs and on-chain evidence refer to them.
/// They start at 101 so they never collide with the Stellar Asset Contract's
/// own error codes (1-13), which reach a caller through the same
/// `Error(Contract, #n)` form.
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
    /// `bind` is not this message's CCTP nonce, so the recipient's signature
    /// was made for a different transfer.
    BindMismatch = 105,
    /// `fee` or `xlm` is negative.
    NegativeAmount = 106,
    /// The USDC that actually arrived is smaller than the fee the recipient signed.
    FeeExceedsArrival = 107,
    /// The recipient account does not exist and `xlm` is 0, so nobody would create it.
    AdvanceRequired = 108,
    /// Circle's forwarder credited nothing to the recipient, so the relayer's
    /// advance would buy nothing.
    NothingArrived = 109,
}
