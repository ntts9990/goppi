import { VerifierEvidenceBundleSchema } from "../../binding/types.js"
import {
  type PrivateDataAccess,
  privateDataAccessLine,
} from "../../contracts/private-data-access.js"
import { providerErrorLines } from "../../contracts/provider-error.js"
import { plannedDisposition } from "../../measurement/planned-disposition.js"
import { printableText } from "../../project/display-text.js"
import {
  runCli,
  runCliLine,
  runnerErrorLines,
  runnerStopLimitation,
  stopsRun,
} from "../../runner/runner-report.js"
import { cutAnswerLines } from "../live-execution/answer-stop.js"
import {
  costSourceText,
  costText,
  inputTypesText,
  requestApiText,
  thinkingLevelText,
  type UnknownCostBudget,
  uncheckedModelNameLines,
  unknownCostBudgetLines,
} from "../live-execution/cost-coverage.js"
import { FINISHED_SESSIONS_GRADED_NOTE, gradingEndNote } from "../live-execution/early-stop.js"
import { imageDeliveryLines } from "../live-execution/image-delivery.js"
import { type LimitStops, limitStopLines } from "../live-execution/limit-stops.js"
import { missingVerdictLines } from "../live-execution/missing-verdicts.js"
import { baselineResponseModelLines, baselineSelectedModelLines } from "../response-model-text.js"
import {
  BaselineActivityInspectionDataSchema,
  BaselineActivityReconciliationDataSchema,
} from "./baseline-activity-contracts.js"
import {
  BaselineExecutionOutputSchema,
  BaselineInspectionOutputSchema,
  BaselinePreparationOutputSchema,
  baselineStopGuidance,
  baselineVerifierControlNextCommand,
  PARTIAL_ROWS_NOTE,
} from "./command-output.js"
import type { BaselineDiscoveryResult } from "./contracts.js"
import { validatedBaselineNextDiscovery } from "./next-discovery.js"
import {
  type BaselineRunnerReading,
  readBaselineCutAnswers,
  readBaselineRunner,
} from "./runner-reading.js"
import { BaselineVerifierControlCommandDataSchema } from "./verifier-control-contracts.js"

/** A read-only presentation of existing results; never dispatches, creates grants or prints answer bodies. */
export function renderBaselineVerifierActivity(data: unknown): string | undefined {
  const control = BaselineVerifierControlCommandDataSchema.safeParse(data)
  if (control.success) {
    const value = control.data
    return lines([
      `Verifier controls: ${value.alias} / ${value.suite_id}`,
      `Execution: ${value.execution_status}`,
      `Controls matched: ${value.controls_match === null ? "not established" : value.controls_match ? "yes" : "no"}`,
      `Controls: ${value.counts.planned} planned; ${value.counts.observed} observed; ${value.counts.matched} matched; ${value.counts.unstarted} not started.`,
      "Matching uses the full expected and observed outcomes. binary_false means the verifier returned false for the supplied answer.",
      "Categories omit outcome details and grading reasons; operational codes describe execution problems.",
      ...value.controls.map(
        (row) =>
          `${printableText(row.control_id)}: expected ${row.expected_category}; observed ${row.observed_category}; ${row.matched === null ? "not established" : row.matched ? "match" : "mismatch"}${row.operational_code === null ? "" : `; code: ${row.operational_code}`}`,
      ),
      "Goppi did not start the baseline runner, resolve its credentials, or inject model credentials.",
      "Verifier external network/model activity: not observed. Trusted local verifier code can access host files and network.",
      "Matching these controls does not establish verifier accuracy beyond them, calibration, model quality, approval, or execution authority.",
      "Goppi created no evaluation outcome or approval and consumed no execution grant.",
      ...(value.execution_status === "incomplete_operator_attested"
        ? ["Operator attestation recorded; cleanup was not independently observed."]
        : []),
      `Next: ${printableText(value.next_command)}`,
    ])
  }
  const inspection = BaselineActivityInspectionDataSchema.safeParse(data)
  if (inspection.success) {
    const value = inspection.data
    return lines([
      `Baseline activity: ${value.alias}${value.suite_id === null ? "" : ` / ${value.suite_id}`}`,
      `Activity: ${value.state}; operation: ${value.operation ?? "none"}; owner: ${value.owner_status ?? "unknown"}.`,
      `Attempts: ${value.attempt_counts.expected} expected; ${value.attempt_counts.absent} absent; ${value.attempt_counts.reserved} reserved; ${value.attempt_counts.receipted} receipted.`,
      `Cleanup complete: ${value.attempt_counts.cleanup_complete}; Cleanup pending: ${value.attempt_counts.cleanup_pending}.`,
      `Activity digest: ${value.activity_state_digest}`,
      ...(value.reconciliation_target_digest === null
        ? []
        : [`Reconciliation target: ${value.reconciliation_target_digest}`]),
      "Inspection does not start processes, establish control success, or authorize execution.",
      ...(value.pending_attestation_template === null
        ? []
        : [
            "A pending operator-attestation worksheet is available in --json output. It is invalid until an operator actually reviews quiescence; do not fill or submit it automatically.",
          ]),
      `Next: ${printableText(value.next_command)}`,
    ])
  }
  const reconciliation = BaselineActivityReconciliationDataSchema.safeParse(data)
  if (reconciliation.success) {
    const value = reconciliation.data
    return lines([
      `Baseline activity reconciliation: ${value.alias}; ${value.operation}`,
      "Operator attestation recorded; cleanup was not independently observed.",
      ...(value.reconciliation_status === "verifier_controls_incomplete_operator_attested"
        ? ["Controls matched: not established"]
        : value.reconciliation_status === "verifier_preintent_operator_attested"
          ? ["Activity admission released before a verifier-control run was recorded."]
          : [
              "Pre-consumption activity admission released; no verifier-control result was created.",
            ]),
      "Native receipts are unchanged. This grants no evaluation, model-run, merge, or revert authority.",
      "Goppi consumed no execution grant and did not start the baseline runner.",
      `Preparation: ${value.preparation_digest}`,
      `Admission: ${value.admission_reservation_digest}`,
      `Attestation: ${value.attestation_digest}`,
      `Next: ${printableText(value.next_command)}`,
    ])
  }
  return undefined
}

