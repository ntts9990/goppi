/**
 * Builds the "same-condition retest" presentation page (roadmap D5) over two completed
 * synthetic scenario runs, and renders it.
 *
 * This module performs no IO. Every value it prints arrives in {@link SameConditionInput},
 * whose two halves are the D4 loader's own {@link RunSummarySource} and the D4 table built
 * from it, so nothing here re-derives a verdict, a count or an effect. The page reshapes
 * two D4 tables into the four questions a presenter has to answer in order — same
 * conditions, declared criteria, candidate, verdict — and adds no number of its own.
 *
 * The rules it obeys, stated here because the page is about evidence and will be read as
 * evidence:
 *
 * - **Criteria before result.** The declared criteria are section 2 and the verdict is
 *   section 4, in that order, with the sealing chain printed between them. A reader must be
 *   able to see that the thresholds were fixed by a digest the run references, not chosen
 *   after the numbers arrived.
 * - **What the page says is shared must be shared.** Every "same condition" row is read from
 *   both runs' sealed plans and compared. One that differs is a refusal naming the row, not
 *   a footnote, because a page titled "same conditions" over runs that did not share them
 *   is false.
 * - **What differs by construction is printed as differing**, in its own table, so the
 *   reader is never invited to think the two runs were the same run.
 * - **No verdict vocabulary is translated.** `screened`, `indeterminate` and `rejected` are
 *   printed as the product wrote them. The page maps them to nothing, and reprints the run's
 *   own authority fields rather than any sentence about merging or deploying.
 * - **Both directions or neither.** The page requires exactly two runs. One example alone
 *   reads as a tool that only ever confirms improvements.
 * - **Synthetic, and said first.** The scenarios are generated arithmetic fixtures built to
 *   exercise the pipeline. The page opens by saying so and by disclaiming any improvement
 *   claim for any product, before any number appears.
 */

import { isLocalNativeCyclePlan } from "../../src/application/live-execution/local-plan.js"
import type { RunSummarySource, RunSummaryTable } from "../run-summary-table/table.js"
import { SameConditionError } from "./errors.js"
import type { PolicySource, ScenarioRun } from "./scenario.js"

export const PAGE_SCHEMA = "goppi.same_condition_example.v1"

/** The runner profile a shipped synthetic example seals. See {@link assertSynthetic}. */
const SYNTHETIC_RUNNER_PROFILE = "deterministic_node_conformance"

export type SameConditionRunInput = Readonly<{
  /** What this export ran to produce the run, in order. */
  record: ScenarioRun
  source: RunSummarySource
  table: RunSummaryTable
  /** Where the run's full D4 table was written, relative to the page. */
  summaryPath: string
}>

export type SameConditionInput = Readonly<{
  generatedAt: string
  runs: readonly SameConditionRunInput[]
  /** The approval values the driver filled into the shipped template's `TODO` fields. */
  approval: Readonly<{ reviewerId: string; decidedAt: string }>
}>

export type Row = Readonly<{ label: string; value: string }>
export type ComparisonRow = Readonly<{ label: string; values: readonly string[] }>

export type RunFacet = Readonly<{
  scenario: string
  alias: string
  planId: string
  projectRoot: string
  summaryPath: string
}>

export type VerdictFacet = Readonly<{
  scenario: string
  classification: string
  sealedClassification: string
  observedChange: string
  cycleStatus: string
  lifecycleState: string
  qualityExitCode: number
  humanReview: string
  mergeAuthorized: boolean
  revertAuthorized: boolean
  gateReasons: readonly string[]
  stopReasons: readonly string[]
  nextAction: string
  /** Sealed interval evidence; a point estimate is never printed without one beside it. */
  effects: readonly Readonly<{
    stage: string
    read: string
    estimate: number
    level: number
    low: number
    high: number
  }>[]
  /** The run view's own point estimate, printed with its pair count and its missing interval. */
  pointEstimate: Readonly<{ stage: string; completePairs: number; estimate: number }> | null
  pointEstimateAbsence: string | null
  stages: readonly Readonly<{
    stage: string
    partition: string
    status: string
    classification: string
    reasonCodes: readonly string[]
  }>[]
  sealedPairs: readonly Readonly<{
    stage: string
    plannedPrimaryPairs: number
    primaryCompletePairs: number
    allCompletePairs: number
  }>[]
}>

