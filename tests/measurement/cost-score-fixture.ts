import { summarizeCostScore } from "../../src/measurement/cost-score.js"
import { parseCostScoreRecords } from "../../src/measurement/cost-score-records.js"

export const usd = (amount: number) => ({ currency: "USD", amount })
export const eur = (amount: number) => ({ currency: "EUR", amount })

const finished = {
  case_id: "one",
  repeat_index: 0,
  clock_scope: "start_to_result",
  completion: "reached",
  acceptance: "reached",
  score: 0.5,
}

/** A finished and accepted run that Goppi's own runner recorded. */
export const aaRun = (change: object = {}) => ({
  source: "aa_run",
  arm: "baseline",
  ...finished,
  cost: usd(1),
  elapsed_ms: 60_000,
  ...change,
})

/** A finished and accepted submission. Without `declared` it has no cost and no time. */
export const submittedRun = (change: object = {}, declared?: object) => ({
  source: "external_submission",
  arm: "candidate",
  ...finished,
  ...change,
  ...(declared === undefined
    ? {}
    : { execution: { provenance: "operator_declared_unverified", ...declared } }),
})

/** Declared times that give this elapsed time. */
export const lasting = (minutes: number) => ({
  started_at: "2026-12-01T00:00:00Z",
  finished_at: new Date(Date.UTC(2026, 11, 1, 0, minutes)).toISOString(),
})

export const costScoreRecords = (runs: readonly object[]) => ({
  schema: "goppi.cost_score_records.v1",
  score: { name: "hidden_tests_passed", direction: "higher_is_better" },
  runs,
})

export const summarize = (...runs: readonly object[]) =>
  summarizeCostScore(parseCostScoreRecords(costScoreRecords(runs)))
