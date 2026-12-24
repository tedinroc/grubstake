//! Test harness. Every `land_presigned` call in these tests is authorized with REAL
//! ed25519 signatures over the network's authorization payload, checked by the
//! host's classic-account logic (`env.set_auths`). `mock_all_auths` is used
//! only while building the world (deploying contracts, seeding balances).
//! The recipient's entry is signed before the message is built, as in real use.
//!
//! The helpers are those of `contracts/gangway/src/test/mod.rs`, copied because that
//! folder stays as it was when its Wasm was deployed.
//!
//! The forwarder here is `mock-forwarder`, a stand-in with Circle's entry point.
//! It is not Circle's code; the on-chain evidence uses Circle's real forwarder.
extern crate std;

mod custody;
mod hostile;
mod interface;
mod land;
mod props;
mod refusals;
mod reuse;

use crate::{Error, Landed, SignFirst, SignFirstClient};
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};
use soroban_env_host::storage::AccessType;
use soroban_sdk::{
    testutils::{Events as _, Ledger as _, StellarAssetIssuer},
    token::{StellarAssetClient, TokenClient},
    xdr::{self, Limits, WriteXdr},
    Address, Bytes, BytesN, Env, TryFromVal,
};
use std::{format, rc::Rc, string::String, vec, vec::Vec as StdVec};

pub const PASSPHRASE: &str = "Test SDF Network ; September 2015";
pub const BASE_RESERVE: u32 = 5_000_000; // 0.5 XLM, as on testnet and mainnet today
pub const SEQ: u32 = 1_000;
pub const XLM_ADVANCE: i128 = 16_000_000; // 1.6 XLM: 1.5 reserve (account + trustline) + 0.1 to spend
pub const FEE: i128 = 2_000_000; // 0.2 USDC (7 decimals)
pub const ONE_USDC_6: u128 = 1_000_000; // amounts inside CCTP messages use 6 decimals
pub const RELAYER_XLM: i64 = 10_000_000_000; // 1,000 XLM

pub fn network_id() -> [u8; 32] {
    Sha256::digest(PASSPHRASE.as_bytes()).into()
}

pub fn account_id(pk: &[u8; 32]) -> xdr::AccountId {
    xdr::AccountId(xdr::PublicKey::PublicKeyTypeEd25519(xdr::Uint256(*pk)))
}

pub fn g_address(env: &Env, pk: &[u8; 32]) -> Address {
    Address::try_from_val(env, &xdr::ScAddress::Account(account_id(pk))).unwrap()
}

fn account_key(pk: &[u8; 32]) -> Rc<xdr::LedgerKey> {
    Rc::new(xdr::LedgerKey::Account(xdr::LedgerKeyAccount {
        account_id: account_id(pk),
    }))
}

pub fn account_exists(env: &Env, pk: &[u8; 32]) -> bool {
    env.host()
        .get_ledger_entry(&account_key(pk))
        .unwrap()
        .is_some()
}

pub fn account_entry(env: &Env, pk: &[u8; 32]) -> xdr::AccountEntry {
    let (le, _) = env
        .host()
        .get_ledger_entry(&account_key(pk))
        .unwrap()
        .unwrap();
    match &le.data {
        xdr::LedgerEntryData::Account(a) => a.clone(),
        _ => panic!("not an account"),
    }
}

fn put_account(env: &Env, pk: &[u8; 32], account: xdr::AccountEntry) {
    let entry = Rc::new(xdr::LedgerEntry {
        last_modified_ledger_seq: 0,
        data: xdr::LedgerEntryData::Account(account),
        ext: xdr::LedgerEntryExt::V0,
    });
    env.host()
        .add_ledger_entry(&account_key(pk), &entry, None)
        .unwrap();
}

