import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  closeIsolatedWorkspace,
  type IsolatedWorkspace,
  measureIsolatedWorkspace,
  openIsolatedWorkspace,
  runIsolatedProgram,
} from "../../src/runtime/docker-isolated-program.js"
import type { IsolatedProgramLimits } from "../../src/runtime/isolated-program.js"
import {
  createFakeIsolatedDocker,
  FAKE_IMAGE,
  FAKE_IMAGE_ID,
  type FakeIsolatedDocker,
  fakeProgram,
  seedFiles,
} from "./fake-isolated-docker.js"

const stdinLimit = vi.hoisted((): { bytes: number | undefined } => ({ bytes: undefined }))
vi.mock("../../src/runtime/isolated-program.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/runtime/isolated-program.js")>()
  return {
    ...original,
    get ISOLATED_PROGRAM_STDIN_MAX_BYTES() {
      return stdinLimit.bytes ?? original.ISOLATED_PROGRAM_STDIN_MAX_BYTES
    },
  }
})

// The effects against a fake Docker CLI, which records every call and never runs a program. What a
// real container does with these arguments is the real-Docker test's subject.

const image = { reference: FAKE_IMAGE, imageId: FAKE_IMAGE_ID }
const limits: IsolatedProgramLimits = {
  timeout_ms: 5_000,
  memory_bytes: 268_435_456,
  cpu_count: 1,
  pids: 64,
  tmpfs_bytes: 16_777_216,
  output_bytes: 4_096,
}
let root: string
let fake: FakeIsolatedDocker
let docker: Readonly<{ executable: string; timeoutMs: number }>

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "goppi-isolated-"))
  fake = createFakeIsolatedDocker(root)
  docker = { executable: fake.executable, timeoutMs: 10_000 }
  stdinLimit.bytes = undefined
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

async function open(files: Readonly<Record<string, string>>): Promise<IsolatedWorkspace> {
  const opened = await openIsolatedWorkspace({ ...docker, image, files: seedFiles(files) })
  if (opened.kind !== "opened") throw new Error(`not opened: ${JSON.stringify(opened)}`)
  return opened.workspace
}

const run = (
  workspace: IsolatedWorkspace,
  argv: readonly string[],
  options: Partial<{
    access: "read_only" | "read_write"
    stdin: string
    /** The program's time limit. */
    limitMs: number
    /** The limit of one Docker call. */
    callMs: number
  }> = {},
) =>
  runIsolatedProgram({
    ...docker,
    timeoutMs: options.callMs ?? docker.timeoutMs,
    workspace,
    access: options.access ?? "read_only",
    argv,
    stdin: options.stdin ?? "",
    limits: { ...limits, timeout_ms: options.limitMs ?? limits.timeout_ms },
  })
const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString()

/** The create call of each program container, in order. */
const programCreates = (): string[][] =>
  fake.calls().filter((call) => call[0] === "create" && call.includes("--interactive"))
const attachedStarts = (): string[][] =>
  fake.calls().filter((call) => call[0] === "start" && call.includes("--attach"))

