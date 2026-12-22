// An isolated local comparison. No public RPC, user key files or web wallet.
// Start with node.sh, which creates and removes its own networkless container.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import {
  Address,
  Asset,
  Contract,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { hex, buildMessage } from '../../packages/sdk/src/message.mjs';
import {
  prepareLanding,
  checkSignedEntries,
  signRecipientEntries,
  enforceLanding,
  assembleLanding,
} from '../../packages/sdk/src/land.mjs';
import { decimal7, receiptAmount } from '../../packages/sdk/src/receipt.mjs';
import { referenceQuote, verifyComparison } from './check.mjs';

const [directory, cid, target] = process.argv.slice(2);
assert.match(cid, /^[0-9a-f]{64}$/);
assert(!existsSync(target));
const root = resolve(directory);
assert.equal(root, resolve(fileURLToPath(new URL('../../', import.meta.url))));
const binaries = new Map();
for (const name of ['gangway', 'mock_forwarder']) {
  const compiled = readFileSync(resolve(root, 'target/wasm32v1-none/release/' + name + '.wasm'));
  const digest = createHash('sha256').update(compiled).digest('hex');
  assert.equal(digest, readFileSync(resolve(root, 'wasm/' + name + '.wasm.sha256'), 'utf8').slice(0, 64));
  binaries.set(name, { bytes: compiled, expected: digest });
}
const networkPassphrase = 'Standalone Network ; February 2017';
assert.equal(networkPassphrase, Networks.STANDALONE);
const docker = (args, input) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 9_000_000,
    timeout: 55000,
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
const image = 'stellar/quickstart@sha256:f71acf58972277966ca954ae24c8cec4c028b1dd7e0ee2d588d50e099e6ae14c';
const [node] = JSON.parse(docker(['inspect', cid]));
assert.equal(node.Id, cid);
assert.equal(node.Config.Image, image);
assert.equal(node.HostConfig.NetworkMode, 'none');
assert(!node.HostConfig.Privileged);
assert.equal(Object.keys(node.NetworkSettings.Ports ?? {}).length, 0);
assert.equal(node.Mounts.filter((x) => x.Type === 'bind').length, 0);
assert(node.Config.Cmd.includes('--local'));
const curl = (path, request) => {
  assert(/^\/(rpc|ledgers\/[0-9]+|accounts\/G[A-Z2-7]{55}|friendbot\?addr=G[A-Z2-7]{55})?$/.test(path));
  const body = request ? ['-H', 'Content-Type: application/json', '--data-binary', '@-'] : [];
  const raw = docker(
    [
      'exec',
      '-i',
      cid,
      'curl',
      '-q',
      '--noproxy',
      '*',
      '-sS',
      '--max-time',
      '45',
      ...body,
      'http://127.0.0.1:8000' + path,
    ],
    request ? JSON.stringify(request) : undefined,
  );
  if (!raw.startsWith('{')) throw Error('Local Core response is not JSON');
  return JSON.parse(raw);
};
const server = new rpc.Server('http://127.0.0.1:1', { allowHttp: true });
let verified = false;
const allowed = [
  'getHealth',
  'getNetwork',
  'getVersionInfo',
  'getLatestLedger',
  'getLedgerEntries',
  'simulateTransaction',
  'sendTransaction',
  'getTransaction',
];
const seenRaw = new Map();
// Never contact the host network. The SDK's transport forwards only through docker exec.
server.httpClient = {
  post: async (_url, body) => {
    assert(allowed.includes(body.method));
    if (body.method === 'sendTransaction') assert(verified);
    const data = curl('/rpc', body);
    if (body.method === 'getTransaction' && data.result?.status !== 'NOT_FOUND')
      seenRaw.set(body.params.hash, data.result);
    return { data };
  },
};
const sync = async (fn, attempts = 80) => {
  let error;
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await fn();
      if (r) return r;
    } catch (e) {
      error = e;
    }
    await pause(600);
  }
  throw error ?? Error('Timed out on the isolated local network');
};
const network = await sync(async () => {
  const r = await server.getNetwork();
  if (r.passphrase !== networkPassphrase || r.protocolVersion !== 30) return;
  const h = curl('/');
  if (
    h.network_passphrase === networkPassphrase &&
    h.current_protocol_version === 30 &&
    +h.history_latest_ledger >= 20
  )
    return {
      rpc: r,
      horizon: h.horizon_version,
      core: h.core_version,
      ledger: h.history_latest_ledger,
      standalone: true,
      networkMode: 'none',
      exposedPorts: 0,
      image,
      imageId: node.Image,
    };
}, 155);
verified = true;
const observedLedger = curl('/ledgers/' + network.ledger);
assert.equal(observedLedger.base_reserve_in_stroops, 5000000);
network.baseReserveStroops = observedLedger.base_reserve_in_stroops;
network.closedAt = observedLedger.closed_at;
console.log('Standalone protocol', network.rpc.protocolVersion, 'ledger', network.ledger);
const sha = (v) => createHash('sha256').update(v).digest('hex');
const ephemeral = () => Keypair.random();
const issuer = ephemeral(),
  wallet = ephemeral(),
  deployer = ephemeral();
