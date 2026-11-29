
export const AgentVaultErrorCode = {
  InvalidLimits: 6000,
  AgentIsOwner: 6001,
  ZeroAmount: 6002,
  MemoTooLong: 6003,
  VaultPaused: 6004,
  RecipientNotAllowed: 6005,
  ExceedsPerTxLimit: 6006,
  ExceedsDailyLimit: 6007,
  AlreadyAllowed: 6008,
  AllowlistFull: 6009,
  NotInAllowlist: 6010,
  TooManyPending: 6011,
  WrongDestination: 6012,
  MathOverflow: 6013,
  OutsideActiveHours: 6014,
  TooManyPaymentsToday: 6015,
  ExceedsRecipientCap: 6016,
  InvalidPolicy: 6017
};

export type AgentVaultErrorName = keyof typeof AgentVaultErrorCode;
