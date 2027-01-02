/**
 * Builds the presentation summary of one stored local run (roadmap D4) and renders it.
 *
 * This module performs no IO. Everything it renders arrives in {@link RunSummarySource},
 * which the loader fills exclusively from the run's own stored artifacts. The rules the
 * rendering obeys, stated here because the table is evidence and not decoration:
 *
 * - **Absent is not zero.** Every quantity that only exists once a stage was evaluated is
 *   carried as {@link Reported}, so a run with no evaluated stage renders `측정 없음` with
 *   a reason rather than `0`. `ReportPayload.counts` sums over evaluated stages, so an
 *   empty run yields honest-looking zeroes; gating on `evaluated_stages` is what keeps a
 *   stopped run from reading as a clean one.
 * - **Nothing here is recomputed from raw material.** Classification, accounting, effects
 *   and limitations come from the sealed report and the product's own run view. This
 *   module reshapes and labels; it never re-derives a verdict.
 * - **The verdict leads.** A run that ended `indeterminate` or `incomplete` says so in the
 *   first line of the table, with the stop reason next to it, before any digest.
 * - **The cost figure is Pi's own estimate**, computed from its built-in price table, or from
 *   the prices that the user declared in the plan, against token counts. It is never labelled as spend or billing, and the coverage of the
 *   estimate (how many runner attempts reported usage at all) is printed beside it. The
 *   coverage is read from the stored observations: verifier attempts join it only when one of
 *   them carried usage, and otherwise the table says that none did.
 * - **A pair is what the product calls a pair.** Each arm's verifier outcome is classified
 *   with the product's own `plannedDisposition`, the call the sealed measurement makes on
 *   the same evidence, so an `agent_timeout`/`agent_budget`/`agent_answer` unit is an endpoint
 *   failure scored `false` for its arm, not a missing unit. The pair counts printed are the ones the
 *   measurement receipt sealed; the rows are a second reading, and a disagreement between
 *   the two is printed as a disagreement.
 * - **Provenance is read, not assumed.** What the caveat block says about the grader's
 *   relation to the patch comes from the approved evalset the plan binds: each case's source
 *   kind and verifier id. The companion-test sentence is printed only for cases that carry
 *   both the `companion-test-` label and a `git_pr` source, and a pairing the sealed values
 *   do not settle is printed as unknown rather than as either specific story.
 */

import type { z } from "zod"

import type { HumanLocalRunViewSchema } from "../../src/application/command-presentation.js"
import { recordedProviderError } from "../../src/application/live-execution/attempt-accounting-contracts.js"
import { summarizeCostCoverage } from "../../src/application/live-execution/cost-coverage.js"
import {
  isLocalNativeCyclePlan,
  type LocalCyclePlan,
} from "../../src/application/live-execution/local-plan.js"
import {
  type PiModelRunner,
  piThinkingLevelRequest,
  readPiUsage,
} from "../../src/application/live-execution/pi-declared-model.js"
import {
  PI_0_84_4_PROFILE_DESCRIPTOR,
  PI_1_3_0_PROFILE_DESCRIPTOR,
  PI_1_8_0_PROFILE_DESCRIPTOR,
} from "../../src/application/live-execution/pi-profile-descriptor.js"
import type { GatePlan } from "../../src/application/live-execution/plan-policy.js"
import type { LocalRunResult } from "../../src/application/live-execution/run-store.js"
import type { VerifierEvidenceBundle } from "../../src/binding/types.js"
import type { PiCostSource } from "../../src/contracts/pi-declared-model.js"
import { describeProviderError } from "../../src/contracts/provider-error.js"
import type { DevelopmentStage } from "../../src/contracts/stage.js"
import type { EvalCase, Evalset, SplitName } from "../../src/evalset/types.js"
import { plannedDisposition } from "../../src/measurement/planned-disposition.js"
import type { ReportPayload } from "../../src/report/model.js"

export type LocalRunView = z.infer<typeof HumanLocalRunViewSchema>

/** A value the run either measured or did not; `absent` always carries why. */
export type Reported<T> =
  | Readonly<{ status: "measured"; value: T }>
  | Readonly<{ status: "absent"; reason: string }>

export type OutcomeCell =
  | Readonly<{ kind: "binary"; value: boolean }>
  | Readonly<{ kind: "scalar"; value: number }>
  | Readonly<{ kind: "unknown"; reason: string; detail?: string | undefined }>
  | Readonly<{ kind: "indeterminate"; reason: string; detail?: string | undefined }>
  /** The sealed case list names this case, but the arm's evidence carries no outcome for it. */
  | Readonly<{ kind: "absent" }>

/**
 * How the product scores one arm's outcome: `plannedDisposition`
 * (`src/measurement/planned-disposition.ts`), which the sealed measurement applies to the
 * same evidence (`src/measurement/sealed-provider.ts`), then `binaryUnit`
 * (`src/measurement/paired.ts`), which scores an endpoint failure as `false`.
 */
export type ArmScore =
  /** The verifier's own value is the score. */
  | Readonly<{ kind: "observed" }>
  /**
   * The verifier has no value, and the product scores this arm `false` for the unit. The
   * `false` is the agent's result, never a verdict the verifier produced; `detail` says which
   * answer refusal (or `no_answer`) an `agent_answer` unit was.
   */
  | Readonly<{ kind: "endpoint_failure"; reason: string; detail?: string; scoredAs: false }>
  /**
   * A missing unit: out of every complete pair, counted in `missing_units` under `reason`.
   * `detail` is the verifier's own reason when the product kept one.
   */
  | Readonly<{ kind: "missing"; reason: string; detail?: string }>

/**
 * The run view's own point estimate (`accounting.observed_effect`), the value its
 * `observed_change` is read from. It carries no interval.
 */
export type ObservedEffect =
  | Readonly<{ status: "not_measured" }>
  | Readonly<{ status: "observed"; stage: string; complete_pairs: number; estimate: number }>

/**
 * What the complete pairs behind the point estimate are made of, counted from this table's
 * own rows of that stage. A pair scored from two endpoint failures is complete, so "N pairs,
 * estimate 0" alone cannot tell compared results from arms that never produced one.
 */
export type PairComposition = Readonly<{
  completePairs: number
  /**
   * Complete pairs with at least one arm scored `false` from an endpoint failure. That `false`
   * is agent-caused (a timeout, a spent budget, or an answer that was refused or never given),
   * so it is never among the verifier's own values below.
   */
  withEndpointFailure: number
  /** Complete pairs in which neither arm has a value the verifier itself produced. */
  withoutVerifierValue: number
  /** Arm values the verifier itself produced in these pairs, out of `2 × completePairs`. */
  verifierObservedValues: number
  /** Of those, how many are a binary `true`. */
  verifierObservedPasses: number
}>

/** The pair counts one stage's measurement receipt sealed (`receipt.accounting`). */
export type SealedPairCounts = Readonly<{
  plannedPrimaryPairs: number
  primaryCompletePairs: number
  allCompletePairs: number
}>

type SourceKind = EvalCase["source"]["kind"]

/**
 * How the table reads one case's two labels, its source kind and its verifier id. These are
 * labels the evalset seals; nothing here inspects a verifier body or a case's origin.
 */
export type GraderProvenance =
  /**
   * Source kind `git_pr` and a verifier id starting `companion-test-`: the grader is treated as
   * the same-commit companion test the labels declare.
   */
  | "companion_test"
  /**
   * Neither label: the source kind is not `git_pr` and the verifier id carries no
   * `companion-test-` prefix. That does not make the grader independent of the patch, which
   * nothing here checks.
   */
  | "not_companion_test"
  /** Label and source disagree: an unlabelled `git_pr` case, or a labelled non-`git_pr` one. */
  | "unknown"

/** Cases of the approved evalset that share one source kind and one verifier id. */
export type ProvenanceGroup = Readonly<{
  sourceKind: SourceKind
  verifierId: string
  grader: GraderProvenance
  /** Cases of the approved evalset in this group. */
  cases: number
  /** Of those, the distinct cases this run's evaluated stages measured. */
  measuredCases: number
}>

/** One evaluated stage's primary-repeat evidence, already read and digest-checked. */
export type EvaluatedStageSource = Readonly<{
  stage: DevelopmentStage
  partition: SplitName
  classification: string
  reasonCodes: readonly string[]
  measurementReceiptDigest: string
  decisionDigest: string
  /** Case identities as the sealed execution attestation lists them. */
  caseIds: readonly string[]
  /** Repeats the measurement receipt seals; the bundles above are the primary one's. */
  sealedRepeats: number
  sealedPairs: SealedPairCounts
  baselineEvidenceDigest: string
  candidateEvidenceDigest: string
  baseline: VerifierEvidenceBundle
  candidate: VerifierEvidenceBundle
}>

/** One closed (never evaluated) stage, which is why a table may have no case rows. */
export type ClosedStageSource = Readonly<{
  stage: DevelopmentStage
  partition: SplitName
  classification: string
  stopReason: string
  reasonCodes: readonly string[]
  limitations: readonly string[]
}>

export type RunSummarySource = Readonly<{
  projectRoot: string
  alias: string
  generatedAt: string
  result: LocalRunResult
  plan: GatePlan<LocalCyclePlan>
  /**
   * The review report, rendered by the product's own `renderReviewReport` from this run's
   * stored cycle result — the same call `goppi report` makes. Rendering it here is reuse,
   * not verification: the values below are the report's, but nothing about them was
   * independently checked by this tool.
   */
  report: ReportPayload & Readonly<{ content_digest: string }>
  /** The report digest the product's run view reports; null when the view omits it. */
  reportDigest: string | null
  /** The product's own reading of the run, including the `incomplete` downgrade. */
  view: LocalRunView
  /**
   * The approved evalset the plan binds (`approved_draft`), loaded by the product's own
   * loader and bound to every evaluated stage's evidence by its content digest. It is read
   * only for where each case and its grader came from.
   */
  evalset: Evalset
  /** `view.accounting.observed_effect`, which the view schema carries only as passthrough. */
  observedEffect: ObservedEffect
  evaluatedStages: readonly EvaluatedStageSource[]
  closedStages: readonly ClosedStageSource[]
  /** Paths read to build this table, relative to `projectRoot`. */
  readPaths: readonly string[]
}>

export type CaseRow = Readonly<{
  caseId: string
  stage: DevelopmentStage
  partition: SplitName
  baseline: OutcomeCell
  candidate: OutcomeCell
  scoring: Readonly<{ baseline: ArmScore; candidate: ArmScore }>
  /**
   * `paired` when the product scores both arms: an observed value, or an endpoint failure
   * scored `false`. `missing` when either arm is a missing unit.
   */
  pair: "paired" | "missing"
  /** Why the pair is missing, naming only the missing arms; null when paired. */
  missingReason: string | null
}>

/** One evaluated stage's sealed pair counts beside this table's own reading of its rows. */
export type PairCountRow = Readonly<{
  stage: DevelopmentStage
  sealed: SealedPairCounts
  rows: Readonly<{ total: number; paired: number }>
  agrees: boolean
}>

