import { type ChildProcess, fork } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PassThrough } from "node:stream"

import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio"
import { expect } from "vitest"
import {
  claimTaskWorldExecutionGrant,
  prepareTaskWorldExecutionPolicy,
} from "../../src/application/task-world/execution-policy.js"
import { runTaskWorldPiAttempt } from "../../src/application/task-world/execution-run.js"
import { runTaskCli } from "../../src/cli/task.js"
import {
  sealTaskWorldExecutionGrant,
  type TaskWorldExecutionPolicy,
} from "../../src/contracts/task-world-execution.js"
import type { TaskWorldTaskResult } from "../../src/contracts/task-world-task-result.js"
import { MCP_PROTOCOL_VERSION } from "../../src/mcp/protocol.js"
import { createGoppiMcpServer } from "../../src/mcp/tools.js"
import { hasDockerAttemptState } from "../../src/runtime/docker-store.js"
import { taskWorldPiExchangeV2RecordedSlot } from "../../src/runtime/task-world-pi-exchange-v2.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"
import {
  createTaskWorldTaskFixture,
  expectCalibratedTaskWorldFixture,
  type TaskWorldTaskFixture,
} from "../integration/task-world-task-fixture.js"
import { createFakeDockerPi, type FakeDockerPiConfig } from "../runtime/fake-docker-pi.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { captureSamePath, type SamePathSnapshot } from "../support/same-path-snapshot.js"

// Shared by the fake-Docker execution tests; each test file gets its own module instance.
export const CALIBRATION_IMAGE = `node@sha256:${"a".repeat(64)}`
export const PI_IMAGE = `goppi-pi@sha256:${"c".repeat(64)}`
export const GATEWAY_IMAGE = `node@sha256:${"d".repeat(64)}`
const PATH_ENV = "PATH=/usr/local/bin:/usr/bin:/bin"
export const PI_IMAGE_ID = `sha256:${"2".repeat(64)}`
export const GATEWAY_ENTRY = { id: `sha256:${"3".repeat(64)}`, env: [PATH_ENV] }
export const IMAGES = {
  [CALIBRATION_IMAGE]: { id: `sha256:${"1".repeat(64)}`, env: [PATH_ENV] },
  [PI_IMAGE]: { id: PI_IMAGE_ID, env: [PATH_ENV, "HOME=/tmp/goppi-home"] },
  [GATEWAY_IMAGE]: GATEWAY_ENTRY,
}
export const FIXTURE_PROVIDER = {
  kind: "fixture",
  steps: [
    {
      kind: "tool_call",
      tool: "write",
      arguments: { path: "src/state.js", content: "export const state = 'pending'\n" },
    },
    { kind: "final", text: "done" },
  ],
} as const

const roots = new Set<string>()
const workers = new Set<ChildProcess>()
/** This file's calibrated task and its kept copy; see `snapshotTask`. */
let snapshot: Readonly<{ task: ReadyTask; files: SamePathSnapshot }> | undefined
let snapshotInUse = false

/**
 * Call from `afterEach`: kills owned workers, waits until each has exited, and removes every root
 * this file created. A worker still running could write into the root the next test restores at
 * the same path.
 */
export async function cleanupExecutionFixtures(): Promise<void> {
  snapshotInUse = false
  await Promise.all([...workers].map(stopWorker))
  workers.clear()
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
}

export function registerExecutionRoot(root: string): void {
  roots.add(root)
}

/** A forked owner process the cleanup kills and waits for. */
export function registerExecutionWorker(worker: ChildProcess): void {
  workers.add(worker)
}

async function stopWorker(worker: ChildProcess): Promise<void> {
  if (worker.exitCode !== null || worker.signalCode !== null) return
  const exited = once(worker, "exit")
  worker.kill("SIGKILL")
  await exited
}

type FakeDocker = Awaited<ReturnType<typeof createFakeDockerPi>>
type ReadyTask = Readonly<{ fixture: TaskWorldTaskFixture; fake: FakeDocker; journal: string }>

