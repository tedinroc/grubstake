//! Every refusal must leave the ledger exactly as it was: no account, no
//! trustline, no XLM moved, no USDC moved (recipient, relayer, contract,
//! forwarder), and the CCTP message still claimable: its nonce unused, and
//! wherever possible proved by landing it correctly afterwards.
//!
//! Names follow the evidence plan: R1-R8 are the refusals put on the ledger.
use super::*;
use crate::Error;

/// Submit `bad`; require it to fail with `expect` in the error text, the ledger
/// unchanged, and then the honest landing `good` of the same message to succeed.
pub(super) fn refused_then_lands(
    w: &World,
    bad_relayer: &Address,
    bad: &Landing,
    bad_auths: &[xdr::SorobanAuthorizationEntry],
    expect: &str,
    good: Option<&Landing>,
) {
    let before = w.snapshot(bad);
    let err = w
        .try_submit(bad_relayer, bad, bad_auths)
        .expect_err("landing must be refused");
    assert!(
        err.contains(expect),
        "expected `{expect}` in the refusal, got: {err}"
    );
    assert_eq!(w.snapshot(bad), before, "a refusal must change nothing");
    if let Some(g) = good {
        let auths = w.sign_standard(g);
        w.try_submit(&w.relayer, g, &auths)
            .expect("the same message must still land correctly afterwards");
    }
}

pub(super) fn copy(l: &Landing) -> Landing {
    Landing {
        key: SigningKey::from_bytes(&l.key.to_bytes()),
        recipient: l.recipient.clone(),
        msg: l.msg.clone(),
        att: l.att.clone(),
        bind: l.bind.clone(),
        fee: l.fee,
        xlm: l.xlm,
    }
}

#[test]
fn r1_relayer_takes_a_higher_fee_than_the_recipient_signed() {
    let w = world(Mode::Native);
    let good = w.landing(100, 30, ONE_USDC_6);
    let mut bad = copy(&good);
    bad.fee = FEE * 2;
    let auths = vec![
        signed_entry(
            &w.relayer_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&w.relayer, &bad),
        ),
        signed_entry(
            &bad.key,
            w.nonce(),
            SEQ + 100,
            w.recipient_root(&bad.recipient, &bad.bind, FEE, bad.xlm, true),
        ),
    ];
    refused_then_lands(
        &w,
        &w.relayer,
        &bad,
        &auths,
        "Error(Auth, InvalidAction)",
        Some(&good),
    );
}

#[test]
fn r1b_relayer_submits_a_lower_fee_than_signed() {
    // Any change to the signed numbers invalidates the signature, in either direction.
    let w = world(Mode::Native);
    let good = w.landing(101, 31, ONE_USDC_6);
    let mut bad = copy(&good);
    bad.fee = FEE / 2;
    let auths = vec![
        signed_entry(
            &w.relayer_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&w.relayer, &bad),
        ),
        signed_entry(
            &bad.key,
            w.nonce(),
            SEQ + 100,
            w.recipient_root(&bad.recipient, &bad.bind, FEE, bad.xlm, true),
        ),
    ];
    refused_then_lands(
        &w,
        &w.relayer,
        &bad,
        &auths,
        "Error(Auth, InvalidAction)",
        Some(&good),
    );
}

#[test]
fn r1c_relayer_advances_a_different_xlm_amount_than_signed() {
    let w = world(Mode::Native);
    let good = w.landing(102, 32, ONE_USDC_6);
    for xlm in [XLM_ADVANCE + 1, 15_000_000] {
        let mut bad = copy(&good);
        bad.xlm = xlm;
        let auths = vec![
            signed_entry(
                &w.relayer_key,
                w.nonce(),
                SEQ + 100,
                w.relayer_root(&w.relayer, &bad),
            ),
            signed_entry(
                &bad.key,
                w.nonce(),
                SEQ + 100,
                w.recipient_root(&bad.recipient, &bad.bind, bad.fee, XLM_ADVANCE, true),
            ),
        ];
        refused_then_lands(
            &w,
            &w.relayer,
            &bad,
            &auths,
            "Error(Auth, InvalidAction)",
            None,
        );
    }
    let auths = w.sign_standard(&good);
    w.try_submit(&w.relayer, &good, &auths).unwrap();
}

