import { z } from "zod"
import { DigestSchema } from "../contracts/common.js"
import { LocalAliasSchema } from "../contracts/local-alias.js"
import type { ComparisonAnswer } from "../measurement/comparison-question.js"
import { printableText } from "../project/display-text.js"
import { ComparisonSchema, stops } from "./live-execution/comparison-run.js"
import { LocalEvidenceScopeSchema } from "./live-execution/local-evidence-scope-contract.js"
import type { loadAuthenticatedRunEvidence } from "./live-execution/run-evidence.js"
import { ComparisonResultSchema } from "./local-run-classification.js"

type Comparison = Extract<
  Awaited<ReturnType<typeof loadAuthenticatedRunEvidence>>,
  { kind: "comparison" }
>["comparison"]

const noticeText = {
  depends_on_stopped_baseline:
    "The result depends on cases on which the old version stopped. Run the test again.",
  blocked_by_stopped_baseline:
    "Without the stops of the old version, the answer is possible. Remove the cause, or run a new test with a higher limit.",
  blocked_by_blanks: "Without the missing outcomes, the answer is possible. The numbers are above.",
  blocked_by_stopped_baseline_and_blanks:
    "The answer is possible only without the stops of the old version and without the missing outcomes.",
  weak_baseline:
    "The old version passes so few cases that this result is possible also if the new version passes no case.",
  failure_without_reason:
    "A failure without a reason can be a time limit. The programs cannot see this.",
  order_not_kept:
    "The two versions did not run in the registered mixed order, or this is not known.",
} satisfies Record<ComparisonAnswer["notices"][number], string>

const reasons = {
  independence_not_declared: "Independence was not declared.",
  decline_confirmed:
    "The decline exceeds the locked threshold even when blanks favor the candidate.",
  stage_not_evaluated: "A required stage closed or did not run.",
  missing_outcome_refused: "The plan refuses a comparison with missing outcomes.",
  decline_with_blanks_counted: "The decline depends on counting blanks against the candidate.",
  decline_with_stopped_baseline_as_pass:
    "The decline depends on counting stops of the old version as passes.",
  held_in_screen_not_passed: "The held_in screen did not pass.",
  margin_met: "The result meets the locked non-regression margin.",
  margin_not_met: "The data do not establish non-regression within the locked margin.",
  improvement_met: "The improvement rule was met.",
  stopped_baseline_without_mixed_order:
    "The improvement depends on stops of the old version without a verified mixed order.",
  minimum_pairs_not_met: "There are too few complete pairs.",
  last_stage_not_positive:
    "The new version did not improve more cases than it worsened in held_out.",
  improvement_not_met: "The data do not establish an improvement above the threshold.",
} satisfies Record<ComparisonAnswer["reason"], string>

export function comparisonNextAction(answer: Comparison, native: boolean) {
  switch (answer.reason) {
    case "independence_not_declared":
      return "Review the case design. Declare independence in a new plan only if justified."
    case "minimum_pairs_not_met":
    case "margin_not_met":
    case "improvement_not_met":
      if (answer.counts !== null) return shortfallAction(answer, answer.counts)
      break
    case "missing_outcome_refused":
      return "Investigate the missing outcomes and run a new test after fixing their cause."
    case "stage_not_evaluated":
      return "Inspect the stop or pause and prior charges before starting a new run."
    case "decline_confirmed":
      return "Investigate the worsened cases before proposing another change."
    case "stopped_baseline_without_mixed_order":
      return "Repeat the test in the registered mixed order."
  }
  if (answer.notices.includes("depends_on_stopped_baseline"))
    return noticeText.depends_on_stopped_baseline
  if (native && (answer.result === "better" || answer.result === "not_worse"))
    return "Export v4 and run eosa check-result with the trusted outer manifest digest before human review."
  return "Review the stage counts and the locked requirements before making a new plan."
}

/**
 * Too few cases can be the cause of these results. Name a cause that the record already has first. Do
 * not calculate which cause changed the result.
 */
