import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { RunSummaryError } from "../../scripts/run-summary-table/errors.js"
import {
  assertMeasuredAgainst,
  evidencePath,
  loadRunSummarySource,
  observedEffect,
  readEvidenceBundle,
} from "../../scripts/run-summary-table/load.js"
import { assertOutsideProject, parseArguments } from "../../scripts/run-summary-table/options.js"
import {
  buildRunSummaryTable,
  type RunSummaryTable,
  renderJson,
  renderMarkdown,
} from "../../scripts/run-summary-table/table.js"
import { resumeReplayLimitation } from "../../src/application/live-execution/run-view.js"
import { VerifierEvidenceBundleSchema } from "../../src/binding/types.js"
import { COMPANION_TEST_VERIFIER_ID } from "../../src/evalset/companion-test-verifier-body.js"
import { calculateEvalsetDigest } from "../../src/evalset/digests.js"
import { type EvalCase, type Evalset, EvalsetSchema } from "../../src/evalset/types.js"
import { MeasurementPolicyV2Schema } from "../../src/measurement/policy.js"
import { createEvalset } from "../evalset/fixtures.js"
import { temporaryDirectory } from "../support/temporary-directory.js"
import {
  createRunProject,
  type FixtureOptions,
  type RunProject,
  withHarnessVersion,
  withOutcome,
  writeApprovedEvalset,
} from "./run-summary-fixtures.js"

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const script = join(repositoryRoot, "scripts/export-run-summary-table.ts")
const loader = import.meta.resolve("tsx")
const GENERATED_AT = "2026-09-16T00:00:00.000Z"

const projects: RunProject[] = []
const extraRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    [...projects.splice(0).map((project) => project.root), ...extraRoots.splice(0)].map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  )
})

async function project(options: FixtureOptions = {}): Promise<RunProject> {
  const created = await createRunProject(options)
  projects.push(created)
  return created
}

/** Distinct case ids across the evaluated stages' rows; empty when nothing was evaluated. */
function measuredCaseIds(built: RunSummaryTable): ReadonlySet<string> {
  return new Set(
    built.cases.status === "measured" ? built.cases.value.map((row) => row.caseId) : [],
  )
}

/** How many of an evalset's cases the table's rows measured; ids outside the evalset do not count. */
function measuredIn(built: RunSummaryTable, evalset: Evalset): number {
  const measured = measuredCaseIds(built)
  return evalset.cases.filter((evalCase) => measured.has(evalCase.case_id)).length
}

async function sourceOf(created: RunProject) {
  return loadRunSummarySource({
    projectRoot: created.root,
    alias: created.alias,
    generatedAt: GENERATED_AT,
  })
}

async function table(created: RunProject): Promise<RunSummaryTable> {
  return buildRunSummaryTable(await sourceOf(created))
}

async function markdown(created: RunProject): Promise<string> {
  return renderMarkdown(await table(created))
}

describe("run summary table: what an evaluated run renders", () => {
  it("puts the sealed digests, the declared policy and every case in one table", async () => {
    const created = await project({
      runner: "pi",
      thinkingLevel: "high",
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          usage: { input: 1000, output: 100, costUsd: 0.25 },
        },
      ],
    })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(built.cases.status).toBe("measured")
    expect(labelled(built.digests, "봉인 계획 (plan digest)")).toBe(created.plan.content_digest)
    expect(labelled(built.digests, "runner 이미지")).toBe(created.plan.runner.image_repo_digest)
    expect(labelled(built.digests, "verifier 이미지")).toBe(created.plan.verifier.image_repo_digest)
    expect(labelled(built.digests, "baseline 하네스 snapshot")).toBe(
      created.result.reservation.baseline_snapshot_digest,
    )
    expect(labelled(built.policy, "runner thinking level")).toBe("high")
    expect(labelled(built.policy, "최소 쌍 수 (minimum_pairs)")).toBe(
      String(
        MeasurementPolicyV2Schema.parse(created.plan.measurement_policy).fixed_horizon
          .minimum_pairs,
      ),
    )
    // Every case the sealed attestation names has a row, in both arms.
    if (built.cases.status !== "measured") throw new Error("expected sealed cases")
    expect(built.cases.value.length).toBeGreaterThan(0)
    for (const row of built.cases.value) {
      expect(rendered).toContain(`\`${row.caseId}\``)
      expect(row.pair).toBe("paired")
    }
    expect(rendered).toContain("**human_review: required**")
    expect(rendered).toContain("선별(screening) 전용")
  })

  it("reads a per-case outcome the run recorded rather than restating the aggregate", async () => {
    const created = await project({
      candidate: (bundle) =>
        withOutcome(bundle, "case-001", { kind: "unknown", reason: "verifier_infra" }),
    })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    if (built.cases.status !== "measured") throw new Error("expected sealed cases")
    const row = built.cases.value.find((item) => item.caseId === "case-001")
    expect(row?.pair).toBe("missing")
    expect(row?.missingReason).toContain("candidate: unknown (verifier_infra)")
    expect(built.missing.perCase.map((item) => item.caseId)).toContain("case-001")
    expect(rendered).toContain("unknown — verifier_infra")
  })

  it("applies a baseline rewrite on a single-repeat run instead of ignoring it", async () => {
    const created = await project({
      baseline: (bundle) =>
        withOutcome(bundle, "case-001", { kind: "indeterminate", reason: "verifier_infra" }),
    })

    const built = await table(created)

    if (built.cases.status !== "measured") throw new Error("expected sealed cases")
    const row = built.cases.value.find((item) => item.caseId === "case-001")
    expect(row?.baseline).toEqual({ kind: "indeterminate", reason: "verifier_infra" })
    expect(row?.missingReason).toBe("baseline: indeterminate (verifier_infra)")
  })

  it("prints the harness version the sealed evidence records", async () => {
    const created = await project()

    const source = await loadRunSummarySource({
      projectRoot: created.root,
      alias: created.alias,
      generatedAt: GENERATED_AT,
    })
    const stage = source.evaluatedStages[0]
    if (stage === undefined) throw new Error("fixture has no evaluated stage")
    const built = buildRunSummaryTable(source)

    expect(
      built.digests.find((item) => item.label === "candidate 하네스 manifest (사례 증거)")?.value,
    ).toEqual({ status: "measured", value: stage.candidate.outcomes[0]?.agent.version })
  })

  it("refuses to summarise a harness version that two stages disagree about", async () => {
    // Covers the manifest-disagreement branch only, and is not a multi-stage rendering test:
    // the spliced stage reuses the source stage's receipt, decision, case ids and partition,
    // which a real two-stage run would not. `assembleEvidence` rejects mixed agent versions
    // inside one bundle, so only a run whose stages were executed against different
    // harnesses can reach this branch, and the fixture cannot produce one.
    // Real multi-stage rendering is covered by the `pauseAfter: "held_in"` fixture below.
    const created = await project()
    const source = await loadRunSummarySource({
      projectRoot: created.root,
      alias: created.alias,
      generatedAt: GENERATED_AT,
    })
    const stage = source.evaluatedStages[0]
    if (stage === undefined) throw new Error("fixture has no evaluated stage")
    const other = withHarnessVersion(stage.candidate, `sha256:${"9".repeat(64)}`)

    const built = buildRunSummaryTable({
      ...source,
      evaluatedStages: [stage, { ...stage, stage: "held_in", candidate: other }],
    })

    const row = built.digests.find((item) => item.label === "candidate 하네스 manifest (사례 증거)")
    expect(row?.value.status).toBe("absent")
    expect(row?.value.status === "absent" && row.value.reason).toContain("서로 다른 값 2개")
  })

  it("keeps a reason containing a table separator on one Markdown row", async () => {
    const created = await project({
      candidate: (bundle) =>
        withOutcome(bundle, "case-001", {
          kind: "indeterminate",
          reason: "report | mtime predates spawn",
        }),
    })

    const rendered = await markdown(created)

    const row = rendered
      .split("\n")
      .find((line) => line.startsWith("| `case-001` |") && line.includes("indeterminate"))
    expect(row).toBeDefined()
    expect(row).toContain("report \\| mtime predates spawn")
    // Seven columns, so eight unescaped separators; the escaped one stays inside its cell.
    expect(row?.match(/(?<!\\)\|/gu)?.length).toBe(8)
  })
})

describe("run summary table: an evaluated run across two stages", () => {
  it("prints every effect estimate with the interval and the read it was reported with", async () => {
    // Two stages is the only fixture shape that seals an interval signal, so it is the only
    // one whose report carries an effect at all.
    const created = await project({ pauseAfter: "held_in" })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    if (built.verdict.observedEffects.status !== "measured") {
      throw new Error("expected a sealed effect estimate")
    }
    const [effect, ...rest] = built.verdict.observedEffects.value
    if (effect === undefined) throw new Error("expected one effect")
    expect(rest).toEqual([])
    expect(effect.stage).toBe("held_in")
    expect(effect.interval.level).toBeGreaterThan(0)
    // The estimate never appears without its interval on the same line.
    const line = rendered
      .split("\n")
      .find((item) => item.trim().startsWith(`- \`${effect.stage}\``))
    expect(line).toBeDefined()
    expect(line).toContain(`${effect.read}: ${effect.estimate}`)
    expect(line).toContain(
      `(${effect.interval.level * 100}% CI ${effect.interval.low}–${effect.interval.high})`,
    )
  })

  it("renders both stages and the cases each of them sealed", async () => {
    const created = await project({ pauseAfter: "held_in" })

    const built = await table(created)

    expect(built.stages.map((row) => `${row.stage}:${row.status}`)).toEqual([
      "same_batch:evaluated",
      "held_in:evaluated",
    ])
    if (built.cases.status !== "measured") throw new Error("expected sealed cases")
    expect(new Set(built.cases.value.map((row) => row.stage))).toEqual(
      new Set(["same_batch", "held_in"]),
    )
  })

  it("states the product's own reason for an unmeasured planned case count", async () => {
    // Across two stages the report cannot deduplicate case identities, so it hands over
    // `unique_cases` as an absence with its reason. The table must print that reason rather
    // than a sentence of its own about where the number lives.
    const created = await project({ pauseAfter: "held_in" })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(built.caseScope.plannedCases.status).toBe("absent")
    const reason =
      built.caseScope.plannedCases.status === "absent" ? built.caseScope.plannedCases.reason : ""
    expect(reason).toContain("cross-stage deduplication")
    expect(rendered).toContain(`계획 사례 수: **측정 없음** — ${reason}`)
    expect(rendered).not.toContain("봉인된 실행 attestation에만 있으므로")
  })
})

