import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"

const root = new URL("./", import.meta.url)
const lock = JSON.parse(await readFile(new URL("package-lock.json", root), "utf8"))
const piPackages = [
  "pi-coding-agent",
  "pi-agent-core",
  "pi-ai",
  "pi-codemode",
  "pi-mcp",
  "pi-schema",
  "pi-telemetry",
  "pi-tui",
]
const expected = new Map([
  ...piPackages.map((name) => [`@earendil-works/${name}`, "1.8.0"]),
  ["undici", "8.12.4"],
  ["minimatch", "11.0.10"],
  ["cross-spawn", "7.1.2"],
  ["brace-expansion", "5.0.12"],
])
for (const [name, version] of expected) {
  const suffix = `node_modules/${name}`
  const entries = Object.entries(lock.packages).filter(
    ([path]) => path === suffix || path.endsWith(`/${suffix}`),
  )
  assert.equal(entries.length, 1, `expected one locked ${name}`)
  assert.equal(entries[0][1].version, version, `unexpected locked ${name} version`)
  assert.ok(entries[0][1].integrity, `missing integrity for ${name}`)
  const installed = JSON.parse(await readFile(new URL(`node_modules/${name}/package.json`, root)))
  assert.equal(installed.version, version, `unexpected installed ${name} version`)
}
const actualPiNames = Object.keys(lock.packages)
  .filter((path) => /(?:^|\/)node_modules\/@earendil-works\/[^/]+$/u.test(path))
  .map((path) => path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length))
assert.deepEqual(actualPiNames.sort(), piPackages.map((name) => `@earendil-works/${name}`).sort())
process.stdout.write(`${JSON.stringify({ pi_profile: "pi_1_8_0", packages: piPackages.length })}\n`)
