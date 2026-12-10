import { createHash } from "node:crypto"

import { normalizeSafeIdentifier } from "../binding/safe-identifier.js"
import type { PiTraceContext, PiUsage } from "./types.js"

type OutputAttribute = Readonly<{
  key: string
  value:
    | Readonly<{ stringValue: string }>
    | Readonly<{ intValue: string }>
    | Readonly<{ doubleValue: number }>
}>

export type OutputSpan = Readonly<{
  spanId: string
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: readonly OutputAttribute[]
}>

export type ActiveAssistant = Readonly<{ sequence: number; startTimeUnixNano: string }>
export type ActiveTool = Readonly<{
  sequence: number
  startTimeUnixNano: string
  toolName: string
}>

export function resourceAttributes(context: PiTraceContext): readonly OutputAttribute[] {
  return [
    stringAttribute("eval.case_id", context.case_id),
    stringAttribute("eval.run_id", context.run_id),
    stringAttribute("eval.agent.version", context.agent_digest),
    stringAttribute("eval.agent.manifest", JSON.stringify(context.harness_manifest)),
    stringAttribute("eval.config_hash", context.config_digest),
    stringAttribute("eval.split", context.split),
    stringAttribute("eval.variant_id", context.variant_id),
  ]
}

export function createAssistantSpan(
  runId: string,
  assistant: ActiveAssistant,
  endTimeUnixNano: string,
  provider: string,
  model: string,
  usage: PiUsage,
): OutputSpan {
  return {
    spanId: spanId(runId, "assistant", assistant.sequence),
    startTimeUnixNano: assistant.startTimeUnixNano,
    endTimeUnixNano,
    attributes: [
      stringAttribute("openinference.span.kind", "LLM"),
      stringAttribute("eval.step.id", `pi.assistant.${assistant.sequence}`),
      stringAttribute("llm.provider", normalizeSafeIdentifier(provider)),
      stringAttribute("llm.model_name", normalizeSafeIdentifier(model)),
      intAttribute("llm.token_count.prompt", usage.input),
      intAttribute("llm.token_count.completion", usage.output),
      intAttribute("llm.token_count.total", usage.totalTokens),
      intAttribute("gen_ai.usage.input_tokens", usage.input),
      intAttribute("gen_ai.usage.output_tokens", usage.output),
      intAttribute("gen_ai.usage.cache_read_tokens", usage.cacheRead),
      intAttribute("gen_ai.usage.cache_write_tokens", usage.cacheWrite),
      intAttribute("gen_ai.usage.total_tokens", usage.totalTokens),
      doubleAttribute("gen_ai.usage.cost.total", usage.cost.total),
    ],
  }
}

export function createToolSpan(
  runId: string,
  tool: ActiveTool,
  endTimeUnixNano: string,
  isError: boolean,
): OutputSpan {
  return {
    spanId: spanId(runId, "tool", tool.sequence),
    startTimeUnixNano: tool.startTimeUnixNano,
    endTimeUnixNano,
    attributes: [
      stringAttribute("openinference.span.kind", "TOOL"),
      stringAttribute("eval.step.id", `pi.tool.${tool.sequence}`),
      stringAttribute("tool.name", normalizeSafeIdentifier(tool.toolName)),
      stringAttribute("goppi.tool.status", isError ? "error" : "ok"),
    ],
  }
}

export function compareSpans(left: OutputSpan, right: OutputSpan): number {
  const leftTime = BigInt(left.startTimeUnixNano)
  const rightTime = BigInt(right.startTimeUnixNano)
  if (leftTime < rightTime) {
    return -1
  }
  if (leftTime > rightTime) {
    return 1
  }
  return left.spanId.localeCompare(right.spanId)
}

function spanId(sessionId: string, kind: string, sequence: number): string {
  return createHash("sha256")
    .update(`${sessionId}:${kind}:${sequence}`, "utf8")
    .digest("hex")
    .slice(0, 32)
}

function stringAttribute(key: string, stringValue: string): OutputAttribute {
  return { key, value: { stringValue } }
}

function intAttribute(key: string, value: number): OutputAttribute {
  return { key, value: { intValue: String(value) } }
}

function doubleAttribute(key: string, doubleValue: number): OutputAttribute {
  return { key, value: { doubleValue } }
}