describe("run summary table: a repeated (v2) run, the shape every pilot plan uses", () => {
  it("says which repeat the case rows are, and that the other repeats are not shown", async () => {
    const created = await project({
      repeats: 2,
      attempts: [
        { caseId: "case-001", variant: "baseline", reason: "completed", repeatIndex: 0 },
        { caseId: "case-001", variant: "baseline", reason: "completed", repeatIndex: 1 },
      ],
    })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(created.result.cycle.schema).toBe("goppi.manual_cycle_result.v2")
    expect(built.caseScope.sealedRepeats).toEqual({ status: "measured", value: 2 })
    expect(built.caseScope.primaryInferenceRepeatIndex).toBe(
      MeasurementPolicyV2Schema.parse(created.plan.measurement_policy)
        .primary_inference_repeat_index,
    )
    expect(rendered).toContain("**주 추론 repeat (색인 0) 기준**")
    expect(rendered).toContain("봉인된 repeat 수: 2회")
    expect(rendered).toContain("나머지 repeat 1회의 사례별 결과는 이 표에 없다")
    // The reason the sentence has to exist: fewer case rows than container attempts.
    expect(built.attempts.rows.map((row) => row.repeatIndex)).toEqual([
      { status: "measured", value: 0 },
      { status: "measured", value: 1 },
    ])
  })

  it("renders the case table and both breakdowns from a repeated run's sealed evidence", async () => {
    const created = await project({
      repeats: 2,
      candidate: (bundle) =>
        withOutcome(bundle, "case-001", { kind: "unknown", reason: "verifier_infra" }),
    })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    if (built.cases.status !== "measured") throw new Error("expected sealed cases")
    expect(built.cases.value.length).toBeGreaterThan(0)
    const row = built.cases.value.find((item) => item.caseId === "case-001")
    expect(row?.pair).toBe("missing")
    expect(row?.missingReason).toContain("candidate: unknown (verifier_infra)")
    expect(built.missing.sealed.status).toBe("measured")
    expect(built.missing.endpointFailures.status).toBe("measured")
    expect(rendered).toContain("사유별: infra ")
    expect(rendered).toContain("사유별: agent_timeout ")
    expect(rendered).not.toContain("봉인된 결측 집계: **측정 없음**")
  })
})

/**
 * The repeated fixture's four explore cases plus the refused answer exercise sealed accounting:
 * 2 of 4 primary pairs complete, 4 complete pairs across both repeats, 4 missing units and 8
 * endpoint failures. The rewriters apply to both repeats.
 *
 * - `case-001`: `agent_budget` on both arms, a complete pair scored `false`/`false`.
 * - `case-003`: `agent_timeout` against `true`, a complete pair scored `false`/`true`.
 * - `case-004`: candidate `infra`, a missing pair.
 * - `case-006`: baseline `verifier_infra` with the verifier's own reason, a missing pair; the
 *   candidate's answer was refused on admission, an endpoint failure scored `false`.
 */
/** The composition line's statement that an endpoint `false` is the agent's, not the verifier's. */
const COMPOSITION_ATTRIBUTION =
  "endpoint 실패의 `false`는 에이전트가 낸 결과(시간·예산 초과, 거부되었거나 없는 답)이며 verifier가 판정한 값이 아니다. "

const ENDPOINT_MIX = {
  repeats: 2,
  baseline: (bundle) =>
    withOutcome(
      withOutcome(
        withOutcome(bundle, "case-001", { kind: "unknown", reason: "agent_budget" }),
        "case-003",
        { kind: "unknown", reason: "agent_timeout" },
      ),
      "case-006",
      { kind: "indeterminate", reason: "verifier_infra", detail: "companion_test_indeterminate" },
    ),
  candidate: (bundle) =>
    withOutcome(
      withOutcome(
        withOutcome(bundle, "case-001", { kind: "unknown", reason: "agent_budget" }),
        "case-004",
        { kind: "unknown", reason: "infra" },
      ),
      "case-006",
      { kind: "indeterminate", reason: "agent_answer", detail: "answer_path_not_allowed" },
    ),
} as const satisfies FixtureOptions

