import type { Stats } from "node:fs"
import { lstat, readlink } from "node:fs/promises"
import { Agent, type ClientRequestArgs, request as httpRequest } from "node:http"
import { connect } from "node:net"
import { posix } from "node:path"
import type { Duplex } from "node:stream"

import { exactUtf8, parseUtf8Json } from "../content-addressing/exact-utf8.js"
import {
  type DockerDaemonSession,
  observeDockerDaemonEngineId,
  readDockerContextEndpoint,
} from "./docker-cli.js"
import {
  DOCKER_ENGINE_API_PREFIX,
  type DockerEngineContainerSpec,
  type DockerEngineRefusalCode,
  type DockerEngineRefused,
  type DockerEngineSocketPathEntry,
  type DockerEngineSocketPathPlace,
  type DockerEngineUnavailable,
  type DockerEngineUnavailableCode,
  dockerEngineApiVersionSupported,
  dockerEngineContainerId,
  dockerEngineContainerPath,
  dockerEngineCreateRequest,
  dockerEngineSocketPathEntryTrusted,
  parseDockerEngineEndpoint,
} from "./docker-engine-contracts.js"

/**
 * The local Docker Engine HTTP API over the validated `unix://` socket of the bound session's own
 * context: the one transport that may carry a container environment value (a provider key). The key
 * is only in the in-memory create body; operations that carry no key stay on the Docker CLI.
 *
 * Every operation resolves the socket's real path through entries only root or this user can
 * replace, then sends its engine-ID check, its action and the engine-ID recheck over one
 * connection: a socket renamed over the path after the first check cannot receive the key, since
 * the key-bearing request never opens a second connection. An engine ID is no secret, so the
 * identity rests on that path and connection, not on the ID. What stays outside this boundary: root
 * and this user (who can replace the socket or attach to the daemon), members of a group that may
 * write a root-owned directory on the path, and a daemon that hands its connection to another
 * process.
 *
 * Nothing here logs, persists or returns a request body or an Engine response body for a failure:
 * a malformed `Env` entry makes the Engine echo its value (measured 2026-11-18, Engine 29.9.2), so
 * every failure maps to a fixed code, and an unsuccessful response is drained unread.
 *
 * Memory hygiene is limited by JavaScript: the body buffer is zero-filled once the request settles,
 * but the caller's value string and the serialized JSON text are immutable strings that only the
 * garbage collector reclaims. The trust boundary is the local Docker administrator: whoever can use
 * the socket can read a created container's environment with `docker inspect`.
 */

export type DockerEngineConnection = Readonly<{
  session: DockerDaemonSession
  /** The socket's real path, the one every operation connects to. */
  socketPath: string
}>

export type DockerEngineOpenResult =
  | Readonly<{ kind: "ready"; connection: DockerEngineConnection }>
  | DockerEngineRefused
  | DockerEngineUnavailable

/** This flag means the credential-bearing request may have reached Docker. */
type DockerEngineCreateFailure = (DockerEngineRefused | DockerEngineUnavailable) &
  Readonly<{ outcomeUnconfirmed?: true }>

export type DockerEngineCreateResult =
  | Readonly<{ kind: "created"; id: string }>
  /** The name is taken; its owner decides by inspecting it through the CLI. */
  | Readonly<{ kind: "name_conflict" }>
  | DockerEngineCreateFailure

export type DockerEngineStartResult =
  | Readonly<{ kind: "started" }>
  | DockerEngineRefused
  | DockerEngineUnavailable

export type DockerEngineLimits = Readonly<{ timeoutMs: number; signal?: AbortSignal }>

/** `/info` on Docker Desktop is a few KiB; nothing the adapter reads approaches this. */
const RESPONSE_LIMIT = 1024 * 1024
/** Linux `MAXSYMLINKS`; macOS allows 32. */
const SYMLINK_HOPS = 40
const opened = new WeakSet<DockerEngineConnection>()

/**
 * Resolve, validate and identify the session's selected Engine before any key exists in a request:
 * a `unix://` endpoint, a trusted socket path, the pinned API version and the bound engine ID.
 * A remote or unsupported context is refused here, before the caller records any intent.
 */
