import { describe, expect, it } from "vitest"

import {
  createOfflineAssessmentPublicView,
  OfflineAssessmentStoredRowSchema,
  sealOfflineAssessmentRow,
} from "../../../src/application/offline-assessment/contracts.js"

const base = {
  schema: "goppi.offline_answer_assessment.v1" as const,
  action: "assess_answers" as const,
  assessment_id: "contract-assessment",
  view_state: "terminal" as const,
  terminal_status: "complete" as const,
  producer_claim: { id: "operator-claim", version: "v1" },
  controls: {
    controls_planned: 2 as const,
    controls_matched: 2,
    controls_mismatched: 0,
    controls_operational: 0,
    controls_unstarted: 0,
  },
  counts: {
    count_scope: "terminal_complete" as const,
    cases_planned: 1,
    submissions_provided: 1,
    cases_not_provided: 0,
    binary_true: 1,
    binary_false: 0,
    unknown: 0,
    indeterminate: 0,
    operational_failure: 0,
    not_started: 0,
  },
  cases: [
    {
      case_id: "case-one",
      disposition: "verifier_binary_true" as const,
      reason_code: "binary_true" as const,
      submission_fingerprint: `hmac-sha256:${"a".repeat(64)}`,
    },
  ],
  submission_source: "operator_submitted" as const,
  producer_execution_authenticated: false as const,
  runner_started_by_goppi: false as const,
  goppi_model_or_provider_port_called: false as const,
  credential_resolver_called: false as const,
  grant_consumed: false as const,
  runtime_performance_measured: false as const,
  provider_cost_measured: false as const,
  paired_effect_available: false as const,
  confirmation_case_access: false as const,
  control_expectations_authenticated: false as const,
  verifier_external_network_or_model_contact: "not_observed" as const,
  human_review: "required" as const,
  merge_authorized: false as const,
  revert_authorized: false as const,
  next_command: "goppi evalset inspect-assessment --assessment contract-assessment --human",
}

describe("offline assessment contracts", () => {
  it("recomputes fixed accounting and refuses a universal score", () => {
    expect(createOfflineAssessmentPublicView(base)).toMatchObject({ terminal_status: "complete" })
    expect(() =>
      createOfflineAssessmentPublicView({
        ...base,
        counts: { ...base.counts, binary_true: 0 },
      }),
    ).toThrow()
    expect(() => createOfflineAssessmentPublicView({ ...base, score: 1 })).toThrow()
  })

  it("binds next guidance to assessment action and evidence state", () => {
    const stored = createOfflineAssessmentPublicView(base)
    expect(stored.next_command).toBe(base.next_command)
    expect("next_action" in stored).toBe(false)

    const terminalInspection = {
      ...base,
      action: "inspect_assessment",
      next_command: null,
      next_action: "review_terminal_evidence",
    }
    expect(createOfflineAssessmentPublicView(terminalInspection)).toMatchObject({
      next_command: null,
      next_action: "review_terminal_evidence",
    })
    expect(() =>
      createOfflineAssessmentPublicView({
        ...terminalInspection,
        next_command: base.next_command,
      }),
    ).toThrow()
    expect(() =>
      createOfflineAssessmentPublicView({
        ...terminalInspection,
        next_action: "investigate_unresolved_activity",
      }),
    ).toThrow()
    expect(() =>
      createOfflineAssessmentPublicView({ ...base, next_action: "review_terminal_evidence" }),
    ).toThrow()

    const unresolvedInspection = {
      ...terminalInspection,
      view_state: "activity_unknown",
      terminal_status: null,
      counts: { ...base.counts, count_scope: "authenticated_prefix" },
      cases: [],
      next_action: "investigate_unresolved_activity",
    }
    expect(createOfflineAssessmentPublicView(unresolvedInspection)).toMatchObject({
      next_command: null,
      next_action: "investigate_unresolved_activity",
    })
    expect(() =>
      createOfflineAssessmentPublicView({
        ...unresolvedInspection,
        next_action: "review_terminal_evidence",
      }),
    ).toThrow()
  })

  it("keeps legacy verifier identity fields outside stored operator-answer rows", () => {
    const row = sealOfflineAssessmentRow(
      {
        schema: "goppi.offline_answer_assessment_row.v1",
        assessment_id: "contract-assessment",
        intent_digest: `sha256:${"b".repeat(64)}`,
        ordinal: 0,
        slot_kind: "subject",
        slot_id: "case-one",
        case_id: "case-one",
        disposition: "verifier_binary_true",
        reason_code: "binary_true",
        submission_fingerprint: `hmac-sha256:${"a".repeat(64)}`,
        expected_binary: null,
        matched: null,
        attempt_id: "c".repeat(64),
        request_digest: `sha256:${"d".repeat(64)}`,
        receipt_digest: `sha256:${"e".repeat(64)}`,
      },
      new Uint8Array(32),
    )
    expect(OfflineAssessmentStoredRowSchema.safeParse(row).success).toBe(true)
    expect(OfflineAssessmentStoredRowSchema.safeParse({ ...row, agent: {} }).success).toBe(false)
    expect(
      OfflineAssessmentStoredRowSchema.safeParse({ ...row, variant_id: "candidate" }).success,
    ).toBe(false)
  })
})