export type SameConditionPage = Readonly<{
  schema: typeof PAGE_SCHEMA
  generatedAt: string
  runs: readonly RunFacet[]
  /** Values both sealed plans declare identically; a difference is a refusal, not a row. */
  sharedConditions: readonly Row[]
  /** Values that differ because the two scenarios are two different candidates. */
  distinctConditions: readonly ComparisonRow[]
  /**
   * True when each run's baseline harness state is the other run's candidate state, so the
   * two runs are the same pair of harnesses with the roles exchanged. Read by comparing the
   * two reservations' sealed snapshot digests; when it does not hold the page says nothing.
   */
  swappedHarnessStates: boolean
  /** The declared criteria, identical across both runs by the same refusal rule. */
  criteria: readonly Row[]
  /**
   * Where each run's declared criteria came from. A run sealed with another scenario's
   * generated policy says so here and on the page, beside the criteria themselves: the page
   * argues that the criteria were fixed before the run, and it cannot make that argument
   * while leaving its own substitution unstated.
   */
  policyProvenance: readonly PolicySource[]
  /** The digests that bind each run to the criteria above. */
  sealingChain: readonly ComparisonRow[]
  /** Where each scenario's commands sit in order, as this export ran them. */
  commands: readonly Readonly<{ scenario: string; argv: readonly string[]; exitCode: number }>[]
  approval: Readonly<{ reviewerId: string; decidedAt: string }>
  verdicts: readonly VerdictFacet[]
  /** The limitations each run recorded, as the run recorded them. */
  limitations: readonly Readonly<{ scenario: string; limitations: readonly string[] }>[]
  /** Everything the D4 loader read, per run, so the page's provenance is enumerable. */
  readPaths: readonly Readonly<{ scenario: string; paths: readonly string[] }>[]
}>

export function buildSameConditionPage(input: SameConditionInput): SameConditionPage {
  const runs = input.runs
  if (runs.length !== 2) {
    throw new SameConditionError(
      `this example needs exactly two completed runs and was given ${runs.length}. Showing one ` +
        "direction alone reads as a tool that only ever confirms improvements, so nothing is written.",
    )
  }
  if (runs[0]?.record.scenario === runs[1]?.record.scenario) {
    throw new SameConditionError(
      `both runs are the \`${runs[0]?.record.scenario}\` scenario. The page contrasts two ` +
        "candidates under one set of criteria, so nothing is written.",
    )
  }
  for (const run of runs) {
    assertSynthetic(run)
    assertCompleted(run)
  }

  const sharedConditions = agreeing(runs, SHARED_CONDITIONS)
  const criteria = agreeing(runs, CRITERIA)
  return {
    schema: PAGE_SCHEMA,
    generatedAt: input.generatedAt,
    runs: runs.map((run) => ({
      scenario: run.record.scenario,
      alias: run.record.alias,
      planId: dockerPlan(run).plan_id,
      projectRoot: run.source.projectRoot,
      summaryPath: run.summaryPath,
    })),
    sharedConditions,
    distinctConditions: comparing(runs, DISTINCT_CONDITIONS),
    swappedHarnessStates: swappedHarnessStates(runs),
    criteria,
    policyProvenance: runs.map((run) => run.record.policySource),
    sealingChain: comparing(runs, SEALING_CHAIN),
    commands: runs.flatMap((run) =>
      run.record.commands.map((command) => ({
        scenario: run.record.scenario,
        argv: command.argv,
        exitCode: command.exitCode,
      })),
    ),
    approval: input.approval,
    verdicts: runs.map(verdictFacet),
    limitations: runs.map((run) => ({
      scenario: run.record.scenario,
      limitations: run.table.limitations,
    })),
    readPaths: runs.map((run) => ({
      scenario: run.record.scenario,
      paths: run.source.readPaths,
    })),
  }
}

/**
 * The page's opening sentence is that these are synthetic scenarios run with no model and
 * no credential. That sentence is true of a conformance-profile plan by construction: the
 * profile pins a Node binary as the runner, forbids a network on both containers and
 * declares no credential environment names. Printed over a plan with a model runner the
 * same sentence would be a lie, so such a run is refused rather than annotated.
 */
function dockerPlan(run: SameConditionRunInput) {
  const plan = run.source.plan
  if (isLocalNativeCyclePlan(plan)) {
    throw new SameConditionError(
      `run "${run.record.alias}" requires a Docker plan for this export; nothing is written.`,
    )
  }
  return plan
}

