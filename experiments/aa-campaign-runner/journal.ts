import { randomUUID } from "node:crypto"
import { appendFile } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"

import { projectFileExists, readProjectFile } from "../../src/project/artifacts.js"
import { ProjectError } from "../../src/project/errors.js"
import { writeImmutableProjectJson } from "../../src/project/immutable-artifacts.js"
import { isMissing } from "../../src/project/private-filesystem.js"
import type { CampaignPlan, Unit } from "./campaign-plan.js"
import {
  Digest,
  type ModelLoad,
  ModelLoadSchema,
  type UnitReport,
  UnitReportSchema,
} from "./provider.js"

/**
 * The runner's own records. Each record is a new private file that nothing replaces, so what is on
 * the disk is what happened. A shift is one start of the runner until its next stop, for example
 * one night. The time of the campaign goes by the system clock, from the first start of the runner.
 * Each shift also has a text file to which the runner adds a line for each event and each wait, and
 * one for each minute. It tells the cause of a gap, and how long a runner was active that died.
 *
 * Each unit has its own directory, because every read of a record goes through the whole directory
 * that has the record.
 */

/**
 * The words of the result format of the study. `paused` says that a later shift can continue, and
 * `operator_stop` that someone ended a paused campaign for good.
 */
const STOP_REASONS = [
  "completed",
  "paused",
  "session_cap",
  "turn_cap",
  "time_cap",
  "cost_cap",
  "runner_error",
  "worst_case_unverified",
  "preparation_failed",
  "amount_above_worst_case",
  "operator_stop",
] as const
export type StopReason = (typeof STOP_REASONS)[number]
export type Stop = Readonly<{ reason: StopReason; detail?: string }>

