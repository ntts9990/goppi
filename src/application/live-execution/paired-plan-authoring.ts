import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import {
  assertNotRemovedGoppiDocumentWithPolicy,
  DocumentVersionError,
} from "../../measurement/document-version.js"
import { PAIRED_BINARY_INTERVAL_METHOD } from "../../measurement/fixed-horizon.js"
import { PAIRED_BINARY_SCORE_METHOD } from "../../measurement/provider-claims.js"
import {
  ensurePrivateProjectJsonTemplate,
  type ReadProjectByteBudget,
  readProjectFile,
} from "../../project/artifacts.js"
import { shellSingleQuote } from "../../project/display-text.js"
import { loadStoredProposal } from "../../proposals/load.js"
import { LocalAaCaseIdSchema } from "../local-aa/identity-contracts.js"
import type { BaselineControlView, BaselineFailureSource } from "./baseline-failure-source.js"
import { SCHEDULED_NATIVE_PLAN_AUTHORING_SCHEMA } from "./native-plan.js"
import {
  NativeAuthoringPiRunnerSchema,
  NativeResourcesSchema,
  NativeVerifierSchema,
} from "./native-plan-profiles.js"
import { createPairedPlanPolicyWorksheet } from "./paired-plan-policy-worksheet.js"
import {
  calculateBaselineFailureEvidenceDigest,
  loadCurrentBaselineFailureHarness,
} from "./proposal-import.js"
import { resolveLocalReference } from "./references.js"

const MIB = 1_024 * 1_024
const PROPOSAL_READ_LIMIT = 2 * MIB
const PROPOSAL_READ_BUDGET = 4 * MIB
const WORKSHEET_LIMIT = 8 * MIB
const EXISTING_WORKSHEET_LIMIT = 8 * MIB
const DRAFT_DOMAIN = "goppi:paired-plan-authoring-draft:v1"
const RepeatsTextSchema = z.string().regex(/^(?:[1-9]|[1-9][0-9]|100)$/u)
const UnsafeCliCaseId = /[\p{C}\p{Zl}\p{Zp}]/u
const AuthoringPathSchema = z
  .string()
  .regex(/^\.goppi\/authoring\/native-plan-[a-f0-9]{64}\.json$/u)

const PAIRED_PLAN_REVIEW_FIELDS = ["measurement_policy", "gate_policy"] as const

/** A worksheet that is already at the output path must keep the current authoring schema and bindings. */
const ExistingBindingSchema = z
  .object({
    schema: z.literal(SCHEDULED_NATIVE_PLAN_AUTHORING_SCHEMA),
    backend: z.literal("native"),
    plan_id: LocalAliasSchema,
    approved_draft: DigestSchema,
    proposal: DigestSchema,
    runner: NativeAuthoringPiRunnerSchema,
    verifier: NativeVerifierSchema,
    resources: NativeResourcesSchema,
    repeats: z.number().int().min(1).max(100),
  })
  .passthrough()

export const PairedPlanDraftResultSchema = z
  .object({
    schema: z.literal("goppi.paired_plan_draft_result.v1"),
    action: z.literal("native_plan_draft"),
    draft_status: z.enum(["created", "existing_preserved"]),
    plan_id: LocalAliasSchema,
    output_path: AuthoringPathSchema,
    proposal_digest: DigestSchema,
    source_result_digest: DigestSchema,
    case_id: LocalAaCaseIdSchema,
    repeats: z.number().int().min(1).max(100),
    review_fields: z.tuple([z.literal("measurement_policy"), z.literal("gate_policy")]),
    analysis_method: z.literal(PAIRED_BINARY_SCORE_METHOD),
    interval_method: z.literal(PAIRED_BINARY_INTERVAL_METHOD),
    model_contacted: z.literal(false),
    credentials_read: z.literal(false),
    execution_started: z.literal(false),
    plan_sealed: z.literal(false),
    next_action: z.string().min(1),
    next_command: z.string().min(1),
  })
  .strict()
  .readonly()

export type PairedPlanDraftResult = z.infer<typeof PairedPlanDraftResultSchema>