function assertSynthetic(run: SameConditionRunInput): void {
  const plan = dockerPlan(run)
  const scenario = run.record.scenario
  if (plan.runner.profile !== SYNTHETIC_RUNNER_PROFILE) {
    throw new SameConditionError(
      `run "${run.record.alias}" (${scenario}) seals runner profile \`${plan.runner.profile}\`, ` +
        `not \`${SYNTHETIC_RUNNER_PROFILE}\`. This page states that its runs are synthetic and ` +
        "contacted no model; over a model-driven run that statement would be false, so nothing " +
        "is written.",
    )
  }
  if (plan.runner.network !== "none" || plan.verifier.network !== "none") {
    throw new SameConditionError(
      `run "${run.record.alias}" (${scenario}) seals runner network \`${plan.runner.network}\` ` +
        `and verifier network \`${plan.verifier.network}\`; the page states both are \`none\`, ` +
        "so nothing is written.",
    )
  }
  if (plan.runner.credential_environment_names.length !== 0) {
    throw new SameConditionError(
      `run "${run.record.alias}" (${scenario}) declares ` +
        `${plan.runner.credential_environment_names.length} credential environment name(s); the ` +
        "page states that the example needs no credential, so nothing is written.",
    )
  }
  if (run.record.modelContacted) {
    throw new SameConditionError(
      `sealing the plan for ${scenario} reported \`model_contacted: true\`; the page states that ` +
        "no model was contacted, so nothing is written.",
    )
  }
}

/**
 * A run that sealed no evaluated stage has no verdict the criteria produced, which is the
 * whole of section 4. `goppi report`'s own checks are already inherited through the loader;
 * what is added here is that the page will not render a criteria-and-verdict pair over a run
 * that never reached a measurement.
 */
function assertCompleted(run: SameConditionRunInput): void {
  if (run.table.cases.status !== "measured" || run.table.cases.value.length === 0) {
    const reason =
      run.table.cases.status === "absent" ? run.table.cases.reason : "봉인된 사례 행이 없다"
    throw new SameConditionError(
      `run "${run.record.alias}" (${run.record.scenario}) evaluated no stage: ${reason}. ` +
        "There is no verdict for the declared criteria to have produced, so nothing is written.",
    )
  }
  if (run.source.view.criteria === undefined) {
    throw new SameConditionError(
      `run "${run.record.alias}" (${run.record.scenario}) carries no declared criteria in its run ` +
        "view, so its plan does not declare a primary metric or a minimum meaningful improvement. " +
        "The page cannot show criteria it does not have, so nothing is written.",
    )
  }
}

type Probe = Readonly<{
  label: string
  read: (run: SameConditionRunInput) => string
}>

const SHARED_CONDITIONS: readonly Probe[] = [
  { label: "runner profile", read: (run) => dockerPlan(run).runner.profile },
  { label: "runner 이미지", read: (run) => dockerPlan(run).runner.image_repo_digest },
  { label: "runner 실행 파일", read: (run) => dockerPlan(run).runner.executable },
  { label: "runner network", read: (run) => dockerPlan(run).runner.network },
  {
    label: "runner 자격증명 환경변수",
    read: (run) =>
      dockerPlan(run).runner.credential_environment_names.length === 0
        ? "없음"
        : dockerPlan(run).runner.credential_environment_names.join(", "),
  },
  { label: "verifier 이미지", read: (run) => dockerPlan(run).verifier.image_repo_digest },
  { label: "verifier 실행 파일", read: (run) => dockerPlan(run).verifier.executable },
  { label: "verifier protocol", read: (run) => dockerPlan(run).verifier.protocol },
  { label: "verifier network", read: (run) => dockerPlan(run).verifier.network },
  {
    label: "workload timeout",
    read: (run) => `${dockerPlan(run).resources.workload_timeout_ms} ms`,
  },
  {
    label: "자원 상한",
    read: (run) => {
      const resources = dockerPlan(run).resources
      return (
        `cpu ${resources.cpu_count} · memory ${resources.memory_bytes} B · ` +
        `pids ${resources.pids} · tmpfs ${resources.tmpfs_bytes} B · ` +
        `work tmpfs ${resources.work_tmpfs_bytes} B · 출력 상한 ${resources.output_bytes} B`
      )
    },
  },
  { label: "계획 repeats", read: (run) => String(dockerPlan(run).repeats) },
  { label: "계획 schema", read: (run) => dockerPlan(run).schema },
  { label: "측정 정책 digest", read: (run) => dockerPlan(run).measurement_policy_digest },
  { label: "게이트 정책 digest", read: (run) => dockerPlan(run).gate_policy_digest },
]

const DISTINCT_CONDITIONS: readonly Probe[] = [
  { label: "계획 id", read: (run) => dockerPlan(run).plan_id },
  { label: "봉인 계획 (plan digest)", read: (run) => dockerPlan(run).content_digest },
  { label: "승인 evalset (approved draft)", read: (run) => dockerPlan(run).approved_draft },
  { label: "제안 (proposal)", read: (run) => dockerPlan(run).proposal },
  {
    label: "baseline 하네스 snapshot",
    read: (run) => run.source.result.reservation.baseline_snapshot_digest,
  },
  {
    label: "candidate 하네스 snapshot",
    read: (run) => run.source.result.reservation.candidate_snapshot_digest,
  },
  { label: "run id", read: (run) => run.source.result.cycle.run_id },
  { label: "run alias", read: (run) => run.record.alias },
]