describe("run summary table: endpoint failures are scored, not missing (v2, repeats 2)", () => {
  it("renders an endpoint failure as a scored false and pairs it", async () => {
    const created = await project(ENDPOINT_MIX)

    const built = await table(created)
    const rendered = renderMarkdown(built)

    if (built.cases.status !== "measured") throw new Error("expected sealed cases")
    const rows = new Map(built.cases.value.map((row) => [row.caseId, row]))
    expect(rows.get("case-001")).toMatchObject({
      baseline: { kind: "unknown", reason: "agent_budget" },
      candidate: { kind: "unknown", reason: "agent_budget" },
      scoring: {
        baseline: { kind: "endpoint_failure", reason: "agent_budget", scoredAs: false },
        candidate: { kind: "endpoint_failure", reason: "agent_budget", scoredAs: false },
      },
      pair: "paired",
      missingReason: null,
    })
    expect(rows.get("case-003")).toMatchObject({
      candidate: { kind: "binary", value: true },
      scoring: {
        baseline: { kind: "endpoint_failure", reason: "agent_timeout", scoredAs: false },
        candidate: { kind: "observed" },
      },
      pair: "paired",
      missingReason: null,
    })
    expect(rows.get("case-004")).toMatchObject({
      scoring: { baseline: { kind: "observed" }, candidate: { kind: "missing", reason: "infra" } },
      pair: "missing",
      missingReason: "candidate: unknown (infra)",
    })
    expect(rows.get("case-006")).toMatchObject({
      scoring: {
        baseline: {
          kind: "missing",
          reason: "verifier_infra",
          detail: "companion_test_indeterminate",
        },
        candidate: {
          kind: "endpoint_failure",
          reason: "agent_answer",
          detail: "answer_path_not_allowed",
          scoredAs: false,
        },
      },
      pair: "missing",
      missingReason: "baseline: indeterminate (verifier_infra: companion_test_indeterminate)",
    })

    expect(caseLine(rendered, "case-001")).toContain(
      "| 채점 `false` (verifier unknown — agent_budget, endpoint 실패) " +
        "| 채점 `false` (verifier unknown — agent_budget, endpoint 실패) | 성립 | 해당 없음 |",
    )
    expect(caseLine(rendered, "case-003")).toContain(
      "| 채점 `false` (verifier unknown — agent_timeout, endpoint 실패) | `true` | 성립 | 해당 없음 |",
    )
    expect(caseLine(rendered, "case-004")).toContain("| `true` | unknown — infra | 결측 |")
    expect(caseLine(rendered, "case-006")).toContain(
      "| indeterminate — verifier_infra: companion_test_indeterminate " +
        "| 채점 `false` (verifier indeterminate — agent_answer: answer_path_not_allowed, endpoint 실패) " +
        "| 결측 |",
    )
    // An endpoint failure never renders as a bare verifier cell or as a missing-pair reason.
    expect(rendered).not.toContain("| unknown — agent_budget")
    expect(rendered).not.toContain("unknown (agent_budget)")
  })

  it("lists only the missing pairs, and none of the endpoint failures, as missing", async () => {
    const created = await project(ENDPOINT_MIX)

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(built.missing.perCase).toEqual([
      { caseId: "case-004", stage: "same_batch", reason: "candidate: unknown (infra)" },
      {
        caseId: "case-006",
        stage: "same_batch",
        reason: "baseline: indeterminate (verifier_infra: companion_test_indeterminate)",
      },
    ])
    // The sealed breakdowns the rows have to agree with, across both repeats.
    expect(built.missing.sealed).toMatchObject({
      status: "measured",
      value: { total: 4, by_reason: { infra: 2, verifier_infra: 2 } },
    })
    expect(built.missing.endpointFailures).toMatchObject({
      status: "measured",
      value: {
        total: 8,
        baseline: 4,
        candidate: 4,
        by_reason: { agent_timeout: 2, agent_budget: 4, agent_answer: 2 },
      },
    })
    expect(rendered).toContain("  - 사유별: agent_timeout 2 · agent_budget 4 · agent_answer 2\n")
    expect(rendered).toContain("endpoint 실패는 결측 단위가 아니다")
    expect(rendered).toContain("`agent_answer`는 답안 거부나 무답으로 에이전트에 귀속한 실패다")
    // Review L3: the silent and oversized forms say that no verifier ran for them.
    expect(rendered).toContain(
      "`no_answer`는 `verifier unknown — agent_answer: no_answer`로 적으며 그 단위에는 verifier가 실행되지 않았다.",
    )
    expect(rendered).toContain("`verifier unknown — agent_answer: answer_byte_limit`로 적는다.")
    expect(rendered).toContain("`verifier unknown — agent_answer: answer_not_utf8`로 적는다.")
    expect(rendered).toContain("`verifier unknown — agent_answer: candidate_code_failed`로 적는다.")
    expect(rendered).toContain("표지 뒤 OOM 보고로 끝난 runner는 `agent_budget`에 들어간다.")
    expect(rendered).toContain("아래 표는 주 추론 repeat에서 결측인 쌍이다")
    const missingTable = rendered.slice(rendered.indexOf("| 결측 사례 |"))
    expect(missingTable).not.toContain("case-001")
    expect(missingTable).not.toContain("case-003")
  })

  it("prints the pair counts the receipt sealed and says the rows agree", async () => {
    const created = await project(ENDPOINT_MIX)
    const source = await loadRunSummarySource({
      projectRoot: created.root,
      alias: created.alias,
      generatedAt: GENERATED_AT,
    })

    const built = buildRunSummaryTable(source)
    const rendered = renderMarkdown(built)

    const stage = created.result.cycle.stage_artifacts.find(
      (artifact) => artifact.status === "evaluated",
    )
    if (stage?.status !== "evaluated") throw new Error("fixture has no evaluated stage")
    const accounting = stage.measurement_receipt.accounting
    expect(accounting).toMatchObject({
      planned_primary_pairs: 4,
      primary_complete_pairs: 2,
      all_complete_pairs: 4,
    })
    expect(built.pairCounts).toEqual({
      status: "measured",
      value: [
        {
          stage: "same_batch",
          sealed: { plannedPrimaryPairs: 4, primaryCompletePairs: 2, allCompletePairs: 4 },
          rows: { total: 4, paired: 2 },
          agrees: true,
        },
      ],
    })
    expect(rendered).toContain(
      "측정 receipt가 봉인한 주 추론 repeat 집계: 쌍이 성립한 단계별 행 2개, 결측 2개 (계획 쌍 4건). " +
        "모든 repeat을 합친 완결 쌍은 4건이다. 아래 행을 다시 읽어도 성립 2건, 결측 2건으로 같다.",
    )
    expect(rendered).not.toContain("쌍이 성립한 단계별 행 0개")
    // The product's run view reads the same sealed count.
    expect(source.view.accounting).toMatchObject({ paired: 2, missing: 2 })
  })

  it("prints both counts, and picks neither, when the rows disagree with the receipt", async () => {
    const created = await project(ENDPOINT_MIX)
    const source = await loadRunSummarySource({
      projectRoot: created.root,
      alias: created.alias,
      generatedAt: GENERATED_AT,
    })
    const stage = source.evaluatedStages[0]
    if (stage === undefined) throw new Error("fixture has no evaluated stage")

    const built = buildRunSummaryTable({
      ...source,
      evaluatedStages: [
        { ...stage, sealedPairs: { ...stage.sealedPairs, primaryCompletePairs: 3 } },
      ],
    })
    const rendered = renderMarkdown(built)

    expect(pairCountRows(built)[0]?.agrees).toBe(false)
    expect(rendered).toContain("측정 receipt의 봉인 집계와 이 표가 행에서 읽은 값이 다르다")
    expect(rendered).toContain("결측 쌍 수는 아래 결측 절의 결측 단위 수와 다른 단위다")
    expect(rendered).toContain(
      "- `same_batch`: 봉인 집계 — 계획 쌍 4건, 성립 3건, 결측 1건 (모든 repeat 완결 쌍 4건) · " +
        "이 표의 행 — 사례 4건, 성립 2건, 결측 2건 (**불일치**)",
    )
    expect(rendered).not.toContain("으로 같다")
    // The composition is counted from rows that no longer match the sealed count, so it is withheld.
    expect(built.verdict.pointEstimate).toMatchObject({
      status: "measured",
      value: {
        composition: {
          status: "absent",
          reason:
            "`same_batch` 단계의 봉인 집계와 이 표의 행이 달라 행에서 센 구성을 붙이지 않는다",
        },
      },
    })
    expect(rendered).toContain(
      "  - 이 완결 쌍의 구성: **측정 없음** — \\`same_batch\\` 단계의 봉인 집계와 이 표의 행이 달라",
    )
  })

  it("prints each stage's counts, and marks only the one that disagrees, on a two-stage run", async () => {
    const created = await project({ pauseAfter: "held_in" })
    const source = await loadRunSummarySource({
      projectRoot: created.root,
      alias: created.alias,
      generatedAt: GENERATED_AT,
    })
    const [first, second] = source.evaluatedStages
    if (first === undefined || second === undefined) throw new Error("expected two stages")

    const built = buildRunSummaryTable({
      ...source,
      evaluatedStages: [
        first,
        {
          ...second,
          sealedPairs: {
            ...second.sealedPairs,
            plannedPrimaryPairs: second.sealedPairs.plannedPrimaryPairs + 1,
          },
        },
      ],
    })
    const rendered = renderMarkdown(built)

    const rows = pairCountRows(built)
    expect(rows.map((row) => [row.stage, row.agrees])).toEqual([
      ["same_batch", true],
      ["held_in", false],
    ])
    const planned = second.sealedPairs.plannedPrimaryPairs + 1
    const complete = second.sealedPairs.primaryCompletePairs
    expect(rendered).toContain("측정 receipt의 봉인 집계와 이 표가 행에서 읽은 값이 다르다")
    expect(rendered).toMatch(/- `same_batch`: 봉인 집계 — .* \(일치\)\n/)
    expect(rendered).toContain(
      `- \`held_in\`: 봉인 집계 — 계획 쌍 ${planned}건, 성립 ${complete}건, ` +
        `결측 ${planned - complete}건 (모든 repeat 완결 쌍 ${second.sealedPairs.allCompletePairs}건) · ` +
        `이 표의 행 — 사례 ${planned - 1}건`,
    )
    expect(rendered).toMatch(/- `held_in`: .* \(\*\*불일치\*\*\)\n/)
    expect(rendered).not.toMatch(/- `same_batch`: .*불일치/)
    // The view's estimate names the last evaluated stage, the one that disagrees here.
    expect(built.verdict.pointEstimate).toMatchObject({
      status: "measured",
      value: { stage: "held_in", composition: { status: "absent" } },
    })
  })

  it("carries the corrected pairing in the JSON artifact", async () => {
    const created = await project(ENDPOINT_MIX)

    const parsed = JSON.parse(renderJson(await table(created))) as {
      schema: string
      cases: { status: string; value: { caseId: string; pair: string; scoring: unknown }[] }
      pairCounts: { status: string; value: unknown[] }
      verdict: { pointEstimate: unknown }
    }

    expect(parsed.schema).toBe("goppi.run_summary_table.v3")
    const row = parsed.cases.value.find((item) => item.caseId === "case-001")
    expect(row).toMatchObject({
      pair: "paired",
      scoring: {
        baseline: { kind: "endpoint_failure", reason: "agent_budget", scoredAs: false },
        candidate: { kind: "endpoint_failure", reason: "agent_budget", scoredAs: false },
      },
    })
    expect(parsed.pairCounts.status).toBe("measured")
    expect(parsed.pairCounts.value).toHaveLength(1)
    expect(parsed.verdict.pointEstimate).toEqual({
      status: "measured",
      value: {
        stage: "same_batch",
        completePairs: 2,
        estimate: 0.5,
        composition: {
          status: "measured",
          value: {
            completePairs: 2,
            withEndpointFailure: 2,
            withoutVerifierValue: 1,
            verifierObservedValues: 1,
            verifierObservedPasses: 1,
          },
        },
      },
    })
  })

  it("names the counted reason when the product counts an outcome under another one", async () => {
    const created = await project({
      repeats: 2,
      candidate: (bundle) =>
        withOutcome(bundle, "case-001", { kind: "unknown", reason: "agent_transport" }),
    })

    const built = await table(created)

    if (built.cases.status !== "measured") throw new Error("expected sealed cases")
    const row = built.cases.value.find((item) => item.caseId === "case-001")
    expect(row?.pair).toBe("missing")
    expect(row?.scoring.candidate).toEqual({ kind: "missing", reason: "infra" })
    expect(row?.missingReason).toBe("candidate: unknown (agent_transport) — `infra` 결측으로 집계")
  })
})