type AttemptUsage = Readonly<{
  inputTokens: number
  outputTokens: number
  costUsd: number
  cacheTokens?: Readonly<{ read: number; write: number }>
}>

export type AttemptRow = Readonly<{
  caseId: string
  stage: string
  variant: string
  operation: string
  repeatIndex: Reported<number>
  terminationReason: string
  exitCode: Reported<number>
  durationMs: Reported<number>
  usage: Reported<AttemptUsage>
  /** The provider connection ended after a billed response, so the last request left no usage. */
  providerOutage?: true
}>

export type StageRow = Readonly<{
  stage: string
  partition: string
  status: "evaluated" | "closed"
  classification: string
  reasonCodes: readonly string[]
  /** Digests that anchor this stage; absent for a stage that never produced them. */
  measurementReceipt: Reported<string>
  decision: Reported<string>
  evidence: Reported<string>
}>

/** One sealed effect estimate with the interval it was reported with, never the estimate alone. */
export type EffectRow = Readonly<{
  stage: string
  read: string
  estimate: number
  interval: Readonly<{ level: number; low: number; high: number }>
}>

export type PolicyRow = Readonly<{ label: string; value: Reported<string> }>
export type DigestRow = Readonly<{ label: string; value: Reported<string> }>

export type RunSummaryTable = Readonly<{
  schema: "goppi.run_summary_table.v3"
  source: Readonly<{
    projectRoot: string
    alias: string
    generatedAt: string
    readPaths: readonly string[]
    backend?: "native"
  }>
  verdict: Readonly<{
    classification: LocalRunView["classification"]
    sealedClassification: string
    observedChange: LocalRunView["observed_change"]
    /**
     * The run view's point estimate; printed with its pair count, what those pairs are made
     * of, and never with an interval.
     */
    pointEstimate: Reported<
      Readonly<{
        stage: string
        completePairs: number
        estimate: number
        composition: Reported<PairComposition>
      }>
    >
    /** Sealed interval evidence, each estimate with the interval it was reported with. */
    observedEffects: Reported<readonly EffectRow[]>
    cycleStatus: string
    lifecycleState: string
    qualityExitCode: number
    /**
     * Read from the report's `authority` block rather than pinned to the literals the
     * contract carries today, so the caveat block can state what this run actually says.
     */
    humanReview: string
    mergeAuthorized: boolean
    revertAuthorized: boolean
    gateReasons: readonly string[]
    stopReasons: readonly string[]
    nextAction: string
  }>
  /**
   * Where the cases and their grader came from, as the approved evalset seals it. The caveat
   * block states the grader's relation to the patch from these groups only, so a sentence
   * that is true of one kind of evalset is never printed for another.
   */
  provenance: Readonly<{
    evalsetId: string
    evalsetDigest: string
    classification: Evalset["classification"]
    /** Every case of the approved evalset, measured by this run or not. */
    cases: number
    /**
     * What ties this evalset to the run. `evidence_digest`: every evaluated stage's evidence
     * names its digest, which the loader checks. `approval_receipt_only`: no stage was
     * evaluated, so there is no evidence to compare and only the plan's approval receipt binds it.
     */
    boundBy: "evidence_digest" | "approval_receipt_only"
    groups: readonly ProvenanceGroup[]
  }>
  stages: readonly StageRow[]
  digests: readonly DigestRow[]
  policy: readonly PolicyRow[]
  cases: Reported<readonly CaseRow[]>
  /** One row per evaluated stage; absent, with the reason, when no stage was evaluated. */
  pairCounts: Reported<readonly PairCountRow[]>
  /**
   * What the case rows cover. Case rows come from the primary inference repeat only, so a
   * repeated run shows N case rows against N × repeats container attempts; saying which
   * repeat, and how many the run sealed, is what keeps that from reading as a discrepancy.
   */
  caseScope: Readonly<{
    primaryInferenceRepeatIndex: number
    sealedRepeats: Reported<number>
    /** The plan's own case count as the report accounts for it, absent-with-reason and all. */
    plannedCases: Reported<number>
  }>
  /** Distinct case identities the stored process observations touched; attempts, not verdicts. */
  attemptedCaseIds: readonly string[]
  missing: Readonly<{
    sealed: Reported<ReportPayload["counts"]["missing_units"]>
    endpointFailures: Reported<ReportPayload["counts"]["endpoint_failures"]>
    /**
     * Stored runner attempts whose unknown cost says the request failed at transport level.
     * Such a unit is missing with reason `infra`, never an endpoint failure, so without this
     * count a reader cannot tell how much of `infra` the network decided.
     */
    transportFailures: number
    /**
     * Stored runner attempts the provider connection cut short after they had been billed.
     * Like the count above, such a unit is missing with reason `infra`, so both belong here:
     * together they are how much of `infra` the network decided rather than the harness.
     */
    providerOutages: number
    /**
     * Stored runner attempts a resume recorded as `infra` missing because their answers were
     * not stored. They sit inside the `infra` count above and are not infrastructure failures.
     */
    resumeReplays: number
    perCase: readonly Readonly<{ caseId: string; stage: string; reason: string }>[]
  }>
  attempts: Readonly<{
    rows: readonly AttemptRow[]
    terminationReasons: readonly Readonly<{ reason: string; count: number }>[]
  }>
  cost: Readonly<{
    piReportedEstimateUsd: Reported<number>
    /** Where the cost comes from; omitted when the record names no source. */
    source?: PiCostSource
    inputTokens: Reported<number>
    outputTokens: Reported<number>
    /** Runner attempts that reported usage, over runner attempts observed. */
    runnerAttemptsWithUsage: number
    runnerAttempts: number
    /**
     * Verifier attempts, and how many of their stored observations carried usage. They join
     * the coverage, and their usage the totals above, only when at least one of them did.
     */
    verifierAttempts: number
    verifierAttemptsWithUsage: number
    /** Attempts whose cost is unknown with a zero lower bound because transport failed. */
    transportFailures: number
  }>
  /**
   * What the run spent waiting for the provider endpoint to come back. It accounts for wall
   * time that no attempt explains, which is otherwise invisible to a reader of this table.
   */
  downtime: Readonly<{
    waits: number
    totalSeconds: number
    rows: readonly Readonly<{
      attemptId: string
      startedAt: string
      waitedSeconds: number
      probes: number
      outcome: "waiting" | "connected" | "budget_exhausted"
    }>[]
  }>
  limitations: readonly string[]
}>

const ABSENT_NO_EVALUATED_STAGE =
  "봉인된 평가 단계가 없다 (`evaluated_stages` 0). 이 수치는 평가된 단계를 합산해 얻는 값이므로 0이 아니라 미측정이다"

/**
 * `ReportPayload.counts` also carries `evaluated_stages`, `stage_case_units`,
 * `planned_primary_pairs`, `primary_complete_pairs` and `all_complete_pairs` as plain
 * numbers. On a run that planned cases but evaluated none they are all `0` — a value that
 * reads as "nothing was planned" rather than "nothing was measured". None of them may be
 * printed from there. Only `unique_cases` and `variant_attempts` are safe to surface
 * directly, because the product hands those over as an absent-with-reason union of their
 * own. `evaluated_stages` is read below as a gate, never as a rendered value. The pair
 * counts the table does print come from each evaluated stage's own measurement receipt, so
 * a run with no evaluated stage has no row to print them from.
 */

export function buildRunSummaryTable(source: RunSummarySource): RunSummaryTable {
  const counts = source.report.counts
  const evaluated = counts.evaluated_stages > 0
  const cases = buildCaseRows(source.evaluatedStages)
  const pairCounts = buildPairCounts(source.evaluatedStages, cases)
  const pointEstimate = source.observedEffect
  const attempts = buildAttemptRows(source.result, source.plan.runner)
  const transportFailures = countTransportFailures(source.result)
  const providerOutages = countProviderOutages(source.result)
  return {
    schema: "goppi.run_summary_table.v3",
    source: {
      projectRoot: source.projectRoot,
      alias: source.alias,
      generatedAt: source.generatedAt,
      readPaths: source.readPaths,
      ...(source.result.reservation.backend === "native" ? { backend: "native" as const } : {}),
    },
    verdict: {
      classification: source.view.classification,
      sealedClassification: source.report.run.classification,
      observedChange: source.view.observed_change,
      pointEstimate:
        pointEstimate.status === "observed"
          ? {
              status: "measured",
              value: {
                stage: pointEstimate.stage,
                completePairs: pointEstimate.complete_pairs,
                estimate: pointEstimate.estimate,
                composition: pairComposition(pointEstimate, pairCounts, cases),
              },
            }
          : {
              status: "absent",
              reason:
                "실행 view가 완결 쌍이 있는 평가 단계를 찾지 못했다 (`observed_effect: not_measured`)",
            },
      observedEffects:
        source.report.effects.length === 0
          ? {
              status: "absent",
              reason: "이 run은 구간 근거를 봉인하지 않았다",
            }
          : {
              status: "measured",
              // The interval travels with the estimate. A point estimate printed alone is a
              // claim the run never made, on a page that promises it makes no claim.
              value: source.report.effects.map((effect) => ({
                stage: effect.stage,
                read: effect.read,
                estimate: effect.estimate,
                interval: effect.interval,
              })),
            },
      cycleStatus: source.report.run.status,
      lifecycleState: source.report.run.lifecycle_state,
      qualityExitCode: source.view.quality_exit_code,
      humanReview: source.report.authority.human_review,
      mergeAuthorized: source.report.authority.merge_authorized,
      revertAuthorized: source.report.authority.revert_authorized,
      gateReasons: source.report.gate.reasons,
      stopReasons: source.closedStages.map(
        (stage) => `${stage.stage}: ${stage.stopReason} (${stage.reasonCodes.join(", ")})`,
      ),
      nextAction: source.view.next_action,
    },
    provenance: buildProvenance(source.evalset, source.evaluatedStages),
    stages: buildStageRows(source),
    digests: buildDigestRows(source),
    policy: buildPolicyRows(source.plan),
    cases:
      source.evaluatedStages.length === 0
        ? {
            status: "absent",
            reason: absentCaseReason(source.closedStages),
          }
        : { status: "measured", value: cases },
    pairCounts:
      source.evaluatedStages.length === 0
        ? { status: "absent", reason: ABSENT_NO_EVALUATED_STAGE }
        : { status: "measured", value: pairCounts },
    caseScope: {
      primaryInferenceRepeatIndex: source.plan.measurement_policy.primary_inference_repeat_index,
      sealedRepeats: sealedRepeats(source.evaluatedStages),
      plannedCases:
        counts.unique_cases.status === "measured"
          ? { status: "measured", value: counts.unique_cases.value }
          : { status: "absent", reason: counts.unique_cases.limitation },
    },
    attemptedCaseIds: [
      ...new Set(source.result.observations.map((observation) => observation.case_id)),
    ].sort(),
    missing: {
      sealed: evaluated
        ? { status: "measured", value: counts.missing_units }
        : { status: "absent", reason: ABSENT_NO_EVALUATED_STAGE },
      endpointFailures: evaluated
        ? { status: "measured", value: counts.endpoint_failures }
        : { status: "absent", reason: ABSENT_NO_EVALUATED_STAGE },
      perCase: cases
        .filter((row) => row.missingReason !== null)
        .map((row) => ({ caseId: row.caseId, stage: row.stage, reason: row.missingReason ?? "" })),
      transportFailures,
      providerOutages,
      resumeReplays: source.result.resume_replays?.length ?? 0,
    },
    attempts: { rows: attempts, terminationReasons: countTerminationReasons(attempts) },
    cost: {
      ...buildCost(attempts, transportFailures, source.result.reservation.backend ?? "docker"),
      ...(source.view.accounting.cost.cost_source === undefined
        ? {}
        : { source: source.view.accounting.cost.cost_source }),
    },
    downtime: buildDowntime(source.result),
    limitations: source.view.limitations,
  }
}

