//! Landings that must succeed, and what each one leaves on the ledger.
use super::*;
use crate::LandedEvent;
use soroban_sdk::testutils::{storage::Instance as _, Events as _};
use soroban_sdk::Event as _;

fn assert_new_account_landing(w: &World, l: &Landing, out: &Landed) {
    let env = &w.env;
    let pk = pk_of(&l.key);
    assert!(out.account_created);
    assert_eq!(
        out.minted, 10_000_000,
        "1 USDC = 10,000,000 units at 7 decimals"
    );
    assert_eq!(out.fee, FEE);
    assert_eq!(out.xlm, XLM_ADVANCE);
    // 1. account created with the advance
    assert!(account_exists(env, &pk));
    let a = account_entry(env, &pk);
    assert_eq!(a.balance as i128, XLM_ADVANCE);
    // 3. trustline opened
    assert_eq!(a.num_sub_entries, 1);
    // 4 + 5. USDC credited, fee repaid
    assert_eq!(w.usdc_token().balance(&l.recipient), 10_000_000 - FEE);
    assert_eq!(w.usdc_token().balance(&w.relayer), FEE);
    // the contract keeps nothing
    assert_eq!(w.usdc_token().balance(&w.gw), 0);
    assert_eq!(w.xlm_token().balance(&w.gw), 0);
}

fn happy(mode: Mode) {
    let w = world(mode);
    let l = w.landing(70, 7, ONE_USDC_6);
    assert!(
        !account_exists(&w.env, &pk_of(&l.key)),
        "Horizon would answer 404"
    );
    let relayer_xlm = w.xlm_token().balance(&w.relayer);
    let auths = w.sign_standard(&l);
    let out = w.try_submit(&w.relayer, &l, &auths).unwrap();
    if let Mode::Wasm = mode {
        let r = w.env.cost_estimate().resources();
        std::println!(
            "wasm land(): instructions={} mem_bytes={} disk_read_entries={} write_entries={} write_bytes={}",
            r.instructions, r.mem_bytes, r.disk_read_entries, r.write_entries, r.write_bytes
        );
    }
    assert_new_account_landing(&w, &l, &out);
    assert_eq!(relayer_xlm - w.xlm_token().balance(&w.relayer), XLM_ADVANCE);
}

#[test]
fn lands_into_an_address_with_no_account_native() {
    happy(Mode::Native);
}

#[test]
fn lands_into_an_address_with_no_account_wasm() {
    happy(Mode::Wasm);
}

#[test]
fn landed_event_records_the_whole_landing() {
    let w = world(Mode::Native);
    let l = w.landing(71, 8, ONE_USDC_6);
    let auths = w.sign_standard(&l);
    w.try_submit(&w.relayer, &l, &auths).unwrap();
    let expected = LandedEvent {
        recipient: l.recipient.clone(),
        bind: l.bind.clone(),
        relayer: w.relayer.clone(),
        minted: 10_000_000,
        fee: FEE,
        xlm: XLM_ADVANCE,
        account_created: true,
    };
    let ours = w.env.events().all().filter_by_contract(&w.gw);
    assert_eq!(
        ours.events().len(),
        1,
        "exactly one event from the landing contract"
    );
    assert_eq!(ours.events()[0], expected.to_xdr(&w.env, &w.gw));
}

#[test]
fn landing_works_with_cap71_v2_credentials() {
    let w = world(Mode::Native);
    let l = w.landing(72, 9, ONE_USDC_6);
    let auths = vec![
        signed_entry(
            &w.relayer_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&w.relayer, &l),
        ),
        signed_entry_v2(
            &l.key,
            w.nonce(),
            SEQ + 100,
            w.recipient_root(&l.recipient, &l.bind, l.fee, l.xlm, true),
        ),
    ];
    let out = w.try_submit(&w.relayer, &l, &auths).unwrap();
    assert_new_account_landing(&w, &l, &out);
}

#[test]
fn a_second_relayer_lands_when_the_recipient_signs_for_it() {
    // Any relayer can do the job, but only the one the recipient's signature names.
    let w = world(Mode::Native);
    let l = w.landing(73, 10, ONE_USDC_6);
    let other_key = fresh_key(200);
    create_classic_account(&w.env, &pk_of(&other_key), RELAYER_XLM);
    let other = g_address(&w.env, &pk_of(&other_key));
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.usdc).trust(&other);
    let auths = vec![
        signed_entry(&other_key, w.nonce(), SEQ + 100, w.relayer_root(&other, &l)),
        signed_entry(
            &l.key,
            w.nonce(),
            SEQ + 100,
            w.recipient_root_for(&other, &l.recipient, &l.bind, l.fee, l.xlm, true),
        ),
    ];
    let out = w.try_submit(&other, &l, &auths).unwrap();
    assert!(out.account_created);
    assert_eq!(w.usdc_token().balance(&other), FEE);
    assert_eq!(w.usdc_token().balance(&w.relayer), 0);
}

