import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, describe, expect, it } from "vitest"

import {
  checkIsolatedProgramInspection,
  ISOLATED_PROGRAM_LAUNCHER_SOURCE,
  type IsolatedProgramContainer,
  isolatedProgramCreateArgv,
  isolatedProgramOutcome,
} from "../../src/runtime/isolated-program.js"

const IMAGE = `node@sha256:${"ab".repeat(32)}`
const IMAGE_ID = `sha256:${"cd".repeat(32)}`
const CONTAINER_ID = "ef".repeat(32)
const VOLUME = "goppi-isolated-0011223344556677-workspace"
// The mount holds one page beyond 128 MiB; the container's memory is that plus its working set.
const MEMORY = 134_221_824 + 1_073_741_824

const container: IsolatedProgramContainer = {
  name: "goppi-isolated-0011223344556677-run-aabbccdd",
  labels: { "dev.goppi.managed": "true", "dev.goppi.isolated-program": "0011223344556677" },
  image: { reference: IMAGE, imageId: IMAGE_ID },
  volume: VOLUME,
  access: "read_only",
  argv: ["./answer", "--case", "1"],
  limits: {
    timeout_ms: 60_000,
    memory_bytes: 1_073_741_824,
    cpu_count: 2,
    pids: 256,
    tmpfs_bytes: 67_108_864,
    output_bytes: 16_384,
  },
}

/** What Docker reports for the container above (the shape of task-world-pi-inspection.fixture.json). */
function inspection(subject: IsolatedProgramContainer = container): Record<string, unknown>[] {
  const writable = subject.access === "read_write"
  return [
    {
      Id: CONTAINER_ID,
      Image: IMAGE_ID,
      Config: {
        User: "61000:61000",
        Env: ["HOME=/tmp", "PATH=/usr/local/bin:/usr/bin:/bin"],
        Entrypoint: ["/usr/local/bin/node"],
        Cmd: ["-e", ISOLATED_PROGRAM_LAUNCHER_SOURCE, "--", "/work", ...subject.argv],
        WorkingDir: "/",
        OpenStdin: true,
        Labels: { ...subject.labels },
      },
      HostConfig: {
        Binds: null,
        ReadonlyRootfs: true,
        NetworkMode: "none",
        Privileged: false,
        Memory: MEMORY,
        MemorySwap: MEMORY,
        NanoCpus: 2_000_000_000,
        PidsLimit: 256,
        CapAdd: null,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges"],
        LogConfig: { Type: "none", Config: {} },
        Tmpfs: { "/tmp": "rw,nosuid,nodev,size=67108864" },
        Mounts: [
          {
            Type: "volume",
            Source: VOLUME,
            Target: "/work",
            ...(writable ? {} : { ReadOnly: true }),
          },
        ],
      },
      Mounts: [
        { Type: "volume", Name: VOLUME, Destination: "/work", Driver: "local", RW: writable },
      ],
      NetworkSettings: { Networks: { none: {} } },
    },
  ]
}

/** The inspection with one value changed, by its path. */
function changed(path: readonly (string | number)[], value: unknown): unknown {
  const copy = structuredClone(inspection()) as unknown[]
  let target = copy[0] as Record<string | number, unknown>
  for (const key of path.slice(0, -1)) target = target[key] as Record<string | number, unknown>
  const last = path.at(-1) as string | number
  if (value === undefined) delete target[last]
  else target[last] = value
  return copy
}

