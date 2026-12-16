import { canonicalJson } from "../content-addressing/canonical-json.js"
import { DOCKER_CREATE_WITHOUT_PULL } from "./docker-container-ops.js"
import {
  taskWorldPiGatewayArgv,
  taskWorldPiGatewayCredentialName,
  taskWorldPiGatewayCredentialNames,
} from "./docker-contracts.js"
import type { DockerEngineContainerSpec } from "./docker-engine-contracts.js"
import {
  type DockerReservationV5,
  sealTaskWorldPiGatewayCheck,
  sealTaskWorldPiMountCheckpoint,
  TASK_WORLD_PI_GIT_TMPFS,
  type TaskWorldPiGatewayCheck,
  type TaskWorldPiMountCheckpoint,
} from "./docker-store.js"
import { dockerContainerUserText, requestDockerUserNamespace } from "./docker-user-namespace.js"
import {
  taskWorldPiExchangeCollectorSource,
  taskWorldPiGatewaySourceDigest,
  taskWorldPiLedgerCollectorSource,
} from "./task-world-pi-gateway-source.js"

/**
 * Pure argv builders and inspection checks for one v5 Pi pod. `docker-pi-pod-owner` owns every
 * process, label, ownership decision, journal write and receipt; this module performs no I/O.
 */

const RETAINED_LOG = Object.freeze({
  driver: "json-file",
  options: Object.freeze({ "max-size": "1m", "max-file": "1" }),
} as const)
const RETAINED_LOG_OPTIONS = logArgv(RETAINED_LOG)
const CANDIDATE_LOG_OPTIONS = ["--log-driver", "none"] as const
const COLLECTOR_LIMITS = Object.freeze({ memory_bytes: 64 * 1024 * 1024, cpu_count: 1, pids: 16 })

/**
 * The one gateway container configuration: root inside a network-none, read-only container with
 * only CHOWN for the candidate socket. The Docker CLI argv below and the Engine API create body
 * (`docker-engine-contracts`) are its two projections; `environment` holds credential values only
 * for the Engine API, since the CLI names them and reads them from its own environment.
 */
export function taskWorldPiGatewayContainerSpec(
  reservation: DockerReservationV5,
  labels: Readonly<Record<string, string>>,
  environment: Readonly<Record<string, string>>,
): DockerEngineContainerSpec {
  const limits = reservation.request.limits.gateway
  return {
    name: reservation.gateway.container_name,
    image: reservation.request.gateway.image_repo_digest,
    entrypoint: [reservation.request.gateway.executable],
    cmd: taskWorldPiGatewayArgv(reservation.request),
    user: "0:0",
    environment,
    labels,
    network: "none",
    capDrop: ["ALL"],
    capAdd: ["CHOWN"],
    securityOpt: ["no-new-privileges"],
    memoryBytes: limits.memory_bytes,
    cpuCount: limits.cpu_count,
    pids: limits.pids,
    log: RETAINED_LOG,
    mounts: [{ source: reservation.volume_name, target: "/goppi/gateway", readOnly: false }],
    readonlyRootfs: true,
  }
}

/** The CLI projection of the gateway configuration; each credential is named, never valued. */
export function taskWorldPiGatewayCreateArgv(
  reservation: DockerReservationV5,
  labels: readonly string[],
  credentialNames: readonly string[],
): readonly string[] {
  const spec = taskWorldPiGatewayContainerSpec(reservation, {}, {})
  return [
    ...DOCKER_CREATE_WITHOUT_PULL,
    "--name",
    spec.name,
    ...labels,
    "--user",
    spec.user,
    "--read-only",
    "--network",
    spec.network,
    ...spec.capDrop.flatMap((capability) => ["--cap-drop", capability]),
    ...spec.capAdd.flatMap((capability) => ["--cap-add", capability]),
    ...spec.securityOpt.flatMap((option) => ["--security-opt", option]),
    "--memory",
    String(spec.memoryBytes),
    "--cpus",
    String(spec.cpuCount),
    "--pids-limit",
    String(spec.pids),
    ...logArgv(spec.log),
    ...spec.mounts.flatMap((mount) => [
      "--mount",
      `type=volume,src=${mount.source},dst=${mount.target}${mount.readOnly ? ",readonly" : ""}`,
    ]),
    ...credentialNames.flatMap((name) => ["--env", name]),
    "--entrypoint",
    spec.entrypoint[0],
    spec.image,
    ...spec.cmd,
  ]
}

