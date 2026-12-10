import { describe, expect, it } from "vitest"

import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import {
  calculateOperatorAnswerComparisonDigest,
  compareOperatorAnswerAssessments,
  OPERATOR_ANSWER_COMPARISON_DISPOSITION_ORDER,
  OperatorAnswerComparisonResultSchema,
  type OperatorAnswerComparisonSource,
  OperatorAnswerComparisonSourceSchema,
} from "../../../src/application/offline-assessment/comparison.js"
import type {
  OfflineAssessmentDisposition,
  OfflineAssessmentReasonCode,
} from "../../../src/application/offline-assessment/contracts.js"

const dispositions = OPERATOR_ANSWER_COMPARISON_DISPOSITION_ORDER

describe("operator answer comparison", () => {
  it("preserves every one of the 49 directed seven-state transitions", () => {
    for (const baselineDisposition of dispositions) {
      for (const candidateDisposition of dispositions) {
        const { baseline, candidate, targetIndex } = transitionSources(
          baselineDisposition,
          candidateDisposition,
        )
        const result = compareOperatorAnswerAssessments({ baseline, candidate })
        expect(result.comparison_state).not.toBe("not_comparable")
        if (result.comparison_state === "not_comparable") continue

        const baselineIndex = dispositions.indexOf(baselineDisposition)
        const candidateIndex = dispositions.indexOf(candidateDisposition)
        expect(result.case_rows[targetIndex]).toEqual({
          case_id: `case-${targetIndex}`,
          baseline: {
            disposition: baselineDisposition,
            reason_code: reasonFor(baselineDisposition),
          },
          candidate: {
            disposition: candidateDisposition,
            reason_code: reasonFor(candidateDisposition),
          },
        })
        expect(required(result.transition_matrix[baselineIndex])[candidateIndex]).toBeGreaterThan(0)
        expect(result.disposition_order).toEqual(dispositions)
      }
    }
  })

  it("reports exact rows, fixed matrix, marginals and four binary cells for eligible sources", () => {
    const baseline = source({
      assessmentId: "baseline",
      dispositions: [
        "verifier_binary_true",
        "verifier_binary_true",
        "verifier_binary_false",
        "verifier_binary_false",
        "verifier_unknown",
        "not_provided",
      ],
    })
    const candidate = source({
      assessmentId: "candidate",
      dispositions: [
        "verifier_binary_true",
        "verifier_binary_false",
        "verifier_binary_true",
        "verifier_binary_false",
        "verifier_indeterminate",
        "verifier_unknown",
      ],
    })

    const result = compareOperatorAnswerAssessments({ baseline, candidate })
    expect(result.comparison_state).toBe("eligible_descriptive")
    if (result.comparison_state !== "eligible_descriptive") return
    expect(result.subject_case_denominator).toBe(6)
    expect(result.transition_matrix).toEqual([
      [1, 1, 0, 0, 0, 0, 0],
      [1, 1, 0, 0, 0, 0, 0],
      [0, 0, 0, 1, 0, 0, 0],
      [0, 0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0, 0],
      [0, 0, 1, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0, 0],
    ])
    expect(result.baseline_marginals).toEqual([2, 2, 1, 0, 0, 1, 0])
    expect(result.candidate_marginals).toEqual([2, 2, 1, 1, 0, 0, 0])
    expect(result.complete_pair_denominator).toBe(4)
    expect(result.binary_cells).toEqual({
      one_to_one: 1,
      one_to_zero: 1,
      zero_to_one: 1,
      zero_to_zero: 1,
    })
    expect(result.diagnostic_reasons).toEqual([])
    expect(result.mismatch_reasons).toEqual([])
    expect(result.effect_reason).toBe("analysis_policy_not_applied")
  })

  it("keeps blocked and partial sources diagnostic and nulls the binary summary", () => {
    const baseline = blockedSource("baseline")
    const candidate = source({ assessmentId: "candidate", dispositions: ["verifier_binary_false"] })
    const result = compareOperatorAnswerAssessments({ baseline, candidate })

    expect(result.comparison_state).toBe("diagnostic_only")
    if (result.comparison_state !== "diagnostic_only") return
    expect(result.diagnostic_reasons).toEqual([
      "control_qualification_failed",
      "terminal_not_complete",
    ])
    expect(result.case_rows).toHaveLength(1)
    expect(result.complete_pair_denominator).toBeNull()
    expect(result.binary_cells).toBeNull()
    expect(result.effect_reason).toBe("source_terminal_or_controls_not_qualified")
  })

  it.each([
    [
      "no binary-to-binary row",
      blockedSource("baseline"),
      source({ assessmentId: "candidate", dispositions: ["verifier_binary_false"] }),
    ],
    [
      "an aligned binary-to-binary row",
      source({
        assessmentId: "baseline",
        dispositions: ["verifier_binary_true", "operational_failure"],
      }),
      source({
        assessmentId: "candidate",
        dispositions: ["verifier_binary_false", "operational_failure"],
      }),
    ],
  ] as const)(
    "keeps %s diagnostic rather than a numeric effect denominator",
    (_, baseline, candidate) => {
      const result = compareOperatorAnswerAssessments({ baseline, candidate })
      expect(result.comparison_state).toBe("diagnostic_only")
      if (result.comparison_state !== "diagnostic_only") return
      expect(result.complete_pair_denominator).toBeNull()
      const human = renderComparisonHuman(baseline, candidate)
      expect(human).toContain("Complete binary-pair denominator: unavailable (not zero).")
      expect(human).toContain(
        "Diagnostic case transitions (baseline → candidate; stored states only, not effect pairs):",
      )
      expect(human).not.toContain("Binary-complete pairs:")
    },
  )

  it("prints an eligible numeric zero instead of treating it as unavailable", () => {
    const baseline = source({ assessmentId: "baseline", dispositions: ["not_provided"] })
    const candidate = source({ assessmentId: "candidate", dispositions: ["not_provided"] })
    const result = compareOperatorAnswerAssessments({ baseline, candidate })
    expect(result.comparison_state).toBe("eligible_descriptive")
    if (result.comparison_state !== "eligible_descriptive") return
    expect(result.complete_pair_denominator).toBe(0)
    const human = renderComparisonHuman(baseline, candidate)
    expect(human).toContain("Binary-complete pairs: 0;")
    expect(human).not.toContain("denominator: unavailable")
  })

  it("keeps eligible positive pairs and incompatible sources in their existing presentation paths", () => {
    const baseline = source({ assessmentId: "baseline", dispositions: ["verifier_binary_true"] })
    const candidate = source({ assessmentId: "candidate", dispositions: ["verifier_binary_false"] })
    expect(renderComparisonHuman(baseline, candidate)).toContain("Binary-complete pairs: 1;")
    const incompatible = source({
      assessmentId: "baseline",
      dispositions: ["verifier_binary_false"],
    })
    const human = renderComparisonHuman(baseline, incompatible)
    expect(human).toContain("No case rows or counts were aligned.")
    expect(human).not.toContain("Diagnostic case transitions")
  })

  it.each([
    [
      "same_assessment",
      (candidate: MutableSource): void => {
        candidate.assessment_id = "baseline"
      },
    ],
    [
      "approved_context_mismatch",
      (candidate: MutableSource): void => {
        candidate.approved.draft_digest = digest("b")
      },
    ],
    [
      "subject_order_mismatch",
      (candidate: MutableSource) => {
        candidate.subject_case_ids = ["case-1", "case-0"]
        candidate.cases = [required(candidate.cases[1]), required(candidate.cases[0])]
      },
    ],
    [
      "control_declaration_mismatch",
      (candidate: MutableSource): void => {
        required(candidate.verifier_controls[0]).case_id = "changed-control"
      },
    ],
    [
      "verifier_identity_mismatch",
      (candidate: MutableSource): void => {
        candidate.verifier_identity.source_digest = digest("b")
      },
    ],
    [
      "resource_mismatch",
      (candidate: MutableSource): void => {
        candidate.resources.workload_timeout_ms = 59_999
      },
    ],
  ] as const)("returns only %s for an isolated compatibility mismatch", (reason, mutate) => {
    const baseline = source({
      assessmentId: "baseline",
      dispositions: ["verifier_binary_true", "verifier_binary_false"],
    })
    const candidate = cloneSource(
      source({
        assessmentId: "candidate",
        dispositions: ["verifier_binary_true", "verifier_binary_false"],
      }),
    )
    mutate(candidate)

    const result = compareOperatorAnswerAssessments({
      baseline,
      candidate: OperatorAnswerComparisonSourceSchema.parse(candidate),
    })
    expect(result.comparison_state).toBe("not_comparable")
    if (result.comparison_state !== "not_comparable") return
    expect(result.mismatch_reasons).toEqual([reason])
    expect(result.subject_case_denominator).toBeNull()
    expect(result.case_rows).toBeNull()
    expect(result.transition_matrix).toBeNull()
    expect(result.baseline_marginals).toBeNull()
    expect(result.candidate_marginals).toBeNull()
    expect(result.binary_cells).toBeNull()
    expect(result.population_context_digest).toBeNull()
    expect(result.evaluator_context_digest).toBeNull()
  })

  it("orders and reports all compatibility mismatches without aligned counts", () => {
    const baseline = source({
      assessmentId: "baseline",
      dispositions: ["verifier_binary_true", "verifier_binary_false"],
    })
    const candidate = cloneSource(
      source({
        assessmentId: "candidate",
        dispositions: ["verifier_binary_true", "verifier_binary_false"],
      }),
    )
    candidate.assessment_id = "baseline"
    candidate.approved.draft_digest = digest("b")
    candidate.subject_case_ids = ["case-1", "case-0"]
    candidate.cases = [required(candidate.cases[1]), required(candidate.cases[0])]
    required(candidate.verifier_controls[0]).case_id = "changed-control"
    candidate.verifier_identity.source_digest = digest("b")
    candidate.resources.workload_timeout_ms = 59_999

    const result = compareOperatorAnswerAssessments({
      baseline,
      candidate: OperatorAnswerComparisonSourceSchema.parse(candidate),
    })
    expect(result.comparison_state).toBe("not_comparable")
    if (result.comparison_state !== "not_comparable") return
    expect(result.mismatch_reasons).toEqual([
      "same_assessment",
      "approved_context_mismatch",
      "subject_order_mismatch",
      "control_declaration_mismatch",
      "verifier_identity_mismatch",
      "resource_mismatch",
    ])
  })

  it("does not treat source authentication digests or producer declarations as compatibility", () => {
    const baseline = source({ assessmentId: "baseline", dispositions: ["verifier_binary_true"] })
    const candidate = cloneSource(
      source({ assessmentId: "candidate", dispositions: ["verifier_binary_false"] }),
    )
    candidate.source_binding_digests.intent_content_digest = digest("b")
    candidate.source_binding_digests.public_projection_digest = digest("c")
    candidate.producer_claim = { id: "other-agent", version: "9" }

    const result = compareOperatorAnswerAssessments({
      baseline,
      candidate: OperatorAnswerComparisonSourceSchema.parse(candidate),
    })
    expect(result.comparison_state).toBe("eligible_descriptive")
    expect(result.producer_claim_relation).toBe("operator_declared_different")
    expect(JSON.stringify(result)).not.toContain("other-agent")
    expect(JSON.stringify(result)).not.toContain(digest("b"))
  })

  it.each([
    [
      "spec_digest",
      (sourceValue: Record<string, unknown>) =>
        Object.assign(sourceValue, { spec_digest: digest("b") }),
    ],
    [
      "binding_digest",
      (sourceValue: Record<string, unknown>) =>
        Object.assign(sourceValue, { binding_digest: digest("b") }),
    ],
    [
      "runtime_digest_set",
      (sourceValue: Record<string, unknown>) => {
        Object.assign(Reflect.get(sourceValue, "verifier_identity") as object, {
          runtime_digest_set: digest("b"),
        })
      },
    ],
    [
      "submission_fingerprint",
      (sourceValue: Record<string, unknown>) => {
        const firstCase = required(
          (Reflect.get(sourceValue, "cases") as Record<string, unknown>[])[0],
        )
        Object.assign(firstCase, {
          submission_fingerprint: `hmac-sha256:${"f".repeat(64)}`,
        })
      },
    ],
  ])("rejects the non-contract source field %s", (_name, mutate) => {
    const input = cloneSource(
      source({ assessmentId: "baseline", dispositions: ["verifier_binary_true"] }),
    ) as unknown as Record<string, unknown>
    mutate(input)
    expect(OperatorAnswerComparisonSourceSchema.safeParse(input).success).toBe(false)
  })

  it("changes the digest and directed cells when baseline and candidate are reversed", () => {
    const baseline = source({ assessmentId: "baseline", dispositions: ["verifier_binary_true"] })
    const candidate = source({ assessmentId: "candidate", dispositions: ["verifier_binary_false"] })
    const forward = compareOperatorAnswerAssessments({ baseline, candidate })
    const reverse = compareOperatorAnswerAssessments({ baseline: candidate, candidate: baseline })

    expect(forward.comparison_state).toBe("eligible_descriptive")
    expect(reverse.comparison_state).toBe("eligible_descriptive")
    if (forward.comparison_state !== "eligible_descriptive") return
    if (reverse.comparison_state !== "eligible_descriptive") return
    expect(forward.binary_cells.one_to_zero).toBe(1)
    expect(reverse.binary_cells.zero_to_one).toBe(1)
  })

  it("enforces exact source reasons and keeps authentication authority out of pure results", () => {
    const baseline = source({ assessmentId: "baseline", dispositions: ["verifier_binary_true"] })
    const candidate = source({ assessmentId: "candidate", dispositions: ["verifier_binary_false"] })
    const result = compareOperatorAnswerAssessments({ baseline, candidate })
    const wrongReason = cloneSource(baseline)
    required(wrongReason.cases[0]).reason_code = "binary_false"
    expect(OperatorAnswerComparisonSourceSchema.safeParse(wrongReason).success).toBe(false)

    expect(result.comparison_state).toBe("eligible_descriptive")
    expect(result).not.toHaveProperty("source_local_authentication_checked")
    expect(result).not.toHaveProperty("comparison_scope")
    expect(result).not.toHaveProperty("comparison_digest")
    expect(result).not.toHaveProperty("merge_authorized")
  })
})