const CRITERIA: readonly Probe[] = [
  { label: "측정 정책 schema", read: (run) => dockerPlan(run).measurement_policy.schema },
  { label: "profile", read: (run) => dockerPlan(run).measurement_policy.profile },
  { label: "주 지표 (primary metric)", read: (run) => criteriaOf(run).primary_metric },
  { label: "추론 방법 (method)", read: (run) => criteriaOf(run).method },
  {
    label: "최소 유의미 개선 (minimum_meaningful_improvement)",
    read: (run) => String(criteriaOf(run).minimum_meaningful_improvement),
  },
  {
    label: "비열등성 margin (non_inferiority_margin)",
    read: (run) => String(criteriaOf(run).non_inferiority_margin),
  },
  { label: "alpha", read: (run) => String(criteriaOf(run).alpha) },
  {
    label: "최소 쌍 수 (minimum_pairs)",
    read: (run) => String(dockerPlan(run).measurement_policy.fixed_horizon.minimum_pairs),
  },
  {
    label: "최대 사례 결측률 (maximum_case_drop_rate)",
    read: (run) => String(dockerPlan(run).measurement_policy.completeness.maximum_case_drop_rate),
  },
  {
    label: "confirmation",
    read: (run) => dockerPlan(run).measurement_policy.confirmation.mode,
  },
  {
    label: "expected_repeats",
    read: (run) => String(dockerPlan(run).measurement_policy.expected_repeats),
  },
  {
    label: "주 추론 repeat 색인",
    read: (run) => String(dockerPlan(run).measurement_policy.primary_inference_repeat_index),
  },
]

const SEALING_CHAIN: readonly Probe[] = [
  {
    label: "1. 봉인된 계획이 선언한 정책 digest",
    read: (run) => dockerPlan(run).measurement_policy_digest,
  },
  { label: "2. 그 계획의 content digest", read: (run) => dockerPlan(run).content_digest },
  {
    label: "3. run 예약이 참조하는 계획 digest",
    read: (run) => run.source.result.reservation.plan_digest,
  },
  {
    label: "4. 실행 view가 보고하는 정책 digest",
    read: (run) => criteriaOf(run).measurement_policy_digest,
  },
]

function criteriaOf(run: SameConditionRunInput) {
  const criteria = run.source.view.criteria
  if (criteria === undefined) {
    throw new SameConditionError(
      `run "${run.record.alias}" carries no declared criteria; nothing is written.`,
    )
  }
  return criteria
}

/** Reads a probe from every run and refuses unless they agree. */
function agreeing(
  runs: readonly SameConditionRunInput[],
  probes: readonly Probe[],
): readonly Row[] {
  return probes.map((probe) => {
    const values = runs.map((run) => probe.read(run))
    const first = values[0] ?? ""
    const disagreeing = values.findIndex((value) => value !== first)
    if (disagreeing > 0) {
      const named = runs
        .map((run, index) => `${run.record.scenario}=${values[index] ?? ""}`)
        .join(", ")
      throw new SameConditionError(
        `the two runs do not share "${probe.label}" (${named}). This page says that value is the ` +
          "same for both runs, so it is not written.",
      )
    }
    return { label: probe.label, value: first }
  })
}

function comparing(
  runs: readonly SameConditionRunInput[],
  probes: readonly Probe[],
): readonly ComparisonRow[] {
  return probes.map((probe) => ({
    label: probe.label,
    values: runs.map((run) => probe.read(run)),
  }))
}

/**
 * Whether the two runs hold the same pair of harness states with the roles exchanged. It is
 * a comparison between four digests the page already prints, not a new measurement; a reader
 * could make it by eye, and making it here is what keeps them from having to.
 */
function swappedHarnessStates(runs: readonly SameConditionRunInput[]): boolean {
  const [first, second] = runs
  if (first === undefined || second === undefined) return false
  const a = first.source.result.reservation
  const b = second.source.result.reservation
  // The two swap equalities alone are also satisfied when all four digests are equal, which
  // is not a swap but a pair of runs whose arms hold the same harness. The sentence this
  // predicate gates says "the same two harness states" and "the candidate directions are
  // opposite", and both are false in that shape, so the arms of one run must differ. Given
  // that, the other run's arms differ too, because the equalities carry the distinctness
  // across.
  return (
    a.baseline_snapshot_digest !== a.candidate_snapshot_digest &&
    a.baseline_snapshot_digest === b.candidate_snapshot_digest &&
    a.candidate_snapshot_digest === b.baseline_snapshot_digest
  )
}

