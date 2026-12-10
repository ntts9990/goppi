import { canonicalJson } from "../content-addressing/canonical-json.js"
import {
  DOCKER_CREATE_WITHOUT_PULL,
  LABEL_ATTEMPT,
  LABEL_MANAGED,
  LABEL_OWNER,
  LABEL_PROJECT,
  LABEL_REQUEST,
  LABEL_ROLE,
} from "./docker-container-ops.js"
import type { DockerEngineContainerSpec } from "./docker-engine-contracts.js"
import { TASK_WORLD_PI_LIVE_RELAY_ALIAS } from "./docker-pi-live-contracts.js"
import type { DockerReservationV6 } from "./docker-pi-live-journal.js"
import {
  TASK_WORLD_WORKSPACE_MOUNT,
  type TaskWorldWorkspaceNames,
  taskWorldWorkspaceCandidateArgs,
} from "./task-world-workspace-volume.js"

/**
 * Pure argv builders, Engine specs and inspection checks for one v6 live Pi pod.
 * `docker-pi-live-pod-owner` owns every process, journal write and outcome; this module performs no
 * I/O. Each check compares a container's actual configuration with the reservation before the
 * owner journals it, and keeps no value it compared (the gateway's key included).
 */

/** The role label of each v6 resource; v5 roles keep their meaning. */
export type TaskWorldPiLiveRole =
  | "candidate"
  | "gateway"
  | "collector"
  | "socket"
  | "relay"
  | "workspace"
  | "network"

const RETAINED_LOG = Object.freeze({
  driver: "json-file",
  options: Object.freeze({ "max-size": "1m", "max-file": "1" }),
} as const)
const COLLECTOR_LIMITS = Object.freeze({ memory_bytes: 64 * 1024 * 1024, cpu_count: 1, pids: 16 })
const NODE = "/usr/local/bin/node"
const RELAY_USER = "65534:65534"
const SOCKET_TARGET = "/goppi/gateway"
const CONTROL_FILES = ["models.json", "settings.json"] as const
const DOCKER_DESKTOP_HOST_SHARE = "/host_mnt"

/** Every label one attempt's resource carries; ownership is these labels exactly. */
export function taskWorldPiLiveLabels(
  reservation: DockerReservationV6,
  role: TaskWorldPiLiveRole,
): Readonly<Record<string, string>> {
  return Object.freeze({
    [LABEL_MANAGED]: "true",
    [LABEL_ATTEMPT]: reservation.attempt_id,
    [LABEL_REQUEST]: reservation.request_digest,
    [LABEL_OWNER]: reservation.owner.instance_id,
    [LABEL_PROJECT]: reservation.project_scope_id,
    [LABEL_ROLE]: role,
  })
}

/** Whether a resource's labels are exactly this attempt's for `role`. */
export function taskWorldPiLiveOwned(
  reservation: DockerReservationV6,
  role: TaskWorldPiLiveRole,
  labels: unknown,
): boolean {
  if (!isRecord(labels)) return false
  const expected = taskWorldPiLiveLabels(reservation, role)
  return Object.entries(expected).every(([key, value]) => labels[key] === value)
}

