// What the relayer's recent landings cost it, per contract and source chain: the basis of the network fee it quotes.
import { highestMaxFee, readRecentLandings } from '../../packages/sdk/src/history.mjs';
import { RECENT_LANDINGS, pageNetworkFeeCap, recentCostPoint } from '../../packages/sdk/src/quote.mjs';

/** How often the relayer's landing costs are read again from Horizon. */
export const COST_REFRESH_MS = 5 * 60_000;

// recentCostPoint (packages/sdk/src/quote.mjs): the upper median of the newest points; re-exported here.
export { recentCostPoint };

/** A cost point older than this no longer counts toward the recent cost (it still bounds the ceiling, as a page reading Horizon sees it). */
export const COST_WINDOW_MS = 6 * 3_600_000;
/**
 * A source domain with fewer landings than this in the window is quoted on the lower of its own upper
 * median and the contract-wide one: one landing that paid Circle's extension of that domain's entries
 * (a one-off: the next landing from there reads them extended) must not price the next visitor out of
 * what its tab accepts. With this many, its own upper median ignores one such landing.
 */
export const MIN_DOMAIN_LANDINGS = 3;

/**
 * The relayer's recent landing costs, per contract and CCTP source domain, the basis of its
 * network-fee quote. Only transactions that landed count: what the relayer's successful landings
 * declared (Horizon max_fee), read from Horizon (readRecentLandings, its last 4 x RECENT_LANDINGS per
 * contract) when the relayer starts and again when a quote needs it and the last read is older than
 * refreshMs (a failed read keeps what was read before and is tried again after retryMs), and the
 * relayer's own confirmed landings as they happen (landed(), with the hash so the Horizon copy is not
 * counted twice). An ask the relayer refused above its quote never enters it: a message that never
 * lands cannot move any later quote.
 *
 * Why per source domain: Circle's TokenMessengerMinter reads two entries per source domain
 * (RemoteTokenMessenger, RemoteTokenToLocal) and extends or restores them on the landing's account
 * when they run low, so a message from a chain whose entries are stale costs the network several times
 * an ordinary landing (testnet, 2026-12-20: ~617,000 stroops from Avalanche Fuji against ~161,500
 * from Base Sepolia). Keyed by (contract, source domain), such landings only price landings from that
 * chain.
 *
 * quoteInputs(contract, sourceDomain) never throws and returns
 *   { floor, recentCost, recentSource, scope, sourceDomain, domainLandings, instanceLandings, windowMs,
 *     ceiling, ceilingBasis, landings, highestLanded, readAt, readError }:
 *   recentCost: from the landings of the last windowMs (6 h), newest RECENT_LANDINGS first:
 *               - scope 'domain': at least MIN_DOMAIN_LANDINGS of them from `sourceDomain`: their upper
 *                 median (recentCostPoint);
 *               - scope 'domain-capped': 1 or 2 from `sourceDomain`: the lower of their upper median and
 *                 the contract-wide one;
 *               - scope 'instance': none from `sourceDomain`: the contract-wide upper median (the quote
 *                 is then the higher of 1.25 x that and the floor; a re-quote covers the rest);
 *               - 0 (scope null) with no landing in the window;
 *   recentSource: 'landing' when there is a recent cost, else null;
 *   ceiling:    what a wallet page checking the same public landings accepts (pageNetworkFeeCap over the
 *               newest RECENT_LANDINGS landings on the contract, any domain and age, as the page reads
 *               them), so a quote never goes above that while it still covers recentCost.
 * `functionName`: 'land_presigned' for the deliveries of the sign-first contract (offers.mjs), which have a history of their own.
 */
