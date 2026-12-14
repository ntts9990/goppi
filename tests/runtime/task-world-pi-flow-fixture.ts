import { type ChildProcess, execFileSync, fork } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { lstatSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { expect } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import type {
  TaskWorldPiDockerRequestV5,
  TaskWorldPiExecutionOptions,
  TaskWorldWorkspaceIdentity,
} from "../../src/runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import {
  executeTaskWorldPiPod,
  recoverTaskWorldPiPod,
  type TaskWorldPiPodContext,
} from "../../src/runtime/docker-pi-pod-owner.js"
import {
  createDockerAttemptStore,
  type DockerAttemptStore,
} from "../../src/runtime/docker-store.js"
import type { DockerUserNamespace } from "../../src/runtime/docker-user-namespace.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { rebindDockerOwnerScopeFixture } from "./docker-owner-scope-fixture.js"
import {
  createFakeDockerPi,
  type FakeDockerPiCall,
  type FakeDockerPiConfig,
} from "./fake-docker-pi.js"
import {
  TASK_WORLD_PI_FIXTURE_TASK_ID,
  taskWorldPiRequest,
} from "./task-world-pi-request-fixture.js"

// The fake Docker pod fixture and the helpers task-world-pi-flow, task-world-pi-flow-conclusion
// and task-world-pi-flow-candidate-output share; each test file gets its own module instance.

export const CANDIDATE_IMAGE = `goppi-pi@sha256:${"c".repeat(64)}`
export const GATEWAY_IMAGE = `node@sha256:${"d".repeat(64)}`
const IMAGES = {
  [CANDIDATE_IMAGE]: {
    id: `sha256:${"1".repeat(64)}`,
    env: ["PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp/goppi-home"],
  },
  [GATEWAY_IMAGE]: { id: `sha256:${"2".repeat(64)}`, env: ["PATH=/usr/local/bin:/usr/bin:/bin"] },
}
const roots = new Set<string>()
const workers = new Set<ChildProcess>()
// A fixture attempt's gateway holds no credential, so it is handed none and none is withheld.
export const confirm = { confirmBinding: () => true, gatewayEnvironment: {} }

/** Kills the owner workers a test left running and removes its pod roots. */
export async function cleanupPiFlowFixtures(): Promise<void> {
  for (const worker of workers) if (worker.exitCode === null) worker.kill("SIGKILL")
  workers.clear()
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
}

/** An owner worker process the cleanup kills if the test leaves it running. */
export function registerPiFlowWorker(worker: ChildProcess): void {
  workers.add(worker)
}

export function startsOf(calls: readonly FakeDockerPiCall[]) {
  return calls.flatMap((call) =>
    call.argv[0] === "start"
      ? [
          {
            kind:
              call.argv.length === 2
                ? ("gateway" as const)
                : call.argv.includes("--interactive")
                  ? ("candidate" as const)
                  : ("collector" as const),
            journal: call.journal,
          },
        ]
      : [],
  )
}

/**
 * A v5 Pi pod attempt over a fresh fake Docker CLI. Each logical Docker call runs the fake three
 * times (info, the command, info); the shell answers info and only the command starts Node. A test
 * here that carries 30_000 runs the fake 22 to 274 times (median 89) and starts 6 to 86 Node
 * processes (median 29). The slowest on a Linux runner, an owner and a recovery flow that runs the
 * fake 257 times, 81 of them in Node, took 16.0 s (run 45153434535): hence 30_000, not the 10 s
 * default.
 */