function shortfallAction(answer: Comparison, counts: NonNullable<Comparison["counts"]>): string {
  if (Object.values(answer.other_claims_passed ?? {}).includes(false))
    return "Investigate the critical failure before a new test."
  const { locked, notices } = answer
  const { planned_cases: cases, stage, slots } = counts
  const causes = Object.entries({
    "the missing outcomes":
      Object.keys({ ...slots.baseline.blanks, ...slots.candidate.blanks }).length > 0,
    "the stops of the old version": notices.some((n) => n.startsWith("blocked_by_stopped")),
    "the stops of the new version": stops.some((key) => slots.candidate.stopped[key] > 0),
  }).flatMap(([cause, isRecorded]) => (isRecorded ? [cause] : []))
  const first = causes.length > 0 ? `Investigate ${causes.join(" and ")} first. ` : ""
  const isImprovement = answer.question === "improvement"
  if (!isImprovement && Number(locked.margin) === 0)
    return `${first}The margin is 0. With equal results, no number of cases can give not_worse. If more cases improved than worsened, the difference can be too small for it. Review the stage counts before making a new plan.`
  const again = `To test again, seal a new plan with more independent cases and the same ${isImprovement ? "threshold" : "margin"}. The result can stay the same. Do not add cases to this test after its result, because that breaks the locked error limit.`
  if (answer.reason === "minimum_pairs_not_met" || cases < (locked.minimum_pairs ?? 0))
    return `${first}This test has fewer complete ${stage} pairs than minimum_pairs (${locked.minimum_pairs}). ${again}`
  const goal = isImprovement ? "an improvement above the threshold" : "not_worse within the margin"
  return `${first}This test did not establish ${goal}. Its ${cases} ${stage} ${cases === 1 ? "case" : "cases"} can be too few for this. This does not mean that the two versions are the same. ${again}`
}

const stage = z.enum(["held_in", "held_out"])
const count = z.int().nonnegative()
const slots = z.object({
  stopped: z.record(z.enum(stops), count),
  blanks: z.record(z.string(), count),
  failed: count,
})
const changes = z.object({ improved: count, worsened: count })
const counts = z
  .object({
    stage,
    planned_cases: count,
    rule: z.enum(["cases", "groups"]),
    units: count,
    other_repeat_outcomes: count,
    slots: z.object({ baseline: slots, candidate: slots }),
    readings: z.record(
      z.enum([
        "blanks_for",
        "blanks_against",
        "strict",
        "strict_without_blanks",
        "recorded_without_blanks",
      ]),
      changes,
    ),
  })
  .nullable()
const EosaGateCheckViewSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("checked"),
      executable: z.string().min(1),
      eosa_status: z.enum(["passed", "failed"]),
      eosa_conclusion: z.enum(["human_review_required", "rejected"]),
      eosa_conclusion_reason: z
        .enum(["check_failed", "result_not_accepted", "required_condition_not_met"])
        .nullable(),
      eosa_reasons: z.array(z.string().min(1)),
      goppi_matched: z.boolean(),
      mismatch_fields: z.array(z.string().min(1)),
      goppi_result: ComparisonResultSchema,
      eosa_goppi_result: z.string().nullable(),
      eosa_recomputed_result: z.string().nullable(),
      reconciled_result: ComparisonResultSchema,
      json_path: z.string().min(1),
    })
    .strict(),
  z
    .object({
      status: z.literal("not_checked"),
      cause: z.string().min(1),
      executable: z.string().nullable(),
      detail: z.string().nullable(),
      fix: z.object({ ko: z.string().min(1), en: z.string().min(1) }).strict(),
      goppi_result: ComparisonResultSchema,
      reconciled_result: ComparisonResultSchema,
      json_path: z.null(),
    })
    .strict(),
])

export type EosaGateCheckView = z.infer<typeof EosaGateCheckViewSchema>

