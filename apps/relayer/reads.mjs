// Reading the network: which errors are worth another try, the RPC client with those tries, Horizon under its budget,
// and what Horizon's account and effect records say about a landing.
import { landingNeeded, quoteAdvance } from '../../packages/sdk/src/quote.mjs';
import { HttpError } from './errors.mjs';
import { parseAmount7 } from './parse.mjs';
import { BudgetError, retryAfterOf, statusOf } from './upstream.mjs';

export const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isTransient(e) {
  if (!e) return false;
  const status = e.response?.status ?? e.status;
  if (status === 429 || (status >= 500 && status < 600)) return true;
  const codes = ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNABORTED', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'EPROTO', 'ERR_NETWORK', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'];
  if (codes.includes(e.code) || codes.includes(e.cause?.code)) return true;
  if (e.name === 'TimeoutError' || e.cause?.name === 'TimeoutError') return true;
  return TRANSIENT_WORDS.test(`${e.message} ${e.cause?.message ?? ''}`);
}
/**
 * Whole words only: not letters inside an account ID, a hash or base64 ("Account not found: G...SSL...",
 * "AAAA+tls/ssl=" are answers, not network trouble), so a word counts only between characters that cannot
 * be part of base64 or an identifier.
 */
export const TRANSIENT_WORDS = /(?<![A-Za-z0-9_+/=])(?:socket|network|tls|ssl|timeout|timed out|fetch failed|hang up|ECONNRESET|EAI_AGAIN|aborted)(?![A-Za-z0-9_+/=])/i;
export { isTransient };

/**
 * Wraps an rpc.Server so read calls retry on dropped connections (never on a 429: the relayer's upstream budget
 * pauses that service instead). sendTransaction is
 * passed through untouched: the send queue (sender.mjs) decides when the same envelope may go again.
 * `mustExist`: accounts known to exist (the relayer's own). The public testnet RPC is several nodes
 * behind one address and one may lag the ledger by a few seconds (seen right after Friendbot created an
 * account), so "Account not found" for one of these is read again rather than taken as the answer.
 */
export function withReadRetries(server, { retries = 4, sleep = defaultSleep, baseDelayMs = 500, log = () => {}, mustExist = [] } = {}) {
  const known = new Set(mustExist);
  const READS = new Set(['getAccount', 'simulateTransaction', 'getTransaction', 'getLatestLedger', 'getLedgerEntries', 'getNetwork', 'getHealth']);
  return new Proxy(server, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== 'function') return v;
      if (!READS.has(prop)) return v.bind(target);
      return async (...args) => {
        for (let i = 0; ; i++) {
          try {
            return await v.apply(target, args);
          } catch (e) {
            // a 429 (the service asks to slow down), a refusal of the relayer's own budget or an answer for a
            // visitor: never retried at once (upstream.mjs pauses the service after a 429)
            if (statusOf(e) === 429 || e instanceof HttpError || e instanceof BudgetError) throw e;
            const lagging = prop === 'getAccount' && known.has(args[0]) && /Account not found/.test(e?.message ?? '');
            if (i >= retries || !(isTransient(e) || lagging)) throw e;
            log(`rpc ${String(prop)} failed (${e.message}); retry ${i + 1}/${retries}`);
            await sleep(baseDelayMs * 2 ** i);
          }
        }
      };
    },
  });
}

// ---------------------------------------------------------------- Horizon

/**
 * GET on testnet Horizon. Each attempt waits for its turn on the budget as `via` says (a visitor's Ticket.via(),
 * or by default the relayer's own request: UpstreamBudget.turn; it may be refused, and then nothing is asked).
 * Dropped connections and 5xx are tried again (at most `retries` more); a 429 pauses the budget (Retry-After)
 * and is answered 503 Busy at once, never retried; `after` says what was not done.
 */
