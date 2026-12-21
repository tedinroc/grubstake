//! Seeded randomized check of the contract against a small model.
//!
//! For each case: a random gross amount and Circle fee (Fast transfers), relayer
//! fee, XLM advance, and prior state of the recipient (no account / a bare 1 XLM
//! account someone pre-created / a funded account without trustline / an account
//! with trustline that already holds older USDC), and sometimes a tampered
//! attestation or a fee or advance that differs from what the recipient signed.
//! The model predicts success, or the exact reason for the refusal. Then:
//! - P1 all-or-nothing: a refusal leaves every balance and entry unchanged,
//!   including the forwarder's nonce (the message stays claimable).
//! - P2 the relayer gets exactly the fee and spends exactly the advance the
//!   recipient signed, nothing else.
//! - P3 the recipient ends with exactly before + arrival - fee, where arrival is
//!   what Circle delivered (gross - Circle's fee), never the message amount.
//! - P5 the contract never holds USDC or XLM.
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

const CASES: u32 = 500;
const MIN_ACCOUNT: i128 = 10_000_000; // 2 x 0.5 XLM
const MIN_WITH_TRUSTLINE: i128 = 15_000_000; // 3 x 0.5 XLM

/// The model: Ok, or the text the refusal must contain. Checks are ordered the
/// way the contract and the host meet them.
#[allow(clippy::too_many_arguments)]
fn predict(
    prior: Prior,
    xlm_held: i128,
    xlm: i128,
    signed_ok: bool,
    tamper: bool,
    arrival: i128,
    fee: i128,
) -> Option<&'static str> {
    let creates = prior == Prior::None;
    if creates && xlm == 0 {
        return Some("Gangway::AdvanceRequired");
    }
    if creates && xlm < MIN_ACCOUNT {
        return Some("below minimum balance for new account");
    }
    if !signed_ok {
        return Some("Error(Auth, InvalidAction)");
    }
    if prior != Prior::WithTrustline && xlm_held + xlm < MIN_WITH_TRUSTLINE {
        return Some("insufficient reserve for new trustline");
    }
    if tamper {
        return Some("Contract(9003)");
    }
    if arrival == 0 {
        return Some("Gangway::NothingArrived");
    }
    if fee > arrival {
        return Some("Gangway::FeeExceedsArrival");
    }
    None
}

