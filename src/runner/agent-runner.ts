import { z } from "zod"

import { isSecretShapedValue } from "../binding/safe-identifier.js"
import { DigestSchema, HarnessManifestSchema } from "../contracts/common.js"
import type { ProviderError } from "../contracts/provider-error.js"
import type {
  ResponseModelRecord,
  SelectedModel,
  SelectedModelRecord,
} from "../contracts/response-model.js"
import { TraceReportStageSchema } from "../contracts/stage.js"
import type { EvalTrace } from "../contracts/trace.js"
import type { RunnerReport } from "./runner-report.js"

export const AgentRunnerTraceContextSchema = z
  .object({
    case_id: z.string().min(1),
    variant_id: z.string().min(1),
    split: TraceReportStageSchema,
    run_id: z.string().min(1),
    config_digest: DigestSchema,
    agent_digest: DigestSchema,
    harness_manifest: HarnessManifestSchema,
  })
  .strict()
  .readonly()

export type AgentRunnerTraceContext = z.infer<typeof AgentRunnerTraceContextSchema>

export type AgentRunnerControllerCause = "agent_budget"

export type AgentRunnerUsage = Readonly<{
  inputTokens: number
  outputTokens: number
  totalTokens: number
  reportedCostUsd: number
  cacheTokens: Readonly<{ read: number; write: number }>
  /** The completed assistant messages that these totals add up. */
  completedMessages?: number
  /** False when a completed message carries no token usage, so the totals are a lower bound. */
  tokensReported?: boolean
  /** True when the provider reported the billed cost of every completed message. */
  costFromProvider?: boolean
  /** Other model names in these messages; absent when the runner cannot report them. */
  responseModel?: ResponseModelRecord
  /** Models that Pi named in these messages; absent when the runner cannot report them. */
  selectedModel?: SelectedModelRecord
  /** Absent when no message was completed, or when the runner says nothing. */
  answerEnd?: AgentRunnerAnswerEnd
  /** The images in the input messages; absent when there was none, or when the runner cannot tell. */
  images?: AgentRunnerImages
}>

/** The images that the agent put into the messages of an attempt. */
export type AgentRunnerImages = Readonly<{
  count: number
  /**
   * Images that the read tool of Pi marked as not supported by the model, without the images from
   * before a change of the model: Pi sends the complete conversation again, so the new model can get them.
   */
  unsupported: number
  /** The model accepted images at some time, or its name changed. Absent when there is no sign of it. */
  modelChanged?: true
  /**
   * The model of the first response, as Pi requested it. An extension can select another model than the
   * plan before the first request. Absent when Pi names none.
   */
  firstModel?: Readonly<{ provider: string; model: string }>
  /** Images that the read tool of Pi made smaller or compressed again. */
  resized: number
}>

/** How the last model message of an attempt ended. */
export type AgentRunnerAnswerEnd = Readonly<{
  /**
   * `cut`: the provider stopped it at a limit (finish reason `length`), also in the middle of a tool
   * call. `other`: it was not an answer, because it called a tool or the provider ended it with an error.
   */
  last: "answer" | "cut" | "other"
  /** The output tokens of this message; `null` when the provider did not report them all. */
  outputTokens: number | null
  /** All messages of the attempt that the provider cut, with this one. */
  cutResponses: number
}>

export type AgentRunnerTransportFailure = Readonly<{
  providerError: ProviderError
  completedAssistantMessages: 0
}>

export type AgentRunnerProviderOutage = Readonly<{
  providerError: ProviderError
  completedAssistantMessages: number
}>

export type AgentRunnerFailureDiagnostic =
  | Readonly<{
      kind: "unsupported"
      reason: "effective_tools_missing" | "effective_tools_nonempty" | "tool_use_observed"
    }>
  | Readonly<{
      kind: "unknown"
      reason: "terminal_result_missing" | "usage_missing" | "output_tokens_missing"
    }>
  | Readonly<{ kind: "runner_error"; reason: string }>
  /** The runner itself said that the agent used up a limit of the case or gave no answer. */
  | Readonly<{ kind: "agent_end"; reason: string }>

