import type { HarnessComponent, HarnessManifest } from "../contracts/common.js"
import { sealPatchManifestV2 } from "../contracts/patch-manifest-v2.js"
import type { ProposalRequest, ProposalResult } from "./contracts.js"
import { ProposalRequestSchema, sealProposalArtifact } from "./contracts.js"
import { generateEvolveBlockEdit } from "./diff.js"
import {
  calculateComponentSnapshotDigest,
  calculateHarnessFileDigest,
  calculateHarnessManifestDigest,
} from "./digests.js"
import { ProposalError } from "./errors.js"
import { validateProviderPolicy } from "./policy.js"
import { digestProviderOutput } from "./provenance.js"
import type { ProposalProvider } from "./providers.js"
import { parseProviderProposal } from "./providers.js"
import type { ProposalStore } from "./store.js"

export type ProposeReviewInput = Readonly<{
  readonly request: unknown
  readonly provider: ProposalProvider
  readonly store: ProposalStore
}>

export async function proposeReviewArtifact(input: ProposeReviewInput): Promise<ProposalResult> {
  const parsed = ProposalRequestSchema.safeParse(input.request)
  if (!parsed.success) {
    throw new ProposalError("REQUEST_REJECTED", "proposal request violates schema")
  }
  const request = parsed.data
  const preflight = diagnoseAttribution(request)
  if (preflight !== undefined) return preflight

  const providerOutput = await input.provider.generate({
    failureSummary: request.failure_summary,
    target: request.target,
  })
  const proposal = parseProviderProposal(providerOutput)
  validateProviderPolicy({ request, proposal, provider: input.provider })
  const block = request.target.evolve_blocks.find(
    (candidate) => candidate.id === proposal.evolve_block_id,
  )
  if (block === undefined) {
    throw new ProposalError("TARGET_MISMATCH", "evolve block disappeared after validation")
  }
  const edit = generateEvolveBlockEdit({
    path: proposal.path,
    content: request.target.content,
    startMarker: block.start_marker,
    endMarker: block.end_marker,
    replacement: proposal.replacement,
  })
  const beforeDigest = calculateHarnessFileDigest(request.target.content)
  const afterDigest = calculateHarnessFileDigest(edit.afterContent)
  const candidateFiles = request.target.component_files.map((file) =>
    file.path === proposal.path ? { ...file, digest: afterDigest } : file,
  )
  const candidateComponentDigest = calculateComponentSnapshotDigest(candidateFiles)
  const candidateManifest = updateManifest(
    request.parent.manifest,
    proposal.component,
    candidateComponentDigest,
  )
  const manifest = sealPatchManifestV2({
    schema: "goppi.patch_manifest.v2",
    patch_id: request.proposal_id,
    created_at: request.created_at,
    parent: request.parent,
    candidate: {
      harness_version: calculateHarnessManifestDigest(candidateManifest),
      manifest: candidateManifest,
    },
    attribution: { mode: "single_component", component: proposal.component },
    evidence_refs: request.failure_summary.evidence_refs,
    root_cause: {
      component: proposal.component,
      hypothesis: proposal.root_cause_hypothesis,
      evidence_refs: request.failure_summary.attributions[0]?.evidence_refs ?? [],
    },
    changes: [
      {
        component: proposal.component,
        path: proposal.path,
        operation: "modify",
        before_digest: beforeDigest,
        after_digest: afterDigest,
      },
    ],
    prediction: proposal.prediction,
    constraints: { write_scope: "harness_only", rollout_budget: proposal.rollout_budget },
  })
  const artifact = sealProposalArtifact({
    schema: "goppi.review_proposal.v1",
    proposal_id: request.proposal_id,
    manifest,
    provider: { identity: input.provider.identity, output_digest: digestProviderOutput(proposal) },
    unified_diff: edit.unifiedDiff,
    target: {
      component: proposal.component,
      path: proposal.path,
      evolve_block_id: proposal.evolve_block_id,
      before_digest: beforeDigest,
      after_digest: afterDigest,
    },
    authority: { human_review: "required", apply_authorized: false, merge_authorized: false },
  })
  const stored = await input.store.put(artifact)
  return { kind: "proposal", artifact, ...stored }
}

function diagnoseAttribution(
  request: ProposalRequest,
): Extract<ProposalResult, { kind: "no_proposal" }> | undefined {
  if (request.failure_summary.evidence_strength === "weak") {
    return { kind: "no_proposal", reason: "insufficient_evidence" }
  }
  if (request.failure_summary.evidence_strength === "ambiguous") {
    return { kind: "no_proposal", reason: "ambiguous_attribution" }
  }
  const components = new Set(request.failure_summary.attributions.map((item) => item.component))
  if (components.size !== 1) return { kind: "no_proposal", reason: "ablation_required" }
  const attribution = request.failure_summary.attributions[0]
  if (attribution?.component !== request.target.component) {
    return { kind: "no_proposal", reason: "ablation_required" }
  }
  return undefined
}

function updateManifest(
  manifest: HarnessManifest,
  component: HarnessComponent,
  digest: string,
): HarnessManifest {
  switch (component) {
    case "system_prompt":
      return { ...manifest, system_prompt: digest }
    case "tool_descriptions":
      return { ...manifest, tool_descriptions: digest }
    case "tool_implementations":
      return { ...manifest, tool_implementations: digest }
    case "middleware":
      return { ...manifest, middleware: digest }
    case "skills":
      return { ...manifest, skills: digest }
    case "subagents":
      return { ...manifest, subagents: digest }
    case "memory":
      return { ...manifest, memory: digest }
  }
}