/// Write a classic account straight into the test ledger (world setup only).
pub fn create_classic_account(env: &Env, pk: &[u8; 32], balance: i64) {
    let account = xdr::AccountEntry {
        account_id: account_id(pk),
        balance,
        seq_num: xdr::SequenceNumber(0),
        num_sub_entries: 0,
        inflation_dest: None,
        flags: 0,
        home_domain: Default::default(),
        thresholds: xdr::Thresholds([1, 0, 0, 0]),
        signers: Default::default(),
        ext: xdr::AccountEntryExt::V0,
    };
    put_account(env, pk, account);
}

/// An address as strkey text (`G...` or `C...`).
pub fn strkey(a: &Address) -> String {
    let s = a.to_string();
    let mut buf = vec![0u8; s.len() as usize];
    s.copy_into_slice(&mut buf);
    String::from_utf8(buf).expect("strkey is ASCII")
}

/// The host refused `who`'s authorization (the exact diagnostic text).
pub fn unauthorized(who: &Address) -> String {
    format!(
        "Error(Auth, InvalidAction)], data:[\"Unauthorized function call for address\", {}]",
        strkey(who)
    )
}

/// The host's own explanation of the latest failure (diagnostic events with an error topic).
pub fn why(env: &Env) -> String {
    let evs = env.host().get_diagnostic_events().unwrap();
    let mut out = StdVec::new();
    for e in evs.0.iter() {
        let s = format!("{}", e);
        if s.contains("topics:[error") && !s.contains("escalating") {
            out.push(s);
        }
    }
    out.join(" || ")
}

pub fn i128_val(v: i128) -> xdr::ScVal {
    xdr::ScVal::I128(xdr::Int128Parts {
        hi: (v >> 64) as i64,
        lo: v as u64,
    })
}

fn symbol(s: &str) -> xdr::ScVal {
    xdr::ScVal::Symbol(xdr::ScSymbol(s.try_into().unwrap()))
}

fn bytes_val(b: &[u8]) -> xdr::ScVal {
    xdr::ScVal::Bytes(xdr::ScBytes(b.to_vec().try_into().unwrap()))
}

fn map_val(entries: StdVec<(&str, xdr::ScVal)>) -> xdr::ScVal {
    let entries: StdVec<xdr::ScMapEntry> = entries
        .into_iter()
        .map(|(name, val)| xdr::ScMapEntry {
            key: symbol(name),
            val,
        })
        .collect();
    xdr::ScVal::Map(Some(entries.try_into().unwrap()))
}

pub fn call(
    contract: &Address,
    f: &str,
    args: StdVec<xdr::ScVal>,
    subs: StdVec<xdr::SorobanAuthorizedInvocation>,
) -> xdr::SorobanAuthorizedInvocation {
    xdr::SorobanAuthorizedInvocation {
        function: xdr::SorobanAuthorizedFunction::ContractFn(xdr::InvokeContractArgs {
            contract_address: contract.into(),
            function_name: xdr::ScSymbol(f.try_into().unwrap()),
            args: args.try_into().unwrap(),
        }),
        sub_invocations: subs.try_into().unwrap(),
    }
}

fn sig_val(pk: &[u8; 32], sig: &[u8; 64]) -> xdr::ScVal {
    let map = map_val(vec![
        ("public_key", bytes_val(pk)),
        ("signature", bytes_val(sig)),
    ]);
    xdr::ScVal::Vec(Some(vec![map].try_into().unwrap()))
}

/// A classic account's authorization entry, signed the way a wallet's
/// `signAuthEntry` signs it (legacy preimage).
pub fn signed_entry(
    key: &SigningKey,
    nonce: i64,
    expiration: u32,
    root: xdr::SorobanAuthorizedInvocation,
) -> xdr::SorobanAuthorizationEntry {
    let pk = key.verifying_key().to_bytes();
    let preimage =
        xdr::HashIdPreimage::SorobanAuthorization(xdr::HashIdPreimageSorobanAuthorization {
            network_id: xdr::Hash(network_id()),
            nonce,
            signature_expiration_ledger: expiration,
            invocation: root.clone(),
        });
    let payload: [u8; 32] = Sha256::digest(preimage.to_xdr(Limits::none()).unwrap()).into();
    let sig = key.sign(&payload).to_bytes();
    xdr::SorobanAuthorizationEntry {
        credentials: xdr::SorobanCredentials::Address(xdr::SorobanAddressCredentials {
            address: xdr::ScAddress::Account(account_id(&pk)),
            nonce,
            signature_expiration_ledger: expiration,
            signature: sig_val(&pk, &sig),
        }),
        root_invocation: root,
    }
}

