// scripts/sign-first-run.mjs against a made-up network (made-up-network.mjs): made-up keys, accounts, attesters and burns.
// The tests about burning run the real scripts/burn.sh, with a stand-in for Foundry's cast. No network, no real key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StrKey } from '@stellar/stellar-sdk';
import { PINNED } from '../../apps/web/deployment.mjs';
import { signFirstWasmSha256 } from '../probe/receipt-proof.mjs';
import { PLAN, makeRun } from '../sign-first-run.mjs';
import { verdict } from '../verdict.mjs';
import { MADE_UP_BURNER, MADE_UP_CONTRACT, madeUpNetwork } from './made-up-network.mjs';

const BURN_SH = fileURLToPath(new URL('../burn.sh', import.meta.url));
const UNPINNED = { ...PINNED, signFirst: null };
const MADE_UP_PIN = { ...PINNED, signFirst: { circle: MADE_UP_CONTRACT, rehearsal: null } };

/** A run in a scratch folder. `again()` is a new process as far as the script can tell: nothing is kept but the files. */
function setUp(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sign-first-run-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const net = madeUpNetwork(join(root, 'net'), { wasmSha256: signFirstWasmSha256 });
  const dir = join(root, 'run');
  const docs = join(root, 'docs');
  const said = [];
  const again = (more = {}) => makeRun({ ...net.options, dir, docs, pinned: MADE_UP_PIN, log: (m) => said.push(m), ...options, ...more });
  const upTo = async (last) => {
    for (const s of PLAN.slice(0, PLAN.indexOf(last) + 1)) await again().step(s);
  };
  const rd = (f) => JSON.parse(readFileSync(join(dir, f), 'utf8'));
  return { root, net, dir, docs, said, again, upTo, rd };
}
/** What must have happened by the end of a run, however often it was interrupted: seven transactions and three burns, once each. */
function onceEach(net, docs) {
  assert.equal(net.st.applied.length, 7);
  assert.equal(new Set(net.st.sent).size, 7);
  assert.equal(net.castLog().filter((l) => l.startsWith('signed')).length, 3);
  assert.ok(existsSync(join(docs, 'SHA256SUMS')));
}
const count = (list) => list.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map());

test('the whole run: seven transactions and three burns, each once, and no secret outside its own file', async (t) => {
  const { net, dir, docs, said, upTo, rd, again } = setUp(t, { burnScript: BURN_SH });
  await upTo('archive');
  assert.deepEqual(again().todo(), []);
  assert.equal(net.st.applied.length, 7);
  assert.equal(new Set(net.st.sent).size, 7);
  assert.deepEqual([...count(net.castLog().map((l) => l.split(' ')[0]))], [['signed', 3], ['published', 3]]);
  assert.deepEqual(['dust', 'other', 'used'].map((s) => [rd(`${s}.json`).status, rd(`${s}.json`).asIntended]), Array(3).fill(['FAILED', true]));
  assert.deepEqual(['commit', 'ok', 'direct'].map((s) => rd(`${s}.json`).status), Array(3).fill('SUCCESS'));
  const evidence = JSON.parse(readFileSync(join(docs, 'evidence.json'), 'utf8'));
  assert.deepEqual(evidence.other_attempts, []);
  assert.equal(new Set([evidence.recipient, evidence.relayer, evidence.other_relayer, evidence.last_sender]).size, 4);

  // the three senders' keys are in files of their own, and nothing else holds a key: not the recipient's, not the burner's
  const secrets = readdirSync(dir).filter((f) => f.endsWith('.secret'));
  assert.deepEqual(secrets.sort(), ['passer-by.secret', 'relayer-a.secret', 'relayer-b.secret']);
  for (const f of secrets) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600);
  const texts = [said.join('\n'), ...[dir, docs].flatMap((d) => readdirSync(d).filter((f) => !f.endsWith('.secret') && statSync(join(d, f)).isFile()).map((f) => readFileSync(join(d, f), 'utf8')))];
  for (const text of texts) {
    assert.ok(!text.toLowerCase().includes(MADE_UP_BURNER));
    for (const [word] of text.matchAll(/\bS[A-Z2-7]{55}\b/g)) assert.ok(!StrKey.isValidEd25519SecretSeed(word));
  }

  // every step again: nothing is asked, signed or sent
  const { simulated } = net.st;
  for (const s of PLAN) await again().step(s);
  assert.deepEqual([net.st.sent.length, net.castLog().length, net.st.simulated], [7, 6, simulated]);
});

