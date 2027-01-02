import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import type { HardFailure } from "../../contracts/common.js"
import type { PiCostSource } from "../../contracts/pi-declared-model.js"
import { privateDataAccessLine, runPrivateDataAccess } from "../../contracts/private-data-access.js"
import {
  countProviderErrors,
  type ProviderErrorCounts,
  providerErrorLines,
} from "../../contracts/provider-error.js"
import type { RunResponseModel, RunSelectedModel } from "../../contracts/response-model.js"
import type { DevelopmentStage } from "../../contracts/stage.js"
import type { ReadProjectByteBudget } from "../../project/artifacts.js"
import { renderMarkdown } from "../../report/markdown.js"
import { type RenderedReviewReport, renderReviewReport } from "../../report/render.js"
import {
  runCli,
  runnerErrorLines,
  runnerStopLimitation,
  stopsRun,
} from "../../runner/runner-report.js"
import { comparisonLines, comparisonNextAction } from "../comparison-view.js"
import {
  LOCAL_RUN_QUALITY_EXIT_CODES,
  type LocalRunClassification,
  localRunComparisonLines,
  localRunSelectedModelLines,
  showsObservedComparison,
} from "../local-run-classification.js"
import { countCutAnswers, cutAnswerLines, type PairedCutAnswerCounts } from "./answer-stop.js"
import { lastAnsweredAttempts } from "./answered-attempts.js"
import {
  ARM_ORDER_MISSING_PAIRS_LIMITATION,
  armOrderLines,
  localPlanArmOrderView,
} from "./arm-order-view.js"
import { attemptProviderError } from "./attempt-accounting-contracts.js"
import {
  costReporter,
  costSourceText,
  costText,
  inputTypesText,
  readRunnerCost,
  requestApiText,
  summarizeCostCoverage,
  summarizeUnknownCostBudget,
  thinkingLevelText,
  type UnknownCostBudget,
  uncheckedModelNameLines,
  unknownCostBudgetLines,
} from "./cost-coverage.js"
import { formatDeclaredCriteria, worstCasePassLimitations } from "./criteria.js"
import { isSelectedModelChangedLimitation } from "./early-stop.js"
import {
  formatHoldoutExposureSummary,
  holdoutExposureLimitationLines,
  renderHoldoutExposureMarkdown,
} from "./holdout-exposure-contracts.js"
import { summarizeHoldoutExposure } from "./holdout-exposure-view.js"
import {
  countPairedImageDelivery,
  type ImagePlanFacts,
  imageCountsCanBeWrong,
  imageDeliveryLines,
  type PairedImageDeliveryCounts,
  type UnplannedImageFailures,
  unplannedImageFailureLines,
} from "./image-delivery.js"
import { loadLocalIntegrityKey } from "./integrity-key.js"
import { countPairedLimitStops, limitStopLines, type PairedLimitStops } from "./limit-stops.js"
import {
  type LocalEvidenceScope,
  LocalEvidenceScopeSchema,
  type LocalStageEvidenceScope,
} from "./local-evidence-scope-contract.js"
import { localEvidenceScopeLines } from "./local-evidence-scope-presentation.js"
import { inspectLocalEvidenceSources } from "./local-evidence-source.js"
import { missingVerdictCause, missingVerdictLines } from "./missing-verdicts.js"
import { loadSelectedModelRecords } from "./paired-trajectory-source.js"
import {
  declaredInputTypes,
  type SentThinkingLevel,
  sentRequestApi,
  sentThinkingLevel,
} from "./pi-declared-model.js"
import { isPiRunnerProfile } from "./pi-profile-descriptor.js"
import { LocalDockerCyclePlanSchema } from "./plan.js"
import {
  projectLocalRunClassification,
  projectLocalRunComparison,
  projectLocalRunPairOutcomes,
} from "./run-classification.js"
import { loadAuthenticatedRunEvidence, loadLocalRunEvidenceContext } from "./run-evidence.js"
import {
  needsTrajectorySelectedModels,
  projectRunResponseModel,
  projectRunSelectedModel,
} from "./run-response-model.js"
import {
  isRepeatedLocalRunResult,
  type LocalRunResult,
  loadLocalRunResultRecord,
} from "./run-store.js"
import { projectStoppedStageView } from "./stopped-stage-grades.js"
import { stoppedStageLines } from "./stopped-stage-presentation.js"

export const DELEGATION_CONDUCT_EVIDENCE_LIMITATION =
  "Available task outcomes and execution accounting do not establish whether actions stayed within the user's delegated scope, the agent's final report matched performed actions, or work made meaningful progress."

export async function localRunView(
  projectRoot: string,
  result: LocalRunResult,
  action: "cycle" | "report" | "measure" | "gate",
  options: Readonly<{
    readonly maxArtifactBytes?: number
    readonly readBudget?: ReadProjectByteBudget
    /** Local integrity key; loaded without creation when a plan-v4 view needs it. */
    readonly integrityKey?: Uint8Array
  }> = {},
) {
  const readOptions = {
    ...(options.maxArtifactBytes === undefined ? {} : { maxBytes: options.maxArtifactBytes }),
    ...(options.readBudget === undefined ? {} : { budget: options.readBudget }),
  }
  const context = await loadLocalRunEvidenceContext(projectRoot, result, readOptions)
  return renderLocalRunView(
    projectRoot,
    result,
    action,
    options,
    context,
    createLocalEvidenceScope(
      result,
      "not_checked",
      unverifiedStages(result, "result_not_authenticated"),
    ),
  )
}

