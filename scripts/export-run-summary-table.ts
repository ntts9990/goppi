/**
 * Renders one completed local run as a human-readable summary table (roadmap D4): the
 * sealed plan digest, the runner and verifier image digests, the harness digests, the
 * declared policy values, per-case results, missing units with their reasons, endpoint
 * failures and cost, in one place.
 *
 *   pnpm run report:summary-table --run <safe-alias> [--project <dir>] [--out-dir <dir>]
 *
 * Why a separate script rather than more `--human` output. `goppi report --human` prints
 * the sealed review report, whose payload deliberately carries only what the report
 * contract seals. Half of what a presentation slide needs — the plan and image digests,
 * the declared policy values, per-case verdicts — is not in that payload but in the plan,
 * the execution attestation and the verifier evidence bundles. Putting it into the report
 * markdown would make a digest-bound artifact render material it does not seal, and would
 * change the `goppi.local_run_view.*` JSON that other callers read. This tool reads the
 * same artifacts through the same loaders and writes a presentation file instead, so no
 * product contract moves.
 *
 * Writes `run-summary-<alias>.md` and `run-summary-<alias>.json` under
 * `qa-evidence/run-summary-table/` (gitignored) unless `--out-dir` says otherwise. It
 * never writes inside the project it reads.
 *
 * Output ordering exists for one reason: a refusal must leave nothing behind that reads
 * like a result. The names are deterministic, so any earlier table for this alias is
 * removed before the run is loaded — otherwise a presenter who misses the non-zero exit
 * opens yesterday's complete-looking table for a run this command just refused. The
 * directory itself is created only once the run has loaded, and both files are written to
 * exclusive temporary files and renamed individually. Handled write/rename errors remove
 * this invocation's outputs. This is not a multi-file transaction: process death can leave
 * a partial pair; rerun the export to regenerate it. No success is printed before both finish.
 * Run one exporter at a time per output alias; flat presentation files have no multi-writer protocol.
 */

import { mkdir, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { RunSummaryError } from "./run-summary-table/errors.js"
import { loadRunSummarySource } from "./run-summary-table/load.js"
import { assertOutsideProject, parseArguments } from "./run-summary-table/options.js"
import { buildRunSummaryTable, renderJson, renderMarkdown } from "./run-summary-table/table.js"
import { writeSummaryPair } from "./run-summary-table/write.js"

try {
  const options = parseArguments(process.argv.slice(2))
  const projectRoot = resolve(process.cwd(), options.projectRoot)
  const outDirectory = resolve(process.cwd(), options.outDirectory)
  await assertOutsideProject(outDirectory, projectRoot)
  const markdownPath = join(outDirectory, `run-summary-${options.alias}.md`)
  const jsonPath = join(outDirectory, `run-summary-${options.alias}.json`)
  await rm(markdownPath, { force: true })
  await rm(jsonPath, { force: true })

  const source = await loadRunSummarySource({
    projectRoot,
    alias: options.alias,
    generatedAt: new Date().toISOString(),
  })
  const table = buildRunSummaryTable(source)
  await mkdir(outDirectory, { recursive: true })
  await writeSummaryPair([markdownPath, renderMarkdown(table)], [jsonPath, renderJson(table)])
  process.stdout.write(
    `${table.source.alias}: ${table.verdict.classification} (human_review ${table.verdict.humanReview})\n` +
      `cases: ${
        table.cases.status === "measured" ? `${table.cases.value.length} sealed` : "not measured"
      }; attempts observed: ${table.attempts.rows.length}\n` +
      `${markdownPath}\n${jsonPath}\n`,
  )
} catch (cause) {
  process.exitCode = 1
  process.stderr.write(
    `${cause instanceof RunSummaryError || cause instanceof Error ? cause.message : "run summary table export failed"}\n`,
  )
}
