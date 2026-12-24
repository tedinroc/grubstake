#!/usr/bin/env python3
"""Mutation check: break a contract one way at a time; its test suite must fail every time.

Run from the repo root: python3 -I scripts/mutants.py              # both contracts
                        python3 -I scripts/mutants.py sign-first   # one of them (gangway, sign-first)
The checkout is only read. The mutants are made in a copy of the workspace under target/mutants, which is
built with the checkout's own target directory, so the dependencies are compiled once.
"""
import pathlib, shutil, subprocess, sys, os

ROOT = pathlib.Path(__file__).resolve().parent.parent
TARGET = ROOT / os.environ.get("CARGO_TARGET_DIR", "target")
COPY = TARGET / "mutants"
LIB = COPY / "contracts/gangway/src/lib.rs"
MSG = COPY / "contracts/gangway/src/message.rs"  # both contracts read messages with this file
SF_LIB = COPY / "contracts/sign-first/src/lib.rs"
SF_ERR = COPY / "contracts/sign-first/src/error.rs"

GANGWAY = [
    ("drop negative-amount check", LIB, "if fee < 0 || xlm < 0 {", "if false {"),
    ("drop bind check", LIB, "if bind != parsed.nonce {", "if false {"),
    ("drop relayer auth", LIB, "        relayer.require_auth();\n", "\n"),
    ("drop recipient auth", LIB, "        recipient.require_auth_for_args((relayer.clone(), bind.clone(), fee, xlm).into_val(&env));\n", "\n"),
    ("recipient signs no advance", LIB, "require_auth_for_args((relayer.clone(), bind.clone(), fee, xlm)", "require_auth_for_args((relayer.clone(), bind.clone(), fee)"),
    ("advance only to missing accounts", LIB, "        if xlm > 0 {\n            token::TokenClient", "        if xlm > 0 && account_created {\n            token::TokenClient"),
    ("report every account as created", LIB, "let account_created = !recipient.exists();", "let account_created = true;"),
    ("drop nothing-arrived check", LIB, "if minted <= 0 {", "if false {"),
    ("never require an advance", LIB, "if account_created && xlm == 0 {", "if false {"),
    ("drop fee-vs-arrival check", LIB, "if fee > minted {", "if false {"),
    ("fee check off by one", LIB, "if fee > minted {", "if fee > minted + 1 {"),
    ("skip repayment", LIB, "        if fee > 0 {\n            usdc_token.transfer(&recipient, &relayer, &fee);", "        if false {\n            usdc_token.transfer(&recipient, &relayer, &fee);"),
    ("recipient signature does not name the relayer", LIB, "require_auth_for_args((relayer.clone(), bind.clone(), fee, xlm)", "require_auth_for_args((bind.clone(), fee, xlm)"),
    ("fee kept by the contract", LIB, "usdc_token.transfer(&recipient, &relayer, &fee);", "usdc_token.transfer(&recipient, &env.current_contract_address(), &fee);"),
    ("minted read from the message amount", LIB, "let minted = usdc_token.balance(&recipient) - before;", "let minted = { let mut a = [0u8; 16]; message.slice(232..248).copy_into_slice(&mut a); u128::from_be_bytes(a) as i128 * 10 + 0 * before };"),
    ("report minted from before", LIB, "let minted = usdc_token.balance(&recipient) - before;", "let minted = usdc_token.balance(&recipient);"),
    ("skip trustline", LIB, "        token::StellarAssetClient::new(&env, &usdc).trust(&recipient);\n", "\n"),
    ("no event", LIB, "        .publish(&env);", "        ;"),
    ("no ttl extension", LIB, ".extend_ttl(KEEP_ALIVE_LEDGERS, KEEP_ALIVE_LEDGERS);", ".extend_ttl(1, 1);"),
    ("ttl extended to the maximum", LIB, ".extend_ttl(KEEP_ALIVE_LEDGERS, KEEP_ALIVE_LEDGERS);", ".extend_ttl(KEEP_ALIVE_LEDGERS, env.storage().max_ttl());"),
    ("accept any hook version", MSG, "if be_u32(message, HOOK_VERSION_OFF) != 0 {", "if false {"),
    ("accept muxed as bad message", MSG, "b'M' => return Err(Error::MuxedNotSupported),", "b'M' => return Err(Error::BadMessage),"),
    ("accept contract recipients", MSG, "b'C' => return Err(Error::NotNeeded),", "b'C' => {}"),
    ("skip strkey length check", MSG, "if len != G_STRKEY_LEN {", "if false {"),
    ("nonce read from the wrong offset", MSG, ".slice(NONCE_OFF..NONCE_OFF + NONCE_LEN)", ".slice(NONCE_OFF + 1..NONCE_OFF + NONCE_LEN + 1)"),
    ("allow zero hook length", MSG, "if len == 0 || end > message.len() {", "if end > message.len() {"),
]