/// CAP-71 V2 credentials (the default of @stellar/stellar-sdk 17.x): the signed
/// payload also binds the address.
pub fn signed_entry_v2(
    key: &SigningKey,
    nonce: i64,
    expiration: u32,
    root: xdr::SorobanAuthorizedInvocation,
) -> xdr::SorobanAuthorizationEntry {
    let pk = key.verifying_key().to_bytes();
    let addr = xdr::ScAddress::Account(account_id(&pk));
    let preimage = xdr::HashIdPreimage::SorobanAuthorizationWithAddress(
        xdr::HashIdPreimageSorobanAuthorizationWithAddress {
            network_id: xdr::Hash(network_id()),
            nonce,
            signature_expiration_ledger: expiration,
            address: addr.clone(),
            invocation: root.clone(),
        },
    );
    let payload: [u8; 32] = Sha256::digest(preimage.to_xdr(Limits::none()).unwrap()).into();
    let sig = key.sign(&payload).to_bytes();
    xdr::SorobanAuthorizationEntry {
        credentials: xdr::SorobanCredentials::AddressV2(xdr::SorobanAddressCredentials {
            address: addr,
            nonce,
            signature_expiration_ledger: expiration,
            signature: sig_val(&pk, &sig),
        }),
        root_invocation: root,
    }
}

/// How a test CCTP V2 message is shaped. `Default` is a well-formed transfer.
#[derive(Clone)]
pub struct Msg {
    pub nonce: [u8; 32],
    pub amount6: u128,
    /// Circle's fee taken on a Fast transfer (6 decimals); Standard transfers carry 0.
    pub fee_executed6: u128,
    /// Strkey text placed in the hook (any length, any prefix).
    pub strkey: StdVec<u8>,
    pub hook_version: u32,
    /// Overrides the hook length field (None = the strkey's real length).
    pub len_field: Option<u32>,
    pub trailing: StdVec<u8>,
}

impl Msg {
    pub fn to(_env: &Env, recipient: &Address, nonce_byte: u8, amount6: u128) -> Msg {
        let s = recipient.to_string();
        let mut strkey = vec![0u8; s.len() as usize];
        s.copy_into_slice(&mut strkey);
        Msg {
            nonce: [nonce_byte; 32],
            amount6,
            fee_executed6: 0,
            strkey,
            hook_version: 0,
            len_field: None,
            trailing: vec![],
        }
    }

    pub fn raw(&self) -> StdVec<u8> {
        let mut m = vec![0u8; 148 + 228];
        m[0..4].copy_from_slice(&1u32.to_be_bytes()); // message version
        m[4..8].copy_from_slice(&6u32.to_be_bytes()); // source domain (Base)
        m[8..12].copy_from_slice(&27u32.to_be_bytes()); // destination domain (Stellar)
        m[12..44].copy_from_slice(&self.nonce);
        m[148..152].copy_from_slice(&1u32.to_be_bytes()); // burn message version
        m[148 + 68 + 16..148 + 68 + 32].copy_from_slice(&self.amount6.to_be_bytes());
        m[148 + 164 + 16..148 + 164 + 32].copy_from_slice(&self.fee_executed6.to_be_bytes());
        let mut hook = vec![0u8; 32];
        hook[24..28].copy_from_slice(&self.hook_version.to_be_bytes());
        let len = self.len_field.unwrap_or(self.strkey.len() as u32);
        hook[28..32].copy_from_slice(&len.to_be_bytes());
        hook.extend_from_slice(&self.strkey);
        hook.extend_from_slice(&self.trailing);
        m.extend_from_slice(&hook);
        m
    }

