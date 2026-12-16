import { randomBytes } from "node:crypto"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises"
import type { ServerResponse } from "node:http"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const evidenceReads = vi.hoisted(() => ({
  afterRead: undefined as ((path: string, text: string) => Promise<void>) | undefined,
}))
vi.mock("../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/artifacts.js")>()
  return {
    ...actual,
    readProjectFile: async (...args: Parameters<typeof actual.readProjectFile>) => {
      const text = await actual.readProjectFile(...args)
      if (typeof args[1] === "string") await evidenceReads.afterRead?.(args[1], text)
      return text
    },
  }
})

import { evaluateTaskWorldPiAttempt } from "../../src/application/task-world/attempt-evaluation.js"
import { readTaskWorldExecutionAttemptJournal } from "../../src/application/task-world/execution-attempt.js"
import { taskWorldLiveBudgetGuidance } from "../../src/application/task-world/execution-attempt-live.js"
import { runTaskCli } from "../../src/cli/task.js"

import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import { openTaskWorldExecutionStore } from "../../src/runtime/task-world-execution-store.js"
import { openTaskWorldHostAuthorizationStore } from "../../src/runtime/task-world-host-authorization-store.js"
import { writeDockerOwnerScopeFixture } from "../runtime/docker-owner-scope-fixture.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import {
  EXAMPLE_CREDENTIAL_ENV,
  EXAMPLE_ENDPOINT,
  EXAMPLE_MODEL,
} from "../support/provider-selection.js"
import {
  attemptResources,
  DOCKER,
  docker,
  finalStream,
  livePodContext,
  removeAttemptResources,
  startLiveUpstream,
  toolCallStream,
  type UpstreamDial,
} from "./task-world-pi-live-pod-fixture.js"
import {
  createTaskWorldTaskFixture,
  expectCalibratedTaskWorldFixture,
  TASK_WORLD_NODE_IMAGE,
} from "./task-world-task-fixture.js"

// Opt-in: `goppi task policy`, `task grant` and `task run` through the task CLI on a real daemon, a
// task calibrated there and the real no-provider host capability check. The live pod runs under
// the TR3-F1 test profile (fake TLS upstream on this host, test CA, injected relay dial) through the
// internal `testPrograms` seam, so nothing contacts any external provider; the held key is synthetic. The account's
// host state is a temporary home.
const enabled = process.env["GOPPI_DOCKER_TESTS"] === "1"
/** Plainly synthetic and low in entropy, yet long enough for the leak scan; never an account's. */
const SYNTHETIC_KEY = `SYNTHETIC-NOT-A-KEY-${"x".repeat(24)}`
const EUID = process.geteuid?.() ?? 0
const roots = new Set<string>()
const attempts = new Set<string>()
const closers: Array<() => Promise<void>> = []

