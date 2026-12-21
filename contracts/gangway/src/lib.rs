//! Lands Circle CCTP USDC in a Stellar `G...` address that may not exist yet.
//!
//! One call to `land` does all of this, or nothing:
//! 1. the relayer advances `xlm` to the recipient, which creates the account
//!    when it is missing (CAP-73: an XLM SAC transfer to a missing `G` account creates it);
//! 2. the recipient, now an account, authorizes `(relayer, bind, fee, xlm)`;
//! 3. the recipient's USDC trustline is opened (CAP-73 `trust`);
//! 4. Circle's forwarder receives the message (Circle mints to the forwarder) and
//!    forwards what arrived to the recipient;
//! 5. the recipient pays the relayer `fee` USDC, never more than what arrived.
//!
//! `bind` must equal the message's CCTP nonce, so a recipient signature is good
//! for exactly one transfer, and it names the relayer, so a copied signature is
//! useless to anyone else. The contract has no admin, no upgrade path and no
//! storage beyond its constructor configuration, and it never holds USDC or XLM:
//! every transfer goes directly between the relayer and the recipient.
#![no_std]

mod error;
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

/// What a landing did.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Landed {
    pub recipient: Address,
    /// USDC (7 decimals) that Circle's forwarder credited, measured as a balance difference.
    pub minted: i128,
    /// USDC paid back to the relayer out of `minted`.
    pub fee: i128,
    /// XLM (stroops) the relayer advanced to the recipient.
    pub xlm: i128,
    /// True when this call created the recipient's account.
    pub account_created: bool,
}

/// Emitted once per landing. `trust()` emits no event of its own, so this is
/// the event-level record that a trustline was opened as part of a landing.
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

/// Every landing leaves the contract (instance and code) alive for at least this
/// long. Topping up to a fixed horizon means each landing pays rent only for the
/// time since the previous one, and nothing while the TTL is above it. The
/// deployer extends the contract once at deploy time for long-lived coverage.
/// (A first version extended to the network maximum on every landing below it:
/// on testnet the first landing after deploy paid about 79 XLM of rent.)
pub const KEEP_ALIVE_LEDGERS: u32 = 30 * DAY_IN_LEDGERS;

#[contract]
pub struct Gangway;

#[contractimpl]
impl Gangway {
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

    /// Land one attested CCTP V2 message. See the module docs for the steps.
    ///
    /// `xlm` is the advance the recipient signed. It is always paid when it is
    /// above 0, even to an account that already exists: someone may create the
    /// account with the bare 1 XLM minimum before the landing, which leaves no
    /// room for the trustline, and paying the signed advance anyway keeps that
    /// from blocking the landing. Wallets sign `xlm = 0` for accounts that are
    /// already set up.
    ///
    /// Authorization:
    /// - `relayer`: this call, with the XLM transfer as a sub-invocation when `xlm > 0`.
    /// - recipient: `land(relayer, bind, fee, xlm)` with sub-invocations
    ///   `usdc.trust` (when the trustline is missing) and
    ///   `usdc.transfer(recipient, relayer, fee)` (when `fee > 0`).
    pub fn land(
        env: Env,
        relayer: Address,
        bind: BytesN<32>,
        fee: i128,
        xlm: i128,
        message: Bytes,
        attestation: Bytes,
    ) -> Result<Landed, Error> {
        if fee < 0 || xlm < 0 {
            return Err(Error::NegativeAmount);
        }
        let parsed = message::parse(&env, &message)?;
        if bind != parsed.nonce {
            return Err(Error::BindMismatch);
        }
        let recipient = parsed.recipient;
        let (xlm_sac, usdc, forwarder) = Self::config(env.clone());

        relayer.require_auth();

        // 1. Advance the signed XLM. To a missing account this creates it (CAP-73).
        let account_created = !recipient.exists();
        if account_created && xlm == 0 {
            return Err(Error::AdvanceRequired);
        }
        if xlm > 0 {
            token::TokenClient::new(&env, &xlm_sac).transfer(&relayer, &recipient, &xlm);
        }

        // 2. The recipient authorizes. This must come after step 1: the host
        //    cannot check a signature for an account that does not exist.
        recipient.require_auth_for_args((relayer.clone(), bind.clone(), fee, xlm).into_val(&env));

        // 3. Trustline (a no-op that asks for no authorization if it exists).
        token::StellarAssetClient::new(&env, &usdc).trust(&recipient);

        // 4. Circle mints to its forwarder, which forwards what arrived to the recipient.
        let usdc_token = token::TokenClient::new(&env, &usdc);
        let before = usdc_token.balance(&recipient);
        ForwarderClient::new(&env, &forwarder).mint_and_forward(&message, &attestation);
        let minted = usdc_token.balance(&recipient) - before;
        if minted <= 0 {
            return Err(Error::NothingArrived);
        }

        // 5. Pay the relayer, never more than what just arrived.
        if fee > minted {
            return Err(Error::FeeExceedsArrival);
        }
        if fee > 0 {
            usdc_token.transfer(&recipient, &relayer, &fee);
        }

        env.storage()
            .instance()
            .extend_ttl(KEEP_ALIVE_LEDGERS, KEEP_ALIVE_LEDGERS);

        LandedEvent {
            recipient: recipient.clone(),
            bind,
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