export async function openDockerEngineConnection(
  input: Readonly<{ session: DockerDaemonSession }> & DockerEngineLimits,
): Promise<DockerEngineOpenResult> {
  const host = await readDockerContextEndpoint(input)
  if (host === "aborted") return unavailable("ABORTED")
  if (host === null) return unavailable("DOCKER_CONTEXT_UNAVAILABLE")
  const endpoint = parseDockerEngineEndpoint(host)
  if (endpoint.kind === "refused") return endpoint
  const socketPath = await trustedSocketPath(endpoint.path)
  if (socketPath === null) return refused("DOCKER_ENGINE_SOCKET_UNTRUSTED")
  return withPinnedConnection(socketPath, async (engine) => {
    const ping = await engineRequest(engine, "GET", "/_ping", undefined, input)
    if (ping.kind !== "response") return ping
    if (ping.status !== 200 || ping.body === null || exactUtf8(ping.body) !== "OK")
      return unavailable("DOCKER_ENGINE_RESPONSE_INVALID")
    const version = await engineJson(engine, "/version", input)
    if (version.kind !== "json") return version
    if (!dockerEngineApiVersionSupported(version.value))
      return refused("DOCKER_ENGINE_API_VERSION_UNSUPPORTED")
    const identity = await confirmEngine(input.session, engine, input)
    if (identity !== null) return identity
    const connection = Object.freeze({ session: input.session, socketPath })
    opened.add(connection)
    return { kind: "ready", connection }
  })
}

/**
 * Create one container whose environment holds `spec.environment`. The spec is refused before any
 * request when a field is malformed; then the socket path and engine ID are rechecked, and the
 * create goes over the connection that rechecked them.
 */
export async function createDockerEngineContainer(
  connection: DockerEngineConnection,
  spec: DockerEngineContainerSpec,
  limits: DockerEngineLimits,
): Promise<DockerEngineCreateResult> {
  if (!opened.has(connection)) return refused("DOCKER_ENGINE_CONNECTION_UNKNOWN")
  const create = dockerEngineCreateRequest(spec)
  if (create.kind === "refused") return create
  try {
    return await checkedAction(
      connection,
      limits,
      async (engine) => {
        if (limits.signal?.aborted) return unavailable("ABORTED")
        const response = await engineRequest(engine, "POST", create.path, create.body, limits)
        if (response.kind !== "response")
          return response.code === "DOCKER_ENGINE_CONNECTION_LOST"
            ? response
            : unconfirmedCreate(response)
        return (): DockerEngineCreateResult => {
          if (response.status === 409) return { kind: "name_conflict" }
          if (response.status === 404) return refused("DOCKER_ENGINE_IMAGE_MISSING")
          if (response.status !== 201) {
            const failure = statusFailure(response.status)
            return failure.kind === "refused" ? failure : unconfirmedCreate(failure)
          }
          const id = dockerEngineContainerId(parseJson(response.body)?.["Id"])
          return id === null
            ? unconfirmedCreate(unavailable("DOCKER_ENGINE_RESPONSE_INVALID"))
            : { kind: "created", id }
        }
      },
      unconfirmedCreate,
    )
  } finally {
    create.body.fill(0)
  }
}

/** Start a created container; the start request carries no key. */
export async function startDockerEngineContainer(
  connection: DockerEngineConnection,
  id: string,
  limits: DockerEngineLimits,
): Promise<DockerEngineStartResult> {
  if (!opened.has(connection)) return refused("DOCKER_ENGINE_CONNECTION_UNKNOWN")
  const path = dockerEngineContainerPath(id, "start")
  if (path === null) return refused("DOCKER_ENGINE_SPEC_INVALID")
  return checkedAction(connection, limits, async (engine) => {
    const response = await engineRequest(engine, "POST", path, undefined, limits)
    if (response.kind !== "response") return response
    return (): DockerEngineStartResult => {
      if (response.status === 204) return { kind: "started" }
      if (response.status === 304) return refused("DOCKER_ENGINE_ALREADY_STARTED")
      if (response.status === 404) return refused("DOCKER_ENGINE_CONTAINER_MISSING")
      return statusFailure(response.status)
    }
  })
}

/**
 * The socket path recheck, then the engine ID, the action and the engine ID again on one pinned
 * connection. The action's answer counts only after the second ID matches. Unlike a CLI call, the
 * second ID read is not retried: a retry would need a new connection, which could reach another
 * peer, so an unreadable ID rejects the answer without poisoning the session. That answer is then
 * `DOCKER_ENGINE_OUTCOME_UNCONFIRMED`: the action may have happened (a create may have left a
 * container holding the key), so the caller looks it up by name before anything else.
 */
