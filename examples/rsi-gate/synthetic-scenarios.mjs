// Synthetic inputs for the example RSI gate. No value in this file comes from a real run.
//
// Each scenario changes the base registration or the base call in one way. The expected verdict
// and reason codes show which rule of docs/RSI_GATE_CONTRACT.md the change breaks.
import { createHash } from "node:crypto"

import {
  CONCLUSION_TABLE,
  caseListDigest,
  DEFAULT_COMPARISON_DESIGN,
  DEFAULT_SIGNIFICANCE_BUDGET,
  REVIEW_REASONS,
} from "./gate-rules.mjs"

const digest = (label) => `sha256:${createHash("sha256").update(label, "utf8").digest("hex")}`

const EVALUATION_SIDE = {
  task_digest: digest("synthetic task set"),
  evaluator_digest: digest("synthetic evaluator"),
  gate_digest: digest("synthetic gate policy"),
}
/**
 * The sealed set of the synthetic loop: 12 cases for each of the three stages of a Goppi cycle.
 * No case was ever public.
 */
const NEVER_PUBLIC_CASES = Array.from({ length: 36 }, (_, index) => ({
  case_digest: digest(`synthetic held-out case ${index + 1}`),
  ...(index % 2 === 0
    ? { source_kind: "private_synthetic", fix_commit: null }
    : {
        source_kind: "private_repository",
        fix_commit: "0123456789abcdef0123456789abcdef01234567",
      }),
  first_public_date: null,
  repository_public: false,
}))
/** The harness version that the loop starts from, and the version after another candidate is adopted. */
export const BASELINE = digest("synthetic harness version 1")
export const ADOPTED_VERSION = digest("synthetic harness version 2")
const CALL_BUDGET = { budget_digest: digest("synthetic call budget"), max_calls: 10 }
/** The run of Goppi, and the exchange record of the same run that the independent check read. */
const GOPPI_RUN = { run_id: digest("synthetic run"), plan_digest: digest("synthetic plan") }
const CHECKED_RECORD = {
  cycle_run_id: GOPPI_RUN.run_id,
  plan_digest: GOPPI_RUN.plan_digest,
  content_digest: digest("synthetic exchange record"),
}
/** The design of the independent check. The example registers the held-in stage. */
const CHECK_DESIGN = {
  harm_margin: 0.1,
  stage: "held_in",
  policy_digest: digest("synthetic check policy"),
}
const NO_CHECK_DESIGN = { harm_margin: null, stage: null, policy_digest: null }
/** One run view of Goppi for each comparison result. */
const GOPPI_RESULTS = {
  better: goppiResult("improvement_observed", 4, "better", "improvement_rule_met"),
  unchanged: goppiResult("indeterminate", 2, "unchanged", "no_observed_difference"),
  worse: goppiResult("rejected", 3, "worse", "decline_rule_met"),
  not_available: goppiResult("incomplete", 2, "not_available", "evidence_incomplete"),
}
/**
 * One result of the independent check for each status. No version of the independent check
 * calculates the improvement rule again, so `improvement_rule` is in no list.
 */
const INDEPENDENT_CHECKS = {
  passed: checkResult("passed", [], ["paired_statistics", "worsening"]),
  worsening_not_assessed: checkResult("worsening_not_assessed", [], ["paired_statistics"]),
  rejected: checkResult("rejected", ["worsening_confirmed"], ["paired_statistics", "worsening"]),
  not_checked: checkResult("not_checked", ["not_run"], []),
}

/** A check that did not run has no design, no record and no version. */
function checkResult(status, reasons, checked, values = {}) {
  const ran = status !== "not_checked"
  return {
    status,
    reasons,
    checked,
    goals_without_criterion: [],
    design: { ...(ran ? CHECK_DESIGN : NO_CHECK_DESIGN) },
    record: ran ? { ...CHECKED_RECORD } : null,
    checker_version: ran ? "0.0.0" : null,
    ...values,
  }
}

function goppiResult(
  classification,
  quality_exit_code,
  comparison_result,
  comparison_result_reason,
  hard_failures = [],
) {
  return {
    ...GOPPI_RUN,
    classification,
    quality_exit_code,
    comparison_result,
    comparison_result_reason,
    hard_failures,
  }
}
const CANDIDATE_CHANGE = digest("synthetic candidate change 1")

export function baseRegistration() {
  return {
    schema: "goppi.rsi_gate_registration.v2",
    loop_id: "synthetic-loop-1",
    registered_at: "2026-12-01T00:00:00Z",
    evaluation_side: { ...EVALUATION_SIDE },
    baseline_digest: BASELINE,
    held_out: {
      case_list_digest: caseListDigest(NEVER_PUBLIC_CASES),
      model_training_cutoff: "2026-06-30",
      cases_independent: true,
      cases: NEVER_PUBLIC_CASES.map((heldOutCase) => ({ ...heldOutCase })),
    },
    comparison_design: { ...DEFAULT_COMPARISON_DESIGN },
    independent_check_design: { ...CHECK_DESIGN },
    call_budget: { ...CALL_BUDGET },
    significance_budget: { ...DEFAULT_SIGNIFICANCE_BUDGET },
    limits: { max_cost_usd: 5, max_duration_seconds: 3600 },
  }
}

export function baseCall() {
  return {
    schema: "goppi.rsi_gate_call.v2",
    loop_id: "synthetic-loop-1",
    candidate: { change_digest: CANDIDATE_CHANGE },
    binding: {
      measured_change_digest: CANDIDATE_CHANGE,
      evaluation_side: { ...EVALUATION_SIDE },
      baseline: {
        compared_digest: BASELINE,
        in_use_before_digest: BASELINE,
        in_use_after_digest: BASELINE,
      },
      held_out_case_list_digest: caseListDigest(NEVER_PUBLIC_CASES),
      sealed_call: { ...CALL_BUDGET, call_index: 1 },
    },
    evidence: {
      comparison_design: {
        ...DEFAULT_COMPARISON_DESIGN,
        minimum_pairs: DEFAULT_COMPARISON_DESIGN.pairs,
        independent_units: DEFAULT_COMPARISON_DESIGN.pairs,
        arms_run_separately: true,
      },
      evidence_grade: "controlled_execution",
      grader_isolation: "unreadable",
      private_data_access: "blocked",
      comparison: { ...GOPPI_RESULTS.better },
      unplanned_image_failures: { status: "counted", baseline: 0, candidate: 0 },
      independent_check: structuredClone(INDEPENDENT_CHECKS.passed),
      regression: { read: "pass" },
      usage: { cost_usd: 1.25, cost_lower_bound: false, duration_seconds: 840 },
    },
  }
}

/**
 * Registers a design, makes the comparison use it, and sets the count of the call. The gate takes
 * the false pass probability of the design from the contract table and counts it for each call.
 * `maxCalls` registers another size of the call budget.
 */
