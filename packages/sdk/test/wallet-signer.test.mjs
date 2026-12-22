// A connected wallet in place of the page's own key: the page's whole flow (landFlow) against the relayer on the
// fake testnet, with a fake wallet object shaped like the Varial client. Only the SDK and the signatures are real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Keypair, Networks, contract, xdr } from '@stellar/stellar-sdk';
import { connectWallet, walletSigner } from '../src/wallet-signer.mjs';
import { WalletRefusal } from '../src/wallet.mjs';
import { refusalNote } from '../src/page.mjs';
import { staticTable } from '../../../apps/relayer/server.mjs';
import { simRelayer } from '../../../apps/relayer/test/sim.mjs';

const TESTNET = { network: 'TESTNET', networkUrl: 'https://horizon-testnet.stellar.org', networkPassphrase: Networks.TESTNET, sorobanRpcUrl: 'https://soroban-testnet.stellar.org' };
const DECLINED = { code: -4, message: 'The user rejected this request.' };

/** A wallet that answers as the Varial client does: errors are returned, never thrown. `calls` is what it was asked. */
function fakeWallet(kp = Keypair.random(), change = {}) {
  const calls = [];
  const { signAuthEntry } = contract.basicNodeSigner(kp, Networks.TESTNET);
  const wallet = {
    isConnected: async () => ({ isConnected: true }),
    requestAccess: async () => (calls.push('requestAccess'), { address: kp.publicKey() }),
    getAddress: async () => ({ address: kp.publicKey() }),
    getNetworkDetails: async () => TESTNET,
    signAuthEntry: async (entry, opts) => {
      calls.push('signAuthEntry');
      assert.deepEqual(opts, { address: kp.publicKey(), networkPassphrase: Networks.TESTNET });
      assert.match(xdr.HashIdPreimage.fromXdr(entry, 'base64').type, /^envelopeTypeSorobanAuthorization/); // the whole authorization, never a hash
      const { signedAuthEntry } = await signAuthEntry(entry, opts);
      return { signedAuthEntry, signerAddress: kp.publicKey() };
    },
    ...change,
  };
  return { kp, wallet, calls, signs: () => calls.filter((c) => c === 'signAuthEntry').length };
}

async function network(t) {
  const s = simRelayer({ paced: false });
  t.after(() => s.clock.stop());
  await s.clock.runUntil(s.clock.now() + 1);
  return s;
}

/** Connects the wallet as the page does on a click, then lands as the page does. */
async function land(s, w, instance) {
  const address = await connectWallet(w.wallet);
  assert.equal(address, w.kp.publicKey());
  return s.pageLanding('203.0.113.5', { instance, kp: w.kp, signer: walletSigner({ wallet: w.wallet, address }) });
}

for (const instance of ['rehearsal', 'circle']) {
  for (const addressV2 of [false, true]) {
    test(`${instance} landing signed by a connected wallet: one access prompt, one signature, one transaction (AddressV2 ${addressV2})`, async (t) => {
      const s = await network(t);
      s.rpc.st.addressV2 = addressV2;
      const w = fakeWallet();
      const r = await land(s, w, instance);
      assert.equal(r.ok, true, r.err?.message);
      assert.deepEqual(w.calls, ['requestAccess', 'signAuthEntry']);
      assert.equal(r.out.landed.landed.recipient, w.kp.publicKey());
      assert.equal(s.rpc.calls.send.length, 1);
    });

    test(`${instance} landing declined in the wallet: asked once, nothing released, nothing sent (AddressV2 ${addressV2})`, async (t) => {
      for (const decline of [async () => ({ signedAuthEntry: null, signerAddress: '', error: DECLINED }), async () => { throw DECLINED; }]) {
        const s = await network(t);
        s.rpc.st.addressV2 = addressV2;
        const w = fakeWallet();
        let prompts = 0;
        w.wallet.signAuthEntry = async () => (prompts++, decline());
        const r = await land(s, w, instance);
        assert.deepEqual([r.ok, r.err.code, r.err.released, prompts, s.rpc.calls.send.length], [false, 'WalletDeclined', 0, 1, 0]);
        assert.equal(refusalNote(r.err), ' Nothing was signed or released.');
      }
    });
  }

  test(`${instance}: the account switched mid-way is caught before the prompt, and after it before anything is released`, async (t) => {
    const other = Keypair.random().publicKey();
    for (const during of [false, true]) {
      const s = await network(t);
      const w = fakeWallet();
      const address = await connectWallet(w.wallet);
      const signer = walletSigner({ wallet: w.wallet, address });
      const toOther = () => { w.wallet.getAddress = async () => ({ address: other }); };
      if (during) {
        const sign = w.wallet.signAuthEntry;
        w.wallet.signAuthEntry = async (...a) => {
          const answer = await sign(...a);
          toOther();
          return answer;
        };
      } else toOther();
      const r = await s.pageLanding('203.0.113.5', { instance, kp: w.kp, signer });
      assert.deepEqual([r.ok, r.err.code, r.err.released, w.signs(), s.rpc.calls.send.length], [false, 'WalletChanged', 0, Number(during), 0]);
    }
  });

  test(`${instance}: the network switched after connecting is caught the same way`, async (t) => {
    const s = await network(t);
    const w = fakeWallet();
    const signer = walletSigner({ wallet: w.wallet, address: await connectWallet(w.wallet) });
    w.wallet.getNetworkDetails = async () => ({ ...TESTNET, network: 'PUBLIC', networkPassphrase: Networks.PUBLIC });
    const r = await s.pageLanding('203.0.113.5', { instance, kp: w.kp, signer });
    assert.deepEqual([r.err.code, r.err.released, w.signs(), s.rpc.calls.send.length], ['WalletNetwork', 0, 0, 0]);
  });
}

