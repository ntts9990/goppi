// A Vitest run fails when its tests leave something in the temporary directory of that run. Vitest
// decides the exit code after the teardown, so this starts real runs: an upgrade can change it.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { text } from "node:stream/consumers"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"

const setup = fileURLToPath(new URL("../support/native-temporary-root.ts", import.meta.url))
const vitest = fileURLToPath(new URL("../../node_modules/vitest/vitest.mjs", import.meta.url))
const made = []
after(async () => {
  for (const path of made) {
    // Only a failed test finds these closed directories here.
    for (const closed of [path, join(path, "goppi-closed")])
      await chmod(closed, 0o700).catch(() => undefined)
    await rm(path, { recursive: true, force: true, maxRetries: 3 })
  }
})

const isThere = (path) =>
  lstat(path).then(
    () => true,
    () => false,
  )

/**
 * One Vitest run of one test with this body. The setup decides where the temporary directory of the
 * run is, so the test writes its path down and makes a directory of another program next to it.
 */
async function run(body) {
  const project = await realpath(await mkdtemp(join(tmpdir(), "goppi-leak-check-")))
  made.push(project)
  await mkdir(join(project, "outside"))
  await chmod(join(project, "outside"), 0o755)
  await writeFile(
    join(project, "vitest.config.mjs"),
    `export default { test: { globals: true, include: ["*.check.mjs"], globalSetup: [${JSON.stringify(setup)}] } }\n`,
  )
  await writeFile(
    join(project, "one.check.mjs"),
    `import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
const project = ${JSON.stringify(project)}
test("one", async () => {
  const root = tmpdir()
  const neighbour = mkdtempSync(join(dirname(root), "goppi-neighbour-"))
  writeFileSync(join(project, "paths.json"), JSON.stringify({ root, neighbour }))
  ${body}
}, 60_000)
`,
  )
  const child = spawn(process.execPath, [vitest, "run", "--root", project], {
    env: { ...process.env, NO_COLOR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const [output, errors, status] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    new Promise((resolve) => child.once("close", resolve)),
  ])
  const { root, neighbour } = JSON.parse(await readFile(join(project, "paths.json"), "utf8"))
  assert.match(root, /\/g-[0-9a-f]{4}$/u)
  assert.equal(dirname(neighbour), dirname(root))
  made.push(neighbour, root)
  // Whatever a run finds, it removes its own directory and nothing beside it.
  assert.equal(await isThere(root), false, `${root} stays\n${output}${errors}`)
  assert.equal(await isThere(neighbour), true, `${neighbour} is gone`)
  assert.doesNotMatch(output + errors, /goppi-neighbour/u)
  return { status, output: output + errors, project }
}

test("a run whose tests leave nothing passes", async () => {
  const { status, output } = await run("expect(1).toBe(1)")
  assert.equal(status, 0, output)
  assert.doesNotMatch(output, /TEST_TEMPORARY/u)
})

test("a run whose tests pass fails for what they leave and names it", async () => {
  const { status, output } = await run(`
  mkdtempSync(join(root, "goppi-leak-"))
  mkdirSync(join(root, "goppi-closed", "in"), { recursive: true })
  chmodSync(join(root, "goppi-closed"), 0)
  mkdirSync(join(root, "node-compile-cache"), { recursive: true })
  mkdirSync(join(root, "goppi-" + process.geteuid(), "native-run"), { recursive: true })`)
  assert.equal(status, 1, output)
  assert.match(output, /1 passed/u)
  assert.match(output, /TEST_TEMPORARY_FILES_LEFT: the tests of this run left 3 entries/u)
  assert.match(output, /"goppi-leak-[A-Za-z0-9]{6}"/u)
  assert.match(output, /"goppi-closed"/u)
  assert.match(output, /"goppi-\d+\/native-run"/u)
  assert.doesNotMatch(output, /"node-compile-cache"/u)
})

test("a failing test stays visible beside what it left, and no link is followed", async () => {
  const { status, output, project } = await run(`
  symlinkSync(join(project, "outside"), join(root, "goppi-" + process.geteuid()))
  expect("the real failure").toBe("something else")`)
  assert.equal(status, 1, output)
  assert.match(output, /1 failed/u)
  assert.match(output, /the real failure/u)
  assert.match(output, /TEST_TEMPORARY_FILES_LEFT/u)
  assert.equal((await lstat(join(project, "outside"))).mode & 0o777, 0o755)
})

// The superuser can read a closed directory, so nothing stops the check there.
test("a check that a test stops fails the run and still names what is there", {
  skip: process.geteuid?.() === 0,
}, async () => {
  const { status, output } = await run(`
  mkdtempSync(join(root, "goppi-leak-"))
  writeFileSync(join(root, "goppi-" + process.geteuid()), "")
  chmodSync(root, 0)`)
  assert.equal(status, 1, output)
  assert.match(output, /1 passed/u)
  assert.match(output, /TEST_TEMPORARY_CHECK_FAILED/u)
  assert.match(output, /left 2 entries/u)
  assert.match(output, /"goppi-leak-[A-Za-z0-9]{6}"/u)
  assert.match(output, /"goppi-\d+"/u)
})

// The child writes without a pause until 150 ms after the removal took its first file. The later
// attempts of the removal come after that, so a slow computer cannot change the result.
const lateWriter = `
const { existsSync, writeFileSync } = require("node:fs")
const [, directory, ready] = process.argv
const first = directory + "/first"
writeFileSync(first, "")
writeFileSync(ready, "")
const giveUp = Date.now() + 30_000
let end = Infinity
try {
  for (let index = 0; Date.now() < Math.min(end, giveUp); index += 1) {
    writeFileSync(directory + "/" + (index % 200), "")
    if (end === Infinity && !existsSync(first)) end = Date.now() + 150
  }
} catch {}
`

test("a child process that still writes after the tests does not keep the directory", async () => {
  const { status, output } = await run(`
  const cache = join(root, "jiti")
  const ready = join(project, "ready")
  mkdirSync(cache)
  spawn(process.execPath, ["-e", ${JSON.stringify(lateWriter)}, cache, ready], {
    detached: true,
    stdio: "ignore",
  }).unref()
  while (!existsSync(ready)) await new Promise((resolve) => setTimeout(resolve, 5))`)
  assert.equal(status, 0, output)
  assert.doesNotMatch(output, /TEST_TEMPORARY/u)
})
