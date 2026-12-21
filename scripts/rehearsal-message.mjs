// Rehearsal only (mock forwarder): makes a fresh recipient key that has never had an
// account, and a CCTP V2-shaped message to it with the mock's attestation sha256(message).
//   node scripts/rehearsal-message.mjs <name> [amount6]
// Writes .testnet/<name>.secret (recipient key, 0600) and .testnet/<name>.json (public data).
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync, openSync, writeSync, closeSync } from 'node:fs';
import { Keypair } from '@stellar/stellar-sdk';
import { buildMessage, hex } from '../packages/sdk/src/message.mjs';

const [name, amount = '1000000'] = process.argv.slice(2);
if (!name || !/^[a-z0-9-]+$/.test(name)) throw new Error('usage: rehearsal-message.mjs <name> [amount6]');
const kp = Keypair.random();
const fd = openSync(`.testnet/${name}.secret`, 'wx', 0o600);
writeSync(fd, kp.secret() + '\n');
closeSync(fd);
const nonce = hex(randomBytes(32));
const msg = buildMessage({ nonce, recipient: kp.publicKey(), amount6: BigInt(amount) });
const attestation = createHash('sha256').update(msg).digest('hex');
const out = { recipient: kp.publicKey(), nonce, message: hex(msg), attestation, amount6: amount };
writeFileSync(`.testnet/${name}.json`, JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify({ recipient: out.recipient, nonce }, null, 0));