afterEach(async () => {
  evidenceReads.afterRead = undefined
  for (const close of closers.splice(0)) await close()
  for (const attemptId of attempts) await removeAttemptResources(attemptId)
  attempts.clear()
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

type Reply = Readonly<{ status: number; body: string }> | "drop"

async function upstream(replies: readonly Reply[]) {
  let calls = 0
  const server = await startLiveUpstream((request, response: ServerResponse) => {
    const reply = replies[calls] ?? { status: 500, body: "unexpected call" }
    calls += 1
    if (reply === "drop") request.socket.destroy()
    else response.writeHead(reply.status, { "content-type": "text/event-stream" }).end(reply.body)
  })
  closers.push(() => server.close())
  return server
}

async function repoDigest(name: string): Promise<string> {
  const digests = JSON.parse(
    await docker(["image", "inspect", name, "--format", "{{json .RepoDigests}}"]),
  ) as unknown
  if (!Array.isArray(digests) || typeof digests[0] !== "string")
    throw new Error(`PINNED_IMAGE_REQUIRED: ${name}`)
  return digests[0]
}

async function privateJson(directory: string, value: unknown): Promise<string> {
  const path = join(directory, `${randomBytes(4).toString("hex")}.json`)
  await writeFile(path, JSON.stringify(value), { mode: 0o600 })
  await chmod(path, 0o600)
  return path
}

async function cli(argv: readonly string[], live: Parameters<typeof runTaskCli>[1]["live"]) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await runTaskCli(argv, {
    cwd: "/",
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    ...(live === undefined ? {} : { live }),
  })
  return { code, stdout: stdout.join(""), stderr: stderr.join("") }
}

/** A calibrated task with a live policy and a sealed grant, prepared through the CLI. */
async function grantedTask(
  upstream: UpstreamDial,
  limits: Readonly<{ max_gateway_request_bytes?: number }> = {},
) {
  const fixture = await createTaskWorldTaskFixture({
    rootPrefix: join(HOST_TEMPORARY_ROOT, "goppi-tr3g2-"),
    register: (root) => roots.add(root),
  })
  await expectCalibratedTaskWorldFixture(fixture, DOCKER)
  const home = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-tr3g2-home-"))
  roots.add(home)
  const inputs = join(fixture.root, "inputs")
  const attemptsRoot = join(fixture.root, "attempts")
  for (const path of [inputs, attemptsRoot]) await mkdir(path, { mode: 0o700 })
  const hostStore = openTaskWorldHostAuthorizationStore({
    platform: "linux",
    account: () => ({ uid: EUID, homedir: home }),
    hostIdentity: "tr3g2-host",
  })
  const base = ["--project", fixture.projectRoot, "--task", fixture.taskId]
  const policyFile = await privateJson(inputs, {
    schema: "goppi.task_world_execution_policy_input.v2",
    test_id: fixture.testId,
    pi_image_repo_digest: await repoDigest(
      process.env["GOPPI_DOCKER_PI_IMAGE"] ?? "goppi-pi:1.8.0",
    ),
    gateway_image_repo_digest: await repoDigest(
      process.env["GOPPI_DOCKER_GATEWAY_IMAGE"] ?? TASK_WORLD_NODE_IMAGE,
    ),
    provider: "openai_compatible",
    endpoint: EXAMPLE_ENDPOINT,
    model: EXAMPLE_MODEL,
    credential_env: EXAMPLE_CREDENTIAL_ENV,
    allowed_new_paths: [],
    max_gateway_requests: 4,
    max_gateway_request_bytes: limits.max_gateway_request_bytes ?? 256 * 1024,
    max_output_tokens: 128,
    workload_timeout_ms: 120_000,
    max_reported_cost_usd: 0.25,
  })
  const policy = await cli(["policy", ...base, "--policy-file", policyFile, "--docker", DOCKER], {
    hostStore,
  })
  expect(policy.code, policy.stderr).toBe(0)
  const { attempt_id: attemptId } = JSON.parse(policy.stdout) as { attempt_id: string }
  attempts.add(attemptId)
  const authorizationFile = await privateJson(inputs, {
    schema: "goppi.task_world_execution_authorization_input.v1",
    operator_label: "tr3g2-operator",
    expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
    max_gateway_requests: 4,
    max_reported_cost_usd: 0.2,
    accepts_unverified_local_review: true,
    reported_cost_is_not_provider_billing_cap: true,
  })
  const grantFile = join(inputs, "grant.json")
  const grant = await cli(
    ["grant", ...base, "--authorization-file", authorizationFile, "--grant-out", grantFile],
    { hostStore },
  )
  expect(grant.code, grant.stderr).toBe(0)
  const testPrograms = livePodContext(
    { projectRoot: fixture.projectRoot, workspaceRoot: attemptsRoot },
    upstream,
  ).testPrograms
  if (testPrograms === undefined) throw new Error("TEST_PROFILE_MISSING")
  const live = {
    hostStore,
    resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: SYNTHETIC_KEY }),
    testPrograms,
  }
  const run = [
    "run",
    ...base,
    "--workspace-root",
    attemptsRoot,
    "--grant-file",
    grantFile,
    "--docker",
    DOCKER,
  ]
  return { fixture, attemptId, attemptsRoot, base, live, run }
}

