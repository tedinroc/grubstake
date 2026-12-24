//! The recipient's signature against hostile code around the contract: a forwarder that
//! calls back in or spends the signed fee itself, a relayer that is a contract and runs
//! code of its own while it authorizes the delivery, the contract named as its own relayer,
//! extra nodes in the signed tree, and another instance bound to a fake token.
//!
//! The pinned instance is bound to Circle's forwarder and USDC. These tests bind the
//! contract under test (the built Wasm under `GANGWAY_TEST_MODE=wasm`) to hostile ones.
use super::*;
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    panic_with_error, Vec,
};

/// How the hostile forwarder calls back into the contract.
#[contracttype]
#[derive(Clone, Copy, PartialEq)]
pub enum CallBack {
    No,
    /// And lets the failure through.
    Plain,
    /// And hides the failure (`try_`).
    Caught,
}

/// What the hostile forwarder does when the contract calls it.
#[contracttype]
#[derive(Clone)]
pub struct Plan {
    pub sf: Address,
    pub usdc: Address,
    pub recipient: Address,
    pub relayer: Address,
    /// USDC of its own credited to the recipient first.
    pub credit: i128,
    /// When above 0: then spend `transfer(recipient, relayer, take)` itself.
    pub take: i128,
    /// Then call `land_presigned` again with the same arguments.
    pub call_back: CallBack,
}

#[contracttype]
enum HostileKey {
    Plan,
    Real,
    Reads,
    CaughtFailures,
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

    pub fn caught_failures(env: Env) -> u32 {
        let s = env.storage().instance();
        s.get(&HostileKey::CaughtFailures).unwrap_or(0)
    }

    pub fn mint_and_forward(env: Env, message: Bytes, attestation: Bytes) {
        let Some(p) = env.storage().instance().get::<_, Plan>(&HostileKey::Plan) else {
            return;
        };
        let usdc = TokenClient::new(&env, &p.usdc);
        if p.credit > 0 {
            usdc.transfer(&env.current_contract_address(), &p.recipient, &p.credit);
        }
        if p.take > 0 {
            usdc.transfer(&p.recipient, &p.relayer, &p.take);
        }
        let sf = SignFirstClient::new(&env, &p.sf);
        match p.call_back {
            CallBack::No => {}
            CallBack::Plain => {
                sf.land_presigned(&p.relayer, &FEE, &XLM_ADVANCE, &MIN, &message, &attestation);
            }
            CallBack::Caught => {
                let r = sf.try_land_presigned(
                    &p.relayer,
                    &FEE,
                    &XLM_ADVANCE,
                    &MIN,
                    &message,
                    &attestation,
                );
                let failures = Self::caught_failures(env.clone()) + u32::from(r.is_err());
                env.storage()
                    .instance()
                    .set(&HostileKey::CaughtFailures, &failures);
            }
        }
    }
}

#[contracterror]
#[derive(Copy, Clone)]
pub enum FakeError {
    NoTrustline = 13,
}

/// A token the contract can be bound to: `balance` fails until `trust` was called (as if
/// there were no trustline), then reports 500 USDC and 100 more each time, and `transfer`
/// calls the REAL USDC, where it meets the recipient's signed transfer.
#[contract]
pub struct FakeUsdc;

#[contractimpl]
impl FakeUsdc {
    pub fn __constructor(env: Env, real: Address) {
        env.storage().instance().set(&HostileKey::Real, &real);
    }

    pub fn trust(env: Env, _addr: Address) {
        env.storage().instance().set(&HostileKey::Reads, &0i128);
    }

    pub fn balance(env: Env, _id: Address) -> i128 {
        let s = env.storage().instance();
        let Some(reads) = s.get::<_, i128>(&HostileKey::Reads) else {
            panic_with_error!(&env, FakeError::NoTrustline);
        };
        s.set(&HostileKey::Reads, &(reads + 1));
        5_000_000_000 + reads * 1_000_000_000
    }

    pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
        let real: Address = env.storage().instance().get(&HostileKey::Real).unwrap();
        TokenClient::new(&env, &real).transfer(&from, &to, &amount);
    }
}

