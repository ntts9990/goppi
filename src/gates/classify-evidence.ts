import type { EvidenceBundleV2 } from "../evidence/evidence-contract.js"
import { type GateClaimPolicy, requirementsForStage } from "../evidence/gate-claim-policy.js"
import type { EvaluationClassification } from "../lifecycle/classification.js"
import type { AcceptanceReasonCode } from "./decision-contract.js"

export type EvidenceClassification = Readonly<{
  classification: EvaluationClassification
  reason_codes: readonly AcceptanceReasonCode[]
}>

/** Internal judgment input. Each source validates its full evidence contract first. */
type ClassifiableEvidence = Pick<EvidenceBundleV2, "basis" | "signals" | "hard_failures">

export type EvidenceReadSummary = Readonly<{
  has_hard_failure: boolean
  has_disqualifying_failure: boolean
  has_validity_failure: boolean
  has_missing_required_claim: boolean
  has_warning: boolean
  has_not_measured: boolean
  reason_codes: readonly AcceptanceReasonCode[]
}>

/** Summarizes trusted evidence using only policy effects and method-agnostic reads. */
export function summarizeEvidence(
  policy: GateClaimPolicy,
  evidence: ClassifiableEvidence,
): EvidenceReadSummary {
  const requirements = requirementsForStage(policy, evidence.basis)
  const readsByClaim = new Map(evidence.signals.map((signal) => [signal.claim_id, signal.read]))
  let hasDisqualifyingFailure = false
  let hasValidityFailure = false
  let hasMissing = false
  let hasWarning = false
  let hasNotMeasured = false

  for (const requirement of requirements) {
    const read = readsByClaim.get(requirement.claim_id)
    if (read === undefined) {
      hasMissing = true
      continue
    }
    switch (read) {
      case "pass":
        break
      case "warn":
        hasWarning = true
        break
      case "not_measured":
        hasNotMeasured = true
        break
      case "fail":
        if (requirement.effect === "disqualifying") {
          hasDisqualifyingFailure = true
        } else {
          hasValidityFailure = true
        }
        break
      default:
        assertNever(read)
    }
  }

  const summary = {
    has_hard_failure: evidence.hard_failures.length > 0,
    has_disqualifying_failure: hasDisqualifyingFailure,
    has_validity_failure: hasValidityFailure,
    has_missing_required_claim: hasMissing,
    has_warning: hasWarning,
    has_not_measured: hasNotMeasured,
  }
  return { ...summary, reason_codes: collectMeasurementReasons(summary) }
}

/** Applies pre-confirm acceptance semantics to a generic evidence summary. */
export function classifyEvidence(
  policy: GateClaimPolicy,
  evidence: ClassifiableEvidence,
): EvidenceClassification {
  const summary = summarizeEvidence(policy, evidence)
  if (summary.has_hard_failure || summary.has_disqualifying_failure) {
    return { classification: "rejected", reason_codes: summary.reason_codes }
  }
  if (
    summary.has_validity_failure ||
    summary.has_missing_required_claim ||
    summary.has_warning ||
    summary.has_not_measured
  ) {
    return { classification: "indeterminate", reason_codes: summary.reason_codes }
  }
  return evidence.basis === "held_out"
    ? { classification: "confirmed", reason_codes: ["stage_confirmed"] }
    : { classification: "screened", reason_codes: ["stage_screened"] }
}

function collectMeasurementReasons(
  summary: EvidenceReadSummaryInput,
): readonly AcceptanceReasonCode[] {
  const reasons: AcceptanceReasonCode[] = []
  if (summary.has_hard_failure) reasons.push("hard_failure")
  if (summary.has_disqualifying_failure) reasons.push("disqualifying_claim_failed")
  if (summary.has_validity_failure) reasons.push("validity_claim_failed")
  if (summary.has_missing_required_claim) reasons.push("missing_required_claim")
  if (summary.has_warning) reasons.push("claim_warn")
  if (summary.has_not_measured) reasons.push("claim_not_measured")
  return reasons
}

type EvidenceReadSummaryInput = Omit<EvidenceReadSummary, "reason_codes">

function assertNever(value: never): never {
  throw new TypeError(`Unexpected measurement read: ${value}`)
}