/** Every byte the attempt left on the host: its journal and its attempt root. */
async function hostText(projectRoot: string, attemptsRoot: string): Promise<string> {
  const parts: string[] = []
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) parts.push(await readFile(path, "latin1"))
    }
  }
  await walk(join(projectRoot, ".goppi"))
  await walk(attemptsRoot)
  return parts.join("\n")
}

describe.skipIf(!enabled)("goppi task run on Docker (test profile, synthetic key)", () => {
  it("runs one clean live attempt, reports every dimension and never dispatches the grant again", {
    timeout: 600_000,
  }, async () => {
    const server = await upstream([
      {
        status: 200,
        body: toolCallStream("write", {
          path: "src/state.js",
          content: "export const state = 'pending'\n",
        }),
      },
      { status: 200, body: finalStream("done") },
    ])
    const ready = await grantedTask(server.dial)

    const started = Date.now()
    const run = await cli(ready.run, ready.live)
    const elapsedMs = Date.now() - started
    expect(run.code, `${server.route}\n${run.stdout}${run.stderr}`).toBe(0)
    const output = JSON.parse(run.stdout)
    expect(output).toMatchObject({
      state: "handed_to_owner",
      task_id: ready.fixture.taskId,
      attempt_id: ready.attemptId,
      grant_consumption: "consumed",
      grant_consumed: true,
      provider_contact: { state: "http_response_received", status: 200 },
      model_completion: { state: "complete" },
      q5: { state: "clean" },
      workspace_quota: { state: "within_limit" },
      collection: { state: "accepted" },
      programs: { gateway: "test_profile", relay: "test_profile" },
      evidence: "test_profile_not_live_evidence",
      attempt: {
        gate: "attempt_recorded",
        outcome: "completed",
        exit_code: 0,
        cleanup: "removed",
        binding_check: "caller_confirmed",
      },
    })
    expect(server.calls.length).toBe(2)
    expect(await attemptResources(ready.attemptId)).toEqual([])

    // The result reads the same dimensions and the delta of the collected workspace; the test
    // profile is never live evidence, so the patch is not eligible for production evaluation.
    const result = await cli(["result", ...ready.base], undefined)
    expect(result.code, result.stderr).toBe(0)
    const read = JSON.parse(result.stdout)
    expect(read.attempt).toMatchObject({
      provider: "openai_compatible",
      delta: {
        status: "unattributed_workspace_delta",
        scope: "within_allowed_paths",
        changed_paths: ["src/state.js"],
      },
      reason_code: "test_profile_not_live_evidence",
      live: {
        provider_contact: { state: "http_response_received", status: 200 },
        model_completion: { state: "complete" },
        evidence: "test_profile_not_live_evidence",
      },
    })
    expect(read.view).toMatchObject({
      execution_gate: "attempt_recorded",
      model_execution: "live_provider_dimensions",
      patch_receipt: "not_eligible",
      next_action: "inspect_attempt_result",
    })
    expect(read.attempt_trace.gateway_exchange).toMatchObject({ state: "recorded" })
    expect(read.attempt_trace.candidate_output.state).toBe("recorded")
    expect(output.next_action).toBe(read.view.next_action)
    const human = await cli(["result", ...ready.base, "--human"], undefined)
    expect(human.stdout).toContain("Live attempt: provider contact http_response_received(200)")
    expect(human.stdout).toContain("not evidence of a live provider attempt")
    const privateRead = await cli(["result", ...ready.base, "--private"], undefined)
    expect(privateRead.code, privateRead.stderr).toBe(0)
    // MCP goppi_get_task returns the same result as the subject of its agent result.
    const envelope = await cli(["result", ...ready.base, "--json-envelope"], undefined)
    expect(envelope.code, envelope.stderr).toBe(0)
    expect(JSON.parse(envelope.stdout).subject.attempt.live).toEqual(read.attempt.live)

    const evaluatorRoot = join(ready.fixture.root, "evaluator")
    await mkdir(evaluatorRoot, { mode: 0o700 })
    const evaluate = [...ready.base, "--workspace-root", evaluatorRoot, "--docker", DOCKER]
    const refusedEvaluation = await cli(["evaluate", ...evaluate], undefined)
    expect(refusedEvaluation.code).toBe(3)
    expect(JSON.parse(refusedEvaluation.stdout)).toMatchObject({
      refusals: ["attempt_not_eligible"],
      reason_code: "test_profile_not_live_evidence",
      patch_receipt: "not_eligible",
    })

    // An internal seam admits the test profile to exercise the live seal and acceptance path;
    // the seal still records it as no live evidence.
    const evaluated = await evaluateTaskWorldPiAttempt(
      {
        project_root: ready.fixture.projectRoot,
        task_id: ready.fixture.taskId,
        workspace_root: evaluatorRoot,
        docker_executable: DOCKER,
      },
      { testProfileEvidence: "admitted" },
    )
    expect(evaluated, JSON.stringify(evaluated)).toMatchObject({
      refusals: [],
      patch_receipt: "sealed",
      acceptance_run: "observed_accept_local_unverified",
    })
    const seal = JSON.parse(
      await readFile(
        join(
          ready.fixture.projectRoot,
          ".goppi/task-world-tasks",
          ready.fixture.taskId,
          "51-live-patch-seal.json",
        ),
        "utf8",
      ),
    )
    expect(seal).toMatchObject({
      schema: "goppi.task_world_patch_seal.v2",
      program_evidence: "test_profile_not_live_evidence",
      producer: "pi_process_live_provider",
      changes: [{ path: "src/state.js", operation: "modify" }],
    })
    const executionStore = await openTaskWorldExecutionStore(
      ready.fixture.projectRoot,
      ready.fixture.taskId,
    )
    const liveSealReadA = await executionStore.readPatchSeal()
    if (liveSealReadA === null || liveSealReadA.docker.kind !== "present")
      throw new Error("the live seal read retains its verified Docker snapshot")
    if (liveSealReadA.observation === null)
      throw new Error("the live seal read retains its verified observation")
    const copiedLiveObservation = Object.freeze({ ...liveSealReadA.observation })
    const forgedEvidence = await (
      await openDockerAttemptReader(ready.fixture.projectRoot)
    ).inspectPiLiveEvidence(ready.attemptId)
    if (forgedEvidence.kind !== "present") throw new Error("the live journal is present")
    const liveObservationPath = join(
      ready.fixture.projectRoot,
      ".goppi/task-world-tasks",
      ready.fixture.taskId,
      "45-live-attempt-observation.json",
    )
    const liveObservationBytes = await readFile(liveObservationPath)
    await unlink(liveObservationPath)
    try {
      await expect(
        executionStore.readPatchSeal({
          docker: forgedEvidence,
          liveObservation: copiedLiveObservation,
        } as never),
      ).rejects.toThrow("TASK_WORLD_LIVE_OBSERVATION_BINDING_INVALID")
      const missingObservationEvidence = await (
        await openDockerAttemptReader(ready.fixture.projectRoot)
      ).inspectPiLiveEvidence(ready.attemptId)
      if (missingObservationEvidence.kind !== "present")
        throw new Error("the live journal remains present")
      const missingObservationSession = await executionStore.readLiveObservationSession(
        missingObservationEvidence.value,
      )
      expect(missingObservationSession.observation).toBeNull()
      await expect(
        executionStore.readPatchSeal({
          docker: missingObservationEvidence,
          liveObservationSession: missingObservationSession,
        }),
      ).rejects.toThrow("TASK_WORLD_PATCH_SEAL_BINDING_INVALID")
    } finally {
      await writeFile(liveObservationPath, liveObservationBytes, { mode: 0o600 })
    }
    const baselineLiveOperation = await readTaskWorldExecutionAttemptJournal(
      ready.fixture.projectRoot,
      ready.fixture.taskId,
      Date.now(),
      { hostStore: ready.live.hostStore, includeTraceEvidence: true },
    )
    if (
      baselineLiveOperation.sealRead === null ||
      baselineLiveOperation.dockerRead?.evidence.kind !== "present"
    )
      throw new Error("the baseline live operation returns its evidence session")
    expect(baselineLiveOperation.sealRead.docker.snapshot_digest).toBe(
      baselineLiveOperation.dockerRead.evidence.snapshot_digest,
    )
    const journalPath = join(
      ready.fixture.projectRoot,
      ".goppi",
      "docker-attempts",
      ready.attemptId,
    )
    const ownerScopePath = join(journalPath, "01-owner-pid-namespace.json")
    const ownerScopeBytesA = await readFile(ownerScopePath)
    const liveSealPath = `.goppi/task-world-tasks/${ready.fixture.taskId}/51-live-patch-seal.json`
    let replacedLiveScope = false
    try {
      evidenceReads.afterRead = async (path) => {
        if (path !== liveSealPath) return
        evidenceReads.afterRead = undefined
        replacedLiveScope = true
        await writeDockerOwnerScopeFixture(journalPath, null)
      }
      const operationRead = await readTaskWorldExecutionAttemptJournal(
        ready.fixture.projectRoot,
        ready.fixture.taskId,
        Date.now(),
        { hostStore: ready.live.hostStore, includeTraceEvidence: true },
      )
      expect(replacedLiveScope).toBe(true)
      expect(operationRead.state.patch_receipt).toBe("sealed")
      if (operationRead.sealRead === null || operationRead.dockerRead?.evidence.kind !== "present")
        throw new Error("the task read retains its live evidence and seal session")
      expect(operationRead.sealRead.outcome.content_digest).toBe(
        liveSealReadA.outcome.content_digest,
      )
      expect(operationRead.sealRead.docker.snapshot_digest).toBe(
        operationRead.dockerRead.evidence.snapshot_digest,
      )
      expect(operationRead.sealRead.docker.snapshot_digest).toBe(
        baselineLiveOperation.sealRead.docker.snapshot_digest,
      )
      expect(operationRead.dockerRead.evidence.value).toEqual(
        baselineLiveOperation.dockerRead.evidence.value,
      )
      expect(operationRead.dockerRead.evidence.artifacts).toEqual(
        baselineLiveOperation.dockerRead.evidence.artifacts,
      )
    } finally {
      evidenceReads.afterRead = undefined
      await writeFile(ownerScopePath, ownerScopeBytesA, { mode: 0o600 })
    }
    const final = JSON.parse((await cli(["result", ...ready.base], undefined)).stdout)
    expect(final.view).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "observed_accept_local_unverified",
      next_action: "inspect_attempt_result",
    })
    expect(final.attempt.live.evidence).toBe("test_profile_not_live_evidence")

    // The grant is consumed: a second run refuses before anything runs.
    const again = await cli(ready.run, ready.live)
    expect(again.code).toBe(3)
    expect(JSON.parse(again.stderr).error).toMatchObject({
      code: "grant_already_claimed",
      grant_consumption: "consumed",
      grant_consumed: true,
      provider_contact: { state: "http_response_received", status: 200 },
    })
    expect(server.calls.length).toBe(2)

    // The synthetic key is in no output and no host byte the attempt left.
    for (const text of [run.stdout, run.stderr, again.stdout, again.stderr])
      expect(text).not.toContain(SYNTHETIC_KEY)
    expect(await hostText(ready.fixture.projectRoot, ready.attemptsRoot)).not.toContain(
      SYNTHETIC_KEY,
    )
    const measure = process.env["GOPPI_TR3G2_MEASURE_FILE"]
    if (measure !== undefined)
      await writeFile(measure, `${JSON.stringify({ scenario: "clean", elapsedMs, output })}\n`, {
        flag: "a",
      })
  })

  it("answers the run that lost the claim as soon as the winner's attempt shows itself", {
    timeout: 600_000,
  }, async () => {
    // The provider holds its first answer, so the winning attempt stays in progress meanwhile.
    let answer = () => {}
    const held = new Promise<void>((resolve) => {
      answer = resolve
    })
    let calls = 0
    const server = await startLiveUpstream((_request, response: ServerResponse) => {
      calls += 1
      // Each answer is fixed when its request arrives, whenever the provider releases it.
      const first = calls === 1
      void held.then(() =>
        response
          .writeHead(first ? 200 : 500, { "content-type": "text/event-stream" })
          .end(first ? finalStream("done") : "unexpected call"),
      )
    })
    closers.push(() => server.close())
    const ready = await grantedTask(server.dial)

    // A loser that waited out its bound would answer only after 120 seconds.
    const live = { ...ready.live, claimSettleMs: 120_000 }
    const started = Date.now()
    const runs = [cli(ready.run, live), cli(ready.run, live)]
    const first = await Promise.race(runs)
    const settledMs = Date.now() - started
    // A run started later, while the winner's attempt is still in progress.
    const later = await cli(ready.run, ready.live)
    answer()
    const outputs = (await Promise.all(runs)).map((run) =>
      JSON.parse(run.stdout === "" ? run.stderr : run.stdout),
    )
    const winners = outputs.filter((output) => output.state === "handed_to_owner")
    expect(winners).toHaveLength(1)
    // The loser answered first, while the winner's attempt was still in progress: it stopped
    // waiting once that attempt showed itself, long before its bound, and answered as the later
    // run does. Both name the winner's attempt, whose provider contact is not sealed yet.
    const answered = (run: Readonly<{ code: number; stderr: string }>) => {
      const { code, grant_consumption, attempt_id, provider_contact, next_action } = JSON.parse(
        run.stderr,
      ).error
      return { exit: run.code, code, grant_consumption, attempt_id, provider_contact, next_action }
    }
    expect(answered(first)).toEqual({
      exit: 3,
      code: "grant_already_claimed",
      grant_consumption: "consumed",
      attempt_id: winners[0].attempt_id,
      provider_contact: { state: "pending" },
      next_action: "wait_for_attempt",
    })
    expect(answered(later)).toEqual(answered(first))
    expect(settledMs).toBeLessThan(60_000)
  })

  it("keeps a dropped upstream contact unknown after forward with the grant consumed", {
    timeout: 600_000,
  }, async () => {
    const server = await upstream(["drop"])
    const ready = await grantedTask(server.dial)
    const started = Date.now()
    const run = await cli(ready.run, ready.live)
    const elapsedMs = Date.now() - started
    expect(run.code, `${server.route}\n${run.stdout}${run.stderr}`).toBe(3)
    const output = JSON.parse(run.stdout)
    expect(output).toMatchObject({
      state: "handed_to_owner",
      grant_consumption: "consumed",
      grant_consumed: true,
      provider_contact: { state: "contact_unknown_after_forward", request: 1 },
      model_completion: { state: "incomplete" },
      attempt: { gate: "attempt_recorded", cleanup: "removed" },
      next_action: "inspect_attempt_result",
    })
    expect(server.calls.length).toBeLessThanOrEqual(1)
    expect(await attemptResources(ready.attemptId)).toEqual([])
    const stored = await (
      await openTaskWorldExecutionStore(ready.fixture.projectRoot, ready.fixture.taskId)
    ).inspectV2()
    expect(stored.claim).not.toBeNull()
    // Recovery of a recorded attempt changes nothing and keeps the contact unknown.
    const recover = await cli(["recover", ...ready.base, "--docker", DOCKER], undefined)
    expect(recover.code, recover.stderr).toBe(0)
    expect(JSON.parse(recover.stdout)).toMatchObject({
      state: "already_recorded",
      refusal: null,
      grant_consumption: "consumed",
      grant_consumed: true,
      provider_contact: { state: "contact_unknown_after_forward", request: 1 },
      next_action: "inspect_attempt_result",
    })
    const result = JSON.parse((await cli(["result", ...ready.base], undefined)).stdout)
    expect(result.attempt).toMatchObject({
      reason_code: "provider_turn_incomplete",
      live: { provider_contact: { state: "contact_unknown_after_forward" } },
    })
    expect(server.calls.length).toBeLessThanOrEqual(1)
    const measure = process.env["GOPPI_TR3G2_MEASURE_FILE"]
    if (measure !== undefined)
      await writeFile(measure, `${JSON.stringify({ scenario: "drop", elapsedMs, output })}\n`, {
        flag: "a",
      })
  })

  it("records a changed collected workspace as a refusal and a changed observation as unverifiable", {
    timeout: 600_000,
  }, async () => {
    const server = await upstream([
      {
        status: 200,
        body: toolCallStream("write", {
          path: "src/state.js",
          content: "export const state = 'pending'\n",
        }),
      },
      { status: 200, body: finalStream("done") },
    ])
    const ready = await grantedTask(server.dial)
    const run = await cli(ready.run, ready.live)
    expect(run.code, `${server.route}\n${run.stdout}${run.stderr}`).toBe(0)
    // The collected copy changes after the run observed it.
    await writeFile(
      join(ready.attemptsRoot, ready.attemptId, "collected/src/state.js"),
      "export const state = 'tampered'\n",
    )
    const evaluatorRoot = join(ready.fixture.root, "evaluator")
    await mkdir(evaluatorRoot, { mode: 0o700 })
    const evaluated = await evaluateTaskWorldPiAttempt(
      {
        project_root: ready.fixture.projectRoot,
        task_id: ready.fixture.taskId,
        workspace_root: evaluatorRoot,
        docker_executable: DOCKER,
      },
      { testProfileEvidence: "admitted" },
    )
    expect(evaluated).toMatchObject({
      refusals: ["collected_workspace_changed"],
      patch_receipt: "not_eligible",
      reason_code: "collected_workspace_changed",
    })
    const taskDirectory = join(
      ready.fixture.projectRoot,
      ".goppi/task-world-tasks",
      ready.fixture.taskId,
    )
    expect(
      JSON.parse(await readFile(join(taskDirectory, "51-live-patch-seal.json"), "utf8")),
    ).toMatchObject({
      schema: "goppi.task_world_patch_refusal.v2",
      reason: "collected_workspace_changed",
    })
    const refused = JSON.parse((await cli(["result", ...ready.base], undefined)).stdout)
    expect(refused.view).toMatchObject({
      patch_receipt: "not_eligible",
      next_action: "preserve_evidence",
    })
    // An observation edited after it was stored no longer verifies against the journal.
    const observationPath = join(taskDirectory, "45-live-attempt-observation.json")
    const observation = JSON.parse(await readFile(observationPath, "utf8"))
    await chmod(observationPath, 0o600)
    await writeFile(
      observationPath,
      `${JSON.stringify({ ...observation, changes: [], delta_status: "no_changes_observed" })}\n`,
    )
    const tampered = JSON.parse((await cli(["result", ...ready.base], undefined)).stdout)
    expect(tampered.view).toMatchObject({
      execution_gate: "execution_evidence_invalid",
      next_action: "preserve_evidence",
    })
  })

  it("leaves Pi refused past its request limit unevaluated, whatever end the run took", {
    timeout: 600_000,
  }, async () => {
    // Every answer calls a tool, so Pi asks for more than the policy's four requests.
    const write = {
      status: 200,
      body: toolCallStream("write", {
        path: "src/state.js",
        content: "export const state = 'pending'\n",
      }),
    }
    const server = await upstream([write, write, write, write])
    const ready = await grantedTask(server.dial)
    const run = await cli(ready.run, ready.live)
    // Never a complete run: the gateway's refusal ended the model's session.
    expect(run.code, `${server.route}\n${run.stdout}${run.stderr}`).toBe(3)
    const output = JSON.parse(run.stdout)
    expect(output, JSON.stringify(output.attempt)).toMatchObject({
      state: "handed_to_owner",
      grant_consumption: "consumed",
      provider_contact: { state: "http_response_received", status: 200 },
      model_completion: { state: "incomplete", reason: "request_limit_reached" },
      q5: { state: "clean" },
      attempt: { gate: "attempt_recorded", cleanup: "removed" },
    })
    // The gateway forwarded the policy's four requests and none after them.
    expect(server.calls.length).toBe(4)
    expect(await attemptResources(ready.attemptId)).toEqual([])

    // The result names the budget, so it is never read as a wrong answer or a finished run.
    const read = JSON.parse((await cli(["result", ...ready.base], undefined)).stdout)
    expect(read.attempt).toMatchObject({
      reason_code: "request_limit_reached",
      live: { model_completion: { state: "incomplete", reason: "request_limit_reached" } },
    })
    expect(read.view).toMatchObject({
      patch_receipt: "not_eligible",
      acceptance_run: "not_applicable",
    })
    const envelope = JSON.parse(
      (await cli(["result", ...ready.base, "--json-envelope"], undefined)).stdout,
    )
    expect(envelope.verdict).toMatchObject({ value: "not_applicable" })
    expect(envelope.verdict.reason_codes).toContain("request_limit_reached")
    // An agent gets the step a person reads in the Budget line: a new task, after the view's own.
    expect(envelope.next_actions.map((next: { action: string }) => next.action)).toEqual([
      "inspect_attempt_result",
      "create_new_task",
    ])

    // Neither the CLI nor the seam that admits the test profile seals or evaluates its patch.
    const evaluatorRoot = join(ready.fixture.root, "evaluator")
    await mkdir(evaluatorRoot, { mode: 0o700 })
    const evaluate = [...ready.base, "--workspace-root", evaluatorRoot, "--docker", DOCKER]
    const refusedEvaluation = await cli(["evaluate", ...evaluate], undefined)
    expect(refusedEvaluation.code).toBe(3)
    expect(JSON.parse(refusedEvaluation.stdout)).toMatchObject({
      refusals: ["attempt_not_eligible"],
      reason_code: "request_limit_reached",
      patch_receipt: "not_eligible",
    })
    const evaluated = await evaluateTaskWorldPiAttempt(
      {
        project_root: ready.fixture.projectRoot,
        task_id: ready.fixture.taskId,
        workspace_root: evaluatorRoot,
        docker_executable: DOCKER,
      },
      { testProfileEvidence: "admitted" },
    )
    expect(evaluated, JSON.stringify(evaluated)).toMatchObject({
      patch_receipt: "not_eligible",
      reason_code: "request_limit_reached",
    })
    for (const text of [run.stdout, run.stderr]) expect(text).not.toContain(SYNTHETIC_KEY)
  })

  it("names the request-size budget when Pi's first request is over the policy's byte limit", {
    timeout: 600_000,
  }, async () => {
    // Pi's first request carries its system prompt and tools, far more than the policy's 1 KiB.
    const server = await upstream([])
    const ready = await grantedTask(server.dial, { max_gateway_request_bytes: 1024 })
    const run = await cli(ready.run, ready.live)
    expect(run.code, `${server.route}\n${run.stdout}${run.stderr}`).toBe(3)
    const output = JSON.parse(run.stdout)
    // The gateway refused it unforwarded, which ended the session before it reached the model.
    expect(output, JSON.stringify(output.attempt)).toMatchObject({
      state: "handed_to_owner",
      grant_consumption: "consumed",
      provider_contact: { state: "not_contacted" },
      model_completion: { state: "incomplete", reason: "request_bytes" },
      attempt: { gate: "attempt_recorded", cleanup: "removed" },
    })
    expect(server.calls.length).toBe(0)
    expect(await attemptResources(ready.attemptId)).toEqual([])

    // The result names the budget and what a new task raises, never Pi's exit.
    const read = JSON.parse((await cli(["result", ...ready.base], undefined)).stdout)
    expect(read.attempt).toMatchObject({ reason_code: "request_bytes_exceeded" })
    expect(read.view).toMatchObject({
      patch_receipt: "not_eligible",
      acceptance_run: "not_applicable",
    })
    const human = await cli(["result", ...ready.base, "--human"], undefined)
    expect(human.stdout).toContain(taskWorldLiveBudgetGuidance("request_bytes_exceeded"))
    const envelope = JSON.parse(
      (await cli(["result", ...ready.base, "--json-envelope"], undefined)).stdout,
    )
    expect(envelope.verdict.reason_codes).toContain("request_bytes_exceeded")
    expect(envelope.next_actions.map((next: { action: string }) => next.action)).toEqual([
      "inspect_attempt_result",
      "create_new_task",
    ])
    for (const text of [run.stdout, run.stderr, human.stdout])
      expect(text).not.toContain(SYNTHETIC_KEY)
  })
})
