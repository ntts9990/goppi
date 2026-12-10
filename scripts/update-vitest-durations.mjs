#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { DURATIONS_PATH, readDurationsRecord, refreshedDurations } from "./vitest-shard-plan.mjs"

/**
 * Rewrites tests/vitest-file-durations.json from Vitest JSON reports (`--reporter=json`), one per
 * shard job, as the CI jobs upload them (docs/LOCAL_CI.md). Run it now and then, not with every
 * change: a file without a recorded time weighs the mean until then. How the times are scaled to
 * the record's speed is refreshedDurations in vitest-shard-plan.mjs.
 *
 * Usage: node scripts/update-vitest-durations.mjs <report.json>...
 */
const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))

/** The repository-relative path of a report's absolute test file path, where that file exists. */
function repositoryPath(root, name) {
  const normalized = name.replaceAll("\\", "/")
  for (
    let at = normalized.indexOf("/tests/");
    at !== -1;
    at = normalized.indexOf("/tests/", at + 1)
  ) {
    const path = normalized.slice(at + 1)
    const segments = path.split("/")
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) continue
    if (existsSync(join(root, ...segments))) return path
  }
  return null
}

/**
 * Refresh a durations record from one or more Vitest JSON reports under `root`.
 * Returns each normalized report and its matched files for the CLI summary and regression tests.
 */
export function refreshVitestDurations(root, reportPaths) {
  if (!Array.isArray(reportPaths) || reportPaths.length === 0)
    throw new Error("at least one Vitest JSON report is required")
  const normalizedReports = reportPaths.map((path) => realpathSync(path))
  if (new Set(normalizedReports).size !== normalizedReports.length)
    throw new Error("a Vitest JSON report was supplied more than once")

  const reports = normalizedReports.map((report) => {
    const value = JSON.parse(readFileSync(report, "utf8"))
    if (!Array.isArray(value?.testResults)) throw new Error(`${report} is not a Vitest JSON report`)
    const files = []
    const seen = new Set()
    for (const result of value.testResults) {
      if (typeof result?.name !== "string")
        throw new Error(`${report} contains a test result without a file path`)
      const path = repositoryPath(root, result.name)
      if (path === null) continue
      if (seen.has(path)) throw new Error(`${report} lists ${path} more than once`)
      seen.add(path)
      const { startTime, endTime } = result
      if (
        typeof startTime !== "number" ||
        !Number.isFinite(startTime) ||
        typeof endTime !== "number" ||
        !Number.isFinite(endTime) ||
        endTime < startTime
      )
        throw new Error(`${report} gives ${path} no valid duration`)
      files.push([path, (endTime - startTime) / 1000])
    }
    if (files.length === 0) throw new Error(`${report} contains no current repository test files`)
    return { label: report, files }
  })
  const absoluteRoot = resolve(root)
  const { record, factors } = refreshedDurations(
    readDurationsRecord(absoluteRoot),
    reports,
    (file) => existsSync(join(absoluteRoot, file)),
  )
  const output = join(absoluteRoot, DURATIONS_PATH)
  const temporary = `${output}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`)
  renameSync(temporary, output)
  return { record, factors, reports }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const paths = process.argv.slice(2)
  if (paths.length === 0) {
    console.error("usage: node scripts/update-vitest-durations.mjs <vitest-json-report>...")
    process.exitCode = 2
  } else {
    const { record, factors, reports } = refreshVitestDurations(repositoryRoot, paths)
    for (let index = 0; index < reports.length; index++) {
      const [label, factor] = factors[index]
      console.log(
        `${label}: ${reports[index].files.length} files, runner factor ${factor.toFixed(3)}`,
      )
    }
    console.log(
      `${DURATIONS_PATH}: ${Object.keys(record.seconds).length} files, ${record.estimated?.length ?? 0} estimated`,
    )
  }
}