test('no step runs before the ones it needs, and no burn before the commitment has run out of time', async (t) => {
  const { net, again, upTo, rd } = setUp(t);
  await assert.rejects(again().step('sign'), /sign comes after accounts/);
  await upTo('sign');
  await assert.rejects(again().step('burn-dust'), /burn-dust comes after commit/);
  assert.deepEqual(net.castLog(), []);
  await again().step('commit');
  await again().step('burn-dust');
  // by the network's clock, whatever this machine's says
  assert.ok(Number((await net.options.server.getTransaction(rd('commit.json').hash)).latestLedgerCloseTime) * 1000 > Date.parse(rd('commit.json').could_be_applied_until));
  await assert.rejects(again().step('ok'), /ok comes after dust/);
});

test('an answer that got lost, and a process that ended before it wrote the result down: the same transaction, applied once', async (t) => {
  const { net, dir, again, upTo } = setUp(t);
  await upTo('sign');
  for (const s of ['commit', 'burn-dust', 'dust', 'burn-first', 'other', 'ok', 'burn-second', 'used', 'direct']) {
    const before = net.st.applied.length;
    net.st.loseSends = 1;
    await again().step(s);
    if (s.startsWith('burn')) continue;
    assert.equal(net.st.applied.length, before + 1);
    // as if the process had been stopped between the ledger's verdict and its own record
    rmSync(join(dir, `${s}.json`));
    renameSync(join(dir, `${s}.sent.json`), join(dir, `${s}.pending.json`));
    await again().step(s);
    assert.equal(net.st.applied.length, before + 1, s);
  }
  await again().step('archive');
});

for (const when of ['before', 'after']) {
  test(`stopped right ${when} every file it writes, moves or removes, once each: the run comes to the same end`, async (t) => {
    const { net, dir, docs, again } = setUp(t);
    const real = Object.fromEntries(['writeFileSync', 'renameSync', 'linkSync', 'rmSync'].map((f) => [f, fs[f]]));
    const stopped = new Set();
    let on = false;
    for (const [f, does] of Object.entries(real)) {
      fs[f] = (...args) => {
        const what = `${f} ${args[f === 'renameSync' || f === 'linkSync' ? 1 : 0]}`;
        const stop = on && what.includes(dir) && !stopped.has(what);
        if (stop) stopped.add(what);
        if (stop && when === 'before') throw new Error('stopped here');
        const out = does(...args);
        if (stop) throw new Error('stopped here');
        return out;
      };
    }
    syncBuiltinESMExports();
    t.after(() => {
      Object.assign(fs, real);
      syncBuiltinESMExports();
    });
    for (let left = true; left; ) {
      try {
        on = true;
        const run = again();
        for (const s of run.todo()) await run.step(s);
        left = false;
      } catch (e) {
        if (!/stopped here/.test(e.message)) throw e;
        on = false;
        // this process lives on; the one it stands for does not
        if (existsSync(join(dir, 'lock'))) writeFileSync(join(dir, 'lock'), '999999999');
      }
    }
    assert.ok(stopped.size > 100, String(stopped.size));
    onceEach(net, docs);
    assert.deepEqual(readdirSync(dir).filter((f) => /lock|\.part$|pending/.test(f)), []);
  });
}

