// A wallet chooses its expected route independently of the message. The four
// archived Grubstake transfers all came from Base Sepolia. This reads fields
// only. It cannot establish finality or validate an attestation.
import { PINNED } from '../../apps/web/deployment.mjs';
import {
  FORWARDED_G_MESSAGE_LEN,
  hex,
  parseMessage,
  assertForwarderRoute,
  buildForwarderHook,
  expiresBy,
  toBytes,
  HOOK_OFF,
  ZERO32_HEX,
} from '../../packages/sdk/src/message.mjs';

const BASE_USDC = '036cbd53842c5426634e7929541ec2318f3dcf7e'.padStart(64, '0');
const BASE_MESSENGER = '8fe6b999dc680ccfdd5bf7eb0974218be2542daa'.padStart(64, '0');
const STELLAR_MESSENGER = 'da6f9ee0786c812344d82817ef19b648b4af120f8bd10bf658e6b99eacff24b8';

// Circle's Stellar forwarder documents 24 optional magic bytes before the version.
// Treat its forwarding tag as a separate provider path. Never strip it from a message.
// https://github.com/circlefin/stellar-cctp/blob/master/contracts/cctp-forwarder/src/message.rs
const FORWARD_TAG = hex(new TextEncoder().encode('cctp-forward')).padEnd(48, '0');

export function inspectBaseReceipt({ message, recipient, expectedNonce, ledger }) {
  if (PINNED.network !== 'testnet' || !Number.isSafeInteger(ledger) || ledger < 1)
    throw new Error('Unknown testnet ledger.');
  const bytes = toBytes(message);
  if (bytes.length !== FORWARDED_G_MESSAGE_LEN) throw new Error('Expected an ordinary 464-byte G route.');
  const field = (offset, len = 32) => hex(bytes.subarray(offset, offset + len));
  const parsed = parseMessage(bytes);
  if (
    field(0, 4) !== '00000001' ||
    field(148, 4) !== '00000001' ||
    parsed.sourceDomain !== 6 ||
    parsed.destinationDomain !== 27 ||
    field(44) !== BASE_MESSENGER ||
    field(76) !== STELLAR_MESSENGER ||
    field(152) !== BASE_USDC
  ) {
    throw new Error('Unexpected version, domain, messenger or token.');
  }
  const hook = hex(bytes.subarray(HOOK_OFF));
  const expected = hex(buildForwarderHook(recipient));
  if (hook === FORWARD_TAG + expected.slice(48)) {
    throw new Error('Forwarding tag present. Use the original provider recovery flow.');
  }
  if (parsed.recipient !== recipient || hook !== expected) throw new Error('Unexpected forward recipient or hook.');
  const route = assertForwarderRoute(parsed, PINNED.instances.circle.forwarderHex);
  if (route.exposed) throw new Error('Open caller. Use the existing recovery flow, never burn again.');
  if (parsed.nonce === ZERO32_HEX || parsed.nonce !== expectedNonce) throw new Error('Unexpected nonce.');
  if (expiresBy(parsed, ledger))
    throw new Error('Expired. Check for a fresh attestation for the original burn.');
  if (
    parsed.maxFee6 >= parsed.amount6 ||
    parsed.feeExecuted6 > parsed.maxFee6 ||
    parsed.arrival7 <= 0n ||
    parsed.arrival7 >= 1n << 63n
  ) {
    throw new Error('Invalid amount after the Circle fee.');
  }
  return {
    arrival7: parsed.arrival7,
    circleFee6: parsed.feeExecuted6,
    expirationBlock: parsed.expirationBlock,
  };
}
