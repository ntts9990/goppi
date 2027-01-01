// Starts a coding CLI with only the environment that it needs, and ends all of its processes.
import { spawn } from "node:child_process"
import { once } from "node:events"
import { accessSync, constants, mkdirSync, realpathSync, statSync } from "node:fs"
import { delimiter, isAbsolute, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import { ExampleError, execute, pickEnvironment } from "./support.mjs"

const OUTPUT_MAX_LENGTH = 64 * 1024 * 1024
/** The time between the request to stop and the forced end. */
const GRACE_MS = 5_000
const WATCH_MS = 1_000

/**
 * A new environment. It has no variable that this function does not name.
 * - `savedSignIn`: without it, the CLI gets an empty home, so it cannot find a saved sign-in.
 * - `key`: the API key, or undefined.
 * - `hidden`: directories that no value may name.
 */
export function cliEnvironment({ cli, savedSignIn, key, workspace, scratch, hidden }) {
  const temporary = join(scratch, "tmp")
  const home = join(scratch, "home")
  const state = join(home, "state")
  for (const directory of [temporary, home, state])
    mkdirSync(directory, { recursive: true, mode: 0o700 })
  return {
    ...pickEnvironment(["LANG", "LC_ALL", "LC_CTYPE"]),
    PATH: (process.env.PATH ?? "")
      .split(delimiter)
      .filter((entry) => isAbsolute(entry) && !namesOne(hidden, entry, realPath(entry)))
      .join(delimiter),
    PWD: workspace,
    TMPDIR: temporary,
    ...cli.environment,
    ...(savedSignIn
      ? pickEnvironment(["HOME", "USER", "LOGNAME", cli.stateVariable])
      : { HOME: home, [cli.stateVariable]: state }),
    ...(key === undefined ? {} : { [cli.keyVariable]: key }),
  }
}

/** Refuses a start that would show the CLI where the plan or the harness repository is. */
export function requireHidden(hidden, env, argv) {
  for (const [name, value] of Object.entries(env))
    if (namesOne(hidden, value))
      throw new ExampleError(
        `The variable ${name} would show the CLI the Goppi project or the harness repository. Nothing was started. Move them to another directory, or change the variable.`,
      )
  if (namesOne(hidden, ...argv))
    throw new ExampleError(
      "An argument would show the CLI the Goppi project or the harness repository. Nothing was started.",
    )
}

export function realPath(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * The real path of a program that the commands of the CLI may also read. It must be one file that you
 * can execute, outside the `hidden` directories. A link to another place is no way around this.
 */
export function requireProgram(path, hidden) {
  const program = realPath(path)
  if (namesOne(hidden, path, program))
    throw new ExampleError(
      `The program is in the Goppi project or in the harness repository: ${path}\nThe commands of the CLI must read that file, but they must not see these directories. Install the CLI in another directory. Nothing was started.`,
    )
  if (!isProgram(program))
    throw new ExampleError(
      `The sandbox of the CLI needs this path, but it is not a program: ${path}\nThe example does not let the commands of the CLI read it. Install the CLI again, and then start the same command again. Nothing was started.`,
    )
  return program
}

function isProgram(path) {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** True if a value has one of the paths. `/work/plan-2` does not have the path `/work/plan`. */
export const namesOne = (paths, ...values) =>
  paths.some((path) =>
    values.some((value) =>
      value
        .split(path)
        .slice(1)
        .some((rest) => !/^[\w.-]/u.test(rest)),
    ),
  )

/**
 * Runs the CLI to its end, to the time limit, or until `interrupted` aborts. Then no process that it
 * started is left. The result has `cut` if the CLI did not end by itself.
 */
export async function runCli(command, argv, { cwd, env, input, timeoutMs, interrupted }) {
  // A new process group. Ctrl+C in the terminal reaches only the example, which then ends the group.
  const child = spawn(command, argv, { cwd, env, detached: true, stdio: "pipe" })
  const closed = new Promise((resolve) => child.once("close", resolve))
  const ended = new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", (status, signal) => resolve({ status, signal }))
  })
  const output = { stdout: "", stderr: "" }
  for (const name of ["stdout", "stderr"])
    child[name].setEncoding("utf8").on("data", (text) => {
      if (output[name].length <= OUTPUT_MAX_LENGTH) output[name] += text
    })
  // The CLI can end before it reads its input. Its exit status then gives the reason.
  child.stdin.on("error", () => {})
  child.stdin.end(input)

  // A process can leave the group, and its parent can end before the CLI does. The list then no
  // longer connects it to the CLI, so the example looks during the run too.
  const known = new Map()
  const watch = setInterval(() => {
    try {
      findFamily(child.pid, known)
    } catch {
      // The next look can succeed. The last one, after the run, must.
    }
  }, WATCH_MS)
  const waiting = new AbortController()
  const { signal } = waiting
  let result
  try {
    result = await Promise.race([
      ended,
      sleep(timeoutMs, { cut: "it reached the time limit" }, { signal }),
      once(interrupted, "abort", { signal }).then(() => ({ cut: "you stopped the example" })),
    ])
  } catch (error) {
    if (error.code === "ENOENT") throw new ExampleError(`${command} is not on PATH.`)
    throw error
  } finally {
    waiting.abort()
    clearInterval(watch)
  }
  const left = await endFamily(child.pid, known).catch((error) => {
    // Without a list of processes, the example knows only the group.
    send(-child.pid, "SIGKILL")
    throw new ExampleError(
      `${error.message}\nThe example ended the CLI by force. A process that left the group of the CLI can still run. No other run was started.`,
    )
  })
  if (left.length > 0)
    throw new ExampleError(
      `The example could not end these processes of the CLI: ${left.join(", ")}. No other run was started.`,
    )
  // A process that left the family can hold the output open.
  await Promise.race([closed, sleep(1_000)])
  child.stdout.destroy()
  child.stderr.destroy()
  if (output.stdout.length > OUTPUT_MAX_LENGTH)
    result = { ...result, cut: "its output was too long" }
  return { ...result, ...output }
}

function send(pid, signal) {
  try {
    process.kill(pid, signal)
  } catch {
    // It ended in the meantime, or the next list still has it.
  }
}

/** Ends the process group of `leader` and the descendants that left it. Gives the ones still there. */
async function endFamily(leader, known) {
  let family = findFamily(leader, known)
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    const signalled = new Set()
    const end = Date.now() + GRACE_MS
    while (family.length > 0 && Date.now() < end) {
      for (const pid of family.filter((pid) => !signalled.has(pid))) {
        signalled.add(pid)
        send(pid, signal)
      }
      await sleep(100)
      family = findFamily(leader, known)
    }
  }
  return family
}

