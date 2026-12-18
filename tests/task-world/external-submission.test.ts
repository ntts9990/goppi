import { spawnSync } from "node:child_process"
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, afterEach, describe, expect, it } from "vitest"

import { evaluateTaskWorldPiAttempt } from "../../src/application/task-world/attempt-evaluation.js"
import { prepareTaskWorldExecutionPolicy } from "../../src/application/task-world/execution-policy.js"
import { submitTaskWorldExternalPatch } from "../../src/application/task-world/external-submission.js"
import { readTaskWorldTaskResult } from "../../src/application/task-world/task-result.js"
import { readTaskWorldTask } from "../../src/application/task-world/task-service.js"
import { openTaskWorldAcceptanceStore } from "../../src/runtime/task-world-acceptance-store.js"
import { openTaskWorldExecutionStore } from "../../src/runtime/task-world-execution-store.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { EXAMPLE_MODEL } from "../support/provider-selection.js"
import { PENDING } from "./attempt-evaluation-fixture.js"
import {
  cleanupExecutionFixtures,
  cli,
  disposeExecutionSnapshot,
  GATEWAY_IMAGE,
  PI_IMAGE,
  registerExecutionRoot,
  snapshotTask,
} from "./execution-run-fixture.js"

const describePosix = process.platform === "win32" ? describe.skip : describe

afterEach(cleanupExecutionFixtures)
afterAll(disposeExecutionSnapshot)

async function preparedExternalCopy(
  taskWorkspace: string,
  edits: Readonly<Record<string, string>> = {},
): Promise<string> {
  const dir = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-external-sub-"))
  registerExecutionRoot(dir)
  const copy = join(dir, "workspace")
  await cp(taskWorkspace, copy, { recursive: true })
  for (const [relativePath, content] of Object.entries(edits)) {
    const target = join(copy, relativePath)
    await mkdir(join(target, ".."), { recursive: true })
    await writeFile(target, content)
  }
  return copy
}

