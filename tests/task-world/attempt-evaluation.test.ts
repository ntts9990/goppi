import { createHash } from "node:crypto"
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join, relative } from "node:path"

import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { evaluateTaskWorldPiAttempt } from "../../src/application/task-world/attempt-evaluation.js"
import { readTaskWorldTask } from "../../src/application/task-world/task-service.js"
import { taskWorldAttemptRawSha256 } from "../../src/contracts/task-world-attempt-evaluation.js"
import { GOPPI_IGNORE_FILE } from "../../src/project/layout.js"
import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import { openTaskWorldExecutionStore } from "../../src/runtime/task-world-execution-store.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"
import {
  acceptanceCreates,
  attemptConfig,
  gatewayCreates,
  PENDING,
  ranAttempt,
} from "./attempt-evaluation-fixture.js"
import {
  CALIBRATION_IMAGE,
  candidateCreates,
  cleanupExecutionFixtures,
  cli,
  disposeExecutionSnapshot,
  expectOneTaskResult,
  mcpGetTask,
  podStarts,
  readyPolicy,
  snapshotPolicy,
} from "./execution-run-fixture.js"

// The provider credentials this build's one profile's gateway holds, none, unless a test stands
// in a later profile whose gateway holds a provider key.
const profile = vi.hoisted(() => ({ gatewayCredentials: null as readonly string[] | null }))
vi.mock("../../src/runtime/docker-contracts.js", async (importOriginal) => {
  const contracts = await importOriginal<typeof import("../../src/runtime/docker-contracts.js")>()
  return {
    ...contracts,
    taskWorldPiGatewayCredentialNames: (name: string) =>
      profile.gatewayCredentials ?? contracts.taskWorldPiGatewayCredentialNames(name),
  }
})

// The v5 request needs a nonzero candidate UID and GID; the fake flow needs POSIX ownership.
const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe

afterEach(async () => {
  profile.gatewayCredentials = null
  await cleanupExecutionFixtures()
})
afterAll(disposeExecutionSnapshot)

