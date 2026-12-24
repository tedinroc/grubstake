//! Deliveries that must succeed, and what each one leaves on the ledger.
use super::*;
use crate::KEEP_ALIVE_LEDGERS;
use soroban_sdk::testutils::{storage::Instance as _, Deployer as _};

fn signed_first_delivered_six_days_later(mode: Mode) {
    let c = case_in(world(mode), 10);
    let o = c.offer();
    let signed = c.sign(&o);
    assert!(
        !account_exists(&c.w.env, &pk_of(&c.key)),
        "Horizon would answer 404"
    );
    // The burn happens while the recipient is away.
    c.w.env.ledger().set_sequence_number(SEQ + 6 * DAY);
    let out = c.submit(&o, &c.burn(1, ONE_USDC_6), &signed).unwrap();
    if let Mode::Wasm = c.w.mode {
        let r = c.w.env.cost_estimate().resources();
        std::println!(
            "wasm land_presigned(): instructions={} mem_bytes={} disk_read_entries={} write_entries={} write_bytes={}",
            r.instructions, r.mem_bytes, r.disk_read_entries, r.write_entries, r.write_bytes
        );
    }
    c.assert_landed(&o, &out, 10_000_000);
}

#[test]
fn signed_first_delivered_six_days_later_native() {
    signed_first_delivered_six_days_later(Mode::Native);
}

#[test]
fn signed_first_delivered_six_days_later_wasm() {
    signed_first_delivered_six_days_later(Mode::Wasm);
}

#[test]
fn the_event_records_the_whole_delivery() {
    let c = case(11);
    let o = c.offer();
    let signed = c.sign(&o);
    let m = c.burn(7, ONE_USDC_6);
    c.submit(&o, &m, &signed).unwrap();
    assert_eq!(c.events(), [c.landed_event(&o, &m, 10_000_000, true)]);
}

#[test]
fn both_kinds_of_wallet_signature_work() {
    // The other tests sign CAP-71 V2 credentials; this is the older preimage.
    let c = case(12);
    let o = c.offer();
    let signed = signed_entry(&c.key, c.w.nonce(), SEQ + 7 * DAY, c.recipient_root(&o));
    let out = c.submit(&o, &c.burn(1, ONE_USDC_6), &signed).unwrap();
    c.assert_landed(&o, &out, 10_000_000);
}

#[test]
fn a_deposit_of_exactly_the_minimum_is_delivered() {
    let c = case(13);
    let o = c.offer();
    let signed = c.sign(&o);
    let out = c.submit(&o, &c.burn(1, 900_000), &signed).unwrap();
    c.assert_landed(&o, &out, MIN);
}

#[test]
fn the_minimum_counts_what_arrives_after_circles_fee() {
    let c = case(14);
    let mut o = c.offer();
    o.min = 10_000_000;
    let signed = c.sign(&o);
    let mut m = c.burn(1, ONE_USDC_6);
    m.fee_executed6 = 130;
    c.refused(&o, &m, &signed, &refusal(Error::ArrivalBelowMinimum));
    o.min = 9_998_700;
    let signed = c.sign(&o);
    let out = c.submit(&o, &m, &signed).unwrap();
    c.assert_landed(&o, &out, 9_998_700);
}

#[test]
fn a_minimum_one_unit_above_the_fee_is_enough() {
    let c = case(15);
    let mut o = c.offer();
    o.min = FEE + 1;
    let signed = c.sign(&o);
    let m = c.burn(1, 200_001); // 0.200001 USDC: 10 units more than the fee
    let out = c.submit(&o, &m, &signed).unwrap();
    c.assert_landed(&o, &out, FEE + 10);
}

#[test]
fn without_a_fee_the_signature_holds_no_transfer() {
    let c = case(16);
    let mut o = c.offer();
    (o.fee, o.min) = (0, 1);
    assert_eq!(c.recipient_root(&o).sub_invocations.len(), 1, "trust only");
    let signed = c.sign(&o);
    let out = c.submit(&o, &c.burn(1, ONE_USDC_6), &signed).unwrap();
    c.assert_landed(&o, &out, 10_000_000);
}

#[test]
fn an_account_somebody_created_first_with_one_xlm_does_not_block_the_delivery() {
    // 1 XLM leaves no room for the trustline; the signed advance is paid all the same.
    let c = case(17);
    let mut o = c.offer();
    (o.fee, o.xlm) = (1_234_567, 17_000_000); // not the usual numbers: the event names these
    let signed = c.sign(&o);
    let pk = pk_of(&c.key);
    create_classic_account(&c.w.env, &pk, 10_000_000);
    let m = c.burn(9, ONE_USDC_6);
    let out = c.submit(&o, &m, &signed).unwrap();
    assert_eq!(c.events(), [c.landed_event(&o, &m, 10_000_000, false)]);
    assert!(!out.account_created);
    assert_eq!((out.minted, out.fee, out.xlm), (10_000_000, o.fee, o.xlm));
    assert_eq!(c.w.usdc_or_none(&c.recipient), 10_000_000 - o.fee);
    let a = account_entry(&c.w.env, &pk);
    assert_eq!(a.balance as i128, 10_000_000 + o.xlm);
    assert_eq!(a.num_sub_entries, 1);
}

