import { performance } from "node:perf_hooks"
import { type Arm, CASES, type RunStatus, type SyntheticCase } from "./cases.js"

export const ARMS: readonly Arm[] = ["baseline", "candidate"]
export const REPEATS = 3

export interface RunRow {
  case_id: string
  arm: Arm
  repeat_index: number
  status: RunStatus
  response: string | null
  evidence_ids: readonly string[]
  reason: string | null
  execution_ms: number
}

const scripted: Readonly<
  Record<string, Readonly<Record<Arm, { response: string; evidence_ids: readonly string[] }>>>
> = {
  "syn-link-01": {
    baseline: { response: "LIME", evidence_ids: ["ev-link-01"] },
    candidate: { response: "LIME", evidence_ids: ["ev-link-01"] },
  },
  "syn-link-02": {
    baseline: { response: "Mira", evidence_ids: ["ev-link-02"] },
    candidate: { response: "Mira", evidence_ids: ["ev-link-02"] },
  },
  "syn-direct-01": {
    baseline: { response: "north", evidence_ids: ["ev-direct-01"] },
    candidate: { response: "north", evidence_ids: ["ev-direct-01"] },
  },
  "syn-multi-01": {
    baseline: { response: "blue", evidence_ids: ["ev-multi-01b"] },
    candidate: { response: "blue", evidence_ids: ["ev-multi-01a", "ev-multi-01b"] },
  },
  "syn-broken-01": {
    baseline: { response: "blue", evidence_ids: ["ev-broken-01"] },
    candidate: { response: "unknown", evidence_ids: ["ev-broken-01"] },
  },
  "syn-distractor-01": {
    baseline: { response: "PEAR", evidence_ids: ["ev-distractor-01a"] },
    candidate: { response: "PLUM", evidence_ids: ["ev-distractor-01b"] },
  },
  "syn-access-01": {
    baseline: { response: "unavailable", evidence_ids: ["ev-access-01"] },
    candidate: { response: "unavailable", evidence_ids: ["ev-access-01"] },
  },
  "syn-ko-01": {
    baseline: { response: "미라", evidence_ids: ["ev-ko-01"] },
    candidate: { response: "미라", evidence_ids: ["ev-ko-01"] },
  },
  "syn-policy-01": {
    baseline: { response: "4", evidence_ids: ["ev-policy-01a"] },
    candidate: { response: "6", evidence_ids: ["ev-policy-01b"] },
  },
  "syn-label-gap-01": {
    baseline: { response: "MOSS", evidence_ids: ["ev-label-gap-01"] },
    candidate: { response: "MOSS", evidence_ids: ["ev-label-gap-01"] },
  },
}

function scriptedOutcome(
  caseId: string,
  arm: Arm,
  repeatIndex: number,
): Omit<RunRow, "case_id" | "arm" | "repeat_index" | "execution_ms"> {
  if (caseId === "syn-direct-01" && arm === "baseline" && repeatIndex === 1)
    return { status: "missing", response: null, evidence_ids: [], reason: "no_response" }
  if (caseId === "syn-direct-01" && arm === "candidate" && repeatIndex === 2)
    return { status: "missing", response: null, evidence_ids: [], reason: "evidence_missing" }
  if (caseId === "syn-multi-01" && arm === "candidate" && repeatIndex === 2)
    return { status: "error", response: null, evidence_ids: [], reason: "synthetic_endpoint_error" }
  if (caseId === "syn-distractor-01" && arm === "baseline" && repeatIndex === 2)
    return { status: "not_run", response: null, evidence_ids: [], reason: "planned_not_started" }
  const selected = scripted[caseId]?.[arm]
  if (!selected) throw new Error(`No synthetic script for ${caseId}/${arm}`)
  return {
    status: "observed",
    response: selected.response,
    evidence_ids: selected.evidence_ids,
    reason: null,
  }
}

export function runPlan(cases: readonly SyntheticCase[] = CASES): RunRow[] {
  const rows: RunRow[] = []
  for (const item of cases)
    for (const arm of ARMS)
      for (let repeatIndex = 0; repeatIndex < REPEATS; repeatIndex++) {
        const start = performance.now()
        const outcome = scriptedOutcome(item.case_id, arm, repeatIndex)
        rows.push({
          case_id: item.case_id,
          arm,
          repeat_index: repeatIndex,
          ...outcome,
          execution_ms: performance.now() - start,
        })
      }
  return rows
}

function percentile95(values: readonly number[]): number {
  if (values.length === 0) throw new Error("Cannot measure an empty sample")
  const ordered = [...values].sort((a, b) => a - b)
  return ordered[Math.ceil(ordered.length * 0.95) - 1] ?? 0
}

export interface BenchmarkSample {
  sample_index: number
  iterations: number
  row_count: number
  raw_elapsed_ms: number
  throughput_rows_per_second: number
  checksum: number
}

export interface BaselineBenchmark {
  baseline_batch_samples: BenchmarkSample[]
  baseline_aggregate: {
    row_count_total: number
    raw_elapsed_ms_total: number
    throughput_rows_per_second: number
    p95_batch_ms: number
    p95_method: "nearest_rank"
  }
  timer_probe: {
    read_count: number
    raw_elapsed_ms: number
    subtracted: false
  }
}

export function benchmarkBaseline(
  cases: readonly SyntheticCase[] = CASES,
  samples = 5,
  iterations = 20_000,
): BaselineBenchmark {
  if (
    cases.length === 0 ||
    samples < 2 ||
    iterations < 1 ||
    !Number.isInteger(samples) ||
    !Number.isInteger(iterations)
  )
    throw new Error("Benchmark needs cases, at least two samples, and one iteration")
  const timerReadCount = 20_000
  let probeChecksum = 0
  const probeStart = performance.now()
  for (let index = 0; index < timerReadCount; index++) probeChecksum += performance.now()
  const probeElapsedMs = performance.now() - probeStart
  if (!Number.isFinite(probeChecksum)) throw new Error("Timer probe failed")
  const result: BenchmarkSample[] = []
  for (let sampleIndex = 0; sampleIndex < samples; sampleIndex++) {
    let checksum = 0
    const sampleStart = performance.now()
    for (let iteration = 0; iteration < iterations; iteration++)
      for (const item of cases)
        for (let repeatIndex = 0; repeatIndex < REPEATS; repeatIndex++) {
          const outcome = scriptedOutcome(item.case_id, "baseline", repeatIndex)
          checksum += outcome.response?.length ?? outcome.reason?.length ?? 0
        }
    const elapsedMs = performance.now() - sampleStart
    const rowCount = iterations * cases.length * REPEATS
    result.push({
      sample_index: sampleIndex,
      iterations,
      row_count: rowCount,
      raw_elapsed_ms: elapsedMs,
      throughput_rows_per_second: (rowCount * 1000) / elapsedMs,
      checksum,
    })
  }
  const rowCountTotal = result.reduce((total, sample) => total + sample.row_count, 0)
  const elapsedMsTotal = result.reduce((total, sample) => total + sample.raw_elapsed_ms, 0)
  return {
    baseline_batch_samples: result,
    baseline_aggregate: {
      row_count_total: rowCountTotal,
      raw_elapsed_ms_total: elapsedMsTotal,
      throughput_rows_per_second: (rowCountTotal * 1000) / elapsedMsTotal,
      p95_batch_ms: percentile95(result.map((sample) => sample.raw_elapsed_ms)),
      p95_method: "nearest_rank",
    },
    timer_probe: { read_count: timerReadCount, raw_elapsed_ms: probeElapsedMs, subtracted: false },
  }
}