/**
 * The product's machine label for a grader built from the case commit's own tests
 * (`COMPANION_TEST_VERIFIER_ID` in src/evalset/companion-test-verifier-body.ts).
 */
const COMPANION_TEST_VERIFIER_PREFIX = "companion-test-"

function buildProvenance(
  evalset: Evalset,
  stages: readonly EvaluatedStageSource[],
): RunSummaryTable["provenance"] {
  const measured = new Set(stages.flatMap((stage) => stage.caseIds))
  const groups = new Map<string, ProvenanceGroup>()
  for (const evalCase of evalset.cases) {
    const sourceKind = evalCase.source.kind
    const verifierId = evalCase.verifier.verifier_id
    const key = JSON.stringify([sourceKind, verifierId])
    const group = groups.get(key)
    groups.set(key, {
      sourceKind,
      verifierId,
      grader: graderProvenance(sourceKind, verifierId),
      cases: (group?.cases ?? 0) + 1,
      measuredCases: (group?.measuredCases ?? 0) + (measured.has(evalCase.case_id) ? 1 : 0),
    })
  }
  return {
    evalsetId: evalset.evalset_id,
    evalsetDigest: evalset.content_digest,
    classification: evalset.classification,
    cases: evalset.cases.length,
    boundBy: stages.length === 0 ? "approval_receipt_only" : "evidence_digest",
    groups: [...groups.values()].sort(
      (left, right) =>
        left.sourceKind.localeCompare(right.sourceKind) ||
        left.verifierId.localeCompare(right.verifierId),
    ),
  }
}

function graderProvenance(sourceKind: SourceKind, verifierId: string): GraderProvenance {
  const labelled = verifierId.startsWith(COMPANION_TEST_VERIFIER_PREFIX)
  if (labelled && sourceKind === "git_pr") return "companion_test"
  if (!labelled && sourceKind !== "git_pr") return "not_companion_test"
  return "unknown"
}

function buildStageRows(source: RunSummarySource): readonly StageRow[] {
  const evaluated: StageRow[] = source.evaluatedStages.map((stage) => ({
    stage: stage.stage,
    partition: stage.partition,
    status: "evaluated" as const,
    classification: stage.classification,
    reasonCodes: stage.reasonCodes,
    measurementReceipt: { status: "measured", value: stage.measurementReceiptDigest },
    decision: { status: "measured", value: stage.decisionDigest },
    evidence: {
      status: "measured",
      value: `baseline ${stage.baselineEvidenceDigest} / candidate ${stage.candidateEvidenceDigest}`,
    },
  }))
  const closed: StageRow[] = source.closedStages.map((stage) => ({
    stage: stage.stage,
    partition: stage.partition,
    status: "closed" as const,
    classification: stage.classification,
    reasonCodes: stage.reasonCodes,
    measurementReceipt: {
      status: "absent",
      reason: `단계가 \`${stage.stopReason}\`으로 닫혀 측정 receipt가 봉인되지 않았다`,
    },
    decision: {
      status: "absent",
      reason: "평가되지 않은 단계에는 수용 결정이 없다",
    },
    evidence: {
      status: "absent",
      reason: "평가되지 않은 단계에는 채점기 증거가 없다",
    },
  }))
  return [...evaluated, ...closed]
}

/** The repeat count the evaluated stages sealed; stages disagreeing is reported, not averaged. */
function sealedRepeats(stages: readonly EvaluatedStageSource[]): Reported<number> {
  const counts = [...new Set(stages.map((stage) => stage.sealedRepeats))]
  const only = counts[0]
  if (counts.length === 1 && only !== undefined) return { status: "measured", value: only }
  return {
    status: "absent",
    reason:
      counts.length === 0
        ? "평가된 단계가 없어 봉인된 repeat 수를 읽을 수 없다"
        : `단계마다 봉인된 repeat 수가 다르다 (${counts.sort((a, b) => a - b).join(", ")})`,
  }
}

function absentCaseReason(closed: readonly ClosedStageSource[]): string {
  if (closed.length === 0) {
    return "이 run에는 봉인된 단계 산출물이 없다. 사례별 결과를 읽을 근거가 존재하지 않는다"
  }
  const reasons = closed.map(
    (stage) =>
      `${stage.stage} 단계가 \`${stage.stopReason}\`으로 닫힘 (${[
        ...stage.reasonCodes,
        ...stage.limitations,
      ].join("; ")})`,
  )
  return `평가된 단계가 없어 사례별 결과가 봉인되지 않았다 — ${reasons.join(" / ")}`
}

type EvidenceOutcome = VerifierEvidenceBundle["outcomes"][number]["outcome"]

function buildCaseRows(stages: readonly EvaluatedStageSource[]): readonly CaseRow[] {
  return stages.flatMap((stage) => {
    const baseline = new Map(stage.baseline.outcomes.map((item) => [item.case_id, item.outcome]))
    const candidate = new Map(stage.candidate.outcomes.map((item) => [item.case_id, item.outcome]))
    return stage.caseIds.map((caseId) => {
      const baselineOutcome = baseline.get(caseId)
      const candidateOutcome = candidate.get(caseId)
      const scoring = {
        baseline: armScore(baselineOutcome, stage.baselineEvidenceDigest),
        candidate: armScore(candidateOutcome, stage.candidateEvidenceDigest),
      }
      const baselineCell = toCell(baselineOutcome)
      const candidateCell = toCell(candidateOutcome)
      const reasons = [
        armReason("baseline", baselineCell, scoring.baseline),
        armReason("candidate", candidateCell, scoring.candidate),
      ].filter((reason): reason is string => reason !== null)
      // The pairing rule is restated from `src/measurement/paired.ts`, not imported. It can
      // differ in two places, neither reachable on a sealed run: the product drops both arms
      // when either bundle lacks the case (`sealed-provider.ts`), which a sealed stage's case
      // set check forbids, and it excludes a scalar outcome under the stable profile, which
      // the sealed-count check below would print as a disagreement.
      return {
        caseId,
        stage: stage.stage,
        partition: stage.partition,
        baseline: baselineCell,
        candidate: candidateCell,
        scoring,
        pair:
          scoring.baseline.kind === "missing" || scoring.candidate.kind === "missing"
            ? ("missing" as const)
            : ("paired" as const),
        missingReason: reasons.length === 0 ? null : reasons.join("; "),
      }
    })
  })
}

function toCell(outcome: EvidenceOutcome | undefined): OutcomeCell {
  return outcome === undefined ? { kind: "absent" } : outcome
}

/**
 * The product's classification of one arm's outcome. The digest only labels the
 * disposition the product function returns; the table reads its kind and reason. A case the
 * sealed list names but the evidence omits is what `recordImplicitMissing`
 * (`src/measurement/pairing-accounting.ts`) counts: missing, `not_started`.
 */
function armScore(outcome: EvidenceOutcome | undefined, evidenceDigest: string): ArmScore {
  if (outcome === undefined) return { kind: "missing", reason: "not_started" }
  const disposition = plannedDisposition(outcome, evidenceDigest)
  switch (disposition.kind) {
    case "observed":
      return { kind: "observed" }
    case "endpoint_failure":
      return {
        kind: "endpoint_failure",
        reason: disposition.reason,
        ...("detail" in disposition ? { detail: disposition.detail } : {}),
        scoredAs: false,
      }
    case "missing":
      return {
        kind: "missing",
        reason: disposition.reason,
        ...("detail" in disposition && disposition.detail !== undefined
          ? { detail: disposition.detail }
          : {}),
      }
  }
}

/**
 * Names a missing arm only. When the product counts the outcome under a different reason
 * than the verifier gave (`agent_transport` is counted as `infra`, an unrecognised reason as
 * `verifier_infra`), both are named so the row can be matched to the sealed breakdown.
 */
function armReason(
  arm: "baseline" | "candidate",
  cell: OutcomeCell,
  score: ArmScore,
): string | null {
  if (score.kind !== "missing") return null
  switch (cell.kind) {
    case "binary":
    case "scalar":
      return null
    case "absent":
      return `${arm}: 봉인된 사례 목록에는 있으나 이 arm의 증거에 결과가 없음`
    case "unknown":
    case "indeterminate":
      return (
        `${arm}: ${cell.kind} (${withDetail(cell.reason, cell.detail)})` +
        (score.reason === cell.reason ? "" : ` — \`${score.reason}\` 결측으로 집계`)
      )
  }
}

/** A reason with the detail the evidence kept for it, e.g. `verifier_infra: companion_test_indeterminate`. */
function withDetail(reason: string, detail: string | undefined): string {
  return detail === undefined ? reason : `${reason}: ${detail}`
}

/**
 * Sets each stage's sealed pair counts beside the rows' own reading. The reading is a check
 * on the rows, not a replacement for the sealed count: the rows are the primary inference
 * repeat's, which is the repeat `primary_complete_pairs` counts.
 */
function buildPairCounts(
  stages: readonly EvaluatedStageSource[],
  cases: readonly CaseRow[],
): readonly PairCountRow[] {
  return stages.map((stage) => {
    const rows = cases.filter((row) => row.stage === stage.stage)
    const paired = rows.filter((row) => row.pair === "paired").length
    return {
      stage: stage.stage,
      sealed: stage.sealedPairs,
      rows: { total: rows.length, paired },
      agrees:
        rows.length === stage.sealedPairs.plannedPrimaryPairs &&
        paired === stage.sealedPairs.primaryCompletePairs,
    }
  })
}

/**
 * Counts, from the rows of the stage the point estimate names, what its complete pairs are
 * made of. Only printed when those rows are the ones the estimate was computed from: the
 * stage's rows agree with its sealed counts and pair up exactly as many as the view counted.
 */
