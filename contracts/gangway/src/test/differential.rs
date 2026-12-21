//! Rust-vs-JS parser differential over fixtures/differential.tsv.
//!
//! The file holds about 2,000 seeded mutations of the real testnet message and of
//! the shared fixture corpus (bit flips, truncations, extensions, hook version and
//! length edits, strkey edits including the checksum, muxed and contract strkeys,
//! lowercase, non-ASCII bytes, zero-length messages), each with the outcome the JS
//! parser gave (packages/sdk/scripts/make-differential.mjs). The Rust parser must
//! give the identical outcome on every row: the same nonce and recipient, the same
//! contract error code, or the host's own strkey refusal `Error(Value, InvalidInput)`.
use super::*;
use crate::message::parse;
use std::{
    cell::Cell,
    panic::{catch_unwind, AssertUnwindSafe},
    string::ToString,
};

const CORPUS: &str = include_str!("../../../../fixtures/differential.tsv");

std::thread_local! {
    /// Set while a parse that may be refused by the host runs, so the expected
    /// panics of the strkey refusals do not flood the test output.
    static QUIET: Cell<bool> = const { Cell::new(false) };
}

fn quiet_expected_panics() {
    static HOOK: std::sync::Once = std::sync::Once::new();
    HOOK.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(std::boxed::Box::new(move |info| {
            if !QUIET.with(|q| q.get()) {
                previous(info);
            }
        }));
    });
}

fn fresh_env() -> Env {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    env
}

fn panic_text(payload: &(dyn core::any::Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else if let Some(s) = payload.downcast_ref::<&str>() {
        s.to_string()
    } else {
        String::from("<non-string panic>")
    }
}

/// The Rust parser's outcome, written the way the generator writes the JS one.
/// Returns whether the host refused (the Env is replaced after a host error).
fn rust_outcome(env: &Env, raw: &[u8]) -> (String, bool) {
    let msg = Bytes::from_slice(env, raw);
    QUIET.with(|q| q.set(true));
    let got = catch_unwind(AssertUnwindSafe(|| {
        parse(env, &msg).map(|p| {
            let s = p.recipient.to_string();
            let mut buf = vec![0u8; s.len() as usize];
            s.copy_into_slice(&mut buf);
            (hex::encode(p.nonce.to_array()), buf)
        })
    }));
    QUIET.with(|q| q.set(false));
    match got {
        Ok(Ok((nonce, recipient))) => (
            format!(
                "ok {nonce} {}",
                std::str::from_utf8(&recipient).expect("strkey is ASCII")
            ),
            false,
        ),
        Ok(Err(e)) => (format!("err {} {:?}", e as u32, e), false),
        Err(payload) => {
            let text = panic_text(payload.as_ref());
            if text.contains("Error(Value, InvalidInput)") {
                (String::from("err Value.InvalidInput InvalidStrkey"), true)
            } else {
                (format!("panic {}", text.lines().next().unwrap_or("")), true)
            }
        }
    }
}

#[test]
fn rust_parser_matches_js_on_every_differential_row() {
    quiet_expected_panics();
    let mut env = fresh_env();
    let mut ids = std::collections::BTreeSet::new();
    let mut tally = std::collections::BTreeMap::<String, usize>::new();
    let mut mismatches = StdVec::new();
    let mut rows = 0usize;
    for line in CORPUS.lines() {
        if line.starts_with('#') || line.trim().is_empty() {
            continue;
        }
        let cols: StdVec<&str> = line.split('\t').collect();
        assert_eq!(cols.len(), 4, "malformed row: {line:.80}");
        let (id, mutation, js, msg_hex) = (cols[0], cols[1], cols[2], cols[3]);
        assert!(ids.insert(id), "duplicate id {id}");
        let raw = hex::decode(msg_hex).expect("row hex");
        let (rust, host_refused) = rust_outcome(&env, &raw);
        if host_refused {
            env = fresh_env();
        }
        if rust != js {
            mismatches.push(format!("{id} {mutation}\n    js:   {js}\n    rust: {rust}"));
        }
        let kind = if js.starts_with("ok ") {
            "ok"
        } else {
            js.rsplit(' ').next().unwrap()
        };
        *tally.entry(kind.into()).or_default() += 1;
        rows += 1;
    }
    assert!(
        mismatches.is_empty(),
        "{} of {rows} rows differ between the Rust and JS parsers:\n{}",
        mismatches.len(),
        mismatches.join("\n")
    );
    // The corpus must keep reaching every outcome, not only the easy refusals.
    assert!(rows >= 1_500, "differential corpus too small: {rows}");
    for (kind, min) in [
        ("ok", 100),
        ("BadMessage", 300),
        ("BadHookVersion", 50),
        ("NotNeeded", 50),
        ("MuxedNotSupported", 50),
        ("InvalidStrkey", 200),
    ] {
        let n = tally.get(kind).copied().unwrap_or(0);
        assert!(
            n >= min,
            "only {n} rows end in {kind} (want >= {min}): {tally:?}"
        );
    }
}
