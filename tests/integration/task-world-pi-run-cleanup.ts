import {
  confirmDockerDaemonSession,
  DOCKER_DAEMON_SESSION_CALL_FACTOR,
  resumeDockerDaemonSession,
  runDockerCli,
  withDockerDaemonSession,
} from "../../src/runtime/docker-cli.js"
import {
  type DockerContainerState,
  dockerTargetAbsent,
  inspectContainer,
  LABEL_ATTEMPT,
  LABEL_MANAGED,
  LABEL_OWNER,
  LABEL_PROJECT,
  LABEL_REQUEST,
  LABEL_ROLE,
} from "../../src/runtime/docker-container-ops.js"
import {
  type DockerAttemptSnapshot,
  type DockerDaemonBinding,
  type DockerReservation,
  openDockerAttemptReader,
} from "../../src/runtime/docker-store.js"
import type { PiRunDeadline } from "./task-world-pi-run-gate.js"

const TIMEOUT_MS = 60_000
const OUTPUT_LIMIT = 4 * 1024 * 1024
const CONTAINER_ID = /^[a-f0-9]{64}$/u
const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u

/** A bound CLI call may issue four sequential raw commands; keep one extra share for overhead. */
export function piRunSessionCallTimeout(deadline: PiRunDeadline): number {
  const timeout = Math.min(
    TIMEOUT_MS,
    Math.floor(deadline.remainingMs() / (DOCKER_DAEMON_SESSION_CALL_FACTOR + 1)),
  )
  if (timeout < 1) throw new Error("PI_FIXTURE_QUIESCENCE_UNPROVEN")
  return timeout
}

export type PiCleanupAttempt = Readonly<{
  attemptId: string
  projectRoot: string
  /** Resolved real Docker binary, never the fixture's logging wrapper. */
  executable: string | null
}>

type Volume = Readonly<{
  name: string
  driver: string
  labels: Readonly<Record<string, string>>
}>

/** Narrow injection point for deterministic fake-daemon tests. Production runs use defaultPort. */
export type PiCleanupPort = Readonly<{
  readSnapshot: (projectRoot: string, attemptId: string) => Promise<DockerAttemptSnapshot | null>
  withSession: <T>(
    executable: string,
    binding: DockerDaemonBinding,
    action: () => Promise<T>,
  ) => Promise<T>
  confirm: (timeoutMs?: number) => Promise<boolean>
  run: (executable: string, argv: readonly string[], timeoutMs?: number) => Promise<string>
  inspectContainer: (
    executable: string,
    idOrName: string,
    timeoutMs?: number,
  ) => Promise<DockerContainerState | null>
  inspectVolume: (executable: string, name: string, timeoutMs?: number) => Promise<Volume | null>
}>

const defaultPort: PiCleanupPort = {
  readSnapshot: async (projectRoot, attemptId) =>
    (await openDockerAttemptReader(projectRoot)).inspect(attemptId),
  withSession: (executable, binding, action) =>
    withDockerDaemonSession(resumeDockerDaemonSession(executable, binding), action),
  confirm: (timeoutMs = TIMEOUT_MS) => confirmDockerDaemonSession(timeoutMs),
  run: async (executable, argv, timeoutMs = TIMEOUT_MS) => {
    const result = await runDockerCli({
      executable,
      argv,
      timeoutMs,
      outputLimitBytes: OUTPUT_LIMIT,
    })
    const output = result.stdout.exactText()
    if (result.kind !== "completed" || result.exitCode !== 0 || output === null)
      throw new Error(`PI_FIXTURE_DOCKER_UNAVAILABLE: ${argv.join(" ")}`)
    return output
  },
  inspectContainer: async (executable, idOrName, timeoutMs = TIMEOUT_MS) => {
    const result = await inspectContainer(executable, idOrName, timeoutMs)
    if (result.kind === "unavailable") throw new Error("PI_FIXTURE_CONTAINER_INSPECT_UNAVAILABLE")
    return result.kind === "missing" ? null : result.state
  },
  inspectVolume: async (executable, name, timeoutMs = TIMEOUT_MS) => {
    const result = await runDockerCli({
      executable,
      argv: ["volume", "inspect", name],
      timeoutMs,
      outputLimitBytes: OUTPUT_LIMIT,
    })
    if (dockerTargetAbsent(result, "volume")) return null
    if (result.kind !== "completed" || result.exitCode !== 0)
      throw new Error("PI_FIXTURE_VOLUME_INSPECT_UNAVAILABLE")
    const parsed: unknown = result.stdout.json()
    if (!Array.isArray(parsed) || parsed.length !== 1 || !isRecord(parsed[0]))
      throw new Error("PI_FIXTURE_VOLUME_INSPECT_INVALID")
    const value = parsed[0]
    if (
      typeof value["Name"] !== "string" ||
      typeof value["Driver"] !== "string" ||
      !stringMap(value["Labels"])
    )
      throw new Error("PI_FIXTURE_VOLUME_INSPECT_INVALID")
    return { name: value["Name"], driver: value["Driver"], labels: value["Labels"] }
  },
}

