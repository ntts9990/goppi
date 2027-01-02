import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, onTestFinished, vi } from "vitest"
import {
  ComparisonViewSchema,
  comparisonLines,
  comparisonNextAction,
  withEosaGateCheck,
} from "../../../src/application/comparison-view.js"
import { runLocalNativeCycle } from "../../../src/application/live-execution/cycle.js"
import { loadAuthenticatedLocalRunView } from "../../../src/application/live-execution/run-view.js"
import {
  exportPairedRun,
  verifyPairedRunExchange,
} from "../../../src/application/paired-run-handoff.js"
import * as acceptance from "../../../src/gates/evaluate-acceptance.js"
import { answerComparisonQuestion } from "../../../src/measurement/comparison-question.js"
import * as provider from "../../../src/measurement/provider.js"
import * as claims from "../../../src/measurement/provider-claims.js"
import { allToolNames, expectInvariants, withServer } from "../../agent-surface/l1-harness.js"
import { type Row, two } from "../../measurement/comparison-question-fixtures.js"
import { preparePairedTrajectoryCycleFixture } from "./paired-trajectory-fixture.js"

afterEach(() => {
  vi.restoreAllMocks()
})

const same = (count: number): Row => ["pass", "pass", count]
const better = (count: number): Row => ["fail", "pass", count]
const worse = (count: number): Row => ["pass", "fail", count]
type Fields = Readonly<Record<string, unknown>>

/** The stored answer to a record, with the locked fields that the view has. */
function stored(record: Fields) {
  const answer = answerComparisonQuestion(record)
  if (answer.kind === "refused") throw new Error(answer.code)
  return { ...answer, locked: record } as unknown as Parameters<typeof comparisonNextAction>[0]
}
const improve = (rows: readonly Row[], change: Fields = {}, claims = true) =>
  stored(
    two.improvement(
      { done: rows, claims, mark: claims && change["screen_requires"] === undefined },
      { done: [better(1)] },
      change,
    ),
  )
const notWorse = (rows: readonly Row[], change: Fields = {}, claims = true) =>
  stored(two.nonRegression({ done: [same(5)] }, { done: rows, claims }, change))
const lastStage = (rows: readonly Row[]) =>
  stored(two.improvement({ done: [better(12)] }, { done: rows }))
const again = (limit: string) =>
  `To test again, seal a new plan with more independent cases and the same ${limit}. The result can stay the same. Do not add cases to this test after its result, because that breaks the locked error limit.`
const notMet = (goal: string, cases: string, limit: string) =>
  `This test did not establish ${goal}. Its ${cases} can be too few for this. This does not mean that the two versions are the same. ${again(limit)}`
const tooFew = (cases: string) => notMet("an improvement above the threshold", cases, "threshold")
const notShown = (cases: string) => notMet("not_worse within the margin", cases, "margin")
const fewPairs = (minimum: number) =>
  `This test has fewer complete held_in pairs than minimum_pairs (${minimum}). ${again("threshold")}`
const marginZero =
  "The margin is 0. With equal results, no number of cases can give not_worse. If more cases improved than worsened, the difference can be too small for it. Review the stage counts before making a new plan."
const critical = "Investigate the critical failure before a new test."
const review = "Review the stage counts and the locked requirements before making a new plan."
const blank: Row = ["fail", "abstained", 1]
const newStop: Row = ["pass", "agent_timeout", 1]
const oldStop: Row = ["agent_timeout", "fail", 1]