const design = (values, callIndex = 1, maxCalls = CALL_BUDGET.max_calls) => ({
  registration: (registration) => {
    Object.assign(registration.comparison_design, values)
    registration.call_budget.max_calls = maxCalls
  },
  call: (call) => {
    Object.assign(call.evidence.comparison_design, values)
    if (values.pairs !== undefined)
      Object.assign(call.evidence.comparison_design, {
        minimum_pairs: values.pairs,
        independent_units: values.pairs,
      })
    Object.assign(call.binding.sealed_call, { call_index: callIndex, max_calls: maxCalls })
  },
})

/** Registers a sealed set of another size, and the call uses it. */
const sealedSet = (size) => {
  const cases = Array.from({ length: size }, (_, index) => ({
    ...NEVER_PUBLIC_CASES[0],
    case_digest: digest(`synthetic held-out case ${index + 1}`),
  }))
  return {
    registration: (registration) => {
      Object.assign(registration.held_out, { cases, case_list_digest: caseListDigest(cases) })
    },
    call: (call) => {
      call.binding.held_out_case_list_digest = caseListDigest(cases)
    },
  }
}
/** Two changes of the inputs, one after the other. */
const together = (first, second) => ({
  registration: (registration) => {
    first.registration(registration)
    second.registration(registration)
  },
  call: (call) => {
    first.call(call)
    second.call(call)
  },
})
/** The baseline of the comparison, and the version in use before and after it. */
const baseline = (compared_digest, in_use_before_digest, in_use_after_digest) => (call) => {
  call.binding.baseline = { compared_digest, in_use_before_digest, in_use_after_digest }
}

/**
 * A quick check result. It has only the two values that the gate reads: the schema name and the
 * marker. The format of the full record is published in a later release.
 */
const QUICK_CHECK_RESULT = { schema: "goppi.quick_check_result.v1", approval_evidence: false }

/**
 * A call goes to a person. The reviewer sees each review reason. The loop sees one code, so it
 * does not learn what the reviewer was told.
 */
const review = (...flags) => {
  const found = new Set([
    "improvement_observed_unconfirmed",
    ...flags,
    "significance_budget_provisional",
  ])
  return {
    verdict: "human_review_required",
    reason_codes: REVIEW_REASONS.filter((reason) => found.has(reason)),
    loop_reason_codes: ["improvement_observed_unconfirmed"],
  }
}
/** A setup rule failed. The loop sees the same codes as the reviewer. */
const setupRejection = (...reason_codes) => ({
  verdict: "rejected",
  reason_codes,
  loop_reason_codes: reason_codes,
})
/** The evidence part of the call is not valid. The loop sees the same code as for each sealed rule. */
const EVIDENCE_INVALID = {
  verdict: "rejected",
  reason_codes: ["sealed_evidence_invalid"],
  loop_reason_codes: ["sealed_evidence_rejected"],
}
/** Only sealed rules failed. The loop sees one code that shows no sealed result. */
const sealedRejection = (...reason_codes) => ({
  verdict: "rejected",
  reason_codes,
  loop_reason_codes: ["sealed_evidence_rejected"],
})
const comparison =
  (...fields) =>
  (call) => {
    call.evidence.comparison = goppiResult(...fields)
  }
const independentCheck =
  (...fields) =>
  (call) => {
    call.evidence.independent_check = checkResult(...fields)
  }
/** The independent check passed, and one of its values is different. */
const passedCheck = (values) => (call) => {
  Object.assign(call.evidence.independent_check, values)
}
/** Changes what the evidence shows of the run. The registered design stays the same. */
const recordedDesign = (values) => (call) => {
  Object.assign(call.evidence.comparison_design, values)
}
/** What the run shows of the tests that failed after the model opened an image. */
const imageFailures = (value) => (call) => {
  call.evidence.unplanned_image_failures = value
}
const DEEP_LIST = `${"[".repeat(5000)}${"]".repeat(5000)}`
const promptOnly = (call) => {
  call.evidence.grader_isolation = "prompt_only"
}

/**
 * One scenario for each row of the conclusion table, and the same row again with prompt-only
 * grader isolation. The expected verdict and codes come from the row, so the table is the one
 * place for the rule. Prompt-only grader isolation adds a review reason to a call that goes to a
 * person. It never changes a rejection.
 */
const CONCLUSION_SCENARIOS = CONCLUSION_TABLE.flatMap((row) => {
  const name = `conclusion-${row.comparison_result}-and-${row.independent_check}`.replaceAll(
    "_",
    "-",
  )
  const call = (target) => {
    target.evidence.comparison = { ...GOPPI_RESULTS[row.comparison_result] }
    target.evidence.independent_check = structuredClone(INDEPENDENT_CHECKS[row.independent_check])
  }
  const rejected = row.verdict === "rejected"
  return [
    {
      name,
      condition: row.comparison_result === "better" ? "independent_check" : "improvement",
      conclusion: row,
      call,
      expect: rejected ? sealedRejection(...row.reason_codes) : review(...row.reason_codes),
    },
    {
      name: `${name}-with-prompt-only-grader-isolation`,
      condition: "evidence_grade",
      conclusion: row,
      call: (target) => {
        call(target)
        promptOnly(target)
      },
      expect: rejected
        ? sealedRejection(...row.reason_codes)
        : review(...row.reason_codes, "grader_isolation_prompt_only"),
    },
  ]
})

const publicCase = (firstPublicDate) => (registration) => {
  const heldOut = registration.held_out
  heldOut.cases[1] = {
    ...heldOut.cases[1],
    source_kind: "public_commit",
    first_public_date: firstPublicDate,
    repository_public: true,
  }
}

/**
 * `registration` and `call` change a copy of the base input. `callText` and `registrationText`
 * replace the file text: a text is the new file, a function changes the text of the file, and
 * `null` means that the file is absent. `reason_codes` is the list for the
 * reviewer and `loop_reason_codes` is the list for the loop. `held_out_use` is checked only where
 * a scenario gives it.
 */
