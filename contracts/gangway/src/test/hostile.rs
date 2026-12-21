//! The recipient's signature against hostile code around the landing contract:
//! another instance of the same code bound to other contracts, a forwarder that
//! tries to spend the recipient's signed fee itself, the landing contract named
//! as its own relayer, and extra nodes in the recipient's signed tree.
//!
//! Under `GANGWAY_TEST_MODE=wasm` the look-alike instances run the built Wasm too,
//! so "the same code" means the same Wasm hash as the real instance.
use super::refusals::{copy, funded_recipient, refused_then_lands};
use super::*;
use soroban_sdk::{contract, contractimpl, contracttype};

/// What the hostile forwarder does when the landing contract calls it.
#[contracttype]
#[derive(Clone)]
pub struct Plan {
    pub usdc: Address,
    pub recipient: Address,
    pub relayer: Address,
    /// When above 0: spend the recipient's signed `transfer(recipient, relayer, fee)` itself.
    pub take: i128,
    /// USDC of its own credited to the recipient afterwards.
    pub credit: i128,
}

#[contracttype]
enum HostileKey {
    Plan,
    Real,
    Reads,
}

/// A forwarder with Circle's entry point that ignores the message and follows its plan
/// (with no plan it does nothing at all).
#[contract]
pub struct HostileForwarder;

#[contractimpl]
impl HostileForwarder {
    pub fn plan(env: Env, plan: Plan) {
        env.storage().instance().set(&HostileKey::Plan, &plan);
    }

    pub fn mint_and_forward(env: Env, _message: Bytes, _attestation: Bytes) {
        let Some(p) = env.storage().instance().get::<_, Plan>(&HostileKey::Plan) else {
            return;
        };
        let usdc = TokenClient::new(&env, &p.usdc);
        if p.take > 0 {
            usdc.transfer(&p.recipient, &p.relayer, &p.take);
        }
        if p.credit > 0 {
            usdc.transfer(&env.current_contract_address(), &p.recipient, &p.credit);
        }
    }
}

/// A token a look-alike instance can be bound to: `trust` does nothing, `balance`
/// reports 0 and then 100 USDC (so a "mint" seems to arrive), and `transfer` calls
/// the REAL USDC, where it meets the recipient's signed `transfer(me, relayer, fee)`.
#[contract]
pub struct FakeUsdc;

#[contractimpl]
impl FakeUsdc {
    pub fn __constructor(env: Env, real: Address) {
        env.storage().instance().set(&HostileKey::Real, &real);
        env.storage().instance().set(&HostileKey::Reads, &0i128);
    }

    pub fn trust(_env: Env, _addr: Address) {}

    pub fn balance(env: Env, _id: Address) -> i128 {
        let reads: i128 = env.storage().instance().get(&HostileKey::Reads).unwrap();
        env.storage()
            .instance()
            .set(&HostileKey::Reads, &(reads + 1));
        reads * 1_000_000_000
    }

    pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
        let real: Address = env.storage().instance().get(&HostileKey::Real).unwrap();
        TokenClient::new(&env, &real).transfer(&from, &to, &amount);
    }
}

/// Another instance of the landing contract's code (the built Wasm in Wasm mode),
/// bound to any token and forwarder.
fn look_alike(w: &World, usdc: &Address, fwd: &Address) -> Address {
    let args = (w.xlm.clone(), usdc.clone(), fwd.clone());
    match w.mode {
        Mode::Native => w.env.register(Gangway, args),
        Mode::Wasm => w.env.register(wasm("gangway").as_slice(), args),
    }
}

/// The same signed tree, rooted at another contract.
fn rehome(
    mut inv: xdr::SorobanAuthorizedInvocation,
    contract: &Address,
) -> xdr::SorobanAuthorizedInvocation {
    if let xdr::SorobanAuthorizedFunction::ContractFn(ref mut f) = inv.function {
        f.contract_address = contract.into();
    }
    inv
}

/// Both signatures, as made for the real instance, rooted at `contract` instead.
fn signed_for(
    w: &World,
    contract: &Address,
    l: &Landing,
    with_trust: bool,
) -> std::vec::Vec<xdr::SorobanAuthorizationEntry> {
    vec![
        signed_entry(
            &w.relayer_key,
            w.nonce(),
            SEQ + 100,
            rehome(w.relayer_root(&w.relayer, l), contract),
        ),
        signed_entry(
            &l.key,
            w.nonce(),
            SEQ + 100,
            rehome(
                w.recipient_root(&l.recipient, &l.bind, l.fee, l.xlm, with_trust),
                contract,
            ),
        ),
    ]
}