/** Current local view: authenticates the stored result before any positive source claim. */
export async function loadAuthenticatedLocalRunView(
  projectRoot: string,
  alias: string,
  action: "cycle" | "report" | "measure" | "gate",
  options: Readonly<{
    readonly keyMaxBytes?: number
    readonly reservationMaxBytes?: number
    readonly resultMaxBytes?: number
    readonly maxArtifactBytes?: number
    readonly readBudget?: ReadProjectByteBudget
  }> = {},
) {
  const key = await loadLocalIntegrityKey(projectRoot, {
    create: false,
    ...(options.keyMaxBytes === undefined ? {} : { maxBytes: options.keyMaxBytes }),
    ...(options.readBudget === undefined ? {} : { budget: options.readBudget }),
  })
  const { reservation, result } = await loadLocalRunResultRecord(projectRoot, alias, key, {
    ...(options.reservationMaxBytes === undefined
      ? {}
      : { reservationMaxBytes: options.reservationMaxBytes }),
    ...(options.resultMaxBytes === undefined ? {} : { resultMaxBytes: options.resultMaxBytes }),
    ...(options.readBudget === undefined ? {} : { readBudget: options.readBudget }),
  })
  const readOptions = {
    ...(options.maxArtifactBytes === undefined ? {} : { maxBytes: options.maxArtifactBytes }),
    ...(options.readBudget === undefined ? {} : { budget: options.readBudget }),
  }
  const evidence = await loadAuthenticatedRunEvidence(projectRoot, result, key, readOptions)
  const context = evidence.kind === "gate" ? evidence.context : evidence
  const dockerPlan = LocalDockerCyclePlanSchema.safeParse(context.plan)
  const stages =
    reservation.schema === "goppi.local_run_reservation.v3" && dockerPlan.success
      ? await inspectAuthenticatedStageSources({
          projectRoot,
          reservation,
          plan: dockerPlan.data,
          cycle: result.cycle,
          key,
        })
      : unverifiedStages(result, "unsupported_profile")
  const evidenceScope = createLocalEvidenceScope(result, "checked", stages)
  if (evidence.kind === "comparison") {
    const answer = evidence.comparison
    const privateDataAccess = runPrivateDataAccess(result)
    const exposure =
      result.holdout_exposure &&
      (await summarizeHoldoutExposure(projectRoot, {
        binding: result.holdout_exposure,
        runId: result.cycle.run_id,
        key,
      }))
    const next_action = comparisonNextAction(answer, result.backend === "native")
    const lines = [
      ...comparisonLines(answer, { runAlias: alias }),
      "Run: " + alias,
      "Next: " + next_action,
      ...(result.profile === "synthetic_conformance"
        ? ["Synthetic conformance only. This does not measure model efficacy."]
        : []),
      ...(exposure ? formatHoldoutExposureSummary(exposure) : []),
      ...localEvidenceScopeLines(evidenceScope),
      privateDataAccessLine(privateDataAccess, { command: "cycle", profile: result.profile }),
    ]
    const markdown = lines.join("\n\n") + "\n" + renderStageProcessDurations(result)
    const view = {
      schema: "goppi.local_run_view.v7" as const,
      action,
      run_id: result.cycle.run_id,
      run_alias: alias,
      command_completed: true as const,
      backend: result.backend,
      profile: result.profile,
      classification: answer.result,
      quality_exit_code: 3 as const,
      ...answer,
      arm_order: localPlanArmOrderView(evidence.plan, runnerStarts(result)),
      evidence_scope: evidenceScope,
      private_data_access: privateDataAccess,
      ...(exposure ? { holdout_exposure: exposure } : {}),
      next_action,
      lines,
      ...(action === "report"
        ? {
            markdown,
            report_digest: calculateLengthPrefixedSha256(["goppi:comparison-report:v1", markdown]),
          }
        : {}),
    }
    return { result, view } as const
  }
  const view = await renderLocalRunView(
    projectRoot,
    result,
    action,
    { ...options, integrityKey: key },
    evidence.context,
    evidenceScope,
  )
  return { result, view } as const
}

class LocalEvidenceSourceInvalidError extends Error {
  readonly code = "LOCAL_EVIDENCE_SOURCE_INVALID"

  constructor(cause: unknown) {
    super("LOCAL_EVIDENCE_SOURCE_INVALID", { cause })
    this.name = "LocalEvidenceSourceInvalidError"
  }
}

async function inspectAuthenticatedStageSources(
  input: Parameters<typeof inspectLocalEvidenceSources>[0],
): Promise<readonly LocalStageEvidenceScope[]> {
  try {
    return await inspectLocalEvidenceSources(input)
  } catch (cause) {
    throw new LocalEvidenceSourceInvalidError(cause)
  }
}

