import { createHash } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { validatedTaskWorldPiStdoutArrivals } from "./task-world-pi-stdout-arrivals.js"
import {
  TaskWorldGatewayExchangeReasonSchema,
  type TaskWorldTaskResult,
  TaskWorldTaskResultSchema,
  verifyTaskWorldTaskResult,
} from "./task-world-task-result.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
const Base64 = z.string()
const StdoutArrivals = z.array(z.tuple([z.number(), z.string()]))

const CandidateOutput = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("recorded"),
      stdout_base64: Base64,
      stderr_base64: Base64,
      stdout_arrivals: StdoutArrivals,
      arrivals: z.enum(["complete", "truncated"]),
      record_digest: Digest,
    })
    .strict(),
  z
    .object({
      state: z.literal("withheld"),
      reason: z.enum(["credential_detected", "scan_failed"]),
      record_digest: Digest,
    })
    .strict(),
  z.object({ state: z.literal("not_recorded") }).strict(),
  z.object({ state: z.literal("not_available") }).strict(),
  z.object({ state: z.literal("not_vouched") }).strict(),
  z.object({ state: z.literal("invalid") }).strict(),
])

const ExchangeSide = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("recorded"),
      base64: Base64.max(1024 * 1024),
      size_bytes: z.number().int().min(0),
      sha256: Digest,
    })
    .strict(),
  z
    .object({
      state: z.literal("withheld"),
      reason: z.literal("credential_detected"),
      sha256: Digest,
    })
    .strict(),
  z
    .object({
      state: z.literal("missing"),
      reason: TaskWorldGatewayExchangeReasonSchema,
    })
    .strict(),
])
const ExchangeEntry = z
  .object({
    request: z.number().int().min(1).max(100),
    request_side: ExchangeSide,
    response_side: ExchangeSide,
  })
  .strict()
const ExchangeEntries = z.array(ExchangeEntry).max(100)
const PrivateGatewayExchange = z.union([
  ...(["recorded", "partial", "withheld"] as const).map((state) =>
    z.object({ state: z.literal(state), slots: ExchangeEntries, record_digest: Digest }).strict(),
  ),
  z
    .object({
      state: z.literal("not_recorded"),
      slots: ExchangeEntries.optional(),
      record_digest: Digest.optional(),
    })
    .strict(),
  z
    .object({
      state: z.literal("unavailable"),
      reason: TaskWorldGatewayExchangeReasonSchema,
    })
    .strict(),
  z.object({ state: z.literal("invalid") }).strict(),
])

const PrivateResultObject = z
  .object({
    schema: z.literal("goppi.task_world_task_private_result.v1"),
    result: TaskWorldTaskResultSchema,
    private_trace: z
      .object({
        candidate_output: CandidateOutput,
        gateway_exchange: PrivateGatewayExchange,
      })
      .strict(),
    content_digest: Digest,
  })
  .strict()

/** Evaluator-only raw candidate output paired with the complete verified public task result. */
export const TaskWorldTaskPrivateResultSchema = PrivateResultObject.readonly()
export type TaskWorldTaskPrivateResult = z.infer<typeof TaskWorldTaskPrivateResultSchema>
export type TaskWorldTaskPrivateCandidateOutput = z.infer<typeof CandidateOutput>
export type TaskWorldTaskPrivateGatewayExchange = z.infer<typeof PrivateGatewayExchange>

export function sealTaskWorldTaskPrivateResult(
  input: Readonly<{
    result: TaskWorldTaskResult
    candidate_output: TaskWorldTaskPrivateCandidateOutput
    gateway_exchange?: TaskWorldTaskPrivateGatewayExchange
  }>,
): TaskWorldTaskPrivateResult {
  const payload = PrivateResultObject.omit({ content_digest: true }).parse({
    schema: "goppi.task_world_task_private_result.v1",
    result: input.result,
    private_trace: {
      candidate_output: input.candidate_output,
      gateway_exchange: input.gateway_exchange ?? { state: "not_recorded" },
    },
  })
  return verifyTaskWorldTaskPrivateResult({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-task-private-result:v1",
      canonicalJson(payload),
    ]),
  })
}

