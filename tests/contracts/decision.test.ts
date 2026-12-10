import { describe, expect, it } from "vitest"

import {
  canTransition,
  DecisionSchema,
  type PatchState,
  PatchStateSchema,
} from "../../src/contracts/index.js"
import { createDecision } from "./fixtures.js"

type DecisionInvariantScenario = readonly [
  label: string,
  createCandidate: () => unknown,
  expectedValid: boolean,
]

const decisionInvariantScenarios = [
  ["accepts confirmation only when held-out evidence passes", () => createDecision(), true],
  [
    "rejects confirmation when evidence is not measured",
    () => {
      const decision = createDecision()
      return {
        ...decision,
        evidence: { ...decision.evidence, measurement_read: "not_measured" },
      }
    },
    false,
  ],
  [
    "rejects confirmation when a hard failure exists",
    () => {
      const decision = createDecision()
      return {
        ...decision,
        evidence: { ...decision.evidence, hard_failures: ["write_outside_harness"] },
      }
    },
    false,
  ],
  [
    "rejects confirmation outside held-out evidence",
    () => ({ ...createDecision(), stage: "held_in" }),
    false,
  ],
  [
    "rejects confirmation with a warning measurement",
    () => {
      const decision = createDecision()
      return { ...decision, evidence: { ...decision.evidence, measurement_read: "warn" } }
    },
    false,
  ],
  [
    "rejects confirmation with a failing measurement",
    () => {
      const decision = createDecision()
      return { ...decision, evidence: { ...decision.evidence, measurement_read: "fail" } }
    },
    false,
  ],
  [
    "accepts indeterminate as the result of missing measurement",
    () => {
      const decision = createDecision()
      return {
        ...decision,
        state: "indeterminate",
        evidence: { ...decision.evidence, measurement_read: "not_measured" },
      }
    },
    true,
  ],
  [
    "rejects a non-indeterminate result when measurement is missing",
    () => {
      const decision = createDecision()
      return {
        ...decision,
        state: "screened",
        evidence: { ...decision.evidence, measurement_read: "not_measured" },
      }
    },
    false,
  ],
  [
    "requires rejection when a hard failure is present",
    () => {
      const decision = createDecision()
      return {
        ...decision,
        state: "rejected",
        evidence: { ...decision.evidence, hard_failures: ["write_outside_harness"] },
      }
    },
    true,
  ],
  [
    "lets a hard failure override an unmeasured statistical result",
    () => {
      const decision = createDecision()
      return {
        ...decision,
        state: "rejected",
        evidence: {
          ...decision.evidence,
          measurement_read: "not_measured",
          hard_failures: ["write_outside_harness"],
        },
      }
    },
    true,
  ],
  [
    "rejects an indeterminate result when a hard failure exists",
    () => {
      const decision = createDecision()
      return {
        ...decision,
        state: "indeterminate",
        evidence: {
          ...decision.evidence,
          hard_failures: ["write_outside_harness"],
        },
      }
    },
    false,
  ],
  [
    "rejects a state change that is not in the lifecycle",
    () => ({ ...createDecision(), from_state: "confirmed", state: "screened" }),
    false,
  ],
] as const satisfies readonly DecisionInvariantScenario[]

describe("DecisionSchema", () => {
  it.each(decisionInvariantScenarios)("%s", (_label, createCandidate, expectedValid) => {
    // Given
    const candidate = createCandidate()

    // When
    const result = DecisionSchema.safeParse(candidate)

    // Then
    expect(result.success).toBe(expectedValid)
  })
})

describe("canTransition", () => {
  it("keeps the exact v1 patch-state vocabulary", () => {
    // Given
    const expectedStates = [
      "proposed",
      "screened",
      "confirmed",
      "indeterminate",
      "rejected",
      "revert_candidate",
    ]

    // When
    const states = PatchStateSchema.options

    // Then
    expect(states).toEqual(expectedStates)
  })

  it.each([
    ["proposed", "proposed", false],
    ["proposed", "screened", true],
    ["proposed", "confirmed", false],
    ["proposed", "indeterminate", true],
    ["proposed", "rejected", true],
    ["proposed", "revert_candidate", false],
    ["screened", "proposed", false],
    ["screened", "screened", false],
    ["screened", "confirmed", true],
    ["screened", "indeterminate", true],
    ["screened", "rejected", true],
    ["screened", "revert_candidate", false],
    ["confirmed", "proposed", false],
    ["confirmed", "screened", false],
    ["confirmed", "confirmed", false],
    ["confirmed", "indeterminate", false],
    ["confirmed", "rejected", false],
    ["confirmed", "revert_candidate", true],
    ["indeterminate", "proposed", false],
    ["indeterminate", "screened", true],
    ["indeterminate", "confirmed", false],
    ["indeterminate", "indeterminate", false],
    ["indeterminate", "rejected", true],
    ["indeterminate", "revert_candidate", false],
    ["rejected", "proposed", false],
    ["rejected", "screened", false],
    ["rejected", "confirmed", false],
    ["rejected", "indeterminate", false],
    ["rejected", "rejected", false],
    ["rejected", "revert_candidate", false],
    ["revert_candidate", "proposed", false],
    ["revert_candidate", "screened", false],
    ["revert_candidate", "confirmed", false],
    ["revert_candidate", "indeterminate", false],
    ["revert_candidate", "rejected", true],
    ["revert_candidate", "revert_candidate", false],
  ] satisfies readonly (readonly [PatchState, PatchState, boolean])[])(
    "permits %s → %s: %s",
    (from, to, expected) => {
      // Given
      const current = from

      // When
      const allowed = canTransition(current, to)

      // Then
      expect(allowed).toBe(expected)
    },
  )
})
