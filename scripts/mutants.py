#!/usr/bin/env python3
"""Mutation check: break the contract one way at a time; the test suite must fail every time.

Run from the repo root: python3 -I scripts/mutants.py
The checkout is only read. The mutants are made in a copy of the workspace under target/mutants, which is
built with the checkout's own target directory, so the dependencies are compiled once.
"""
import pathlib, shutil, subprocess, sys, os

ROOT = pathlib.Path(__file__).resolve().parent.parent
TARGET = ROOT / os.environ.get("CARGO_TARGET_DIR", "target")
COPY = TARGET / "mutants"
LIB = COPY / "contracts/gangway/src/lib.rs"
MSG = COPY / "contracts/gangway/src/message.rs"

MUTANTS = [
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

def make_copy():
    """What `cargo test -p gangway` reads. copyfile gives each file a new time, so cargo never takes a build of an
    earlier run's mutant for a build of these sources."""
    shutil.rmtree(COPY, ignore_errors=True)
    COPY.mkdir(parents=True)
    for name in ("Cargo.toml", "Cargo.lock", "rust-toolchain.toml"):
        shutil.copyfile(ROOT / name, COPY / name)
    for name in ("contracts", "fixtures", "wasm"):
        shutil.copytree(ROOT / name, COPY / name, copy_function=shutil.copyfile,
                        ignore=shutil.ignore_patterns("test_snapshots", "target"))

def run_tests(*flags):
    env = dict(os.environ, CARGO_TARGET_DIR=str(TARGET))
    r = subprocess.run(["cargo", "test", "--locked", *flags, "-q", "-p", "gangway"], cwd=COPY, env=env,
                       capture_output=True, text=True)
    return r.returncode, (r.stdout + r.stderr)

def main():
    make_copy()
    rc, out = run_tests()  # may download the locked crates; the mutants below need no network
    if rc != 0:
        print("baseline suite fails; fix it first\n", out[-2000:]); sys.exit(2)
    survived = []
    for name, path, old, new in MUTANTS:
        src = path.read_text()
        if src.count(old) != 1:
            print(f"SKIP (pattern not unique/found): {name}"); survived.append(name + " [pattern]"); continue
        path.write_text(src.replace(old, new))
        try:
            rc, out = run_tests("--offline")
        finally:
            path.write_text(src)
        killed = rc != 0 and "test result: FAILED" in out  # a failing test, not a build that broke
        print(f"{'killed  ' if killed else 'SURVIVED' if rc == 0 else 'NOT RUN '}  {name}")
        if not killed:
            survived.append(name)
    print(f"\n{len(MUTANTS) - len(survived)}/{len(MUTANTS)} mutants killed")
    sys.exit(1 if survived else 0)

if __name__ == "__main__":
    main()
