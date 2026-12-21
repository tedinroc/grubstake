//! The parser over every CCTP message received on Stellar mainnet in the market data's
//! RPC window (fixtures/mainnet-messages.tsv, written from docs/market/arrivals-raw.json
//! by fixtures/make-mainnet-messages.mjs). Each message routed through Circle's mainnet
//! forwarder to a `G` address must parse to exactly the address the forwarder paid,
//! with Circle's nonce as `bind`; contract recipients and messages minted to another
//! contract (a different hook layout) must be refused. The landing contract itself
//! (the built Wasm under `GANGWAY_TEST_MODE=wasm`) must classify every message the same way.
use super::*;
use crate::message::parse;
use crate::Error;
use std::collections::BTreeMap;

const CORPUS: &str = include_str!("../../../../fixtures/mainnet-messages.tsv");

struct Row {
    ledger: u32,
    nonce: [u8; 32],
    /// The address Circle's forwarder transferred the message to ("-": not forwarded).
    target: &'static str,
    message: StdVec<u8>,
}

/// Rebuilds every message from the fixture and checks the pinned count and digest.
fn corpus() -> StdVec<Row> {
    let mut dict: StdVec<StdVec<u8>> = StdVec::new();
    let mut target = None;
    let mut pinned = None;
    let mut rows = StdVec::new();
    let pieces = |dict: &[StdVec<u8>], s: &str| -> StdVec<u8> {
        let mut out = StdVec::new();
        for p in s.split('.') {
            if let Some(i) = p.strip_prefix('@') {
                out.extend_from_slice(&dict[i.parse::<usize>().unwrap()]);
            } else if let Some(n) = p.strip_prefix('z') {
                out.resize(out.len() + n.parse::<usize>().unwrap(), 0);
            } else {
                out.extend_from_slice(&hex::decode(p).expect("piece hex"));
            }
        }
        out
    };
    for line in CORPUS.lines() {
        if let Some(rest) = line.strip_prefix("# messages ") {
            let (n, sha) = rest.split_once(" sha256 ").unwrap();
            pinned = Some((n.parse::<usize>().unwrap(), sha));
        } else if line.starts_with('#') || line.is_empty() {
            continue;
        } else if let Some(t) = line.strip_prefix("> ") {
            target = Some(t);
        } else if let Some(entry) = line.strip_prefix('@') {
            let (i, bytes) = entry.split_once('\t').unwrap();
            assert_eq!(i.parse::<usize>().unwrap(), dict.len(), "dictionary order");
            dict.push(hex::decode(bytes).expect("dictionary hex"));
        } else {
            let c: StdVec<&str> = line.split('\t').collect();
            assert_eq!(c.len(), 6, "malformed row: {line:.80}");
            let nonce: [u8; 32] = hex::decode(c[1]).unwrap().try_into().unwrap();
            let mut m = StdVec::new();
            m.extend_from_slice(&1u32.to_be_bytes());
            m.extend_from_slice(&c[2].parse::<u32>().unwrap().to_be_bytes());
            m.extend_from_slice(&27u32.to_be_bytes());
            m.extend_from_slice(&nonce);
            m.extend_from_slice(&pieces(&dict, c[3]));
            m.extend_from_slice(&[0u8; 68]); // recipient, destination caller, minimum finality
            m.extend_from_slice(&c[4].parse::<u32>().unwrap().to_be_bytes());
            assert_eq!(m.len(), 148);
            m.extend_from_slice(&pieces(&dict, c[5]));
            rows.push(Row {
                ledger: c[0].parse().unwrap(),
                nonce,
                target: target.expect("a row before any target"),
                message: m,
            });
        }
    }
    let (n, sha) = pinned.expect("pinned count and digest");
    assert_eq!(rows.len(), n);
    let mut digest = Sha256::new();
    for r in &rows {
        digest.update(&r.message);
    }
    assert_eq!(
        hex::encode(digest.finalize()),
        sha,
        "rebuilt messages differ"
    );
    rows
}

