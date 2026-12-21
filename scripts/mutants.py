#!/usr/bin/env python3
"""Mutation check: break the contract one way at a time; the test suite must fail every time.

Run from the repo root: python3 -I scripts/mutants.py
Each mutant edits contracts/gangway/src/{lib,message}.rs in place and always restores it. The test
snapshots (contracts/gangway/test_snapshots), which these native-mode runs rewrite, are put back as
they were too.
"""
import pathlib, subprocess, sys, os

ROOT = pathlib.Path(__file__).resolve().parent.parent
LIB = ROOT / "contracts/gangway/src/lib.rs"
MSG = ROOT / "contracts/gangway/src/message.rs"
SNAPSHOTS = ROOT / "contracts/gangway/test_snapshots"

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

def run_tests():
    env = dict(os.environ, CARGO_NET_OFFLINE="true")
    r = subprocess.run(["cargo", "test", "--offline", "-q", "-p", "gangway"], cwd=ROOT, env=env,
                       capture_output=True, text=True)
    return r.returncode, (r.stdout + r.stderr)

def snapshot_files():
    return {p: p.read_bytes() for p in SNAPSHOTS.rglob("*") if p.is_file()} if SNAPSHOTS.is_dir() else {}

def restore_snapshots(kept):
    """Puts the test snapshots back byte for byte: rewritten ones restored, new ones removed."""
    for p in [p for p in SNAPSHOTS.rglob("*") if p.is_file()] if SNAPSHOTS.is_dir() else []:
        if p not in kept:
            p.unlink()
    for p, b in kept.items():
        if not p.is_file() or p.read_bytes() != b:
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(b)

def main():
    kept = snapshot_files()
    try:
        run(kept)
    finally:
        restore_snapshots(kept)

def run(kept):
    rc, out = run_tests()
    if rc != 0:
        print("baseline suite fails; fix it first\n", out[-2000:]); sys.exit(2)
    survived = []
    for name, path, old, new in MUTANTS:
        src = path.read_text()
        if src.count(old) != 1:
            print(f"SKIP (pattern not unique/found): {name}"); survived.append(name + " [pattern]"); continue
        path.write_text(src.replace(old, new))
        try:
            rc, out = run_tests()
        finally:
            path.write_text(src)
        killed = rc != 0
        print(f"{'killed  ' if killed else 'SURVIVED'}  {name}")
        if not killed:
            survived.append(name)
    print(f"\n{len(MUTANTS) - len(survived)}/{len(MUTANTS)} mutants killed")
    sys.exit(1 if survived else 0)

if __name__ == "__main__":
    main()
