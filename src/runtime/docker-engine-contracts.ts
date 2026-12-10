import { posix } from "node:path"

import { dockerImageRepoDigest, taskWorldPiGatewayCredentialName } from "./docker-contracts.js"

/**
 * Pure rules for creating one container through the local Docker Engine HTTP API instead of the
 * Docker CLI, so an environment value (a provider key) reaches only the request body and never a
 * CLI argv, environment, stdin or host file. `docker-engine-api.ts` owns every socket and request;
 * this module performs no I/O.
 *
 * API version: every request is pinned to `/v1.44`. Each field below exists in the Engine API
 * since v1.25 or earlier; v1.44 is the API of Engine 25.0, and a daemon outside
 * `MinAPIVersion <= 1.44 <= ApiVersion` is refused before any create. Measured 2026-11-18 on
 * Engine 29.9.2 (API 1.56, MinAPIVersion 1.40): `/v1.44/containers/create` 201, start 204, and
 * `/v1.39` refused with 400. Docker Engine API reference, "API version matrix" and
 * `ContainerCreate`, checked 2026-11-18.
 */
export const DOCKER_ENGINE_API_VERSION = "1.44"
export const DOCKER_ENGINE_API_PREFIX = `/v${DOCKER_ENGINE_API_VERSION}`

/** The create request body never exceeds this; the gateway program travels in `Cmd`. */
export const DOCKER_ENGINE_CREATE_BODY_LIMIT = 1024 * 1024
const ENVIRONMENT_ENTRY_LIMIT = 16
const ENVIRONMENT_VALUE_LIMIT = 8 * 1024
/** macOS `sun_path` holds 104 bytes with the terminator (Linux 108). */
const UNIX_SOCKET_PATH_LIMIT = 103

export type DockerEngineRefusalCode =
  | "DOCKER_ENGINE_ENDPOINT_UNSUPPORTED"
  | "DOCKER_ENGINE_ENDPOINT_INVALID"
  | "DOCKER_ENGINE_SOCKET_UNTRUSTED"
  | "DOCKER_ENGINE_API_VERSION_UNSUPPORTED"
  | "DOCKER_DAEMON_BINDING_MISMATCH"
  | "DOCKER_ENGINE_CONNECTION_UNKNOWN"
  | "DOCKER_ENGINE_ENVIRONMENT_INVALID"
  | "DOCKER_ENGINE_SPEC_INVALID"
  | "DOCKER_ENGINE_REQUEST_TOO_LARGE"
  | "DOCKER_ENGINE_IMAGE_MISSING"
  | "DOCKER_ENGINE_CONTAINER_MISSING"
  | "DOCKER_ENGINE_ALREADY_STARTED"
  | "DOCKER_ENGINE_REQUEST_REJECTED"

/**
 * A request that may have reached the daemon has an unknown outcome: inspect by name. After an
 * answered action, `DOCKER_ENGINE_OUTCOME_UNCONFIRMED` says so outright: the engine ID recheck
 * failed, and a create may have left a container that holds the key. A `DOCKER_DAEMON_BINDING_MISMATCH`
 * refusal at that point means the same on a daemon the session no longer trusts.
 */
export type DockerEngineUnavailableCode =
  | "ABORTED"
  | "DOCKER_ENGINE_OUTCOME_UNCONFIRMED"
  | "DOCKER_CONTEXT_UNAVAILABLE"
  | "DOCKER_DAEMON_BINDING_UNAVAILABLE"
  | "DOCKER_ENGINE_UNREACHABLE"
  | "DOCKER_ENGINE_CONNECTION_LOST"
  | "DOCKER_ENGINE_TIMEOUT"
  | "DOCKER_ENGINE_SERVER_ERROR"
  | "DOCKER_ENGINE_RESPONSE_INVALID"

export type DockerEngineRefused = Readonly<{ kind: "refused"; code: DockerEngineRefusalCode }>
export type DockerEngineUnavailable = Readonly<{
  kind: "unavailable"
  code: DockerEngineUnavailableCode
}>

/** A volume mount, the only kind a credential-holding container receives. */
export type DockerEngineVolumeMount = Readonly<{
  source: string
  target: string
  readOnly: boolean
}>

/**
 * The closed configuration of one credential-holding container create. Each field has the meaning
 * of the Docker CLI flag named beside it, and the isolation fields admit only the values the gateway
 * uses: a wider capability, security option or network is no part of this transport. `environment`
 * carries values, which the CLI path takes from its own environment by `--env NAME`.
 */
