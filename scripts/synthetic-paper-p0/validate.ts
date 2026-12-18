import { performance } from "node:perf_hooks"
import type { SyntheticCase } from "./cases.js"
import type { Expectation } from "./expectations.js"
import { ARMS, REPEATS, type RunRow } from "./run.js"

export interface ScoredRow extends RunRow {
  score: 0 | 1 | null
  score_status: "scored" | "unscored"
  score_reason: string | null
}

export interface Validation {
  rows: ScoredRow[]
  planned_case_count: number
  planned_row_count: number
  planned_pair_count: number
  observed_row_count: number
  missing_row_count: number
  error_row_count: number
  not_run_row_count: number
  no_response_or_error_denominator: number
  evidence_missing_denominator: number
  label_missing_denominator: number
  observed_pair_denominator: number
  complete_pair_denominator: number
  omitted_as_zero_count: number
  validation_ms: number
}

export function validatePlan(
  cases: readonly SyntheticCase[],
  rows: readonly RunRow[],
  expectations: readonly Expectation[],
): Validation {
  const started = performance.now()
  const byId = new Map(cases.map((item) => [item.case_id, item]))
  const gold = new Map(expectations.map((item) => [item.case_id, item]))
  if (byId.size !== cases.length || gold.size !== cases.length)
    throw new Error("Case and expectation IDs must be unique and complete")
  for (const [id, item] of byId) {
    const expected = gold.get(id)
    if (!expected) throw new Error(`Missing expectation: ${id}`)
    if (expected.status === "available") {
      if (
        expected.evidence_ids.length === 0 ||
        expected.evidence_ids.some(
          (evidenceId) => !item.evidence.some((evidence) => evidence.evidence_id === evidenceId),
        )
      )
        throw new Error(`Invalid expectation evidence: ${id}`)
    } else if (
      expected.status !== "missing" ||
      expected.reason !== "label_missing" ||
      expected.response !== null ||
      expected.evidence_ids.length !== 0
    ) {
      throw new Error(`Invalid missing expectation: ${id}`)
    }
  }
  const keys = new Set<string>()
  const scored: ScoredRow[] = []
  for (const row of rows) {
    const item = byId.get(row.case_id)
    const expected = gold.get(row.case_id)
    if (
      !item ||
      !expected ||
      !ARMS.includes(row.arm) ||
      !Number.isInteger(row.repeat_index) ||
      row.repeat_index < 0 ||
      row.repeat_index >= REPEATS
    )
      throw new Error("Run row is outside the plan")
    const key = `${row.case_id}/${row.arm}/${row.repeat_index}`
    if (keys.has(key)) throw new Error(`Duplicate run row: ${key}`)
    keys.add(key)
    if (row.status === "observed") {
      if (
        row.response === null ||
        row.reason !== null ||
        row.evidence_ids.length === 0 ||
        new Set(row.evidence_ids).size !== row.evidence_ids.length ||
        row.evidence_ids.some(
          (id) => !item.evidence.some((evidence) => evidence.evidence_id === id),
        )
      )
        throw new Error(`Invalid observed row: ${key}`)
      if (expected.status === "missing") {
        scored.push({
          ...row,
          score: null,
          score_status: "unscored",
          score_reason: "label_missing",
        })
      } else {
        const score =
          row.response === expected.response && sameIds(row.evidence_ids, expected.evidence_ids)
            ? 1
            : 0
        scored.push({ ...row, score, score_status: "scored", score_reason: null })
      }
    } else {
      if (
        !["missing", "error", "not_run"].includes(row.status) ||
        row.response !== null ||
        row.evidence_ids.length !== 0 ||
        !row.reason
      )
        throw new Error(`Invalid incomplete row: ${key}`)
      scored.push({ ...row, score: null, score_status: "unscored", score_reason: row.reason })
    }
  }
  const plannedRowCount = cases.length * ARMS.length * REPEATS
  if (rows.length !== plannedRowCount)
    throw new Error(`Incomplete plan: ${rows.length}/${plannedRowCount}`)
  let observedPairCount = 0
  let completePairCount = 0
  for (const item of cases)
    for (let repeatIndex = 0; repeatIndex < REPEATS; repeatIndex++) {
      const pair = scored.filter(
        (row) => row.case_id === item.case_id && row.repeat_index === repeatIndex,
      )
      if (pair.every((row) => row.status === "observed")) observedPairCount++
      if (pair.every((row) => row.score_status === "scored")) completePairCount++
    }
  const missing = scored.filter((row) => row.status === "missing").length
  const error = scored.filter((row) => row.status === "error").length
  const notRun = scored.filter((row) => row.status === "not_run").length
  return {
    rows: scored,
    planned_case_count: cases.length,
    planned_row_count: plannedRowCount,
    planned_pair_count: cases.length * REPEATS,
    observed_row_count: scored.filter((row) => row.status === "observed").length,
    missing_row_count: missing,
    error_row_count: error,
    not_run_row_count: notRun,
    no_response_or_error_denominator:
      scored.filter((row) => row.reason === "no_response").length + error,
    evidence_missing_denominator: scored.filter((row) => row.reason === "evidence_missing").length,
    label_missing_denominator: scored.filter((row) => row.score_reason === "label_missing").length,
    observed_pair_denominator: observedPairCount,
    complete_pair_denominator: completePairCount,
    omitted_as_zero_count: scored.filter(
      (row) => row.score_status === "unscored" && row.score === 0,
    ).length,
    validation_ms: performance.now() - started,
  }
}

function sameIds(actual: readonly string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length &&
    new Set(actual).size === actual.length &&
    actual.every((id) => expected.includes(id))
  )
}