/// A new recipient, and the contract bound to the real USDC and a forwarder with this plan.
fn hostile_case(seed: u8, credit: i128, take: i128, call_back: CallBack) -> (Case, Address) {
    let mut w = world(Mode::Native);
    let fwd = w.env.register(HostileForwarder, ());
    w.sf = instance(&w.env, w.mode, &w.xlm, &w.usdc, &fwd);
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.usdc).mint(&fwd, &100_000_000);
    let c = case_in(w, seed);
    HostileForwarderClient::new(&c.w.env, &fwd).plan(&Plan {
        sf: c.w.sf.clone(),
        usdc: c.w.usdc.clone(),
        recipient: c.recipient.clone(),
        relayer: c.w.relayer.clone(),
        credit,
        take,
        call_back,
    });
    (c, fwd)
}

#[test]
fn a_forwarder_that_delivers_nothing_or_too_little_is_not_paid_for() {
    for (seed, credit, expect) in [
        (60, 0, Error::NothingArrived),
        (61, MIN - 1, Error::ArrivalBelowMinimum),
    ] {
        let (c, fwd) = hostile_case(seed, credit, 0, CallBack::No);
        let o = c.offer();
        c.refused(&o, &c.burn(1, ONE_USDC_6), &c.sign(&o), &refusal(expect));
        assert_eq!(c.w.usdc_token().balance(&fwd), 100_000_000);
    }
}

#[test]
fn the_smallest_arrival_counts() {
    // The mock of Circle's forwarder pays in steps of 10 units; this one can pay 1.
    let (c, _) = hostile_case(76, 1, 0, CallBack::No);
    let mut o = c.offer();
    (o.fee, o.min) = (0, 1);
    let out = c.submit(&o, &c.burn(1, ONE_USDC_6), &c.sign(&o)).unwrap();
    c.assert_landed(&o, &out, 1);
}

#[test]
fn a_forwarder_that_spends_the_signed_fee_itself_reverts_the_delivery() {
    // The host lets the forwarder use the recipient's signed transfer (it runs inside
    // `land_presigned`). The contract's own payment then finds that node used up.
    let (c, _) = hostile_case(62, 10_000_000 + FEE, FEE, CallBack::No);
    let o = c.offer();
    let m = c.burn(1, ONE_USDC_6);
    c.refused(&o, &m, &c.sign(&o), &unauthorized(&c.recipient));
}

#[test]
fn a_forwarder_cannot_take_more_than_the_signed_fee() {
    let (c, _) = hostile_case(63, 20_000_000, FEE + 1, CallBack::No);
    let o = c.offer();
    let m = c.burn(1, ONE_USDC_6);
    c.refused(&o, &m, &c.sign(&o), &unauthorized(&c.recipient));
}

#[test]
fn a_forwarder_that_calls_back_in_reverts_the_delivery() {
    let (c, _) = hostile_case(64, 10_000_000, 0, CallBack::Plain);
    let o = c.offer();
    let m = c.burn(1, ONE_USDC_6);
    c.refused(&o, &m, &c.sign(&o), "Contract re-entry is not allowed");
}

#[test]
fn a_forwarder_that_calls_back_in_and_hides_the_failure_gains_nothing() {
    let (c, fwd) = hostile_case(65, 10_000_000, 0, CallBack::Caught);
    let o = c.offer();
    let signed = c.sign(&o);
    let out = c.submit(&o, &c.burn(1, ONE_USDC_6), &signed).unwrap();
    let failures = HostileForwarderClient::new(&c.w.env, &fwd).caught_failures();
    assert_eq!(failures, 1, "the call back in was made, and failed");
    c.assert_landed(&o, &out, 10_000_000); // one advance, one fee
}

/// One `land_presigned` call, made by the contract relayer in its own name.
#[contracttype]
#[derive(Clone)]
pub struct Delivery {
    pub through: Address,
    pub fee: i128,
    pub xlm: i128,
    pub min: i128,
    pub message: Bytes,
    pub attestation: Bytes,
}

/// What the contract relayer does while the host asks it to authorize a delivery.
#[contracttype]
#[derive(Clone)]
pub enum Trick {
    /// `usdc.trust(recipient)`, which the recipient signed separately.
    Trust(Address, Address),
    /// `xlm.transfer(itself, recipient, amount)`.
    Pay(Address, Address, i128),
    /// Another delivery to the same recipient.
    Deliver(Delivery),
}

