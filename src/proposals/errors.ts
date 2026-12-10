const PROPOSAL_ERROR_CODES = [
  "REQUEST_REJECTED",
  "PROVIDER_NOT_CONFIGURED",
  "PROVIDER_OUTPUT_REJECTED",
  "TARGET_MISMATCH",
  "EVOLVE_BLOCK_INVALID",
  "UNSAFE_CONTENT",
  "SENSITIVE_CONTENT",
  "BUDGET_EXCEEDED",
  "STORE_PATH_REJECTED",
  "STORE_WRITE_FAILED",
  "IMMUTABLE_CONFLICT",
] as const

export type ProposalErrorCode = (typeof PROPOSAL_ERROR_CODES)[number]

/** The keys and indexes that lead to one field, e.g. `["prediction", "regressions", 0, "risk"]`. */
export type ProposalFieldPath = readonly (string | number)[]

export class ProposalError extends Error {
  readonly name = "ProposalError"
  /** The provider proposal fields whose text the policy refused; empty when a refusal names none. */
  readonly fieldPaths: readonly ProposalFieldPath[]

  constructor(
    readonly code: ProposalErrorCode,
    readonly detail: string,
    options?: ErrorOptions & Readonly<{ fieldPaths?: readonly ProposalFieldPath[] }>,
  ) {
    super(`${code}: ${detail}`, options)
    this.fieldPaths = options?.fieldPaths ?? []
  }
}