    pub fn bytes(&self, env: &Env) -> Bytes {
        Bytes::from_slice(env, &self.raw())
    }

    pub fn bind(&self, env: &Env) -> BytesN<32> {
        BytesN::from_array(env, &self.nonce)
    }
}

/// The mock forwarder's "attestation" is sha256(message).
pub fn attest(env: &Env, msg: &Bytes) -> Bytes {
    env.crypto().sha256(msg).to_bytes().into()
}

#[derive(Clone, Copy, Debug)]
pub enum Mode {
    Native,
    Wasm,
}

/// A contract's Wasm: the local build in `target/` when there is one, else the file committed in
/// `wasm/`, which must match its pinned `.sha256`. `GANGWAY_WASM_DIR` names one folder instead of both.
/// The variables are the ones of gangway's tests, so one setting covers both contracts.
pub fn wasm(name: &str) -> StdVec<u8> {
    let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../..");
    if let Ok(dir) = std::env::var("GANGWAY_WASM_DIR") {
        let p = format!("{dir}/{name}.wasm");
        return std::fs::read(&p).unwrap_or_else(|e| panic!("GANGWAY_WASM_DIR: {p}: {e}"));
    }
    let target = std::env::var("CARGO_TARGET_DIR").unwrap_or_else(|_| format!("{root}/target"));
    if let Ok(built) = std::fs::read(format!("{target}/wasm32v1-none/release/{name}.wasm")) {
        return built;
    }
    let p = format!("{root}/wasm/{name}.wasm");
    let committed = std::fs::read(&p).unwrap_or_else(|e| {
        panic!("{p}: {e}; restore it from the repository, or run `stellar contract build` with stellar-cli 30.1.0")
    });
    let pinned = std::fs::read_to_string(format!("{p}.sha256")).unwrap();
    assert_eq!(
        hex::encode(Sha256::digest(&committed)),
        pinned.split_whitespace().next().unwrap(),
        "{p} is not the file its .sha256 names"
    );
    committed
}

/// USDC the mock forwarder already holds before any delivery, as Circle's testnet
/// forwarder does; it must never leak into a delivery's measured arrival.
pub const FWD_LEFTOVER: i128 = 79_996_400;

pub const DAY: u32 = 17_280; // ledgers of 5 s
pub const MIN: i128 = 9_000_000; // 0.9 USDC, for a transfer announced as 1 USDC
/// The network's longest entry lifetime, read on testnet and mainnet on 24 December 2026.
/// It counts the current ledger.
pub const MAX_ENTRY_TTL: u32 = 3_110_400;

pub struct World {
    pub env: Env,
    /// Native or Wasm, after `GANGWAY_TEST_MODE` is applied.
    pub mode: Mode,
    pub xlm: Address,
    pub usdc: Address,
    /// The test USDC's issuer account (to set its flags as Circle could).
    pub usdc_issuer: StellarAssetIssuer,
    pub fwd: Address,
    /// The contract under test.
    pub sf: Address,
    pub relayer_key: SigningKey,
    pub relayer: Address,
    next_nonce: core::cell::Cell<i64>,
}