export class CampaignError extends Error {
  constructor(
    readonly code: "CAMPAIGN_PLAN_CHANGED" | "CAMPAIGN_RECORD_INVALID" | "UNIT_ALREADY_STARTED",
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${message}`, options)
    this.name = "CampaignError"
  }
}

const RECORD_MAX_BYTES = 16 * 1024 * 1024
/** How often the runner adds a line. So it can be active for this long after its last record. */
export const SIGN_OF_LIFE_MS = 60_000
const Utc = z.iso.datetime()
const Index = z.number().int().positive()

/** The runner and the goppi that ran, as the caller found them at one start. */
const ProgramsSchema = z
  .strictObject({
    runner: z.string(),
    goppi: z.strictObject({ version: z.string(), revision: z.string() }),
  })
  .readonly()
export type Programs = z.infer<typeof ProgramsSchema>
/** What `timedatectl` said about the system clock before a shift. */
const ClockSyncSchema = z.strictObject({ ntp: z.string(), synchronized: z.string() }).readonly()
export type ClockSync = z.infer<typeof ClockSyncSchema>
const CampaignSchema = z
  .strictObject({
    schema: z.literal("goppi.aa_campaign.v1"),
    campaign: z.string(),
    plan_digest: z.string(),
  })
  .readonly()
const ShiftStartSchema = z
  .strictObject({
    schema: z.literal("goppi.aa_campaign_shift_start.v1"),
    started_at: Utc,
    programs: ProgramsSchema,
    clock_sync: ClockSyncSchema,
  })
  .readonly()
const ShiftEndSchema = z
  .strictObject({
    schema: z.literal("goppi.aa_campaign_shift_end.v1"),
    ended_at: Utc,
    /** The length of the shift by a timer that no change of the clock moves. */
    timer_ms: z.number().int().nonnegative(),
    reason: z.enum(STOP_REASONS),
    detail: z.string().optional(),
  })
  .readonly()
const CampaignEndSchema = z
  .strictObject({
    schema: z.literal("goppi.aa_campaign_end.v1"),
    ended_at: Utc,
    /** Why the campaign does not continue, in the words of the person who ended it. */
    detail: z.string().regex(/\S/),
  })
  .readonly()
const UnitStartSchema = z
  .strictObject({
    schema: z.literal("goppi.aa_campaign_unit_start.v1"),
    batch_id: z.string(),
    arm: z.string(),
    session_ids: z.array(z.string()),
    /** The digest that goppi gave the harness when it prepared the unit. */
    harness_digest: Digest,
    shift: Index,
    /** Makes the bytes unique, so that two runners cannot both believe that they wrote the record. */
    nonce: z.uuid(),
    started_at: Utc,
  })
  .readonly()
const UnitResultSchema = z
  .strictObject({
    schema: z.literal("goppi.aa_campaign_unit_result.v1"),
    ended_at: Utc,
    report: UnitReportSchema,
  })
  .readonly()
const FailedPreparationSchema = z
  .strictObject({
    schema: z.literal("goppi.aa_campaign_failed_preparation.v1"),
    failed_at: Utc,
    shift: Index,
    reason: z.string().min(1),
  })
  .readonly()

export type ShiftState = Readonly<{
  start: z.infer<typeof ShiftStartSchema>
  end: z.infer<typeof ShiftEndSchema> | undefined
  modelLoads: readonly ModelLoad[]
  /** The time of the last line in the list of events. */
  lastEventAt: string | undefined
}>
export type UnitState = Readonly<{
  unit: Unit
  /** A unit may be prepared again one time. After the second failure it never starts. */
  failedPreparations: readonly z.infer<typeof FailedPreparationSchema>[]
  start: z.infer<typeof UnitStartSchema> | undefined
  result: z.infer<typeof UnitResultSchema> | undefined
}>
export type CampaignState = Readonly<{
  /** False when the directory has no record of the campaign. */
  bound: boolean
  shifts: readonly ShiftState[]
  units: readonly UnitState[]
  /** When each shift ran. */
  times: readonly ShiftTimes[]
  /** The time from the first start to the last end, by the system clock. It also counts every wait. */
  usedMs: number
  /** There when someone ended the campaign for good. */
  end: z.infer<typeof CampaignEndSchema> | undefined
}>

export const MAX_PREPARATIONS = 2

export type Journal = ReturnType<typeof createJournal>

export function createJournal(root: string, plan: CampaignPlan) {
  const base = `.goppi/aa-campaigns/${plan.id}`
  const shiftPath = (shift: number, name: string) =>
    `${base}/shifts/${String(shift).padStart(4, "0")}/${name}.json`
  const eventsPath = (shift: number) => shiftPath(shift, "events").replace(/json$/, "txt")
  const unitPath = (unit: Unit, name: string) =>
    `${base}/units/${String(unit.index).padStart(6, "0")}/${name}.json`

  async function readText(path: string): Promise<string | undefined> {
    try {
      return await readProjectFile(root, path, { maxBytes: RECORD_MAX_BYTES })
    } catch (cause) {
      if (isMissing(cause)) return undefined
      throw cause
    }
  }

  async function read<T>(path: string, schema: z.ZodType<T>): Promise<T | undefined> {
    const text = await readText(path)
    if (text === undefined) return undefined
    try {
      return schema.parse(JSON.parse(text))
    } catch (cause) {
      throw new CampaignError("CAMPAIGN_RECORD_INVALID", path, { cause })
    }
  }

  async function readAll<T>(path: (n: number) => string, schema: z.ZodType<T>): Promise<T[]> {
    const records: T[] = []
    for (;;) {
      const record = await read(path(records.length + 1), schema)
      if (record === undefined) return records
      records.push(record)
    }
  }

  /** The runner can have died while it wrote the last line. */
  async function readLastEventTime(shift: number): Promise<string | undefined> {
    const lines = (await readText(eventsPath(shift)))?.split("\n") ?? []
    return lines
      .map((line) => line.replace(/ .*/, ""))
      .findLast((time) => Utc.safeParse(time).success)
  }

  async function readShifts(): Promise<ShiftState[]> {
    const starts = await readAll((n) => shiftPath(n, "start"), ShiftStartSchema)
    return Promise.all(
      starts.map(async (start, index) => ({
        start,
        end: await read(shiftPath(index + 1, "end"), ShiftEndSchema),
        modelLoads: await readAll((n) => shiftPath(index + 1, `model-load-${n}`), ModelLoadSchema),
        lastEventAt: await readLastEventTime(index + 1),
      })),
    )
  }

  async function readUnit(unit: Unit): Promise<UnitState> {
    const start = await read(unitPath(unit, "start"), UnitStartSchema)
    return {
      unit,
      start,
      failedPreparations: await readAll(
        (n) => unitPath(unit, `failed-preparation-${n}`),
        FailedPreparationSchema,
      ),
      result: start && (await read(unitPath(unit, "result"), UnitResultSchema)),
    }
  }

  return {
    /** Ties the campaign to its plan. */
    async bind(): Promise<void> {
      await writeImmutableProjectJson(root, `${base}/campaign.json`, {
        schema: "goppi.aa_campaign.v1",
        campaign: plan.id,
        plan_digest: plan.digest,
      } satisfies z.infer<typeof CampaignSchema>)
    },

    /**
     * Reads the campaign as it is at the time `now`. Units start in order, so no unit has a record
     * after the first one that can still start.
     */
    async readState(now: Date): Promise<CampaignState> {
      const binding = await read(`${base}/campaign.json`, CampaignSchema)
      if (binding !== undefined && binding.plan_digest !== plan.digest)
        throw new CampaignError(
          "CAMPAIGN_PLAN_CHANGED",
          `campaign ${plan.id} started with another plan; a changed plan needs a new campaign`,
        )
      const bound = binding !== undefined
      const shifts = await readShifts()
      const units: UnitState[] = []
      for (const unit of plan.units) {
        const state = await readUnit(unit)
        units.push(state)
        if (canStart(state)) break
      }
      units.push(...plan.units.slice(units.length).map(untouched))
      const end = await read(`${base}/end.json`, CampaignEndSchema)
      const times = shiftTimes(shifts, units, end ? new Date(end.ended_at) : now)
      return { bound, shifts, units, times, usedMs: usedTime(times), end }
    },
    /** Ends the campaign for good. */
    async endCampaign(at: Date, detail: string): Promise<void> {
      await writeImmutableProjectJson(root, `${base}/end.json`, {
        schema: "goppi.aa_campaign_end.v1",
        ended_at: at.toISOString(),
        detail,
      } satisfies z.infer<typeof CampaignEndSchema>)
    },

    async openShift(
      shift: number,
      startedAt: Date,
      programs: Programs,
      clockSync: ClockSync,
    ): Promise<ShiftState["start"]> {
      const record = {
        schema: "goppi.aa_campaign_shift_start.v1",
        started_at: startedAt.toISOString(),
        programs,
        clock_sync: clockSync,
      } satisfies z.infer<typeof ShiftStartSchema>
      await writeImmutableProjectJson(root, shiftPath(shift, "start"), record)
      return record
    },
    async closeShift(
      shift: number,
      end: Readonly<{ at: Date; timerMs: number; stop: Stop }>,
    ): Promise<NonNullable<ShiftState["end"]>> {
      const record = {
        schema: "goppi.aa_campaign_shift_end.v1",
        ended_at: end.at.toISOString(),
        timer_ms: Math.round(end.timerMs),
        ...end.stop,
      } satisfies z.infer<typeof ShiftEndSchema>
      await writeImmutableProjectJson(root, shiftPath(shift, "end"), record)
      return record
    },
    async addEvent(shift: number, at: Date, event: string): Promise<void> {
      const line = `${at.toISOString()} ${event.replaceAll(/\s+/g, " ")}\n`
      await appendFile(join(root, eventsPath(shift)), line, { mode: 0o600 })
    },
    async recordModelLoad(shift: number, count: number, record: ModelLoad): Promise<void> {
      await writeImmutableProjectJson(root, shiftPath(shift, `model-load-${count}`), record)
    },

    /** Asks the runner of this shift to stop. A later shift does not see the request. */
    async requestStop(shift: number): Promise<void> {
      await writeImmutableProjectJson(root, shiftPath(shift, "stop-request"), {
        schema: "goppi.aa_campaign_stop_request.v1",
      })
    },
    async stopRequested(shift: number): Promise<boolean> {
      return projectFileExists(root, shiftPath(shift, "stop-request"))
    },

    async recordFailedPreparation(
      unit: Unit,
      count: number,
      failure: Readonly<{ shift: number; at: Date; reason: string }>,
    ): Promise<UnitState["failedPreparations"][number]> {
      const record = {
        schema: "goppi.aa_campaign_failed_preparation.v1",
        failed_at: failure.at.toISOString(),
        shift: failure.shift,
        reason: failure.reason,
      } satisfies z.infer<typeof FailedPreparationSchema>
      const path = unitPath(unit, `failed-preparation-${count}`)
      await writeImmutableProjectJson(root, path, record)
      return record
    },
    /**
     * Must be on the disk before the first session of the unit starts. From here on the unit never
     * starts again, whatever happens to its result.
     */
    async startUnit(
      unit: Unit,
      harnessDigest: string,
      shift: number,
      at: Date,
    ): Promise<NonNullable<UnitState["start"]>> {
      const record = {
        schema: "goppi.aa_campaign_unit_start.v1",
        batch_id: unit.batchId,
        arm: unit.arm,
        session_ids: unit.sessions.map((session) => session.id),
        harness_digest: harnessDigest,
        shift,
        nonce: randomUUID(),
        started_at: at.toISOString(),
      } satisfies z.infer<typeof UnitStartSchema>
      try {
        await writeImmutableProjectJson(root, unitPath(unit, "start"), record)
      } catch (cause) {
        if (cause instanceof ProjectError && cause.code === "IMMUTABLE_CONFLICT")
          throw new CampaignError("UNIT_ALREADY_STARTED", `unit ${unit.index}`, { cause })
        throw cause
      }
      return record
    },
    async finishUnit(
      unit: Unit,
      at: Date,
      report: UnitReport,
    ): Promise<NonNullable<UnitState["result"]>> {
      const record = {
        schema: "goppi.aa_campaign_unit_result.v1",
        ended_at: at.toISOString(),
        report,
      } satisfies z.infer<typeof UnitResultSchema>
      // The start record made the directory.
      const parent = { parent: "require_existing" } as const
      await writeImmutableProjectJson(root, unitPath(unit, "result"), record, parent)
      return record
    },
  }
}

function untouched(unit: Unit): UnitState {
  return { unit, failedPreparations: [], start: undefined, result: undefined }
}

/** The state of a campaign without a record. */
export function newCampaign({ units }: CampaignPlan): CampaignState {
  const nothing = { bound: false, shifts: [], times: [], usedMs: 0, end: undefined }
  return { ...nothing, units: units.map(untouched) }
}

export function canStart(state: UnitState): boolean {
  return state.start === undefined && state.failedPreparations.length < MAX_PREPARATIONS
}

/** The times in the records of a unit, in the order in which they were written. */
function knownTimes({ failedPreparations, start, result }: Omit<UnitState, "unit">) {
  return [
    ...failedPreparations.map(({ shift, failed_at: at }) => ({ shift, at })),
    ...(start === undefined ? [] : [{ shift: start.shift, at: start.started_at }]),
    ...(start === undefined || result === undefined
      ? []
      : [{ shift: start.shift, at: result.ended_at }]),
  ]
}

export type ShiftTimes = Readonly<{
  startedAt: Date
  endedAt: Date
  /** The length of the shift by its timer, or by the clock when it ended without a record. */
  timerMs: number
}>

/** The larger of the time from the first start to the last end, and the timers of all shifts. */
export function usedTime(times: readonly ShiftTimes[]): number {
  const [first, last] = [times[0], times.at(-1)]
  if (first === undefined || last === undefined) return 0
  const timers = times.reduce((sum, { timerMs }) => sum + timerMs, 0)
  return Math.max(last.endedAt.getTime() - first.startedAt.getTime(), timers)
}

/**
 * When each shift ran. Nobody knows when a runner died that wrote no end, but it was active for at
 * most a minute after its last record or event, and never after the next start.
 */
function shiftTimes(
  shifts: readonly ShiftState[],
  units: readonly UnitState[],
  now: Date,
): ShiftTimes[] {
  return shifts.map(({ start, end, lastEventAt }, index) => {
    const startedAt = new Date(start.started_at)
    if (end !== undefined)
      return { startedAt, endedAt: new Date(end.ended_at), timerMs: end.timer_ms }
    const known = units.flatMap(knownTimes).findLast(({ shift }) => shift === index + 1)
    const seen = [start.started_at, known?.at, lastEventAt].filter((time) => time !== undefined)
    const last = Math.max(...seen.map((time) => Date.parse(time)))
    const next = shifts[index + 1]
    const until = next === undefined ? now.getTime() : Date.parse(next.start.started_at)
    // A clock that someone set back says nothing about that minute.
    const latest = last + SIGN_OF_LIFE_MS
    const endedAt = new Date(until < last ? latest : Math.min(latest, until))
    return { startedAt, endedAt, timerMs: endedAt.getTime() - startedAt.getTime() }
  })
}