#[test]
fn zero_fee_landing_needs_no_transfer_in_the_signature() {
    let w = world(Mode::Native);
    let mut l = w.landing(74, 11, ONE_USDC_6);
    l.fee = 0;
    let auths = w.sign_standard(&l);
    let out = w.try_submit(&w.relayer, &l, &auths).unwrap();
    assert_eq!(out.fee, 0);
    assert_eq!(w.usdc_token().balance(&l.recipient), 10_000_000);
    assert_eq!(w.usdc_token().balance(&w.relayer), 0);
}

#[test]
fn fee_equal_to_the_whole_arrival_is_allowed() {
    let w = world(Mode::Native);
    let mut l = w.landing(75, 12, ONE_USDC_6);
    l.fee = 10_000_000;
    let auths = w.sign_standard(&l);
    let out = w.try_submit(&w.relayer, &l, &auths).unwrap();
    assert_eq!(out.minted, out.fee);
    assert_eq!(w.usdc_token().balance(&l.recipient), 0);
}

#[test]
fn existing_account_signed_without_an_advance_gets_none() {
    let w = world(Mode::Native);
    let mut l = w.landing(76, 13, ONE_USDC_6);
    l.xlm = 0; // the wallet sees a funded account and signs no advance
    let pk = pk_of(&l.key);
    create_classic_account(&w.env, &pk, 50_000_000); // 5 XLM, no trustline
    let auths = vec![
        signed_entry(
            &w.relayer_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&w.relayer, &l),
        ),
        signed_entry(
            &l.key,
            w.nonce(),
            SEQ + 100,
            w.recipient_root(&l.recipient, &l.bind, l.fee, l.xlm, true),
        ),
    ];
    let relayer_xlm = w.xlm_token().balance(&w.relayer);
    let out = w.try_submit(&w.relayer, &l, &auths).unwrap();
    assert!(!out.account_created);
    assert_eq!(
        out.xlm, 0,
        "no XLM advanced to an account that already exists"
    );
    assert_eq!(w.xlm_token().balance(&w.relayer), relayer_xlm);
    assert_eq!(
        account_entry(&w.env, &pk).num_sub_entries,
        1,
        "trustline opened"
    );
    assert_eq!(w.usdc_token().balance(&l.recipient), 10_000_000 - FEE);
}

#[test]
fn existing_account_with_trustline_lands_like_a_plain_mint() {
    let w = world(Mode::Native);
    let mut l = w.landing(77, 14, ONE_USDC_6);
    l.xlm = 0;
    let pk = pk_of(&l.key);
    create_classic_account(&w.env, &pk, 50_000_000);
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.usdc).trust(&l.recipient);
    // trust() is a no-op now and asks for no authorization, so the signature omits it
    let auths = vec![
        signed_entry(
            &w.relayer_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&w.relayer, &l),
        ),
        signed_entry(
            &l.key,
            w.nonce(),
            SEQ + 100,
            w.recipient_root(&l.recipient, &l.bind, l.fee, l.xlm, false),
        ),
    ];
    let out = w.try_submit(&w.relayer, &l, &auths).unwrap();
    assert!(!out.account_created);
    assert_eq!(out.xlm, 0);
    assert_eq!(out.minted, 10_000_000);
    assert_eq!(account_entry(&w.env, &pk).num_sub_entries, 1);
    assert_eq!(w.usdc_token().balance(&l.recipient), 10_000_000 - FEE);
    assert_eq!(w.usdc_token().balance(&w.relayer), FEE);
}

#[test]
fn the_same_signed_tree_lands_whether_or_not_the_account_exists() {
    // A wallet signs the full tree (advance + trust + fee) without knowing what the
    // ledger will hold at apply time; an unused signed node is accepted by the host.
    for already_set_up in [false, true] {
        let w = world(Mode::Native);
        let l = w.landing(78, 15, ONE_USDC_6);
        let pk = pk_of(&l.key);
        if already_set_up {
            create_classic_account(&w.env, &pk, 50_000_000);
            w.env.mock_all_auths();
            StellarAssetClient::new(&w.env, &w.usdc).trust(&l.recipient);
        }
        let relayer_xlm = w.xlm_token().balance(&w.relayer);
        let auths = w.sign_standard(&l);
        let out = w.try_submit(&w.relayer, &l, &auths).unwrap();
        assert_eq!(out.account_created, !already_set_up);
        assert_eq!(out.minted, 10_000_000);
        assert_eq!(w.usdc_token().balance(&l.recipient), 10_000_000 - FEE);
        assert_eq!(w.usdc_token().balance(&w.relayer), FEE);
        assert_eq!(relayer_xlm - w.xlm_token().balance(&w.relayer), XLM_ADVANCE);
        assert_eq!(account_entry(&w.env, &pk).num_sub_entries, 1);
    }
}

