import { type FrictionCounts, measureFriction } from "./architecture-metrics/history.js"
import { renderMetricsTable } from "./architecture-metrics/markdown.js"
import { parseMetricsOptions, usage } from "./architecture-metrics/options.js"
import { collectArchitectureMetrics, repositoryRoot } from "./architecture-metrics/report.js"

const options = parseMetricsOptions(process.argv.slice(2))
if ("usageError" in options) {
  process.stderr.write(`${options.usageError}\n${usage}\n`)
  process.exitCode = 2
} else if (options.mode === "friction") {
  let counts: FrictionCounts | undefined
  try {
    counts = measureFriction(repositoryRoot, options.range)
  } catch (error) {
    // Git has printed why it cannot diff the range; anything else is a defect here.
    if (!(error instanceof Error && "status" in error)) throw error
  }
  if (counts === undefined) {
    process.stderr.write(`--friction cannot diff ${options.range}\n${usage}\n`)
    process.exitCode = 2
  } else {
    // The author replaces each not_measured with what they measured.
    const keys = { ...counts, files_read_at_least: "not_measured", effect_record: "not_measured" }
    const pairs = Object.entries(keys).map(([key, value]) => `${key}=${value}`)
    process.stdout.write(`Friction: ${pairs.join("; ")}\n`)
  }
} else {
  const report = await collectArchitectureMetrics(options.sourceRoot)
  // A repository whose definitions no longer name its tree has no trustworthy numbers to print.
  // Another tree (--source-root) may predate a definition; its report lists the drift instead.
  if (report.scope === "repository" && report.definition_drift.length > 0) {
    const lines = report.definition_drift.map(
      ({ definition, expected, actual }) =>
        `- definitions.${definition}: expected ${expected}, found ${actual}`,
    )
    process.stderr.write(
      `ARCHITECTURE_METRICS_DEFINITION_DRIFT: these definitions (scripts/architecture-metrics/definitions.ts) no longer name the source tree\n${lines.join("\n")}\n`,
    )
    process.exitCode = 1
  } else
    process.stdout.write(
      options.mode === "markdown"
        ? renderMetricsTable(report)
        : `${JSON.stringify(report, null, 2)}\n`,
    )
}
