import { ZodError, z } from "zod"

import { type ExternalVerifierOutcome, ExternalVerifierOutcomeSchema } from "../binding/types.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import {
  type RunnerVerificationObservationV1,
  RunnerVerificationObservationV1Schema,
} from "../contracts/runner-verification-observation.js"
import {
  calculateVerifierLogicDigest,
  type LocalVerifierOutcome,
} from "../evalset/private-explore-contracts.js"
import { type FinalVerifierExpectedV2, FinalVerifierExpectedV2Schema } from "./final-expected.js"
import type { VerifierMaterial } from "./protocol.js"
import {
  responseIdentityMatches,
  type VerifierResponseV2,
  VerifierResponseV2Schema,
} from "./response.js"

const VERIFIER_FIELD_LIMIT_BYTES = 1_048_576
const VERIFIER_STDIN_LIMIT_BYTES = 1_048_576
const VERIFIER_ANSWER_DIGEST_DOMAIN = "goppi:verifier-assistant-output:v1"
const VERIFIER_INSTRUCTION_DIGEST_DOMAIN = "goppi:verifier-task-instruction:v1"

const VerifierRequestV2Schema = z
  .object({
    schema: z.literal("goppi.verifier_request.v2"),
    expected: ExternalVerifierOutcomeSchema.unwrap()
      .omit({ outcome: true })
      .extend({ verifier_runtime_digest: DigestSchema })
      .strict()
      .readonly(),
    task: z.object({ instruction: z.string(), assistant_output: z.string() }).strict().readonly(),
    material: z.object({ instruction: z.string(), verifierBody: z.string() }).strict().readonly(),
  })
  .strict()
  .readonly()

const FinalVerifierRequestV2Schema = z
  .object({
    schema: z.literal("goppi.verifier_request.v2"),
    expected: FinalVerifierExpectedV2Schema,
    task: z.object({ instruction: z.string(), assistant_output: z.string() }).strict().readonly(),
    material: z.object({ instruction: z.string(), verifierBody: z.string() }).strict().readonly(),
  })
  .strict()
  .readonly()

/** Commit to the exact JS answer string, including distinct escaped surrogate code units. */
export function calculateLocalVerifierAnswerCommitment(answer: string) {
  return {
    answer_digest: calculateLengthPrefixedSha256([
      VERIFIER_ANSWER_DIGEST_DOMAIN,
      canonicalJson(answer),
    ]),
    answer_utf8_bytes: Buffer.byteLength(answer, "utf8"),
  } as const
}

/** Compare private task text without returning it from the inspector. */
export function calculateLocalVerifierInstructionDigest(instruction: string): string {
  return calculateLengthPrefixedSha256([
    VERIFIER_INSTRUCTION_DIGEST_DOMAIN,
    canonicalJson(instruction),
  ])
}

/** Inspect the canonical request actually supplied to the local verifier. */
export function inspectLocalVerifierRequestV2(
  stdinContent: string,
  verifierOutcome: LocalVerifierOutcome,
) {
  return inspectVerifierRequest(stdinContent, VerifierRequestV2Schema, verifierOutcome)
}

/** Inspect a canonical T-only request without returning its private task or verifier material. */
export function inspectFinalVerifierRequestV2(stdinContent: string) {
  return inspectVerifierRequest(stdinContent, FinalVerifierRequestV2Schema, "binary")
}

export type DockerVerifierExpectedV2 = ExternalVerifierOutcome &
  Readonly<{ readonly verifier_runtime_digest: string }>

export type DockerVerifierRuntimeIdentity = Readonly<{
  readonly verifierLogicDigest: string
  readonly imageRepoDigest: string
  readonly executable: string
  readonly argv: readonly string[]
}>

export type DockerVerifierParsedResult =
  | Readonly<{
      readonly classification: "success" | "verifier"
      readonly verdict: "pass" | "fail"
      readonly outcome: ExternalVerifierOutcome
    }>
  | Readonly<{
      readonly classification: "verifier"
      readonly status: "unknown_outcome"
      readonly outcome: ExternalVerifierOutcome
    }>
  | Readonly<{
      readonly classification: "verifier"
      readonly status: "verifier_protocol_error" | "verifier_identity_mismatch"
    }>

type FinalVerifierOutcome = Omit<FinalVerifierExpectedV2, "verifier_runtime_digest"> &
  Readonly<{
    readonly outcome: Exclude<VerifierResponseV2["outcome"], { kind: "scalar" }>
  }>

