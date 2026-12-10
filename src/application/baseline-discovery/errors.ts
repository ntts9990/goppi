const BASELINE_DISCOVERY_ERROR_CODES = [
  "BASELINE_DISCOVERY_ALREADY_CONSUMED",
  "BASELINE_DISCOVERY_ARTIFACT_INVALID",
  "BASELINE_DISCOVERY_AUTHORITY_INVALID",
  "BASELINE_DISCOVERY_AUTHORIZATION_EXPIRED",
  "BASELINE_DISCOVERY_AUTHORIZATION_INVALID",
  "BASELINE_DISCOVERY_BUSY",
  "BASELINE_DISCOVERY_CREDENTIAL_INVALID",
  "BASELINE_DISCOVERY_DATA_IDENTITY_REQUIRED",
  "BASELINE_DISCOVERY_CACHE_MISSING",
  "BASELINE_DISCOVERY_HARNESS_MISSING",
  "BASELINE_DISCOVERY_IDENTITY_CONFLICT",
  "BASELINE_DISCOVERY_INPUT_INVALID",
  "BASELINE_DISCOVERY_NOT_PREPARED",
] as const

export type BaselineDiscoveryErrorCode = (typeof BASELINE_DISCOVERY_ERROR_CODES)[number]

export class BaselineDiscoveryError extends Error {
  readonly name = "BaselineDiscoveryError"

  constructor(
    readonly code: BaselineDiscoveryErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

export const BASELINE_CASE_EXCHANGE_ERROR_CODES = [
  "BASELINE_EXCHANGE_SOURCE_INCOMPLETE",
  "BASELINE_EXCHANGE_SOURCE_INVALID",
  "BASELINE_EXCHANGE_ANSWER_UNAVAILABLE",
  "BASELINE_EXCHANGE_OUTPUT_INVALID",
] as const

export type BaselineCaseExchangeErrorCode = (typeof BASELINE_CASE_EXCHANGE_ERROR_CODES)[number]

export class BaselineCaseExchangeError extends Error {
  readonly name = "BaselineCaseExchangeError"

  constructor(
    readonly code: BaselineCaseExchangeErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}
