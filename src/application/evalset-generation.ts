import { createHash } from "node:crypto"

import { z } from "zod"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { parseUtf8Json } from "../content-addressing/exact-utf8.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import {
  OPENAI_COMPATIBLE_PROVIDER,
  OpenAiCompatibleEndpointSchema,
  PiModelIdSchema,
  ProviderCredentialEnvNameSchema,
  parseOpenAiCompatibleEndpoint,
} from "../contracts/pi-provider.js"
import { LocalEvalsetAuthoringSpecSchema } from "../evalset/local-authoring.js"
import { readProjectFile } from "../project/artifacts.js"
import {
  writeImmutableProjectJson,
  writeImmutableProjectText,
} from "../project/immutable-artifacts.js"
import { scanForCredentialLeak } from "../security/credential-leak-scan.js"
import { normalizeLocalProviderCredential } from "./live-execution/credentials.js"

const MAX_CONTEXT_BYTES = 64 * 1024
const MAX_RESPONSE_BYTES = 1024 * 1024
const MAX_GENERATION_RECORD_BYTES = 4 * 1024 * 1024
const PROVIDER_TIMEOUT_MS = 120_000
const ProposalSchema = z
  .object({
    schema: z.literal("goppi.evalset_generation_proposal.v1"),
    task_goal: z.string().trim().min(1),
    primary_outcome: z.string().trim().min(1),
    protected_regressions: z.array(z.string().trim().min(1)).min(1),
    expected_results: z
      .array(z.object({ case_id: z.string().min(1), expected_result: z.string().min(1) }).strict())
      .min(2),
    verifier_draft: z.string().trim().min(1).max(65_536),
    unresolved: z.array(z.string().trim().min(1)),
    authoring_spec: z.unknown(),
  })
  .strict()

export type GenerateEvalsetInput = Readonly<{
  projectRoot: string
  contextPath: string
  provider: typeof OPENAI_COMPATIBLE_PROVIDER
  endpoint: string
  model: string
  credentialEnvName: string
  maxOutputTokens: number
  resolveCredential: () => Promise<Readonly<Record<string, string>>>
  signal?: AbortSignal
}>

