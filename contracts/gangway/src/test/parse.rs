//! The Rust parser against the shared fixture corpus (fixtures/messages.tsv).
//! The JS parser (packages/sdk) is tested against the same file, so the two
//! parsers are checked to agree on every message, including a real testnet one.
use super::*;
use crate::message::parse;

const CORPUS: &str = include_str!("../../../../fixtures/messages.tsv");

fn unhex(s: &str) -> StdVec<u8> {
    hex::decode(s).expect("fixture hex")
}

#[test]
fn rust_parser_matches_the_shared_fixture_corpus() {
    let env = Env::default();
    let mut n = 0;
    for line in CORPUS.lines().filter(|l| !l.trim().is_empty()) {
        let cols: StdVec<&str> = line.split('\t').collect();
        let (name, msg_hex, expect) = (cols[0], cols[1], cols[2]);
        let msg = Bytes::from_slice(&env, &unhex(msg_hex));
        let want: StdVec<&str> = expect.split(' ').collect();
        let got = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| parse(&env, &msg)));
        match (want[0], got) {
            ("ok", Ok(Ok(p))) => {
                assert_eq!(hex::encode(p.nonce.to_array()), want[1], "{name}: nonce");
                let s = p.recipient.to_string();
                let mut buf = vec![0u8; s.len() as usize];
                s.copy_into_slice(&mut buf);
                assert_eq!(
                    std::str::from_utf8(&buf).unwrap(),
                    want[2],
                    "{name}: recipient"
                );
            }
            ("err", Ok(Err(e))) => assert_eq!(format!("{:?}", e), want[1], "{name}"),
            // A G strkey with a bad checksum is refused by the host itself.
            ("err", Err(_)) if want[1] == "InvalidStrkey" => {}
            (_, other) => panic!(
                "{name}: expected {expect}, got {:?}",
                other.map(|r| r.is_ok())
            ),
        }
        n += 1;
    }
    assert!(n >= 15, "corpus too small: {n}");
}

#[test]
fn parser_never_panics_outside_strkey_decoding_on_random_bytes() {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    let mut x: u32 = 0x1234_5678;
    let mut rnd = || {
        x = x.wrapping_mul(1_103_515_245).wrapping_add(12_345);
        (x >> 16) as u8
    };
    for i in 0..2_000u32 {
        let len = [0usize, 1, 300, 407, 408, 409, 464, 500][(i % 8) as usize];
        let mut b: StdVec<u8> = (0..len).map(|_| rnd()).collect();
        // force the prefix checks to pass sometimes so later branches are reached,
        // but keep the first strkey byte away from 'G' (whose decoding is the host's job)
        if len >= 464 && i % 3 == 0 {
            b[400..408].copy_from_slice(&[0, 0, 0, 0, 0, 0, 0, 56]);
            if b[408] == b'G' {
                b[408] = b'X';
            }
        }
        let msg = Bytes::from_slice(&env, &b);
        assert!(
            parse(&env, &msg).is_err(),
            "random bytes must not parse as a G recipient"
        );
    }
}
