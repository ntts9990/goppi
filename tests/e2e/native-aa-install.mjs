import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  cleanEnvironment,
  installPackedPiConsumer,
  preparePolicyProject,
} from "./pi-host-fixture.mjs"

const repository = fileURLToPath(new URL("../..", import.meta.url))
const root = await mkdtemp(join(tmpdir(), "goppi-aa-install-"))
try {
  const consumer = await installPackedPiConsumer(repository, root)
  const project = join(root, "project")
  const fixture = await preparePolicyProject({
    goppiBin: consumer.goppiBin,
    projectRoot: project,
    backend: "native",
  })
  const env = { ...cleanEnvironment(), GOPPI_DOCKER_EXECUTABLE: "/missing-docker" }
  const cli = (args, expected = 0) => {
    const result = spawnSync(consumer.goppiBin, args, {
      cwd: project,
      env,
      encoding: "utf8",
      timeout: 120000,
    })
    assert.equal(result.error, undefined)
    assert.equal(result.status, expected, result.stdout + result.stderr)
    return result.stdout
  }
  const inspected = JSON.parse(
    cli(["evalset", "inspect", "--draft", fixture.approvedDraft, "--json"]),
  )
  assert.deepEqual(Object.keys(inspected.data).sort(), [
    "action",
    "approval_receipt_digest",
    "assignment_digest",
    "draft_digest",
    "evalset_digest",
    "explore_case_ids",
    "schema",
  ])
  assert.equal(inspected.data.schema, "goppi.evalset_inspection.v1")
  assert.equal(inspected.data.draft_digest, fixture.approvedDraftDigest)
  assert.ok(inspected.data.explore_case_ids.length > 0)
  assert.ok(!JSON.stringify(inspected).includes(fixture.canaries.verifier))
  assert.ok(!JSON.stringify(inspected).includes(fixture.canaries.privateInput))
  assert.match(cli(["aa", "--help"]), /conformance/)
  const args = [
    "aa",
    "--for-self-improvement-gate",
    "--plan",
    ".goppi/examples/local/policy-better/aa-plan-authoring.json",
    "--run",
    "aa-demo",
    "--json",
  ]
  const unstated = args.filter((arg) => arg !== "--for-self-improvement-gate")
  assert.equal(JSON.parse(cli(unstated, 3)).code, "VERSION_ONLY_FOR_THE_GATE")
  const first = cli(args)
  const summary = JSON.parse(first)
  assert.equal(summary.schema, "goppi.local_aa_pair_summary.v2")
  assert.equal(summary.backend, "native")
  assert.equal(summary.status, "complete")
  assert.equal(summary.missing_pairs, 0)
  assert.equal(summary.complete_pairs, summary.planned_pairs)
  assert.equal(summary.execution_assurance.same_harness_bytes, true)
  assert.equal(summary.execution_assurance.confirmation_authorized, false)
  assert.ok(summary.execution_assurance.distinct_runner_process_instances >= 2)
  assert.ok(summary.execution_assurance.distinct_verifier_process_instances >= 2)
  const before = await readdir(join(project, ".goppi/native-attempts"))
  assert.equal(cli(args), first)
  assert.equal(cli(unstated), first)
  assert.deepEqual(await readdir(join(project, ".goppi/native-attempts")), before)
  for (const name of [
    "plan.json",
    "plan.gate.json",
    "enrollment.json",
    "result.json",
    "completed.json",
  ]) {
    const bytes = await readFile(join(project, ".goppi/aa-pairs/aa-demo", name), "utf8")
    assert.ok(!bytes.includes(fixture.canaries.verifier), `private verifier body in ${name}`)
    assert.ok(!bytes.includes(fixture.canaries.privateInput), `private heldout input in ${name}`)
    if (name !== "enrollment.json")
      assert.ok(!bytes.includes(fixture.canaries.input), `input in ${name}`)
  }
  const finalized = JSON.parse(
    cli(["aa", "--run", "aa-demo", "--finalize-existing-result", "--json-envelope"]),
  )
  assert.deepEqual(finalized.data, summary)
  const resultPath = join(project, ".goppi/aa-pairs/aa-demo/result.json")
  const result = JSON.parse(await readFile(resultPath, "utf8"))
  result.authentication_tag = "0".repeat(64)
  await writeFile(resultPath, JSON.stringify(result))
  assert.equal(JSON.parse(cli(args, 3)).status, "refused")
  assert.equal(
    JSON.parse(cli(["aa", "--plan", "../outside", "--run", "bad", "--json"], 3)).code,
    "LOCAL_AA_INPUT_INVALID",
  )
  console.log(
    JSON.stringify({
      schema: "goppi.native_aa_install_acceptance.v1",
      status: "passed",
      package_sha256: consumer.packageSha256,
      backend: "native",
      pairs: summary.complete_pairs,
      replay_attempts_added: 0,
      paid_provider_calls: 0,
    }),
  )
} finally {
  if (process.env.GOPPI_KEEP_ACCEPTANCE_FIXTURE !== "1")
    await rm(root, { recursive: true, force: true })
  else console.error(`fixture: ${root}`)
}
