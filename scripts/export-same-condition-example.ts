/**
 * Produces the "same-condition retest" worked example (roadmap D5): two shipped synthetic
 * scenarios driven end to end under one set of declared criteria, each rendered with the D4
 * summary table, plus a page that puts them side by side in the order a presenter needs —
 * same conditions, criteria, candidate, verdict.
 *
 *   pnpm run demo:same-condition [--out-dir <dir>]
 *
 * There is no new product feature here. Both scenarios already ship (`goppi init example
 * --scenario ...`) and already pass in the packaged Docker acceptance lane; this tool runs
 * them, renders each one by calling D4's own loader and renderer modules
 * (`scripts/run-summary-table/`) — the same code path, and the same output surface, that
 * `pnpm run report:summary-table` gives an auditor for a real run — and writes the page that
 * relates the two.
 *
 * Why one of the two plans is resealed. Only the `policy-better` example ships a v2
 * measurement policy, which is the one that declares a primary metric and a minimum
 * meaningful improvement; `worse` ships policy v1, which declares neither. A page about a
 * same-condition retest cannot show two runs under different criteria, so the second
 * scenario's plan is sealed with the first scenario's own generated policy. The value is
 * copied from the first project's authoring file, never written here, and the page prints
 * both runs' sealed policy digests so a reader can see they are the same digest.
 *
 * Docker is required and no model is called. The sealed plans pin the runner and the
 * verifier to image digests and `goppi cycle` builds a Docker executor for every stage it
 * executes, so there is no credential-free, Docker-free way to produce a real run; the
 * product's non-Docker paths are test doubles that supply stage results rather than produce
 * them. The runner profile is `deterministic_node_conformance`: pinned Node, no network, no
 * credential environment names, and the export's command service refuses to resolve a
 * credential at all.
 *
 * Writes `same-condition-example.md` and `same-condition-example.json`, the two D4 tables,
 * and the two demo projects under `qa-evidence/same-condition-example/` (gitignored) unless
 * `--out-dir` says otherwise. Output ordering follows the D4 rule: a refusal must leave
 * nothing behind that reads like a result, so the page and both tables are removed before
 * anything runs and are written only once every value is in hand.
 *
 * The directory must be absent, empty, or one this tool already produced; it never empties
 * somebody else's. Ownership is claimed by `.same-condition-in-progress` while the export
 * runs and by `same-condition-example.json` once it finishes, so a run interrupted halfway —
 * a dropped link, a stopped daemon — leaves a directory the next attempt still recognises as
 * its own. Run against a directory it produced, both cycles replay from their stored results:
 * the same values in seconds, with no new container. Delete the directory to execute the
 * containers again.
 */

