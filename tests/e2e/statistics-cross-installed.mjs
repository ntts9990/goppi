import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const EOSA_SHA = "db51b1b0690b76de7b2e3711039386c4a646603a"
const EOSA_WHEEL_SHA = "05bf66ef130727340b26573676814a0664dc6a6eed90014be20f53f6a10385a3"
const EOSA_CORE_WHEEL_SHA = "3b58f4d897c2646a8257b955b04a8e0fc749161c7ac826304cfaebb13401b8f7"
const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const head = run("git", ["rev-parse", "HEAD"], repositoryRoot).trim()
const reproduced = run(
  "sh",
  ["scripts/reproduce-statistics-installed-exchange.sh"],
  repositoryRoot,
  {
    GOPPI_STATISTICS_SOURCE_REF: "HEAD",
  },
)
const summary = JSON.parse(reproduced.trim().split("\n").at(-1))
assert.equal(summary.source_sha, head)
const root = summary.artifact_dir
const exchange = join(root, "exchange")
const goppi = join(root, "consumer", "node_modules", ".bin", "goppi")
const originalFiles = await exchangeHashes(exchange)
assert.equal(originalFiles.length, 7)

const crossRoot = await mkdtemp(join(tmpdir(), "goppi-eosa-statistics-cross-"))
const source = join(crossRoot, "eosa-source")
const wheelRoot = join(crossRoot, "wheels")
const venv = join(crossRoot, "venv")
await mkdir(source)
await mkdir(wheelRoot)
const safeEnv = {
  PATH: process.env.PATH ?? "",
  LANG: "C.UTF-8",
  GIT_TERMINAL_PROMPT: "0",
  UV_CACHE_DIR: join(crossRoot, "uv-cache"),
}
assert.match(run("uv", ["--version"], crossRoot, {}, safeEnv), /^uv 0\.13\.13/u)
run("git", ["init", "-q", source], crossRoot, {}, safeEnv)
run(
  "git",
  ["-C", source, "remote", "add", "origin", "https://github.com/ntts9990/eosa.git"],
  crossRoot,
  {},
  safeEnv,
)
run("git", ["-C", source, "fetch", "--depth=1", "origin", EOSA_SHA], crossRoot, {}, safeEnv)
run("git", ["-C", source, "checkout", "--detach", "FETCH_HEAD"], crossRoot, {}, safeEnv)
assert.equal(
  run("git", ["-C", source, "rev-parse", "HEAD"], crossRoot, {}, safeEnv).trim(),
  EOSA_SHA,
)
run("uv", ["build", "--all-packages", "--out-dir", wheelRoot], source, {}, safeEnv)
const wheels = (await readdir(wheelRoot)).filter((name) => name.endsWith(".whl"))
assert.equal(wheels.length, 2)
const eosaWheel = join(
  wheelRoot,
  wheels.find((name) => /^eosa-.*\.whl$/u.test(name)),
)
const coreWheel = join(
  wheelRoot,
  wheels.find((name) => /^eosa_core-.*\.whl$/u.test(name)),
)
assert.equal(sha256(await readFile(eosaWheel)), EOSA_WHEEL_SHA)
assert.equal(sha256(await readFile(coreWheel)), EOSA_CORE_WHEEL_SHA)
run("uv", ["venv", "--python", "python3", venv], crossRoot, {}, safeEnv)
run(
  "uv",
  ["pip", "install", "--python", join(venv, "bin", "python"), coreWheel, eosaWheel],
  crossRoot,
  {},
  safeEnv,
)
const eosa = join(venv, "bin", "eosa")

let matched = 0
for (const name of [
  "common-12-v1.json",
  "common-13-v1.json",
  "common-missing-v1.json",
  "common-endpoint-v1.json",
  "common-zeros-v1.json",
  "common-one-case-v1.json",
  "common-negative-v1.json",
  "common-threshold-equal-v1.json",
  "common-threshold-below-v1.json",
]) {
  const fixture = await readFixture(name)
  const { input, policy } = await writePair(crossRoot, name, fixture.input, fixture.policy)
  const goppiReport = runGoppi(goppi, ["--input", input, "--policy", policy])
  const eosaReport = runEosa(eosa, ["--input", input, "--policy", policy])
  assert.deepEqual(eosaReport, goppiReport)
  assert.deepEqual(goppiReport.result, fixture.expected)
  matched += 1
}

const threshold = await readFixture("common-mc-threshold-v1.json")
const thresholdBase = await readFixture(threshold.base)
for (const vector of threshold.cases) {
  const policyValue = { ...thresholdBase.policy, alpha: vector.alpha }
  const { input, policy } = await writePair(crossRoot, vector.id, thresholdBase.input, policyValue)
  const goppiReport = runGoppi(goppi, ["--input", input, "--policy", policy])
  const eosaReport = runEosa(eosa, ["--input", input, "--policy", policy])
  assert.deepEqual(eosaReport, goppiReport)
  assert.equal(goppiReport.result.test.p_value, vector.expected_p)
  assert.equal(goppiReport.result.test.test_decision, vector.expected_decision)
}

