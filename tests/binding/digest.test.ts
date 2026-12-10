import { describe, expect, it } from "vitest"

import { calculateTraceDigest } from "../../src/index.js"
import { createTrace } from "../contracts/fixtures.js"
import { createBindingRequest } from "./fixtures.js"

describe("calculateTraceDigest", () => {
  it("ignores batch and attribute ordering without mutating the parsed trace", () => {
    // Given
    const trace = createBindingRequest({ caseIds: ["case-001", "case-002"] }).trace
    const before = JSON.stringify(trace)
    const permuted = {
      resourceSpans: [...trace.resourceSpans].reverse().map((resourceSpan) => ({
        scopeSpans: [...resourceSpan.scopeSpans].reverse().map((scopeSpan) => ({
          spans: [...scopeSpan.spans].reverse().map((span) => ({
            attributes: [...span.attributes].reverse(),
            endTimeUnixNano: span.endTimeUnixNano,
            spanId: span.spanId,
            startTimeUnixNano: span.startTimeUnixNano,
          })),
        })),
        resource: { attributes: [...resourceSpan.resource.attributes].reverse() },
      })),
      schema: "goppi.eval_trace.v1",
    }

    // When
    const originalDigest = calculateTraceDigest(trace)
    const permutedDigest = calculateTraceDigest(permuted)

    // Then
    expect(permutedDigest).toBe(originalDigest)
    expect(JSON.stringify(trace)).toBe(before)
  })

  it("changes when semantic span content or execution time changes", () => {
    // Given
    const trace = createTrace()
    const resourceSpan = trace.resourceSpans[0]
    if (resourceSpan === undefined) {
      throw new Error("fixture must provide a trace resource span")
    }
    const altered = {
      ...trace,
      resourceSpans: [
        {
          ...resourceSpan,
          scopeSpans: resourceSpan.scopeSpans.map((scopeSpan) => ({
            ...scopeSpan,
            spans: scopeSpan.spans.map((span) => ({ ...span, spanId: "span-altered" })),
          })),
        },
      ],
    }
    const retimed = {
      ...trace,
      resourceSpans: [
        {
          ...resourceSpan,
          scopeSpans: resourceSpan.scopeSpans.map((scopeSpan) => ({
            ...scopeSpan,
            spans: scopeSpan.spans.map((span) => ({ ...span, startTimeUnixNano: "999999" })),
          })),
        },
      ],
    }

    // When
    const originalDigest = calculateTraceDigest(trace)
    const alteredDigest = calculateTraceDigest(altered)
    const retimedDigest = calculateTraceDigest(retimed)

    // Then
    expect(alteredDigest).not.toBe(originalDigest)
    expect(retimedDigest).not.toBe(originalDigest)
  })
})
