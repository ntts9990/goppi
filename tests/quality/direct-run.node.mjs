// A script that compares its own path with the path Node was given as text does nothing and exits 0
// when a link is on that path, as /tmp is on macOS. A check that did not run then looks like a pass.
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = fileURLToPath(new URL("../..", import.meta.url))
const HELPER = "scripts/direct-run.mjs"
const tsx = import.meta.resolve("tsx")

const scripts = readdirSync(join(root, "scripts"), { recursive: true })
  .map((path) => `scripts/${path.replaceAll("\\", "/")}`)
  .filter((path) => /\.[cm]?[jt]s$/.test(path))
  .sort()
const source = (path) => readFileSync(join(root, path), "utf8")

/** The uses of `process.argv` and `import.meta` that do not tell which file Node started. */
const HARMLESS = [
  /\bprocess\.argv(?:\.slice\(2\)|\.length\b|\.includes\("|\[[2-9]\])/g,
  /\bimport\.meta\.(?:url|dirname|resolve)\b/g,
  /\bisDirectRun\(import\.meta\)/g,
]
/** Every other use, also one that gives them another name first. */
const OWN_DECISION =
  /\bprocess\s*(?:\?\.|\.)\s*argv\b|\bprocess\s*\[|\bargv\b[^{}]*\}\s*=\s*process\b|\bfrom "(?:node:)?process"|\bimport\.meta\b|\brequire\.main\b/
const decidesItself = (text) =>
  OWN_DECISION.test(HARMLESS.reduce((rest, use) => rest.replaceAll(use, ""), text))

/**
 * Every script that uses the shared decision. The list names those that the public repository has
 * too, so that one of them cannot drop out unseen; the search finds the others.
 */
const directRuns = [
  ...new Set([
    "scripts/check-published-pair.mjs",
    "scripts/check-vitest-shards.mjs",
    "scripts/exchange-contract.mjs",
    "scripts/mcp-tool-table.ts",
    "scripts/pack-release.mjs",
    "scripts/prepare-local-vitest-reports.mjs",
    "scripts/public-snapshot.mjs",
    "scripts/quality.mjs",
    "scripts/record-verification.mjs",
    "scripts/release-gate.mjs",
    "scripts/release-workflow.mjs",
    "scripts/update-vitest-durations.mjs",
    ...scripts.filter((path) => /\bisDirectRun\(import\.meta\)/.test(source(path))),
  ]),
]

/** Run Node from `/`, so only the absolute path in `args` leads to the repository. */
function node(args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", tsx, ...args],
      { cwd: "/", timeout: 60_000 },
      (error, stdout, stderr) =>
        resolve({ status: error === null ? 0 : (error.code ?? error.signal), stdout, stderr }),
    )
  })
}

let directory
before(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "goppi-direct-run-")))
  await symlink(root, join(directory, "link"), "dir")
})
after(() => rm(directory, { recursive: true, force: true }))

test("only one file decides whether Node started a script", () => {
  assert.deepEqual(
    scripts.filter((path) => path !== HELPER && decidesItself(source(path))),
    [],
    `use isDirectRun(import.meta) from ${HELPER}`,
  )
  for (const text of [
    "if (process.argv[1] === fileURLToPath(import.meta.url)) {",
    "if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {",
    "return fileURLToPath(import.meta.url) === realpathSync(process.argv.at(1))",
    "const [, started] = process.argv",
    "const argv = process.argv",
    "const { argv } = process",
    "const { main } = import.meta",
    "const started = process.argv.slice(0, 2)[1]",
    'import { argv } from "node:process"',
    "if (import.meta.main) {",
  ])
    assert.ok(decidesItself(text), text)
  for (const text of [
    "main(process.argv.slice(2))",
    'const root = fileURLToPath(new URL("..", import.meta.url))',
    "const { GH_TOKEN } = process.env",
    "if (isDirectRun(import.meta)) {",
  ])
    assert.ok(!decidesItself(text), text)
})

// Every script refuses this option before it does any work.
for (const path of directRuns)
  test(`${path} does the same through a link as through its own path`, async () => {
    const [own, linked] = await Promise.all(
      [root, join(directory, "link")].map((base) => node([join(base, path), "--not-an-option"])),
    )
    assert.notEqual(own.status, 0)
    assert.notEqual(own.stderr, "")
    assert.deepEqual(linked, own)
  })

test("a script that another module imports does not run", async () => {
  const importer = join(directory, "importer.mjs")
  const urls = directRuns.map((path) => pathToFileURL(join(root, path)).href)
  await writeFile(importer, `${urls.map((url) => `import ${JSON.stringify(url)}`).join("\n")}\n`)
  const code = `for (const url of ${JSON.stringify(urls)}) await import(url)`
  for (const args of [[importer], ["--input-type=module", "-e", code]])
    assert.deepEqual(await node(args), { status: 0, stdout: "", stderr: "" })
})

test("the decision is the same where Node does not report the main module", async () => {
  // Node.js before 24.2 has no import.meta.main; the scripts must refuse such a version, not pass.
  const probe = join(directory, "probe.mjs")
  const helper = JSON.stringify(pathToFileURL(join(root, HELPER)).href)
  await writeFile(
    probe,
    `import { isDirectRun } from ${helper}\nconsole.log(isDirectRun({ url: import.meta.url }))\n`,
  )
  await symlink(probe, join(directory, "probe-link.mjs"))
  const imported = `await import(${JSON.stringify(pathToFileURL(probe).href)})`
  const outputs = await Promise.all(
    [
      [probe],
      [join(directory, "probe-link.mjs")],
      ["--input-type=module", "-e", imported],
      ["--input-type=module", "-e", imported, "no-such-file"],
    ].map(async (args) => (await node(args)).stdout),
  )
  assert.deepEqual(outputs, ["true\n", "true\n", "false\n", "false\n"])
})
