//! Reading the two fields this contract needs out of a CCTP V2 message.
//!
//! Layout (Circle CCTP V2, as delivered to Stellar's CctpForwarder):
//! - bytes 0..148: message header; the 32-byte nonce is at 12..44.
//! - bytes 148..376: BurnMessageV2 body (228 bytes before the hook).
//! - bytes 376..: hook data. Circle's forwarder layout is 24 reserved bytes,
//!   a big-endian u32 hook version (must be 0), a big-endian u32 length, then
//!   the forward recipient's strkey as ASCII. Bytes after the strkey are ignored.
//!
//! The amount is deliberately NOT parsed: the contract measures what actually
//! arrived as a balance difference, so fast-transfer fees and the 6-to-7
//! decimal change never have to be modelled here.
use crate::error::Error;
use soroban_sdk::{Address, Bytes, BytesN, Env};

pub const HEADER_LEN: u32 = 148;
pub const NONCE_OFF: u32 = 12;
pub const NONCE_LEN: u32 = 32;
pub const HOOK_OFF: u32 = HEADER_LEN + 228; // 376
pub const HOOK_VERSION_OFF: u32 = HOOK_OFF + 24; // 400
pub const HOOK_LEN_OFF: u32 = HOOK_OFF + 28; // 404
pub const STRKEY_OFF: u32 = HOOK_OFF + 32; // 408
pub const G_STRKEY_LEN: u32 = 56;

pub struct Parsed {
    pub nonce: BytesN<32>,
    pub recipient: Address,
}

fn be_u32(message: &Bytes, off: u32) -> u32 {
    let mut b = [0u8; 4];
    message.slice(off..off + 4).copy_into_slice(&mut b);
    u32::from_be_bytes(b)
}

/// Parse the nonce and the forward recipient, refusing every recipient kind
/// this contract cannot or need not set up. A `G...` strkey with a bad checksum
/// is refused by the host when it is turned into an `Address`.
pub fn parse(env: &Env, message: &Bytes) -> Result<Parsed, Error> {
    if message.len() < STRKEY_OFF + 1 {
        return Err(Error::BadMessage);
    }
    if be_u32(message, HOOK_VERSION_OFF) != 0 {
        return Err(Error::BadHookVersion);
    }
    let len = be_u32(message, HOOK_LEN_OFF);
    let end = STRKEY_OFF.checked_add(len).ok_or(Error::BadMessage)?;
    if len == 0 || end > message.len() {
        return Err(Error::BadMessage);
    }
    match message.get_unchecked(STRKEY_OFF) {
        b'G' => {}
        b'M' => return Err(Error::MuxedNotSupported),
        b'C' => return Err(Error::NotNeeded),
        _ => return Err(Error::BadMessage),
    }
    if len != G_STRKEY_LEN {
        return Err(Error::BadMessage);
    }
    let mut nonce = [0u8; 32];
    message
        .slice(NONCE_OFF..NONCE_OFF + NONCE_LEN)
        .copy_into_slice(&mut nonce);
    Ok(Parsed {
        nonce: BytesN::from_array(env, &nonce),
        recipient: Address::from_string_bytes(&message.slice(STRKEY_OFF..end)),
    })
}