const invalid = await readFixture("common-invalid-v1.json")
for (const vector of invalid.cases) {
  const fixture = structuredClone(await readFixture(vector.base))
  for (const patch of vector.patch) applyPatch(fixture, patch)
  const { input, policy } = await writePair(crossRoot, vector.id, fixture.input, fixture.policy)
  const goppiRefusal = call(
    goppi,
    ["run", "statistics-paired", "--input", input, "--policy", policy, "--json"],
    crossRoot,
  )
  const eosaRefusal = call(
    eosa,
    ["statistics-paired", "--input", input, "--policy", policy, "--json"],
    crossRoot,
    {},
    safeEnv,
  )
  assert.equal(goppiRefusal.status, 3)
  assert.equal(eosaRefusal.status, 2)
  assert.equal(JSON.parse(goppiRefusal.stdout).data.storage_code, "COMMON_PAIRED_INPUT_INVALID")
  assert.equal(JSON.parse(eosaRefusal.stderr).schema, "evidence_error.v2")
  assert.equal(JSON.parse(eosaRefusal.stderr).code, "INVALID_INPUT")
}

const missing = await readFixture("common-missing-v1.json")
const { policy } = await writePair(crossRoot, "real-exchange", missing.input, missing.policy)
const goppiReport = runGoppi(goppi, [
  "--exchange",
  exchange,
  "--stage",
  "held_out",
  "--split",
  "confirm",
  "--policy",
  policy,
])
const eosaReport = runEosa(eosa, [
  "--exchange",
  exchange,
  "--stage",
  "held_out",
  "--split",
  "confirm",
  "--policy",
  policy,
  "--goppi-executable",
  goppi,
])
assert.deepEqual(eosaReport, goppiReport)
assert.deepEqual(goppiReport.result, missing.expected)
assert.equal(goppiReport.source.kind, "verified_goppi_exchange")
assert.equal(goppiReport.source.authentication, "not_independently_verified")
assert.equal(goppiReport.result.human_review, "required")
assert.equal(goppiReport.result.merge_authorized, false)
assert.equal(goppiReport.result.execution_authorized, false)
assert.deepEqual(await exchangeHashes(exchange), originalFiles)

console.log(
  JSON.stringify({
    goppi_head: head,
    goppi_tarball_sha256: sha256(await readFile(summary.tarball)),
    eosa_head: EOSA_SHA,
    eosa_wheel_sha256: EOSA_WHEEL_SHA,
    eosa_core_wheel_sha256: EOSA_CORE_WHEEL_SHA,
    direct_fixtures_matched: matched,
    monte_carlo_thresholds_matched: threshold.cases.length,
    invalid_inputs_matched: invalid.cases.length,
    exchange_files_unchanged: originalFiles.length,
    exchange_state: goppiReport.result.state,
    human_review: goppiReport.result.human_review,
  }),
)

async function readFixture(name) {
  return JSON.parse(
    await readFile(new URL(`../../fixtures/statistics-contract/${name}`, import.meta.url), "utf8"),
  )
}

async function writePair(directory, name, inputValue, policyValue) {
  const input = join(directory, `${name}-input.json`)
  const policy = join(directory, `${name}-policy.json`)
  await writeFile(input, `${JSON.stringify(inputValue)}\n`)
  await writeFile(policy, `${JSON.stringify(policyValue)}\n`)
  return { input, policy }
}

function runGoppi(bin, args) {
  return JSON.parse(run(bin, ["run", "statistics-paired", ...args, "--json"], crossRoot)).data
}

function runEosa(bin, args) {
  return JSON.parse(run(bin, ["statistics-paired", ...args, "--json"], crossRoot, {}, safeEnv))
}

async function exchangeHashes(directory) {
  const out = []
  for (const child of ["paired", "trajectory"]) {
    for (const name of await readdir(join(directory, child))) {
      out.push([`${child}/${name}`, sha256(await readFile(join(directory, child, name)))])
    }
  }
  return out.sort(([a], [b]) => a.localeCompare(b))
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

function applyPatch(value, patch) {
  const parts = patch.path.split("/").slice(1)
  let target = value
  for (const part of parts.slice(0, -1)) target = target[part]
  const key = parts.at(-1)
  if (patch.op === "remove") {
    if (Array.isArray(target)) target.splice(Number(key), 1)
    else delete target[key]
  } else target[key] = patch.value
}

function run(command, args, cwd, extraEnv = {}, environment = process.env) {
  const result = call(command, args, cwd, extraEnv, environment)
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr.slice(-2000)}`)
  return result.stdout
}

function call(command, args, cwd, extraEnv = {}, environment = process.env) {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...environment, ...extraEnv },
    encoding: "utf8",
    timeout: 10 * 60_000,
    maxBuffer: 8 * 1024 * 1024,
  })
  if (result.error) throw result.error
  return result
}