function verdictFacet(run: SameConditionRunInput): VerdictFacet {
  const verdict = run.table.verdict
  const point = verdict.pointEstimate
  return {
    scenario: run.record.scenario,
    classification: verdict.classification,
    sealedClassification: verdict.sealedClassification,
    observedChange: verdict.observedChange,
    cycleStatus: verdict.cycleStatus,
    lifecycleState: verdict.lifecycleState,
    qualityExitCode: verdict.qualityExitCode,
    humanReview: verdict.humanReview,
    mergeAuthorized: verdict.mergeAuthorized,
    revertAuthorized: verdict.revertAuthorized,
    gateReasons: verdict.gateReasons,
    stopReasons: verdict.stopReasons,
    nextAction: verdict.nextAction,
    effects:
      verdict.observedEffects.status === "measured"
        ? verdict.observedEffects.value.map((effect) => ({
            stage: effect.stage,
            read: effect.read,
            estimate: effect.estimate,
            level: effect.interval.level,
            low: effect.interval.low,
            high: effect.interval.high,
          }))
        : [],
    pointEstimate:
      point.status === "measured"
        ? {
            stage: point.value.stage,
            completePairs: point.value.completePairs,
            estimate: point.value.estimate,
          }
        : null,
    pointEstimateAbsence: point.status === "absent" ? point.reason : null,
    stages: run.table.stages.map((stage) => ({
      stage: stage.stage,
      partition: stage.partition,
      status: stage.status,
      classification: stage.classification,
      reasonCodes: stage.reasonCodes,
    })),
    sealedPairs:
      run.table.pairCounts.status === "measured"
        ? run.table.pairCounts.value.map((row) => ({
            stage: row.stage,
            plannedPrimaryPairs: row.sealed.plannedPrimaryPairs,
            primaryCompletePairs: row.sealed.primaryCompletePairs,
            allCompletePairs: row.sealed.allCompletePairs,
          }))
        : [],
  }
}

export function renderJson(page: SameConditionPage): string {
  return `${JSON.stringify(page, null, 2)}\n`
}

export function renderMarkdown(page: SameConditionPage): string {
  return [
    "# 같은 조건 재시험 — 합성 시나리오 예시",
    "",
    `생성 시각: \`${page.generatedAt}\``,
    "",
    ...disclaimerSection(page),
    "",
    ...sharedSection(page),
    "",
    ...criteriaSection(page),
    "",
    ...candidateSection(page),
    "",
    ...verdictSection(page),
    "",
    ...fullTableSection(page),
    "",
    ...commandSection(page),
    "",
    ...provenanceSection(page),
    "",
  ].join("\n")
}

/**
 * Section 0 exists so that no number on this page is read before the sentence that says what
 * the numbers are. The screening sentence is derived from each run's own authority fields
 * rather than asserted, so a run whose contract ever widened would print the discrepancy
 * instead of a promise it no longer keeps.
 */
function disclaimerSection(page: SameConditionPage): readonly string[] {
  const lines = [
    "## 0. 먼저 읽을 것 — 이 문서가 무엇이고 무엇이 아닌가",
    "",
    "- **합성(synthetic) 시나리오다.** goppi가 함께 제공하는 결정적 산술 예제를 파이프라인 전체에 " +
      "한 번 통과시킨 것이며, 어떤 실제 하네스 변경에 대한 측정도 아니다. " +
      "**어떤 제품에 대해서도 개선 주장을 하지 않는다.**",
    "- 이 예제는 모델을 호출하지 않고 자격증명도 쓰지 않는다. 두 실행 모두 봉인 계획이 " +
      `runner profile \`${SYNTHETIC_RUNNER_PROFILE}\`, runner·verifier network \`none\`, ` +
      "자격증명 환경변수 없음을 선언하며, 계획 봉인은 `model_contacted: false`로 보고했다.",
    "- `screened / indeterminate / rejected`는 발표의 PASS/FAIL/HOLD와 자동으로 대응하지 않는다. " +
      "아래 판정은 제품이 쓴 낱말 그대로이며, 이 문서는 그것을 다른 낱말로 옮기지 않는다.",
  ]
  for (const verdict of page.verdicts) {
    lines.push(
      verdict.humanReview === "required" && !verdict.mergeAuthorized && !verdict.revertAuthorized
        ? `- \`${verdict.scenario}\` 실행의 봉인된 보고서는 \`human_review: ${verdict.humanReview}\`를 ` +
            "요구하고 `merge_authorized`·`revert_authorized`는 모두 거짓이다. " +
            "goppi는 병합·배포 승인·런타임 차단의 주체가 아니다."
        : `- **\`${verdict.scenario}\` 실행의 권한 값이 선별 전용 계약과 다르다**: ` +
            `\`human_review: ${verdict.humanReview}\` · \`merge_authorized: ${verdict.mergeAuthorized}\` · ` +
            `\`revert_authorized: ${verdict.revertAuthorized}\`. 이 문서를 승인 근거로 읽지 말 것.`,
    )
  }
  lines.push(
    "- 평가셋 승인 칸(`reviewer_id`·`decided_at`·누출 점검표)은 함께 제공되는 예제에 `TODO`로 남아 있고 " +
      `이 export가 \`${page.approval.reviewerId}\` / \`${page.approval.decidedAt}\`로 채웠다. ` +
      "생성된 합성 픽스처에 대한 기계적 기입이며, **사람이 수행한 누출 검토가 아니다.**",
  )
  for (const entry of page.limitations) {
    for (const limitation of entry.limitations) {
      lines.push(`- \`${entry.scenario}\` 실행이 기록한 한계: ${escapeInline(limitation)}`)
    }
  }
  return lines
}