describe("run summary table: the effect line (v2, repeats 2)", () => {
  it("prints the view's point estimate with its pair count and says no interval was sealed", async () => {
    const created = await project(ENDPOINT_MIX)

    const built = await table(created)
    const rendered = renderMarkdown(built)

    // case-001 fail/fail and case-003 fail/pass: (1 - 0) / 2.
    expect(built.verdict.pointEstimate).toMatchObject({
      status: "measured",
      value: { stage: "same_batch", completePairs: 2, estimate: 0.5 },
    })
    expect(built.verdict.observedEffects.status).toBe("absent")
    expect(rendered).toContain(
      "- 관측 효과 점추정: `same_batch` 완결 쌍 2건에서 0.5 (실행 view의 `observed_effect`). " +
        "**이 run은 구간 근거를 봉인하지 않았다** — 구간 없는 점추정이므로 개선·악화·무변화 모두의 근거로 읽지 않는다.\n" +
        "  - 이 완결 쌍 2건의 구성(이 표가 아래 사례별 행에서 셈): " +
        "한 arm 이상이 endpoint 실패로 `false` 채점된 쌍 2건, 두 arm 모두 verifier 결과가 없는 쌍 1건. " +
        COMPOSITION_ATTRIBUTION +
        "verifier가 직접 낸 값은 4개 arm 중 1개이고, 그중 통과(`true`)는 1개다.",
    )
    expect(rendered).not.toContain("관측 효과 추정: **측정 없음**")
  })

  it("prints an observed estimate of exactly 0 as 0, with pairs scored from endpoint failures", async () => {
    // Every complete pair holds an endpoint failure, and the only value the verifier produced
    // is a fail.
    const budget = { kind: "unknown", reason: "agent_budget" } as const
    const created = await project({
      repeats: 2,
      baseline: (bundle) =>
        withOutcome(
          ["case-001", "case-003", "case-004"].reduce(
            (current, caseId) => withOutcome(current, caseId, budget),
            bundle,
          ),
          "case-006",
          { kind: "binary", value: false },
        ),
      candidate: (bundle) =>
        ["case-001", "case-003", "case-004", "case-006"].reduce(
          (current, caseId) => withOutcome(current, caseId, budget),
          bundle,
        ),
    })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(built.verdict.pointEstimate).toEqual({
      status: "measured",
      value: {
        stage: "same_batch",
        completePairs: 4,
        estimate: 0,
        composition: {
          status: "measured",
          value: {
            completePairs: 4,
            withEndpointFailure: 4,
            withoutVerifierValue: 3,
            verifierObservedValues: 1,
            verifierObservedPasses: 0,
          },
        },
      },
    })
    expect(rendered).toContain(
      "- 관측 효과 점추정: `same_batch` 완결 쌍 4건에서 0 (실행 view의 `observed_effect`).",
    )
    expect(rendered).toContain("개선·악화·무변화 모두의 근거로 읽지 않는다")
    expect(rendered).toContain(
      "  - 이 완결 쌍 4건의 구성(이 표가 아래 사례별 행에서 셈): " +
        "한 arm 이상이 endpoint 실패로 `false` 채점된 쌍 4건, 두 arm 모두 verifier 결과가 없는 쌍 3건. " +
        COMPOSITION_ATTRIBUTION +
        "verifier가 직접 낸 값은 8개 arm 중 1개이고, 그중 통과(`true`)는 0개다.",
    )
    expect(rendered).not.toContain("**측정 없음** — 실행 view가")
  })

  it("counts a refused or missing answer as an agent-caused false in the composition", async () => {
    // case-003's candidate answer is refused against a baseline timeout, and case-004's
    // candidate settled without an answer against a baseline `true`: both pairs are complete,
    // and neither `false` is a value the verifier produced.
    const created = await project({
      repeats: 2,
      baseline: (bundle) =>
        withOutcome(bundle, "case-003", { kind: "unknown", reason: "agent_timeout" }),
      candidate: (bundle) =>
        withOutcome(
          withOutcome(bundle, "case-003", {
            kind: "indeterminate",
            reason: "agent_answer",
            detail: "answer_malformed",
          }),
          "case-004",
          { kind: "unknown", reason: "agent_answer", detail: "no_answer" },
        ),
    })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    if (built.cases.status !== "measured") throw new Error("expected sealed cases")
    const rows = new Map(built.cases.value.map((row) => [row.caseId, row]))
    expect(rows.get("case-004")).toMatchObject({
      pair: "paired",
      missingReason: null,
      scoring: {
        baseline: { kind: "observed" },
        candidate: {
          kind: "endpoint_failure",
          reason: "agent_answer",
          detail: "no_answer",
          scoredAs: false,
        },
      },
    })
    expect(caseLine(rendered, "case-004")).toContain(
      "| `true` | 채점 `false` (verifier unknown — agent_answer: no_answer, endpoint 실패) | 성립 |",
    )
    expect(caseLine(rendered, "case-003")).toContain(
      "| 채점 `false` (verifier unknown — agent_timeout, endpoint 실패) " +
        "| 채점 `false` (verifier indeterminate — agent_answer: answer_malformed, endpoint 실패) | 성립 |",
    )
    expect(built.verdict.pointEstimate).toMatchObject({
      status: "measured",
      value: {
        completePairs: 4,
        composition: {
          status: "measured",
          value: {
            completePairs: 4,
            withEndpointFailure: 2,
            withoutVerifierValue: 1,
            verifierObservedValues: 5,
          },
        },
      },
    })
    expect(built.missing.endpointFailures).toMatchObject({
      status: "measured",
      value: { baseline: 2, candidate: 4, by_reason: { agent_timeout: 2, agent_answer: 4 } },
    })
    expect(rendered).toContain(COMPOSITION_ATTRIBUTION)
    expect(rendered).toContain(
      "endpoint 실패(`agent_timeout`·`agent_budget`·`agent_answer`)는 에이전트가 낸 결과로 보아",
    )
    expect(rendered).toContain("이 규칙은 verifier를 패치와 독립으로 만들지 않는다.")
  })

  it("refuses a view whose observed_effect is missing or malformed, naming the field", async () => {
    const created = await project(ENDPOINT_MIX)
    const source = await loadRunSummarySource({
      projectRoot: created.root,
      alias: created.alias,
      generatedAt: GENERATED_AT,
    })
    const { observed_effect: _removed, ...accounting } = source.view.accounting

    expect(() => observedEffect({ ...source.view, accounting })).toThrow(RunSummaryError)
    expect(() => observedEffect({ ...source.view, accounting })).toThrow(
      `the run view for "${created.alias}" carries no readable accounting.observed_effect (observed_effect: `,
    )
    const malformed = {
      ...source.view,
      accounting: {
        ...source.view.accounting,
        observed_effect: { status: "observed", stage: "same_batch", complete_pairs: 2 },
      },
    } as unknown as typeof source.view
    expect(() => observedEffect(malformed)).toThrow(/\(observed_effect\.estimate: [^)]+\)/)
    expect(() => observedEffect(malformed)).not.toThrow(/\[\s*\{/)
    // The same view with the field intact reads as the loader read it.
    expect(observedEffect(source.view)).toEqual(source.observedEffect)
  })

  it("keeps 측정 없음 for an evaluated run whose view measured no effect", async () => {
    const infra = { kind: "unknown", reason: "infra" } as const
    const created = await project({
      repeats: 2,
      candidate: (bundle) =>
        ["case-001", "case-003", "case-004", "case-006"].reduce(
          (current, caseId) => withOutcome(current, caseId, infra),
          bundle,
        ),
    })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(pairCountRows(built)[0]?.sealed.primaryCompletePairs).toBe(0)
    expect(built.verdict.pointEstimate.status).toBe("absent")
    expect(rendered).toContain(
      "- 관측 효과 추정: **측정 없음** — 실행 view가 완결 쌍이 있는 평가 단계를 찾지 못했다 " +
        "(\\`observed_effect: not_measured\\`). 이 run은 구간 근거를 봉인하지 않았다",
    )
    expect(rendered).not.toContain("관측 효과 점추정")
  })

  it("keeps 측정 없음 for a run that evaluated nothing", async () => {
    const created = await project({ stage: "stopped" })

    const built = await table(created)

    expect(built.verdict.pointEstimate.status).toBe("absent")
    expect(renderMarkdown(built)).toContain("- 관측 효과 추정: **측정 없음** — 실행 view가")
    // No evaluated stage means no pair counts, which is not the same as zero pairs.
    expect(built.pairCounts).toMatchObject({ status: "absent" })
    expect(built.pairCounts).not.toHaveProperty("value")
  })
})

describe("run summary table: cost coverage counts runner attempts only (v2, repeats 2)", () => {
  it("leaves usage-less verifier attempts out of the coverage and says none carried usage", async () => {
    const created = await project({
      ...ENDPOINT_MIX,
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          usage: { input: 10, output: 5, costUsd: 0.5 },
          repeatIndex: 0,
        },
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          operation: "verifier",
          repeatIndex: 0,
        },
      ],
    })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(built.cost).toMatchObject({
      runnerAttempts: 1,
      runnerAttemptsWithUsage: 1,
      verifierAttempts: 1,
    })
    expect(rendered).toContain(
      "- 추정 범위: 관측된 runner 시도 1건 중 1건이 usage를 보고했다. verifier 시도 1건은 저장된 관측 어느 것에도 usage가 없어 합계와 범위에 넣지 않았다",
    )
    expect(rendered).toContain("전체 청구량이 확인되는 것은 아니다")
    expect(rendered).not.toContain("**하한**")
    const verifierRow = built.attempts.rows.find((row) => row.operation === "verifier")
    expect(verifierRow?.usage).toEqual({
      status: "absent",
      reason: "이 verifier 시도의 저장된 관측에 usage가 없다",
    })
  })

  it("counts a verifier attempt's stored usage and brings verifier attempts into the coverage", async () => {
    const created = await project({
      ...ENDPOINT_MIX,
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          usage: { input: 10, output: 5, costUsd: 0.5 },
          repeatIndex: 0,
        },
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          operation: "verifier",
          usage: { input: 3, output: 2, costUsd: 0.25 },
          repeatIndex: 0,
        },
        {
          caseId: "case-003",
          variant: "baseline",
          reason: "completed",
          operation: "verifier",
          repeatIndex: 0,
        },
      ],
    })
    const source = await loadRunSummarySource({
      projectRoot: created.root,
      alias: created.alias,
      generatedAt: GENERATED_AT,
    })

    const built = buildRunSummaryTable(source)
    const rendered = renderMarkdown(built)

    expect(built.cost).toMatchObject({
      piReportedEstimateUsd: { status: "measured", value: 0.75 },
      inputTokens: { status: "measured", value: 13 },
      outputTokens: { status: "measured", value: 7 },
      runnerAttempts: 1,
      runnerAttemptsWithUsage: 1,
      verifierAttempts: 2,
      verifierAttemptsWithUsage: 1,
    })
    // The product's run view sums usage over every stored observation; the table now agrees.
    expect(source.view.accounting.cost).toEqual({
      status: "measured",
      pi_reported_estimate_usd: 0.75,
      lower_bound: true,
      usage_coverage: {
        runner_attempts: 1,
        runner_attempts_with_usage: 1,
        runner_attempts_with_unknown_cost: 0,
        verifier_attempts: 2,
        verifier_attempts_with_usage: 1,
        partial_usage_attempts: 0,
      },
    })
    expect(rendered).toContain(
      "- 추정 범위: 관측된 runner 시도 1건 중 1건이 usage를 보고했다. verifier 시도 2건 중 1건의 저장된 관측에 " +
        "usage가 있어, verifier 시도도 범위에 넣고 그 usage를 위 합계에 더했다",
    )
    expect(rendered).toContain(
      "- usage를 보고하지 않은 시도가 1건(runner 0건 · verifier 1건) 있으므로 위 금액은 보고된 사용량에 근거한 Pi 추정 **하한**이며 전체 추정 비용이 아니다.",
    )
    expect(rendered).not.toContain("하한이 아니라")
    expect(rendered).not.toContain("usage가 없어 합계와 범위에 넣지 않았다")
  })

  it("still calls the total a lower bound when a runner attempt reported no usage", async () => {
    const created = await project({
      ...ENDPOINT_MIX,
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          usage: { input: 10, output: 5, costUsd: 0.5 },
          repeatIndex: 0,
        },
        { caseId: "case-003", variant: "baseline", reason: "timeout", repeatIndex: 0 },
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          operation: "verifier",
          repeatIndex: 0,
        },
      ],
    })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(built.cost).toMatchObject({
      runnerAttempts: 2,
      runnerAttemptsWithUsage: 1,
      verifierAttempts: 1,
    })
    expect(rendered).toContain("관측된 runner 시도 2건 중 1건이 usage를 보고했다")
    expect(rendered).toContain(
      "- usage를 보고하지 않은 runner 시도가 1건 있으므로 위 금액은 보고된 사용량에 근거한 Pi 추정 **하한**이며 전체 추정 비용이 아니다.",
    )
    expect(rendered).not.toContain("하한이 아니라")
  })

  it("names a run whose only attempts were verifier attempts instead of reporting a zero", async () => {
    const created = await project({
      ...ENDPOINT_MIX,
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          operation: "verifier",
          repeatIndex: 0,
        },
      ],
    })

    const built = await table(created)

    expect(built.cost.piReportedEstimateUsd).toEqual({
      status: "absent",
      reason: "이 run에는 저장된 runner 시도가 없다",
    })
    expect(renderMarkdown(built)).not.toContain("하한이 아니라")
  })
})

