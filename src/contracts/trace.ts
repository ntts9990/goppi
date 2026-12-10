import { z } from "zod"

import { DigestSchema, isHarnessManifestJson } from "./common.js"
import { TraceReportStageSchema } from "./stage.js"

type AttributeValue =
  | Readonly<{ stringValue: string }>
  | Readonly<{ boolValue: boolean }>
  | Readonly<{ intValue: string }>
  | Readonly<{ doubleValue: number }>
  | Readonly<{ bytesValue: string }>
  | Readonly<{ arrayValue: Readonly<{ values: readonly AttributeValue[] }> }>
  | Readonly<{ kvlistValue: Readonly<{ values: readonly Attribute[] }> }>

type Attribute = Readonly<{ key: string; value: AttributeValue }>

const AttributeValueSchema: z.ZodType<AttributeValue> = z.lazy(() =>
  z.union([
    z.object({ stringValue: z.string() }).strict().readonly(),
    z.object({ boolValue: z.boolean() }).strict().readonly(),
    z
      .object({ intValue: z.string().regex(/^-?\d+$/) })
      .strict()
      .readonly(),
    z.object({ doubleValue: z.number().finite() }).strict().readonly(),
    z.object({ bytesValue: z.string() }).strict().readonly(),
    z
      .object({
        arrayValue: z.object({ values: z.array(AttributeValueSchema).readonly() }).strict(),
      })
      .strict()
      .readonly(),
    z
      .object({ kvlistValue: z.object({ values: z.array(AttributeSchema).readonly() }).strict() })
      .strict()
      .readonly(),
  ]),
)

const AttributeSchema: z.ZodType<Attribute> = z.lazy(() =>
  z
    .object({
      key: z.string().min(1),
      value: AttributeValueSchema,
    })
    .strict()
    .readonly(),
)

const SpanSchema = z
  .object({
    spanId: z.string().min(1),
    startTimeUnixNano: z.string().regex(/^\d+$/),
    endTimeUnixNano: z.string().regex(/^\d+$/),
    attributes: z.array(AttributeSchema).min(1).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((span, context) => {
    requireStringAttribute(span.attributes, "openinference.span.kind", context)
    requireStringAttribute(span.attributes, "eval.step.id", context)
    if (BigInt(span.endTimeUnixNano) < BigInt(span.startTimeUnixNano)) {
      context.addIssue({ code: "custom", message: "span end must not precede start" })
    }
  })

const ScopeSpanSchema = z
  .object({
    spans: z.array(SpanSchema).min(1).readonly(),
  })
  .strict()
  .readonly()

const ResourceSpanSchema = z
  .object({
    resource: z
      .object({
        attributes: z.array(AttributeSchema).min(1).readonly(),
      })
      .strict()
      .readonly(),
    scopeSpans: z.array(ScopeSpanSchema).min(1).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((resourceSpan, context) => {
    const attributes = resourceSpan.resource.attributes
    requireStringAttribute(attributes, "eval.case_id", context, z.string().min(1))
    requireStringAttribute(attributes, "eval.run_id", context, z.string().min(1))
    requireStringAttribute(attributes, "eval.agent.version", context, DigestSchema)
    requireManifestAttribute(attributes, context)
    requireStringAttribute(attributes, "eval.config_hash", context, DigestSchema)
    requireStringAttribute(attributes, "eval.split", context, TraceReportStageSchema)
    requireStringAttribute(attributes, "eval.variant_id", context, z.string().min(1))
  })

export const EvalTraceSchema = z
  .object({
    schema: z.literal("goppi.eval_trace.v1"),
    resourceSpans: z.array(ResourceSpanSchema).min(1).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((trace, context) => {
    const caseIds = new Set<string>()
    const spanIds = new Set<string>()
    for (const resourceSpan of trace.resourceSpans) {
      const caseId = getStringAttribute(resourceSpan.resource.attributes, "eval.case_id")
      if (caseId === undefined) {
        continue
      }
      if (caseIds.has(caseId)) {
        context.addIssue({
          code: "custom",
          message: `duplicate eval.case_id: ${caseId}`,
          path: ["resourceSpans"],
        })
      }
      caseIds.add(caseId)
      for (const scopeSpan of resourceSpan.scopeSpans) {
        for (const span of scopeSpan.spans) {
          if (spanIds.has(span.spanId)) {
            context.addIssue({
              code: "custom",
              message: `duplicate spanId: ${span.spanId}`,
              path: ["resourceSpans"],
            })
          }
          spanIds.add(span.spanId)
        }
      }
    }
  })

export type EvalTrace = z.infer<typeof EvalTraceSchema>

function requireStringAttribute(
  attributes: readonly Attribute[],
  key: string,
  context: z.RefinementCtx,
  schema: z.ZodType<string> = z.string().min(1),
): void {
  const values = getStringAttributes(attributes, key)
  if (values.length === 1 && schema.safeParse(values[0]).success) {
    return
  }
  context.addIssue({ code: "custom", message: `invalid or ambiguous ${key}` })
}

function requireManifestAttribute(
  attributes: readonly Attribute[],
  context: z.RefinementCtx,
): void {
  const manifests = getStringAttributes(attributes, "eval.agent.manifest")
  if (manifests.length === 1 && manifests[0] !== undefined && isHarnessManifestJson(manifests[0])) {
    return
  }
  context.addIssue({ code: "custom", message: "invalid eval.agent.manifest" })
}

function getStringAttribute(attributes: readonly Attribute[], key: string): string | undefined {
  return getStringAttributes(attributes, key)[0]
}

function getStringAttributes(attributes: readonly Attribute[], key: string): readonly string[] {
  const values: string[] = []
  for (const attribute of attributes) {
    if (attribute.key === key && "stringValue" in attribute.value) {
      values.push(attribute.value.stringValue)
    }
  }
  return values
}
