import { mkdir, readdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { CASES } from "./synthetic-paper-p0/cases.js"
import { EXPECTATIONS } from "./synthetic-paper-p0/expectations.js"
import { benchmarkBaseline, runPlan } from "./synthetic-paper-p0/run.js"
import { validatePlan } from "./synthetic-paper-p0/validate.js"

function jsonl(rows: readonly unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`
}

async function main(args: readonly string[]): Promise<void> {
  if (args.length !== 2 || args[0] !== "--out-dir" || !args[1])
    throw new Error(
      "Usage: pnpm exec tsx scripts/export-synthetic-paper-p0.ts --out-dir <empty-directory>",
    )
  const outDir = resolve(args[1])
  await mkdir(outDir, { recursive: true })
  if ((await readdir(outDir)).length !== 0) throw new Error("Output directory must be empty")
  const executionStart = performance.now()
  const rows = runPlan()
  const executionMs = performance.now() - executionStart
  const validated = validatePlan(CASES, rows, EXPECTATIONS)
  const benchmarkStart = performance.now()
  const benchmark = benchmarkBaseline()
  const benchmarkMs = performance.now() - benchmarkStart
  const exportStart = performance.now()
  await mkdir(join(outDir, "exchange"))
  await mkdir(join(outDir, "holdout"))
  await writeFile(join(outDir, "exchange", "cases.jsonl"), jsonl(CASES))
  await writeFile(join(outDir, "exchange", "runs.jsonl"), jsonl(validated.rows))
  await writeFile(join(outDir, "holdout", "expectations.jsonl"), jsonl(EXPECTATIONS))
  const exportMs = performance.now() - exportStart
  const { rows: _rows, validation_ms: validationMs, ...counts } = validated
  const manifest = {
    schema: "goppi.synthetic_paper_p0.v1",
    synthetic_only: true,
    model_calls: 0,
    measurement_scope: "local_scripted_replay_only",
    path_root: "export_directory",
    repeat_count: 3,
    paths: {
      cases: "exchange/cases.jsonl",
      runs: "exchange/runs.jsonl",
      expectations: "holdout/expectations.jsonl",
    },
    counts,
    timing: {
      execution_ms: executionMs,
      validation_ms: validationMs,
      baseline_benchmark_ms: benchmarkMs,
      export_ms_excluding_manifest: exportMs,
      ...benchmark,
    },
  }
  await writeFile(
    join(outDir, "exchange", "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  )
  process.stdout.write(`${join(outDir, "exchange", "manifest.json")}\n`)
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
