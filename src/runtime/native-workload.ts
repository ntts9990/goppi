import { execFileSync } from "node:child_process"
import { readFileSync, readlinkSync } from "node:fs"
import { z } from "zod"

/**
 * What tells, after Goppi and its supervisor were both killed, whether the program of a run ended:
 * its process group, when that group's first process started, and in which boot and namespaces the
 * numbers count. The program runs as the same user and can change the stored record. A changed
 * record can only make a later run remove or keep the program's own run directory: the checks of
 * `removeNativeRunDirectory` do not read it.
 */
export const NativeWorkloadSchema = z
  .object({
    schema: z.literal("goppi.native_workload.v1"),
    platform: z.enum(["linux", "darwin"]),
    /** Numbers of processes count only in one PID namespace, start times in one time namespace. */
    pid_namespace: z.string().min(1).nullable(),
    time_namespace: z.string().min(1).nullable(),
    /** A path names the same directory only in one mount namespace. */
    mount_namespace: z.string().min(1).nullable(),
    boot_id: z.string().uuid(),
    process_group: z.number().int().positive(),
    started: z.string().min(1).max(64),
    run_directory: z.string().min(1),
  })
  .strict()
  .readonly()
export type NativeWorkload = z.infer<typeof NativeWorkloadSchema>

/**
 * - `ended`: no process of the run's group is left.
 * - `running`: a process has the number of the group, and nothing shows that it is another one.
 * - `unknown`: the record does not count here, or the system does not tell.
 */
export type NativeWorkloadState = "ended" | "running" | "unknown"

/** The identity of a program that this process just started as the first of its own group. */
export function observeNativeWorkload(
  pid: number,
  runDirectory: string,
): NativeWorkload | undefined {
  const observed = NativeWorkloadSchema.safeParse({
    schema: "goppi.native_workload.v1",
    ...place(),
    process_group: pid,
    started: startOf(pid),
    run_directory: runDirectory,
  })
  return observed.success && countsHere(observed.data) ? observed.data : undefined
}

/**
 * Whether the program of a record ended. Numbers of another namespace say nothing here, not even
 * when they are free, and a container has the boot ID of its host. So the namespace comes first.
 */
export function judgeNativeWorkload(workload: NativeWorkload): NativeWorkloadState {
  if (!countsHere(workload)) return "unknown"
  const boot = bootId()
  if (boot === undefined) return "unknown"
  try {
    process.kill(-workload.process_group, 0)
  } catch (cause) {
    // Every other failure, such as EPERM for a group of another user, says that a group is there.
    if (cause instanceof Error && "code" in cause && cause.code === "ESRCH") return "ended"
  }
  // No new process gets a number that a group still has. So a process with this number and another
  // start time shows that the group of the run is gone. The first process can also end before the
  // others of its group: then nothing has the number, and the group still runs.
  const started = startOf(workload.process_group)
  // This also holds when the boot ID differs: then the ID is wrong, or by chance both are the same.
  if (started === workload.started) return "running"
  return started === undefined && boot === workload.boot_id ? "running" : "ended"
}

export function isOfThisBoot(workload: NativeWorkload): boolean {
  return bootId() === workload.boot_id
}

/** Whether the paths of the record name the same directories here. */
export function sharesNativeWorkloadPaths(workload: NativeWorkload): boolean {
  const here = place()
  return (
    workload.mount_namespace === here.mount_namespace &&
    (process.platform !== "linux" || here.mount_namespace !== null)
  )
}

function countsHere(workload: NativeWorkload): boolean {
  if (workload.platform !== process.platform) return false
  if (process.platform !== "linux") return true
  const here = place()
  return (
    here.pid_namespace !== null &&
    here.time_namespace !== null &&
    workload.pid_namespace === here.pid_namespace &&
    workload.time_namespace === here.time_namespace
  )
}

function place() {
  return {
    platform: process.platform,
    pid_namespace: namespace("pid"),
    time_namespace: namespace("time"),
    mount_namespace: namespace("mnt"),
    boot_id: bootId(),
  }
}

function namespace(name: "pid" | "time" | "mnt"): string | null {
  if (process.platform !== "linux") return null
  return attempt(() => readlinkSync(`/proc/self/ns/${name}`)) ?? null
}

let bootOfThisProcess: string | undefined

/** A sandbox can give an empty text for it without an error. Only a UUID is an ID. */
function bootId(): string | undefined {
  bootOfThisProcess ??= attempt(() =>
    z
      .string()
      .uuid()
      .parse(
        process.platform === "linux"
          ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
          : systemText("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"]).trim().toLowerCase(),
      ),
  )
  return bootOfThisProcess
}

/** When the process started, in a form that is the same each time. A changed form gives none. */
function startOf(pid: number): string | undefined {
  const text = attempt(() => {
    if (process.platform !== "linux")
      return systemText("/bin/ps", ["-o", "lstart=", "-p", String(pid)]).trim()
    // The second field is the name of the program, which can hold spaces and parentheses. The
    // start time is field 22, in clock ticks after the boot (proc_pid_stat(5)).
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1")
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]
  })
  const form =
    process.platform === "linux"
      ? /^\d+$/u
      : /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/u
  return text !== undefined && form.test(text) ? text : undefined
}

/** `lstart` follows the language and the time zone of its reader, so both are always the same. */
function systemText(file: string, args: readonly string[]): string {
  return execFileSync(file, args, {
    env: { LC_ALL: "C", TZ: "UTC" },
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 1_000,
  }).toString("latin1")
}

function attempt<Value>(read: () => Value): Value | undefined {
  try {
    return read()
  } catch (cause) {
    if (cause instanceof Error) return undefined
    throw cause
  }
}
