// Circle's CCTP contract errors on Stellar, so a refusal from Circle's side of a landing reads
// with its name instead of a bare `Error(Contract, #N)`.
//
// Every code below was checked against Circle's source (github.com/circlefin/stellar-cctp):
//   MessageTransmitterError     contracts/message-transmitter-v2/src/lib.rs     6900-6913
//   TokenMessengerMinterError   contracts/token-messenger-minter-v2/src/lib.rs  7100-7124
//   CctpForwarderError          contracts/cctp-forwarder/src/lib.rs             7300-7318
//   AttestationError            packages/cctp-roles/src/attestable/mod.rs       6000-6013
//   DenylistError               packages/cctp-roles/src/denylistable/mod.rs     6100
//   TokenControllerError        packages/cctp-roles/src/token_controller/mod.rs 6300-6309
// and PausableError (1000-1001), which comes from the pausable library those contracts build
// on: read from the contract spec of Circle's testnet CctpForwarder Wasm
// (`stellar contract info interface`). None of these overlap the landing contract's own codes
// (101-109) or the host's built-in contract errors (Stellar Asset Contract, 1-15).

export const CIRCLE_ERRORS = Object.freeze({
  // PausableError
  1000: 'EnforcedPause',
  1001: 'ExpectedPause',
  // AttestationError
  6000: 'InvalidAttestationLength',
  6001: 'InvalidSignatureOrder',
  6002: 'SignerNotAttester',
  6003: 'SignatureRecoveryFailed',
  6004: 'InvalidSignatureThreshold',
  6005: 'AttesterAlreadyEnabled',
  6006: 'AttesterAlreadyDisabled',
  6007: 'AttesterIndexOutOfBounds',
  6008: 'InvalidAttesterAddress',
  6009: 'TooFewEnabledAttesters',
  6010: 'SignatureThresholdTooHigh',
  6011: 'SignatureThresholdAlreadySet',
  6012: 'SignatureThresholdNotSet',
  6013: 'InvalidRecoveryId',
  // DenylistError
  6100: 'AccountDenylisted',
  // TokenControllerError
  6300: 'TokenPairAlreadyLinked',
  6301: 'TokenPairNotLinked',
  6302: 'TokenDecimalConfigNotSet',
  6303: 'BurnTokenNotSupported',
  6304: 'BurnAmountExceedsLimit',
  6305: 'SwapMinterConfigNotSet',
  6306: 'InvalidBurnLimit',
  6307: 'InvalidDecimalScale',
  6308: 'TokenDecimalConfigAlreadySet',
  6309: 'InvalidLocalToken',
  // MessageTransmitterError
  6900: 'DestinationIsLocalDomain',
  6901: 'MessageBodyTooLarge',
  6902: 'RecipientIsZero',
  6903: 'AddressTypeNotRecognized',
  6904: 'InvalidMessageFormat',
  6905: 'InvalidDestinationDomain',
  6906: 'InvalidDestinationCaller',
  6907: 'InvalidMessageVersion',
  6908: 'NonceAlreadyUsed',
  6909: 'HandleReceiveMessageFailed',
  6910: 'LocalDomainNotSet',
  6911: 'VersionNotSet',
  6912: 'MaxMessageBodySizeNotSet',
  6913: 'NoAttesters',
  // TokenMessengerMinterError
  7100: 'LocalMessageTransmitterNotSet',
  7101: 'MessageBodyVersionNotSet',
  7102: 'AmountMustBeNonzero',
  7103: 'MintRecipientMustBeNonzero',
  7104: 'MaxFeeMustBeLessThanAmount',
  7105: 'InsufficientMaxFee',
  7106: 'NoTokenMessengerForDomain',
  7107: 'HookDataEmpty',
  7108: 'AddressConversionFailed',
  7109: 'InvalidMessageTransmitter',
  7110: 'RemoteTokenMessengerNotRegistered',
  7111: 'InvalidBurnMessageV2Format',
  7112: 'InvalidBurnMessageVersion',
  7113: 'FeeEqualsOrExceedsAmount',
  7114: 'FeeExceedsMaxFee',
  7115: 'MintTokenNotSupported',
  7116: 'UnsupportedFinalityThreshold',
  7117: 'MessageExpired',
  7118: 'BurnAmountTooSmall',
  7119: 'DecimalConversionFailed',
  7120: 'TokenDecimalConfigNotSet',
  7121: 'SwapMinterConfigNotSet',
  7122: 'AmountOverflow',
  7123: 'FeeRecipientNotSet',
  7124: 'MaxFeeMustBeNonNegative',
  // CctpForwarderError
  7300: 'HookDataTooShort',
  7301: 'InvalidMintRecipient',
  7302: 'InvalidRecipient',
  7303: 'InvalidMessageFormat',
  7304: 'UnsupportedMessageVersion',
  7305: 'InvalidBurnMessageFormat',
  7306: 'UnsupportedBurnMessageVersion',
  7307: 'InvalidForwardRecipient',
  7308: 'MessageTransmitterNotSet',
  7309: 'TokenMessengerMinterNotSet',
  7310: 'ExpectedMessageVersionNotSet',
  7311: 'ExpectedBurnMessageVersionNotSet',
  7312: 'LocalTokenNotResolved',
  7313: 'InvalidHookVersion',
  7314: 'NoTokensMinted',
  7315: 'MessageTransmitterAlreadySet',
  7316: 'TokenMessengerMinterAlreadySet',
  7317: 'ExpectedMessageVersionAlreadySet',
  7318: 'ExpectedBurnMessageVersionAlreadySet',
});

/** What a user can do about the Circle refusals a landing actually meets. */
export const CIRCLE_HINTS = Object.freeze({
  1000: "Circle has paused this contract; nothing can be landed until Circle unpauses it. The message stays claimable.",
  6002: "the attestation was not signed by Circle's attesters: use the attestation Circle's Iris API returned for this message",
  6908: 'this CCTP message was already received on Stellar (landed or forwarded); it cannot be landed again',
  7117: "Circle's attestation for this Fast transfer has expired: ask Circle to re-attest it (POST /v2/reattest/{nonce} on Iris), fetch the new message and attestation, and land that",
});

/** The name of a Circle contract error code, or null. */
export function circleErrorName(code) {
  return CIRCLE_ERRORS[code] ?? null;
}