/**
 * `known` keeps the start time of each process, because the system can use a number again. Linux
 * calculates that time for each list, so it can differ by one second.
 */
function findFamily(leader, known) {
  const now = listProcesses()
  const family = now.filter(
    ({ pid, group, started }) => group === leader || Math.abs(known.get(pid) - started) < 2_000,
  )
  for (const { pid } of family)
    family.push(...now.filter((process) => process.parent === pid && !family.includes(process)))
  for (const { pid, started } of family) known.set(pid, started)
  return family.map(({ pid }) => pid)
}

function listProcesses() {
  const { stdout } = execute("ps", ["-axo", "pid=,ppid=,pgid=,stat=,lstart="], {
    env: { ...pickEnvironment(["PATH"]), LC_ALL: "C" },
  })
  return stdout.split("\n").flatMap((line) => {
    const [, pid, parent, group, state, started] =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/u.exec(line) ?? []
    // A zombie already ended. It only waits for its parent to read the status.
    return pid === undefined || state.startsWith("Z")
      ? []
      : [
          {
            pid: Number(pid),
            parent: Number(parent),
            group: Number(group),
            started: Date.parse(started),
          },
        ]
  })
}

/** Stops the example before the first run if this system cannot list processes. */
export const requireProcessList = () => void listProcesses()