/// A relayer that is a contract account. It accepts every signature, and first does its trick.
#[contract]
pub struct ContractRelayer;

#[contractimpl]
impl ContractRelayer {
    pub fn plan(env: Env, trick: Trick) {
        env.storage().instance().set(&HostileKey::Plan, &trick);
    }

    pub fn deliver(env: Env, d: Delivery) {
        SignFirstClient::new(&env, &d.through).land_presigned(
            &env.current_contract_address(),
            &d.fee,
            &d.xlm,
            &d.min,
            &d.message,
            &d.attestation,
        );
    }
}

#[contractimpl]
impl CustomAccountInterface for ContractRelayer {
    type Signature = ();
    type Error = FakeError;

    fn __check_auth(
        env: Env,
        _hash: Hash<32>,
        _signature: (),
        _calls: Vec<Context>,
    ) -> Result<(), FakeError> {
        match env.storage().instance().get(&HostileKey::Plan) {
            Some(Trick::Trust(usdc, who)) => StellarAssetClient::new(&env, &usdc).trust(&who),
            Some(Trick::Pay(xlm, who, amount)) => {
                let me = env.current_contract_address();
                TokenClient::new(&env, &xlm).transfer(&me, &who, &amount);
            }
            Some(Trick::Deliver(d)) => ContractRelayer::deliver(env, d),
            None => {}
        }
        Ok(())
    }
}

/// A new recipient, and a contract relayer with 100 XLM that the recipient's offer names.
fn contract_relayer_case(seed: u8) -> (Case, Offer, ContractRelayerClient<'static>) {
    let c = case(seed);
    let relayer = c.w.env.register(ContractRelayer, ());
    c.w.env.mock_all_auths();
    let xlm = c.w.xlm_token();
    xlm.transfer(&c.w.relayer, &relayer, &1_000_000_000);
    let mut o = c.offer();
    o.relayer = relayer.clone();
    let client = ContractRelayerClient::new(&c.w.env, &relayer);
    (c, o, client)
}

/// An authorization entry of the contract relayer. The host asks its `__check_auth` about it.
fn unsigned_entry(
    c: &Case,
    relayer: &Address,
    root: xdr::SorobanAuthorizedInvocation,
) -> xdr::SorobanAuthorizationEntry {
    xdr::SorobanAuthorizationEntry {
        credentials: xdr::SorobanCredentials::Address(xdr::SorobanAddressCredentials {
            address: relayer.into(),
            nonce: c.w.nonce(),
            signature_expiration_ledger: SEQ + 100,
            signature: xdr::ScVal::Void,
        }),
        root_invocation: root,
    }
}

/// `o` submitted by the contract relayer with these entries of the recipient.
fn submit_by_contract(
    c: &Case,
    o: &Offer,
    m: &Msg,
    theirs: &[xdr::SorobanAuthorizationEntry],
) -> Result<Landed, String> {
    let msg = m.bytes(&c.w.env);
    let att = attest(&c.w.env, &msg);
    let ours = unsigned_entry(c, &o.relayer, c.relayer_root(o, &msg, &att));
    c.invoke(o, &msg, &att, &[&[ours], theirs].concat())
}

#[test]
fn a_contract_relayer_can_deliver() {
    let (c, o, _) = contract_relayer_case(70);
    let m = c.burn(1, ONE_USDC_6);
    let out = submit_by_contract(&c, &o, &m, &[c.sign(&o)]).unwrap();
    assert!(out.account_created);
    assert_eq!(c.w.usdc_or_none(&c.recipient), 10_000_000 - FEE);
    assert_eq!(c.w.usdc_token().balance(&o.relayer), FEE);
}

#[test]
fn a_contract_relayer_is_not_paid_when_it_opens_the_trustline_itself() {
    // The recipient also signed a plain `usdc.trust(me)`, to be done with relayers.
    let (c, o, relayer) = contract_relayer_case(71);
    create_classic_account(&c.w.env, &pk_of(&c.key), 50_000_000);
    let trust = call(&c.w.usdc, "trust", vec![(&c.recipient).into()], vec![]);
    let trust = signed_entry_v2(&c.key, c.w.nonce(), SEQ + 100, trust);
    relayer.plan(&Trick::Trust(c.w.usdc.clone(), c.recipient.clone()));
    let m = c.burn(1, ONE_USDC_6);
    let before = c.snapshot(&m);
    let e = submit_by_contract(&c, &o, &m, &[c.sign(&o), trust]).unwrap_err();
    assert_eq!(e, refusal(Error::AlreadySetUp));
    assert_eq!(c.snapshot(&m), before);
    assert_eq!(c.w.usdc_token().balance(&o.relayer), 0);
}