describe("run summary table: what a run without a verdict renders", () => {
  it("says missing units are not measured instead of reporting zero", async () => {
    const created = await project({ stage: "stopped" })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(built.missing.sealed.status).toBe("absent")
    expect(built.missing.endpointFailures.status).toBe("absent")
    expect(built.cases.status).toBe("absent")
    expect(rendered).toContain("봉인된 결측 집계: **측정 없음**")
    expect(rendered).toContain("endpoint 실패: **측정 없음**")
    // The trap this guards: `ReportPayload.counts` sums over evaluated stages, so an
    // un-evaluated run yields zeroes that read like a clean result.
    expect(rendered).not.toContain("봉인된 결측 단위: 0")
    expect(rendered).not.toContain("endpoint 실패: 0")
  })

  it("leads with the classification and the stop reason, not with digests", async () => {
    const created = await project({ stage: "stopped" })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(["indeterminate", "incomplete"]).toContain(built.verdict.classification)
    const verdictLine = rendered.split("\n").find((line) => line.startsWith("**분류:"))
    expect(verdictLine).toContain(built.verdict.classification)
    expect(rendered.indexOf("## 판정")).toBeLessThan(rendered.indexOf("## 봉인된 값"))
    expect(built.verdict.stopReasons.join(" ")).toContain("partial")
    expect(rendered).toContain("## 사례별 결과")
    expect(rendered).toContain("모든 사례가 통과했다는 뜻이 아니라")
  })

  it("gives the run's own reason for the planned case count instead of asserting one", async () => {
    const created = await project({ stage: "stopped" })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(built.caseScope.plannedCases.status).toBe("absent")
    const reason =
      built.caseScope.plannedCases.status === "absent" ? built.caseScope.plannedCases.reason : ""
    expect(reason).toContain("no evaluated stage supplied case accounting")
    expect(rendered).toContain(`계획 사례 수: **측정 없음** — ${reason}`)
    // The claim this replaced said the number was unreadable while the report was holding it.
    expect(rendered).not.toContain("이 run에서는 읽을 수 없다")
    // None of the counts that are a bare 0 on an un-evaluated run may reach the page.
    expect(rendered).not.toContain("계획 쌍")
    expect(rendered).not.toContain("평가된 단계 수")
  })

  it("keeps the screening caveat tied to the authority values the run reports", async () => {
    const created = await project({ stage: "stopped" })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(built.verdict.humanReview).toBe("required")
    expect(rendered).toContain("선별(screening) 전용")
    expect(rendered).toContain("`human_review: required`를 요구하고")
    expect(rendered).not.toContain("권한 값이 선별 전용 계약과 다르다")
    expect(
      renderMarkdown({
        ...built,
        verdict: { ...built.verdict, mergeAuthorized: true },
      }),
    ).toContain("권한 값이 선별 전용 계약과 다르다")
  })

  it("names the cases the observations touched without calling them results", async () => {
    const created = await project({
      stage: "stopped",
      attempts: [
        { caseId: "case-001", variant: "baseline", reason: "timeout" },
        { caseId: "case-003", variant: "baseline", reason: "output_limit" },
      ],
    })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(built.attemptedCaseIds).toEqual(["case-001", "case-003"])
    expect(rendered).toContain("시도 기록이며 판정이 아니다")
    expect(rendered).toContain("종료 사유: output_limit 1 · timeout 1")
  })
})

describe("run summary table: cost", () => {
  it("reports no cost at all rather than zero when nothing recorded usage", async () => {
    const created = await project({
      attempts: [{ caseId: "case-001", variant: "baseline", reason: "timeout" }],
    })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(built.cost.piReportedEstimateUsd.status).toBe("absent")
    expect(rendered).toContain("Pi 추정 비용: **측정 없음**")
    expect(rendered).not.toContain("$0.000000")
  })

  it("calls a partially covered total a lower bound and never a bill", async () => {
    const created = await project({
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          usage: { input: 10, output: 5, costUsd: 0.5 },
        },
        { caseId: "case-003", variant: "baseline", reason: "timeout" },
      ],
    })

    const rendered = await markdown(created)

    expect(rendered).toContain("Pi가 자체 내장 가격표와 토큰 수로 계산한 추정치")
    expect(rendered).toContain("공급자 청구서도, 실제 결제액도 아니다")
    expect(rendered).toContain("관측된 runner 시도 2건 중 1건이 usage를 보고했다")
    expect(rendered).toContain("**하한**")
  })

  it("names a transport failure as a bound of zero rather than a measured zero", async () => {
    const created = await project({
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          usage: { input: 10, output: 5, costUsd: 0.5 },
        },
        {
          caseId: "case-003",
          variant: "baseline",
          reason: "completed",
          transportError: "Connection error.",
        },
      ],
    })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(built.cost.transportFailures).toBe(1)
    const row = built.attempts.rows.find((item) => item.caseId === "case-003")
    expect(row?.usage.status).toBe("absent")
    if (row?.usage.status !== "absent") throw new Error("expected an absent usage")
    expect(row.usage.reason).toContain("(connection_failed, no status code)")
    expect(row.usage.reason).not.toContain("Connection error.")
    expect(rendered).toContain("**하한**")
    expect(rendered).toContain("전송 단계 실패(agent_transport)")
    expect(rendered).not.toContain("$0.000000")
  })

  it("accounts for the wall time a connectivity wait spent outside any attempt", async () => {
    const created = await project({
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          transportError: "Connection error.",
        },
      ],
      // The wait names the transport-failed attempt it followed; a sealed result refuses any other.
      transportWaits: [["summary-attempt-0", 105, "connected"]],
    })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(built.downtime).toMatchObject({ waits: 1, totalSeconds: 105 })
    expect(rendered).toContain("## 연결 대기")
    expect(rendered).toContain("대기 1건, 합계 105초.")
    expect(rendered).toContain("connected")
  })

  it("says a wait the run never finished was cut short rather than calling it an outcome", async () => {
    const created = await project({
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          transportError: "Connection error.",
        },
      ],
      transportWaits: [["summary-attempt-0", 45, "waiting"]],
    })

    const rendered = renderMarkdown(await table(created))

    expect(rendered).toContain("대기 1건, 합계 45초. 1건(결과 `waiting`)은 대기가 끝나기 전에")
    expect(rendered).toContain("| waiting |")
  })

  /**
   * A transport failure is a missing unit under `infra`, never an endpoint failure, so the
   * endpoint line must not name it and the missing section must say how much of `infra` the
   * network decided.
   */
  it("names how many infra missing units were transport failures and keeps them out of endpoint failures", async () => {
    const created = await project({
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          transportError: "Connection error.",
        },
        {
          caseId: "case-003",
          variant: "candidate",
          reason: "completed",
          transportError: "Request timed out.",
        },
        { caseId: "case-003", variant: "baseline", reason: "timeout" },
      ],
    })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(built.missing.transportFailures).toBe(2)
    expect(rendered).toContain("- 전송 단계 실패(agent_transport) 시도: 2건.")
    expect(rendered).toContain("infra 결측으로 셌다")
    const endpointLine = rendered
      .split("\n")
      .find((line) => line.startsWith("  - 사유별: agent_timeout"))
    expect(endpointLine).toBeDefined()
    expect(endpointLine).not.toContain("agent_transport")
  })

  /**
   * A resume replays stored attempts without their answers, and those units are sealed as
   * `infra`. Without this line a reader of a resumed pilot sees a large `infra` count and
   * concludes the infrastructure failed.
   */
  it("says how many units a resume cost and that they are not infrastructure failures", async () => {
    const created = await project({
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          usage: { input: 10, output: 5, costUsd: 0.5 },
        },
        {
          caseId: "case-003",
          variant: "baseline",
          reason: "completed",
          usage: { input: 10, output: 5, costUsd: 0.5 },
        },
      ],
      resumeReplays: ["summary-attempt-0", "summary-attempt-1"],
    })

    const built = await table(created)
    const rendered = renderMarkdown(built)

    expect(built.missing.resumeReplays).toBe(2)
    expect(rendered).toContain("- 재개로 잃은 단위: 2건.")
    expect(rendered).toContain("인프라 장애가 아니다")
    // The run view's own limitation reaches the table's limitation section as well.
    expect(built.limitations).toContain(resumeReplayLimitation(2))
    expect(rendered).toContain("This run was resumed after an interruption: 2 runner attempts")
  })

  it("prints no resume line for a run that was never resumed at a cost", async () => {
    const created = await project({
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          usage: { input: 10, output: 5, costUsd: 0.5 },
        },
      ],
    })

    const built = await table(created)

    expect(built.missing.resumeReplays).toBe(0)
    expect(renderMarkdown(built)).not.toContain("재개로 잃은 단위")
    expect(built.limitations.some((line) => line.includes("was resumed"))).toBe(false)
  })

  it("states zero transport failures explicitly rather than leaving the line out", async () => {
    const created = await project({
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          usage: { input: 10, output: 5, costUsd: 0.5 },
        },
      ],
    })

    const rendered = renderMarkdown(await table(created))

    expect(rendered).toContain("- 전송 단계 실패(agent_transport) 시도: 0건.")
  })

  it("says a run never waited rather than printing an empty downtime table", async () => {
    const created = await project({
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          usage: { input: 10, output: 5, costUsd: 0.5 },
        },
      ],
    })

    const rendered = renderMarkdown(await table(created))

    expect(rendered).toContain("저장된 연결 대기 기록이 0건이다")
  })

  it("names a plan that never declared a thinking level instead of printing the default", async () => {
    const created = await project({ runner: "pi" })

    const built = await table(created)

    const row = built.policy.find((item) => item.label === "runner thinking level")
    expect(row?.value.status).toBe("absent")
    expect(row?.value.status === "absent" && row.value.reason).toContain("max")
    expect(row?.value.status === "absent" && row.value.reason).toContain("선언하지 않았다")
  })
})

/** The sentences only a companion-test case makes true; none may reach any other table. */
const COMPANION_CLAIMS = [
  "사례의 커밋과 같은 커밋에서 온 동반 테스트로 취급한다",
  "**채점기는 패치와 독립이 아니며**",
  "`held_out`에도 독립성이 없다",
] as const

const NOT_COMPANION =
  "출처 종류가 `git_pr`가 아니고 동반 테스트 표식(`companion-test-`)이 없다. " +
  "채점기가 패치와 독립인지는 이 표가 검증하지 않는다."

const UNKNOWN_TAIL =
  "이 표는 채점기가 사례와 같은 커밋에서 왔는지도, 패치와 독립인지도 주장하지 않는다."