function unverifiedStages(
  result: LocalRunResult,
  reason: "result_not_authenticated" | "unsupported_profile" | "historical_source_not_captured",
): readonly LocalStageEvidenceScope[] {
  return result.cycle.stage_artifacts.map((artifact) => {
    const sourceBinding =
      artifact.status === "closed" ||
      reason === "result_not_authenticated" ||
      reason === "historical_source_not_captured"
        ? "not_captured"
        : "unavailable"
    return {
      stage: artifact.stage,
      artifact_digest: artifact.content_digest,
      source_binding: sourceBinding,
      coverage: { status: "not_measured", unit: "case_arm_repeat" },
      scorer_attempt_separation: "not_established",
      reason_codes: [artifact.status === "closed" ? "closed_stage" : reason],
    }
  })
}

async function renderLocalRunView(
  projectRoot: string,
  result: LocalRunResult,
  action: "cycle" | "report" | "measure" | "gate",
  options: Readonly<{
    readonly maxArtifactBytes?: number
    readonly readBudget?: ReadProjectByteBudget
    readonly integrityKey?: Uint8Array
  }>,
  context: Awaited<ReturnType<typeof loadLocalRunEvidenceContext>>,
  evidenceScope: LocalEvidenceScope,
) {
  const { plan, criteria, plannedCases, unplannedImageFailures } = context
  // Shown beside the verdict, never part of it: nothing below reads the stopped stage's grades.
  const stoppedStage = projectStoppedStageView(result, context.stoppedStageSessionsPerArm)
  const holdoutExposure =
    result.holdout_exposure !== undefined
      ? await summarizeHoldoutExposure(projectRoot, {
          binding: result.holdout_exposure,
          runId: result.cycle.run_id,
          key:
            options.integrityKey ??
            (await loadLocalIntegrityKey(projectRoot, {
              create: false,
              ...(options.readBudget === undefined ? {} : { budget: options.readBudget }),
            })),
        })
      : undefined
  const rendered = renderReviewReport({
    schema:
      result.cycle.schema === "goppi.manual_cycle_result.v2"
        ? "goppi.review_report_request.v2"
        : "goppi.review_report_request.v1",
    cycle: result.cycle,
    condition_audits: [],
    proposal: { status: "available", proposal_digest: plan.proposal },
  })
  const repeated = isRepeatedLocalRunResult(result)
  const projection = projectLocalRunClassification(result)
  const { classification, missing } = projection
  const comparison = projectLocalRunComparison(result, projection, plan.measurement_policy)
  // Preserve every reported cost, including verifier usage when present. A verifier with no
  // usage is not a missing bill unless some verifier in this run reported usage.
  const costs = result.observations.map((observation) => {
    if (observation.operation === "runner") {
      const recorded =
        observation.usage ??
        observation.runner_usage ??
        observation.unknown_cost ??
        observation.runner_unknown_cost
      return { ...readRunnerCost(plan.runner, observation), recorded: recorded !== undefined }
    }
    const usage = observation.runner_usage ?? observation.usage
    return {
      known: usage !== undefined,
      atLeastUsd:
        usage === undefined
          ? 0
          : "runner_reported_cost_usd" in usage
            ? usage.runner_reported_cost_usd
            : usage.pi_reported_cost_usd,
      source: null,
      recorded: usage !== undefined,
    }
  })
  const claudeAccount = result.profile === "claude_code_2_1_341_native"
  const costSourceLabel = costReporter(result.profile)
  const coverage = summarizeCostCoverage(
    result.observations.map((observation, index) => ({
      operation: observation.operation,
      hasUsage: costs[index]?.known === true,
      terminationReason: observation.receipt.termination_reason,
      exitCode: observation.receipt.exit_code,
      providerOutage: observation.provider_outage !== undefined,
    })),
  )
  const unknownCostCount = costs.filter((cost) => cost.recorded && !cost.known).length
  const costMeasured = costs.some((cost) => cost.known || cost.atLeastUsd > 0)
  const costSource = costs.find((cost) => cost.source !== null)?.source
  const thinkingLevel = isPiRunnerProfile(result.profile)
    ? sentThinkingLevel(plan.runner)
    : undefined
  const requestApi = isPiRunnerProfile(result.profile) ? sentRequestApi(plan.runner) : undefined
  const inputTypes = isPiRunnerProfile(result.profile) ? declaredInputTypes(plan.runner) : undefined
  const responseModel = projectRunResponseModel(result, plan.runner)
  const selectedModel = projectRunSelectedModel(
    result,
    plan.runner,
    // Only a run whose stored bytes were checked with the key can read trajectory files for older
    // records that lack per-attempt selected_model fields.
    options.integrityKey === undefined || !needsTrajectorySelectedModels(result, plan.runner)
      ? new Map()
      : await loadSelectedModelRecords({
          projectRoot,
          result,
          key: options.integrityKey,
          ...(options.readBudget === undefined ? {} : { budget: options.readBudget }),
        }),
  )
  const unknownCostBudget = summarizeUnknownCostBudget(
    coverage.runnerAttempts - coverage.runnerAttemptsWithUsage,
    result.observations.flatMap((observation) =>
      observation.operation === "runner" && observation.unknown_cost !== undefined
        ? [observation.unknown_cost]
        : [],
    ),
  )
  const exposeCoverage = (costMeasured && coverage.lowerBound) || unknownCostCount > 0
  const costCoverage = {
    runner_attempts: coverage.runnerAttempts,
    runner_attempts_with_usage: coverage.runnerAttemptsWithUsage,
    runner_attempts_with_unknown_cost: unknownCostBudget?.unknown_cost_sessions ?? unknownCostCount,
    verifier_attempts: coverage.verifierAttempts,
    verifier_attempts_with_usage: coverage.verifierAttemptsWithUsage,
    partial_usage_attempts: coverage.partialUsageAttempts,
  }
  const durations = result.observations.flatMap(({ receipt }) =>
    receipt.duration_ms === null ? [] : [receipt.duration_ms],
  )
  const observedCost = costs.reduce((sum, cost) => sum + cost.atLeastUsd, 0)
  const observedDuration = durations.reduce((sum, value) => sum + value, 0)
  const cost =
    !costMeasured || !Number.isFinite(observedCost)
      ? {
          status: "not_measured" as const,
          ...(exposeCoverage ? { usage_coverage: costCoverage } : {}),
          ...(unknownCostBudget === undefined ? {} : { unknown_cost_budget: unknownCostBudget }),
        }
      : {
          status: "measured" as const,
          ...(claudeAccount
            ? { runner_reported_estimate_usd: observedCost }
            : { pi_reported_estimate_usd: observedCost }),
          ...(costSource == null ? {} : { cost_source: costSource }),
          ...(exposeCoverage ? { lower_bound: true as const, usage_coverage: costCoverage } : {}),
          ...(unknownCostBudget === undefined ? {} : { unknown_cost_budget: unknownCostBudget }),
        }
  const durationMeasurable =
    result.backend === "native"
      ? Number.isFinite(observedDuration) && observedDuration <= Number.MAX_SAFE_INTEGER
      : Number.isSafeInteger(observedDuration)
  const duration =
    result.observations.length > 0 &&
    durations.length === result.observations.length &&
    durationMeasurable
      ? {
          status: "measured" as const,
          milliseconds: observedDuration,
        }
      : { status: "not_measured" as const }
  const missingDockerFinishCount = result.observations.filter(
    ({ receipt }) =>
      receipt.schema === "goppi.docker_process_receipt.v1" &&
      receipt.duration_unavailable_reason === "docker_finish_time_missing",
  ).length
  const nonNullDockerFinish = result.observations.some(
    ({ receipt }) =>
      receipt.schema === "goppi.docker_process_receipt.v1" && receipt.observed_finished_at !== null,
  )
  const runnerReports = result.observations.map((observation) => observation.runner_report)
  const replayedAttempts = new Set(result.resume_replays)
  const isReplayed = (observation: LocalRunResult["observations"][number]) =>
    replayedAttempts.has(observation.receipt.attempt_id)
  const cli = runCli(runnerReports)
  const selectedModelStopLimitations = result.cycle.stage_artifacts.flatMap((artifact) =>
    artifact.status === "closed"
      ? artifact.stop_receipt.limitations.filter(isSelectedModelChangedLimitation)
      : [],
  )
  const limitations = [
    ...runnerReports.filter(stopsRun).map(runnerStopLimitation),
    ...selectedModelStopLimitations,
    ...runnerErrorLines(
      result.observations.filter((item) => !isReplayed(item)).map((item) => item.runner_report),
      result.observations.filter(isReplayed).map((item) => item.runner_report),
    ),
    ...unavailableExecutionLimitations(result, rendered.report.counts.evaluated_stages),
    result.profile === "synthetic_conformance"
      ? "Synthetic conformance only; this is not model efficacy or customer ROI evidence."
      : result.backend === "native"
        ? "Trusted local operator and native process observation without organizational attestation. Native has host filesystem and network access; it provides no memory, CPU, PID or network sandbox."
        : "Trusted local operator and Docker observation without organizational attestation.",
    "Sealed classifications and matching content digests do not independently establish producer origin, verifier correctness, or scorer separation; review the approved evaluation method and local execution evidence.",
    ...(isPiRunnerProfile(result.profile) ? [DELEGATION_CONDUCT_EVIDENCE_LIMITATION] : []),
    ...(plan.measurement_policy.confirmation.mode === "disabled"
      ? ["Held-out confirmation evidence is disabled in this plan."]
      : []),
    ...(criteria === undefined
      ? []
      : [
          "Declared criteria use nominal score intervals; finite-sample calibration and power are not established.",
          ...worstCasePassLimitations(plan.measurement_policy, {
            held_in: evaluatedPairs(result, "held_in"),
            held_out: evaluatedPairs(result, "held_out"),
          }),
        ]),
    ...(holdoutExposure === undefined ? [] : holdoutExposureLimitationLines()),
    ...(missingDockerFinishCount === 0
      ? []
      : [
          `Docker-reported finish time is missing for ${missingDockerFinishCount} receipt(s); duration is not measured for those attempts.`,
        ]),
    ...(nonNullDockerFinish
      ? [
          "Docker receipt finish-time provenance is not sealed. A non-null finish in an older receipt may be Docker-reported or a local-clock fallback; this report cannot distinguish them from the timestamp or digest alone.",
        ]
      : []),
    ...(result.resume_replays === undefined
      ? []
      : [resumeReplayLimitation(result.resume_replays.length)]),
    ...(missing > 0 ? [ARM_ORDER_MISSING_PAIRS_LIMITATION] : []),
    ...(exposeCoverage
      ? [
          `${costSourceLabel} cost coverage is incomplete or partial; any reported estimate is a lower bound. Consult runner, verifier, and partial-usage counts.`,
        ]
      : []),
    ...(isPiRunnerProfile(result.profile)
      ? [
          "Pi-reported usage includes only completed assistant messages. An estimate without a lower-bound flag does not prove complete billing.",
        ]
      : []),
    ...(costSource === "user_declared_token_prices"
      ? [
          "The cost estimate uses the token prices that the user declared in the plan. Goppi did not check these prices, and the estimate is not a bill.",
        ]
      : []),
    ...(claudeAccount
      ? [
          "Claude CLI-reported cost is a client estimate. Provider billing and answer quality are unverified.",
        ]
      : []),
    ...(!Number.isFinite(observedCost)
      ? [`${costSourceLabel} cost aggregate is not finite and cannot be measured.`]
      : []),
    ...(durations.length === result.observations.length &&
    result.observations.length > 0 &&
    !durationMeasurable
      ? [
          result.backend === "native"
            ? "Native-observed duration aggregate exceeds exact integer precision and cannot be measured."
            : "Docker-observed duration aggregate exceeds exact integer precision and cannot be measured.",
        ]
      : []),
  ]
  const pairOutcomes = projectLocalRunPairOutcomes(result)
  const plannedAnswers = plannedCases * plan.repeats
  const answers = lastAnsweredAttempts(result.observations)
  const cutAnswers = (arm: "baseline" | "candidate") =>
    countCutAnswers(
      answers.filter((attempt) => attempt.variant === arm),
      plannedAnswers,
    )
  const runnerReceipts = (arm: "baseline" | "candidate") =>
    result.observations.flatMap(({ operation, variant, receipt }) =>
      operation === "runner" && variant === arm ? [receipt] : [],
    )
  const attemptFacts = {
    limit_stops: countPairedLimitStops(
      { baseline: runnerReceipts("baseline"), candidate: runnerReceipts("candidate") },
      plan.resources,
    ),
    cut_answers: { baseline: cutAnswers("baseline"), candidate: cutAnswers("candidate") },
    image_delivery: countPairedImageDelivery(result.observations),
    unplanned_image_failures: unplannedImageFailures,
    provider_errors: countProviderErrors(
      result.observations.flatMap((observation) => attemptProviderError(observation) ?? []),
    ),
  }
  const countsCanBeWrong = imageCountsCanBeWrong(attemptFacts.image_delivery, plan.runner)
  const privateDataAccess = runPrivateDataAccess(result)
  const accounting = {
    paired: rendered.report.counts.primary_complete_pairs,
    missing,
    effects: rendered.report.effects,
    cost,
    duration,
    observed_effect: projection.observed_effect,
    ...(pairOutcomes === undefined ? {} : { pair_outcomes: pairOutcomes }),
  }
  // The planned order comes from the plan the result names; the stored start times are compared
  // with it and never replace it.
  const armOrder = localPlanArmOrderView(plan, runnerStarts(result))
  return {
    schema: "goppi.local_run_view.v6" as const,
    action,
    ...(result.backend === "native" ? { backend: "native" as const } : {}),
    run_id: result.cycle.run_id,
    run_alias: result.reservation.alias,
    command_completed: true,
    classification,
    quality_exit_code: LOCAL_RUN_QUALITY_EXIT_CODES[classification],
    profile: result.profile,
    ...(cli === undefined ? {} : { claude_code: cli }),
    observed_change: projection.observed_change,
    ...comparison,
    accounting,
    ...(attemptFacts.limit_stops === undefined ? {} : { limit_stops: attemptFacts.limit_stops }),
    cut_answers: attemptFacts.cut_answers,
    ...(attemptFacts.image_delivery === undefined
      ? {}
      : { image_delivery: attemptFacts.image_delivery }),
    unplanned_image_failures: attemptFacts.unplanned_image_failures,
    ...(attemptFacts.provider_errors === undefined
      ? {}
      : { provider_errors: attemptFacts.provider_errors }),
    ...(responseModel === undefined ? {} : { response_model: responseModel }),
    ...(selectedModel === undefined ? {} : { selected_model: selectedModel }),
    ...(thinkingLevel === undefined ? {} : { thinking_level_sent: thinkingLevel }),
    ...(requestApi === undefined ? {} : { request_api: requestApi }),
    ...(inputTypes === undefined ? {} : { input_types: inputTypes }),
    ...countsCanBeWrong,
    ...(criteria === undefined ? {} : { criteria }),
    ...(repeated
      ? {
          repeat_accounting: {
            ...rendered.report.counts,
            runs_per_task: plan.repeats,
            runner_attempts: result.observations.filter(
              (observation) => observation.operation === "runner",
            ).length,
            verifier_attempts: result.observations.filter(
              (observation) => observation.operation === "verifier",
            ).length,
          },
        }
      : {}),
    ...(holdoutExposure === undefined ? {} : { holdout_exposure: holdoutExposure }),
    arm_order: armOrder,
    evidence_scope: evidenceScope,
    private_data_access: privateDataAccess,
    limitations,
    next_action: [
      ...(result.backend === "native"
        ? missingVerdictLines(rendered.report.counts.missing_units.by_reason.verifier_infra)
        : []),
      nextAction(classification, comparison.hard_failures, result),
    ].join(" "),
    ...(stoppedStage === undefined ? {} : { stopped_stage: stoppedStage }),
    ...(action === "report"
      ? {
          report_digest: rendered.report.content_digest,
          markdown:
            appendLocalAccounting(
              rendered.report,
              classification,
              {
                ...comparison,
                observed_change: projection.observed_change,
                ...(responseModel === undefined ? {} : { response_model: responseModel }),
                ...(selectedModel === undefined ? {} : { selected_model: selectedModel }),
              },
              attemptFacts,
              accounting,
              costSourceLabel,
              limitations,
              result.backend === "native",
              {
                request_api: requestApi,
                thinkingLevel,
                input_types: inputTypes,
                ...countsCanBeWrong,
              },
            ) +
            renderStageProcessDurations(result) +
            (stoppedStage === undefined
              ? ""
              : `\n## Stopped stage\n\n${stoppedStageLines(stoppedStage)
                  .map((line) => `- ${line.trim()}`)
                  .join("\n")}\n`) +
            (criteria === undefined
              ? ""
              : `\n## Declared evaluation criteria\n\n${formatDeclaredCriteria(criteria)
                  .map((line) => `- ${line}`)
                  .join("\n")}\n`) +
            (holdoutExposure === undefined
              ? ""
              : `\n${renderHoldoutExposureMarkdown(holdoutExposure)}`) +
            `\n## Planned arm order\n\n${armOrderLines(armOrder)
              .map((line) => `- ${line}`)
              .join("\n")}\n` +
            `\n## Local evidence scope\n\n${[
              ...localEvidenceScopeLines(evidenceScope),
              privateDataAccessLine(privateDataAccess, {
                command: "cycle",
                profile: result.profile,
              }),
            ]
              .map((line) => `- ${line}`)
              .join("\n")}\n`,
        }
      : {}),
  }
}