#[test]
fn r2_signature_bound_to_another_transfer_is_refused() {
    let w = world(Mode::Native);
    let good = w.landing(103, 33, ONE_USDC_6);
    let mut bad = copy(&good);
    bad.bind = BytesN::from_array(&w.env, &[0xEE; 32]);
    let auths = w.sign_standard(&bad);
    refused_then_lands(&w, &w.relayer, &bad, &auths, "BindMismatch", Some(&good));
}

#[test]
fn r3_expired_recipient_signature_is_refused() {
    let w = world(Mode::Native);
    let good = w.landing(104, 34, ONE_USDC_6);
    let auths = vec![
        signed_entry(
            &w.relayer_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&w.relayer, &good),
        ),
        signed_entry(
            &good.key,
            w.nonce(),
            SEQ - 1,
            w.recipient_root(&good.recipient, &good.bind, good.fee, good.xlm, true),
        ),
    ];
    refused_then_lands(
        &w,
        &w.relayer,
        &good,
        &auths,
        "signature has expired",
        Some(&good),
    );
}

#[test]
fn r4_replayed_message_is_refused_by_the_forwarder() {
    let w = world(Mode::Native);
    let first = w.landing(105, 35, ONE_USDC_6);
    let auths = w.sign_standard(&first);
    w.try_submit(&w.relayer, &first, &auths).unwrap();
    let balance = w.usdc_token().balance(&first.recipient);
    // a fresh recipient signature (no advance now), same message: the forwarder's nonce set refuses
    let mut l = copy(&first);
    l.xlm = 0;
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
    refused_then_lands(&w, &w.relayer, &l, &auths, "Contract(9002)", None);
    assert_eq!(w.usdc_token().balance(&l.recipient), balance);
}

#[test]
fn r5_replayed_recipient_signature_is_refused() {
    let w = world(Mode::Native);
    let l = w.landing(106, 36, ONE_USDC_6);
    let rec_entry = signed_entry(
        &l.key,
        w.nonce(),
        SEQ + 100,
        w.recipient_root(&l.recipient, &l.bind, l.fee, l.xlm, true),
    );
    let first = vec![
        signed_entry(
            &w.relayer_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&w.relayer, &l),
        ),
        rec_entry.clone(),
    ];
    w.try_submit(&w.relayer, &l, &first).unwrap();
    let again = vec![
        signed_entry(
            &w.relayer_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&w.relayer, &l),
        ),
        rec_entry,
    ];
    refused_then_lands(&w, &w.relayer, &l, &again, "nonce already exists", None);
}

#[test]
fn r6_tampered_attestation_is_refused() {
    let w = world(Mode::Native);
    let good = w.landing(107, 37, ONE_USDC_6);
    let mut bad = copy(&good);
    let mut a = [0u8; 32];
    good.att.copy_into_slice(&mut a);
    a[0] ^= 1;
    bad.att = Bytes::from_slice(&w.env, &a);
    let auths = w.sign_standard(&bad);
    refused_then_lands(&w, &w.relayer, &bad, &auths, "Contract(9003)", Some(&good));
}

#[test]
fn r7_arrival_smaller_than_the_fee_is_refused() {
    let w = world(Mode::Native);
    let bad = w.landing(108, 38, 100_000); // 0.1 USDC arrives, the fee is 0.2 USDC
    let auths = w.sign_standard(&bad);
    let mut good = copy(&bad);
    good.fee = 500_000; // 0.05 USDC: fits
    refused_then_lands(
        &w,
        &w.relayer,
        &bad,
        &auths,
        "FeeExceedsArrival",
        Some(&good),
    );
}