function transitionSources(
  baselineDisposition: OfflineAssessmentDisposition,
  candidateDisposition: OfflineAssessmentDisposition,
) {
  const needsPrefix =
    baselineDisposition === "not_started" || candidateDisposition === "not_started"
  const targetIndex = needsPrefix ? 1 : 0
  const sourceDispositions = (target: OfflineAssessmentDisposition) =>
    needsPrefix
      ? ([
          target === "not_started" ? "operational_failure" : "verifier_binary_true",
          target,
        ] as const)
      : ([target] as const)
  return {
    baseline: source({
      assessmentId: `baseline-${baselineDisposition}-${candidateDisposition}`,
      dispositions: sourceDispositions(baselineDisposition),
    }),
    candidate: source({
      assessmentId: `candidate-${baselineDisposition}-${candidateDisposition}`,
      dispositions: sourceDispositions(candidateDisposition),
    }),
    targetIndex,
  }
}

function source(input: {
  assessmentId: string
  dispositions: readonly OfflineAssessmentDisposition[]
}): OperatorAnswerComparisonSource {
  const cases = input.dispositions.map((disposition, index) => ({
    case_id: `case-${index}`,
    disposition,
    reason_code: reasonFor(disposition),
  }))
  const operational = input.dispositions.includes("operational_failure")
  return OperatorAnswerComparisonSourceSchema.parse({
    assessment_id: input.assessmentId,
    source_binding_digests: {
      intent_content_digest: digest("1"),
      public_projection_digest: digest("2"),
    },
    producer_claim: { id: "test-agent", version: "1" },
    approved: {
      draft_digest: digest("3"),
      evalset_digest: digest("4"),
      approval_receipt_digest: digest("5"),
      split_policy_digest: digest("6"),
      assignment_digest: digest("7"),
    },
    verifier_identity: {
      source_digest: digest("8"),
      workspace_source_digest: digest("9"),
      graph_digest: digest("a"),
      materialization_binding_digest: digest("b"),
      data_identity_digest: digest("c"),
      executable_digest: digest("d"),
      profile_identity_digest: digest("e"),
    },
    resources: {
      workload_timeout_ms: 60_000,
      termination_grace_ms: 1_000,
      stdout_bytes: 1024,
      stderr_bytes: 1024,
    },
    verifier_controls: [
      { case_id: "control-case", expected_binary: true },
      { case_id: "control-case", expected_binary: false },
    ],
    subject_case_ids: cases.map(({ case_id }) => case_id),
    terminal_status: operational ? "partial_operational" : "complete",
    controls: {
      controls_planned: 2,
      controls_matched: 2,
      controls_mismatched: 0,
      controls_operational: 0,
      controls_unstarted: 0,
    },
    counts: countsFor(cases),
    cases,
  })
}