/// `GANGWAY_TEST_MODE=wasm cargo test` runs every test against the built Wasm.
pub fn world(mode: Mode) -> World {
    let mode = match std::env::var("GANGWAY_TEST_MODE").as_deref() {
        Ok("wasm") => Mode::Wasm,
        _ => mode,
    };
    let env = Env::default();
    env.ledger().set_protocol_version(30);
    env.ledger().set_sequence_number(SEQ);
    env.ledger().set_base_reserve(BASE_RESERVE);
    env.ledger().set_network_id(network_id());
    // The SDK counts from the next ledger, the network's setting includes the current one.
    env.ledger().set_max_entry_ttl(MAX_ENTRY_TTL - 1);
    env.mock_all_auths(); // world setup only; every land_presigned() call uses set_auths

    let xlm_val = env
        .host()
        .invoke_function(xdr::HostFunction::CreateContract(xdr::CreateContractArgs {
            contract_id_preimage: xdr::ContractIdPreimage::Asset(xdr::Asset::Native),
            executable: xdr::ContractExecutable::StellarAsset,
        }))
        .unwrap();
    let xlm = Address::try_from_val(&env, &xlm_val).unwrap();

    // "USDC": a classic credit asset SAC whose admin becomes the mock forwarder.
    let issuer = g_address(&env, &[9u8; 32]);
    let usdc_sac = env.register_stellar_asset_contract_v2(issuer);
    let usdc = usdc_sac.address();
    let usdc_issuer = usdc_sac.issuer();
    let fwd = match mode {
        Mode::Native => env.register(mock_forwarder::MockForwarder, (usdc.clone(),)),
        Mode::Wasm => env.register(wasm("mock_forwarder").as_slice(), (usdc.clone(),)),
    };
    let sf = instance(&env, mode, &xlm, &usdc, &fwd);
    StellarAssetClient::new(&env, &usdc).set_admin(&fwd);
    StellarAssetClient::new(&env, &usdc).mint(&fwd, &FWD_LEFTOVER);

    let relayer_key = SigningKey::from_bytes(&[1u8; 32]);
    create_classic_account(&env, &pk_of(&relayer_key), RELAYER_XLM);
    let relayer = g_address(&env, &pk_of(&relayer_key));
    // The relayer is paid in USDC, so it holds a USDC trustline (one-time setup).
    StellarAssetClient::new(&env, &usdc).trust(&relayer);
    World {
        env,
        mode,
        xlm,
        usdc,
        usdc_issuer,
        fwd,
        sf,
        relayer_key,
        relayer,
        next_nonce: core::cell::Cell::new(1),
    }
}

/// An instance of the contract's code (the built Wasm in Wasm mode), bound to any contracts.
pub fn instance(env: &Env, mode: Mode, xlm: &Address, usdc: &Address, fwd: &Address) -> Address {
    let args = (xlm.clone(), usdc.clone(), fwd.clone());
    match mode {
        Mode::Native => env.register(SignFirst, args),
        Mode::Wasm => env.register(wasm("sign_first").as_slice(), args),
    }
}

/// A recipient key that has no account yet.
pub fn fresh_key(seed: u8) -> SigningKey {
    SigningKey::from_bytes(&[seed; 32])
}

pub fn pk_of(k: &SigningKey) -> [u8; 32] {
    k.verifying_key().to_bytes()
}

impl World {
    pub fn nonce(&self) -> i64 {
        let n = self.next_nonce.get();
        self.next_nonce.set(n + 1);
        n
    }

    pub fn client(&self) -> SignFirstClient<'_> {
        SignFirstClient::new(&self.env, &self.sf)
    }

    pub fn xlm_token(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.xlm)
    }

    pub fn usdc_token(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.usdc)
    }

    /// Opens a USDC trustline (world setup only).
    pub fn trust(&self, who: &Address) {
        self.env.mock_all_auths();
        StellarAssetClient::new(&self.env, &self.usdc).trust(who);
    }

    /// Another account that can act as a relayer.
    pub fn another_relayer(&self, seed: u8) -> (SigningKey, Address) {
        let key = fresh_key(seed);
        create_classic_account(&self.env, &pk_of(&key), RELAYER_XLM);
        let address = g_address(&self.env, &pk_of(&key));
        self.trust(&address);
        (key, address)
    }

    /// USDC balance, or -1 when the account or its trustline does not exist.
    pub fn usdc_or_none(&self, who: &Address) -> i128 {
        match self.usdc_token().try_balance(who) {
            Ok(Ok(b)) => b,
            _ => -1,
        }
    }

    /// Whether the mock forwarder has consumed this message's nonce.
    pub fn nonce_used(&self, bind: &BytesN<32>) -> bool {
        self.env.as_contract(&self.fwd, || {
            self.env
                .storage()
                .persistent()
                .has(&mock_forwarder::Key::Used(bind.clone()))
        })
    }

    /// Anyone calls Circle's forwarder directly, without any signature of the recipient.
    pub fn forward_directly(&self, m: &Msg) {
        let msg = m.bytes(&self.env);
        let att = attest(&self.env, &msg);
        self.env.set_auths(&[]);
        mock_forwarder::MockForwarderClient::new(&self.env, &self.fwd).mint_and_forward(&msg, &att);
    }
}

