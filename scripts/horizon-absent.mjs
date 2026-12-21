// Strict check that a Stellar address has no account, from Horizon: only an HTTP 404 counts
// as "absent". A 200 means the account exists (refused). Network errors and any other status
// are retried and never read as "absent"; when the retries run out the check fails.
//
//   node scripts/horizon-absent.mjs <G...> [--out FILE]
//
// Returns/prints { address, url, httpStatus: 404, title, checkedAt, horizonLedger, attempts }.
import { writeFileSync } from 'node:fs';

export const HORIZON_TESTNET = 'https://horizon-testnet.stellar.org';

export async function strictHorizonAbsent(address, { horizon = HORIZON_TESTNET, attempts = 12, waitMs = 3000, log = () => {} } = {}) {
  if (!/^G[A-Z2-7]{55}$/.test(address ?? '')) throw new Error(`not a G address: ${address}`);
  const url = `${horizon}/accounts/${address}`;
  let last = 'no attempt';
  for (let i = 1; i <= attempts; i++) {
    let res;
    try {
      res = await fetch(url, { headers: { accept: 'application/json' } });
    } catch (e) {
      last = `network error: ${e.cause?.code ?? e.message}`;
      log(`horizon check ${i}/${attempts}: ${last}; retrying`);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    if (res.status === 200) {
      const body = await res.json().catch(() => ({}));
      throw new Error(`account ${address} exists on Horizon (sequence ${body.sequence ?? '?'}): not a fresh recipient`);
    }
    if (res.status === 404) {
      const body = await res.json().catch(() => ({}));
      let horizonLedger = null;
      try {
        const root = await (await fetch(horizon, { headers: { accept: 'application/json' } })).json();
        horizonLedger = root.history_latest_ledger ?? null;
      } catch {
        // the 404 stands on its own; the ledger is context only
      }
      return {
        address,
        url,
        httpStatus: 404,
        title: body.title ?? null,
        checkedAt: new Date().toISOString(),
        horizonLedger,
        attempts: i,
      };
    }
    last = `HTTP ${res.status}`;
    log(`horizon check ${i}/${attempts}: ${last}; retrying`);
    await new Promise((r) => setTimeout(r, waitMs));
  }
  throw new Error(`could not confirm ${address} is absent (last: ${last}); not treating it as absent`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [address, flag, file] = process.argv.slice(2);
  const rec = await strictHorizonAbsent(address, { log: (m) => console.error(m) });
  if (flag === '--out' && file) writeFileSync(file, JSON.stringify(rec, null, 2) + '\n');
  console.log(JSON.stringify(rec, null, 2));
}