function blockedSource(assessmentId: string): OperatorAnswerComparisonSource {
  const cases = [
    {
      case_id: "case-0",
      disposition: "not_started" as const,
      reason_code: "not_started_after_control_mismatch" as const,
    },
  ]
  return OperatorAnswerComparisonSourceSchema.parse({
    ...source({ assessmentId, dispositions: ["verifier_binary_false"] }),
    terminal_status: "blocked_controls",
    controls: {
      controls_planned: 2,
      controls_matched: 1,
      controls_mismatched: 1,
      controls_operational: 0,
      controls_unstarted: 0,
    },
    counts: countsFor(cases),
    cases,
  })
}

function countsFor(
  cases: readonly Readonly<{
    disposition: OfflineAssessmentDisposition
  }>[],
) {
  const count = (disposition: OfflineAssessmentDisposition) =>
    cases.filter((row) => row.disposition === disposition).length
  const casesNotProvided = count("not_provided")
  return {
    count_scope: "terminal_complete" as const,
    cases_planned: cases.length,
    submissions_provided: cases.length - casesNotProvided,
    cases_not_provided: casesNotProvided,
    binary_true: count("verifier_binary_true"),
    binary_false: count("verifier_binary_false"),
    unknown: count("verifier_unknown"),
    indeterminate: count("verifier_indeterminate"),
    operational_failure: count("operational_failure"),
    not_started: count("not_started"),
  }
}