test('a re-quote is one more prompt for the new terms, and a decline there leaves only the first entry with the relayer', async (t) => {
  for (const accept of [true, false]) {
    const s = await network(t);
    // the network asks for more than the quote once the first signature is in
    s.rpc.st.enforceFee = 210_000;
    const w = fakeWallet();
    const sign = w.wallet.signAuthEntry;
    w.wallet.signAuthEntry = async (...a) => (w.signs() === 1 && !accept ? { signedAuthEntry: null, signerAddress: '', error: DECLINED } : sign(...a));
    const r = await land(s, w, 'rehearsal');
    assert.equal(r.asked.length, 1);
    if (accept) assert.deepEqual([r.ok, w.signs(), s.rpc.calls.send.length], [true, 2, 1]);
    else {
      assert.deepEqual([r.err.code, r.err.released, s.rpc.calls.send.length], ['WalletDeclined', 1, 0]);
      assert.match(refusalNote(r.err), /the signed entry released before went to the relayer/);
    }
  }
});

test('connectWallet: wrong network, declined access, an error of the wallet, no account, and what is missing, each by its own code', async () => {
  const code = async (change, expected) => {
    const w = fakeWallet(undefined, change);
    await assert.rejects(connectWallet(w.wallet), (e) => e instanceof WalletRefusal && e.code === expected, expected);
    assert.equal(w.signs(), 0);
    return w;
  };
  await code({ getNetworkDetails: async () => ({ ...TESTNET, networkPassphrase: Networks.PUBLIC }) }, 'WalletNetwork');
  await code({ requestAccess: async () => ({ address: '', error: DECLINED }) }, 'WalletDeclined');
  await code({ requestAccess: async () => ({ address: '', error: { code: -1, message: 'internal' } }) }, 'WalletError');
  await code({ getAddress: async () => ({ address: '' }) }, 'WalletError');
  await code({ getNetworkDetails: async () => ({ error: { code: -1, message: 'internal' } }) }, 'WalletError');
  await code({ isConnected: async () => ({ isConnected: false }) }, 'NoWallet');
  await code({ signAuthEntry: undefined }, 'WalletCapabilities');
  await code({ getNetworkDetails: undefined }, 'WalletCapabilities');
  for (const none of [undefined, null]) await assert.rejects(connectWallet(none), (e) => e.code === 'NoWallet');
  // SEP-43's own three methods and nothing else
  const w = fakeWallet();
  const { getAddress, signAuthEntry } = w.wallet;
  assert.equal(await connectWallet({ getAddress, signAuthEntry, getNetwork: async () => TESTNET }), w.kp.publicKey());
  assert.throws(() => walletSigner({ wallet: w.wallet, address: '' }), (e) => e.code === 'WalletError');
});

test('a wallet that never answers cannot hang the page, and its late answer is not used', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [name, ms, prompts] of [['isConnected', 10_000, 0], ['requestAccess', 120_000, 0], ['getNetworkDetails', 10_000, 1]]) {
    const w = fakeWallet(undefined, { [name]: () => new Promise(() => {}) });
    const result = connectWallet(w.wallet).then(() => null, (e) => e);
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(ms + 1);
    assert.equal((await result)?.code, 'WalletTimeout', name);
    assert.equal(w.calls.length, prompts);
  }
  const late = Promise.withResolvers();
  const w = fakeWallet(undefined, { signAuthEntry: () => late.promise });
  const result = walletSigner({ wallet: w.wallet, address: w.kp.publicKey() })({ toXdr: () => 'AAAA' }).then(() => null, (e) => e);
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(120_001);
  assert.equal((await result)?.code, 'WalletTimeout');
  late.resolve({ signedAuthEntry: Buffer.alloc(64).toString('base64') });
});

test('the pinned Varial build, served by the relayer, in a page without the extension: NoWallet', { timeout: 20_000 }, async () => {
  const entry = staticTable().get('/vendor/varial-sdk.min.js');
  assert.equal(entry.immutable, true);
  const page = { setTimeout, clearTimeout, console, Promise, TextEncoder, Uint8Array, location: { origin: 'http://relayer.test' }, addEventListener() {}, removeEventListener() {}, postMessage() {} };
  page.window = page;
  page.self = page;
  page.globalThis = page;
  vm.runInNewContext(readFileSync(entry.file, 'utf8'), page);
  for (const name of ['isConnected', 'requestAccess', 'getAddress', 'getNetwork', 'getNetworkDetails', 'signAuthEntry']) assert.equal(typeof page.freighterApi[name], 'function', name);
  await assert.rejects(connectWallet(page.freighterApi), (e) => e.code === 'NoWallet');
});