export async function readyTask(config: Partial<FakeDockerPiConfig> = {}): Promise<ReadyTask> {
  const fixture = await createTaskWorldTaskFixture({
    rootPrefix: join(HOST_TEMPORARY_ROOT, "goppi-a3-e2-"),
    register: registerExecutionRoot,
    image: CALIBRATION_IMAGE,
  })
  const journal = join(fixture.projectRoot, ".goppi/docker-attempts")
  const fake = await createFakeDockerPi(fixture.root, IMAGES, {
    journal,
    calibrationAccept: { path: "src/state.js", includes: "'pending'" },
    ...config,
  })
  await expectCalibratedTaskWorldFixture(fixture, fake.executable)
  return { fixture, fake, journal }
}

/**
 * Fake Docker settings that act only on a Pi version probe, a candidate, its ledger collector or an
 * `acc-` acceptance run (`fake-docker-pi.ts`), never on the calibration's own `cal-` runs, which
 * `expectCalibrationCallsOnly` checks each time a snapshot is made. On the calibrated snapshot they
 * act as they would have from the fake's creation.
 */
const AFTER_CALIBRATION_SETTINGS: ReadonlySet<string> = new Set([
  "acceptanceJudgeStartFailures",
  "acceptanceRawStdoutHex",
  "acceptanceStartFailures",
  "acceptanceVerdictHex",
  "candidateExit",
  "candidateFiles",
  "candidateStderrHex",
  "candidateStdout",
  "candidateStdoutHex",
  "candidateWrite",
  "collector",
  "killParentOnAcceptanceStart",
  "killParentOnCandidateCreate",
  "ledger",
  "missingImageAfter",
  "piVersionInconclusive",
  "piVersionStdout",
])

/**
 * `readyTask` from this file's calibrated task: created and calibrated once, at the first test that
 * asks, then restored at the same absolute path for each test, since its records name that path.
 * One per test: another fixture in the same test, or one whose settings reach calibration, is
 * created fresh with `readyTask`.
 *
 * A restored calibration has new device and inode numbers for its files, and for its directories
 * whenever the root was made again, as the cleanup leaves it between tests. The snapshot relies on
 * its v4 records never comparing them when they are read: only running a v4 request compares its
 * workspace's identity (`validateTaskWorldCalibrationSources`, src/runtime/docker-executor.ts).
 * Should a read compare it, these tests must go back to `readyTask`.
 */
export async function snapshotTask(config: Partial<FakeDockerPiConfig> = {}): Promise<ReadyTask> {
  const reaching = Object.keys(config).filter((name) => !AFTER_CALIBRATION_SETTINGS.has(name))
  if (config.missingImageAfter?.reference === CALIBRATION_IMAGE) reaching.push("missingImageAfter")
  if (reaching.length > 0)
    throw new TypeError(`SNAPSHOT_SETTING_REACHES_CALIBRATION: ${reaching.join(", ")}`)
  if (snapshotInUse)
    throw new Error("SNAPSHOT_IN_USE: create a test's second fixture with readyTask")
  snapshotInUse = true
  if (snapshot === undefined) {
    const task = await readyTask()
    expectCalibrationCallsOnly(await task.fake.calls())
    snapshot = { task, files: await captureSamePath(task.fixture.root) }
  }
  // Registered first, so the cleanup also removes a root that a failed restore left half made.
  registerExecutionRoot(snapshot.task.fixture.root)
  await snapshot.files.restore()
  if (Object.keys(config).length > 0) await snapshot.task.fake.configure(config)
  return snapshot.task
}

/**
 * The calibration created only its `cal-` containers, no Pi version probe, candidate, collector or
 * `acc-` acceptance run, and inspected only its own image: no setting in
 * `AFTER_CALIBRATION_SETTINGS` could have acted on it.
 */
function expectCalibrationCallsOnly(calls: Calls): void {
  const creates = calls.filter((call) => call.argv[0] === "create")
  const labelled = (prefix: string) =>
    creates.filter((call) => call.argv.some((argument) => argument.startsWith(prefix))).length
  const inspected = calls.filter((call) => call.argv[0] === "image" && call.argv[1] === "inspect")
  expect({
    probes: probeCreates(calls),
    candidates: candidateCreates(calls),
    collectors: labelled("dev.goppi.role=collector"),
    acceptanceRuns: labelled("dev.goppi.attempt=acc-"),
    otherCreates: creates.length - labelled("dev.goppi.attempt=cal-"),
    images: [...new Set(inspected.map((call) => call.argv[2]))],
  }).toEqual({
    probes: 0,
    candidates: 0,
    collectors: 0,
    acceptanceRuns: 0,
    otherCreates: 0,
    images: [CALIBRATION_IMAGE],
  })
}