export function makeCostHistory({
  horizonUrl,
  relayer,
  contracts,
  functionName = 'land',
  networkPassphrase,
  floor,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  refreshMs = COST_REFRESH_MS,
  retryMs = 60_000,
  n = RECENT_LANDINGS,
  windowMs = COST_WINDOW_MS,
  minDomain = MIN_DOMAIN_LANDINGS,
  log = () => {},
}) {
  const fromHorizon = new Map(contracts.map((c) => [c, []]));
  const own = new Map(contracts.map((c) => [c, []])); // the relayer's own confirmed landings: { ledger, maxFee, hash, sourceDomain, at }
  let readAt = null;
  let readError = null;
  let until = 0;
  let inflight = null;

  async function read() {
    try {
      const r = await readRecentLandings({ horizonUrl, relayer, contracts, networkPassphrase, functionName, n: 4 * n, fetchImpl });
      for (const c of contracts) fromHorizon.set(c, r.byContract[c]);
      readAt = new Date(now()).toISOString();
      readError = null;
      until = now() + refreshMs;
      log(`costs: ${contracts.map((c) => `${c.slice(0, 6)}: ${r.byContract[c].length} landings, highest declared ${highestMaxFee(r.byContract[c]) ?? '-'}`).join('; ')}`);
    } catch (e) {
      readError = e.message;
      until = now() + retryMs;
      log(`costs: the relayer's landings could not be read from Horizon (${e.message}); using what was read before`);
    }
  }
  const fresh = () => {
    if (now() < until) return Promise.resolve();
    inflight ??= read().finally(() => {
      inflight = null;
    });
    return inflight;
  };

  /** Every landing known on `contract`, newest first by ledger: Horizon's, and the relayer's own not yet listed there. */
  function points(contract) {
    const out = [];
    const seen = new Set();
    for (const l of fromHorizon.get(contract) ?? []) {
      seen.add(l.hash);
      out.push({ ledger: l.ledger, maxFee: l.maxFee, hash: l.hash, sourceDomain: l.sourceDomain ?? null, at: l.at ?? null, landed: true });
    }
    for (const p of own.get(contract) ?? []) if (!seen.has(p.hash)) out.push({ ...p, landed: true });
    return out.sort((a, b) => b.ledger - a.ledger);
  }

  return {
    /** Reads Horizon now (start-up and the periodic refresh). */
    refresh() {
      until = 0;
      return fresh();
    },
    /**
     * One of the relayer's own confirmed landings: { ledger, maxFee (what it declared), hash, sourceDomain }.
     * Anything without a transaction hash or a declared fee is not a landing and is ignored.
     */
    landed(contract, { ledger, maxFee, hash, sourceDomain = null }) {
      const list = own.get(contract);
      if (!list || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return false;
      const fee = BigInt(maxFee);
      if (fee <= 0n) return false;
      list.push({ ledger: Number(ledger) || 0, maxFee: fee, hash, sourceDomain: Number.isInteger(sourceDomain) ? sourceDomain : null, at: now() });
      list.sort((a, b) => b.ledger - a.ledger);
      if (list.length > 4 * n) list.length = 4 * n;
      return true;
    },
    /**
     * The newest landing known on `contract` (Horizon's and the relayer's own, as quoteInputs reads them; Horizon is
     * read again only when due): { at (ms, null when there is none), hash, ledger, known (whether the history was
     * ever read or holds a landing of the relayer's own), readAt, readError }. The rehearsal keeper looks at it.
     */
    async newest(contract) {
      await fresh();
      let best = null;
      for (const p of points(contract)) if (p.at !== null && (best === null || p.at > best.at)) best = p;
      return { at: best?.at ?? null, hash: best?.hash ?? null, ledger: best?.ledger ?? null, known: readAt !== null || (own.get(contract)?.length ?? 0) > 0, readAt, readError };
    },
    async quoteInputs(contract, sourceDomain = null) {
      await fresh();
      const all = points(contract);
      const t = now();
      const recent = all.filter((p) => p.at !== null && p.at > t - windowMs);
      const instanceWide = recent.slice(0, n);
      const mine = Number.isInteger(sourceDomain) ? recent.filter((p) => p.sourceDomain === sourceDomain).slice(0, n) : [];
      const wide = recentCostPoint(instanceWide);
      let top = wide;
      let scope = wide ? 'instance' : null;
      if (mine.length >= minDomain) {
        top = recentCostPoint(mine);
        scope = 'domain';
      } else if (mine.length) {
        const domainTop = recentCostPoint(mine);
        top = domainTop.maxFee <= wide.maxFee ? domainTop : wide;
        scope = 'domain-capped';
      }
      const recentCost = top && top.maxFee > 0n ? top.maxFee : 0n;
      const landed = all.slice(0, n);
      const highestLanded = highestMaxFee(landed);
      const page = pageNetworkFeeCap({ floor, highest: highestLanded });
      return {
        floor,
        recentCost,
        recentSource: recentCost > 0n ? 'landing' : null,
        scope: recentCost > 0n ? scope : null,
        sourceDomain: Number.isInteger(sourceDomain) ? sourceDomain : null,
        domainLandings: mine.length,
        instanceLandings: instanceWide.length,
        windowMs,
        ceiling: page.cap,
        ceilingBasis: page.basis,
        landings: landed.length,
        highestLanded,
        readAt,
        readError,
      };
    },
  };
}