#[test]
fn r8_wrong_key_signs_for_the_recipient() {
    let w = world(Mode::Native);
    let good = w.landing(109, 39, ONE_USDC_6);
    let mut forged = signed_entry(
        &fresh_key(250),
        w.nonce(),
        SEQ + 100,
        w.recipient_root(&good.recipient, &good.bind, good.fee, good.xlm, true),
    );
    if let xdr::SorobanCredentials::Address(c) = &mut forged.credentials {
        c.address = xdr::ScAddress::Account(account_id(&pk_of(&good.key)));
    }
    let auths = vec![
        signed_entry(
            &w.relayer_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&w.relayer, &good),
        ),
        forged,
    ];
    refused_then_lands(
        &w,
        &w.relayer,
        &good,
        &auths,
        "signer does not belong to account",
        Some(&good),
    );
}

#[test]
fn missing_recipient_signature_is_refused() {
    let w = world(Mode::Native);
    let good = w.landing(110, 40, ONE_USDC_6);
    let auths = vec![signed_entry(
        &w.relayer_key,
        w.nonce(),
        SEQ + 100,
        w.relayer_root(&w.relayer, &good),
    )];
    refused_then_lands(&w, &w.relayer, &good, &auths, "Error(Auth", Some(&good));
}

#[test]
fn missing_relayer_signature_is_refused() {
    let w = world(Mode::Native);
    let good = w.landing(111, 41, ONE_USDC_6);
    let auths = vec![signed_entry(
        &good.key,
        w.nonce(),
        SEQ + 100,
        w.recipient_root(&good.recipient, &good.bind, good.fee, good.xlm, true),
    )];
    refused_then_lands(&w, &w.relayer, &good, &auths, "Error(Auth", Some(&good));
}

#[test]
fn recipient_cannot_be_charged_by_naming_someone_else_as_relayer() {
    // Submitting with a relayer address whose key the submitter does not hold fails.
    let w = world(Mode::Native);
    let good = w.landing(112, 42, ONE_USDC_6);
    let victim_key = fresh_key(201);
    create_classic_account(&w.env, &pk_of(&victim_key), RELAYER_XLM);
    let victim = g_address(&w.env, &pk_of(&victim_key));
    let auths = vec![
        // signed by our relayer key, but the call names the victim as relayer
        signed_entry(
            &w.relayer_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&victim, &good),
        ),
        signed_entry(
            &good.key,
            w.nonce(),
            SEQ + 100,
            w.recipient_root_for(
                &victim,
                &good.recipient,
                &good.bind,
                good.fee,
                good.xlm,
                true,
            ),
        ),
    ];
    let before = w.xlm_token().balance(&victim);
    refused_then_lands(
        &w,
        &victim,
        &good,
        &auths,
        "Error(Auth, InvalidAction)",
        Some(&good),
    );
    assert_eq!(w.xlm_token().balance(&victim), before);
}

#[test]
fn negative_fee_or_advance_is_refused() {
    let w = world(Mode::Native);
    let good = w.landing(113, 43, ONE_USDC_6);
    for (fee, xlm) in [(-1i128, XLM_ADVANCE), (FEE, -1i128)] {
        let mut bad = copy(&good);
        bad.fee = fee;
        bad.xlm = xlm;
        let auths = w.sign_standard(&bad);
        refused_then_lands(&w, &w.relayer, &bad, &auths, "NegativeAmount", None);
    }
}

#[test]
fn new_account_without_an_advance_is_refused() {
    let w = world(Mode::Native);
    let good = w.landing(114, 44, ONE_USDC_6);
    let mut bad = copy(&good);
    bad.xlm = 0;
    let auths = vec![
        signed_entry(
            &w.relayer_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&w.relayer, &bad),
        ),
        signed_entry(
            &bad.key,
            w.nonce(),
            SEQ + 100,
            w.recipient_root(&bad.recipient, &bad.bind, bad.fee, 0, true),
        ),
    ];
    refused_then_lands(&w, &w.relayer, &bad, &auths, "AdvanceRequired", Some(&good));
}