/** Call from `afterAll`: removes the copy this file's snapshot kept. */
export async function disposeExecutionSnapshot(): Promise<void> {
  const files = snapshot?.files
  snapshot = undefined
  await files?.dispose()
}

export type ReadyPolicy = Awaited<ReturnType<typeof policyFor>>

export async function readyPolicy(config: Partial<FakeDockerPiConfig> = {}): Promise<ReadyPolicy> {
  return policyFor(await readyTask(config))
}

/** `readyPolicy` on this file's calibrated snapshot; see `snapshotTask`. */
export async function snapshotPolicy(
  config: Partial<FakeDockerPiConfig> = {},
): Promise<ReadyPolicy> {
  return policyFor(await snapshotTask(config))
}

async function policyFor(task: ReadyTask) {
  const policy = await preparePolicy(task.fixture)
  const attemptRoot = await freshDirectory(task.fixture.root, "attempts")
  return {
    ...task,
    policy,
    attemptRoot,
    request: (grant: unknown) => ({
      project_root: task.fixture.projectRoot,
      task_id: task.fixture.taskId,
      workspace_root: attemptRoot,
      grant,
      provider: FIXTURE_PROVIDER,
      docker_executable: task.fake.executable,
    }),
  }
}

export async function preparePolicy(
  fixture: TaskWorldTaskFixture,
): Promise<TaskWorldExecutionPolicy> {
  return prepareTaskWorldExecutionPolicy({
    project_root: fixture.projectRoot,
    task_id: fixture.taskId,
    test_id: fixture.testId,
    pi_image_repo_digest: PI_IMAGE,
    gateway_image_repo_digest: GATEWAY_IMAGE,
    model: "example-model-1",
    allowed_new_paths: ["src/new.js"],
    max_gateway_requests: 4,
    max_gateway_request_bytes: 256 * 1024,
    max_output_tokens: 128,
    workload_timeout_ms: 30_000,
    max_reported_cost_usd: 0.25,
  })
}

export function grantFor(
  policy: TaskWorldExecutionPolicy,
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return sealTaskWorldExecutionGrant({
    schema: "goppi.task_world_execution_grant.v1",
    task_id: policy.task_id,
    attempt_id: policy.attempt_id,
    policy_digest: policy.content_digest,
    authorization_id: `grant-${randomBytes(16).toString("hex")}`,
    authorized_by: "operator-declared",
    authorized_at: new Date(Date.now() - 60_000).toISOString(),
    expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    max_gateway_requests: policy.max_gateway_requests,
    max_reported_cost_usd: policy.max_reported_cost_usd,
    provenance: "operator_declared_unverified",
    accepts_unverified_local_review: true,
    reported_cost_is_not_provider_billing_cap: true,
    ...overrides,
  })
}

export function claim(ready: ReadyPolicy, grant: unknown) {
  return claimTaskWorldExecutionGrant({
    project_root: ready.fixture.projectRoot,
    task_id: ready.fixture.taskId,
    grant,
  })
}

export function ledgerFor(policy: TaskWorldExecutionPolicy): string {
  const event = (fields: Readonly<Record<string, unknown>>) =>
    `${JSON.stringify({ task_id: policy.task_id, attempt_id: policy.attempt_id, ...fields })}\n`
  return [
    event({ request: 1, state: "admitted" }),
    event({ request: 1, state: "forwarded" }),
    event({ request: 1, state: "upstream_completed", upstream_status: 200 }),
  ].join("")
}

/** Matching final exchange slots for the fake gateway's one completed ledger request. */
export function exchangeFor(policy: TaskWorldExecutionPolicy): string {
  const slot = (name: string, bytes: Buffer) => ({
    bytes_base64: taskWorldPiExchangeV2RecordedSlot(bytes).toString("base64"),
    name,
  })
  return JSON.stringify({
    slots: [
      slot("000001-request.slot", Buffer.from(JSON.stringify({ model: policy.model }), "utf8")),
      slot("000001-response.slot", Buffer.from("data: fixture complete\n\n", "utf8")),
    ],
  })
}

