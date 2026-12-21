// Make a testnet relayer: a fresh key (secret written 0600, never printed), a Friendbot account
// and a trustline to the token its instance is paid the landing fee in.
//
//   node scripts/new-relayer.mjs <name> [CODE:ISSUER]   -> .testnet/<name>.secret, .testnet/<name>.address
// The asset defaults to the landing instance's USDC (deployments/testnet.json); the rehearsal instance's
// relayer needs TESTUSD (deployments mock_rehearsal.test_token_asset) instead. Run again with another
// asset to add that trustline to the same account.
//
// Resumable: a rerun with the same name reuses the key and skips what is already done.
// The trustline transaction is signed once; after a network error its hash is looked up
// before the identical envelope is sent again, so it can never apply twice.
import { closeSync, existsSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { Asset, Keypair, Networks, Operation, TransactionBuilder, rpc } from '@stellar/stellar-sdk';

const name = process.argv[2];
if (!/^[a-z0-9-]+$/.test(name ?? '')) throw new Error('usage: new-relayer.mjs <name> [CODE:ISSUER]');
const deployments = JSON.parse(readFileSync('deployments/testnet.json', 'utf8'));
const [code, issuer] = (process.argv[3] ?? deployments.landing.usdc_asset).split(':');
const HORIZON = 'https://horizon-testnet.stellar.org';
const server = new rpc.Server('https://soroban-testnet.stellar.org');
const log = (...m) => console.error(new Date().toISOString().slice(11, 19), ...m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let kp;
const secretPath = `.testnet/${name}.secret`;
if (existsSync(secretPath)) {
  kp = Keypair.fromSecret(readFileSync(secretPath, 'utf8').trim());
} else {
  kp = Keypair.random();
  const fd = openSync(secretPath, 'wx', 0o600);
  writeSync(fd, kp.secret() + '\n');
  closeSync(fd);
}
const g = kp.publicKey();
writeFileSync(`.testnet/${name}.address`, g + '\n');
log('relayer', g);

async function horizonAccount() {
  for (let i = 0; i < 10; i++) {
    try {
      const r = await fetch(`${HORIZON}/accounts/${g}`);
      if (r.status === 404) return null;
      if (r.ok) return r.json();
    } catch {}
    await sleep(3000);
  }
  throw new Error('Horizon unreachable');
}

let acct = await horizonAccount();
if (!acct) {
  for (let i = 0; i < 10 && !acct; i++) {
    try {
      const r = await fetch(`https://friendbot.stellar.org?addr=${g}`);
      log('friendbot', r.status);
    } catch (e) {
      log('friendbot error', e.cause?.code ?? e.message);
    }
    await sleep(4000);
    acct = await horizonAccount();
  }
  if (!acct) throw new Error('Friendbot did not create the account');
}
log('account exists, XLM', acct.balances.find((b) => b.asset_type === 'native')?.balance);

const has = acct.balances.some((b) => b.asset_code === code && b.asset_issuer === issuer);
if (has) {
  log(`${code} trustline already there`);
} else {
  const tx = new TransactionBuilder(await server.getAccount(g), { fee: '1000', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.changeTrust({ asset: new Asset(code, issuer) }))
    .setTimeout(120)
    .build();
  tx.sign(kp);
  const hash = Buffer.from(tx.hash()).toString('hex');
  log('changeTrust', hash);
  let done = null;
  for (let i = 0; i < 60 && !done; i++) {
    let seen = null;
    try {
      seen = await server.getTransaction(hash);
    } catch {}
    if (seen && seen.status !== 'NOT_FOUND') {
      done = seen;
      break;
    }
    if (i % 5 === 0) {
      try {
        const s = await server.sendTransaction(tx); // the same signed envelope every time
        if (s.status === 'ERROR') log('send returned ERROR (an earlier copy may have applied); the hash lookup decides');
      } catch (e) {
        log('send error (will look up the hash first):', e.cause?.code ?? e.message);
      }
    }
    await sleep(3000);
  }
  if (!done || done.status !== 'SUCCESS') throw new Error(`changeTrust ${hash}: ${done?.status ?? 'not seen'}`);
  log('trustline opened in ledger', done.ledger);
}
console.log(g);
