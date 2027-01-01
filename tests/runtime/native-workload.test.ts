import type { ExecFileSyncOptions } from "node:child_process"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** What the system gives instead of its own answer. */
const system = vi.hoisted(() => ({
  bootId: undefined as string | undefined,
  ps: undefined as ((environment: NodeJS.ProcessEnv) => string) | undefined,
  limits: [] as (number | undefined)[],
}))
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  const readFileSync = (path: string, encoding: BufferEncoding) =>
    path.endsWith("/boot_id") && system.bootId !== undefined
      ? system.bootId
      : actual.readFileSync(path, encoding)
  return { ...actual, readFileSync }
})
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  const execFileSync = (file: string, args: readonly string[], options: ExecFileSyncOptions) => {
    system.limits.push(options.timeout)
    if (file === "/usr/sbin/sysctl" && system.bootId !== undefined)
      return Buffer.from(system.bootId)
    if (file === "/bin/ps" && system.ps !== undefined)
      return Buffer.from(system.ps(options.env ?? {}))
    return actual.execFileSync(file, args, options)
  }
  return { ...actual, execFileSync }
})

const BOOT = "11111111-1111-4111-8111-111111111111"
const OTHER_BOOT = "22222222-2222-4222-8222-222222222222"
const realKill = process.kill.bind(process)
/** The answer to the question whether a process of the group is there. */
let group: "ESRCH" | "EPERM" | "there"

/** Each Goppi process reads the boot ID once, so each gets the module again. */
async function goppi() {
  vi.resetModules()
  return import("../../src/runtime/native-workload.js")
}
async function recorded() {
  const workload = (await goppi()).observeNativeWorkload(process.pid, "/run")
  if (workload === undefined) throw new Error("no record")
  return workload
}

beforeEach(() => {
  system.bootId = `${BOOT}\n`
  system.ps = undefined
  system.limits = []
  group = "there"
  vi.spyOn(process, "kill").mockImplementation((target, signal) => {
    if (target >= 0 || signal !== 0) return realKill(target, signal)
    if (group !== "there") throw Object.assign(new Error(group), { code: group })
    return true
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe("the program of a run", () => {
  it("runs while its group is there, and ended when the group is gone", async () => {
    const workload = await recorded()
    const { judgeNativeWorkload } = await goppi()
    expect(judgeNativeWorkload(workload)).toBe("running")
    // The system does not permit a signal: a process is there.
    group = "EPERM"
    expect(judgeNativeWorkload(workload)).toBe("running")
    group = "ESRCH"
    expect(judgeNativeWorkload(workload)).toBe("ended")
  })

  it.each(["", "\n", "unknown", "0", BOOT.slice(1)])(
    "cannot be judged or recorded when the boot ID is %j",
    async (text) => {
      const workload = await recorded()
      system.bootId = text
      for (const state of ["there", "ESRCH"] as const) {
        group = state
        expect((await goppi()).judgeNativeWorkload(workload)).toBe("unknown")
      }
      expect((await goppi()).observeNativeWorkload(process.pid, "/run")).toBeUndefined()
    },
  )

  it("ended before another boot, but not while its first process is there", async () => {
    const workload = await recorded()
    system.bootId = OTHER_BOOT
    const { judgeNativeWorkload } = await goppi()
    expect(judgeNativeWorkload(workload)).toBe("running")
    // Another process, or no process, has the number of the first one.
    const other = process.platform === "linux" ? "1" : "Thu Jan  1 00:00:00 1970"
    expect(judgeNativeWorkload({ ...workload, started: other })).toBe("ended")
    expect(judgeNativeWorkload({ ...workload, process_group: 2 ** 30 })).toBe("ended")
    group = "ESRCH"
    expect(judgeNativeWorkload(workload)).toBe("ended")
  })

  it("has the same start time in each language and time zone of Goppi, as macOS writes it", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin")
    // `lstart` of ps, which reads both from its environment
    system.ps = ({ TZ = process.env["TZ"], LC_ALL = process.env["LC_ALL"] }) =>
      `${LC_ALL === "C" ? "Thu" : "Do."} Dec 24 ${TZ === "UTC" ? "02" : TZ === "Asia/Seoul" ? "11" : "21"}:05:54 2026    \n`
    vi.stubEnv("LC_ALL", "C")
    vi.stubEnv("TZ", "Asia/Seoul")
    const workload = await recorded()
    expect(workload).toMatchObject({ platform: "darwin", started: "Thu Dec 24 02:05:54 2026" })
    for (const [language, zone] of [
      ["C", "America/New_York"],
      ["de_DE.UTF-8", "Asia/Seoul"],
    ]) {
      vi.stubEnv("LC_ALL", language)
      vi.stubEnv("TZ", zone)
      expect(await recorded()).toEqual(workload)
      expect((await goppi()).judgeNativeWorkload(workload)).toBe("running")
    }
    // A program that hangs delays a run by one second at most.
    expect(Math.max(...system.limits.map((limit) => limit ?? Number.POSITIVE_INFINITY))).toBe(1_000)
  })

  it("asks for the boot ID once in a process", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin")
    system.ps = () => "Thu Dec 24 02:05:54 2026\n"
    const workload = await recorded()
    const { isOfThisBoot } = await goppi()
    system.limits = []
    for (let attempt = 0; attempt < 100; attempt += 1) expect(isOfThisBoot(workload)).toBe(true)
    expect(system.limits).toHaveLength(1)
  })
})
