import { ZodError, z } from "zod"

import { VerifierEvidenceBundleSchema } from "../binding/types.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { HardFailureSchema } from "../contracts/common.js"
import { PatchManifestV2Schema } from "../contracts/patch-manifest-v2.js"
import { EvidenceAssemblyError, EvidenceAssemblyErrorCode } from "./errors.js"
import {
  type EvidenceBundleV2,
  EvidenceBundleV2PayloadSchema,
  EvidenceBundleV2Schema,
  ObservationSummaryV2Schema,
} from "./evidence-contract.js"
import { calculateEvidenceBundleV2Digest } from "./evidence-digest.js"
import {
  ComparisonGateSchema,
  GateClaimPolicySchema,
  requirementsForStage,
} from "./gate-claim-policy.js"
import { type EvidenceSignal, EvidenceSignalSchema } from "./measurement.js"
import { validatePairedVerifierEvidence } from "./paired-verifier-evidence.js"

const EvidenceAssemblyInputSchema = z
  .object({
    patch: PatchManifestV2Schema,
    policy: GateClaimPolicySchema,
    baseline: VerifierEvidenceBundleSchema,
    candidate: VerifierEvidenceBundleSchema,
    observations: ObservationSummaryV2Schema,
    signals: z.array(EvidenceSignalSchema).readonly(),
    hard_failures: z.array(HardFailureSchema).readonly(),
    limitations: z.array(z.string().trim().min(1)).readonly(),
  })
  .strict()
  .readonly()

export type EvidenceAssemblyInput = z.input<typeof EvidenceAssemblyInputSchema>

export function assembleEvidence(input: unknown, comparison = false): EvidenceBundleV2 {
  const request = comparison
    ? EvidenceAssemblyInputSchema.unwrap().extend({ policy: ComparisonGateSchema }).parse(input)
    : parseAssemblyInput(input)
  const pair = validatePairedVerifierEvidence(request.patch, request.baseline, request.candidate)
  validateClaimSet(request.signals, request.policy, pair.stage)
  const payload = EvidenceBundleV2PayloadSchema.parse({
    schema: "goppi.evidence.v2",
    patch_id: request.patch.patch_id,
    patch_manifest_digest: request.patch.content_digest,
    claim_policy_digest: request.policy.content_digest,
    baseline: {
      variant_id: pair.baseline_variant_id,
      verifier_evidence_digest: pair.baseline_evidence_digest,
    },
    candidate: {
      variant_id: pair.candidate_variant_id,
      verifier_evidence_digest: pair.candidate_evidence_digest,
    },
    basis: pair.stage,
    provenance: {
      evalset_digest: pair.evalset_digest,
      split_policy_digest: pair.split_policy_digest,
      assignment_digest: pair.assignment_digest,
      config_hash: pair.config_hash,
    },
    observations: request.observations,
    signals: [...request.signals].sort(compareSignals),
    hard_failures: [...request.hard_failures].sort(compareText),
    limitations: [...request.limitations].sort(compareText),
  })
  return parseSealedEvidence({
    ...payload,
    content_digest: calculateEvidenceBundleV2Digest(payload),
  })
}

function parseAssemblyInput(input: unknown): z.output<typeof EvidenceAssemblyInputSchema> {
  try {
    return EvidenceAssemblyInputSchema.parse(input)
  } catch (error) {
    if (error instanceof ZodError) {
      throw new EvidenceAssemblyError(
        EvidenceAssemblyErrorCode.invalidInput,
        "evidence assembly input failed contract validation",
        error,
      )
    }
    throw error
  }
}

function parseSealedEvidence(input: unknown): EvidenceBundleV2 {
  try {
    return EvidenceBundleV2Schema.parse(input)
  } catch (error) {
    if (error instanceof ZodError) {
      throw new EvidenceAssemblyError(
        EvidenceAssemblyErrorCode.invalidInput,
        "assembled evidence failed contract validation",
        error,
      )
    }
    throw error
  }
}

function validateClaimSet(
  signals: readonly EvidenceSignal[],
  policy: z.output<typeof GateClaimPolicySchema>,
  stage: z.output<typeof EvidenceBundleV2PayloadSchema>["basis"],
): void {
  const expected = new Set(requirementsForStage(policy, stage).map((claim) => claim.claim_id))
  const seen = new Set<string>()
  for (const signal of signals) {
    if (seen.has(signal.claim_id)) {
      throw new EvidenceAssemblyError(
        EvidenceAssemblyErrorCode.duplicateClaim,
        `evidence contains duplicate claim ${signal.claim_id}`,
      )
    }
    if (!expected.has(signal.claim_id)) {
      throw new EvidenceAssemblyError(
        EvidenceAssemblyErrorCode.unexpectedClaim,
        `evidence contains unexpected claim ${signal.claim_id}`,
      )
    }
    seen.add(signal.claim_id)
  }
}

function compareSignals(left: EvidenceSignal, right: EvidenceSignal): number {
  return (
    compareText(left.claim_id, right.claim_id) ||
    compareText(left.kind, right.kind) ||
    compareText(canonicalJson(left), canonicalJson(right))
  )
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