test('a line that drops half of all calls, before or after they arrive: the same command again and again gets there', async (t) => {
  const { net, docs, again } = setUp(t);
  let seed = 1;
  const roll = () => { seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31; return seed / 2 ** 31; };
  const lost = () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }); };
  const shaky = (f) => async (...args) => {
    const drop = roll() < 0.5;
    const arrives = roll() < 0.5;
    if (drop && !arrives) lost();
    const out = await f(...args);
    return drop ? lost() : out;
  };
  const options = { server: Object.fromEntries(Object.entries(net.options.server).map(([k, f]) => [k, shaky(f)])), fetchImpl: shaky(net.options.fetchImpl) };
  for (let i = 0; ; i++) {
    const run = again(options);
    if (!run.todo().length) break;
    assert.ok(i < 40);
    try {
      for (const s of run.todo()) await run.step(s);
    } catch (e) {
      assert.match(`${e.message} ${e.cause?.message}`, /fetch failed|ECONNRESET|could be read/);
    }
  }
  onceEach(net, docs);
});

test('a transaction the network never took is built again only when its time has passed', async (t) => {
  const { net, dir, said, again, upTo, rd } = setUp(t);
  await upTo('accounts');
  await again().step('sign');
  net.st.swallow = 1000;
  await assert.rejects(again().step('commit'), /three transactions in a row ran out of time.*clock/);
  assert.equal(new Set(net.st.sent).size, 1 + 3);
  assert.equal(readdirSync(dir).filter((f) => f.startsWith('commit.never-applied-')).length, 3);
  net.st.swallow = 0;
  await again().step('commit');
  assert.equal(rd('commit.json').status, 'SUCCESS');
  assert.equal(net.st.applied.length, 2);
  assert.ok(said.some((m) => /was never applied and no longer can be/.test(m)));
});

test('the machine goes down right after a burn: the next process goes on with the same burn', async (t) => {
  const { net, again, upTo, rd } = setUp(t, { burnScript: BURN_SH });
  await upTo('commit');
  net.options.env.MADE_UP_CRASH = '1';
  await assert.rejects(again().step('burn-dust'));
  await again().step('burn-dust');
  const log = net.castLog().map((l) => l.split(' '));
  assert.equal(log.filter(([what]) => what === 'signed').length, 1);
  assert.deepEqual([...new Set(log.map(([, hash]) => hash))], [rd('burn-dust.json').txHash]);
});

test('the lock names scripts/burn.sh while it runs, so that no second one starts beside it should this process be killed', async (t) => {
  const { root, net, dir, again, upTo } = setUp(t);
  await upTo('commit');
  const burnScript = join(root, 'burn-and-look');
  writeFileSync(burnScript, `sleep 0.3\necho $$ > '${root}/shell'\ncp '${dir}/lock' '${root}/seen'\nexec '${net.options.burnScript}'\n`);
  await again({ burnScript }).step('burn-dust');
  const [mine, shell, ...more] = readFileSync(join(root, 'seen'), 'utf8').split(' ').map(Number);
  assert.deepEqual([mine, shell, more], [process.pid, Number(readFileSync(join(root, 'shell'), 'utf8')), []]);
  assert.ok(!existsSync(join(dir, 'lock')));
  // the first is gone, the second is still at it
  writeFileSync(join(dir, 'lock'), `999999999 ${process.ppid}`);
  await assert.rejects(again().step('dust'), new RegExp(`process ${process.ppid} is working on this run`));
});

