import type { RenderedReviewReport, ReportPayload } from "./model.js"
import { explainStageReason } from "./reason-explanations.js"
import { redactedText } from "./redaction.js"

/**
 * `runCostLine` is the cost that a run's own records state. The sealed report counts only the units
 * of a sequential measurement, so without them it would call the cost of that run not measured.
 */
export function renderMarkdown(
  report: RenderedReviewReport["report"],
  runCostLine?: string,
): string {
  const lines = [
    "# goppi review report",
    "",
    `- Run: \`${report.run.run_id}\``,
    `- Report digest: \`${report.content_digest}\``,
    "- " + GATE_MEASUREMENT_LIMIT,
    `- Sealed cycle classification: **${report.run.classification}**`,
    `- Lifecycle: \`${report.run.lifecycle_state}\``,
    "",
    "## Authority",
    "",
    `- Human review: **${report.authority.human_review}**`,
    `- Merge authorized: **${report.authority.merge_authorized}**`,
    `- Revert authorized: **${report.authority.revert_authorized}**`,
    "",
    "## Sealed stages",
    "",
    "| Stage | Classification | Artifact | Evidence | Decision |",
    "| --- | --- | --- | --- | --- |",
    ...report.stages.map(
      (stage) =>
        `| ${stage.stage} | ${stage.classification} | [${stage.artifact_digest}](${stage.artifact_reference}) | ${formatDigest(stage.evidence_digest)} | ${formatDigest(stage.decision_digest)} |`,
    ),
    "",
    "## Measurement",
    "",
    "### Pair flow (sealed evidence)",
    "",
    "| Stage | Planned primary pairs | Started slots | Ended slots | Complete primary pairs | All-repeat complete pairs | Analyzed pairs |",
    "| --- | ---: | --- | --- | ---: | ---: | --- |",
    ...report.missingness_sensitivity.entries.map(
      ({ stage, result }) =>
        `| ${stage} | ${result.planned_cases} | not measured | not measured | ${result.complete_cases} | ${formatStageAllComplete(report, stage)} | not measured |`,
    ),
    ...(report.missingness_sensitivity.entries.length === 0
      ? ["| No evaluated stage | 0 | not measured | not measured | 0 | 0 | not measured |"]
      : []),
    "",
    `Missing slots across stages and repeats: ${report.counts.missing_units.total}; infra ${report.counts.missing_units.by_reason.infra}, verifier infra ${report.counts.missing_units.by_reason.verifier_infra}, exhausted retries ${report.counts.missing_units.by_reason.exhausted_retries}, not started ${report.counts.missing_units.by_reason.not_started}. A missing slot count is not a missing pair count.`,
    ...(report.time.status === "measured"
      ? [
          `Variant attempts across stages and repeats: ${formatVariantAttempts(report.counts.variant_attempts)}. Retry attempts are not measured separately by sealed stage accounting.`,
        ]
      : []),
    "Started, ended, and analyzed pairs are not measured by sealed stage accounting. Complete pairs are not automatically analysis pairs.",
    "",
    `- Condition audit: **${report.condition_audit.status}**`,
    `- Evaluated stages: ${report.counts.evaluated_stages}; stage case units: ${report.counts.stage_case_units}; unique cases: ${formatUniqueCases(report.counts.unique_cases)}`,
    `- Primary pairs planned: ${report.counts.planned_primary_pairs}; complete: ${report.counts.primary_complete_pairs}; all-repeat complete pairs: ${report.counts.all_complete_pairs}; variant attempts: ${formatVariantAttempts(report.counts.variant_attempts)}`,
    `- Missing units: ${report.counts.missing_units.total} (baseline ${report.counts.missing_units.baseline}, candidate ${report.counts.missing_units.candidate}); endpoint failures: ${report.counts.endpoint_failures.total} (baseline ${report.counts.endpoint_failures.baseline}, candidate ${report.counts.endpoint_failures.candidate})`,
    `- Missingness sensitivity: **${report.missingness_sensitivity.status}**`,
    ...report.missingness_sensitivity.entries.map(
      ({ stage, result }) =>
        `  - ${stage}: complete ${result.complete_cases}/${result.planned_cases}; arm missing-rate difference ${result.missingness.arm_missing_rate_difference}; confirmation eligible ${result.confirmation_eligible}; reasons ${formatList(result.reasons)}`,
    ),
    `- Confirmation readiness: **${report.confirmation_readiness.status}**`,
    ...report.confirmation_readiness.entries.map(
      ({ stage, result }) =>
        `  - ${stage}: ${result.read}; power guaranteed ${result.power_guaranteed}; reasons ${formatList(result.reasons)}`,
    ),
    runCostLine === undefined || report.cost.status === "measured"
      ? `- Cost: **${report.cost.status}** (${report.cost.provider_units} provider units)`
      : runCostLine,
    `- Time: **${report.time.status}**${report.time.status === "measured" ? ` (${report.time.elapsed_us} microseconds across recorded executeStage calls; call entry to settlement)` : ""}`,
    ...(report.time.status === "measured"
      ? report.time.entries.map((entry) => `  - ${entry.stage}: ${entry.elapsed_us} microseconds`)
      : []),
    `- Experimental status: **${report.experimental.status}**`,
    "",
    "### Recorded paired binary counts",
    "",
    ...renderPairedBinaryCounts(report.missingness_sensitivity.entries),
    "",
    "### Claim reads",
    "",
    "| Stage | Claim | Read | Method |",
    "| --- | --- | --- | --- |",
    ...report.claim_reads.map(
      (claim) =>
        `| ${claim.stage} | \`${claim.claim_digest}\` | ${unmeasuredClaims.has(claim.claim_digest) ? "not measured (gate read " + claim.read + ")" : claim.read} | \`${claim.method_digest}\` |`,
    ),
    "",
    "### Effects and intervals",
    "",
    ...(report.effects.length === 0
      ? ["No interval evidence was sealed for this run."]
      : report.effects.map(
          (effect) =>
            `- ${effect.stage}/\`${effect.claim_digest}\`: ${effect.estimate} (${effect.interval.level} interval ${effect.interval.low} to ${effect.interval.high}; ${effect.read})`,
        )),
    "",
    "### Repeat stability",
    "",
    ...renderRepeatStability(report.reliability),
    "",
    "## Gate and lifecycle",
    "",
    `- Recorded non-regression failure: **${report.gate.regression_candidate}**`,
    `- Reasons: ${formatList(report.gate.reasons)}`,
    `- Proposal: ${formatProposal(report.proposal)}`,
    "",
    "### Reason explanations",
    "",
    ...renderReasonExplanations(report.stages),
    "",
    "## Limitations and failures",
    "",
    `- Hard failures: ${formatList(report.hard_failures)}`,
    ...(report.condition_audit.status === "not_measured"
      ? ["- Limitation: condition audit was not supplied to the sealed report input"]
      : []),
    ...(report.time.status === "not_measured"
      ? [`- Limitation: ${report.time.limitation}`]
      : [
          "- Limitation: stage execution call time excludes preparation, measurement, artifact storage, and gaps between stages; it is not process-receipt duration or whole-cycle wall time",
        ]),
    "- Limitation: recorded non-regression failure false means no failing non-regression read was recorded; it is not evidence that regression was absent, and a not_measured read is not an unfavorable test result",
    ...(report.experimental.status === "experimental_advisory"
      ? [
          "- Limitation: experimental evidence is advisory and cannot independently confirm a stable claim",
        ]
      : []),
    ...report.limitations.map(
      (limitation) => `- Source limitation withheld: \`${limitation.source_digest}\``,
    ),
    "",
    "## Required human actions",
    "",
    ...report.human_actions.map((action) => `- ${action}`),
    "",
  ]
  return `${lines.join("\n")}\n`
}

