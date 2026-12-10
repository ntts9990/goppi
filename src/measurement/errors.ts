import type { z } from "zod"

export const MEASUREMENT_CONTRACT_ERROR_CODES = [
  "duplicate_pair_key",
  "invalid_contract",
  "invalid_e_value",
  "mismatched_condition",
  "missing_repeat",
  "profile_policy_mismatch",
  "sequential_budget_required",
  "stable_scalar_outcome",
  "unmatched_variant",
] as const

export type MeasurementContractErrorCode = (typeof MEASUREMENT_CONTRACT_ERROR_CODES)[number]

export class MeasurementContractError extends Error {
  readonly name = "MeasurementContractError"
  readonly code: MeasurementContractErrorCode
  readonly issues: z.ZodError["issues"]

  constructor(code: MeasurementContractErrorCode, cause: z.ZodError) {
    super(`measurement contract rejected: ${code}`, { cause })
    this.code = code
    this.issues = cause.issues
  }
}

export function measurementContractError(
  cause: z.ZodError,
  fallback?: MeasurementContractErrorCode,
): MeasurementContractError {
  const firstMessage = cause.issues[0]?.message
  const code = MEASUREMENT_CONTRACT_ERROR_CODES.find((candidate) => candidate === firstMessage)
  return new MeasurementContractError(code ?? fallback ?? "invalid_contract", cause)
}