import { mkdir, rename, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"

import { loadRunSummarySource } from "./run-summary-table/load.js"
import {
  buildRunSummaryTable,
  renderJson as renderSummaryJson,
  renderMarkdown as renderSummaryMarkdown,
} from "./run-summary-table/table.js"
import { SameConditionError } from "./same-condition-example/errors.js"
import {
  assertOwnedOutDirectory,
  IN_PROGRESS_NAME,
  MARKER_NAME,
  parseArguments,
} from "./same-condition-example/options.js"
import {
  buildSameConditionPage,
  renderJson,
  renderMarkdown,
  type SameConditionRunInput,
} from "./same-condition-example/page.js"
import {
  driveScenario,
  EXPORT_APPROVAL,
  type ScenarioRequest,
  type ScenarioRun,
} from "./same-condition-example/scenario.js"

/**
 * `policy-better` runs first because it is the scenario whose shipped plan declares the v2
 * criteria the second run is then sealed with.
 */
const SCENARIOS = ["policy-better", "worse"] as const
const RUN_ALIAS = "same-condition-1"
const PAGE_NAME = "same-condition-example.md"

try {
  const options = parseArguments(process.argv.slice(2))
  const outDirectory = resolve(process.cwd(), options.outDirectory)
  await assertOwnedOutDirectory(outDirectory)

  const pageMarkdownPath = join(outDirectory, PAGE_NAME)
  const pageJsonPath = join(outDirectory, MARKER_NAME)
  const summaryPaths = SCENARIOS.flatMap((scenario) => [
    join(outDirectory, `run-summary-${scenario}.md`),
    join(outDirectory, `run-summary-${scenario}.json`),
  ])
  // Claimed before the finished marker is removed, and removed only once the set is written.
  // Without it an interrupted run leaves a directory with no marker in it, which the next
  // attempt then refuses as somebody else's — the export bricking its own output.
  await mkdir(outDirectory, { recursive: true })
  await writeFile(join(outDirectory, IN_PROGRESS_NAME), `${new Date().toISOString()}\n`, "utf8")
  await Promise.all(
    [pageMarkdownPath, pageJsonPath, ...summaryPaths].map((path) => rm(path, { force: true })),
  )

  const runs: SameConditionRunInput[] = []
  let policyOrigin: ScenarioRequest["declaredPolicy"]
  for (const scenario of SCENARIOS) {
    const projectRoot = join(outDirectory, "projects", scenario)
    await mkdir(projectRoot, { recursive: true })
    const record: ScenarioRun = await driveScenario({
      scenario,
      projectRoot,
      alias: RUN_ALIAS,
      ...(policyOrigin === undefined ? {} : { declaredPolicy: policyOrigin }),
    })
    // The first scenario's own sealed policy becomes the declared criteria of the second,
    // carrying the file it was read from so the page can print the substitution rather than
    // leave the two runs looking as though both scenarios ship those criteria.
    if (policyOrigin === undefined && record.policySource.kind === "own") {
      policyOrigin = {
        value: record.declaredPolicy,
        fromScenario: scenario,
        fromPath: record.policySource.path,
      }
    }
    const source = await loadRunSummarySource({
      projectRoot,
      alias: record.alias,
      generatedAt: new Date().toISOString(),
    })
    runs.push({
      record,
      source,
      table: buildRunSummaryTable(source),
      summaryPath: `run-summary-${scenario}.md`,
    })
  }

  const page = buildSameConditionPage({
    generatedAt: new Date().toISOString(),
    runs,
    approval: EXPORT_APPROVAL,
  })
  await writePair(
    ...runs.flatMap(
      (run) =>
        [
          [join(outDirectory, run.summaryPath), renderSummaryMarkdown(run.table)],
          [
            join(outDirectory, `run-summary-${run.record.scenario}.json`),
            renderSummaryJson(run.table),
          ],
        ] as const,
    ),
    [pageMarkdownPath, renderMarkdown(page)],
    [pageJsonPath, renderJson(page)],
  )
  // The finished marker is now in place, so the claim can be released.
  await rm(join(outDirectory, IN_PROGRESS_NAME), { force: true })

  process.stdout.write(
    `${page.verdicts
      .map(
        (verdict) => `${verdict.scenario}: ${verdict.classification} (${verdict.observedChange})`,
      )
      .join("; ")}\n` +
      `declared criteria shared by both runs: ${
        page.criteria.find((row) => row.label.includes("minimum_meaningful_improvement"))?.value ??
        "unknown"
      } minimum meaningful improvement, policy ${
        page.sharedConditions.find((row) => row.label === "측정 정책 digest")?.value ?? "unknown"
      }\n` +
      `${pageMarkdownPath}\n${pageJsonPath}\n`,
  )
} catch (cause) {
  process.exitCode = 1
  process.stderr.write(
    `${
      cause instanceof SameConditionError || cause instanceof Error
        ? cause.message
        : "same-condition example export failed"
    }\n`,
  )
}

/** Writes every artifact to a temporary name first, so the set appears together or not at all. */
async function writePair(...files: readonly (readonly [string, string])[]): Promise<void> {
  const staged: (readonly [string, string])[] = []
  try {
    for (const [path, content] of files) {
      const temporary = `${path}.${process.pid}.tmp`
      await writeFile(temporary, content, "utf8")
      staged.push([temporary, path])
    }
  } catch (cause) {
    await Promise.all(staged.map(([temporary]) => rm(temporary, { force: true })))
    throw cause
  }
  for (const [temporary, path] of staged) await rename(temporary, path)
}