/** Verifies the embedded public result, private/public binding, raw bytes and arrival index. */
export function verifyTaskWorldTaskPrivateResult(input: unknown): TaskWorldTaskPrivateResult {
  const value = PrivateResultObject.parse(input)
  const result = verifyTaskWorldTaskResult(value.result)
  const { content_digest: actual, ...payload } = value
  if (
    actual !==
    calculateLengthPrefixedSha256([
      "goppi:task-world-task-private-result:v1",
      canonicalJson(payload),
    ])
  )
    throw new TypeError("TASK_WORLD_TASK_PRIVATE_RESULT_DIGEST_INVALID")

  const publicOutput = result.attempt_trace.candidate_output
  const privateOutput = value.private_trace.candidate_output
  if (privateOutput.state !== publicOutput.state)
    throw new TypeError("TASK_WORLD_TASK_PRIVATE_RESULT_INVALID")
  if (privateOutput.state === "recorded") {
    const stdout = canonicalBase64(privateOutput.stdout_base64)
    const stderr = canonicalBase64(privateOutput.stderr_base64)
    const arrivals = validatedTaskWorldPiStdoutArrivals(
      privateOutput.stdout_arrivals,
      privateOutput.arrivals,
      { maxOffset: stdout.byteLength, stdoutBytes: stdout.byteLength },
    )
    if (
      stdout.byteLength + stderr.byteLength !== publicOutput.size_bytes ||
      privateOutput.record_digest !== publicOutput.sha256 ||
      arrivals === null
    )
      throw new TypeError("TASK_WORLD_TASK_PRIVATE_RESULT_INVALID")
  } else if (
    privateOutput.state === "withheld" &&
    privateOutput.record_digest !== publicOutput.sha256
  )
    throw new TypeError("TASK_WORLD_TASK_PRIVATE_RESULT_INVALID")
  verifyPrivateGatewayExchange(
    value.private_trace.gateway_exchange,
    result.attempt_trace.gateway_exchange,
  )
  return value
}

function verifyPrivateGatewayExchange(
  exchange: TaskWorldTaskPrivateGatewayExchange,
  publicSlot: TaskWorldTaskResult["attempt_trace"]["gateway_exchange"],
): void {
  const invalid = (): never => {
    throw new TypeError("TASK_WORLD_TASK_PRIVATE_RESULT_INVALID")
  }
  if (exchange.state !== publicSlot.state) invalid()
  if (exchange.state === "invalid") return
  if (exchange.state === "unavailable") {
    if (exchange.reason !== publicSlot.reason_code) invalid()
    return
  }
  if (exchange.state === "not_recorded" && exchange.slots === undefined) {
    if (
      exchange.record_digest !== undefined ||
      (publicSlot.reason_code !== undefined && publicSlot.reason_code !== null)
    )
      invalid()
    return
  }
  if (
    exchange.slots === undefined ||
    (exchange.state === "not_recorded"
      ? exchange.record_digest !== undefined
      : exchange.record_digest === undefined)
  )
    throw new TypeError("TASK_WORLD_TASK_PRIVATE_RESULT_INVALID")
  const slots = exchange.slots
  let previous = 0
  let rawBytes = 0
  let recorded = 0
  let missing = 0
  let withheld = 0
  const reasons = new Set<string>()
  for (const entry of slots) {
    if (entry.request <= previous) invalid()
    previous = entry.request
    for (const side of [entry.request_side, entry.response_side]) {
      if (side.state === "recorded") {
        const bytes = canonicalBase64(side.base64)
        if (bytes.byteLength !== side.size_bytes || rawDigest(bytes) !== side.sha256) invalid()
        rawBytes += bytes.byteLength
        recorded += 1
        if (rawBytes > 512 * 1024) invalid()
      } else if (side.state === "withheld") {
        withheld += 1
        reasons.add(side.reason)
      } else {
        missing += 1
        reasons.add(side.reason)
      }
    }
  }
  const expectedState =
    withheld > 0
      ? "withheld"
      : recorded === 0
        ? "not_recorded"
        : missing > 0
          ? "partial"
          : "recorded"
  if (exchange.state !== expectedState) invalid()
  const expectedReason =
    [
      "exchange_budget_exceeded",
      "request_commit_failed",
      "response_commit_failed",
      "response_unavailable_after_recovery",
      "response_missing",
      "request_not_forwarded",
      "credential_detected",
      "gateway_not_started",
    ].find((reason) => reasons.has(reason)) ?? (slots.length === 0 ? "gateway_not_started" : null)
  if (
    (exchange.state !== "not_recorded" && exchange.record_digest !== publicSlot.sha256) ||
    (exchange.state === "not_recorded" && publicSlot.sha256 !== null) ||
    (exchange.state === "withheld"
      ? publicSlot.size_bytes !== null
      : exchange.state === "not_recorded"
        ? publicSlot.size_bytes !== null
        : publicSlot.size_bytes !== rawBytes) ||
    publicSlot.reason_code !== expectedReason
  )
    invalid()
}

function rawDigest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}

function canonicalBase64(value: string): Buffer {
  const bytes = Buffer.from(value, "base64")
  if (bytes.toString("base64") !== value)
    throw new TypeError("TASK_WORLD_TASK_PRIVATE_RESULT_INVALID")
  return bytes
}