type Role = "candidate" | "gateway" | "collector" | "workload"
type ExpectedContainer = Readonly<{
  role: Role
  name: string
  imageId: string
  journalId: string | null
}>

/** No mutation occurs until every attempt-labelled and directly-addressed object is checked. */
export async function cleanupPiDockerAttemptStrict(
  attempt: PiCleanupAttempt,
  port: PiCleanupPort = defaultPort,
  deadline?: PiRunDeadline,
): Promise<void> {
  const boundedPort: PiCleanupPort =
    deadline === undefined
      ? port
      : {
          ...port,
          confirm: () => port.confirm(piRunSessionCallTimeout(deadline)),
          run: (executable, argv) => port.run(executable, argv, piRunSessionCallTimeout(deadline)),
          inspectContainer: (executable, reference) =>
            port.inspectContainer(executable, reference, piRunSessionCallTimeout(deadline)),
          inspectVolume: (executable, name) =>
            port.inspectVolume(executable, name, piRunSessionCallTimeout(deadline)),
        }
  const executable = attempt.executable
  if (executable === null) throw new Error("PI_FIXTURE_DOCKER_EXECUTABLE_UNRESOLVED")
  const snapshot = await boundedPort.readSnapshot(attempt.projectRoot, attempt.attemptId)
  if (snapshot === null || snapshot.reservation.attempt_id !== attempt.attemptId)
    throw new Error("PI_FIXTURE_RESERVATION_MISSING")
  if (snapshot.daemonBinding === null) throw new Error("PI_FIXTURE_DAEMON_BINDING_MISSING")
  const { reservation } = snapshot
  const expected = expectedContainers(snapshot)
  const volumeName =
    reservation.schema === "goppi.docker_attempt_reservation.v5" ? reservation.volume_name : null
  return boundedPort.withSession(executable, snapshot.daemonBinding, async () => {
    await requireBinding(boundedPort)
    const discovered = await inventory(executable, reservation, expected, volumeName, boundedPort)
    for (const item of expected) {
      const current = discovered.get(item.role)
      if (current === undefined) continue
      let removed = false
      for (let turn = 0; turn < 3; turn += 1) {
        await requireBinding(boundedPort)
        const before = await boundedPort.inspectContainer(executable, current.id)
        requireExactContainer(before, item, reservation, current.id)
        if (before.running) {
          await boundedPort.run(executable, ["container", "stop", current.id])
          await requireBinding(boundedPort)
          const stopped = await boundedPort.inspectContainer(executable, current.id)
          requireExactContainer(stopped, item, reservation, current.id)
          if (stopped.running) continue
        }
        try {
          await boundedPort.run(executable, ["container", "rm", current.id])
        } catch (error) {
          await requireBinding(boundedPort)
          const raced = await boundedPort.inspectContainer(executable, current.id)
          requireExactContainer(raced, item, reservation, current.id)
          if (raced.running && turn < 2) continue
          throw error
        }
        await requireBinding(boundedPort)
        if (
          (await boundedPort.inspectContainer(executable, current.id)) !== null ||
          (await boundedPort.inspectContainer(executable, item.name)) !== null
        )
          throw new Error("PI_FIXTURE_CONTAINER_REMOVE_UNPROVEN")
        removed = true
        break
      }
      if (!removed) throw new Error("PI_FIXTURE_CONTAINER_RESTARTED")
    }
    // This inventory checks the original IDs, names, and every attempt-labelled object. The
    // socket volume is intentionally kept until all containers are proven absent.
    const remaining = await inventory(executable, reservation, expected, volumeName, boundedPort)
    if (remaining.size !== 0) throw new Error("PI_FIXTURE_CONTAINER_REMOVE_UNPROVEN")
    if (volumeName !== null) {
      const volume = await boundedPort.inspectVolume(executable, volumeName)
      if (volume !== null) {
        requireExactVolume(volume, reservation, volumeName)
        await requireBinding(boundedPort)
        await boundedPort.run(executable, ["volume", "rm", volumeName])
      }
      if ((await boundedPort.inspectVolume(executable, volumeName)) !== null)
        throw new Error("PI_FIXTURE_VOLUME_REMOVE_UNPROVEN")
    }
    const final = await inventory(executable, reservation, expected, volumeName, boundedPort)
    if (final.size !== 0) throw new Error("PI_FIXTURE_RESOURCE_REMOVE_UNPROVEN")
  })
}

