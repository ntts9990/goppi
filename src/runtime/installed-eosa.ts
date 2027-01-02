import { spawn } from "node:child_process"
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs"
import { userInfo } from "node:os"
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from "node:path"

import { type CapturedOutput, CapturedStream, NO_OUTPUT } from "./captured-stream.js"

/** The owner that Linux shows in a user namespace for each owner that the namespace does not map. */
const OVERFLOW_UID = 65_534

/** What the search and the child read from the host. Nothing else of the environment is used. */
export type EosaHost = Readonly<{
  /** `PATH` and `HOME` of the person who runs Goppi. */
  path: string | undefined
  home: string | undefined
  /** The directory Goppi was started in. */
  workingDirectory: string
  /** More directories whose programs must not run, such as the project root. */
  untrustedDirectories?: readonly string[]
  /** @internal The home directory of the account, which `HOME` does not change. For tests. */
  accountHome?: string
}>

export type EosaLocation =
  | Readonly<{ kind: "found"; executable: string }>
  | Readonly<{ kind: "not_found" }>
  /** An `eosa` is there, but only in places another person or a project can write. */
  | Readonly<{ kind: "not_trusted"; path: string; writablePath?: string }>

/**
 * Finds the installed `eosa`: the absolute `PATH` entries in order, then `.local/bin` in the home
 * directory, where uv and pipx put it before the person has updated `PATH`.
 *
 * It never takes a program from the working directory, the repositories around it, a named untrusted
 * directory or a `node_modules` (npm and npx put `node_modules/.bin` in front of `PATH`), and none
 * that another user can replace. The file and each link on the way to it must pass. A link to a
 * program with another name is passed over: it is a tool manager's shim, which must be started by
 * the link's name. A refused candidate does not end the search. Not covered: a program that the same user installed, or a
 * change between this check and the start. Neither can be told from the real eosa.
 */
export function findInstalledEosa(host: EosaHost): EosaLocation {
  const home = host.home !== undefined && isAbsolute(host.home) ? host.home : undefined
  const refusedRoots = untrustedRoots(host)
  const directories = [
    ...(host.path ?? "").split(delimiter).filter((entry) => isAbsolute(entry)),
    ...(home === undefined ? [] : [join(home, ".local", "bin")]),
  ]
  let refused: string | undefined
  let refusedWritablePath: string | undefined
  for (const directory of directories) {
    const candidate = join(directory, "eosa")
    let executable: string
    let links: readonly string[]
    try {
      executable = realpathSync.native(candidate)
      if (basename(executable) !== "eosa" || !statSync(executable).isFile()) continue
      accessSync(executable, constants.X_OK)
      links = linksOnTheWay(candidate)
    } catch {
      continue
    }
    const paths = [...links, executable]
    const inUntrustedPlace = paths.some(
      (path) =>
        path.split(sep).includes("node_modules") ||
        refusedRoots.some((root) => contains(root, path)),
    )
    let writablePath: string | undefined
    let ownershipTrusted = !inUntrustedPlace
    if (ownershipTrusted) {
      for (const path of paths) {
        const problem = replaceabilityProblem(path)
        if (problem.kind !== "ok") {
          ownershipTrusted = false
          if (problem.kind === "world_writable") writablePath ??= problem.path
          break
        }
      }
    }
    if (ownershipTrusted) return { kind: "found", executable }
    if (refused === undefined) {
      refused = candidate
      refusedWritablePath = writablePath
    }
  }
  return refused === undefined
    ? { kind: "not_found" }
    : {
        kind: "not_trusted",
        path: refused,
        ...(refusedWritablePath === undefined ? {} : { writablePath: refusedWritablePath }),
      }
}

/** Where each link is that the system follows from this path to its file, with a real parent. */
function linksOnTheWay(path: string): readonly string[] {
  const links: string[] = []
  const pending = path.split(sep)
  let at: string = sep
  for (let name = pending.shift(); name !== undefined; name = pending.shift()) {
    const next = join(at, name)
    if (name === "" || name === "." || name === ".." || !lstatSync(next).isSymbolicLink()) {
      at = next
      continue
    }
    links.push(join(realpathSync.native(at), name))
    const target = readlinkSync(next)
    if (isAbsolute(target)) at = sep
    pending.unshift(...target.split(sep))
  }
  return links
}

/**
 * The working directory with the repositories around it, and the caller's directories. A root that
 * holds the account's home directory is not a project: it would also refuse the place of uv. There,
 * only an `eosa` directly in the root is refused. `HOME` does not decide this, because a project's
 * tools can set it to a directory in the project.
 */
function untrustedRoots(host: EosaHost): readonly Readonly<{ path: string; deep: boolean }>[] {
  const working = canonical(host.workingDirectory)
  const roots = [working, ...(host.untrustedDirectories ?? []).map(canonical)]
  for (let at = working; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) roots.push(at)
    if (dirname(at) === at) break
  }
  const accountHome = host.accountHome ?? homeOfAccount()
  const homeDirectory = accountHome === undefined ? undefined : canonical(accountHome)
  return roots.map((path) => ({
    path,
    deep: homeDirectory === undefined || !isInside(path, homeDirectory),
  }))
}

function contains(root: Readonly<{ path: string; deep: boolean }>, path: string): boolean {
  return root.deep ? isInside(root.path, path) : path === join(root.path, "eosa")
}

/** Undefined for a user ID without an account, as containers can have. */
function homeOfAccount(): string | undefined {
  try {
    return userInfo().homedir
  } catch {
    return undefined
  }
}

function isInside(root: string, path: string): boolean {
  const between = relative(root, path)
  return between === "" || (between !== ".." && !between.startsWith(`..${sep}`))
}

