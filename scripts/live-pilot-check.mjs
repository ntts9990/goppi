import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { access, readdir, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
const fakeFixture = resolve(repositoryRoot, "tests/e2e/fixtures/task21/fake-pi.jsonl")
const useFake = process.argv.includes("--fake-pi")
const bin = process.env.GOPPI_BIN ?? "goppi"
const before = await artifactInventory(process.cwd())
const doctor = invokeJson(bin, ["doctor", "--json"])
const doctorBlockers = blockerCodes(doctor.value)

if (useFake) {
  const stream = await readFile(fakeFixture, "utf8")
  const events = stream
    .split(/\r?\n/u)
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line))
  assert.deepEqual(
    events.map((event) => event.type),
    [
      "agent_start",
      "turn_start",
      "message_start",
      "message_end",
      "turn_end",
      "agent_end",
      "agent_settled",
    ],
  )
  assert.equal(await artifactInventory(process.cwd()), before)
  process.stdout.write(
    `${JSON.stringify({
      status: "fixture_complete",
      doctor_status: doctor.value.status,
      doctor_blockers: doctorBlockers,
      receipt: {
        schema: "goppi.live_handoff_fixture_receipt.v1",
        source: "trusted_fake_pi_jsonl",
        event_count: events.length,
        stream_digest: `sha256:${createHash("sha256").update(stream).digest("hex")}`,
        redacted: true,
        pi_process_calls: 0,
        model_calls: 0,
        network_calls: 0,
      },
      rollout_artifacts_created: 0,
      proposal_artifacts_created: 0,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    })}\n`,
  )
  process.exit(0)
}

const cycle = invokeJson(bin, ["cycle", "--live", "--json"])
const cycleCode = cycle.value.code
// A default project (sandbox.container_required_for_automation: true, goppi init's own
// default) no longer blocks on host PI_EXECUTABLE_MISSING / VERIFIER_EXECUTABLE_MISSING: the
// runner and verifier run inside the Docker executor's images, so those checks report
// PI_EXECUTABLE_NOT_APPLICABLE / VERIFIER_EXECUTABLE_NOT_APPLICABLE (advisory) instead.
// Readiness now instead depends on Docker itself being reachable on host PATH -- which this
// script must not assume either way, since it varies by machine: it only asserts the stale
// host blockers are gone and that doctor still reports *some* Docker executable verdict.
const staleHostBlockers = ["PI_EXECUTABLE_MISSING", "VERIFIER_EXECUTABLE_MISSING"]
const dockerVerdictCodes = ["DOCKER_EXECUTABLE_FOUND", "DOCKER_EXECUTABLE_MISSING"]
const requiredBlockers = ["CREDENTIAL_OPENAI_MISSING", "ISOLATED_EXECUTION_UNAVAILABLE"]
const observed = [...doctorBlockers, cycleCode]
assert.deepEqual(
  observed.filter((code) => staleHostBlockers.includes(code)),
  [],
)
const dockerVerdict = doctor.value.checks.find((check) => dockerVerdictCodes.includes(check.code))
assert.ok(
  dockerVerdict !== undefined,
  "doctor did not report a Docker executable check (DOCKER_EXECUTABLE_FOUND or _MISSING)",
)
assert.deepEqual(
  [...new Set(observed.filter((code) => requiredBlockers.includes(code)))].sort(),
  [...requiredBlockers].sort(),
)
assert.equal(doctor.status, 2)
assert.equal(cycle.status, 2)
assert.equal(cycle.value.data.spawn_attempted, false)
assert.equal(await artifactInventory(process.cwd()), before)
process.stdout.write(
  `${JSON.stringify({
    status: "setup_incomplete",
    exit_code: 2,
    blockers: [...requiredBlockers, dockerVerdict.code],
    pi_process_calls: 0,
    model_calls: 0,
    network_calls: 0,
    rollout_artifacts_created: 0,
    proposal_artifacts_created: 0,
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
  })}\n`,
)
process.exit(2)

function invokeJson(executable, args) {
  const result = spawnSync(executable, args, { encoding: "utf8", env: process.env })
  assert.equal(result.signal, null)
  assert.equal(result.stderr, "")
  assert.ok(result.status === 0 || result.status === 2)
  return { status: result.status, value: JSON.parse(result.stdout) }
}

function blockerCodes(doctorResult) {
  return doctorResult.checks.filter((check) => check.status !== "pass").map((check) => check.code)
}

async function artifactInventory(root) {
  const paths = [join(root, ".goppi", "runs"), join(root, ".goppi", "proposals")]
  const entries = []
  for (const path of paths) {
    try {
      await access(path)
      entries.push(...(await listFiles(path)))
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
    }
  }
  return entries.sort().join("\n")
}

async function listFiles(directory) {
  const files = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...(await listFiles(path)))
    else files.push(path)
  }
  return files
}