#[test]
fn advance_below_the_reserve_for_account_plus_trustline_is_refused() {
    // 1.4999999 XLM creates the account but cannot carry the trustline: all reverts.
    let w = world(Mode::Native);
    let good = w.landing(115, 45, ONE_USDC_6);
    let mut bad = copy(&good);
    bad.xlm = 14_999_999;
    let auths = w.sign_standard(&bad);
    refused_then_lands(
        &w,
        &w.relayer,
        &bad,
        &auths,
        "insufficient reserve for new trustline",
        Some(&good),
    );
}

#[test]
fn advance_below_the_account_minimum_is_refused() {
    let w = world(Mode::Native);
    let good = w.landing(116, 46, ONE_USDC_6);
    let mut bad = copy(&good);
    bad.xlm = 9_999_999; // below 2 x base reserve: the account cannot be created
    let auths = w.sign_standard(&bad);
    refused_then_lands(
        &w,
        &w.relayer,
        &bad,
        &auths,
        "below minimum balance for new account",
        Some(&good),
    );
}

#[test]
fn relayer_without_a_usdc_trustline_cannot_be_repaid_and_nothing_happens() {
    let w = world(Mode::Native);
    let good = w.landing(117, 47, ONE_USDC_6);
    let poor_key = fresh_key(202);
    create_classic_account(&w.env, &pk_of(&poor_key), RELAYER_XLM);
    let poor = g_address(&w.env, &pk_of(&poor_key));
    let auths = vec![
        signed_entry(
            &poor_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&poor, &good),
        ),
        signed_entry(
            &good.key,
            w.nonce(),
            SEQ + 100,
            w.recipient_root_for(&poor, &good.recipient, &good.bind, good.fee, good.xlm, true),
        ),
    ];
    let before_poor = w.xlm_token().balance(&poor);
    refused_then_lands(
        &w,
        &poor,
        &good,
        &auths,
        "trustline entry is missing",
        Some(&good),
    );
    assert_eq!(w.xlm_token().balance(&poor), before_poor);
}

#[test]
fn relayer_without_enough_xlm_for_the_advance_is_refused() {
    let w = world(Mode::Native);
    let good = w.landing(118, 48, ONE_USDC_6);
    let broke_key = fresh_key(203);
    create_classic_account(&w.env, &pk_of(&broke_key), 10_000_000); // 1 XLM: its own minimum
    let broke = g_address(&w.env, &pk_of(&broke_key));
    let auths = vec![
        signed_entry(
            &broke_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&broke, &good),
        ),
        signed_entry(
            &good.key,
            w.nonce(),
            SEQ + 100,
            w.recipient_root_for(
                &broke,
                &good.recipient,
                &good.bind,
                good.fee,
                good.xlm,
                true,
            ),
        ),
    ];
    refused_then_lands(
        &w,
        &broke,
        &good,
        &auths,
        "resulting balance is not within the allowed range",
        Some(&good),
    );
}

// --- message shapes the contract refuses before touching anything -----------

fn shaped(w: &World, seed: u8, nonce_byte: u8, f: impl Fn(&mut Msg)) -> Landing {
    let mut l = w.landing(seed, nonce_byte, ONE_USDC_6);
    let mut m = Msg::to(&w.env, &l.recipient, nonce_byte, ONE_USDC_6);
    f(&mut m);
    l.msg = m.bytes(&w.env);
    l.att = attest(&w.env, &l.msg);
    l
}

fn refused_shape(seed: u8, nonce_byte: u8, f: impl Fn(&mut Msg), expect: Error) {
    let w = world(Mode::Native);
    let bad = shaped(&w, seed, nonce_byte, f);
    let auths = w.sign_standard(&bad);
    refused_then_lands(&w, &w.relayer, &bad, &auths, &format!("{:?}", expect), None);
}

#[test]
fn contract_recipient_is_refused_as_not_needed() {
    refused_shape(
        120,
        50,
        |m| m.strkey = b"CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M".to_vec(),
        Error::NotNeeded,
    );
}

#[test]
fn muxed_recipient_is_refused() {
    refused_shape(
        121,
        51,
        |m| {
            m.strkey =
                b"MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAGZFQ".to_vec()
        },
        Error::MuxedNotSupported,
    );
}

