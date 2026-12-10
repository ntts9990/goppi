import type { EvaluationClassification } from "./classification.js"
import { type LifecycleProjectionError, LifecycleProjectionErrorCode } from "./errors.js"
import type { PatchLifecycleState } from "./state.js"

export type LifecycleProjectionResult =
  | { readonly ok: true; readonly state: PatchLifecycleState }
  | { readonly ok: false; readonly error: LifecycleProjectionError }

/**
 * Projects pre-confirm evaluation evidence onto a durable patch lifecycle.
 * Post-confirm assessment is deliberately outside this transition table.
 */
export function projectLifecycle(
  current: PatchLifecycleState,
  classification: EvaluationClassification,
): LifecycleProjectionResult {
  switch (current) {
    case "proposed":
      return projectProposed(classification)
    case "screened":
      return projectScreened(classification)
    case "confirmed":
    case "rejected":
      return invalidProjection(current, classification)
    default:
      return assertNever(current)
  }
}

function projectProposed(classification: EvaluationClassification): LifecycleProjectionResult {
  switch (classification) {
    case "screened":
      return { ok: true, state: "screened" }
    case "indeterminate":
      return { ok: true, state: "proposed" }
    case "rejected":
      return { ok: true, state: "rejected" }
    case "confirmed":
      return invalidProjection("proposed", classification)
    default:
      return assertNever(classification)
  }
}

function projectScreened(classification: EvaluationClassification): LifecycleProjectionResult {
  switch (classification) {
    case "screened":
      return { ok: true, state: "screened" }
    case "confirmed":
      return { ok: true, state: "confirmed" }
    case "indeterminate":
      return { ok: true, state: "screened" }
    case "rejected":
      return { ok: true, state: "rejected" }
    default:
      return assertNever(classification)
  }
}

function invalidProjection(
  current: PatchLifecycleState,
  classification: EvaluationClassification,
): LifecycleProjectionResult {
  return {
    ok: false,
    error: {
      code: LifecycleProjectionErrorCode.invalidClassificationForState,
      current,
      classification,
    },
  }
}

function assertNever(value: never): never {
  throw new Error(`Unexpected lifecycle variant: ${value}`)
}
