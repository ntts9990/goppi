import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { isSupportedNodeVersion, supportedNodeText } from "../../scripts/supported-node.mjs"
import { installConsumerDependencies } from "./consumer-install.mjs"
import { releaseTarballIn } from "./release-tarball.mjs"

// Opt-in (GOPPI_DOCKER_TESTS=1): the packed tarball in a fresh project, through the installed CLI
// only: task create, file review, a sealed acceptance test calibrated on the real daemon, then
// task policy, task grant and task run up to its refusal before any claim, with no credential
// configured and then with an unusable one. Nothing contacts a provider. Like a real first policy,
// `task policy` mints this account's host key if none exists (macOS
// ~/Library/Application Support/Goppi/authorizations, Linux ~/.local/state/goppi/authorizations);
// the run refuses before either host record, so no authorization is consumed.
//
// This is not the whole installed sequence of the PRD's first-use appendix: `task run` with a real
// credential, `task recover`, `task evaluate` and `task result` of a dispatched attempt need the
// provider, and remain for the separately authorized live rehearsal.

if (process.env.GOPPI_DOCKER_TESTS !== "1") {
  console.log("skipped: set GOPPI_DOCKER_TESTS=1")
  process.exit(0)
}
const docker = process.env.GOPPI_DOCKER_EXECUTABLE ?? "docker"
const testImage =
  process.env.GOPPI_DOCKER_IMAGE ??
  "node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
const piImage = process.env.GOPPI_DOCKER_PI_IMAGE ?? "goppi-pi:1.8.0"
const gatewayImage = process.env.GOPPI_DOCKER_GATEWAY_IMAGE ?? testImage
/**
 * Plainly synthetic and too short for the leak scan; it must be refused before any claim.
 */
const SYNTHETIC_KEY = "not-a-key"

const repository = fileURLToPath(new URL("../..", import.meta.url))
// The grant directory must be reached without a symbolic link (macOS /tmp and /var are links).
const temporary = await realpath(await mkdtemp(join(tmpdir(), "goppi-live-install-")))
const started = Date.now()

function repoDigest(name) {
  const digests = JSON.parse(
    execFileSync(docker, ["image", "inspect", name, "--format", "{{json .RepoDigests}}"], {
      encoding: "utf8",
    }),
  )
  assert.ok(Array.isArray(digests) && typeof digests[0] === "string", `pin ${name}`)
  return digests[0]
}

async function privateJson(name, value) {
  const path = join(temporary, "inputs", name)
  await writeFile(path, JSON.stringify(value), { mode: 0o600 })
  return path
}