#[test]
fn strkey_of_the_wrong_length_is_refused() {
    refused_shape(
        122,
        52,
        |m| {
            m.strkey.truncate(55);
        },
        Error::BadMessage,
    );
}

#[test]
fn length_field_pointing_past_the_end_is_refused() {
    refused_shape(123, 53, |m| m.len_field = Some(1_000), Error::BadMessage);
}

#[test]
fn length_field_of_zero_is_refused() {
    refused_shape(124, 54, |m| m.len_field = Some(0), Error::BadMessage);
}

#[test]
fn hook_version_other_than_zero_is_refused() {
    refused_shape(125, 55, |m| m.hook_version = 1, Error::BadHookVersion);
}

#[test]
fn message_too_short_to_hold_a_hook_is_refused() {
    let w = world(Mode::Native);
    let mut bad = w.landing(126, 56, ONE_USDC_6);
    bad.msg = Bytes::from_slice(&w.env, &[0u8; 300]);
    bad.att = attest(&w.env, &bad.msg);
    let auths = w.sign_standard(&bad);
    refused_then_lands(&w, &w.relayer, &bad, &auths, "BadMessage", None);
}

#[test]
fn g_strkey_with_a_bad_checksum_is_refused() {
    let w = world(Mode::Native);
    let bad = shaped(&w, 127, 57, |m| {
        let last = m.strkey.len() - 1;
        m.strkey[last] = if m.strkey[last] == b'A' { b'B' } else { b'A' };
    });
    let auths = w.sign_standard(&bad);
    refused_then_lands(
        &w,
        &w.relayer,
        &bad,
        &auths,
        "Error(Value, InvalidInput)",
        None,
    );
}

#[test]
fn r7b_fee_one_unit_above_the_arrival_is_refused_by_the_contract() {
    let w = world(Mode::Native);
    let mut bad = w.landing(130, 60, ONE_USDC_6);
    bad.fee = 10_000_001; // arrival is 10,000,000 units
    let auths = w.sign_standard(&bad);
    let mut good = copy(&bad);
    good.fee = 10_000_000;
    refused_then_lands(
        &w,
        &w.relayer,
        &bad,
        &auths,
        "Gangway::FeeExceedsArrival",
        Some(&good),
    );
}

/// A recipient that already has an account, a trustline and `held` USDC units.
pub(super) fn funded_recipient(w: &World, seed: u8, nonce_byte: u8, held: i128) -> Landing {
    let mut l = w.landing(seed, nonce_byte, ONE_USDC_6);
    l.xlm = 0;
    create_classic_account(&w.env, &pk_of(&l.key), 50_000_000);
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.usdc).trust(&l.recipient);
    StellarAssetClient::new(&w.env, &w.usdc).mint(&l.recipient, &held);
    l
}

pub(super) fn existing_account_auths(
    w: &World,
    l: &Landing,
) -> std::vec::Vec<xdr::SorobanAuthorizationEntry> {
    vec![
        signed_entry(
            &w.relayer_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&w.relayer, l),
        ),
        signed_entry(
            &l.key,
            w.nonce(),
            SEQ + 100,
            w.recipient_root(&l.recipient, &l.bind, l.fee, l.xlm, false),
        ),
    ]
}

#[test]
fn fee_above_the_arrival_is_refused_even_when_the_recipient_holds_older_usdc() {
    // The fee may only come out of what arrived, never out of an older balance.
    let w = world(Mode::Native);
    let mut bad = funded_recipient(&w, 131, 61, 50_000_000); // already holds 5 USDC
    bad.fee = 10_000_001;
    let auths = existing_account_auths(&w, &bad);
    let held = w.usdc_token().balance(&bad.recipient);
    refused_then_lands(
        &w,
        &w.relayer,
        &bad,
        &auths,
        "Gangway::FeeExceedsArrival",
        None,
    );
    assert_eq!(w.usdc_token().balance(&bad.recipient), held);
}

