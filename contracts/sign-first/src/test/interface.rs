//! What the built Wasm offers and stores, read from the Wasm itself and compared with gangway's.
use super::*;
use soroban_sdk::xdr::{Limited, ReadXdr, ScSpecEntry};
use std::{collections::BTreeMap, io::Cursor};

/// The payload of every section of a Wasm module: (id, bytes).
fn sections(wasm: &[u8]) -> StdVec<(u8, &[u8])> {
    assert_eq!(&wasm[..8], b"\0asm\x01\0\0\0");
    let (mut at, mut out) = (8, vec![]);
    while at < wasm.len() {
        let id = wasm[at];
        at += 1;
        let len = leb128(wasm, &mut at);
        out.push((id, &wasm[at..at + len]));
        at += len;
    }
    out
}

fn leb128(bytes: &[u8], at: &mut usize) -> usize {
    let (mut value, mut shift) = (0, 0);
    loop {
        let b = bytes[*at];
        *at += 1;
        value |= ((b & 0x7f) as usize) << shift;
        shift += 7;
        if b & 0x80 == 0 {
            return value;
        }
    }
}

fn name(bytes: &[u8], at: &mut usize) -> String {
    let len = leb128(bytes, at);
    *at += len;
    String::from_utf8(bytes[*at - len..*at].to_vec()).unwrap()
}

fn exported_functions(wasm: &[u8]) -> StdVec<String> {
    let mut out = vec![];
    for (_, s) in sections(wasm).into_iter().filter(|(id, _)| *id == 7) {
        let mut at = 0;
        for _ in 0..leb128(s, &mut at) {
            let export = name(s, &mut at);
            let kind = s[at];
            at += 1;
            leb128(s, &mut at);
            if kind == 0 {
                out.push(export);
            }
        }
    }
    out.sort();
    out
}

fn spec(wasm: &[u8]) -> StdVec<ScSpecEntry> {
    let mut out = vec![];
    for (_, s) in sections(wasm).into_iter().filter(|(id, _)| *id == 0) {
        let mut at = 0;
        if name(s, &mut at) == "contractspecv0" {
            let bytes = &s[at..];
            let mut r = Limited::new(Cursor::new(bytes), Limits::none());
            while (r.inner.position() as usize) < bytes.len() {
                out.push(ScSpecEntry::read_xdr(&mut r).unwrap());
            }
        }
    }
    out
}

/// Error names and numbers.
fn errors(spec: &[ScSpecEntry]) -> BTreeMap<String, u32> {
    spec.iter()
        .filter_map(|e| match e {
            ScSpecEntry::UdtErrorEnumV0(e) => Some(e.cases.to_vec()),
            _ => None,
        })
        .flatten()
        .map(|c| (c.name.to_utf8_string_lossy(), c.value))
        .collect()
}

/// The fields of the `Landed` result and of the `landed` event, without their comments.
fn landed_fields(spec: &[ScSpecEntry]) -> StdVec<String> {
    let mut out = vec![];
    for e in spec {
        match e {
            ScSpecEntry::UdtStructV0(s) if s.name.to_utf8_string_lossy() == "Landed" => {
                for f in s.fields.iter() {
                    out.push(format!("result {:?} {:?}", f.name, f.type_));
                }
            }
            ScSpecEntry::EventV0(e) => {
                out.push(format!("event {:?} {:?}", e.prefix_topics, e.data_format));
                for p in e.params.iter() {
                    out.push(format!("{:?} {:?} {:?}", p.name, p.type_, p.location));
                }
            }
            _ => {}
        }
    }
    out
}

#[test]
fn the_wasm_exports_these_three_functions_and_no_other() {
    // No admin, no upgrade, nothing that moves money out, and nothing of gangway's.
    let functions = exported_functions(&wasm("sign_first"));
    let ours: StdVec<&str> = functions
        .iter()
        .map(|f| f.as_str())
        .filter(|f| *f != "_") // the SDK's marker, no contract function: the host cannot call it
        .collect();
    assert_eq!(ours, ["__constructor", "config", "land_presigned"]);
}