function labelArgv(labels: Readonly<Record<string, string>>): string[] {
  return Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`])
}

/** The internal network has no external route; only the relay joins the egress network. */
export function taskWorldPiLiveNetworkCreateArgv(
  reservation: DockerReservationV6,
  kind: "internal" | "egress",
): string[] {
  return [
    "network",
    "create",
    "--driver",
    "bridge",
    ...(kind === "internal" ? ["--internal"] : []),
    ...labelArgv(taskWorldPiLiveLabels(reservation, "network")),
    kind === "internal" ? reservation.names.internal_network : reservation.names.egress_network,
  ]
}

/** A created network as `docker network inspect` reports it, checked before it is journaled. */
export function checkTaskWorldPiLiveNetwork(
  reservation: DockerReservationV6,
  kind: "internal" | "egress",
  inspection: unknown,
): string | null {
  const value = Array.isArray(inspection) && inspection.length === 1 ? inspection[0] : null
  if (!isRecord(value)) return null
  const id = value["Id"]
  return value["Name"] ===
    (kind === "internal" ? reservation.names.internal_network : reservation.names.egress_network) &&
    value["Driver"] === "bridge" &&
    value["Internal"] === (kind === "internal") &&
    taskWorldPiLiveOwned(reservation, "network", value["Labels"]) &&
    typeof id === "string" &&
    /^[a-f0-9]{64}$/u.test(id)
    ? id
    : null
}

/** The relay starts on the internal network with its alias; the owner then connects egress. */
export function taskWorldPiLiveRelayCreateArgv(
  reservation: DockerReservationV6,
  source: string,
): string[] {
  const limits = reservation.request.limits.relay
  return [
    ...DOCKER_CREATE_WITHOUT_PULL,
    "--name",
    reservation.names.relay,
    ...labelArgv(taskWorldPiLiveLabels(reservation, "relay")),
    "--user",
    RELAY_USER,
    "--read-only",
    "--network",
    reservation.names.internal_network,
    "--network-alias",
    TASK_WORLD_PI_LIVE_RELAY_ALIAS,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    String(limits.memory_bytes),
    "--memory-swap",
    String(limits.memory_bytes),
    "--cpus",
    String(limits.cpu_count),
    "--pids-limit",
    String(limits.pids),
    ...logArgv(RETAINED_LOG),
    "--entrypoint",
    NODE,
    reservation.gateway_image.repo_digest,
    "-e",
    source,
  ]
}

/**
 * The relay holds no credential, runs as `nobody` on a read-only root, and is attached to exactly
 * the attempt's internal network (with its alias) and its egress network, running `source`.
 */
export function checkTaskWorldPiLiveRelayInspection(
  reservation: DockerReservationV6,
  inspection: unknown,
  containerId: string,
  source: string,
): boolean {
  const value = singleInspection(inspection, containerId, reservation.gateway_image.image_id)
  if (value === null) return false
  const { config, host, networks } = value
  const limits = reservation.request.limits.relay
  const internal = networks[reservation.names.internal_network]
  return (
    taskWorldPiLiveOwned(reservation, "relay", config["Labels"]) &&
    config["User"] === RELAY_USER &&
    sameJson(config["Entrypoint"], [NODE]) &&
    sameJson(config["Cmd"], ["-e", source]) &&
    noCredential(config["Env"], reservation) &&
    Object.keys(networks).sort().join("\n") ===
      [reservation.names.egress_network, reservation.names.internal_network].sort().join("\n") &&
    isRecord(internal) &&
    Array.isArray(internal["Aliases"]) &&
    internal["Aliases"].includes(TASK_WORLD_PI_LIVE_RELAY_ALIAS) &&
    absentOrEmpty(host["Mounts"]) &&
    absentOrEmpty(host["CapAdd"]) &&
    host["NetworkMode"] === reservation.names.internal_network &&
    host["MemorySwap"] === limits.memory_bytes &&
    commonHostPolicy(host, limits)
  )
}

/** The workspace volume and its holder, under this attempt's workspace labels. */
export function taskWorldPiLiveWorkspaceNames(
  reservation: DockerReservationV6,
): TaskWorldWorkspaceNames {
  return {
    volume: reservation.names.workspace_volume,
    holder: reservation.names.holder,
    labels: taskWorldPiLiveLabels(reservation, "workspace"),
  }
}

export function taskWorldPiLiveSocketVolumeCreateArgv(reservation: DockerReservationV6): string[] {
  return [
    "volume",
    "create",
    "--driver",
    "local",
    ...labelArgv(taskWorldPiLiveLabels(reservation, "socket")),
    reservation.names.socket_volume,
  ]
}

/**
 * The one gateway container configuration: root in a read-only container with only CHOWN for the
 * candidate socket, on the attempt's internal network alone, holding the credential in its
 * environment. It is created only through the Engine API, so the value travels in the request body.
 */
export function taskWorldPiLiveGatewayContainerSpec(
  reservation: DockerReservationV6,
  source: string,
  environment: Readonly<Record<string, string>>,
): DockerEngineContainerSpec {
  const limits = reservation.request.limits.gateway
  return {
    name: reservation.names.gateway,
    image: reservation.gateway_image.repo_digest,
    entrypoint: [reservation.request.gateway.executable],
    cmd: ["-e", source],
    user: "0:0",
    environment,
    labels: taskWorldPiLiveLabels(reservation, "gateway"),
    network: reservation.names.internal_network,
    capDrop: ["ALL"],
    capAdd: ["CHOWN"],
    securityOpt: ["no-new-privileges"],
    memoryBytes: limits.memory_bytes,
    // The key-holding process never pages out to the VM's swap.
    memorySwapBytes: limits.memory_bytes,
    cpuCount: limits.cpu_count,
    pids: limits.pids,
    log: RETAINED_LOG,
    mounts: [{ source: reservation.names.socket_volume, target: SOCKET_TARGET, readOnly: false }],
    readonlyRootfs: true,
  }
}

/**
 * Checks the created gateway before its start intent: the reserved image, labels, program, the
 * internal network alone, the socket volume and exactly one credential entry whose value is the
 * one handed to the create. The value is compared only.
 */
export function checkTaskWorldPiLiveGatewayInspection(
  reservation: DockerReservationV6,
  inspection: unknown,
  containerId: string,
  source: string,
  credential: string,
): boolean {
  const value = singleInspection(inspection, containerId, reservation.gateway_image.image_id)
  if (value === null) return false
  const { config, host, mounts, networks } = value
  const name = reservation.request.gateway.credential_name
  const environment = Array.isArray(config["Env"]) ? config["Env"] : null
  const held = environment?.filter(
    (entry): entry is string => typeof entry === "string" && entry.startsWith(`${name}=`),
  )
  return (
    taskWorldPiLiveOwned(reservation, "gateway", config["Labels"]) &&
    config["User"] === "0:0" &&
    sameJson(config["Entrypoint"], [reservation.request.gateway.executable]) &&
    sameJson(config["Cmd"], ["-e", source]) &&
    held?.length === 1 &&
    held[0] === `${name}=${credential}` &&
    host["NetworkMode"] === reservation.names.internal_network &&
    sameJson(Object.keys(networks), [reservation.names.internal_network]) &&
    mounts.length === 1 &&
    volumeMount(mounts[0], reservation.names.socket_volume, SOCKET_TARGET, true) &&
    sameJson(host["CapAdd"], ["CAP_CHOWN"]) &&
    absentOrEmpty(host["Tmpfs"]) &&
    host["MemorySwap"] === reservation.request.limits.gateway.memory_bytes &&
    commonHostPolicy(host, reservation.request.limits.gateway)
  )
}

/**
 * The candidate: the dedicated identity, no network, a read-only root, the tmpfs workspace volume
 * at `/work` (no host bind of the workspace), the two control files read-only, the gateway socket
 * volume read-only, and memory that holds the workspace with swap equal to memory.
 */
export function taskWorldPiLiveCandidateCreateArgv(reservation: DockerReservationV6): string[] {
  const request = reservation.request
  const limits = request.limits.candidate
  return [
    ...DOCKER_CREATE_WITHOUT_PULL,
    "--name",
    reservation.names.candidate,
    ...labelArgv(taskWorldPiLiveLabels(reservation, "candidate")),
    "--user",
    `${request.candidate.user.uid}:${request.candidate.user.gid}`,
    "--interactive",
    "--read-only",
    "--network",
    "none",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    ...taskWorldWorkspaceCandidateArgs({
      volume: reservation.names.workspace_volume,
      target: request.workspace.target,
      workingSetBytes: limits.memory_bytes - TASK_WORLD_WORKSPACE_MOUNT.bytes,
    }),
    "--cpus",
    String(limits.cpu_count),
    "--pids-limit",
    String(limits.pids),
    "--log-driver",
    "none",
    "--tmpfs",
    `/tmp:rw,nosuid,nodev,size=${limits.tmpfs_bytes}`,
    ...CONTROL_FILES.flatMap((file) => [
      "--mount",
      `type=bind,${quoteMountCsv(`src=${request.controls.canonical_path}/${file}`)},dst=${request.controls.target}/${file},readonly`,
    ]),
    "--mount",
    `type=volume,src=${reservation.names.socket_volume},dst=${SOCKET_TARGET},readonly`,
    "--env",
    `HOME=${request.candidate.environment.HOME}`,
    "--workdir",
    request.candidate.working_directory,
    "--entrypoint",
    request.candidate.executable,
    reservation.candidate_image.repo_digest,
    ...request.candidate.argv,
  ]
}

/** The candidate's mount and isolation check record (`15`), or null when it differs. */
export function checkTaskWorldPiLiveCandidateInspection(
  reservation: DockerReservationV6,
  inspection: unknown,
  containerId: string,
) {
  const value = singleInspection(inspection, containerId, reservation.candidate_image.image_id)
  if (value === null) return null
  const { config, host, mounts, networks } = value
  const request = reservation.request
  const limits = request.limits.candidate
  const user = `${request.candidate.user.uid}:${request.candidate.user.gid}`
  const find = (target: string) =>
    mounts.find((entry) => isRecord(entry) && entry["Destination"] === target)
  const environment = Array.isArray(config["Env"]) ? config["Env"] : []
  const tmpfs = host["Tmpfs"]
  // Docker Desktop rewrites a bind source to its VM share, `/host_mnt` followed by the host path
  // (measured 2026-11-18, Docker Desktop 4.96.3), in both the configured and runtime mounts. The
  // owner records no daemon kind to condition this on; the form is admitted on any daemon because
  // it names only the path the owner itself bound, behind that share prefix, and a native engine,
  // which reports the source as given, never produces it for that bind.
  const configured = Array.isArray(host["Mounts"]) ? host["Mounts"] : []
  const controlsBound = CONTROL_FILES.every((file) => {
    const target = `${request.controls.target}/${file}`
    const mount = find(target)
    const declared = configured.find((entry) => isRecord(entry) && entry["Target"] === target)
    return (
      isRecord(mount) &&
      mount["Type"] === "bind" &&
      mount["RW"] === false &&
      isRecord(declared) &&
      declared["Type"] === "bind" &&
      bindSource(declared["Source"], `${request.controls.canonical_path}/${file}`) &&
      declared["ReadOnly"] === true
    )
  })
  if (
    !taskWorldPiLiveOwned(reservation, "candidate", config["Labels"]) ||
    mounts.length !== 4 ||
    !volumeMount(
      find(request.workspace.target),
      reservation.names.workspace_volume,
      request.workspace.target,
      true,
    ) ||
    !volumeMount(find(SOCKET_TARGET), reservation.names.socket_volume, SOCKET_TARGET, false) ||
    !controlsBound ||
    config["User"] !== user ||
    config["WorkingDir"] !== request.candidate.working_directory ||
    config["OpenStdin"] !== true ||
    !sameJson(config["Entrypoint"], [request.candidate.executable]) ||
    !sameJson(config["Cmd"], request.candidate.argv) ||
    !environment.includes(`HOME=${request.candidate.environment.HOME}`) ||
    !noCredential(environment, reservation) ||
    host["NetworkMode"] !== "none" ||
    Object.keys(networks).some((network) => network !== "none") ||
    !isRecord(host["LogConfig"]) ||
    host["LogConfig"]["Type"] !== "none" ||
    !absentOrEmpty(host["CapAdd"]) ||
    !isRecord(tmpfs) ||
    Object.keys(tmpfs).join() !== "/tmp" ||
    tmpfs["/tmp"] !== `rw,nosuid,nodev,size=${limits.tmpfs_bytes}` ||
    host["MemorySwap"] !== limits.memory_bytes ||
    !commonHostPolicy(host, limits)
  )
    return null
  return Object.freeze({
    schema: "goppi.task_world_pi_live_mount_checked.v1" as const,
    container_id: containerId,
    user,
    network: "none" as const,
    readonly_rootfs: true as const,
    workspace_volume: reservation.names.workspace_volume,
    socket_volume: reservation.names.socket_volume,
    controls: "two_files_readonly" as const,
    memory_bytes: limits.memory_bytes,
    memory_swap_bytes: limits.memory_bytes,
    nano_cpus: limits.cpu_count * 1_000_000_000,
    pids: limits.pids,
    tmpfs_bytes: limits.tmpfs_bytes,
  })
}

/** A read-only reader of the socket volume, running one collector program. */
export function taskWorldPiLiveCollectorCreateArgv(
  reservation: DockerReservationV6,
  source: string,
): string[] {
  return [
    ...DOCKER_CREATE_WITHOUT_PULL,
    "--name",
    reservation.names.collector,
    ...labelArgv(taskWorldPiLiveLabels(reservation, "collector")),
    "--user",
    "0:0",
    "--read-only",
    "--network",
    "none",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    String(COLLECTOR_LIMITS.memory_bytes),
    "--memory-swap",
    String(COLLECTOR_LIMITS.memory_bytes),
    "--cpus",
    String(COLLECTOR_LIMITS.cpu_count),
    "--pids-limit",
    String(COLLECTOR_LIMITS.pids),
    "--log-driver",
    "none",
    "--mount",
    `type=volume,src=${reservation.names.socket_volume},dst=${SOCKET_TARGET},readonly`,
    "--entrypoint",
    NODE,
    reservation.gateway_image.repo_digest,
    "-e",
    source,
  ]
}

function bindSource(actual: unknown, path: string): boolean {
  return actual === path || actual === `${DOCKER_DESKTOP_HOST_SHARE}${path}`
}

/** No container but the gateway names the credential in its environment, not even emptily. */
function noCredential(environment: unknown, reservation: DockerReservationV6): boolean {
  const name = reservation.request.gateway.credential_name
  return (
    !Array.isArray(environment) ||
    environment.every((entry) => typeof entry !== "string" || !entry.startsWith(`${name}=`))
  )
}

function singleInspection(
  inspection: unknown,
  containerId: string,
  imageId: string,
): Readonly<{
  config: Record<string, unknown>
  host: Record<string, unknown>
  mounts: readonly unknown[]
  networks: Record<string, unknown>
}> | null {
  if (!Array.isArray(inspection) || inspection.length !== 1 || !isRecord(inspection[0])) return null
  const value = inspection[0]
  const config = value["Config"]
  const host = value["HostConfig"]
  const mounts = value["Mounts"]
  const settings = value["NetworkSettings"]
  const networks = isRecord(settings) ? settings["Networks"] : undefined
  if (
    value["Id"] !== containerId ||
    value["Image"] !== imageId ||
    !isRecord(config) ||
    !isRecord(host) ||
    !Array.isArray(mounts) ||
    !isRecord(networks)
  )
    return null
  return { config, host, mounts, networks }
}

function commonHostPolicy(
  host: Record<string, unknown>,
  limits: Readonly<{ memory_bytes: number; cpu_count: number; pids: number }>,
): boolean {
  return (
    host["ReadonlyRootfs"] === true &&
    host["Privileged"] === false &&
    host["Memory"] === limits.memory_bytes &&
    host["NanoCpus"] === limits.cpu_count * 1_000_000_000 &&
    host["PidsLimit"] === limits.pids &&
    Array.isArray(host["CapDrop"]) &&
    host["CapDrop"].includes("ALL") &&
    Array.isArray(host["SecurityOpt"]) &&
    host["SecurityOpt"].some(
      (option: unknown) => typeof option === "string" && option.startsWith("no-new-privileges"),
    )
  )
}

function volumeMount(value: unknown, name: string, target: string, writable: boolean): boolean {
  return (
    isRecord(value) &&
    value["Type"] === "volume" &&
    value["Name"] === name &&
    value["Destination"] === target &&
    value["RW"] === writable
  )
}

function logArgv(log: DockerEngineContainerSpec["log"]): readonly string[] {
  return [
    "--log-driver",
    log.driver,
    ...Object.entries(log.options).flatMap(([key, value]) => ["--log-opt", `${key}=${value}`]),
  ]
}

function sameJson(actual: unknown, expected: unknown): boolean {
  try {
    return canonicalJson(actual) === canonicalJson(expected)
  } catch {
    return false
  }
}

/** Full `docker container inspect` output omits empty HostConfig maps and lists. */
function absentOrEmpty(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (Array.isArray(value) && value.length === 0) ||
    (isRecord(value) && Object.keys(value).length === 0)
  )
}

function quoteMountCsv(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