/// The code a contract instance runs (the hash a wallet could pin).
fn executable(w: &World, contract: &Address) -> xdr::ContractExecutable {
    let key = Rc::new(xdr::LedgerKey::ContractData(xdr::LedgerKeyContractData {
        contract: contract.into(),
        key: xdr::ScVal::LedgerKeyContractInstance,
        durability: xdr::ContractDataDurability::Persistent,
    }));
    let (entry, _) = w.env.host().get_ledger_entry(&key).unwrap().unwrap();
    match &entry.data {
        xdr::LedgerEntryData::ContractData(d) => match &d.val {
            xdr::ScVal::ContractInstance(i) => i.executable.clone(),
            _ => panic!("not a contract instance"),
        },
        _ => panic!("not contract data"),
    }
}

/// A look-alike instance bound to the real USDC and a hostile forwarder, and a
/// recipient that already holds 5 USDC from before.
fn hostile_world(take: i128, credit: i128) -> (World, Address, Landing) {
    let w = world(Mode::Native);
    let fwd = w.env.register(HostileForwarder, ());
    let c2 = look_alike(&w, &w.usdc, &fwd);
    let l = funded_recipient(&w, 170, 110, 50_000_000);
    StellarAssetClient::new(&w.env, &w.usdc).mint(&fwd, &100_000_000);
    HostileForwarderClient::new(&w.env, &fwd).plan(&Plan {
        usdc: w.usdc.clone(),
        recipient: l.recipient.clone(),
        relayer: w.relayer.clone(),
        take,
        credit,
    });
    (w, c2, l)
}

#[derive(Debug, PartialEq, Eq)]
struct Balances {
    recipient_usdc: i128,
    relayer_usdc: i128,
    relayer_xlm: i128,
}

fn balances(w: &World, l: &Landing) -> Balances {
    Balances {
        recipient_usdc: w.usdc_or_none(&l.recipient),
        relayer_usdc: w.usdc_token().balance(&w.relayer),
        relayer_xlm: w.xlm_token().balance(&w.relayer),
    }
}

#[test]
fn a_look_alike_instance_whose_forwarder_delivers_nothing_cannot_charge_an_older_balance() {
    let (w, c2, l) = hostile_world(0, 0);
    let before = balances(&w, &l);
    let auths = signed_for(&w, &c2, &l, false);
    let err = w.try_submit_to(&c2, &w.relayer, &l, &auths).unwrap_err();
    assert_eq!(err, "Gangway::NothingArrived");
    assert_eq!(balances(&w, &l), before);
    assert_eq!(before.recipient_usdc, 50_000_000);
}

#[test]
fn a_forwarder_that_spends_the_signed_fee_itself_and_credits_nothing_is_refused_as_nothing_arrived()
{
    // The host lets the forwarder use the recipient's signed transfer node (it runs
    // inside `land`), but the measured balance difference is negative: refused.
    let (w, c2, l) = hostile_world(FEE, 0);
    let before = balances(&w, &l);
    let auths = signed_for(&w, &c2, &l, false);
    let err = w.try_submit_to(&c2, &w.relayer, &l, &auths).unwrap_err();
    assert_eq!(err, "Gangway::NothingArrived");
    assert_eq!(balances(&w, &l), before);
}

#[test]
fn the_signed_fee_is_paid_at_most_once_even_when_a_hostile_forwarder_spends_it_first() {
    // The forwarder takes the fee through the recipient's signed node and credits two
    // fees, so one fee seems to arrive. The landing's own fee payment then finds the
    // node used up: the host refuses it and the whole landing reverts.
    let (w, c2, l) = hostile_world(FEE, 2 * FEE);
    let before = balances(&w, &l);
    let auths = signed_for(&w, &c2, &l, false);
    let err = w.try_submit_to(&c2, &w.relayer, &l, &auths).unwrap_err();
    assert!(err.contains(&unauthorized(&l.recipient)), "{err}");
    assert_eq!(balances(&w, &l), before);
}

