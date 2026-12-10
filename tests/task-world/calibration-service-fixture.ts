import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import {
  createTaskWorldAcceptanceCandidate,
  reviewTaskWorldAcceptanceCandidate,
  sealTaskWorldAcceptance,
} from "../../src/application/task-world/acceptance-service.js"
import { createTaskWorldCandidateScope } from "../../src/application/task-world/candidate-scope.js"
import {
  createTaskWorldTask,
  readTaskWorldFileManifest,
  recordTaskWorldFileReview,
} from "../../src/application/task-world/task-service.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import type { TaskWorldCalibrationControlRecordV2 } from "../../src/contracts/task-world-calibration.js"
import { openTaskWorldCalibrationStore } from "../../src/runtime/task-world-calibration-store.js"
import { rebindDockerOwnerScopeFixture } from "../runtime/docker-owner-scope-fixture.js"
import { createFakeDockerPi, type FakeDockerPiConfig } from "../runtime/fake-docker-pi.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"

// Shared by the calibration service tests; each test file gets its own module instance.
const roots: string[] = []
// An isolated-judge calibration runs eleven fake containers, each an exercise or a judge.
export const FAKE_CALIBRATION_TIMEOUT_MS = 120_000

/** Call from `afterEach`: removes the task roots this file's tests made. */
export async function cleanupCalibrationFixtures(): Promise<void> {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
}

const IMAGE = `node@sha256:${"a".repeat(64)}`

/** The fake exercise observes whether `src/state.js` is the reference's, and its judge accepts that. */
export const STATE_ACCEPT = { path: "src/state.js", includes: "'pending'" } as const

export type ReadyTask = Awaited<ReturnType<typeof readyTask>>

export function fakeDocker(fixture: ReadyTask, config: Partial<FakeDockerPiConfig>) {
  return createFakeDockerPi(
    fixture.root,
    { [IMAGE]: { id: `sha256:${"1".repeat(64)}`, env: ["PATH=/usr/local/bin:/usr/bin:/bin"] } },
    { journal: join(fixture.root, "unused-journal"), ...config },
  )
}

export function testStore(fixture: ReadyTask): string {
  return join(fixture.projectRoot, ".goppi/task-world-tests", fixture.taskId, fixture.testId)
}

export async function stored(fixture: ReadyTask) {
  return (
    await openTaskWorldCalibrationStore(fixture.projectRoot, fixture.taskId, fixture.testId)
  ).inspect()
}

/** The stored control records, each as the isolated-judge record every new calibration writes. */
export async function controlRecords(
  fixture: ReadyTask,
): Promise<(TaskWorldCalibrationControlRecordV2 & { expected_verdict: string })[]> {
  const { intent, controls } = await stored(fixture)
  if (intent?.schema !== "goppi.task_world_calibration_intent.v2")
    throw new Error("expected an isolated-judge calibration")
  return controls.map((record) => {
    if (record.schema !== "goppi.task_world_calibration_control.v2")
      throw new Error("expected an isolated-judge control record")
    const control = intent.controls.find((item) => item.control_id === record.control_id)
    return { ...record, expected_verdict: control?.expected_verdict ?? "" }
  })
}

export async function controlRecord(
  fixture: ReadyTask,
  controlId: string,
): Promise<TaskWorldCalibrationControlRecordV2> {
  const record = (await controlRecords(fixture)).find((item) => item.control_id === controlId)
  if (record === undefined) throw new Error(`control ${controlId} is not recorded`)
  const { expected_verdict: _expected, ...own } = record
  return own
}

/** Removes a control's judge journal and copy, as before its judge was reserved. */
export async function forgetJudge(
  fixture: ReadyTask,
  record: TaskWorldCalibrationControlRecordV2,
): Promise<void> {
  const judgeId = record.judge?.attempt_id
  if (judgeId === undefined) throw new Error("expected a judge run")
  await rm(join(fixture.projectRoot, ".goppi/docker-attempts", judgeId), { recursive: true })
  await rm(join(fixture.calibrationRoot, judgeId), { recursive: true })
}

