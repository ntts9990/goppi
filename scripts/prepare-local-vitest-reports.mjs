import { lstat, mkdir, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))

export function localVitestReportPaths(root = repositoryRoot) {
  const repository = resolve(root)
  const evidence = join(repository, "qa-evidence")
  const reportRoot = join(evidence, "local-vitest-shards")
  const timingDirectory = join(evidence, "vitest-timing")
  return {
    repository,
    evidence,
    root: reportRoot,
    blobs: join(reportRoot, "blobs"),
    mergedDirectory: join(reportRoot, "merged"),
    merged: join(reportRoot, "merged", "report.json"),
    timingDirectory,
    timing: join(timingDirectory, "product-files.json"),
  }
}

async function refuseSymbolicLink(path) {
  try {
    if ((await lstat(path)).isSymbolicLink()) {
      throw new Error(`refusing to prepare local Vitest reports through symbolic link: ${path}`)
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error
  }
}

export async function prepareLocalVitestReports(root = repositoryRoot) {
  const paths = localVitestReportPaths(root)
  // The gate requires a writer freeze. These checks also make cleanup fail closed if an ignored
  // report ancestor was replaced with a link to material outside this checkout.
  for (const path of [
    paths.repository,
    paths.evidence,
    paths.root,
    paths.timingDirectory,
    paths.timing,
  ]) {
    await refuseSymbolicLink(path)
  }
  await rm(paths.root, { recursive: true, force: true })
  await rm(paths.timing, { force: true })
  await mkdir(paths.blobs, { recursive: true, mode: 0o700 })
  await mkdir(paths.mergedDirectory, { recursive: true, mode: 0o700 })
  return paths
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (process.argv.length !== 2) {
    console.error("Usage: node scripts/prepare-local-vitest-reports.mjs")
    process.exitCode = 2
  } else {
    prepareLocalVitestReports().catch((error) => {
      console.error(error.message)
      process.exitCode = 1
    })
  }
}