function logArgv(log: DockerEngineContainerSpec["log"]): readonly string[] {
  return [
    "--log-driver",
    log.driver,
    ...Object.entries(log.options).flatMap(([key, value]) => ["--log-opt", `${key}=${value}`]),
  ]
}

export function taskWorldPiCandidateCreateArgv(
  reservation: DockerReservationV5,
  labels: readonly string[],
): readonly string[] {
  const request = reservation.request
  const limits = request.limits.candidate
  return [
    ...DOCKER_CREATE_WITHOUT_PULL,
    "--name",
    reservation.container_name,
    ...labels,
    "--user",
    dockerContainerUserText(request.candidate.user, requestDockerUserNamespace(request)),
    "--interactive",
    "--read-only",
    "--network",
    "none",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    String(limits.memory_bytes),
    "--cpus",
    String(limits.cpu_count),
    "--pids-limit",
    String(limits.pids),
    ...CANDIDATE_LOG_OPTIONS,
    "--tmpfs",
    `/tmp:rw,nosuid,nodev,size=${limits.tmpfs_bytes}`,
    "--tmpfs",
    `/work/.git:${TASK_WORLD_PI_GIT_TMPFS}`,
    "--mount",
    `type=bind,${quoteMountCsv(`src=${request.workspace.canonical_path}`)},dst=/work`,
    "--mount",
    `type=bind,${quoteMountCsv(`src=${request.controls.canonical_path}`)},dst=/goppi/controls,readonly,bind-recursive=disabled`,
    "--mount",
    `type=volume,src=${reservation.volume_name},dst=/goppi/gateway,readonly`,
    // Constant placeholder only; the fixture profile has no provider key at all.
    "--env",
    `HOME=${request.candidate.environment.HOME}`,
    "--workdir",
    request.candidate.working_directory,
    "--entrypoint",
    request.candidate.executable,
    request.candidate.image_repo_digest,
    ...request.candidate.argv,
  ]
}

/** A read-only reader of the socket volume; it never mounts the workspace or controls. */
export function taskWorldPiCollectorCreateArgv(
  reservation: DockerReservationV5,
  labels: readonly string[],
  kind: "ledger" | "exchange" = "ledger",
): readonly string[] {
  return [
    ...DOCKER_CREATE_WITHOUT_PULL,
    "--name",
    reservation.collector_name,
    ...labels,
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
    "--cpus",
    String(COLLECTOR_LIMITS.cpu_count),
    "--pids-limit",
    String(COLLECTOR_LIMITS.pids),
    ...(kind === "exchange" ? CANDIDATE_LOG_OPTIONS : RETAINED_LOG_OPTIONS),
    "--mount",
    `type=volume,src=${reservation.volume_name},dst=/goppi/gateway,readonly`,
    "--entrypoint",
    reservation.request.gateway.executable,
    reservation.request.gateway.image_repo_digest,
    ...taskWorldPiCollectorArgv(reservation, kind),
  ]
}

export function taskWorldPiCollectorArgv(
  reservation: DockerReservationV5,
  kind: "ledger" | "exchange" = "ledger",
): readonly string[] {
  return [
    "-e",
    kind === "exchange"
      ? taskWorldPiExchangeCollectorSource()
      : taskWorldPiLedgerCollectorSource(reservation.request.limits.gateway.output_bytes),
  ]
}

/**
 * Checks the created gateway against the reservation before its start intent is journaled. Its
 * environment holds each provider credential its profile's gateway holds as exactly the value in
 * `credentials`, the pod's one gateway environment, and no other provider credential. The values
 * are compared only; the check record keeps none.
 */
