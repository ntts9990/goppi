import { z } from "zod"

import {
  ExternalPairedSubmissionV2Schema,
  ExternalSubmissionExecutionSchema,
} from "../contracts/external-paired-submission.js"
import { PORTABLE_PATH_SEGMENT } from "../contracts/path-segment.js"

/** The largest elapsed time that Eosa's `statistics_cost_time_input.v1` accepts. */
const ELAPSED_MAX_MS = 1_000_000_000_000
const RUNS_MAX = 10_000
const CHECKPOINTS_MAX = 1_000

/** The endpoint states of Eosa's `statistics_cost_time_input.v1`, with the same meaning. */
export const ENDPOINT_STATES = ["reached", "censored", "failed_before_endpoint", "missing"] as const

/** Who reported a cost or a time. Neither value is a provider bill or an independent check. */
export const USE_PROVENANCES = ["operator_declared_unverified", "runner_reported_estimate"] as const

const { case_id, arm, repeat_index } = ExternalPairedSubmissionV2Schema.shape
export const ARMS = arm.options

const id = z.string().regex(PORTABLE_PATH_SEGMENT)
const elapsedMs = z.number().int().nonnegative().max(ELAPSED_MAX_MS)
const knownCost = ExternalSubmissionExecutionSchema.shape.cost.unwrap()
/** `unknown` keeps a cost that nobody recorded apart from a recorded cost of zero. */
const costOrUnknown = z.union([knownCost, z.literal("unknown")])

/** The work as it stood `elapsed_ms` after the start, with all the cost up to that time. */
const checkpoint = z
  .object({ elapsed_ms: elapsedMs, cost: costOrUnknown, score: z.number() })
  .strict()

const runShape = {
  case_id,
  arm,
  repeat_index,
  clock_scope: id,
  completion: z.enum(ENDPOINT_STATES),
  acceptance: z.enum(ENDPOINT_STATES),
  score: z.number().nullable(),
  checkpoints: z.array(checkpoint).max(CHECKPOINTS_MAX).optional(),
}

const runRecord = z.discriminatedUnion("source", [
  z
    .object({
      source: z.literal("external_submission"),
      ...runShape,
      execution: ExternalSubmissionExecutionSchema.nullish(),
    })
    .strict(),
  z
    .object({
      source: z.literal("aa_run"),
      ...runShape,
      cost: costOrUnknown,
      elapsed_ms: elapsedMs.nullable(),
    })
    .strict(),
])

const RECORDS_SCHEMA = "goppi.cost_score_records.v1"

const costScoreRecords = z
  .object({
    schema: z.literal(RECORDS_SCHEMA),
    score: z.object({ name: id, direction: z.literal("higher_is_better") }).strict(),
    runs: z.array(runRecord).min(1).max(RUNS_MAX),
  })
  .strict()

type RunRecord = z.infer<typeof runRecord>
export type Arm = (typeof ARMS)[number]
type EndpointState = (typeof ENDPOINT_STATES)[number]
export type UseProvenance = (typeof USE_PROVENANCES)[number]
export type Cost = Readonly<z.infer<typeof knownCost>>

/** What a run had used at one moment, and who reported it. Null means that nobody recorded it. */
export type Use = Readonly<{
  cost: Cost | null
  elapsed_ms: number | null
  provenance: UseProvenance
}>

/** A score with what its run had used when the score was recorded. */
export type ScorePoint = Use & Readonly<{ score: number }>

/** One run in the form that all calculation uses. Its use is up to its end or last observation. */
export type CostScoreRun = Use &
  Readonly<{
    case_id: string
    arm: Arm
    repeat_index: number
    clock_scope: string
    completion: EndpointState
    acceptance: EndpointState
    score: number | null
    agent_count: number | null
    agent_hours: number | null
    checkpoints: readonly (ScorePoint & Readonly<{ elapsed_ms: number }>)[]
  }>

export type CostScoreRecords = Readonly<{
  score: z.infer<typeof costScoreRecords>["score"]
  runs: readonly CostScoreRun[]
}>

/** Names the fields to repair and the rule they break, and never a value from the records. */
export class CostScoreRecordsError extends Error {
  readonly name = "CostScoreRecordsError"
  readonly code = "COST_SCORE_RECORDS_INVALID"

  constructor(
    readonly issues: readonly Readonly<{ path: readonly PropertyKey[] }>[],
    readonly rule: string,
    readonly next = "Correct the named fields.",
  ) {
    super("COST_SCORE_RECORDS_INVALID")
  }
}

/**
 * The one reader of cost and score records. Both record sources become the same run here, so a
 * change in the form of an outside record stays in this file. The runs come back in the order of
 * case, repeat and arm, whatever order the records had.
 */