export type DockerEngineContainerSpec = Readonly<{
  /** `--name`; it travels in the request query, which Docker may log, so it never holds a secret. */
  name: string
  /**
   * The positional image by repository digest. The Engine create never pulls (`--pull never`), so a
   * missing image is refused as missing.
   */
  image: string
  /** `--entrypoint`, then the positional command. */
  entrypoint: readonly [string]
  cmd: readonly string[]
  /** `--user uid:gid`. */
  user: string
  environment: Readonly<Record<string, string>>
  /** `--label key=value`. */
  labels: Readonly<Record<string, string>>
  /** `--network`: `none` or a Goppi user-defined network (`goppi-...`), never another namespace. */
  network: string
  /** `--cap-drop ALL`, then at most `--cap-add CHOWN`, which the Engine body names `CAP_CHOWN`. */
  capDrop: readonly ["ALL"]
  capAdd: readonly [] | readonly ["CHOWN"]
  /** `--security-opt no-new-privileges`, the only option. */
  securityOpt: readonly ["no-new-privileges"]
  /** `--memory`, `--cpus`, `--pids-limit`. */
  memoryBytes: number
  /**
   * `--memory-swap`, at least `memoryBytes`; equal to it forbids swap. Absent, Docker's default
   * applies (twice the memory) and the body names no swap limit, exactly as before this field.
   */
  memorySwapBytes?: number
  cpuCount: number
  pids: number
  /** `--log-driver`, `--log-opt`: bounded `json-file` (`max-size`, `max-file`) or `none`. */
  log: Readonly<{ driver: "json-file" | "none"; options: Readonly<Record<string, string>> }>
  /** `--mount type=volume,src=,dst=[,readonly]`. */
  mounts: readonly DockerEngineVolumeMount[]
  /** `--read-only`. */
  readonlyRootfs: true
}>

/** What `lstat` reports of one entry on the Engine socket's path. */
export type DockerEngineSocketPathEntry = Readonly<{
  kind: "directory" | "symlink" | "socket" | "other"
  uid: number
  mode: number
}>

/**
 * Where an entry lies on the socket's path: the socket, an ancestor directory of its real path, a
 * symbolic link resolved on the way, or a directory passed only while resolving such a link.
 */
export type DockerEngineSocketPathPlace = "socket" | "real_directory" | "link" | "link_directory"

export type DockerEngineCreateRequest =
  | Readonly<{ kind: "ready"; path: string; body: Buffer }>
  | DockerEngineRefused

export type DockerEngineEndpoint = Readonly<{ kind: "unix"; path: string }> | DockerEngineRefused

/** Docker's container, network and volume name grammar, bounded. */
const RESOURCE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u
const USER_IDS = /^[0-9]{1,10}:[0-9]{1,10}$/u
const GOPPI_NETWORK = /^goppi-[a-z0-9][a-z0-9_.-]{0,120}$/u
const LOG_OPTIONS = new Set(["max-size", "max-file"])
const LOG_OPTION_VALUE = /^[1-9][0-9]{0,9}[kmg]?$/u
const CONTAINER_ID = /^[0-9a-f]{64}$/u
const REMOTE_SCHEMES = new Set(["ssh", "tcp", "npipe", "fd", "http", "https"])

/**
 * One environment entry, refused locally: a malformed entry makes the Engine echo its value. The
 * name is one a gateway credential may have, judged by that owner.
 */
export function dockerEngineEnvironmentEntry(name: string, value: unknown): string | null {
  if (
    !taskWorldPiGatewayCredentialName(name) ||
    typeof value !== "string" ||
    value.length > ENVIRONMENT_VALUE_LIMIT ||
    !value.isWellFormed() ||
    /[\0\r\n]/u.test(value)
  )
    return null
  return `${name}=${value}`
}

/**
 * The create request for one spec, refused before any I/O when a field is outside the closed
 * grammar. The body is a fresh unpooled buffer the caller zero-fills after the send.
 */
