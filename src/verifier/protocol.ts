import { ZodError } from "zod"
import { type ExternalVerifierOutcome, ExternalVerifierOutcomeSchema } from "../binding/types.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import type { ProcessRequest } from "../runtime/process-executor.js"
import type { TrustedExecutionPort } from "../runtime/secure-executor.js"
import { createCapturedVerifierCopy } from "./private-executable.js"
import { responseIdentityMatches, VerifierResponseV1Schema } from "./response.js"
import type { VerifierResult } from "./result.js"

export { calculateConfiguredVerifierDigest } from "./private-executable.js"
export type { VerifierResult } from "./result.js"

const VERIFIER_INPUT_LIMIT_BYTES = 1_048_576

export type VerifierMaterial = Readonly<{
  readonly instruction: string
  readonly verifierBody: string
}>

type VerifierRequest = Omit<ProcessRequest, "argv" | "cwd" | "stdin"> &
  Readonly<{
    readonly argv: readonly string[]
    readonly expected: ExternalVerifierOutcome
    readonly material: VerifierMaterial
  }>

export async function runExternalVerifier(
  request: VerifierRequest,
  execute: TrustedExecutionPort,
): Promise<VerifierResult> {
  const plan = createVerifierExecutionPlan({
    argv: request.argv,
    expected: request.expected,
    material: request.material,
  })
  if (Buffer.byteLength(plan.stdinContent, "utf8") > VERIFIER_INPUT_LIMIT_BYTES) {
    return { classification: "verifier", status: "verifier_input_limit" }
  }
  let capturedCopy: Awaited<ReturnType<typeof createCapturedVerifierCopy>>
  try {
    capturedCopy = await createCapturedVerifierCopy({
      executable: request.executable,
      argv: request.argv,
      verifierBody: request.material.verifierBody,
    })
  } catch {
    return { classification: "verifier", status: "verifier_identity_mismatch" }
  }
  try {
    if (capturedCopy.configuredDigest !== request.expected.verifier.verifier_digest) {
      return { classification: "verifier", status: "verifier_identity_mismatch" }
    }
    const result = await execute({
      ...request,
      executable: capturedCopy.executable,
      argv: plan.argv,
      stdin: { content: plan.stdinContent, maxBytes: VERIFIER_INPUT_LIMIT_BYTES },
    })
    if (result.kind === "refused" || result.kind === "rejected") {
      return { classification: "infrastructure", status: "verifier_infrastructure" }
    }
    const receipt = result.receipt
    if (result.kind === "hard_failure") {
      return { classification: "infrastructure", status: "verifier_infrastructure", receipt }
    }
    const processResult = result.process
    if (processResult.kind === "timeout") {
      return { classification: "infrastructure", status: "verifier_timeout", receipt }
    }
    if (processResult.kind === "input_limit") {
      return { classification: "verifier", status: "verifier_input_limit", receipt }
    }
    if (processResult.kind !== "completed") {
      return { classification: "infrastructure", status: "verifier_infrastructure", receipt }
    }
    if (processResult.exitCode !== 0) {
      return { classification: "verifier", status: "verifier_exit_error", receipt }
    }
    try {
      const lines = processResult.stdout.split(/\r?\n/u).filter((line) => line.length > 0)
      if (lines.length !== 1) {
        return { classification: "verifier", status: "verifier_protocol_error", receipt }
      }
      const line = lines[0]
      if (line === undefined) {
        return { classification: "verifier", status: "verifier_protocol_error", receipt }
      }
      const response = VerifierResponseV1Schema.parse(JSON.parse(line))
      if (!responseIdentityMatches(response, request.expected)) {
        return { classification: "verifier", status: "verifier_identity_mismatch", receipt }
      }
      if (response.outcome.kind === "unknown" || response.outcome.kind === "indeterminate") {
        return { classification: "verifier", status: "unknown_outcome", receipt }
      }
      const outcome = ExternalVerifierOutcomeSchema.parse({
        ...request.expected,
        case_id: response.case_id,
        run_id: response.run_id,
        variant_id: response.variant_id,
        config_hash: response.config_hash,
        trace_digest: response.trace_digest,
        outcome: response.outcome,
      })
      const verdict =
        response.outcome.kind === "binary" && response.outcome.value === false ? "fail" : "pass"
      return {
        classification: verdict === "pass" ? "success" : "verifier",
        verdict,
        outcome,
        receipt,
      }
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof ZodError) {
        return { classification: "verifier", status: "verifier_protocol_error", receipt }
      }
      throw error
    }
  } finally {
    await capturedCopy.remove()
  }
}

export function createVerifierExecutionPlan(
  input: Readonly<{
    readonly argv: readonly string[]
    readonly expected: ExternalVerifierOutcome
    readonly material: VerifierMaterial
  }>,
): Readonly<{
  readonly argv: readonly string[]
  readonly stdinContent: string
  readonly runId: string
  readonly configDigest: string
}> {
  const protocolRequest = {
    schema: "goppi.verifier_request.v1",
    expected: {
      schema: input.expected.schema,
      case_id: input.expected.case_id,
      run_id: input.expected.run_id,
      variant_id: input.expected.variant_id,
      split: input.expected.split,
      agent: input.expected.agent,
      config_hash: input.expected.config_hash,
      verifier: input.expected.verifier,
      trace_digest: input.expected.trace_digest,
      evalset_digest: input.expected.evalset_digest,
      split_policy_digest: input.expected.split_policy_digest,
      assignment_digest: input.expected.assignment_digest,
    },
    material: input.material,
  } as const
  return {
    argv: [...input.argv],
    stdinContent: canonicalJson(protocolRequest),
    runId: input.expected.run_id,
    configDigest: input.expected.config_hash,
  }
}