function pairComposition(
  effect: Readonly<{ stage: string; complete_pairs: number }>,
  counts: readonly PairCountRow[],
  cases: readonly CaseRow[],
): Reported<PairComposition> {
  const count = counts.find((row) => row.stage === effect.stage)
  if (count === undefined) {
    return {
      status: "absent",
      reason: `실행 view가 가리킨 단계 \`${effect.stage}\`가 이 표의 평가 단계에 없다`,
    }
  }
  if (!count.agrees) {
    return {
      status: "absent",
      reason: `\`${effect.stage}\` 단계의 봉인 집계와 이 표의 행이 달라 행에서 센 구성을 붙이지 않는다`,
    }
  }
  const paired = cases.filter((row) => row.stage === effect.stage && row.pair === "paired")
  if (paired.length !== effect.complete_pairs) {
    return {
      status: "absent",
      reason:
        `실행 view의 완결 쌍 ${effect.complete_pairs}건과 이 표의 행에서 센 성립 쌍 ` +
        `${paired.length}건이 달라 구성을 붙이지 않는다`,
    }
  }
  const observed = paired.flatMap((row) => [
    ...(row.scoring.baseline.kind === "observed" ? [row.baseline] : []),
    ...(row.scoring.candidate.kind === "observed" ? [row.candidate] : []),
  ])
  return {
    status: "measured",
    value: {
      completePairs: paired.length,
      withEndpointFailure: paired.filter(
        (row) =>
          row.scoring.baseline.kind === "endpoint_failure" ||
          row.scoring.candidate.kind === "endpoint_failure",
      ).length,
      withoutVerifierValue: paired.filter(
        (row) =>
          row.scoring.baseline.kind !== "observed" && row.scoring.candidate.kind !== "observed",
      ).length,
      verifierObservedValues: observed.length,
      verifierObservedPasses: observed.filter((cell) => cell.kind === "binary" && cell.value)
        .length,
    },
  }
}

function buildDowntime(result: LocalRunResult): RunSummaryTable["downtime"] {
  const waits = result.transport_waits ?? []
  return {
    waits: waits.length,
    totalSeconds: waits.reduce((sum, wait) => sum + wait.waited_seconds, 0),
    rows: waits.map((wait) => ({
      attemptId: wait.attempt_id,
      startedAt: wait.started_at,
      waitedSeconds: wait.waited_seconds,
      probes: wait.probes.length,
      outcome: wait.outcome,
    })),
  }
}

function countTransportFailures(result: LocalRunResult): number {
  return result.observations.filter(
    (observation) =>
      observation.operation === "runner" && observation.unknown_cost?.kind === "transport_error",
  ).length
}

function countProviderOutages(result: LocalRunResult): number {
  return result.observations.filter(
    (observation) =>
      observation.operation === "runner" && observation.provider_outage !== undefined,
  ).length
}

function buildAttemptRows(result: LocalRunResult, runner: PiModelRunner): readonly AttemptRow[] {
  return result.observations.map((observation) => ({
    caseId: observation.case_id,
    stage: observation.stage,
    variant: observation.variant,
    operation: observation.operation,
    repeatIndex:
      "repeat_index" in observation
        ? { status: "measured", value: observation.repeat_index }
        : {
            status: "absent",
            reason: "관측 schema v1에는 repeat 색인이 없다",
          },
    terminationReason: observation.receipt.termination_reason,
    exitCode:
      observation.receipt.exit_code === null
        ? {
            status: "absent",
            reason: `${observation.receipt.schema === "goppi.native_process_receipt.v1" ? "네이티브 실행기가" : "Docker가"} 이 시도의 종료 코드를 보고하지 않았다`,
          }
        : { status: "measured", value: observation.receipt.exit_code },
    durationMs:
      observation.receipt.duration_ms === null
        ? {
            status: "absent",
            reason: `${observation.receipt.schema === "goppi.native_process_receipt.v1" ? "네이티브 실행기가" : "Docker가"} 이 시도의 소요 시간을 보고하지 않았다`,
          }
        : { status: "measured", value: observation.receipt.duration_ms },
    usage:
      observation.usage === undefined ||
      (observation.operation === "runner" && readPiUsage(runner, observation).cost === null)
        ? { status: "absent", reason: missingUsageReason(observation) }
        : {
            status: "measured",
            value: {
              inputTokens: observation.usage.input_tokens,
              outputTokens: observation.usage.output_tokens,
              costUsd: observation.usage.pi_reported_cost_usd,
              ...(observation.usage.cache_tokens === undefined
                ? {}
                : { cacheTokens: observation.usage.cache_tokens }),
            },
          },
    ...("provider_outage" in observation && observation.provider_outage !== undefined
      ? { providerOutage: true as const }
      : {}),
  }))
}

function missingUsageReason(observation: LocalRunResult["observations"][number]): string {
  if (observation.operation === "verifier") return "이 verifier 시도의 저장된 관측에 usage가 없다"
  if (observation.usage !== undefined)
    return "이 기록의 비용 0은 Goppi가 토큰 가격을 몰랐다는 뜻이다. 비용은 미상이다"
  const unknown = observation.unknown_cost
  if (unknown === undefined)
    return "이 시도는 완료된 assistant 메시지를 남기지 않아 usage가 기록되지 않았다"
  if (unknown.kind === "transport_error")
    return `공급자 요청이 전송 단계에서 실패해(${describeProviderError(recordedProviderError(unknown))}) 완료된 assistant 메시지가 0개였다. 비용은 미상이며 하한 0이다`
  return unknown.kind === "usage_not_reported"
    ? "공급자 응답에 토큰 사용량이 없었다. 토큰과 비용은 미상이다"
    : "공급자 응답에 비용이 없었다. 비용은 미상이다"
}

