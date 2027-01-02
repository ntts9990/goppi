import { existsSync } from "node:fs"
import { setTimeout as delay } from "node:timers/promises"

import { LocalRunClaimError } from "../../src/application/live-execution/run-claim.js"
import { type CampaignPlan, reservedTime, type Unit } from "./campaign-plan.js"
import {
  CampaignError,
  type CampaignState,
  type ClockSync,
  canStart,
  createJournal,
  type Journal,
  MAX_PREPARATIONS,
  newCampaign,
  type Programs,
  type ShiftState,
  type ShiftTimes,
  SIGN_OF_LIFE_MS,
  type Stop,
  type UnitState,
  usedTime,
} from "./journal.js"
import { type Ledger, openLedger } from "./ledger.js"
import { brokenRule, capReason, clockChange, clockStop, clockWentBack } from "./limits.js"
import {
  type CampaignProvider,
  type Lease,
  type Machine,
  taskOutcome,
  type UnitReport,
  UnitReportSchema,
} from "./provider.js"

export type Clock = Readonly<{
  now(): Date
  /** Milliseconds that only go forward. A change of the system time does not move them. */
  monotonicMs(): number
}>
const SYSTEM_CLOCK: Clock = { now: () => new Date(), monotonicMs: () => performance.now() }

/**
 * The runner stops after this number of units in a row that lost a session. A started unit never
 * runs again, so a model server that is down would otherwise use up one batch after the other.
 */
export const MAX_FAILED_UNITS_IN_A_ROW = 2
export const ASKED: Stop = { reason: "paused", detail: "someone asked for a stop" }

export type CampaignInput = Readonly<{
  /** The private directory that holds the records of the campaign. */
  root: string
  plan: CampaignPlan
  provider: CampaignProvider
  machine: Machine
  programs: Programs
  clockSync: ClockSync
  /** Without one, the ledger is with the records. A study with a real model needs another place. */
  ledger?: Ledger
  /** No batch starts that could end after this time. A pilot and its checks have one together. */
  deadline?: Date
  /** Asks for a clean stop, like the stop request in the records. */
  stop?: AbortSignal
  /** How often the runner looks for a stop request while it waits for the machine. */
  stopPollMs?: number
  /** How often the runner adds a line to its events, also when nothing happens. */
  signOfLifeMs?: number
  onEvent?: (event: string) => void
  clock?: Clock
}>

/**
 * Runs the campaign until it is complete, a cap has no room, or someone asks for a stop. A later
 * call with the same plan continues with the first unit that never started.
 */
export async function runCampaign(input: CampaignInput): Promise<Stop> {
  const { root, plan, clock = SYSTEM_CLOCK, ledger = openLedger(plan, root) } = input
  return whileStopped([ledger], async () => {
    const from = { at: clock.now(), timerMs: clock.monotonicMs() }
    const journal = createJournal(root, plan)
    const state = await journal.readState(from.at)
    await ledger.check(state)
    // A start that can do nothing leaves no record and no note.
    const refused = startRefusal(plan, state, from.at, input.deadline)
    if (refused !== undefined) return refused
    if (input.stop?.aborted === true) return ASKED
    await journal.bind()
    await ledger.add(state)
    return runShift(input, journal, ledger, state, from)
  })
}

/** Does a step while no runner is active, and keeps a runner from starting before its end. */
export async function whileStopped<T>(ledgers: readonly Ledger[], step: () => Promise<T>) {
  const claims: Awaited<ReturnType<Ledger["claim"]>>[] = []
  try {
    for (const ledger of ledgers) claims.push(await ledger.claim())
    return await step()
  } finally {
    for (const claim of claims) await claim.release()
  }
}

/** Reads campaigns that belong together, like a pilot and its checks. Each must agree with its ledger. */
export async function readCampaigns<T extends Readonly<{ plan: CampaignPlan; ledger: Ledger }>>(
  root: string,
  campaigns: readonly T[],
  now: Date,
) {
  const read: (T & Readonly<{ state: CampaignState }>)[] = []
  for (const campaign of campaigns) {
    const { plan, ledger } = campaign
    const journal = createJournal(root, plan)
    const state = existsSync(root) ? await journal.readState(now) : newCampaign(plan)
    await ledger.check(state)
    read.push({ ...campaign, state })
  }
  return read
}
const NEVER_STARTED = "no runner started this campaign"

