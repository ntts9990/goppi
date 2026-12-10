import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import type { EvalTrace } from "../contracts/trace.js"
import { EvalTraceSchema } from "../contracts/trace.js"

type ResourceSpan = EvalTrace["resourceSpans"][number]
type ScopeSpan = ResourceSpan["scopeSpans"][number]
type Span = ScopeSpan["spans"][number]
type Attribute = ResourceSpan["resource"]["attributes"][number]

export function calculateTraceDigest(traceInput: unknown): string {
  const trace = EvalTraceSchema.parse(traceInput)
  return calculateLengthPrefixedSha256([
    "goppi:eval-trace-digest:v1",
    canonicalJson(normalizeTrace(trace)),
  ])
}

function normalizeTrace(trace: EvalTrace): EvalTrace {
  return {
    schema: trace.schema,
    resourceSpans: trace.resourceSpans.map(normalizeResourceSpan).toSorted(compareResourceSpans),
  }
}

function normalizeResourceSpan(resourceSpan: ResourceSpan): ResourceSpan {
  return {
    resource: { attributes: resourceSpan.resource.attributes.toSorted(compareAttributes) },
    scopeSpans: resourceSpan.scopeSpans
      .map(normalizeScopeSpan)
      .toSorted((left, right) => compareKeys(canonicalJson(left), canonicalJson(right))),
  }
}

function normalizeScopeSpan(scopeSpan: ScopeSpan): ScopeSpan {
  return { spans: scopeSpan.spans.map(normalizeSpan).toSorted(compareSpans) }
}

function normalizeSpan(span: Span): Span {
  return {
    spanId: span.spanId,
    startTimeUnixNano: span.startTimeUnixNano,
    endTimeUnixNano: span.endTimeUnixNano,
    attributes: span.attributes.toSorted(compareAttributes),
  }
}

function compareResourceSpans(left: ResourceSpan, right: ResourceSpan): number {
  return compareKeys(requiredCaseId(left), requiredCaseId(right))
}

function requiredCaseId(resourceSpan: ResourceSpan): string {
  const values = resourceSpan.resource.attributes.flatMap((attribute) => {
    if (attribute.key === "eval.case_id" && "stringValue" in attribute.value) {
      return [attribute.value.stringValue]
    }
    return []
  })
  const value = values[0]
  if (values.length !== 1 || value === undefined) {
    throw new TypeError("trace resource span has invalid eval.case_id")
  }
  return value
}

function compareSpans(left: Span, right: Span): number {
  const start = compareNanos(left.startTimeUnixNano, right.startTimeUnixNano)
  if (start !== 0) {
    return start
  }
  const end = compareNanos(left.endTimeUnixNano, right.endTimeUnixNano)
  if (end !== 0) {
    return end
  }
  return compareKeys(left.spanId, right.spanId)
}

function compareNanos(left: string, right: string): number {
  const leftValue = BigInt(left)
  const rightValue = BigInt(right)
  if (leftValue < rightValue) {
    return -1
  }
  if (leftValue > rightValue) {
    return 1
  }
  return 0
}

function compareAttributes(left: Attribute, right: Attribute): number {
  const key = compareKeys(left.key, right.key)
  if (key !== 0) {
    return key
  }
  return compareKeys(canonicalJson(left.value), canonicalJson(right.value))
}

function compareKeys(left: string, right: string): number {
  if (left < right) {
    return -1
  }
  if (left > right) {
    return 1
  }
  return 0
}