function countTerminationReasons(
  attempts: readonly AttemptRow[],
): readonly Readonly<{ reason: string; count: number }>[] {
  const counts = new Map<string, number>()
  for (const attempt of attempts) {
    counts.set(attempt.terminationReason, (counts.get(attempt.terminationReason) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((left, right) => left.reason.localeCompare(right.reason))
}

function thinkingLevelValue(runner: PiModelRunner): Reported<string> {
  const request = piThinkingLevelRequest(runner)
  if (!request.sent)
    return { status: "absent", reason: "이 run의 요청에는 추론 수준이 들어가지 않았다" }
  if (request.source === "plan") return { status: "measured", value: request.level }
  return {
    status: "absent",
    reason: `계획이 이 값을 선언하지 않았다. 생략된 계획은 \`${request.level}\`으로 동작한다`,
  }
}

/**
 * Coverage is read from the stored observations, not assumed. Runner attempts are always in
 * it. Verifier attempts join it, and their usage the totals, only when one of them carried
 * usage; counting usage-less verifier attempts in the denominator otherwise made a fully
 * covered run read as a lower bound.
 */
function buildCost(
  attempts: readonly AttemptRow[],
  transportFailures: number,
  backend: "native" | "docker",
): RunSummaryTable["cost"] {
  const runners = attempts.filter((attempt) => attempt.operation === "runner")
  const verifiers = attempts.filter((attempt) => attempt.operation === "verifier")
  const runnerUsage = runners.flatMap((attempt) =>
    attempt.usage.status === "measured" ? [attempt.usage.value] : [],
  )
  const verifierUsage = verifiers.flatMap((attempt) =>
    attempt.usage.status === "measured" ? [attempt.usage.value] : [],
  )
  const measured = [...runnerUsage, ...verifierUsage]
  const coverage = {
    runnerAttemptsWithUsage: runnerUsage.length,
    runnerAttempts: runners.length,
    verifierAttempts: verifiers.length,
    verifierAttemptsWithUsage: verifierUsage.length,
    transportFailures,
  }
  if (measured.length === 0) {
    const reason =
      attempts.length === 0
        ? `이 run에는 저장된 ${backend === "native" ? "네이티브 프로세스" : "Docker"} 관측이 없다`
        : runners.length === 0
          ? "이 run에는 저장된 runner 시도가 없다"
          : `관측된 runner 시도 ${runners.length}건 중 비용을 아는 시도가 없다`
    return {
      piReportedEstimateUsd: { status: "absent", reason },
      inputTokens: { status: "absent", reason },
      outputTokens: { status: "absent", reason },
      ...coverage,
    }
  }
  return {
    piReportedEstimateUsd: checkedSum(
      measured.map((item) => item.costUsd),
      false,
    ),
    inputTokens: checkedSum(measured.map((item) => item.inputTokens)),
    outputTokens: checkedSum(measured.map((item) => item.outputTokens)),
    ...coverage,
  }
}

function checkedSum(values: readonly number[], integer = true): Reported<number> {
  let sum = 0
  for (const value of values) {
    sum += value
    if (!Number.isFinite(sum) || (integer && !Number.isSafeInteger(sum))) {
      return { status: "absent", reason: "관측 합계가 안전한 숫자 표현 범위를 벗어났다" }
    }
  }
  return { status: "measured", value: sum }
}

function buildDigestRows(source: RunSummarySource): readonly DigestRow[] {
  const reservation = source.result.reservation
  const plan = source.plan
  return [
    measuredRow("봉인 계획 (plan digest)", plan.content_digest),
    measuredRow("계획 id", plan.plan_id),
    measuredRow("계획 schema", plan.schema),
    measuredRow("승인 evalset (approved draft)", plan.approved_draft),
    measuredRow("제안 (proposal)", plan.proposal),
    measuredRow("측정 정책 digest", plan.measurement_policy_digest),
    measuredRow("게이트 정책 digest", plan.gate_policy_digest),
    ...(isLocalNativeCyclePlan(plan)
      ? [
          measuredRow("runner 실행 파일 digest", plan.runner.executable.content_digest),
          measuredRow("runner profile identity", plan.runner.profile_identity_digest),
          measuredRow("verifier 실행 파일 digest", plan.verifier.executable.content_digest),
          measuredRow("verifier profile identity", plan.verifier.profile_identity_digest),
        ]
      : plan.case_images === undefined
        ? [
            measuredRow("runner 이미지", plan.runner.image_repo_digest),
            measuredRow("verifier 이미지", plan.verifier.image_repo_digest),
          ]
        : plan.case_images.flatMap((binding) => [
            measuredRow(`runner 이미지 (${binding.case_id})`, binding.runner_image_repo_digest),
            measuredRow(`verifier 이미지 (${binding.case_id})`, binding.verifier_image_repo_digest),
          ])),
    measuredRow("baseline 하네스 snapshot", reservation.baseline_snapshot_digest),
    measuredRow("candidate 하네스 snapshot", reservation.candidate_snapshot_digest),
    agentManifestRow("baseline 하네스 manifest (사례 증거)", source.evaluatedStages, "baseline"),
    agentManifestRow("candidate 하네스 manifest (사례 증거)", source.evaluatedStages, "candidate"),
    measuredRow("실행 identity", reservation.execution_identity_digest),
    measuredRow("run id", source.result.cycle.run_id),
    measuredRow("cycle 결과 digest", source.result.cycle.content_digest),
    {
      // The digest the product's own run view reports for this run, not one this tool derived.
      label: "보고서 digest (실행 view 보고값)",
      value:
        source.reportDigest === null
          ? {
              status: "absent",
              reason: "실행 view가 이 run에 대해 보고서 digest를 싣지 않았다",
            }
          : { status: "measured", value: source.reportDigest },
    },
  ]
}

function measuredRow(label: string, value: string): DigestRow {
  return { label, value: { status: "measured", value } }
}

/**
 * The agent harness the verifier evidence records per case. Printed only when one arm
 * agrees across every case it covers; disagreement is reported as disagreement rather
 * than silently collapsed to the first value.
 */
function agentManifestRow(
  label: string,
  stages: readonly EvaluatedStageSource[],
  arm: "baseline" | "candidate",
): DigestRow {
  const versions = new Set<string>()
  for (const stage of stages) {
    for (const outcome of stage[arm].outcomes) versions.add(outcome.agent.version)
  }
  if (versions.size === 0) {
    return {
      label,
      value: {
        status: "absent",
        reason: "봉인된 사례 증거가 없어 하네스 manifest를 읽을 수 없다",
      },
    }
  }
  const only = [...versions][0]
  if (versions.size === 1 && only !== undefined) {
    return { label, value: { status: "measured", value: only } }
  }
  return {
    label,
    value: {
      status: "absent",
      reason: `사례마다 서로 다른 값 ${versions.size}개가 기록되어 하나로 요약할 수 없다 (JSON 산출물의 사례별 값을 볼 것)`,
    },
  }
}

function buildPolicyRows(plan: GatePlan<LocalCyclePlan>): readonly PolicyRow[] {
  const policy = plan.measurement_policy
  const rows: PolicyRow[] = [
    { label: "측정 정책 schema", value: measured(policy.schema) },
    { label: "profile", value: measured(policy.profile) },
    {
      label: "주 지표 (primary metric)",
      value:
        policy.schema === "goppi.measurement_policy.v2"
          ? measured(
              `${policy.primary_metric.kind} · ${policy.primary_metric.success_source} · ${policy.primary_metric.analysis_unit} · ${policy.primary_metric.contrast}`,
            )
          : {
              status: "absent",
              reason: "측정 정책 v1은 주 지표를 명시적으로 선언하지 않는다",
            },
    },
    {
      label: "최소 유의미 개선 (minimum_meaningful_improvement)",
      value:
        policy.schema === "goppi.measurement_policy.v2"
          ? measured(String(policy.fixed_horizon.minimum_meaningful_improvement))
          : {
              status: "absent",
              reason: "측정 정책 v1의 fixed_horizon에는 이 필드가 없다",
            },
    },
    {
      label: "비열등성 margin (non_inferiority_margin)",
      value: measured(String(policy.fixed_horizon.non_inferiority_margin)),
    },
    { label: "alpha", value: measured(String(policy.fixed_horizon.alpha)) },
    {
      label: "최소 쌍 수 (minimum_pairs)",
      value: measured(String(policy.fixed_horizon.minimum_pairs)),
    },
    { label: "expected_repeats", value: measured(String(policy.expected_repeats)) },
    { label: "계획 repeats", value: measured(String(plan.repeats)) },
    {
      label: "주 추론 repeat 색인",
      value: measured(String(policy.primary_inference_repeat_index)),
    },
    {
      label: "최대 사례 결측률 (maximum_case_drop_rate)",
      value: measured(String(policy.completeness.maximum_case_drop_rate)),
    },
    { label: "confirmation", value: measured(policy.confirmation.mode) },
    {
      label: "A/A 정책",
      value: measured(
        `alpha ${policy.aa.alpha} · 최소 split ${policy.aa.minimum_splits} · 최소 일치 ${policy.aa.minimum_agreement}`,
      ),
    },
    { label: "runner profile", value: measured(plan.runner.profile) },
    ...(isLocalNativeCyclePlan(plan)
      ? []
      : [
          { label: "runner network", value: measured(plan.runner.network) },
          { label: "verifier network", value: measured(plan.verifier.network) },
        ]),
    { label: "verifier protocol", value: measured(plan.verifier.protocol) },
    {
      label: "workload timeout",
      value: measured(`${plan.resources.workload_timeout_ms} ms`),
    },
    {
      label: "자원 상한",
      value: measured(
        isLocalNativeCyclePlan(plan)
          ? `termination grace ${plan.resources.termination_grace_ms} ms · stdout ${plan.resources.stdout_bytes} B · stderr ${plan.resources.stderr_bytes} B`
          : `cpu ${plan.resources.cpu_count} · memory ${plan.resources.memory_bytes} B · pids ${plan.resources.pids} · tmpfs ${plan.resources.tmpfs_bytes} B`,
      ),
    },
  ]
  if (
    plan.runner.profile === PI_0_84_4_PROFILE_DESCRIPTOR.runnerProfile ||
    plan.runner.profile === PI_1_3_0_PROFILE_DESCRIPTOR.runnerProfile ||
    plan.runner.profile === PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile
  ) {
    rows.push(
      { label: "runner model", value: measured(plan.runner.model) },
      {
        label: "runner thinking level",
        value: thinkingLevelValue(plan.runner),
      },
      {
        label: "runner 자격증명 환경변수",
        value: measured(plan.runner.credential_environment_names.join(", ")),
      },
    )
  }
  return rows
}

function measured(value: string): Reported<string> {
  return { status: "measured", value }
}

export function renderJson(table: RunSummaryTable): string {
  return `${JSON.stringify(table, null, 2)}\n`
}

export function renderMarkdown(table: RunSummaryTable): string {
  return [
    `# 실행 요약 — ${code(table.source.alias)}`,
    "",
    ...verdictSection(table),
    "",
    ...caveatSection(table),
    "",
    ...stageSection(table),
    "",
    ...digestSection(table),
    "",
    ...policySection(table),
    "",
    ...caseSection(table),
    "",
    ...missingSection(table),
    "",
    ...runnerBottleneckSection(table),
    "",
    ...attemptSection(table),
    "",
    ...costSection(table),
    "",
    ...downtimeSection(table),
    "",
    ...provenanceSection(table),
    "",
  ].join("\n")
}

function verdictSection(table: RunSummaryTable): readonly string[] {
  const verdict = table.verdict
  const lines = [
    "## 판정",
    "",
    `**분류: ${verdict.classification}** · 관측된 변화: ${verdict.observedChange} · cycle 상태: ${verdict.cycleStatus} · 품질 종료코드 ${verdict.qualityExitCode}`,
    "",
    `- 봉인된 보고서의 분류: \`${verdict.sealedClassification}\`` +
      (verdict.sealedClassification === verdict.classification
        ? ""
        : verdict.classification === "improvement_observed"
          ? " — held-in 선별을 통과했고 봉인된 held-in 주장이 개선 규칙을 충족했고 마지막 평가 단계의 관측 차이도 양수여서 실행 view가 `improvement_observed`(개선 관찰됨, 미확정)로 읽는다"
          : ` — 결측 또는 부분 단계가 있어 실행 view가 \`${verdict.classification}\`으로 내려 읽는다`),
    `- lifecycle: \`${verdict.lifecycleState}\``,
    `- **human_review: ${verdict.humanReview}** · merge_authorized: ${verdict.mergeAuthorized} · revert_authorized: ${verdict.revertAuthorized}`,
    ...effectLines(verdict.pointEstimate, verdict.observedEffects),
    `- 게이트 사유: ${formatList(verdict.gateReasons)}`,
  ]
  if (verdict.stopReasons.length > 0) {
    lines.push(`- 중단 사유: ${verdict.stopReasons.join(" / ")}`)
  }
  lines.push(`- 다음 행동: ${verdict.nextAction}`)
  return lines
}

/**
 * Effects print one per line with the stage, the read and the interval they were reported
 * with. The estimates joined bare on one line invited the reader to take a point estimate
 * as a result, which is the overclaim the caveat block two sections down disclaims.
 *
 * A run that sealed no interval can still carry the run view's point estimate, which is what
 * `관측된 변화` above is read from. Calling that run `측정 없음` contradicted the view, so the
 * estimate is printed with its pair count and the missing interval is said out loud. The pair
 * count alone read as "N comparisons, no difference" on a run whose pairs were scored almost
 * entirely from endpoint failures, so what the pairs are made of is printed under it.
 */
function effectLines(
  point: RunSummaryTable["verdict"]["pointEstimate"],
  effects: Reported<readonly EffectRow[]>,
): readonly string[] {
  if (effects.status === "absent") {
    if (point.status === "absent") {
      return [
        `- 관측 효과 추정: **측정 없음** — ${escapeInline(point.reason)}. ${escapeInline(effects.reason)}`,
      ]
    }
    return [
      `- 관측 효과 점추정: \`${escapeInline(point.value.stage)}\` 완결 쌍 ${point.value.completePairs}건에서 ` +
        `${point.value.estimate} (실행 view의 \`observed_effect\`). **${escapeInline(effects.reason)}** — ` +
        "구간 없는 점추정이므로 개선·악화·무변화 모두의 근거로 읽지 않는다.",
      compositionLine(point.value.composition),
    ]
  }
  return [
    "- 관측 효과 추정 (점추정은 구간과 함께만 읽는다):",
    ...effects.value.map(
      (effect) =>
        `  - \`${escapeInline(effect.stage)}\` · ${escapeInline(effect.read)}: ${effect.estimate} ` +
        `(${percent(effect.interval.level)}% CI ${effect.interval.low}–${effect.interval.high})`,
    ),
  ]
}

function compositionLine(composition: Reported<PairComposition>): string {
  if (composition.status === "absent") {
    return `  - 이 완결 쌍의 구성: **측정 없음** — ${escapeInline(composition.reason)}`
  }
  const value = composition.value
  return (
    `  - 이 완결 쌍 ${value.completePairs}건의 구성(이 표가 아래 사례별 행에서 셈): ` +
    `한 arm 이상이 endpoint 실패로 \`false\` 채점된 쌍 ${value.withEndpointFailure}건, ` +
    `두 arm 모두 verifier 결과가 없는 쌍 ${value.withoutVerifierValue}건. ` +
    "endpoint 실패의 `false`는 에이전트가 낸 결과(시간·예산 초과, 거부되었거나 없는 답)이며 verifier가 판정한 값이 아니다. " +
    `verifier가 직접 낸 값은 ${value.completePairs * 2}개 arm 중 ${value.verifierObservedValues}개이고, ` +
    `그중 통과(\`true\`)는 ${value.verifierObservedPasses}개다.`
  )
}

/** `0.95` is reported as `95%`; the rounding keeps binary floating point off the slide. */
function percent(level: number): string {
  return String(Number((level * 100).toFixed(6)))
}

/** The limits the docs record, restated where the numbers are, not only where the docs are. */
function caveatSection(table: RunSummaryTable): readonly string[] {
  const authority = table.verdict
  // Derived, not asserted: if the screening contract ever widened, a hardcoded sentence
  // would keep promising a limit the run no longer carries.
  const screening =
    authority.humanReview === "required" &&
    !authority.mergeAuthorized &&
    !authority.revertAuthorized
      ? "- 이 경로는 **선별(screening) 전용**이다. 이 run의 봉인된 보고서도 " +
        `\`human_review: ${authority.humanReview}\`를 요구하고 \`merge_authorized\`·\`revert_authorized\`는 ` +
        "모두 거짓이다. goppi는 병합·배포 승인·런타임 차단의 주체가 아니다."
      : "- **이 run의 권한 값이 선별 전용 계약과 다르다**: " +
        `\`human_review: ${authority.humanReview}\` · \`merge_authorized: ${authority.mergeAuthorized}\` · ` +
        `\`revert_authorized: ${authority.revertAuthorized}\`. 이 표를 승인 근거로 읽지 말 것.`
  return [
    "## 먼저 읽을 것 — 이 표가 주장하지 않는 것",
    "",
    screening,
    "- `screened / indeterminate / rejected`는 발표의 PASS/FAIL/HOLD와 자동으로 대응하지 않는다.",
    ...provenanceLines(table.provenance),
    "- 개선 주장은 하지 않는다.",
    `- 비용 수치는 **${costBasis(table.cost.source)}**이며 공급자 청구서가 아니다.`,
    ...table.limitations.map((limitation) => `- 실행이 기록한 한계: ${limitation}`),
  ]
}

const SOURCE_KIND_LABEL: Readonly<Record<SourceKind, string>> = {
  git_pr: "커밋 이력",
  manual: "직접 작성",
  synthetic: "합성",
}

/**
 * One line per source kind and verifier id, stating what those two sealed labels say and no
 * more. No line calls a grader independent of the patch, because nothing in the run checks that.
 */
function provenanceLines(provenance: RunSummaryTable["provenance"]): readonly string[] {
  return [
    `- 사례와 채점기의 출처 (승인 evalset ${code(provenance.evalsetId)} · 분류 ` +
      `${code(provenance.classification)} · 승인 evalset 전체 사례 ${provenance.cases}건의 봉인된 표식):`,
    ...provenance.groups.map(provenanceGroupLine),
    provenance.boundBy === "evidence_digest"
      ? "  - 이 evalset의 digest는 평가된 각 단계의 채점기 증거가 가리키는 evalset digest와 같다."
      : "  - 이 run에는 평가된 단계가 없어 대조할 채점기 증거가 없다. 그래서 이 evalset은 계획의 승인 " +
        "receipt로만 이 run에 묶여 있다.",
  ]
}

function provenanceGroupLine(group: ProvenanceGroup): string {
  const label = code(COMPANION_TEST_VERIFIER_PREFIX)
  const subject =
    `  - ${code(group.sourceKind)}(${SOURCE_KIND_LABEL[group.sourceKind]}) 사례 ${group.cases}건` +
    `(이 run이 측정한 사례 ${group.measuredCases}건), 채점기 ${code(group.verifierId)}: `
  switch (group.grader) {
    case "companion_test":
      return (
        `${subject}출처 종류가 \`git_pr\`이고 채점기 id가 ${label}로 시작하는 표식이 붙어 있어, ` +
        "사례의 커밋과 같은 커밋에서 온 동반 테스트로 취급한다. **채점기는 패치와 독립이 아니며**, " +
        "사례가 저장소 자신의 커밋 이력이면 `held_out`에도 독립성이 없다."
      )
    case "not_companion_test":
      return (
        `${subject}출처 종류가 \`git_pr\`가 아니고 동반 테스트 표식(${label})이 없다. ` +
        "채점기가 패치와 독립인지는 이 표가 검증하지 않는다."
      )
    case "unknown":
      return (
        `${subject}**출처를 알 수 없다** — ` +
        (group.sourceKind === "git_pr"
          ? `출처 종류는 \`git_pr\`이지만 채점기에 동반 테스트 표식(${label})이 없다. `
          : `채점기에 동반 테스트 표식(${label})이 있지만 출처 종류가 \`git_pr\`가 아니다. `) +
        "이 표는 채점기가 사례와 같은 커밋에서 왔는지도, 패치와 독립인지도 주장하지 않는다."
      )
  }
}

function stageSection(table: RunSummaryTable): readonly string[] {
  const header = ["## 단계", ""]
  if (table.stages.length === 0) {
    return [...header, "**단계 없음** — 이 run은 어떤 단계 산출물도 봉인하지 않았다."]
  }
  return [
    ...header,
    "| 단계 | 분할 | 상태 | 분류 | 사유 | 측정 receipt | 결정 | 채점기 증거 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...table.stages.map(
      (row) =>
        `| ${row.stage} | ${row.partition} | ${row.status} | ${row.classification} | ${formatList(row.reasonCodes)} | ${formatCodeReported(row.measurementReceipt)} | ${formatCodeReported(row.decision)} | ${formatCodeReported(row.evidence)} |`,
    ),
  ]
}

function digestSection(table: RunSummaryTable): readonly string[] {
  return [
    "## 봉인된 값",
    "",
    "| 항목 | 값 |",
    "| --- | --- |",
    ...table.digests.map(
      (row) => `| ${escapeCell(row.label)} | ${formatCodeReported(row.value)} |`,
    ),
  ]
}

function policySection(table: RunSummaryTable): readonly string[] {
  return [
    "## 선언된 정책값",
    "",
    "봉인 계획이 선언한 값이다. 실행이 관측한 값이 아니다.",
    "",
    "| 항목 | 값 |",
    "| --- | --- |",
    ...table.policy.map((row) => `| ${escapeCell(row.label)} | ${formatCodeReported(row.value)} |`),
  ]
}

function caseSection(table: RunSummaryTable): readonly string[] {
  const header = ["## 사례별 결과", ""]
  // The planned case count as the run accounts for it. The earlier text claimed the number
  // lived only in the sealed execution attestation and was unreadable here; it is in
  // `report.counts.unique_cases`, which carries either the number or the product's own
  // reason for not having measured it.
  const planned = `계획 사례 수: ${formatReported(table.caseScope.plannedCases, String)}`
  if (table.cases.status === "absent") {
    return [
      ...header,
      `**측정 없음** — ${escapeInline(table.cases.reason)}`,
      "",
      "사례별 행이 없다는 것은 모든 사례가 통과했다는 뜻이 아니라, 판정의 근거가 봉인되지 않았다는 뜻이다.",
      "",
      `- ${planned}`,
      "",
      table.attemptedCaseIds.length === 0
        ? `저장된 ${table.source.backend === "native" ? "네이티브 프로세스" : "Docker"} 관측이 다룬 사례도 없다.`
        : `저장된 ${table.source.backend === "native" ? "네이티브 프로세스" : "Docker"} 관측이 다룬 서로 다른 사례 ${table.attemptedCaseIds.length}건: ${table.attemptedCaseIds
            .map(code)
            .join(", ")}. 이것은 시도 기록이며 판정이 아니다.`,
    ]
  }
  const rows = table.cases.value
  return [
    ...header,
    `봉인된 실행 attestation이 나열하는 단계별 행 ${rows.length}개` +
      `(고유 사례 ${new Set(rows.map((row) => row.caseId)).size}건).`,
    ...(table.pairCounts.status === "measured"
      ? pairCountLines(table.pairCounts.value, table.caseScope.sealedRepeats)
      : [`쌍 집계: **측정 없음** — ${escapeInline(table.pairCounts.reason)}`]),
    "",
    `- ${planned}`,
    ...repeatScopeLines(table.caseScope, table.source.backend === "native"),
    "- 쌍 판정은 제품 규칙을 따르며 두 arm에 똑같이 적용된다(`src/measurement/planned-disposition.ts`). " +
      "endpoint 실패(`agent_timeout`·`agent_budget`·`agent_answer`)는 에이전트가 낸 결과로 보아 결측이 아니라 그 arm의 " +
      "`false`로 채점되어 쌍에 들어가고, `infra`·`verifier_infra` 등은 결측이다. 전송 실패(`agent_transport`)는 " +
      "네트워크 탓이므로 `infra` 결측으로 센다.",
    "- `agent_answer`는 에이전트가 낸 답이 답안 계약을 어겨 verifier가 채점 전에 거부했거나(거부 사유를 함께 적는다), " +
      "runner가 출력 토큰을 보고한 턴을 스스로 마쳤는데 답이 없었거나(`no_answer`), 답이 너무 커서 goppi가 " +
      "verifier에 보내지 않았거나(`answer_byte_limit`), conformance runner의 답 바이트가 UTF-8이 아니거나" +
      "(`answer_not_utf8`), 고정 conformance runner가 후보 코드를 시작한 뒤 그 코드가 고른 종료로 끝난" +
      "(`candidate_code_failed`) 단위다. verifier가 채점한 `false`가 아니다. " +
      "verifier 자체의 실패와 알 수 없는 사유는 `verifier_infra` 결측으로 남고, verifier가 준 사유를 함께 적는다. " +
      "이 규칙은 verifier를 패치와 독립으로 만들지 않는다.",
    `- 제품의 처분 규칙(\`src/application/live-execution/paired-execution.ts\`)은 ${table.source.backend === "native" ? "프로세스" : "컨테이너"} timeout을 ` +
      `\`agent_timeout\`으로, ${table.source.backend === "native" ? "프로세스" : "컨테이너"} 출력 한도 종료(\`output_limit\`)와 단계 한도 중단을 \`agent_budget\`으로 ` +
      `기록한다. 그래서 아래 ${table.source.backend === "native" ? "프로세스" : "컨테이너"} 시도 표의 \`output_limit\`은 \`agent_budget\` 쪽에 들어간다. 이 표가 두 집계를 ` +
      "단위별로 대조하지는 않았다.",
    "",
    "| 사례 | 단계 | 분할 | baseline | candidate | 쌍 | 결측 사유 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map(
      (row) =>
        `| ${code(row.caseId)} | ${row.stage} | ${row.partition} | ${formatOutcome(row.baseline, row.scoring.baseline)} | ${formatOutcome(row.candidate, row.scoring.candidate)} | ${row.pair === "paired" ? "성립" : "결측"} | ${row.missingReason === null ? "해당 없음" : escapeCell(row.missingReason)} |`,
    ),
  ]
}

/**
 * The complete and missing pair counts come from the measurement receipt. The rows below are
 * read again only to check them; when the two disagree the page says so and prints both,
 * because picking one would hide which of the two readers is wrong.
 */
function pairCountLines(
  counts: readonly PairCountRow[],
  repeats: Reported<number>,
): readonly string[] {
  const sealed = counts.reduce(
    (total, row) => ({
      planned: total.planned + row.sealed.plannedPrimaryPairs,
      complete: total.complete + row.sealed.primaryCompletePairs,
      all: total.all + row.sealed.allCompletePairs,
    }),
    { planned: 0, complete: 0, all: 0 },
  )
  const rows = counts.reduce(
    (total, row) => ({
      total: total.total + row.rows.total,
      paired: total.paired + row.rows.paired,
    }),
    { total: 0, paired: 0 },
  )
  const allRepeats =
    repeats.status === "measured" && repeats.value > 1
      ? ` 모든 repeat을 합친 완결 쌍은 ${sealed.all}건이다.`
      : ""
  const unitNote =
    "결측 쌍 수는 아래 결측 절의 결측 단위 수와 다른 단위다. 결측 단위는 모든 repeat의 arm 하나하나를 센다."
  if (counts.every((row) => row.agrees)) {
    return [
      `측정 receipt가 봉인한 주 추론 repeat 집계: 쌍이 성립한 단계별 행 ${sealed.complete}개, ` +
        `결측 ${sealed.planned - sealed.complete}개 (계획 쌍 ${sealed.planned}건).${allRepeats} ` +
        `아래 행을 다시 읽어도 성립 ${rows.paired}건, 결측 ${rows.total - rows.paired}건으로 같다.`,
      "",
      unitNote,
    ]
  }
  return [
    "**측정 receipt의 봉인 집계와 이 표가 행에서 읽은 값이 다르다.** 어느 한쪽을 고르지 않고 둘 다 적는다.",
    "",
    ...counts.map(
      (row) =>
        `- \`${row.stage}\`: 봉인 집계 — 계획 쌍 ${row.sealed.plannedPrimaryPairs}건, 성립 ` +
        `${row.sealed.primaryCompletePairs}건, 결측 ${row.sealed.plannedPrimaryPairs - row.sealed.primaryCompletePairs}건 ` +
        `(모든 repeat 완결 쌍 ${row.sealed.allCompletePairs}건) · 이 표의 행 — 사례 ${row.rows.total}건, 성립 ` +
        `${row.rows.paired}건, 결측 ${row.rows.total - row.rows.paired}건` +
        (row.agrees ? " (일치)" : " (**불일치**)"),
    ),
    "",
    unitNote,
  ]
}

/**
 * Which repeat the rows below belong to. The measurement receipt pins its two evidence
 * digests to `repeats[0]` (`src/measurement/receipts.ts:359`), so these are the primary
 * inference repeat's cases while the container-attempt table lists every repeat's attempts.
 * Without this the reader meets N case rows above N × repeats attempt rows and no reason.
 */
function repeatScopeLines(scope: RunSummaryTable["caseScope"], native: boolean): readonly string[] {
  const lines = [
    `- 이 표는 **주 추론 repeat (색인 ${scope.primaryInferenceRepeatIndex}) 기준**이다. ` +
      "판정에 쓰이는 repeat이며, 실행이 남긴 유일한 repeat이라는 뜻은 아니다.",
    `- 봉인된 repeat 수: ${formatReported(scope.sealedRepeats, (value) => `${value}회`)}`,
  ]
  if (scope.sealedRepeats.status === "measured" && scope.sealedRepeats.value > 1) {
    lines.push(
      `- 나머지 repeat ${scope.sealedRepeats.value - 1}회의 사례별 결과는 이 표에 없다. ` +
        "측정 receipt의 `repeats[]`가 그 증거 digest를 봉인하고 있으나, 이 표는 주 추론 repeat만 읽는다. " +
        `아래 ${native ? "프로세스" : "컨테이너"} 시도 표는 모든 repeat의 시도를 포함하므로 시도 수가 사례 수의 배수로 보인다.`,
    )
  }
  return lines
}

function missingSection(table: RunSummaryTable): readonly string[] {
  const lines = ["## 결측과 endpoint 실패", ""]
  if (table.missing.sealed.status === "absent") {
    lines.push(`- 봉인된 결측 집계: **측정 없음** — ${escapeInline(table.missing.sealed.reason)}`)
  } else {
    const units = table.missing.sealed.value
    lines.push(
      `- 봉인된 결측 단위: ${units.total} (baseline ${units.baseline}, candidate ${units.candidate})`,
      `  - 사유별: infra ${units.by_reason.infra} · verifier_infra ${units.by_reason.verifier_infra} · exhausted_retries ${units.by_reason.exhausted_retries} · not_started ${units.by_reason.not_started}`,
    )
  }
  lines.push(
    `- 전송 단계 실패(agent_transport) 시도: ${table.missing.transportFailures}건. ` +
      "저장된 시도 기록의 unknown_cost로 센 값이며(여러 repeat이면 모든 repeat 포함), " +
      "이 단위는 네트워크가 결정했으므로 어느 arm에도 `false`로 채점하지 않고 infra 결측으로 셌다.",
  )
  if (table.missing.providerOutages > 0) {
    lines.push(
      `- 공급자 연결 중단 시도: ${table.missing.providerOutages}건. 시도가 이미 청구된 뒤 공급자 ` +
        "연결이 끊겨 끝난 경우이며, 저장된 시도 기록의 provider_outage로 센 값이다. 중단 전까지의 비용만 측정됐고 " +
        "모델 턴 증거가 없으므로 채점하지 않고 infra 결측으로 셌다. 위 전송 단계 실패와 함께, infra " +
        "결측 중 네트워크가 결정한 몫이다.",
    )
  }
  if (table.missing.resumeReplays > 0) {
    lines.push(
      `- 재개로 잃은 단위: ${table.missing.resumeReplays}건. 이 run은 중단 뒤 재개됐고, 중단 전에 저장된 ` +
        "runner 시도 중 답이 저장되지 않은 이 시도들은 무엇으로 끝났든(완료·단계 한도·비용 초과) infra 결측으로 " +
        "다시 기록됐다. 위 infra 결측에 포함되며 인프라 장애가 아니다. 저장된 timeout·출력 한도는 채점된 채로 " +
        "남으므로 재개된 단위는 중립적인 표본이 아니다.",
    )
  }
  if (table.missing.endpointFailures.status === "absent") {
    lines.push(
      `- endpoint 실패: **측정 없음** — ${escapeInline(table.missing.endpointFailures.reason)}`,
    )
  } else {
    const failures = table.missing.endpointFailures.value
    lines.push(
      `- endpoint 실패: ${failures.total} (baseline ${failures.baseline}, candidate ${failures.candidate})`,
      `  - 사유별: agent_timeout ${failures.by_reason.agent_timeout} · agent_budget ${failures.by_reason.agent_budget} · agent_answer ${failures.by_reason.agent_answer ?? 0}`,
      "  - endpoint 실패는 결측 단위가 아니다. 제품은 그 arm을 `false`로 채점해 쌍에 넣는다" +
        "(`src/measurement/paired.ts`). 사례별 표에는 `채점 false (verifier unknown — …, endpoint 실패)`로 적었다.",
      "  - `agent_answer`는 답안 거부나 무답으로 에이전트에 귀속한 실패다. 사례별 표에는 " +
        "`채점 false (verifier indeterminate — agent_answer: <거부 사유>, endpoint 실패)`처럼 사유를 함께 적었다. " +
        "`no_answer`는 `verifier unknown — agent_answer: no_answer`로 적으며 그 단위에는 verifier가 실행되지 않았다. " +
        "runner나 verifier 요청 사전 검사가 기록한 `answer_byte_limit`도 verifier 실행 없이 " +
        "`verifier unknown — agent_answer: answer_byte_limit`로 적는다. " +
        "답 바이트가 UTF-8이 아닌 conformance 답도 verifier 실행 없이 " +
        "`verifier unknown — agent_answer: answer_not_utf8`로 적는다. " +
        "후보 코드가 시작한 뒤 실패한 conformance runner도 verifier 실행 없이 " +
        "`verifier unknown — agent_answer: candidate_code_failed`로 적는다. " +
        "Docker에서 표지 뒤 OOM 보고로 끝난 runner는 `agent_budget`에 들어간다.",
    )
  }
  if (table.missing.perCase.length > 0) {
    lines.push(
      "",
      "아래 표는 주 추론 repeat에서 결측인 쌍이다. 위 결측 단위 수는 모든 repeat의 arm 단위를 세므로 행 수와 같지 않다.",
      "",
      "| 결측 사례 | 단계 | 사유 |",
      "| --- | --- | --- |",
      ...table.missing.perCase.map(
        (row) => `| ${code(row.caseId)} | ${row.stage} | ${escapeCell(row.reason)} |`,
      ),
    )
  }
  return lines
}

function runnerBottleneckSection(table: RunSummaryTable): readonly string[] {
  const lines = [
    "## Runner 실행 병목 관측",
    "",
    "분모는 해당 arm에 저장된 runner 시도 수다. 단계·repeat를 모두 포함하며 고유 사례 수나 성공률이 아니다. Verifier 시도는 제외한다.",
    "소요 합계는 시간이 관측된 시도만 더한 값이다. 전체 경과 시간·모델 사고 시간과 다르며, 통신 대기와 미관측 시간은 포함하지 않는다.",
    "",
    "| arm | 프로세스 종료 사유 | 관측 시도 / arm 전체 | 소요 합계 (시간 관측 범위) | 다음 확인 |",
    "| --- | --- | --- | --- | --- |",
  ]
  for (const arm of ["baseline", "candidate"]) {
    const attempts = table.attempts.rows.filter(
      (row) => row.operation === "runner" && row.variant === arm,
    )
    if (attempts.length === 0) {
      lines.push(
        `| ${arm} | 관측 없음 | 측정 없음 | 측정 없음 | 저장된 runner 관측이 없어 판단할 수 없음 |`,
      )
      continue
    }
    for (const reason of [...new Set(attempts.map((row) => row.terminationReason))].sort()) {
      const group = attempts.filter((row) => row.terminationReason === reason)
      const durations = group.flatMap((row) =>
        row.durationMs.status === "measured" ? [row.durationMs.value] : [],
      )
      const duration =
        durations.length === 0
          ? `측정 없음 (0/${group.length})`
          : `${formatReported(checkedSum(durations), (value) => `${value} ms`)} (${durations.length}/${group.length} 관측)`
      lines.push(
        `| ${arm} | ${escapeCell(reason)} | ${group.length}/${attempts.length} | ${duration} | ${runnerNextCheck(reason)} |`,
      )
    }
  }
  return lines
}

function runnerNextCheck(reason: string): string {
  switch (reason) {
    case "completed":
      return "프로세스 종료는 과제 성공이 아님 — 사례별 판정 확인"
    case "timeout":
      return "시간 소모 단계는 미계측 — 턴·도구별 소요 관측 필요"
    case "output_limit":
      return "수집 출력의 종류·바이트 분포 확인 필요 — 모델 문맥 크기와 별개"
    case "oom":
      return "메모리 한도와 사용량 확인 필요"
    default:
      return "아래 시도 행과 사례 판정의 종료·결측 상세 확인"
  }
}

function attemptSection(table: RunSummaryTable): readonly string[] {
  const rows = table.attempts.rows
  const native = table.source.backend === "native"
  const heading = native ? "## 네이티브 프로세스 시도" : "## 컨테이너 시도"
  if (rows.length === 0) {
    return [
      heading,
      "",
      `**관측 없음** — 이 run에는 저장된 ${native ? "네이티브 프로세스" : "Docker"} 관측이 없다. 시도가 없었다는 뜻이 아니라 ` +
        "관측이 저장되지 않았다는 뜻이다.",
    ]
  }
  return [
    heading,
    "",
    `${native ? "네이티브 실행기가" : "Docker가"} 관측한 시도 ${rows.length}건. 종료 사유: ${table.attempts.terminationReasons
      .map((item) => `${item.reason} ${item.count}`)
      .join(" · ")}.`,
    "",
    `이 표는 ${native ? "프로세스가" : "컨테이너가"} 어떻게 끝났는지를 말한다. 채점 단위의 결측·endpoint 실패 집계와 같은 값이 아니다.`,
    "",
    "| 사례 | 단계 | arm | 작업 | repeat | 종료 | exit | 소요 | usage |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map(
      (row) =>
        `| ${code(row.caseId)} | ${row.stage} | ${row.variant} | ${row.operation} | ${formatReported(row.repeatIndex, String)} | ${row.terminationReason} | ${formatReported(row.exitCode, String)} | ${formatReported(row.durationMs, (value) => `${value} ms`)} | ${formatReported(row.usage, formatAttemptUsage)} |`,
    ),
  ]
}

