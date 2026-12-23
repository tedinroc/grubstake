#!/usr/bin/env node
// The practice wallet: the Base Sepolia account the relayer burns 1 test USDC from for a visitor (POST /api/practice,
// apps/relayer/practice.mjs). Testnet only.
//
//   node scripts/practice-wallet.mjs --new             # makes its key: .testnet/practice-evm.secret (0600), prints the address
//   node scripts/practice-wallet.mjs --status          # address, ETH, USDC, allowance, how many transfers are left; sends nothing
//   node scripts/practice-wallet.mjs --approve [USDC]  # lets Circle's TokenMessengerV2 take that much of its USDC (10000)
//
// In that order: make the key, send the address test ETH and Circle faucet USDC on Base Sepolia, approve once. Then
// start the relayer with PRACTICE_EVM_SECRET_FILE=.testnet/practice-evm.secret.
//
// The key: PRACTICE_EVM_SECRET or PRACTICE_EVM_SECRET_FILE as for the relayer, else .testnet/practice-evm.secret
// (gitignored). It is never printed, and --new never overwrites a file: a lost key is lost USDC. Use a key made for
// this and nothing else; the relayer's process holds it.
//
// --approve sends one transaction, signed once: only its identical bytes are sent again until there is a receipt, so it
// cannot happen twice. Nothing is sent when the allowance is enough already. The relayer signs with the same account:
// approve while no practice transfer is under way, or the two may want the same nonce (one of them is then refused).
import { closeSync, mkdirSync, openSync, realpathSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { utils } from '@noble/secp256k1';
import { hex } from '../packages/sdk/src/message.mjs';
import {
  BASE_SEPOLIA_CHAIN_ID,
  BASE_SEPOLIA_EXPLORER,
  BASE_SEPOLIA_USDC,
  BROADCAST_MS,
  BURN_GAS_ABOUT,
  L1_FEE_MARGIN_WEI,
  MAX_MAX_FEE_WEI,
  PRACTICE_AMOUNT6,
  REBROADCAST_EVERY_MS,
  TOKEN_MESSENGER_V2,
  addressWord,
  encodeCall,
  evmKey,
  makeEvmAccount,
  makeEvmRpc,
  practiceKeyFrom,
  practiceRpcsFrom,
} from '../apps/relayer/practice.mjs';

export const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
export const KEY_FILE = '.testnet/practice-evm.secret';
/** What --approve allows without an amount: 10,000 transfers, 250 days at the relayer's limit of 40 a day. */
export const APPROVE_USDC = '10000';
const USAGE = 'usage: node scripts/practice-wallet.mjs --new | --status | --approve [USDC]';

/** `v` with `decimals` decimals as a plain number: 12500000 at 6 -> "12.5". */
function units(v, decimals) {
  const one = 10n ** BigInt(decimals);
  const f = String(v % one).padStart(decimals, '0').replace(/0+$/, '');
  return `${v / one}${f ? `.${f}` : ''}`;
}
const gwei = (v) => `${units(v, 9)} gwei`;

/** An amount of USDC as typed ("10000", "2.5") in 6 decimals; refuses anything else. */
export function usdc6From(text) {
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(String(text));
  const v = m ? BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0')) : 0n;
  if (v < PRACTICE_AMOUNT6) throw new Error('the amount to approve is a number of USDC, at least 1, with at most 6 decimals');
  return v;
}

/**
 * How many more transfers the wallet pays for: { usdc, allowance, gas, left }. `gas` is about (what a burn costs at
 * today's prices, with what the nodes want to see in the account before they take one); null when the prices were not read.
 */
export function transfersLeft({ usdc6, allowance6, ethWei }, fees = null) {
  const usdc = usdc6 / PRACTICE_AMOUNT6;
  const allowance = allowance6 / PRACTICE_AMOUNT6;
  let gas = null;
  if (fees) {
    const held = BURN_GAS_ABOUT * fees.maxFeePerGas + L1_FEE_MARGIN_WEI;
    gas = ethWei < held ? 0n : 1n + (ethWei - held) / (BURN_GAS_ABOUT * (fees.baseFee + fees.maxPriorityFeePerGas));
  }
  const left = [usdc, allowance, gas].filter((x) => x !== null).reduce((a, b) => (a < b ? a : b));
  return { usdc, allowance, gas, left };
}

/** --new: a fresh key in `path` (0600, never over an existing file) and its address beside it. Returns the address. */
export function newKey(path, { makeSecret = () => utils.randomSecretKey() } = {}) {
  const secret = `0x${hex(makeSecret())}`;
  const { address } = evmKey(secret);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let fd;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (e) {
    if (e.code !== 'EEXIST') throw new Error(`cannot write the key file (${e.code})`);
    throw new Error('the key file exists already and is not overwritten: --status shows its address; move it away yourself to make another');
  }
  try {
    writeSync(fd, `${secret}\n`);
  } finally {
    closeSync(fd);
  }
  writeFileSync(path.replace(/\.secret$/, '') + '.address', `${address}\n`);
  return address;
}

/**
 * Sends the signed `tx` ({ raw, hash }) until a node has its receipt or `forMs` passed: 'success', 'reverted', or
 * null (not seen: it may still be mined). Always the same bytes.
 */
export async function sendUntilMined(tx, { rpc, account, sleep, now, log, forMs = BROADCAST_MS, everyMs = REBROADCAST_EVERY_MS }) {
  const end = now() + forMs;
  let told = '';
  for (let i = 0; ; i++) {
    const s = await rpc.send(tx.raw, tx.hash, i);
    if (!s.accepted && s.last && s.last !== told) log((told = s.last)); // hosts and what they said, no URL
    let receipt = null;
    try {
      receipt = await account.receipt(tx.hash);
    } catch {
      // no node answered: asked again
    }
    if (receipt || now() >= end) return receipt;
    await sleep(everyMs);
  }
}

/** The whole script; everything but `argv` is for tests. Returns { address, ... } of what it did, or throws. */
export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  root = ROOT,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  log = (m) => console.log(m),
  makeSecret,
} = {}) {
  let a;
  let rest;
  try {
    ({ values: a, positionals: rest } = parseArgs({ args: argv, options: { new: { type: 'boolean' }, status: { type: 'boolean' }, approve: { type: 'boolean' } }, allowPositionals: true }));
  } catch {
    throw new Error(USAGE); // parseArgs would repeat what was typed: a key pasted by mistake
  }
  if ([a.new, a.status, a.approve].filter(Boolean).length !== 1 || rest.length > (a.approve ? 1 : 0)) throw new Error(USAGE);
  const asked = a.approve ? usdc6From(rest[0] ?? APPROVE_USDC) : null;
  const at = (p) => resolve(root, p);

  if (a.new) {
    if (String(env.PRACTICE_EVM_SECRET ?? '').trim()) throw new Error('PRACTICE_EVM_SECRET is set: there is a key already (--status shows its address)');
    const address = newKey(at(env.PRACTICE_EVM_SECRET_FILE || KEY_FILE), makeSecret ? { makeSecret } : {});
    log(`practice wallet ${address}`);
    log('its key is in a file only you can read, and was not printed');
    log('next: send this address test ETH and Circle faucet USDC on Base Sepolia, then node scripts/practice-wallet.mjs --approve');
    return { address };
  }

  if (!String(env.PRACTICE_EVM_SECRET ?? '').trim() && !String(env.PRACTICE_EVM_SECRET_FILE ?? '').trim()) env = { ...env, PRACTICE_EVM_SECRET_FILE: KEY_FILE };
  let key;
  try {
    key = practiceKeyFrom(env, at);
  } catch (e) {
    throw new Error(`${e.message}${/ENOENT/.test(e.message) ? `; --new makes ${KEY_FILE}` : ''}`);
  }
  const { address } = key;
  const rpc = makeEvmRpc({ urls: practiceRpcsFrom(env), fetchImpl, now, log });
  const account = makeEvmAccount({ address, rpc });
  const [balances, fees] = await Promise.all([account.balances(), account.fees().catch((e) => (a.approve ? Promise.reject(e) : null))]);

  if (a.status) {
    const left = transfersLeft(balances, fees);
    log(`practice wallet ${address} on Base Sepolia`);
    log(`ETH             ${units(balances.ethWei, 18)}${left.gas === null ? ' (gas prices could not be read)' : ` (gas for about ${left.gas} transfers)`}`);
    log(`USDC            ${units(balances.usdc6, 6)}`);
    log(`allowance       ${units(balances.allowance6, 6)} USDC to Circle's TokenMessengerV2`);
    log(`transfers left  ${left.left}${left.gas === null ? ' (gas not counted)' : ''}`);
    if (left.usdc === 0n) log('send it Circle faucet USDC on Base Sepolia');
    if (left.gas === 0n) log('send it test ETH on Base Sepolia');
    if (left.allowance === 0n) log('approve once: node scripts/practice-wallet.mjs --approve');
    if (fees && fees.maxFeePerGas > MAX_MAX_FEE_WEI) log(`gas is dear now: a transfer would allow ${gwei(fees.maxFeePerGas)}, and none is made above ${gwei(MAX_MAX_FEE_WEI)}`);
    return { address, ...balances, left };
  }

  // --approve. Without an amount: enough is what covers all the USDC the wallet holds; with one, that amount.
  const enough = rest.length ? asked : balances.usdc6 > PRACTICE_AMOUNT6 ? balances.usdc6 : PRACTICE_AMOUNT6;
  if (balances.allowance6 >= enough) {
    log(`${address} already allows ${units(balances.allowance6, 6)} USDC to Circle's TokenMessengerV2: nothing sent`);
    return { address, sent: false };
  }
  if (fees.maxFeePerGas > MAX_MAX_FEE_WEI) throw new Error(`gas is above ${gwei(MAX_MAX_FEE_WEI)} now: nothing sent; try again later`);
  const data = encodeCall('approve(address,uint256)', [addressWord(TOKEN_MESSENGER_V2), asked]);
  const [gasLimit, nonce] = await Promise.all([account.gas(BASE_SEPOLIA_USDC, data), account.nonce()]);
  if (balances.ethWei < gasLimit * fees.maxFeePerGas + L1_FEE_MARGIN_WEI) throw new Error(`${address} has too little test ETH on Base Sepolia for the approval: nothing sent`);
  const tx = key.sign({ chainId: BASE_SEPOLIA_CHAIN_ID, nonce, maxPriorityFeePerGas: fees.maxPriorityFeePerGas, maxFeePerGas: fees.maxFeePerGas, gasLimit, to: BASE_SEPOLIA_USDC, value: 0n, data });
  log(`approving ${units(asked, 6)} USDC to Circle's TokenMessengerV2 from ${address}`);
  log(`${BASE_SEPOLIA_EXPLORER}/tx/${tx.hash}`);
  const result = await sendUntilMined(tx, { rpc, account, sleep, now, log });
  if (result === 'reverted') throw new Error(`the approval reverted: ${tx.hash}`);
  if (result !== 'success') throw new Error(`the approval was not seen mined in ${BROADCAST_MS / 1000} s and may still be: look at the link (or --status) before approving again`);
  log('approved');
  return { address, sent: true, hash: tx.hash };
}

const isMain = (() => {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) {
  main().catch((e) => {
    console.error(`practice-wallet: ${e.message}`);
    process.exitCode = 1;
  });
}
