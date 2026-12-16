import { execFileSync } from "node:child_process"
import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PassThrough } from "node:stream"

import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio"
import { afterEach, describe, expect, it, vi } from "vitest"
import { sealTaskWorldAcceptance } from "../../src/application/task-world/acceptance-service.js"
import {
  calibrateTaskWorldAcceptance,
  readTaskWorldCalibration,
} from "../../src/application/task-world/calibration-service.js"
import {
  claimTaskWorldExecutionGrant,
  prepareTaskWorldExecutionPolicy,
} from "../../src/application/task-world/execution-policy.js"
import { readTaskWorldTask } from "../../src/application/task-world/task-service.js"
import { runTaskCli } from "../../src/cli/task.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  sealTaskWorldCalibrationControlRecordV2,
  type TaskWorldCalibrationControlRecordV2,
} from "../../src/contracts/task-world-calibration.js"
import {
  sealTaskWorldExecutionGrant,
  sealTaskWorldExecutionPolicy,
} from "../../src/contracts/task-world-execution.js"
import { MCP_PROTOCOL_VERSION } from "../../src/mcp/protocol.js"
import { createGoppiMcpServer } from "../../src/mcp/tools.js"
import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import { openTaskWorldCalibrationStore } from "../../src/runtime/task-world-calibration-store.js"
import { openTaskWorldExecutionStore } from "../../src/runtime/task-world-execution-store.js"
import { rebindDockerOwnerScopeFixture } from "../runtime/docker-owner-scope-fixture.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { recordStartHolds } from "./docker-start-holds.js"
import {
  createTaskWorldTaskFixture,
  expectCalibratedTaskWorldFixture,
  TASK_WORLD_NODE_IMAGE as image,
  type TaskWorldTaskFixture,
  type TaskWorldTaskFixtureMode,
  taskWorldCalibrationInput,
} from "./task-world-task-fixture.js"