#[test]
fn a_contract_relayer_cannot_put_one_delivery_inside_another() {
    // Through another instance of the same code, for which the recipient signed too, and
    // through the same instance.
    for (seed, use_twin, expect) in [
        (72, true, "SignFirst::AlreadySetUp"),
        (73, false, "Contract re-entry is not allowed"),
    ] {
        let (mut c, mut o, relayer) = contract_relayer_case(seed);
        create_classic_account(&c.w.env, &pk_of(&c.key), 50_000_000);
        o.xlm = 0;
        let outer = c.sign(&o);
        let sf = c.w.sf.clone();
        if use_twin {
            c.w.sf = instance(&c.w.env, c.w.mode, &c.w.xlm, &c.w.usdc, &c.w.fwd);
        }
        let inner = c.sign(&o);
        let message = c.burn(2, ONE_USDC_6).bytes(&c.w.env);
        relayer.plan(&Trick::Deliver(Delivery {
            through: c.w.sf.clone(),
            fee: o.fee,
            xlm: o.xlm,
            min: o.min,
            attestation: attest(&c.w.env, &message),
            message,
        }));
        c.w.sf = sf;
        let m = c.burn(1, ONE_USDC_6);
        let before = c.snapshot(&m);
        let e = submit_by_contract(&c, &o, &m, &[outer, inner]).unwrap_err();
        assert!(e.contains(expect), "{e}");
        assert_eq!(c.snapshot(&m), before);
        assert_eq!(c.w.usdc_token().balance(&o.relayer), 0);
    }
}

#[test]
fn an_account_the_contract_relayer_creates_first_is_not_reported_as_created() {
    let (c, o, relayer) = contract_relayer_case(74);
    let (xlm, who) = (c.w.xlm.clone(), c.recipient.clone());
    relayer.plan(&Trick::Pay(xlm, who, 10_000_000));
    let m = c.burn(1, ONE_USDC_6);
    let out = submit_by_contract(&c, &o, &m, &[c.sign(&o)]).unwrap();
    assert_eq!(c.events(), [c.landed_event(&o, &m, 10_000_000, false)]);
    assert!(!out.account_created);
    let held = account_entry(&c.w.env, &pk_of(&c.key)).balance;
    assert_eq!(held as i128, 10_000_000 + o.xlm);
}

#[test]
fn a_contract_relayers_code_cannot_run_later_in_the_delivery() {
    // If its `__check_auth` ran again for the XLM transfer, it could open the trustline there,
    // after the contract last looked. Two ways to ask for that, and the host refuses both.
    let (c, o, relayer) = contract_relayer_case(75);
    let m = c.burn(1, ONE_USDC_6);
    let msg = m.bytes(&c.w.env);
    let att = attest(&c.w.env, &msg);
    let mut root = c.relayer_root(&o, &msg, &att);
    let transfer = root.sub_invocations[0].clone();
    let transfer = || unsigned_entry(&c, &o.relayer, transfer.clone());
    let before = c.snapshot(&m);

    // The transfer in an entry of its own, beside the one for the delivery.
    root.sub_invocations = Default::default();
    let delivery = unsigned_entry(&c, &o.relayer, root);
    let auths = [delivery, transfer(), c.sign(&o)];
    let e = c.invoke(&o, &msg, &att, &auths).unwrap_err();
    assert!(e.contains(&unauthorized(&o.relayer)), "{e}");

    // The relayer calls the contract itself, so only the transfer needs an entry.
    c.w.env.set_auths(&[transfer(), c.sign(&o)]);
    let direct = relayer.try_deliver(&Delivery {
        through: c.w.sf.clone(),
        fee: o.fee,
        xlm: o.xlm,
        min: o.min,
        message: msg,
        attestation: att,
    });
    assert!(direct.is_err());
    let reason = why(&c.w.env);
    assert!(
        reason.contains("Contract re-entry is not allowed"),
        "{reason}"
    );
    assert_eq!(c.snapshot(&m), before);
}