// One of five fake Docker attempt evaluation files, with attempt-evaluation-refusals,
// attempt-evaluation-unreadable, attempt-evaluation-acceptance-runs and
// attempt-evaluation-candidate-output, kept apart so Vitest's shards can run them at once
// (docs/LOCAL_CI.md). This one seals and judges patches.
describeFlow("sealing a fixture attempt's patch and running its sealed test (fake Docker)", () => {
  it("seals an accepted patch, runs the sealed test once and shows one state everywhere", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    expect(attempt.run).toMatchObject({
      execution: "observed",
      patch_receipt: "not_sealed",
      acceptance_run: "not_applicable",
    })
    const taskBefore = scanTaskWorldWorkspace(attempt.taskWorkspace).files
    const copyBefore = scanTaskWorldWorkspace(attempt.attemptWorkspace).files
    expect((await expectOneTaskResult(attempt.project, attempt.taskId)).attempt).toMatchObject({
      attempt_id: attempt.policy.attempt_id,
      evaluation_attempt_id: null,
      delta: { changed_paths: ["src/state.js"], scope_violations: [] },
      reason_code: null,
    })
    const startsBefore = podStarts(await attempt.fake.calls())
    const gatewaysBefore = gatewayCreates(await attempt.fake.calls())
    const first = await attempt.evaluate()
    expect(first).toMatchObject({
      schema: "goppi.task_world_attempt_evaluation_result.v1",
      task_id: attempt.taskId,
      attempt_id: attempt.policy.attempt_id,
      execution_gate: "attempt_recorded",
      patch_receipt: "sealed",
      acceptance_run: "observed_accept_local_unverified",
      reason_code: "verifier_accept",
      refusals: [],
      executor_code: null,
      acceptance_authority: "local_controls_unverified",
      merge_authority: "none",
      verdict_integrity: "candidate_code_outside_judge_container",
      next_action: "inspect_attempt_result",
    })
    expect(first.evaluation_attempt_id).toMatch(/^acc-[a-f0-9]{32}$/u)

    // The seal holds the attempt's exact after bytes in the `60` observation's order and states.
    const seal = await attempt.seal()
    const observation = await (
      await openDockerAttemptReader(attempt.project)
    ).readTaskWorldPiObservation(attempt.policy.attempt_id)
    expect(seal).toMatchObject({
      attempt_id: attempt.policy.attempt_id,
      observation_digest: observation?.content_digest,
      termination_reason: "completed",
      exit_code: 0,
      attempt_copy: "matches_observation",
      controls: "matches_request",
      git_entry: "absent",
      task_workspace: "matches_record",
      attribution: "unattributed",
      writer_exclusivity: "same_user_not_excluded",
    })
    expect(
      seal?.changes.map(({ path, operation, before, after }) => ({
        path,
        operation,
        before,
        after,
      })),
    ).toEqual(observation?.changes)
    const sealedBytes = Buffer.from(seal?.changes[0]?.after_base64 ?? "", "base64")
    expect(taskWorldAttemptRawSha256(sealedBytes)).toBe(observation?.changes[0]?.after?.sha256)
    expect(sealedBytes.toString("utf8")).toBe(PENDING)
    const record = await attempt.record()
    expect(record).toMatchObject({
      schema: "goppi.task_world_attempt_acceptance.v2",
      generation: 0,
      attempt_id: first.evaluation_attempt_id,
      judge_try: 0,
      patch_seal_digest: seal?.content_digest,
      exercise: {
        attempt_id: first.evaluation_attempt_id,
        termination_reason: "completed",
        exit_code: 0,
      },
      judge: { termination_reason: "completed", exit_code: 0 },
      verdict: "accept",
      evidence_state: "observed_verdict",
      apply_status: "applied",
      verdict_integrity: "candidate_code_outside_judge_container",
    })
    // Only the judge's output is kept as text; the exercise's stays bytes in the Docker store.
    expect(
      record?.schema === "goppi.task_world_attempt_acceptance.v2" && record.judge?.stdout_text,
    ).toContain("fake judge")

    // A repeated call reuses the seal, the record and the exercise and judge containers.
    expect(await attempt.evaluate()).toEqual(first)
    const calls = await attempt.fake.calls()
    // Only the two acceptance containers started: no Pi candidate or gateway was created again.
    expect(acceptanceCreates(calls)).toBe(2)
    expect(podStarts(calls)).toBe(startsBefore + 2)
    expect(candidateCreates(calls)).toBe(1)
    expect(gatewayCreates(calls)).toBe(gatewaysBefore)
    expect(scanTaskWorldWorkspace(attempt.taskWorkspace).files).toEqual(taskBefore)
    expect(scanTaskWorldWorkspace(attempt.attemptWorkspace).files).toEqual(copyBefore)

    // The view, the recover result and the evaluation result classify the attempt alike.
    const view = await readTaskWorldTask(attempt.project, attempt.taskId)
    const recovered = await cli([
      "recover",
      "--project",
      attempt.project,
      "--task",
      attempt.taskId,
      "--docker",
      attempt.fake.executable,
    ])
    expect(recovered.code, recovered.stderr).toBe(0)
    for (const surface of [view, JSON.parse(recovered.stdout)])
      expect(surface).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "observed_accept_local_unverified",
      })
    expect(view?.next_action).toBe("inspect_attempt_result")
    const shown = await cli(["show", "--project", attempt.project, "--task", attempt.taskId])
    expect(shown.stdout).toBe(`${JSON.stringify(view)}\n`)
    const human = await cli([
      "show",
      "--project",
      attempt.project,
      "--task",
      attempt.taskId,
      "--human",
    ])
    expect(human.stdout).toContain("accepted by the sealed acceptance test in a local run")
    expect(human.stdout).toContain("grants no merge authority")
    const mcp = await mcpGetTask(attempt.project, attempt.taskId)
    const result = await expectOneTaskResult(attempt.project, attempt.taskId)
    expect(result.view).toEqual(view)
    expect(result.attempt).toMatchObject({
      evaluation_attempt_id: first.evaluation_attempt_id,
      reason_code: "verifier_accept",
    })
    // The MCP result states the accept and that it is local and unverified, as codes.
    expect(mcp.structuredContent).toMatchObject({
      verdict: {
        value: "observed_accept_local_unverified",
        authority: "local_controls_unverified",
      },
      limits: { codes: expect.arrayContaining(["acceptance_local_unverified"]) },
    })
    // The candidate's code ran apart from the judge, so the retired profile's limit is not named.
    expect(JSON.stringify(mcp.structuredContent)).not.toContain(
      "candidate_code_shares_test_process",
    )
    const resultArgs = ["result", "--project", attempt.project, "--task", attempt.taskId]
    const resultJson = await cli(resultArgs)
    const resultText = await cli([...resultArgs, "--human"])
    // Public outputs carry states and codes, never the hidden test, its output, a review reason,
    // the grant or the evaluator-only root (S11).
    const grant = JSON.parse(
      await readFile(
        join(attempt.project, ".goppi/task-world-tasks", attempt.taskId, "35-execution-grant.json"),
        "utf8",
      ),
    ) as { authorization_id: string; authorized_by: string }
    for (const text of [
      shown.stdout,
      human.stdout,
      recovered.stdout,
      mcp.text,
      JSON.stringify(mcp.structuredContent),
      JSON.stringify(first),
      resultJson.stdout,
      resultText.stdout,
    ])
      for (const secret of [
        attempt.fixture.script,
        "readFileSync(",
        "state check",
        "fake calibration",
        "goppi.task_world_calibration_input_check.v1",
        "Show pending state instead of damaged",
        "Selected file inspected for hidden answer leakage",
        "Requirement and test source reviewed before candidate patch",
        grant.authorization_id,
        grant.authorized_by,
        attempt.fixture.calibrationRoot,
      ])
        expect(text).not.toContain(secret)

    // Result is read without Docker or a write (S9) and is replayed from the project alone after
    // the source, the task workspace, the attempt copy and the evaluator root are gone (S8).
    const callsBefore = (await attempt.fake.calls()).length
    const treeBefore = await projectTreeDigest(attempt.project)
    expect(await cli(resultArgs)).toEqual(resultJson)
    expect((await attempt.fake.calls()).length).toBe(callsBefore)
    expect(await projectTreeDigest(attempt.project)).toBe(treeBefore)
    for (const gone of [
      attempt.fixture.source,
      attempt.taskWorkspace,
      attempt.attemptRoot,
      attempt.fixture.calibrationRoot,
    ])
      await rm(gone, { recursive: true, force: true })
    expect(await cli(resultArgs)).toEqual(resultJson)
    expect(await cli([...resultArgs, "--human"])).toEqual(resultText)
    expect((await attempt.fake.calls()).length).toBe(callsBefore)
    // At least three times the slowest of six release runs on GitHub's runners: 115 s.
  }, 360_000)

  it("names why a sealed patch has no run when the executor refused its evaluation, until one runs", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    // No Docker executable: the call is refused before any generation, the patch stays sealed, and
    // the stored result names the refusal for every surface, not only this call's output.
    const noDocker = await evaluateTaskWorldPiAttempt({
      project_root: attempt.project,
      task_id: attempt.taskId,
      workspace_root: attempt.fixture.calibrationRoot,
      docker_executable: join(attempt.fixture.root, "no-docker"),
    })
    expect(noDocker).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "not_run",
      reason_code: "docker_unavailable",
      executor_code: "DOCKER_UNAVAILABLE",
      next_action: "evaluate_attempt",
    })
    expect((await expectOneTaskResult(attempt.project, attempt.taskId)).attempt).toMatchObject({
      reason_code: "docker_unavailable",
    })
    // The note itself adds the ignore file that a project of an earlier version does not have. The
    // call above made the file with an earlier write, so this records the same note alone.
    const store = await openTaskWorldExecutionStore(attempt.project, attempt.taskId)
    const note = await store.readEvaluationNotRun()
    if (note === null) throw new Error("no note")
    await rm(join(attempt.project, GOPPI_IGNORE_FILE.path))
    await store.recordEvaluationNotRun(note)
    expect(await readFile(join(attempt.project, GOPPI_IGNORE_FILE.path), "utf8")).toBe("*\n")
    // The calibrated image gone: the next refused call replaces the note.
    await attempt.fake.configure({
      missingImageAfter: { reference: CALIBRATION_IMAGE, inspections: 0 },
    })
    expect(await attempt.evaluate()).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "not_run",
      reason_code: "image_unavailable",
      executor_code: "IMAGE_UNAVAILABLE",
      next_action: "evaluate_attempt",
    })
    // Once a generation runs, the note names nothing: the run's own record does.
    await attempt.fake.configure({
      missingImageAfter: { reference: CALIBRATION_IMAGE, inspections: 1_000_000 },
    })
    expect(await attempt.evaluate()).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "observed_accept_local_unverified",
      reason_code: "verifier_accept",
      executor_code: null,
    })
  }, 180_000)

  it("returns a refusal when it cannot record a pre-run executor refusal", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    const notePath = join(
      attempt.project,
      ".goppi/task-world-tasks",
      attempt.taskId,
      "52-evaluation-not-run.json",
    )
    // A directory at the atomic replacement target makes the note write fail while its read
    // also fails, so the call must report both the failed write and invalid stored evidence.
    await mkdir(notePath)
    const result = await evaluateTaskWorldPiAttempt({
      project_root: attempt.project,
      task_id: attempt.taskId,
      workspace_root: attempt.fixture.calibrationRoot,
      docker_executable: join(attempt.fixture.root, "no-docker"),
    })
    expect(result).toMatchObject({
      refusals: ["evaluation_record_unavailable"],
      reason_code: "evaluation_evidence_invalid",
      executor_code: "DOCKER_UNAVAILABLE",
      next_action: "preserve_evidence",
    })
  }, 180_000)

  it("marks a corrupt pre-run refusal record as invalid evidence", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    const noDocker = await evaluateTaskWorldPiAttempt({
      project_root: attempt.project,
      task_id: attempt.taskId,
      workspace_root: attempt.fixture.calibrationRoot,
      docker_executable: join(attempt.fixture.root, "no-docker"),
    })
    expect(noDocker.reason_code).toBe("docker_unavailable")
    await writeFile(
      join(
        attempt.project,
        ".goppi/task-world-tasks",
        attempt.taskId,
        "52-evaluation-not-run.json",
      ),
      "{}\n",
    )
    const result = await expectOneTaskResult(attempt.project, attempt.taskId)
    expect(result.attempt).toMatchObject({ reason_code: "evaluation_evidence_invalid" })
    expect(result.view).toMatchObject({
      acceptance_run: "unknown",
      next_action: "preserve_evidence",
    })
  }, 180_000)

  it("records a rejected patch, an empty delta judged on the base, and an unknown run", async () => {
    const wrong = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": "export const state = 'partial'\n" })),
    )
    expect(await wrong.evaluate()).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "observed_reject",
      reason_code: "verifier_reject",
      next_action: "inspect_attempt_result",
    })
    expect((await expectOneTaskResult(wrong.project, wrong.taskId)).attempt.reason_code).toBe(
      "verifier_reject",
    )
    const empty = await ranAttempt(await readyPolicy(attemptConfig({})))
    expect(empty.run).toMatchObject({ delta: { status: "no_changes_observed" } })
    expect(await empty.evaluate()).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "observed_reject",
    })
    expect((await empty.seal())?.changes).toEqual([])
    // Deleting the tested file leaves another file to test, but the test cannot pass.
    const broken = await ranAttempt(
      await readyPolicy(
        attemptConfig({ "src/state.js": null, "src/new.js": "export const added = true\n" }),
      ),
    )
    const brokenResult = await broken.evaluate()
    // The exercise's failed import is an observation, and the judge rejects it.
    expect(brokenResult).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "observed_reject",
      reason_code: "verifier_reject",
      next_action: "inspect_attempt_result",
    })
    expect(acceptanceCreates(await broken.fake.calls())).toBe(2)
    const brokenRecord = await broken.record()
    expect(brokenRecord).toMatchObject({
      exercise: { termination_reason: "completed", exit_code: 1 },
    })
    // The failed exercise's stderr reaches only the judge's evaluator-only copy, never a public
    // output.
    const judgeId =
      brokenRecord?.schema === "goppi.task_world_attempt_acceptance.v2"
        ? brokenRecord.judge?.attempt_id
        : undefined
    expect(
      await readFile(
        join(broken.fixture.calibrationRoot, judgeId ?? "", "workspace", "stderr"),
        "utf8",
      ),
    ).toContain("ENOENT")
    const brokenHuman = await cli([
      "show",
      "--project",
      broken.project,
      "--task",
      broken.taskId,
      "--human",
    ])
    const brokenMcp = await mcpGetTask(broken.project, broken.taskId)
    for (const text of [
      JSON.stringify(brokenResult),
      JSON.stringify(await readTaskWorldTask(broken.project, broken.taskId)),
      brokenHuman.stdout,
      brokenMcp.text,
      JSON.stringify(brokenMcp.structuredContent),
    ])
      for (const secret of ["ENOENT", "goppi.task_world_calibration_input_check.v1"])
        expect(text).not.toContain(secret)
    // At least three times the slowest of six release runs on GitHub's runners: 195 s.
  }, 600_000)

  it("records a patch that leaves no file as an apply failure without a container", async () => {
    const attempt = await ranAttempt(await snapshotPolicy(attemptConfig({ "src/state.js": null })))
    expect(attempt.run).toMatchObject({ delta: { scope: "within_allowed_paths" } })
    const result = await attempt.evaluate()
    expect(result).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "apply_failed",
      reason_code: "apply_no_files",
      refusals: [],
      next_action: "inspect_attempt_result",
    })
    expect(await attempt.record()).toMatchObject({
      apply_status: "apply_failed",
      evidence_state: "not_run",
      exercise: null,
      judge: null,
      verdict: "unknown",
    })
    expect(await attempt.evaluate()).toEqual(result)
    expect(acceptanceCreates(await attempt.fake.calls())).toBe(0)
  }, 180_000)

  it("tests a new allowed file in the evaluation copy and accepts the patch", async () => {
    const added = "export const added = true\n"
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING, "src/new.js": added })),
    )
    const result = await attempt.evaluate()
    expect(result).toMatchObject({ acceptance_run: "observed_accept_local_unverified" })
    const copy = join(
      attempt.fixture.calibrationRoot,
      result.evaluation_attempt_id ?? "",
      "workspace",
    )
    expect(await readFile(join(copy, "src/new.js"), "utf8")).toBe(added)
    expect(await readFile(join(copy, "src/state.js"), "utf8")).toBe(PENDING)
  }, 180_000)
})

/** Every entry under the project with its kind, mode and bytes: a read that wrote anything changes it. */
async function projectTreeDigest(root: string): Promise<string> {
  const hash = createHash("sha256")
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const paths = entries.map((entry) => join(entry.parentPath, entry.name)).sort()
  for (const path of paths) {
    const stats = await lstat(path)
    hash.update(`${relative(root, path)}\0${stats.mode}\0${stats.size}\0`)
    if (stats.isFile()) hash.update(await readFile(path))
  }
  return hash.digest("hex")
}