function canonical(path: string): string {
  try {
    // The native call also gives the real upper and lower case on macOS.
    return realpathSync.native(path)
  } catch {
    return path
  }
}

/**
 * The file and each directory above it belong to this user or root, and not everyone can write
 * them. A directory with the sticky bit, such as `/tmp`, keeps others from replacing an entry they
 * do not own. A group may write: on Ubuntu a person's own group can write the place of uv.
 */
function replaceabilityProblem(
  path: string,
):
  | Readonly<{ kind: "ok" }>
  | Readonly<{ kind: "world_writable"; path: string }>
  | Readonly<{ kind: "other" }> {
  const user = process.getuid?.()
  if (user === undefined) return { kind: "other" }
  const owners = new Set([user, 0])
  try {
    // In a Linux user namespace, as sandboxes use, host owners show as the overflow ID, `/` too.
    if (statSync("/").uid === OVERFLOW_UID) owners.add(OVERFLOW_UID)
    for (let at = path; ; at = dirname(at)) {
      const entry = at === path ? lstatSync(at) : statSync(at)
      const { uid, mode } = entry
      // The mode of a link says nothing on Linux. The file that it links to is checked itself.
      const othersCanWrite =
        !entry.isSymbolicLink() && (mode & 0o002) !== 0 && (at === path || (mode & 0o1000) === 0)
      if (!owners.has(uid)) return { kind: "other" }
      if (othersCanWrite) return { kind: "world_writable", path: at }
      if (dirname(at) === at) return { kind: "ok" }
    }
  } catch {
    return { kind: "other" }
  }
}

export type EosaProcessRequest = Readonly<{
  /** From `findInstalledEosa`. */
  executable: string
  argv: readonly string[]
  home: string | undefined
  timeoutMs: number
  /** Of stdout and stderr together. */
  outputLimitBytes: number
  /**
   * The caller must abort this when Goppi gets SIGINT, SIGTERM or SIGHUP. eosa has its own process
   * group, so Ctrl-C and terminal hangup do not reach it.
   */
  signal: AbortSignal
}>

export type EosaProcessResult = CapturedOutput &
  (
    | Readonly<{ kind: "completed"; exitCode: number }>
    | Readonly<{ kind: "signaled"; signal: string }>
    | Readonly<{ kind: "timeout" | "aborted" | "output_limit" }>
    | Readonly<{ kind: "spawn_error"; code: string }>
  )

/**
 * Runs eosa once with no shell and no stdin, in `/`. The child gets a fixed environment and `HOME`,
 * so no provider key, proxy or `PYTHONPATH` of the person reaches it: a `PYTHONPATH` can replace
 * eosa's own code. The Docker owner is not reused, because it passes the host's `PATH` and Docker
 * settings and reports a signal as an exit code. When the run is stopped, its whole process group
 * ends.
 */
export function runInstalledEosa(request: EosaProcessRequest): Promise<EosaProcessResult> {
  if (request.signal.aborted) return Promise.resolve({ kind: "aborted", ...NO_OUTPUT })
  return new Promise((resolve) => {
    let child: ReturnType<typeof start>
    try {
      child = start(request)
    } catch (cause) {
      return resolve({ kind: "spawn_error", code: errorCode(cause), ...NO_OUTPUT })
    }
    child.on("error", (cause) => {
      if (child.pid === undefined)
        resolve({ kind: "spawn_error", code: errorCode(cause), ...NO_OUTPUT })
    })
    // Not started: the error follows. Without a free file handle, there are no streams either.
    if (child.pid === undefined) return
    const group = child.pid
    const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] }
    let bytes = 0
    let stopped: "timeout" | "aborted" | "output_limit" | undefined
    const stop = (reason: NonNullable<typeof stopped>): void => {
      if (stopped !== undefined) return
      stopped = reason
      try {
        process.kill(-group, "SIGKILL")
      } catch {
        child.kill("SIGKILL")
      }
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const abort = (): void => stop("aborted")
    const timer = setTimeout(() => stop("timeout"), request.timeoutMs)
    const finish = (result: EosaProcessResult): void => {
      clearTimeout(timer)
      request.signal.removeEventListener("abort", abort)
      resolve(result)
    }
    for (const channel of ["stdout", "stderr"] as const)
      child[channel].on("data", (chunk: Buffer) => {
        if (stopped !== undefined) return
        bytes += chunk.byteLength
        if (bytes > request.outputLimitBytes) stop("output_limit")
        else chunks[channel].push(chunk)
      })
    child.on("close", (exitCode, signal) => {
      if (stopped !== undefined) return finish({ kind: stopped, ...NO_OUTPUT })
      const output = {
        stdout: CapturedStream.of(Buffer.concat(chunks.stdout)),
        stderr: CapturedStream.of(Buffer.concat(chunks.stderr)),
      }
      if (exitCode === null) finish({ kind: "signaled", signal: signal ?? "UNKNOWN", ...output })
      else finish({ kind: "completed", exitCode, ...output })
    })
    request.signal.addEventListener("abort", abort, { once: true })
  })
}

function start(request: EosaProcessRequest) {
  return spawn(request.executable, [...request.argv], {
    cwd: "/",
    env: eosaEnvironment(request.home),
    shell: false,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
}

function errorCode(cause: unknown): string {
  const code = cause instanceof Error ? Reflect.get(cause, "code") : undefined
  return typeof code === "string" ? code : "EOSA_SPAWN_FAILED"
}

function eosaEnvironment(home: string | undefined): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    LANG: "C",
    LC_ALL: "C",
    PYTHONUTF8: "1",
    // Python then adds neither the script's directory nor the working directory to its imports.
    PYTHONSAFEPATH: "1",
    ...(home === undefined ? {} : { HOME: home }),
  }
}
