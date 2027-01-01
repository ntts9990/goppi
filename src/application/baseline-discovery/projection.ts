import { z } from "zod"

import { ExternalVerifierOutcomeSchema, VerifierEvidenceBundleSchema } from "../../binding/types.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import {
  ResponseModelRecordSchema,
  SelectedModelRecordSchema,
} from "../../contracts/response-model.js"
import type { ReadProjectByteBudget } from "../../project/artifacts.js"
import { NativeProcessReceiptSchema } from "../../runtime/native-contracts.js"
import { AnswerStopSchema } from "../live-execution/answer-stop.js"
import { hasCompletedMessage } from "../live-execution/answered-attempts.js"
import {
  ObservedUsageSchema,
  ProviderOutageSchema,
  RecordedProviderErrorFields,
  requireOneProviderError,
  UnknownAttemptCostSchema,
} from "../live-execution/attempt-accounting-contracts.js"
import { ImageDeliverySchema } from "../live-execution/image-delivery.js"
import { LocalAaCaseIdSchema } from "../local-aa/identity-contracts.js"
import {
  readBaselineObservationEvidence,
  readBaselineObservationManifest,
} from "../observations/store.js"
import { type BaselineCaseExchangeScope, createBaselineCaseExchangeScope } from "./scope.js"
import { loadAuthenticatedBaselineDiscoveryControlSource } from "./service.js"

const ClaudeUsageSchema = z
  .object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    total_tokens: z.number().int().nonnegative(),
    runner_reported_cost_usd: z.number().finite().nonnegative(),
    cost_source: z.literal("claude_cli_reported"),
    provider_authentication_verified: z.literal(false),
    provider_billing_verified: z.literal(false),
    cache_tokens: z
      .object({ read: z.number().int().nonnegative(), write: z.number().int().nonnegative() })
      .strict()
      .readonly()
      .optional(),
  })
  .strict()
  .readonly()