async function checkedAction<T>(
  connection: DockerEngineConnection,
  limits: DockerEngineLimits,
  action: (engine: PinnedAgent) => Promise<DockerEngineUnavailable | (() => T)>,
  unconfirmed: (
    failure: DockerEngineRefused | DockerEngineUnavailable,
  ) => DockerEngineRefused | DockerEngineUnavailable = (failure) => failure,
): Promise<T | DockerEngineRefused | DockerEngineUnavailable> {
  if ((await trustedSocketPath(connection.socketPath)) !== connection.socketPath)
    return refused("DOCKER_ENGINE_SOCKET_UNTRUSTED")
  return withPinnedConnection(connection.socketPath, async (engine) => {
    const before = await confirmEngine(connection.session, engine, limits)
    if (before !== null) return before
    const answer = await action(engine)
    if (typeof answer !== "function") return answer
    const after = await confirmEngine(connection.session, engine, limits)
    if (after === null) return answer()
    return unconfirmed(
      after.kind === "refused" ? after : unavailable("DOCKER_ENGINE_OUTCOME_UNCONFIRMED"),
    )
  })
}

function unconfirmedCreate<T extends DockerEngineRefused | DockerEngineUnavailable>(
  failure: T,
): T & Readonly<{ outcomeUnconfirmed: true }> {
  return { ...failure, outcomeUnconfirmed: true }
}

/**
 * The real path of a socket that only root or this user can replace, or null. The walk resolves
 * each symbolic link itself, judging every entry it passes by `dockerEngineSocketPathEntryTrusted`;
 * then every ancestor of the resolved real path is judged again without the link-directory
 * exception, since those are the directories the connect actually traverses.
 */
async function trustedSocketPath(path: string): Promise<string | null> {
  const euid = process.geteuid?.()
  if (euid === undefined) return null
  const trusted = async (entry: string, place: DockerEngineSocketPathPlace) =>
    dockerEngineSocketPathEntryTrusted(pathEntry(await lstat(entry)), euid, place)
  try {
    if (!(await trusted("/", "link_directory"))) return null
    let directory = "/"
    const pending = components(path)
    let hops = 0
    while (pending.length > 0) {
      const name = pending.shift() as string
      if (name === "..") {
        directory = posix.dirname(directory)
        continue
      }
      const entry = posix.join(directory, name)
      const stat = await lstat(entry)
      if (stat.isSymbolicLink()) {
        hops += 1
        if (
          hops > SYMLINK_HOPS ||
          !dockerEngineSocketPathEntryTrusted(pathEntry(stat), euid, "link")
        )
          return null
        const target = await readlink(entry)
        if (target.startsWith("/")) directory = "/"
        pending.unshift(...components(target))
        continue
      }
      if (pending.length === 0) {
        if (!dockerEngineSocketPathEntryTrusted(pathEntry(stat), euid, "socket")) return null
        for (let ancestor = posix.dirname(entry); ; ancestor = posix.dirname(ancestor)) {
          if (!(await trusted(ancestor, "real_directory"))) return null
          if (ancestor === "/") return entry
        }
      }
      if (!dockerEngineSocketPathEntryTrusted(pathEntry(stat), euid, "link_directory")) return null
      directory = entry
    }
    return null
  } catch {
    return null
  }
}

function pathEntry(stat: Stats): DockerEngineSocketPathEntry {
  return {
    kind: stat.isDirectory()
      ? "directory"
      : stat.isSymbolicLink()
        ? "symlink"
        : stat.isSocket()
          ? "socket"
          : "other",
    uid: stat.uid,
    mode: stat.mode,
  }
}

function components(path: string): string[] {
  return path.split("/").filter((name) => name !== "" && name !== ".")
}

/**
 * An agent that opens one connection to the socket and never another: once that connection ends,
 * every later request fails before it is written anywhere.
 */
class PinnedAgent extends Agent {
  #connections = 0

  constructor(private readonly socketPath: string) {
    super({ keepAlive: true, maxSockets: 1, maxTotalSockets: 1, maxFreeSockets: 1 })
  }

  get lost(): boolean {
    return this.#connections > 1
  }