function reasonFor(disposition: OfflineAssessmentDisposition): OfflineAssessmentReasonCode {
  switch (disposition) {
    case "verifier_binary_true":
      return "binary_true"
    case "verifier_binary_false":
      return "binary_false"
    case "verifier_unknown":
      return "verifier_unknown"
    case "verifier_indeterminate":
      return "verifier_indeterminate"
    case "operational_failure":
      return "verifier_timeout"
    case "not_provided":
      return "not_provided"
    case "not_started":
      return "not_started_after_operational_failure"
  }
}

function digest(character: string): string {
  return `sha256:${character.repeat(64)}`
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new TypeError("test fixture is incomplete")
  return value
}

function renderComparisonHuman(
  baseline: OperatorAnswerComparisonSource,
  candidate: OperatorAnswerComparisonSource,
): string {
  const core = compareOperatorAnswerAssessments({ baseline, candidate })
  const payload = {
    ...core,
    comparison_scope: "authenticated_local_descriptive" as const,
    effect_status: "not_measured" as const,
    paired_effect_available: false as const,
    source_local_authentication_checked: true as const,
    producer_execution_authenticated: false as const,
    control_expectations_authenticated: false as const,
    independent_provenance_established: false as const,
    external_generation_conditions_verified: false as const,
    control_answer_byte_equivalence_verified: false as const,
    human_review: "required" as const,
    merge_authorized: false as const,
    revert_authorized: false as const,
  }
  const data = OperatorAnswerComparisonResultSchema.parse({
    ...payload,
    comparison_digest: calculateOperatorAnswerComparisonDigest(payload),
  })
  return renderApplicationCommand(
    sealApplicationCommandResult({
      schema: "goppi.command_result.v1",
      command: "evalset",
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      data,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    }),
  )
}

