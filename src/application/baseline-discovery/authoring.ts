import { createHash } from "node:crypto"
import { z } from "zod"

import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import {
  OPENAI_COMPATIBLE_PROVIDER,
  OpenAiCompatibleEndpointSchema,
  PiModelIdSchema,
  PiProviderIdSchema,
  ProviderCredentialEnvNameSchema,
} from "../../contracts/pi-provider.js"
import { readProjectFile } from "../../project/artifacts.js"
import { NATIVE_STREAM_LIMIT_MAX_BYTES } from "../../runtime/native-contracts.js"
import { readNativeBaselineProfileInfo } from "../live-execution/native-profile-info.js"
import { type PiModelOptions, parsePiModelOptions } from "../live-execution/pi-model-options.js"
import { BaselineDiscoveryPlanAuthoringV2Schema } from "./contracts.js"

export const BASELINE_PLAN_INLINE_VERIFIER_BYTE_LIMIT = 65_536
/**
 * The highest value that a plan can have. Pi prints about 330 bytes for each piece of a response, and
 * a provider can send one token in each, so long reasoning needs many times the size of its text.
 */
export const BASELINE_PLAN_STDOUT_BYTES = NATIVE_STREAM_LIMIT_MAX_BYTES

const DraftReferenceSchema = z.union([DigestSchema, LocalAliasSchema])
const AttemptsInputSchema = z.string().regex(/^[1-9][0-9]*$/)
const PositiveDecimalInputSchema = z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/)

export class BaselinePlanAuthoringInputError extends Error {
  readonly code = "BASELINE_PLAN_AUTHORING_INPUT_INVALID"

  constructor(options: ErrorOptions = {}) {
    super("BASELINE_PLAN_AUTHORING_INPUT_INVALID", options)
    this.name = "BaselinePlanAuthoringInputError"
  }
}

export type NativeBaselinePlanDraftInput = Readonly<{
  planId: string
  approvedDraft: string
  provider: string
  model: string
  credentialEnvName: string
  endpoint?: string
  verifierPath: string
  maxFreshRunnerAttempts: string
  maxReportedCostUsd: string
  modelOptions?: PiModelOptions
}>

/**
 * Authors the existing simple Pi baseline-plan contract from private local material.
 * This reads identities and verifier bytes only; it does not write, approve, prepare, or execute.
 */
export async function draftNativeBaselinePlan(
  projectRoot: string,
  input: NativeBaselinePlanDraftInput,
): Promise<z.infer<typeof BaselineDiscoveryPlanAuthoringV2Schema>> {
  const parsed = parseInput(input)
  let verifierSource: string
  try {
    verifierSource = await readProjectFile(projectRoot, input.verifierPath, {
      maxBytes: BASELINE_PLAN_INLINE_VERIFIER_BYTE_LIMIT,
    })
  } catch (cause) {
    throw new BaselinePlanAuthoringInputError({ cause })
  }
  if (verifierSource.trim().length === 0 || verifierSource.includes("\0")) {
    throw new BaselinePlanAuthoringInputError()
  }

  const profile = await readNativeBaselineProfileInfo({
    provider: parsed.provider,
    model: parsed.model,
    credentialEnvName: parsed.credentialEnvName,
    ...(parsed.endpoint === undefined ? {} : { endpoint: parsed.endpoint }),
    thinkingLevel: parsed.modelFacts.thinking_level,
    declaredModel: parsed.modelFacts.declared_model,
  })
  const verifierDigest = `sha256:${createHash("sha256").update(verifierSource, "utf8").digest("hex")}`
  return BaselineDiscoveryPlanAuthoringV2Schema.parse({
    schema: "goppi.baseline_discovery_plan_authoring.v2",
    plan_id: parsed.planId,
    approved_draft: parsed.approvedDraft,
    backend: "native",
    runner: profile.runner,
    verifier: {
      executable: profile.runner.executable,
      profile_identity_digest: verifierDigest,
      argv: ["--input-type=commonjs", "-e", verifierSource],
      protocol: "json_stdio_v2",
    },
    resources: {
      workload_timeout_ms: 120_000,
      termination_grace_ms: 1_000,
      stdout_bytes: BASELINE_PLAN_STDOUT_BYTES,
      stderr_bytes: 1_048_576,
    },
    rollout_budget: {
      max_fresh_runner_attempts: parsed.maxFreshRunnerAttempts,
      max_reported_cost_usd: parsed.maxReportedCostUsd,
      reported_cost_is_not_provider_billing_cap: true,
    },
    retention_profile: "audit_private",
  })
}

function parseInput(input: NativeBaselinePlanDraftInput): Readonly<{
  planId: string
  approvedDraft: string
  provider: string
  model: string
  credentialEnvName: string
  endpoint?: string
  maxFreshRunnerAttempts: number
  maxReportedCostUsd: number
  modelFacts: NonNullable<ReturnType<typeof parsePiModelOptions>>
}> {
  const planId = LocalAliasSchema.safeParse(input.planId)
  const approvedDraft = DraftReferenceSchema.safeParse(input.approvedDraft)
  const provider = PiProviderIdSchema.safeParse(input.provider)
  const model = PiModelIdSchema.safeParse(input.model)
  const credentialEnvName = ProviderCredentialEnvNameSchema.safeParse(input.credentialEnvName)
  const endpoint =
    input.endpoint === undefined
      ? { success: true as const, data: undefined }
      : OpenAiCompatibleEndpointSchema.safeParse(input.endpoint)
  const modelFacts = parsePiModelOptions(input.modelOptions ?? {})
  const attemptsText = AttemptsInputSchema.safeParse(input.maxFreshRunnerAttempts)
  const costText = PositiveDecimalInputSchema.safeParse(input.maxReportedCostUsd)
  const attempts = attemptsText.success ? Number(attemptsText.data) : Number.NaN
  const cost = costText.success ? Number(costText.data) : Number.NaN
  if (
    !planId.success ||
    !approvedDraft.success ||
    !provider.success ||
    !model.success ||
    !credentialEnvName.success ||
    !endpoint.success ||
    modelFacts === undefined ||
    (provider.data === OPENAI_COMPATIBLE_PROVIDER && endpoint.data === undefined) ||
    !attemptsText.success ||
    !Number.isSafeInteger(attempts) ||
    attempts < 1 ||
    attempts > 400 ||
    !costText.success ||
    !Number.isFinite(cost) ||
    cost <= 0
  ) {
    throw new BaselinePlanAuthoringInputError()
  }
  return {
    planId: planId.data,
    approvedDraft: approvedDraft.data,
    provider: provider.data,
    model: model.data,
    credentialEnvName: credentialEnvName.data,
    ...(endpoint.data === undefined ? {} : { endpoint: endpoint.data }),
    maxFreshRunnerAttempts: attempts,
    maxReportedCostUsd: cost,
    modelFacts,
  }
}