export const ComparisonViewSchema = z
  .object({
    schema: z.literal("goppi.local_run_view.v7"),
    action: z.enum(["cycle", "report", "measure", "gate"]),
    run_id: DigestSchema,
    run_alias: LocalAliasSchema,
    command_completed: z.literal(true),
    classification: ComparisonResultSchema,
    quality_exit_code: z.union([z.literal(3), z.literal(4)]),
    comparison_rule: z.literal("goppi_eosa.comparison_question.v1"),
    question: z.enum(["improvement", "non_regression"]),
    result: ComparisonResultSchema,
    reason: z.enum(Object.keys(reasons)),
    stage,
    decided_stage: stage,
    counts,
    other_stage_counts: counts,
    notices: z.array(z.enum(Object.keys(noticeText))),
    screen_claims: z
      .array(
        z.object({
          stage: z.literal("held_in"),
          claim: z.enum(["target_improvement", "data_completeness"]),
          passed: z.boolean(),
        }),
      )
      .nullable(),
    screen_passed: z.boolean().nullable(),
    other_claims_passed: z.object({
      held_in: z.boolean().nullable(),
      held_out: z.boolean().nullable(),
    }),
    mixed_order_kept: z.boolean().nullable(),
    other_repeats: count,
    locked: ComparisonSchema,
    stages: z
      .array(
        z.object({
          stage: z.enum(["same_batch", "held_in", "held_out"]),
          execution_status: z.enum(["not_run", "evaluated", "closed"]),
          planned_case_count: count,
        }),
      )
      .length(3),
    gate: z.union([
      z.object({ conclusion: z.literal("human_review_required"), reason: z.null() }),
      z.object({ conclusion: z.enum(["refused", "rejected"]), reason: z.string().min(1) }),
    ]),
    eosa_check: EosaGateCheckViewSchema.optional(),
    evidence_scope: LocalEvidenceScopeSchema,
    next_action: z.string().min(1),
    lines: z.array(z.string().min(1)).min(1),
    markdown: z.string().optional(),
    human_review: z.never().optional(),
    merge_authorized: z.never().optional(),
    revert_authorized: z.never().optional(),
  })
  .passthrough()
  .refine((v) => {
    const fieldsMatch =
      v.result === v.classification &&
      v.stage === v.decided_stage &&
      v.mixed_order_kept === v.locked.mixed_order_kept &&
      v.question === v.locked.question
    if (!fieldsMatch) return false
    if (v.quality_exit_code === 4) {
      return (
        v.action === "gate" &&
        v.gate.conclusion === "human_review_required" &&
        v.eosa_check?.status === "checked" &&
        v.eosa_check.eosa_status === "passed" &&
        v.eosa_check.eosa_conclusion === "human_review_required" &&
        v.eosa_check.goppi_matched === true &&
        (v.result === "better" || v.result === "not_worse")
      )
    }
    return v.gate.conclusion !== "human_review_required"
  })

function points(decimal: string) {
  return Number((Number(decimal) * 100).toFixed(6)) + " percentage points"
}

const UNINSPECTED_EOSA_CHECK_PREFIX = "Eosa check: uninspected "

type FailedClaimInput = Readonly<{
  locked: Readonly<{ independence_declared: boolean | null }>
  other_claims_passed: Readonly<{ held_in: boolean | null; held_out: boolean | null }> | null
  screen_claims: readonly Readonly<{ claim: string; passed: boolean }>[] | null
}>

function failedClaimNotes(answer: FailedClaimInput): string[] {
  const failed: string[] = []
  for (const name of ["held_in", "held_out"] as const) {
    if (answer.other_claims_passed?.[name] === false)
      failed.push(name + " recorded a critical failure")
    if (name === "held_in" && answer.locked.independence_declared === true)
      for (const claim of answer.screen_claims ?? [])
        if (!claim.passed) failed.push(name + " failed " + claim.claim)
  }
  return failed
}