#[test]
fn pre_created_bare_account_signed_without_an_advance_is_refused() {
    // Why wallets must sign an advance whenever the trustline is missing: an
    // account with only 1 XLM cannot carry it, and everything reverts.
    let w = world(Mode::Native);
    let mut bad = w.landing(132, 62, ONE_USDC_6);
    w.env.mock_all_auths();
    w.xlm_token()
        .transfer(&w.relayer, &bad.recipient, &10_000_000);
    bad.xlm = 0;
    let auths = w.sign_standard(&bad);
    let good = copy(&{
        let mut g = copy(&bad);
        g.xlm = XLM_ADVANCE;
        g
    });
    refused_then_lands(
        &w,
        &w.relayer,
        &bad,
        &auths,
        "insufficient reserve for new trustline",
        Some(&good),
    );
}

#[test]
fn transfer_of_zero_usdc_is_refused_as_nothing_arrived() {
    let w = world(Mode::Native);
    let mut bad = w.landing(133, 63, 0);
    bad.fee = 0;
    let auths = w.sign_standard(&bad);
    refused_then_lands(
        &w,
        &w.relayer,
        &bad,
        &auths,
        "Gangway::NothingArrived",
        None,
    );
}

#[test]
fn a_recipient_signature_made_for_one_relayer_is_refused_for_another() {
    // Fee sniping: someone copies the recipient's signed entry out of a pending or
    // failed transaction and submits it as their own relayer. The signature names
    // the relayer it was made for, so the copy is refused and the job stays with it.
    let w = world(Mode::Native);
    let good = w.landing(134, 64, ONE_USDC_6);
    let sniper_key = fresh_key(204);
    create_classic_account(&w.env, &pk_of(&sniper_key), RELAYER_XLM);
    let sniper = g_address(&w.env, &pk_of(&sniper_key));
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.usdc).trust(&sniper);
    let auths = vec![
        signed_entry(
            &sniper_key,
            w.nonce(),
            SEQ + 100,
            w.relayer_root(&sniper, &good),
        ),
        // the recipient's entry exactly as it was signed for the world's relayer
        signed_entry(
            &good.key,
            w.nonce(),
            SEQ + 100,
            w.recipient_root(&good.recipient, &good.bind, good.fee, good.xlm, true),
        ),
    ];
    let sniper_xlm = w.xlm_token().balance(&sniper);
    refused_then_lands(
        &w,
        &sniper,
        &good,
        &auths,
        "Error(Auth, InvalidAction)",
        Some(&good),
    );
    assert_eq!(w.xlm_token().balance(&sniper), sniper_xlm);
    assert_eq!(w.usdc_token().balance(&sniper), 0);
    assert_eq!(w.usdc_token().balance(&w.relayer), FEE);
}

#[test]
fn fast_transfer_fee_signed_against_the_gross_amount_is_refused() {
    // 1 USDC gross, 0.1 taken by Circle, 5 USDC already held, signed fee 0.95 USDC:
    // more than the 0.9 that arrived. Refused, and the older balance is untouched.
    let w = world(Mode::Native);
    let mut bad = funded_recipient(&w, 135, 65, 50_000_000);
    let mut m = Msg::to(&w.env, &bad.recipient, 65, ONE_USDC_6);
    m.fee_executed6 = 100_000;
    bad.msg = m.bytes(&w.env);
    bad.att = attest(&w.env, &bad.msg);
    bad.fee = 9_500_000;
    let auths = existing_account_auths(&w, &bad);
    let mut good = copy(&bad);
    good.fee = 9_000_000; // exactly what arrived
    refused_then_lands(
        &w,
        &w.relayer,
        &bad,
        &auths,
        "Gangway::FeeExceedsArrival",
        None,
    );
    let auths = existing_account_auths(&w, &good);
    let out = w.try_submit(&w.relayer, &good, &auths).unwrap();
    assert_eq!(out.minted, 9_000_000);
    assert_eq!(w.usdc_token().balance(&good.recipient), 50_000_000);
}
