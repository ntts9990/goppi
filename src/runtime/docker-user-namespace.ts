import { runDockerCli } from "./docker-cli.js"

/**
 * Which user namespace a Docker daemon runs its containers in, and so which container user acts as
 * a given host user on a bind-mounted host directory.
 *
 * - `host`: a rootful daemon. Container uid N is host uid N, so a candidate that must own a host
 *   workspace runs as that host user's own uid:gid.
 * - `rootless`: a rootless daemon (`docker info` SecurityOptions holds `name=rootless`). It maps
 *   container uid/gid 0 to the user that runs the daemon and every other container ID to a
 *   subordinate ID, so container uid 1000 is not host uid 1000. A candidate that must own a host
 *   workspace runs as container 0:0, which is the host user and holds no host privilege beyond it.
 *   Its other confinement (dropped capabilities, no-new-privileges, read-only root, limits) stays.
 *
 * A request records `user_namespace: "rootless"` only for the second case; a request without it is
 * the rootful form, byte for byte as before. Executors refuse a request whose namespace is not the
 * daemon's, so container root is never asked of a rootful daemon.
 */
export type DockerUserNamespace = "host" | "rootless"

export type DockerUserIds = Readonly<{ uid: number; gid: number }>

/** `docker info` SecurityOptions entries look like `name=rootless` or `name=seccomp,profile=x`. */
export function dockerUserNamespaceFromSecurityOptions(value: unknown): DockerUserNamespace | null {
  if (!Array.isArray(value) || value.length > 64) return null
  let rootless = false
  for (const option of value) {
    if (typeof option !== "string" || option.length > 1_024) return null
    if (option.split(",").includes("name=rootless")) rootless = true
  }
  return rootless ? "rootless" : "host"
}

/**
 * Reads the daemon's namespace through the same CLI owner as every other call, so inside a daemon
 * session the answer is from the pinned daemon. Null means Docker gave no readable answer.
 */
export async function readDockerUserNamespace(
  input: Readonly<{ executable: string; timeoutMs: number; signal?: AbortSignal }>,
): Promise<DockerUserNamespace | "aborted" | null> {
  const result = await runDockerCli({
    executable: input.executable,
    argv: ["info", "--format", "{{json .SecurityOptions}}"],
    timeoutMs: input.timeoutMs,
    outputLimitBytes: 16 * 1024,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  if (result.kind === "aborted") return "aborted"
  if (result.kind !== "completed" || result.exitCode !== 0) return null
  const text = result.stdout.exactText()
  if (text === null) return null
  try {
    return dockerUserNamespaceFromSecurityOptions(JSON.parse(text.trim()) as unknown)
  } catch {
    return null
  }
}

/** The `user_namespace` field a request carries for this namespace; absent for a rootful daemon. */
export function dockerUserNamespaceField(
  namespace: DockerUserNamespace,
): Readonly<{ user_namespace?: "rootless" }> {
  return namespace === "rootless" ? { user_namespace: "rootless" } : {}
}

/** The namespace a request names: `rootless` only when it carries the field. */
export function requestDockerUserNamespace(
  request: Readonly<{ user_namespace?: "rootless" }>,
): DockerUserNamespace {
  return request.user_namespace === "rootless" ? "rootless" : "host"
}

/** The container user that acts as host user `user` on a host directory it owns. */
export function dockerContainerUser(
  user: DockerUserIds,
  namespace: DockerUserNamespace,
): DockerUserIds {
  return namespace === "rootless" ? { uid: 0, gid: 0 } : { uid: user.uid, gid: user.gid }
}

/** `uid:gid` as `--user` takes it and as `docker inspect` reports `Config.User`. */
export function dockerContainerUserText(
  user: DockerUserIds,
  namespace: DockerUserNamespace,
): string {
  const ids = dockerContainerUser(user, namespace)
  return `${ids.uid}:${ids.gid}`
}

/**
 * Whether this process may hand a host directory it owns to a candidate as `user` on a daemon in
 * `namespace`: `user` must be this process's effective uid with a nonzero group. Rootful, that group
 * may be any group this process holds; rootless, container gid 0 is the effective gid alone, so the
 * group must be that one.
 */
export function dockerHostUserSupported(
  user: DockerUserIds,
  namespace: DockerUserNamespace,
): boolean {
  const egid = process.getegid?.()
  const groups = namespace === "rootless" ? [egid] : [egid, ...(process.getgroups?.() ?? [])]
  return (
    user.uid >= 1 && user.uid === process.geteuid?.() && user.gid >= 1 && groups.includes(user.gid)
  )
}

/**
 * The executor's guard before it reserves a request: a rootless-form request is admitted only when
 * the daemon reports rootless and the request's user is this process's user with its effective
 * group, so container root is never asked of a rootful daemon. A rootful-form request is admitted
 * without a Docker call, so its owner makes exactly the calls it made before.
 */
export async function admitDockerUserNamespace(
  input: Readonly<{
    executable: string
    request: Readonly<{ user_namespace?: "rootless" }>
    user: DockerUserIds
    timeoutMs: number
    signal?: AbortSignal
  }>,
): Promise<"admitted" | "aborted" | "unavailable" | "mismatch"> {
  if (requestDockerUserNamespace(input.request) === "host") return "admitted"
  const namespace = await readDockerUserNamespace({
    executable: input.executable,
    timeoutMs: input.timeoutMs,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  if (namespace === "aborted") return "aborted"
  if (namespace === null) return "unavailable"
  return namespace === "rootless" && dockerHostUserSupported(input.user, namespace)
    ? "admitted"
    : "mismatch"
}

/**
 * The host ID that container ID `id` lands on under a `/proc/<pid>/uid_map` or `gid_map` text
 * (`<inside> <outside> <count>` per line). A rootful daemon's map is the identity, so `id` itself;
 * a rootless one maps 0 to the daemon's user and the rest to subordinate IDs. Kernel views outside
 * the container (such as a tmpfs `uid=` mount option in `/proc/mounts`) report this host ID.
 */
export function hostIdForContainerId(map: string, id: number): number | null {
  for (const line of map.split("\n")) {
    const fields = line.trim().split(/\s+/u)
    if (fields.length !== 3) continue
    const [inside, outside, count] = fields.map(Number) as [number, number, number]
    if (![inside, outside, count].every(Number.isSafeInteger)) return null
    if (id >= inside && id < inside + count) return outside + (id - inside)
  }
  return null
}