function sharedSection(page: SameConditionPage): readonly string[] {
  return [
    "## 1. 같은 조건 — 두 실행이 공유하는 값",
    "",
    "아래 값은 두 실행의 봉인 계획에서 각각 읽어 비교했다. 하나라도 달랐다면 이 문서는 " +
      "쓰이지 않고 그 항목을 지목하며 거부된다.",
    "",
    "| 항목 | 두 실행 공통값 |",
    "| --- | --- |",
    ...page.sharedConditions.map((row) => `| ${escapeCell(row.label)} | ${code(row.value)} |`),
    "",
    "### 구성상 다른 값",
    "",
    "두 실행은 같은 실행이 아니다. 후보가 다르므로 아래 값은 달라야 한다.",
    "",
    comparisonHeader(page),
    comparisonDivider(page),
    ...page.distinctConditions.map(
      (row) => `| ${escapeCell(row.label)} | ${row.values.map(code).join(" | ")} |`,
    ),
  ]
}

function criteriaSection(page: SameConditionPage): readonly string[] {
  return [
    "## 2. 기준 — 실행 전에 봉인된 값",
    "",
    ...substitutionLines(page),
    "두 실행이 봉인한 측정 정책은 같다. 아래 값은 계획의 `measurement_policy`와 실행 view의 " +
      "`criteria`에서 읽었고, 두 실행이 서로 다른 값을 선언했다면 이 문서는 쓰이지 않는다.",
    "",
    "| 항목 | 두 실행 공통값 |",
    "| --- | --- |",
    ...page.criteria.map((row) => `| ${escapeCell(row.label)} | ${code(row.value)} |`),
    "",
    "### 기준이 결과보다 먼저였다는 근거",
    "",
    "값이 먼저 정해졌다는 것은 아래 digest 사슬로 확인한다. 정책은 계획 안에서 digest로 봉인되고, " +
      "run 예약은 그 계획 digest를 가리키며, 실행 view는 같은 정책 digest를 다시 보고한다. " +
      "`goppi report`는 각 단계 receipt가 같은 선언 정책에 묶여 있는지 검사하고, 어긋나면 " +
      "`LOCAL_DECLARED_POLICY_MISMATCH`로 거부한다 " +
      "(`scripts/run-summary-table/load.ts`가 이 경로를 그대로 지난다).",
    "",
    comparisonHeader(page),
    comparisonDivider(page),
    ...page.sealingChain.map(
      (row) => `| ${escapeCell(row.label)} | ${row.values.map(code).join(" | ")} |`,
    ),
    "",
    "명령 순서도 같은 것을 말한다. 아래 6절의 기록에서 각 실행의 `config docker-plan seal`은 " +
      "그 실행의 `cycle`보다 앞선다. 두 시나리오는 차례로 돌았으므로 6절에서 둘째 실행의 봉인이 " +
      "첫째 실행의 `cycle`보다 뒤에 온다. 각 실행의 기준이 그 실행보다 먼저 봉인되었다는 것이 " +
      "이 절의 주장이며, 두 실행 사이의 시각 순서는 아니다.",
  ]
}

/**
 * The substitution this export performed, printed before the criteria table rather than
 * after it. Only `policy-better` ships a v2 measurement policy, so the second scenario's
 * criteria were moved in rather than shipped with it. A page whose argument is "the criteria
 * were sealed before the run" cannot leave its own substitution off the page: without these
 * lines "두 실행이 봉인한 측정 정책은 같다" reads as "both scenarios ship those criteria".
 *
 * Every element comes from the driver's own record of what it did, including the two file
 * paths, which are relative to their own project roots.
 */
