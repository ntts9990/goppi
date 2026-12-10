/**
 * Renders the thirteen companion-test Docker-lane results as a presentation table
 * (roadmap D3). No product code is involved and no outcome is written by hand: the rows
 * come from a vitest JSON report of
 * `tests/integration/companion-test-verifier.test.ts`.
 *
 *   pnpm run verifier:negative-table --report <vitest-json-report>
 *   pnpm run verifier:negative-table --run
 *   GOPPI_CASES_FIXTURE=<fixture> pnpm run verifier:negative-table --run
 *
 * Produce the report the first form wants with:
 *
 *   GOPPI_DOCKER_TESTS=1 vitest run \
 *     tests/integration/companion-test-verifier.test.ts --maxWorkers=1 \
 *     --reporter=json --outputFile=<vitest-json-report>
 *
 * Without GOPPI_CASES_FIXTURE the lane builds a synthetic fixture; an explicit path is used as-is.
 * `--run` issues exactly that command itself. That difference matters and is printed in
 * the table: under `--run` the table is tied to a run this tool performed, while under
 * `--report` the file's origin is not something this tool can verify.
 *
 * Writes `verifier-negative-table.md` and `verifier-negative-table.json` under
 * `qa-evidence/verifier-negative-table/` (gitignored) unless `--out-dir` says otherwise.
 */

import { createHash } from "node:crypto"
import { mkdir, readFile, stat } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { writeSummaryPair } from "./run-summary-table/write.js"

import {
  assertCatalogMatchesSource,
  LANE_TEST_PATH,
  NegativeTableError,
} from "./verifier-negative-table/catalog.js"
import {
  createLaneCommand,
  describeLaneCommand,
  runLaneCommand,
} from "./verifier-negative-table/lane.js"
import {
  assertInternallyConsistent,
  buildTable,
  type LaneFile,
  laneFilePath,
  parseVitestJsonReport,
  type ReportOrigin,
  renderJson,
  renderMarkdown,
} from "./verifier-negative-table/table.js"

const DEFAULT_OUT_DIR = "qa-evidence/verifier-negative-table"
const MARKDOWN_NAME = "verifier-negative-table.md"
const JSON_NAME = "verifier-negative-table.json"
const RUN_REPORT_NAME = "lane-report.json"

try {
  const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
  const options = parseArguments(process.argv.slice(2))
  const outDirectory = resolve(repositoryRoot, options.outDirectory)
  await mkdir(outDirectory, { recursive: true })

  const resolved = await resolveReport({ repositoryRoot, outDirectory, options })
  const reportText = await readReport(resolved.reportPath)
  const origin: ReportOrigin =
    resolved.command === undefined
      ? { kind: "supplied", reportSha256: sha256(reportText) }
      : { kind: "self_run", command: resolved.command, reportSha256: sha256(reportText) }

  const report = parseVitestJsonReport(reportText, resolved.reportPath)
  assertInternallyConsistent(report, resolved.reportPath, Date.now())
  const laneFile = await readLaneFile(laneFilePath(report, resolved.reportPath))
  // The catalog must describe the file that was run, so it is checked against those bytes.
  assertCatalogMatchesSource(laneFile.source)

  const table = buildTable({
    report,
    reportPath: resolved.reportPath,
    generatedAt: new Date().toISOString(),
    origin,
    laneFile: { path: laneFile.path, sha256: laneFile.sha256 },
  })

  await writeSummaryPair(
    [join(outDirectory, MARKDOWN_NAME), renderMarkdown(table)],
    [join(outDirectory, JSON_NAME), renderJson(table)],
  )
  process.stdout.write(
    `${table.summary.total} rows: ${table.summary.controls} control, ${table.summary.noVerdict} no-verdict, ${table.summary.isolation} isolation\n` +
      `report origin: ${table.source.reportOrigin}\n` +
      `${join(outDirectory, MARKDOWN_NAME)}\n${join(outDirectory, JSON_NAME)}\n`,
  )
} catch (cause) {
  process.exitCode = 1
  process.stderr.write(
    `${cause instanceof NegativeTableError || cause instanceof Error ? cause.message : "verifier negative table export failed"}\n`,
  )
}

type Options = Readonly<{
  mode: "report" | "run"
  /** Set exactly when `mode` is `report`. */
  reportPath: string | undefined
  outDirectory: string
}>

function parseArguments(argv: readonly string[]): Options {
  let reportPath: string | undefined
  let outDirectory = DEFAULT_OUT_DIR
  let run = false
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === "--run") {
      if (run) throw new NegativeTableError("invalid arguments: --run given twice")
      run = true
      continue
    }
    if (flag !== "--report" && flag !== "--out-dir") {
      throw new NegativeTableError(
        `invalid arguments: expected --report <path>, --run or --out-dir <path>, got ${flag ?? "nothing"}`,
      )
    }
    const value = argv[index + 1]
    index += 1
    if (value === undefined || value.startsWith("--")) {
      throw new NegativeTableError(`invalid arguments: ${flag} needs a value`)
    }
    if (flag === "--report") {
      if (reportPath !== undefined)
        throw new NegativeTableError("invalid arguments: --report twice")
      reportPath = value
    } else {
      outDirectory = value
    }
  }
  if (run && reportPath !== undefined) {
    throw new NegativeTableError("invalid arguments: --run and --report are exclusive")
  }
  if (!run && reportPath === undefined) {
    throw new NegativeTableError(
      "invalid arguments: pass --report <vitest-json-report>, or --run to execute the Docker lane first",
    )
  }
  return { mode: run ? "run" : "report", reportPath, outDirectory }
}

/** The report to read, plus the lane command when this tool is the one that produced it. */
async function resolveReport(context: {
  readonly repositoryRoot: string
  readonly outDirectory: string
  readonly options: Options
}): Promise<Readonly<{ reportPath: string; command: string | undefined }>> {
  if (context.options.mode === "report") {
    const given = context.options.reportPath
    if (given === undefined) throw new NegativeTableError("unreachable: --report already checked")
    return {
      reportPath: isAbsolute(given) ? given : resolve(process.cwd(), given),
      command: undefined,
    }
  }
  const reportPath = join(context.outDirectory, RUN_REPORT_NAME)
  const command = createLaneCommand({
    repositoryRoot: context.repositoryRoot,
    reportPath,
    fixturePath: Reflect.get(process.env, "GOPPI_CASES_FIXTURE"),
    nodeExecutable: process.execPath,
  })
  await runLaneCommand(command, { cwd: context.repositoryRoot })
  return { reportPath, command: describeLaneCommand(command) }
}

async function readReport(reportPath: string): Promise<string> {
  try {
    return await readFile(reportPath, "utf8")
  } catch {
    throw new NegativeTableError(
      `cannot read ${reportPath}; run the lane with --reporter=json --outputFile=<path> first`,
    )
  }
}

/**
 * Reads the lane file at the path the report names. A report that points at a path which
 * is not a readable file describes a run that cannot have happened as reported.
 */
async function readLaneFile(path: string): Promise<LaneFile & Readonly<{ source: string }>> {
  const stats = await stat(path).catch(() => undefined)
  if (stats === undefined || !stats.isFile()) {
    throw new NegativeTableError(
      `the report names ${path} as ${LANE_TEST_PATH}, but no such file exists here`,
    )
  }
  const source = await readFile(path, "utf8")
  return { path, sha256: sha256(source), source }
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}
