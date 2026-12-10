import { describe, expect, it } from "vitest"

import { EvalTraceSchema } from "../../src/contracts/index.js"
import { createTrace, DIGEST_A, resourceAttributes } from "./fixtures.js"

describe("EvalTraceSchema", () => {
  it("accepts an OTLP trace when all case identity attributes are present", () => {
    // Given
    const trace = createTrace()

    // When
    const result = EvalTraceSchema.safeParse(trace)

    // Then
    expect(result.success).toBe(true)
  })

  it("rejects a trace when the config hash is missing", () => {
    // Given
    const trace = createTrace(resourceAttributes.filter(({ key }) => key !== "eval.config_hash"))

    // When
    const result = EvalTraceSchema.safeParse(trace)

    // Then
    expect(result.success).toBe(false)
  })

  it("rejects a trace when the run identity is missing", () => {
    const trace = createTrace(resourceAttributes.filter(({ key }) => key !== "eval.run_id"))

    expect(EvalTraceSchema.safeParse(trace).success).toBe(false)
  })

  it("rejects a trace when the harness manifest is not the seven-component map", () => {
    // Given
    const attributes = resourceAttributes.map((attribute) =>
      attribute.key === "eval.agent.manifest"
        ? { key: attribute.key, value: { stringValue: JSON.stringify({ skills: "bad" }) } }
        : attribute,
    )
    const trace = createTrace(attributes)

    // When
    const result = EvalTraceSchema.safeParse(trace)

    // Then
    expect(result.success).toBe(false)
  })

  it("rejects duplicate case identifiers across resource span blocks", () => {
    // Given
    const trace = createTrace()
    const duplicate = { ...trace, resourceSpans: [...trace.resourceSpans, ...trace.resourceSpans] }

    // When
    const result = EvalTraceSchema.safeParse(duplicate)

    // Then
    expect(result.success).toBe(false)
  })

  it("rejects an ambiguous duplicate identity attribute", () => {
    // Given
    const trace = createTrace([
      ...resourceAttributes,
      { key: "eval.case_id", value: { stringValue: "case-002" } },
    ])

    // When
    const result = EvalTraceSchema.safeParse(trace)

    // Then
    expect(result.success).toBe(false)
  })

  it("requires digest-shaped agent and configuration versions", () => {
    // Given
    const trace = createTrace(
      resourceAttributes.map((attribute) =>
        attribute.key === "eval.agent.version"
          ? { key: attribute.key, value: { stringValue: "latest" } }
          : attribute.key === "eval.config_hash"
            ? { key: attribute.key, value: { stringValue: DIGEST_A.slice(7) } }
            : attribute,
      ),
    )

    // When
    const result = EvalTraceSchema.safeParse(trace)

    // Then
    expect(result.success).toBe(false)
  })

  it("accepts standard OTLP value kinds on non-identity attributes", () => {
    // Given
    const trace = createTrace()
    const compatible = {
      ...trace,
      resourceSpans: trace.resourceSpans.map((resourceSpan) => ({
        ...resourceSpan,
        scopeSpans: resourceSpan.scopeSpans.map((scopeSpan) => ({
          ...scopeSpan,
          spans: scopeSpan.spans.map((span) => ({
            ...span,
            attributes: [
              ...span.attributes,
              { key: "eval.cached", value: { boolValue: false } },
              { key: "eval.score", value: { doubleValue: 0.5 } },
              { key: "eval.token_delta", value: { intValue: "-1" } },
              {
                key: "eval.labels",
                value: { arrayValue: { values: [{ stringValue: "safe" }] } },
              },
            ],
          })),
        })),
      })),
    }

    // When
    const result = EvalTraceSchema.safeParse(compatible)

    // Then
    expect(result.success).toBe(true)
  })

  it("rejects a span whose end precedes its start", () => {
    // Given
    const trace = createTrace()
    const reversed = {
      ...trace,
      resourceSpans: trace.resourceSpans.map((resourceSpan) => ({
        ...resourceSpan,
        scopeSpans: resourceSpan.scopeSpans.map((scopeSpan) => ({
          ...scopeSpan,
          spans: scopeSpan.spans.map((span) => ({
            ...span,
            startTimeUnixNano: "2000000",
            endTimeUnixNano: "1000000",
          })),
        })),
      })),
    }

    // When
    const result = EvalTraceSchema.safeParse(reversed)

    // Then
    expect(result.success).toBe(false)
  })

  it("rejects duplicate span identifiers", () => {
    // Given
    const trace = createTrace()
    const duplicate = {
      ...trace,
      resourceSpans: trace.resourceSpans.map((resourceSpan) => ({
        ...resourceSpan,
        scopeSpans: resourceSpan.scopeSpans.map((scopeSpan) => ({
          ...scopeSpan,
          spans: [...scopeSpan.spans, ...scopeSpan.spans],
        })),
      })),
    }

    // When
    const result = EvalTraceSchema.safeParse(duplicate)

    // Then
    expect(result.success).toBe(false)
  })
})