/** Receipt durations retain their backend-specific observation boundary. */
export function renderStageProcessDurations(
  result: Pick<LocalRunResult, "backend" | "cycle" | "observations">,
): string {
  if (result.observations.length === 0) return ""
  const stages = result.cycle.stage_artifacts.map((artifact) => artifact.stage)
  const rows = stages.map((stage) => {
    const observations = result.observations.filter((item) => item.stage === stage)
    const durations = observations.map((item) => item.receipt.duration_ms)
    const total = durations.reduce<number>((sum, value) => sum + (value ?? 0), 0)
    const measured =
      observations.length > 0 &&
      durations.every((value) => value !== null) &&
      Number.isFinite(total) &&
      total <= Number.MAX_SAFE_INTEGER
    const missingDockerFinish = observations.some(
      ({ receipt }) =>
        receipt.schema === "goppi.docker_process_receipt.v1" &&
        receipt.duration_unavailable_reason === "docker_finish_time_missing",
    )
    const duration = measured
      ? `${total} ms`
      : missingDockerFinish
        ? "not measured (Docker finish time missing)"
        : "not measured"
    return `| ${stage} | ${observations.length} | ${duration} |`
  })
  const native = result.backend === "native"
  const title = native
    ? "Native attempt receipt duration by stage"
    : "Docker container-state duration by stage"
  const boundary = native
    ? "Native duration_ms runs from caller entry into runNativeProcess to its finish callback. A completed attempt includes supervisor startup, workload execution, supervisor cleanup and exit, and terminal-result delivery. It is not the difference between child spawn and caller exit timestamps. A call that fails before workload start can still have a duration; it is not workload time. An early stop or fallback can finish before cleanup is complete. Preparation before the call, receipt storage, and work-directory cleanup afterward are excluded."
    : "New Docker duration_ms values use Docker-reported container state startedAt and finishedAt. Older receipts may contain a local-clock fallback for a non-null finish. The receipt does not seal finish-time provenance, so this view cannot distinguish those sources. Container preparation and later result handling are excluded."
  return `\n### ${title}\n\n${boundary} The stage sum includes recorded retries and excludes gaps between attempts. If any receipt duration is null, the sum is not measured. This sum differs from canonical executeStage call time in microseconds. A stage wall time is not measured.\n\n| Stage | Receipts | Receipt duration |\n| --- | ---: | --- |\n${rows.join("\n")}\n`
}

