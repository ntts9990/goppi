import type { Clock } from "./campaign.js"
import type { PlannedSession, Unit } from "./campaign-plan.js"
import { digestOf } from "./digest.js"
import {
  type CampaignProvider,
  type EndedSession,
  earlyEnd,
  type Machine,
  type SessionReport,
  type UnitReport,
} from "./provider.js"

type Ending = Pick<EndedSession, "end_reason" | "goppi"> &
  Partial<Pick<EndedSession, "charge" | "turns" | "internal_requests">>

const goppi = (primary_status: string, reason = "binary_verifier_outcome") => ({
  primary_status,
  reason,
})

/** One made-up response for each way in which a session can end. No agent and no model runs. */
export const FAKE_RESPONSES = {
  passed: { end_reason: "finished", goppi: goppi("observed_true") },
  failed: { end_reason: "finished", goppi: goppi("observed_false") },
  /** The session ended, but the goppi run stopped before it graded the answer. */
  not_graded: { end_reason: "finished", goppi: goppi("missing", "no_observed_primary_outcome") },
  outage: { end_reason: "error", goppi: goppi("missing", "indeterminate:agent_transport") },
  time_limit: { end_reason: "session_time_cap", goppi: goppi("observed_false", "agent_timeout") },
  output_limit: { end_reason: "session_output_cap", goppi: goppi("observed_false") },
  /** The next six have no classification of goppi, so the rule of the study reads them. */
  own_output_limit: { end_reason: "session_output_cap", goppi: null },
  own_turn_limit: { end_reason: "session_turn_cap", goppi: null },
  own_time_limit: { end_reason: "session_time_cap", goppi: null },
  own_cost_limit: { end_reason: "session_cost_cap", goppi: null },
  own_error: { end_reason: "error", goppi: null },
  own_end: { end_reason: "finished", goppi: null, turns: "unknown", internal_requests: "unknown" },
  unknown_amount: {
    end_reason: "finished",
    goppi: goppi("observed_true"),
    charge: { source: "unknown" },
  },
  billed: {
    end_reason: "finished",
    goppi: goppi("observed_true"),
    charge: { source: "cli_reported", amount: "0.25", currency: "USD" },
  },
  /** The goppi run ended before it started this session. */
  not_started: null,
} as const satisfies Readonly<Record<string, Ending | null>>
export type FakeResponse = keyof typeof FAKE_RESPONSES

export type FakeProvider = CampaignProvider &
  Readonly<{
    /** The sessions in the order in which they started. */
    startedSessions: readonly string[]
  }>

export function createFakeProvider(
  options: Readonly<{
    respond?: (session: PlannedSession, unit: Unit) => FakeResponse
    /** Changes the report of a unit, for example to break a safety rule. */
    change?: (report: UnitReport, unit: Unit) => UnitReport | Promise<UnitReport>
    prepare?: (...input: Parameters<CampaignProvider["prepare"]>) => Promise<void>
    harnessDigest?: string
    /** Called when a session starts, for example to move a test clock. */
    onSession?: (session: PlannedSession, unit: Unit) => void
    clock?: Pick<Clock, "now">
  }> = {},
): FakeProvider {
  const startedSessions: string[] = []
  const now = () => (options.clock?.now() ?? new Date()).toISOString()

  function runSession(session: PlannedSession, unit: Unit): SessionReport {
    const ending: Ending | null = FAKE_RESPONSES[options.respond?.(session, unit) ?? "passed"]
    if (ending === null) return { state: "not_started", session_id: session.id }
    const startedAt = now()
    startedSessions.push(session.id)
    options.onSession?.(session, unit)
    const endedAt = now()
    return {
      state: "ended",
      session_id: session.id,
      started_at: startedAt,
      ended_at: endedAt,
      duration_ms: Date.parse(endedAt) - Date.parse(startedAt),
      turns: 1,
      internal_requests: 1,
      model_request: null,
      charge: { source: "no_charge" },
      ...ending,
    }
  }

  return {
    startedSessions,
    prepare: async (...input) => {
      await options.prepare?.(...input)
      return { harness_digest: options.harnessDigest ?? `sha256:${"a".repeat(64)}` }
    },
    run: async (unit) => {
      const sessions = unit.sessions.map((session) => runSession(session, unit))
      const report: UnitReport = {
        sessions,
        early_end: earlyEnd(sessions, () => "the fake run ended early"),
        goppi_file: {
          name: `${unit.batchId}-${unit.arm}.jsonl`,
          sha256: digestOf(`${unit.batchId}-${unit.arm}`),
        },
        violation: null,
      }
      return (await options.change?.(report, unit)) ?? report
    },
  }
}

/** A machine that is always free. */
export const FREE_MACHINE: Machine = {
  acquire: async () => ({ load: async () => undefined, release: async () => undefined }),
}