export type AgentRunnerFailureDisposition =
  | "infra"
  | "agent_budget"
  | "agent_timeout"
  | "agent_transport"
  | "no_answer"
  | "answer_byte_limit"
  | "malformed"

export type AgentRunnerResult =
  | Readonly<{
      disposition: "completed"
      trace: EvalTrace
      answer: string
      usage: AgentRunnerUsage
    }>
  | Readonly<{
      disposition: "agent_transport"
      transport: AgentRunnerTransportFailure
    }>
  | Readonly<{
      disposition: Exclude<AgentRunnerFailureDisposition, "agent_transport">
      providerOutage?: AgentRunnerProviderOutage
      diagnostic?: AgentRunnerFailureDiagnostic
    }>

export const AGENT_RUNNER_OUTPUT_REJECTION_REASONS = [
  "not_utf8",
  "not_json",
  "event_schema",
  "event_sequence",
  "stream_unfinished",
  "empty_trace",
] as const

/** The reasons found only once the whole stream is read, whose `line` counts the lines read. */
export const AGENT_RUNNER_STREAM_END_REJECTIONS: ReadonlySet<AgentRunnerOutputRejection["reason"]> =
  new Set(["stream_unfinished", "empty_trace"])

/**
 * Why goppi's reader refused a runner's stdout, kept with the attempt so that a stream ended as
 * `infra` says what was refused: a fixed reason; the 1-based line of stdout it refused, or for a
 * reason found at the end of the stream (`AGENT_RUNNER_STREAM_END_REJECTIONS`), the number of lines
 * read; and, only for a field the event schema refused, that field's path
 * (`outputRejectionField`). Of the stream's own text, only such a path's identifiers can be kept;
 * never a value.
 */
export type AgentRunnerOutputRejection = Readonly<{
  reason: (typeof AGENT_RUNNER_OUTPUT_REJECTION_REASONS)[number]
  line: number
  field?: string
}>

const FIELD_SEGMENT = "[A-Za-z_$][A-Za-z0-9_$]{0,63}"
const FIELD_INDEX = String.raw`\[(?:0|[1-9][0-9]{0,15})\]`
const FIELD_PATH = new RegExp(
  `^(?:${FIELD_SEGMENT}|\\*|${FIELD_INDEX})(?:\\.(?:${FIELD_SEGMENT}|\\*)|${FIELD_INDEX}){0,15}$`,
  "u",
)
const FIELD_IDENTIFIER = new RegExp(`^${FIELD_SEGMENT}$`, "u")

/**
 * A refused field's path from a schema issue's path: identifiers joined by dots and indexes in
 * brackets, at most 16 segments. A key that is not an identifier of at most 64 characters, or that
 * starts like a secret's value (`isSecretShapedValue`), becomes `*`, and no value is ever kept.
 * Callers record it only after the credential scan has cleared the stream it came from.
 *
 * A key that merely names a secret-like thing, such as `totalTokens`, stays: the path must name a
 * usage field Pi added or renamed, which is the drift these refusals exist to show. A live
 * command's field paths (`application/live-execution/command.ts`) fall back to the spec's root
 * instead, since they name the caller's own spec; a refusal is named through keys the stream
 * chose, so only the unsafe segment is masked and the rest of the position stays.
 */
export function outputRejectionField(path: readonly PropertyKey[]): string | undefined {
  const field = path
    .slice(0, 16)
    .map((segment, index) =>
      typeof segment === "number" && Number.isSafeInteger(segment) && segment >= 0
        ? `[${segment}]`
        : `${index === 0 ? "" : "."}${typeof segment === "string" && keptKey(segment) ? segment : "*"}`,
    )
    .join("")
  return field === "" ? undefined : field
}

function keptKey(segment: string): boolean {
  return FIELD_IDENTIFIER.test(segment) && !isSecretShapedValue(segment)
}

