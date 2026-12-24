// The README's snippet, run as written: the burn is decoded, Circle answers with its message, and the deposit lands on the
// simulated ledger of the relayer's tests. Nothing leaves this process.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { exercise } from '../../../examples/wallet-first-receipt/wallet-demo.mjs';
import { decodeBurn } from '../../../apps/relayer/test/fake-base.mjs';
import { BASE_SEPOLIA_USDC, TOKEN_MESSENGER_V2 } from '../src/burn.mjs';

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

test("the README's snippet runs from the burn to the deposit", async () => {
  const code = [...readFileSync(new URL('../README.md', import.meta.url), 'utf8').matchAll(/^```js\n([\s\S]*?)^```$/gm)][0][1];
  const { sim, input } = await exercise();
  try {
    const { forwarderHex } = input.pinned.instances.circle;
    const txHash = `0x${'5b'.repeat(32)}`;
    const said = { approved: null, burn: null, asked: [], receipt: null };
    const yours = {
      recipient: input.recipient,
      wallet: input.wallet,
      RELAYER_URL: 'https://relayer.example',
      approveUsdc: async (a) => { said.approved = a; },
      sendTransaction: async ({ to, data }) => {
        assert.ok(said.approved, 'approved before the burn');
        assert.equal(to, TOKEN_MESSENGER_V2);
        said.burn = decodeBurn(data);
        return txHash;
      },
      offersRoute: async (transfer) => transfer.arrival7 > 0n && transfer.recipient === input.recipient,
      showAndConfirm: async (receipt) => { said.receipt = receipt; return true; },
    };
    // the snippet uses the global fetch, as a wallet would
    globalThis.fetch = async (u, init) => {
      const url = String(u);
      if (url.startsWith('https://relayer.example/')) {
        return Response.json(JSON.parse(JSON.stringify(await input.api(url.slice('https://relayer.example'.length), init?.body && JSON.parse(init.body)), (_, v) => (typeof v === 'bigint' ? String(v) : v))));
      }
      if (url.startsWith('https://iris-api-sandbox.circle.com/')) {
        said.asked.push(url);
        return Response.json({ messages: [{ status: 'complete', message: `0x${input.messageHex}`, attestation: `0x${input.attestationHex}` }] });
      }
      return /soroban/.test(url) ? input.rpcFetch(u, init) : input.fetchImpl(u, init);
    };
    const imports = [...code.matchAll(/^import \{ ([^}]+) \} from '([^']+)';$/gm)];
    assert.equal(imports.length, 5);
    const scope = { ...yours };
    for (const [, names, from] of imports) {
      const module = await import(from);
      for (const name of names.split(', ')) scope[name] = module[name];
    }
    // the pinned contracts, with the simulated relayer's own accounts: what a site with its own relayer ships
    assert.equal(scope.PINNED.instances.circle.contract, input.pinned.instances.circle.contract);
    scope.PINNED = input.pinned;
    const AsyncFunction = (async () => {}).constructor;
    const run = new AsyncFunction(...Object.keys(scope), `${code.replace(/^import .*$/gm, '')}\nreturn { route, landed };`);
    const { route, landed } = await run(...Object.values(scope));

    assert.equal(route.route, 'review');
    assert.match(landed.hash, /^[0-9a-f]{64}$/);
    assert.equal(sim.rpc.calls.send.length, 1);
    assert.deepEqual(said.approved, { token: BASE_SEPOLIA_USDC, spender: TOKEN_MESSENGER_V2, amount6: 25_000_000n });
    assert.deepEqual([said.burn.recipient, said.burn.amount6, said.burn.mintRecipient, said.burn.destinationCaller], [input.recipient, 25_000_000n, forwarderHex, forwarderHex]);
    assert.deepEqual(said.asked, [`https://iris-api-sandbox.circle.com/v2/messages/6?transactionHash=${txHash}`]);
    // the parts add up to what is signed, and what is left is what the README calls "USDC you keep"
    const r = said.receipt;
    assert.equal(r.fee7, r.margin7 + r.networkFee7 + r.advanceValue7);
    assert.equal(r.net7, r.arrival7 - r.fee7);
  } finally {
    globalThis.fetch = realFetch;
    sim.clock.stop();
  }
});