export function checkTaskWorldPiGatewayInspection(
  inspection: unknown,
  reservation: DockerReservationV5,
  containerId: string,
  credentials: Readonly<Record<string, string>>,
): TaskWorldPiGatewayCheck | null {
  const value = singleInspection(inspection, containerId, reservation.gateway.image_id)
  const held = taskWorldPiGatewayCredentialNames(reservation.request.profile)
  if (value === null || held === null) return null
  const { config, host, mounts } = value
  const limits = reservation.request.limits.gateway
  const configured = Array.isArray(host["Mounts"]) ? host["Mounts"] : []
  const environment: readonly string[] | null =
    Array.isArray(config["Env"]) && config["Env"].every((entry) => typeof entry === "string")
      ? config["Env"]
      : null
  // The started bytes must be the reserved source: recompute its digest from the real Cmd.
  const command = config["Cmd"]
  const sourceDigest =
    Array.isArray(command) &&
    command.length === 2 &&
    command[0] === "-e" &&
    typeof command[1] === "string"
      ? taskWorldPiGatewaySourceDigest(command[1])
      : null
  if (
    mounts.length !== 1 ||
    !volumeMount(mounts[0], reservation.volume_name, true) ||
    configured.length !== 1 ||
    !configuredVolume(configured[0], reservation.volume_name, false) ||
    config["User"] !== "0:0" ||
    !sameJson(config["Entrypoint"], [reservation.request.gateway.executable]) ||
    sourceDigest !== reservation.request.gateway.source_digest ||
    environment === null ||
    !held.every((name) => {
      const entries = environment.filter((entry) => entry.startsWith(`${name}=`))
      return held.includes(name)
        ? entries.length === 1 && entries[0] === `${name}=${credentials[name]}`
        : entries.length === 0
    }) ||
    hasUndeclaredCredential(environment, held) ||
    !sameJson(host["CapAdd"], ["CAP_CHOWN"]) ||
    !absentOrEmpty(host["Tmpfs"]) ||
    !commonHostPolicy(host, limits)
  )
    return null
  return sealTaskWorldPiGatewayCheck({
    schema: "goppi.task_world_pi_gateway_checked.v1",
    container_id: containerId,
    volume_name: reservation.volume_name,
    volume_target: "/goppi/gateway",
    volume_rw: true,
    user: "0:0",
    network: "none",
    readonly_rootfs: true,
    cap_add: "CHOWN",
    memory_bytes: limits.memory_bytes,
    nano_cpus: limits.cpu_count * 1_000_000_000,
    pids: limits.pids,
    source_digest: sourceDigest,
  })
}

/** Checks the created candidate's actual mounts and isolation before `20-start-intended`. */
export function checkTaskWorldPiCandidateInspection(
  inspection: unknown,
  reservation: DockerReservationV5,
  containerId: string,
): TaskWorldPiMountCheckpoint | null {
  const value = singleInspection(inspection, containerId, reservation.image_id)
  if (value === null) return null
  const { config, host, mounts } = value
  const request = reservation.request
  const limits = request.limits.candidate
  const configured = Array.isArray(host["Mounts"]) ? host["Mounts"] : []
  const find = (entries: readonly unknown[], key: string, target: string) =>
    entries.find((entry) => isRecord(entry) && entry[key] === target)
  const workspace = find(mounts, "Destination", "/work")
  const controls = find(mounts, "Destination", "/goppi/controls")
  const configuredWorkspace = find(configured, "Target", "/work")
  const configuredControls = find(configured, "Target", "/goppi/controls")
  const configuredVolumeEntry = find(configured, "Target", "/goppi/gateway")
  const user = dockerContainerUserText(request.candidate.user, requestDockerUserNamespace(request))
  const environment = Array.isArray(config["Env"]) ? config["Env"] : []
  const tmpfs = host["Tmpfs"]
  if (
    mounts.length !== 3 ||
    configured.length !== 3 ||
    !isRecord(workspace) ||
    workspace["Type"] !== "bind" ||
    workspace["Source"] !== request.workspace.canonical_path ||
    workspace["RW"] !== true ||
    !isRecord(controls) ||
    controls["Type"] !== "bind" ||
    controls["Source"] !== request.controls.canonical_path ||
    controls["RW"] !== false ||
    !volumeMount(find(mounts, "Destination", "/goppi/gateway"), reservation.volume_name, false) ||
    !isRecord(configuredWorkspace) ||
    configuredWorkspace["Type"] !== "bind" ||
    configuredWorkspace["Source"] !== request.workspace.canonical_path ||
    configuredWorkspace["ReadOnly"] === true ||
    !isRecord(configuredControls) ||
    configuredControls["Type"] !== "bind" ||
    configuredControls["Source"] !== request.controls.canonical_path ||
    configuredControls["ReadOnly"] !== true ||
    !isRecord(configuredControls["BindOptions"]) ||
    configuredControls["BindOptions"]["NonRecursive"] !== true ||
    !configuredVolume(configuredVolumeEntry, reservation.volume_name, true) ||
    config["User"] !== user ||
    config["WorkingDir"] !== "/work" ||
    config["OpenStdin"] !== true ||
    !sameJson(config["Entrypoint"], [request.candidate.executable]) ||
    !sameJson(config["Cmd"], request.candidate.argv) ||
    !environment.includes(`HOME=${request.candidate.environment.HOME}`) ||
    hasUndeclaredCredential(environment, []) ||
    !logConfig(host["LogConfig"], "none") ||
    !absentOrEmpty(host["CapAdd"]) ||
    !isRecord(tmpfs) ||
    typeof tmpfs["/tmp"] !== "string" ||
    tmpfs["/work/.git"] !== TASK_WORLD_PI_GIT_TMPFS ||
    "/work" in tmpfs ||
    Object.keys(tmpfs).length !== 2 ||
    !commonHostPolicy(host, limits)
  )
    return null
  return sealTaskWorldPiMountCheckpoint({
    schema: "goppi.task_world_pi_mount_checked.v1",
    container_id: containerId,
    workspace_source: request.workspace.canonical_path,
    workspace_target: "/work",
    workspace_rw: true,
    controls_source: request.controls.canonical_path,
    controls_target: "/goppi/controls",
    controls_rw: false,
    volume_name: reservation.volume_name,
    volume_target: "/goppi/gateway",
    volume_rw: false,
    git_tmpfs: TASK_WORLD_PI_GIT_TMPFS,
    user,
    network: "none",
    readonly_rootfs: true,
    memory_bytes: limits.memory_bytes,
    nano_cpus: limits.cpu_count * 1_000_000_000,
    pids: limits.pids,
  })
}