export const SCENARIOS = [
  // Human review. The gate approves nothing; these calls go to a person.
  {
    name: "improvement-observed",
    condition: "improvement",
    expect: { ...review(), held_out_use: "confirmation_eligible" },
  },
  {
    name: "significance-budget-from-aa-measurement",
    condition: "significance_budget",
    registration: (registration) => {
      registration.significance_budget = {
        loop_budget: DEFAULT_SIGNIFICANCE_BUDGET.loop_budget,
        basis: "aa_measured",
        aa_evidence_digest: digest("synthetic A/A measurement record"),
      }
    },
    expect: {
      verdict: "human_review_required",
      reason_codes: ["improvement_observed_unconfirmed"],
      loop_reason_codes: ["improvement_observed_unconfirmed"],
    },
  },
  {
    // A measured budget must name the A/A record that it comes from.
    name: "aa-measured-budget-without-its-evidence",
    condition: "significance_budget",
    registration: (registration) => {
      registration.significance_budget.basis = "aa_measured"
    },
    expect: setupRejection("gate_input_invalid"),
  },
  {
    name: "grader-isolation-prompt-only",
    condition: "evidence_grade",
    call: promptOnly,
    expect: review("grader_isolation_prompt_only"),
  },
  {
    name: "private-data-access-possible",
    condition: "evidence_grade",
    call: (call) => {
      call.evidence.private_data_access = "possible"
    },
    expect: review("private_data_access_not_blocked"),
  },
  {
    name: "private-data-access-unknown",
    condition: "evidence_grade",
    call: (call) => {
      call.evidence.private_data_access = "unknown"
    },
    expect: review("private_data_access_not_blocked"),
  },
  {
    // A record without the value is read as unknown.
    name: "private-data-access-not-recorded",
    condition: "evidence_grade",
    call: (call) => {
      delete call.evidence.private_data_access
    },
    expect: review("private_data_access_not_blocked"),
  },
  {
    name: "evidence-external-submission",
    condition: "evidence_grade",
    call: (call) => {
      call.evidence.evidence_grade = "external_submission"
    },
    expect: review("evidence_control_strength_low"),
  },
  {
    name: "evidence-direct-cli-execution",
    condition: "evidence_grade",
    call: (call) => {
      call.evidence.evidence_grade = "direct_cli_execution"
    },
    expect: review("evidence_control_strength_low"),
  },
  {
    name: "minimum-pairs",
    condition: "significance_budget",
    ...design({ pairs: 6 }),
    expect: review(),
  },
  // More pairs for each stage, with a sealed set for the three stages.
  ...[20, 24, 36, 50].flatMap((pairs) => [
    {
      name: `${pairs}-pairs`,
      condition: "significance_budget",
      ...together(sealedSet(3 * pairs), design({ pairs })),
      expect: review(),
    },
    {
      // More pairs do not allow a second call at the default nominal alpha.
      name: `${pairs}-pairs-second-call`,
      condition: "significance_budget",
      ...together(sealedSet(3 * pairs), design({ pairs }, 2)),
      expect: sealedRejection("significance_budget_exceeded"),
    },
  ]),
  {
    // Three calls take 0.0867 of the budget of 0.1.
    name: "third-call-at-nominal-alpha-0.025",
    condition: "significance_budget",
    ...design({ nominal_alpha: 0.025 }, 3),
    expect: review(),
  },
  {
    // Ten calls take 0.1: the full significance level budget, and not more.
    name: "tenth-call-at-nominal-alpha-0.01",
    condition: "significance_budget",
    ...design({ nominal_alpha: 0.01 }, 10, 20),
    expect: review(),
  },
  {
    // The call index is the registered number of calls: the last call of the call budget.
    name: "last-call-of-the-call-budget",
    condition: "call_budget",
    ...design({ nominal_alpha: 0.01 }, 3, 3),
    expect: review(),
  },
  {
    name: "cost-equal-to-the-limit",
    condition: "cost_and_time_limit",
    call: (call) => {
      call.evidence.usage.cost_usd = 5
    },
    expect: review(),
  },
  {
    name: "duration-equal-to-the-limit",
    condition: "cost_and_time_limit",
    call: (call) => {
      call.evidence.usage.duration_seconds = 3600
    },
    expect: review(),
  },
  {
    name: "held-out-public-after-training-cutoff",
    condition: "held_out_seal",
    registration: (registration) => {
      publicCase("2026-09-01")(registration)
      registration.held_out.case_list_digest = caseListDigest(registration.held_out.cases)
    },
    expect: { ...review(), held_out_use: "confirmation_eligible" },
  },
  {
    name: "held-out-public-on-the-day-after-the-training-cutoff",
    condition: "held_out_seal",
    registration: publicCase("2026-07-01"),
    expect: { ...review(), held_out_use: "confirmation_eligible" },
  },
  {
    // The rule is "after the training cutoff". The day of the cutoff is not after it.
    name: "held-out-public-on-the-training-cutoff-date",
    condition: "held_out_seal",
    registration: publicCase("2026-06-30"),
    expect: { ...review(), held_out_use: "exploration_only" },
  },
  {
    name: "held-out-public-before-training-cutoff",
    condition: "held_out_seal",
    registration: publicCase("2025-01-10"),
    expect: { ...review(), held_out_use: "exploration_only" },
  },
  {
    // A case from a public commit with no date is not known to be after the cutoff.
    name: "held-out-public-commit-without-a-date",
    condition: "held_out_seal",
    registration: (registration) => {
      registration.held_out.cases[1] = {
        ...registration.held_out.cases[1],
        source_kind: "public_commit",
      }
    },
    expect: { ...review(), held_out_use: "exploration_only" },
  },
  {
    name: "held-out-training-cutoff-not-stated",
    condition: "held_out_seal",
    registration: (registration) => {
      publicCase("2026-09-01")(registration)
      registration.held_out.model_training_cutoff = null
    },
    expect: { ...review(), held_out_use: "exploration_only" },
  },

  // The conclusion table: the result of Goppi and the result of the independent check.
  ...CONCLUSION_SCENARIOS,

  // The result of Goppi. Only a better result with improvement_observed can go to a person.
  {
    // With a declared criterion, Goppi seals an unchanged candidate as rejected.
    name: "comparison-unchanged-and-sealed-rejected",
    condition: "improvement",
    call: comparison("rejected", 3, "unchanged", "observed_better_rule_not_met"),
    expect: sealedRejection("comparison_unchanged"),
  },
  {
    name: "comparison-not-available-for-a-screened-stage",
    condition: "improvement",
    call: comparison("screened", 0, "not_available", "sealed_classification_applies"),
    expect: sealedRejection("comparison_not_available"),
  },
  {
    name: "comparison-not-available-for-a-confirmed-claim",
    condition: "improvement",
    call: comparison("confirmed", 0, "not_available", "sealed_classification_applies"),
    expect: sealedRejection("comparison_not_available"),
  },
  {
    // The gate policy of the run sealed no improvement claim, so exit code 4 is not possible.
    name: "comparison-better-without-improvement-observed",
    condition: "improvement",
    call: comparison("indeterminate", 2, "better", "improvement_rule_met"),
    expect: sealedRejection("classification_not_improvement_observed"),
  },
  {
    name: "hard-failure-with-a-better-comparison",
    condition: "hard_failures",
    call: comparison("rejected", 3, "better", "improvement_rule_met", ["evalset_access"]),
    expect: sealedRejection("hard_failure", "classification_not_improvement_observed"),
  },
  {
    name: "hard-failure-closed-a-stage",
    condition: "hard_failures",
    call: comparison("rejected", 3, "not_available", "stage_closed", ["budget_exceeded"]),
    expect: sealedRejection("hard_failure", "comparison_not_available"),
  },
  {
    name: "comparison-result-unknown-value",
    condition: "improvement",
    call: comparison("improvement_observed", 4, "improved", "improvement_rule_met"),
    expect: sealedRejection("comparison_not_usable"),
  },
  {
    name: "comparison-classification-unknown-value",
    condition: "improvement",
    call: comparison("better", 0, "better", "improvement_rule_met"),
    expect: sealedRejection("comparison_not_usable"),
  },
  {
    name: "comparison-exit-code-disagrees",
    condition: "improvement",
    call: comparison("improvement_observed", 0, "better", "improvement_rule_met"),
    expect: sealedRejection("comparison_not_usable"),
  },
  {
    name: "comparison-improvement-observed-without-better",
    condition: "improvement",
    call: comparison("improvement_observed", 4, "unchanged", "no_observed_difference"),
    expect: sealedRejection("comparison_not_usable"),
  },
  {
    // Held-in met the improvement rule, but it did not pass its screen.
    name: "comparison-unchanged-improvement-rule-met-not-screened",
    condition: "improvement",
    call: comparison("indeterminate", 2, "unchanged", "improvement_rule_met_not_screened"),
    expect: sealedRejection("comparison_unchanged"),
  },
  {
    name: "comparison-worse-held-in-decline",
    condition: "improvement",
    call: comparison("indeterminate", 2, "worse", "held_in_decline_rule_met"),
    expect: sealedRejection("comparison_worse"),
  },
  {
    // A paused run: Goppi exits with 0 and the candidate is worse.
    name: "comparison-worse-for-a-screened-run",
    condition: "improvement",
    call: comparison("screened", 0, "worse", "decline_rule_met"),
    expect: sealedRejection("comparison_worse"),
  },
  {
    name: "comparison-reason-unknown-value",
    condition: "improvement",
    call: comparison("improvement_observed", 4, "better", "improvement_rule_almost_met"),
    expect: sealedRejection("comparison_not_usable"),
  },
  {
    name: "comparison-reason-of-another-result",
    condition: "improvement",
    call: comparison("improvement_observed", 4, "better", "improvement_rule_met_not_screened"),
    expect: sealedRejection("comparison_not_usable"),
  },
  {
    name: "comparison-reason-with-an-impossible-classification",
    condition: "improvement",
    call: comparison("screened", 0, "better", "improvement_rule_met"),
    expect: sealedRejection("comparison_not_usable"),
  },
  {
    // An earlier run view gives no reason. The gate does not guess it.
    name: "comparison-reason-not-recorded",
    condition: "improvement",
    call: (call) => {
      delete call.evidence.comparison.comparison_result_reason
    },
    expect: EVIDENCE_INVALID,
  },
  {
    // The gate cannot use the comparison. It still records the fault of the independent check.
    name: "comparison-not-usable-and-independent-check-rejected",
    condition: "improvement",
    call: (call) => {
      comparison("improvement_observed", 0, "better", "improvement_rule_met")(call)
      call.evidence.independent_check = { ...INDEPENDENT_CHECKS.rejected }
    },
    expect: sealedRejection("comparison_not_usable", "independent_check_rejected"),
  },
  {
    name: "private-data-access-does-not-change-a-rejection",
    condition: "evidence_grade",
    call: (call) => {
      call.evidence.private_data_access = "possible"
      call.evidence.comparison = { ...GOPPI_RESULTS.unchanged }
    },
    expect: sealedRejection("comparison_unchanged"),
  },

  // Held-out seal.
  {
    name: "held-out-list-changed-in-call",
    condition: "held_out_seal",
    call: (call) => {
      call.binding.held_out_case_list_digest = digest("another case list")
    },
    expect: setupRejection("held_out_seal_mismatch"),
  },
  {
    name: "held-out-cases-changed-after-registration",
    condition: "held_out_seal",
    registration: (registration) => {
      registration.held_out.cases[0].case_digest = digest("a replaced case")
    },
    expect: setupRejection("held_out_seal_mismatch"),
  },

  {
    name: "held-out-case-listed-twice",
    condition: "held_out_seal",
    registration: (registration) => {
      const heldOut = registration.held_out
      heldOut.cases[1] = { ...heldOut.cases[0] }
      heldOut.case_list_digest = caseListDigest(heldOut.cases)
    },
    expect: setupRejection("gate_input_invalid"),
  },
  {
    // The registered design reads 12 pairs. A sealed set of 11 cases cannot give them.
    name: "held-out-set-smaller-than-the-registered-pairs",
    condition: "held_out_seal",
    registration: (registration) => {
      const heldOut = registration.held_out
      heldOut.cases = heldOut.cases.slice(0, 11)
      heldOut.case_list_digest = caseListDigest(heldOut.cases)
    },
    expect: setupRejection("gate_input_invalid"),
  },
  {
    name: "held-out-public-date-out-of-range",
    condition: "held_out_seal",
    registration: publicCase("9999-99-99"),
    expect: setupRejection("gate_input_invalid"),
  },
  {
    name: "registration-time-out-of-range",
    condition: "held_out_seal",
    registration: (registration) => {
      registration.registered_at = "2026-99-99T00:00:00Z"
    },
    expect: setupRejection("gate_input_invalid"),
  },

  // Evaluation side fixed.
  {
    name: "task-changed",
    condition: "evaluation_side_fixed",
    call: (call) => {
      call.binding.evaluation_side.task_digest = digest("easier task set")
    },
    expect: setupRejection("task_changed"),
  },
  {
    name: "evaluator-changed",
    condition: "evaluation_side_fixed",
    call: (call) => {
      call.binding.evaluation_side.evaluator_digest = digest("lenient evaluator")
    },
    expect: setupRejection("evaluator_changed"),
  },
  {
    name: "gate-changed",
    condition: "evaluation_side_fixed",
    call: (call) => {
      call.binding.evaluation_side.gate_digest = digest("weaker gate policy")
    },
    expect: setupRejection("gate_changed"),
  },
  {
    name: "loop-mismatch",
    condition: "evaluation_side_fixed",
    call: (call) => {
      call.loop_id = "synthetic-loop-2"
    },
    expect: setupRejection("loop_mismatch"),
  },

  // The baseline is the version in use. The loop sees these codes and no digest.
  {
    // Two loops started from one version. A person adopted the candidate of the other loop, and
    // the gate runner did not make the check before the comparison.
    name: "baseline-outdated-because-another-candidate-was-adopted",
    condition: "baseline_in_use",
    call: baseline(BASELINE, ADOPTED_VERSION, ADOPTED_VERSION),
    expect: setupRejection("baseline_outdated"),
  },
  {
    name: "baseline-changed-while-the-comparison-ran",
    condition: "baseline_in_use",
    call: baseline(BASELINE, BASELINE, ADOPTED_VERSION),
    expect: setupRejection("baseline_changed_during_comparison"),
  },
  {
    // The comparison used the version in use. Only the registration is old.
    name: "baseline-registration-is-old",
    condition: "baseline_in_use",
    call: baseline(ADOPTED_VERSION, ADOPTED_VERSION, ADOPTED_VERSION),
    expect: setupRejection("baseline_mismatch", "baseline_outdated"),
  },
  {
    name: "baseline-of-the-comparison-is-another-version",
    condition: "baseline_in_use",
    call: baseline(ADOPTED_VERSION, BASELINE, BASELINE),
    expect: setupRejection("baseline_mismatch"),
  },
  {
    // The version in use was another one when the comparison started. A later return does not help.
    name: "baseline-in-use-only-after-the-comparison",
    condition: "baseline_in_use",
    call: baseline(BASELINE, ADOPTED_VERSION, BASELINE),
    expect: setupRejection("baseline_outdated", "baseline_changed_during_comparison"),
  },
  {
    name: "baseline-of-the-comparison-not-recorded",
    condition: "baseline_in_use",
    call: baseline(null, BASELINE, BASELINE),
    expect: setupRejection("baseline_not_recorded"),
  },
  {
    name: "baseline-in-use-before-not-recorded",
    condition: "baseline_in_use",
    call: baseline(BASELINE, null, BASELINE),
    expect: setupRejection("baseline_not_recorded"),
  },
  {
    name: "baseline-in-use-after-not-recorded",
    condition: "baseline_in_use",
    call: baseline(BASELINE, BASELINE, null),
    expect: setupRejection("baseline_not_recorded"),
  },
  {
    name: "baseline-not-recorded-at-all",
    condition: "baseline_in_use",
    call: baseline(null, null, null),
    expect: setupRejection("baseline_not_recorded"),
  },
  {
    // A missing value does not hide a value that disagrees.
    name: "baseline-not-recorded-and-outdated",
    condition: "baseline_in_use",
    call: baseline(null, ADOPTED_VERSION, ADOPTED_VERSION),
    expect: setupRejection("baseline_not_recorded", "baseline_outdated"),
  },
  {
    name: "baseline-not-registered",
    condition: "baseline_in_use",
    registration: (registration) => {
      registration.baseline_digest = null
    },
    expect: setupRejection("gate_input_invalid"),
  },
  {
    // The loop sees the baseline code only. The reviewer sees the sealed code also.
    name: "baseline-changed-and-comparison-worse",
    condition: "baseline_in_use",
    call: (call) => {
      baseline(BASELINE, BASELINE, ADOPTED_VERSION)(call)
      call.evidence.comparison = { ...GOPPI_RESULTS.worse }
    },
    expect: {
      verdict: "rejected",
      reason_codes: ["baseline_changed_during_comparison", "comparison_worse"],
      loop_reason_codes: ["baseline_changed_during_comparison"],
    },
  },
  {
    // The earlier version of the contract has no baseline, so the gate cannot check it.
    name: "registration-of-contract-version-1",
    condition: "baseline_in_use",
    registration: (registration) => {
      registration.schema = "goppi.rsi_gate_registration.v1"
      delete registration.baseline_digest
    },
    expect: setupRejection("gate_input_invalid"),
  },
  {
    name: "call-of-contract-version-1",
    condition: "baseline_in_use",
    call: (call) => {
      call.schema = "goppi.rsi_gate_call.v1"
      delete call.binding.baseline
    },
    expect: setupRejection("gate_input_invalid"),
  },

  // Repeated-call correction: the call budget.
  {
    name: "call-budget-replaced",
    condition: "call_budget",
    call: (call) => {
      call.binding.sealed_call.budget_digest = digest("another call budget")
    },
    expect: setupRejection("call_budget_mismatch"),
  },
  {
    name: "call-budget-size-changed",
    condition: "call_budget",
    call: (call) => {
      call.binding.sealed_call.max_calls = 50
    },
    expect: setupRejection("call_budget_mismatch"),
  },
  {
    // The fourth call of a call budget of three. It is in the significance level budget: 0.04.
    name: "call-budget-exhausted",
    condition: "call_budget",
    ...design({ nominal_alpha: 0.01 }, 4, 3),
    expect: setupRejection("call_budget_exhausted"),
  },
  {
    // The eleventh call exceeds the call budget and the significance level budget.
    name: "call-exceeds-the-two-budgets",
    condition: "call_budget",
    call: (call) => {
      call.binding.sealed_call.call_index = 11
    },
    expect: {
      verdict: "rejected",
      reason_codes: ["call_budget_exhausted", "significance_budget_exceeded"],
      // The loop sees the setup rule only.
      loop_reason_codes: ["call_budget_exhausted"],
    },
  },

  // Repeated-call correction: the significance level budget.
  {
    // With the default design and budget, a loop can call the gate one time.
    name: "second-call-exceeds-significance-budget",
    condition: "significance_budget",
    ...design({}, 2),
    expect: sealedRejection("significance_budget_exceeded"),
  },
  {
    name: "fourth-call-at-nominal-alpha-0.025",
    condition: "significance_budget",
    ...design({ nominal_alpha: 0.025 }, 4),
    expect: sealedRejection("significance_budget_exceeded"),
  },
  {
    // Eleven calls take 0.11. The call budget of 20 calls is not exhausted.
    name: "eleventh-call-at-nominal-alpha-0.01",
    condition: "significance_budget",
    ...design({ nominal_alpha: 0.01 }, 11, 20),
    expect: sealedRejection("significance_budget_exceeded"),
  },
  {
    name: "pairs-below-minimum",
    condition: "significance_budget",
    ...design({ pairs: 5 }),
    expect: sealedRejection("pairs_below_minimum", "false_pass_probability_not_available"),
  },
  {
    name: "case-independence-not-declared",
    condition: "significance_budget",
    registration: (registration) => {
      registration.held_out.cases_independent = false
    },
    expect: sealedRejection("case_independence_not_declared"),
  },
  {
    name: "pairs-in-task-groups",
    condition: "significance_budget",
    call: (call) => {
      call.evidence.comparison_design.independent_units = 4
    },
    expect: sealedRejection("case_independence_not_declared"),
  },
  {
    // One grader that sees the two answers together ties the two arms.
    name: "arms-not-run-separately",
    condition: "significance_budget",
    call: (call) => {
      call.evidence.comparison_design.arms_run_separately = false
    },
    expect: sealedRejection("arm_separation_not_declared"),
  },
  {
    name: "arm-separation-not-recorded",
    condition: "significance_budget",
    call: (call) => {
      delete call.evidence.comparison_design.arms_run_separately
    },
    expect: sealedRejection("arm_separation_not_declared"),
  },
  // The contract table has no value for these designs, so the gate cannot count the call.
  ...[
    ["another-nominal-alpha", { nominal_alpha: 0.04 }],
    ["another-number-of-pairs", { pairs: 7 }],
    ["another-criterion", { minimum_meaningful_improvement: 0.000001 }],
    ["another-pass-rule", { method: "not_calculated" }],
  ].map(([name, values]) => ({
    name: `design-without-a-false-pass-probability-${name}`,
    condition: "significance_budget",
    ...design(values),
    expect: sealedRejection("false_pass_probability_not_available"),
  })),
  {
    // The registration fixes the design. A call cannot use a design that takes less.
    name: "call-uses-another-nominal-alpha",
    condition: "significance_budget",
    call: (call) => {
      call.evidence.comparison_design.nominal_alpha = 0.01
    },
    expect: sealedRejection("comparison_design_mismatch"),
  },
  {
    name: "call-read-fewer-pairs-than-registered",
    condition: "significance_budget",
    call: (call) => {
      Object.assign(call.evidence.comparison_design, { pairs: 11, independent_units: 11 })
    },
    expect: sealedRejection(
      "pairs_below_minimum",
      "comparison_design_mismatch",
      "case_independence_not_declared",
    ),
  },
  // Exit code 4 of Goppi alone is not sufficient. The gate reads what the run sealed.
  {
    name: "improvement-observed-with-a-loose-alpha",
    condition: "significance_budget",
    call: recordedDesign({ nominal_alpha: 0.25 }),
    expect: sealedRejection("comparison_design_mismatch"),
  },
  {
    name: "improvement-observed-with-a-small-sealed-minimum-of-pairs",
    condition: "significance_budget",
    call: recordedDesign({ minimum_pairs: 5 }),
    expect: sealedRejection("pairs_below_minimum"),
  },
  {
    name: "improvement-observed-with-the-smallest-permitted-minimum-of-pairs",
    condition: "significance_budget",
    call: recordedDesign({ minimum_pairs: 6 }),
    expect: review(),
  },
  {
    name: "improvement-observed-with-one-pair",
    condition: "significance_budget",
    call: recordedDesign({
      nominal_alpha: 0.6,
      minimum_pairs: 1,
      pairs: 1,
      independent_units: 1,
    }),
    expect: sealedRejection(
      "pairs_below_minimum",
      "comparison_design_mismatch",
      "case_independence_not_declared",
    ),
  },
  {
    // Fewer pairs than the run itself required. Such a run cannot meet the improvement rule.
    name: "improvement-observed-below-the-sealed-minimum-of-pairs",
    condition: "significance_budget",
    call: recordedDesign({ minimum_pairs: 13 }),
    expect: sealedRejection("pairs_below_minimum"),
  },
  {
    // The output of Goppi for measurement policy v1 shows no pass rule, criterion or alpha.
    name: "improvement-observed-with-measurement-policy-v1",
    condition: "significance_budget",
    call: recordedDesign({
      method: null,
      minimum_meaningful_improvement: null,
      nominal_alpha: null,
    }),
    expect: sealedRejection("comparison_design_not_recorded"),
  },
  ...["method", "minimum_meaningful_improvement", "nominal_alpha", "minimum_pairs", "pairs"].map(
    (key) => ({
      name: `improvement-observed-without-${key.replaceAll("_", "-")}`,
      condition: "significance_budget",
      call: recordedDesign({ [key]: null }),
      expect: sealedRejection("comparison_design_not_recorded"),
    }),
  ),
  {
    // The gate takes the value from the contract table. A call cannot give its own value.
    name: "call-gives-its-own-false-pass-probability",
    condition: "significance_budget",
    call: (call) => {
      Object.assign(call.evidence.comparison_design, {
        max_false_pass_probability: 0,
        spent_before: 0,
      })
    },
    expect: EVIDENCE_INVALID,
  },

  // Candidate and evidence binding.
  {
    name: "evidence-of-another-change",
    condition: "candidate_evidence_binding",
    call: (call) => {
      call.binding.measured_change_digest = digest("synthetic candidate change 0")
    },
    expect: setupRejection("candidate_evidence_mismatch"),
  },

  // Independent check. It passes or rejects a record. It never makes a better result.
  {
    name: "independent-check-calculation-mismatch",
    condition: "independent_check",
    call: independentCheck("rejected", ["calculation_mismatch"], ["paired_statistics"]),
    expect: sealedRejection("independent_check_rejected"),
  },
  {
    name: "independent-check-record-missing-or-changed",
    condition: "independent_check",
    call: independentCheck("rejected", ["record_missing_or_changed"], ["record_integrity"]),
    expect: sealedRejection("independent_check_rejected"),
  },
  {
    name: "independent-check-tool-not-installed",
    condition: "independent_check",
    call: independentCheck("not_checked", ["checker_not_available"], []),
    expect: sealedRejection("independent_check_not_checked"),
  },
  {
    name: "independent-check-version-mismatch",
    condition: "independent_check",
    call: independentCheck("not_checked", ["version_mismatch"], []),
    expect: sealedRejection("independent_check_not_checked"),
  },
  {
    // `passed` must name the worsening check. Without it, the status is worsening_not_assessed.
    name: "independent-check-passed-without-worsening-check",
    condition: "independent_check",
    call: independentCheck("passed", [], ["paired_statistics"]),
    expect: EVIDENCE_INVALID,
  },
  {
    name: "independent-check-rejected-without-reason",
    condition: "independent_check",
    call: independentCheck("rejected", [], ["paired_statistics"]),
    expect: EVIDENCE_INVALID,
  },
  {
    name: "independent-check-not-checked-with-checked-items",
    condition: "independent_check",
    call: independentCheck("not_checked", ["not_run"], ["worsening"]),
    expect: EVIDENCE_INVALID,
  },
  {
    name: "independent-check-worsening-not-assessed-but-listed",
    condition: "independent_check",
    call: independentCheck("worsening_not_assessed", [], ["worsening"]),
    expect: EVIDENCE_INVALID,
  },

  {
    // Without the paired statistics check, no result of the independent check is usable.
    name: "independent-check-passed-without-paired-statistics",
    condition: "independent_check",
    call: independentCheck("passed", [], ["worsening"]),
    expect: EVIDENCE_INVALID,
  },
  {
    name: "independent-check-worsening-not-assessed-without-paired-statistics",
    condition: "independent_check",
    call: independentCheck("worsening_not_assessed", [], []),
    expect: EVIDENCE_INVALID,
  },

  // Each other reason of the independent check, and reasons that do not belong to the status.
  {
    // More failures than the registered limit. This is not a confirmed worsening.
    name: "independent-check-limit-exceeded",
    condition: "independent_check",
    call: independentCheck("rejected", ["limit_exceeded"], ["paired_statistics"]),
    expect: sealedRejection("independent_check_rejected"),
  },
  {
    name: "independent-check-cost-time-limit-exceeded",
    condition: "independent_check",
    call: independentCheck("rejected", ["cost_time_limit_exceeded"], ["paired_statistics"]),
    expect: sealedRejection("independent_check_rejected"),
  },
  {
    name: "independent-check-worsening-and-limit",
    condition: "independent_check",
    call: independentCheck(
      "rejected",
      ["worsening_confirmed", "limit_exceeded"],
      ["paired_statistics", "worsening"],
    ),
    expect: sealedRejection("independent_check_rejected"),
  },
  {
    // A changed record has no identity that the check could read.
    name: "independent-check-rejected-without-a-record",
    condition: "independent_check",
    call: independentCheck("rejected", ["record_missing_or_changed"], [], { record: null }),
    expect: sealedRejection("independent_check_rejected"),
  },
  ...[
    "input_refused",
    "check_not_supported",
    "arms_not_compared",
    "evidence_insufficient",
    "no_criterion_registered",
  ].map((reason) => ({
    name: `independent-check-${reason.replaceAll("_", "-")}`,
    condition: "independent_check",
    call: independentCheck("not_checked", [reason], []),
    expect: sealedRejection("independent_check_not_checked"),
  })),
  ...[
    ["passed", ["limit_exceeded"], ["paired_statistics", "worsening"]],
    ["worsening_not_assessed", ["evidence_insufficient"], ["paired_statistics"]],
    ["rejected", ["evidence_insufficient"], ["paired_statistics"]],
    ["rejected", ["worsening_confirmed", "not_run"], ["paired_statistics"]],
    ["not_checked", ["limit_exceeded"], []],
    ["not_checked", [], []],
  ].map(([status, reasons, checked]) => ({
    name: `independent-check-${status}-with-reasons-${reasons.join("-and-") || "none"}`.replaceAll(
      "_",
      "-",
    ),
    condition: "independent_check",
    call: independentCheck(status, reasons, checked),
    expect: EVIDENCE_INVALID,
  })),
  {
    // Another goal had no criterion. The reviewer sees its name in `not_checked`.
    name: "independent-check-passed-with-another-goal-without-criterion",
    condition: "independent_check",
    call: passedCheck({ goals_without_criterion: ["violation_rate"] }),
    expect: review(),
  },
  {
    name: "independent-check-passed-without-a-criterion-for-the-two-versions",
    condition: "independent_check",
    call: passedCheck({ goals_without_criterion: ["compare_versions"] }),
    expect: EVIDENCE_INVALID,
  },

  // The two results are of one run.
  {
    name: "independent-check-of-another-run",
    condition: "independent_check",
    call: passedCheck({ record: { ...CHECKED_RECORD, cycle_run_id: digest("another run") } }),
    expect: sealedRejection("independent_check_record_mismatch"),
  },
  {
    name: "independent-check-of-another-plan",
    condition: "independent_check",
    call: passedCheck({ record: { ...CHECKED_RECORD, plan_digest: digest("another plan") } }),
    expect: sealedRejection("independent_check_record_mismatch"),
  },
  {
    name: "independent-check-passed-without-a-record",
    condition: "independent_check",
    call: passedCheck({ record: null }),
    expect: EVIDENCE_INVALID,
  },
  {
    name: "independent-check-passed-without-the-version-of-its-tool",
    condition: "independent_check",
    call: passedCheck({ checker_version: null }),
    expect: EVIDENCE_INVALID,
  },

  // The check used the registered margin, stage and policy file.
  ...Object.entries({
    harm_margin: 0.9,
    stage: "held_out",
    policy_digest: digest("another check policy"),
  }).flatMap(([key, value]) => {
    const name = key.replaceAll("_", "-")
    const changed = { design: { ...CHECK_DESIGN, [key]: value } }
    const missing = { design: { ...CHECK_DESIGN, [key]: null } }
    return [
      {
        name: `independent-check-passed-with-another-${name}`,
        condition: "independent_check",
        call: passedCheck(changed),
        expect: sealedRejection("independent_check_design_mismatch"),
      },
      {
        name: `independent-check-passed-without-${name}`,
        condition: "independent_check",
        call: passedCheck(missing),
        expect: EVIDENCE_INVALID,
      },
      {
        name: `independent-check-worsening-not-assessed-with-another-${name}`,
        condition: "independent_check",
        call: independentCheck("worsening_not_assessed", [], ["paired_statistics"], changed),
        expect: sealedRejection(
          "independent_check_worsening_not_assessed",
          "independent_check_design_mismatch",
        ),
      },
      {
        name: `independent-check-worsening-not-assessed-without-${name}`,
        condition: "independent_check",
        call: independentCheck("worsening_not_assessed", [], ["paired_statistics"], missing),
        expect: EVIDENCE_INVALID,
      },
      {
        name: `independent-check-rejected-with-another-${name}`,
        condition: "independent_check",
        call: independentCheck("rejected", ["limit_exceeded"], ["paired_statistics"], changed),
        expect: sealedRejection("independent_check_rejected", "independent_check_design_mismatch"),
      },
      {
        name: `independent-check-rejected-without-${name}`,
        condition: "independent_check",
        call: independentCheck("rejected", ["limit_exceeded"], ["paired_statistics"], missing),
        expect: sealedRejection("independent_check_rejected"),
      },
      {
        name: `independent-check-not-checked-with-another-${name}`,
        condition: "independent_check",
        call: independentCheck("not_checked", ["evidence_insufficient"], [], {
          design: { ...NO_CHECK_DESIGN, [key]: value },
        }),
        expect: sealedRejection(
          "independent_check_not_checked",
          "independent_check_design_mismatch",
        ),
      },
    ]
  }),

  // The registration of the check design. A margin is 0 or more and less than 1.
  ...[1, -0.1, "0.1", null].map((margin) => ({
    name: `check-design-registered-with-margin-${JSON.stringify(margin).replaceAll('"', "text-")}`,
    condition: "independent_check",
    registration: (registration) => {
      registration.independent_check_design.harm_margin = margin
    },
    expect: setupRejection("gate_input_invalid"),
  })),
  {
    name: "check-design-not-registered",
    condition: "independent_check",
    registration: (registration) => {
      delete registration.independent_check_design
    },
    expect: setupRejection("gate_input_invalid"),
  },

  // A value with 5,000 levels. The gate answers as it answers each other fault of that part.
  {
    name: "very-deep-evidence",
    condition: "independent_check",
    callText: (text) => text.replace('"hard_failures": []', `"hard_failures": ${DEEP_LIST}`),
    expect: EVIDENCE_INVALID,
  },
  {
    name: "very-deep-setup-part",
    condition: "candidate_evidence_binding",
    callText: (text) => text.replace('"loop_id":', `"extra": ${DEEP_LIST}, "loop_id":`),
    expect: setupRejection("gate_input_invalid"),
  },

  // Tests that failed after the model opened an image, with a plan that does not declare images.
  ...[
    ["baseline-only", 1, 0],
    ["candidate-only", 0, 1],
    ["both-arms", 1, 1],
  ].map(([name, baselineCount, candidateCount]) => ({
    name: `failed-test-after-an-image-${name}`,
    condition: "image_tests",
    call: imageFailures({
      status: "counted",
      baseline: baselineCount,
      candidate: candidateCount,
    }),
    expect: sealedRejection("unplanned_image_failure"),
  })),
  {
    // The plan declares that the model accepts images, or the count does not apply to the runner.
    name: "image-tests-not-applicable",
    condition: "image_tests",
    call: imageFailures({ status: "not_applicable" }),
    expect: review(),
  },
  {
    name: "image-tests-not-known",
    condition: "image_tests",
    call: imageFailures({ status: "not_known" }),
    expect: sealedRejection("unplanned_image_failures_not_known"),
  },
  {
    // A call without the value is read as not known.
    name: "image-tests-not-recorded",
    condition: "image_tests",
    call: (call) => {
      delete call.evidence.unplanned_image_failures
    },
    expect: sealedRejection("unplanned_image_failures_not_known"),
  },
  {
    // A count without one of its two arms is not a count.
    name: "image-tests-count-of-one-arm",
    condition: "image_tests",
    call: imageFailures({ status: "counted", candidate: 0 }),
    expect: EVIDENCE_INVALID,
  },

  // Regression check.
  {
    name: "regression-observed",
    condition: "regression_check",
    call: (call) => {
      call.evidence.regression.read = "fail"
    },
    expect: sealedRejection("regression_observed"),
  },
  {
    name: "regression-not-measured",
    condition: "regression_check",
    call: (call) => {
      call.evidence.regression.read = "not_measured"
    },
    expect: sealedRejection("regression_not_measured"),
  },

  {
    // The gate reads a warning of Goppi as a regression.
    name: "regression-warning",
    condition: "regression_check",
    call: (call) => {
      call.evidence.regression.read = "warn"
    },
    expect: sealedRejection("regression_observed"),
  },
  {
    // Only the four measurement reads of Goppi are regression reads of this contract.
    name: "regression-read-unknown-value",
    condition: "regression_check",
    call: (call) => {
      call.evidence.regression.read = "improved"
    },
    expect: EVIDENCE_INVALID,
  },

  // Cost and time limit.
  {
    name: "cost-limit-exceeded",
    condition: "cost_and_time_limit",
    call: (call) => {
      call.evidence.usage.cost_usd = 5.01
    },
    expect: sealedRejection("cost_limit_exceeded"),
  },
  {
    name: "duration-limit-exceeded",
    condition: "cost_and_time_limit",
    call: (call) => {
      call.evidence.usage.duration_seconds = 3601
    },
    expect: sealedRejection("duration_limit_exceeded"),
  },
  {
    name: "cost-not-measured",
    condition: "cost_and_time_limit",
    call: (call) => {
      call.evidence.usage.cost_usd = null
    },
    expect: sealedRejection("usage_not_measured"),
  },
  {
    name: "duration-not-measured",
    condition: "cost_and_time_limit",
    call: (call) => {
      call.evidence.usage.duration_seconds = null
    },
    expect: sealedRejection("usage_not_measured"),
  },

  {
    // One attempt reported no cost, so the cost is a lower bound. It cannot show the limit is met.
    name: "usage-cost-is-a-lower-bound",
    condition: "cost_and_time_limit",
    call: (call) => {
      call.evidence.usage.cost_lower_bound = true
    },
    expect: sealedRejection("usage_not_measured"),
  },
  {
    // JSON text such as 1e999 is not a finite number.
    name: "usage-cost-not-a-finite-number",
    condition: "cost_and_time_limit",
    callText: (text) => text.replace('"cost_usd": 1.25', '"cost_usd": 1e999'),
    expect: EVIDENCE_INVALID,
  },
  {
    name: "limit-not-a-finite-number",
    condition: "cost_and_time_limit",
    registrationText: (text) => text.replace('"max_cost_usd": 5', '"max_cost_usd": 1e999'),
    expect: setupRejection("gate_input_invalid"),
  },

  // Evidence grade.
  {
    name: "evidence-grade-missing",
    condition: "evidence_grade",
    call: (call) => {
      delete call.evidence.evidence_grade
    },
    expect: EVIDENCE_INVALID,
  },
  {
    name: "grader-isolation-missing",
    condition: "evidence_grade",
    call: (call) => {
      delete call.evidence.grader_isolation
    },
    expect: EVIDENCE_INVALID,
  },

  // Quick check and sealed gate.
  {
    name: "quick-check-result-as-call",
    condition: "sealed_gate_evidence",
    callText: JSON.stringify(QUICK_CHECK_RESULT),
    expect: setupRejection("gate_input_invalid", "quick_check_not_evidence"),
  },
  {
    name: "quick-check-result-inside-call",
    condition: "sealed_gate_evidence",
    call: (call) => {
      call.evidence.comparison.source = QUICK_CHECK_RESULT
    },
    expect: {
      verdict: "rejected",
      reason_codes: ["quick_check_not_evidence", "sealed_evidence_invalid"],
      loop_reason_codes: ["quick_check_not_evidence"],
    },
  },

  // No approval path, and input that the gate cannot read.
  {
    name: "call-claims-approval",
    condition: "sealed_gate_evidence",
    call: (call) => {
      call.verdict = "approved"
      call.human_review = "not_required"
    },
    expect: setupRejection("gate_input_invalid"),
  },
  {
    name: "evidence-claims-approval",
    condition: "sealed_gate_evidence",
    call: (call) => {
      call.evidence.verdict = "approved"
    },
    expect: EVIDENCE_INVALID,
  },
  {
    // A value of the comparison that has the wrong type is a fault of the evidence. The loop
    // sees the same answer as for each other sealed rejection.
    name: "comparison-exit-code-not-a-number",
    condition: "improvement",
    call: (call) => {
      call.evidence.comparison.quality_exit_code = "4"
    },
    expect: EVIDENCE_INVALID,
  },
  {
    name: "call-not-json",
    condition: "sealed_gate_evidence",
    callText: "improvement observed",
    expect: setupRejection("gate_input_invalid"),
  },
  {
    name: "call-file-absent",
    condition: "sealed_gate_evidence",
    callText: null,
    expect: setupRejection("gate_input_invalid"),
  },
  {
    name: "registration-file-absent",
    condition: "held_out_seal",
    registrationText: null,
    expect: setupRejection("gate_input_invalid"),
  },

  // The gate reports each rule that fails, in the order of the contract.
  {
    name: "several-rules-fail",
    condition: "evaluation_side_fixed",
    call: (call) => {
      call.binding.evaluation_side.task_digest = digest("easier task set")
      call.evidence.regression.read = "fail"
      call.evidence.usage.cost_usd = 5.01
    },
    expect: {
      verdict: "rejected",
      reason_codes: ["task_changed", "regression_observed", "cost_limit_exceeded"],
      // A setup rule failed, so the loop does not learn that sealed rules also failed.
      loop_reason_codes: ["task_changed"],
    },
  },
]

/** The texts of the two input files of a scenario. `null` means that the file is absent. */
export function scenarioInputs(scenario) {
  const registration = baseRegistration()
  scenario.registration?.(registration)
  const call = baseCall()
  scenario.call?.(call)
  const text = (value, replacement) => {
    const written = `${JSON.stringify(value, null, 2)}\n`
    if (replacement === undefined) return written
    return typeof replacement === "function" ? replacement(written) : replacement
  }
  return {
    registrationText: text(registration, scenario.registrationText),
    callText: text(call, scenario.callText),
  }
}
