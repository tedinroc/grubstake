//! Seeded randomized check of the contract against a small model.
//!
//! For each case: a random gross amount and Circle fee, relayer fee, XLM advance, minimum,
//! and prior state of the recipient (no account / a bare 1 XLM account someone pre-created /
//! a funded account without trustline / an account with a trustline and older USDC), and
//! sometimes a tampered attestation or a number that differs from what the recipient signed.
//! The model predicts success, or the exact reason for the refusal. Then:
//! - all or nothing: a refusal leaves every balance and entry unchanged, and no event;
//! - the relayer gets exactly the signed fee and spends exactly the signed advance;
//! - the recipient gets exactly arrival - fee, which is above 0, where arrival is what
//!   Circle delivered (gross - Circle's fee) and at least the signed minimum;
//! - the USDC of all parties grows by exactly the arrival and their XLM does not change;
//! - the result and the event say what happened;
//! - the contract never holds USDC or XLM.
use super::*;

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        // xorshift64*
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Prior {
    None,
    /// Someone sent exactly the 1 XLM minimum first.
    Bare,
    /// An account with `xlm_held` stroops and no trustline.
    Funded,
    /// An account with a USDC trustline and older USDC.
    WithTrustline,
}

const CASES: u32 = 600;
const MIN_ACCOUNT: i128 = 10_000_000; // 2 x 0.5 XLM
const MIN_WITH_TRUSTLINE: i128 = 15_000_000; // 3 x 0.5 XLM

/// The model: None, or the text the refusal must contain. Checks are ordered the
/// way the contract and the host meet them.
fn predict(
    prior: Prior,
    xlm_held: i128,
    o: &Offer,
    signed_ok: bool,
    tamper: bool,
    arrival: i128,
) -> Option<&'static str> {
    let creates = prior == Prior::None;
    if o.min <= o.fee {
        return Some("SignFirst::MinimumNotAboveFee");
    }
    if prior == Prior::WithTrustline {
        return Some("SignFirst::AlreadySetUp");
    }
    if creates && o.xlm == 0 {
        return Some("SignFirst::AdvanceRequired");
    }
    if creates && o.xlm < MIN_ACCOUNT {
        return Some("below minimum balance for new account");
    }
    if !signed_ok {
        return Some("Error(Auth, InvalidAction)");
    }
    if xlm_held + o.xlm < MIN_WITH_TRUSTLINE {
        return Some("insufficient reserve for new trustline");
    }
    if tamper {
        return Some("Contract(9003)");
    }
    if arrival == 0 {
        return Some("SignFirst::NothingArrived");
    }
    if arrival < o.min {
        return Some("SignFirst::ArrivalBelowMinimum");
    }
    None
}