/**
 * Reads the records for a file that others read. No runner adds to them, so the file never shows
 * half a goppi run.
 */
export async function readStoppedCampaign(
  root: string,
  plan: CampaignPlan,
  ledger = openLedger(plan, root),
): Promise<CampaignState> {
  return whileStopped([ledger], async () => {
    const state = await createJournal(root, plan).readState(new Date())
    await ledger.check(state)
    if (state.shifts.length === 0) throw new Error(NEVER_STARTED)
    requireRightTimes(state)
    return state
  })
}

/** Refuses records with wrong times, because their study gives no conclusion. */
export function requireRightTimes(state: CampaignState): void {
  const changed = clockChange(state)
  if (changed !== undefined)
    throw new Error(`${changed.detail}. The command summary shows what to report`)
}

/**
 * Ends campaigns for good that belong together, also one that never started. No session of them can
 * start after it. The analysis reads no paused campaign, so it gives no rate before this record
 * exists. Says what it did with each campaign, and fails when all of them are over already.
 */
export async function endCampaigns(
  root: string,
  campaigns: readonly Readonly<{ plan: CampaignPlan; ledger: Ledger }>[],
  why: string,
): Promise<Record<string, string>> {
  const ledgers = campaigns.map(({ ledger }) => ledger)
  return whileStopped(ledgers, async () => {
    const now = new Date()
    const read = await readCampaigns(root, campaigns, now)
    if (read.every(({ state }) => state.shifts.length === 0)) throw new Error(NEVER_STARTED)
    const said: Record<string, string> = {}
    for (const { plan, ledger, state } of read) {
      const settled = settledStop(plan, state)
      if (settled === undefined) {
        const journal = createJournal(root, plan)
        await journal.bind()
        await journal.endCampaign(now, why)
        await ledger.add(await journal.readState(now))
      }
      said[plan.id] = settled === undefined ? ENDED : `it is over already: ${words(settled)}`
    }
    if (!Object.values(said).includes(ENDED))
      throw new Error(
        Object.entries(said)
          .map((entry) => entry.join(": "))
          .join("\n"),
      )
    return said
  })
}
const ENDED = "ended"

function words({ reason, detail }: Stop): string {
  return detail === undefined ? reason : `${reason}: ${detail}`
}

/** Asks the active runner for a stop. Returns false when no runner is active. */
export async function requestStop(
  root: string,
  plan: CampaignPlan,
  ledger = openLedger(plan, root),
): Promise<boolean> {
  try {
    await whileStopped([ledger], async () => undefined)
    return false
  } catch (cause) {
    const active = "LOCAL_EVALUATION_ALREADY_RUNNING"
    if (!(cause instanceof LocalRunClaimError && cause.code === active)) throw cause
  }
  const journal = createJournal(root, plan)
  const { shifts } = await journal.readState(new Date())
  if (shifts.length === 0 || shifts.at(-1)?.end !== undefined) return false
  await journal.requestStop(shifts.length)
  return true
}

/** Why the recorded campaign can start nothing more, or undefined when its next batch fits. */
export function settledStop(plan: CampaignPlan, state: CampaignState): Stop | undefined {
  if (state.end !== undefined) return { reason: "operator_stop", detail: state.end.detail }
  for (const { unit, result } of state.units) {
    const broken = result && brokenRule(plan, result.report)
    if (broken !== undefined) return { ...broken, detail: `${broken.detail} (unit ${unit.index})` }
  }
  const changed = clockChange(state)
  if (changed !== undefined) return changed
  const lost = plan.needsEveryUnit === true ? state.units.find(isLost) : undefined
  if (lost !== undefined) return lostStop(lost)
  const next = state.units.find(canStart)
  if (next === undefined) return { reason: "completed" }
  const rest = restOfBatch(state.units, next.unit)
  const reason = capReason(plan, state.units, state.usedMs, rest)
  return reason && { reason }
}

/** True for a unit that never gets a result. */
function isLost(state: UnitState): boolean {
  return state.result === undefined && !canStart(state)
}

function lostStop({ unit: { batchId }, start }: UnitState): Stop {
  const [reason, what] =
    start === undefined
      ? (["preparation_failed", `${batchId} could not be prepared two times`] as const)
      : (["runner_error", `the runner ended in ${batchId} and left no result`] as const)
  return { reason, detail: `${what}, so the check is over` }
}