/// What the recipient signs.
#[derive(Clone, Debug)]
pub struct Offer {
    pub relayer: Address,
    pub fee: i128,
    pub xlm: i128,
    pub min: i128,
}

impl Offer {
    pub fn args(&self) -> StdVec<xdr::ScVal> {
        vec![
            (&self.relayer).into(),
            i128_val(self.fee),
            i128_val(self.xlm),
            i128_val(self.min),
        ]
    }
}

/// One recipient, whose address has no account unless the test creates it.
pub struct Case {
    pub w: World,
    pub key: SigningKey,
    pub recipient: Address,
}

pub fn case(seed: u8) -> Case {
    case_in(world(Mode::Native), seed)
}

pub fn case_in(w: World, seed: u8) -> Case {
    assert_ne!(seed, 1, "seed 1 is the relayer's");
    let key = fresh_key(seed);
    let recipient = g_address(&w.env, &pk_of(&key));
    Case { w, key, recipient }
}

impl Case {
    /// The usual terms, for the world's relayer.
    pub fn offer(&self) -> Offer {
        Offer {
            relayer: self.w.relayer.clone(),
            fee: FEE,
            xlm: XLM_ADVANCE,
            min: MIN,
        }
    }

    /// What the recipient signs for `o`:
    /// land_presigned(relayer, fee, xlm, min) -> [trust(me)] [transfer(me, relayer, fee)].
    pub fn recipient_root(&self, o: &Offer) -> xdr::SorobanAuthorizedInvocation {
        let mut subs = vec![call(
            &self.w.usdc,
            "trust",
            vec![(&self.recipient).into()],
            vec![],
        )];
        if o.fee > 0 {
            subs.push(call(
                &self.w.usdc,
                "transfer",
                vec![
                    (&self.recipient).into(),
                    (&o.relayer).into(),
                    i128_val(o.fee),
                ],
                vec![],
            ));
        }
        call(&self.w.sf, "land_presigned", o.args(), subs)
    }

    /// The recipient's signature on `o`, valid through ledger `until`.
    pub fn sign_until(&self, o: &Offer, until: u32) -> xdr::SorobanAuthorizationEntry {
        signed_entry_v2(&self.key, self.w.nonce(), until, self.recipient_root(o))
    }

    /// The recipient's signature on `o`, valid for 7 days.
    pub fn sign(&self, o: &Offer) -> xdr::SorobanAuthorizationEntry {
        self.sign_until(o, self.w.env.ledger().sequence() + 7 * DAY)
    }

    /// A burn of `amount6` (6 decimals) to the recipient. Nothing in it names this contract.
    pub fn burn(&self, nonce_byte: u8, amount6: u128) -> Msg {
        Msg::to(&self.w.env, &self.recipient, nonce_byte, amount6)
    }

    /// What the relayer authorizes: the whole call, with the XLM transfer below it.
    pub fn relayer_root(
        &self,
        o: &Offer,
        msg: &Bytes,
        att: &Bytes,
    ) -> xdr::SorobanAuthorizedInvocation {
        let mut args = o.args();
        args.push(msg.into());
        args.push(att.into());
        let subs = if o.xlm > 0 {
            vec![call(
                &self.w.xlm,
                "transfer",
                vec![
                    (&o.relayer).into(),
                    (&self.recipient).into(),
                    i128_val(o.xlm),
                ],
                vec![],
            )]
        } else {
            vec![]
        };
        call(&self.w.sf, "land_presigned", args, subs)
    }

