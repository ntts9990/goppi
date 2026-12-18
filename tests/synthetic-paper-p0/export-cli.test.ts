import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"

describe("synthetic P0 export command", () => {
  it("writes a complete exchange and separate expectations", () => {
    const output = mkdtempSync(join(tmpdir(), "goppi-synthetic-p0-"))
    try {
      execFileSync(process.execPath, [
        "--import",
        "tsx",
        resolve("scripts/export-synthetic-paper-p0.ts"),
        "--out-dir",
        output,
      ])
      const manifest = JSON.parse(readFileSync(join(output, "exchange", "manifest.json"), "utf8"))
      const cases = readFileSync(join(output, "exchange", "cases.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((row) => JSON.parse(row))
      const runs = readFileSync(join(output, "exchange", "runs.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((row) => JSON.parse(row))
      const expectations = readFileSync(join(output, "holdout", "expectations.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((row) => JSON.parse(row))
      expect(manifest).toMatchObject({
        schema: "goppi.synthetic_paper_p0.v1",
        synthetic_only: true,
        model_calls: 0,
        measurement_scope: "local_scripted_replay_only",
      })
      expect(manifest.counts).toMatchObject({
        planned_row_count: 60,
        complete_pair_denominator: 23,
        evidence_missing_denominator: 1,
        label_missing_denominator: 6,
        omitted_as_zero_count: 0,
      })
      const batchSamples = manifest.timing.baseline_batch_samples as {
        row_count: number
        raw_elapsed_ms: number
      }[]
      expect(batchSamples).toHaveLength(5)
      expect(
        batchSamples.every((sample) => sample.row_count === 600_000 && sample.raw_elapsed_ms > 0),
      ).toBe(true)
      expect(manifest.timing.baseline_aggregate.p95_batch_ms).toBe(
        Math.max(...batchSamples.map((sample) => sample.raw_elapsed_ms)),
      )
      expect(manifest.timing.timer_probe).toMatchObject({ read_count: 20_000, subtracted: false })
      expect(cases).toHaveLength(10)
      expect(runs).toHaveLength(60)
      expect(expectations).toHaveLength(10)
      expect(
        runs.filter((row) => row.score_status === "unscored").every((row) => row.score === null),
      ).toBe(true)
      expect(new Set(runs.map((row) => `${row.case_id}/${row.arm}/${row.repeat_index}`)).size).toBe(
        60,
      )
      expect(runs[0].evidence_ids[0]).toBe(cases[0].evidence[0].evidence_id)
    } finally {
      rmSync(output, { recursive: true, force: true })
    }
  })
})