function comparisonSummaryLines(
  input: Readonly<{
    result: Comparison["result"]
    reason: ComparisonAnswer["reason"]
    stage: Comparison["stage"]
    failedClaims: readonly string[]
    runAlias?: string
    gateUpdate?: ComparisonGateCheckUpdate
    /** The next action of the stored result, before the check. */
    storedAction?: string
  }>,
): Readonly<{ summaryLines: readonly string[]; nextAction?: string }> {
  const verdict = `${input.result} (${input.reason}, ${input.stage}). ${reasons[input.reason]}`
  const withFailed = (headline: string) => [headline, ...input.failedClaims].join(" ")

  if (input.gateUpdate === undefined) {
    const gateCommand =
      input.runAlias === undefined
        ? "goppi gate"
        : `goppi gate --run ${printableText(input.runAlias)}`
    return {
      summaryLines: [
        withFailed(`${verdict} Gate not checked (eosa check uninspected).`),
        `${UNINSPECTED_EOSA_CHECK_PREFIX}(not run by this command; prior eosa checks are not loaded). No pass or approval is implied; merge is not authorized. Run ${gateCommand} to check with eosa.`,
      ],
    }
  }

  const { eosa_check: check, gate } = input.gateUpdate
  const summaryLines: string[] = []
  let nextAction: string

  if (check.status === "not_checked") {
    const safeExecutable = check.executable === null ? null : printableText(check.executable)
    summaryLines.push(
      withFailed(`${verdict} Gate rejected (eosa not checked: ${check.cause}, exit 3).`),
    )
    summaryLines.push(`Eosa check: not checked (${check.cause}). ${check.fix.en}`)
    if (safeExecutable !== null) summaryLines.push(`Selected eosa: ${safeExecutable}`)
    if (check.detail !== null) summaryLines.push(`Detail: ${printableText(check.detail)}`)
    const fix =
      safeExecutable !== null ? `Selected eosa: ${safeExecutable}. ${check.fix.en}` : check.fix.en
    // A check cannot make these two results favorable, so keep the advice of the report too.
    const isOpen = input.result === "unchanged" || input.result === "inconclusive"
    nextAction = isOpen && input.storedAction !== undefined ? `${fix} ${input.storedAction}` : fix
  } else if (gate.conclusion === "human_review_required") {
    const safeExecutable = printableText(check.executable)
    const safeJsonPath = printableText(check.json_path)
    summaryLines.push(
      withFailed(
        `${verdict} Gate human_review_required (eosa checked, exit 4). Human review is required; merge is not authorized.`,
      ),
    )
    summaryLines.push(
      `Eosa check: ${check.eosa_status} (conclusion: ${check.eosa_conclusion}). Selected eosa: ${safeExecutable}`,
    )
    summaryLines.push(`Eosa JSON: ${safeJsonPath}`)
    nextAction =
      "Inspect the stored report and the saved eosa JSON before deciding whether to adopt the change. Merge is not authorized."
  } else {
    const safeExecutable = printableText(check.executable)
    const safeJsonPath = printableText(check.json_path)
    const rejection = describeCheckedEosaRejection(check, input.storedAction)
    summaryLines.push(
      withFailed(`${verdict} Gate rejected (${gate.reason}; eosa checked, exit 3).`),
    )
    summaryLines.push(
      `Eosa check: ${check.eosa_status} (conclusion: ${check.eosa_conclusion}${check.eosa_conclusion_reason === null ? "" : `, reason: ${check.eosa_conclusion_reason}`}). Selected eosa: ${safeExecutable}`,
    )
    if (check.eosa_reasons.length > 0)
      summaryLines.push(`Eosa reasons: ${check.eosa_reasons.join(", ")}`)
    if (rejection.kind === "mismatch") summaryLines.push(rejection.gateLine)
    nextAction = rejection.nextAction
    summaryLines.push(`Eosa JSON: ${safeJsonPath}`)
  }

  return { summaryLines, nextAction }
}