export class PairedPlanDraftError extends Error {
  readonly name = "PairedPlanDraftError"
  constructor(
    readonly code:
      | "PAIRED_PLAN_DRAFT_INPUT_INVALID"
      | "PAIRED_PLAN_DRAFT_SOURCE_INVALID"
      | "PAIRED_PLAN_DRAFT_OUTPUT_INVALID",
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

/** The CLI can carry this ID in one quoted argument without changing its stored bytes. */
export function isPairedPlanCliCaseId(value: string): boolean {
  return (
    LocalAaCaseIdSchema.safeParse(value).success &&
    !value.startsWith("--") &&
    !UnsafeCliCaseId.test(value)
  )
}

export async function authorPairedPlanDraft(
  input: Readonly<{
    projectRoot: string
    proposal: string
    alias: string
    caseId: string
    repeats: string
  }>,
  baselineSource: Pick<BaselineFailureSource, "loadControlSource" | "loadFailureProjection">,
): Promise<PairedPlanDraftResult> {
  const alias = LocalAliasSchema.safeParse(input.alias)
  const caseId = LocalAaCaseIdSchema.safeParse(input.caseId)
  const repeatsText = RepeatsTextSchema.safeParse(input.repeats)
  if (
    !alias.success ||
    !caseId.success ||
    !isPairedPlanCliCaseId(input.caseId) ||
    !repeatsText.success
  )
    throw new PairedPlanDraftError("PAIRED_PLAN_DRAFT_INPUT_INVALID")
  const repeats = Number(repeatsText.data)

  let proposalDigest: string
  try {
    proposalDigest = await resolveLocalReference(
      input.projectRoot,
      "proposal",
      input.proposal,
      boundedProposalReads(),
    )
  } catch (cause) {
    throw new PairedPlanDraftError("PAIRED_PLAN_DRAFT_SOURCE_INVALID", { cause })
  }

  let proposal: Awaited<ReturnType<typeof loadStoredProposal>>
  let baseline: Awaited<ReturnType<typeof loadCurrentBaselineFailureHarness>>
  let controls: BaselineControlView
  try {
    proposal = await loadStoredProposal(input.projectRoot, proposalDigest, boundedProposalReads())
    baseline = await loadCurrentBaselineFailureHarness(
      { projectRoot: input.projectRoot, alias: alias.data, caseId: caseId.data },
      baselineSource,
    )
    controls = await baselineSource.loadControlSource({
      projectRoot: input.projectRoot,
      alias: alias.data,
    })
    validateSourceBindings({ proposal, proposalDigest, baseline, controls })
    const currentProposalDigest = await resolveLocalReference(
      input.projectRoot,
      "proposal",
      input.proposal,
      boundedProposalReads(),
    )
    if (currentProposalDigest !== proposalDigest)
      throw new PairedPlanDraftError("PAIRED_PLAN_DRAFT_SOURCE_INVALID")
  } catch (cause) {
    if (cause instanceof PairedPlanDraftError) throw cause
    throw new PairedPlanDraftError("PAIRED_PLAN_DRAFT_SOURCE_INVALID", { cause })
  }

  const approvedDraft = controls.preparation.approved.draft_digest
  const runner = NativeAuthoringPiRunnerSchema.parse(controls.plan.runner)
  const hex = calculateLengthPrefixedSha256([
    DRAFT_DOMAIN,
    proposalDigest,
    baseline.failure.source_result_digest,
    baseline.failure.preparation_digest,
    baseline.failure.case_id,
    approvedDraft,
    baseline.failure.harness_version,
    canonicalJson(baseline.failure.harness_manifest),
    String(repeats),
  ]).slice("sha256:".length)
  const planId = LocalAliasSchema.parse(`paired-plan-${hex}`)
  const outputPath = AuthoringPathSchema.parse(`.goppi/authoring/native-plan-${hex}.json`)
  const fixed = {
    // A new worksheet seals the per-case arm order.
    schema: SCHEDULED_NATIVE_PLAN_AUTHORING_SCHEMA as typeof SCHEDULED_NATIVE_PLAN_AUTHORING_SCHEMA,
    backend: "native" as const,
    plan_id: planId,
    approved_draft: approvedDraft,
    proposal: proposalDigest,
    runner,
    verifier: controls.plan.verifier,
    resources: controls.plan.resources,
    repeats,
  }
  const worksheet = {
    ...fixed,
    ...createPairedPlanPolicyWorksheet(repeats),
  }
  if (Buffer.byteLength(`${canonicalJson(worksheet)}\n`, "utf8") > WORKSHEET_LIMIT)
    throw new PairedPlanDraftError("PAIRED_PLAN_DRAFT_OUTPUT_INVALID")

  let state: "created" | "existing"
  try {
    state = await ensurePrivateProjectJsonTemplate(input.projectRoot, outputPath, worksheet)
    if (state === "existing") {
      const existing = JSON.parse(
        await readProjectFile(input.projectRoot, outputPath, {
          maxBytes: EXISTING_WORKSHEET_LIMIT,
          budget: { remainingBytes: EXISTING_WORKSHEET_LIMIT },
        }),
      ) as unknown
      assertNotRemovedGoppiDocumentWithPolicy(existing)
      if (!matchesFixedBindings(existing, fixed))
        throw new PairedPlanDraftError("PAIRED_PLAN_DRAFT_OUTPUT_INVALID")
    }
  } catch (cause) {
    if (cause instanceof DocumentVersionError || cause instanceof PairedPlanDraftError) throw cause
    throw new PairedPlanDraftError("PAIRED_PLAN_DRAFT_OUTPUT_INVALID", { cause })
  }

  const nextCommand = `goppi config plan seal --spec ${shellSingleQuote(outputPath)} --for-self-improvement-gate --human`
  return PairedPlanDraftResultSchema.parse({
    schema: "goppi.paired_plan_draft_result.v1",
    action: "native_plan_draft",
    draft_status: state === "created" ? "created" : "existing_preserved",
    plan_id: planId,
    output_path: outputPath,
    proposal_digest: proposalDigest,
    source_result_digest: baseline.failure.source_result_digest,
    case_id: baseline.failure.case_id,
    repeats,
    review_fields: [...PAIRED_PLAN_REVIEW_FIELDS],
    analysis_method: PAIRED_BINARY_SCORE_METHOD,
    interval_method: PAIRED_BINARY_INTERVAL_METHOD,
    model_contacted: false,
    credentials_read: false,
    execution_started: false,
    plan_sealed: false,
    next_action: `Use this v2 worksheet only for a self-improvement gate. After completing and reviewing ${PAIRED_PLAN_REVIEW_FIELDS.join(" and ")}, seal: ${nextCommand}`,
    next_command: nextCommand,
  })
}

function boundedProposalReads(): Readonly<{
  maxBytes: number
  budget: ReadProjectByteBudget
}> {
  return { maxBytes: PROPOSAL_READ_LIMIT, budget: { remainingBytes: PROPOSAL_READ_BUDGET } }
}

function validateSourceBindings(
  input: Readonly<{
    proposal: Awaited<ReturnType<typeof loadStoredProposal>>
    proposalDigest: string
    baseline: Awaited<ReturnType<typeof loadCurrentBaselineFailureHarness>>
    controls: BaselineControlView
  }>,
): void {
  const { proposal, proposalDigest, baseline, controls } = input
  const { failure, inventory } = baseline
  const evidenceDigest = calculateBaselineFailureEvidenceDigest(failure)
  const expectedEvidence = [{ kind: "evidence", digest: evidenceDigest }]
  const plan = controls.plan
  const preparation = controls.preparation
  const result = controls.result
  if (
    proposal.content_digest !== proposalDigest ||
    proposal.provider.identity.kind !== "imported" ||
    proposal.manifest.parent.harness_version !== failure.harness_version ||
    canonicalJson(proposal.manifest.parent.manifest) !== canonicalJson(failure.harness_manifest) ||
    canonicalJson(proposal.manifest.parent.manifest) !== canonicalJson(inventory.manifest) ||
    canonicalJson(proposal.manifest.evidence_refs) !== canonicalJson(expectedEvidence) ||
    canonicalJson(proposal.manifest.root_cause.evidence_refs) !== canonicalJson([evidenceDigest]) ||
    result.content_digest !== failure.source_result_digest ||
    preparation.content_digest !== failure.preparation_digest ||
    result.preparation_digest !== preparation.content_digest ||
    result.plan_digest !== plan.content_digest ||
    plan.approved_draft !== preparation.approved.draft_digest ||
    preparation.approved.evalset_digest !== failure.evalset_digest ||
    preparation.approved.assignment_digest !== failure.assignment_digest ||
    preparation.harness.harness_version !== failure.harness_version ||
    canonicalJson(preparation.harness.manifest) !== canonicalJson(failure.harness_manifest) ||
    plan.runner.profile !== "pi_1_8_0" ||
    !NativeAuthoringPiRunnerSchema.safeParse(plan.runner).success ||
    preparation.schema !== "goppi.baseline_discovery_preparation.v2" ||
    preparation.runner_material.profile !== "pi_1_8_0" ||
    result.schema !== "goppi.baseline_discovery_result.v2" ||
    result.runner_profile !== "pi_1_8_0"
  )
    throw new PairedPlanDraftError("PAIRED_PLAN_DRAFT_SOURCE_INVALID")
}

function matchesFixedBindings(
  value: unknown,
  fixed: z.infer<typeof ExistingBindingSchema>,
): boolean {
  const parsed = ExistingBindingSchema.safeParse(value)
  if (!parsed.success) return false
  const existing = parsed.data
  return (
    existing.backend === fixed.backend &&
    existing.plan_id === fixed.plan_id &&
    existing.approved_draft === fixed.approved_draft &&
    existing.proposal === fixed.proposal &&
    canonicalJson(existing.runner) === canonicalJson(fixed.runner) &&
    canonicalJson(existing.verifier) === canonicalJson(fixed.verifier) &&
    canonicalJson(existing.resources) === canonicalJson(fixed.resources) &&
    existing.repeats === fixed.repeats
  )
}
