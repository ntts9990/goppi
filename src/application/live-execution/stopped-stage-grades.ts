import { z } from "zod"

import type { ExternalVerifierOutcome } from "../../binding/types.js"
import { type DevelopmentStage, DevelopmentStageSchema } from "../../contracts/stage.js"
import { plannedDisposition } from "../../measurement/planned-disposition.js"
import {
  EarlyStopCauseSchema,
  earlyStopCauseOfLimitation,
  earlyStopGuidance,
  type GradingEnd,
  GradingEndSchema,
} from "./early-stop.js"

const VERIFIER_REASONS = ["verifier_binary", "verifier_scalar"] as const
const OWN_FAILURE_REASONS = [
  "agent_timeout",
  "agent_budget",
  "agent_answer",
  "agent_build",
] as const
const MISSING_REASONS = [
  "infra",
  "exhausted_retries",
  "verifier_infra",
  "not_started",
  "unplanned_image",
  "abstained",
] as const

/**
 * One session of a stage that stopped early. `status` follows the rule every other projection
 * uses (`plannedDisposition`): a verifier verdict is observed, a session the agent itself failed
 * (time limit, step budget, no admissible answer) is an observed failure, and anything else is
 * missing with its reason. A missing session is never a pass or a failure.
 */
const StoppedStageGradeRowSchema = z
  .object({
    repeat_index: z.number().int().min(0).max(99),
    arm: z.enum(["baseline", "candidate"]),
    case_id: z.string().min(1),
    status: z.enum(["observed_true", "observed_false", "observed_scalar", "missing"]),
    reason: z.enum([...VERIFIER_REASONS, ...OWN_FAILURE_REASONS, ...MISSING_REASONS]),
    value: z.number().finite().optional(),
  })
  .strict()
  .readonly()
  .superRefine((row, context) => {
    const allowed: readonly string[] =
      row.status === "observed_true"
        ? ["verifier_binary"]
        : row.status === "observed_false"
          ? ["verifier_binary", ...OWN_FAILURE_REASONS]
          : row.status === "observed_scalar"
            ? ["verifier_scalar"]
            : MISSING_REASONS
    if (!allowed.includes(row.reason) || (row.status === "observed_scalar") !== "value" in row)
      context.addIssue({ code: "custom", message: "stopped stage grade row is inconsistent" })
  })
export type StoppedStageGradeRow = z.infer<typeof StoppedStageGradeRowSchema>

/**
 * The grades of the sessions that had finished when a stage stopped early. They are a record of
 * what was observed, not a comparison: the arms did not run the same sessions. The gate, the
 * measurement, the repeat replay and the report's verdict never read them.
 */
export const StoppedStageGradesSchema = z
  .object({
    stage: DevelopmentStageSchema,
    rows: z.array(StoppedStageGradeRowSchema).readonly(),
    /** Why some finished session has no verdict: its grading was cut off, not its session. */
    grading_ended_by: GradingEndSchema.optional(),
  })
  .strict()
  .readonly()
export type StoppedStageGrades = z.infer<typeof StoppedStageGradesSchema>

type VerifierOrOwnFailureStatus = Exclude<StoppedStageGradeRow["status"], "missing">

export function projectStoppedStageGradeRows(
  unit: Readonly<{ repeatIndex: number; arm: "baseline" | "candidate" }>,
  outcomes: readonly ExternalVerifierOutcome[],
): StoppedStageGradeRow[] {
  return outcomes.map((outcome) => {
    const row = { repeat_index: unit.repeatIndex, arm: unit.arm, case_id: outcome.case_id }
    const disposition = plannedDisposition(outcome.outcome, outcome.trace_digest)
    if (disposition.kind === "missing")
      return { ...row, status: "missing" as const, reason: disposition.reason }
    if (disposition.kind === "endpoint_failure")
      return { ...row, status: "observed_false" as const, reason: disposition.reason }
    if (disposition.outcome.kind === "scalar")
      return {
        ...row,
        status: "observed_scalar" as const,
        reason: "verifier_scalar" as const,
        value: disposition.outcome.value,
      }
    const status: VerifierOrOwnFailureStatus = disposition.outcome.value
      ? "observed_true"
      : "observed_false"
    return { ...row, status, reason: "verifier_binary" as const }
  })
}

