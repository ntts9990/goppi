import type { EvaluationClassification } from "./classification.js"
import type { PatchLifecycleState } from "./state.js"

export const LifecycleProjectionErrorCode = {
  invalidClassificationForState: "invalid_classification_for_state",
} as const

export type LifecycleProjectionErrorCode =
  (typeof LifecycleProjectionErrorCode)[keyof typeof LifecycleProjectionErrorCode]

/** A pre-confirm lifecycle projection that requires a separate evaluation path. */
export type LifecycleProjectionError = {
  readonly code: LifecycleProjectionErrorCode
  readonly current: PatchLifecycleState
  readonly classification: EvaluationClassification
}