const address = (x) => x.publicKey();
const book = {
  schema: 'grubstake/comparison-local-v1',
  start: new Date().toISOString(),
  network,
  setup: [],
  flows: [],
  issuer: address(issuer),
  wallet: address(wallet),
  deployer: address(deployer),
  asset: 'TESTUSD',
  amount7: '147000000',
  advance7: '16000000',
  unit: '10^-7 per Stellar amount',
  limitations:
    'Local Core. MockForwarder, synthetic token and messages. No public settlement or market outcomes.',
};
const token = new Asset(book.asset, book.issuer);
const usdc = token.contractId(networkPassphrase),
  xlm = Asset.native().contractId(networkPassphrase);
for (const key of [deployer, issuer, wallet]) {
  const result = curl('/friendbot?addr=' + address(key));
  if (!result.successful && !result.hash && !result.id)
    console.log('Local faucet response', Object.keys(result));
  await sync(() => server.getAccount(address(key)), 30);
}
const source = (key) => server.getAccount(address(key));
const build = async (key, ops) => {
  const builder = new TransactionBuilder(await source(key), {
    fee: '100',
    networkPassphrase,
  });
  for (const op of ops) builder.addOperation(op);
  return builder.setTimeout(150).build();
};
const onLedger = async (kind, tx, keys, log, expected = 'SUCCESS') => {
  tx.sign(...keys);
  const hash = hex(tx.hash());
  const sent = await server.sendTransaction(tx);
  if (sent.status !== 'PENDING')
    throw Error(kind + ' rejected by local Core: ' + sent.status + ' ' + sent.errorResult?.result?.type);
  assert.equal(hash, sent.hash);
  const receipt = await sync(async () => {
    const r = await server.getTransaction(hash);
    if (r.status !== 'NOT_FOUND') return r;
  }, 36);
  const raw = seenRaw.get(hash);
  assert.equal(raw.envelopeXdr, tx.toXdr());
  const charged = receipt.resultXdr.feeCharged.toString();
  console.log(kind, receipt.status, 'ledger', receipt.ledger, 'fee', charged);
  if (receipt.status !== expected) {
    const head = raw.diagnosticEventsXdr ?? [];
    console.error(
      'Unexpected',
      receipt.resultXdr.result.type,
      head
        .slice(-4)
        .map((x) => JSON.stringify(xdr.DiagnosticEvent.fromXdr(x, 'base64').toJSON()).slice(0, 420)),
    );
  }
  assert.equal(receipt.status, expected);
  log.push({ kind, hash, charged, raw });
  return receipt;
};
const classic = async (kind, payer, ops, cosign, log) =>
  onLedger(kind, await build(payer, ops), [payer, ...cosign], log);
const invoke = async (kind, op, key = deployer) => {
  const tx = await server.prepareTransaction(await build(key, [op]));
  const result = await onLedger(kind, tx, [key], book.setup);
  return result.returnValue;
};
const sc = (id) => new Address(id).toScVal();
const sac = async (asset) => {
  const res = await invoke('Wrap ' + asset.code, Operation.createStellarAssetContract({ asset }));
  assert.equal(scValToNative(res), asset.contractId(networkPassphrase));
};
await sac(Asset.native());
await sac(token);
const wasm = async (name, ids) => {
  const { bytes, expected } = binaries.get(name);
  const hash = await invoke('Upload ' + name, Operation.uploadContractWasm({ wasm: bytes }));
  assert.equal(hex(scValToNative(hash)), expected);
  const key = await invoke(
    'Install ' + name,
    Operation.createCustomContract({
      address: new Address(book.deployer),
      wasmHash: scValToNative(hash),
      salt: randomBytes(32),
      constructorArgs: ids.map(sc),
    }),
  );
  return { hash: expected, contract: scValToNative(key) };
};
book.mock = await wasm('mock_forwarder', [usdc]);
book.gangway = await wasm('gangway', [xlm, usdc, book.mock.contract]);
const assetContract = new Contract(usdc);
const forwarder = new Contract(book.mock.contract);
await invoke(
  'Test issuer appoints MockForwarder',
  assetContract.call('set_admin', sc(book.mock.contract)),
  issuer,
);
await classic('Wallet opens TESTUSD line', wallet, [Operation.changeTrust({ asset: token })], [], book.setup);