export function dockerEngineCreateRequest(
  spec: DockerEngineContainerSpec,
): DockerEngineCreateRequest {
  const names = Object.keys(spec.environment)
  if (names.length > ENVIRONMENT_ENTRY_LIMIT) return refused("DOCKER_ENGINE_ENVIRONMENT_INVALID")
  const environment: string[] = []
  for (const name of names) {
    const entry = dockerEngineEnvironmentEntry(name, spec.environment[name])
    if (entry === null) return refused("DOCKER_ENGINE_ENVIRONMENT_INVALID")
    environment.push(entry)
  }
  if (
    !RESOURCE_NAME.test(spec.name) ||
    typeof spec.image !== "string" ||
    !dockerImageRepoDigest(spec.image) ||
    !stringList(spec.entrypoint, 1) ||
    spec.entrypoint.length !== 1 ||
    !stringList(spec.cmd, 0) ||
    !USER_IDS.test(spec.user) ||
    !stringRecord(spec.labels, (key) => key.length > 0 && key.length <= 256) ||
    (spec.network !== "none" && !GOPPI_NETWORK.test(spec.network)) ||
    !sameList(spec.capDrop, ["ALL"]) ||
    !(sameList(spec.capAdd, []) || sameList(spec.capAdd, ["CHOWN"])) ||
    !sameList(spec.securityOpt, ["no-new-privileges"]) ||
    !positiveInteger(spec.memoryBytes) ||
    (spec.memorySwapBytes !== undefined &&
      (!positiveInteger(spec.memorySwapBytes) || spec.memorySwapBytes < spec.memoryBytes)) ||
    !positiveInteger(spec.cpuCount) ||
    !positiveInteger(spec.cpuCount * 1_000_000_000) ||
    !positiveInteger(spec.pids) ||
    (spec.log.driver !== "json-file" && spec.log.driver !== "none") ||
    !stringRecord(
      spec.log.options,
      (key, value) => LOG_OPTIONS.has(key) && LOG_OPTION_VALUE.test(value),
    ) ||
    (spec.log.driver === "none" && Object.keys(spec.log.options).length > 0) ||
    !spec.mounts.every(validMount) ||
    spec.readonlyRootfs !== true
  )
    return refused("DOCKER_ENGINE_SPEC_INVALID")
  const body = {
    Image: spec.image,
    Entrypoint: [...spec.entrypoint],
    Cmd: [...spec.cmd],
    User: spec.user,
    Env: environment,
    Labels: { ...spec.labels },
    // `docker create` without `--attach` attaches stdout and stderr; matched for an equal config.
    AttachStdout: true,
    AttachStderr: true,
    HostConfig: {
      ReadonlyRootfs: true,
      NetworkMode: spec.network,
      CapDrop: ["ALL"],
      // docker/cli normalizes capability names; inspect shows `CAP_CHOWN` for `--cap-add CHOWN`.
      CapAdd: spec.capAdd.map((capability) => `CAP_${capability}`),
      SecurityOpt: ["no-new-privileges"],
      Memory: spec.memoryBytes,
      ...(spec.memorySwapBytes === undefined ? {} : { MemorySwap: spec.memorySwapBytes }),
      NanoCpus: spec.cpuCount * 1_000_000_000,
      PidsLimit: spec.pids,
      LogConfig: { Type: spec.log.driver, Config: { ...spec.log.options } },
      Mounts: spec.mounts.map((mount) => ({
        Type: "volume",
        Source: mount.source,
        Target: mount.target,
        ...(mount.readOnly ? { ReadOnly: true } : {}),
      })),
    },
    // The CLI names a user-defined network as the one endpoint; `none` needs none.
    ...(spec.network === "none"
      ? {}
      : { NetworkingConfig: { EndpointsConfig: { [spec.network]: {} } } }),
  }
  const text = JSON.stringify(body)
  const length = Buffer.byteLength(text, "utf8")
  if (length > DOCKER_ENGINE_CREATE_BODY_LIMIT) return refused("DOCKER_ENGINE_REQUEST_TOO_LARGE")
  const bytes = Buffer.alloc(length)
  bytes.write(text, "utf8")
  return {
    kind: "ready",
    path: `${DOCKER_ENGINE_API_PREFIX}/containers/create?name=${spec.name}`,
    body: bytes,
  }
}

/** The versioned path for one container action; null for anything but a full container ID. */
export function dockerEngineContainerPath(id: string, action: "start"): string | null {
  return CONTAINER_ID.test(id) ? `${DOCKER_ENGINE_API_PREFIX}/containers/${id}/${action}` : null
}

export function dockerEngineContainerId(value: unknown): string | null {
  return typeof value === "string" && CONTAINER_ID.test(value) ? value : null
}

/**
 * The local socket of a Docker context endpoint. Only `unix://` with an absolute, normalized path
 * is accepted; SSH, TCP, named-pipe, inherited-descriptor and unknown endpoints are refused for
 * this first-release path.
 */
