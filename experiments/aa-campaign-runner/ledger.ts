import { appendFile, mkdir, readFile } from "node:fs/promises"
import { userInfo } from "node:os"
import { join } from "node:path"

import { claimLocalRun } from "../../src/application/live-execution/run-claim.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import type { CampaignPlan } from "./campaign-plan.js"
import { digestOf } from "./digest.js"
import { CampaignError, type CampaignState, type UnitState } from "./journal.js"
import type { Study } from "./study.js"

type Noted = Pick<CampaignState, "shifts" | "units" | "end">
/**
 * A second note of everything that the caps and the end of a study rest on: when the runner started
 * and why it stopped, each start and end of an arm run, and the end of the study. The records alone
 * cannot show that someone removed or changed a part of them, restored an old copy, or started the
 * study in another directory.
 */
export type Ledger = Readonly<{
  /** Lets one runner or one command at a time work on the campaign. It holds the ledger too. */
  claim(): ReturnType<typeof claimLocalRun>
  /** Refuses records that differ from the notes. */
  check(state: Noted & Pick<CampaignState, "bound">): Promise<void>
  /** Notes what is new in the records. An arm run must be here before its first session. */
  add(state: Noted): Promise<void>
}>

/** The digests of the records. A record never changes, so each of them needs one calculation. */
const DIGESTS = new WeakMap<object, string>()

/** One line: what happened, when, what a reader wants to know of it, and the digest of its record. */
function note(record: object, event: string, time: string, more = ""): string {
  const digest = DIGESTS.get(record) ?? digestOf(canonicalJson(record))
  DIGESTS.set(record, digest)
  return `${event} ${time}${more} ${digest}`
}

/** One line for each record, in the order in which the runner writes them. */
function notesOf({ shifts, units, end }: Noted): string[] {
  const notes = shifts.flatMap((shift, index) => {
    const name = `runner ${index + 1}`
    const why = ({ reason, detail }: NonNullable<typeof shift.end>) =>
      `: ${reason}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`
    return [
      note(shift.start, `${name} started`, shift.start.started_at),
      ...units.flatMap((unit) => unitNotes(unit, index + 1)),
      ...((shift.end && [note(shift.end, `${name} ended`, shift.end.ended_at, why(shift.end))]) ??
        []),
    ]
  })
  if (end === undefined) return notes
  return [...notes, note(end, "study ended", end.ended_at, `: ${JSON.stringify(end.detail)}`)]
}

/** What one start of the runner did with a unit. */
function unitNotes({ unit, failedPreparations, start, result }: UnitState, shift: number) {
  const name = `unit ${unit.index}`
  const notes = failedPreparations.flatMap((failure, index) =>
    failure.shift === shift
      ? [note(failure, `${name} preparation ${index + 1} failed`, failure.failed_at)]
      : [],
  )
  if (start?.shift !== shift) return notes
  const sessions = ` with ${unit.sessions.length} sessions`
  notes.push(note(start, `${name} started`, start.started_at, sessions))
  if (result !== undefined) notes.push(note(result, `${name} ended`, result.ended_at))
  return notes
}

/**
 * The ledger of a study. A real model gives the sessions of a study one time, so the account of this
 * user has the ledger. Its home directory comes from the password database, because HOME and
 * XDG_STATE_HOME can be different in each terminal. A fake study can run again in another directory.
 */
export function studyLedger({ values, plan }: Pick<Study, "values" | "plan">, records: string) {
  const account = join(userInfo().homedir, ".local/state/goppi-aa-campaigns")
  return values.execution.evidence === "local_model"
    ? openLedger(plan, records, account)
    : openLedger(plan, records)
}

/** Without another directory, the ledger is with the records. */
export function openLedger(
  plan: CampaignPlan,
  records: string,
  directory = join(records, "ledger"),
): Ledger {
  // One file for each study: the digest of its values, its records directory, and the notes.
  const file = join(directory, `${plan.id}.txt`)
  const refuse = (why: string): never => {
    throw new CampaignError(
      "CAMPAIGN_RECORD_INVALID",
      `${why}. The ledger is ${file}. Nothing starts, and only the maintainer of the study can decide what follows`,
    )
  }
  /** The notes, or undefined when the study never started. */
  async function read(): Promise<string[] | undefined> {
    let text: string
    try {
      text = await readFile(file, "utf8")
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause
      return undefined
    }
    const [values, place, ...notes] = text.trimEnd().split("\n")
    if (place !== records)
      return refuse(`${plan.id} has its records in ${place}, not in ${records}`)
    if (values !== plan.digest) return refuse(`${plan.id} started with the values ${values}`)
    return notes
  }
  /** The notes of the records that the ledger does not have. Its own notes must all be there. */
  function news(state: Noted, notes: readonly string[]): string[] {
    const held = notesOf(state)
    const lost = notes.find((note, index) => note !== held[index])
    if (lost !== undefined) refuse(`${records} has no such record for this note: ${lost}`)
    return held.slice(notes.length)
  }
  return {
    async claim() {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      return claimLocalRun(directory, plan.id)
    },
    async check(state) {
      const notes = await read()
      if (notes !== undefined && !state.bound) refuse(`${records} has no records of ${plan.id}`)
      // The runner can have died between a record and its note, but not with two of them.
      const missing = news(state, notes ?? [])
      if (missing.length > 1) refuse(`it has no note for this record: ${missing[0]}`)
    },
    async add(state) {
      const notes = await read()
      const lines = [
        ...(notes === undefined ? [plan.digest, records] : []),
        ...news(state, notes ?? []),
      ]
      if (lines.length > 0)
        await appendFile(file, `${lines.join("\n")}\n`, { mode: 0o600, flush: true })
    },
  }
}
