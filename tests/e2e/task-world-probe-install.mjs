import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { isSupportedNodeVersion, supportedNodeText } from "../../scripts/supported-node.mjs"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { installConsumerDependencies } from "./consumer-install.mjs"
import { releaseTarballIn } from "./release-tarball.mjs"

if (process.env.GOPPI_DOCKER_TESTS !== "1") {
  throw new Error("Set GOPPI_DOCKER_TESTS=1 for the real Docker installed probe")
}

const repository = fileURLToPath(new URL("../..", import.meta.url))
const temporaryRoot = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-world-probe-install-"))
const image =
  process.env.GOPPI_DOCKER_IMAGE ??
  "node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"

try {
  assert.ok(isSupportedNodeVersion(process.version), `requires ${supportedNodeText}`)
  await releaseTarballIn(repository, temporaryRoot)
  const tarballs = (await readdir(temporaryRoot)).filter((name) => name.endsWith(".tgz"))
  assert.equal(tarballs.length, 1)
  const consumer = join(temporaryRoot, "consumer")
  await mkdir(consumer)
  await writeFile(
    join(consumer, "package.json"),
    JSON.stringify({
      name: "goppi-world-probe-install-consumer",
      private: true,
      type: "module",
      dependencies: { "@ntts9990/goppi": `file:../${basename(tarballs[0])}` },
    }),
  )
  installConsumerDependencies(consumer)
  const bin = join(consumer, "node_modules/.bin/goppi")

  const source = join(temporaryRoot, "source")
  const project = join(temporaryRoot, "project")
  const workspaces = join(temporaryRoot, "workspaces")
  await mkdir(source)
  await mkdir(project)
  await mkdir(workspaces)
  const git = (args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim()
  git(["init", "-q"])
  git(["config", "user.name", "Task World Install Test"])
  git(["config", "user.email", "task-world@example.invalid"])
  await writeFile(join(source, "README.md"), "before\n")
  git(["add", "README.md"])
  git(["commit", "-qm", "base"])
  await writeFile(join(source, "README.md"), "reference fix\n")
  git(["add", "README.md"])
  git(["commit", "-qm", "fix"])

  const attemptId = "installed-world-probe"
  const probe = spawnSync(
    bin,
    [
      "world",
      "check-docker",
      "--fix",
      git(["rev-parse", "HEAD"]),
      "--problem",
      "README describes the previous behavior",
      "--action",
      "edit README to reflect the behavior",
      "--expected",
      "README describes the corrected behavior",
      "--project",
      project,
      "--workspace-root",
      workspaces,
      "--image",
      image,
      "--existing",
      "README.md",
      "--added",
      "new.txt",
      "--attempt",
      attemptId,
    ],
    { cwd: source, encoding: "utf8", timeout: 120_000 },
  )
  assert.equal(probe.error, undefined)
  assert.equal(probe.status, 0, `${probe.stdout}\n${probe.stderr}`)
  assert.equal(probe.stderr, "")
  const observed = JSON.parse(probe.stdout)
  assert.equal(observed.kind, "observed")
  assert.equal(observed.result.agent_execution, "not_observed")
  assert.equal(observed.result.test_execution, "not_observed")
  assert.equal(observed.result.result_persistence, "not_sealed")
  assert.deepEqual(
    observed.result.delta.changes.map(({ path, operation }) => [path, operation]),
    [
      ["README.md", "modify"],
      ["new.txt", "add"],
    ],
  )
  assert.equal(git(["status", "--porcelain=v1"]), "")

  const inspection = spawnSync(
    bin,
    ["world", "show-attempt", "--project", project, "--attempt", attemptId],
    { cwd: source, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(inspection.status, 0, inspection.stderr)
  const inspected = JSON.parse(inspection.stdout)
  assert.equal(inspected.process_receipt_digest, observed.result.process_receipt_digest)
  assert.equal(inspected.mount_check_digest, observed.result.mount_check_digest)
  assert.equal(inspected.cleanup, "removed")

  await rm(source, { recursive: true })
  await rm(join(workspaces, attemptId, "workspace"), { recursive: true })
  const replay = spawnSync(
    bin,
    ["world", "show-observation", "--project", project, "--attempt", attemptId],
    { cwd: consumer, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(replay.status, 0, replay.stderr)
  assert.equal(replay.stderr, "")
  const observation = JSON.parse(replay.stdout)
  assert.equal(observation.schema, "goppi.task_world_attempt_observation.v1")
  assert.equal(observation.fixture_result.content_digest, observed.result.content_digest)
  assert.equal(observation.persistence, "immutable_local_artifact")
  assert.equal(observation.producer_authenticity, "not_established")

  console.log(
    JSON.stringify({
      schema: "goppi.task_world_probe_install_smoke.v1",
      status: "passed",
      node: process.version,
      platform: process.platform,
      changes: observed.result.delta.changes.length,
      agent_execution: observed.result.agent_execution,
      test_execution: observed.result.test_execution,
      result_persistence: observed.result.result_persistence,
      observation_persistence: observation.persistence,
    }),
  )
} finally {
  await rm(temporaryRoot, { recursive: true, force: true })
}
