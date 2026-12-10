export const EvidenceAssemblyErrorCode = {
  invalidInput: "invalid_input",
  unsupportedStage: "unsupported_stage",
  duplicateClaim: "duplicate_claim",
  unexpectedClaim: "unexpected_claim",
  mixedStage: "mixed_stage",
  mixedVariant: "mixed_variant",
  mixedConfig: "mixed_config",
  mixedAgentVersion: "mixed_agent_version",
  mixedAgentManifest: "mixed_agent_manifest",
  caseCoverageMismatch: "case_coverage_mismatch",
  stageMismatch: "stage_mismatch",
  configMismatch: "config_mismatch",
  provenanceMismatch: "provenance_mismatch",
  sameVariant: "same_variant",
  parentHarnessMismatch: "parent_harness_mismatch",
  candidateHarnessMismatch: "candidate_harness_mismatch",
} as const

export type EvidenceAssemblyErrorCode =
  (typeof EvidenceAssemblyErrorCode)[keyof typeof EvidenceAssemblyErrorCode]

export class EvidenceAssemblyError extends Error {
  readonly code: EvidenceAssemblyErrorCode

  constructor(code: EvidenceAssemblyErrorCode, message: string, cause?: unknown) {
    if (cause === undefined) {
      super(message)
    } else {
      super(message, { cause })
    }
    this.name = "EvidenceAssemblyError"
    this.code = code
  }
}