export type FinalVerifierParsedResult =
  | Readonly<{
      readonly classification: "success" | "verifier"
      readonly verdict: "pass" | "fail"
      readonly outcome: FinalVerifierOutcome
    }>
  | Readonly<{
      readonly classification: "verifier"
      readonly status: "unknown_outcome"
      readonly outcome: FinalVerifierOutcome
    }>
  | Readonly<{
      readonly classification: "verifier"
      readonly status: "verifier_protocol_error" | "verifier_identity_mismatch"
    }>

export function calculateVerifierRuntimeDigest(input: DockerVerifierRuntimeIdentity): string {
  const logicDigest = DigestSchema.parse(input.verifierLogicDigest)
  if (!/^\S+@sha256:[a-f0-9]{64}$/.test(input.imageRepoDigest)) {
    throw new TypeError("verifier image must be a repository digest")
  }
  if (input.executable.length === 0 || input.executable.includes("\0")) {
    throw new TypeError("verifier executable must be a non-empty pathname")
  }
  if (input.argv.some((argument) => argument.includes("\0"))) {
    throw new TypeError("verifier argv must not contain NUL")
  }
  return calculateLengthPrefixedSha256([
    "goppi:verifier-runtime-digest:v1",
    logicDigest,
    "json_stdio_v2",
    input.imageRepoDigest,
    input.executable,
    canonicalJson(input.argv),
  ])
}

export type DockerVerifierPlanInputV2 = Readonly<{
  readonly argv: readonly string[]
  readonly expected: DockerVerifierExpectedV2
  readonly verifierOutcome: LocalVerifierOutcome
  readonly observation: RunnerVerificationObservationV1
  readonly material: VerifierMaterial
}>

export type FinalVerifierPlanInputV2 = Readonly<{
  readonly argv: readonly string[]
  readonly expected: FinalVerifierExpectedV2
  readonly verifierOutcome: "binary"
  readonly observation: RunnerVerificationObservationV1
  readonly material: VerifierMaterial
}>

/**
 * Who owns a verifier request that does not fit the v2 input limits, decided before any plan is
 * built. The request carries the answer next to material every answer to the case shares -- the
 * instruction twice, the verifier body and the identity envelope -- so the same request with an
 * empty answer separates the two owners: if that one fits, the answer is what overflows
 * (`answer`); if it does not, no answer to the case could ever be verified (`case`), which is a
 * configuration defect rather than anything the agent did. Any other plan refusal is thrown as is.
 *
 * The one part of that share that differs between variants is the variant id itself, so the
 * request is sized under every id in `variantIds` as well as the input's own, and the largest
 * decides. The same answer then gets the same answer to this question in every variant, at the
 * price that an answer which would just fit beside a shorter id still counts as too large; the
 * request actually sent is never larger than the one checked, so it cannot overflow.
 */
export function dockerVerifierInputOverflow(
  input: DockerVerifierPlanInputV2,
  variantIds: readonly string[],
): "none" | "answer" | "case" {
  return verifierInputOverflow(input, variantIds, createDockerVerifierExecutionPlanV2)
}

/** Apply the same empty-answer ownership rule to a T-only request under every final variant. */
export function finalVerifierInputOverflow(
  input: FinalVerifierPlanInputV2,
  variantIds: readonly string[],
): "none" | "answer" | "case" {
  return verifierInputOverflow(input, variantIds, createFinalVerifierExecutionPlanV2)
}

export function createDockerVerifierExecutionPlanV2(input: DockerVerifierPlanInputV2): Readonly<{
  readonly argv: readonly string[]
  readonly stdinContent: string
  readonly stdinLimitBytes: number
  readonly runId: string
  readonly configDigest: string
}> {
  const expected = parseExpected(input.expected)
  return createVerifierExecutionPlan(input, expected, expectedIdentity(expected))
}

export function createFinalVerifierExecutionPlanV2(input: FinalVerifierPlanInputV2): Readonly<{
  readonly argv: readonly string[]
  readonly stdinContent: string
  readonly stdinLimitBytes: number
  readonly runId: string
  readonly configDigest: string
}> {
  const expected = FinalVerifierExpectedV2Schema.parse(input.expected)
  return createVerifierExecutionPlan(input, expected, expected)
}

