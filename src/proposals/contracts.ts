import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema, HarnessComponentSchema, HarnessManifestSchema } from "../contracts/common.js"
import { HarnessPathSchema, isHarnessComponentPath } from "../contracts/harness-path.js"
import { PatchManifestV2Schema } from "../contracts/patch-manifest-v2.js"
import { calculateComponentSnapshotDigest, calculateHarnessFileDigest } from "./digests.js"
import { ProposalProviderProvenanceSchema } from "./provenance.js"

const SafeHarnessPathSchema = HarnessPathSchema.refine((path) => !hasPathControlCharacter(path), {
  message: "path cannot contain control or line-separator characters",
})

function hasPathControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0)
    if (code <= 31 || code === 127 || code === 0x2028 || code === 0x2029) return true
  }
  return false
}

const EvidenceReferenceSchema = z
  .object({ kind: z.enum(["trace", "evidence", "decision"]), digest: DigestSchema })
  .strict()
  .readonly()

const AttributionSummarySchema = z
  .object({
    component: HarnessComponentSchema,
    evidence_refs: z.array(DigestSchema).min(1).readonly(),
  })
  .strict()
  .readonly()

export const RedactedFailureSummarySchema = z
  .object({
    schema: z.literal("goppi.redacted_failure_summary.v1"),
    summary_id: z.string().trim().min(1),
    evidence_strength: z.enum(["strong", "weak", "ambiguous"]),
    failure_code: z.string().regex(/^[a-z][a-z0-9_]*$/),
    hypothesis: z.string().trim().min(1).max(1_000),
    attributions: z.array(AttributionSummarySchema).min(1).readonly(),
    evidence_refs: z.array(EvidenceReferenceSchema).min(1).readonly(),
    redaction: z
      .object({
        status: z.literal("redacted"),
        confirm_material: z.literal(false),
        solution_material: z.literal(false),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()

const EvolveBlockSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9_-]*$/),
    start_marker: z.string().trim().min(1),
    end_marker: z.string().trim().min(1),
  })
  .strict()
  .readonly()
  .refine((block) => block.start_marker !== block.end_marker, {
    message: "evolve block markers must differ",
  })

