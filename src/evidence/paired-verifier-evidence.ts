import type { VerifierEvidenceBundle } from "../binding/types.js"
import { HarnessComponentSchema, type HarnessManifest } from "../contracts/common.js"
import type { PatchManifestV2 } from "../contracts/patch-manifest-v2.js"
import { type DevelopmentStage, DevelopmentStageSchema } from "../contracts/stage.js"
import { EvidenceAssemblyError, EvidenceAssemblyErrorCode } from "./errors.js"

type BundleIdentity = Readonly<{
  stage: DevelopmentStage
  variant_id: string
  config_hash: string
  harness_version: string
  manifest: HarnessManifest
  case_ids: readonly string[]
}>

export type PairedVerifierEvidence = Readonly<{
  stage: DevelopmentStage
  config_hash: string
  evalset_digest: string
  split_policy_digest: string
  assignment_digest: string
  baseline_variant_id: string
  candidate_variant_id: string
  baseline_evidence_digest: string
  candidate_evidence_digest: string
}>

export function validatePairedVerifierEvidence(
  patch: PatchManifestV2,
  baseline: VerifierEvidenceBundle,
  candidate: VerifierEvidenceBundle,
): PairedVerifierEvidence {
  const baselineIdentity = inspectBundle(baseline)
  const candidateIdentity = inspectBundle(candidate)
  requireEqualPairIdentity(baselineIdentity, candidateIdentity)
  requireSharedProvenance(baseline, candidate)
  if (baselineIdentity.variant_id === candidateIdentity.variant_id) {
    throw new EvidenceAssemblyError(
      EvidenceAssemblyErrorCode.sameVariant,
      "baseline and candidate verifier evidence must use distinct variants",
    )
  }
  requireHarnessIdentity(
    "parent",
    baselineIdentity,
    patch.parent.harness_version,
    patch.parent.manifest,
  )
  requireHarnessIdentity(
    "candidate",
    candidateIdentity,
    patch.candidate.harness_version,
    patch.candidate.manifest,
  )
  return {
    stage: baselineIdentity.stage,
    config_hash: baselineIdentity.config_hash,
    evalset_digest: baseline.evalset_digest,
    split_policy_digest: baseline.split_policy_digest,
    assignment_digest: baseline.assignment_digest,
    baseline_variant_id: baselineIdentity.variant_id,
    candidate_variant_id: candidateIdentity.variant_id,
    baseline_evidence_digest: baseline.content_digest,
    candidate_evidence_digest: candidate.content_digest,
  }
}

function inspectBundle(bundle: VerifierEvidenceBundle): BundleIdentity {
  const first = bundle.outcomes[0]
  if (first === undefined) {
    throw new EvidenceAssemblyError(
      EvidenceAssemblyErrorCode.invalidInput,
      "verifier evidence must contain at least one outcome",
    )
  }
  const stageResult = DevelopmentStageSchema.safeParse(first.split)
  if (!stageResult.success) {
    throw new EvidenceAssemblyError(
      EvidenceAssemblyErrorCode.unsupportedStage,
      "sealed report evidence cannot enter development evidence assembly",
      stageResult.error,
    )
  }
  for (const outcome of bundle.outcomes.slice(1)) {
    requireHomogeneousOutcome(first, outcome)
  }
  return {
    stage: stageResult.data,
    variant_id: first.variant_id,
    config_hash: first.config_hash,
    harness_version: first.agent.version,
    manifest: first.agent.manifest,
    case_ids: bundle.outcomes.map((outcome) => outcome.case_id).sort(compareText),
  }
}

function requireHomogeneousOutcome(
  reference: VerifierEvidenceBundle["outcomes"][number],
  outcome: VerifierEvidenceBundle["outcomes"][number],
): void {
  if (outcome.split !== reference.split) {
    throwMixed(EvidenceAssemblyErrorCode.mixedStage, "development stages")
  }
  if (outcome.variant_id !== reference.variant_id) {
    throwMixed(EvidenceAssemblyErrorCode.mixedVariant, "variant IDs")
  }
  if (outcome.config_hash !== reference.config_hash) {
    throwMixed(EvidenceAssemblyErrorCode.mixedConfig, "config hashes")
  }
  if (outcome.agent.version !== reference.agent.version) {
    throwMixed(EvidenceAssemblyErrorCode.mixedAgentVersion, "agent versions")
  }
  if (!sameManifest(outcome.agent.manifest, reference.agent.manifest)) {
    throwMixed(EvidenceAssemblyErrorCode.mixedAgentManifest, "agent manifests")
  }
}

function throwMixed(code: EvidenceAssemblyError["code"], field: string): never {
  throw new EvidenceAssemblyError(code, `verifier evidence contains mixed ${field}`)
}

function requireEqualPairIdentity(left: BundleIdentity, right: BundleIdentity): void {
  if (!sameItems(left.case_ids, right.case_ids)) {
    throw new EvidenceAssemblyError(
      EvidenceAssemblyErrorCode.caseCoverageMismatch,
      "baseline and candidate verifier evidence must cover equal case IDs",
    )
  }
  if (left.stage !== right.stage) {
    throw new EvidenceAssemblyError(
      EvidenceAssemblyErrorCode.stageMismatch,
      "baseline and candidate verifier evidence stages must match",
    )
  }
  if (left.config_hash !== right.config_hash) {
    throw new EvidenceAssemblyError(
      EvidenceAssemblyErrorCode.configMismatch,
      "baseline and candidate verifier evidence config hashes must match",
    )
  }
}

function requireSharedProvenance(
  left: VerifierEvidenceBundle,
  right: VerifierEvidenceBundle,
): void {
  if (
    left.evalset_digest !== right.evalset_digest ||
    left.split_policy_digest !== right.split_policy_digest ||
    left.assignment_digest !== right.assignment_digest
  ) {
    throw new EvidenceAssemblyError(
      EvidenceAssemblyErrorCode.provenanceMismatch,
      "baseline and candidate verifier evidence provenance must match",
    )
  }
}

function requireHarnessIdentity(
  role: "parent" | "candidate",
  identity: BundleIdentity,
  version: string,
  manifest: HarnessManifest,
): void {
  if (identity.harness_version === version && sameManifest(identity.manifest, manifest)) {
    return
  }
  const code =
    role === "parent"
      ? EvidenceAssemblyErrorCode.parentHarnessMismatch
      : EvidenceAssemblyErrorCode.candidateHarnessMismatch
  throw new EvidenceAssemblyError(code, `${role} verifier agent does not match its patch harness`)
}

function sameManifest(left: HarnessManifest, right: HarnessManifest): boolean {
  return HarnessComponentSchema.options.every((component) => left[component] === right[component])
}

function sameItems(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

function compareText(left: string, right: string): number {
  if (left < right) {
    return -1
  }
  if (left > right) {
    return 1
  }
  return 0
}