    /// `key`'s signature on the whole call as `o.relayer`.
    pub fn relayer_entry(
        &self,
        key: &SigningKey,
        o: &Offer,
        msg: &Bytes,
        att: &Bytes,
    ) -> xdr::SorobanAuthorizationEntry {
        signed_entry(
            key,
            self.w.nonce(),
            self.w.env.ledger().sequence() + 100,
            self.relayer_root(o, msg, att),
        )
    }

    /// The bare call, with exactly these authorization entries.
    pub fn invoke(
        &self,
        o: &Offer,
        msg: &Bytes,
        att: &Bytes,
        auths: &[xdr::SorobanAuthorizationEntry],
    ) -> Result<Landed, String> {
        self.w.env.set_auths(auths);
        match self
            .w
            .client()
            .try_land_presigned(&o.relayer, &o.fee, &o.xlm, &o.min, msg, att)
        {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(e)) => Err(format!("conversion: {:?}", e)),
            Err(Ok(e)) => Err(format!("SignFirst::{:?}", e)),
            Err(Err(e)) => Err(format!("{:?} | {}", e, why(&self.w.env))),
        }
    }

    /// `o` submitted by `key` with the recipient's entry `theirs`, for message `m`.
    pub fn submit_as(
        &self,
        key: &SigningKey,
        o: &Offer,
        m: &Msg,
        theirs: &xdr::SorobanAuthorizationEntry,
    ) -> Result<Landed, String> {
        let msg = m.bytes(&self.w.env);
        let att = attest(&self.w.env, &msg);
        let ours = self.relayer_entry(key, o, &msg, &att);
        self.invoke(o, &msg, &att, &[ours, theirs.clone()])
    }

    pub fn submit(
        &self,
        o: &Offer,
        m: &Msg,
        theirs: &xdr::SorobanAuthorizationEntry,
    ) -> Result<Landed, String> {
        self.submit_as(&self.w.relayer_key, o, m, theirs)
    }

    /// Refused with `expect` in the text, and nothing on the ledger changed.
    pub fn refused(
        &self,
        o: &Offer,
        m: &Msg,
        theirs: &xdr::SorobanAuthorizationEntry,
        expect: &str,
    ) {
        let before = self.snapshot(m);
        let err = self.submit(o, m, theirs).expect_err("must be refused");
        assert!(err.contains(expect), "expected `{expect}`, got: {err}");
        assert_eq!(self.snapshot(m), before, "a refusal must change nothing");
    }

    /// A delivery to an address that had no account, and all it leaves on the ledger.
    pub fn assert_landed(&self, o: &Offer, out: &Landed, arrival: i128) {
        assert_eq!(
            *out,
            Landed {
                recipient: self.recipient.clone(),
                minted: arrival,
                fee: o.fee,
                xlm: o.xlm,
                account_created: true,
            }
        );
        let account = account_entry(&self.w.env, &pk_of(&self.key));
        assert_eq!(account.balance as i128, o.xlm);
        assert_eq!(account.num_sub_entries, 1, "the trustline");
        assert_eq!(self.w.usdc_or_none(&self.recipient), arrival - o.fee);
        assert_eq!(self.w.usdc_token().balance(&o.relayer), o.fee);
        assert_eq!(
            self.w.xlm_token().balance(&o.relayer),
            RELAYER_XLM as i128 - o.xlm
        );
        assert_eq!(self.w.usdc_token().balance(&self.w.fwd), FWD_LEFTOVER);
        assert_eq!(self.w.usdc_token().balance(&self.w.sf), 0);
        assert_eq!(self.w.xlm_token().balance(&self.w.sf), 0);
    }

    /// The contract's own events in the latest call.
    pub fn events(&self) -> StdVec<xdr::ContractEvent> {
        let all = self.w.env.events().all();
        all.filter_by_contract(&self.w.sf).events().to_vec()
    }

    /// The `landed` event as a reader of the ledger sees it. It is written out here, so a change
    /// to the contract's event type shows.
    pub fn landed_event(
        &self,
        o: &Offer,
        m: &Msg,
        minted: i128,
        account_created: bool,
    ) -> xdr::ContractEvent {
        let xdr::ScAddress::Contract(id) = (&self.w.sf).into() else {
            panic!("a contract's address");
        };
        let topics = vec![
            symbol("landed"),
            (&self.recipient).into(),
            bytes_val(&m.nonce), // the message's CCTP nonce
        ];
        let data = map_val(vec![
            ("account_created", xdr::ScVal::Bool(account_created)),
            ("fee", i128_val(o.fee)),
            ("minted", i128_val(minted)),
            ("relayer", (&o.relayer).into()),
            ("xlm", i128_val(o.xlm)),
        ]);
        xdr::ContractEvent {
            ext: xdr::ExtensionPoint::V0,
            contract_id: Some(id),
            type_: xdr::ContractEventType::Contract,
            body: xdr::ContractEventBody::V0(xdr::ContractEventV0 {
                topics: topics.try_into().unwrap(),
                data,
            }),
        }
    }

    /// The recipient closes its USDC trustline with a classic operation: the entry and its
    /// reserve go. As on the network, the balance must be 0 first, so it is sent to the relayer.
    pub fn remove_trustline(&self) {
        let env = &self.w.env;
        let held = self.w.usdc_token().balance(&self.recipient);
        env.mock_all_auths();
        if held > 0 {
            self.w
                .usdc_token()
                .transfer(&self.recipient, &self.w.relayer, &held);
        }
        let pk = pk_of(&self.key);
        let key = env
            .host()
            .get_stored_entries()
            .unwrap()
            .into_iter()
            .find_map(|(k, v)| match &*k {
                xdr::LedgerKey::Trustline(t) if t.account_id == account_id(&pk) => v.map(|_| k),
                _ => None,
            })
            .expect("the recipient has a trustline");
        env.host()
            .setup_storage_entry(key, None, AccessType::ReadWrite)
            .unwrap();
        let mut account = account_entry(env, &pk);
        account.num_sub_entries -= 1;
        put_account(env, &pk, account);
        assert_eq!(self.w.usdc_or_none(&self.recipient), -1);
    }

    /// Everything a refused delivery must leave untouched.
    pub fn snapshot(&self, m: &Msg) -> Snapshot {
        let w = &self.w;
        let pk = pk_of(&self.key);
        let account = account_exists(&w.env, &pk).then(|| account_entry(&w.env, &pk));
        Snapshot {
            recipient_xlm: account.as_ref().map(|a| a.balance),
            recipient_subentries: account.as_ref().map(|a| a.num_sub_entries),
            recipient_usdc: w.usdc_or_none(&self.recipient),
            relayer_xlm: w.xlm_token().balance(&w.relayer),
            relayer_usdc: w.usdc_token().balance(&w.relayer),
            sf_xlm: w.xlm_token().balance(&w.sf),
            sf_usdc: w.usdc_token().balance(&w.sf),
            fwd_usdc: w.usdc_token().balance(&w.fwd),
            nonce_used: w.nonce_used(&m.bind(&w.env)),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Snapshot {
    /// None: the account does not exist.
    pub recipient_xlm: Option<i64>,
    pub recipient_subentries: Option<u32>,
    /// -1: no trustline.
    pub recipient_usdc: i128,
    pub relayer_xlm: i128,
    pub relayer_usdc: i128,
    pub sf_xlm: i128,
    pub sf_usdc: i128,
    pub fwd_usdc: i128,
    pub nonce_used: bool,
}

/// The text of a refusal by the contract itself.
pub fn refusal(e: Error) -> String {
    format!("SignFirst::{e:?}")
}
