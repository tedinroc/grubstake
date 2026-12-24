//! One signature is paid for once, and only one of several signatures is paid for.
use super::*;

#[test]
fn one_signature_cannot_be_used_for_a_second_message() {
    let c = case(50);
    let o = c.offer();
    let signed = c.sign(&o);
    let first = c.submit(&o, &c.burn(1, ONE_USDC_6), &signed).unwrap();
    c.assert_landed(&o, &first, 10_000_000);
    let second = c.burn(2, 5 * ONE_USDC_6);
    c.refused(&o, &second, &signed, &refusal(Error::AlreadySetUp));
    // The second deposit needs no relayer and costs the recipient nothing.
    c.w.forward_directly(&second);
    let both = 10_000_000 - FEE + 50_000_000;
    assert_eq!(c.w.usdc_or_none(&c.recipient), both);
}

#[test]
fn a_strangers_larger_deposit_can_use_the_signature_and_the_real_one_needs_none() {
    let c = case(51);
    let o = c.offer();
    let signed = c.sign(&o);
    let real = c.burn(1, ONE_USDC_6);
    // Anybody can burn to the address. The recipient keeps what the stranger sent.
    let strangers = c.burn(2, 3 * ONE_USDC_6);
    let out = c.submit(&o, &strangers, &signed).unwrap();
    c.assert_landed(&o, &out, 30_000_000);
    c.refused(&o, &real, &signed, &refusal(Error::AlreadySetUp));
    c.w.forward_directly(&real);
    let both = 30_000_000 - FEE + 10_000_000;
    assert_eq!(c.w.usdc_or_none(&c.recipient), both);
    assert_eq!(c.w.usdc_token().balance(&c.w.relayer), FEE, "paid once");
}

#[test]
fn signatures_for_two_relayers_are_paid_for_once() {
    let c = case(52);
    let (other_key, other) = c.w.another_relayer(200);
    let a = c.offer();
    let mut b = c.offer();
    b.relayer = other;
    let (for_a, for_b) = (c.sign(&a), c.sign(&b));
    let m = c.burn(1, ONE_USDC_6);
    // The first relayer is gone; the second one delivers.
    let out = c.submit_as(&other_key, &b, &m, &for_b).unwrap();
    c.assert_landed(&b, &out, 10_000_000);
    // The first comes back with its own unused signature and another real deposit.
    let next = c.burn(2, ONE_USDC_6);
    c.refused(&a, &next, &for_a, &refusal(Error::AlreadySetUp));
    assert_eq!(c.w.usdc_token().balance(&c.w.relayer), 0);
}

#[test]
fn signing_again_does_not_cancel_the_earlier_signature() {
    let c = case(57);
    let dear = c.offer();
    let mut cheap = c.offer();
    cheap.fee = FEE / 2;
    let (first, second) = (c.sign(&dear), c.sign(&cheap));
    // The relayer holds both and may use the dearer one.
    let out = c.submit(&dear, &c.burn(1, ONE_USDC_6), &first).unwrap();
    c.assert_landed(&dear, &out, 10_000_000);
    let next = c.burn(2, ONE_USDC_6);
    c.refused(&cheap, &next, &second, &refusal(Error::AlreadySetUp));
}

#[test]
fn signatures_that_share_a_nonce_and_a_last_ledger_are_good_for_one_delivery() {
    // What a wallet can do when it signs again, or for a second relayer. This holds without
    // the trustline too.
    let c = case(58);
    let (other_key, other) = c.w.another_relayer(200);
    let a = c.offer();
    let mut b = c.offer();
    b.relayer = other;
    let until = SEQ + 7 * DAY;
    let sign = |o: &Offer| signed_entry_v2(&c.key, 777, until, c.recipient_root(o));
    let (for_a, for_b) = (sign(&a), sign(&b));
    c.submit(&a, &c.burn(1, ONE_USDC_6), &for_a).unwrap();
    c.remove_trustline();
    let next = c.burn(2, ONE_USDC_6);
    let before = c.snapshot(&next);
    for (ledger, expect) in [
        (SEQ, "nonce already exists for address"),
        (until, "nonce already exists for address"),
        (until + 1, "signature has expired"),
    ] {
        c.w.env.ledger().set_sequence_number(ledger);
        let e = c.submit_as(&other_key, &b, &next, &for_b).unwrap_err();
        assert!(e.contains(expect), "{e}");
        assert_eq!(c.snapshot(&next), before);
    }
}

#[test]
fn a_recipient_who_opened_the_trustline_after_signing_is_not_charged() {
    let c = case(53);
    let o = c.offer();
    let signed = c.sign(&o);
    create_classic_account(&c.w.env, &pk_of(&c.key), 50_000_000);
    c.w.trust(&c.recipient);
    let m = c.burn(1, ONE_USDC_6);
    c.refused(&o, &m, &signed, &refusal(Error::AlreadySetUp));
    c.w.forward_directly(&m);
    assert_eq!(c.w.usdc_or_none(&c.recipient), 10_000_000);
}

#[test]
fn a_used_signature_stays_used_when_the_trustline_is_removed() {
    let c = case(54);
    let o = c.offer();
    let signed = c.sign(&o);
    c.submit(&o, &c.burn(1, ONE_USDC_6), &signed).unwrap();
    c.remove_trustline();
    let m = c.burn(2, ONE_USDC_6);
    c.refused(&o, &m, &signed, "nonce already exists for address");
}

#[test]
fn another_unused_signature_works_once_the_trustline_is_removed_until_it_expires() {
    // The known limit of having no storage. It is why wallets sign for days, not months.
    let c = case(55);
    let (other_key, other) = c.w.another_relayer(200);
    let a = c.offer();
    let mut b = c.offer();
    b.relayer = other;
    let (for_a, for_b) = (c.sign(&a), c.sign(&b));
    c.submit(&a, &c.burn(1, ONE_USDC_6), &for_a).unwrap();
    c.remove_trustline();
    let next = c.burn(2, ONE_USDC_6);

    let now = c.w.env.ledger().sequence();
    c.w.env.ledger().set_sequence_number(now + 7 * DAY + 1);
    let before = c.snapshot(&next);
    let e = c.submit_as(&other_key, &b, &next, &for_b).unwrap_err();
    assert!(e.contains("signature has expired"), "{e}");
    assert_eq!(c.snapshot(&next), before);

    c.w.env.ledger().set_sequence_number(now + 7 * DAY);
    let out = c.submit_as(&other_key, &b, &next, &for_b).unwrap();
    assert!(!out.account_created);
    assert_eq!(c.w.usdc_or_none(&c.recipient), 10_000_000 - FEE);
}

#[test]
fn a_message_that_was_delivered_cannot_be_delivered_again() {
    let c = case(56);
    let o = c.offer();
    let m = c.burn(1, ONE_USDC_6);
    c.submit(&o, &m, &c.sign(&o)).unwrap();
    // Even with no trustline and a new signature: the forwarder knows the CCTP nonce.
    c.remove_trustline();
    let again = c.sign(&o);
    c.refused(&o, &m, &again, "Contract(9002)");
    c.submit(&o, &c.burn(2, ONE_USDC_6), &again).unwrap();
}