# Lines of contracts/sign-first/src/lib.rs that are moved or changed as a whole.
SF_NEGATIVE = """        if fee < 0 || xlm < 0 {
            return Err(Error::NegativeAmount);
        }
"""
SF_MINIMUM = """        if min_arrival <= fee {
            return Err(Error::MinimumNotAboveFee);
        }
"""
SF_PARSE = "        let parsed = message::parse(&env, &message)?;\n"
SF_EVENT = """        LandedEvent {
            recipient: recipient.clone(),
            bind: parsed.nonce,
            relayer,
            minted,
            fee,
            xlm,
            account_created,
        }
        .publish(&env);
"""

SIGN_FIRST = [
    ("allow a negative fee", SF_LIB, "if fee < 0 || xlm < 0 {", "if xlm < 0 {"),
    ("allow a negative advance", SF_LIB, "if fee < 0 || xlm < 0 {", "if fee < 0 {"),
    ("drop minimum-above-fee check", SF_LIB, "if min_arrival <= fee {", "if false {"),
    ("allow a minimum equal to the fee", SF_LIB, "if min_arrival <= fee {", "if min_arrival < fee {"),
    ("judge the minimum after the message", SF_LIB, SF_MINIMUM + SF_PARSE, SF_PARSE + SF_MINIMUM),
    ("judge all amounts after the message", SF_LIB, SF_NEGATIVE + SF_MINIMUM + SF_PARSE, SF_PARSE + SF_NEGATIVE + SF_MINIMUM),
    ("drop already-set-up check", SF_LIB, "if !missing && matches!(usdc.try_balance(recipient), Ok(Ok(_))) {", "if false {"),
    ("refuse only trustlines that hold USDC", SF_LIB, "Ok(Ok(_)))", "Ok(Ok(b)) if b > 0)"),
    ("refuse every existing account", SF_LIB, "if !missing && matches!(usdc.try_balance(recipient), Ok(Ok(_))) {", "if !missing {"),
    ("ask for the balance of a missing account", SF_LIB, "if !missing && matches!", "if matches!"),
    ("look at the trustline only after the relayer's authorization", SF_LIB, "        account_missing(&usdc_token, &recipient)?;\n\n", ""),
    ("look at the trustline only before the relayer's authorization", SF_LIB, "let account_created = account_missing(&usdc_token, &recipient)?;", "let account_created = !recipient.exists();"),
    ("drop relayer auth", SF_LIB, "        relayer.require_auth();\n", "\n"),
    ("ask for the advance before the relayer's authorization", SF_LIB, "        relayer.require_auth();\n", "        if xlm == 0 && !recipient.exists() {\n            return Err(Error::AdvanceRequired);\n        }\n        relayer.require_auth();\n"),
    ("never require an advance", SF_LIB, "if account_created && xlm == 0 {", "if false {"),
    ("always require an advance", SF_LIB, "if account_created && xlm == 0 {", "if xlm == 0 {"),
    ("advance only to missing accounts", SF_LIB, "        if xlm > 0 {", "        if xlm > 0 && account_created {"),
    ("ask for a transfer of no XLM", SF_LIB, "        if xlm > 0 {", "        if true {"),
    ("leave an advance of 1 stroop unpaid", SF_LIB, "        if xlm > 0 {", "        if xlm > 1 {"),
    ("drop recipient auth", SF_LIB, "        recipient.require_auth_for_args((relayer.clone(), fee, xlm, min_arrival).into_val(&env));\n", "\n"),
    ("recipient signs no relayer", SF_LIB, "(relayer.clone(), fee, xlm, min_arrival)", "(fee, xlm, min_arrival)"),
    ("recipient signs no fee", SF_LIB, "(relayer.clone(), fee, xlm, min_arrival)", "(relayer.clone(), xlm, min_arrival)"),
    ("recipient signs no advance", SF_LIB, "(relayer.clone(), fee, xlm, min_arrival)", "(relayer.clone(), fee, min_arrival)"),
    ("recipient signs no minimum", SF_LIB, "(relayer.clone(), fee, xlm, min_arrival)", "(relayer.clone(), fee, xlm)"),
    ("skip trustline", SF_LIB, "        token::StellarAssetClient::new(&env, &usdc).trust(&recipient);\n", "\n"),
    ("minted read from the message amount", SF_LIB, "let minted = usdc_token.balance(&recipient) - before;", "let minted = { let mut a = [0u8; 16]; message.slice(232..248).copy_into_slice(&mut a); u128::from_be_bytes(a) as i128 * 10 + 0 * before };"),
    ("report minted from before", SF_LIB, "let minted = usdc_token.balance(&recipient) - before;", "let minted = usdc_token.balance(&recipient) + 0 * before;"),
    ("drop nothing-arrived check", SF_LIB, "if minted <= 0 {", "if false {"),
    ("take an arrival of 1 unit for nothing", SF_LIB, "if minted <= 0 {", "if minted <= 1 {"),
    ("drop minimum-arrival check", SF_LIB, "if minted < min_arrival {", "if false {"),
    ("minimum arrival off by one", SF_LIB, "if minted < min_arrival {", "if minted + 1 < min_arrival {"),
    ("refuse a deposit of exactly the minimum", SF_LIB, "if minted < min_arrival {", "if minted <= min_arrival {"),
    ("count the minimum after the fee", SF_LIB, "if minted < min_arrival {", "if minted - fee < min_arrival {"),
    ("count an older balance towards the minimum", SF_LIB, "if minted < min_arrival {", "if minted + before < min_arrival {"),
    ("skip payment", SF_LIB, "        if fee > 0 {", "        if false {"),
    ("ask for a transfer of no USDC", SF_LIB, "        if fee > 0 {", "        if true {"),
    ("leave a fee of 1 unit unpaid", SF_LIB, "        if fee > 0 {", "        if fee > 1 {"),
    ("fee kept by the contract", SF_LIB, "usdc_token.transfer(&recipient, &relayer, &fee);", "usdc_token.transfer(&recipient, &env.current_contract_address(), &fee);"),
    ("no ttl extension", SF_LIB, ".extend_ttl(KEEP_ALIVE_LEDGERS, KEEP_ALIVE_LEDGERS);", ".extend_ttl(1, 1);"),
    ("ttl extended to the maximum", SF_LIB, ".extend_ttl(KEEP_ALIVE_LEDGERS, KEEP_ALIVE_LEDGERS);", ".extend_ttl(KEEP_ALIVE_LEDGERS, env.storage().max_ttl());"),
    ("top up only when half the lifetime is gone", SF_LIB, ".extend_ttl(KEEP_ALIVE_LEDGERS, KEEP_ALIVE_LEDGERS);", ".extend_ttl(KEEP_ALIVE_LEDGERS / 2, KEEP_ALIVE_LEDGERS);"),
    ("top up only after creating an account", SF_LIB, ".extend_ttl(KEEP_ALIVE_LEDGERS, KEEP_ALIVE_LEDGERS);", ".extend_ttl(if account_created { KEEP_ALIVE_LEDGERS } else { 0 }, KEEP_ALIVE_LEDGERS);"),
    ("no event", SF_LIB, "        .publish(&env);", "        ;"),
    ("an event only after creating an account", SF_LIB, SF_EVENT, "        let event = " + SF_EVENT.strip().removesuffix(".publish(&env);").rstrip() + ";\n        if account_created {\n            event.publish(&env);\n        }\n"),
    ("event reports every account as created", SF_LIB, SF_EVENT, SF_EVENT.replace("account_created,", "account_created: true,")),
    ("event leaves out the advance to an existing account", SF_LIB, SF_EVENT, SF_EVENT.replace("xlm,", "xlm: if account_created { xlm } else { 0 },")),
    ("event under another name", SF_LIB, 'topics = ["landed"]', 'topics = ["land"]'),
    ("event that cannot be searched by nonce", SF_LIB, "    #[topic]\n    pub bind: BytesN<32>,", "    pub bind: BytesN<32>,"),
    ("event without the message's nonce", SF_LIB, "bind: parsed.nonce,", "bind: BytesN::from_array(&env, &[0; 32]),"),
    ("report every account as created", SF_LIB, "        Ok(Landed {\n            recipient,\n            minted,\n            fee,\n            xlm,\n            account_created,", "        Ok(Landed {\n            recipient,\n            minted,\n            fee,\n            xlm,\n            account_created: true,"),
    ("another error number", SF_ERR, "AlreadySetUp = 114,", "AlreadySetUp = 110,"),
    # the shared parser, seen by this contract's own tests
    ("accept any hook version", MSG, "if be_u32(message, HOOK_VERSION_OFF) != 0 {", "if false {"),
    ("accept contract recipients", MSG, "b'C' => return Err(Error::NotNeeded),", "b'C' => {}"),
    ("nonce read from the wrong offset", MSG, ".slice(NONCE_OFF..NONCE_OFF + NONCE_LEN)", ".slice(NONCE_OFF + 1..NONCE_OFF + NONCE_LEN + 1)"),
]

