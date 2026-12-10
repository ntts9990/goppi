import { ZodError } from "zod"

import { adaptPiJson, PiTraceAdapterError } from "../adapters/pi-json.js"
import { PiCaptureEnvelopeSchema, PiTraceContextSchema } from "../adapters/types.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { createRunnerArtifacts } from "./artifacts.js"
import {
  calculateReplayEnvelopeDigest,
  createRecordedReplayEnvelope,
  createReplayAuthority,
  RecordedReplayEnvelopeSchema,
  type ReplayAuthority,
  verifyReplayEnvelopeAttestation,
} from "./replay-envelope.js"
import type { RunnerResult, RunnerStatus } from "./types.js"

type RecordedReplayResult = Extract<RunnerResult, Readonly<{ readonly classification: "success" }>>

type ReplayResultCapability = Readonly<{
  readonly authority: ReplayAuthority
  readonly contextSnapshot: string
  readonly trustedResult: RecordedReplayResult
}>

const replayResultCapabilities = new WeakMap<object, ReplayResultCapability>()

export {
  calculateReplayEnvelopeDigest,
  createRecordedReplayEnvelope,
  createReplayAuthority,
  type ReplayAuthority,
}

export function runRecordedReplay(
  input: Readonly<{
    readonly authority: ReplayAuthority
    readonly context: unknown
    readonly recording: unknown
  }>,
): RunnerResult {
  try {
    const context = PiTraceContextSchema.parse(input.context)
    const recording = RecordedReplayEnvelopeSchema.parse(input.recording)
    const captures = recording.captures.map((capture) => PiCaptureEnvelopeSchema.parse(capture))
    if (
      canonicalJson(recording.context) !== canonicalJson(context) ||
      recording.capture_digest !== calculateReplayEnvelopeDigest(recording.context, captures) ||
      !verifyReplayEnvelopeAttestation(
        input.authority,
        recording.capture_digest,
        recording.attestation,
      )
    ) {
      return { classification: "verifier", status: "replay_binding_failure" }
    }
    const trace = adaptPiJson(context, captures)
    const replayResult = {
      classification: "success",
      status: "completed",
      trace,
      ...createRunnerArtifacts("recorded_replay", context, captures, trace),
    } as const
    const trustedResult = deepFreeze(structuredClone(replayResult))
    const exposedResult = structuredClone(trustedResult)
    replayResultCapabilities.set(exposedResult, {
      authority: input.authority,
      contextSnapshot: canonicalJson(context),
      trustedResult,
    })
    return exposedResult
  } catch (error) {
    if (error instanceof PiTraceAdapterError || error instanceof ZodError) {
      return { classification: "verifier", status: "malformed_agent_stream" }
    }
    throw error
  }
}

export function runTrustedFixtureReplay(
  input: Readonly<{
    readonly authority: ReplayAuthority
    readonly context: unknown
    readonly output: unknown
  }>,
): RunnerResult {
  const output = parseTrustedFixtureRunnerOutput(input.output)
  if (output === undefined) {
    return { classification: "verifier", status: "replay_binding_failure" }
  }
  if (output.classification !== "success") return output
  return runRecordedReplay({
    authority: input.authority,
    context: input.context,
    recording: createRecordedReplayEnvelope(input.authority, input.context, output.captures),
  })
}

export function consumeRecordedReplayResult(
  result: RunnerResult,
  context: unknown,
  authority: ReplayAuthority,
): RecordedReplayResult | undefined {
  const capability = replayResultCapabilities.get(result)
  if (capability === undefined) return undefined
  replayResultCapabilities.delete(result)
  try {
    if (capability.authority !== authority) return undefined
    if (capability.contextSnapshot !== canonicalJson(context)) return undefined
    return capability.trustedResult
  } catch {
    return undefined
  }
}

function deepFreeze<T extends object>(value: T): T {
  Object.freeze(value)
  for (const nested of Object.values(value)) {
    if (nested !== null && typeof nested === "object") deepFreeze(nested)
  }
  return value
}

type TrustedFixtureRunnerOutput =
  | Readonly<{ readonly classification: "success"; readonly captures: readonly unknown[] }>
  | Extract<RunnerResult, { readonly classification: "infrastructure" | "verifier" }>

function parseTrustedFixtureRunnerOutput(value: unknown): TrustedFixtureRunnerOutput | undefined {
  let snapshot: unknown
  try {
    snapshot = structuredClone(value)
  } catch {
    return undefined
  }
  if (typeof snapshot !== "object" || snapshot === null || !("classification" in snapshot)) {
    return undefined
  }
  if (snapshot.classification === "success") {
    return "captures" in snapshot &&
      Array.isArray(snapshot.captures) &&
      snapshot.captures.length > 0 &&
      snapshot.captures.every((capture) => PiCaptureEnvelopeSchema.safeParse(capture).success)
      ? { classification: "success", captures: snapshot.captures }
      : undefined
  }
  if (
    (snapshot.classification === "infrastructure" || snapshot.classification === "verifier") &&
    "status" in snapshot &&
    isRunnerFailureStatus(snapshot.status)
  ) {
    return { classification: snapshot.classification, status: snapshot.status }
  }
  return undefined
}

function isRunnerFailureStatus(value: unknown): value is Exclude<RunnerStatus, "completed"> {
  return (
    value === "agent_unavailable" ||
    value === "infrastructure_timeout" ||
    value === "infrastructure_failure" ||
    value === "malformed_agent_stream" ||
    value === "replay_binding_failure"
  )
}
