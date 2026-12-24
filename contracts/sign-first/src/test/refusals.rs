//! Every refusal leaves the ledger exactly as it was: no account, no trustline, no XLM
//! or USDC moved, the CCTP message still deliverable, and the recipient's signature
//! still usable, which most tests prove by delivering with it afterwards.
use super::*;

#[test]
fn dust_does_not_use_up_the_signature() {
    let c = case(30);
    let o = c.offer();
    let signed = c.sign(&o);
    // 1 unit; just above the fee (the relayer would be paid); one unit short of the minimum.
    for (n, amount6) in [(10, 1), (11, 200_001), (12, 899_999)] {
        let expect = refusal(Error::ArrivalBelowMinimum);
        c.refused(&o, &c.burn(n, amount6), &signed, &expect);
    }
    let out = c.submit(&o, &c.burn(1, ONE_USDC_6), &signed).unwrap();
    c.assert_landed(&o, &out, 10_000_000);
}

#[test]
fn a_message_that_brings_nothing_is_refused() {
    let c = case(31);
    let o = c.offer();
    let signed = c.sign(&o);
    let expect = refusal(Error::NothingArrived);
    c.refused(&o, &c.burn(1, 0), &signed, &expect);
    let mut all_taken = c.burn(2, ONE_USDC_6);
    all_taken.fee_executed6 = ONE_USDC_6; // Circle's fee took everything
    c.refused(&o, &all_taken, &signed, &expect);
    c.submit(&o, &c.burn(3, ONE_USDC_6), &signed).unwrap();
}

#[test]
fn a_copied_signature_is_useless_to_a_relayer_it_does_not_name() {
    let c = case(32);
    let (thief_key, thief) = c.w.another_relayer(201);
    let o = c.offer();
    let signed = c.sign(&o);
    let m = c.burn(1, ONE_USDC_6);
    let mut theft = o.clone();
    theft.relayer = thief;
    let before = c.snapshot(&m);
    let e = c.submit_as(&thief_key, &theft, &m, &signed).unwrap_err();
    assert!(e.contains(&unauthorized(&c.recipient)), "{e}");
    // Nor can the thief submit it in the named relayer's place.
    let e = c.submit_as(&thief_key, &o, &m, &signed).unwrap_err();
    assert!(e.contains(&unauthorized(&c.w.relayer)), "{e}");
    assert_eq!(c.snapshot(&m), before);
    c.submit(&o, &m, &signed).unwrap();
}

#[test]
fn the_relayer_cannot_change_any_signed_number() {
    let c = case(33);
    let o = c.offer();
    let signed = c.sign(&o);
    let m = c.burn(1, ONE_USDC_6);
    let change = |f: fn(&mut Offer)| {
        let mut x = o.clone();
        f(&mut x);
        x
    };
    for lie in [
        change(|x| x.fee += 1),
        change(|x| x.fee -= 1),
        change(|x| x.fee = 0),
        change(|x| x.xlm += 1),
        change(|x| x.xlm -= 1),
        change(|x| x.min += 1),
        change(|x| x.min -= 1),
    ] {
        c.refused(&lie, &m, &signed, &unauthorized(&c.recipient));
    }
    c.submit(&o, &m, &signed).unwrap();
}

#[test]
fn both_signatures_are_needed() {
    let c = case(34);
    let o = c.offer();
    let theirs = c.sign(&o);
    let m = c.burn(1, ONE_USDC_6);
    let msg = m.bytes(&c.w.env);
    let att = attest(&c.w.env, &msg);
    let ours = c.relayer_entry(&c.w.relayer_key, &o, &msg, &att);
    let before = c.snapshot(&m);
    let e = c.invoke(&o, &msg, &att, &[ours]).unwrap_err();
    assert!(e.contains(&unauthorized(&c.recipient)), "{e}");
    let e = c.invoke(&o, &msg, &att, &[theirs]).unwrap_err();
    assert!(e.contains(&unauthorized(&c.w.relayer)), "{e}");
    assert_eq!(c.snapshot(&m), before);
}

