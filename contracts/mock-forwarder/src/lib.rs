//! TEST AND DEMO ONLY. A stand-in for Circle's CctpForwarder with the same entry point
//! (`mint_and_forward(message: Bytes, attestation: Bytes)`), used to test the
//! landing contract locally. It is NOT Circle's code and proves nothing about
//! Circle's contract; it reproduces only the externally visible behaviour that
//! matters to the wrapper: parse the recipient from hook data, refuse a used
//! nonce, refuse a bad attestation, mint the amount minus Circle's executed fee,
//! and forward its own balance difference to the recipient (which fails if a G
//! recipient has no trustline), as Circle's testnet forwarder does.
#![no_std]
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, token, Address, Bytes,
    BytesN, Env,
};

pub const HEADER_LEN: u32 = 148;
pub const NONCE_OFF: u32 = 12;
pub const AMOUNT_OFF: u32 = HEADER_LEN + 68; // uint256 BE, 6 decimals
pub const FEE_EXECUTED_OFF: u32 = HEADER_LEN + 164; // uint256 BE, 6 decimals
pub const HOOK_OFF: u32 = HEADER_LEN + 228; // 376
pub const HOOK_STRKEY_OFF: u32 = HOOK_OFF + 32; // 408

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum FwdError {
    // 9001+ so they are never mistaken for the landing contract's or the SAC's codes.
    BadMessage = 9001,
    NonceUsed = 9002,
    BadAttestation = 9003,
}

#[contracttype]
pub enum Key {
    Usdc,
    Used(BytesN<32>),
}

/// Recipient strkey text from CCTP hook data (Circle layout: 24 zero bytes,
/// u32 version, u32 length, then the strkey as ASCII).
pub fn recipient_from_message(env: &Env, message: &Bytes) -> Address {
    if message.len() < HOOK_STRKEY_OFF + 56 {
        panic_with_error!(env, FwdError::BadMessage);
    }
    let mut len_be = [0u8; 4];
    message
        .slice(HOOK_OFF + 28..HOOK_OFF + 32)
        .copy_into_slice(&mut len_be);
    let len = u32::from_be_bytes(len_be);
    if len != 56 || message.len() < HOOK_STRKEY_OFF + len {
        panic_with_error!(env, FwdError::BadMessage);
    }
    Address::from_string_bytes(&message.slice(HOOK_STRKEY_OFF..HOOK_STRKEY_OFF + len))
}

fn u256_small(env: &Env, message: &Bytes, off: u32) -> i128 {
    if message.len() < off + 32 {
        panic_with_error!(env, FwdError::BadMessage);
    }
    let mut hi = [0u8; 16];
    let mut lo = [0u8; 16];
    message.slice(off..off + 16).copy_into_slice(&mut hi);
    message.slice(off + 16..off + 32).copy_into_slice(&mut lo);
    if hi != [0u8; 16] {
        panic_with_error!(env, FwdError::BadMessage);
    }
    u128::from_be_bytes(lo) as i128
}

pub fn amount6_from_message(env: &Env, message: &Bytes) -> i128 {
    u256_small(env, message, AMOUNT_OFF)
}

pub fn fee_executed6_from_message(env: &Env, message: &Bytes) -> i128 {
    u256_small(env, message, FEE_EXECUTED_OFF)
}

#[contract]
pub struct MockForwarder;

#[contractimpl]
impl MockForwarder {
    pub fn __constructor(env: Env, usdc: Address) {
        env.storage().instance().set(&Key::Usdc, &usdc);
    }

    pub fn mint_and_forward(env: Env, message: Bytes, attestation: Bytes) {
        // "attestation" in the mock = sha256(message); anything else is refused.
        let want: Bytes = env.crypto().sha256(&message).to_bytes().into();
        if attestation != want {
            panic_with_error!(&env, FwdError::BadAttestation);
        }
        let mut nonce = [0u8; 32];
        message
            .slice(NONCE_OFF..NONCE_OFF + 32)
            .copy_into_slice(&mut nonce);
        let nonce = BytesN::from_array(&env, &nonce);
        if env.storage().persistent().has(&Key::Used(nonce.clone())) {
            panic_with_error!(&env, FwdError::NonceUsed);
        }
        env.storage().persistent().set(&Key::Used(nonce), &true);

        let recipient = recipient_from_message(&env, &message);
        let amount6 = amount6_from_message(&env, &message);
        let fee6 = fee_executed6_from_message(&env, &message);
        if fee6 > amount6 {
            panic_with_error!(&env, FwdError::BadMessage);
        }
        let usdc: Address = env.storage().instance().get(&Key::Usdc).unwrap();
        let me = env.current_contract_address();
        let token = token::TokenClient::new(&env, &usdc);
        // Like Circle's: the minter credits the forwarder (amount - feeExecuted),
        // and the forwarder sends on its own balance difference.
        let before = token.balance(&me);
        if amount6 > fee6 {
            token::StellarAssetClient::new(&env, &usdc).mint(&me, &((amount6 - fee6) * 10));
        }
        let arrived = token.balance(&me) - before;
        if arrived > 0 {
            token.transfer(&me, &recipient, &arrived);
        }
    }
}