function formatStageAllComplete(report: ReportPayload, stage: string): string {
  // The report stores this count only as a run aggregate. Do not assign it to a stage.
  return report.counts.evaluated_stages === 1 &&
    report.stages.some((entry) => entry.stage === stage)
    ? String(report.counts.all_complete_pairs)
    : "not measured"
}

function renderPairedBinaryCounts(
  entries: ReportPayload["missingness_sensitivity"]["entries"],
): readonly string[] {
  if (entries.length === 0) {
    return ["No recorded paired binary counts were sealed for this run."]
  }
  return entries.map(({ stage, result }) => {
    const complete = result.counts.complete_case
    const baselineSuccesses = complete.pass_fail + complete.pass_pass
    const candidateSuccesses = complete.fail_pass + complete.pass_pass
    const observedDifference = complete.fail_pass - complete.pass_fail
    const worst = result.counts.candidate_worst_baseline_best
    const best = result.counts.candidate_best_baseline_worst
    const worstDifference = worst.fail_pass - worst.pass_fail
    const bestDifference = best.fail_pass - best.pass_fail
    const completePrimary = `complete primary ${result.complete_cases}/${result.planned_cases}`
    const baseline = `baseline successes ${formatCompleteFraction(baselineSuccesses, result.complete_cases)}`
    const candidate = `candidate successes ${formatCompleteFraction(candidateSuccesses, result.complete_cases)}`
    const observed = `observed candidate-minus-baseline difference ${formatCompleteFraction(observedDifference, result.complete_cases)}`
    const extremes = `descriptive extreme-imputation difference range ${formatPlannedRange(worstDifference, bestDifference, result.planned_cases)}`
    // A stage without a complete pair has no outcome to count; a zero would be invented.
    const outcomes =
      result.complete_cases === 0
        ? []
        : [
            `both failed ${complete.fail_fail}`,
            `both passed ${complete.pass_pass}`,
            `fail to pass ${complete.fail_pass}`,
            `pass to fail ${complete.pass_fail}`,
          ]
    return `- ${stage}: ${[completePrimary, baseline, candidate, observed, ...outcomes, extremes].join("; ")}`
  })
}

