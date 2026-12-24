// TESTS ONLY. Stands in for Foundry's `cast` when a test runs scripts/burn.sh: a folder (MADE_UP_BASE) is the chain. It
// signs with the made-up key it is given and counts what it signs and what is published. No network. `burn` is all of
// scripts/burn.sh in one process, for the tests that are not about that script.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { evmKey } from '../../apps/relayer/practice.mjs';
import { PINNED } from '../../apps/web/deployment.mjs';
import { BASE_SEPOLIA_CHAIN_ID, BASE_SEPOLIA_USDC, TOKEN_MESSENGER_V2, burnCalldata } from '../../packages/sdk/src/burn.mjs';
import { decodeTx } from '../../apps/relayer/test/fake-base.mjs';

const dir = process.env.MADE_UP_BASE;
const [command, ...args] = process.argv.slice(2);
const keyIn = (list) => evmKey(list[list.indexOf('--private-key') + 1], 'a test');
const chain = join(dir, 'chain.json');
const state = existsSync(chain) ? JSON.parse(readFileSync(chain, 'utf8')) : { nonce: 0, published: {} };
const note = (line) => appendFileSync(join(dir, 'cast.log'), `${line}\n`);

function signed({ to, amount, forwarder, token, maxFee, finality, recipient, key }) {
  const { raw, hash } = key.sign({
    chainId: BASE_SEPOLIA_CHAIN_ID, nonce: BigInt(state.nonce), maxPriorityFeePerGas: 1_000_000n, maxFeePerGas: 20_000_000n, gasLimit: 130_000n, to, value: 0n,
    data: burnCalldata({ recipient, forwarderHex: forwarder.slice(2), token, amount6: BigInt(amount), maxFee6: BigInt(maxFee), finality: Number(finality) }),
  });
  note(`signed ${hash}`);
  return { raw, hash };
}
function publish(raw) {
  const { hash, nonce } = decodeTx(raw);
  note(`published ${hash}`);
  if (state.published[hash]) return hash;
  if (Number(nonce) !== state.nonce) process.exit(1);
  state.published[hash] = { raw };
  state.nonce += 1;
  writeFileSync(chain, JSON.stringify(state));
  return hash;
}

if (command === 'call') console.log('1000000000000 [1e12]'); // the allowance: no approval needed
else if (command === 'wallet') console.log(keyIn(args).address);
else if (command === 'keccak') console.log(decodeTx(args[0]).hash);
else if (command === 'mktx') {
  const [to, , amount, , forwarder, token, , maxFee, finality, hook] = args;
  console.log(signed({ to, amount, forwarder, token, maxFee, finality, recipient: Buffer.from(hook.slice(-112), 'hex').toString('latin1'), key: keyIn(args) }).raw);
} else if (command === 'publish') {
  publish(args[0]);
  // the machine goes down right after the burn went out, once
  if (process.env.MADE_UP_CRASH && !existsSync(join(dir, 'crashed'))) {
    writeFileSync(join(dir, 'crashed'), '');
    process.kill(process.ppid, 'SIGKILL');
  }
} else if (command === 'receipt') {
  if (!state.published[args[0]]) process.exit(1);
  console.log('1 (success)');
} else if (command === 'burn') {
  const { AMOUNT: amount, RECIPIENT: recipient, BURN_PREFIX: prefix, EVM_PRIVATE_KEY: secret } = process.env;
  const kept = `${prefix}.burn.raw`;
  if (!existsSync(kept)) {
    const maxFee = (BigInt(amount) * 156n + 999_999n) / 1_000_000n;
    writeFileSync(kept, signed({ to: TOKEN_MESSENGER_V2, amount, forwarder: `0x${PINNED.instances.circle.forwarderHex}`, token: BASE_SEPOLIA_USDC, maxFee, finality: 1000, recipient, key: evmKey(secret, 'a test') }).raw);
  }
  console.log(publish(readFileSync(kept, 'utf8')));
} else process.exit(1);
