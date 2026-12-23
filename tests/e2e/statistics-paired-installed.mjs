import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { rmSync } from "node:fs"
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const head = run("git", ["rev-parse", "HEAD"], repositoryRoot).trim()
const temporary = await mkdtemp(join(tmpdir(), "goppi-statistics-paired-"))
// An exit handler also runs after a failed assertion. The script below works in this directory too.
process.once("exit", () => rmSync(temporary, { recursive: true, force: true }))
const reproduced = run(
  "sh",
  ["scripts/reproduce-statistics-installed-exchange.sh"],
  repositoryRoot,
  {
    GOPPI_STATISTICS_SOURCE_REF: "HEAD",
    TMPDIR: temporary,
  },
)
const summary = JSON.parse(reproduced.trim().split("\n").at(-1))
assert.equal(summary.source_sha, head)
assert.equal(summary.rows, 72)
assert.equal(summary.observed_false, 35)
assert.equal(summary.missing, 2)
const root = summary.artifact_dir
const bin = join(root, "consumer", "node_modules", ".bin", "goppi")
const exchange = join(root, "exchange")
const hashesBefore = await exchangeHashes(exchange)
assert.equal(hashesBefore.length, 7)
const inputFixture = await fixture("common-12-v1.json")
const missingFixture = await fixture("common-missing-v1.json")
const input = join(root, "common-input.json")
const inputPolicy = join(root, "common-policy.json")
const missingPolicy = join(root, "missing-policy.json")
await writeFile(input, `${JSON.stringify(inputFixture.input)}\n`)
await writeFile(inputPolicy, `${JSON.stringify(inputFixture.policy)}\n`)
await writeFile(missingPolicy, `${JSON.stringify(missingFixture.policy)}\n`)

const direct = JSON.parse(
  run(bin, ["run", "statistics-paired", "--input", input, "--policy", inputPolicy, "--json"], root),
)
assert.deepEqual(direct.data.result, inputFixture.expected)
assert.equal(direct.data.source.kind, "operator_supplied")
assert.equal(direct.data.source.portable_content_verified, false)

const fromExchange = JSON.parse(
  run(
    bin,
    [
      "run",
      "statistics-paired",
      "--exchange",
      exchange,
      "--stage",
      "held_out",
      "--split",
      "confirm",
      "--policy",
      missingPolicy,
      "--json",
    ],
    root,
  ),
)
assert.deepEqual(fromExchange.data.result, missingFixture.expected)
assert.equal(fromExchange.data.source.kind, "verified_goppi_exchange")
assert.equal(fromExchange.data.source.portable_content_verified, true)
assert.equal(fromExchange.data.source.authentication, "not_independently_verified")
assert.equal(fromExchange.human_review, "required")
assert.equal(fromExchange.merge_authorized, false)
assert.equal(fromExchange.data.result.execution_authorized, false)
const exportResult = JSON.parse(await readFile(join(root, "export.json"), "utf8"))
assert.equal(fromExchange.data.source.identity, exportResult.data.manifest_digest)

const refused = call(
  bin,
  [
    "run",
    "statistics-paired",
    "--exchange",
    exchange,
    "--stage",
    "held_in",
    "--split",
    "confirm",
    "--policy",
    missingPolicy,
    "--json",
  ],
  root,
)
assert.equal(refused.status, 3)
assert.equal(JSON.parse(refused.stdout).data.storage_code, "COMMON_PAIRED_INPUT_INVALID")
assert.deepEqual(await exchangeHashes(exchange), hashesBefore)

const tarball = summary.tarball
console.log(
  JSON.stringify({
    source_sha: head,
    tarball_sha256: sha256(await readFile(tarball)),
    direct_p: direct.data.result.test.p_value,
    exchange_state: fromExchange.data.result.state,
    exchange_counts: fromExchange.data.result.counts,
    exchange_files_unchanged: 7,
    human_review: fromExchange.human_review,
  }),
)

async function fixture(name) {
  return JSON.parse(
    await readFile(new URL(`../../fixtures/statistics-contract/${name}`, import.meta.url), "utf8"),
  )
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

function run(command, args, cwd, extraEnv = {}) {
  const result = call(command, args, cwd, extraEnv)
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr.slice(-2000)}`)
  return result.stdout
}

function call(command, args, cwd, extraEnv = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: "utf8",
    timeout: 8 * 60_000,
    maxBuffer: 8 * 1024 * 1024,
  })
  if (result.error) throw result.error
  return result
}