const frame = async (g, step, log) => {
  const keySet = (owner) => {
    const accountId = Keypair.fromPublicKey(owner).xdrAccountId();
    return [
      xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })),
      xdr.LedgerKey.trustline(
        new xdr.LedgerKeyTrustLine({
          accountId,
          asset: token.toTrustLineXdrObject(),
        }),
      ),
    ];
  };
  const keys = [...keySet(g), ...keySet(book.wallet)].map((key) => key.toXdr('base64'));
  const data = curl('/rpc', {
    jsonrpc: '2.0',
    id: 1,
    method: 'getLedgerEntries',
    params: { keys },
  }).result;
  const snap = await sync(() => {
    const h = curl('/');
    if (+h.history_latest_ledger < data.latestLedger) return;
    return [g, book.wallet].map((who, i) => {
      const r = curl('/accounts/' + who);
      const find = (n) => data.entries.find((v) => v.key === keys[2 * i + n]);
      if (r.status === 404) {
        assert(!find(0) && !find(1));
        return null;
      }
      assert.equal(who, r.account_id);
      const l = r.balances.find((b) => b.asset_code === book.asset && b.asset_issuer === book.issuer);
      assert.equal(!!l, !!find(1));
      const native = r.balances.find((b) => b.asset_type === 'native');
      return {
        account: who,
        native: native.balance,
        balance: l?.balance ?? null,
        limit: l?.limit ?? null,
        authorized: l?.is_authorized ?? null,
        numSponsoring: r.num_sponsoring,
        numSponsored: r.num_sponsored,
        sponsor: r.sponsor ?? null,
        lineSponsor: l?.sponsor ?? null,
        entries: r.subentry_count,
      };
    });
  });
  const [user, merchant] = snap;
  const f = { step, data, user, wallet: merchant };
  log.push(f);
  return f;
};
assert(!referenceQuote().ok && referenceQuote(0n).ok);
const fixed = referenceQuote(0n).fee7;
assert.equal(fixed, 2300192n);
book.reprice = {
  model: 'Reference snapshot, independent of the local network fee',
  xlmUsd: '0.1111375',
  networkStroops: '197879',
  maxPercent: '2',
  min: '14.40',
  current: 'stop',
  fixed7: String(fixed),
};
const forward = (message, proof) =>
  forwarder.call('mint_and_forward', xdr.ScVal.scvBytes(message), xdr.ScVal.scvBytes(proof));