export async function readyTask(referenceOnlyUnselected = false, knownWrongExtraFiles = 0) {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-a2-native-calibration-"))
  roots.push(root)
  const source = join(root, "source")
  const projectRoot = join(root, "project")
  const workspaceRoot = join(root, "candidate-workspaces")
  const calibrationRoot = join(root, "calibration-workspaces")
  for (const path of [source, projectRoot, workspaceRoot, calibrationRoot])
    await mkdir(path, { mode: 0o700 })
  const git = (args: readonly string[]) =>
    execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim()
  git(["init", "-q"])
  git(["config", "user.name", "Calibration Test"])
  git(["config", "user.email", "calibration@example.invalid"])
  await mkdir(join(source, "src"))
  await writeFile(join(source, "src/state.js"), "export const state = 'damaged'\n")
  const extra = Array.from({ length: knownWrongExtraFiles }, (_, index) => `src/part-${index}.js`)
  for (const path of extra) await writeFile(join(source, path), "export const part = 0\n")
  git(["add", "."])
  git(["commit", "-qm", "base"])
  const base = git(["rev-parse", "HEAD"])
  if (referenceOnlyUnselected) {
    await writeFile(join(source, "README.md"), "Reference changes an unselected file\n")
    git(["add", "README.md"])
  } else {
    await writeFile(join(source, "src/state.js"), "export const state = 'pending'\n")
    git(["add", "src/state.js"])
  }
  git(["commit", "-qm", "reference"])
  const fix = git(["rev-parse", "HEAD"])
  git(["checkout", "-q", "-b", "known-wrong", base])
  await writeFile(join(source, "src/state.js"), "export const state = 'partial'\n")
  for (const path of extra) await writeFile(join(source, path), "export const part = 1\n")
  git(["add", "."])
  git(["commit", "-qm", "wrong"])
  const wrong = git(["rev-parse", "HEAD"])
  const taskId = `task-${randomBytes(16).toString("hex")}`
  const testId = `test-${randomBytes(16).toString("hex")}`
  const selection = {
    schema: "goppi.task_world_candidate_scope_request.v1",
    draft: {
      schema: "goppi.task_world_draft_request.v1",
      repository_path: source,
      fix_commit: fix,
      problem: "damaged state should be pending",
      action: "read state",
      expected: "pending",
    },
    // One directory selector: a scope names at most 32 selectors.
    include: extra.length === 0 ? ["src/state.js"] : ["src/"],
  }
  await createTaskWorldTask({
    schema: "goppi.task_world_task_create_request.v1",
    task_id: taskId,
    project_root: projectRoot,
    workspace_root: workspaceRoot,
    selection,
    expected_scope_digest: createTaskWorldCandidateScope(selection).content_digest,
  })
  const manifest = await readTaskWorldFileManifest(projectRoot, taskId)
  await recordTaskWorldFileReview({
    project_root: projectRoot,
    task_id: taskId,
    manifest_digest: manifest?.content_digest,
    decision: "acceptable",
    reviewer_label: "file-reviewer",
    reason: "Selected file inspected",
  })
  await createTaskWorldAcceptanceCandidate({
    project_root: projectRoot,
    task_id: taskId,
    test_id: testId,
    requirement: "Show pending state",
    exercise_script:
      "import {readFileSync} from 'node:fs';process.stdout.write(JSON.stringify({content:readFileSync('/work/src/state.js','utf8')}))",
    judge_script:
      "process.stdout.write(JSON.stringify({schema:'goppi.task_world_acceptance_verdict.v1',verdict:'accept',reason:'fixture'}))",
    image_repo_digest: `node@sha256:${"a".repeat(64)}`,
    timeout_ms: 10_000,
    author_label: "test-author",
  })
  await reviewTaskWorldAcceptanceCandidate({
    project_root: projectRoot,
    task_id: taskId,
    test_id: testId,
    reviewer_label: "test-reviewer",
    decision: "approve",
    reason: "Requirement and test inspected",
    requirement_and_source_reviewed: true,
    target_patch_seen: false,
    reference_fix_seen: false,
    exercise_reports_observations_only: true,
  })
  await sealTaskWorldAcceptance(projectRoot, taskId, testId)
  return { root, source, projectRoot, workspaceRoot, calibrationRoot, taskId, testId, fix, wrong }
}

export function calibrationInput(fixture: ReadyTask) {
  return {
    project_root: fixture.projectRoot,
    workspace_root: fixture.calibrationRoot,
    task_id: fixture.taskId,
    test_id: fixture.testId,
    docker_executable: "/missing-goppi-docker",
    input: {
      schema: "goppi.task_world_calibration_input.v1",
      known_wrong_commit: fixture.wrong,
      known_wrong_reason: "Plausible partial patch",
      alternative: {
        kind: "not_available",
        reason: "No reviewed alternative",
        reviewer_label: "alternative-reviewer",
        reviewed_before_candidate: true,
      },
    },
  }
}

export async function rewriteBoundReservation(
  path: string,
  change: (reservation: Record<string, unknown>) => Record<string, unknown>,
  historicalProfile = false,
): Promise<void> {
  const previousReservationText = await readFile(path, "utf8")
  const stored = JSON.parse(previousReservationText) as Record<string, unknown>
  const schema = stored["schema"]
  if (
    schema !== "goppi.docker_attempt_reservation_bound.v1" &&
    (schema !== "goppi.docker_attempt_reservation_bound.v2" ||
      stored["journal_profile"] !== "task_world_calibration_pre_mount_closure.v1")
  )
    throw new Error("expected bound Docker reservation")
  const targetSchema = historicalProfile ? "goppi.docker_attempt_reservation_bound.v1" : schema
  const payload = {
    schema: targetSchema,
    reservation: change(stored["reservation"] as Record<string, unknown>),
    daemon_binding: stored["daemon_binding"],
    ...(targetSchema === "goppi.docker_attempt_reservation_bound.v2"
      ? { journal_profile: stored["journal_profile"] }
      : {}),
  }
  const domain =
    targetSchema === "goppi.docker_attempt_reservation_bound.v2"
      ? "goppi:docker-attempt-reservation-bound:v2"
      : "goppi:docker-attempt-reservation-bound:v1"
  const envelopeDigest = calculateLengthPrefixedSha256([domain, canonicalJson(payload)])
  await writeFile(
    path,
    `${canonicalJson({
      ...payload,
      content_digest: envelopeDigest,
    })}\n`,
  )
  const journal = dirname(path)
  await rebindDockerOwnerScopeFixture(journal, previousReservationText)
  for (const artifact of [
    "05-container-create-intent-00000001.json",
    "06-container-create-outcome.json",
  ])
    if (existsSync(join(journal, artifact))) {
      const artifactPath = join(journal, artifact)
      const record = JSON.parse(await readFile(artifactPath, "utf8")) as Record<string, unknown>
      const { content_digest: _digest, ...recordPayload } = record
      const rebound = { ...recordPayload, reservation_envelope_digest: envelopeDigest }
      await writeFile(
        artifactPath,
        `${canonicalJson({
          ...rebound,
          content_digest: calculateLengthPrefixedSha256([
            artifact.startsWith("05-")
              ? "goppi:docker-container-create-intent:v1"
              : "goppi:docker-container-create-outcome:v1",
            canonicalJson(rebound),
          ]),
        })}\n`,
      )
    }
}