/**
 * The record to seal, or nothing when no session of the stopped stage was graded and no grading
 * was cut off.
 */
export function stoppedStageGrades(
  stage: DevelopmentStage,
  rows: readonly StoppedStageGradeRow[],
  endedBy?: GradingEnd,
): StoppedStageGrades | undefined {
  return endedBy !== undefined || rows.some((row) => row.status !== "missing")
    ? StoppedStageGradesSchema.parse({
        stage,
        rows,
        ...(endedBy === undefined ? {} : { grading_ended_by: endedBy }),
      })
    : undefined
}

type ObservationUnit = Readonly<{
  stage: string
  variant: string
  case_id: string
  operation: string
  repeat_index?: number | undefined
}>

/**
 * A sealed result may only carry grades for a stage of its own cycle that stopped early, and
 * only for sessions it has an attempt record for. That bounds the rows by the run's reservation:
 * the stage, the arms and the repeats of this cycle, one row a session, no row for a session
 * that never started, and no verifier verdict without a verifier attempt. The plan's tasks are
 * checked where the plan is loaded (`assertStoppedStageGradesMatchPlan`).
 */
export function validateStoppedStageGrades(
  result: Readonly<{
    cycle: Readonly<{
      schema: string
      expected_repeats?: number | undefined
      stage_artifacts: readonly Readonly<{
        stage: string
        status: string
        stop_receipt?: Readonly<{ reason: string }> | undefined
      }>[]
    }>
    observations: readonly ObservationUnit[]
    stopped_stage_grades?: StoppedStageGrades | undefined
  }>,
  context: z.RefinementCtx,
): void {
  const grades = result.stopped_stage_grades
  if (grades === undefined) return
  const refuse = (message: string) =>
    context.addIssue({ code: "custom", message, path: ["stopped_stage_grades"] })
  const artifact = result.cycle.stage_artifacts.find(({ stage }) => stage === grades.stage)
  if (
    artifact?.status !== "closed" ||
    (artifact.stop_receipt?.reason !== "partial" && artifact.stop_receipt?.reason !== "budget")
  )
    refuse("stopped stage grades need a stage of this cycle that stopped early")
  const repeats =
    result.cycle.schema === "goppi.manual_cycle_result.v2"
      ? (result.cycle.expected_repeats ?? 1)
      : 1
  const unitKey = (repeatIndex: number, arm: string, caseId: string, operation: string) =>
    canonicalUnitKey([repeatIndex, arm, caseId, operation])
  const attempts = new Set(
    result.observations
      .filter((observation) => observation.stage === grades.stage)
      .map((observation) =>
        unitKey(
          observation.repeat_index ?? 0,
          observation.variant,
          observation.case_id,
          observation.operation,
        ),
      ),
  )
  const seen = new Set<string>()
  for (const row of grades.rows) {
    const session = unitKey(row.repeat_index, row.arm, row.case_id, "runner")
    if (row.repeat_index >= repeats) refuse("stopped stage grade names a repeat outside the cycle")
    if (seen.has(session)) refuse("stopped stage grades name a session twice")
    seen.add(session)
    if (!attempts.has(session)) refuse("stopped stage grade names a session that never started")
    if (
      VERIFIER_REASONS.some((reason) => reason === row.reason) &&
      !attempts.has(unitKey(row.repeat_index, row.arm, row.case_id, "verifier"))
    )
      refuse("stopped stage verdict has no verifier attempt")
  }
  if (grades.grading_ended_by === undefined && !grades.rows.some((row) => row.status !== "missing"))
    refuse("stopped stage grades need a graded session")
}

function canonicalUnitKey(parts: readonly (string | number)[]): string {
  return JSON.stringify(parts)
}