/** Why nothing can start at the time `now`, or undefined when there is room for the next batch. */
export function startRefusal(
  plan: CampaignPlan,
  state: CampaignState,
  now: Date,
  deadline: Date | undefined,
): Stop | undefined {
  return (
    settledStop(plan, state) ?? clockWentBack(state, now) ?? lateStart(plan, state, now, deadline)
  )
}

/**
 * Why nothing can start now, although the records leave room for it: the clock went on while no
 * runner was active. A shift that opens after the time cap would put the study above it.
 */
function lateStart(
  plan: CampaignPlan,
  { units, times, usedMs }: CampaignState,
  now: Date,
  deadline: Date | undefined,
): Stop | undefined {
  const next = units.find(canStart)
  if (next === undefined) return undefined
  const first = times[0]?.startedAt
  const passed = first === undefined ? 0 : Math.max(usedMs, now.getTime() - first.getTime())
  const stop = noRoom(plan, units, next.unit, passed, now, deadline)
  // Without a record there is nothing to close.
  if (stop === undefined || first === undefined) return stop
  const detail = `no time is left since the first start at ${first.toISOString()}. The records end before that, so close the study with the command end`
  return { reason: stop.reason, detail }
}

/** Why the campaign is over at the time `now`. Fails while a later start can still go on. */
export function overStop(
  plan: CampaignPlan,
  state: CampaignState,
  now: Date,
  deadline: Date | undefined,
): Stop {
  const stop = settledStop(plan, state) ?? lateStart(plan, state, now, deadline)
  if (stop === undefined)
    throw new Error(`${plan.id} can still start. Run it, or close the study with the command end`)
  return stop
}

/** The units of the batch from this one on. A batch starts only when all of it fits. */
function restOfBatch(units: readonly UnitState[], from: Unit): Unit[] {
  return units
    .map(({ unit }) => unit)
    .filter(({ batchId, index }) => batchId === from.batchId && index >= from.index)
}

/** Why the rest of the batch cannot start at the time `now`, or undefined. */
function noRoom(
  plan: CampaignPlan,
  units: readonly UnitState[],
  unit: Unit,
  usedMs: number,
  now: Date,
  deadline: Date | undefined,
): Stop | undefined {
  const rest = restOfBatch(units, unit)
  const reason = capReason(plan, units, usedMs, rest)
  if (reason !== undefined) return { reason }
  const reserved = rest.reduce((sum, next) => sum + reservedTime(plan, next), 0)
  if (deadline === undefined || now.getTime() + reserved <= deadline.getTime()) return undefined
  const detail = `the next batch can need ${reserved} ms, and the deadline is ${deadline.toISOString()}`
  return { reason: "paused", detail }
}