#[test]
fn p1_p2_p3_p5_hold_on_random_landings() {
    let w = world(Mode::Native);
    w.env.cost_estimate().budget().reset_unlimited();
    let mut rng = Rng(0x5EED_2026_1219);
    let mut landed = 0u32;
    let mut reasons: std::collections::BTreeMap<&'static str, u32> = Default::default();

    for i in 0..CASES {
        let mut seed = [0u8; 32];
        seed[0..4].copy_from_slice(&i.to_be_bytes());
        seed[31] = 0xA5;
        let key = SigningKey::from_bytes(&seed);
        let pk = pk_of(&key);
        let recipient = g_address(&w.env, &pk);

        let prior = match rng.below(4) {
            0 => Prior::None,
            1 => Prior::Bare,
            2 => Prior::Funded,
            _ => Prior::WithTrustline,
        };
        let xlm_held: i128 = match prior {
            Prior::None => 0,
            Prior::Bare => MIN_ACCOUNT,
            Prior::Funded => MIN_ACCOUNT + rng.below(40_000_000) as i128,
            // the trustline already exists, so the account carries its reserve
            Prior::WithTrustline => MIN_WITH_TRUSTLINE + rng.below(40_000_000) as i128,
        };
        let mut older_usdc = 0i128;
        if prior != Prior::None {
            create_classic_account(&w.env, &pk, xlm_held as i64);
        }
        if prior == Prior::WithTrustline {
            w.env.mock_all_auths();
            StellarAssetClient::new(&w.env, &w.usdc).trust(&recipient);
            older_usdc = rng.below(60_000_000) as i128;
            if older_usdc > 0 {
                StellarAssetClient::new(&w.env, &w.usdc).mint(&recipient, &older_usdc);
            }
        }

        let amount6 = 1 + rng.below(5_000_000) as u128; // up to 5 USDC gross
        let fee6 = match rng.below(10) {
            0..=6 => 0,   // Standard transfer
            7 => amount6, // Circle's fee took everything
            _ => rng.below(amount6 as u64) as u128,
        };
        let arrival = (amount6 - fee6) as i128 * 10;
        let fee = match rng.below(4) {
            0 => 0,
            1 => arrival,                                    // all of it
            2 => arrival + 1 + rng.below(1_000_000) as i128, // more than arrives
            _ => rng.below(arrival as u64 + 1) as i128,
        };
        let xlm = [
            0i128, 4_999_999, 5_000_000, 9_999_999, 14_999_999, 15_000_000, 16_000_000, 25_000_000,
        ][rng.below(8) as usize];
        let tamper = rng.below(10) == 0;
        let (signed_fee, signed_xlm) = match rng.below(20) {
            0 => (fee + 1, xlm),
            1 => (fee, xlm + 1),
            _ => (fee, xlm),
        };
        let signed_ok = signed_fee == fee && signed_xlm == xlm;

        let mut m = Msg::to(&w.env, &recipient, 0, amount6);
        m.nonce[0..4].copy_from_slice(&i.to_be_bytes());
        m.nonce[4] = 0x77;
        m.fee_executed6 = fee6;
        let msg = m.bytes(&w.env);
        let mut att = attest(&w.env, &msg);
        if tamper {
            let mut a = [0u8; 32];
            att.copy_into_slice(&mut a);
            a[5] ^= 0x10;
            att = Bytes::from_slice(&w.env, &a);
        }
        let l = Landing {
            key,
            recipient: recipient.clone(),
            bind: m.bind(&w.env),
            msg,
            att,
            fee,
            xlm,
        };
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
                w.recipient_root(&recipient, &l.bind, signed_fee, signed_xlm, true),
            ),
        ];

        let expect = predict(prior, xlm_held, xlm, signed_ok, tamper, arrival, fee);
        let before = w.snapshot(&l);
        let res = w.try_submit(&w.relayer, &l, &auths);
        let ctx = format!(
            "case {i}: prior={prior:?} held={xlm_held} amount6={amount6} fee6={fee6} fee={fee} xlm={xlm} signed=({signed_fee},{signed_xlm}) tamper={tamper}"
        );

        match (&res, expect) {
            (Ok(out), None) => {
                landed += 1;
                assert_eq!(out.account_created, prior == Prior::None, "{ctx}");
                assert_eq!(out.minted, arrival, "{ctx}");
                // P3
                assert_eq!(
                    w.usdc_token().balance(&recipient),
                    older_usdc + arrival - fee,
                    "{ctx}"
                );
                // P2
                assert_eq!(
                    w.usdc_token().balance(&w.relayer),
                    before.relayer_usdc + fee,
                    "{ctx}"
                );
                assert_eq!(
                    before.relayer_xlm - w.xlm_token().balance(&w.relayer),
                    xlm,
                    "{ctx}"
                );
                assert_eq!(out.xlm, xlm, "{ctx}");
                assert!(w.nonce_used(&l.bind), "{ctx}");
                assert_eq!(
                    w.usdc_token().balance(&w.fwd),
                    before.fwd_usdc,
                    "{ctx}: forwarder leftovers"
                );
            }
            (Err(e), Some(why)) => {
                *reasons.entry(why).or_default() += 1;
                assert!(e.contains(why), "{ctx}: expected `{why}`, got: {e}");
                // P1
                assert_eq!(
                    w.snapshot(&l),
                    before,
                    "{ctx}: a refusal changed the ledger"
                );
            }
            (r, expect) => panic!("{ctx}: model expected {expect:?}, contract gave {r:?}"),
        }
        // P5
        assert_eq!(w.usdc_token().balance(&w.gw), 0, "{ctx}");
        assert_eq!(w.xlm_token().balance(&w.gw), 0, "{ctx}");
    }
    std::println!(
        "randomized landings: {landed} landed of {CASES}; refusals by reason: {reasons:?}"
    );
    assert!(landed > CASES / 5, "landings well covered: {landed}");
    for why in [
        "Gangway::AdvanceRequired",
        "below minimum balance for new account",
        "Error(Auth, InvalidAction)",
        "insufficient reserve for new trustline",
        "Contract(9003)",
        "Gangway::NothingArrived",
        "Gangway::FeeExceedsArrival",
    ] {
        assert!(
            reasons.get(why).copied().unwrap_or(0) >= 3,
            "refusal `{why}` barely covered: {reasons:?}"
        );
    }
}