function logConfig(value: unknown, type: "none" | "json-file"): boolean {
  return (
    isRecord(value) &&
    value["Type"] === type &&
    (type === "none"
      ? absentOrEmpty(value["Config"])
      : isRecord(value["Config"]) &&
        value["Config"]["max-size"] === "1m" &&
        value["Config"]["max-file"] === "1")
  )
}

/** The collector may only read the socket volume; anything else is refused before it starts. */
export function checkTaskWorldPiCollectorInspection(
  inspection: unknown,
  reservation: DockerReservationV5,
  containerId: string,
  kind: "ledger" | "exchange" = "ledger",
): boolean {
  const value = singleInspection(inspection, containerId, reservation.gateway.image_id)
  if (value === null) return false
  const { config, host, mounts } = value
  const configured = Array.isArray(host["Mounts"]) ? host["Mounts"] : []
  return (
    mounts.length === 1 &&
    volumeMount(mounts[0], reservation.volume_name, false) &&
    configured.length === 1 &&
    configuredVolume(configured[0], reservation.volume_name, true) &&
    config["User"] === "0:0" &&
    sameJson(config["Entrypoint"], [reservation.request.gateway.executable]) &&
    sameJson(config["Cmd"], taskWorldPiCollectorArgv(reservation, kind)) &&
    logConfig(host["LogConfig"], kind === "exchange" ? "none" : "json-file") &&
    absentOrEmpty(host["CapAdd"]) &&
    absentOrEmpty(host["Tmpfs"]) &&
    commonHostPolicy(host, COLLECTOR_LIMITS)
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
}> | null {
  if (!Array.isArray(inspection) || inspection.length !== 1 || !isRecord(inspection[0])) return null
  const value = inspection[0]
  const config = value["Config"]
  const host = value["HostConfig"]
  const mounts = value["Mounts"]
  if (
    value["Id"] !== containerId ||
    value["Image"] !== imageId ||
    !isRecord(config) ||
    !isRecord(host) ||
    !Array.isArray(mounts)
  )
    return null
  return { config, host, mounts }
}

function commonHostPolicy(
  host: Record<string, unknown>,
  limits: Readonly<{ memory_bytes: number; cpu_count: number; pids: number }>,
): boolean {
  return (
    host["ReadonlyRootfs"] === true &&
    host["NetworkMode"] === "none" &&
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

function volumeMount(value: unknown, name: string, writable: boolean): boolean {
  return (
    isRecord(value) &&
    value["Type"] === "volume" &&
    value["Name"] === name &&
    value["Destination"] === "/goppi/gateway" &&
    value["RW"] === writable
  )
}

function configuredVolume(value: unknown, name: string, readonly: boolean): boolean {
  return (
    isRecord(value) &&
    value["Type"] === "volume" &&
    value["Source"] === name &&
    value["Target"] === "/goppi/gateway" &&
    (value["ReadOnly"] === true) === readonly
  )
}

/** Refuse a credential-shaped image or container environment entry that the profile did not name. */
function hasUndeclaredCredential(
  environment: readonly unknown[],
  declared: readonly string[],
): boolean {
  return environment.some((entry) => {
    if (typeof entry !== "string") return true
    const equal = entry.indexOf("=")
    if (equal <= 0) return true
    const name = entry.slice(0, equal)
    return taskWorldPiGatewayCredentialName(name) && !declared.includes(name)
  })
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