export function renderBaselineDiscovery(data: unknown): string | undefined {
  const prepared = BaselinePreparationOutputSchema.safeParse(data)
  if (prepared.success) {
    const {
      preparation,
      authorization_template: template,
      plan_execution_limits: limits,
      shorter_plan_time_limit: time,
      next_command: nextCommand,
    } = prepared.data
    return lines([
      `Baseline prepared: ${preparation.alias}`,
      `Purpose: find current failures in ${preparation.approved.explore_case_ids.length} approved explore cases.`,
      "Model calls from preparation: 0; execution grant: not created.",
      `Input binding: ${preparation.input_binding_digest}`,
      ...(limits === undefined
        ? []
        : [
            `Plan limits: up to ${limits.max_fresh_runner_attempts} fresh runner attempts; reported-cost stopping threshold $${limits.max_reported_cost_usd}.`,
          ]),
      ...(time === undefined
        ? []
        : [
            `Time limit: the plan stops each attempt after ${time.workload_timeout_ms} ms (resources.workload_timeout_ms), but a longer limit is set in ${time.cases} of ${preparation.approved.explore_case_ids.length} explore cases, up to ${time.max_case_timeout_ms} ms (timeout_ms). The smaller limit applies, and an agent that reaches it counts as failed.`,
          ]),
      "Keep this execution-grant template for after the verifier-control check; it does not authorize execution.",
      "When execution is later authorized, replace every <...>, save the grant as a private JSON file (mode 0600), and choose a reported-cost stopping limit within the plan; it is not a provider billing cap.",
      JSON.stringify(template, null, 2),
      "Before execution, a person must author and review verifier controls with known-correct and known-wrong answers. The check runs trusted local verifier code and does not authorize the baseline runner.",
      `Next: ${printableText(nextCommand)}`,
    ])
  }
  const executed = BaselineExecutionOutputSchema.safeParse(data)
  if (executed.success)
    return lines(
      resultLines(
        executed.data.result,
        executed.data.runner_reading ?? readBaselineRunner(undefined, executed.data.result),
        executed.data.next_discovery,
        executed.data.limit_stops,
        executed.data.unknown_cost_budget,
        executed.data.private_data_access,
      ),
    )
  const inspected = BaselineInspectionOutputSchema.safeParse(data)
  if (!inspected.success) return undefined
  const view = inspected.data
  if (view.result !== undefined)
    return lines([
      ...resultLines(
        view.result,
        view.runner_reading ?? readBaselineRunner(undefined, view.result),
        view.next_discovery,
        view.limit_stops,
        view.unknown_cost_budget,
        view.private_data_access,
      ),
      "New attempts started by this inspection: 0.",
    ])
  if (view.state === "prepared")
    return lines([
      `Baseline prepared: ${view.alias}`,
      "At this inspection snapshot, no grant consumption or outcome was stored.",
      "New attempts started by this inspection: 0.",
      "Review the input binding and author verifier controls with known-correct and known-wrong answers before considering execution authority.",
      `Next: ${printableText(baselineVerifierControlNextCommand(view.alias))}`,
    ])
  const pending = view.pending_answers
  return lines([
    `Baseline activity unknown: ${view.alias}`,
    "Dispatch was recorded, but no final result is available. Prior calls may have incurred charges.",
    "New attempts started by this inspection: 0; automatic resume: unavailable.",
    privateDataAccessLine(view.private_data_access, { command: "baseline" }),
    ...(pending === undefined
      ? []
      : pending.inventory_complete
        ? [`Settled answer checkpoints: ${pending.items.length}; these are not verified outcomes.`]
        : [
            `Answer checkpoint inventory: incomplete (${pending.reason_codes.join(", ")}); absence cannot be inferred.`,
          ]),
    "Reconcile process activity and stored evidence before considering any new execution; do not retry to obtain a result.",
    `Inspect evidence metadata: goppi baseline inspect --run ${view.alias} --json`,
  ])
}