function substitutionLines(page: SameConditionPage): readonly string[] {
  const copied = page.policyProvenance.filter((source) => source.kind === "copied")
  if (copied.length === 0) return []
  return [
    ...copied.map(
      (source) =>
        `> **이 예시가 한 정책 교체.** \`${escapeInline(source.intoScenario)}\` 예제는 측정 정책 v1로 ` +
        "제공되어 주 지표도 최소 유의미 개선도 선언하지 않는다. 그래서 이 export는 " +
        `\`${escapeInline(source.fromScenario)}\` 프로젝트의 \`${escapeInline(source.fromPath)}\`에 ` +
        `선언된 측정 정책을 읽어 \`${escapeInline(source.intoScenario)}\` 프로젝트의 ` +
        `\`${escapeInline(source.intoPath)}\`에 옮겨 쓴 뒤 그 계획을 봉인하고 실행했다. ` +
        "아래 기준이 두 실행에서 같은 것은 그 결과이지, 두 시나리오가 원래 같은 기준으로 " +
        "제공되기 때문이 아니다.",
    ),
    "",
    "> 옮긴 값의 출처는 `goppi init example`이 생성한 저작(authoring) 파일이며 어떤 실행 결과도 아니다. " +
      "이 도구는 그 값을 만들지 않고 읽어 옮기기만 한다. 교체는 그 실행의 " +
      "`config docker-plan seal`보다 앞서고 따라서 `cycle`보다도 앞서므로, 아래 봉인 사슬이 읽는 " +
      "값은 교체가 끝난 뒤 봉인된 값이다.",
    "",
  ]
}

function candidateSection(page: SameConditionPage): readonly string[] {
  const lines = [
    "## 3. 후보 — 무엇이 달랐는가",
    "",
    "각 실행에서 baseline arm과 candidate arm은 같은 평가셋·같은 이미지·같은 자원 상한을 받고, " +
      "봉인된 제안 하나만큼 다르다. 이 문서는 후보의 소스 코드를 싣지 않는다. " +
      "정확한 변경은 각 데모 프로젝트의 `.goppi/proposals/<proposal digest>.diff`에 있다.",
    "",
  ]
  const probes = ["제안 (proposal)", "baseline 하네스 snapshot", "candidate 하네스 snapshot"]
  lines.push(comparisonHeader(page), comparisonDivider(page))
  for (const row of page.distinctConditions) {
    if (probes.includes(row.label)) {
      lines.push(`| ${escapeCell(row.label)} | ${row.values.map(code).join(" | ")} |`)
    }
  }
  if (page.swappedHarnessStates) {
    lines.push(
      "",
      "위 두 snapshot digest는 서로 뒤바뀐 같은 값 한 쌍이다. 두 실행은 **같은 두 하네스 상태**를 " +
        "쓰면서 어느 쪽을 baseline으로 두는지만 바꾼다. 따라서 두 판정의 차이는 비교 대상이 " +
        "달라서가 아니라 후보의 방향이 반대이기 때문이다.",
    )
  }
  return lines
}