export function makeHorizon({ base, fetchImpl, sleep, budget, retries = 3, timeoutMs = 10_000, log }) {
  return async function horizonGet(path, { via = budget.ownVia(), after = 'nothing was done' } = {}) {
    let last;
    for (let i = 0; i <= retries; i++) {
      let slot = null;
      try {
        slot = await budget.turn({ after, ...via });
        const res = await fetchImpl(`${base}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
        if (res.status === 404) return { status: 404, body: null };
        if (res.ok) return { status: res.status, body: await res.json() };
        if (res.status === 429) {
          const ms = budget.throttled(retryAfterOf(res), slot.startedAt);
          const retryAfterSec = Math.max(1, Math.ceil(ms / 1000));
          throw new HttpError(503, 'Busy', `testnet Horizon asked the relayer to slow down: ${after}; try again in ${retryAfterSec}s`, { retryAfterSec, limit: 'upstream', upstream: budget.name });
        }
        if (res.status < 500) throw new HttpError(502, 'Upstream', `Horizon answered ${res.status}`);
        last = new Error(`Horizon answered ${res.status}`);
      } catch (e) {
        if (e instanceof HttpError || e instanceof BudgetError) throw e;
        last = e;
      } finally {
        slot?.done();
      }
      if (i < retries) {
        log(`horizon ${path.split('?')[0]} failed (${last.message}); retry ${i + 1}/${retries}`);
        await sleep(400 * 2 ** i);
      }
    }
    throw new HttpError(502, 'Upstream', `Horizon unreachable (${last?.message})`);
  };
}

const assetKey = (b) => `${b.asset_code}:${b.asset_issuer}`;

/** Horizon account JSON (or null for a 404) -> what the API reports for each landing instance. */
export function describeAccount(address, account, instances) {
  const out = { address, exists: account !== null, horizonStatus: account === null ? 404 : 200, xlm: null, trustlines: {}, instances: {} };
  let native = null;
  const lines = new Map();
  if (account) {
    for (const b of account.balances ?? []) {
      if (b.asset_type === 'native') native = b;
      else lines.set(assetKey(b), b);
    }
    out.xlm = native ? native.balance : '0.0000000';
    out.subentries = account.subentry_count ?? 0;
  }
  for (const inst of Object.values(instances)) {
    const line = lines.get(inst.asset) ?? null;
    const code = inst.asset.split(':')[0];
    out.trustlines[code] = line ? { balance: line.balance, authorized: line.is_authorized !== false } : null;
    const state = account
      ? {
          balance: parseAmount7(out.xlm),
          subentries: account.subentry_count ?? 0,
          sponsoring: account.num_sponsoring ?? 0,
          sponsored: account.num_sponsored ?? 0,
          sellingLiabilities: native?.selling_liabilities ? parseAmount7(native.selling_liabilities) : 0n,
          hasTrustline: line !== null,
        }
      : null;
    out.instances[inst.name] = {
      asset: inst.asset,
      hasTrustline: line !== null,
      landingNeeded: landingNeeded(state),
      quoteAdvance: quoteAdvance(state),
    };
  }
  return out;
}

/** Reads one transaction's Horizon effects as the steps of a landing. */
export function summarizeEffects(records, { recipient, relayer, asset }) {
  const [code, issuer] = asset.split(':');
  const isToken = (r) => r.asset_code === code && r.asset_issuer === issuer;
  const find = (pred) => records.find(pred) ?? null;
  const created = find((r) => r.type === 'account_created' && r.account === recipient);
  const xlmIn = find((r) => r.type === 'account_credited' && r.account === recipient && r.asset_type === 'native');
  const trust = find((r) => r.type === 'trustline_created' && r.account === recipient && isToken(r));
  const credited = find((r) => r.type === 'account_credited' && r.account === recipient && isToken(r));
  const feeOut = find((r) => r.type === 'account_debited' && r.account === recipient && isToken(r));
  const feeIn = find((r) => r.type === 'account_credited' && r.account === relayer && isToken(r));
  const steps = [
    created
      ? { key: 'account', done: true, title: 'Account created', detail: `starting balance ${created.starting_balance} XLM, advanced by the relayer`, amount: created.starting_balance, asset: 'XLM', account: recipient }
      : xlmIn
        ? { key: 'account', done: true, title: 'XLM advanced to the existing account', detail: `${xlmIn.amount} XLM from the relayer`, amount: xlmIn.amount, asset: 'XLM', account: recipient }
        : { key: 'account', done: false, title: 'Account created', detail: 'no account or XLM effect in this transaction', account: recipient },
    { key: 'trustline', done: !!trust, title: `${code} trustline opened`, detail: trust ? `for ${code} issued by ${issuer}` : 'no trustline effect in this transaction', asset: code, account: recipient },
    { key: 'credited', done: !!credited, title: `${code} credited`, detail: credited ? `${credited.amount} ${code} delivered by the forwarder` : `no ${code} credit to the recipient`, amount: credited?.amount, asset: code, account: recipient },
    { key: 'fee', done: !!(feeOut && feeIn), title: 'Fee paid to the relayer', detail: feeIn ? `${feeIn.amount} ${code} from the recipient to the relayer` : 'no fee transfer', amount: feeIn?.amount, asset: code, account: relayer },
  ];
  const effects = records.map((r) => ({
    type: r.type,
    account: r.account,
    asset: r.asset_type === 'native' ? 'XLM' : r.asset_code ?? undefined,
    amount: r.amount ?? r.starting_balance ?? undefined,
    contract: r.contract ?? undefined,
  }));
  return { steps, effects };
}

/** Horizon account JSON -> its XLM in stroops (null without a native balance). */
export function nativeOf(account) {
  const b = (account?.balances ?? []).find((x) => x.asset_type === 'native');
  return b ? parseAmount7(b.balance) : null;
}