it.each<[string, ReturnType<typeof stored>, string]>([
  ["12 cases, no change", improve([same(12)]), tooFew("12 held_in cases")],
  ["1 case", improve([same(1)]), tooFew("1 held_in case")],
  ["all of 3 cases improved", improve([better(3)]), tooFew("3 held_in cases")],
  ["201 cases, no change", improve([same(201)]), tooFew("201 held_in cases")],
  [
    "a missing outcome",
    improve([blank, same(11)]),
    `Investigate the missing outcomes first. ${tooFew("12 held_in cases")}`,
  ],
  [
    "a missing outcome of the old version",
    improve([["abstained", "pass", 1], same(11)]),
    `Investigate the missing outcomes first. ${tooFew("12 held_in cases")}`,
  ],
  [
    "a missing outcome and a stop",
    improve([blank, newStop, same(10)]),
    `Investigate the missing outcomes and the stops of the new version first. ${tooFew("12 held_in cases")}`,
  ],
  ["a critical failure", improve([same(12)], {}, false), critical],
  ["fewer cases than minimum_pairs", improve([better(12)], { minimum_pairs: 13 }), fewPairs(13)],
  [
    "fewer cases than minimum_pairs, no change",
    improve([same(12)], { minimum_pairs: 13 }),
    fewPairs(13),
  ],
  [
    "minimum_pairs and a missing outcome",
    improve([better(12), blank], { minimum_pairs: 13 }),
    `Investigate the missing outcomes first. ${fewPairs(13)}`,
  ],
  // The first stage met the threshold, so its number of cases is not the cause.
  ["an equal held_out stage", lastStage([same(1)]), review],
  ["not_worse with 14 equal cases", notWorse([same(14)]), notShown("14 held_out cases")],
  ["not_worse with a worsened case", notWorse([worse(1), same(11)]), notShown("12 held_out cases")],
  [
    "not_worse with 201 cases",
    notWorse([same(201)], { margin: "0.005" }),
    notShown("201 held_out cases"),
  ],
  [
    "not_worse with a missing outcome",
    notWorse([same(11), blank]),
    `Investigate the missing outcomes first. ${notShown("12 held_out cases")}`,
  ],
  [
    "not_worse with a stop of the new version",
    notWorse([same(19), newStop]),
    `Investigate the stops of the new version first. ${notShown("20 held_out cases")}`,
  ],
  [
    "not_worse with a stop of the old version",
    notWorse([same(19), oldStop]),
    `Investigate the stops of the old version first. ${notShown("20 held_out cases")}`,
  ],
  ["not_worse with a critical failure", notWorse([same(14)], {}, false), critical],
  [
    "not_worse with a stop of the old version and a missing outcome",
    notWorse([same(18), oldStop, ["pass", "abstained", 1]]),
    `Investigate the missing outcomes and the stops of the old version first. ${notShown("20 held_out cases")}`,
  ],
  // Without a notice, the stop of the old version did not block the result.
  [
    "not_worse with a stop of the old version and no notice",
    notWorse([same(11), oldStop]),
    notShown("12 held_out cases"),
  ],
  [
    "a build stop of the new version",
    improve([["pass", "agent_build", 1], same(11)]),
    `Investigate the stops of the new version first. ${tooFew("12 held_in cases")}`,
  ],
  [
    "a margin of 0 and 2 improved cases",
    notWorse([better(2), same(10)], { margin: "0" }),
    marginZero,
  ],
  ["a margin of 0", notWorse([same(200)], { margin: "0" }), marginZero],
  [
    "a margin of 0 and a missing outcome",
    notWorse([same(11), blank], { margin: "0" }),
    `Investigate the missing outcomes first. ${marginZero}`,
  ],
])(
  "says that too few cases can be the cause, after a recorded cause: %s",
  (_name, answer, action) => {
    expect(["unchanged", "inconclusive"]).toContain(answer.result)
    expect(comparisonNextAction(answer, true)).toBe(action)
  },
)