function verdictSection(page: SameConditionPage): readonly string[] {
  const lines = [
    "## 4. 판정 — 위 기준이 낳은 결과",
    "",
    "| 실행 | 분류 | 봉인 보고서 분류 | 관측된 변화 | cycle 상태 | lifecycle | 품질 종료코드 | human_review |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...page.verdicts.map(
      (verdict) =>
        `| ${escapeCell(verdict.scenario)} | ${code(verdict.classification)} | ` +
        `${code(verdict.sealedClassification)} | ${code(verdict.observedChange)} | ` +
        `${code(verdict.cycleStatus)} | ${code(verdict.lifecycleState)} | ` +
        `${verdict.qualityExitCode} | ${code(verdict.humanReview)} |`,
    ),
  ]
  for (const verdict of page.verdicts) {
    lines.push("", `### \`${verdict.scenario}\``, "")
    if (verdict.effects.length > 0) {
      lines.push("- 봉인된 효과 추정 (점추정은 구간과 함께만 읽는다):")
      for (const effect of verdict.effects) {
        lines.push(
          `  - \`${escapeInline(effect.stage)}\` · ${escapeInline(effect.read)}: ${effect.estimate} ` +
            `(${percent(effect.level)}% CI ${effect.low}–${effect.high})`,
        )
      }
    } else if (verdict.pointEstimate !== null) {
      lines.push(
        `- 관측 효과 점추정: \`${escapeInline(verdict.pointEstimate.stage)}\` 완결 쌍 ` +
          `${verdict.pointEstimate.completePairs}건에서 ${verdict.pointEstimate.estimate}. ` +
          "**이 run은 구간 근거를 봉인하지 않았다** — 구간 없는 점추정이므로 개선·악화·무변화 " +
          "어느 쪽의 근거로도 읽지 않는다.",
      )
    } else {
      lines.push(
        `- 관측 효과 추정: **측정 없음** — ${escapeInline(verdict.pointEstimateAbsence ?? "")}`,
      )
    }
    if (verdict.sealedPairs.length > 0) {
      lines.push("- 단계별 봉인 쌍 수 (계획 / 주 추론 완결 / 전체 repeat 완결):")
      for (const pairs of verdict.sealedPairs) {
        lines.push(
          `  - \`${escapeInline(pairs.stage)}\`: ${pairs.plannedPrimaryPairs} / ` +
            `${pairs.primaryCompletePairs} / ${pairs.allCompletePairs}`,
        )
      }
    }
    lines.push(`- 게이트 사유: ${formatList(verdict.gateReasons)}`)
    if (verdict.stopReasons.length > 0) {
      lines.push(`- 중단 사유: ${escapeInline(verdict.stopReasons.join(" / "))}`)
    }
    lines.push(
      `- merge_authorized: ${verdict.mergeAuthorized} · revert_authorized: ${verdict.revertAuthorized}`,
      `- 다음 행동: ${escapeInline(verdict.nextAction)}`,
      "",
      "| 단계 | 분할 | 상태 | 분류 | 사유 |",
      "| --- | --- | --- | --- | --- |",
      ...verdict.stages.map(
        (stage) =>
          `| ${escapeCell(stage.stage)} | ${escapeCell(stage.partition)} | ${escapeCell(stage.status)} | ` +
          `${code(stage.classification)} | ${formatList(stage.reasonCodes)} |`,
      ),
    )
  }
  return lines
}

function fullTableSection(page: SameConditionPage): readonly string[] {
  return [
    "## 5. 실행별 전체 표",
    "",
    "각 실행의 전체 감사용 표는 이 export가 D4 모듈(`scripts/run-summary-table/`)의 로더와 " +
      "렌더러를 호출해 같은 산출물 디렉터리에 쓴 것이다. `pnpm run report:summary-table`이 " +
      "실행 하나에 대해 내놓는 것과 같은 코드 경로·같은 표면이며, 그 스크립트가 따로 돌지는 않았다 " +
      "(6절 명령표에 없다).",
    "",
    ...page.runs.map(
      (run) => `- \`${run.scenario}\` (\`${run.alias}\`): [${run.summaryPath}](${run.summaryPath})`,
    ),
  ]
}

function commandSection(page: SameConditionPage): readonly string[] {
  return [
    "## 6. 이 문서를 만든 명령",
    "",
    "이 export가 제품의 CLI 진입점으로 실행한 명령을 순서대로 기록한 것이다. " +
      "`cycle`은 완주한 run에 대해 분류와 무관하게 0으로 끝난다. 품질 종료코드를 프로세스로 " +
      "내보내는 명령은 `goppi gate`이며, 그 값은 4절 표에 있다.",
    "",
    "| 순서 | 실행 | 명령 | 종료코드 |",
    "| ---: | --- | --- | ---: |",
    ...page.commands.map(
      (command, index) =>
        `| ${index + 1} | ${escapeCell(command.scenario)} | ` +
        `${code(`goppi ${command.argv.join(" ")}`)} | ${command.exitCode} |`,
    ),
  ]
}

function provenanceSection(page: SameConditionPage): readonly string[] {
  const lines = ["## 7. 읽은 경로", "", "각 실행의 표가 읽은 프로젝트 내부 경로다.", ""]
  for (const entry of page.readPaths) {
    lines.push(`- \`${entry.scenario}\`:`)
    for (const path of entry.paths) lines.push(`  - \`${path}\``)
  }
  return lines
}

function comparisonHeader(page: SameConditionPage): string {
  return `| 항목 | ${page.runs.map((run) => escapeCell(run.scenario)).join(" | ")} |`
}

function comparisonDivider(page: SameConditionPage): string {
  return `| --- | ${page.runs.map(() => "---").join(" | ")} |`
}

/** `0.9` is reported as `90%`; the rounding keeps binary floating point off the slide. */
function percent(level: number): string {
  return String(Number((level * 100).toFixed(6)))
}

function code(value: string): string {
  return value === "" ? "" : `\`${escapeCell(value)}\``
}

function formatList(values: readonly string[]): string {
  return values.length === 0 ? "없음" : values.map(code).join(", ")
}

function escapeCell(value: string): string {
  return escapeInline(value).replaceAll("|", "\\|")
}

function escapeInline(value: string): string {
  return value.replaceAll("\n", " ")
}
