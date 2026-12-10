import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
const usage =
  "Usage: node scripts/check-vitest-shards.mjs <blob-report-directory> <merged-json-report>"
const SHARD_REPORT = /^blob-([1-9][0-9]*)-([1-9][0-9]*)\.json$/u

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

/**
 * Everything wrong with one merged shard run: shard reports that do not form one complete `i/N`
 * set, an empty merged report, and product test files that did not run, ran more than once, or
 * are not product tests.
 */
export function shardRunProblems({ expected, reported, reports }) {
  const problems = []
  const counts = new Set()
  const indexes = new Set()
  for (const name of reports) {
    const shard = SHARD_REPORT.exec(name)
    if (shard === null) problems.push(`not a shard report: ${name}`)
    else {
      indexes.add(Number(shard[1]))
      counts.add(Number(shard[2]))
    }
  }
  if (counts.size === 0) problems.push("no shard reports")
  if (counts.size > 1)
    problems.push(`shard reports disagree on N: ${[...counts].sort().join(", ")}`)
  if (counts.size === 1) {
    const [count] = counts
    for (let index = 1; index <= count; index++)
      if (!indexes.has(index)) problems.push(`missing shard ${index}/${count}`)
    for (const index of indexes)
      if (index > count) problems.push(`shard ${index}/${count} out of range`)
  }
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

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [reportDirectory, mergedReport, ...rest] = process.argv.slice(2)
  if (reportDirectory === undefined || mergedReport === undefined || rest.length > 0) {
    console.error(usage)
    process.exit(2)
  }
  const expected = productTestFiles()
  const reports = readdirSync(reportDirectory).sort()
  const problems = shardRunProblems({
    expected,
    reported: JSON.parse(readFileSync(mergedReport, "utf8")).testResults.map((result) =>
      repositoryPath(repositoryRoot, result.name),
    ),
    reports,
  })
  if (problems.length > 0) {
    for (const problem of problems) console.error(`goppi: ${problem}`)
    process.exitCode = 1
  } else {
    console.log(
      `goppi: ${reports.length} shards ran each of the ${expected.length} product test files once`,
    )
  }
}