export function parseCostScoreRecords(value: unknown): CostScoreRecords {
  const parsed = costScoreRecords.safeParse(value)
  // The fields of another format mean something else, so only the format is named. A new label on
  // the same file would make Goppi read it wrongly, so the next step is not to correct the field.
  const otherFormat = parsed.error?.issues.find(({ path }) => path[0] === "schema")
  if (otherFormat !== undefined)
    throw new CostScoreRecordsError(
      [otherFormat],
      `This version of Goppi reads only the format ${RECORDS_SCHEMA}.`,
      "Make the file again in this format. Do not change only the format name.",
    )
  if (!parsed.success)
    throw new CostScoreRecordsError(
      parsed.error.issues.flatMap((issue) =>
        issue.code === "unrecognized_keys"
          ? issue.keys.map((key) => ({ path: [...issue.path, key] }))
          : [{ path: issue.path }],
      ),
      "A field is absent, unknown, or has a value that the record format does not allow.",
    )
  const slots = new Set<string>()
  const runs = parsed.data.runs.map((record, index) => {
    const run = normalizeRun(record, index)
    const slot = `${run.case_id}/${run.arm}/${run.repeat_index}`
    if (slots.has(slot)) refuse(index, [], "Only one run can have the same case, arm and repeat.")
    slots.add(slot)
    checkStates(run, index)
    checkCheckpoints(run, index)
    return run
  })
  return { score: parsed.data.score, runs: runs.toSorted(compareRuns) }
}

function normalizeRun(record: RunRecord, index: number): CostScoreRun {
  const reported = reportedUse(record, index)
  return {
    case_id: record.case_id,
    arm: record.arm,
    repeat_index: record.repeat_index,
    clock_scope: record.clock_scope,
    completion: record.completion,
    acceptance: record.acceptance,
    score: record.score,
    ...reported,
    checkpoints: (record.checkpoints ?? []).map(({ score, cost, elapsed_ms }) => ({
      score,
      cost: knownOrNull(cost),
      elapsed_ms,
      provenance: reported.provenance,
    })),
  }
}

function reportedUse(
  record: RunRecord,
  index: number,
): Pick<CostScoreRun, keyof Use | "agent_count" | "agent_hours"> {
  if (record.source === "aa_run")
    return {
      cost: knownOrNull(record.cost),
      elapsed_ms: record.elapsed_ms,
      provenance: "runner_reported_estimate",
      agent_count: null,
      agent_hours: null,
    }
  const { execution } = record
  return {
    cost: execution?.cost ?? null,
    elapsed_ms: declaredElapsed(execution?.started_at, execution?.finished_at, index),
    provenance: "operator_declared_unverified",
    agent_count: execution?.agent_count ?? null,
    agent_hours: execution?.agent_hours ?? null,
  }
}

function knownOrNull(cost: Cost | "unknown"): Cost | null {
  return cost === "unknown" ? null : cost
}

/** The declared time from start to finish. One of the two alone does not give a time. */
function declaredElapsed(
  started: string | undefined,
  finished: string | undefined,
  index: number,
): number | null {
  if (started === undefined || finished === undefined) return null
  const elapsed = Date.parse(finished) - Date.parse(started)
  if (elapsed > ELAPSED_MAX_MS)
    refuse(index, ["execution", "finished_at"], "A run takes at most 1000000000000 milliseconds.")
  return elapsed
}

/** Eosa's rule: acceptance needs completion, so a run without completion has one state for both. */
function checkStates(run: CostScoreRun, index: number): void {
  if (run.completion !== "reached" && run.acceptance !== run.completion)
    refuse(
      index,
      ["acceptance"],
      "A run that did not reach completion has the same state for acceptance as for completion.",
    )
}

function checkCheckpoints(run: CostScoreRun, index: number): void {
  let previousMs = -1
  let previousCost: Cost | null = null
  for (const [position, point] of run.checkpoints.entries()) {
    const at = ["checkpoints", position]
    if (point.elapsed_ms <= previousMs)
      refuse(index, [...at, "elapsed_ms"], "Each checkpoint is later than the one before it.")
    previousMs = point.elapsed_ms
    checkCostOrder(previousCost, point.cost, index, [...at, "cost"])
    previousCost = point.cost ?? previousCost
  }
  if (run.elapsed_ms !== null && previousMs > run.elapsed_ms)
    refuse(index, ["checkpoints"], "No checkpoint is later than the end of its run.")
  checkCostOrder(previousCost, run.cost, index, ["checkpoints"])
  if (
    run.completion === "reached" &&
    previousMs === run.elapsed_ms &&
    run.checkpoints.at(-1)?.score !== run.score
  )
    refuse(index, ["checkpoints"], "A checkpoint at the end of a run has the score of that run.")
}

function checkCostOrder(
  earlier: Cost | null,
  later: Cost | null,
  index: number,
  path: readonly PropertyKey[],
): void {
  if (earlier === null || later === null) return
  if (earlier.currency !== later.currency) refuse(index, path, "One run uses one currency.")
  if (earlier.amount > later.amount)
    refuse(index, path, "A cost includes all earlier cost of its run, so it never becomes lower.")
}

function refuse(index: number, path: readonly PropertyKey[], rule: string): never {
  throw new CostScoreRecordsError([{ path: ["runs", index, ...path] }], rule)
}

function compareRuns(left: CostScoreRun, right: CostScoreRun): number {
  if (left.case_id !== right.case_id) return left.case_id < right.case_id ? -1 : 1
  if (left.repeat_index !== right.repeat_index) return left.repeat_index - right.repeat_index
  return ARMS.indexOf(left.arm) - ARMS.indexOf(right.arm)
}