function createVerifierExecutionPlan<Expected extends VerifierExpectedIdentity>(
  input: Readonly<{
    readonly argv: readonly string[]
    readonly verifierOutcome: LocalVerifierOutcome
    readonly observation: RunnerVerificationObservationV1
    readonly material: VerifierMaterial
  }>,
  expected: Expected,
  requestExpected: unknown,
): Readonly<{
  readonly argv: readonly string[]
  readonly stdinContent: string
  readonly stdinLimitBytes: number
  readonly runId: string
  readonly configDigest: string
}> {
  const observation = RunnerVerificationObservationV1Schema.parse(input.observation)
  assertObservationIdentity(observation, expected)
  const logicDigest = calculateVerifierLogicDigest({
    verifier_id: expected.verifier.verifier_id,
    outcome: input.verifierOutcome,
    protocol: "json_stdio_v2",
    verifier_body: input.material.verifierBody,
  })
  if (logicDigest !== expected.verifier.verifier_digest) {
    throw new VerifierV2Error("VERIFIER_LOGIC_IDENTITY_MISMATCH")
  }
  for (const value of [
    observation.instruction,
    observation.assistant_output,
    input.material.instruction,
    input.material.verifierBody,
  ]) {
    if (Buffer.byteLength(value, "utf8") > VERIFIER_FIELD_LIMIT_BYTES) {
      throw new VerifierV2Error("VERIFIER_INPUT_LIMIT")
    }
  }
  const protocolRequest = {
    schema: "goppi.verifier_request.v2" as const,
    expected: requestExpected,
    task: {
      instruction: observation.instruction,
      assistant_output: observation.assistant_output,
    },
    material: input.material,
  }
  const stdinContent = canonicalJson(protocolRequest)
  if (Buffer.byteLength(stdinContent, "utf8") > VERIFIER_STDIN_LIMIT_BYTES) {
    throw new VerifierV2Error("VERIFIER_INPUT_LIMIT")
  }
  return Object.freeze({
    argv: Object.freeze([...input.argv]),
    stdinContent,
    stdinLimitBytes: VERIFIER_STDIN_LIMIT_BYTES,
    runId: expected.run_id,
    configDigest: expected.config_hash,
  })
}

export function parseDockerVerifierResponseV2(
  stdout: string,
  expectedInput: DockerVerifierExpectedV2,
): DockerVerifierParsedResult {
  try {
    const expected = parseExpected(expectedInput)
    const response = parseSingleResponse(stdout)
    if (response === undefined) return protocolError()
    if (
      !responseIdentityMatches(response, expected) ||
      response.verifier_runtime_digest !== expected.verifier_runtime_digest
    ) {
      return { classification: "verifier", status: "verifier_identity_mismatch" }
    }
    if (response.outcome.kind === "unknown" || response.outcome.kind === "indeterminate") {
      const { verifier_runtime_digest: _runtimeDigest, ...externalExpected } = expected
      return {
        classification: "verifier",
        status: "unknown_outcome",
        outcome: ExternalVerifierOutcomeSchema.parse({
          ...externalExpected,
          outcome: response.outcome,
        }),
      }
    }
    const { verifier_runtime_digest: _runtimeDigest, ...externalExpected } = expected
    const outcome = ExternalVerifierOutcomeSchema.parse({
      ...externalExpected,
      outcome: response.outcome,
    })
    const verdict =
      response.outcome.kind === "binary" && response.outcome.value === false ? "fail" : "pass"
    return {
      classification: verdict === "pass" ? "success" : "verifier",
      verdict,
      outcome,
    }
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ZodError) return protocolError()
    throw error
  }
}

/** Parse a final binary response and reconstruct its T-only outcome from the expected identity. */
export function parseFinalVerifierResponseV2(
  stdout: string,
  expectedInput: FinalVerifierExpectedV2,
): FinalVerifierParsedResult {
  try {
    const expected = FinalVerifierExpectedV2Schema.parse(expectedInput)
    const response = parseSingleResponse(stdout)
    if (response === undefined) return finalProtocolError()
    if (
      !responseIdentityMatches(response, expected) ||
      response.verifier_runtime_digest !== expected.verifier_runtime_digest
    ) {
      return { classification: "verifier", status: "verifier_identity_mismatch" }
    }
    if (response.outcome.kind === "scalar") return finalProtocolError()
    const { verifier_runtime_digest: _runtimeDigest, ...externalExpected } = expected
    const outcome = {
      ...externalExpected,
      outcome: response.outcome,
    } satisfies FinalVerifierOutcome
    if (response.outcome.kind === "unknown" || response.outcome.kind === "indeterminate") {
      return { classification: "verifier", status: "unknown_outcome", outcome }
    }
    const verdict = response.outcome.value ? "pass" : "fail"
    return {
      classification: verdict === "pass" ? "success" : "verifier",
      verdict,
      outcome,
    }
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ZodError) return finalProtocolError()
    throw error
  }
}

export class VerifierV2Error extends Error {
  readonly code:
    | "VERIFIER_INPUT_LIMIT"
    | "VERIFIER_LOGIC_IDENTITY_MISMATCH"
    | "OBSERVATION_IDENTITY_MISMATCH"

