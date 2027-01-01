import { describe, expect, it } from "vitest"
import { z } from "zod"
import {
  COST_UNKNOWN_LIMITATION,
  ROLLOUT_BUDGET_LIMITATION,
} from "../../../src/application/live-execution/early-stop.js"
import {
  assertStoppedStageGradesMatchPlan,
  projectStoppedStageGradeRows,
  projectStoppedStageView,
  StoppedStageGradesSchema,
  stoppedStageGrades,
  validateStoppedStageGrades,
} from "../../../src/application/live-execution/stopped-stage-grades.js"
import { stoppedStageLines } from "../../../src/application/live-execution/stopped-stage-presentation.js"
import type { ExternalVerifierOutcome } from "../../../src/binding/types.js"

const DIGEST = `sha256:${"b".repeat(64)}`

function outcome(
  caseId: string,
  value: ExternalVerifierOutcome["outcome"],
): ExternalVerifierOutcome {
  return { case_id: caseId, trace_digest: DIGEST, outcome: value } as ExternalVerifierOutcome
}

describe("grades of a stage that stopped early", () => {
  /**
   * A session with no verdict stays missing, and a session the agent itself failed stays an
   * observed failure: the same rule `plannedDisposition` gives every other projection.
   */
  it("projects each outcome by the shared disposition rule and never turns missing into a verdict", () => {
    const rows = projectStoppedStageGradeRows({ repeatIndex: 1, arm: "candidate" }, [
      outcome("pass", { kind: "binary", value: true }),
      outcome("fail", { kind: "binary", value: false }),
      outcome("score", { kind: "scalar", value: 0.25 }),
      outcome("timeout", { kind: "unknown", reason: "agent_timeout" }),
      outcome("budget", { kind: "unknown", reason: "agent_budget" }),
      outcome("answer", {
        kind: "indeterminate",
        reason: "agent_answer",
        detail: "answer_malformed",
      }),
      outcome("transport", { kind: "unknown", reason: "agent_transport" }),
      outcome("infra", { kind: "unknown", reason: "infra" }),
      outcome("verifier", { kind: "indeterminate", reason: "verifier_infra" }),
      outcome("unnamed", { kind: "indeterminate", reason: "something goppi does not know" }),
    ])
    expect(rows.map(({ case_id, status, reason }) => [case_id, status, reason])).toEqual([
      ["pass", "observed_true", "verifier_binary"],
      ["fail", "observed_false", "verifier_binary"],
      ["score", "observed_scalar", "verifier_scalar"],
      ["timeout", "observed_false", "agent_timeout"],
      ["budget", "observed_false", "agent_budget"],
      ["answer", "observed_false", "agent_answer"],
      ["transport", "missing", "infra"],
      ["infra", "missing", "infra"],
      ["verifier", "missing", "verifier_infra"],
      ["unnamed", "missing", "verifier_infra"],
    ])
    expect(rows.every((row) => row.repeat_index === 1 && row.arm === "candidate")).toBe(true)
    expect(rows[2]).toMatchObject({ value: 0.25 })
    expect(StoppedStageGradesSchema.safeParse({ stage: "held_in", rows }).success).toBe(true)
  })

  it("seals nothing when no session of the stopped stage was graded", () => {
    const missing = projectStoppedStageGradeRows({ repeatIndex: 0, arm: "baseline" }, [
      outcome("a", { kind: "unknown", reason: "infra" }),
    ])
    expect(stoppedStageGrades("same_batch", [])).toBeUndefined()
    expect(stoppedStageGrades("same_batch", missing)).toBeUndefined()
    const graded = projectStoppedStageGradeRows({ repeatIndex: 0, arm: "baseline" }, [
      outcome("b", { kind: "binary", value: false }),
    ])
    expect(stoppedStageGrades("same_batch", [...missing, ...graded])).toEqual({
      stage: "same_batch",
      rows: [...missing, ...graded],
    })
    // A grading that was cut off is recorded even when it gave no verdict.
    expect(stoppedStageGrades("same_batch", [], "cancelled")).toEqual({
      stage: "same_batch",
      rows: [],
      grading_ended_by: "cancelled",
    })
    expect(
      StoppedStageGradesSchema.safeParse({ stage: "same_batch", rows: [], grading_ended_by: "x" })
        .success,
    ).toBe(false)
  })

  it("refuses a row whose status and reason disagree", () => {
    const row = { repeat_index: 0, arm: "baseline", case_id: "a" }
    for (const invalid of [
      { ...row, status: "observed_true", reason: "agent_timeout" },
      { ...row, status: "missing", reason: "verifier_binary" },
      { ...row, status: "observed_scalar", reason: "verifier_scalar" },
      { ...row, status: "observed_true", reason: "verifier_binary", value: 1 },
      { ...row, status: "observed_false", reason: "infra" },
      { ...row, status: "observed_true", reason: "verifier_binary", note: "extra" },
    ])
      expect(
        StoppedStageGradesSchema.safeParse({ stage: "held_in", rows: [invalid] }).success,
      ).toBe(false)
  })

  const closed = (reason: string, limitation: string) => ({
    stage: "held_in" as const,
    status: "closed",
    stop_receipt: { reason, limitations: [limitation] },
  })
  const observation = (
    variant: string,
    caseId: string,
    operation: string,
    repeatIndex?: number,
  ) => ({
    stage: "held_in",
    variant,
    case_id: caseId,
    operation,
    ...(repeatIndex === undefined ? {} : { repeat_index: repeatIndex }),
  })
  const issues = (result: Parameters<typeof validateStoppedStageGrades>[0]) => {
    const schema = z.unknown().superRefine((_value, context) => {
      validateStoppedStageGrades(result, context)
    })
    const parsed = schema.safeParse(null)
    return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message)
  }

  it("binds repeated rows to the cycle's repeats and to stored attempts of the same repeat", () => {
    const rows = [
      {
        repeat_index: 0,
        arm: "baseline",
        case_id: "a",
        status: "observed_true",
        reason: "verifier_binary",
      },
      {
        repeat_index: 1,
        arm: "baseline",
        case_id: "a",
        status: "observed_false",
        reason: "agent_timeout",
      },
    ] as const
    const result = {
      cycle: {
        schema: "goppi.manual_cycle_result.v2",
        expected_repeats: 2,
        stage_artifacts: [closed("partial", COST_UNKNOWN_LIMITATION)],
      },
      observations: [
        observation("baseline", "a", "runner", 0),
        observation("baseline", "a", "verifier", 0),
        observation("baseline", "a", "runner", 1),
      ],
      stopped_stage_grades: { stage: "held_in" as const, rows },
    }
    expect(issues(result)).toEqual([])
    // The second repeat's session has no verifier attempt, so it cannot carry a verdict.
    expect(
      issues({
        ...result,
        stopped_stage_grades: {
          stage: "held_in",
          rows: [rows[0], { ...rows[1], status: "observed_true", reason: "verifier_binary" }],
        },
      }),
    ).toEqual(["stopped stage verdict has no verifier attempt"])
    expect(issues({ ...result, cycle: { ...result.cycle, expected_repeats: 1 } })).toContain(
      "stopped stage grade names a repeat outside the cycle",
    )
    // A stage that was evaluated, or closed by a hard failure, has no such grades.
    for (const artifact of [
      { stage: "held_in" as const, status: "evaluated" },
      closed("hard_failure", "regression"),
    ])
      expect(
        issues({ ...result, cycle: { ...result.cycle, stage_artifacts: [artifact] } }),
      ).toContain("stopped stage grades need a stage of this cycle that stopped early")
  })

  /**
   * The rows are checked one session at a time. Nothing assumes that one arm is complete when
   * the other has rows, so an arm order that leaves both arms unfinished stays valid.
   */
  it("accepts rows of both arms when neither arm finished its sessions", () => {
    const row = (arm: "baseline" | "candidate", caseId: string) => ({
      repeat_index: 0,
      arm,
      case_id: caseId,
      status: "observed_true" as const,
      reason: "verifier_binary" as const,
    })
    const result = {
      cycle: {
        schema: "goppi.manual_cycle_result.v1",
        stage_artifacts: [closed("partial", COST_UNKNOWN_LIMITATION)],
      },
      // Two tasks are planned. The baseline arm ran one of them and the candidate arm both.
      observations: [
        observation("baseline", "a", "runner"),
        observation("baseline", "a", "verifier"),
        observation("candidate", "a", "runner"),
        observation("candidate", "a", "verifier"),
        observation("candidate", "b", "runner"),
        observation("candidate", "b", "verifier"),
      ],
      stopped_stage_grades: {
        stage: "held_in" as const,
        rows: [row("baseline", "a"), row("candidate", "a"), row("candidate", "b")],
      },
    }
    expect(issues(result)).toEqual([])
    // The same rows with a session named twice, or one that never started, are refused.
    expect(
      issues({
        ...result,
        stopped_stage_grades: {
          stage: "held_in",
          rows: [...result.stopped_stage_grades.rows, row("candidate", "a")],
        },
      }),
    ).toEqual(["stopped stage grades name a session twice"])
    expect(
      issues({
        ...result,
        stopped_stage_grades: {
          stage: "held_in",
          rows: [...result.stopped_stage_grades.rows, row("baseline", "b")],
        },
      }),
    ).toEqual([
      "stopped stage grade names a session that never started",
      "stopped stage verdict has no verifier attempt",
    ])
    const view = projectStoppedStageView(
      {
        cycle: { stage_artifacts: [closed("partial", COST_UNKNOWN_LIMITATION)] },
        stopped_stage_grades: StoppedStageGradesSchema.parse(result.stopped_stage_grades),
      },
      2,
    )
    expect(view?.grades).toMatchObject({
      comparison: false,
      baseline: { planned: 2, observed_true: 1, missing: 1 },
      candidate: { planned: 2, observed_true: 2, missing: 0 },
    })
  })

  it("refuses a task or a repeat that the plan's stopped stage does not have", () => {
    const grades = StoppedStageGradesSchema.parse({
      stage: "held_in",
      rows: [
        {
          repeat_index: 1,
          arm: "candidate",
          case_id: "a",
          status: "observed_true",
          reason: "verifier_binary",
        },
      ],
    })
    expect(() =>
      assertStoppedStageGradesMatchPlan(grades, { repeats: 2, stageCaseIds: ["a", "b"] }),
    ).not.toThrow()
    for (const plan of [
      { repeats: 2, stageCaseIds: ["b"] },
      { repeats: 1, stageCaseIds: ["a", "b"] },
    ])
      expect(() => assertStoppedStageGradesMatchPlan(grades, plan)).toThrow(
        "LOCAL_STOPPED_STAGE_GRADES_INVALID",
      )
  })

  it("explains a stop stored before grades existed and shows counts for each arm", () => {
    // A run of 0.0.5: a stop receipt and no grades. The cause is read from the receipt.
    const legacy = projectStoppedStageView(
      { cycle: { stage_artifacts: [closed("budget", ROLLOUT_BUDGET_LIMITATION)] } },
      undefined,
    )
    expect(legacy).toMatchObject({ stage: "held_in", reason: "budget", cause: "rollout_budget" })
    expect(legacy).not.toHaveProperty("grades")
    expect(stoppedStageLines(legacy as NonNullable<typeof legacy>).join("\n")).not.toContain(
      "not a comparison",
    )

    // A stop that is not one of the session loop's, and no grades: nothing to say.
    expect(
      projectStoppedStageView(
        { cycle: { stage_artifacts: [closed("partial", "some other limitation")] } },
        undefined,
      ),
    ).toBeUndefined()
    expect(
      projectStoppedStageView(
        { cycle: { stage_artifacts: [{ stage: "held_in", status: "evaluated" }] } },
        undefined,
      ),
    ).toBeUndefined()

    const view = projectStoppedStageView(
      {
        cycle: { stage_artifacts: [closed("partial", COST_UNKNOWN_LIMITATION)] },
        stopped_stage_grades: StoppedStageGradesSchema.parse({
          stage: "held_in",
          rows: [
            {
              repeat_index: 0,
              arm: "baseline",
              case_id: "a",
              status: "observed_false",
              reason: "verifier_binary",
            },
            { repeat_index: 0, arm: "baseline", case_id: "b", status: "missing", reason: "infra" },
            {
              repeat_index: 0,
              arm: "baseline",
              case_id: "c",
              status: "observed_scalar",
              reason: "verifier_scalar",
              value: 0.5,
            },
            {
              repeat_index: 0,
              arm: "candidate",
              case_id: "a",
              status: "observed_true",
              reason: "verifier_binary",
            },
          ],
        }),
      },
      4,
    )
    expect(view?.grades).toEqual({
      comparison: false,
      baseline: { planned: 4, observed_true: 0, observed_false: 1, observed_scalar: 1, missing: 2 },
      candidate: {
        planned: 4,
        observed_true: 1,
        observed_false: 0,
        observed_scalar: 0,
        missing: 3,
      },
    })
    const lines = stoppedStageLines(view as NonNullable<typeof view>)
    expect(lines).toContain(
      "  baseline: 0 passed, 1 failed, 1 with a scalar score, 2 missing of 4 planned",
    )
    expect(lines).toContain("  candidate: 1 passed, 0 failed, 3 missing of 4 planned")
    expect(lines.join("\n")).toContain("not a comparison")
  })
})