export class EvalsetGenerationError extends Error {
  readonly name = "EvalsetGenerationError"
  constructor(
    readonly code:
      | "GENERATION_RESPONSE_TOO_LARGE"
      | "GENERATION_RECORD_TOO_LARGE"
      | "GENERATION_PROVIDER_AUTH_FAILED"
      | "GENERATION_PROVIDER_FAILED"
      | "GENERATION_PROVIDER_TIMEOUT"
      | "GENERATION_PROVIDER_RESPONSE_INVALID",
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

export async function generateEvalsetProposal(input: GenerateEvalsetInput) {
  z.literal(OPENAI_COMPATIBLE_PROVIDER).parse(input.provider)
  OpenAiCompatibleEndpointSchema.parse(input.endpoint)
  ProviderCredentialEnvNameSchema.parse(input.credentialEnvName)
  const model = PiModelIdSchema.parse(input.model)
  if (
    !Number.isSafeInteger(input.maxOutputTokens) ||
    input.maxOutputTokens < 1 ||
    input.maxOutputTokens > 32_768
  )
    throw new TypeError("GENERATION_MAX_OUTPUT_TOKENS_INVALID")
  const context = await readProjectFile(input.projectRoot, input.contextPath, {
    maxBytes: MAX_CONTEXT_BYTES,
  })
  if (context.trim().length === 0) throw new TypeError("GENERATION_CONTEXT_EMPTY")
  const request = {
    schema: "goppi.evalset_generation_request.v1",
    model,
    task_context: context,
    instruction:
      "Draft an evaluation task, cases, expected results and a CommonJS verifier from the supplied task context. Return exactly one JSON object, no markdown. Use unresolved for any semantic criterion or evidence you cannot establish; do not guess to make it empty. Never claim review or approval. Include at least two distinct cases. For curated_development, OMIT split_policy.salt entirely: Goppi draws and pins a private random salt at draft time. Each case verifier_body is PRIVATE EXPECTED MATERIAL, not code. verifier_draft is source code for one verifier/verify.cjs using goppi.verifier_request.v2 on stdin and goppi.verifier_response.v2 on stdout; the request has task.assistant_output and material.verifierBody, and response echoes request.expected fields and adds outcome. Do not execute the verifier or any candidate. Source claims are unverified declarations.",
    required_output_shape: {
      schema: "goppi.evalset_generation_proposal.v1",
      task_goal: "nonempty task goal",
      primary_outcome: "nonempty measurable outcome",
      protected_regressions: ["nonempty regression criterion"],
      expected_results: [
        {
          case_id: "matches corresponding case ID",
          expected_result: "private expected outcome description",
        },
      ],
      verifier_draft: "CommonJS source code",
      unresolved: ["list missing semantic evidence, or empty only when genuinely resolved"],
      authoring_spec: {
        schema: "goppi.evalset_authoring_spec.v1",
        evalset_id: "safe unique alias",
        created_at: "ISO UTC timestamp",
        classification: "curated_development",
        split_policy: {
          schema: "goppi.split_policy.v1",
          algorithm: "sha256_threshold_v1",
          confirm_fraction: "number between 0 and 1",
        },
        cases: [
          {
            case_id: "unique ID",
            family: "task family",
            instruction: "task instruction",
            verifier: { verifier_id: "multi-part-kebab-case ID", outcome: "binary" },
            budget: {
              max_steps: "positive integer",
              max_tokens: "positive integer",
              max_cost_usd: "nonnegative number",
              timeout_ms: "positive integer",
            },
            source: { kind: "manual or git_pr", reference: "declared source" },
            verifier_body: "private expected material",
          },
        ],
      },
    },
  }
  const generated = await runOpenAiCompatible(input, `${canonicalJson(request)}\n`)
  const response = generated.response
  const responseDigest = rawDigest(response)
  const parsedJson = parseJson(response)
  const proposal = ProposalSchema.safeParse(parsedJson)
  const spec = proposal.success
    ? LocalEvalsetAuthoringSpecSchema.safeParse(proposal.data.authoring_spec)
    : undefined
  const expectedIdsMatch =
    proposal.success &&
    spec?.success === true &&
    proposal.data.expected_results.length === spec.data.cases.length &&
    proposal.data.expected_results.every(
      (entry, index) => entry.case_id === spec.data.cases[index]?.case_id,
    )
  const fieldPaths = !proposal.success
    ? proposal.error.issues.map((issue) => issue.path.join(".") || "response")
    : spec?.success !== true
      ? (spec?.error.issues.map((issue) => `authoring_spec.${issue.path.join(".")}`) ?? [
          "authoring_spec",
        ])
      : expectedIdsMatch
        ? []
        : ["expected_results"]
  const state =
    proposal.success &&
    spec?.success === true &&
    expectedIdsMatch &&
    proposal.data.unresolved.length === 0
      ? ("proposal_ready_for_human_review" as const)
      : ("incomplete" as const)
  const specDigest = spec?.success === true ? calculateSpecDigest(spec.data) : null
  const record = {
    schema: "goppi.evalset_generation_record.v1",
    state,
    tool: OPENAI_COMPATIBLE_PROVIDER,
    model,
    endpoint: input.endpoint,
    credential_env: input.credentialEnvName,
    max_output_tokens: input.maxOutputTokens,
    context_sha256: rawDigest(context),
    response_sha256: responseDigest,
    response_text: response,
    spec_digest: specDigest,
    ...(proposal.success ? { proposal: proposal.data } : {}),
    invalid_fields: fieldPaths.slice(0, 16),
  }
  const generationDigest = calculateLengthPrefixedSha256([
    "goppi:evalset-generation:v1",
    canonicalJson(record),
  ])
  const generationPath = `.goppi/authoring/generation-${generationDigest.slice(7)}.json`
  const recordBytes = `${canonicalJson({
    ...record,
    content_digest: generationDigest,
  })}\n`
  if (Buffer.byteLength(recordBytes, "utf8") > MAX_GENERATION_RECORD_BYTES)
    throw new EvalsetGenerationError("GENERATION_RECORD_TOO_LARGE")
  assertGenerationCredentialSafe(generated.credential, [
    Buffer.from(recordBytes, "utf8"),
    ...(spec?.success === true ? [Buffer.from(canonicalJson(spec.data), "utf8")] : []),
    ...(proposal.success ? [Buffer.from(proposal.data.verifier_draft, "utf8")] : []),
  ])
  await writeImmutableProjectText(input.projectRoot, generationPath, recordBytes)
  if (state === "incomplete" || spec?.success !== true || !proposal.success) {
    return {
      schema: "goppi.evalset_generation_output.v1",
      action: "evalset_generate",
      state,
      generation_digest: generationDigest,
      generation_path: generationPath,
      invalid_fields: fieldPaths.slice(0, 16),
      unresolved: proposal.success ? proposal.data.unresolved : ["model_response_invalid"],
      model_calls: 1,
      draft_created: false,
      approved: false,
      next_command: null,
    }
  }
  const specPath = `.goppi/authoring/evalset-generated-${generationDigest.slice(7)}.json`
  const verifierPath = `.goppi/authoring/verifier-generated-${generationDigest.slice(7)}.cjs`
  await writeImmutableProjectJson(input.projectRoot, specPath, spec.data)
  await writeImmutableProjectText(input.projectRoot, verifierPath, proposal.data.verifier_draft)
  return {
    schema: "goppi.evalset_generation_output.v1",
    action: "evalset_generate",
    state,
    generation_digest: generationDigest,
    generation_path: generationPath,
    spec_path: specPath,
    verifier_path: verifierPath,
    spec_digest: specDigest,
    invalid_fields: [],
    unresolved: [],
    model_calls: 1,
    draft_created: false,
    approved: false,
    next_command: `goppi evalset draft --spec ${specPath} --generation ${generationDigest}`,
  }
}

async function runOpenAiCompatible(
  input: GenerateEvalsetInput,
  request: string,
): Promise<Readonly<{ response: string; credential: string }>> {
  const credential = normalizeLocalProviderCredential(
    await input.resolveCredential(),
    input.credentialEnvName,
  )[input.credentialEnvName]
  if (credential === undefined) throw new EvalsetGenerationError("GENERATION_PROVIDER_FAILED")
  const endpoint = parseOpenAiCompatibleEndpoint(input.endpoint)
  const timeout = AbortSignal.timeout(PROVIDER_TIMEOUT_MS)
  const signal = input.signal === undefined ? timeout : AbortSignal.any([timeout, input.signal])
  let response: Response
  try {
    response = await fetch(`${endpoint.baseUrl}/chat/completions`, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${credential}`,
      },
      body: JSON.stringify({
        model: input.model,
        messages: [{ role: "user", content: request }],
        max_completion_tokens: input.maxOutputTokens,
      }),
      signal,
    })
  } catch {
    throw new EvalsetGenerationError(
      timeout.aborted ? "GENERATION_PROVIDER_TIMEOUT" : "GENERATION_PROVIDER_FAILED",
    )
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new EvalsetGenerationError(
      response.status === 401 || response.status === 403
        ? "GENERATION_PROVIDER_AUTH_FAILED"
        : "GENERATION_PROVIDER_FAILED",
    )
  }
  let bytes: Uint8Array
  try {
    const chunks: Uint8Array[] = []
    let total = 0
    if (response.body === null) throw new Error("missing response body")
    for await (const chunk of response.body) {
      total += chunk.byteLength
      if (total > MAX_RESPONSE_BYTES) {
        await response.body.cancel().catch(() => {})
        throw new EvalsetGenerationError("GENERATION_RESPONSE_TOO_LARGE")
      }
      chunks.push(chunk)
    }
    bytes = Buffer.concat(chunks, total)
  } catch (cause) {
    if (cause instanceof EvalsetGenerationError) throw cause
    throw new EvalsetGenerationError("GENERATION_PROVIDER_RESPONSE_INVALID")
  }
  assertGenerationCredentialSafe(credential, [bytes])
  let body: unknown
  try {
    body = parseUtf8Json(bytes)
  } catch {
    throw new EvalsetGenerationError("GENERATION_PROVIDER_RESPONSE_INVALID")
  }
  const completion = z
    .object({
      choices: z.tuple([
        z.object({
          index: z.literal(0),
          finish_reason: z.literal("stop"),
          message: z.object({ role: z.literal("assistant"), content: z.string() }),
        }),
      ]),
    })
    .safeParse(body)
  if (!completion.success || completion.data.choices[0].message.content.trim().length === 0)
    throw new EvalsetGenerationError("GENERATION_PROVIDER_RESPONSE_INVALID")
  return { response: completion.data.choices[0].message.content, credential }
}

function assertGenerationCredentialSafe(credential: string, sources: readonly Uint8Array[]): void {
  if (scanForCredentialLeak([credential], sources).status !== "clean")
    throw new EvalsetGenerationError("GENERATION_PROVIDER_RESPONSE_INVALID")
}

export function calculateSpecDigest(spec: unknown): string {
  return calculateLengthPrefixedSha256([
    "goppi:evalset-generated-spec:v1",
    canonicalJson(LocalEvalsetAuthoringSpecSchema.parse(spec)),
  ])
}

export async function loadMatchingGeneration(
  projectRoot: string,
  generationDigest: string,
  spec: unknown,
) {
  DigestSchema.parse(generationDigest)
  const path = `.goppi/authoring/generation-${generationDigest.slice(7)}.json`
  const record = JSON.parse(
    await readProjectFile(projectRoot, path, { maxBytes: MAX_GENERATION_RECORD_BYTES }),
  ) as Record<string, unknown>
  const { content_digest: contentDigest, ...payload } = record
  if (
    record["schema"] !== "goppi.evalset_generation_record.v1" ||
    contentDigest !== generationDigest ||
    calculateLengthPrefixedSha256(["goppi:evalset-generation:v1", canonicalJson(payload)]) !==
      generationDigest ||
    record["state"] !== "proposal_ready_for_human_review" ||
    record["spec_digest"] !== calculateSpecDigest(spec)
  ) {
    throw new TypeError("GENERATION_BINDING_MISMATCH")
  }
  return { record, path }
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function rawDigest(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
}
