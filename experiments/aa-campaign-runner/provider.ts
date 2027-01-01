import { z } from "zod"

import type { Unit } from "./campaign-plan.js"

/**
 * The two boundaries between the runner and the world. The runner knows no task text, no model and
 * no goppi command.
 */
export type CampaignProvider = Readonly<{
  /**
   * Does everything that can fail before a session starts. It must start no session. The runner
   * calls it one more time after a failure, and never a third time.
   */
  prepare(unit: Unit, signal: AbortSignal): Promise<Prepared>
  /** Starts every session of the unit one time, and reports each of them. */
  run(unit: Unit, signal: AbortSignal): Promise<UnitReport>
}>

/** `harness_digest` is the digest that goppi gave the harness of the unit. */
export type Prepared = Readonly<{ harness_digest: string }>

/** The machine that runs the sessions. */
export type Machine = Readonly<{
  /** Waits until a unit may use the machine, for example for memory. It rejects when `signal` aborts. */
  acquire(log: MachineLog, signal: AbortSignal): Promise<Lease>
}>
export type Lease = Readonly<{
  /** Loads the model. */
  load(signal: AbortSignal): Promise<void>
  /** Gives the machine back: it unloads the model. */
  release(): Promise<void>
}>
export type MachineLog = Readonly<{
  waiting(reason: string): void
  /** A call that loads the model is no session, so it has its own record. */
  modelLoad(record: ModelLoad): Promise<void>
}>

const Utc = z.iso.datetime()
const Label = z.string().min(1).max(200)
export const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/)
const Count = z.number().int().nonnegative()
const CountOrUnknown = z.union([Count, z.literal("unknown")])

export const ModelLoadSchema = z
  .strictObject({
    model: Label,
    started_at: Utc,
    ended_at: Utc,
    result: z.enum(["loaded", "failed"]),
    /** What the model server says about the loaded model, for example its context length. */
    observed: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  })
  .readonly()
export type ModelLoad = z.infer<typeof ModelLoadSchema>

/** `no_charge` says that nobody bills the session. `unknown` says that the amount is not known. */
export const ChargeSchema = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("no_charge") }),
  z.strictObject({ source: z.literal("unknown") }),
  z.strictObject({
    source: z.enum(["cli_reported", "provider_reported", "estimated"]),
    amount: z.string(),
    currency: z.string().regex(/^[A-Z]{3}$/),
  }),
])
export type Charge = z.infer<typeof ChargeSchema>

/** What the gate saw of the model request of a session. It holds no text of the answer. */
export const ModelRequestSchema = z
  .strictObject({
    /** The HTTP status of the model server, or null when it sent none. */
    status: z.number().int().nullable(),
    first_byte_ms: Count.nullable(),
    duration_ms: Count.nullable(),
    /** `stop` for an answer that ended by itself, `length` for one that the token limit cut. */
    finish_reason: Label.nullable(),
    /** True when the model sent reasoning text next to its answer. */
    reasoning: z.boolean(),
    answer_characters: Count,
    answer_sha256: Digest,
    output_tokens: CountOrUnknown,
  })
  .readonly()
export type ModelRequest = z.infer<typeof ModelRequestSchema>

export const SessionReportSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("ended"),
    session_id: Label,
    end_reason: z.enum([
      "finished",
      /** The limit of output tokens cut the answer. */
      "session_output_cap",
      "session_turn_cap",
      "session_time_cap",
      "session_cost_cap",
      "error",
    ]),
    /** Goppi's classification of the session in goppi's own words, or null when it gave none. */
    goppi: z.strictObject({ primary_status: Label, reason: Label }).nullable(),
    started_at: Utc,
    ended_at: Utc,
    duration_ms: CountOrUnknown,
    turns: CountOrUnknown,
    internal_requests: CountOrUnknown,
    model_request: ModelRequestSchema.nullable(),
    charge: ChargeSchema,
  }),
  /** The goppi run ended before this session. `early_end` of the unit says why. */
  z.strictObject({ state: z.literal("not_started"), session_id: Label }),
])
export type SessionReport = z.infer<typeof SessionReportSchema>
export type EndedSession = Extract<SessionReport, { state: "ended" }>

export const UnitReportSchema = z
  .strictObject({
    sessions: z.array(SessionReportSchema),
    /**
     * Why the goppi run ended before its last session, or null. Goppi stops a run after a session
     * that reached its time cap and after a failure of the provider, and grades no other session.
     */
    early_end: z
      .strictObject({
        reason: z.enum(["session_time_cap", "arm_run_ended"]),
        detail: z.string().min(1).max(400),
      })
      .nullable(),
    /** The goppi file that holds the classifications. */
    goppi_file: z.strictObject({ name: Label, sha256: Digest }),
    /** A broken safety rule, for example a request that offers a tool. It ends the campaign. */
    violation: z.strictObject({ code: Label, detail: z.string().max(400) }).nullable(),
  })
  .readonly()
  .refine(
    ({ sessions, early_end }) =>
      early_end !== null || sessions.every(({ state }) => state === "ended"),
    "a session did not start, and the report does not say why",
  )
export type UnitReport = z.infer<typeof UnitReportSchema>

/** Why a goppi run ended before its last session, or null when every session started. */
export function earlyEnd(
  sessions: readonly SessionReport[],
  cause: (last: EndedSession | undefined) => string,
): UnitReport["early_end"] {
  if (sessions.every(({ state }) => state === "ended")) return null
  const last = sessions.findLast((session) => session.state === "ended")
  if (last?.end_reason === "session_time_cap")
    return { reason: "session_time_cap", detail: `${last.session_id} reached its time cap` }
  return { reason: "arm_run_ended", detail: cause(last) }
}

const GOPPI_OUTCOMES = {
  observed_true: "passed",
  observed_false: "failed",
  missing: undefined,
} as const
/** A session that reached one of these limits failed its task, also when goppi did not grade it. */
const FAILED_LIMITS = ["session_output_cap", "session_turn_cap", "session_cost_cap"]

/**
 * The outcome of the task of a session, or undefined when there is none. Goppi's classification
 * counts as it is. Without one, the rule of the study applies.
 */
export function taskOutcome(session: EndedSession): "passed" | "failed" | undefined {
  if (session.goppi !== null) {
    const status = session.goppi.primary_status
    if (!isKnownStatus(status)) throw new TypeError(`unknown goppi status: ${status}`)
    return GOPPI_OUTCOMES[status]
  }
  return FAILED_LIMITS.includes(session.end_reason) ? "failed" : undefined
}

function isKnownStatus(status: string): status is keyof typeof GOPPI_OUTCOMES {
  return Object.hasOwn(GOPPI_OUTCOMES, status)
}
