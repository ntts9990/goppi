import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { rmSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { prepareExternalSubmissionExample } from "./external-submission-example.mjs"

const EOSA_SHA = "cacc784b65e5ad26bfd5712cbc6aa3b65d5c63d0"
const EOSA_WHEEL_SHA = "6114ec000df421b8f6a14199304fb64ee79ac08643e891af6518766d81942fdc"
const EOSA_CORE_WHEEL_SHA = "4facd0b0c097ae48ca8325758d037499b79bd8c745322b72a48b46e867439b1b"
const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const head = run("git", ["rev-parse", "HEAD"], repositoryRoot).trim()
const temporary = await mkdtemp(join(tmpdir(), "goppi-statistics-cross-"))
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
const root = summary.artifact_dir
const exchange = join(root, "exchange")
const goppi = join(root, "consumer", "node_modules", ".bin", "goppi")
const originalFiles = await exchangeHashes(exchange)
assert.equal(originalFiles.length, 7)

const crossRoot = await mkdtemp(join(temporary, "goppi-eosa-statistics-cross-"))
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
run("uv", ["venv", "--python", ">=3.12", venv], crossRoot, {}, safeEnv)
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
  "common-one-rule-v1.json",
  "common-blank-one-rule-v3.json",
  "common-blank-all-rules-v3.json",
  "common-one-case-one-rule-v3.json",
  "common-one-case-blank-all-rules-v3.json",
  "common-two-rules-v3.json",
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
  // Eosa has its own code for the work limit. Goppi has one code for every invalid input.
  assert.equal(
    JSON.parse(eosaRefusal.stderr).code,
    vector.id === "work_limit_exceeded" ? "COMPUTATION_LIMIT_EXCEEDED" : "INVALID_INPUT",
    vector.id,
  )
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

const externalRoot = await mkdtemp(join(crossRoot, "external-paired-"))
const verifierSource =
  'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(0,"utf8"));process.stdout.write(JSON.stringify({schema:"goppi.assessment_verifier_response.v1",request_digest:r.request_digest,verifier_runtime_digest:r.verifier.runtime_digest,outcome:{kind:"binary",value:r.task.assistant_output===r.material.private_material}}))'
const externalPlan = {
  schema: "goppi.external_paired_plan.v1",
  id: "synthetic-pair",
  baseline_commit: "a".repeat(40),
  candidate_commit: "b".repeat(40),
  repeats: 2,
  cases: ["one", "two"].map((case_id) => ({
    case_id,
    instruction: "Return the exact text.",
    private_material: case_id,
    verifier_source: verifierSource,
    control_pass: case_id,
    control_fail: "wrong",
  })),
}
await writeFile(join(externalRoot, "plan.json"), `${JSON.stringify(externalPlan)}\n`, {
  mode: 0o600,
})
const sealed = JSON.parse(
  run(goppi, ["assessment", "paired-seal", "--spec", "plan.json", "--json"], externalRoot),
).data
assert.equal(sealed.grader_isolation, "prompt_only")
for (const caseId of ["one", "two"]) {
  for (const arm of ["baseline", "candidate"]) {
    for (const repeat of [0, 1]) {
      const path = `${caseId}-${arm}-${repeat}.json`
      await writeFile(
        join(externalRoot, path),
        `${JSON.stringify({
          schema: "goppi.external_paired_submission.v1",
          artifact_kind: "final_answer",
          answer: arm === "candidate" ? caseId : "wrong",
        })}\n`,
        { mode: 0o600 },
      )
      const captured = JSON.parse(
        run(
          goppi,
          [
            "assessment",
            "paired-submit",
            "--assessment",
            "synthetic-pair",
            "--case",
            caseId,
            "--arm",
            arm,
            "--repeat",
            String(repeat),
            "--input",
            path,
            "--json",
          ],
          externalRoot,
        ),
      ).data
      assert.equal(captured.verdict_disclosed, false)
    }
  }
}
const externalReport = JSON.parse(
  run(
    goppi,
    ["assessment", "paired-grade", "--assessment", "synthetic-pair", "--json"],
    externalRoot,
  ),
).data
assert.deepEqual(externalReport.counts, {
  observed: 8,
  missing: 0,
  format_error: 0,
  grader_failure: 0,
})
assert.equal(externalReport.evidence_grade, "external_submission")
const eosaPolicy = join(externalRoot, "eosa-policy.json")
await writeFile(
  eosaPolicy,
  `${JSON.stringify({
    schema: "paired_binary_policy.v1",
    seed: 1,
    permutation_iterations: 10000,
    bootstrap_iterations: 1000,
    confidence: 0.95,
    max_work: 2_000_000,
    assumptions: { independent_units: true, sign_flip_invariance: true, fixed_sample: true },
  })}\n`,
)
const binary = JSON.parse(
  run(
    eosa,
    [
      "pair-binary",
      "--input",
      externalReport.pair_binary_input_path,
      "--policy",
      eosaPolicy,
      "--json",
    ],
    externalRoot,
    {},
    safeEnv,
  ),
)
assert.equal(binary.status, "measured")
assert.equal(binary.estimate.effect, 1)
assert.equal(binary.accounting.primary_transitions.complete_pair_count, 2)
assert.equal(binary.accounting.additional_repeats.planned, 4)
assert.equal(binary.source_claims.verified, false)
const commonPolicy = join(externalRoot, "common-policy.json")
await writeFile(
  commonPolicy,
  `${JSON.stringify({
    ...missing.policy,
    bootstrap_indices: Array.from({ length: 64 }, (_, index) => (index % 2 ? [0, 1] : [1, 0])),
    max_work: 1000,
  })}\n`,
)
const statistics = JSON.parse(
  run(
    eosa,
    [
      "statistics-paired",
      "--input",
      externalReport.common_input_path,
      "--policy",
      commonPolicy,
      "--json",
    ],
    externalRoot,
    {},
    safeEnv,
  ),
)
assert.equal(statistics.result.state, "measured")
assert.equal(statistics.result.effect, 1)
assert.equal(statistics.result.counts.complete_cases, 2)
assert.equal(statistics.result.counts.additional_repeat_slots_excluded, 4)
assert.equal(statistics.source.authentication, "not_independently_verified")
const shown = JSON.parse(
  run(
    goppi,
    ["assessment", "paired-show", "--assessment", "synthetic-pair", "--json"],
    externalRoot,
  ),
).data
assert.equal(shown.content_digest, externalReport.content_digest)

// The two CLI examples from the seal to the eosa comparison, with fake coding CLIs.
const examplePairs = {}
for (const [script, limits, noCost] of [
  ["codex.mjs", ["--max-runs", "8", "--max-tokens", "80000"], 8],
  ["claude-code.mjs", ["--max-runs", "8", "--max-cost-usd", "5"], 0],
]) {
  const exampleRoot = await mkdtemp(join(crossRoot, "external-example-"))
  const example = await prepareExternalSubmissionExample(exampleRoot, [goppi])
  const submitted = await example.runExample(script, limits)
  assert.equal(submitted.status, 0, submitted.stderr)
  const assessment = ["--assessment", "external-example", "--json"]
  const graded = await example.goppi("assessment", "paired-grade", ...assessment)
  assert.equal(graded.status, 0, graded.stderr)
  const report = JSON.parse(graded.stdout).data
  assert.equal(report.counts.observed, 8)
  assert.equal(report.cost_declarations.no_cost, noCost)
  const compare = (command, input, policy) =>
    JSON.parse(
      run(
        eosa,
        [command, "--input", input, "--policy", policy, "--json"],
        example.project,
        {},
        safeEnv,
      ),
    )
  const pairs = compare("pair-binary", report.pair_binary_input_path, "eosa-policy.json")
  assert.equal(pairs.status, "measured")
  assert.equal(pairs.estimate.effect, 1)
  const measured = compare("statistics-paired", report.common_input_path, commonPolicy)
  assert.equal(measured.result.state, "measured")
  assert.equal(measured.result.effect, 1)
  examplePairs[script] = pairs.accounting.primary_transitions.complete_pair_count
}
assert.deepEqual(examplePairs, { "codex.mjs": 2, "claude-code.mjs": 2 })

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
    external_pairs_checked: binary.accounting.primary_transitions.complete_pair_count,
    external_pair_evidence_grade: externalReport.evidence_grade,
    external_eosa_authentication: statistics.source.authentication,
    external_example_pairs: examplePairs,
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