#[test]
fn random_deliveries_follow_the_model_and_conserve_every_balance() {
    let mut c = case(2);
    c.w.env.cost_estimate().budget().reset_unlimited();
    let mut rng = Rng(0x5167_F125_2026_1224);
    let mut landed = 0u32;
    let mut reasons: std::collections::BTreeMap<&'static str, u32> = Default::default();

    for i in 0..CASES {
        let mut seed = [0u8; 32];
        seed[0..4].copy_from_slice(&i.to_be_bytes());
        seed[31] = 0xA5;
        c.key = SigningKey::from_bytes(&seed);
        let pk = pk_of(&c.key);
        c.recipient = g_address(&c.w.env, &pk);

        let prior = match rng.below(10) {
            0..=3 => Prior::None,
            4..=5 => Prior::Bare,
            6..=7 => Prior::Funded,
            _ => Prior::WithTrustline,
        };
        let xlm_held: i128 = match prior {
            Prior::None => 0,
            Prior::Bare => MIN_ACCOUNT,
            Prior::Funded => MIN_ACCOUNT + rng.below(40_000_000) as i128,
            Prior::WithTrustline => MIN_WITH_TRUSTLINE + rng.below(40_000_000) as i128,
        };
        if prior != Prior::None {
            create_classic_account(&c.w.env, &pk, xlm_held as i64);
        }
        if prior == Prior::WithTrustline {
            c.w.trust(&c.recipient);
            let older_usdc = rng.below(60_000_000) as i128;
            if older_usdc > 0 {
                StellarAssetClient::new(&c.w.env, &c.w.usdc).mint(&c.recipient, &older_usdc);
            }
        }

        let amount6 = 1 + rng.below(5_000_000) as u128; // up to 5 USDC gross
        let fee6 = match rng.below(20) {
            0..=15 => 0,   // Standard transfer
            16 => amount6, // Circle's fee took everything
            _ => rng.below(amount6 as u64) as u128,
        };
        let arrival = (amount6 - fee6) as i128 * 10;
        let fee = match rng.below(4) {
            0 => 0,
            1 => arrival, // all of it: no minimum can fit both the fee and the arrival
            _ => rng.below(arrival as u64 + 1) as i128,
        };
        let min = match rng.below(8) {
            0 => fee,         // not above the fee
            1 => arrival + 1, // one unit more than arrives
            2 => arrival,
            3 => fee + 1,
            _ => fee + 1 + rng.below((arrival - fee) as u64 + 1) as i128,
        };
        let xlm = [
            0i128, 9_999_999, 14_999_999, 15_000_000, 16_000_000, 16_000_000, 16_000_000,
            25_000_000,
        ][rng.below(8) as usize];
        let o = Offer {
            relayer: c.w.relayer.clone(),
            fee,
            xlm,
            min,
        };
        let mut signed_terms = o.clone();
        match rng.below(20) {
            0 => signed_terms.fee += 1,
            1 => signed_terms.xlm += 1,
            2 => signed_terms.min += 1,
            _ => {}
        }
        let signed_ok = signed_terms.args() == o.args();
        let signed = c.sign(&signed_terms);

        let mut m = c.burn(0, amount6);
        m.nonce[0..4].copy_from_slice(&i.to_be_bytes());
        m.nonce[4] = 0x77;
        m.fee_executed6 = fee6;
        let msg = m.bytes(&c.w.env);
        let mut att = attest(&c.w.env, &msg);
        let tamper = rng.below(12) == 0;
        if tamper {
            att.set(5, att.get(5).unwrap() ^ 0x10);
        }

        let expect = predict(prior, xlm_held, &o, signed_ok, tamper, arrival);
        let before = c.snapshot(&m);
        let ours = c.relayer_entry(&c.w.relayer_key, &o, &msg, &att);
        let res = c.invoke(&o, &msg, &att, &[ours, signed]);
        let events = c.events(); // before the next call replaces them
        let after = c.snapshot(&m);
        let ctx = format!(
            "case {i}: prior={prior:?} held={xlm_held} amount6={amount6} fee6={fee6} fee={fee} xlm={xlm} min={min} signed_ok={signed_ok} tamper={tamper}"
        );

        match (&res, expect) {
            (Ok(out), None) => {
                landed += 1;
                assert_eq!(
                    *out,
                    Landed {
                        recipient: c.recipient.clone(),
                        minted: arrival,
                        fee,
                        xlm,
                        account_created: prior == Prior::None,
                    },
                    "{ctx}"
                );
                let created = prior == Prior::None;
                assert_eq!(events, [c.landed_event(&o, &m, arrival, created)], "{ctx}");
                assert!(arrival >= min && arrival - fee > 0, "{ctx}");
                // Every balance, written out. The recipient had no trustline before.
                assert_eq!(
                    after,
                    Snapshot {
                        recipient_xlm: Some((xlm_held + xlm) as i64),
                        recipient_subentries: Some(1),
                        recipient_usdc: arrival - fee,
                        relayer_xlm: before.relayer_xlm - xlm,
                        relayer_usdc: before.relayer_usdc + fee,
                        sf_xlm: 0,
                        sf_usdc: 0,
                        fwd_usdc: before.fwd_usdc,
                        nonce_used: true,
                    },
                    "{ctx}"
                );
                assert_eq!(total_usdc(&after), total_usdc(&before) + arrival, "{ctx}");
                assert_eq!(total_xlm(&after), total_xlm(&before), "{ctx}");
            }
            (Err(e), Some(why)) => {
                *reasons.entry(why).or_default() += 1;
                assert!(e.contains(why), "{ctx}: expected `{why}`, got: {e}");
                assert_eq!(after, before, "{ctx}: a refusal changed the ledger");
                assert_eq!(events, [], "{ctx}: a refusal left an event");
            }
            (r, expect) => panic!("{ctx}: model expected {expect:?}, contract gave {r:?}"),
        }
        assert_eq!((after.sf_usdc, after.sf_xlm), (0, 0), "{ctx}");
    }
    std::println!(
        "randomized deliveries: {landed} landed of {CASES}; refusals by reason: {reasons:?}"
    );
    assert!(landed > CASES / 6, "deliveries well covered: {landed}");
    for why in [
        "SignFirst::MinimumNotAboveFee",
        "SignFirst::AlreadySetUp",
        "SignFirst::AdvanceRequired",
        "below minimum balance for new account",
        "Error(Auth, InvalidAction)",
        "insufficient reserve for new trustline",
        "Contract(9003)",
        "SignFirst::NothingArrived",
        "SignFirst::ArrivalBelowMinimum",
    ] {
        assert!(
            reasons.get(why).copied().unwrap_or(0) >= 3,
            "refusal `{why}` barely covered: {reasons:?}"
        );
    }
}

fn total_usdc(s: &Snapshot) -> i128 {
    s.recipient_usdc.max(0) + s.relayer_usdc + s.sf_usdc + s.fwd_usdc
}

fn total_xlm(s: &Snapshot) -> i128 {
    s.recipient_xlm.unwrap_or(0) as i128 + s.relayer_xlm + s.sf_xlm
}