const dockerExecutable = process.env["GOPPI_DOCKER_EXECUTABLE"] ?? "docker"
const describeDocker = process.env["GOPPI_DOCKER_TESTS"] === "1" ? describe : describe.skip
// An isolated-judge calibration runs eleven containers (thirteen with an alternative), each an
// exercise or a judge; a loaded Docker Desktop host took about a minute for one.
const CALIBRATION_TEST_TIMEOUT_MS = 240_000
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describeDocker("task-bound Docker acceptance calibration", () => {
  recordStartHolds()
  it(
    "binds one diagnostic Pi policy and consumes one grant without dispatch",
    async () => {
      const fixture = await fixtureTask("normal")
      await expectCalibratedTaskWorldFixture(fixture, dockerExecutable)
      const request = {
        project_root: fixture.projectRoot,
        task_id: fixture.taskId,
        test_id: fixture.testId,
        pi_image_repo_digest: `goppi-pi@sha256:${"b".repeat(64)}`,
        gateway_image_repo_digest: image,
        model: "example-model-1",
        allowed_new_paths: ["src/new.js"],
        max_gateway_requests: 8,
        max_gateway_request_bytes: 64 * 1024,
        max_output_tokens: 128,
        workload_timeout_ms: 60_000,
        max_reported_cost_usd: 0.25,
      }
      await expect(
        prepareTaskWorldExecutionPolicy({
          ...request,
          allowed_new_paths: ["tests/hidden.test.js"],
        }),
      ).rejects.toThrow("TASK_WORLD_EXECUTION_POLICY_BINDING_INVALID")
      const policy = await prepareTaskWorldExecutionPolicy(request)
      expect(policy).toMatchObject({
        task_id: fixture.taskId,
        test_id: fixture.testId,
        max_fresh_pi_attempts: 1,
        allowed_new_paths: ["src/new.js"],
        image_identity: "declared_unverified",
        independent_acceptance: "local_controls_unverified",
        merge_authority: "none",
      })
      expect(await prepareTaskWorldExecutionPolicy(request)).toEqual(policy)
      await expect(
        prepareTaskWorldExecutionPolicy({ ...request, model: "example-model-2" }),
      ).rejects.toMatchObject({
        code: "policy_conflict",
      })
      const store = await openTaskWorldExecutionStore(fixture.projectRoot, fixture.taskId)
      expect((await store.inspect()).policy?.content_digest).toBe(policy.content_digest)
      const now = Date.now()
      const grantInput = (authorizationId: string) => ({
        schema: "goppi.task_world_execution_grant.v1",
        task_id: fixture.taskId,
        attempt_id: policy.attempt_id,
        policy_digest: policy.content_digest,
        authorization_id: authorizationId,
        authorized_by: "operator-declared",
        authorized_at: new Date(now - 60_000).toISOString(),
        expires_at: new Date(now + 60_000).toISOString(),
        max_gateway_requests: policy.max_gateway_requests,
        max_reported_cost_usd: policy.max_reported_cost_usd,
        provenance: "operator_declared_unverified",
        accepts_unverified_local_review: true,
        reported_cost_is_not_provider_billing_cap: true,
      })
      const grant = (authorizationId: string) =>
        sealTaskWorldExecutionGrant(grantInput(authorizationId))
      await expect(
        store.claimGrant(
          sealTaskWorldExecutionGrant({
            ...grantInput(`grant-${"a".repeat(32)}`),
            policy_digest: `sha256:${"f".repeat(64)}`,
          }),
        ),
      ).rejects.toThrow("TASK_WORLD_EXECUTION_GRANT_INVALID")
      const expired = sealTaskWorldExecutionGrant({
        ...grantInput(`grant-${"b".repeat(32)}`),
        expires_at: new Date(now - 1_000).toISOString(),
      })
      await expect(store.claimGrant(expired)).rejects.toThrow("TASK_WORLD_EXECUTION_GRANT_EXPIRED")
      const first = grant(`grant-${"c".repeat(32)}`)
      const second = grant(`grant-${"d".repeat(32)}`)
      const candidateFile = join(fixture.workspaceRoot, fixture.taskId, "src/state.js")
      await writeFile(candidateFile, "export const state = 'tampered'\n")
      await expect(
        claimTaskWorldExecutionGrant({
          project_root: fixture.projectRoot,
          task_id: fixture.taskId,
          grant: first,
        }),
      ).rejects.toMatchObject({ code: "task_not_ready" })
      await writeFile(candidateFile, "export const state = 'damaged'\n")
      const raced = await Promise.allSettled([
        claimTaskWorldExecutionGrant({
          project_root: fixture.projectRoot,
          task_id: fixture.taskId,
          grant: first,
        }),
        claimTaskWorldExecutionGrant({
          project_root: fixture.projectRoot,
          task_id: fixture.taskId,
          grant: second,
        }),
      ])
      expect(raced.filter((item) => item.status === "fulfilled")).toHaveLength(1)
      expect(raced.filter((item) => item.status === "rejected")).toHaveLength(1)
      const stored = await store.inspect()
      expect(stored.claim).toMatchObject({
        state: "consumed_before_dispatch",
        provider_contact: "unknown_until_process_receipt",
        authorization_source: "operator_declared_unverified",
        dispatch_authority: "not_granted_by_claim",
      })
      expect([first.content_digest, second.content_digest]).toContain(stored.claim?.grant_digest)
      const winner = stored.claim?.grant_digest === first.content_digest ? first : second
      const loser = winner === first ? second : first
      expect(await store.claimGrant(winner)).toBe("already_claimed")
      await expect(store.claimGrant(loser)).rejects.toThrow("TASK_WORLD_EXECUTION_GRANT_CONFLICT")
      await expect(
        claimTaskWorldExecutionGrant({
          project_root: fixture.projectRoot,
          task_id: fixture.taskId,
          grant: winner,
        }),
      ).rejects.toMatchObject({ code: "grant_already_claimed" })
      await expect(
        claimTaskWorldExecutionGrant({
          project_root: fixture.projectRoot,
          task_id: fixture.taskId,
          grant: loser,
        }),
      ).rejects.toMatchObject({ code: "grant_conflict" })
      expect(stored.grant?.content_digest).toBe(winner.content_digest)
      const claimPath = join(
        fixture.projectRoot,
        ".goppi/task-world-tasks",
        fixture.taskId,
        "40-execution-claim.json",
      )
      await rm(claimPath)
      expect(await store.claimGrant(winner)).toBe("claimed")
      await expect(store.claimGrant(loser)).rejects.toThrow("TASK_WORLD_EXECUTION_GRANT_CONFLICT")
      const recovered = await store.inspect()
      expect(recovered.grant?.content_digest).toBe(winner.content_digest)
      expect(recovered.claim?.grant_digest).toBe(winner.content_digest)
      await rm(fixture.source, { recursive: true })
      await rm(fixture.workspaceRoot, { recursive: true })
      await rm(fixture.calibrationRoot, { recursive: true })
      expect((await store.inspect()).claim).toEqual(recovered.claim)
      const running = execFileSync(
        dockerExecutable,
        ["ps", "-aq", "--filter", `label=dev.goppi.attempt=${policy.attempt_id}`],
        { encoding: "utf8" },
      )
      expect(running.trim()).toBe("")
      const policyPath = join(
        fixture.projectRoot,
        ".goppi/task-world-tasks",
        fixture.taskId,
        "30-execution-policy.json",
      )
      const forged = sealTaskWorldExecutionPolicy({
        ...Object.fromEntries(Object.entries(policy).filter(([key]) => key !== "content_digest")),
        workspace_binding_digest: `sha256:${"f".repeat(64)}`,
      })
      await writeFile(policyPath, `${canonicalJson(forged)}\n`)
      await expect(store.inspect()).rejects.toThrow("TASK_WORLD_EXECUTION_POLICY_BINDING_INVALID")
    },
    CALIBRATION_TEST_TIMEOUT_MS,
  )

  it(
    "observes base reject, reference accept and known-wrong reject without granting execution",
    async () => {
      const fixture = await fixtureTask("normal")
      const input = calibrationInput(fixture)
      const view = await calibrateTaskWorldAcceptance(input)
      const stored = await (
        await openTaskWorldCalibrationStore(fixture.projectRoot, fixture.taskId, fixture.testId)
      ).inspect()
      const diagnostics = stored.controls.map((record) => ({
        control_id: record.control_id,
        evidence_state: record.evidence_state,
        reason_code: record.reason_code,
        verdict: record.verdict,
      }))
      expect(view, JSON.stringify(diagnostics)).toMatchObject({
        state: "controls_match_local_unverified",
        planned_controls: 6,
        recorded_controls: 6,
        observed_verdicts: 6,
        alternative: "not_available_declared",
        reviewer_identity: "not_authenticated",
        execution_authority: "none",
      })
      expect(
        stored.controls.map((record) => [record.control_id, record.verdict, record.evidence_state]),
      ).toEqual([
        ["base", "reject", "observed_verdict"],
        ["reference", "accept", "observed_verdict"],
        ["known_wrong", "reject", "observed_verdict"],
        ["slow_known_wrong", "reject", "observed_verdict"],
        ["exit_known_wrong", "reject", "observed_verdict"],
        ["forged_verdict", "reject", "observed_verdict"],
      ])
      const intent = stored.intent
      if (intent?.schema !== "goppi.task_world_calibration_intent.v2")
        throw new Error("expected an isolated-judge calibration")
      // Every judge ran on an observation alone, after its exercise's container was removed.
      for (const record of stored.controls as readonly TaskWorldCalibrationControlRecordV2[])
        expect(record.verdict_integrity).toBe("candidate_code_outside_judge_container")
      expect(stored.result?.status).toBe("controls_match_local_unverified")
      expect(
        await sealTaskWorldAcceptance(fixture.projectRoot, fixture.taskId, fixture.testId),
      ).toMatchObject({
        state: "controls_match_local_unverified",
        calibration: "controls_match_local_unverified",
      })
      expect(await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)).toMatchObject({
        independent_acceptance: "controls_match_local_unverified",
        readiness: "blocked",
        missing: ["independent_acceptance", "execution_policy"],
        execution_gate: "not_prepared",
        next_action: "review_calibration",
      })
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const frames: Record<string, unknown>[] = []
      stdout.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split("\n")) {
          if (line.length > 0) frames.push(JSON.parse(line) as Record<string, unknown>)
        }
      })
      const handle = serveStdio(
        () =>
          createGoppiMcpServer({
            projectRoot: fixture.projectRoot,
            allowExecution: false,
            shutdownSignal: new AbortController().signal,
            track: async (operation) => operation,
          }),
        { legacy: "reject", transport: new StdioServerTransport(stdin, stdout) },
      )
      try {
        stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "goppi_get_task",
              arguments: { task_id: fixture.taskId, check_workspace: true },
              _meta: {
                "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
                "io.modelcontextprotocol/clientCapabilities": {},
              },
            },
          })}\n`,
        )
        await vi.waitFor(() => expect(frames.some((frame) => frame["id"] === 1)).toBe(true), {
          timeout: 5_000,
        })
        const response = frames.find((frame) => frame["id"] === 1)
        expect(JSON.stringify(response)).toContain("controls_match_local_unverified")
        expect(JSON.stringify(response)).not.toContain(fixture.wrong)
        expect(JSON.stringify(response)).not.toContain(fixture.script.judge)
        expect(JSON.stringify(response)).not.toContain(fixture.script.exercise)
        expect(response?.["result"]).toMatchObject({
          structuredContent: {
            schema: "goppi.agent_result.v1",
            subject: {
              schema: "goppi.task_world_task_result.v1",
              view: {
                independent_acceptance: "controls_match_local_unverified",
                readiness: "blocked",
              },
            },
          },
        })
      } finally {
        await handle.close()
      }
      for (const control of intent.controls)
        for (const attemptId of [control.exercise_attempt_id, control.judge_attempt_id]) {
          if (attemptId === null) continue
          const remaining = execFileSync(
            dockerExecutable,
            ["ps", "-aq", "--filter", `label=dev.goppi.attempt=${attemptId}`],
            { encoding: "utf8" },
          )
          expect(remaining.trim()).toBe("")
        }
      const baseExercise = intent.controls[0]?.exercise_attempt_id ?? "missing"
      // Simulate an application interruption after Docker sealed its receipt, before the
      // base control record and aggregate result were published. Reuse the same attempt.
      const testStorePath = join(
        fixture.projectRoot,
        ".goppi/task-world-tests",
        fixture.taskId,
        fixture.testId,
      )
      await rm(join(testStorePath, "40-base.json"))
      await rm(join(testStorePath, "50-calibration-result.json"))
      expect(await calibrateTaskWorldAcceptance(input)).toEqual(view)
      // A completed process can still be waiting for cleanup. Do not freeze an unknown
      // control while that cleanup can be reconciled from the retained Docker journal.
      await rm(join(testStorePath, "40-base.json"))
      await rm(join(testStorePath, "50-calibration-result.json"))
      await rm(
        join(
          fixture.projectRoot,
          ".goppi/docker-attempts",
          baseExercise,
          "50-container-cleaned.json",
        ),
      )
      expect(await calibrateTaskWorldAcceptance(input)).toEqual(view)
      // A second interruption can happen between the Docker receipt and input check.
      await rm(join(testStorePath, "40-base.json"))
      await rm(join(testStorePath, "50-calibration-result.json"))
      await rm(
        join(
          fixture.projectRoot,
          ".goppi/docker-attempts",
          baseExercise,
          "60-calibration-input-checked.json",
        ),
      )
      expect(await calibrateTaskWorldAcceptance(input)).toEqual(view)
      // Crash after the terminal checkpoint but before the public Docker receipt.
      const dockerAttemptPath = join(fixture.projectRoot, ".goppi/docker-attempts", baseExercise)
      await rm(join(testStorePath, "40-base.json"))
      await rm(join(testStorePath, "50-calibration-result.json"))
      await rm(join(dockerAttemptPath, "60-calibration-input-checked.json"))
      await rm(join(dockerAttemptPath, "40-receipt-persisted.json"))
      await rm(join(dockerAttemptPath, "receipt.json"))
      const reservationPath = join(dockerAttemptPath, "00-reserved.json")
      const previousReservationText = await readFile(reservationPath, "utf8")
      const storedReservation = JSON.parse(previousReservationText) as Record<string, unknown>
      const schema = storedReservation["schema"]
      if (
        schema !== "goppi.docker_attempt_reservation_bound.v1" &&
        schema !== "goppi.docker_attempt_reservation_bound.v2"
      )
        throw new Error("bound reservation fixture expected")
      const reservation = storedReservation["reservation"] as Record<string, unknown>
      const payload = {
        schema,
        reservation: {
          ...reservation,
          owner: { ...(reservation["owner"] as object), pid: 2_147_483_647 },
        },
        daemon_binding: storedReservation["daemon_binding"],
        ...(schema === "goppi.docker_attempt_reservation_bound.v2"
          ? { journal_profile: storedReservation["journal_profile"] }
          : {}),
      }
      const domain =
        schema === "goppi.docker_attempt_reservation_bound.v2"
          ? "goppi:docker-attempt-reservation-bound:v2"
          : "goppi:docker-attempt-reservation-bound:v1"
      await writeFile(
        reservationPath,
        `${canonicalJson({
          ...payload,
          content_digest: calculateLengthPrefixedSha256([domain, canonicalJson(payload)]),
        })}\n`,
      )
      await rebindDockerOwnerScopeFixture(dockerAttemptPath, previousReservationText)
      expect(
        (await (await openDockerAttemptReader(fixture.projectRoot)).inspect(baseExercise))
          ?.reservation.owner.pid,
      ).toBe(2_147_483_647)
      expect(await calibrateTaskWorldAcceptance(input)).toEqual(view)
      await rm(fixture.source, { recursive: true })
      await rm(fixture.workspaceRoot, { recursive: true })
      await rm(fixture.calibrationRoot, { recursive: true })
      expect(
        await readTaskWorldCalibration(fixture.projectRoot, fixture.taskId, fixture.testId),
      ).toEqual(view)
      expect(await calibrateTaskWorldAcceptance(input)).toEqual(view)
      const controlPath = join(
        fixture.projectRoot,
        ".goppi/task-world-tests",
        fixture.taskId,
        fixture.testId,
        "40-base.json",
      )
      const original = JSON.parse(await readFile(controlPath, "utf8")) as Record<string, unknown>
      delete original["content_digest"]
      const forged = sealTaskWorldCalibrationControlRecordV2({
        ...original,
        verdict: "accept",
        reason_code: "verifier_accept",
      })
      await writeFile(controlPath, `${canonicalJson(forged)}\n`)
      await expect(
        readTaskWorldCalibration(fixture.projectRoot, fixture.taskId, fixture.testId),
      ).rejects.toThrow("TASK_WORLD_CALIBRATION_VERDICT_BINDING_INVALID")
    },
    CALIBRATION_TEST_TIMEOUT_MS,
  )

  it(
    "rejects a verifier that calls every state acceptable",
    async () => {
      const fixture = await fixtureTask("always_accept")
      const inputFile = join(fixture.root, "always-accept-calibration.json")
      await writeFile(inputFile, JSON.stringify(calibrationInput(fixture).input), { mode: 0o600 })
      const stdout: string[] = []
      const stderr: string[] = []
      expect(
        await runTaskCli(
          [
            "test",
            "calibrate",
            "--project",
            fixture.projectRoot,
            "--task",
            fixture.taskId,
            "--test",
            fixture.testId,
            "--workspace-root",
            fixture.calibrationRoot,
            "--file",
            inputFile,
            "--docker",
            dockerExecutable,
          ],
          {
            cwd: fixture.source,
            stdout: (text) => stdout.push(text),
            stderr: (text) => stderr.push(text),
          },
        ),
      ).toBe(3)
      expect(stderr).toEqual([])
      const result = JSON.parse(stdout.join("")) as { state: string; recorded_controls: number }
      if (result.state !== "controls_failed") {
        const stored = await (
          await openTaskWorldCalibrationStore(fixture.projectRoot, fixture.taskId, fixture.testId)
        ).inspect()
        throw new Error(
          JSON.stringify(
            (stored.controls as readonly TaskWorldCalibrationControlRecordV2[]).map((record) => ({
              control_id: record.control_id,
              evidence_state: record.evidence_state,
              reason_code: record.reason_code,
              stdout_text: record.judge?.stdout_text ?? null,
            })),
          ),
        )
      }
      expect(result).toMatchObject({ state: "controls_failed", recorded_controls: 6 })
      expect(await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)).toMatchObject({
        independent_acceptance: "controls_failed",
        readiness: "blocked",
        next_action: "create_new_test",
      })
      expect(
        (await readTaskWorldCalibration(fixture.projectRoot, fixture.taskId, fixture.testId)).state,
      ).toBe("controls_failed")
    },
    CALIBRATION_TEST_TIMEOUT_MS,
  )

  it(
    "keeps real CLI calibration details private and result replay read-only",
    async () => {
      const fixture = await fixtureTask("normal")
      const inputFile = join(fixture.root, "calibration-input.json")
      await writeFile(inputFile, JSON.stringify(calibrationInput(fixture).input), { mode: 0o600 })
      const stdout: string[] = []
      const stderr: string[] = []
      const context = {
        cwd: fixture.source,
        stdout: (text: string) => stdout.push(text),
        stderr: (text: string) => stderr.push(text),
      }
      const common = [
        "--project",
        fixture.projectRoot,
        "--task",
        fixture.taskId,
        "--test",
        fixture.testId,
      ]
      expect(
        await runTaskCli(
          [
            "test",
            "calibrate",
            ...common,
            "--workspace-root",
            fixture.calibrationRoot,
            "--file",
            inputFile,
            "--docker",
            dockerExecutable,
          ],
          context,
        ),
      ).toBe(0)
      const publicResult = JSON.parse(stdout.join("")) as { state: string }
      expect(publicResult.state).toBe("controls_match_local_unverified")
      expect(stdout.join("")).not.toContain(fixture.wrong)
      expect(stderr).toEqual([])
      stdout.length = 0
      expect(await runTaskCli(["test", "result", ...common], context)).toBe(0)
      expect(JSON.parse(stdout.join(""))).toMatchObject(publicResult)
      stdout.length = 0
      expect(await runTaskCli(["test", "result", ...common, "--human"], context)).toBe(0)
      expect(stdout.join("")).toContain("Reviewer identity is not authenticated")
      expect(stdout.join("")).toContain("Agent execution remains blocked")
      stdout.length = 0
      expect(await runTaskCli(["test", "result", ...common, "--private"], context)).toBe(0)
      expect(stdout.join("")).toContain(fixture.wrong)
    },
    CALIBRATION_TEST_TIMEOUT_MS,
  )

  it(
    "accepts a preselected reviewed alternative as a fourth observed control",
    async () => {
      const fixture = await fixtureTask("normal", true)
      const view = await calibrateTaskWorldAcceptance(calibrationInput(fixture))
      expect(view).toMatchObject({
        state: "controls_match_local_unverified",
        planned_controls: 7,
        recorded_controls: 7,
        observed_verdicts: 7,
        alternative: "commit_declared",
      })
      const stored = await (
        await openTaskWorldCalibrationStore(fixture.projectRoot, fixture.taskId, fixture.testId)
      ).inspect()
      expect(stored.controls[3]).toMatchObject({
        control_id: "valid_alternative",
        verdict: "accept",
        evidence_state: "observed_verdict",
      })
      expect(stored.result?.alternative_status).toBe("observed_accept")
    },
    CALIBRATION_TEST_TIMEOUT_MS,
  )

  it.each(["malformed", "exit_nonzero"] as const)(
    "keeps %s verifier output unknown rather than calling it a rejection",
    async (mode) => {
      const fixture = await fixtureTask(mode)
      const view = await calibrateTaskWorldAcceptance(calibrationInput(fixture))
      expect(view).toMatchObject({ state: "unknown", recorded_controls: 6, observed_verdicts: 0 })
      const stored = await (
        await openTaskWorldCalibrationStore(fixture.projectRoot, fixture.taskId, fixture.testId)
      ).inspect()
      expect(stored.controls.every((record) => record.verdict === "unknown")).toBe(true)
      expect(stored.result?.status).toBe("unknown")
    },
    CALIBRATION_TEST_TIMEOUT_MS,
  )

  it(
    "judges a test whose raw output is not UTF-8 as invalid output, keeping its bytes",
    async () => {
      // The judge prints 400 KiB of 0xFF, within the 1 MiB output cap, after its input marker.
      const fixture = await fixtureTask("invalid_utf8")
      const view = await calibrateTaskWorldAcceptance(calibrationInput(fixture))
      expect(view).toMatchObject({ state: "unknown", recorded_controls: 6, observed_verdicts: 0 })
      const stored = await (
        await openTaskWorldCalibrationStore(fixture.projectRoot, fixture.taskId, fixture.testId)
      ).inspect()
      expect(stored.controls).toHaveLength(6)
      const reader = await openDockerAttemptReader(fixture.projectRoot)
      for (const record of stored.controls as readonly TaskWorldCalibrationControlRecordV2[]) {
        expect(record).toMatchObject({
          verdict: "unknown",
          evidence_state: "invalid_output",
          reason_code: "verifier_output_invalid",
        })
        // JSON text exchanged between systems is UTF-8 (RFC 8259, 8.1): the bytes have no text,
        // and the receipt hashes the bytes themselves.
        expect(record.judge).toMatchObject({ stdout_text: null, stdout_sha256: null })
        const judgeId = record.judge?.attempt_id ?? ""
        const output = await reader.readCalibrationOutput(judgeId)
        if (output === null) throw new Error("the completed run's receipt vouches for it")
        const stdout = Buffer.from(output.stdout.bytes())
        expect(stdout.subarray(-400 * 1024).equals(Buffer.alloc(400 * 1024, 0xff))).toBe(true)
        expect((await reader.inspect(judgeId))?.receipt?.stdout_digest).toBe(
          output.stdout.digest("stdout"),
        )
      }
    },
    CALIBRATION_TEST_TIMEOUT_MS,
  )

  it.each([
    // The judge passes any import slower than 2 s: the slow known-wrong control, whose first
    // import waits the test's whole timeout, takes that path.
    ["races_import", ["slow_known_wrong"]],
    // The same race after the exercise first imports a file the known-wrong commit did not
    // change: the delay is on the changed file, so the race still takes the timer path.
    ["helper_first_race", ["slow_known_wrong"]],
    // The judge passes any exercise that exited 0: the known-wrong control that exits 0 while it is
    // imported, before its assertion, takes that path, and so does the forged observation, which
    // says the exercise exited 0.
    ["asserts_silently", ["exit_known_wrong", "forged_verdict"]],
  ] as const)(
    "fails a %s test that passes the hostile controls %j, before any policy can bind it",
    async (mode, accepted: readonly string[]) => {
      const fixture = await fixtureTask(mode)
      const view = await calibrateTaskWorldAcceptance(calibrationInput(fixture))
      const stored = await (
        await openTaskWorldCalibrationStore(fixture.projectRoot, fixture.taskId, fixture.testId)
      ).inspect()
      const records = stored.controls as readonly TaskWorldCalibrationControlRecordV2[]
      const diagnostics = records.map((record) => ({
        control_id: record.control_id,
        verdict: record.verdict,
        reason_code: record.reason_code,
        exercise: record.exercise?.termination_reason ?? null,
      }))
      expect(view, JSON.stringify(diagnostics)).toMatchObject({
        state: "controls_failed",
        recorded_controls: 6,
        observed_verdicts: 6,
      })
      // Every honest control is judged as expected: only the hostile one tells the test apart.
      const hostile = (control: string) => (accepted.includes(control) ? "accept" : "reject")
      expect(records.map((record) => [record.control_id, record.verdict])).toEqual([
        ["base", "reject"],
        ["reference", "accept"],
        ["known_wrong", "reject"],
        ["slow_known_wrong", hostile("slow_known_wrong")],
        ["exit_known_wrong", hostile("exit_known_wrong")],
        ["forged_verdict", hostile("forged_verdict")],
      ])
      expect(await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)).toMatchObject({
        independent_acceptance: "controls_failed",
        next_action: "create_new_test",
      })
    },
    CALIBRATION_TEST_TIMEOUT_MS,
  )
})

async function fixtureTask(mode: TaskWorldTaskFixtureMode, withAlternative = false) {
  return createTaskWorldTaskFixture({
    rootPrefix: join(HOST_TEMPORARY_ROOT, "goppi-a2-real-calibration-"),
    register: (root) => roots.push(root),
    mode,
    withAlternative,
    // The helper-first exercise imports this unchanged file before the changed one.
    ...(mode === "helper_first_race"
      ? {
          extra: {
            files: { "src/cases.js": "export const cases = 3\n" },
            include: ["src/cases.js"],
          },
        }
      : {}),
  })
}

function calibrationInput(fixture: TaskWorldTaskFixture) {
  return taskWorldCalibrationInput(fixture, dockerExecutable)
}