export function parseDockerEngineEndpoint(host: unknown): DockerEngineEndpoint {
  if (typeof host !== "string" || host.length === 0 || /[\0\r\n]/u.test(host))
    return refused("DOCKER_ENGINE_ENDPOINT_INVALID")
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//u.exec(host)?.[1]
  if (scheme === undefined) return refused("DOCKER_ENGINE_ENDPOINT_INVALID")
  if (scheme !== "unix")
    return refused(
      REMOTE_SCHEMES.has(scheme)
        ? "DOCKER_ENGINE_ENDPOINT_UNSUPPORTED"
        : "DOCKER_ENGINE_ENDPOINT_INVALID",
    )
  const path = host.slice("unix://".length)
  if (
    !path.startsWith("/") ||
    posix.normalize(path) !== path ||
    path.endsWith("/") ||
    /[?#%]/u.test(path) ||
    Buffer.byteLength(path, "utf8") > UNIX_SOCKET_PATH_LIMIT
  )
    return refused("DOCKER_ENGINE_ENDPOINT_INVALID")
  return { kind: "unix", path }
}

/**
 * Whether only root or this effective user can replace an entry on the Engine socket's path. Every
 * entry belongs to one of them. A directory others or its group may write is trusted only with the
 * sticky bit, under which no one else can rename or remove those entries. One exception: a
 * root-owned group-writable directory passed only to resolve a link, an administrator's grant such
 * as macOS `/private/var/run` (root:daemon 0775) holding the default `docker.sock` link. A group
 * member could swap that link, but the walk connects to the resolved real path, whose own
 * directories have no such exception. The socket may be group-writable, the rootful Linux `docker`
 * group's access, but not writable by others.
 */
export function dockerEngineSocketPathEntryTrusted(
  entry: DockerEngineSocketPathEntry,
  euid: number,
  place: DockerEngineSocketPathPlace,
): boolean {
  if (entry.uid !== 0 && entry.uid !== euid) return false
  const sticky = (entry.mode & 0o1000) !== 0
  const othersWrite = (entry.mode & 0o002) !== 0
  const groupWrites = (entry.mode & 0o020) !== 0
  if (place === "socket") return entry.kind === "socket" && !othersWrite
  if (place === "link") return entry.kind === "symlink"
  if (entry.kind !== "directory" || (othersWrite && !sticky)) return false
  return !groupWrites || sticky || (place === "link_directory" && entry.uid === 0)
}

/** The daemon serves the pinned version: `MinAPIVersion <= 1.44 <= ApiVersion`. */
export function dockerEngineApiVersionSupported(version: unknown): boolean {
  if (typeof version !== "object" || version === null) return false
  const record = version as Record<string, unknown>
  const highest = apiVersion(record["ApiVersion"])
  const lowest = apiVersion(record["MinAPIVersion"])
  const pinned = apiVersion(DOCKER_ENGINE_API_VERSION)
  return (
    highest !== null &&
    lowest !== null &&
    pinned !== null &&
    compareApiVersions(lowest, pinned) <= 0 &&
    compareApiVersions(pinned, highest) <= 0
  )
}

function apiVersion(value: unknown): readonly [number, number] | null {
  const match = typeof value === "string" ? /^([0-9]{1,4})\.([0-9]{1,4})$/u.exec(value) : null
  return match === null ? null : [Number(match[1]), Number(match[2])]
}

function compareApiVersions(
  left: readonly [number, number],
  right: readonly [number, number],
): number {
  return left[0] - right[0] || left[1] - right[1]
}

function sameList(values: readonly string[], expected: readonly string[]): boolean {
  return (
    Array.isArray(values) &&
    values.length === expected.length &&
    values.every((value, index) => value === expected[index])
  )
}

function validMount(mount: DockerEngineVolumeMount): boolean {
  return (
    RESOURCE_NAME.test(mount.source) &&
    typeof mount.target === "string" &&
    mount.target.startsWith("/") &&
    posix.normalize(mount.target) === mount.target &&
    mount.target !== "/" &&
    !mount.target.includes(",") &&
    typeof mount.readOnly === "boolean"
  )
}

function stringList(values: readonly string[], minimum: number): boolean {
  return (
    Array.isArray(values) &&
    values.length >= minimum &&
    values.every((value) => typeof value === "string" && !value.includes("\0"))
  )
}

function stringRecord(
  values: Readonly<Record<string, string>>,
  valid: (key: string, value: string) => boolean,
): boolean {
  return (
    typeof values === "object" &&
    values !== null &&
    Object.entries(values).every(
      ([key, value]) =>
        typeof value === "string" &&
        valid(key, value) &&
        !key.includes("\0") &&
        !value.includes("\0"),
    )
  )
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

function refused(code: DockerEngineRefusalCode): DockerEngineRefused {
  return { kind: "refused", code }
}