export async function expectNoGrantOrClaim(ready: ReadyPolicy): Promise<void> {
  const task = join(ready.fixture.projectRoot, ".goppi/task-world-tasks", ready.fixture.taskId)
  const entries = await readdir(task)
  expect(entries).toContain("30-execution-policy.json")
  expect(entries).not.toContain("35-execution-grant.json")
  expect(entries).not.toContain("40-execution-claim.json")
  expect(existsSync(join(ready.attemptRoot, ready.policy.attempt_id))).toBe(false)
  expect(await hasDockerAttemptState(ready.fixture.projectRoot, ready.policy.attempt_id)).toBe(
    false,
  )
}

type Calls = readonly Readonly<{ argv: readonly string[] }>[]

export function probeCreates(calls: Calls): number {
  return calls.filter(
    (call) => call.argv[0] === "create" && call.argv.includes("exec pi --version"),
  ).length
}

/** Every gateway, candidate or probe start; the collector's plain `start --attach` is excluded. */
export function podStarts(calls: Calls): number {
  return calls.filter(
    (call) =>
      call.argv[0] === "start" && (call.argv.length === 2 || call.argv.includes("--interactive")),
  ).length
}

export function candidateCreates(calls: Calls): number {
  return calls.filter(
    (call) => call.argv[0] === "create" && call.argv.includes("dev.goppi.role=candidate"),
  ).length
}

export async function freshDirectory(root: string, name: string): Promise<string> {
  const path = join(root, name)
  await mkdir(path, { mode: 0o700 })
  return path
}

export async function treeContains(root: string, needle: string): Promise<boolean> {
  for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue
    const bytes = await readFile(join(entry.parentPath, entry.name)).catch(() => null)
    if (bytes?.includes(needle)) return true
  }
  return false
}

export async function cli(argv: readonly string[]) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await runTaskCli(argv, {
    cwd: "/",
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
  })
  return { code, stdout: stdout.join(""), stderr: stderr.join("") }
}

