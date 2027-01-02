import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { FILE_START_SECONDS, fileWeights, shardSeconds } from "../../scripts/vitest-shard-plan.mjs"

// What the forecasts of test times share: the files, the slow runner and one Vitest run's time.

export const root = fileURLToPath(new URL("../..", import.meta.url))

// Runners took up to 1.62 times the recorded speed in runs 45161293865 and 45172002941.
export const SLOW_RUNNER = 1.6

/** Every Vitest test file under `tests/`, as vitest.config.ts includes them. */
export function testFiles() {
  const files = []
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(entry.name))
        files.push(relative(root, path).split("\\").join("/"))
    }
  }
  visit(join(root, "tests"))
  return files.sort()
}

/** The files that the package script `test:native` selects, and its worker count. */
export function nativeStage() {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const script = manifest.scripts["test:native"]
  const [, patterns, workers] =
    /^vitest run ((?:tests\/[\w/-]+\* )+)--maxWorkers=(\d+)$/.exec(script) ?? []
  assert.ok(patterns, `test:native selects its files with \`path*\` patterns only: ${script}`)
  const prefixes = patterns
    .trim()
    .split(" ")
    .map((pattern) => pattern.slice(0, -1))
  const files = testFiles().filter((file) => prefixes.some((prefix) => file.startsWith(prefix)))
  for (const prefix of prefixes)
    assert.ok(
      files.some((file) => file.startsWith(prefix)),
      `test:native finds ${prefix}*`,
    )
  return { files, workers: Number(workers) }
}

/** The recorded-speed minutes of one Vitest run on `workers`, with its module import. */
export function vitestMinutes(files, recorded, workers, importSeconds) {
  const weights = fileWeights(files, recorded)
  return (shardSeconds(files, weights, workers, FILE_START_SECONDS) + importSeconds) / 60
}

// Vitest reported 10.5 and 11.6 s of module import for this stage in the public release runs
// 51344160794 and 51239769930.
export const NATIVE_IMPORT_SECONDS = 12