it.each([false, true])(
  "recomputes a v3 comparison from repeat evidence through MCP, report and v4 (closed %s)",
  async (closed) => {
    const dir = await mkdtemp(join(tmpdir(), "question-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const projectRoot = await mkdtemp(join(dir, "project-"))
    const fixture = await preparePairedTrajectoryCycleFixture(projectRoot, {
      comparison: true,
      exploreCases: 2,
      confirmCases: 1,
      repeats: 2,
      ...(closed ? { runnerUnavailableAfter: 8 } : {}),
    })
    const gate = vi.spyOn(acceptance, "evaluateAcceptance")
    const statistics = vi.spyOn(provider, "measureStableBinary")
    const improvement = vi.spyOn(claims, "readImprovementRule")
    const alias = "question"
    const run = await runLocalNativeCycle({
      projectRoot,
      plan: fixture.plan,
      runAlias: alias,
      nativeExecutor: fixture.executor,
      resolveCredential: fixture.resolveCredential,
    })
    expect(run.schema).toBe("goppi.local_run_result.v4")
    expect(run).not.toHaveProperty("comparison")
    const { view } = await loadAuthenticatedLocalRunView(projectRoot, alias, "report")
    if (view.schema !== "goppi.local_run_view.v7") throw new Error("Expected comparison view")
    expect(ComparisonViewSchema.safeParse(view).success).toBe(true)
    expect(view).toMatchObject({
      classification: closed ? "not_available" : "unchanged",
      other_repeats: closed ? 0 : 6,
      gate: { conclusion: "refused", reason: "check_failed" },
    })
    expect(view.markdown?.split("\n")[0]).toContain(view.reason)
    expect(view.markdown).toContain("Gate not checked (eosa check uninspected).")
    expect(view.markdown).toContain(
      `Eosa check: uninspected (not run by this command; prior eosa checks are not loaded). No pass or approval is implied; merge is not authorized. Run goppi gate --run ${alias} to check with eosa.`,
    )
    expect(view.markdown).not.toContain("Gate refused (check_failed)")
    expect(view.markdown).not.toContain("No Eosa check is recorded")
    expect(view.lines[0]).toContain("Gate not checked (eosa check uninspected).")
    expect(view.lines[1]).toContain("Eosa check: uninspected ")
    if (closed) {
      expect(view.stages[1]).toMatchObject({
        execution_status: "closed",
        stop_reason: "partial",
        reason_code: "partial_stage",
      })
      expect(view.notices).toContain("order_not_kept")
    } else {
      expect(view.markdown).toContain("Time limits: new version 0, old version 0")
      expect(view.markdown).not.toContain("checked for critical failures")
      expect(view.stages[2]?.execution_status).toBe("evaluated")
      const answer = answerComparisonQuestion(
        two.improvement({ done: [["pass", "pass", 201]] }, { done: [["pass", "pass", 1]] }),
      )
      if (answer.kind === "refused") throw new Error(answer.code)
      const lines = comparisonLines({ ...view, ...answer })
      expect(lines.join("\n")).toContain(
        "Planned cases: 201. Rule: groups (cluster rule above 200 cases). Units: 201",
      )
      expect(lines.join("\n")).toContain("No observed difference does not establish equivalence")
      const failed = {
        ...view,
        screen_claims: [
          { stage: "held_in" as const, claim: "target_improvement" as const, passed: false },
        ],
      }
      expect(comparisonLines(failed)[0]).toContain("held_in failed target_improvement")
      expect(
        comparisonLines({ ...failed, locked: { ...view.locked, independence_declared: null } })[0],
      ).not.toContain("target_improvement")
    }
    const tools = await allToolNames(projectRoot)
    await withServer(projectRoot, false, async (call, listed) => {
      const get = expectInvariants(
        "goppi_get_run",
        await call("goppi_get_run", { run_alias: alias }),
        listed,
        tools,
      )
      expect(get).toMatchObject({
        status: "complete",
        verdict: { value: view.result },
        subject: { data: { view: { result: view.result, reason: view.reason } } },
      })
      const state = expectInvariants(
        "goppi_get_execution_state",
        await call("goppi_get_execution_state", { run_alias: alias }),
        listed,
        tools,
      )
      expect(state.subject).toMatchObject({
        data: { decision: view.result, merge_authorized: false },
      })
    })
    const outputRoot = join(dir, "exchange")
    const exported = await exportPairedRun({
      projectRoot,
      alias,
      outputRoot,
      assignmentSaltOutput: join(dir, "private"),
      exchangeFormat: "v4",
    })
    expect(await verifyPairedRunExchange({ inputRoot: outputRoot })).toMatchObject({
      format: "v4",
      manifest_digest: exported.manifest_digest,
    })
    const {
      schema: _schema,
      producer: _producer,
      ...answer
    } = JSON.parse(await readFile(join(outputRoot, "paired/result.json"), "utf8"))
    expect(view).toMatchObject(answer)
    if (!closed) {
      const parsedView = ComparisonViewSchema.parse({ ...view, action: "gate" })
      const dirtyExe = "/tmp/\u001b[31mbin\r\n/eosa"
      const dirtyJson = "/tmp/\u001b[31mchecks\n/try-1.json"
      const notCheckedView = withEosaGateCheck(parsedView, {
        gate: { conclusion: "rejected", reason: "eosa_version_differs" },
        quality_exit_code: 3,
        eosa_check: {
          status: "not_checked",
          cause: "eosa_version_differs",
          executable: dirtyExe,
          detail: "goppi 0.0.6, eosa 0.1.0\u001b[0m",
          fix: { ko: "업데이트하세요.", en: "Update eosa." },
          goppi_result: parsedView.result,
          reconciled_result: parsedView.result,
          json_path: null,
        },
      })
      for (const text of [...notCheckedView.lines, notCheckedView.next_action]) {
        expect(text).not.toContain("\u001b")
        expect(text).not.toContain("\r")
        expect(text).not.toContain("\n")
      }
      expect(notCheckedView.lines.join("\n")).toContain("\\x1b[31mbin\\x0d\\x0a/eosa")
      expect(notCheckedView.next_action).toContain("\\x1b[31mbin\\x0d\\x0a/eosa")
      expect(notCheckedView.lines.join("\n")).not.toContain("Eosa check: uninspected")

      // The gate keeps the advice of the report, with and without the check.
      expect(parsedView).toMatchObject({ result: "unchanged", reason: "improvement_not_met" })
      expect(parsedView.next_action).toBe(tooFew("2 held_in cases"))
      expect(notCheckedView.next_action.endsWith(`Update eosa. ${parsedView.next_action}`)).toBe(
        true,
      )
      // Without a check, only an open result keeps the advice of the report.
      for (const [result, isKept] of [
        ["inconclusive", true],
        ["better", false],
        ["not_worse", false],
      ] as const) {
        const { next_action } = withEosaGateCheck(parsedView, {
          gate: { conclusion: "rejected", reason: "eosa_missing" },
          quality_exit_code: 3,
          eosa_check: {
            status: "not_checked",
            cause: "eosa_missing",
            executable: null,
            detail: null,
            fix: { ko: "설치하세요.", en: "Install eosa." },
            goppi_result: result,
            reconciled_result: result,
            json_path: null,
          },
        })
        expect(next_action).toBe(
          isKept ? `Install eosa. ${parsedView.next_action}` : "Install eosa.",
        )
      }
      const agreed = {
        status: "checked",
        executable: "/usr/local/bin/eosa",
        eosa_status: "passed",
        eosa_conclusion: "rejected",
        eosa_conclusion_reason: "result_not_accepted",
        eosa_reasons: [] as string[],
        goppi_matched: true,
        mismatch_fields: [] as string[],
        goppi_result: "unchanged",
        eosa_goppi_result: "unchanged",
        eosa_recomputed_result: "unchanged",
        reconciled_result: "unchanged",
        json_path: "/tmp/checks/try-1.json",
      } as const
      const gated = (check: object) =>
        withEosaGateCheck(parsedView, {
          gate: { conclusion: "rejected", reason: "result_not_accepted" },
          quality_exit_code: 3,
          eosa_check: { ...agreed, ...check },
        })
      const agreedView = gated({})
      expect(agreedView.next_action).toBe(
        `${parsedView.next_action} The saved eosa JSON has the check.`,
      )
      expect(agreedView.lines).toContain(`Next: ${agreedView.next_action}`)
      // Another cause comes first: a failed check, a mismatch, or a worse result of eosa.
      for (const check of [
        { eosa_status: "failed", eosa_conclusion_reason: "check_failed", goppi_matched: false },
        { mismatch_fields: ["result"], goppi_matched: false },
        { reconciled_result: "worse" },
        { reconciled_result: "not_available" },
      ])
        expect(gated(check).next_action).not.toContain("more independent cases")

      const checkedFailedView = withEosaGateCheck(parsedView, {
        gate: { conclusion: "rejected", reason: "check_failed" },
        quality_exit_code: 3,
        eosa_check: {
          status: "checked",
          executable: dirtyExe,
          eosa_status: "failed",
          eosa_conclusion: "rejected",
          eosa_conclusion_reason: "check_failed",
          eosa_reasons: ["record_pin_mismatch"],
          goppi_matched: false,
          mismatch_fields: [],
          goppi_result: parsedView.result,
          eosa_goppi_result: null,
          eosa_recomputed_result: null,
          reconciled_result: parsedView.result,
          json_path: dirtyJson,
        },
      })
      for (const text of [...checkedFailedView.lines, checkedFailedView.next_action]) {
        expect(text).not.toContain("\u001b")
        expect(text).not.toContain("\r")
        expect(text).not.toContain("\n")
      }
      expect(checkedFailedView.lines.join("\n")).toContain("\\x1b[31mbin\\x0d\\x0a/eosa")
      expect(checkedFailedView.lines.join("\n")).toContain("\\x1b[31mchecks\\x0a/try-1.json")
      expect(checkedFailedView.lines.join("\n")).not.toContain("Eosa check: uninspected")

      const checkedCriticalFailureView = withEosaGateCheck(
        {
          ...parsedView,
          result: "better",
          classification: "better",
          other_claims_passed: { held_in: false, held_out: true },
        },
        {
          gate: { conclusion: "rejected", reason: "required_condition_not_met" },
          quality_exit_code: 3,
          eosa_check: {
            status: "checked",
            executable: "/usr/local/bin/eosa",
            eosa_status: "passed",
            eosa_conclusion: "rejected",
            eosa_conclusion_reason: "required_condition_not_met",
            eosa_reasons: [],
            goppi_matched: true,
            mismatch_fields: [],
            goppi_result: "better",
            eosa_goppi_result: "better",
            eosa_recomputed_result: "better",
            reconciled_result: "better",
            json_path: "/tmp/checks/try-1.json",
          },
        },
      )
      expect(checkedCriticalFailureView.lines[0]).toContain("held_in recorded a critical failure")
      expect(checkedCriticalFailureView.next_action).toBe(
        "Review the stage counts, locked requirements and saved eosa JSON before making a new plan.",
      )
      expect(checkedCriticalFailureView.lines.join("\n")).not.toContain("Eosa check: uninspected")

      const checkedAcceptedView = withEosaGateCheck(
        { ...parsedView, result: "better", classification: "better" },
        {
          gate: { conclusion: "human_review_required", reason: null },
          quality_exit_code: 4,
          eosa_check: {
            status: "checked",
            executable: dirtyExe,
            eosa_status: "passed",
            eosa_conclusion: "human_review_required",
            eosa_conclusion_reason: null,
            eosa_reasons: [],
            goppi_matched: true,
            mismatch_fields: [],
            goppi_result: "better",
            eosa_goppi_result: "better",
            eosa_recomputed_result: "better",
            reconciled_result: "better",
            json_path: dirtyJson,
          },
        },
      )
      for (const text of [...checkedAcceptedView.lines, checkedAcceptedView.next_action]) {
        expect(text).not.toContain("\u001b")
        expect(text).not.toContain("\r")
        expect(text).not.toContain("\n")
      }
      expect(checkedAcceptedView.lines.join("\n")).toContain("\\x1b[31mbin\\x0d\\x0a/eosa")
      expect(checkedAcceptedView.lines.join("\n")).toContain("\\x1b[31mchecks\\x0a/try-1.json")
      expect(checkedAcceptedView.lines.join("\n")).not.toContain("Eosa check: uninspected")
    }
    expect(gate).not.toHaveBeenCalled()
    expect(statistics).not.toHaveBeenCalled()
    expect(improvement).not.toHaveBeenCalled()
    const first = run.cycle.stage_artifacts[0]
    if (first?.status !== "evaluated") throw new Error("Missing same_batch")
    await rm(
      join(
        projectRoot,
        ".goppi/evidence/measurements",
        first.measurement_reference.receipt_digest.slice(7) + ".json",
      ),
    )
    for (const action of ["gate", "report", "measure"] as const)
      await expect(loadAuthenticatedLocalRunView(projectRoot, alias, action)).rejects.toThrow()
    await expect(
      exportPairedRun({
        projectRoot,
        alias,
        outputRoot: join(dir, "invalid"),
        assignmentSaltOutput: join(dir, "salt"),
        exchangeFormat: "v4",
      }),
    ).rejects.toThrow()
  },
  120000,
)
