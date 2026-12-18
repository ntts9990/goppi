import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { pairedDelta } from "../../measurement/fixed-horizon.js"
import type { ReadProjectByteBudget } from "../../project/artifacts.js"
import { renderReviewReport } from "../../report/render.js"
import { summarizeCostCoverage } from "./cost-coverage.js"
import { formatDeclaredCriteria } from "./criteria.js"
import {
  holdoutExposureLimitationLines,
  renderHoldoutExposureMarkdown,
} from "./holdout-exposure-contracts.js"
import { summarizeHoldoutExposure } from "./holdout-exposure-view.js"
import { loadLocalIntegrityKey } from "./integrity-key.js"
import {
  type LocalEvidenceScope,
  LocalEvidenceScopeSchema,
  type LocalStageEvidenceScope,
} from "./local-evidence-scope-contract.js"
import { localEvidenceScopeLines } from "./local-evidence-scope-presentation.js"
import { inspectLocalEvidenceSources } from "./local-evidence-source.js"
import { isPiRunnerProfile } from "./pi-profile-descriptor.js"
import { LocalDockerCyclePlanSchema } from "./plan.js"
import { projectLocalRunClassification } from "./run-classification.js"
import { loadLocalRunEvidenceContext } from "./run-evidence.js"
import {
  isRepeatedLocalRunResult,
  type LocalRunResult,
  loadLocalRunResultRecord,
} from "./run-store.js"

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
  const context = await loadLocalRunEvidenceContext(projectRoot, result, readOptions)
  const dockerPlan = LocalDockerCyclePlanSchema.safeParse(context.plan)
  const stages =
    result.schema === "goppi.local_run_result.v4" &&
    reservation.schema === "goppi.local_run_reservation.v3" &&
    dockerPlan.success
      ? await inspectAuthenticatedStageSources({
          projectRoot,
          reservation,
          plan: dockerPlan.data,
          cycle: result.cycle,
          key,
        })
      : unverifiedStages(
          result,
          result.schema === "goppi.local_run_result.v4"
            ? "unsupported_profile"
            : "historical_source_not_captured",
        )
  const evidenceScope = createLocalEvidenceScope(result, "checked", stages)
  const view = await renderLocalRunView(
    projectRoot,
    result,
    action,
    { ...options, integrityKey: key },
    context,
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
  const { plan, criteria } = context
  const holdoutExposure =
    (result.schema === "goppi.local_run_result.v3" ||
      result.schema === "goppi.local_run_result.v4") &&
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
  const { classification, missing, partial } = projectLocalRunClassification(result)
  // Preserve every reported cost, including verifier usage when present. A verifier with no
  // usage is not a missing bill unless some verifier in this run reported usage.
  const usages = result.observations.flatMap(({ usage, runner_usage }) => {
    const reported = runner_usage ?? usage
    return reported === undefined ? [] : [reported]
  })
  const claudeAccount = result.profile === "claude_code_2_1_341_native"
  const costSourceLabel = claudeAccount ? "Claude CLI-reported" : "Pi-reported"
  const coverage = summarizeCostCoverage(
    result.observations.map((observation) => ({
      operation: observation.operation,
      hasUsage: observation.usage !== undefined || observation.runner_usage !== undefined,
      terminationReason: observation.receipt.termination_reason,
      exitCode: observation.receipt.exit_code,
    })),
  )
  const unknownCostCount = result.observations.filter(
    (observation) =>
      observation.operation === "runner" &&
      (observation.unknown_cost !== undefined || observation.runner_unknown_cost !== undefined),
  ).length
  const exposeCoverage = (usages.length > 0 && coverage.lowerBound) || unknownCostCount > 0
  const costCoverage = {
    runner_attempts: coverage.runnerAttempts,
    runner_attempts_with_usage: coverage.runnerAttemptsWithUsage,
    runner_attempts_with_unknown_cost: unknownCostCount,
    verifier_attempts: coverage.verifierAttempts,
    verifier_attempts_with_usage: coverage.verifierAttemptsWithUsage,
    partial_usage_attempts: coverage.partialUsageAttempts,
  }
  const durations = result.observations.flatMap(({ receipt }) =>
    receipt.duration_ms === null ? [] : [receipt.duration_ms],
  )
  const observedCost = usages.reduce(
    (sum, usage) =>
      sum +
      ("runner_reported_cost_usd" in usage
        ? usage.runner_reported_cost_usd
        : usage.pi_reported_cost_usd),
    0,
  )
  const observedDuration = durations.reduce((sum, value) => sum + value, 0)
  const cost =
    usages.length === 0 || !Number.isFinite(observedCost)
      ? {
          status: "not_measured" as const,
          ...(exposeCoverage ? { usage_coverage: costCoverage } : {}),
        }
      : {
          status: "measured" as const,
          ...(claudeAccount
            ? { runner_reported_estimate_usd: observedCost }
            : { pi_reported_estimate_usd: observedCost }),
          ...(exposeCoverage ? { lower_bound: true as const, usage_coverage: costCoverage } : {}),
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
  const limitations = [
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
        ]),
    ...(holdoutExposure === undefined ? [] : holdoutExposureLimitationLines()),
    ...(result.resume_replays === undefined
      ? []
      : [resumeReplayLimitation(result.resume_replays.length)]),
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
  const accounting = {
    paired: rendered.report.counts.primary_complete_pairs,
    missing,
    effects: rendered.report.effects,
    cost,
    duration,
    observed_effect: latestObservedEffect(result),
  }
  const observedChange = classifyObservedChange(missing > 0 || partial, accounting.observed_effect)
  return {
    schema: "goppi.local_run_view.v5" as const,
    action,
    ...(result.backend === "native" ? { backend: "native" as const } : {}),
    run_id: result.cycle.run_id,
    run_alias: result.reservation.alias,
    command_completed: true,
    classification,
    quality_exit_code: qualityExit(classification),
    profile: result.profile,
    observed_change: observedChange,
    accounting,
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
    evidence_scope: evidenceScope,
    limitations,
    next_action: nextAction(classification, result.reservation.alias),
    ...(action === "report"
      ? {
          report_digest: rendered.report.content_digest,
          markdown:
            appendLocalAccounting(
              rendered.markdown,
              classification,
              accounting,
              limitations,
              result.backend === "native",
            ) +
            (criteria === undefined
              ? ""
              : `\n## Declared evaluation criteria\n\n${formatDeclaredCriteria(criteria)
                  .map((line) => `- ${line}`)
                  .join("\n")}\n`) +
            (holdoutExposure === undefined
              ? ""
              : `\n${renderHoldoutExposureMarkdown(holdoutExposure)}`) +
            `\n## Local evidence scope\n\n${localEvidenceScopeLines(evidenceScope)
              .map((line) => `- ${line}`)
              .join("\n")}\n`,
        }
      : {}),
  }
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

/**
 * Names what a resume cost. Without it the replayed units read as ordinary infrastructure
 * failures, although most of them were paid for and many had completed.
 */
export function resumeReplayLimitation(count: number): string {
  return `${RESUMED_RUN_LIMITATION} ${count} runner attempts stored before it had no stored answer, so they were replayed as infra missing whatever they had settled to (a completed attempt, pass or fail, or a step-budget or cost-overrun failure). Stored timeouts and output limits stayed scored and stored transport failures stayed missing, so the resumed units are not a neutral subsample; re-run under a new alias if many units had settled.`
}

function latestObservedEffect(result: LocalRunResult) {
  const stage = result.cycle.stage_artifacts.findLast(
    (artifact) =>
      artifact.status === "evaluated" &&
      artifact.measurement_receipt.missingness_sensitivity.complete_cases > 0,
  )
  if (stage?.status !== "evaluated") return { status: "not_measured" as const }
  const sensitivity = stage.measurement_receipt.missingness_sensitivity
  return {
    status: "observed" as const,
    stage: stage.stage,
    complete_pairs: sensitivity.complete_cases,
    estimate: pairedDelta(sensitivity.counts.complete_case),
  }
}

function classifyObservedChange(
  incomplete: boolean,
  effect: ReturnType<typeof latestObservedEffect>,
): "better" | "worse" | "unchanged" | "incomplete" | "not_measured" {
  if (incomplete) return "incomplete"
  if (effect.status === "not_measured") return "not_measured"
  const estimate = effect.estimate
  if (estimate > 0) return "better"
  if (estimate < 0) return "worse"
  return "unchanged"
}

function qualityExit(
  classification: "screened" | "confirmed" | "indeterminate" | "rejected" | "incomplete",
): 0 | 2 | 3 {
  if (classification === "screened" || classification === "confirmed") return 0
  if (classification === "rejected") return 3
  return 2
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

function nextAction(classification: string, alias: string): string {
  if (classification === "screened")
    return `Review held-in evidence, then inspect goppi gate --run ${alias}.`
  if (classification === "confirmed") return "Review the sealed report before any merge decision."
  if (classification === "rejected")
    return "Inspect the regression evidence and revise the proposal."
  if (classification === "incomplete")
    return "Resolve missing execution evidence and rerun goppi cycle with a new alias."
  return `Run goppi report --run ${alias} --human; review its gate reasons, confirmation readiness, and local execution limitations. If the evaluation design changes, seal new inputs and a new plan, then run under a new alias.`
}

function appendLocalAccounting(
  markdown: string,
  classification: ReturnType<typeof projectLocalRunClassification>["classification"],
  accounting: Readonly<{
    paired: number
    missing: number
    effects: readonly unknown[]
    cost: Readonly<{
      status: string
      pi_reported_estimate_usd?: number
      runner_reported_estimate_usd?: number
      lower_bound?: boolean
      usage_coverage?: Readonly<{
        runner_attempts: number
        runner_attempts_with_usage: number
        runner_attempts_with_unknown_cost: number
        verifier_attempts: number
        verifier_attempts_with_usage: number
        partial_usage_attempts: number
      }>
    }>
    duration: Readonly<{ status: string; milliseconds?: number }>
  }>,
  limitations: readonly string[],
  native = false,
): string {
  const coverage = accounting.cost.usage_coverage
  const costLabel =
    accounting.cost.status === "measured"
      ? `${accounting.cost.lower_bound === true ? "at least " : ""}$${accounting.cost.runner_reported_estimate_usd ?? accounting.cost.pi_reported_estimate_usd}`
      : "not measured"
  const coverageLabel =
    coverage === undefined
      ? ""
      : ` (runner usage ${coverage.runner_attempts_with_usage}/${coverage.runner_attempts} observed; ${coverage.runner_attempts_with_unknown_cost} unknown cost; verifier usage ${coverage.verifier_attempts_with_usage}/${coverage.verifier_attempts} observed; ${coverage.partial_usage_attempts} partial usage)`
  return `${markdown}\n## Local execution accounting\n\n- Local execution evidence classification: **${classification}**\n- Paired: ${accounting.paired}; missing: ${accounting.missing}\n- ${accounting.cost.runner_reported_estimate_usd === undefined ? "Pi-reported" : "Claude CLI-reported"} cost estimate: ${costLabel}${coverageLabel}\n- ${native ? "Native" : "Docker"}-observed duration: ${accounting.duration.status === "measured" ? `${accounting.duration.milliseconds} ms` : "not measured"}\n- Effects recorded: ${accounting.effects.length}\n${limitations.map((limitation) => `- Limitation: ${limitation}`).join("\n")}\n`
}
