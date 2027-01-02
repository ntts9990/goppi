/**
 * What the runner works with. `study.ts` builds it from the frozen files of the study, so that no
 * cap, no order and no number of tasks has a default in the runner.
 */

export type PlannedSession = Readonly<{ id: string; taskId: string }>

/** All sessions of one goppi run: one arm of one batch. The runner starts it one time. */
export type Unit = Readonly<{
  /** 1 for the first unit. Units start in this order. */
  index: number
  batchId: string
  arm: string
  sessions: readonly PlannedSession[]
  /** The longest time that the unit can need, from the load of the model until it is gone. */
  timeLimitMs: number
  /** The part of this time for the load and the preparation. They start no session. */
  prepareLimitMs: number
}>

export type CampaignPlan = Readonly<{
  id: string
  /** The digest of the frozen file that holds these values. */
  digest: string
  /** The currency of every amount. */
  currency: string
  /** The most that the whole campaign may use. The time goes by the clock, from its first start. */
  caps: Readonly<{ sessions: number; turns: number; durationMs: number; costMicros: bigint }>
  /** The most that one session can use. */
  session: Readonly<{
    turns: number
    costMicros: bigint
    /** False when nothing outside the agent holds the amount. Then no session starts. */
    worstCaseVerified: boolean
  }>
  /** How long the runner waits for a unit that it ended. */
  abortGraceMs: number
  /** The part of the time of each unit that stays free to unload the model. */
  releaseMs: number
  /** True for a check. It is over when it lost a unit. A study goes on without the unit. */
  needsEveryUnit?: boolean
  units: readonly Unit[]
}>

const AMOUNT = /^(0|[1-9]\d{0,11})(?:\.(\d{1,6}))?$/

/** Reads a decimal amount with at most six decimal places as a whole number of millionths. */
export function parseAmount(text: string): bigint {
  const match = AMOUNT.exec(text)
  if (match?.[1] === undefined) throw new TypeError(`not a decimal amount: ${text}`)
  return BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0"))
}

export function formatAmount(micros: bigint): string {
  const fraction = (micros % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "")
  return `${micros / 1_000_000n}${fraction === "" ? "" : `.${fraction}`}`
}

/** The time that the runner keeps free before it starts the unit. */
export function reservedTime(plan: CampaignPlan, unit: Unit): number {
  return unit.timeLimitMs + plan.abortGraceMs
}