MUTANTS = {"gangway": GANGWAY, "sign-first": SIGN_FIRST}

def make_copy():
    """What `cargo test` reads for the contracts. copyfile gives each file a new time, so cargo never takes a build of an
    earlier run's mutant for a build of these sources."""
    shutil.rmtree(COPY, ignore_errors=True)
    COPY.mkdir(parents=True)
    for name in ("Cargo.toml", "Cargo.lock", "rust-toolchain.toml"):
        shutil.copyfile(ROOT / name, COPY / name)
    for name in ("contracts", "fixtures", "wasm"):
        shutil.copytree(ROOT / name, COPY / name, copy_function=shutil.copyfile,
                        ignore=shutil.ignore_patterns("test_snapshots", "target"))

def run_tests(package, *flags):
    env = dict(os.environ, CARGO_TARGET_DIR=str(TARGET))
    r = subprocess.run(["cargo", "test", "--locked", *flags, "-q", "-p", package], cwd=COPY, env=env,
                       capture_output=True, text=True)
    return r.returncode, (r.stdout + r.stderr)

def check(package):
    """Runs one contract's mutants and returns the names of those its tests did not catch."""
    rc, out = run_tests(package)  # may download the locked crates; the mutants below need no network
    if rc != 0:
        print(f"{package}: baseline suite fails; fix it first\n", out[-2000:]); sys.exit(2)
    survived = []
    for name, path, old, new in MUTANTS[package]:
        src = path.read_text()
        if src.count(old) != 1:
            print(f"SKIP (pattern not unique/found): {package}: {name}"); survived.append(name + " [pattern]"); continue
        path.write_text(src.replace(old, new))
        try:
            rc, out = run_tests(package, "--offline")
        finally:
            path.write_text(src)
        killed = rc != 0 and "test result: FAILED" in out  # a failing test, not a build that broke
        print(f"{'killed  ' if killed else 'SURVIVED' if rc == 0 else 'NOT RUN '}  {package}: {name}", flush=True)
        if not killed:
            survived.append(name)
    return survived

def main():
    packages = sys.argv[1:] or list(MUTANTS)
    unknown = [p for p in packages if p not in MUTANTS]
    if unknown:
        sys.exit(f"unknown contract: {', '.join(unknown)} (use {' or '.join(MUTANTS)})")
    make_copy()
    survived = {p: check(p) for p in packages}
    print()
    for p, names in survived.items():
        print(f"{len(MUTANTS[p]) - len(names)}/{len(MUTANTS[p])} mutants of {p} killed")
    total, alive = sum(len(MUTANTS[p]) for p in packages), sum(map(len, survived.values()))
    print(f"{total - alive}/{total} mutants killed")
    sys.exit(1 if alive else 0)

if __name__ == "__main__":
    main()