describe("run summary table: where the cases and their grader came from", () => {
  it("reads the fixture's synthetic evalset and prints none of the companion-test claims", async () => {
    const created = await project()

    const built = await table(created)
    const rendered = renderMarkdown(built)
    const measured = measuredCaseIds(built)

    expect(measured.size).toBeGreaterThan(0)
    expect(measured.size).toBeLessThan(6)
    expect(built.provenance).toMatchObject({
      evalsetId: "synthetic-contract-v1",
      classification: "synthetic_fixture",
      cases: 6,
      boundBy: "evidence_digest",
      groups: [
        {
          sourceKind: "synthetic",
          verifierId: "synthetic-exit-code-v1",
          grader: "not_companion_test",
          cases: 6,
          measuredCases: measured.size,
        },
      ],
    })
    expect(rendered).toContain(
      "- 사례와 채점기의 출처 (승인 evalset `synthetic-contract-v1` · 분류 `synthetic_fixture` · " +
        "승인 evalset 전체 사례 6건의 봉인된 표식):",
    )
    expect(rendered).toContain(
      `  - \`synthetic\`(합성) 사례 6건(이 run이 측정한 사례 ${measured.size}건), ` +
        `채점기 \`synthetic-exit-code-v1\`: ${NOT_COMPANION}`,
    )
    expect(rendered).toContain(
      "  - 이 evalset의 digest는 평가된 각 단계의 채점기 증거가 가리키는 evalset digest와 같다.",
    )
    for (const claim of COMPANION_CLAIMS) expect(rendered).not.toContain(claim)
    expect(rendered).not.toContain("goppi 자신의 이력")
    // The general caveats stay whatever the provenance is.
    expect(rendered).toContain("선별(screening) 전용")
    expect(rendered).toContain("- 개선 주장은 하지 않는다.")
    expect(rendered).toContain("**Pi가 자체 내장 가격표와 토큰 수로 계산한 추정치**")
    expect(built.source.readPaths).toContain(`${approvedDirectory(created)}/evalset.json`)
  })

  it("counts stage rows apart from distinct cases", async () => {
    const built = await table(await project({ pauseAfter: "held_in" }))
    if (built.cases.status !== "measured") throw new Error("expected sealed cases")
    const rows = built.cases.value.length
    const distinct = measuredCaseIds(built).size

    expect(rows).toBeGreaterThan(distinct)
    expect(renderMarkdown(built)).toContain(
      `봉인된 실행 attestation이 나열하는 단계별 행 ${rows}개(고유 사례 ${distinct}건).`,
    )
    expect(built.provenance.groups[0]?.measuredCases).toBe(distinct)
  })

  it("says only the approval receipt binds the evalset of a run that evaluated nothing", async () => {
    const built = await table(await project({ stage: "stopped" }))
    const rendered = renderMarkdown(built)

    expect(built.provenance.boundBy).toBe("approval_receipt_only")
    expect(built.provenance.groups[0]?.measuredCases).toBe(0)
    expect(rendered).toContain(
      "  - 이 run에는 평가된 단계가 없어 대조할 채점기 증거가 없다. 그래서 이 evalset은 계획의 승인 " +
        "receipt로만 이 run에 묶여 있다.",
    )
    expect(rendered).not.toContain("채점기 증거가 가리키는 evalset digest와 같다")
  })

  it("keeps the companion-test disclaimer for a git-task evalset", async () => {
    const source = await sourceOf(await project())
    const companion = evalsetOf(Array(4).fill(["git_pr", COMPANION_TEST_VERIFIER_ID]))

    const built = buildRunSummaryTable({ ...source, evalset: companion })
    const rendered = renderMarkdown(built)
    const measured = measuredIn(built, companion)

    expect(measured).toBeGreaterThan(0)
    expect(built.provenance.groups).toEqual([
      {
        sourceKind: "git_pr",
        verifierId: "companion-test-vitest-v1",
        grader: "companion_test",
        cases: 4,
        measuredCases: measured,
      },
    ])
    expect(rendered).toContain(
      `  - \`git_pr\`(커밋 이력) 사례 4건(이 run이 측정한 사례 ${measured}건), 채점기 ` +
        "`companion-test-vitest-v1`: 출처 종류가 `git_pr`이고 채점기 id가 `companion-test-`로 시작하는 " +
        "표식이 붙어 있어, 사례의 커밋과 같은 커밋에서 온 동반 테스트로 취급한다. **채점기는 패치와 " +
        "독립이 아니며**, 사례가 저장소 자신의 커밋 이력이면 `held_out`에도 독립성이 없다.",
    )
    expect(rendered).toContain("선별(screening) 전용")
    expect(rendered).toContain("- 개선 주장은 하지 않는다.")
  })

  it("prints no companion-test claim for a hand-written evalset with its own verifier", async () => {
    const source = await sourceOf(await project())
    const manual = evalsetOf(Array(3).fill(["manual", "goppi-demo-text-json-v1"]))

    const built = buildRunSummaryTable({ ...source, evalset: manual })
    const rendered = renderMarkdown(built)

    expect(built.provenance.classification).toBe("curated_development")
    expect(built.provenance.groups).toEqual([
      {
        sourceKind: "manual",
        verifierId: "goppi-demo-text-json-v1",
        grader: "not_companion_test",
        cases: 3,
        measuredCases: measuredIn(built, manual),
      },
    ])
    expect(rendered).toContain(`, 채점기 \`goppi-demo-text-json-v1\`: ${NOT_COMPANION}`)
    expect(rendered).toContain("  - `manual`(직접 작성) 사례 3건(이 run이 측정한 사례 ")
    for (const claim of COMPANION_CLAIMS) expect(rendered).not.toContain(claim)
    // Nor an origin claim the labels cannot carry, nor the opposite overclaim.
    expect(rendered).not.toContain("커밋 이력에서 오지 않았다")
    expect(rendered).not.toContain("패치와 독립이다")
  })

  it("says the grader's provenance is unknown when the label and the source disagree", async () => {
    const source = await sourceOf(await project())
    const unsettled = evalsetOf([
      ["git_pr", "handwritten-git-verifier-v1"],
      ["git_pr", "handwritten-git-verifier-v1"],
      ["manual", COMPANION_TEST_VERIFIER_ID],
    ])

    const built = buildRunSummaryTable({ ...source, evalset: unsettled })
    const rendered = renderMarkdown(built)

    expect(
      built.provenance.groups.map(({ sourceKind, verifierId, grader, cases }) => ({
        sourceKind,
        verifierId,
        grader,
        cases,
      })),
    ).toEqual([
      {
        sourceKind: "git_pr",
        verifierId: "handwritten-git-verifier-v1",
        grader: "unknown",
        cases: 2,
      },
      { sourceKind: "manual", verifierId: "companion-test-vitest-v1", grader: "unknown", cases: 1 },
    ])
    expect(rendered).toContain(
      ", 채점기 `handwritten-git-verifier-v1`: **출처를 알 수 없다** — 출처 종류는 `git_pr`이지만 " +
        `채점기에 동반 테스트 표식(\`companion-test-\`)이 없다. ${UNKNOWN_TAIL}`,
    )
    expect(rendered).toContain(
      ", 채점기 `companion-test-vitest-v1`: **출처를 알 수 없다** — 채점기에 동반 테스트 표식" +
        `(\`companion-test-\`)이 있지만 출처 종류가 \`git_pr\`가 아니다. ${UNKNOWN_TAIL}`,
    )
    for (const claim of COMPANION_CLAIMS) expect(rendered).not.toContain(claim)
  })

  it("reads one verifier id under two source kinds as two groups", async () => {
    const source = await sourceOf(await project())
    const split = evalsetOf([
      ["git_pr", COMPANION_TEST_VERIFIER_ID],
      ["manual", COMPANION_TEST_VERIFIER_ID],
      ["git_pr", COMPANION_TEST_VERIFIER_ID],
    ])

    const built = buildRunSummaryTable({ ...source, evalset: split })

    expect(
      built.provenance.groups.map(({ sourceKind, grader, cases }) => [sourceKind, grader, cases]),
    ).toEqual([
      ["git_pr", "companion_test", 2],
      ["manual", "unknown", 1],
    ])
  })

  it("requires the companion label as a prefix, not anywhere in the id", async () => {
    const source = await sourceOf(await project())
    const lookalike = evalsetOf([
      ["git_pr", "x-companion-test-y"],
      ["git_pr", "x-companion-test-y"],
    ])

    const built = buildRunSummaryTable({ ...source, evalset: lookalike })

    expect(built.provenance.groups.map((group) => group.grader)).toEqual(["unknown"])
    for (const claim of COMPANION_CLAIMS) expect(renderMarkdown(built)).not.toContain(claim)
  })

  it("scopes the companion-test claims to the companion cases of a mixed evalset", async () => {
    const source = await sourceOf(await project())
    const mixed = evalsetOf([
      ["manual", "goppi-demo-text-json-v1"],
      ["git_pr", COMPANION_TEST_VERIFIER_ID],
      ["manual", "goppi-demo-text-json-v1"],
    ])

    const rendered = renderMarkdown(buildRunSummaryTable({ ...source, evalset: mixed }))
    const lines = rendered
      .split("\n")
      .filter((line) => line.startsWith("  - `") && line.includes(", 채점기 "))

    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain("`git_pr`(커밋 이력) 사례 1건")
    expect(lines[0]).toContain("**채점기는 패치와 독립이 아니며**")
    expect(lines[1]).toContain("`manual`(직접 작성) 사례 2건")
    expect(lines[1]).not.toContain("동반 테스트로 취급한다")
  })

  it("carries the provenance in the v3 JSON artifact", async () => {
    const built = await table(await project())

    const parsed = JSON.parse(renderJson(built)) as RunSummaryTable

    expect(parsed.schema).toBe("goppi.run_summary_table.v3")
    expect(parsed.provenance.evalsetDigest).toBe(createEvalset().content_digest)
    expect(parsed.provenance.boundBy).toBe("evidence_digest")
    expect(parsed.provenance.groups.map((group) => group.grader)).toEqual(["not_companion_test"])
  })
})

describe("run summary table: the JSON artifact", () => {
  it("carries the unrounded estimate the Markdown rounds", async () => {
    const created = await project({
      attempts: [
        {
          caseId: "case-001",
          variant: "baseline",
          reason: "completed",
          usage: { input: 1, output: 1, costUsd: 0.023275929999999997 },
        },
      ],
    })

    const built = await table(created)

    expect(renderJson(built)).toContain("0.023275929999999997")
    expect(renderMarkdown(built)).toContain("$0.023276 (반올림; 정확한 값은 JSON 산출물)")
  })
})