  constructor(code: VerifierV2Error["code"]) {
    super(code)
    this.name = "VerifierV2Error"
    this.code = code
  }
}

function parseExpected(expected: DockerVerifierExpectedV2): DockerVerifierExpectedV2 {
  const { verifier_runtime_digest: runtimeDigest, ...external } = expected
  return Object.freeze({
    ...ExternalVerifierOutcomeSchema.parse(external),
    verifier_runtime_digest: DigestSchema.parse(runtimeDigest),
  })
}

type VerifierExpectedIdentity = Readonly<{
  case_id: string
  run_id: string
  variant_id: string
  config_hash: string
  trace_digest: string
  verifier: Readonly<{ verifier_id: string; verifier_digest: string }>
  verifier_runtime_digest: string
}>

function expectedIdentity(expected: DockerVerifierExpectedV2) {
  return {
    schema: expected.schema,
    case_id: expected.case_id,
    run_id: expected.run_id,
    variant_id: expected.variant_id,
    split: expected.split,
    agent: expected.agent,
    config_hash: expected.config_hash,
    verifier: expected.verifier,
    verifier_runtime_digest: expected.verifier_runtime_digest,
    trace_digest: expected.trace_digest,
    evalset_digest: expected.evalset_digest,
    split_policy_digest: expected.split_policy_digest,
    assignment_digest: expected.assignment_digest,
  }
}

function assertObservationIdentity(
  observation: RunnerVerificationObservationV1,
  expected: VerifierExpectedIdentity,
): void {
  if (
    observation.case_id !== expected.case_id ||
    observation.run_id !== expected.run_id ||
    observation.variant_id !== expected.variant_id ||
    observation.trace_digest !== expected.trace_digest
  ) {
    throw new VerifierV2Error("OBSERVATION_IDENTITY_MISMATCH")
  }
}

function protocolError(): DockerVerifierParsedResult {
  return { classification: "verifier", status: "verifier_protocol_error" }
}

function finalProtocolError(): FinalVerifierParsedResult {
  return { classification: "verifier", status: "verifier_protocol_error" }
}

function inspectVerifierRequest<Expected extends VerifierExpectedIdentity>(
  stdinContent: string,
  schema: z.ZodType<{
    expected: Expected
    task: { instruction: string; assistant_output: string }
    material: { instruction: string; verifierBody: string }
  }>,
  verifierOutcome: LocalVerifierOutcome,
) {
  if (Buffer.byteLength(stdinContent, "utf8") > VERIFIER_STDIN_LIMIT_BYTES)
    throw new TypeError("verifier request exceeds the input limit")
  const request = schema.parse(JSON.parse(stdinContent))
  if (canonicalJson(request) !== stdinContent)
    throw new TypeError("verifier request is noncanonical")
  const logicDigest = calculateVerifierLogicDigest({
    verifier_id: request.expected.verifier.verifier_id,
    outcome: verifierOutcome,
    protocol: "json_stdio_v2",
    verifier_body: request.material.verifierBody,
  })
  if (logicDigest !== request.expected.verifier.verifier_digest)
    throw new TypeError("verifier request logic digest mismatch")
  return {
    expected: request.expected,
    ...calculateLocalVerifierAnswerCommitment(request.task.assistant_output),
    task_instruction_digest: calculateLocalVerifierInstructionDigest(request.task.instruction),
    material_instruction_digest: calculateLocalVerifierInstructionDigest(
      request.material.instruction,
    ),
  } as const
}

function verifierInputOverflow<
  Input extends {
    expected: VerifierExpectedIdentity
    observation: RunnerVerificationObservationV1
  },
>(
  input: Input,
  variantIds: readonly string[],
  create: (value: Input) => unknown,
): "none" | "answer" | "case" {
  const underEveryVariant = (answer: string) =>
    [...new Set([input.expected.variant_id, ...variantIds])].every((variantId) => {
      try {
        create({
          ...input,
          expected: { ...input.expected, variant_id: variantId },
          observation: { ...input.observation, variant_id: variantId, assistant_output: answer },
        })
        return true
      } catch (error) {
        if (error instanceof VerifierV2Error && error.code === "VERIFIER_INPUT_LIMIT") return false
        throw error
      }
    })
  if (!underEveryVariant("")) return "case"
  return underEveryVariant(input.observation.assistant_output) ? "none" : "answer"
}

function parseSingleResponse(stdout: string): VerifierResponseV2 | undefined {
  const lines = stdout.split(/\r?\n/u).filter((line) => line.length > 0)
  if (lines.length !== 1) return undefined
  const line = lines[0]
  return line === undefined ? undefined : VerifierResponseV2Schema.parse(JSON.parse(line))
}