async function trial(mode, fault) {
  const recipient = ephemeral(),
    g = address(recipient);
  const nonce = hex(randomBytes(32));
  const msg = Buffer.from(buildMessage({ nonce, recipient: g, amount6: 14700000n }));
  const proof = Buffer.from(sha(msg), 'hex');
  const negative = Buffer.alloc(32);
  assert.notDeepEqual(proof, negative);
  const charge = mode === 'fixed' ? fixed : 0n;
  const sponsored = mode === 'defer';
  const txs = [],
    states = [];
  const row = {
    mode,
    fault,
    recipient: g,
    nonce,
    expectedFee7: String(charge),
    txs,
    states,
  };
  book.flows.push(row);
  console.log('Run', mode, fault ? 'fault and recovery' : 'successful delivery');
  const before = await frame(g, 'before', states);
  assert.equal(before.user, null);
  const attempt = async (bad, tx) => {
    const kind = bad ? 'Rejected' : fault ? 'Retried' : 'Delivered';
    const receipt = await onLedger(kind, tx, [wallet], txs, bad ? 'FAILED' : 'SUCCESS');
    const after = await frame(g, kind, states);
    assert(after.data.latestLedger >= receipt.ledger);
    if (!bad) {
      assert.equal(after.user.balance, decimal7(147000000n - charge));
      assert.equal(after.user.native, sponsored ? '0.0000000' : '1.6000000');
      assert.equal(receiptAmount(after.wallet.balance) - receiptAmount(before.wallet.balance), charge);
    } else {
      assert.equal(after.wallet.balance, before.wallet.balance);
      if (sponsored) assert.deepEqual(after.user, states[1].user);
      else assert.equal(after.user, null);
    }
  };
  if (sponsored) {
    await classic(
      'Deferred setup',
      wallet,
      [
        Operation.beginSponsoringFutureReserves({ sponsoredId: g }),
        Operation.createAccount({ destination: g, startingBalance: '0' }),
        Operation.changeTrust({ source: g, asset: token }),
        Operation.endSponsoringFutureReserves({ source: g }),
      ],
      [recipient],
      txs,
    );
    const setup = await frame(g, 'enrolled', states);
    assert.equal(setup.user.balance, '0.0000000');
    assert.equal(setup.user.sponsor, book.wallet);
    assert.equal(setup.user.lineSponsor, book.wallet);
    assert.equal(setup.user.numSponsored, 3);
    assert.equal(setup.wallet.numSponsoring - before.wallet.numSponsoring, 3);
    for (const bad of fault ? [true, false] : [false]) {
      const tx = await build(wallet, [forward(msg, proof)]);
      const sim = await server.simulateTransaction(tx);
      assert(rpc.Api.isSimulationSuccess(sim));
      const send = bad ? await build(wallet, [forward(msg, negative)]) : tx;
      await attempt(bad, rpc.assembleTransaction(send, sim).build());
    }
  } else {
    const pre = await prepareLanding({
      server,
      networkPassphrase,
      contractId: book.gangway.contract,
      relayer: book.wallet,
      messageHex: hex(msg),
      attestationHex: hex(proof),
      fee: charge,
      xlm: 16000000n,
      usdc,
      networkFeeFloorStroops: 197879n,
      validForLedgers: 200,
    });
    const signedEntries = await signRecipientEntries(
      pre.entries,
      recipient,
      pre.validUntilLedger,
      networkPassphrase,
      pre.expect,
    );
    const { signed, expirations } = checkSignedEntries(pre.session, {
      signedEntries,
      verifySignature: true,
    });
    row.expires = pre.validUntilLedger;
    for (const bad of fault ? [true, false] : [false]) {
      const sequence = (await source(wallet)).sequenceNumber();
      const checked = await enforceLanding({
        server,
        session: pre.session,
        signed,
        expirations,
        sequence,
      });
      // Negative control on a disposable private ledger only. The normal SDK would stop
      // at failed simulation. Exercise a contract failure after fees become chargeable.
      const session = bad ? { ...pre.session, attestationHex: hex(negative) } : pre.session;
      // The wallet is the source of the transaction and authorizes the entire call.
      // Have this disposable payer explicitly endorse the negative fixture. The
      // recipient still authorizes the original four settlement terms and token calls.
      const localAuth = bad
        ? signed.map((x) => {
            if (x.credentials.type !== 'sorobanCredentialsSourceAccount') return x;
            const payer = xdr.SorobanAuthorizationEntry.fromXdr(x.toXdr());
            const args = payer.rootInvocation.function.contractFn.args;
            assert.equal(args.length, 6);
            assert.equal(hex(scValToNative(args[5])), hex(proof));
            args[5] = xdr.ScVal.scvBytes(negative);
            return payer;
          })
        : signed;
      await attempt(
        bad,
        assembleLanding({
          session,
          signed: localAuth,
          sim: checked.sim,
          sequence,
        }),
      );
    }
  }
  const prev = states.at(-1);
  const spent = receiptAmount(before.wallet.native) - receiptAmount(prev.wallet.native);
  const paid = txs.reduce((s, x) => s + BigInt(x.charged), 0n);
  assert.equal(spent, paid + (sponsored ? 0n : 16000000n));
  const replay = await server.simulateTransaction(await build(wallet, [forward(msg, proof)]));
  assert(
    rpc.Api.isSimulationError(replay) && replay.error.includes('9002'),
    String(replay.error).slice(0, 190),
  );
  row.duplicateSimulation = replay.error.split('\n')[0];
  assert.deepEqual((await frame(g, 'duplicate stopped in simulation', states)).user, prev.user);
}
// Pay any first-call TTL extension before comparing recurring transaction costs.
await trial('grant', false);
book.warmup = book.flows.pop();
for (const fault of [false, true]) for (const mode of ['defer', 'grant', 'fixed']) await trial(mode, fault);
book.end = new Date().toISOString();
verifyComparison(
  book,
  readFileSync(resolve(root, 'wasm/gangway.wasm')),
  readFileSync(resolve(root, 'wasm/mock_forwarder.wasm.sha256'), 'utf8').slice(0, 64),
);
const text = JSON.stringify(book, null, 2) + '\n';
assert(!/\bS[A-Z2-7]{55}\b/.test(text));
writeFileSync(target, text, { flag: 'wx' });
console.log(
  'PASS',
  book.flows.length,
  'local flows',
  book.flows.reduce((n, r) => n + r.txs.length, 0),
  'comparison transactions',
);
