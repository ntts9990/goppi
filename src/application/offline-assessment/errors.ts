import {
  ProjectArtifactTooLargeError,
  ProjectReadBudgetExceededError,
} from "../../project/artifacts.js"

export const OFFLINE_ASSESSMENT_ERROR_CODES = [
  "OFFLINE_ASSESSMENT_INPUT_INVALID",
  "OFFLINE_ASSESSMENT_OUT_OF_SCOPE",
  "OFFLINE_ASSESSMENT_LIMIT_EXCEEDED",
  "OFFLINE_ASSESSMENT_ADMISSION_CAPACITY",
  "OFFLINE_ASSESSMENT_ADMISSION_CONTENTION",
  "OFFLINE_ASSESSMENT_IDENTITY_CONFLICT",
  "OFFLINE_ASSESSMENT_ARTIFACT_INVALID",
  "OFFLINE_ASSESSMENT_READ_INCOMPLETE",
  "OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN",
  "OFFLINE_ASSESSMENT_PENDING_HUMAN_REVIEW",
  "OFFLINE_ASSESSMENT_READY_NOT_EXECUTED",
  "OFFLINE_ASSESSMENT_NOT_FOUND",
  "OFFLINE_ASSESSMENT_EXECUTION_UNAVAILABLE",
  "ASSESSMENT_EXPORT_UNSUPPORTED",
  "ASSESSMENT_COMPARISON_UNSUPPORTED",
  "ASSESSMENT_COMPARISON_VERSION_MISMATCH",
] as const

export type OfflineAssessmentErrorCode = (typeof OFFLINE_ASSESSMENT_ERROR_CODES)[number]

export class OfflineAssessmentError extends Error {
  readonly name = "OfflineAssessmentError"

  constructor(
    readonly code: OfflineAssessmentErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

export function rethrowStoredAssessmentReadFailure(cause: unknown): never {
  if (cause instanceof ProjectArtifactTooLargeError)
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID", { cause })
  if (cause instanceof ProjectReadBudgetExceededError)
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_READ_INCOMPLETE", { cause })
  throw cause
}