#[test]
fn another_keys_signature_is_refused() {
    let c = case(35);
    let o = c.offer();
    let m = c.burn(1, ONE_USDC_6);
    let root = c.recipient_root(&o);
    let stranger = fresh_key(250);
    let recipient = xdr::ScAddress::Account(account_id(&pk_of(&c.key)));
    // The older preimage does not name the account, so the signature itself is sound.
    let mut forged = signed_entry(&stranger, c.w.nonce(), SEQ + 100, root.clone());
    let xdr::SorobanCredentials::Address(a) = &mut forged.credentials else {
        panic!("legacy credentials");
    };
    a.address = recipient.clone();
    c.refused(&o, &m, &forged, "signer does not belong to account");
    // The CAP-71 V2 preimage names the stranger's account, not the recipient's.
    let mut forged = signed_entry_v2(&stranger, c.w.nonce(), SEQ + 100, root);
    let xdr::SorobanCredentials::AddressV2(a) = &mut forged.credentials else {
        panic!("V2 credentials");
    };
    a.address = recipient;
    c.refused(&o, &m, &forged, "failed ED25519 verification");
    c.submit(&o, &m, &c.sign(&o)).unwrap();
}

#[test]
fn a_signature_for_something_else_is_refused() {
    let c = case(36);
    let o = c.offer();
    let m = c.burn(1, ONE_USDC_6);
    let signed_with = |contract: &Address, function: &str| {
        let subs = c.recipient_root(&o).sub_invocations.to_vec();
        let root = call(contract, function, o.args(), subs);
        signed_entry_v2(&c.key, c.w.nonce(), SEQ + 100, root)
    };
    // Another instance of the same code, and `land`, gangway's function.
    let twin = instance(&c.w.env, c.w.mode, &c.w.xlm, &c.w.usdc, &c.w.fwd);
    let for_twin = signed_with(&twin, "land_presigned");
    let for_land = signed_with(&c.w.sf, "land");
    for other in [for_twin, for_land] {
        c.refused(&o, &m, &other, &unauthorized(&c.recipient));
    }
    let same = signed_with(&c.w.sf, "land_presigned");
    c.submit(&o, &m, &same).unwrap();
}

#[test]
fn the_signature_works_through_its_last_ledger_and_not_after() {
    let c = case(37);
    let o = c.offer();
    let signed = c.sign_until(&o, SEQ + 500);
    let m = c.burn(1, ONE_USDC_6);
    c.w.env.ledger().set_sequence_number(SEQ + 501);
    c.refused(&o, &m, &signed, "signature has expired");
    c.w.env.ledger().set_sequence_number(SEQ + 500);
    c.submit(&o, &m, &signed).unwrap();
}

#[test]
fn the_network_caps_how_long_a_signature_may_live() {
    let c = case(38);
    let o = c.offer();
    let m = c.burn(1, ONE_USDC_6);
    let longest = SEQ + MAX_ENTRY_TTL - 1; // about 180 days at 5 s a ledger
    let too_long = c.sign_until(&o, longest + 1);
    c.refused(&o, &m, &too_long, "signature expiration is too late");
    let signed = c.sign_until(&o, longest);
    c.submit(&o, &m, &signed).unwrap();
}

#[test]
fn terms_that_could_leave_the_recipient_nothing_are_refused() {
    let c = case(39);
    let m = c.burn(1, ONE_USDC_6);
    let expect = refusal(Error::MinimumNotAboveFee);
    for (fee, min) in [(FEE, FEE), (FEE, FEE - 1), (FEE, 0), (FEE, -1), (0, 0)] {
        let mut o = c.offer();
        (o.fee, o.min) = (fee, min);
        c.refused(&o, &m, &c.sign(&o), &expect);
    }
}

#[test]
fn negative_amounts_are_refused() {
    let c = case(40);
    let m = c.burn(1, ONE_USDC_6);
    let expect = refusal(Error::NegativeAmount);
    // The last one also has a minimum that is not above the fee: this check comes first.
    for (fee, xlm, min) in [(-1, XLM_ADVANCE, MIN), (FEE, -1, MIN), (-1, -1, -1)] {
        let mut o = c.offer();
        (o.fee, o.xlm, o.min) = (fee, xlm, min);
        c.refused(&o, &m, &c.sign(&o), &expect);
    }
}

#[test]
fn a_new_account_needs_an_advance_that_covers_its_reserve() {
    let c = case(41);
    let m = c.burn(1, ONE_USDC_6);
    for (xlm, expect) in [
        (0, "SignFirst::AdvanceRequired"),
        (9_999_999, "below minimum balance for new account"),
        (14_999_999, "insufficient reserve for new trustline"),
    ] {
        let mut o = c.offer();
        o.xlm = xlm;
        c.refused(&o, &m, &c.sign(&o), expect);
    }
    let mut o = c.offer();
    o.xlm = 15_000_000;
    let out = c.submit(&o, &m, &c.sign(&o)).unwrap();
    c.assert_landed(&o, &out, 10_000_000);
}