function createLocalEvidenceScope(
  result: LocalRunResult,
  authentication: LocalEvidenceScope["result_authentication"],
  stages: readonly LocalStageEvidenceScope[],
): LocalEvidenceScope {
  return LocalEvidenceScopeSchema.parse({
    schema: "goppi.local_evidence_scope.v1",
    subject: {
      run_id: result.cycle.run_id,
      reservation_digest: result.reservation.content_digest,
      cycle_digest: result.cycle.content_digest,
      result_payload_digest: calculateLengthPrefixedSha256([
        "goppi:local-evidence-scope-result:v1",
        canonicalJson(result),
      ]),
    },
    result_authentication: authentication,
    stages,
    producer_origin: "not_established",
    limits: {
      verifier_validity: "not_established",
      statistical_independence: "not_established",
      operator_independence: "not_established",
      container_identity_separation: "not_compared",
    },
  })
}

const RESUMED_RUN_LIMITATION = "This run was resumed after an interruption:"
const UNAVAILABLE_EXECUTION_LIMITATION = "did not yield a usable execution result."

/**
 * Whether a run view's limitation says the run's evidence was not gathered in one uninterrupted
 * pass with Docker working: it was resumed and replayed stored attempts as missing, or its runner
 * or verifier yielded no usable result. A resume that replayed nothing adds no limitation, and its
 * evidence is the same as an uninterrupted run's.
 */
