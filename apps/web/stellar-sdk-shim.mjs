// The Stellar SDK's browser bundle (/vendor/stellar-sdk.min.js, loaded first as a classic
// script) defines globalThis.StellarSdk. This module re-exports what the shared SDK code
// (packages/sdk/src, served under /sdk/) imports from '@stellar/stellar-sdk', so the page
// signs with exactly the same checks as the Node relayer and tests.
const S = globalThis.StellarSdk;
if (!S) throw new Error('the Stellar SDK bundle did not load');

export const {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  hash,
  inspectAuthEntry,
  nativeToScVal,
  scValToNative,
  rpc,
  xdr,
} = S;
