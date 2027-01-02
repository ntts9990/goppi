import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { isDirectRun } from "./direct-run.mjs"

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
const usage =
  "Usage: node scripts/check-vitest-shards.mjs <blob-report-directory> <merged-json-report>"
const SHARD_REPORT = /^blob-([1-9][0-9]*)-([1-9][0-9]*)\.json$/u
const MISSING_REPORT_ADVICE =
  "a missing report may have expired or may not have been uploaded; in CI, re-run all jobs, not only the failed jobs"

/**
 * The product test files: what `vitest list` collects from the arguments that `test:vitest` gives
 * `vitest run`. CI shards run `test:vitest` and the local full gate runs it through
 * `test:vitest:timed`, so both answer to that one script.
 */
export function productTestFiles(root = repositoryRoot) {
  const script = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts?.[
    "test:vitest"
  ]
  const command = /^vitest run((?: .*)?)$/u.exec(script ?? "")
  if (command === null) throw new Error("test:vitest must stay `vitest run [arguments]`")
  const scratch = mkdtempSync(join(tmpdir(), "goppi-vitest-files-"))
  try {
    const output = join(scratch, "files.json")
    execFileSync(
      "sh",
      ["-c", `exec vitest list --filesOnly --json="$GOPPI_VITEST_FILES"${command[1]}`],
      {
        cwd: root,
        env: {
          ...process.env,
          GOPPI_VITEST_FILES: output,
          PATH: `${join(root, "node_modules/.bin")}:${process.env.PATH ?? ""}`,
        },
        stdio: ["ignore", "ignore", "inherit"],
      },
    )
    return JSON.parse(readFileSync(output, "utf8"))
      .map((entry) => repositoryPath(root, entry.file))
      .sort()
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** The `i/N` in each shard report's name. */
function shardsOf(reports) {
  return reports.flatMap((name) => {
    const shard = SHARD_REPORT.exec(name)
    return shard === null ? [] : [{ index: Number(shard[1]), count: Number(shard[2]) }]
  })
}

/** The shards of one `i/N` set that have no report, and what to do; empty if none is missing. */
export function missingShardProblems(reports) {
  const shards = shardsOf(reports)
  const counts = new Set(shards.map((shard) => shard.count))
  if (counts.size === 0) return ["no shard reports", MISSING_REPORT_ADVICE]
  if (counts.size > 1) return []
  const [count] = counts
  const indexes = new Set(shards.map((shard) => shard.index))
  const problems = []
  for (let index = 1; index <= count; index++)
    if (!indexes.has(index)) problems.push(`missing shard ${index}/${count}`)
  return problems.length === 0 ? [] : [...problems, MISSING_REPORT_ADVICE]
}

/**
 * Everything wrong with one merged shard run: shard reports that do not form one complete `i/N`
 * set, an empty merged report, and product test files that did not run, ran more than once, or
 * are not product tests. When a shard is missing, only the problems of the shard reports are
 * listed, because the merged report lacks that shard's files too.
 */
export function shardRunProblems({ expected, reported, reports }) {
  const problems = reports
    .filter((name) => !SHARD_REPORT.test(name))
    .map((name) => `not a shard report: ${name}`)
  const shards = shardsOf(reports)
  const counts = new Set(shards.map((shard) => shard.count))
  if (counts.size > 1)
    problems.push(`shard reports disagree on N: ${[...counts].sort().join(", ")}`)
  else
    for (const { index, count } of shards)
      if (index > count) problems.push(`shard ${index}/${count} out of range`)
  const missing = missingShardProblems(reports)
  if (missing.length > 0) return [...problems, ...missing]
  // Vitest 4.1.11 merges shard reports into an empty report when it runs from another checkout
  // path than the shards did; listing every product test file as not run would hide that.
  if (reported.length === 0) {
    problems.push(
      "the merged report lists no test files, as when the merge runs from another checkout path than the shards",
    )
    return problems
  }
  const runs = new Map()
  for (const file of reported) runs.set(file, (runs.get(file) ?? 0) + 1)
  const products = new Set(expected)
  for (const file of expected) if (!runs.has(file)) problems.push(`not run: ${file}`)
  for (const [file, times] of runs) {
    if (!products.has(file)) problems.push(`not a product test file: ${file}`)
    // Vitest 4.1.11 merges shard reports by concatenating their files (readBlobs in
    // reporters/blob.ts), so a file two shards ran appears twice. Recheck when upgrading Vitest.
    if (times > 1) problems.push(`ran ${times} times: ${file}`)
  }
  return problems
}

function repositoryPath(root, file) {
  return relative(root, file).split(sep).join("/")
}

if (isDirectRun(import.meta)) {
  const [reportDirectory, mergedReport, ...rest] = process.argv.slice(2)
  if (reportDirectory === undefined || mergedReport === undefined || rest.length > 0) {
    console.error(usage)
    process.exit(2)
  }
  // Without any report the download leaves no directory, and the merge writes no merged report.
  const reports = existsSync(reportDirectory) ? readdirSync(reportDirectory).sort() : []
  const complete = missingShardProblems(reports).length === 0
  const expected = complete ? productTestFiles() : []
  const reported = complete
    ? JSON.parse(readFileSync(mergedReport, "utf8")).testResults.map((result) =>
        repositoryPath(repositoryRoot, result.name),
      )
    : []
  const problems = shardRunProblems({ expected, reported, reports })
  if (problems.length === 0)
    console.log(
      `goppi: ${reports.length} shards ran each of the ${expected.length} product test files once`,
    )
  for (const problem of problems) console.error(`goppi: ${problem}`)
  if (problems.length > 0) process.exitCode = 1
}