#[test]
fn a_message_the_parser_refuses_is_refused_before_any_signature_is_checked() {
    let c = case(42);
    let o = c.offer();
    let good = c.burn(1, ONE_USDC_6);
    let change = |f: fn(&mut Msg)| {
        let mut m = good.clone();
        f(&mut m);
        m
    };
    let mut to_a_contract = good.clone();
    to_a_contract.strkey = strkey(&c.w.sf).into_bytes();
    for (m, expect) in [
        (change(|m| m.hook_version = 1), Error::BadHookVersion),
        (change(|m| m.len_field = Some(0)), Error::BadMessage),
        (change(|m| m.len_field = Some(57)), Error::BadMessage),
        (change(|m| m.strkey.truncate(55)), Error::BadMessage),
        (change(|m| m.strkey[0] = b'S'), Error::BadMessage),
        (change(|m| m.strkey[0] = b'M'), Error::MuxedNotSupported),
        (to_a_contract, Error::NotNeeded),
    ] {
        let msg = m.bytes(&c.w.env);
        let att = attest(&c.w.env, &msg);
        let e = c.invoke(&o, &msg, &att, &[]).unwrap_err();
        assert_eq!(e, refusal(expect));
    }
    // The good message gets as far as the relayer's signature.
    let msg = good.bytes(&c.w.env);
    let att = attest(&c.w.env, &msg);
    let e = c.invoke(&o, &msg, &att, &[]).unwrap_err();
    assert!(e.contains(&unauthorized(&c.w.relayer)), "{e}");
}

#[test]
fn an_address_with_a_wrong_checksum_is_refused_by_the_host() {
    let c = case(44);
    let mut m = c.burn(1, ONE_USDC_6);
    let last = m.strkey.last_mut().unwrap();
    *last = if *last == b'A' { b'B' } else { b'A' };
    let msg = m.bytes(&c.w.env);
    let att = attest(&c.w.env, &msg);
    let e = c.invoke(&c.offer(), &msg, &att, &[]).unwrap_err();
    assert!(e.contains("Error(Value, InvalidInput)"), "{e}");
}

#[test]
fn refusals_come_in_a_fixed_order() {
    // Each call has two things wrong with it, besides holding no signature at all.
    let c = case(45);
    let msg = c.burn(1, ONE_USDC_6).bytes(&c.w.env);
    let att = attest(&c.w.env, &msg);
    let unreadable = Bytes::from_slice(&c.w.env, &[0; 3]);
    let ask = |o: &Offer, msg: &Bytes| c.invoke(o, msg, &att, &[]).unwrap_err();

    // The amounts, then the message.
    let mut o = c.offer();
    o.min = o.fee;
    assert_eq!(ask(&o, &unreadable), refusal(Error::MinimumNotAboveFee));
    o.xlm = -1;
    assert_eq!(ask(&o, &unreadable), refusal(Error::NegativeAmount));
    let o = c.offer();
    assert_eq!(ask(&o, &unreadable), refusal(Error::BadMessage));

    // The relayer's signature, then the advance a missing account needs.
    let mut o = c.offer();
    o.xlm = 0;
    let e = ask(&o, &msg);
    assert!(e.contains(&unauthorized(&c.w.relayer)), "{e}");

    // A recipient that is set up, then the relayer's signature.
    create_classic_account(&c.w.env, &pk_of(&c.key), 50_000_000);
    c.w.trust(&c.recipient);
    assert_eq!(ask(&c.offer(), &msg), refusal(Error::AlreadySetUp));
}

#[test]
fn a_bad_attestation_is_refused_by_the_forwarder() {
    let c = case(43);
    let o = c.offer();
    let signed = c.sign(&o);
    let m = c.burn(1, ONE_USDC_6);
    let msg = m.bytes(&c.w.env);
    let mut att = attest(&c.w.env, &msg);
    att.set(5, att.get(5).unwrap() ^ 0x10);
    let ours = c.relayer_entry(&c.w.relayer_key, &o, &msg, &att);
    let before = c.snapshot(&m);
    let e = c
        .invoke(&o, &msg, &att, &[ours, signed.clone()])
        .unwrap_err();
    assert!(e.contains("Contract(9003)"), "{e}");
    assert_eq!(c.snapshot(&m), before);
    c.submit(&o, &m, &signed).unwrap();
}