describePosix("external local patch submission (`goppi task submit`)", { timeout: 180_000 }, () => {
  // Pack/build mutates dist, so this installed smoke runs explicitly outside the full Vitest shards.
  it.skipIf(process.env["GOPPI_INSTALLED_LOCAL_SUBMISSION"] !== "1")(
    "accepts and evaluates a local patch through the installed package CLI without a credential",
    async () => {
      const { fixture, fake } = await snapshotTask()
      const externalWorkspace = await preparedExternalCopy(
        join(fixture.workspaceRoot, fixture.taskId),
        { "src/state.js": PENDING },
      )
      const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-external-installed-"))
      registerExecutionRoot(root)
      const packed = join(root, "packed")
      const consumer = join(root, "consumer")
      await mkdir(packed)
      await mkdir(consumer)
      const repository = fileURLToPath(new URL("../..", import.meta.url))
      const pack = spawnSync(
        process.execPath,
        [join(repository, "scripts/pack-release.mjs"), "--pack-destination", packed],
        { cwd: repository, encoding: "utf8", timeout: 120_000 },
      )
      if (pack.status !== 0) throw new Error(`release pack: ${pack.stdout}\n${pack.stderr}`)
      const tarball = JSON.parse(pack.stdout) as { name: string }
      await writeFile(
        join(consumer, "package.json"),
        JSON.stringify({
          name: "goppi-external-installed-check",
          private: true,
          dependencies: { "@ntts9990/goppi": `file:../packed/${basename(tarball.name)}` },
        }),
      )
      const environment = Object.fromEntries(
        ["HOME", "PATH", "TMPDIR", "USER", "LOGNAME"]
          .filter((name) => process.env[name] !== undefined)
          .map((name) => [name, process.env[name] as string]),
      )
      environment["COREPACK_ENABLE_NETWORK"] = "0"
      const install = spawnSync(
        "npm",
        ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"],
        {
          cwd: consumer,
          env: environment,
          encoding: "utf8",
          timeout: 120_000,
        },
      )
      if (install.status !== 0)
        throw new Error(`offline install: ${install.stdout}\n${install.stderr}`)
      const bin = join(consumer, "node_modules/.bin/goppi")
      const run = (args: string[]) =>
        spawnSync(bin, args, {
          cwd: consumer,
          env: environment,
          encoding: "utf8",
          timeout: 120_000,
        })
      const task = ["--project", fixture.projectRoot, "--task", fixture.taskId]
      const missingEvidence = run([
        "task",
        "submit",
        ...task,
        "--test",
        `test-${"f".repeat(32)}`,
        "--workspace",
        externalWorkspace,
      ])
      expect(missingEvidence.status).toBe(3)
      expect(JSON.parse(missingEvidence.stderr)).toMatchObject({
        error: { code: "acceptance_not_ready", next_action: "complete_acceptance" },
      })
      const submit = run([
        "task",
        "submit",
        ...task,
        "--test",
        fixture.testId,
        "--workspace",
        externalWorkspace,
      ])
      expect(submit.status, submit.stderr).toBe(0)
      expect(JSON.parse(submit.stdout)).toMatchObject({
        state: "recorded",
        model_execution: "not_performed_external_submission",
        next_action: "evaluate_attempt",
      })
      const evaluate = run([
        "task",
        "evaluate",
        ...task,
        "--workspace-root",
        fixture.calibrationRoot,
        "--docker",
        fake.executable,
      ])
      expect(evaluate.status, evaluate.stderr).toBe(0)
      expect(JSON.parse(evaluate.stdout)).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "observed_accept_local_unverified",
      })
      const result = run(["task", "result", ...task])
      expect(result.status, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout)).toMatchObject({
        view: { acceptance_run: "observed_accept_local_unverified" },
        attempt: { provider: "external_submission", attribution: "unattributed" },
        limits: { merge_authorized: false },
      })
    },
    180_000,
  )

  it("seals an externally prepared passing patch with no model or key and evaluates it to observed accept", async () => {
    const { fixture, fake } = await snapshotTask()
    const taskWorkspace = join(fixture.workspaceRoot, fixture.taskId)
    const externalWorkspace = await preparedExternalCopy(taskWorkspace, {
      "src/state.js": PENDING,
    })
    const acceptanceBefore = await (
      await openTaskWorldAcceptanceStore(fixture.projectRoot, fixture.taskId, fixture.testId)
    ).inspect()

    const submitted = await cli([
      "submit",
      "--project",
      fixture.projectRoot,
      "--task",
      fixture.taskId,
      "--test",
      fixture.testId,
      "--workspace",
      externalWorkspace,
      "--producer-label",
      "external-editor-session",
    ])
    expect(submitted.code).toBe(0)
    expect(submitted.stderr).toBe("")
    const payload = JSON.parse(submitted.stdout) as Record<string, unknown>
    expect(payload).toMatchObject({
      state: "recorded",
      publication: "created",
      task_id: fixture.taskId,
      test_id: fixture.testId,
      delta_status: "unattributed_workspace_delta",
      changed_paths: ["src/state.js"],
      producer: "external_local_submission",
      producer_label: "external-editor-session",
      producer_authenticity: "operator_declared_unverified",
      attribution: "unattributed",
      model_execution: "not_performed_external_submission",
      acceptance_authority: "local_controls_unverified",
      merge_authority: "none",
      next_action: "evaluate_attempt",
    })
    expect(payload["attempt_id"]).toMatch(/^sub-[a-f0-9]{32}$/u)

    // Re-submitting identical bytes is idempotent and reports `existing`.
    const again = await cli([
      "submit",
      "--project",
      fixture.projectRoot,
      "--task",
      fixture.taskId,
      "--test",
      fixture.testId,
      "--workspace",
      externalWorkspace,
      "--producer-label",
      "external-editor-session",
      "--human",
    ])
    expect(again.code).toBe(0)
    expect(again.stdout).toContain("already sealed")
    expect(again.stdout).toContain("no model called, no API key read")
    expect(again.stdout).toContain("merge_authorized=false")
    expect(again.stdout).toContain("Next: evaluate_attempt.")

    // Submitting never touched the sealed acceptance test or started any Docker call during submit.
    const acceptanceAfter = await (
      await openTaskWorldAcceptanceStore(fixture.projectRoot, fixture.taskId, fixture.testId)
    ).inspect()
    expect(acceptanceAfter).toEqual(acceptanceBefore)
    const callsBeforeEval = await fake.calls()

    // View before evaluation names `evaluate_attempt` and preserves external unverified provenance.
    const viewBefore = await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)
    expect(viewBefore).toMatchObject({
      execution_gate: "attempt_recorded",
      patch_receipt: "sealed",
      acceptance_run: "not_run",
      next_action: "evaluate_attempt",
    })

    // Evaluate the externally submitted patch against the calibrated sealed acceptance test.
    const evaluation = await evaluateTaskWorldPiAttempt({
      project_root: fixture.projectRoot,
      task_id: fixture.taskId,
      workspace_root: fixture.calibrationRoot,
      docker_executable: fake.executable,
    })
    expect(evaluation).toMatchObject({
      task_id: fixture.taskId,
      attempt_id: payload["attempt_id"],
      patch_receipt: "sealed",
      acceptance_run: "observed_accept_local_unverified",
      refusals: [],
    })
    const callsAfterEval = await fake.calls()
    expect(callsAfterEval.length).toBeGreaterThan(callsBeforeEval.length)

    // Task result exposes the external submission verdict with unverified producer and merge_authorized=false.
    const taskResult = await readTaskWorldTaskResult(fixture.projectRoot, fixture.taskId)
    expect(taskResult).toMatchObject({
      view: {
        task_id: fixture.taskId,
        patch_receipt: "sealed",
        acceptance_run: "observed_accept_local_unverified",
      },
      attempt: {
        attempt_id: payload["attempt_id"],
        provider: "external_submission",
        attribution: "unattributed",
      },
      limits: {
        acceptance_authority: "local_controls_unverified",
        producer_authenticity: "project_local_not_established",
        merge_authorized: false,
      },
    })
  })

  it("evaluates an externally prepared failing patch to observed reject", async () => {
    const { fixture, fake } = await snapshotTask()
    const taskWorkspace = join(fixture.workspaceRoot, fixture.taskId)
    const externalWorkspace = await preparedExternalCopy(taskWorkspace, {
      "src/state.js": "export const state = 'still-wrong'\n",
    })

    const submitted = await submitTaskWorldExternalPatch({
      project_root: fixture.projectRoot,
      task_id: fixture.taskId,
      test_id: fixture.testId,
      workspace_path: externalWorkspace,
      producer_label: "human-draft",
    })
    expect(submitted.state).toBe("recorded")

    const evaluation = await evaluateTaskWorldPiAttempt({
      project_root: fixture.projectRoot,
      task_id: fixture.taskId,
      workspace_root: fixture.calibrationRoot,
      docker_executable: fake.executable,
    })
    expect(evaluation).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "observed_reject",
      refusals: [],
    })
  })

  it("records no_changes_observed for an unmodified workspace and evaluates it", async () => {
    const { fixture, fake } = await snapshotTask()
    const taskWorkspace = join(fixture.workspaceRoot, fixture.taskId)
    const externalWorkspace = await preparedExternalCopy(taskWorkspace)

    const submitted = await submitTaskWorldExternalPatch({
      project_root: fixture.projectRoot,
      task_id: fixture.taskId,
      test_id: fixture.testId,
      workspace_path: externalWorkspace,
    })
    expect(submitted).toMatchObject({
      state: "recorded",
      submission: {
        delta_status: "no_changes_observed",
        changed_paths: [],
        producer_label: "unspecified",
      },
    })

    const evaluation = await evaluateTaskWorldPiAttempt({
      project_root: fixture.projectRoot,
      task_id: fixture.taskId,
      workspace_root: fixture.calibrationRoot,
      docker_executable: fake.executable,
    })
    expect(evaluation).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "observed_reject",
      refusals: [],
    })
  })

  it("enforces write scope, allowed_new_paths, held path rules, and immutability", async () => {
    const { fixture } = await snapshotTask()
    const taskWorkspace = join(fixture.workspaceRoot, fixture.taskId)

    // Adding an unlisted new file is refused with scope_violation and writes nothing.
    const withUnlistedNew = await preparedExternalCopy(taskWorkspace, {
      "src/state.js": PENDING,
      "src/extra.js": "export const extra = 1\n",
    })
    const scopeRefused = await submitTaskWorldExternalPatch({
      project_root: fixture.projectRoot,
      task_id: fixture.taskId,
      test_id: fixture.testId,
      workspace_path: withUnlistedNew,
    })
    expect(scopeRefused).toEqual({
      state: "refused",
      refusal: "scope_violation",
      scope_violations: ["src/extra.js"],
    })

    // Allowing a held path is refused before scanning.
    expect(
      await submitTaskWorldExternalPatch({
        project_root: fixture.projectRoot,
        task_id: fixture.taskId,
        test_id: fixture.testId,
        workspace_path: withUnlistedNew,
        allowed_new_paths: [".git/hooks/pre-commit"],
      }),
    ).toEqual({
      state: "refused",
      refusal: "submission_input_invalid",
      cause: "allowed_new_path_held",
    })

    // Explicitly listing the new path admits the patch.
    const admitted = await submitTaskWorldExternalPatch({
      project_root: fixture.projectRoot,
      task_id: fixture.taskId,
      test_id: fixture.testId,
      workspace_path: withUnlistedNew,
      allowed_new_paths: ["src/extra.js"],
    })
    expect(admitted).toMatchObject({
      state: "recorded",
      publication: "created",
      submission: {
        changed_paths: ["src/extra.js", "src/state.js"],
      },
    })

    // Submitting a different patch for the same task refuses with submission_conflict.
    const differentWorkspace = await preparedExternalCopy(taskWorkspace, {
      "src/state.js": "export const state = 'other'\n",
    })
    expect(
      await submitTaskWorldExternalPatch({
        project_root: fixture.projectRoot,
        task_id: fixture.taskId,
        test_id: fixture.testId,
        workspace_path: differentWorkspace,
      }),
    ).toEqual({ state: "refused", refusal: "submission_conflict" })

    // A task with an external submission refuses preparing a fixture policy beside it.
    await expect(
      prepareTaskWorldExecutionPolicy({
        project_root: fixture.projectRoot,
        task_id: fixture.taskId,
        test_id: fixture.testId,
        pi_image_repo_digest: PI_IMAGE,
        gateway_image_repo_digest: GATEWAY_IMAGE,
        model: EXAMPLE_MODEL,
        max_gateway_requests: 4,
        max_gateway_request_bytes: 64 * 1024,
        max_output_tokens: 256,
        workload_timeout_ms: 60_000,
        max_reported_cost_usd: 0.25,
      }),
    ).rejects.toThrow()
  })

  it("refuses overlapping workspaces, symlinks, changed task workspaces, missing acceptance, and bad CLI flags", async () => {
    const { fixture } = await snapshotTask()
    const taskWorkspace = join(fixture.workspaceRoot, fixture.taskId)

    // Overlapping the task workspace, project root, or repository root is refused.
    for (const overlap of [taskWorkspace, fixture.projectRoot, fixture.source]) {
      expect(
        await submitTaskWorldExternalPatch({
          project_root: fixture.projectRoot,
          task_id: fixture.taskId,
          test_id: fixture.testId,
          workspace_path: overlap,
        }),
      ).toEqual({
        state: "refused",
        refusal: "submission_workspace_invalid",
        cause: "workspace_overlaps_task_evidence",
      })
    }

    // A symlink inside the submitted workspace is refused.
    const withSymlink = await preparedExternalCopy(taskWorkspace, { "src/state.js": PENDING })
    await symlink("/etc/hosts", join(withSymlink, "src/link.js"))
    expect(
      await submitTaskWorldExternalPatch({
        project_root: fixture.projectRoot,
        task_id: fixture.taskId,
        test_id: fixture.testId,
        workspace_path: withSymlink,
        allowed_new_paths: ["src/link.js"],
      }),
    ).toMatchObject({
      state: "refused",
      refusal: "submission_workspace_invalid",
    })

    // Nonexistent test ID refuses with acceptance_not_ready.
    const cleanCopy = await preparedExternalCopy(taskWorkspace, { "src/state.js": PENDING })
    expect(
      await submitTaskWorldExternalPatch({
        project_root: fixture.projectRoot,
        task_id: fixture.taskId,
        test_id: `test-${"f".repeat(32)}`,
        workspace_path: cleanCopy,
      }),
    ).toEqual({ state: "refused", refusal: "acceptance_not_ready" })

    // Mutating the sealed task workspace before submit refuses with task_workspace_changed.
    await writeFile(join(taskWorkspace, "src/state.js"), "export const state = 'tampered'\n")
    expect(
      await submitTaskWorldExternalPatch({
        project_root: fixture.projectRoot,
        task_id: fixture.taskId,
        test_id: fixture.testId,
        workspace_path: cleanCopy,
      }),
    ).toEqual({ state: "refused", refusal: "task_not_ready" })

    // Nothing was sealed into the execution store across all refusals.
    const store = await openTaskWorldExecutionStore(fixture.projectRoot, fixture.taskId)
    expect(await store.inspectExternalSubmission()).toEqual({ submission: null, seal: null })

    // CLI rejects missing required flags or unsupported flags such as --api-key.
    for (const argv of [
      ["submit", "--project", fixture.projectRoot, "--task", fixture.taskId],
      [
        "submit",
        "--project",
        fixture.projectRoot,
        "--task",
        fixture.taskId,
        "--test",
        fixture.testId,
        "--workspace",
        cleanCopy,
        "--api-key",
        "sk-test",
      ],
    ]) {
      expect(await cli(argv)).toEqual({
        code: 3,
        stdout: "",
        stderr: `${JSON.stringify({ schema: "goppi.cli_error.v2", error: { code: "task_usage_invalid", remediation: "Run goppi task --help and provide the required task or project options." } })}\n`,
      })
    }
  })

  it("completes the same sealed bytes after a submission publication stopped between its two files", async () => {
    const { fixture } = await snapshotTask()
    const taskWorkspace = join(fixture.workspaceRoot, fixture.taskId)
    const edited = await preparedExternalCopy(taskWorkspace, { "src/state.js": PENDING })
    const different = await preparedExternalCopy(taskWorkspace, {
      "src/state.js": "export const state = 'different'\n",
    })
    const request = {
      project_root: fixture.projectRoot,
      task_id: fixture.taskId,
      test_id: fixture.testId,
      workspace_path: edited,
    }
    const first = await submitTaskWorldExternalPatch(request)
    expect(first.state).toBe("recorded")
    if (first.state !== "recorded") return
    const store = await openTaskWorldExecutionStore(fixture.projectRoot, fixture.taskId)
    await rm(
      join(
        fixture.projectRoot,
        ".goppi/task-world-tasks",
        fixture.taskId,
        "32-external-submission.json",
      ),
    )
    await expect(store.inspectExternalSubmission()).rejects.toThrow(
      "TASK_WORLD_EXTERNAL_SUBMISSION_ORPHAN_SEAL",
    )
    expect(await submitTaskWorldExternalPatch({ ...request, workspace_path: different })).toEqual({
      state: "refused",
      refusal: "submission_conflict",
    })
    const recovered = await submitTaskWorldExternalPatch(request)
    expect(recovered).toMatchObject({
      state: "recorded",
      publication: "created",
      submission: { content_digest: first.submission.content_digest },
      patch_seal_digest: first.patch_seal_digest,
    })
    expect(await submitTaskWorldExternalPatch(request)).toMatchObject({
      state: "recorded",
      publication: "existing",
    })
    expect((await store.inspectExternalSubmission()).submission?.content_digest).toBe(
      first.submission.content_digest,
    )
  })

  it("settles competing different submissions to one immutable winner", async () => {
    const { fixture } = await snapshotTask()
    const taskWorkspace = join(fixture.workspaceRoot, fixture.taskId)
    const one = await preparedExternalCopy(taskWorkspace, { "src/state.js": PENDING })
    const two = await preparedExternalCopy(taskWorkspace, {
      "src/state.js": "export const state = 'different'\n",
    })
    const base = {
      project_root: fixture.projectRoot,
      task_id: fixture.taskId,
      test_id: fixture.testId,
    }
    const results = await Promise.all([
      submitTaskWorldExternalPatch({ ...base, workspace_path: one }),
      submitTaskWorldExternalPatch({ ...base, workspace_path: two }),
    ])
    expect(results.filter((result) => result.state === "recorded")).toHaveLength(1)
    expect(results.filter((result) => result.state === "refused")).toEqual([
      { state: "refused", refusal: "submission_conflict" },
    ])
    const stored = await (
      await openTaskWorldExecutionStore(fixture.projectRoot, fixture.taskId)
    ).inspectExternalSubmission()
    expect(stored.submission?.content_digest).toBe(
      results.find((result) => result.state === "recorded")?.submission.content_digest,
    )
  })
})
