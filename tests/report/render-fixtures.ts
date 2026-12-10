import { calculateManualCycleResultDigest } from "../../src/report/contracts.js"

import { RUN_ID } from "./render-fixture-primitives.js"
import { closed, evaluated } from "./render-fixture-stages.js"

export type FixtureKind = "screened" | "confirmed" | "indeterminate" | "rejected" | "regression"

export function fixture(kind: FixtureKind, overrides: Record<string, unknown> = {}) {
  const stages =
    kind === "confirmed"
      ? [
          evaluated("same_batch", "screened"),
          evaluated("held_in", "screened"),
          evaluated("held_out", "confirmed"),
        ]
      : kind === "screened"
        ? [evaluated("same_batch", "screened")]
        : kind === "regression"
          ? [evaluated("held_out", "rejected", true)]
          : [closed(kind === "rejected" ? "rejected" : "indeterminate")]
  const classification = kind === "regression" ? "rejected" : kind
  const lifecycle: "proposed" | "screened" | "confirmed" | "rejected" =
    classification === "indeterminate"
      ? "proposed"
      : classification === "screened"
        ? "screened"
        : classification === "confirmed"
          ? "confirmed"
          : "rejected"
  const payload = {
    schema: "goppi.manual_cycle_result.v1" as const,
    run_id: RUN_ID,
    status: classification === "confirmed" ? ("completed" as const) : ("stopped" as const),
    classification,
    lifecycle_state: lifecycle,
    max_iterations: 1 as const,
    stage_artifacts: stages,
    human_review: "required" as const,
    merge_authorized: false as const,
    revert_authorized: false as const,
  }
  const cycle = { ...payload, content_digest: calculateManualCycleResultDigest(payload) }
  return { schema: "goppi.review_report_request.v1" as const, cycle, ...overrides }
}

export function fixtureWithEvaluatedStages(
  stages: readonly ReturnType<typeof evaluated>[],
  classification: "screened" | "confirmed" = "screened",
) {
  const lifecycle = classification === "confirmed" ? ("confirmed" as const) : ("screened" as const)
  const payload = {
    schema: "goppi.manual_cycle_result.v1" as const,
    run_id: RUN_ID,
    status: "completed" as const,
    classification,
    lifecycle_state: lifecycle,
    max_iterations: 1 as const,
    stage_artifacts: stages,
    human_review: "required" as const,
    merge_authorized: false as const,
    revert_authorized: false as const,
  }
  return {
    schema: "goppi.review_report_request.v1" as const,
    cycle: { ...payload, content_digest: calculateManualCycleResultDigest(payload) },
  }
}
