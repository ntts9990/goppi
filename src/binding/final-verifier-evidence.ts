import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import { EvalTraceSchema } from "../contracts/trace.js"
import { EvalCaseSchema } from "../evalset/types.js"
import { calculateHarnessManifestDigest } from "../proposals/digests.js"
import { getTraceIdentities } from "./identity.js"
import { AgentAnswerDetailSchema, VerifierInfraDetailSchema } from "./outcome-detail.js"
import { calculateTraceDigest } from "./trace-digest.js"

const FINAL_EVIDENCE_DIGEST_DOMAIN = "goppi:final-verifier-evidence-digest:v1"
const FINAL_ARM_RUN_DOMAIN = "goppi:native-study-final-arm-run:v1"
const FINAL_VERSION_IDS = ["H0", "H1", "H2"] as const
const VersionIdSchema = z.enum(FINAL_VERSION_IDS)

const FinalBindingVersionSchema = z
  .object({
    version_id: VersionIdSchema,
    config_digest: DigestSchema,
    harness_version: DigestSchema,
    snapshot_digest: DigestSchema,
  })
  .strict()
  .readonly()

const FinalBindingCaseSchema = z
  .object({
    case_id: z.string().min(1),
    verifier_id: z.string().min(1),
    verifier_digest: DigestSchema,
    verifier_runtime_digest: DigestSchema,
    task_instruction_digest: DigestSchema,
    budget: EvalCaseSchema.unwrap().shape.budget,
  })
  .strict()
  .readonly()

