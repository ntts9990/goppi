import { describe, expect, it } from "vitest"
import { CASES } from "../../scripts/synthetic-paper-p0/cases.js"
import { EXPECTATIONS } from "../../scripts/synthetic-paper-p0/expectations.js"
import { benchmarkBaseline, runPlan } from "../../scripts/synthetic-paper-p0/run.js"
import { validatePlan } from "../../scripts/synthetic-paper-p0/validate.js"

describe("synthetic paper P0 exchange", () => {
  it("keeps each planned case, arm and repeat with separate omission reasons", () => {
    const result = validatePlan(CASES, runPlan(), EXPECTATIONS)
    expect(CASES.map((item) => item.kind)).toEqual([
      "connection",
      "connection",
      "direct",
      "multi_link",
      "broken_link",
      "near_miss",
      "permission",
      "korean_variant",
      "policy_change",
      "label_missing",
    ])
    expect(result).toMatchObject({
      planned_case_count: 10,
      planned_row_count: 60,
      planned_pair_count: 30,
      observed_row_count: 56,
      missing_row_count: 2,
      error_row_count: 1,
      not_run_row_count: 1,
      no_response_or_error_denominator: 2,
      evidence_missing_denominator: 1,
      label_missing_denominator: 6,
      observed_pair_denominator: 26,
      complete_pair_denominator: 23,
      omitted_as_zero_count: 0,
    })
    expect(result.rows.filter((row) => row.score_status === "unscored")).toHaveLength(10)
    expect(
      result.rows
        .filter((row) => row.score_status === "unscored")
        .every((row) => row.score === null),
    ).toBe(true)
    expect(result.rows.find((row) => row.reason === "evidence_missing")).toMatchObject({
      status: "missing",
      score_status: "unscored",
      score_reason: "evidence_missing",
      score: null,
    })
    expect(result.rows.find((row) => row.reason === "planned_not_started")).toMatchObject({
      status: "not_run",
      score_status: "unscored",
      score: null,
    })
    expect(result.rows.filter((row) => row.score_reason === "label_missing")).toHaveLength(6)
    expect(
      result.rows
        .filter((row) => row.score_reason === "label_missing")
        .every((row) => row.status === "observed" && row.response === "MOSS" && row.score === null),
    ).toBe(true)
    expect(
      result.rows.find(
        (row) => row.case_id === "syn-multi-01" && row.arm === "baseline" && row.repeat_index === 0,
      )?.score,
    ).toBe(0)
    expect(
      result.rows.find(
        (row) =>
          row.case_id === "syn-multi-01" && row.arm === "candidate" && row.repeat_index === 0,
      )?.score,
    ).toBe(1)
    expect(
      result.rows.find(
        (row) =>
          row.case_id === "syn-broken-01" && row.arm === "baseline" && row.repeat_index === 0,
      ),
    ).toMatchObject({ status: "observed", score_status: "scored", score_reason: null, score: 0 })
  })

  it("does not put held-out labels in case inputs and rejects a missing planned row", () => {
    expect(JSON.stringify(CASES)).not.toContain("expected_response")
    expect(EXPECTATIONS.find((item) => item.case_id === "syn-label-gap-01")).toMatchObject({
      status: "missing",
      reason: "label_missing",
      response: null,
      evidence_ids: [],
    })
    const rows = runPlan()
    expect(() => validatePlan(CASES, rows.slice(1), EXPECTATIONS)).toThrow("Incomplete plan")
  })

  it("rejects duplicate IDs and evidence outside the case", () => {
    const rows = runPlan()
    const first = rows[0]
    const second = rows[1]
    if (!first || !second) throw new Error("Synthetic rows are missing")
    expect(() => validatePlan(CASES, [...rows.slice(1), second], EXPECTATIONS)).toThrow(
      "Duplicate run row",
    )
    const changed = [{ ...first, evidence_ids: ["ev-other"] }, ...rows.slice(1)]
    expect(() => validatePlan(CASES, changed, EXPECTATIONS)).toThrow("Invalid observed row")
    expect(() =>
      validatePlan(CASES, [{ ...first, evidence_ids: [] }, ...rows.slice(1)], EXPECTATIONS),
    ).toThrow("Invalid observed row")
    expect(() => validatePlan(CASES, rows, EXPECTATIONS.slice(1))).toThrow()
  })

  it("measures repeated baseline throughput and p95 from real elapsed time", () => {
    const benchmark = benchmarkBaseline(CASES, 3, 5_000)
    const samples = benchmark.baseline_batch_samples
    expect(samples).toHaveLength(3)
    expect(benchmark.timer_probe).toMatchObject({ read_count: 20_000, subtracted: false })
    expect(benchmark.timer_probe.raw_elapsed_ms).toBeGreaterThan(0)
    for (const sample of samples) {
      expect(sample.row_count).toBe(150_000)
      expect(sample.throughput_rows_per_second).toBeGreaterThan(0)
      expect(sample.raw_elapsed_ms).toBeGreaterThan(0)
      expect(sample.throughput_rows_per_second).toBeCloseTo(
        (sample.row_count * 1000) / sample.raw_elapsed_ms,
      )
    }
    expect(new Set(samples.map((sample) => sample.checksum)).size).toBe(1)
    const totalMs = samples.reduce((total, sample) => total + sample.raw_elapsed_ms, 0)
    expect(benchmark.baseline_aggregate).toMatchObject({
      row_count_total: 450_000,
      p95_method: "nearest_rank",
      p95_batch_ms: Math.max(...samples.map((sample) => sample.raw_elapsed_ms)),
    })
    expect(benchmark.baseline_aggregate.raw_elapsed_ms_total).toBe(totalMs)
    expect(benchmark.baseline_aggregate.throughput_rows_per_second).toBeCloseTo(
      (450_000 * 1000) / totalMs,
    )
  })
})