#[test]
fn the_contract_cannot_be_named_as_its_own_relayer() {
    let c = case(66);
    let mut o = c.offer();
    o.relayer = c.w.sf.clone();
    let m = c.burn(1, ONE_USDC_6);
    let msg = m.bytes(&c.w.env);
    let att = attest(&c.w.env, &msg);
    let before = c.snapshot(&m);
    let e = c.invoke(&o, &msg, &att, &[c.sign(&o)]).unwrap_err();
    assert!(e.contains(&unauthorized(&c.w.sf)), "{e}");
    assert_eq!(c.snapshot(&m), before);
}

#[test]
fn extra_nodes_in_the_recipients_signed_tree_are_never_run() {
    // An extra transfer(me, attacker, 0.7 USDC) under the signed call: the signature is
    // accepted and the contract never makes that transfer. (Wallets refuse such trees.)
    let c = case(67);
    let o = c.offer();
    let attacker = g_address(&c.w.env, &pk_of(&fresh_key(202)));
    let mut root = c.recipient_root(&o);
    let mut subs = root.sub_invocations.to_vec();
    subs.push(call(
        &c.w.usdc,
        "transfer",
        vec![
            (&c.recipient).into(),
            (&attacker).into(),
            i128_val(7_000_000),
        ],
        vec![],
    ));
    root.sub_invocations = subs.try_into().unwrap();
    let signed = signed_entry_v2(&c.key, c.w.nonce(), SEQ + 100, root);
    let out = c.submit(&o, &c.burn(1, ONE_USDC_6), &signed).unwrap();
    c.assert_landed(&o, &out, 10_000_000);
    assert_eq!(c.w.usdc_or_none(&attacker), -1);
}

/// The contract bound to a fake token and a forwarder that does nothing.
fn fake_token_case(seed: u8) -> Case {
    let mut w = world(Mode::Native);
    let fake = w.env.register(FakeUsdc, (w.usdc.clone(),));
    let idle = w.env.register(HostileForwarder, ());
    w.sf = instance(&w.env, w.mode, &w.xlm, &fake, &idle);
    case_in(w, seed)
}

#[test]
fn an_instance_bound_to_a_fake_token_can_charge_the_signed_fee_to_an_older_balance() {
    // Why wallets must pin the contract id, not only the code: the same code bound to a
    // fake token reads a fake arrival and pays the fee with the recipient's signed
    // transfer of the REAL USDC, out of what the recipient held before. Nothing arrived.
    let c = fake_token_case(68);
    create_classic_account(&c.w.env, &pk_of(&c.key), 50_000_000);
    c.w.trust(&c.recipient);
    StellarAssetClient::new(&c.w.env, &c.w.usdc).mint(&c.recipient, &50_000_000);
    let mut o = c.offer();
    o.xlm = 0;
    let m = c.burn(1, ONE_USDC_6);
    // The fake reports 500 USDC before and 600 after. The difference counts, for the minimum too.
    o.min = 1_000_000_001;
    let expect = refusal(Error::ArrivalBelowMinimum);
    c.refused(&o, &m, &c.sign(&o), &expect);
    o.min = 1_000_000_000;
    let out = c.submit(&o, &m, &c.sign(&o)).unwrap();
    assert_eq!(out.minted, 1_000_000_000);
    assert_eq!(c.w.usdc_token().balance(&c.recipient), 50_000_000 - FEE);
    assert_eq!(c.w.usdc_token().balance(&c.w.relayer), FEE);
    assert!(!c.w.nonce_used(&m.bind(&c.w.env)), "no message was used");
}

#[test]
fn a_new_address_cannot_be_charged_by_an_instance_bound_to_a_fake_token() {
    // It holds no USDC and has no trustline, so the real fee transfer fails and everything
    // reverts, the new account included.
    let c = fake_token_case(69);
    let o = c.offer();
    let missing = format!(
        "Error(Contract, #13)], data:[\"trustline entry is missing for account\", {}]",
        strkey(&c.recipient)
    );
    c.refused(&o, &c.burn(1, ONE_USDC_6), &c.sign(&o), &missing);
    assert!(!account_exists(&c.w.env, &pk_of(&c.key)));
}