test('nothing is burned when the rest could not be done or archived any more', async (t) => {
  const { net, dir, docs, again, upTo, rd } = setUp(t);
  await upTo('commit');
  const refused = async (why, options) => {
    await assert.rejects(again(options).step('burn-dust'), (e) => why.test(e.message) && /nothing was burned$/.test(e.message));
    assert.ok(!existsSync(join(dir, 'dust.burn.raw')));
  };
  net.st.forget.add(rd('commit.json').hash);
  await refused(/record of an earlier transaction could not be archived/, { server: { ...net.options.server, getTransaction: async () => ({ latestLedgerCloseTime: '9999999999' }) } });
  net.st.forget.clear();
  net.st.wei = 0n;
  await refused(/has no ETH on Base Sepolia/);
  net.st.wei = 1n;
  await refused(/needs Foundry's cast/, { env: { ...net.options.env, PATH: '/bin' } });
  // six days and a bit later the signature still counts, but not for long enough
  net.later(6.2 * 86_400_000);
  await refused(/good for only \d+ more ledgers/);
  assert.deepEqual(net.castLog(), []);
  assert.ok(!existsSync(docs));
});

test('the record of every transaction is kept before the next burn, so the end may come after the RPC has dropped the first', async (t) => {
  const { net, docs, again, upTo, rd } = setUp(t);
  await upTo('ok');
  await again().step('burn-second');
  for (const s of ['commit', 'dust', 'other', 'ok']) net.st.forget.add(rd(`${s}.json`).hash);
  await upTo('archive');
  onceEach(net, docs);
});

test("an answer of Circle's about another transfer than the burn is not taken for it", async (t) => {
  const { net, dir, again, upTo } = setUp(t);
  await upTo('commit');
  const other = async (url, init) => {
    const r = await net.options.fetchImpl(url, init);
    if (!String(url).includes('transactionHash')) return r;
    const { messages: [m] } = await r.json();
    return new Response(JSON.stringify({ messages: [{ ...m, message: `${m.message.slice(0, 2 + 2 * 216 + 60)}ffff${m.message.slice(2 + 2 * 216 + 64)}` }] }));
  };
  await assert.rejects(again({ fetchImpl: other }).step('burn-dust'), /about another transfer than this burn/);
  assert.ok(!existsSync(join(dir, 'burn-dust.json')));
  await again().step('burn-dust');
  assert.equal(net.castLog().filter((l) => l.startsWith('signed')).length, 1);
});

test('a refusal is not sent when the simulation gives another reason than the one it is to show', async (t) => {
  const { net, again, upTo, rd, dir } = setUp(t);
  net.st.badWord = 1;
  await upTo('burn-dust');
  const { applied: { length } } = net.st;
  await assert.rejects(again().step('dust'), /for another reason than intended \(HostError: Error\(Contract, #6002\)\), so it is not sent/);
  assert.equal(net.st.applied.length, length);
  assert.ok(!existsSync(join(dir, 'dust.pending.json')));
  assert.equal(rd('burn-dust.json').txHash, net.castLog()[0].split(' ')[1]);
});

test('a Fast fee that could bring the deposit below the signed minimum: nothing is burned', async (t) => {
  const { net, dir, again, upTo } = setUp(t, { burnScript: BURN_SH });
  await upTo('commit');
  net.fastFee(8.5);
  await assert.rejects(again().step('burn-dust'));
  assert.ok(!existsSync(join(dir, 'dust.burn.raw')));
  assert.deepEqual(net.castLog(), []);
  net.fastFee(8);
  await again().step('burn-dust');
});

test('without enough test USDC for the whole run nothing is burned', async (t) => {
  const { net, again, upTo } = setUp(t);
  await upTo('commit');
  net.st.usdc6 = 2_009_999n;
  await assert.rejects(again().step('burn-dust'), /has 2\.009999 test USDC .* still burns 2\.01: nothing was burned/);
  assert.deepEqual(net.castLog(), []);
  net.st.usdc6 = 2_010_000n;
  await again().step('burn-dust');
});

test('a refusal for another reason does not count: it is kept, said, and the step runs again', async (t) => {
  const { net, docs, again, upTo } = setUp(t);
  await upTo('burn-dust');
  net.st.oddFailures = 1;
  await assert.rejects(again().step('dust'), /was not refused as intended \(resource_limit_exceeded/);
  await upTo('archive');
  const { other_attempts, steps } = JSON.parse(readFileSync(join(docs, 'evidence.json'), 'utf8'));
  assert.equal(other_attempts.length, 1);
  assert.match(other_attempts[0].why, /another reason/);
  assert.notEqual(other_attempts[0].hash, steps.dust.hash);
});

test('a delivery that failed on the ledger does not block the run: another one is sent, and the failed one is said', async (t) => {
  const { net, docs, again, upTo } = setUp(t);
  await upTo('other');
  for (const s of ['ok', 'direct']) {
    if (s === 'direct') for (const x of ['burn-second', 'used']) await again().step(x);
    net.st.oddFailures = 1;
    await assert.rejects(again().step(s), new RegExp(`${s}: .* failed on the ledger .*can be run again`));
    await again().step(s);
  }
  await again().step('archive');
  const { other_attempts, steps } = JSON.parse(readFileSync(join(docs, 'evidence.json'), 'utf8'));
  assert.deepEqual(other_attempts.map((x) => [x.status, x.why]), Array(2).fill(['FAILED', 'meant to go through, and repeated']));
  assert.equal(steps.ok.status, 'SUCCESS');
  assert.match(readFileSync(join(docs, 'README.md'), 'utf8'), /also put 2 more on the ledger that had to be repeated/);
});

test("Circle's word for a Fast Transfer runs out after a day: it is asked for again, and the refusal sent with the old one is repeated", async (t) => {
  const { net, docs, again, upTo } = setUp(t);
  await upTo('other');
  net.later(25 * 3_600_000);
  await assert.rejects(again().step('ok'), /has a new attestation, so 'other' has to be sent again/);
  assert.equal(net.st.reattested.length, 1);
  assert.deepEqual(again().todo()[0], 'other');
  await upTo('archive');
  const { other_attempts } = JSON.parse(readFileSync(join(docs, 'evidence.json'), 'utf8'));
  assert.equal(other_attempts.length, 1);
  assert.match(other_attempts[0].why, /attested the deposit anew/);
  assert.equal(net.castLog().filter((l) => l.startsWith('signed')).length, 3);
});

test('a new attestation may have no last ledger, and the answer to the request for it may get lost', async (t) => {
  const { net, docs, again, upTo } = setUp(t);
  await upTo('other');
  net.later(25 * 3_600_000);
  Object.assign(net.st, { finalWord: true, loseReattests: 1 });
  await assert.rejects(again().step('ok'), /has a new attestation, so 'other' has to be sent again/);
  assert.equal(net.st.reattested.length, 1);
  await upTo('archive');
  const { burns, steps } = JSON.parse(readFileSync(join(docs, 'evidence.json'), 'utf8'));
  assert.deepEqual(['dust', 'first', 'second'].map((d) => [burns[d].finality_asked_for, burns[d].finality_attested_at]), [[1000, 1000], [1000, 2000], [1000, 1000]]);
  // the run went over two days, and its page says which
  const page = readFileSync(join(docs, 'README.md'), 'utf8');
  const shown = [...page.matchAll(/^\| (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) \|/gm)].map(([, x]) => x);
  assert.equal(shown.length, 9);
  assert.deepEqual(shown, [...shown].sort());
  assert.equal(new Set(shown.map((x) => x.slice(0, 10))).size, 2);
  assert.ok(shown.includes(steps.ok.at.slice(0, 19).replace('T', ' ')));
});

test('the contract: from the pinned deployment, or named while none is pinned, and never another than the pinned one', async (t) => {
  const { again, rd } = setUp(t);
  assert.throws(() => again({ pinned: UNPINNED }), /names no sign-first contract yet: pass --contract/);
  assert.throws(() => again({ contract: PINNED.instances.circle.contract }), /not the pinned one/);
  again({ pinned: UNPINNED, contract: MADE_UP_CONTRACT });
  assert.equal(rd('run.json').contract, MADE_UP_CONTRACT);
  // later calls need not name it, and cannot change what the run is about; nor can a pin that names another
  again({ pinned: UNPINNED });
  assert.throws(() => again({ contract: PINNED.instances.circle.contract }), /this run is on/);
  assert.throws(() => again({ rehearsal: true }), /this run is with Circle/);
  assert.throws(() => again({ pinned: { ...PINNED, signFirst: { circle: PINNED.instances.circle.contract, rehearsal: null } } }), /is not the pinned sign-first contract/);
});

test('the run is the same with an unpinned contract', async (t) => {
  const { docs, upTo } = setUp(t, { pinned: UNPINNED, contract: MADE_UP_CONTRACT });
  await upTo('archive');
  assert.ok(existsSync(join(docs, 'SHA256SUMS')));
});

test('one process at a time; the lock of one that has ended is taken over', async (t) => {
  const { dir, again } = setUp(t);
  const run = again();
  writeFileSync(join(dir, 'lock'), String(process.ppid));
  await assert.rejects(run.step('accounts'), /is working on this run/);
  writeFileSync(join(dir, 'lock'), '999999999');
  await run.step('accounts');
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('lock')), []);
});

test('a step another process finished a moment before this one got the lock is not done again', async (t) => {
  const { net, dir, again, upTo, rd } = setUp(t);
  await upTo('commit');
  const record = readFileSync(join(dir, 'commit.json'));
  rmSync(join(dir, 'commit.json'));
  const run = again();
  const { linkSync } = fs;
  t.after(() => {
    fs.linkSync = linkSync;
    syncBuiltinESMExports();
  });
  fs.linkSync = (...args) => {
    writeFileSync(join(dir, 'commit.json'), record);
    return linkSync(...args);
  };
  syncBuiltinESMExports();
  const sent = net.st.sent.length;
  assert.deepEqual(await run.step('commit'), rd('commit.json'));
  assert.equal(net.st.sent.length, sent);
});

test('an archived folder is never written over', async (t) => {
  const first = setUp(t);
  await first.upTo('archive');
  const sums = readFileSync(join(first.docs, 'SHA256SUMS'), 'utf8');
  // stopped after the folder was in its place: the same run finds its own folder
  rmSync(join(first.dir, 'archive.json'));
  await first.again().step('archive');
  assert.equal(readFileSync(join(first.docs, 'SHA256SUMS'), 'utf8'), sums);
  const second = setUp(t);
  await second.upTo('direct');
  cpSync(first.docs, second.docs, { recursive: true });
  await assert.rejects(second.again().step('archive'), /another run already, and archived files never change/);
  assert.equal(readFileSync(join(second.docs, 'SHA256SUMS'), 'utf8'), sums);
});

test('verdict.mjs reads the archived refusals as evidence.mjs recorded them', async () => {
  const { xdr } = await import('@stellar/stellar-sdk');
  const folder = new URL('../../docs/evidence/circle-testnet-2/', import.meta.url);
  const evidence = JSON.parse(readFileSync(new URL('evidence.json', folder), 'utf8'));
  // the table of names has grown since: a code recorded as 'Contract#6002' has a name today
  const nameless = (v) => JSON.parse(JSON.stringify(v, (k, x) => (k === 'name' && /^Contract#/.test(x) ? undefined : x)));
  const like = (now, then) => (Array.isArray(then) ? then.map((x, i) => like(now[i], x)) : then && typeof then === 'object' && !('name' in then) && now ? (({ name, ...rest }) => rest)(now) : now);
  let compared = 0;
  for (const s of Object.values(evidence.steps)) {
    const { rpc: raw } = JSON.parse(readFileSync(new URL(`tx-${s.hash}.json`, folder), 'utf8'));
    const g = { status: raw.status, ledger: raw.ledger, resultXdr: xdr.TransactionResult.fromXDR(raw.resultXdr, 'base64'), diagnosticEventsXdr: raw.diagnosticEventsXdr.map((e) => xdr.DiagnosticEvent.fromXDR(e, 'base64')) };
    const v = verdict(s.hash, g, { own: PINNED.instances.circle.contract });
    for (const k of ['ledger', 'status', 'explorer', 'opResult', 'reason', 'errorChain', 'trace']) {
      if (!(k in s)) continue;
      const then = nameless({ x: s[k] }).x;
      if (Array.isArray(then)) assert.equal(v[k].length, then.length);
      assert.deepEqual(like(v[k], then), then, `${s.hash} ${k}`);
      compared++;
    }
  }
  assert.ok(compared > 50);
});