export function isDisruptedRunLimitation(limitation: string): boolean {
  return (
    limitation.startsWith(RESUMED_RUN_LIMITATION) ||
    ["runner", "verifier"].some((role) =>
      limitation.startsWith(`The ${role} ${UNAVAILABLE_EXECUTION_LIMITATION}`),
    )
  )
}

/** Why the results of a run are missing, as far as its view says so. */
export function missingResultCauses(
  view: Readonly<{ limitations: readonly string[]; next_action: string }>,
): readonly string[] {
  const verdicts = missingVerdictCause(view.next_action)
  return [
    ...(verdicts === undefined ? [] : [verdicts]),
    ...view.limitations.filter(isDisruptedRunLimitation),
  ]
}

/**
 * Names what a resume cost. Without it the replayed units read as ordinary infrastructure
 * failures, although most of them were paid for and many had completed.
 */
export function resumeReplayLimitation(count: number): string {
  return `${RESUMED_RUN_LIMITATION} ${count} runner attempts stored before it had no stored answer, so they were replayed as infra missing whatever they had settled to (a completed attempt, pass or fail, or a step-budget or cost-overrun failure). Stored timeouts and output limits stayed scored and stored transport failures stayed missing, so the resumed units are not a neutral subsample; re-run under a new alias if many units had settled.`
}