/** An active attached start is cleanup authority only when exactly one preregistered journal owns it. */
export async function resolvePiAttachedLeaseAttempt(
  attempts: readonly PiCleanupAttempt[],
  containerId: string,
  deadline: PiRunDeadline,
  port: PiCleanupPort = defaultPort,
): Promise<PiCleanupAttempt> {
  if (!CONTAINER_ID.test(containerId)) throw new Error("PI_FIXTURE_ATTACHED_ID_INVALID")
  const matches: PiCleanupAttempt[] = []
  for (const attempt of attempts) {
    const executable = attempt.executable
    if (executable === null) throw new Error("PI_FIXTURE_DOCKER_EXECUTABLE_UNRESOLVED")
    const snapshot = await port.readSnapshot(attempt.projectRoot, attempt.attemptId)
    if (snapshot === null) continue
    if (snapshot.daemonBinding === null) throw new Error("PI_FIXTURE_DAEMON_BINDING_MISSING")
    await port.withSession(executable, snapshot.daemonBinding, async () => {
      if (!(await port.confirm(piRunSessionCallTimeout(deadline))))
        throw new Error("PI_FIXTURE_DAEMON_BINDING_MISMATCH")
      const state = await port.inspectContainer(
        executable,
        containerId,
        piRunSessionCallTimeout(deadline),
      )
      for (const item of expectedContainers(snapshot)) {
        // A container already removed is owned by the journal that recorded its exact ID.
        if (state === null) {
          if (item.journalId === containerId) matches.push(attempt)
          continue
        }
        if (item.role === "collector" ? state.name !== item.name : item.journalId !== containerId)
          continue
        requireExactContainer(state, item, snapshot.reservation, containerId)
        matches.push(attempt)
      }
    })
  }
  if (matches.length !== 1) throw new Error("PI_FIXTURE_ATTACHED_LEASE_MAPPING_UNPROVEN")
  const matched = matches[0]
  if (matched === undefined) throw new Error("PI_FIXTURE_ATTACHED_LEASE_MAPPING_UNPROVEN")
  return matched
}

/** Final read-only fence: no unknown container or volume may keep the fixture root releasable. */
export async function assertPiProjectScopeAbsent(
  projectScopeId: string,
  executable: string,
  binding: DockerDaemonBinding,
  deadline: PiRunDeadline,
  port: PiCleanupPort = defaultPort,
): Promise<void> {
  await port.withSession(executable, binding, async () => {
    if (!(await port.confirm(piRunSessionCallTimeout(deadline))))
      throw new Error("PI_FIXTURE_DAEMON_BINDING_MISMATCH")
    for (const argv of [
      [
        "container",
        "ls",
        "--all",
        "--no-trunc",
        "--quiet",
        "--filter",
        `label=${LABEL_PROJECT}=${projectScopeId}`,
      ],
      ["volume", "ls", "--quiet", "--filter", `label=${LABEL_PROJECT}=${projectScopeId}`],
    ]) {
      if ((await port.run(executable, argv, piRunSessionCallTimeout(deadline))) !== "")
        throw new Error("PI_FIXTURE_PROJECT_RESOURCE_REMAINS")
    }
    if (!(await port.confirm(piRunSessionCallTimeout(deadline))))
      throw new Error("PI_FIXTURE_DAEMON_BINDING_MISMATCH")
  })
}

async function requireBinding(port: PiCleanupPort): Promise<void> {
  if (!(await port.confirm())) throw new Error("PI_FIXTURE_DAEMON_BINDING_MISMATCH")
}

function expectedContainers(snapshot: DockerAttemptSnapshot): ExpectedContainer[] {
  const { reservation } = snapshot
  if (reservation.schema !== "goppi.docker_attempt_reservation.v5")
    return [
      {
        role: "workload",
        name: reservation.container_name,
        imageId: reservation.image_id,
        journalId: snapshot.container?.container_id ?? null,
      },
    ]
  return [
    {
      role: "candidate",
      name: reservation.container_name,
      imageId: reservation.image_id,
      journalId: snapshot.container?.container_id ?? null,
    },
    {
      role: "gateway",
      name: reservation.gateway.container_name,
      imageId: reservation.gateway.image_id,
      journalId: snapshot.pod?.gateway?.container_id ?? null,
    },
    {
      role: "collector",
      name: reservation.collector_name,
      imageId: reservation.gateway.image_id,
      journalId: null,
    },
  ]
}