async function runShift(
  input: CampaignInput,
  journal: Journal,
  ledger: Ledger,
  state: CampaignState,
  from: Readonly<{ at: Date; timerMs: number }>,
): Promise<Stop> {
  const { plan, provider, machine, clock = SYSTEM_CLOCK } = input
  const shift = state.shifts.length + 1
  const units = [...state.units]
  const start = await journal.openShift(shift, from.at, input.programs, input.clockSync)
  const opened: ShiftState = { start, end: undefined, modelLoads: [], lastEventAt: undefined }
  const note = (now = opened) =>
    ledger.add({ units, shifts: [...state.shifts, now], end: undefined })
  await note()
  /** Adds a new record of a unit to what the runner knows, and to the ledger. */
  async function noteUnit(position: number, news: Partial<UnitState>): Promise<void> {
    units[position] = { ...unitAt(position), ...news }
    await note()
  }
  function unitAt(position: number): UnitState {
    const known = units[position]
    if (known === undefined) throw new Error(`no unit at ${position}`)
    return known
  }

  let writing = Promise.resolve()
  /** Adds a line to the events. The next record finds the same disk, so a failure is no stop here. */
  const write = (event: string) => {
    const at = clock.now()
    writing = writing.then(() => journal.addEvent(shift, at, event)).catch(() => undefined)
  }
  const report = (event: string) => {
    write(event)
    input.onEvent?.(event)
  }
  const stopAsked = async () => input.stop?.aborted === true || (await journal.stopRequested(shift))
  /** The shift until now, by the clock and by the timer. */
  const times = (): ShiftTimes => ({
    ...{ startedAt: from.at, endedAt: clock.now(), timerMs: clock.monotonicMs() - from.timerMs },
  })

  /** Why the rest of the batch cannot start now, or undefined. */
  async function refusal(unit: Unit): Promise<Stop | undefined> {
    if (await stopAsked()) return ASKED
    const now = times()
    const usedMs = usedTime([...state.times, now])
    return clockStop(now) ?? noRoom(plan, units, unit, usedMs, now.endedAt, input.deadline)
  }

  let modelLoads = 0
  /** Gets the machine for one unit, or says why the unit cannot start. */
  async function acquire(unit: Unit): Promise<Lease | Stop> {
    let ended = ASKED
    const wait = new AbortController()
    const look = async () => {
      // A stop request that cannot be read ends the wait too.
      const refused = await refusal(unit).catch(() => ASKED)
      if (refused === undefined) return
      ended = refused
      wait.abort()
    }
    const poll = setInterval(look, input.stopPollMs ?? 5_000)
    const signals = input.stop === undefined ? [wait.signal] : [wait.signal, input.stop]
    const signal = AbortSignal.any(signals)
    let waited = false
    const log = {
      waiting: (reason: string) => {
        waited = true
        report(`waiting: ${reason}`)
      },
      modelLoad: (record: Parameters<Journal["recordModelLoad"]>[2]) => {
        modelLoads += 1
        return journal.recordModelLoad(shift, modelLoads, record)
      },
    }
    try {
      return await machine.acquire(log, signal)
    } catch (cause) {
      return signal.aborted ? ended : notReady(cause)
    } finally {
      clearInterval(poll)
      if (waited) report("the wait ended")
    }
  }

  /**
   * Loads the model and prepares the unit, at most two times over all shifts, and keeps the machine
   * for it. A machine that does not get ready ends the shift. This is no failure of the unit, so the
   * next shift can still start it.
   */
  async function prepare(position: number): Promise<Ready | Stop> {
    const { unit } = unitAt(position)
    while (unitAt(position).failedPreparations.length < MAX_PREPARATIONS) {
      const refused = await refusal(unit)
      if (refused !== undefined) return refused
      const lease = await acquire(unit)
      if ("reason" in lease) return lease
      let ready: Ready | Stop | undefined
      try {
        ready = await prepareOnce(position, lease)
      } finally {
        if (ready === undefined || "reason" in ready) await lease.release()
      }
      if (ready !== undefined) return ready
    }
    return { reason: "preparation_failed", detail: `unit ${unit.index}` }
  }

  /** Returns undefined after a failure of the unit, which has a record then. */
  async function prepareOnce(position: number, lease: Lease): Promise<Ready | Stop | undefined> {
    const { unit, failedPreparations } = unitAt(position)
    // The wait for the machine can have used the time for the batch.
    const refused = await refusal(unit)
    if (refused !== undefined) return refused
    const began = clock.monotonicMs()
    const usedMs = () => clock.monotonicMs() - began
    try {
      await withinLimit(plan, unit, unit.prepareLimitMs, lease.load)
    } catch (cause) {
      return notReady(cause)
    }
    try {
      const { harness_digest } = await withinLimit(
        ...([plan, unit, unit.prepareLimitMs - usedMs()] as const),
        (signal) => provider.prepare(unit, signal),
      )
      return { lease, harnessDigest: harness_digest, usedMs }
    } catch (cause) {
      // The records are wrong, and another preparation does not help.
      if (cause instanceof CampaignError) throw cause
      const failure = { shift, at: clock.now(), reason: text(cause) }
      const count = failedPreparations.length + 1
      const record = await journal.recordFailedPreparation(unit, count, failure)
      await noteUnit(position, { failedPreparations: [...failedPreparations, record] })
      report(`unit ${unit.index}: preparation ${count} failed: ${failure.reason}`)
      return undefined
    }
  }

  /** Runs one unit. Returns why the campaign must stop after it, or undefined. */
  async function runNext(position: number): Promise<Stop | undefined> {
    const { unit } = unitAt(position)
    const prepared = await prepare(position)
    if ("reason" in prepared) return prepared
    const { lease, harnessDigest, usedMs } = prepared
    try {
      // The caps hold the reserved time of the unit already. The load, the preparation and the time
      // to unload the model are parts of it.
      const refused = (await stopAsked()) ? ASKED : clockStop(times())
      if (refused !== undefined) return refused
      const start = await journal.startUnit(unit, harnessDigest, shift, clock.now())
      await noteUnit(position, { start })
      report(`unit ${unit.index}: started ${unit.sessions.length} sessions of ${unit.batchId}`)
      const leftMs = unit.timeLimitMs - usedMs() - plan.releaseMs
      const unitReport = await runUnit(provider, plan, unit, leftMs)
      const result = await journal.finishUnit(unit, clock.now(), unitReport)
      await noteUnit(position, { result })
      report(`unit ${unit.index}: ended after ${Math.round(usedMs())} ms`)
      return brokenRule(plan, unitReport)
    } finally {
      await lease.release()
    }
  }

  async function runUnits(): Promise<Stop> {
    let failedInARow = 0
    for (const [position, planned] of state.units.entries()) {
      if (!canStart(planned)) continue
      const stop = (await runNext(position)) ?? clockStop(times())
      if (stop !== undefined) return stop
      failedInARow = lostASession(unitAt(position)) ? failedInARow + 1 : 0
      if (failedInARow === MAX_FAILED_UNITS_IN_A_ROW)
        return { reason: "paused", detail: `${failedInARow} units in a row lost a session` }
    }
    return { reason: "completed" }
  }

  const signs = setInterval(() => write("active"), input.signOfLifeMs ?? SIGN_OF_LIFE_MS)
  let stop: Stop
  let failure: unknown
  try {
    stop = await runUnits()
    // Someone can ask for a stop while the model loads, or while it unloads after a load that failed.
    // As in the wait for the machine, a request that cannot be read counts too.
    if (isNotReady(stop) && (await stopAsked().catch(() => true))) stop = ASKED
  } catch (cause) {
    failure = cause
    stop = { reason: "runner_error", detail: text(cause) }
  } finally {
    clearInterval(signs)
    await writing
  }
  const { endedAt, timerMs } = times()
  const end = await journal.closeShift(shift, { at: endedAt, timerMs, stop })
  await note({ ...opened, end })
  if (failure !== undefined) throw failure
  return stop
}