/** Core's allowlisted view of an accepted final context; it owns no study-selection policy. */
export const FinalVerifierBindingContextSchema = z
  .object({
    schema: z.literal("goppi.final_verifier_binding_context.v1"),
    data_role: z.literal("final"),
    study_id: z.string().min(1),
    source_context_digest: DigestSchema,
    project_config_digest: DigestSchema,
    versions: z.array(FinalBindingVersionSchema).length(FINAL_VERSION_IDS.length).readonly(),
    cases: z.array(FinalBindingCaseSchema).min(1).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((context, refinement) => {
    if (
      context.versions.some((version, index) => version.version_id !== FINAL_VERSION_IDS[index])
    ) {
      refinement.addIssue({ code: "custom", message: "final binding version order mismatch" })
    }
    if (
      new Set(context.cases.map((studyCase) => studyCase.case_id)).size !== context.cases.length
    ) {
      refinement.addIssue({ code: "custom", message: "final binding cases must be unique" })
    }
  })

export type FinalVerifierBindingContext = z.infer<typeof FinalVerifierBindingContextSchema>

const PublicFinalOutcomeSchema = z.union([
  z
    .object({ kind: z.literal("binary"), value: z.boolean() })
    .strict()
    .readonly(),
  z
    .object({
      kind: z.enum(["unknown", "indeterminate"]),
      reason: z.enum(["agent_timeout", "agent_budget", "agent_transport", "infra"]),
    })
    .strict()
    .readonly(),
  z
    .object({
      kind: z.enum(["unknown", "indeterminate"]),
      reason: z.literal("agent_answer"),
      detail: AgentAnswerDetailSchema,
    })
    .strict()
    .readonly(),
  z
    .object({
      kind: z.enum(["unknown", "indeterminate"]),
      reason: z.literal("verifier_infra"),
      detail: VerifierInfraDetailSchema.optional(),
    })
    .strict()
    .readonly(),
])

/** A transport-finalized result. `config_hash` is the echoed project configuration digest. */
export const FinalizedVerifierOutcomeSchema = z
  .object({
    schema: z.literal("goppi.final_verifier_outcome.v1"),
    data_role: z.literal("final"),
    context_digest: DigestSchema,
    case_id: z.string().min(1),
    run_id: z.string().min(1),
    variant_id: VersionIdSchema,
    split: z.literal("sealed_test"),
    config_hash: DigestSchema,
    version_config_digest: DigestSchema,
    harness_version: DigestSchema,
    snapshot_digest: DigestSchema,
    trace_digest: DigestSchema,
    verifier: z
      .object({ verifier_id: z.string().min(1), verifier_digest: DigestSchema })
      .strict()
      .readonly(),
    outcome: PublicFinalOutcomeSchema,
  })
  .strict()
  .readonly()

export type FinalizedVerifierOutcome = z.infer<typeof FinalizedVerifierOutcomeSchema>

export const FinalVerifierEvidenceOutcomeSchema = z
  .object({
    schema: z.literal("goppi.final_verifier_evidence_outcome.v1"),
    data_role: z.literal("final"),
    split: z.literal("sealed_test"),
    study_id: z.string().min(1),
    context_digest: DigestSchema,
    case_id: z.string().min(1),
    run_id: z.string().min(1),
    version_id: VersionIdSchema,
    project_config_digest: DigestSchema,
    version_config_digest: DigestSchema,
    harness_version: DigestSchema,
    snapshot_digest: DigestSchema,
    trace_digest: DigestSchema,
    task_instruction_digest: DigestSchema,
    verifier: z
      .object({
        verifier_id: z.string().min(1),
        verifier_digest: DigestSchema,
        verifier_runtime_digest: DigestSchema,
      })
      .strict()
      .readonly(),
    outcome: PublicFinalOutcomeSchema,
  })
  .strict()
  .readonly()

export type FinalVerifierEvidenceOutcome = z.infer<typeof FinalVerifierEvidenceOutcomeSchema>

const FinalVerifierEvidencePayloadSchema = z
  .object({
    schema: z.literal("goppi.final_verifier_evidence.v1"),
    data_role: z.literal("final"),
    split: z.literal("sealed_test"),
    study_id: z.string().min(1),
    context_digest: DigestSchema,
    run_id: z.string().min(1),
    version_id: VersionIdSchema,
    project_config_digest: DigestSchema,
    version_config_digest: DigestSchema,
    harness_version: DigestSchema,
    snapshot_digest: DigestSchema,
    trace_digest: DigestSchema,
    outcomes: z.array(FinalVerifierEvidenceOutcomeSchema).min(1).readonly(),
    source_authenticity: z.literal("not_established"),
    execution_finality: z.literal("not_established"),
  })
  .strict()
  .readonly()

export const FinalVerifierEvidenceBundleSchema = FinalVerifierEvidencePayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((bundle, refinement) => {
    if (bundle.content_digest !== calculateFinalVerifierEvidenceDigest(bundle)) {
      refinement.addIssue({ code: "custom", message: "final evidence content digest mismatch" })
    }
    const caseIds = new Set<string>()
    for (const [index, outcome] of bundle.outcomes.entries()) {
      if (caseIds.has(outcome.case_id)) {
        refinement.addIssue({
          code: "custom",
          message: "final evidence outcomes must have unique case IDs",
          path: ["outcomes", index, "case_id"],
        })
      }
      caseIds.add(outcome.case_id)
      if (
        outcome.study_id !== bundle.study_id ||
        outcome.context_digest !== bundle.context_digest ||
        outcome.run_id !== bundle.run_id ||
        outcome.version_id !== bundle.version_id ||
        outcome.project_config_digest !== bundle.project_config_digest ||
        outcome.version_config_digest !== bundle.version_config_digest ||
        outcome.harness_version !== bundle.harness_version ||
        outcome.snapshot_digest !== bundle.snapshot_digest ||
        outcome.trace_digest !== bundle.trace_digest
      ) {
        refinement.addIssue({
          code: "custom",
          message: "final outcome identity does not match evidence bundle",
          path: ["outcomes", index],
        })
      }
    }
  })

export type FinalVerifierEvidenceBundle = z.infer<typeof FinalVerifierEvidenceBundleSchema>

export const FinalVerifierEvidenceBindingRequestSchema = z
  .object({
    context: FinalVerifierBindingContextSchema,
    versionId: VersionIdSchema,
    trace: EvalTraceSchema,
    outcomes: z.array(FinalizedVerifierOutcomeSchema).readonly(),
  })
  .strict()
  .readonly()

export type FinalVerifierEvidenceBindingRequest = z.infer<
  typeof FinalVerifierEvidenceBindingRequestSchema
>

export function calculateFinalVerifierEvidenceDigest(
  input: z.input<typeof FinalVerifierEvidencePayloadSchema> & {
    readonly content_digest?: unknown
  },
): string {
  const { content_digest: _contentDigest, ...unsealed } = input
  const payload = FinalVerifierEvidencePayloadSchema.parse(unsealed)
  return calculateLengthPrefixedSha256([FINAL_EVIDENCE_DIGEST_DOMAIN, canonicalJson(payload)])
}

/** Purely binds one requested final arm's finalized outcomes to its context and exact trace. */
export function bindFinalVerifierEvidence(input: unknown): FinalVerifierEvidenceBundle {
  try {
    const request = FinalVerifierEvidenceBindingRequestSchema.parse(input)
    return bindParsed(request)
  } catch {
    throw new TypeError("FINAL_VERIFIER_EVIDENCE_INVALID")
  }
}

function bindParsed(request: FinalVerifierEvidenceBindingRequest): FinalVerifierEvidenceBundle {
  const version = request.context.versions.find((entry) => entry.version_id === request.versionId)
  if (version === undefined) throw invalidEvidence()
  const runId = deriveFinalVerifierArmRunId(
    request.context.source_context_digest,
    request.versionId,
  )
  const traceDigest = calculateTraceDigest(request.trace)
  const traceByCase = getTraceIdentities(request.trace)
  if (
    traceByCase.size !== request.trace.resourceSpans.length ||
    traceByCase.size !== request.context.cases.length
  )
    throw invalidEvidence()

  const outcomesByCase = new Map<string, FinalizedVerifierOutcome>()
  for (const outcome of request.outcomes) {
    if (outcomesByCase.has(outcome.case_id) || !traceByCase.has(outcome.case_id))
      throw invalidEvidence()
    outcomesByCase.set(outcome.case_id, outcome)
  }

  const outcomes = request.context.cases.map((studyCase) => {
    const traceIdentity = traceByCase.get(studyCase.case_id)
    const outcome = outcomesByCase.get(studyCase.case_id)
    if (traceIdentity === undefined || outcome === undefined) throw invalidEvidence()
    if (
      traceIdentity.run_id !== runId ||
      traceIdentity.variant_id !== request.versionId ||
      traceIdentity.split !== "sealed_test" ||
      traceIdentity.agent.version !== version.harness_version ||
      calculateHarnessManifestDigest(traceIdentity.agent.manifest) !== version.harness_version ||
      traceIdentity.config_hash !== request.context.project_config_digest
    )
      throw invalidEvidence()
    return projectParsedFinalVerifierEvidenceOutcome(
      request.context,
      request.versionId,
      traceDigest,
      outcome,
      version,
      studyCase,
    )
  })

  const payload = FinalVerifierEvidencePayloadSchema.parse({
    schema: "goppi.final_verifier_evidence.v1",
    data_role: "final",
    split: "sealed_test",
    study_id: request.context.study_id,
    context_digest: request.context.source_context_digest,
    run_id: runId,
    version_id: request.versionId,
    project_config_digest: request.context.project_config_digest,
    version_config_digest: version.config_digest,
    harness_version: version.harness_version,
    snapshot_digest: version.snapshot_digest,
    trace_digest: traceDigest,
    outcomes,
    source_authenticity: "not_established",
    execution_finality: "not_established",
  })
  return FinalVerifierEvidenceBundleSchema.parse({
    ...payload,
    content_digest: calculateFinalVerifierEvidenceDigest(payload),
  })
}

/**
 * Projects one already-finalized public terminal outcome into its complete final evidence row.
 * The private instruction stays absent; only its adapter-supplied digest crosses this boundary.
 */
export function projectFinalVerifierEvidenceOutcome(
  contextInput: unknown,
  versionIdInput: unknown,
  traceDigestInput: unknown,
  finalizedOutcomeInput: unknown,
): FinalVerifierEvidenceOutcome {
  try {
    const context = FinalVerifierBindingContextSchema.parse(contextInput)
    const versionId = VersionIdSchema.parse(versionIdInput)
    const traceDigest = DigestSchema.parse(traceDigestInput)
    const finalizedOutcome = FinalizedVerifierOutcomeSchema.parse(finalizedOutcomeInput)
    const version = context.versions.find((entry) => entry.version_id === versionId)
    const studyCase = context.cases.find(
      (candidate) => candidate.case_id === finalizedOutcome.case_id,
    )
    if (version === undefined || studyCase === undefined) throw invalidEvidence()
    return projectParsedFinalVerifierEvidenceOutcome(
      context,
      versionId,
      traceDigest,
      finalizedOutcome,
      version,
      studyCase,
    )
  } catch {
    throw invalidEvidence()
  }
}

function projectParsedFinalVerifierEvidenceOutcome(
  context: FinalVerifierBindingContext,
  versionId: z.infer<typeof VersionIdSchema>,
  traceDigest: string,
  finalizedOutcome: FinalizedVerifierOutcome,
  version: FinalVerifierBindingContext["versions"][number],
  studyCase: FinalVerifierBindingContext["cases"][number],
): FinalVerifierEvidenceOutcome {
  const runId = deriveFinalVerifierArmRunId(context.source_context_digest, versionId)
  if (
    finalizedOutcome.context_digest !== context.source_context_digest ||
    finalizedOutcome.case_id !== studyCase.case_id ||
    finalizedOutcome.run_id !== runId ||
    finalizedOutcome.variant_id !== versionId ||
    finalizedOutcome.config_hash !== context.project_config_digest ||
    finalizedOutcome.version_config_digest !== version.config_digest ||
    finalizedOutcome.harness_version !== version.harness_version ||
    finalizedOutcome.snapshot_digest !== version.snapshot_digest ||
    finalizedOutcome.trace_digest !== traceDigest ||
    finalizedOutcome.verifier.verifier_id !== studyCase.verifier_id ||
    finalizedOutcome.verifier.verifier_digest !== studyCase.verifier_digest
  )
    throw invalidEvidence()

  return FinalVerifierEvidenceOutcomeSchema.parse({
    schema: "goppi.final_verifier_evidence_outcome.v1",
    data_role: "final",
    split: "sealed_test",
    study_id: context.study_id,
    context_digest: context.source_context_digest,
    case_id: studyCase.case_id,
    run_id: runId,
    version_id: versionId,
    project_config_digest: context.project_config_digest,
    version_config_digest: version.config_digest,
    harness_version: version.harness_version,
    snapshot_digest: version.snapshot_digest,
    trace_digest: traceDigest,
    task_instruction_digest: studyCase.task_instruction_digest,
    verifier: {
      verifier_id: studyCase.verifier_id,
      verifier_digest: studyCase.verifier_digest,
      verifier_runtime_digest: studyCase.verifier_runtime_digest,
    },
    outcome: finalizedOutcome.outcome,
  })
}

/** One final arm run-id owner shared by preparation, preflight and evidence binding. */
export function deriveFinalVerifierArmRunId(
  contextDigestInput: string,
  versionIdInput: z.infer<typeof VersionIdSchema>,
): string {
  const contextDigest = DigestSchema.parse(contextDigestInput)
  const versionId = VersionIdSchema.parse(versionIdInput)
  return calculateLengthPrefixedSha256([FINAL_ARM_RUN_DOMAIN, contextDigest, versionId])
}

function invalidEvidence(): TypeError {
  return new TypeError("FINAL_VERIFIER_EVIDENCE_INVALID")
}