export function comparisonLines(answer: Comparison, options?: Readonly<{ runAlias?: string }>) {
  const { locked, result, reason, stage } = answer
  const lines = [
    ...comparisonSummaryLines({
      result,
      reason,
      stage,
      failedClaims: failedClaimNotes(answer),
      ...(options?.runAlias === undefined ? {} : { runAlias: options.runAlias }),
    }).summaryLines,
  ]
  for (const counts of [answer.counts, answer.other_stage_counts]) {
    if (!counts) continue
    const { baseline, candidate } = counts.slots
    for (const key of stops) {
      const old = baseline.stopped[key],
        fresh = candidate.stopped[key]
      if (key === "agent_timeout" || old || fresh)
        lines.push(
          `${counts.stage} ${key === "agent_timeout" ? "Time limits" : key}: new version ${fresh}, old version ${old}.`,
        )
    }
    if (baseline.failed || candidate.failed)
      lines.push(
        `${counts.stage} failed: new version ${candidate.failed}, old version ${baseline.failed}.`,
      )
    for (const key of new Set([...Object.keys(candidate.blanks), ...Object.keys(baseline.blanks)]))
      lines.push(
        `${counts.stage} blanks (${key}): new version ${candidate.blanks[key] ?? 0}, old version ${baseline.blanks[key] ?? 0}.`,
      )
  }
  lines.push(
    `Question: ${answer.question === "improvement" ? "did it improve?" : "did it not get worse?"}${locked.margin === undefined ? "" : " Margin: " + points(locked.margin) + "."} Threshold: ${points(locked.improvement_threshold)}. Error per direction: ${locked.error_per_direction}.`,
  )
  for (const record of answer.stages) {
    const current = [answer.counts, answer.other_stage_counts].find(
      (c) => c?.stage === record.stage,
    )
    if (current) {
      const { improved, worsened } = current.readings.recorded_without_blanks
      lines.push(
        `Stage: ${current.stage}. Planned cases: ${current.planned_cases}. Rule: ${current.rule === "groups" ? "groups (cluster rule above 200 cases)" : "single cases"}. Units: ${current.units}. Excluded repeat outcomes: ${current.other_repeat_outcomes}.`,
      )
      lines.push(
        `Recorded pairs without blanks: ${improved} improved, ${worsened} worsened.${improved === worsened ? " No observed difference does not establish equivalence." : ""}`,
      )
    } else if (record.execution_status !== "evaluated")
      lines.push(
        `${record.stage}: ${record.execution_status}${record.stop_reason ? " (" + record.stop_reason + ", " + record.reason_code + ")" : ""}. Planned cases: ${record.planned_case_count}.`,
      )
  }
  if (answer.question === "improvement")
    lines.push(
      `Required for held_in: ${locked.minimum_pairs} complete pairs${locked.screen_requires.includes("target_improvement") ? ", an improvement" : ""}, ${!locked.screen_requires.includes("data_completeness") ? "nothing about missing outcomes" : "maximum share of cases with blanks " + locked.maximum_case_drop_rate}.`,
    )
  lines.push(
    locked.missing_outcomes === "refuse"
      ? "Missing outcomes block the comparison unless a decline is confirmed."
      : "Missing outcomes count against the candidate for a favorable result.",
  )
  lines.push(
    ...answer.notices.map((n) => n + ": " + noticeText[n]),
    `mixed_order_kept: ${answer.mixed_order_kept ?? "unknown"}. Excluded additional repeat outcomes (other_repeats): ${answer.other_repeats}.`,
  )
  return lines
}

export type ComparisonGateCheckUpdate = Readonly<{
  gate:
    | Readonly<{ conclusion: "human_review_required"; reason: null }>
    | Readonly<{ conclusion: "rejected"; reason: string }>
  quality_exit_code: 3 | 4
  eosa_check: EosaGateCheckView
}>

export type CheckedEosaRejection =
  | Readonly<{
      kind: "mismatch"
      fields: readonly string[]
      summary: string
      gateLine: string
      nextAction: string
    }>
  | Readonly<{
      kind: "check_failed"
      summary: string
      nextAction: string
    }>
  | Readonly<{
      kind: "rejected"
      summary: string
      nextAction: string
    }>

/**
 * Shared rejection formatter for `goppi gate` and `goppi try` when `eosa_check.status === "checked"`
 * and the gate rejected the run. Prevents output drift between the two surfaces.
 */