describe("the container of one isolated program", () => {
  it("creates it with no network, a read-only root, no capability and one volume", () => {
    expect(isolatedProgramCreateArgv(container)).toEqual([
      "create",
      "--pull",
      "never",
      "--name",
      "goppi-isolated-0011223344556677-run-aabbccdd",
      "--label",
      "dev.goppi.managed=true",
      "--label",
      "dev.goppi.isolated-program=0011223344556677",
      "--user",
      "61000:61000",
      "--interactive",
      "--read-only",
      "--network",
      "none",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--mount",
      `type=volume,src=${VOLUME},dst=/work,volume-nocopy=true,readonly`,
      "--memory",
      String(MEMORY),
      "--memory-swap",
      String(MEMORY),
      "--cpus",
      "2",
      "--pids-limit",
      "256",
      "--log-driver",
      "none",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=67108864",
      "--env",
      "HOME=/tmp",
      // Names without a value: the Docker CLI then adds none from its configuration file.
      ...[
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "NO_PROXY",
        "no_proxy",
        "FTP_PROXY",
        "ftp_proxy",
        "ALL_PROXY",
        "all_proxy",
      ].flatMap((name) => ["--env", name]),
      "--workdir",
      "/",
      "--entrypoint",
      "/usr/local/bin/node",
      IMAGE,
      "-e",
      ISOLATED_PROGRAM_LAUNCHER_SOURCE,
      "--",
      "/work",
      "./answer",
      "--case",
      "1",
    ])
  })

  it("mounts the volume writable only for a program that may change it", () => {
    const argv = isolatedProgramCreateArgv({ ...container, access: "read_write" })
    expect(argv[argv.indexOf("--mount") + 1]).toBe(
      `type=volume,src=${VOLUME},dst=/work,volume-nocopy=true`,
    )
    expect(argv.filter((part) => part === "--mount")).toHaveLength(1)
    // No host path, device, capability or published port is ever asked for.
    for (const flag of ["--volume", "-v", "--device", "--cap-add", "--privileged", "--publish"])
      expect(argv).not.toContain(flag)
  })

  it.each([
    ["no program", { argv: [] }],
    ["an empty program name", { argv: ["", "--case"] }],
    ["a NUL in an argument", { argv: ["a\0b"] }],
    ["a time limit of zero", { limits: { ...container.limits, timeout_ms: 0 } }],
    ["a time limit above 24 hours", { limits: { ...container.limits, timeout_ms: 86_400_001 } }],
    [
      "a time limit that a timer cannot hold",
      { limits: { ...container.limits, timeout_ms: 2 ** 31 } },
    ],
    [
      "an output limit that is no number",
      { limits: { ...container.limits, output_bytes: Number.NaN } },
    ],
    ["an output limit of zero", { limits: { ...container.limits, output_bytes: 0 } }],
    ["an output limit above 64 MiB", { limits: { ...container.limits, output_bytes: 67_108_865 } }],
    ["a fractional pid limit", { limits: { ...container.limits, pids: 1.5 } }],
    ["a working set below 64 MiB", { limits: { ...container.limits, memory_bytes: 1_048_576 } }],
  ])("refuses to build a create for %s", (_name, change) => {
    expect(() => isolatedProgramCreateArgv({ ...container, ...change })).toThrow(TypeError)
  })

  it("takes the time limit and the output limit at their largest values", () => {
    const limits = { ...container.limits, timeout_ms: 86_400_000, output_bytes: 67_108_864 }
    expect(() => isolatedProgramCreateArgv({ ...container, limits })).not.toThrow()
  })

  it("accepts a proxy name without a value, which leaves the variable out", () => {
    const shown = changed(["Config", "Env"], ["HOME=/tmp", "HTTP_PROXY", "no_proxy", "PATH=/bin"])
    expect(checkIsolatedProgramInspection(container, shown, CONTAINER_ID)).toBe(true)
  })

  it("accepts the inspection of exactly the container it asked for", () => {
    expect(checkIsolatedProgramInspection(container, inspection(), CONTAINER_ID)).toBe(true)
    const writable = { ...container, access: "read_write" } as const
    expect(checkIsolatedProgramInspection(writable, inspection(writable), CONTAINER_ID)).toBe(true)
  })

  it.each<[string, readonly (string | number)[], unknown]>([
    ["another container ID", ["Id"], "00".repeat(32)],
    ["another image", ["Image"], `sha256:${"00".repeat(32)}`],
    ["a missing ownership label", ["Config", "Labels", "dev.goppi.isolated-program"], undefined],
    ["another user", ["Config", "User"], "0:0"],
    ["the volume as the start directory", ["Config", "WorkingDir"], "/work"],
    ["a closed stdin", ["Config", "OpenStdin"], false],
    ["another entrypoint", ["Config", "Entrypoint"], ["/bin/sh"]],
    ["another directory for the program", ["Config", "Cmd", 3], "/tmp"],
    ["another program", ["Config", "Cmd", 4], "./other"],
    ["one more argument", ["Config", "Cmd", 7], "--more"],
    ["a launcher that is not Goppi's", ["Config", "Cmd", 1], "process.exit(0)"],
    ["no HOME in /tmp", ["Config", "Env"], ["PATH=/usr/bin"]],
    ["a proxy of the host", ["Config", "Env"], ["HOME=/tmp", "HTTPS_PROXY=http://u:p@proxy"]],
    ["a proxy in lower case", ["Config", "Env"], ["HOME=/tmp", "all_proxy=http://u:p@proxy"]],
    ["a network", ["HostConfig", "NetworkMode"], "bridge"],
    ["an attached network", ["NetworkSettings", "Networks", "bridge"], {}],
    ["a log driver", ["HostConfig", "LogConfig", "Type"], "json-file"],
    ["an added capability", ["HostConfig", "CapAdd"], ["CAP_NET_ADMIN"]],
    ["capabilities that are not dropped", ["HostConfig", "CapDrop"], null],
    ["privileges that can grow", ["HostConfig", "SecurityOpt"], null],
    ["a privileged container", ["HostConfig", "Privileged"], true],
    ["a writable root", ["HostConfig", "ReadonlyRootfs"], false],
    ["another memory limit", ["HostConfig", "Memory"], MEMORY * 2],
    ["swap", ["HostConfig", "MemorySwap"], MEMORY * 2],
    ["another CPU limit", ["HostConfig", "NanoCpus"], 4_000_000_000],
    ["no pid limit", ["HostConfig", "PidsLimit"], null],
    ["a host bind", ["HostConfig", "Binds"], ["/:/host"]],
    ["volumes of another container", ["HostConfig", "VolumesFrom"], ["other"]],
    ["a device", ["HostConfig", "Devices"], [{ PathOnHost: "/dev/sda" }]],
    ["a larger /tmp", ["HostConfig", "Tmpfs", "/tmp"], "rw,nosuid,nodev,size=134217728"],
    ["a second tmpfs", ["HostConfig", "Tmpfs", "/var"], "rw"],
    ["a writable volume for a read-only run", ["Mounts", 0, "RW"], true],
    ["another volume", ["Mounts", 0, "Name"], "goppi-isolated-ffffffffffffffff-workspace"],
    ["another mount point", ["Mounts", 0, "Destination"], "/work2"],
    ["a bind in place of the volume", ["Mounts", 0, "Type"], "bind"],
    [
      "a second mount",
      ["Mounts", 1],
      { Type: "bind", Source: "/", Destination: "/host", RW: true },
    ],
  ])("refuses an inspection that shows %s", (_name, path, value) => {
    expect(checkIsolatedProgramInspection(container, changed(path, value), CONTAINER_ID)).toBe(
      false,
    )
  })

  it("refuses an answer that is not one inspected container", () => {
    for (const answer of [null, [], {}, [...inspection(), ...inspection()], "text"])
      expect(checkIsolatedProgramInspection(container, answer, CONTAINER_ID)).toBe(false)
  })
})

