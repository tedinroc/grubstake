// A repeatable SEP-43 integration exercise. All ledger and price endpoints
// are test doubles. Only the Stellar SDK and the signatures are real.
import { Keypair, Networks, contract, xdr } from '@stellar/stellar-sdk';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { PINNED, circleMessageHex, CIRCLE_ATT, simRelayer } from '../../apps/relayer/test/sim.mjs';
import { MAINNET_USDC_ISSUER, ORDER_BOOK_PATH } from '../../packages/sdk/src/quote.mjs';
import { receiveWithWallet } from '../../packages/sdk/src/deposit-wallet.mjs';
import { decimal7 } from '../../packages/sdk/src/receipt.mjs';

// This object is the ONLY part that holds a keypair. In a wallet integration
// these methods come from the connected wallet. Never ask for a secret.
function demoWallet(events) {
  const keypair = Keypair.random();
  const address = keypair.publicKey();
  const { signAuthEntry } = contract.basicNodeSigner(keypair, Networks.TESTNET);
  return {
    async getAddress() { return { address }; },
    async getNetwork() { return { network: 'TESTNET', networkPassphrase: Networks.TESTNET }; },
    async signAuthEntry(encoded, opts) {
      assert.equal(opts.address, address);
      assert.equal(opts.networkPassphrase, Networks.TESTNET);
      const payload = xdr.HashIdPreimage.fromXdr(encoded, 'base64');
      events.push({ step: 'signAuthEntry', type: payload.type });
      return signAuthEntry(encoded, opts);
    },
  };
}

export async function exercise({ addressV2 = true } = {}) {
  const sim = simRelayer({ paced: false });
  sim.rpc.st.addressV2 = addressV2;
  await sim.clock.runUntil(sim.clock.now() + 1);
  const events = [];
  const wallet = demoWallet(events);
  const { address: recipient } = await wallet.getAddress();
  const mockApi = sim.apiFor('127.0.0.1');
  const input = {
    recipient, pinned: PINNED, wallet,
    messageHex: circleMessageHex(recipient), attestationHex: CIRCLE_ATT,
    limits: { minNet7: 240_000_000n, maxFee7: 10_000_000n },
    checkProvider: async () => true, // this simulated route permits it
    review: async (receipt) => {
      assert(Object.isFrozen(receipt));
      events.push({ step: 'review', change: receipt.change, net: decimal7(receipt.net7), fee: decimal7(receipt.fee7) });
      return true; // only for this controlled test fixture
    },
    api: async (path, body) => {
      events.push({ step: path });
      return mockApi(path, body);
    },
    rpcFetch: sim.publicRpc.fetchImpl,
    fetchImpl: async (u) => {
      if (u === 'https://horizon-testnet.stellar.org/accounts/' + recipient) {
        return Response.json({ type: 'https://stellar.org/horizon-errors/not_found', status: 404 }, { status: 404 });
      }
      assert.equal(u, 'https://horizon.stellar.org' + ORDER_BOOK_PATH);
      return Response.json({
        base: { asset_type: 'native' },
        counter: { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: MAINNET_USDC_ISSUER },
        asks: [{ price: '0.1210000', price_r: { n: 121, d: 1000 } }],
        bids: [{ price: '0.1190000', price_r: { n: 119, d: 1000 } }],
      });
    },
  };
  return { sim, input, events };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { sim, input, events } = await exercise();
  try {
    const out = await receiveWithWallet(input);
    assert.ok(out.landed?.hash);
    assert.equal(sim.rpc.calls.send.length, 1);
    console.log('Local simulation · 25 testnet USDC model · Stellar SDK signer · no chain writes');
    console.table(events);
    console.log('One recipient authorization. One simulated landing. No key passed to the adapter.');
  } finally {
    sim.clock.stop();
  }
}
