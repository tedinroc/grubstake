//! Value that reaches the contract's address outside `land_presigned`, and USDC that Circle
//! freezes. The contract never holds money in its own flow, but anything sent straight to
//! its address cannot be recovered: no function moves it out, and nobody can add one.
use super::*;
use soroban_sdk::testutils::IssuerFlags;

const DEAUTHORIZED: &str = "Error(Contract, #11)], data:\"balance is deauthorized\"";

#[test]
fn usdc_or_xlm_sent_straight_to_the_contract_is_stranded() {
    let c = case(80);
    let w = &c.w;
    // Anyone can have the forwarder pay a burn whose hook names the contract itself.
    let mut m = c.burn(1, ONE_USDC_6);
    m.strkey = strkey(&w.sf).into_bytes();
    w.forward_directly(&m);
    w.env.mock_all_auths();
    w.xlm_token().transfer(&w.relayer, &w.sf, &5_000_000);
    let held = || (w.usdc_token().balance(&w.sf), w.xlm_token().balance(&w.sf));
    assert_eq!(held(), (10_000_000, 5_000_000));

    // A transfer in the contract's name: the host asks its `__check_auth`, which it lacks.
    w.env.set_auths(&[xdr::SorobanAuthorizationEntry {
        credentials: xdr::SorobanCredentials::Address(xdr::SorobanAddressCredentials {
            address: (&w.sf).into(),
            nonce: 77,
            signature_expiration_ledger: SEQ + 100,
            signature: xdr::ScVal::Void,
        }),
        root_invocation: call(
            &w.usdc,
            "transfer",
            vec![(&w.sf).into(), (&w.relayer).into(), i128_val(1)],
            vec![],
        ),
    }]);
    let r = w.usdc_token().try_transfer(&w.sf, &w.relayer, &1);
    assert!(r.is_err());
    let reason = why(&w.env);
    assert!(
        reason.contains("contract function\", __check_auth]"),
        "{reason}"
    );

    // A delivery does not touch it either.
    let o = c.offer();
    c.submit(&o, &c.burn(2, ONE_USDC_6), &c.sign(&o)).unwrap();
    assert_eq!(held(), (10_000_000, 5_000_000));
    assert_eq!(w.usdc_or_none(&c.recipient), 10_000_000 - FEE);
}

#[test]
fn a_frozen_relayer_reverts_the_delivery_and_the_signature_works_once_it_is_unfrozen() {
    // Circle's USDC issuer is AUTH_REVOCABLE on mainnet and testnet, so it can freeze.
    let c = case(81);
    let o = c.offer();
    let signed = c.sign(&o);
    let m = c.burn(1, ONE_USDC_6);
    c.w.usdc_issuer.set_flag(IssuerFlags::RevocableFlag);
    let set_authorized = |yes: bool| {
        c.w.env.mock_all_auths();
        StellarAssetClient::new(&c.w.env, &c.w.usdc).set_authorized(&c.w.relayer, &yes);
    };
    set_authorized(false);
    c.refused(&o, &m, &signed, DEAUTHORIZED);
    set_authorized(true);
    let out = c.submit(&o, &m, &signed).unwrap();
    c.assert_landed(&o, &out, 10_000_000);
}

#[test]
fn a_frozen_trustline_counts_as_set_up_though_nothing_can_reach_it() {
    let c = case(83);
    create_classic_account(&c.w.env, &pk_of(&c.key), 50_000_000);
    c.w.trust(&c.recipient);
    c.w.usdc_issuer.set_flag(IssuerFlags::RevocableFlag);
    c.w.env.mock_all_auths();
    StellarAssetClient::new(&c.w.env, &c.w.usdc).set_authorized(&c.recipient, &false);
    let o = c.offer();
    let m = c.burn(1, ONE_USDC_6);
    c.refused(&o, &m, &c.sign(&o), &refusal(Error::AlreadySetUp));
    let msg = m.bytes(&c.w.env);
    let att = attest(&c.w.env, &msg);
    let forwarder = mock_forwarder::MockForwarderClient::new(&c.w.env, &c.w.fwd);
    assert!(forwarder.try_mint_and_forward(&msg, &att).is_err());
    let reason = why(&c.w.env);
    assert!(reason.contains(DEAUTHORIZED), "{reason}");
}

#[test]
fn an_issuer_that_requires_authorization_makes_deliveries_revert() {
    // Circle's USDC issuer is not AUTH_IMMUTABLE, so it could start requiring authorization:
    // `trust()` would then open an unauthorized trustline, and the transfer to it fails.
    let c = case(82);
    c.w.usdc_issuer.set_flag(IssuerFlags::RequiredFlag);
    let o = c.offer();
    c.refused(&o, &c.burn(1, ONE_USDC_6), &c.sign(&o), DEAUTHORIZED);
    assert!(!account_exists(&c.w.env, &pk_of(&c.key)));
}