describe("run summary table: refusals", () => {
  it("refuses an alias that does not resolve", async () => {
    const created = await project()

    await expect(
      loadRunSummarySource({
        projectRoot: created.root,
        alias: "no-such-run",
        generatedAt: GENERATED_AT,
      }),
    ).rejects.toThrow(/cannot load run "no-such-run"/u)
  })

  it("refuses an alias that is not a valid alias at all", async () => {
    const created = await project()

    await expect(
      loadRunSummarySource({
        projectRoot: created.root,
        alias: "../../etc/passwd",
        generatedAt: GENERATED_AT,
      }),
    ).rejects.toThrow(RunSummaryError)
  })

  it("refuses a project with no local integrity key", async () => {
    const empty = await mkdtemp(join(tmpdir(), "goppi-run-summary-empty-"))
    extraRoots.push(empty)

    await expect(
      loadRunSummarySource({ projectRoot: empty, alias: "anything", generatedAt: GENERATED_AT }),
    ).rejects.toThrow(/integrity key/u)
  })

  it("refuses a reservation whose stored result is gone", async () => {
    const created = await project()
    await rm(resultPath(created), { force: true })

    await expect(
      loadRunSummarySource({
        projectRoot: created.root,
        alias: created.alias,
        generatedAt: GENERATED_AT,
      }),
    ).rejects.toThrow(/is not a completed run/u)
  })

  it("says a reserved run sealed no result instead of reporting a filesystem error", async () => {
    // What a run that is still executing looks like on disk: the alias resolves, the run
    // directory holds work in progress, and `local-result.json` is not there yet.
    const created = await project()
    await rm(resultPath(created), { force: true })
    await writeFile(join(dirname(resultPath(created)), "docker-observations"), "", { mode: 0o600 })

    await expect(
      loadRunSummarySource({
        projectRoot: created.root,
        alias: created.alias,
        generatedAt: GENERATED_AT,
      }),
    ).rejects.toThrow(/is reserved \(run sha256:[a-f0-9]{64}\) but has sealed no result/u)
    await expect(
      loadRunSummarySource({
        projectRoot: created.root,
        alias: created.alias,
        generatedAt: GENERATED_AT,
      }),
    ).rejects.toThrow(/holds artifacts, docker-observations, stages, which is work in progress/u)
  })

  it("keeps the generic message for a result that is present but unreadable", async () => {
    const created = await project()
    await overwrite(resultPath(created), "{ truncated")

    await expect(
      loadRunSummarySource({
        projectRoot: created.root,
        alias: created.alias,
        generatedAt: GENERATED_AT,
      }),
    ).rejects.toThrow(/cannot load run "summary-fixture"/u)
  })

  it("refuses a stored result that is not JSON", async () => {
    const created = await project()
    await overwrite(resultPath(created), "{ truncated")

    await expect(
      loadRunSummarySource({
        projectRoot: created.root,
        alias: created.alias,
        generatedAt: GENERATED_AT,
      }),
    ).rejects.toThrow(/is not a completed run/u)
  })

  it("refuses a stored result whose authentication tag was changed", async () => {
    const created = await project()
    const stored = JSON.parse(await readFile(resultPath(created), "utf8")) as Record<
      string,
      unknown
    >
    await overwrite(
      resultPath(created),
      JSON.stringify({ ...stored, authentication_tag: `sha256:${"0".repeat(64)}` }),
    )

    await expect(
      loadRunSummarySource({
        projectRoot: created.root,
        alias: created.alias,
        generatedAt: GENERATED_AT,
      }),
    ).rejects.toThrow(/LOCAL_RUN_AUTHENTICATION_FAILED/u)
  })

  it("refuses when the sealed plan the run names is missing", async () => {
    const created = await project({ format: "current" })
    await rm(
      join(
        created.root,
        ".goppi/docker-plans",
        `${created.plan.content_digest.slice("sha256:".length)}.json`,
      ),
      { force: true },
    )

    await expect(
      loadRunSummarySource({
        projectRoot: created.root,
        alias: created.alias,
        generatedAt: GENERATED_AT,
      }),
    ).rejects.toThrow(/names sealed plan/u)
  })

  it("refuses when the approved evalset the plan names is missing", async () => {
    const created = await project({ format: "current" })
    await rm(join(created.root, approvedDirectory(created)), { recursive: true, force: true })

    await expect(sourceOf(created)).rejects.toThrow(
      /names approved evalset .* cannot be read, so no table is written/su,
    )
  })

  it("refuses an approved evalset that is not the one the evidence was measured against", async () => {
    const created = await project({ format: "current" })
    await rm(join(created.root, approvedDirectory(created)), { recursive: true, force: true })
    // A well-formed approval of a different evalset, stored where the plan looks for its own.
    await writeApprovedEvalset(
      created.root,
      evalsetOf(Array(6).fill(["manual", "goppi-demo-text-json-v1"])),
    )

    // `goppi report`'s own checks reopen the evidence against the stored evalset first.
    await expect(sourceOf(created)).rejects.toThrow(
      /does not pass the checks `goppi report` performs: STAGE_RESULT_INVALID/u,
    )
  })

  it("refuses when only one arm's evidence names a different evalset", async () => {
    const created = await project()
    const path = join(created.root, evidencePath(evidenceDigest(created)))
    const measured = VerifierEvidenceBundleSchema.parse(JSON.parse(await readFile(path, "utf8")))
    const approved = measured.evalset_digest
    // The cycle refuses such a bundle when it seals a stage, so only the check itself can see one.
    const other = { ...measured, evalset_digest: `sha256:${"e".repeat(64)}` }

    expect(() =>
      assertMeasuredAgainst(approved, [{ baseline: measured, candidate: measured }], created.alias),
    ).not.toThrow()
    for (const stage of [
      { baseline: other, candidate: measured },
      { baseline: measured, candidate: other },
    ]) {
      expect(() => assertMeasuredAgainst(approved, [stage], created.alias)).toThrow(
        /was measured against evalset sha256:e{64}, but run .* names approved evalset/u,
      )
    }
  })

  it("reads an arm's evidence only when it is present, parses and carries the named digest", async () => {
    // `goppi report`'s checks reopen this evidence first, so the table's own read refuses only
    // evidence that changed in between; it is exercised here directly.
    const created = await project({ format: "current" })
    const digest = evidenceDigest(created)
    const path = join(created.root, evidencePath(digest))
    const stored = VerifierEvidenceBundleSchema.parse(JSON.parse(await readFile(path, "utf8")))
    await expect(
      readEvidenceBundle(created.root, digest, created.alias, "same_batch"),
    ).resolves.toEqual(stored)

    await overwrite(
      path,
      JSON.stringify(withOutcome(stored, "case-001", { kind: "unknown", reason: "swapped" })),
    )
    await expect(
      readEvidenceBundle(created.root, digest, created.alias, "same_batch"),
    ).rejects.toThrow(/carries content digest sha256:[0-9a-f]{64} but run .*is not the evidence/su)

    await rm(path)
    await expect(
      readEvidenceBundle(created.root, digest, created.alias, "same_batch"),
    ).rejects.toThrow(/cannot be read from .*Per-case results are unavailable/su)
  })

  it("refuses when an arm's verifier evidence is missing", async () => {
    const created = await project({ format: "current" })
    const digest = evidenceDigest(created)
    await rm(join(created.root, evidencePath(digest)), { force: true })

    await expect(
      loadRunSummarySource({
        projectRoot: created.root,
        alias: created.alias,
        generatedAt: GENERATED_AT,
      }),
    ).rejects.toThrow(
      // `goppi report`'s own checks reopen every arm's evidence before the table does.
      /does not pass the checks `goppi report` performs: ENOENT.*evidence\/verifier/su,
    )
  })

  it("refuses a historical run whose verifier evidence is missing before reading its plan", async () => {
    // A historical result is re-verified against its stored evidence when it is loaded, so the
    // run itself does not load and no table is built from the part that remains.
    const created = await project()
    await rm(join(created.root, evidencePath(evidenceDigest(created))), { force: true })

    await expect(sourceOf(created)).rejects.toThrow(
      /cannot load run "summary-fixture".*LOCAL_RUN_FIXED_PROGRAM_EVIDENCE_UNVERIFIED/su,
    )
  })

  it("refuses evidence stored under a digest that is not its own", async () => {
    const created = await project({ format: "current" })
    const digest = evidenceDigest(created)
    const path = join(created.root, evidencePath(digest))
    const stored = VerifierEvidenceBundleSchema.parse(JSON.parse(await readFile(path, "utf8")))
    // A well-formed bundle that is simply not the one the receipt named.
    await overwrite(
      path,
      JSON.stringify(withOutcome(stored, "case-001", { kind: "unknown", reason: "substituted" })),
    )

    await expect(
      loadRunSummarySource({
        projectRoot: created.root,
        alias: created.alias,
        generatedAt: GENERATED_AT,
      }),
    ).rejects.toThrow(
      /does not pass the checks `goppi report` performs: LOCAL_REPEAT_BUNDLE_MISMATCH/u,
    )
  })
})

describe("run summary table: arguments and output location", () => {
  it("requires a run alias", () => {
    expect(() => parseArguments([])).toThrow(/pass --run <alias>/u)
    expect(() => parseArguments(["--run"])).toThrow(/--run needs a value/u)
    expect(() => parseArguments(["--reports", "x"])).toThrow(/invalid arguments/u)
    expect(() => parseArguments(["--run", "../escape"])).toThrow(/not a valid run alias/u)
  })

  it("rejects a repeated flag rather than silently keeping the last one", () => {
    expect(() => parseArguments(["--run", "a", "--run", "b"])).toThrow(/--run twice/u)
    expect(() => parseArguments(["--run", "a", "--project", "x", "--project", "y"])).toThrow(
      /--project twice/u,
    )
    expect(() => parseArguments(["--run", "a", "--out-dir", "x", "--out-dir", "y"])).toThrow(
      /--out-dir twice/u,
    )
  })

  it("refuses to write its output into the project it is summarising", async () => {
    await expect(assertOutsideProject("/p/qa-evidence", "/p")).rejects.toThrow(
      /refusing to write into/u,
    )
    await expect(assertOutsideProject("/p", "/p")).rejects.toThrow(/refusing to write into/u)
    await expect(assertOutsideProject("/elsewhere/qa-evidence", "/p")).resolves.toBeUndefined()
  })
})

