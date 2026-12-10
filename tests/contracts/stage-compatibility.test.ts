import { describe, expect, it } from "vitest"

import { DecisionSchema, EvalTraceSchema } from "../../src/contracts/index.js"
import { createDecision, createTrace } from "./fixtures.js"

const v1Stages = ["same_batch", "held_in", "held_out", "sealed_test"] as const

describe("v1 trace and report stages", () => {
  it.each(v1Stages)("accepts %s as a trace stage", (stage) => {
    // Given
    const trace = traceWithStage(stage)

    // When
    const result = EvalTraceSchema.safeParse(trace)

    // Then
    expect(result.success).toBe(true)
  })

  it.each(v1Stages)("accepts %s as an indeterminate report stage", (stage) => {
    // Given
    const decision = {
      ...createDecision(),
      state: "indeterminate",
      stage,
      evidence: { ...createDecision().evidence, measurement_read: "not_measured" },
    }

    // When
    const result = DecisionSchema.safeParse(decision)

    // Then
    expect(result.success).toBe(true)
  })

  it("rejects a stage outside the four v1 values", () => {
    // Given
    const decision = {
      ...createDecision(),
      state: "indeterminate",
      stage: "future_stage",
      evidence: { ...createDecision().evidence, measurement_read: "not_measured" },
    }

    // When
    const result = DecisionSchema.safeParse(decision)

    // Then
    expect(result.success).toBe(false)
  })
})

function traceWithStage(stage: (typeof v1Stages)[number]) {
  const trace = createTrace()
  return {
    ...trace,
    resourceSpans: trace.resourceSpans.map((resourceSpan) => ({
      ...resourceSpan,
      resource: {
        ...resourceSpan.resource,
        attributes: resourceSpan.resource.attributes.map((attribute) => {
          if (attribute.key === "eval.split") {
            return { ...attribute, value: { stringValue: stage } }
          }
          return attribute
        }),
      },
    })),
  }
}
