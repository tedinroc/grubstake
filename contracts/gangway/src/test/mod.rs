//! Test harness. Every `land` call in these tests is authorized with REAL
//! ed25519 signatures over the network's authorization payload, checked by the
//! host's classic-account logic (`env.set_auths`). `mock_all_auths` is used
//! only while building the world (deploying contracts, seeding balances).
//!
//! The forwarder here is `mock-forwarder`, a stand-in with Circle's entry point.
//! It is not Circle's code; the on-chain evidence uses Circle's real forwarder.
extern crate std;

mod custody;
mod differential;
mod hostile;
mod land;
mod mainnet;
mod parse;
mod props;
mod refusals;

use crate::{Gangway, GangwayClient, Landed};
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};
use soroban_sdk::{
    testutils::{Ledger as _, StellarAssetIssuer},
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

/// Write a classic account straight into the test ledger (world setup only).
pub fn create_classic_account(env: &Env, pk: &[u8; 32], balance: i64) {
    let le = Rc::new(xdr::LedgerEntry {
        last_modified_ledger_seq: 0,
        data: xdr::LedgerEntryData::Account(xdr::AccountEntry {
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
        }),
        ext: xdr::LedgerEntryExt::V0,
    });
    env.host()
        .add_ledger_entry(&account_key(pk), &le, None)
        .unwrap();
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

pub fn bytes32_val(b: &BytesN<32>) -> xdr::ScVal {
    xdr::ScVal::Bytes(xdr::ScBytes(b.to_array().to_vec().try_into().unwrap()))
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
    let map = xdr::ScVal::Map(Some(
        vec![
            xdr::ScMapEntry {
                key: xdr::ScVal::Symbol(xdr::ScSymbol("public_key".try_into().unwrap())),
                val: xdr::ScVal::Bytes(xdr::ScBytes(pk.to_vec().try_into().unwrap())),
            },
            xdr::ScMapEntry {
                key: xdr::ScVal::Symbol(xdr::ScSymbol("signature".try_into().unwrap())),
                val: xdr::ScVal::Bytes(xdr::ScBytes(sig.to_vec().try_into().unwrap())),
            },
        ]
        .try_into()
        .unwrap(),
    ));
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

pub struct World {
    pub env: Env,
    /// Native or Wasm, after `GANGWAY_TEST_MODE` is applied.
    pub mode: Mode,
    pub xlm: Address,
    pub usdc: Address,
    /// The test USDC's issuer account (to set its flags as Circle could).
    pub usdc_issuer: StellarAssetIssuer,
    pub fwd: Address,
    pub gw: Address,
    pub relayer_key: SigningKey,
    pub relayer: Address,
    next_nonce: core::cell::Cell<i64>,
}

/// USDC the mock forwarder already holds before any landing, as Circle's testnet
/// forwarder does; it must never leak into a landing's measured arrival.
pub const FWD_LEFTOVER: i128 = 79_996_400;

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
    env.mock_all_auths(); // world setup only; every land() call uses set_auths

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
    let (fwd, gw) = match mode {
        Mode::Native => {
            let fwd = env.register(mock_forwarder::MockForwarder, (usdc.clone(),));
            let gw = env.register(Gangway, (xlm.clone(), usdc.clone(), fwd.clone()));
            (fwd, gw)
        }
        Mode::Wasm => {
            let fw = wasm("mock_forwarder");
            let gwasm = wasm("gangway");
            let fwd = env.register(fw.as_slice(), (usdc.clone(),));
            let gw = env.register(gwasm.as_slice(), (xlm.clone(), usdc.clone(), fwd.clone()));
            (fwd, gw)
        }
    };
    StellarAssetClient::new(&env, &usdc).set_admin(&fwd);
    StellarAssetClient::new(&env, &usdc).mint(&fwd, &FWD_LEFTOVER);

    let relayer_key = SigningKey::from_bytes(&[1u8; 32]);
    let rpk = relayer_key.verifying_key().to_bytes();
    create_classic_account(&env, &rpk, RELAYER_XLM);
    let relayer = g_address(&env, &rpk);
    // The relayer is repaid in USDC, so it holds a USDC trustline (one-time setup).
    StellarAssetClient::new(&env, &usdc).trust(&relayer);
    World {
        env,
        mode,
        xlm,
        usdc,
        usdc_issuer,
        fwd,
        gw,
        relayer_key,
        relayer,
        next_nonce: core::cell::Cell::new(1),
    }
}

/// A recipient key that has no account yet.
pub fn fresh_key(seed: u8) -> SigningKey {
    SigningKey::from_bytes(&[seed; 32])
}

pub fn pk_of(k: &SigningKey) -> [u8; 32] {
    k.verifying_key().to_bytes()
}

/// One prepared landing: who, what was signed, and what will be submitted.
pub struct Landing {
    pub key: SigningKey,
    pub recipient: Address,
    pub msg: Bytes,
    pub att: Bytes,
    pub bind: BytesN<32>,
    pub fee: i128,
    pub xlm: i128,
}

impl World {
    pub fn nonce(&self) -> i64 {
        let n = self.next_nonce.get();
        self.next_nonce.set(n + 1);
        n
    }

    pub fn client(&self) -> GangwayClient<'_> {
        GangwayClient::new(&self.env, &self.gw)
    }

    pub fn xlm_token(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.xlm)
    }

    pub fn usdc_token(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.usdc)
    }

    /// A standard landing of `amount6` (6-decimal) USDC into a fresh key.
    pub fn landing(&self, seed: u8, nonce_byte: u8, amount6: u128) -> Landing {
        let key = fresh_key(seed);
        let recipient = g_address(&self.env, &pk_of(&key));
        let m = Msg::to(&self.env, &recipient, nonce_byte, amount6);
        let msg = m.bytes(&self.env);
        Landing {
            att: attest(&self.env, &msg),
            bind: m.bind(&self.env),
            msg,
            key,
            recipient,
            fee: FEE,
            xlm: XLM_ADVANCE,
        }
    }

    /// The relayer's tree: land(...) with the XLM transfer below it when `xlm > 0`.
    pub fn relayer_root(&self, relayer: &Address, l: &Landing) -> xdr::SorobanAuthorizedInvocation {
        let subs = if l.xlm > 0 {
            vec![call(
                &self.xlm,
                "transfer",
                vec![relayer.into(), (&l.recipient).into(), i128_val(l.xlm)],
                vec![],
            )]
        } else {
            vec![]
        };
        call(
            &self.gw,
            "land",
            vec![
                relayer.into(),
                bytes32_val(&l.bind),
                i128_val(l.fee),
                i128_val(l.xlm),
                (&l.msg).into(),
                (&l.att).into(),
            ],
            subs,
        )
    }

    /// The recipient's tree for the world's relayer (see `recipient_root_for`).
    pub fn recipient_root(
        &self,
        recipient: &Address,
        bind: &BytesN<32>,
        fee: i128,
        xlm: i128,
        with_trust: bool,
    ) -> xdr::SorobanAuthorizedInvocation {
        self.recipient_root_for(&self.relayer, recipient, bind, fee, xlm, with_trust)
    }

    /// The recipient's tree: land(relayer, bind, fee, xlm) -> [trust(me)] [transfer(me, relayer, fee)].
    pub fn recipient_root_for(
        &self,
        relayer: &Address,
        recipient: &Address,
        bind: &BytesN<32>,
        fee: i128,
        xlm: i128,
        with_trust: bool,
    ) -> xdr::SorobanAuthorizedInvocation {
        let mut subs = vec![];
        if with_trust {
            subs.push(call(&self.usdc, "trust", vec![recipient.into()], vec![]));
        }
        if fee > 0 {
            subs.push(call(
                &self.usdc,
                "transfer",
                vec![recipient.into(), relayer.into(), i128_val(fee)],
                vec![],
            ));
        }
        call(
            &self.gw,
            "land",
            vec![
                relayer.into(),
                bytes32_val(bind),
                i128_val(fee),
                i128_val(xlm),
            ],
            subs,
        )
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

    /// Both signatures for the usual case: a brand-new account, signed as submitted.
    pub fn sign_standard(&self, l: &Landing) -> StdVec<xdr::SorobanAuthorizationEntry> {
        vec![
            signed_entry(
                &self.relayer_key,
                self.nonce(),
                SEQ + 100,
                self.relayer_root(&self.relayer, l),
            ),
            signed_entry(
                &l.key,
                self.nonce(),
                SEQ + 100,
                self.recipient_root(&l.recipient, &l.bind, l.fee, l.xlm, true),
            ),
        ]
    }

    pub fn try_submit(
        &self,
        relayer: &Address,
        l: &Landing,
        auths: &[xdr::SorobanAuthorizationEntry],
    ) -> Result<Landed, String> {
        self.try_submit_to(&self.gw, relayer, l, auths)
    }

    /// `try_submit` against any instance of the landing contract.
    pub fn try_submit_to(
        &self,
        gw: &Address,
        relayer: &Address,
        l: &Landing,
        auths: &[xdr::SorobanAuthorizationEntry],
    ) -> Result<Landed, String> {
        self.env.set_auths(auths);
        match GangwayClient::new(&self.env, gw)
            .try_land(relayer, &l.bind, &l.fee, &l.xlm, &l.msg, &l.att)
        {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(e)) => Err(format!("conversion: {:?}", e)),
            Err(Ok(e)) => Err(format!("Gangway::{:?}", e)),
            Err(Err(e)) => Err(format!("{:?} | {}", e, why(&self.env))),
        }
    }

    /// Snapshot of everything a refused landing must leave untouched.
    pub fn snapshot(&self, l: &Landing) -> Snapshot {
        let pk = pk_of(&l.key);
        Snapshot {
            recipient_exists: account_exists(&self.env, &pk),
            recipient_xlm: if account_exists(&self.env, &pk) {
                account_entry(&self.env, &pk).balance
            } else {
                0
            },
            recipient_subentries: if account_exists(&self.env, &pk) {
                account_entry(&self.env, &pk).num_sub_entries
            } else {
                0
            },
            recipient_usdc: self.usdc_or_none(&l.recipient),
            relayer_xlm: self.xlm_token().balance(&self.relayer),
            relayer_usdc: self.usdc_token().balance(&self.relayer),
            gw_xlm: self.xlm_token().balance(&self.gw),
            gw_usdc: self.usdc_token().balance(&self.gw),
            fwd_usdc: self.usdc_token().balance(&self.fwd),
            nonce_used: self.nonce_used(&l.bind),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Snapshot {
    pub recipient_exists: bool,
    pub recipient_xlm: i64,
    pub recipient_subentries: u32,
    pub recipient_usdc: i128,
    pub relayer_xlm: i128,
    pub relayer_usdc: i128,
    pub gw_xlm: i128,
    pub gw_usdc: i128,
    pub fwd_usdc: i128,
    pub nonce_used: bool,
}