  override createConnection(
    _options: ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    this.#connections += 1
    if (this.#connections === 1) return connect(this.socketPath)
    // Node's agent ignores the stream argument of an error callback.
    callback?.(new Error("DOCKER_ENGINE_CONNECTION_LOST"), undefined as unknown as Duplex)
    return undefined
  }
}

async function withPinnedConnection<T>(
  socketPath: string,
  use: (engine: PinnedAgent) => Promise<T>,
): Promise<T> {
  const engine = new PinnedAgent(socketPath)
  try {
    return await use(engine)
  } finally {
    engine.destroy()
  }
}

/** The socket's `/info` ID, judged by the CLI session's binding owner. */
async function confirmEngine(
  session: DockerDaemonSession,
  engine: PinnedAgent,
  limits: DockerEngineLimits,
): Promise<DockerEngineRefused | DockerEngineUnavailable | null> {
  const info = await engineJson(engine, `${DOCKER_ENGINE_API_PREFIX}/info`, limits)
  if (info.kind === "unavailable" && info.code === "ABORTED") return info
  const observed = observeDockerDaemonEngineId(
    session,
    info.kind === "json" ? info.value["ID"] : undefined,
  )
  if (observed === "matched") return null
  return observed === "mismatched"
    ? refused("DOCKER_DAEMON_BINDING_MISMATCH")
    : unavailable("DOCKER_DAEMON_BINDING_UNAVAILABLE")
}

async function engineJson(
  engine: PinnedAgent,
  path: string,
  limits: DockerEngineLimits,
): Promise<Readonly<{ kind: "json"; value: Record<string, unknown> }> | DockerEngineUnavailable> {
  const response = await engineRequest(engine, "GET", path, undefined, limits)
  if (response.kind !== "response") return response
  const value = response.status === 200 ? parseJson(response.body) : null
  return value === null ? unavailable("DOCKER_ENGINE_RESPONSE_INVALID") : { kind: "json", value }
}

type EngineResponse = Readonly<{ kind: "response"; status: number; body: Buffer | null }>

/**
 * One request on the pinned connection, with a deadline. A 2xx body is read up to the limit; any
 * other body is drained unread, which keeps the connection for the engine-ID recheck. No error text
 * leaves this function. A failure before the request was written says whether the pinned
 * connection had ended (nothing sent) or none opened; one after it leaves the outcome unknown.
 */
function engineRequest(
  engine: PinnedAgent,
  method: "GET" | "POST",
  path: string,
  body: Buffer | undefined,
  limits: DockerEngineLimits,
): Promise<EngineResponse | DockerEngineUnavailable> {
  if (limits.signal?.aborted) return Promise.resolve(unavailable("ABORTED"))
  return new Promise((resolve) => {
    let settled = false
    let sent = false
    const finish = (result: EngineResponse | DockerEngineUnavailable): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      limits.signal?.removeEventListener("abort", abort)
      resolve(result)
    }
    const stop = (code: DockerEngineUnavailableCode): void => {
      finish(unavailable(code))
      request.destroy()
    }
    const request = httpRequest(
      {
        agent: engine,
        method,
        path,
        headers:
          body === undefined
            ? {}
            : { "Content-Type": "application/json", "Content-Length": body.byteLength },
      },
      (response) => {
        const status = response.statusCode ?? 0
        const keep = status >= 200 && status <= 299
        const chunks: Buffer[] = []
        let bytes = 0
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.byteLength
          if (bytes > RESPONSE_LIMIT) stop("DOCKER_ENGINE_RESPONSE_INVALID")
          else if (keep) chunks.push(chunk)
        })
        response.on("end", () =>
          finish({ kind: "response", status, body: keep ? Buffer.concat(chunks, bytes) : null }),
        )
        response.on("error", () => finish(unavailable("DOCKER_ENGINE_RESPONSE_INVALID")))
      },
    )
    const abort = (): void => stop("ABORTED")
    const timer = setTimeout(() => stop("DOCKER_ENGINE_TIMEOUT"), limits.timeoutMs)
    request.on("finish", () => {
      sent = true
    })
    request.on("error", () =>
      finish(
        unavailable(
          engine.lost
            ? "DOCKER_ENGINE_CONNECTION_LOST"
            : sent
              ? "DOCKER_ENGINE_RESPONSE_INVALID"
              : "DOCKER_ENGINE_UNREACHABLE",
        ),
      ),
    )
    limits.signal?.addEventListener("abort", abort, { once: true })
    request.end(body)
  })
}

function parseJson(body: Buffer | null): Record<string, unknown> | null {
  if (body === null) return null
  try {
    const value = parseUtf8Json(body)
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** The one status mapping for an action's unexpected answer. */
function statusFailure(status: number): DockerEngineRefused | DockerEngineUnavailable {
  return status >= 500
    ? unavailable("DOCKER_ENGINE_SERVER_ERROR")
    : status >= 400
      ? refused("DOCKER_ENGINE_REQUEST_REJECTED")
      : unavailable("DOCKER_ENGINE_RESPONSE_INVALID")
}

function refused(code: DockerEngineRefusalCode): DockerEngineRefused {
  return { kind: "refused", code }
}

function unavailable(code: DockerEngineUnavailableCode): DockerEngineUnavailable {
  return { kind: "unavailable", code }
}