#[test]
fn new_account_can_move_its_usdc_and_pay_its_own_fee() {
    // 1.6 XLM leaves 0.1 XLM above the 1.5 XLM minimum: the new account is usable.
    let w = world(Mode::Native);
    let l = w.landing(79, 16, ONE_USDC_6);
    let auths = w.sign_standard(&l);
    w.try_submit(&w.relayer, &l, &auths).unwrap();
    let pk = pk_of(&l.key);
    let a = account_entry(&w.env, &pk);
    let min_balance = 2 * BASE_RESERVE as i64 + a.num_sub_entries as i64 * BASE_RESERVE as i64;
    assert_eq!(a.balance - min_balance, 1_000_000, "0.1 XLM spendable");
    // the recipient moves its USDC with its own real signature
    let dest = w.relayer.clone();
    let root = call(
        &w.usdc,
        "transfer",
        vec![(&l.recipient).into(), (&dest).into(), i128_val(1_000_000)],
        vec![],
    );
    w.env
        .set_auths(&[signed_entry(&l.key, w.nonce(), SEQ + 100, root)]);
    w.usdc_token().transfer(&l.recipient, &dest, &1_000_000);
    assert_eq!(
        w.usdc_token().balance(&l.recipient),
        10_000_000 - FEE - 1_000_000
    );
}

#[test]
fn trailing_hook_bytes_after_the_strkey_are_ignored() {
    let w = world(Mode::Native);
    let key = fresh_key(80);
    let recipient = g_address(&w.env, &pk_of(&key));
    let mut m = Msg::to(&w.env, &recipient, 17, ONE_USDC_6);
    m.trailing = vec![0xAB; 32];
    let msg = m.bytes(&w.env);
    let l = Landing {
        att: attest(&w.env, &msg),
        bind: m.bind(&w.env),
        msg,
        key,
        recipient,
        fee: FEE,
        xlm: XLM_ADVANCE,
    };
    let auths = w.sign_standard(&l);
    assert!(
        w.try_submit(&w.relayer, &l, &auths)
            .unwrap()
            .account_created
    );
}

#[test]
fn config_reports_the_bound_contracts() {
    let w = world(Mode::Native);
    assert_eq!(
        w.client().config(),
        (w.xlm.clone(), w.usdc.clone(), w.fwd.clone())
    );
}

#[test]
fn landing_tops_the_contract_up_to_thirty_days_and_no_further() {
    // A fresh test deployment lives less than 30 days: the landing tops it up to
    // exactly 30 days, not to the network maximum (the 79 XLM testnet lesson).
    let w = world(Mode::Native);
    let ttl = |w: &World| {
        w.env
            .as_contract(&w.gw, || w.env.storage().instance().get_ttl())
    };
    assert!(ttl(&w) < crate::KEEP_ALIVE_LEDGERS);
    let l = w.landing(81, 18, ONE_USDC_6);
    let auths = w.sign_standard(&l);
    w.try_submit(&w.relayer, &l, &auths).unwrap();
    assert_eq!(ttl(&w), crate::KEEP_ALIVE_LEDGERS);
    let max = w.env.as_contract(&w.gw, || w.env.storage().max_ttl());
    assert!(crate::KEEP_ALIVE_LEDGERS < max);
}

#[test]
fn landing_leaves_a_longer_lifetime_alone() {
    // After the deployer extends the contract, landings pay no rent at all.
    let w = world(Mode::Native);
    let long = w.env.as_contract(&w.gw, || {
        let max = w.env.storage().max_ttl();
        w.env.storage().instance().extend_ttl(max, max);
        w.env.storage().instance().get_ttl()
    });
    let l = w.landing(87, 24, ONE_USDC_6);
    let auths = w.sign_standard(&l);
    w.try_submit(&w.relayer, &l, &auths).unwrap();
    let after = w
        .env
        .as_contract(&w.gw, || w.env.storage().instance().get_ttl());
    assert_eq!(after, long);
}

#[test]
fn baseline_b0_direct_mint_to_an_address_with_no_account_fails() {
    // Without the landing contract, Circle's forwarder cannot pay a G address
    // that has no account or no trustline; the message stays claimable.
    let w = world(Mode::Native);
    let fwd = mock_forwarder::MockForwarderClient::new(&w.env, &w.fwd);
    let l = w.landing(82, 19, ONE_USDC_6);
    assert!(fwd.try_mint_and_forward(&l.msg, &l.att).is_err());
    let reason = why(&w.env);
    assert!(
        reason.contains("Error(Contract, #13)"),
        "missing trustline/account: {reason}"
    );
    assert!(!account_exists(&w.env, &pk_of(&l.key)));
    assert!(!w.nonce_used(&l.bind), "the message is still claimable");
    // ... and the same message then lands through the contract.
    let auths = w.sign_standard(&l);
    assert!(
        w.try_submit(&w.relayer, &l, &auths)
            .unwrap()
            .account_created
    );
}

