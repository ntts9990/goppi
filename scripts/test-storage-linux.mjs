import { spawnSync } from "node:child_process"
import { statfsSync } from "node:fs"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { isSupportedNodeVersion, supportedNodeText } from "./supported-node.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const defaults = [
  "tests/project",
  "tests/proposals",
  "tests/security/persisted-filesystem-boundaries.test.ts",
  "tests/runtime/docker-storage-conformance.test.ts",
  "tests/runtime/native-store.test.ts",
  "tests/runtime/native-cache.test.ts",
  "tests/runtime/native-run-directory.test.ts",
  "tests/runtime/native-run-removal.test.ts",
  "tests/application/live-execution/native-preparation.test.ts",
  "tests/application/live-execution/storage-conformance.test.ts",
  "tests/application/harness-snapshot",
]
const selected = process.argv.length > 2 ? process.argv.slice(2) : defaults

if (process.platform !== "linux" || !isSupportedNodeVersion(process.version))
  throw new Error(`Linux with ${supportedNodeText} required for native storage QA`)
console.log(
  JSON.stringify({
    node: process.version,
    platform: process.platform,
    storage: tmpdir(),
    filesystemType: statfsSync(tmpdir()).type,
  }),
)
const result = spawnSync("pnpm", ["vitest", "run", ...selected, "--maxWorkers=1"], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, GOPPI_TEST_KEEP_TMPDIR: "1" },
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