function formatAttemptUsage(usage: AttemptUsage): string {
  const cache =
    usage.cacheTokens === undefined
      ? ""
      : ` / cache read ${usage.cacheTokens.read} / cache write ${usage.cacheTokens.write}`
  return `in ${usage.inputTokens} / out ${usage.outputTokens}${cache} / ${money(usage.costUsd)}`
}

function runnerCacheLines(table: RunSummaryTable): readonly string[] {
  const runners = table.attempts.rows.filter((row) => row.operation === "runner")
  const observed = runners.flatMap((row) =>
    row.usage.status === "measured" && row.usage.value.cacheTokens !== undefined
      ? [row.usage.value.cacheTokens]
      : [],
  )
  return [
    observed.length === 0
      ? "- Runner 캐시 토큰: **측정 없음** — 저장된 캐시 사용량이 없다"
      : `- Runner 캐시 토큰 관측 부분합 (Pi 보고값): 읽기 ${formatReported(checkedSum(observed.map((value) => value.read)), String)} / 쓰기 ${formatReported(checkedSum(observed.map((value) => value.write)), String)}`,
    runners.length === 0
      ? "- 캐시 관측 범위: 저장된 runner 관측이 없다"
      : `- 캐시 관측 범위: ${observed.length}/${runners.length} runner 시도 (단계·repeat 포함; verifier 제외)`,
    "- 캐시 값은 Pi의 cacheRead/cacheWrite를 보존한 값이다. 중단·오류로 usage를 보고하지 못한 메시지는 포함하지 않으며, 시도별 관측 범위가 모두 채워져도 전체 청구량이나 절감률을 뜻하지 않는다.",
  ]
}