#[test]
fn errors_shared_with_gangway_have_the_same_numbers() {
    let ours = errors(&spec(&wasm("sign_first")));
    let gangways = errors(&spec(&wasm("gangway")));
    let own: BTreeMap<String, u32> = ours
        .iter()
        .filter(|(name, number)| gangways.get(*name) != Some(number))
        .map(|(name, number)| (name.clone(), *number))
        .collect();
    assert_eq!(
        own,
        BTreeMap::from([
            ("ArrivalBelowMinimum".into(), 112),
            ("MinimumNotAboveFee".into(), 113),
            ("AlreadySetUp".into(), 114),
        ])
    );
    // gangway's `BindMismatch` cannot happen here: the recipient signs no message nonce.
    let missing: StdVec<&String> = gangways.keys().filter(|n| !ours.contains_key(*n)).collect();
    assert_eq!(missing, ["BindMismatch"]);
    // The source the native tests run says the same as the Wasm.
    for (e, number) in [
        (Error::BadMessage, 101),
        (Error::BadHookVersion, 102),
        (Error::NotNeeded, 103),
        (Error::MuxedNotSupported, 104),
        (Error::NegativeAmount, 106),
        (Error::FeeExceedsArrival, 107),
        (Error::AdvanceRequired, 108),
        (Error::NothingArrived, 109),
        (Error::ArrivalBelowMinimum, 112),
        (Error::MinimumNotAboveFee, 113),
        (Error::AlreadySetUp, 114),
    ] {
        assert_eq!(e as u32, number);
        assert_eq!(ours[&format!("{e:?}")], number);
    }
}

#[test]
fn the_result_and_the_event_have_gangways_fields() {
    let ours = landed_fields(&spec(&wasm("sign_first")));
    assert_eq!(ours.len(), 5 + 1 + 7);
    assert_eq!(ours, landed_fields(&spec(&wasm("gangway"))));
}

#[test]
fn no_comment_in_the_wasm_is_cut_off() {
    // The SDK stores at most 1,024 bytes of each comment and drops the rest silently.
    for e in spec(&wasm("sign_first")) {
        let doc = match &e {
            ScSpecEntry::FunctionV0(f) => &f.doc,
            ScSpecEntry::UdtStructV0(s) => &s.doc,
            ScSpecEntry::UdtErrorEnumV0(e) => &e.doc,
            ScSpecEntry::EventV0(e) => &e.doc,
            _ => continue,
        };
        assert!(doc.len() < 1024, "{e:?}");
    }
}

#[test]
fn config_is_all_the_contract_stores() {
    let c = case(90);
    let config = (c.w.xlm.clone(), c.w.usdc.clone(), c.w.fwd.clone());
    assert_eq!(c.w.client().config(), config);
    let o = c.offer();
    c.submit(&o, &c.burn(1, ONE_USDC_6), &c.sign(&o)).unwrap();
    let contract: xdr::ScAddress = (&c.w.sf).into();
    let mut stored = vec![];
    for (key, entry) in c.w.env.host().get_stored_entries().unwrap() {
        if let (xdr::LedgerKey::ContractData(k), Some((entry, _))) = (&*key, entry) {
            if k.contract == contract {
                stored.push(entry);
            }
        }
    }
    assert_eq!(stored.len(), 1, "the instance entry only");
    let xdr::LedgerEntryData::ContractData(data) = &stored[0].data else {
        panic!("not contract data");
    };
    let xdr::ScVal::ContractInstance(i) = &data.val else {
        panic!("not a contract instance");
    };
    assert_eq!(i.storage.as_ref().unwrap().len(), 3, "the three addresses");
    assert_eq!(c.w.client().config(), config);
}