try {
  assert.ok(isSupportedNodeVersion(process.version), `requires ${supportedNodeText}`)
  await releaseTarballIn(repository, temporary)
  const tarballs = (await readdir(temporary)).filter((name) => name.endsWith(".tgz"))
  assert.equal(tarballs.length, 1)
  const tarballSha256 = createHash("sha256")
    .update(await readFile(join(temporary, tarballs[0])))
    .digest("hex")
  const consumer = join(temporary, "consumer")
  await mkdir(consumer)
  await writeFile(
    join(consumer, "package.json"),
    JSON.stringify({
      name: "goppi-live-install-consumer",
      private: true,
      type: "module",
      dependencies: { "@ntts9990/goppi": `file:../${basename(tarballs[0])}` },
    }),
  )
  installConsumerDependencies(consumer)
  const bin = join(consumer, "node_modules/.bin/goppi")
  // No credential reaches the installed CLI from this process's environment.
  const environment = { ...process.env }
  for (const name of ["EXAMPLE_PROVIDER_API_KEY"]) delete environment[name]
  const argvs = []
  const goppi = (args, env = environment) => {
    argvs.push(args)
    return spawnSync(bin, args, { cwd: consumer, encoding: "utf8", timeout: 300_000, env })
  }

  const source = join(temporary, "source")
  const project = join(temporary, "project")
  const workspaces = join(temporary, "task-workspaces")
  const calibration = join(temporary, "calibration")
  const attempts = join(temporary, "attempts")
  const grants = join(temporary, "grants")
  for (const path of [source, project, workspaces, calibration, attempts, grants])
    await mkdir(path, { mode: 0o700 })
  await mkdir(join(temporary, "inputs"), { mode: 0o700 })
  await mkdir(join(source, "src"))
  const git = (args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim()
  git(["init", "-q"])
  git(["config", "user.name", "Live Install Test"])
  git(["config", "user.email", "live-install@example.invalid"])
  await writeFile(join(source, "src/state.js"), "export const state = 'damaged'\n")
  git(["add", "."])
  git(["commit", "-qm", "base"])
  const base = git(["rev-parse", "HEAD"])
  await writeFile(join(source, "src/state.js"), "export const state = 'pending'\n")
  git(["add", "."])
  git(["commit", "-qm", "fix"])
  const fix = git(["rev-parse", "HEAD"])
  git(["checkout", "-q", "-b", "known-wrong", base])
  await writeFile(join(source, "src/state.js"), "export const state = 'partial'\n")
  git(["add", "."])
  git(["commit", "-qm", "wrong"])
  const wrong = git(["rev-parse", "HEAD"])

  const scopeArgs = [
    "--repo",
    source,
    "--fix",
    fix,
    "--problem",
    "damaged state should be pending",
    "--action",
    "read state",
    "--expected",
    "pending",
    "--include",
    "src/state.js",
  ]
  const scope = goppi(["world", "select-files", ...scopeArgs])
  assert.equal(scope.status, 0, scope.stderr)
  const created = goppi([
    "task",
    "create",
    ...scopeArgs,
    "--scope-digest",
    JSON.parse(scope.stdout).content_digest,
    "--project",
    project,
    "--workspace-root",
    workspaces,
  ])
  assert.equal(created.status, 0, created.stderr)
  const taskId = JSON.parse(created.stdout).task_id
  const task = ["--project", project, "--task", taskId]
  const manifest = JSON.parse(goppi(["task", "files", ...task]).stdout)
  const reviewed = goppi([
    "task",
    "review",
    ...task,
    "--manifest",
    manifest.content_digest,
    "--decision",
    "acceptable",
    "--review-file",
    await privateJson("review.json", {
      schema: "goppi.task_world_file_review_input.v1",
      reviewer_label: "synthetic-file-reviewer",
      reason: "Synthetic fixture content inspected",
    }),
  ])
  assert.equal(reviewed.status, 0, reviewed.stderr)
  const testCreated = goppi([
    "task",
    "test",
    "create",
    ...task,
    "--file",
    await privateJson("test.json", {
      schema: "goppi.task_world_acceptance_input.v2",
      requirement: "Show pending state instead of damaged",
      // The exercise prints what it observes; the hidden judge reads only that observation.
      exercise_script: [
        "import {readFileSync} from 'node:fs'",
        "process.stdout.write(JSON.stringify({content:readFileSync('/work/src/state.js','utf8')}))",
      ].join("\n"),
      judge_script: [
        "import {readFileSync} from 'node:fs'",
        "const ended=JSON.parse(readFileSync('/work/observation.json','utf8'))",
        "let content=''",
        "try{content=String(JSON.parse(readFileSync('/work/stdout','utf8')).content)}catch{}",
        "const pass=ended.termination==='completed'&&ended.exit_code===0&&content.includes(\"'pending'\")",
        "process.stdout.write(JSON.stringify({schema:'goppi.task_world_acceptance_verdict.v1',verdict:pass?'accept':'reject',reason:'state check'}))",
      ].join("\n"),
      image_repo_digest: testImage,
      timeout_ms: 10_000,
      author_label: "synthetic-test-author",
    }),
  ])
  assert.equal(testCreated.status, 0, testCreated.stderr)
  const testId = JSON.parse(testCreated.stdout).test_id
  const testArgs = [...task, "--test", testId]
  assert.equal(
    goppi([
      "task",
      "test",
      "review",
      ...testArgs,
      "--file",
      await privateJson("test-review.json", {
        schema: "goppi.task_world_acceptance_review_input.v2",
        reviewer_label: "synthetic-test-reviewer",
        decision: "approve",
        reason: "Synthetic test source and requirement reviewed",
        requirement_and_source_reviewed: true,
        target_patch_seen: false,
        reference_fix_seen: false,
        exercise_reports_observations_only: true,
      }),
    ]).status,
    0,
  )
  assert.equal(goppi(["task", "test", "seal", ...testArgs]).status, 0)
  const calibrated = goppi([
    "task",
    "test",
    "calibrate",
    ...testArgs,
    "--workspace-root",
    calibration,
    "--docker",
    docker,
    "--file",
    await privateJson("calibration.json", {
      schema: "goppi.task_world_calibration_input.v1",
      known_wrong_commit: wrong,
      known_wrong_reason: "Plausible partial state that still violates the requirement",
      alternative: {
        kind: "not_available",
        reason: "No independently reviewed valid alternative was prepared",
        reviewer_label: "synthetic-alternative-reviewer",
        reviewed_before_candidate: true,
      },
    }),
  ])
  assert.equal(calibrated.status, 0, `${calibrated.stdout}${calibrated.stderr}`)
  assert.equal(JSON.parse(calibrated.stdout).state, "controls_match_local_unverified")

  // policy -> grant -> run, exactly as the installed help names them.
  const help = goppi(["task", "--help"])
  for (const usage of [
    "goppi task policy --project <evidence-directory> --task <id> --policy-file",
    "goppi task grant --project <evidence-directory> --task <id> --authorization-file",
    "goppi task run --project <evidence-directory> --task <id> --workspace-root",
  ])
    assert.ok(help.stdout.includes(usage), usage)
  const policy = goppi([
    "task",
    "policy",
    ...task,
    "--docker",
    docker,
    "--policy-file",
    await privateJson("policy.json", {
      schema: "goppi.task_world_execution_policy_input.v2",
      test_id: testId,
      pi_image_repo_digest: repoDigest(piImage),
      gateway_image_repo_digest: repoDigest(gatewayImage),
      provider: "openai_compatible",
      endpoint: "https://api.example-provider.test/v1",
      model: "example-model-1",
      credential_env: "EXAMPLE_PROVIDER_API_KEY",
      allowed_new_paths: [],
      max_gateway_requests: 4,
      max_gateway_request_bytes: 256 * 1024,
      max_output_tokens: 1024,
      workload_timeout_ms: 300_000,
      max_reported_cost_usd: 0.5,
    }),
  ])
  assert.equal(policy.status, 0, policy.stderr)
  const sealedPolicy = JSON.parse(policy.stdout)
  assert.equal(sealedPolicy.next_action, "seal_grant")
  const grantFile = join(grants, "grant.json")
  const grant = goppi([
    "task",
    "grant",
    ...task,
    "--authorization-file",
    await privateJson("authorization.json", {
      schema: "goppi.task_world_execution_authorization_input.v1",
      operator_label: "synthetic-operator",
      expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
      max_gateway_requests: 4,
      max_reported_cost_usd: 0.25,
      accepts_unverified_local_review: true,
      reported_cost_is_not_provider_billing_cap: true,
    }),
    "--grant-out",
    grantFile,
  ])
  assert.equal(grant.status, 0, grant.stderr)
  assert.equal(JSON.parse(grant.stdout).policy_digest, sealedPolicy.policy_digest)
  const grantHuman = goppi([
    "task",
    "grant",
    ...task,
    "--authorization-file",
    join(temporary, "inputs", "authorization.json"),
    "--grant-out",
    join(grants, "grant-human.json"),
    "--human",
  ])
  assert.equal(grantHuman.status, 0, grantHuman.stderr)
  assert.match(grantHuman.stdout, /then run goppi task run --project <evidence-directory>/u)

  const run = ["task", "run", ...task, "--workspace-root", attempts, "--grant-file", grantFile]
  const runDocker = [...run, "--docker", docker]
  const missing = goppi(runDocker)
  assert.equal(missing.status, 3, missing.stdout)
  assert.equal(missing.stdout, "")
  const refusal = JSON.parse(missing.stderr).error
  assert.equal(refusal.code, "credential_missing")
  assert.equal(refusal.grant_consumption, "not_consumed")
  assert.equal(refusal.grant_consumed, false)
  assert.deepEqual(refusal.provider_contact, { state: "not_contacted" })
  assert.equal(refusal.next_action, "configure_credential")
  // --human prints three lines and keeps the full text in a private record file. Its temporary
  // folder is inside this test's own folder, so no record stays behind.
  const records = join(temporary, "records")
  await mkdir(records, { mode: 0o700 })
  const refusedHuman = async (code, env = environment) => {
    const output = goppi([...runDocker, "--human"], { ...env, TMPDIR: records })
    assert.equal(output.status, 3, output.stderr)
    assert.equal(output.stdout, "")
    const lines = output.stderr.trimEnd().split("\n")
    assert.equal(lines.length, 3, output.stderr)
    assert.equal(lines[0], `ERROR: ${code}`)
    assert.equal(
      lines[1],
      "Cases: 0; passed: 0; failed: 0; unknown: 0; grant not_consumed; provider not_contacted; next configure_credential",
    )
    const path = lines[2].replace(/^Record: /u, "")
    assert.ok(path.startsWith(join(records, "goppi-task-output-")), lines[2])
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    const saved = await readFile(path, "utf8")
    const record = JSON.parse(saved)
    assert.equal(record.exit_code, 3)
    assert.equal(record.reason, code)
    assert.equal(JSON.parse(record.stderr).error.code, code)
    return { output, saved, fullText: record.full_text }
  }
  const missingHuman = await refusedHuman("credential_missing")
  assert.match(
    missingHuman.fullText,
    /Set EXAMPLE_PROVIDER_API_KEY in the environment of goppi task run/u,
  )
  assert.match(missingHuman.fullText, /The grant was not consumed and no provider was contacted/u)

  // A configured key too short to scan is refused before any host check; it is never
  // echoed or saved in a record, and it never reaches argv.
  const withSyntheticKey = { ...environment, EXAMPLE_PROVIDER_API_KEY: SYNTHETIC_KEY }
  const conflicting = goppi(runDocker, withSyntheticKey)
  assert.equal(conflicting.status, 3)
  assert.equal(JSON.parse(conflicting.stderr).error.code, "credential_invalid")
  const conflictingHuman = await refusedHuman("credential_invalid", withSyntheticKey)
  for (const output of [missing, missingHuman.output, conflicting, conflictingHuman.output])
    assert.doesNotMatch(`${output.stdout}${output.stderr}`, new RegExp(SYNTHETIC_KEY, "u"))
  for (const { saved } of [missingHuman, conflictingHuman])
    assert.ok(!saved.includes(SYNTHETIC_KEY))
  for (const args of argvs) assert.ok(!args.some((arg) => arg.includes(SYNTHETIC_KEY)))

  // Nothing was claimed, copied or dispatched: the policy's one attempt is still available.
  const shown = JSON.parse(goppi(["task", "show", ...task]).stdout)
  assert.equal(shown.execution_gate, "policy_prepared")
  assert.equal(shown.policy_attempt, "available")
  assert.deepEqual(await readdir(attempts), [])
  const result = JSON.parse(goppi(["task", "result", ...task]).stdout)
  assert.deepEqual(result.attempt.live.provider_contact, { state: "not_contacted" })

  console.log(
    JSON.stringify({
      smoke: "task_world_live_install_docker",
      tarball_sha256: tarballSha256,
      task_run: "refused_before_claim_without_credential",
      elapsed_ms: Date.now() - started,
    }),
  )
} finally {
  await rm(temporary, { recursive: true, force: true })
}