const TargetSnapshotSchema = z
  .object({
    component: HarnessComponentSchema,
    path: SafeHarnessPathSchema,
    content: z.string().max(256_000),
    component_files: z
      .array(z.object({ path: SafeHarnessPathSchema, digest: DigestSchema }).strict().readonly())
      .min(1)
      .max(10_000)
      .readonly(),
    evolve_blocks: z.array(EvolveBlockSchema).min(1).max(64).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((target, context) => {
    const paths = target.component_files.map((file) => file.path)
    if (new Set(paths).size !== paths.length) {
      context.addIssue({ code: "custom", message: "component snapshot paths must be unique" })
    }
    if (
      target.component_files.some((file) => !isHarnessComponentPath(target.component, file.path))
    ) {
      context.addIssue({ code: "custom", message: "component snapshot path has wrong component" })
    }
    const targetFile = target.component_files.find((file) => file.path === target.path)
    if (targetFile?.digest !== calculateHarnessFileDigest(target.content)) {
      context.addIssue({ code: "custom", message: "target content digest must match snapshot" })
    }
  })

export const ProposalRequestSchema = z
  .object({
    schema: z.literal("goppi.proposal_request.v1"),
    proposal_id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
    created_at: z.string().datetime(),
    parent: z
      .object({ harness_version: DigestSchema, manifest: HarnessManifestSchema })
      .strict()
      .readonly(),
    failure_summary: RedactedFailureSummarySchema,
    target: TargetSnapshotSchema,
    limits: z
      .object({
        max_runs: z.number().int().positive().max(10_000),
        max_cost_usd: z.number().nonnegative().max(1_000_000),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((request, context) => {
    const componentDigest = calculateComponentSnapshotDigest(request.target.component_files)
    if (request.parent.manifest[request.target.component] !== componentDigest) {
      context.addIssue({ code: "custom", message: "component snapshot must match parent manifest" })
    }
  })

export type ProposalRequest = z.infer<typeof ProposalRequestSchema>

const RegressionPredictionSchema = z
  .object({
    risk: z.string().trim().min(1).max(1_000),
    case_ids: z
      .array(z.string().regex(/^explore:[a-zA-Z0-9._-]+$/))
      .min(1)
      .readonly(),
  })
  .strict()
  .readonly()

export const ProviderProposalSchema = z
  .object({
    schema: z.literal("goppi.provider_proposal.v1"),
    component: HarnessComponentSchema,
    path: SafeHarnessPathSchema,
    evolve_block_id: z.string().regex(/^[a-z][a-z0-9_-]*$/),
    root_cause_hypothesis: z.string().trim().min(1).max(1_000),
    replacement: z.string().min(1).max(128_000),
    prediction: z
      .object({
        benefit: z.string().trim().min(1).max(1_000),
        regressions: z.array(RegressionPredictionSchema).min(1).max(32).readonly(),
      })
      .strict()
      .readonly(),
    rollout_budget: z
      .object({
        max_runs: z.number().int().positive(),
        max_cost_usd: z.number().nonnegative(),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()

export type ProviderProposal = z.infer<typeof ProviderProposalSchema>

export const ProposalArtifactPayloadSchema = z
  .object({
    schema: z.literal("goppi.review_proposal.v1"),
    proposal_id: z.string().min(1),
    manifest: PatchManifestV2Schema,
    provider: ProposalProviderProvenanceSchema,
    unified_diff: z.string().min(1),
    target: z
      .object({
        component: HarnessComponentSchema,
        path: SafeHarnessPathSchema,
        evolve_block_id: z.string().min(1),
        before_digest: DigestSchema,
        after_digest: DigestSchema,
      })
      .strict()
      .readonly(),
    authority: z
      .object({
        human_review: z.literal("required"),
        apply_authorized: z.literal(false),
        merge_authorized: z.literal(false),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()

export const ProposalArtifactSchema = ProposalArtifactPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((artifact, context) => {
    validateArtifactBindings(artifact, context)
    if (artifact.content_digest !== calculateProposalArtifactDigest(artifact)) {
      context.addIssue({ code: "custom", message: "proposal artifact digest mismatch" })
    }
  })

export type ProposalArtifact = z.infer<typeof ProposalArtifactSchema>

export type NoProposalReason =
  | "insufficient_evidence"
  | "ambiguous_attribution"
  | "ablation_required"

export type ProposalResult =
  | Readonly<{ readonly kind: "no_proposal"; readonly reason: NoProposalReason }>
  | Readonly<{
      readonly kind: "proposal"
      readonly artifact: ProposalArtifact
      readonly artifactPath: string
      readonly diffPath: string
    }>

export function sealProposalArtifact(input: unknown): ProposalArtifact {
  const payload = ProposalArtifactPayloadSchema.parse(input)
  return ProposalArtifactSchema.parse({
    ...payload,
    content_digest: calculateProposalArtifactDigest(payload),
  })
}

export function calculateProposalArtifactDigest(
  artifact: z.infer<typeof ProposalArtifactPayloadSchema> | ProposalArtifact,
): string {
  const payload = "content_digest" in artifact ? withoutDigest(artifact) : artifact
  return calculateLengthPrefixedSha256(["goppi:review-proposal:v1", canonicalJson(payload)])
}

function withoutDigest(artifact: ProposalArtifact): z.infer<typeof ProposalArtifactPayloadSchema> {
  const { content_digest: _digest, ...payload } = artifact
  return ProposalArtifactPayloadSchema.parse(payload)
}

function validateArtifactBindings(
  artifact: z.infer<typeof ProposalArtifactPayloadSchema>,
  context: z.RefinementCtx,
): void {
  const [change, ...additionalChanges] = artifact.manifest.changes
  const attribution = artifact.manifest.attribution
  const isBound =
    change !== undefined &&
    additionalChanges.length === 0 &&
    change.operation === "modify" &&
    change.component === artifact.target.component &&
    change.path === artifact.target.path &&
    change.before_digest === artifact.target.before_digest &&
    change.after_digest === artifact.target.after_digest &&
    attribution.mode === "single_component" &&
    attribution.component === artifact.target.component &&
    artifact.proposal_id === artifact.manifest.patch_id
  if (!isBound) {
    context.addIssue({ code: "custom", message: "proposal target and manifest bindings differ" })
  }
  const header = `--- a/${artifact.target.path}\n+++ b/${artifact.target.path}\n@@ `
  if (!artifact.unified_diff.startsWith(header)) {
    context.addIssue({ code: "custom", message: "proposal diff header does not match target" })
  }
}
