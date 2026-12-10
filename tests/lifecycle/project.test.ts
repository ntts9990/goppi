import { describe, expect, it } from "vitest"

import {
  type EvaluationClassification,
  LifecycleProjectionErrorCode,
  type LifecycleProjectionResult,
  type PatchLifecycleState,
  projectLifecycle,
} from "../../src/lifecycle/index.js"

type ProjectionScenario = readonly [
  current: PatchLifecycleState,
  classification: EvaluationClassification,
  expected: LifecycleProjectionResult,
]

function invalidProjection(current: PatchLifecycleState, classification: EvaluationClassification) {
  return {
    ok: false,
    error: {
      code: LifecycleProjectionErrorCode.invalidClassificationForState,
      current,
      classification,
    },
  } as const
}

const projectionScenarios = [
  ["proposed", "screened", { ok: true, state: "screened" }],
  ["proposed", "confirmed", invalidProjection("proposed", "confirmed")],
  ["proposed", "indeterminate", { ok: true, state: "proposed" }],
  ["proposed", "rejected", { ok: true, state: "rejected" }],
  ["screened", "screened", { ok: true, state: "screened" }],
  ["screened", "confirmed", { ok: true, state: "confirmed" }],
  ["screened", "indeterminate", { ok: true, state: "screened" }],
  ["screened", "rejected", { ok: true, state: "rejected" }],
  ["confirmed", "screened", invalidProjection("confirmed", "screened")],
  ["confirmed", "confirmed", invalidProjection("confirmed", "confirmed")],
  ["confirmed", "indeterminate", invalidProjection("confirmed", "indeterminate")],
  ["confirmed", "rejected", invalidProjection("confirmed", "rejected")],
  ["rejected", "screened", invalidProjection("rejected", "screened")],
  ["rejected", "confirmed", invalidProjection("rejected", "confirmed")],
  ["rejected", "indeterminate", invalidProjection("rejected", "indeterminate")],
  ["rejected", "rejected", invalidProjection("rejected", "rejected")],
] as const satisfies readonly ProjectionScenario[]

describe("projectLifecycle", () => {
  it.each(projectionScenarios)("projects %s with %s", (current, classification, expected) => {
    // Given
    const durableState = current

    // When
    const result = projectLifecycle(durableState, classification)

    // Then
    expect(result).toEqual(expected)
  })

  it("is idempotent when screening an already-screened patch", () => {
    // Given
    const current = "screened"

    // When
    const firstProjection = projectLifecycle(current, "screened")
    const secondProjection = projectLifecycle(current, "screened")

    // Then
    expect(firstProjection).toEqual({ ok: true, state: "screened" })
    expect(secondProjection).toEqual({ ok: true, state: "screened" })
  })

  it.each([
    ["proposed", "proposed"],
    ["screened", "screened"],
  ] as const satisfies readonly (readonly [PatchLifecycleState, PatchLifecycleState])[])(
    "preserves %s when evidence is indeterminate",
    (current, expectedState) => {
      // Given
      const classification = "indeterminate"

      // When
      const result = projectLifecycle(current, classification)

      // Then
      expect(result).toEqual({ ok: true, state: expectedState })
    },
  )
})
