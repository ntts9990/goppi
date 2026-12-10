import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import { isSupportedNodeVersion, supportedNodeText } from "../../scripts/supported-node.mjs"

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
// GOPPI_NODE24_BIN keeps its historical name; it may name any supported Node binary.
const executable = process.env.GOPPI_NODE24_BIN ?? process.execPath
const versionRun = spawnSync(executable, ["--version"], { encoding: "utf8" })
assert.equal(versionRun.status, 0, "the Node verification runtime must be executable")
const version = versionRun.stdout.trim()
assert.ok(
  isSupportedNodeVersion(version),
  `packed runtime verification requires ${supportedNodeText}`,
)
const results = [
  "tests/e2e/packed-package-smoke.mjs",
  "tests/e2e/current-package-surface.mjs",
  "tests/e2e/task-world-predict-install.mjs",
].map(runConfiguredRuntime)
console.log(JSON.stringify({ schema: "goppi.node_matrix.v1", results }))

function runConfiguredRuntime(script) {
  const run = spawnSync(executable, [script], {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: process.env,
  })
  assert.equal(run.status, 0, run.stderr || run.stdout)
  return { runtime: `node${version.slice(1).split(".")[0]}`, status: "passed", version, script }
}