type MutableSource = ReturnType<typeof cloneSource>

function cloneSource(sourceValue: OperatorAnswerComparisonSource) {
  return structuredClone(sourceValue) as {
    assessment_id: string
    source_binding_digests: { intent_content_digest: string; public_projection_digest: string }
    producer_claim: { id: string; version: string }
    approved: {
      draft_digest: string
      evalset_digest: string
      approval_receipt_digest: string
      split_policy_digest: string
      assignment_digest: string
    }
    verifier_identity: {
      source_digest: string
      workspace_source_digest: string
      graph_digest: string
      materialization_binding_digest: string
      data_identity_digest: string
      executable_digest: string
      profile_identity_digest: string
    }
    resources: {
      workload_timeout_ms: number
      termination_grace_ms: 1000
      stdout_bytes: number
      stderr_bytes: number
    }
    verifier_controls: { case_id: string; expected_binary: boolean }[]
    subject_case_ids: string[]
    terminal_status: "complete" | "blocked_controls" | "partial_operational"
    controls: {
      controls_planned: 2
      controls_matched: number
      controls_mismatched: number
      controls_operational: number
      controls_unstarted: number
    }
    counts: {
      count_scope: "terminal_complete" | "authenticated_prefix"
      cases_planned: number
      submissions_provided: number
      cases_not_provided: number
      binary_true: number
      binary_false: number
      unknown: number
      indeterminate: number
      operational_failure: number
      not_started: number
    }
    cases: {
      case_id: string
      disposition: OfflineAssessmentDisposition
      reason_code: OfflineAssessmentReasonCode
    }[]
  }
}