function resultLines(
  result: BaselineDiscoveryResult,
  reading: BaselineRunnerReading,
  proposedNext: unknown,
  limitStops: LimitStops | undefined,
  unknownCostBudget: UnknownCostBudget | undefined,
  access: PrivateDataAccess | undefined,
): string[] {
  const nextDiscovery = validatedBaselineNextDiscovery(proposedNext, result)
  const runnerReports =
    result.schema === "goppi.baseline_discovery_result.v2" ? (result.runner_reports ?? []) : []
  const cli = runCli(runnerReports)
  const cut = readBaselineCutAnswers(result)
  // Read from the stored cause, never from the adjacent output field, which a caller could alter.
  const { stop } = baselineStopGuidance(result)
  return [
    `Baseline ${result.status === "complete" ? "complete" : "partial"}: ${result.alias}`,
    ...(cli === undefined ? [] : [runCliLine(cli)]),
    `Cases: ${result.planned_cases} planned; ${result.observed_cases} observed; ${result.observed_true} passed; ${result.observed_false} failed; ${result.missing} missing.`,
    ...("response_model" in result ? baselineResponseModelLines(result.response_model) : []),
    ...("selected_model" in result ? baselineSelectedModelLines(result.selected_model) : []),
    ...uncheckedModelNameLines(reading.request_api),
    ...limitStopLines(limitStops),
    ...cutAnswerLines(cut, "screen"),
    ...("image_delivery" in result
      ? imageDeliveryLines(result.image_delivery, { limitStops, plan: reading })
      : []),
    ...(result.schema === "goppi.baseline_discovery_result.v2"
      ? providerErrorLines(result.provider_errors, reading.request_api, reading.input_types)
      : []),
    ...(result.status === "partial"
      ? [
          `Stop reason: ${result.terminal_reason}. Missing outcomes are not passes or observed failures.`,
          ...(result.observed_cases === 0 ? [] : [PARTIAL_ROWS_NOTE]),
          ...(cut.limit_unknown > 0 && result.fresh_runner_attempts_started < result.planned_cases
            ? [
                "The provider reported a cut and sent no complete token usage. Goppi stopped because the cost is unknown.",
              ]
            : []),
          ...runnerReports.flatMap((report) =>
            stopsRun(report) ? [runnerStopLimitation(report)] : [],
          ),
        ]
      : []),
    ...(stop === undefined
      ? []
      : [
          `Why it stopped: ${stop.explanation}`,
          `What you can do: ${stop.next_step}`,
          ...(stop.grading_ended_by === undefined
            ? []
            : [`Grading ended early: ${gradingEndNote(stop.grading_ended_by)}`]),
          FINISHED_SESSIONS_GRADED_NOTE,
        ]),
    ...runnerErrorLines(runnerReports),
    `Recorded runner attempts: ${result.fresh_runner_attempts_started} (stored total, not a count of new calls from this command).`,
    ...runnerLines(reading),
    ...unknownCostBudgetLines(unknownCostBudget),
    ...missingVerdictLines(countMissingVerdicts(result)),
    privateDataAccessLine(access, {
      command: "baseline",
      profile: "runner_profile" in result ? result.runner_profile : undefined,
    }),
    "This is baseline evidence; candidate improvement and held-out confirmation are not measured.",
    nextDiscovery?.state === "review_missingness"
      ? "Review missingness and execution causes before planning another run."
      : nextDiscovery?.state === "review_coverage"
        ? "No observed failures in this case set. Review coverage before claiming the task is solved."
        : nextDiscovery?.state === "check_recorded_failure"
          ? "Review observed failures; aggregate failures can include endpoint failures that do not qualify for proposal drafting."
          : nextDiscovery?.state === "unavailable"
            ? "Review the stored baseline result; optional next-step guidance is unavailable."
            : result.missing > 0
              ? "Review missingness and execution causes before planning another run."
              : result.observed_false > 0
                ? "Review observed failures; aggregate failures can include endpoint failures that do not qualify for proposal drafting."
                : "No observed failures in this case set. Review coverage before claiming the task is solved.",
    "Export metadata for your AI agent or analysis tool; choose a new absolute output directory:",
    `${nextDiscovery?.state === "check_recorded_failure" || nextDiscovery?.state === "unavailable" ? "Export (optional)" : "Next"}: goppi run export-baseline --run ${result.alias} --output '/absolute/new-baseline-exchange' --json`,
    "Answer bodies are excluded by default. Add --include-answers only when private answer sharing is intended.",
    ...(nextDiscovery === undefined
      ? []
      : [
          `Next discovery: ${nextDiscovery.state}; proposal eligibility not checked.`,
          ...(nextDiscovery.state === "check_recorded_failure"
            ? [
                "Check whether an authenticated binary-false explore case qualifies. This command may find none, require a case choice, or create an unfinished worksheet; it does not approve or test a change.",
                `Next: ${printableText(nextDiscovery.next_command)}`,
                "The selected observation and current harness are checked by proposal drafting; derived paired-plan authoring currently requires a baseline from the selected Pi runtime.",
              ]
            : nextDiscovery.state === "unavailable"
              ? [
                  "The stored baseline result remains available, but optional next-step guidance was unavailable. Do not retry a consumed run to obtain guidance.",
                ]
              : []),
        ]),
  ]
}