describe("run summary table: the output directory guard on a real filesystem", () => {
  it("refuses a symlink that points back into the project, and writes nothing", async () => {
    const created = await project()
    const outside = await mkdtemp(join(tmpdir(), "goppi-run-summary-link-"))
    extraRoots.push(outside)
    // `resolve` does not follow this link, so a textual comparison would call it outside.
    await symlink(created.root, join(outside, "project"), "dir")
    const out = join(outside, "project", "qa-evidence")

    await expectRefusalWroteNothing(created, out, /refusing to write into/u)
  })

  it("refuses a child directory whose name merely starts with two dots", async () => {
    const created = await project()
    // `relative()` yields "..evidence", which a startsWith("..") test reads as an escape.
    const out = join(created.root, "..evidence")

    await expectRefusalWroteNothing(created, out, /refusing to write into/u)
    await expect(stat(out)).rejects.toThrow()
  })

  it("writes into a sibling directory that only looks like an escape", async () => {
    const created = await project()
    const out = `${created.root}-out`
    extraRoots.push(out)

    const result = await invoke([
      "--project",
      created.root,
      "--run",
      created.alias,
      "--out-dir",
      out,
    ])

    expect(result.code).toBe(0)
    expect(await readdir(out)).toContain(`run-summary-${created.alias}.md`)
  })
})

describe("run summary table: the command", () => {
  it("writes both artifacts for a run it can read", async () => {
    const created = await project()
    const out = await mkdtemp(join(tmpdir(), "goppi-run-summary-out-"))
    extraRoots.push(out)

    const result = await invoke([
      "--project",
      created.root,
      "--run",
      created.alias,
      "--out-dir",
      out,
    ])

    expect(result.code).toBe(0)
    expect(result.stdout).toContain("human_review required")
    expect(await readFile(join(out, `run-summary-${created.alias}.md`), "utf8")).toContain(
      "# 실행 요약",
    )
    expect(
      JSON.parse(await readFile(join(out, `run-summary-${created.alias}.json`), "utf8")),
    ).toMatchObject({ schema: "goppi.run_summary_table.v3" })
  })

  it.each([
    {
      label: "the stored result is gone",
      expected: /has sealed no result/u,
      damage: async (created: RunProject) => rm(resultPath(created), { force: true }),
    },
    {
      label: "the run directory was never written",
      expected: /has sealed no result/u,
      damage: async (created: RunProject) =>
        rm(dirname(resultPath(created)), { recursive: true, force: true }),
    },
    {
      label: "the stored result is not JSON",
      expected: /is not a completed run/u,
      damage: async (created: RunProject) => overwrite(resultPath(created), "{ truncated"),
    },
    {
      label: "the authentication tag was changed",
      expected: /LOCAL_RUN_AUTHENTICATION_FAILED/u,
      damage: async (created: RunProject) => {
        const stored = JSON.parse(await readFile(resultPath(created), "utf8")) as Record<
          string,
          unknown
        >
        await overwrite(
          resultPath(created),
          JSON.stringify({ ...stored, authentication_tag: `sha256:${"0".repeat(64)}` }),
        )
      },
    },
    {
      label: "the sealed plan is missing",
      expected: /names sealed plan/u,
      damage: async (created: RunProject) =>
        rm(
          join(
            created.root,
            ".goppi/docker-plans",
            `${created.plan.content_digest.slice("sha256:".length)}.json`,
          ),
          { force: true },
        ),
    },
    {
      label: "an arm's verifier evidence is missing",
      expected: /does not pass the checks `goppi report` performs: ENOENT.*evidence\/verifier/su,
      damage: async (created: RunProject) =>
        rm(join(created.root, evidencePath(evidenceDigest(created))), { force: true }),
    },
    {
      label: "the stored evidence is not the evidence the run measured",
      expected: /does not pass the checks `goppi report` performs: LOCAL_REPEAT_BUNDLE_MISMATCH/u,
      damage: async (created: RunProject) => {
        const path = join(created.root, evidencePath(evidenceDigest(created)))
        const stored = VerifierEvidenceBundleSchema.parse(JSON.parse(await readFile(path, "utf8")))
        await overwrite(
          path,
          JSON.stringify(withOutcome(stored, "case-001", { kind: "unknown", reason: "swapped" })),
        )
      },
    },
  ])("refuses through the command and writes nothing when $label", async ({ expected, damage }) => {
    const created = await project({ format: "current" })
    await damage(created)

    await expectRefusalWroteNothing(
      created,
      join(await temporaryDirectory("goppi-run-summary-out-"), "deep", "nested"),
      expected,
    )
  })

  it("refuses an alias the project never reserved and writes nothing", async () => {
    const created = await project()
    const out = await mkdtemp(join(tmpdir(), "goppi-run-summary-out-"))
    extraRoots.push(out)
    const before = await treeSnapshot(created.root)

    const result = await invoke([
      "--project",
      created.root,
      "--run",
      "no-such-run",
      "--out-dir",
      out,
    ])

    expect(result.code).toBe(1)
    expect(result.stderr).toMatch(/cannot load run "no-such-run"/u)
    expect(await readdir(out)).toEqual([])
    expect(await treeSnapshot(created.root)).toEqual(before)
  })

  it("does not create the output directory when it refuses", async () => {
    const created = await project()
    const parent = await mkdtemp(join(tmpdir(), "goppi-run-summary-out-"))
    extraRoots.push(parent)
    const out = join(parent, "deep", "nested")
    await rm(resultPath(created), { force: true })

    const result = await invoke([
      "--project",
      created.root,
      "--run",
      created.alias,
      "--out-dir",
      out,
    ])

    expect(result.code).toBe(1)
    await expect(stat(out)).rejects.toThrow()
    expect(await readdir(parent)).toEqual([])
  })

  it("removes the previous table for this alias rather than leaving it beside a refusal", async () => {
    const created = await project()
    const out = await mkdtemp(join(tmpdir(), "goppi-run-summary-out-"))
    extraRoots.push(out)
    const first = await invoke([
      "--project",
      created.root,
      "--run",
      created.alias,
      "--out-dir",
      out,
    ])
    expect(first.code).toBe(0)
    expect(await readdir(out)).toHaveLength(2)

    await overwrite(resultPath(created), "{ truncated")
    const second = await invoke([
      "--project",
      created.root,
      "--run",
      created.alias,
      "--out-dir",
      out,
    ])

    expect(second.code).toBe(1)
    // A presenter who misses the non-zero exit must not find yesterday's complete table.
    expect(await readdir(out)).toEqual([])
  })
})

/**
 * A refusal that leaves the output directory empty (or absent) and the summarised project
 * byte-for-byte unchanged, which is the property every refusal path claims and none of the
 * loader-level tests can prove: `loadRunSummarySource` contains no write code at all.
 */
async function expectRefusalWroteNothing(
  created: RunProject,
  out: string,
  expected: RegExp,
): Promise<void> {
  extraRoots.push(out)
  const before = await treeSnapshot(created.root)

  const result = await invoke(["--project", created.root, "--run", created.alias, "--out-dir", out])

  expect(result.code).toBe(1)
  expect(result.stderr).toMatch(expected)
  expect(await listing(out)).toEqual([])
  expect(await treeSnapshot(created.root)).toEqual(before)
}

async function listing(directory: string): Promise<readonly string[]> {
  try {
    return await readdir(directory)
  } catch {
    return []
  }
}

/** Content hash and mtime of every file under a root, so a silent write cannot hide. */
async function treeSnapshot(root: string): Promise<readonly string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const rows = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name)
        const [content, stats] = await Promise.all([readFile(path), stat(path)])
        return `${relative(root, path)} ${createHash("sha256").update(content).digest("hex")} ${stats.mtimeMs}`
      }),
  )
  return rows.sort()
}

function pairCountRows(built: RunSummaryTable) {
  if (built.pairCounts.status !== "measured") throw new Error("expected sealed pair counts")
  return built.pairCounts.value
}

/** The one case-table row for a case; the missing table's rows start with the same cell. */
function caseLine(rendered: string, caseId: string): string | undefined {
  return rendered
    .split("\n")
    .find((line) => line.startsWith(`| \`${caseId}\` | same_batch | explore |`))
}

function labelled(
  rows: readonly Readonly<{ label: string; value: { status: string; value?: string } }>[],
  label: string,
): string | undefined {
  const row = rows.find((item) => item.label === label)
  return row?.value.status === "measured" ? row.value.value : undefined
}

function resultPath(created: RunProject): string {
  return join(
    created.root,
    ".goppi/runs",
    created.result.cycle.run_id.slice("sha256:".length),
    "local-result.json",
  )
}

function approvedDirectory(created: RunProject): string {
  return `.goppi/evalset/approved/${created.plan.approved_draft.slice("sha256:".length)}`
}

/**
 * A sealed evalset whose cases carry the given source kinds and verifier ids, in order. The
 * digest is recomputed and the schema re-applied, so it is an evalset the product would accept.
 */
function evalsetOf(cases: readonly (readonly [EvalCase["source"]["kind"], string])[]): Evalset {
  const { content_digest: _digest, ...base } = createEvalset(
    cases.map((_, index) => `case-${String(index + 1).padStart(3, "0")}`),
  )
  const payload = {
    ...base,
    classification: cases.every(([kind]) => kind === "synthetic")
      ? "synthetic_fixture"
      : "curated_development",
    cases: base.cases.map((evalCase, index) => {
      const [kind, verifierId] = cases[index] ?? ["synthetic", "synthetic-exit-code-v1"]
      return {
        ...evalCase,
        source: { ...evalCase.source, kind },
        verifier: { ...evalCase.verifier, verifier_id: verifierId },
      }
    }),
  }
  return EvalsetSchema.parse({ ...payload, content_digest: calculateEvalsetDigest(payload) })
}

/** The baseline evidence digest of the run's only evaluated stage. */
function evidenceDigest(created: RunProject): string {
  const stage = created.result.cycle.stage_artifacts.find(
    (artifact) => artifact.status === "evaluated",
  )
  if (stage === undefined || stage.status !== "evaluated") {
    throw new Error("fixture has no evaluated stage")
  }
  return stage.measurement_receipt.baseline_evidence_digest
}

/** Rewrites a private project artifact in place, keeping the mode the loaders require. */
async function overwrite(path: string, content: string): Promise<void> {
  await rm(path, { force: true })
  await writeFile(path, content, "utf8")
  await chmod(path, 0o600)
}

async function invoke(args: readonly string[]) {
  const child = spawn(process.execPath, ["--import", loader, script, ...args], {
    cwd: repositoryRoot,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk
  })
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk
  })
  const [code] = (await once(child, "close")) as [number | null, NodeJS.Signals | null]
  return { code, stdout, stderr }
}