#[test]
fn the_landing_contract_cannot_be_named_as_its_own_relayer() {
    let w = world(Mode::Native);
    let l = w.landing(171, 111, ONE_USDC_6);
    let auths = vec![signed_entry(
        &l.key,
        w.nonce(),
        SEQ + 100,
        w.recipient_root_for(&w.gw, &l.recipient, &l.bind, l.fee, l.xlm, true),
    )];
    refused_then_lands(&w, &w.gw, &l, &auths, &unauthorized(&w.gw), Some(&copy(&l)));
}

#[test]
fn extra_nodes_in_the_recipients_signed_tree_are_never_run() {
    // An extra transfer(me, attacker, 0.7 USDC) under the signed `land`: the signature
    // is accepted and the landing never calls it. (Wallets refuse such trees anyway.)
    let w = world(Mode::Native);
    let l = w.landing(172, 112, ONE_USDC_6);
    let attacker = g_address(&w.env, &pk_of(&fresh_key(173)));
    let mut root = w.recipient_root(&l.recipient, &l.bind, l.fee, l.xlm, true);
    let mut subs = root.sub_invocations.to_vec();
    subs.push(call(
        &w.usdc,
        "transfer",
        vec![
            (&l.recipient).into(),
            (&attacker).into(),
            i128_val(7_000_000),
        ],
        vec![],
    ));
    root.sub_invocations = subs.try_into().unwrap();
    let auths = vec![
        signed_entry(
            &w.relayer_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&w.relayer, &l),
        ),
        signed_entry(&l.key, w.nonce(), SEQ + 100, root),
    ];
    let out = w.try_submit(&w.relayer, &l, &auths).unwrap();
    assert_eq!(out.minted, 10_000_000);
    assert_eq!(w.usdc_token().balance(&l.recipient), 10_000_000 - FEE);
    assert_eq!(w.usdc_or_none(&attacker), -1);
}

#[test]
fn a_look_alike_instance_bound_to_a_fake_token_can_charge_the_signed_fee_to_an_older_balance() {
    // Why wallets must pin the instance id, not only the code: the same code bound to
    // a fake token reads a fake arrival and pays the fee with the recipient's signed
    // transfer of the REAL USDC, out of what the recipient held before. Nothing arrived.
    let w = world(Mode::Native);
    let fake = w.env.register(FakeUsdc, (w.usdc.clone(),));
    let idle = w.env.register(HostileForwarder, ());
    let c2 = look_alike(&w, &fake, &idle);
    if let Mode::Wasm = w.mode {
        assert_eq!(executable(&w, &c2), executable(&w, &w.gw), "same Wasm");
    }
    let l = funded_recipient(&w, 174, 113, 50_000_000);
    let relayer_usdc = w.usdc_token().balance(&w.relayer);
    // Exactly the tree a wallet checking only the token and the fee would accept:
    // c2.land(relayer, bind, fee, 0) -> USDC.transfer(me, relayer, fee).
    let auths = signed_for(&w, &c2, &l, false);
    let out = w.try_submit_to(&c2, &w.relayer, &l, &auths).unwrap();
    assert_eq!(out.minted, 1_000_000_000, "what the fake token reported");
    assert_eq!(w.usdc_token().balance(&l.recipient), 50_000_000 - FEE);
    assert_eq!(w.usdc_token().balance(&w.relayer), relayer_usdc + FEE);
    assert!(!w.nonce_used(&l.bind), "the CCTP message never landed");
}

#[test]
fn a_fresh_key_cannot_be_charged_by_a_look_alike_instance() {
    // The demo's key has no account and no older USDC: the look-alike's fee transfer
    // of the real USDC finds no trustline, and everything reverts (no account either).
    let w = world(Mode::Native);
    let fake = w.env.register(FakeUsdc, (w.usdc.clone(),));
    let idle = w.env.register(HostileForwarder, ());
    let c2 = look_alike(&w, &fake, &idle);
    let l = w.landing(175, 114, ONE_USDC_6);
    let before = w.snapshot(&l);
    let auths = signed_for(&w, &c2, &l, false);
    let err = w.try_submit_to(&c2, &w.relayer, &l, &auths).unwrap_err();
    let missing = format!(
        "Error(Contract, #13)], data:[\"trustline entry is missing for account\", {}]",
        strkey(&l.recipient)
    );
    assert!(err.contains(&missing), "{err}");
    assert_eq!(w.snapshot(&l), before);
    assert!(!account_exists(&w.env, &pk_of(&l.key)));
}