/** Known only when each runner attempt settled: another result keeps no outcomes. */
function countMissingVerdicts(result: BaselineDiscoveryResult): number {
  const evidence = VerifierEvidenceBundleSchema.safeParse(result.baseline_evidence)
  if (!evidence.success) return 0
  return evidence.data.outcomes.filter(({ outcome, trace_digest: traceDigest }) => {
    const disposition = plannedDisposition(outcome, traceDigest)
    return disposition.kind === "missing" && disposition.reason === "verifier_infra"
  }).length
}

function runnerLines(reading: BaselineRunnerReading): string[] {
  const source = costSourceText(reading.cost_source)
  const suffix = source === "" ? "" : ` The cost is ${source}.`
  return [
    reading.cost_status === "unknown" || reading.cost_usd === null
      ? "Reported cost: unknown. Goppi does not count an unknown cost as 0."
      : reading.cost_status === "lower_bound"
        ? `Reported cost: total unknown; recorded lower bound ${costText(reading.cost_usd)}.${suffix}`
        : `Reported cost estimate: ${costText(reading.cost_usd)}; provider billing is not verified.${suffix}`,
    ...(reading.request_api === undefined ? [] : [`${requestApiText(reading.request_api)}.`]),
    ...(reading.thinking_level_sent === null
      ? []
      : [`${thinkingLevelText(reading.thinking_level_sent)}.`]),
    ...(reading.input_types === undefined ? [] : [`${inputTypesText(reading.input_types)}.`]),
  ]
}

function lines(value: readonly string[]): string {
  return `${value.join("\n")}\n`
}