const ClaudeUnknownCostSchema = z
  .object({
    kind: z.literal("transport_error"),
    ...RecordedProviderErrorFields,
    completed_assistant_messages: z.literal(0),
    lower_bound: z
      .object({
        input_tokens: z.literal(0),
        output_tokens: z.literal(0),
        total_tokens: z.literal(0),
        runner_reported_cost_usd: z.literal(0),
        cost_source: z.literal("claude_cli_unreported_transport_lower_bound"),
        provider_billing_verified: z.literal(false),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine(requireOneProviderError)

export const BaselineRunnerContextSchema = z
  .object({
    profile: z.enum([
      "deterministic_node_conformance",
      "pi_0_84_4",
      "pi_1_3_0",
      "pi_1_8_0",
      "claude_code_2_1_283_preview",
      "claude_code_2_1_341_native",
    ]),
    support_scope: z.enum([
      "deterministic_conformance",
      "existing_pi",
      "preview_protocol",
      "native_claude",
    ]),
    provider_authentication_verified: z.literal(false),
    provider_billing_verified: z.literal(false),
  })
  .strict()
  .readonly()

/** goppi 0.0.5 and earlier wrote the outage of a baseline attempt in this form. */
const LegacyProviderOutageSchema = z
  .object({
    errorMessage: z.string().min(1),
    completedAssistantMessages: z.number().int().positive(),
  })
  .strict()
  .readonly()

export const BaselineProviderOutageSchema = z.union([
  ProviderOutageSchema,
  LegacyProviderOutageSchema,
])

export const BaselineReceiptArtifactSchema = z
  .object({
    runner: NativeProcessReceiptSchema,
    verifier: NativeProcessReceiptSchema.optional(),
    runner_usage: z.union([ObservedUsageSchema, ClaudeUsageSchema]).optional(),
    runner_unknown_cost: z.union([UnknownAttemptCostSchema, ClaudeUnknownCostSchema]).optional(),
    runner_provider_outage: BaselineProviderOutageSchema.optional(),
    /** How the last model message ended. Never defaulted: a record without it was not checked. */
    answer_stop: AnswerStopSchema.optional(),
    image_delivery: ImageDeliverySchema.optional(),
    runner_response_model: ResponseModelRecordSchema.optional(),
    runner_selected_model: SelectedModelRecordSchema.optional(),
  })
  .strict()
  .readonly()
  .refine(
    (receipt) => receipt.runner_response_model === undefined || hasCompletedMessage(receipt),
    "model names require a completed message",
  )

export type BaselineFailureProjection = Readonly<{
  source_result_digest: string
  run_id: string
  preparation_digest: string
  evalset_digest: string
  split_policy_digest: string
  assignment_digest: string
  harness_version: string
  harness_manifest: AuthenticatedBaselineControlSource["preparation"]["harness"]["manifest"]
  snapshot_source_digest: string
  case_id: string
  verifier_id: string
  verifier_digest: string
  observation_id: string
  observation_manifest_digest: string
  receipt_artifact_digest: string
  verifier_result_artifact_digest: string
  outcome: "binary_false"
}>

export type RecordedBaselineFailureSelection =
  | Readonly<{ kind: "unindexed" | "none" }>
  | Readonly<{ kind: "one"; case_id: string }>
  | Readonly<{ kind: "choice"; case_ids: readonly string[] }>

/** Bundle rows are recorded claims; only the selected full projection authenticates artifacts. */
export async function selectRecordedBaselineFailureCases(
  input: Readonly<{
    projectRoot: string
    alias: string
    admissionCheck?: () => void
  }>,
): Promise<RecordedBaselineFailureSelection> {
  let admissionFailed = false
  const checkAdmission = () => {
    try {
      input.admissionCheck?.()
    } catch (cause) {
      admissionFailed = true
      throw cause
    }
  }
  try {
    const alias = LocalAliasSchema.parse(input.alias)
    const source = await loadAuthenticatedBaselineDiscoveryControlSource({
      projectRoot: input.projectRoot,
      alias,
    })
    checkAdmission()
    const scope = await createBaselineCaseExchangeScope(input.projectRoot, source.preparation)
    checkAdmission()
    baselineRunnerContext(source)
    if (source.result.baseline_evidence === undefined) return { kind: "unindexed" }
    const cases = new Map(scope.cases.map((item) => [item.case_id, item]))
    const rawEvidence = source.result.baseline_evidence
    if (typeof rawEvidence !== "object" || rawEvidence === null || Array.isArray(rawEvidence))
      throw invalid()
    const rawOutcomes = Reflect.get(rawEvidence, "outcomes") as unknown
    if (!Array.isArray(rawOutcomes) || rawOutcomes.length !== cases.size) throw invalid()
    const bundle = VerifierEvidenceBundleSchema.parse(rawEvidence)
    if (bundle.outcomes.length !== cases.size || cases.size !== scope.selection.case_ids.length)
      throw invalid()
    const failures: string[] = []
    for (const outcome of bundle.outcomes) {
      checkAdmission()
      if (!LocalAaCaseIdSchema.safeParse(outcome.case_id).success) throw invalid()
      const scopeCase = cases.get(outcome.case_id)
      if (scopeCase === undefined) throw invalid()
      validateBaselineExchangeOutcomeIdentityV2(
        outcome,
        source,
        scopeCase,
        scope.approved.split_policy_digest,
      )
      if (outcome.outcome.kind === "binary" && outcome.outcome.value === false) {
        if (scopeCase.verifier_outcome !== "binary") throw invalid()
        failures.push(outcome.case_id)
      }
      cases.delete(outcome.case_id)
    }
    if (cases.size !== 0) throw invalid()
    if (failures.length === 0) return { kind: "none" }
    const only = failures.at(0)
    if (failures.length === 1 && only !== undefined) return { kind: "one", case_id: only }
    return { kind: "choice", case_ids: Object.freeze(failures) }
  } catch (cause) {
    if (admissionFailed) throw cause
    if (cause instanceof BaselineFailureProjectionError) throw cause
    throw new BaselineFailureProjectionError({ cause })
  }
}

export async function loadAuthenticatedBaselineFailureProjection(
  input: Readonly<{
    projectRoot: string
    alias: string
    caseId: string
  }>,
): Promise<BaselineFailureProjection> {
  try {
    const alias = LocalAliasSchema.parse(input.alias)
    const caseId = z.string().min(1).parse(input.caseId)
    const source = await loadAuthenticatedBaselineDiscoveryControlSource({
      projectRoot: input.projectRoot,
      alias,
    })
    const scope = await createBaselineCaseExchangeScope(input.projectRoot, source.preparation)
    const runner = baselineRunnerContext(source)
    const scopeCase = scope.cases.find((item) => item.case_id === caseId)
    if (scopeCase === undefined) throw invalid()

    const budget: ReadProjectByteBudget = { remainingBytes: 32 * 1_024 * 1_024 }
    const deadline = performance.now() + 30_000
    const manifests = new Map<
      string,
      NonNullable<Awaited<ReturnType<typeof readBaselineObservationManifest>>>
    >()
    for (const reference of source.result.observation_refs) {
      if (performance.now() > deadline) throw invalid()
      const manifest = await readBaselineObservationManifest(
        input.projectRoot,
        reference.observation_id,
        budget,
      )
      validateBaselineObservationManifestReference(manifest, reference, scope, manifests)
      if (manifest === undefined) throw invalid()
      manifests.set(manifest.identity.case_id, manifest)
    }
    const selectedManifest = manifests.get(caseId)
    if (selectedManifest === undefined) throw invalid()
    const selected = await readBaselineObservationEvidence(
      input.projectRoot,
      selectedManifest.observation_id,
      budget,
    )
    if (
      selected === undefined ||
      selected.manifest.content_digest !== selectedManifest.content_digest ||
      performance.now() > deadline
    )
      throw invalid()
    const receipt = validateBaselineExchangeReceiptV2(selected.artifacts.receipt, runner.profile)
    const artifactOutcome = parseSelectedBaselineOutcome(selected.artifacts.verifier_result)
    const bundleOutcome = baselineOutcomeMap(source.result.baseline_evidence).get(caseId)
    validateSelectedBaselineFailureFact({
      source,
      scopeCase,
      splitPolicyDigest: scope.approved.split_policy_digest,
      manifest: selected.manifest,
      receipt,
      artifactOutcome,
      bundleOutcome,
    })

    return Object.freeze({
      source_result_digest: source.result.content_digest,
      run_id: source.result.run_id,
      preparation_digest: source.preparation.content_digest,
      evalset_digest: scope.approved.evalset_digest,
      split_policy_digest: scope.approved.split_policy_digest,
      assignment_digest: scope.approved.assignment_digest,
      harness_version: source.preparation.harness.harness_version,
      harness_manifest: source.preparation.harness.manifest,
      snapshot_source_digest: source.preparation.harness.reference.source_digest,
      case_id: caseId,
      verifier_id: scopeCase.verifier_id,
      verifier_digest: scopeCase.verifier_digest,
      observation_id: selected.manifest.observation_id,
      observation_manifest_digest: selected.manifest.content_digest,
      receipt_artifact_digest: selected.manifest.artifacts.receipt.content_digest,
      verifier_result_artifact_digest: selected.manifest.artifacts.verifier_result.content_digest,
      outcome: "binary_false",
    })
  } catch (cause) {
    if (cause instanceof BaselineFailureProjectionError) throw cause
    throw new BaselineFailureProjectionError({ cause })
  }
}

export function parseSelectedBaselineOutcome(
  value: unknown,
): z.infer<typeof ExternalVerifierOutcomeSchema> {
  const parsed = ExternalVerifierOutcomeSchema.safeParse(value)
  if (!parsed.success) throw invalid()
  return parsed.data
}

export function validateBaselineObservationManifestReference(
  manifest: Awaited<ReturnType<typeof readBaselineObservationManifest>>,
  reference: Readonly<{ observation_id: string; manifest_digest: string }>,
  scope: BaselineCaseExchangeScope,
  existingByCase: ReadonlyMap<string, unknown>,
): void {
  if (
    manifest === undefined ||
    manifest.observation_id !== reference.observation_id ||
    manifest.content_digest !== reference.manifest_digest ||
    manifest.identity.evalset_digest !== scope.approved.evalset_digest ||
    manifest.identity.repeat_index !== 0 ||
    !scope.selection.case_ids.includes(manifest.identity.case_id) ||
    existingByCase.has(manifest.identity.case_id)
  )
    throw invalid()
}

export function validateSelectedBaselineFailureFact(
  input: Readonly<{
    source: AuthenticatedBaselineControlSource
    scopeCase: BaselineCaseExchangeScope["cases"][number]
    splitPolicyDigest: string
    manifest: NonNullable<Awaited<ReturnType<typeof readBaselineObservationManifest>>>
    receipt: z.infer<typeof BaselineReceiptArtifactSchema>
    artifactOutcome: z.infer<typeof ExternalVerifierOutcomeSchema> | undefined
    bundleOutcome: z.infer<typeof ExternalVerifierOutcomeSchema> | undefined
  }>,
): void {
  const { source, scopeCase, manifest, receipt, artifactOutcome, bundleOutcome } = input
  const identity = manifest.identity
  const verifierReceipt = receipt.verifier
  if (
    scopeCase.verifier_outcome !== "binary" ||
    artifactOutcome === undefined ||
    (source.result.baseline_evidence !== undefined && bundleOutcome === undefined) ||
    (bundleOutcome !== undefined &&
      canonicalJson(bundleOutcome) !== canonicalJson(artifactOutcome)) ||
    identity.attempt_id !== receipt.runner.attempt_id ||
    identity.input_digest !== receipt.runner.request_digest ||
    identity.verifier_digest !== scopeCase.verifier_digest ||
    receipt.runner.executable_digest !== source.plan.runner.executable.content_digest ||
    receipt.runner.snapshot_digest !== source.preparation.harness.reference.source_digest ||
    receipt.runner.profile_identity_digest !==
      expectedBaselineProfileIdentity(source, scopeCase.case_id) ||
    receipt.runner.termination_reason !== "completed" ||
    receipt.runner.exit_code !== 0 ||
    !receipt.runner.output_available ||
    verifierReceipt === undefined ||
    verifierReceipt.executable_digest !== source.plan.verifier.executable.content_digest ||
    verifierReceipt.snapshot_digest !== source.preparation.harness.reference.source_digest ||
    verifierReceipt.profile_identity_digest !== source.plan.verifier.profile_identity_digest ||
    verifierReceipt.termination_reason !== "completed" ||
    verifierReceipt.exit_code !== 0 ||
    !verifierReceipt.output_available
  )
    throw invalid()
  validateBaselineExchangeOutcomeIdentityV2(
    artifactOutcome,
    source,
    scopeCase,
    input.splitPolicyDigest,
  )
  if (artifactOutcome.outcome.kind !== "binary" || artifactOutcome.outcome.value !== false)
    throw invalid()
}

export function baselineRunnerContext(source: AuthenticatedBaselineControlSource) {
  const profile = source.plan.runner.profile
  if (source.result.schema === "goppi.baseline_discovery_result.v2") {
    if (
      source.result.runner_profile !== profile ||
      (profile === "pi_0_84_4" && source.result.support_scope !== "existing_pi") ||
      (profile === "pi_1_3_0" && source.result.support_scope !== "existing_pi") ||
      (profile === "pi_1_8_0" && source.result.support_scope !== "existing_pi") ||
      (profile === "claude_code_2_1_283_preview" &&
        source.result.support_scope !== "preview_protocol") ||
      (profile === "claude_code_2_1_341_native" && source.result.support_scope !== "native_claude")
    )
      throw invalid()
    return BaselineRunnerContextSchema.parse({
      profile,
      support_scope: source.result.support_scope,
      provider_authentication_verified: source.result.provider_authentication_verified,
      provider_billing_verified: source.result.provider_billing_verified,
    })
  }
  return BaselineRunnerContextSchema.parse({
    profile,
    support_scope:
      profile === "deterministic_node_conformance" ? "deterministic_conformance" : "existing_pi",
    provider_authentication_verified: false,
    provider_billing_verified: false,
  })
}

export function validateBaselineExchangeReceiptV2(
  value: unknown,
  runnerProfile: z.infer<typeof BaselineRunnerContextSchema>["profile"],
): z.infer<typeof BaselineReceiptArtifactSchema> {
  const parsed = BaselineReceiptArtifactSchema.safeParse(value)
  if (!parsed.success) throw invalid()
  const usage = parsed.data.runner_usage
  const unknown = parsed.data.runner_unknown_cost
  if (
    (runnerProfile === "deterministic_node_conformance" &&
      (usage !== undefined ||
        unknown !== undefined ||
        parsed.data.runner_provider_outage !== undefined)) ||
    ((runnerProfile === "pi_0_84_4" ||
      runnerProfile === "pi_1_3_0" ||
      runnerProfile === "pi_1_8_0") &&
      ((usage !== undefined && "runner_reported_cost_usd" in usage) ||
        (unknown !== undefined && "runner_reported_cost_usd" in unknown.lower_bound))) ||
    ((runnerProfile === "claude_code_2_1_283_preview" ||
      runnerProfile === "claude_code_2_1_341_native") &&
      ((usage !== undefined && !("runner_reported_cost_usd" in usage)) ||
        (unknown !== undefined && !("runner_reported_cost_usd" in unknown.lower_bound))))
  )
    throw invalid()
  return parsed.data
}

export function expectedBaselineProfileIdentity(
  source: AuthenticatedBaselineControlSource,
  caseId: string,
) {
  const preparation = source.preparation
  if (preparation.schema === "goppi.baseline_discovery_preparation.v1") {
    if (source.plan.runner.profile === "deterministic_node_conformance")
      return source.plan.runner.profile_identity_digest
    const profile = preparation.profiles[caseId]
    if (profile === undefined) throw invalid()
    return profile.profile_identity_digest
  }
  if (
    preparation.runner_material.profile === "pi_0_84_4" ||
    preparation.runner_material.profile === "pi_1_3_0" ||
    preparation.runner_material.profile === "pi_1_8_0"
  ) {
    const profile = preparation.runner_material.profiles[caseId]
    if (profile === undefined) throw invalid()
    return profile.profile_identity_digest
  }
  return preparation.runner_material.material.launch_profile_identity_digest
}

export function validateBaselineExchangeOutcomeIdentityV2(
  outcome: z.infer<typeof ExternalVerifierOutcomeSchema>,
  source: AuthenticatedBaselineControlSource,
  scopeCase: BaselineCaseExchangeScope["cases"][number],
  splitPolicyDigest: string,
) {
  if (
    outcome.case_id !== scopeCase.case_id ||
    outcome.run_id !== source.result.run_id ||
    outcome.variant_id !== "baseline" ||
    outcome.split !== "held_in" ||
    outcome.evalset_digest !== source.preparation.approved.evalset_digest ||
    outcome.split_policy_digest !== splitPolicyDigest ||
    outcome.assignment_digest !== source.preparation.approved.assignment_digest ||
    outcome.config_hash !== source.preparation.project_config_digest ||
    outcome.verifier.verifier_id !== scopeCase.verifier_id ||
    outcome.verifier.verifier_digest !== scopeCase.verifier_digest ||
    outcome.agent.version !== source.preparation.harness.harness_version ||
    canonicalJson(outcome.agent.manifest) !== canonicalJson(source.preparation.harness.manifest)
  )
    throw invalid()
}

export function parseBaselineObservationOutcome(
  value: unknown,
): z.infer<typeof ExternalVerifierOutcomeSchema> | undefined {
  const direct = ExternalVerifierOutcomeSchema.safeParse(value)
  if (direct.success) return direct.data
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const nested = ExternalVerifierOutcomeSchema.safeParse(Reflect.get(value, "outcome"))
  return nested.success ? nested.data : undefined
}

export function baselineOutcomeMap(value: unknown) {
  if (value === undefined) return new Map<string, z.infer<typeof ExternalVerifierOutcomeSchema>>()
  const bundle = VerifierEvidenceBundleSchema.parse(value)
  return new Map(bundle.outcomes.map((outcome) => [outcome.case_id, outcome]))
}

export class BaselineFailureProjectionError extends Error {
  readonly code = "BASELINE_FAILURE_PROJECTION_INVALID"
  constructor(options?: ErrorOptions) {
    super("BASELINE_FAILURE_PROJECTION_INVALID", options)
    this.name = "BaselineFailureProjectionError"
  }
}

function invalid(): TypeError {
  return new TypeError("BASELINE_EXCHANGE_SOURCE_INVALID")
}

type AuthenticatedBaselineControlSource = Awaited<
  ReturnType<typeof loadAuthenticatedBaselineDiscoveryControlSource>
>