#[test]
fn minted_counts_only_what_arrived_when_the_recipient_holds_older_usdc() {
    let w = world(Mode::Native);
    let mut l = w.landing(83, 20, ONE_USDC_6);
    l.xlm = 0;
    create_classic_account(&w.env, &pk_of(&l.key), 50_000_000);
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.usdc).trust(&l.recipient);
    StellarAssetClient::new(&w.env, &w.usdc).mint(&l.recipient, &30_000_000); // 3 USDC already held
    let auths = vec![
        signed_entry(
            &w.relayer_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&w.relayer, &l),
        ),
        signed_entry(
            &l.key,
            w.nonce(),
            SEQ + 100,
            w.recipient_root(&l.recipient, &l.bind, l.fee, l.xlm, false),
        ),
    ];
    let out = w.try_submit(&w.relayer, &l, &auths).unwrap();
    assert_eq!(
        out.minted, 10_000_000,
        "only the arrival, not the older balance"
    );
    assert_eq!(
        w.usdc_token().balance(&l.recipient),
        30_000_000 + 10_000_000 - FEE
    );
}

#[test]
fn account_pre_created_with_the_bare_minimum_still_lands() {
    // Someone sends exactly 1 XLM first: the account exists but cannot carry a
    // trustline. The signed advance is still paid, so the landing goes through.
    let w = world(Mode::Native);
    let l = w.landing(84, 21, ONE_USDC_6);
    let pk = pk_of(&l.key);
    w.env.mock_all_auths();
    w.xlm_token()
        .transfer(&w.relayer, &l.recipient, &10_000_000);
    assert!(account_exists(&w.env, &pk));
    let auths = w.sign_standard(&l);
    let out = w.try_submit(&w.relayer, &l, &auths).unwrap();
    assert!(!out.account_created);
    assert_eq!(out.xlm, XLM_ADVANCE);
    let a = account_entry(&w.env, &pk);
    assert_eq!(a.num_sub_entries, 1, "trustline opened");
    assert_eq!(a.balance as i128, 10_000_000 + XLM_ADVANCE);
    assert_eq!(w.usdc_token().balance(&l.recipient), 10_000_000 - FEE);
}

#[test]
fn fast_transfer_lands_only_what_circle_delivered_after_its_fee() {
    // Fast transfers carry feeExecuted; Circle delivers (amount - feeExecuted) and the
    // forwarder already holds other USDC. Only the real arrival counts.
    let w = world(Mode::Native);
    let mut l = w.landing(85, 22, ONE_USDC_6);
    let mut m = Msg::to(&w.env, &l.recipient, 22, ONE_USDC_6);
    m.fee_executed6 = 100_000; // 0.1 USDC taken by Circle
    l.msg = m.bytes(&w.env);
    l.att = attest(&w.env, &l.msg);
    let fwd_before = w.usdc_token().balance(&w.fwd);
    let auths = w.sign_standard(&l);
    let out = w.try_submit(&w.relayer, &l, &auths).unwrap();
    assert_eq!(out.minted, 9_000_000);
    assert_eq!(w.usdc_token().balance(&l.recipient), 9_000_000 - FEE);
    assert_eq!(
        w.usdc_token().balance(&w.fwd),
        fwd_before,
        "forwarder leftovers untouched"
    );
}

#[test]
fn the_contract_never_holds_a_usdc_balance() {
    // The fee goes straight from the recipient to the relayer, so the landing
    // contract never gets a USDC balance entry (no rent, nothing to sweep).
    let w = world(Mode::Native);
    let l = w.landing(86, 23, ONE_USDC_6);
    let auths = w.sign_standard(&l);
    w.try_submit(&w.relayer, &l, &auths).unwrap();
    let key = xdr::LedgerKey::ContractData(xdr::LedgerKeyContractData {
        contract: (&w.usdc).into(),
        key: xdr::ScVal::Vec(Some(
            std::vec![
                xdr::ScVal::Symbol("Balance".try_into().unwrap()),
                xdr::ScVal::Address((&w.gw).into()),
            ]
            .try_into()
            .unwrap(),
        )),
        durability: xdr::ContractDataDurability::Persistent,
    });
    let entry = w
        .env
        .host()
        .get_ledger_entry(&std::rc::Rc::new(key))
        .unwrap();
    assert!(
        entry.is_none(),
        "no USDC balance entry for the landing contract"
    );
    // control: the relayer, which is paid, does get a balance (via its trustline)
    assert_eq!(w.usdc_token().balance(&w.relayer), FEE);
}