async function inventory(
  executable: string,
  reservation: DockerReservation,
  expected: readonly ExpectedContainer[],
  volumeName: string | null,
  port: PiCleanupPort,
): Promise<Map<Role, DockerContainerState>> {
  await requireBinding(port)
  const ids = parseLines(
    await port.run(executable, [
      "container",
      "ls",
      "--all",
      "--no-trunc",
      "--quiet",
      "--filter",
      `label=${LABEL_ATTEMPT}=${reservation.attempt_id}`,
    ]),
    CONTAINER_ID,
  )
  const found = new Map<Role, DockerContainerState>()
  for (const id of ids) {
    const state = await port.inspectContainer(executable, id)
    if (state === null) throw new Error("PI_FIXTURE_INVENTORY_CHANGED")
    const item = expected.find((candidate) => candidate.name === state.name)
    if (item === undefined || found.has(item.role))
      throw new Error("PI_FIXTURE_FOREIGN_OR_DUPLICATE_CONTAINER")
    requireExactContainer(state, item, reservation, id)
    found.set(item.role, state)
  }
  for (const item of expected) {
    for (const reference of [item.name, item.journalId]) {
      if (reference === null) continue
      const state = await port.inspectContainer(executable, reference)
      if (state === null) continue
      requireExactContainer(state, item, reservation, state.id)
      if (found.get(item.role)?.id !== state.id) throw new Error("PI_FIXTURE_INVENTORY_INCOMPLETE")
    }
  }
  const volumes = parseLines(
    await port.run(executable, [
      "volume",
      "ls",
      "--quiet",
      "--filter",
      `label=${LABEL_ATTEMPT}=${reservation.attempt_id}`,
    ]),
    VOLUME_NAME,
  )
  if (volumeName === null && volumes.length !== 0) throw new Error("PI_FIXTURE_UNEXPECTED_VOLUME")
  if (volumeName !== null) {
    if (volumes.some((name) => name !== volumeName) || volumes.length > 1)
      throw new Error("PI_FIXTURE_FOREIGN_OR_DUPLICATE_VOLUME")
    const direct = await port.inspectVolume(executable, volumeName)
    if ((direct === null) !== (volumes.length === 0))
      throw new Error("PI_FIXTURE_VOLUME_INVENTORY_INCOMPLETE")
    if (direct !== null) requireExactVolume(direct, reservation, volumeName)
  }
  return found
}

function requireExactContainer(
  state: DockerContainerState | null,
  item: ExpectedContainer,
  reservation: DockerReservation,
  id: string,
): asserts state is DockerContainerState {
  const labels = state?.labels
  if (
    state === null ||
    !CONTAINER_ID.test(state.id) ||
    state.id !== id ||
    state.name !== item.name ||
    state.imageId !== item.imageId ||
    (item.journalId !== null && state.id !== item.journalId) ||
    labels === undefined ||
    !exactLabels(labels, reservation, item.role === "workload" ? null : item.role)
  )
    throw new Error("PI_FIXTURE_CONTAINER_IDENTITY_MISMATCH")
}

function requireExactVolume(volume: Volume, reservation: DockerReservation, name: string): void {
  if (
    volume.name !== name ||
    volume.driver !== "local" ||
    Object.keys(volume.labels).length !== 6 ||
    !exactLabels(volume.labels, reservation, "socket")
  )
    throw new Error("PI_FIXTURE_VOLUME_IDENTITY_MISMATCH")
}

function exactLabels(
  actual: Readonly<Record<string, string>>,
  reservation: DockerReservation,
  role: Role | "socket" | null,
): boolean {
  const expected: Record<string, string> = {
    [LABEL_MANAGED]: "true",
    [LABEL_ATTEMPT]: reservation.attempt_id,
    [LABEL_REQUEST]: reservation.request_digest,
    [LABEL_OWNER]: reservation.owner.instance_id,
    [LABEL_PROJECT]: reservation.project_scope_id,
    ...(role === null ? {} : { [LABEL_ROLE]: role }),
  }
  return (
    Object.keys(expected).every((key) => actual[key] === expected[key]) &&
    (role !== null || actual[LABEL_ROLE] === undefined || actual[LABEL_ROLE] === "")
  )
}

function parseLines(value: string, pattern: RegExp): string[] {
  if (value === "") return []
  const lines = value.replace(/\r?\n$/u, "").split(/\r?\n/u)
  if (lines.some((line) => !pattern.test(line)) || new Set(lines).size !== lines.length)
    throw new Error("PI_FIXTURE_INVENTORY_INVALID")
  return lines
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringMap(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string")
}
