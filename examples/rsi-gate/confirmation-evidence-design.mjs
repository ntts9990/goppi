// Confirmation evidence v2 as a design, with one synthetic record. The contract is
// docs/RSI_GATE_CONTRACT.md. No value in this file comes from a real run.
//
// This contract version gives no `confirmed` result, and the gate does not read this record. The
// file shows what the record holds and what is still open before a person can confirm a result.
import { createHash } from "node:crypto"

import { caseListDigest, conforms, heldOutUse } from "./gate-rules.mjs"

const DESIGN = { $ref: "#/$defs/confirmation_evidence_design" }
const digest = (label) => `sha256:${createHash("sha256").update(label, "utf8").digest("hex")}`

/**
 * A synthetic record: six cases from three kinds of source. One case was public before the
 * training cutoff of the model. The public subset improved and the private subset did not.
 */
export function syntheticConfirmationEvidenceDesign() {
  const confirmationCase = (number, source, supply) => ({
    source: {
      case_digest: digest(`synthetic confirmation case ${number}`),
      first_public_date: null,
      repository_public: false,
      fix_commit: null,
      ...source,
    },
    supply: { draft: "automatic", author_id: "author-1", reviewer_id: "reviewer-1", ...supply },
  })
  const cases = [
    confirmationCase(
      1,
      { source_kind: "private_synthetic" },
      { draft: "manual", enrichment_minutes: 55, changed_lines: 40 },
    ),
    confirmationCase(
      2,
      { source_kind: "private_synthetic" },
      { draft: "manual", enrichment_minutes: 35, changed_lines: 28 },
    ),
    confirmationCase(
      3,
      { source_kind: "private_repository", fix_commit: "1111111111111111111111111111111111111111" },
      { enrichment_minutes: 20, changed_lines: 9 },
    ),
    confirmationCase(
      4,
      { source_kind: "private_repository", fix_commit: "2222222222222222222222222222222222222222" },
      { enrichment_minutes: 0, changed_lines: 0 },
    ),
    confirmationCase(
      5,
      {
        source_kind: "public_commit",
        first_public_date: "2026-09-01",
        repository_public: true,
        fix_commit: "3333333333333333333333333333333333333333",
      },
      { enrichment_minutes: 25, changed_lines: 12 },
    ),
    confirmationCase(
      6,
      {
        source_kind: "public_commit",
        first_public_date: "2025-01-10",
        repository_public: true,
        fix_commit: "4444444444444444444444444444444444444444",
      },
      { enrichment_minutes: 15, changed_lines: 6 },
    ),
  ]
  return {
    schema: "goppi.confirmation_evidence_design.v2",
    status: "design_only",
    human_approval: "required",
    sealed_cases: {
      case_list_digest: caseListDigest(cases.map((item) => item.source)),
      model_training_cutoff: "2026-06-30",
      target_cases: 40,
      target_basis: "provisional",
      cases,
    },
    source_record_authentication: { status: "not_available" },
    aa_evidence: { status: "not_measured", passes_required: 2, passes: 0 },
    contamination_check: {
      public_subset: { cases: 2, paired_difference: 0.5 },
      private_subset: { cases: 4, paired_difference: 0 },
    },
  }
}

/**
 * Reads a design record. `status` is always `not_available`: no record of this contract version
 * supports `confirmed`. `open_items` names what a real confirmation still needs. When the cases
 * are fewer than the target, the criterion does not become lower; the result stays "improvement
 * observed, not confirmed".
 */
export function readConfirmationEvidenceDesign(record) {
  if (!conforms(DESIGN, record)) return { valid: false }
  const { sealed_cases: sealed, contamination_check: check } = record
  const sources = sealed.cases.map((item) => item.source)
  const digests = sources.map((source) => source.case_digest)
  const valid =
    new Set(digests).size === digests.length &&
    sealed.case_list_digest === caseListDigest(sources) &&
    sealed.cases.every(({ supply }) => supply.author_id !== supply.reviewer_id)
  if (!valid) return { valid: false }

  const minutes = sealed.cases.reduce((total, { supply }) => total + supply.enrichment_minutes, 0)
  const bySourceKind = {}
  for (const { source_kind: kind } of sources) bySourceKind[kind] = (bySourceKind[kind] ?? 0) + 1
  const eligible = sources.filter(
    (source) =>
      heldOutUse({ model_training_cutoff: sealed.model_training_cutoff, cases: [source] }) ===
      "confirmation_eligible",
  ).length
  const contaminationSignal = contamination(check)
  const open = {
    cases_below_target: eligible < sealed.target_cases,
    held_out_rule_not_met: eligible < sources.length,
    target_provisional: sealed.target_basis === "provisional",
    source_record_not_authenticated: record.source_record_authentication.status !== "authenticated",
    aa_evidence_not_sufficient:
      record.aa_evidence.status !== "measured" ||
      record.aa_evidence.passes < record.aa_evidence.passes_required,
    contamination_not_cleared: contaminationSignal !== "none",
  }
  return {
    valid: true,
    status: "not_available",
    result: "improvement_observed_unconfirmed",
    human_approval: "required",
    open_items: Object.keys(open).filter((item) => open[item]),
    supply: {
      cases: sources.length,
      by_source_kind: bySourceKind,
      enrichment_minutes: minutes,
      changed_lines: sealed.cases.reduce((total, { supply }) => total + supply.changed_lines, 0),
      // The estimate for the full set: the mean of the recorded minutes times the target.
      estimated_minutes_for_target: (minutes / sources.length) * sealed.target_cases,
    },
    eligible_cases: eligible,
    contamination_signal: contaminationSignal,
  }
}

/** An improvement of the public subset only is a contamination signal. */
function contamination({ public_subset: publicSubset, private_subset: privateSubset }) {
  if (
    publicSubset.cases === 0 ||
    privateSubset.cases === 0 ||
    publicSubset.paired_difference === null ||
    privateSubset.paired_difference === null
  )
    return "not_assessed"
  return publicSubset.paired_difference > 0 && privateSubset.paired_difference <= 0
    ? "public_only_improvement"
    : "none"
}