function formatCompleteFraction(numerator: number, denominator: number): string {
  return denominator === 0
    ? "unavailable (0 complete primary pairs)"
    : `${numerator}/${denominator}`
}

function formatPlannedRange(low: number, high: number, denominator: number): string {
  return denominator === 0
    ? "unavailable (0 planned primary cases)"
    : `${low}/${denominator} to ${high}/${denominator} across planned primary cases`
}

/**
 * Explains each stage's reasons, keeping the stage attribution the flattened `gate.reasons`
 * list drops. A run routinely screens one stage and confirms another, so a run-level
 * explanation would contradict itself.
 *
 * Stages arrive in the payload's sorted order and each stage's codes are emitted once, so the
 * section is byte-identical for the same sealed input. An unrecognised code is named rather
 * than silently dropped, and is never presented as a pass.
 */
function renderReasonExplanations(
  stages: RenderedReviewReport["report"]["stages"],
): readonly string[] {
  const lines: string[] = []
  for (const stage of stages) {
    const explained = new Set<string>()
    for (const reason of stage.reason_codes) {
      if (explained.has(reason)) {
        continue
      }
      explained.add(reason)
      const explanation = explainStageReason(reason)
      if (explanation === undefined) {
        lines.push(
          `- ${stage.stage} / \`${reason}\`: this version publishes no explanation for that reason code; review the sealed evidence before acting.`,
        )
        continue
      }
      lines.push(
        `- ${stage.stage} / \`${reason}\`: ${explanation.basis}. Retryable: **${explanation.retryable}**. Next action: ${explanation.nextAction}.`,
      )
    }
  }
  return lines.length === 0 ? ["No stage reason was recorded for this run."] : lines
}

/**
 * `reliability` is a general bucket: catastrophe absence, selection validity, data completeness
 * and others all arrive as reliability signals, and only `evaluation_reliability` is repeat
 * stability. Rendering the whole bucket under this heading would let an unrelated passing signal
 * read as a repeat-stability pass while repeat stability itself was never measured.
 *
 * The payload redacts claim ids, but the redaction is a deterministic digest of the id, so the one
 * claim this section is about is still identifiable without adding a payload field and moving the
 * report digest.
 */
const REPEAT_STABILITY_CLAIM_DIGEST = redactedText("evaluation_reliability").source_digest

function renderRepeatStability(reliability: ReportPayload["reliability"]): readonly string[] {
  const entries = reliability.filter(
    (entry) => entry.claim_digest === REPEAT_STABILITY_CLAIM_DIGEST,
  )
  return entries.length === 0
    ? ["No repeat-stability evidence was sealed for this run."]
    : entries.map(formatReliability)
}

/**
 * A reliability signal carries `score: 0` when its claim was never measured, so the read decides
 * the wording. Printing that zero as a score would present an absent measurement as a result.
 */
function formatReliability(entry: ReportPayload["reliability"][number]): string {
  return entry.read === "not_measured"
    ? `- ${entry.stage}/\`${entry.claim_digest}\`: not measured`
    : `- ${entry.stage}/\`${entry.claim_digest}\`: score ${entry.score} (${entry.read})`
}

function formatDigest(value: string | undefined): string {
  return value === undefined ? "not applicable" : `\`${value}\``
}

function formatList(values: readonly string[]): string {
  return values.length === 0 ? "none" : values.join(", ")
}

function formatUniqueCases(value: ReportPayload["counts"]["unique_cases"]): string {
  switch (value.status) {
    case "measured":
      return String(value.value)
    case "not_measured":
      return `not measured (${value.limitation})`
  }
}

function formatVariantAttempts(value: ReportPayload["counts"]["variant_attempts"]): string {
  switch (value.status) {
    case "measured":
      return String(value.value)
    case "not_measured":
      return `not measured (${value.limitation})`
  }
}

function formatProposal(proposal: ReportPayload["proposal"]): string {
  switch (proposal.status) {
    case "available":
      return `available (\`${proposal.proposal_digest}\`)`
    case "unavailable":
      return `unavailable (limitation withheld: \`${proposal.limitation_digest}\`)`
    case "not_requested":
      return "not requested"
  }
}

const unmeasuredClaims = new Set(
  ["catastrophe_absence", "selection_validity"].map((claim) => redactedText(claim).source_digest),
)
export const GATE_MEASUREMENT_LIMIT =
  "catastrophe_absence: not measured. selection_validity: not measured. The gate reads recorded failures and the candidate declaration only."