/** Every graded task must be a task of the stopped stage in the run's own approved plan. */
export function assertStoppedStageGradesMatchPlan(
  grades: StoppedStageGrades,
  plan: Readonly<{ repeats: number; stageCaseIds: readonly string[] }>,
): void {
  const tasks = new Set(plan.stageCaseIds)
  if (grades.rows.some((row) => !tasks.has(row.case_id) || row.repeat_index >= plan.repeats))
    throw new Error("LOCAL_STOPPED_STAGE_GRADES_INVALID")
}

const ArmCountsSchema = z
  .object({
    planned: z.number().int().nonnegative(),
    observed_true: z.number().int().nonnegative(),
    observed_false: z.number().int().nonnegative(),
    observed_scalar: z.number().int().nonnegative(),
    /** Planned sessions with no verdict: not started, or started and without a result. */
    missing: z.number().int().nonnegative(),
  })
  .strict()
  .readonly()

/**
 * What a run view says about a stage that stopped early: why, what a person can do, and the
 * counts of the sessions that had finished. `comparison` is always false; it is in the output
 * so that a program reading the counts cannot take them for a measured effect.
 */
export const StoppedStageViewSchema = z
  .object({
    stage: DevelopmentStageSchema,
    reason: z.enum(["partial", "budget"]),
    cause: EarlyStopCauseSchema.optional(),
    explanation: z.string().min(1).optional(),
    next_step: z.string().min(1).optional(),
    grades: z
      .object({
        comparison: z.literal(false),
        baseline: ArmCountsSchema,
        candidate: ArmCountsSchema,
        /** Set when grading was cut off, so some finished session is counted as missing. */
        grading_ended_by: GradingEndSchema.optional(),
      })
      .strict()
      .readonly()
      .optional(),
  })
  .strict()
  .readonly()
export type StoppedStageView = z.infer<typeof StoppedStageViewSchema>

/**
 * The view of the stage that stopped early, or nothing when no stage did. The cause is read from
 * the sealed stop receipt, so a run stored before grades existed is explained as well.
 */
export function projectStoppedStageView(
  result: Readonly<{
    cycle: Readonly<{
      stage_artifacts: readonly Readonly<{
        stage: DevelopmentStage
        status: string
        stop_receipt?: Readonly<{ reason: string; limitations: readonly string[] }> | undefined
      }>[]
    }>
    stopped_stage_grades?: StoppedStageGrades | undefined
  }>,
  plannedSessionsPerArm: number | undefined,
): StoppedStageView | undefined {
  const artifact = result.cycle.stage_artifacts.find(
    (item) =>
      item.status === "closed" &&
      (item.stop_receipt?.reason === "partial" || item.stop_receipt?.reason === "budget"),
  )
  const receipt = artifact?.stop_receipt
  if (artifact === undefined || receipt === undefined) return undefined
  const cause = receipt.limitations
    .map(earlyStopCauseOfLimitation)
    .find((value) => value !== undefined)
  const grades =
    result.stopped_stage_grades?.stage === artifact.stage ? result.stopped_stage_grades : undefined
  if (cause === undefined && grades === undefined) return undefined
  if (grades !== undefined && plannedSessionsPerArm === undefined)
    throw new Error("LOCAL_STOPPED_STAGE_GRADES_INVALID")
  const counts = (arm: "baseline" | "candidate") => {
    const rows = grades?.rows.filter((row) => row.arm === arm) ?? []
    const count = (status: StoppedStageGradeRow["status"]) =>
      rows.filter((row) => row.status === status).length
    const observed = {
      observed_true: count("observed_true"),
      observed_false: count("observed_false"),
      observed_scalar: count("observed_scalar"),
    }
    const planned = plannedSessionsPerArm ?? 0
    return {
      planned,
      ...observed,
      missing:
        planned - observed.observed_true - observed.observed_false - observed.observed_scalar,
    }
  }
  return StoppedStageViewSchema.parse({
    stage: artifact.stage,
    reason: receipt.reason,
    ...(cause === undefined ? {} : earlyStopGuidance(cause)),
    ...(grades === undefined
      ? {}
      : {
          grades: {
            comparison: false,
            baseline: counts("baseline"),
            candidate: counts("candidate"),
            ...(grades.grading_ended_by === undefined
              ? {}
              : { grading_ended_by: grades.grading_ended_by }),
          },
        }),
  })
}