/** `usedMs` gives the time that the unit used until now. */
type Ready = Readonly<{ lease: Lease; harnessDigest: string; usedMs: () => number }>

const NOT_READY = "the machine is not ready: "

/** A later start can go on, because no unit was lost. */
function notReady(cause: unknown): Stop {
  return { reason: "paused", detail: `${NOT_READY}${text(cause)}` }
}

/** The same command can continue without a person: no session was lost, and nobody asked for the stop. */
export function isNotReady({ reason, detail }: Stop): boolean {
  return reason === "paused" && detail?.startsWith(NOT_READY) === true
}

/**
 * Starts the unit. Any failure here leaves it without a result, because nobody knows what its
 * sessions did.
 */
async function runUnit(
  provider: CampaignProvider,
  plan: CampaignPlan,
  unit: Unit,
  limitMs: number,
): Promise<UnitReport> {
  const report = UnitReportSchema.parse(
    await withinLimit(plan, unit, limitMs, (signal) => provider.run(unit, signal)),
  )
  const reported = report.sessions.map(({ session_id }) => session_id)
  if (reported.join("\n") !== unit.sessions.map(({ id }) => id).join("\n"))
    throw new Error(`UNIT_REPORT_INCOMPLETE: unit ${unit.index}`)
  return report
}

/**
 * Waits for a step of the provider. The step gets an abort signal at its time limit, and then the
 * grace time to end what it started.
 */
async function withinLimit<T>(
  plan: CampaignPlan,
  unit: Unit,
  limitMs: number,
  step: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const abort = new AbortController()
  const timers = new AbortController()
  const late = (ms: number) =>
    delay(ms, LATE, { signal: timers.signal }).catch((): typeof LATE => LATE)
  const running = step(abort.signal)
  try {
    let result = await Promise.race([running, late(limitMs)])
    if (result === LATE) {
      abort.abort(new Error("UNIT_TIME_LIMIT"))
      result = await Promise.race([running, late(plan.abortGraceMs)])
    }
    if (result === LATE) throw new Error(`UNIT_DID_NOT_END: unit ${unit.index}`)
    return result
  } finally {
    timers.abort()
    running.catch(() => undefined)
  }
}
const LATE = Symbol("late")

function lostASession({ result }: UnitState): boolean {
  return (result?.report.sessions ?? []).some(
    (session) => session.state === "not_started" || taskOutcome(session) === undefined,
  )
}

function text(cause: unknown): string {
  return ((cause instanceof Error ? cause.message : String(cause)) || "unknown").slice(0, 400)
}
