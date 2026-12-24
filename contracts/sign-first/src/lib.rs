//! Delivers Circle CCTP USDC to a Stellar `G...` address whose owner signed before
//! the USDC was sent, and need not be there when it arrives.
//!
//! The recipient signs `(relayer, fee, xlm, min_arrival)` once, valid until a ledger of
//! its choice. The signature is good for one deposit, from any sender, that brings at
//! least `min_arrival`. When Circle has attested such a deposit, the relayer calls
//! `land_presigned`, which does all of this, or nothing:
//! 1. the relayer advances `xlm` to the recipient, which creates the account
//!    when it is missing (CAP-73: an XLM SAC transfer to a missing `G` account creates it);
//! 2. the host checks the recipient's signature;
//! 3. the recipient's USDC trustline is opened (CAP-73 `trust`);
//! 4. Circle's forwarder receives the message (Circle mints to the forwarder) and
//!    forwards what arrived to the recipient;
//! 5. the recipient pays the relayer `fee` USDC, always less than what arrived.
//!
//! What keeps one signature to one payment:
//! - the host accepts an authorization nonce once;
//! - a recipient that already has a USDC trustline is refused, and every delivery leaves
//!   one behind. So a recipient may sign for several relayers and pays one of them.
//!
//! Signing again does not cancel an earlier signature: the relayer may use either. If the
//! recipient removes the trustline after a delivery, another signature that is still unused
//! can be used until it expires, and its fee is paid too. Signatures that share a nonce and
//! a last ledger are good for one delivery between them, with or without a trustline.
//!
//! A deposit that brings less than `min_arrival` is refused and leaves the signature
//! unused, so a stranger's tiny deposit cannot spend it. A stranger's deposit of at least
//! `min_arrival` can: the recipient then has that money, and later deposits need no relayer.
//!
//! The signature names the relayer, so a copy of it is useless to anyone else. The
//! contract has no admin, no upgrade path and no storage beyond its constructor
//! configuration, and it never holds USDC or XLM: every transfer goes directly between
//! the relayer and the recipient.
//!
//! The contract in `contracts/gangway` does the same for a recipient who signs after
//! Circle has attested the deposit. Both read the message with the same source file.
#![no_std]

mod error;
#[path = "../../gangway/src/message.rs"]
pub mod message;

pub use error::Error;

use soroban_sdk::{
    contract, contractclient, contractevent, contractimpl, contracttype, token, Address, Bytes,
    BytesN, Env, IntoVal,
};

/// Circle's `CctpForwarder` entry point (the only function this contract calls on it).
#[contractclient(name = "ForwarderClient")]
pub trait Forwarder {
    fn mint_and_forward(env: Env, message: Bytes, attestation: Bytes);
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Xlm,
    Usdc,
    Forwarder,
}

/// What a delivery did.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Landed {
    pub recipient: Address,
    /// USDC (7 decimals) that Circle's forwarder credited, measured as a balance difference.
    pub minted: i128,
    /// USDC paid to the relayer out of `minted`.
    pub fee: i128,
    /// XLM (stroops) the relayer advanced to the recipient.
    pub xlm: i128,
    /// True when this call created the recipient's account.
    pub account_created: bool,
}

/// Emitted once per delivery, with the same fields as the `landed` event of `gangway`.
/// `bind` is the message's CCTP nonce.
#[contractevent(topics = ["landed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LandedEvent {
    #[topic]
    pub recipient: Address,
    #[topic]
    pub bind: BytesN<32>,
    pub relayer: Address,
    pub minted: i128,
    pub fee: i128,
    pub xlm: i128,
    pub account_created: bool,
}

const DAY_IN_LEDGERS: u32 = 17_280;

/// Every delivery leaves the contract (instance and code) alive for at least this
/// long. The relayer pays the rent for the time since the previous one, or none when
/// somebody has already paid for longer.
pub const KEEP_ALIVE_LEDGERS: u32 = 30 * DAY_IN_LEDGERS;

/// Refuses a recipient that already has the USDC trustline. Otherwise returns whether
/// its account is missing.
fn account_missing(usdc: &token::TokenClient, recipient: &Address) -> Result<bool, Error> {
    // The balance of an existing account can be read only when it has the trustline.
    // A missing account is not asked: the failed read would show up in explorers as
    // a "trustline missing" error next to the real outcome.
    let missing = !recipient.exists();
    if !missing && matches!(usdc.try_balance(recipient), Ok(Ok(_))) {
        return Err(Error::AlreadySetUp);
    }
    Ok(missing)
}