export function describeCheckedEosaRejection(
  check: Extract<EosaGateCheckView, { status: "checked" }>,
  storedAction?: string,
): CheckedEosaRejection {
  const reconciled = check.reconciled_result
  if (check.mismatch_fields.length > 0) {
    const fields = check.mismatch_fields.join(", ")
    return {
      kind: "mismatch",
      fields: check.mismatch_fields,
      summary: `goppi vs eosa mismatch on ${fields} (goppi ${check.goppi_result}, eosa goppi=${check.eosa_goppi_result ?? "null"}, recomputed=${check.eosa_recomputed_result ?? "null"}); showing the worse result (${reconciled})`,
      gateLine: `Eosa mismatch on ${fields}: goppi reported ${check.goppi_result}, eosa reported goppi=${check.eosa_goppi_result ?? "null"}, recomputed=${check.eosa_recomputed_result ?? "null"}. Showing the worse result: ${reconciled}.`,
      nextAction:
        "Inspect the saved eosa JSON and stored run to investigate the mismatch between goppi and eosa before trusting this result.",
    }
  }
  const eosaSummary = [
    check.eosa_status,
    check.eosa_conclusion,
    ...(check.eosa_conclusion_reason === null ? [] : [check.eosa_conclusion_reason]),
    ...(check.eosa_reasons.length === 0 ? [] : [check.eosa_reasons.join(", ")]),
  ].join("; ")
  if (check.eosa_status === "failed") {
    return {
      kind: "check_failed",
      summary: eosaSummary,
      nextAction:
        "Inspect the saved eosa JSON and re-export the run; do not adopt a change whose eosa check failed.",
    }
  }
  if (!check.goppi_matched) {
    return {
      kind: "mismatch",
      fields: [],
      summary: `goppi vs eosa mismatch (goppi ${check.goppi_result}, eosa goppi=${check.eosa_goppi_result ?? "null"}, recomputed=${check.eosa_recomputed_result ?? "null"}); showing the worse result (${reconciled})`,
      gateLine: `Eosa mismatch: goppi reported ${check.goppi_result}, eosa reported goppi=${check.eosa_goppi_result ?? "null"}, recomputed=${check.eosa_recomputed_result ?? "null"}. Showing the worse result: ${reconciled}.`,
      nextAction:
        "Inspect the saved eosa JSON and stored run to investigate the mismatch between goppi and eosa before trusting this result.",
    }
  }
  // The two programs agree that the result is not favorable. So the reason of the result is the cause.
  const isStoredCause =
    check.eosa_conclusion_reason === "result_not_accepted" && reconciled === check.goppi_result
  return {
    kind: "rejected",
    summary: eosaSummary,
    nextAction:
      reconciled === "worse"
        ? "Investigate the worsened cases and inspect the saved eosa JSON before proposing another change."
        : isStoredCause && storedAction !== undefined
          ? `${storedAction} The saved eosa JSON has the check.`
          : "Review the stage counts, locked requirements and saved eosa JSON before making a new plan.",
  }
}

/**
 * Applies the eosa check and worse-of-two reconciliation to a v7 `gate` view.
 * Raw eosa JSON is never inlined into stdout or lines; only its saved file path is printed.
 */
export function withEosaGateCheck<T extends z.infer<typeof ComparisonViewSchema>>(
  view: T,
  update: ComparisonGateCheckUpdate,
): T {
  const { eosa_check: check, gate, quality_exit_code: exitCode } = update
  const reconciled = check.reconciled_result
  const { summaryLines, nextAction = view.next_action } = comparisonSummaryLines({
    result: reconciled,
    reason: view.reason as ComparisonAnswer["reason"],
    stage: view.stage,
    failedClaims: failedClaimNotes(view),
    gateUpdate: update,
    storedAction: view.next_action,
  })
  const bodyStart = view.lines[1]?.startsWith(UNINSPECTED_EOSA_CHECK_PREFIX) ? 2 : 1
  const tailLines = view.lines
    .slice(bodyStart)
    .map((line) => (line.startsWith("Next: ") ? `Next: ${nextAction}` : line))
  return {
    ...view,
    classification: reconciled,
    result: reconciled,
    quality_exit_code: exitCode,
    gate,
    eosa_check: check,
    next_action: nextAction,
    lines: [...summaryLines, ...tailLines],
  }
}