describe("an isolated program run against a fake Docker CLI", () => {
  it("seeds a workspace, lets one run change it and the next run only read it", async () => {
    const workspace = await open({
      "build.sh*": fakeProgram("copy src/answer.txt out/answer 755", "out built", "took 1500"),
      "src/answer.txt": fakeProgram("out-stdin", "out-args", "err done", "exit 3"),
    })
    const build = await run(workspace, ["./build.sh"], { access: "read_write" })
    expect(build).toEqual({
      kind: "observed",
      end: "exited",
      exit_code: 0,
      signal: null,
      not_started: false,
      stdout: new Uint8Array(Buffer.from("built\n")),
      stderr: new Uint8Array(),
      duration_ms: 1_500,
    })
    expect(await measureIsolatedWorkspace({ ...docker, workspace })).toBe("within_limit")
    const exercise = await run(workspace, ["./out/answer", "--case", "1"], { stdin: "question\n" })
    expect(exercise).toMatchObject({ kind: "observed", end: "exited", exit_code: 3 })
    if (exercise.kind !== "observed") throw new Error("not observed")
    expect(text(exercise.stdout)).toBe('question\n["--case","1"]\n')
    expect(text(exercise.stderr)).toBe("done\n")

    const [first, second] = programCreates()
    expect(first).toContain(
      `type=volume,src=${workspace.names.volume},dst=/work,volume-nocopy=true`,
    )
    expect(second).toContain(
      `type=volume,src=${workspace.names.volume},dst=/work,volume-nocopy=true,readonly`,
    )
    for (const create of [first, second]) {
      expect(create?.slice(create.indexOf("--network"), create.indexOf("--network") + 2)).toEqual([
        "--network",
        "none",
      ])
      expect(create).toContain("--read-only")
    }
    // Each run has its own container, and none is left.
    expect(first?.[first.indexOf("--name") + 1]).not.toBe(second?.[second.indexOf("--name") + 1])
    expect(fake.leftovers().containers).toEqual([workspace.names.holder])
    expect(await closeIsolatedWorkspace({ ...docker, workspace })).toEqual({ kind: "complete" })
    expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
  })

  it("stops a write of a read-only run at the mount", async () => {
    const workspace = await open({ "tool*": fakeProgram("write result.json 644 passed") })
    const result = await run(workspace, ["./tool"])
    expect(result).toMatchObject({ kind: "observed", end: "exited", exit_code: 30 })
    expect(Object.keys(fake.volumeFiles())).toEqual(["tool"])
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it.each([
    ["a missing program", ["./missing"], 127],
    ["a file that is not executable", ["./data.txt"], 126],
    ["a name the image does not have", ["python3", "main.py"], 127],
  ])("observes %s as a program that did not start", async (_name, argv, status) => {
    const workspace = await open({ "data.txt": "plain\n" })
    expect(await run(workspace, argv)).toMatchObject({
      kind: "observed",
      end: "exited",
      exit_code: status,
      not_started: true,
    })
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it("ends a program that does not end by itself at the time limit, and removes it", async () => {
    const workspace = await open({ "loop*": fakeProgram("out started", "hang") })
    const result = await run(workspace, ["./loop"], { access: "read_write", limitMs: 1_000 })
    expect(result).toMatchObject({ kind: "observed", end: "timeout", exit_code: null })
    if (result.kind !== "observed") throw new Error("not observed")
    // What arrived before the stop is kept.
    expect(text(result.stdout)).toBe("started\n")
    expect(fake.calls().some((call) => call[0] === "container" && call[1] === "kill")).toBe(true)
    expect(fake.leftovers().containers).toEqual([workspace.names.holder])
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it("does not count a slow start of the container against the program's time limit", async () => {
    const workspace = await open({ "tool*": fakeProgram("out ran") })
    fake.configure({ faults: [{ match: "^start --attach ", delayMs: 1_500 }] })
    expect(await run(workspace, ["./tool"], { limitMs: 1_000 })).toMatchObject({
      kind: "observed",
      end: "exited",
      exit_code: 0,
    })
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it("gives a start that does not come the limit of one Docker call, not the program's", async () => {
    const workspace = await open({ "tool*": fakeProgram("out ran") })
    fake.configure({ faults: [{ match: "^start --attach ", hang: true }] })
    expect(await run(workspace, ["./tool"], { limitMs: 600_000, callMs: 2_000 })).toEqual({
      kind: "unavailable",
      code: "start_failed",
      may_have_run: false,
      cleanup: "complete",
    })
    expect(fake.leftovers().containers).toEqual([workspace.names.holder])
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it("concludes nothing from a program whose start Docker did not report in time", async () => {
    const workspace = await open({ "loop*": fakeProgram("hang") })
    fake.configure({ hideStartEvent: true })
    expect(await run(workspace, ["./loop"], { limitMs: 600_000, callMs: 2_000 })).toEqual({
      kind: "unavailable",
      code: "start_failed",
      may_have_run: true,
      cleanup: "complete",
    })
    expect(fake.leftovers().containers).toEqual([workspace.names.holder])
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it.each([
    ["a signal", "signal SIGSEGV", { end: "signaled", exit_code: null, signal: "SIGSEGV" }],
    [
      "that signal's status, by itself",
      "exit 139",
      { end: "exited", exit_code: 139, signal: null },
    ],
    ["a kill", "signal SIGKILL", { end: "killed", exit_code: null, signal: null }],
    ["a kill's status, by itself", "exit 137", { end: "exited", exit_code: 137, signal: null }],
    ["the end of its container", "lose-launcher 139", { end: "killed", exit_code: null }],
  ])("observes a program that ended with %s", async (_name, directive, ended) => {
    const workspace = await open({ "tool*": fakeProgram("err own line", directive) })
    const result = await run(workspace, ["./tool"])
    expect(result).toMatchObject({ kind: "observed", not_started: false, ...ended })
    // The launcher's line is no output of the program.
    expect(result.kind === "observed" && text(result.stderr)).toBe("own line\n")
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it("does not count the launcher's line against the output limit", async () => {
    const workspace = await open({
      "full*": fakeProgram(`out ${"x".repeat(limits.output_bytes - 1)}`, "exit 200"),
      "over*": fakeProgram(`out ${"x".repeat(limits.output_bytes)}`),
    })
    const full = await run(workspace, ["./full"])
    expect(full).toMatchObject({ kind: "observed", end: "exited", exit_code: 200 })
    expect(full.kind === "observed" && full.stdout.byteLength).toBe(limits.output_bytes)
    // One byte more, from a program that has ended by itself.
    const over = await run(workspace, ["./over"])
    expect(over).toMatchObject({ kind: "observed", end: "output_limit", exit_code: null })
    expect(over.kind === "observed" && over.stdout.byteLength).toBe(limits.output_bytes)
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it("observes a program that ends without reading its stdin", async () => {
    // More than the kernel holds between two processes: about 200 KiB on Linux, 8 KiB on macOS,
    // which the real limit exceeds.
    stdinLimit.bytes = 4 * 1024 * 1024
    const workspace = await open({ "tool*": fakeProgram("out ran") })
    expect(await run(workspace, ["./tool"], { stdin: "x".repeat(stdinLimit.bytes) })).toMatchObject(
      { kind: "observed", end: "exited", exit_code: 0 },
    )
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it("ends a program at the output limit and keeps only the bytes inside it", async () => {
    const workspace = await open({ "noisy*": fakeProgram("flood 100000") })
    const result = await run(workspace, ["./noisy"])
    expect(result).toMatchObject({ kind: "observed", end: "output_limit", exit_code: null })
    if (result.kind !== "observed") throw new Error("not observed")
    expect(result.stdout.byteLength + result.stderr.byteLength).toBeLessThanOrEqual(4_096)
    expect(fake.leftovers().containers).toEqual([workspace.names.holder])
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it("observes Docker's OOM kill as the memory limit", async () => {
    const workspace = await open({ "big*": fakeProgram("oom") })
    expect(await run(workspace, ["./big"])).toMatchObject({
      kind: "observed",
      end: "oom",
      exit_code: null,
    })
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it("reports a volume that a run filled beyond the limit", async () => {
    // With the page of the program itself, the mount is full: one page beyond the limit.
    const workspace = await open({ "fill*": fakeProgram("fill 32768") })
    expect(await run(workspace, ["./fill"], { access: "read_write" })).toMatchObject({
      kind: "observed",
      exit_code: 0,
    })
    expect(await measureIsolatedWorkspace({ ...docker, workspace })).toBe(
      "workspace_quota_exceeded",
    )
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it.each<[string, readonly (string | number)[], unknown]>([
    ["a network", ["HostConfig", "NetworkMode"], "bridge"],
    ["a host bind", ["HostConfig", "Binds"], ["/:/host"]],
    ["a writable volume", ["Mounts", 0, "RW"], true],
    ["another image", ["Image"], `sha256:${"00".repeat(32)}`],
  ])("never starts a container whose inspection shows %s", async (_name, path, value) => {
    const workspace = await open({ "tool*": fakeProgram("out ran") })
    fake.configure({ inspectPatches: [{ match: "-run-", path, value }] })
    expect(await run(workspace, ["./tool"])).toEqual({
      kind: "unavailable",
      code: "container_mismatch",
      may_have_run: false,
      cleanup: "complete",
    })
    expect(attachedStarts()).toEqual([])
    expect(fake.leftovers().containers).toEqual([workspace.names.holder])
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it("answers unavailable when Docker cannot create the container", async () => {
    const workspace = await open({ "tool*": fakeProgram("out ran") })
    fake.configure({ faults: [{ match: "^create .*-run-" }] })
    expect(await run(workspace, ["./tool"])).toEqual({
      kind: "unavailable",
      code: "create_failed",
      may_have_run: false,
      cleanup: "complete",
    })
    expect(attachedStarts()).toEqual([])
    fake.configure({})
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it("answers unavailable when the container cannot be removed after its run", async () => {
    const workspace = await open({ "tool*": fakeProgram("out ran") })
    fake.configure({ faults: [{ match: "^container rm --force [0-9a-f]{64}$" }] })
    expect(await run(workspace, ["./tool"])).toEqual({
      kind: "unavailable",
      code: "remove_failed",
      may_have_run: true,
      cleanup: "unresolved",
    })
    fake.configure({})
  })

  it("answers unavailable when the end of a started container cannot be confirmed", async () => {
    const workspace = await open({ "loop*": fakeProgram("hang") })
    fake.configure({
      ignoreKill: true,
      faults: [{ match: "^container rm --force [0-9a-f]{64}$" }],
    })
    expect(await run(workspace, ["./loop"], { limitMs: 500 })).toEqual({
      kind: "unavailable",
      code: "end_unconfirmed",
      may_have_run: true,
      cleanup: "unresolved",
    })
    fake.configure({})
  })

  it("starts nothing after the caller stopped", async () => {
    const workspace = await open({ "tool*": fakeProgram("out ran") })
    const stopped = new AbortController()
    stopped.abort()
    expect(
      await runIsolatedProgram({
        ...docker,
        signal: stopped.signal,
        workspace,
        access: "read_only",
        argv: ["./tool"],
        stdin: "",
        limits,
      }),
    ).toMatchObject({ kind: "unavailable", code: "aborted", may_have_run: false })
    expect(programCreates()).toEqual([])
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it("gives a program no proxy of the Docker CLI's configuration file", async () => {
    const proxy = "http://operator:secret@proxy.example:3128"
    fake.configure({ proxies: { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: "a.example" } })
    const workspace = await open({ "tool*": fakeProgram("out-env") })
    const ran = await run(workspace, ["./tool"])
    if (ran.kind !== "observed") throw new Error(`not observed: ${JSON.stringify(ran)}`)
    expect(JSON.parse(text(ran.stdout))).toEqual(["HOME=/tmp"])
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it.each([
    ["a time limit above 24 hours", { timeout_ms: 2 ** 31 }],
    ["an output limit that is no number", { output_bytes: Number.NaN }],
  ])("throws, and makes no container, for %s", async (_name, change) => {
    const workspace = await open({ "tool*": fakeProgram("out ran") })
    await expect(
      runIsolatedProgram({
        ...docker,
        workspace,
        access: "read_only",
        argv: ["./tool"],
        stdin: "",
        limits: { ...limits, ...change },
      }),
    ).rejects.toThrow("ISOLATED_PROGRAM_LIMIT_INVALID")
    expect(programCreates()).toEqual([])
    await closeIsolatedWorkspace({ ...docker, workspace })
  })

  it("refuses a stdin above its limit", async () => {
    const workspace = await open({ "tool*": fakeProgram("out ran") })
    await expect(run(workspace, ["./tool"], { stdin: "x".repeat(16_385) })).rejects.toThrow(
      "ISOLATED_PROGRAM_STDIN_TOO_LARGE",
    )
    expect(programCreates()).toEqual([])
    await closeIsolatedWorkspace({ ...docker, workspace })
  })
})

describe("an isolated workspace against a fake Docker CLI", () => {
  const request = () => ({ ...docker, image, files: seedFiles({ "a.txt": "a\n" }) })

  it("refuses files that do not fit before any Docker call", async () => {
    const opened = await openIsolatedWorkspace({
      ...request(),
      // Two names that a host file system which folds case would merge.
      files: seedFiles({ readme: "a", README: "b" }),
    })
    expect(opened).toEqual({ kind: "refused", reason: "path_collision" })
    expect(fake.calls()).toEqual([])
  })

  it("answers unavailable and leaves nothing when the holder cannot start", async () => {
    fake.configure({ faults: [{ match: "^start [0-9a-f]{64}$" }] })
    expect(await openIsolatedWorkspace(request())).toEqual({
      kind: "unavailable",
      step: "holder",
      code: "DOCKER_UNAVAILABLE",
      cleanup: "complete",
    })
    expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
  })

  it("answers unavailable when Docker made another volume than the one asked for", async () => {
    fake.configure({
      faults: [
        {
          match: "^volume inspect ",
          exit: 0,
          stdout: `${JSON.stringify([{ Name: "x", Driver: "local", Options: {}, Labels: {} }])}\n`,
          times: 1,
        },
      ],
    })
    expect(await openIsolatedWorkspace(request())).toMatchObject({
      kind: "unavailable",
      step: "volume",
      code: "RESOURCE_OWNERSHIP_MISMATCH",
    })
    expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
  })

  it("refuses files that fill the volume beyond the initial limit, and leaves nothing", async () => {
    const full = { bsize: 4096, blocks: 32769, bfree: 16384, files: 10002, ffree: 10000 }
    fake.configure({
      faults: [{ match: "^exec .*statfsSync", exit: 0, stdout: `${JSON.stringify(full)}\n` }],
    })
    expect(await openIsolatedWorkspace(request())).toEqual({
      kind: "refused",
      reason: "workspace_quota_exceeded",
    })
    expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
  })

  it("reports a removal that Docker did not confirm", async () => {
    const opened = await openIsolatedWorkspace(request())
    if (opened.kind !== "opened") throw new Error("not opened")
    fake.configure({ faults: [{ match: "^volume rm " }] })
    expect(await closeIsolatedWorkspace({ ...docker, workspace: opened.workspace })).toEqual({
      kind: "unresolved",
    })
  })
})
