// An optional client for wallets with SEP-43 signAuthEntry. Testnet only.
// An integration must supply its trusted pin, its own provider check and UI.
// Neither a secret key nor a signed transaction is an input to this module.
import { Networks } from '@stellar/stellar-sdk';
import { decodeG } from './strkey.mjs';
import { netReceipt, readTestnetAccount, receiptRoute } from './receipt.mjs';
import { checkMarketPrice, circleMessageFor, landFlow, openDestinationCaller } from './page.mjs';
import { publicLatestLedger, rpcFor } from './measure.mjs';
import { walletLimits } from './wallet.mjs';
import { WALLET_STATUS_MS, assertWallet, networkOf, replyBefore, stop, walletSigner } from './wallet-signer.mjs';

const expired = 'The review expired. Reopen this transfer.';

/**
 * Process an ALREADY ATTESTED message for an explicitly supported route.
 * Call in the wallet client, with a trusted deployment from the app bundle.
 * api is relayerApi(), review shows the exact immutable receipt, and only
 * literal true authorizes the wallet prompt. limits (minNet7, maxFee7, maxFeeBps)
 * hold for every quote, including the first, which comes before the landing is
 * measured: an over-limit quote is refused even if a measurement would lower it.
 * A re-quote that only lowers the approved cost is not reviewed again, nor is one
 * that only raises a network fee the relayer pays.
 * Do not interpret a stop as a reason to burn again. The provider's existing
 * pre-burn checks still apply. Every refusal is a WalletRefusal with a code;
 * released says how many signed entries had already gone to the relayer.
 */
export async function receiveWithWallet({
  pinned, recipient, messageHex, attestationHex, wallet, checkProvider, review, limits = {},
  api, fetchImpl = globalThis.fetch, rpcFetch = fetchImpl,
}) {
  if (pinned?.network !== 'testnet' || pinned.networkPassphrase !== Networks.TESTNET) {
    stop('Network', 'The wallet adapter is testnet only.');
  }
  if (!decodeG(recipient)?.some(Boolean)) stop('Address', 'Expected a G account.');
  if (![checkProvider, review, api].every((f) => typeof f === 'function')) {
    stop('Integration', 'Provide a route check, a receipt review and a relayer API.');
  }
  const budget = walletLimits(limits);
  const m = circleMessageFor({ recipient, messageHex, attestationHex, pinned });
  if (openDestinationCaller(m)) stop('OpenCaller', 'This adapter requires the pinned destination caller.');
  if (!/^(?:[0-9a-fA-F]{130})+$/.test(m.attestationHex)) stop('AttestationFormat', 'Expected a Circle attestation.');
  const transfer = Object.freeze({ recipient, nonce: m.parsed.nonce, arrival7: m.parsed.arrival7, network: 'testnet' });
  let deadline = 0;
  const reviewed = (ask) => replyBefore(deadline, 'ReviewExpired', expired, ask);
  const status = (kind, ask) => {
    const end = performance.now() + WALLET_STATUS_MS;
    if (deadline && deadline <= end) return reviewed(ask);
    return replyBefore(end, kind + 'Timeout', kind + ' did not respond. Check the connection and try again.', ask);
  };
  const checkRoute = async () => {
    if ((await status('Provider', () => checkProvider(transfer))) !== true) stop('Provider', 'The provider did not confirm this route.');
  };
  await checkRoute();
  const account = await readTestnetAccount(recipient, { fetchImpl });
  const [code, issuer] = pinned.instances.circle.asset.split(':');
  if (code !== 'USDC') stop('Asset', 'Expected the pinned testnet USDC asset.');
  const route = receiptRoute({ ...transfer, account, issuer, providerReady: true,
    canAuthorize: typeof wallet?.signAuthEntry === 'function' });
  if (route.route === 'direct') {
    // Even with zero local cost the arrival may already be below the floor.
    // A provider with additional charges must check the final net separately.
    const best = netReceipt({ ...budget, arrival7: transfer.arrival7, fee7: 0n });
    if (!best.ok) return { route: { route: 'stop', reason: best.reason } };
  }
  if (route.route !== 'review') return { route }; // direct is a handoff, never a payment
  assertWallet(wallet);
  const checkSelection = async () => {
    const [account, network] = await status('Wallet', () => Promise.all([wallet.getAddress(), networkOf(wallet)]));
    if (account?.error || network?.error || account?.address !== recipient || network?.networkPassphrase !== Networks.TESTNET) {
      stop('WalletChanged', 'Recheck the selected account and network before continuing.');
    }
  };
  await checkSelection();
  let validUntil = 0;
  const current = () => {
    if (performance.now() >= deadline) stop('ReviewExpired', expired);
  };
  const present = async (r, exposed, change = 'first') => {
    if (exposed) stop('OpenCaller', 'The relayer reported an open destination caller.');
    if (r.xlmAdvance7 > route.xlmAdvance7) stop('RefreshAccount', 'The quoted advance exceeds the wallet estimate. Refresh the account.');
    deadline = performance.now() + 60_000;
    validUntil = r.validUntilLedger;
    const answer = await reviewed(() => review(Object.freeze({ ...r, network: 'testnet', change })));
    if (answer !== true) return false;
    current();
    return true;
  };
  const select = async () => { await checkSelection(); current(); };
  const result = await landFlow({
    m, pinned, api, config: await api('/api/config'), limits: budget, fetchImpl, rpcFetch,
    kp: walletSigner({ wallet, address: recipient, check: select, ask: reviewed }),
    reviewFirst: present,
    confirm: (_decision, e, receipt) => present(receipt, !!e.exposed, 'higher'),
    priceCheck: async (input) => {
      const checked = await checkMarketPrice(input);
      if (!checked.checked) stop('MarketUnavailable', 'An independent XLM price is required.');
      await checkRoute();
      return checked;
    },
    ui: {
      // The approved terms, for less: not shown again, so the time to sign starts again here.
      lowered: (_d, fresh) => {
        deadline = performance.now() + 60_000;
        validUntil = fresh.validUntilLedger;
      },
      signed: async (_p, signed) => {
        if (signed.feeCheck.source !== 'public-rpc') stop('MeasurementUnavailable', 'Require a fresh enforcing simulation.');
        // An external wallet prompt can take time or switch accounts. Check
        // the ledger window and selection after the prompt, before release.
        await checkRoute();
        const latest = await publicLatestLedger({ rpcUrl: rpcFor('testnet'), fetchImpl: rpcFetch });
        if (validUntil - latest < 6) stop('WindowTooShort', 'Review this transfer again with fresh terms.');
        await select();
      },
    },
  });
  return { route, ...result };
}