#[contract]
pub struct SignFirst;

#[contractimpl]
impl SignFirst {
    pub fn __constructor(env: Env, xlm: Address, usdc: Address, forwarder: Address) {
        let s = env.storage().instance();
        s.set(&Key::Xlm, &xlm);
        s.set(&Key::Usdc, &usdc);
        s.set(&Key::Forwarder, &forwarder);
    }

    /// The XLM SAC, USDC SAC and Circle forwarder this deployment is bound to.
    pub fn config(env: Env) -> (Address, Address, Address) {
        let s = env.storage().instance();
        (
            s.get(&Key::Xlm).unwrap(),
            s.get(&Key::Usdc).unwrap(),
            s.get(&Key::Forwarder).unwrap(),
        )
    }

    /// Deliver one attested CCTP V2 message to a recipient who may have signed before the
    /// USDC was sent.
    ///
    /// The recipient's signature is good for one deposit, from any sender, that brings at
    /// least `min_arrival` USDC (7 decimals) after Circle's fee. `min_arrival` must be
    /// above `fee`.
    ///
    /// `xlm` is always paid when it is above 0, even to an account that already exists:
    /// someone may have created it with 1 XLM, which leaves no room for the trustline.
    ///
    /// A recipient that already has a USDC trustline is refused. Circle's forwarder can
    /// pay it without a relayer, unless Circle has frozen that trustline.
    ///
    /// Authorization:
    /// - `relayer`: this call, with the XLM transfer as a sub-invocation when `xlm > 0`.
    /// - recipient: `land_presigned(relayer, fee, xlm, min_arrival)` with sub-invocations
    ///   `usdc.trust(recipient)` and `usdc.transfer(recipient, relayer, fee)` (when `fee > 0`).
    pub fn land_presigned(
        env: Env,
        relayer: Address,
        fee: i128,
        xlm: i128,
        min_arrival: i128,
        message: Bytes,
        attestation: Bytes,
    ) -> Result<Landed, Error> {
        if fee < 0 || xlm < 0 {
            return Err(Error::NegativeAmount);
        }
        if min_arrival <= fee {
            return Err(Error::MinimumNotAboveFee);
        }
        let parsed = message::parse(&env, &message)?;
        let recipient = parsed.recipient;
        let (xlm_sac, usdc, forwarder) = Self::config(env.clone());
        let usdc_token = token::TokenClient::new(&env, &usdc);

        // A recipient that is set up is refused before anybody's signature is checked.
        account_missing(&usdc_token, &recipient)?;

        relayer.require_auth();

        // Look again. When the relayer is a contract, code of its own has just run and may
        // have opened the trustline or created the account. None of it runs after this.
        let account_created = account_missing(&usdc_token, &recipient)?;

        // 1. Advance the signed XLM. To a missing account this creates it (CAP-73).
        if account_created && xlm == 0 {
            return Err(Error::AdvanceRequired);
        }
        if xlm > 0 {
            token::TokenClient::new(&env, &xlm_sac).transfer(&relayer, &recipient, &xlm);
        }

        // 2. The recipient's signature. This must come after step 1: the host cannot
        //    check a signature for an account that does not exist.
        recipient.require_auth_for_args((relayer.clone(), fee, xlm, min_arrival).into_val(&env));

        // 3. Trustline.
        token::StellarAssetClient::new(&env, &usdc).trust(&recipient);

        // 4. Circle mints to its forwarder, which forwards what arrived to the recipient.
        let before = usdc_token.balance(&recipient);
        ForwarderClient::new(&env, &forwarder).mint_and_forward(&message, &attestation);
        let minted = usdc_token.balance(&recipient) - before;
        if minted <= 0 {
            return Err(Error::NothingArrived);
        }
        if minted < min_arrival {
            return Err(Error::ArrivalBelowMinimum);
        }

        // 5. Pay the relayer. `fee < min_arrival <= minted`, so the recipient keeps some.
        if fee > 0 {
            usdc_token.transfer(&recipient, &relayer, &fee);
        }

        env.storage()
            .instance()
            .extend_ttl(KEEP_ALIVE_LEDGERS, KEEP_ALIVE_LEDGERS);

        LandedEvent {
            recipient: recipient.clone(),
            bind: parsed.nonce,
            relayer,
            minted,
            fee,
            xlm,
            account_created,
        }
        .publish(&env);

        Ok(Landed {
            recipient,
            minted,
            fee,
            xlm,
            account_created,
        })
    }
}

#[cfg(test)]
mod test;