/** The MCP `goppi_get_task` result for one task, through a real stdio server in this process. */
export async function mcpGetTask(
  projectRoot: string,
  taskId: string,
  checkWorkspace = false,
): Promise<Readonly<{ structuredContent: unknown; text: string; isError: boolean }>> {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const frames: Record<string, unknown>[] = []
  stdout.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n"))
      if (line.length > 0) frames.push(JSON.parse(line) as Record<string, unknown>)
  })
  const handle = serveStdio(
    () =>
      createGoppiMcpServer({
        projectRoot,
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
          arguments: { task_id: taskId, ...(checkWorkspace ? { check_workspace: true } : {}) },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      })}\n`,
    )
    const deadline = Date.now() + 20_000
    while (!frames.some((frame) => frame["id"] === 1)) {
      if (Date.now() > deadline) throw new Error("MCP_TASK_TIMEOUT")
      await new Promise<void>((resolveTurn) => setTimeout(resolveTurn, 5))
    }
    const result = frames.find((frame) => frame["id"] === 1)?.["result"] as {
      structuredContent: unknown
      content: readonly { text: string }[]
      isError?: boolean
    }
    return {
      structuredContent: result.structuredContent,
      text: result.content[0]?.text ?? "",
      isError: result.isError === true,
    }
  } finally {
    await handle.close()
  }
}

/**
 * The read model an MCP result carries: the agent result envelope's `subject` (A8, AX-1), so
 * `task result` JSON keeps equal to it.
 */
export function mcpSubject(structuredContent: unknown): unknown {
  return (structuredContent as { subject: unknown }).subject
}

/**
 * One task's result read through every surface: `task result` JSON is the MCP subject byte for
 * byte (S6), its view is `task show` JSON (S7), `task result --human` and `task show --human` are
 * one rendering (S20) whose first line holds the evaluation, verdict and merge tokens (S21) and is
 * the MCP result's summary (R8), and `task result --json-envelope` prints the MCP result itself
 * (AX-1 criterion 3). Returns the result.
 */
export async function expectOneTaskResult(
  projectRoot: string,
  taskId: string,
): Promise<TaskWorldTaskResult> {
  const read = ["--project", projectRoot, "--task", taskId]
  const result = await cli(["result", ...read])
  const resultText = await cli(["result", ...read, "--human"])
  const shown = await cli(["show", ...read])
  const shownText = await cli(["show", ...read, "--human"])
  const envelope = await cli(["result", ...read, "--json-envelope"])
  const mcp = await mcpGetTask(projectRoot, taskId)
  for (const output of [result, resultText, shown, shownText, envelope])
    expect(output, output.stderr).toMatchObject({ code: 0, stderr: "" })
  expect(mcp.isError).toBe(false)
  expect(JSON.parse(mcp.text)).toEqual(mcp.structuredContent)
  expect(mcp.text).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u)
  expect(envelope.stdout).toBe(`${mcp.text}\n`)
  expect(`${JSON.stringify(mcpSubject(mcp.structuredContent))}\n`).toBe(result.stdout)
  const parsed = JSON.parse(result.stdout) as TaskWorldTaskResult
  expect(`${JSON.stringify(parsed.view)}\n`).toBe(shown.stdout)
  expect(shownText.stdout).toBe(resultText.stdout)
  const headline = resultText.stdout.split("\n")[0]
  expect(headline).toBe((mcp.structuredContent as { summary: string }).summary)
  expect(headline).toMatch(
    /^evaluation=(?:concluded|pending|blocked) verdict=[a-z_]+ merge_authorized=false$/u,
  )
  return parsed
}

/**
 * Runs one attempt in a forked owner that the fake Docker kills when it creates the candidate,
 * leaving an unfinished journal whose owner PID no longer exists.
 */
export async function killedOwnerAttempt(ready: ReadyPolicy): Promise<void> {
  const requestPath = join(ready.fixture.root, "run-request.json")
  await writeFile(requestPath, JSON.stringify(ready.request(grantFor(ready.policy))), {
    mode: 0o600,
  })
  const worker = fork(new URL("./execution-run-worker.ts", import.meta.url), [requestPath], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  })
  registerExecutionWorker(worker)
  await waitForMessage(worker, "ready")
  worker.send({ type: "start" })
  await new Promise<void>((resolveExit) => {
    if (worker.exitCode !== null || worker.signalCode !== null) resolveExit()
    else worker.once("exit", () => resolveExit())
  })
}

async function waitForMessage(worker: ChildProcess, type: string): Promise<void> {
  await new Promise<void>((resolveMessage, reject) => {
    const timeout = setTimeout(() => reject(new Error(`worker did not report ${type}`)), 30_000)
    worker.on("message", (message: unknown) => {
      if (
        typeof message === "object" &&
        message !== null &&
        "type" in message &&
        message.type === type
      ) {
        clearTimeout(timeout)
        resolveMessage()
      }
    })
    worker.once("exit", (code, signal) => {
      clearTimeout(timeout)
      reject(new Error(`worker exited before ${type}: code=${String(code)} signal=${signal}`))
    })
  })
}

/** One completed fixture attempt, run in this process so this process is its recorded owner. */
export async function recordedAttempt(): Promise<
  ReadyPolicy &
    Readonly<{
      grant: ReturnType<typeof grantFor>
      before: ReturnType<typeof scanTaskWorldWorkspace>["files"]
    }>
> {
  const ready = await snapshotPolicy({
    collector: "ok",
    candidateStdout: '{"type":"agent_settled"}\n',
    candidateWrite: { path: "src/state.js", content: "export const state = 'pending'\n" },
  })
  await ready.fake.configure({
    ledger: ledgerFor(ready.policy),
    exchange: exchangeFor(ready.policy),
  })
  const grant = grantFor(ready.policy)
  const before = scanTaskWorldWorkspace(
    join(ready.fixture.workspaceRoot, ready.fixture.taskId),
  ).files
  expect(await runTaskWorldPiAttempt(ready.request(grant))).toMatchObject({
    operation: "run",
    attempt_id: ready.policy.attempt_id,
    provider: "fixture",
    execution: "observed",
    execution_gate: "attempt_recorded",
    refusals: [],
    outcome: "completed",
    exit_code: 0,
    binding_check: "caller_confirmed",
    cleanup: "removed",
    delta: {
      status: "unattributed_workspace_delta",
      scope: "within_allowed_paths",
      changed_paths: ["src/state.js"],
      scope_violations: [],
    },
    ledger: { status: "collected", summary: { admitted: 1, upstream_completed: 1 } },
    policy_attempt: "consumed",
    agent_execution: "pi_process_receipt_only",
    model_execution: "not_performed_fixture_provider",
    attribution: "unattributed",
    patch_receipt: "not_sealed",
    acceptance_run: "not_applicable",
  })
  return { ...ready, grant, before }
}