/** The launcher's line on stderr. */
const report = (text: string): string => `goppi-isolated-program: ${text}\n`

describe("the end of one isolated program", () => {
  /** The end as Docker and the launcher report it, with the streams as text. */
  const read = (
    status: number | null,
    stderr = "",
    run: Partial<{
      reason: Parameters<typeof isolatedProgramOutcome>[0]["reason"]
      stdout: string
      limit: number
    }> = {},
  ) => {
    const outcome = isolatedProgramOutcome({
      reason: run.reason ?? (status === 137 ? "killed_cause_unknown" : "completed"),
      status,
      stdout: Buffer.from(run.stdout ?? ""),
      stderr: Buffer.from(stderr),
      outputLimitBytes: run.limit ?? 1_000,
    })
    if (outcome === null) return null
    const text = (bytes: Uint8Array) => Buffer.from(bytes).toString()
    return { ...outcome, stdout: text(outcome.stdout), stderr: text(outcome.stderr) }
  }

  it("is no end when Docker or the host caused it", () => {
    for (const reason of [
      "aborted",
      "stdin_error",
      "start_failed",
      "transport_failed",
      "interrupted_before_start",
      "outcome_unknown_after_start",
    ] as const)
      expect(read(null, "", { reason })).toBeNull()
  })

  it("is a limit, with what the program wrote before it", () => {
    for (const reason of ["timeout", "output_limit", "oom"] as const)
      expect(read(reason === "oom" ? 137 : null, "partial", { reason, stdout: "out" })).toEqual({
        end: reason,
        exit_code: null,
        signal: null,
        not_started: false,
        stdout: "out",
        stderr: "partial",
      })
  })

  const exited = (code: number) => ({ end: "exited", exit_code: code, signal: null })
  const signaled = (signal: string) => ({ end: "signaled", exit_code: null, signal })
  const killed = { end: "killed", exit_code: null, signal: null }
  it.each<[string, number, string, object, string]>([
    ["its own status", 3, "text\n", exited(3), "text\n"],
    ["its own status of 128 or more", 139, `a${report("status: 139")}`, exited(139), "a"],
    ["SIGKILL's status by itself", 137, report("status: 137"), exited(137), ""],
    ["a signal", 139, `a${report("signal: SIGSEGV")}`, signaled("SIGSEGV"), "a"],
    ["a signal without a name", 128, report("signal: unknown"), signaled("unknown"), ""],
    ["SIGKILL", 137, report("signal: SIGKILL"), killed, ""],
    ["a container that ended without a report", 139, "a", killed, "a"],
    ["SIGKILL for the whole container", 137, "a", killed, "a"],
  ])("reads %s", (_name, status, stderr, end, rest) => {
    expect(read(status, stderr)).toMatchObject({ ...end, not_started: false, stderr: rest })
  })

  it("takes the last report, and leaves what was written around it", () => {
    // The program printed the first one, and a process that it left behind wrote after the launcher.
    const forged = report("status: 139")
    expect(read(139, `${forged}${report("signal: SIGSEGV")}late\n`)).toMatchObject({
      ...signaled("SIGSEGV"),
      stderr: `${forged}late\n`,
    })
  })

  it.each([
    ["another status", 139, report("status: 140"), killed],
    ["a status below 128", 0, report("signal: SIGSEGV"), exited(0)],
    ["a line without its end", 139, report("signal: SIGSEGV").trimEnd(), killed],
    ["a longer word", 139, report(`signal: ${"S".repeat(33)}`), killed],
    ["another word", 139, report("ended: SIGSEGV"), killed],
  ])("does not read a report with %s", (_name, status, stderr, end) => {
    expect(read(status, stderr)).toMatchObject({ ...end, stderr })
  })

  it("reads a program that did not start only when nothing else was written", () => {
    const missing = report("not started: ENOENT")
    const at = (status: number, stderr: string, stdout = "") => read(status, stderr, { stdout })
    expect(at(127, missing)).toMatchObject({ ...exited(127), not_started: true, stderr: "" })
    expect(at(126, report("not started: EACCES"))).toMatchObject({ not_started: true, stderr: "" })
    expect(at(1, missing)).toMatchObject({ ...exited(1), not_started: false, stderr: missing })
    expect(at(127, missing, "x")).toMatchObject({ not_started: false, stderr: missing })
    expect(at(127, missing + missing)).toMatchObject({ not_started: false })
    expect(at(127, "sh: not found\n")).toMatchObject({ ...exited(127), not_started: false })
  })

  it("counts the program's own bytes against the output limit", () => {
    const line = report("status: 200")
    expect(read(200, `bb${line}`, { stdout: "aaa", limit: 5 })).toMatchObject(exited(200))
    const cut = { end: "output_limit", exit_code: null, signal: null, stdout: "aaa", stderr: "b" }
    expect(read(200, `bb${line}`, { stdout: "aaa", limit: 4 })).toMatchObject(cut)
    // The Docker CLI owner may have captured a few bytes more than the limit before a stop.
    for (const reason of ["output_limit", "timeout"] as const)
      expect(read(null, "bb", { reason, stdout: "aaa", limit: 4 })).toMatchObject(cut)
    expect(read(0, "bb", { stdout: "aaa", limit: 2 })).toMatchObject({ stdout: "aa", stderr: "" })
  })
})

