import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { promisify } from "node:util"

import type { ClockSync } from "./journal.js"

export type Held = Readonly<{ release(): Promise<void> }>

/**
 * Starts a command that holds something while a second command runs in it, and waits until that one
 * says so. It ends with its input, so it does not outlive the runner. A stop of the runner ends only
 * the wait: the current goppi run still needs what is held. So Ctrl-C must not reach the command.
 */
export async function hold(
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<Held> {
  const holder = spawn(command, [...args, "sh", "-c", "echo held; exec cat"], {
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  })
  const closed = once(holder, "close", {}).catch(() => undefined)
  let said = ""
  holder.stderr.on("data", (chunk) => {
    said += chunk
  })
  try {
    const [first] = await Promise.race([
      once(holder.stdout, "data", signal === undefined ? {} : { signal }),
      once(holder, "error").then(([cause]) => Promise.reject(cause)),
      once(holder, "close").then(() => Promise.reject(new Error(`${command}: ${said.trim()}`))),
    ])
    if (String(first) !== "held\n") throw new Error(`${command} said ${String(first)}`)
  } catch (cause) {
    holder.kill()
    throw cause
  }
  return {
    release: async () => {
      holder.stdin.end()
      await closed
    },
  }
}

/**
 * Takes the lock of the heavy jobs on this machine with `flock`, and waits for its turn. A runner
 * keeps it until its stop: a job that got the lock between two goppi runs would use up the time of
 * the study.
 */
export async function takeLock(
  file: string,
  waiting: (reason: string) => void,
  signal: AbortSignal,
): Promise<Held> {
  const late = setTimeout(() => waiting(`another job holds ${file}`), 1_000)
  try {
    return await hold("flock", ["--no-fork", file], signal)
  } finally {
    clearTimeout(late)
  }
}

/** Keeps the computer awake. The analysis refuses a result with a sleep in a session. */
export async function stayAwake(): Promise<Held> {
  const who = ["--who=aa-campaign-runner", "--why=The times of a measurement must be right."]
  try {
    const lock = ["--what=sleep:idle", "--mode=block", "--no-ask-password", ...who]
    return await hold("systemd-inhibit", lock)
  } catch (cause) {
    throw new Error(`SLEEP_NOT_BLOCKED: ${cause instanceof Error ? cause.message : cause}`)
  }
}

/** Reads the state of the system clock, and refuses a clock that no time server sets. */
export async function readClockSync(): Promise<ClockSync> {
  const names = ["--property=NTP", "--property=NTPSynchronized"]
  const { stdout } = await promisify(execFile)("timedatectl", ["show", ...names])
  const value = (name: string) => new RegExp(`^${name}=(.+)$`, "m").exec(stdout)?.[1] ?? "unknown"
  const sync = { ntp: value("NTP"), synchronized: value("NTPSynchronized") }
  if (sync.synchronized !== "yes")
    throw new Error(`CLOCK_NOT_SYNCHRONIZED: timedatectl has ${JSON.stringify(sync)}`)
  return sync
}