function costBasis(source: PiCostSource | undefined): string {
  if (source === "user_declared_token_prices")
    return "사용자가 계획에 적은 토큰 가격과 토큰 수로 계산한 추정치"
  return source === "provider_reported"
    ? "공급자가 응답마다 알린 비용의 합계"
    : "Pi가 자체 내장 가격표와 토큰 수로 계산한 추정치"
}

function costSection(table: RunSummaryTable): readonly string[] {
  const cost = table.cost
  const coverage = summarizeCostCoverage(
    table.attempts.rows.map((row) => ({
      operation: row.operation,
      hasUsage: row.usage.status === "measured",
      terminationReason: row.terminationReason,
      exitCode: row.exitCode.status === "measured" ? row.exitCode.value : null,
      providerOutage: row.providerOutage === true,
    })),
  )
  // Verifier attempts are in the coverage only when a stored verifier observation carried usage.
  const verifiersCovered = cost.verifierAttemptsWithUsage > 0
  const uncoveredRunners = cost.runnerAttempts - cost.runnerAttemptsWithUsage
  const uncoveredVerifiers = verifiersCovered
    ? cost.verifierAttempts - cost.verifierAttemptsWithUsage
    : 0
  const lines = [
    "## 비용",
    "",
    `아래 금액은 **${costBasis(cost.source)}**다. 공급자 청구서도, 실제 결제액도 아니다.`,
    "",
    `- Pi 추정 비용: ${formatReported(cost.piReportedEstimateUsd, money)}`,
    `- 입력 토큰: ${formatReported(cost.inputTokens, String)}`,
    `- 출력 토큰: ${formatReported(cost.outputTokens, String)}`,
    ...runnerCacheLines(table),
    `- 추정 범위: 관측된 runner 시도 ${cost.runnerAttempts}건 중 ${cost.runnerAttemptsWithUsage}건이 usage를 보고했다` +
      (cost.verifierAttempts === 0
        ? ""
        : verifiersCovered
          ? `. verifier 시도 ${cost.verifierAttempts}건 중 ${cost.verifierAttemptsWithUsage}건의 저장된 관측에 ` +
            "usage가 있어, verifier 시도도 범위에 넣고 그 usage를 위 합계에 더했다"
          : `. verifier 시도 ${cost.verifierAttempts}건은 저장된 관측 어느 것에도 usage가 없어 합계와 범위에 넣지 않았다`),
  ]
  if (
    cost.piReportedEstimateUsd.status === "measured" &&
    uncoveredRunners + uncoveredVerifiers > 0
  ) {
    lines.push(
      (verifiersCovered
        ? `- usage를 보고하지 않은 시도가 ${uncoveredRunners + uncoveredVerifiers}건(runner ${uncoveredRunners}건 · verifier ${uncoveredVerifiers}건) 있으므로 `
        : `- usage를 보고하지 않은 runner 시도가 ${uncoveredRunners}건 있으므로 `) +
        "위 금액은 보고된 사용량에 근거한 Pi 추정 **하한**이며 전체 추정 비용이 아니다.",
    )
  }
  if (cost.piReportedEstimateUsd.status === "measured" && coverage.partialUsageAttempts > 0) {
    lines.push(
      `- ${coverage.partialUsageAttempts}건은 종료 상태상 usage가 일부일 수 있으므로 Pi 추정 **하한**으로만 표시한다.`,
    )
  }
  if (!coverage.lowerBound && (cost.runnerAttempts > 0 || verifiersCovered)) {
    lines.push(
      `- 저장된 ${verifiersCovered ? "runner·verifier" : "runner"} 시도가 모두 usage를 보고했다. ` +
        "이 사실만으로 보고되지 않은 메시지까지 포함한 전체 청구량이 확인되는 것은 아니다.",
    )
  }
  if (cost.transportFailures > 0) {
    lines.push(
      `- 그중 ${cost.transportFailures}건은 전송 단계 실패(agent_transport)다. 공급자 요청이 ` +
        "청구 가능한 응답에 닿지 못했으므로 비용은 미상이고 하한은 0이다. 0이 측정값이라는 뜻이 아니다.",
    )
  }
  return lines
}