// The launcher is Goppi's own program. These runs start it with this host's Node and programs the
// test wrote; no submitted program is involved.
describe("the launcher that is the container's first process", () => {
  const root = mkdtempSync(join(tmpdir(), "goppi-launcher-"))
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  const launch = (argv: readonly string[], input = "", cwd = root) =>
    spawnSync(process.execPath, ["-e", ISOLATED_PROGRAM_LAUNCHER_SOURCE, "--", cwd, ...argv], {
      input,
      encoding: "utf8",
      timeout: 20_000,
    })
  const node = (source: string, ...args: string[]) => [process.execPath, "-e", source, ...args]

  it("ends with the program's exit status and passes its streams and arguments through", () => {
    const run = launch(
      node(
        'process.stdin.on("data", (d) => process.stdout.write(d)).on("end", () => { process.stderr.write(JSON.stringify(process.argv.slice(1))); process.exitCode = 7 })',
        "--",
        "one",
        "--two",
      ),
      "from stdin",
    )
    expect(run.status).toBe(7)
    expect(run.stdout).toBe("from stdin")
    expect(run.stderr).toBe('["one","--two"]')
  })

  it.each([
    ["SIGTERM", 143],
    ["SIGKILL", 137],
  ])("ends with 128 plus the signal number and names the signal: %s", (signal, status) => {
    const run = launch(node(`process.kill(process.pid, "${signal}")`))
    expect(run).toMatchObject({ status, stderr: report(`signal: ${signal}`) })
  })

  // Node's asynchronous `spawn` gives a program that ended like this the exit status 0.
  it.runIf(process.platform === "linux")("reports a signal that has no name", () => {
    const run = launch(["/bin/sh", "-c", "kill -40 $$"])
    expect(run).toMatchObject({ status: 128, stderr: report("signal: unknown") })
  })

  it("reports a status of 128 or more that the program chose, and no lower one", () => {
    for (const status of [128, 137, 139, 255])
      expect(launch(node(`process.exitCode = ${status}`))).toMatchObject({
        status,
        stderr: report(`status: ${status}`),
      })
    expect(launch(node("process.exitCode = 127"))).toMatchObject({ status: 127, stderr: "" })
  })

  it("reports a program that is missing with status 127", () => {
    const run = launch([join(root, "missing")])
    expect(run).toMatchObject({ status: 127, stdout: "", stderr: report("not started: ENOENT") })
  })

  it("reports a program that is not executable with status 126", () => {
    const file = join(root, "plain")
    writeFileSync(file, "#!/bin/sh\nexit 0\n")
    chmodSync(file, 0o644)
    expect(launch([file])).toMatchObject({ status: 126, stderr: report("not started: EACCES") })
    // A directory for the program that is not one.
    expect(launch(["./tool"], "", file)).toMatchObject({
      status: 126,
      stderr: report("not started: ENOTDIR"),
    })
  })

  it("starts the program in the directory it was given", () => {
    const directory = join(root, "workspace")
    mkdirSync(directory)
    writeFileSync(join(directory, "tool"), "#!/bin/sh\npwd\n", { mode: 0o755 })
    const run = launch(["./tool"], "", directory)
    expect(run.status).toBe(0)
    expect(run.stdout).toBe(`${realpathSync(directory)}\n`)
  })

  it("reports a directory it cannot enter as a program that did not start", () => {
    const closed = join(root, "closed")
    mkdirSync(closed)
    writeFileSync(join(closed, "tool"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    chmodSync(closed, 0o000)
    try {
      const run = launch(["./tool"], "", closed)
      expect(run).toMatchObject({ status: 126, stderr: report("not started: EACCES") })
    } finally {
      chmodSync(closed, 0o700)
    }
    const absent = launch(["./tool"], "", join(root, "absent"))
    expect(absent).toMatchObject({ status: 127, stderr: report("not started: ENOENT") })
  })

  it("reports a script whose interpreter is missing with status 127", () => {
    const file = join(root, "no-interpreter")
    writeFileSync(file, `#!${join(root, "missing-interpreter")}\n`)
    chmodSync(file, 0o755)
    expect(launch([file])).toMatchObject({ status: 127, stderr: report("not started: ENOENT") })
  })
})
