//! Value that reaches the landing contract's address outside `land`, and USDC that
//! Circle freezes. The contract never takes custody in its own flows, but anything
//! sent straight to its address cannot be recovered: there is no admin, no upgrade
//! and no function that moves tokens out. A frozen trustline, or an issuer that
//! starts requiring authorization, makes a landing revert whole.
use super::refusals::{copy, refused_then_lands};
use super::*;
use crate::Error;
use soroban_sdk::testutils::IssuerFlags;

const DEAUTHORIZED: &str = "Error(Contract, #11)], data:\"balance is deauthorized\"";

#[test]
fn usdc_or_xlm_sent_straight_to_the_landing_contract_is_stranded() {
    let w = world(Mode::Native);
    // A burn whose hook names the landing contract itself as forward recipient.
    let mut m = Msg::to(&w.env, &w.relayer, 180, ONE_USDC_6);
    m.strkey = strkey(&w.gw).into_bytes();
    let msg = m.bytes(&w.env);
    let att = attest(&w.env, &msg);
    let bind = m.bind(&w.env);

    // 1. `land` refuses it before asking anyone for authorization.
    w.env.set_auths(&[]);
    let r = w.client().try_land(&w.relayer, &bind, &0, &0, &msg, &att);
    assert_eq!(r, Err(Ok(Error::NotNeeded)));
    assert!(!w.nonce_used(&bind));

    // 2. Anyone can call the forwarder directly, with no authorization at all
    //    (Circle's forwarder refuses only its own address and the token's), and a
    //    contract needs no trustline: the arrival is credited to the landing contract.
    mock_forwarder::MockForwarderClient::new(&w.env, &w.fwd).mint_and_forward(&msg, &att);
    assert_eq!(w.usdc_token().balance(&w.gw), 10_000_000);
    assert!(w.nonce_used(&bind), "the message is spent");

    // 3. A plain XLM transfer to the contract's address lands there too.
    w.env.mock_all_auths();
    w.xlm_token().transfer(&w.relayer, &w.gw, &5_000_000);
    assert_eq!(w.xlm_token().balance(&w.gw), 5_000_000);

    // 4. Nothing moves it out.
    let thief = g_address(&w.env, &pk_of(&fresh_key(181)));
    // 4a. A transfer from the contract's balance with no authorization.
    w.env.set_auths(&[]);
    let r = w.usdc_token().try_transfer(&w.gw, &thief, &1);
    assert!(r.is_err());
    assert!(
        why(&w.env).contains(&unauthorized(&w.gw)),
        "{}",
        why(&w.env)
    );
    // 4b. An authorization entry in the contract's name: the host asks the contract's
    //     `__check_auth`, which it does not have.
    w.env.set_auths(&[xdr::SorobanAuthorizationEntry {
        credentials: xdr::SorobanCredentials::Address(xdr::SorobanAddressCredentials {
            address: (&w.gw).into(),
            nonce: 77,
            signature_expiration_ledger: SEQ + 100,
            signature: xdr::ScVal::Void,
        }),
        root_invocation: call(
            &w.usdc,
            "transfer",
            vec![(&w.gw).into(), (&thief).into(), i128_val(1)],
            vec![],
        ),
    }]);
    let r = w.usdc_token().try_transfer(&w.gw, &thief, &1);
    assert!(r.is_err());
    let failed = format!(
        "Error(Auth, InvalidAction)], data:[\"failed account authentication with error\", {}",
        strkey(&w.gw)
    );
    let reason = why(&w.env);
    assert!(reason.contains(&failed), "{reason}");
    // Native: "calling unknown contract function"; Wasm: "trying to invoke non-existent contract function".
    assert!(
        reason.contains("contract function\", __check_auth]"),
        "{reason}"
    );
    // 4c. Naming the contract as the relayer of a landing (the only call in which the
    //     contract pays out of `relayer`'s balance): it cannot authorize for itself.
    let l = w.landing(182, 181, ONE_USDC_6);
    let auths = vec![signed_entry(
        &l.key,
        w.nonce(),
        SEQ + 100,
        w.recipient_root_for(&w.gw, &l.recipient, &l.bind, l.fee, l.xlm, true),
    )];
    let err = w.try_submit(&w.gw, &l, &auths).unwrap_err();
    assert!(err.contains(&unauthorized(&w.gw)), "{err}");

    assert_eq!(w.usdc_token().balance(&w.gw), 10_000_000);
    assert_eq!(w.xlm_token().balance(&w.gw), 5_000_000);
    assert_eq!(w.usdc_or_none(&thief), -1);
}

#[test]
fn a_frozen_relayer_trustline_reverts_the_landing_and_another_relayer_lands_the_message() {
    // Circle's USDC issuer is AUTH_REVOCABLE on mainnet and testnet, so it can freeze.
    let w = world(Mode::Native);
    w.usdc_issuer.set_flag(IssuerFlags::RevocableFlag);
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.usdc).set_authorized(&w.relayer, &false);

    let l = w.landing(183, 182, ONE_USDC_6);
    let auths = w.sign_standard(&l);
    refused_then_lands(&w, &w.relayer, &l, &auths, DEAUTHORIZED, None);
    let relayer_xlm = w.xlm_token().balance(&w.relayer);

    // A second relayer with an authorized trustline lands the same message.
    let r2_key = fresh_key(184);
    create_classic_account(&w.env, &pk_of(&r2_key), RELAYER_XLM);
    let r2 = g_address(&w.env, &pk_of(&r2_key));
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.usdc).trust(&r2);
    let l2 = copy(&l);
    let auths = vec![
        signed_entry(&r2_key, w.nonce(), SEQ + 100, w.relayer_root(&r2, &l2)),
        signed_entry(
            &l2.key,
            w.nonce(),
            SEQ + 100,
            w.recipient_root_for(&r2, &l2.recipient, &l2.bind, l2.fee, l2.xlm, true),
        ),
    ];
    let out = w.try_submit(&r2, &l2, &auths).unwrap();
    assert_eq!(out.minted, 10_000_000);
    assert_eq!(w.usdc_token().balance(&r2), FEE);
    assert_eq!(w.usdc_token().balance(&l.recipient), 10_000_000 - FEE);
    assert_eq!(w.xlm_token().balance(&w.relayer), relayer_xlm);
}

#[test]
fn a_frozen_recipient_trustline_reverts_the_landing() {
    let w = world(Mode::Native);
    w.usdc_issuer.set_flag(IssuerFlags::RevocableFlag);
    let mut l = w.landing(185, 183, ONE_USDC_6);
    l.xlm = 0;
    create_classic_account(&w.env, &pk_of(&l.key), 50_000_000);
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.usdc).trust(&l.recipient);
    StellarAssetClient::new(&w.env, &w.usdc).set_authorized(&l.recipient, &false);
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
    refused_then_lands(&w, &w.relayer, &l, &auths, DEAUTHORIZED, None);
}

#[test]
fn an_issuer_that_requires_authorization_makes_new_account_landings_revert() {
    // Circle's USDC issuer is not AUTH_IMMUTABLE, so it could start requiring
    // authorization: `trust()` would then open an unauthorized trustline and the
    // forwarder's transfer to it fails. No account, no advance, the message unspent.
    let w = world(Mode::Native);
    w.usdc_issuer.set_flag(IssuerFlags::RequiredFlag);
    let l = w.landing(186, 184, ONE_USDC_6);
    let auths = w.sign_standard(&l);
    refused_then_lands(&w, &w.relayer, &l, &auths, DEAUTHORIZED, None);
    assert!(!account_exists(&w.env, &pk_of(&l.key)));
}