export async function podFixture(
  config: Omit<FakeDockerPiConfig, "journal">,
  options: Readonly<{
    dockerCliTimeoutMs?: number
    workloadTimeoutMs?: number
    userNamespace?: DockerUserNamespace
  }> = {},
) {
  const uid = process.getuid?.() ?? 1
  const gid = process.getgid?.() ?? 1
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-pi-flow-"))
  roots.add(root)
  const attemptId = `pi-${randomBytes(16).toString("hex")}`
  const projectRoot = join(root, "project")
  const workspaceRoot = join(root, "attempts")
  const workspace = join(workspaceRoot, attemptId, "workspace")
  const controls = join(workspaceRoot, attemptId, "controls")
  await mkdir(projectRoot, { mode: 0o700 })
  await mkdir(join(workspace, "src"), { recursive: true, mode: 0o700 })
  await mkdir(join(workspace, ".git"), { mode: 0o700 })
  await writeFile(join(workspace, "src/state.js"), "export const state = 'broken'\n")
  await mkdir(controls, { mode: 0o755 })
  await writeFile(join(controls, "models.json"), "{}", { mode: 0o444 })
  await writeFile(join(controls, "settings.json"), "{}", { mode: 0o444 })
  const fake = await createFakeDockerPi(root, IMAGES, {
    ...config,
    journal: join(projectRoot, ".goppi/docker-attempts", attemptId),
    mutatePath: join(workspace, "src/state.js"),
    ledger: ledgerText(attemptId),
  })
  // macOS runs a freshly written script slowly the first time (up to a second under load), which a
  // shortened CLI timeout must not pay for; `context show` writes no call record.
  if (options.dockerCliTimeoutMs !== undefined) execFileSync(fake.executable, ["context", "show"])
  const request = taskWorldPiRequest({
    attemptId,
    workspacePath: workspace,
    workspaceIdentity: identity(workspace),
    baseFiles: scanTaskWorldWorkspace(workspace).files,
    allowedWritePaths: ["src/state.js"],
    controlsPath: controls,
    controlsIdentity: identity(controls),
    modelsSha256: sha256(await readFile(join(controls, "models.json"), "utf8")),
    settingsSha256: sha256(await readFile(join(controls, "settings.json"), "utf8")),
    user: { uid, gid },
    ...(options.userNamespace === undefined ? {} : { userNamespace: options.userNamespace }),
    candidateImage: CANDIDATE_IMAGE,
    gatewayImage: GATEWAY_IMAGE,
    ...(options.dockerCliTimeoutMs === undefined
      ? {}
      : { dockerCliTimeoutMs: options.dockerCliTimeoutMs }),
    ...(options.workloadTimeoutMs === undefined
      ? {}
      : { workloadTimeoutMs: options.workloadTimeoutMs }),
  })
  return {
    root,
    attemptId,
    projectRoot,
    workspaceRoot,
    journal: join(projectRoot, ".goppi/docker-attempts", attemptId),
    request,
    fake,
    executor: () =>
      createLocalDockerExecutor({ projectRoot, workspaceRoot, dockerExecutable: fake.executable }),
  }
}

/**
 * Test-only entry points: the v5 owner and recovery over this pod's store, which a test may wrap
 * to inject a storage failure, in place of the product executor.
 */
export function podEntry(
  pod: Readonly<{ projectRoot: string; workspaceRoot: string; fake: { executable: string } }>,
  wrap: (store: DockerAttemptStore) => DockerAttemptStore = (store) => store,
  executable: string | null = pod.fake.executable,
) {
  const context: TaskWorldPiPodContext = {
    getStore: () => createDockerAttemptStore(pod.projectRoot).then(wrap),
    executable,
    roots: { projectRoot: pod.projectRoot, workspaceRoot: pod.workspaceRoot },
  }
  return {
    executeTaskWorldPi: (
      request: TaskWorldPiDockerRequestV5,
      options: TaskWorldPiExecutionOptions,
    ) => executeTaskWorldPiPod(context, request, options),
    recoverTaskWorldPi: (attemptId: string) => recoverTaskWorldPiPod(context, attemptId),
  }
}