function downtimeSection(table: RunSummaryTable): readonly string[] {
  if (table.downtime.waits === 0) {
    return [
      "## 연결 대기",
      "",
      "이 run은 공급자 엔드포인트를 기다린 적이 없다. 저장된 연결 대기 기록이 0건이다.",
    ]
  }
  const exhausted = table.downtime.rows.filter((row) => row.outcome === "budget_exhausted").length
  const interrupted = table.downtime.rows.filter((row) => row.outcome === "waiting").length
  return [
    "## 연결 대기",
    "",
    `전송 단계 실패 뒤 엔드포인트가 다시 응답하기를 기다린 시간이다. 시도 기록만으로는 설명되지 않는 ` +
      `벽시계 시간이 여기에 있다. 대기 ${table.downtime.waits}건, 합계 ${table.downtime.totalSeconds}초` +
      (exhausted === 0
        ? ""
        : `, 그중 ${exhausted}건은 예산을 다 쓰고도 연결되지 않아 run을 닫았다`) +
      (interrupted === 0
        ? "."
        : `. ${interrupted}건(결과 \`waiting\`)은 대기가 끝나기 전에 run이 중단되어 마지막 probe까지만 기록됐다.`),
    "",
    "| 시도 | 시작 | 대기 | probe | 결과 |",
    "| --- | --- | --- | --- | --- |",
    ...table.downtime.rows.map(
      (row) =>
        `| ${code(row.attemptId)} | ${escapeCell(row.startedAt)} | ${row.waitedSeconds} s | ${row.probes} | ${row.outcome} |`,
    ),
  ]
}

function provenanceSection(table: RunSummaryTable): readonly string[] {
  return [
    "## 출처",
    "",
    "이 표의 모든 값은 아래 프로젝트에 저장된 이 run 자신의 산출물에서 읽었다. 추정·보정·재계산은 없다.",
    "",
    `- 프로젝트: ${code(table.source.projectRoot)}`,
    `- 실행 별칭: ${code(table.source.alias)}`,
    `- 표 생성: ${escapeInline(table.source.generatedAt)}`,
    "",
    "이 도구가 직접 읽은 산출물:",
    "",
    ...table.source.readPaths.map((path) => `- ${code(path)}`),
    "",
    "이 밖에 제품 로더가 검사 과정에서 내부적으로 더 읽는다: 로컬 무결성 키, " +
      "저장된 제안, `.goppi/config.json`, 측정 receipt, 주 추론 repeat이 아닌 repeat의 증거 번들, " +
      "지원되는 격리 실행의 준비·생산·채점 checkpoint와 관측 영수증. " +
      "표에 실린 값은 위 목록에서만 왔다.",
  ]
}

function formatOutcome(cell: OutcomeCell, score: ArmScore): string {
  if (score.kind === "endpoint_failure") {
    // The verifier's own cell stays visible: the `false` is the product's score, not its value.
    const raw = cell.kind === "unknown" || cell.kind === "indeterminate" ? cell.kind : "값 없음"
    return `채점 \`false\` (verifier ${raw} — ${escapeCell(withDetail(score.reason, score.detail))}, endpoint 실패)`
  }
  switch (cell.kind) {
    case "binary":
      return cell.value ? "`true`" : "`false`"
    case "scalar":
      return `\`${cell.value}\``
    case "unknown":
      return `unknown — ${escapeCell(withDetail(cell.reason, cell.detail))}`
    case "indeterminate":
      return `indeterminate — ${escapeCell(withDetail(cell.reason, cell.detail))}`
    case "absent":
      return "결과 없음"
  }
}

function formatReported<T extends number | AttemptUsage>(
  value: Reported<T>,
  render: (value: T) => string,
): string {
  return value.status === "measured"
    ? render(value.value)
    : `**측정 없음** — ${escapeCell(value.reason)}`
}

function formatCodeReported(value: Reported<string>): string {
  return value.status === "measured"
    ? code(value.value)
    : `**측정 없음** — ${escapeCell(value.reason)}`
}

/**
 * Binary floating point makes a summed estimate print as `0.10594002500000001`. The exact
 * summand stays in the JSON artifact; the Markdown rounds and says that it rounds, because
 * a presenter reading trailing noise aloud implies a precision the estimate never had.
 */
function money(value: number): string {
  return `$${value.toFixed(6)} (반올림; 정확한 값은 JSON 산출물)`
}

function code(value: string): string {
  const text = value.replace(/[\r\n]+/gu, " ").replaceAll("|", "\\|")
  let longest = 0
  for (const match of text.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length)
  const fence = "`".repeat(longest + 1)
  const padding = /^[` ]|[` ]$/u.test(text) ? " " : ""
  return `${fence}${padding}${text}${padding}${fence}`
}

function formatList(values: readonly string[]): string {
  return values.length === 0 ? "없음" : values.map(escapeCell).join(", ")
}

/** External data must not become HTML or Markdown instructions. */
function escapeCell(value: string): string {
  return escapeInline(value).replaceAll("|", "\\|")
}

function escapeInline(value: string): string {
  return value
    .replace(/[\r\n]+/gu, " ")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\\", "\\\\")
    .replace(/([`*~[\]{}#!])/gu, "\\$1")
    .replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, (run) => run.replaceAll("_", "\\_"))
    .replace(/\b(?:https?|ftp):/giu, (protocol) => protocol.replace(":", "\\:"))
    .replace(/\bwww\./giu, (prefix) => prefix.replace(".", "\\."))
}