/** The planned and the complete primary pairs of a stage, when the run evaluated it. */
function evaluatedPairs(result: LocalRunResult, stage: DevelopmentStage) {
  const artifact = result.cycle.stage_artifacts.find((item) => item.stage === stage)
  return artifact?.status === "evaluated"
    ? artifact.measurement_receipt.missingness_sensitivity
    : undefined
}

function unavailableExecutionLimitations(
  result: LocalRunResult,
  evaluatedStages: number,
): string[] {
  const roles = ["runner", "verifier"].filter((role) =>
    result.cycle.stage_artifacts.some(
      (artifact) =>
        artifact.status === "closed" &&
        artifact.stop_receipt.reason === "partial" &&
        artifact.stop_receipt.limitations.includes(`${role} unavailable`),
    ),
  )
  if (roles.length === 0) return []
  const recovery =
    result.backend === "native"
      ? "Check the local native process command and executable access; runtime or storage failures may also require inspection."
      : "Check local Docker daemon access, the configured Docker executable and sealed image availability; runtime or storage failures may also require inspection."
  return [
    ...roles.map(
      (role) =>
        `The ${role} ${UNAVAILABLE_EXECUTION_LIMITATION} ${recovery} After resolving the cause, run a new alias.`,
    ),
    ...(evaluatedStages === 0
      ? [
          "Pair and missing counts cover evaluated stages only; no completed stage evidence is included in these counts.",
        ]
      : []),
  ]
}

function nextAction(
  classification: LocalRunClassification,
  hardFailures: readonly HardFailure[],
  result: LocalRunResult,
): string {
  const { alias } = result.reservation
  // A run that its limit stopped compared nothing to the end, so it says nothing about the change.
  if (hardFailures.includes("budget_exceeded"))
    return [
      "This run stopped at its approved limit before the comparison was complete.",
      "There is no conclusion about the change.",
      ...(hardFailures.length === 1
        ? []
        : ["The run also has other hard failures: inspect them in the report."]),
      "A person must decide whether to start a new run.",
    ].join(" ")
  if (classification === "improvement_observed")
    return `Run goppi report --run ${alias} --human; a person must review the observed improvement. It is not confirmed and it authorizes no merge.`
  if (classification === "screened" && result.cycle.stage_artifacts.at(-1)?.stage === "same_batch")
    return `Run goppi report --run ${alias} --human and review the same_batch evidence. The run stopped there, so it has no held-in evidence.`
  if (classification === "screened")
    return `Review held-in evidence, then inspect goppi gate --run ${alias}.`
  if (classification === "confirmed") return "Review the sealed report before any merge decision."
  if (classification === "rejected")
    return "Inspect the gate reasons in the report and revise the proposal."
  if (classification === "incomplete")
    return "Resolve missing execution evidence and rerun goppi cycle with a new alias."
  return `Run goppi report --run ${alias} --human; review its gate reasons, confirmation readiness, and local execution limitations. If the evaluation design changes, seal new inputs and a new plan, then run under a new alias.`
}