/** Whether a recorded field path is one `outputRejectionField` can produce. */
export function isOutputRejectionField(value: string): boolean {
  return FIELD_PATH.test(value) && !value.split(/[.[\]]/u).some(isSecretShapedValue)
}

/**
 * Whether recorded values name a rejection a reader can make: a known reason; a line it can name,
 * from 1 for a refused line and from 0 for the lines read; and a field only for the event schema.
 */
export function isOutputRejection(
  value: Readonly<{ reason: string; line: number; field?: string }>,
): boolean {
  return (
    (AGENT_RUNNER_OUTPUT_REJECTION_REASONS as readonly string[]).includes(value.reason) &&
    Number.isSafeInteger(value.line) &&
    value.line >=
      ((AGENT_RUNNER_STREAM_END_REJECTIONS as ReadonlySet<string>).has(value.reason) ? 0 : 1) &&
    (value.field === undefined ||
      (value.reason === "event_schema" && isOutputRejectionField(value.field)))
  )
}

/**
 * Captured runner state is deliberately opaque to the application. Only the adapter that
 * produced it may interpret its event format, lifecycle, or provider usage representation;
 * `rejection` is the adapter's own account of a `malformed` stream.
 */
export type AgentRunnerCapture = Readonly<{
  captures: unknown
  controllerCause?: AgentRunnerControllerCause
  malformed: boolean
  rejection?: AgentRunnerOutputRejection
  turnStarts: number
  /**
   * Set only when the runner had printed its first request in full without a line error, with
   * text-only message content (no image or other non-text block), and with no completed answer:
   * the UTF-8 bytes of the printed messages. No other request of the attempt can have been sent.
   */
  onlyOpenRequestBytes?: number
}>

export type AgentRunnerCaptureController = Readonly<{
  onStdoutChunk: (chunk: Uint8Array, observedAtUnixNano: string) => void
  finish: () => AgentRunnerCapture
}>

/**
 * Who ended the runner process: `succeeded` and `failed` are its own end, with exit code 0 or with
 * another code or a signal. `stopped` is Goppi's doing, so a missing event tells nothing about the
 * runner.
 */
export type RunnerProcessEnd = Readonly<
  | { kind: "succeeded" | "stopped" }
  | { kind: "failed"; exitCode: number }
  | { kind: "failed"; signal: string }
>

export type AgentRunnerAdapter = Readonly<{
  profile: string
  createCaptureController: (input: {
    maxSteps: number
    abortController: AbortController
    /** As in `report`. */
    hasOutcome?: boolean
    /**
     * When set, abort the attempt on the first assistant `message_end` whose raw provider or model
     * differs from this planned selection, after keeping that message in the capture.
     */
    stopOnOtherModel?: SelectedModel
  }) => AgentRunnerCaptureController
  parse: (input: {
    context: unknown
    instruction: string
    capture: AgentRunnerCapture
    answerLimitBytes?: number
  }) => AgentRunnerResult
  estimateCompletedUsage: (capture: AgentRunnerCapture) => AgentRunnerUsage | undefined
  /**
   * The models that Pi named in any assistant `message_end` of the attempt, including attempts
   * that stopped or failed without completed usage. Compares raw names against `plan` when given.
   */
  selectedModel?: (
    capture: AgentRunnerCapture,
    plan?: SelectedModel,
  ) => SelectedModelRecord | undefined
  /**
   * What the runner said about itself, for a runner whose installed version Goppi does not ship.
   */
  report?: (input: {
    context: unknown
    capture: AgentRunnerCapture
    end: RunnerProcessEnd
    /**
     * The error output, or null when it is not UTF-8. It can contain a key, so a runner only
     * compares it with sentences that it knows. No part of it goes into the report.
     */
    errorOutput: string | null
    /** An earlier attempt of the run has an outcome that counts, so a stop can cost a result. */
    hasOutcome?: boolean
  }) => RunnerReport
}>