#[test]
fn an_account_with_enough_xlm_can_sign_for_no_advance() {
    let c = case(18);
    let pk = pk_of(&c.key);
    create_classic_account(&c.w.env, &pk, 50_000_000); // 5 XLM, no trustline
    let mut o = c.offer();
    o.xlm = 0;
    let signed = c.sign(&o);
    let relayer_xlm = c.w.xlm_token().balance(&c.w.relayer);
    let out = c.submit(&o, &c.burn(1, ONE_USDC_6), &signed).unwrap();
    assert!(!out.account_created);
    assert_eq!(out.xlm, 0);
    assert_eq!(c.w.xlm_token().balance(&c.w.relayer), relayer_xlm);
    assert_eq!(account_entry(&c.w.env, &pk).balance, 50_000_000);
    assert_eq!(c.w.usdc_or_none(&c.recipient), 10_000_000 - FEE);
}

#[test]
fn amounts_of_one_unit_are_paid() {
    let c = case(22);
    let pk = pk_of(&c.key);
    create_classic_account(&c.w.env, &pk, 50_000_000);
    let mut o = c.offer();
    (o.fee, o.xlm, o.min) = (1, 1, 2);
    c.submit(&o, &c.burn(1, ONE_USDC_6), &c.sign(&o)).unwrap();
    assert_eq!(c.w.usdc_token().balance(&c.w.relayer), 1);
    assert_eq!(account_entry(&c.w.env, &pk).balance, 50_000_001);
}

#[test]
fn hook_bytes_after_the_address_are_ignored() {
    let c = case(19);
    let o = c.offer();
    let signed = c.sign(&o);
    let mut m = c.burn(1, ONE_USDC_6);
    assert_eq!(m.raw().len(), 464, "a standard burn");
    m.trailing = vec![0xAB; 32];
    let out = c.submit(&o, &m, &signed).unwrap();
    c.assert_landed(&o, &out, 10_000_000);
}

#[test]
fn a_new_address_leaves_no_missing_trustline_error_in_the_record() {
    let c = case(20);
    let o = c.offer();
    let signed = c.sign(&o);
    // Refused for another reason: that reason is the only one on record.
    c.submit(&o, &c.burn(1, 1), &signed).unwrap_err();
    let record = why(&c.w.env);
    assert!(record.contains("Error(Contract, #112)"), "{record}");
    assert!(!record.contains("trustline"), "{record}");
    // Delivered: no error at all.
    c.submit(&o, &c.burn(2, ONE_USDC_6), &signed).unwrap();
    assert_eq!(why(&c.w.env), "");
}

/// Ledgers the contract's instance has left.
fn instance_ttl(w: &World) -> u32 {
    w.env
        .as_contract(&w.sf, || w.env.storage().instance().get_ttl())
}

#[test]
fn every_delivery_tops_the_contract_up_to_thirty_days() {
    let first = case(21);
    assert!(instance_ttl(&first.w) < KEEP_ALIVE_LEDGERS);
    let o = first.offer();
    let m = first.burn(1, ONE_USDC_6);
    first.submit(&o, &m, &first.sign(&o)).unwrap();
    assert_eq!(instance_ttl(&first.w), KEEP_ALIVE_LEDGERS);
    assert_eq!(KEEP_ALIVE_LEDGERS, 30 * DAY);

    // The next one comes ten days later, to an account that already exists.
    let next = case_in(first.w, 23);
    next.w.env.ledger().set_sequence_number(SEQ + 10 * DAY);
    assert_eq!(instance_ttl(&next.w), 20 * DAY);
    create_classic_account(&next.w.env, &pk_of(&next.key), 10_000_000);
    let m = next.burn(2, ONE_USDC_6);
    next.submit(&o, &m, &next.sign(&o)).unwrap();
    assert_eq!(instance_ttl(&next.w), 30 * DAY);
}

#[test]
fn a_longer_lifetime_is_left_alone() {
    // Whoever deploys the contract can pay for more, and deliveries then pay no rent for it.
    let c = case(24);
    c.w.env.as_contract(&c.w.sf, || {
        let instance = c.w.env.storage().instance();
        instance.extend_ttl(60 * DAY, 60 * DAY);
    });
    let o = c.offer();
    let signed = c.sign_until(&o, SEQ + 30 * DAY);
    c.w.env.ledger().set_sequence_number(SEQ + 29 * DAY);
    c.submit(&o, &c.burn(1, ONE_USDC_6), &signed).unwrap();
    assert_eq!(instance_ttl(&c.w), 31 * DAY);
}

#[test]
fn a_delivery_keeps_the_code_alive_as_long_as_the_instance() {
    // Only the Wasm has a code entry, so this test always runs it.
    let c = case_in(world(Mode::Wasm), 25);
    let code_ttl = || c.w.env.deployer().get_contract_code_ttl(&c.w.sf);
    assert!(code_ttl() < KEEP_ALIVE_LEDGERS);
    let o = c.offer();
    c.submit(&o, &c.burn(1, ONE_USDC_6), &c.sign(&o)).unwrap();
    assert_eq!(code_ttl(), KEEP_ALIVE_LEDGERS);
    assert_eq!(instance_ttl(&c.w), KEEP_ALIVE_LEDGERS);
}