fn tally(entries: &[(&str, usize)]) -> BTreeMap<String, usize> {
    entries
        .iter()
        .map(|(k, v)| (String::from(*k), *v))
        .collect()
}

#[test]
fn every_mainnet_message_parses_to_the_address_circles_forwarder_paid() {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    let rows = corpus();
    let mut seen = BTreeMap::<String, usize>::new();
    for r in &rows {
        let msg = Bytes::from_slice(&env, &r.message);
        let kind = match (parse(&env, &msg), r.target.as_bytes()[0]) {
            (Ok(p), b'G') => {
                assert_eq!(p.nonce.to_array(), r.nonce, "ledger {}: nonce", r.ledger);
                assert_eq!(
                    strkey(&p.recipient),
                    r.target,
                    "ledger {}: parsed recipient vs the forwarder's transfer",
                    r.ledger
                );
                "G parsed to the forwarder's target"
            }
            (Err(Error::NotNeeded), b'C') => "C target refused as NotNeeded",
            (Err(Error::BadHookVersion), b'-') => "not forwarded, refused as BadHookVersion",
            (got, _) => panic!(
                "ledger {} target {}: unexpected {:?}",
                r.ledger,
                r.target,
                got.map(|p| p.recipient)
            ),
        };
        *seen.entry(kind.into()).or_default() += 1;
    }
    assert_eq!(
        seen,
        tally(&[
            ("G parsed to the forwarder's target", 4_002),
            ("C target refused as NotNeeded", 4),
            ("not forwarded, refused as BadHookVersion", 6),
        ])
    );
}

#[test]
fn the_landing_contract_accepts_or_refuses_every_mainnet_message_as_the_parser_does() {
    // No authorization is given, so a message that parses goes on to the relayer's
    // `require_auth` with the right `bind`, and stops at BindMismatch with a wrong one.
    let w = world(Mode::Native);
    w.env.cost_estimate().budget().reset_unlimited();
    w.env.set_auths(&[]);
    let att = Bytes::new(&w.env);
    let land = |msg: &Bytes, bind: [u8; 32]| match w.client().try_land(
        &w.relayer,
        &BytesN::from_array(&w.env, &bind),
        &FEE,
        &XLM_ADVANCE,
        msg,
        &att,
    ) {
        Err(Ok(e)) => format!("{e:?}"),
        Err(Err(e)) => format!("host: {e:?}"),
        Ok(v) => panic!("landed without any authorization: {v:?}"),
    };
    let relayer_refused = unauthorized(&w.relayer);
    let mut seen = BTreeMap::<String, usize>::new();
    for r in corpus() {
        let msg = Bytes::from_slice(&w.env, &r.message);
        let right = land(&msg, r.nonce);
        let reason = why(&w.env);
        let kind = match r.target.as_bytes()[0] {
            b'G' => {
                let mut wrong = r.nonce;
                wrong[31] ^= 1;
                assert_eq!(land(&msg, wrong), "BindMismatch", "ledger {}", r.ledger);
                assert_eq!(right, "host: Abort", "ledger {}", r.ledger);
                assert!(
                    reason.contains(&relayer_refused),
                    "ledger {}: {reason}",
                    r.ledger
                );
                "G: bind checked, then the relayer's authorization"
            }
            b'C' => {
                assert_eq!(right, "NotNeeded", "ledger {}", r.ledger);
                "C: NotNeeded"
            }
            _ => {
                assert_eq!(right, "BadHookVersion", "ledger {}", r.ledger);
                "not forwarded: BadHookVersion"
            }
        };
        *seen.entry(kind.into()).or_default() += 1;
    }
    assert_eq!(
        seen,
        tally(&[
            ("G: bind checked, then the relayer's authorization", 4_002),
            ("C: NotNeeded", 4),
            ("not forwarded: BadHookVersion", 6),
        ])
    );
}