type SentRequestFacts = ImagePlanFacts & Readonly<{ thinkingLevel?: SentThinkingLevel | undefined }>

function appendLocalAccounting(
  report: RenderedReviewReport["report"],
  classification: LocalRunClassification,
  comparison: ReturnType<typeof projectLocalRunComparison> &
    Readonly<{
      observed_change: Parameters<typeof showsObservedComparison>[0]
      response_model?: RunResponseModel
      selected_model?: RunSelectedModel
    }>,
  attempts: Readonly<{
    limit_stops: PairedLimitStops | undefined
    cut_answers: PairedCutAnswerCounts
    image_delivery: PairedImageDeliveryCounts | undefined
    unplanned_image_failures: UnplannedImageFailures
    provider_errors: ProviderErrorCounts | undefined
  }>,
  accounting: Readonly<{
    paired: number
    missing: number
    effects: readonly unknown[]
    cost: Readonly<{
      status: string
      pi_reported_estimate_usd?: number
      runner_reported_estimate_usd?: number
      lower_bound?: boolean
      cost_source?: PiCostSource
      usage_coverage?: Readonly<{
        runner_attempts: number
        runner_attempts_with_usage: number
        runner_attempts_with_unknown_cost: number
        verifier_attempts: number
        verifier_attempts_with_usage: number
        partial_usage_attempts: number
      }>
      unknown_cost_budget?: UnknownCostBudget
    }>
    duration: Readonly<{ status: string; milliseconds?: number }>
  }>,
  costSourceLabel: string,
  limitations: readonly string[],
  native = false,
  facts: SentRequestFacts = {},
): string {
  const { request_api: api, input_types: inputTypes, thinkingLevel } = facts
  const compared = showsObservedComparison(comparison.observed_change)
  const coverage = accounting.cost.usage_coverage
  const costUsd =
    accounting.cost.runner_reported_estimate_usd ?? accounting.cost.pi_reported_estimate_usd
  const costLabel =
    accounting.cost.status === "measured" && costUsd !== undefined
      ? `${accounting.cost.lower_bound === true ? "at least " : ""}${costText(costUsd)}`
      : "not measured"
  const coverageLabel =
    coverage === undefined
      ? ""
      : ` (runner usage ${coverage.runner_attempts_with_usage}/${coverage.runner_attempts} observed; ${coverage.runner_attempts_with_unknown_cost} unknown cost; verifier usage ${coverage.verifier_attempts_with_usage}/${coverage.verifier_attempts} observed; ${coverage.partial_usage_attempts} partial usage)`
  const sourceText = costSourceText(accounting.cost.cost_source)
  const sourceLabel = sourceText === "" ? "" : `; ${sourceText}`
  const costLine = `- ${costSourceLabel} cost estimate: ${costLabel}${coverageLabel}${sourceLabel}`
  const unknownCostLines = unknownCostBudgetLines(accounting.cost.unknown_cost_budget)
    .map((line) => `- ${line}\n`)
    .join("")
  const requestLines = [
    ...(api === undefined ? [] : [requestApiText(api)]),
    ...(thinkingLevel === undefined ? [] : [thinkingLevelText(thinkingLevel)]),
    ...(inputTypes === undefined ? [] : [inputTypesText(inputTypes)]),
  ]
    .map((line) => `- ${line}\n`)
    .join("")
  const durationLabel = native
    ? "Native call duration (runNativeProcess entry to finish)"
    : "Docker-observed duration"
  return `${renderMarkdown(report, costLine)}\n## Local execution accounting\n\n- Local execution evidence classification: **${classification}**\n${[
    ...localRunComparisonLines({ classification, ...comparison }, { nameEqualSets: true }),
    ...uncheckedModelNameLines(api),
    ...limitStopLines(attempts.limit_stops, { compared }),
    ...localRunSelectedModelLines(comparison),
    ...cutAnswerLines(attempts.cut_answers, "report", { compared }),
    ...imageDeliveryLines(attempts.image_delivery, {
      compared,
      limitStops: attempts.limit_stops,
      plan: facts,
    }),
    ...unplannedImageFailureLines(attempts.unplanned_image_failures),
    ...providerErrorLines(attempts.provider_errors, api, inputTypes),
  ]
    .map((line) => `- ${line}\n`)
    .join(
      "",
    )}- Paired: ${accounting.paired}; missing: ${accounting.missing}\n${costLine}\n${unknownCostLines}${requestLines}- ${durationLabel}: ${accounting.duration.status === "measured" ? `${accounting.duration.milliseconds} ms` : "not measured"}\n- Effects recorded: ${accounting.effects.length}\n${limitations.map((limitation) => `- Limitation: ${limitation}`).join("\n")}\n`
}

function runnerStarts(result: LocalRunResult) {
  return result.observations
    .filter((observation) => observation.operation === "runner")
    .map((observation) => ({
      stage: observation.stage,
      repeatIndex:
        "repeat_index" in observation && typeof observation.repeat_index === "number"
          ? observation.repeat_index
          : 0,
      arm: observation.variant,
      caseId: observation.case_id,
      startedAt: observation.receipt.observed_started_at,
    }))
}