/** Runs the owner in a worker process until the fake Docker CLI kills it, as a crash would. */
export async function runOwnerUntilKilled(
  pod: Readonly<{
    root: string
    projectRoot: string
    workspaceRoot: string
    request: TaskWorldPiDockerRequestV5
    fake: { executable: string }
  }>,
): Promise<void> {
  const requestPath = join(pod.root, "request.json")
  await writeFile(requestPath, JSON.stringify(pod.request), { mode: 0o600 })
  const worker = fork(
    new URL("../integration/task-world-pi-attempt-worker.ts", import.meta.url),
    [pod.projectRoot, pod.workspaceRoot, pod.fake.executable, requestPath],
    { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "ignore", "ipc"] },
  )
  workers.add(worker)
  await waitForMessage(worker, "ready")
  worker.send({ type: "start" })
  await new Promise<void>((resolveExit) => worker.once("exit", () => resolveExit()))
}

/** Rewrites the reservation's recorded owner, as a journal written elsewhere or by a gone owner. */
export async function rewriteOwner(
  pod: Readonly<{ journal: string }>,
  change: Readonly<{ pid?: number; hostname?: string }>,
): Promise<void> {
  const path = join(pod.journal, "00-reserved.json")
  const previousReservationText = await readFile(path, "utf8")
  const stored = JSON.parse(previousReservationText) as Record<string, unknown>
  const reservation = stored["reservation"] as Record<string, unknown>
  const payload = {
    schema: stored["schema"],
    reservation: {
      ...reservation,
      owner: { ...(reservation["owner"] as object), ...change },
    },
    daemon_binding: stored["daemon_binding"],
  }
  const reservationText = `${canonicalJson({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:docker-attempt-reservation-bound:v1",
      canonicalJson(payload),
    ]),
  })}\n`
  await writeFile(path, reservationText)
  await rebindDockerOwnerScopeFixture(pod.journal, previousReservationText)
}

export async function rewriteReservationEnvelope(
  pod: Readonly<{ journal: string }>,
  replace: (stored: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  // This deliberately leaves the sidecar bound to the prior bytes to model a direct replacement;
  // readers must keep the attempt readable but deny owner-scoped recovery and mutation.
  const path = join(pod.journal, "00-reserved.json")
  const stored = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
  const changed = replace(stored)
  const payload = {
    schema: changed["schema"],
    reservation: changed["reservation"],
    daemon_binding: changed["daemon_binding"],
  }
  await writeFile(
    path,
    `${canonicalJson({
      ...payload,
      content_digest: calculateLengthPrefixedSha256([
        "goppi:docker-attempt-reservation-bound:v1",
        canonicalJson(payload),
      ]),
    })}\n`,
  )
}

function ledgerText(attemptId: string): string {
  const line = (event: Record<string, unknown>) =>
    `${JSON.stringify({ task_id: TASK_WORLD_PI_FIXTURE_TASK_ID, attempt_id: attemptId, ...event })}\n`
  return [1, 2]
    .flatMap((request) => [
      line({ request, state: "admitted" }),
      line({
        request,
        state: "forwarded",
        received_sha256: sha256("a"),
        request_sha256: sha256("b"),
      }),
      line({ request, state: "upstream_completed", upstream_status: 200, response_bytes: 10 }),
    ])
    .join("")
}

function identity(path: string): TaskWorldWorkspaceIdentity {
  const stats = lstatSync(path, { bigint: true })
  return {
    dev: stats.dev.toString(),
    ino: stats.ino.toString(),
    uid: Number(stats.uid),
    gid: Number(stats.gid),
    mode: Number(stats.mode),
  }
}

export function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
}

export async function waitForMessage(worker: ChildProcess, type: string): Promise<void> {
  await new Promise<void>((resolveMessage, reject) => {
    const timeout = setTimeout(() => reject(new Error(`worker did not report ${type}`)), 20_000)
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
  })
}

/** Nested `{}` in toMatchObject matches any object, so residue is asserted by exact key lists. */
export function expectNoDockerResidue(
  state: Readonly<{
    volumes: Readonly<Record<string, unknown>>
    containers: Readonly<Record<string, unknown>>
  }>,
): void {
  expect(Object.keys(state.volumes)).toEqual([])
  expect(Object.keys(state.containers)).toEqual([])
}
