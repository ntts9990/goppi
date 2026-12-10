import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  exportBaselineSnapshot,
  inventoryHarness,
} from "../../src/application/live-execution/harness-snapshot.js"
import type { DockerProcessRequestV2 } from "../../src/runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import { validateDockerHarnessSnapshot } from "../../src/runtime/docker-snapshot.js"
import { recordStartHolds } from "./docker-start-holds.js"
import { REAL_DOCKER_LIMITS } from "./real-docker-limits.js"

const execFileAsync = promisify(execFile)
const dockerExecutable = process.env["GOPPI_DOCKER_EXECUTABLE"] ?? "docker"
const image =
  process.env["GOPPI_DOCKER_IMAGE"] ??
  "node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
const describeDocker = process.env["GOPPI_DOCKER_TESTS"] === "1" ? describe : describe.skip
const roots = new Set<string>()

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describeDocker("Docker harness snapshot bind", () => {
  recordStartHolds()
  it("reads the immutable bind, writes only to /work, injects a private env value, and streams timing", async () => {
    await execFileAsync(dockerExecutable, ["info", "--format", "{{.ServerVersion}}"])
    const { root, runRoot } = await fixtureProject()
    const inventory = await inventoryHarness(root, "harness")
    const snapshot = await exportBaselineSnapshot(runRoot, inventory)
    const canary = `private-${crypto.randomUUID()}`
    const captures: { text: string; observedAt: string }[] = []
    const request = requestV2(snapshot.bind, crypto.randomUUID())

    const execution = createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable,
    }).execute(request, {
      privateEnvironment: () => ({ TEST_SECRET: canary }),
      onStdoutChunk(chunk, observedAtUnixNano) {
        captures.push({ text: Buffer.from(chunk).toString("utf8"), observedAt: observedAtUnixNano })
      },
    })
    const containerId = await waitForContainer(request.attempt_id)
    const { stdout: inspectJson } = await execFileAsync(dockerExecutable, [
      "container",
      "inspect",
      containerId,
    ])
    const inspected = JSON.parse(inspectJson)[0] as {
      Config: { Env: string[] }
      HostConfig: { Tmpfs: Record<string, string> }
      Mounts: { Type: string; Destination: string; RW: boolean }[]
    }
    expect(inspected.Mounts).toEqual([
      expect.objectContaining({ Type: "bind", Destination: "/goppi/harness", RW: false }),
    ])
    expect(inspected.HostConfig.Tmpfs["/work"]).toContain("size=16777216")
    expect(inspected.Config.Env).toContain(`TEST_SECRET=${canary}`)
    const result = await execution

    expect(result.kind).toBe("observed")
    if (result.kind !== "observed") return
    expect(result.process.kind, JSON.stringify(result.receipt)).toBe("completed")
    if (result.process.kind !== "completed") return
    expect(result.process.exitCode, JSON.stringify(result.process)).toBe(0)
    expect(result.output.stdout.json()).toEqual({
      source: "system\n",
      sourceWrite: "EROFS",
      work: "work-ok",
      secret: canary,
    })
    expect(captures.map((capture) => capture.text).join("")).toBe(result.output.stdout.exactText())
    expect(captures.every((capture) => /^\d+$/.test(capture.observedAt))).toBe(true)
    expect(
      captures.every((capture, index) => {
        const previous = captures[index - 1]
        return previous === undefined || BigInt(capture.observedAt) >= BigInt(previous.observedAt)
      }),
    ).toBe(true)
    expect(result.receipt.request_digest).not.toContain(canary)
    expect(await readTree(root)).not.toContain(canary)
    await expect(validateDockerHarnessSnapshot(root, snapshot.bind)).resolves.toBeDefined()
  }, 30_000)

  it("routes stdout callback failure through owned-container cleanup", async () => {
    const { root, runRoot } = await fixtureProject()
    const snapshot = await exportBaselineSnapshot(runRoot, await inventoryHarness(root, "harness"))
    const attemptId = crypto.randomUUID()
    const request = requestV2(snapshot.bind, attemptId)
    const result = await createLocalDockerExecutor({ projectRoot: root, dockerExecutable }).execute(
      {
        ...request,
        argv: ["-e", "process.stdout.write('event');setInterval(()=>{},1000)"],
      },
      {
        privateEnvironment: async () => ({ TEST_SECRET: "dummy" }),
        onStdoutChunk() {
          throw new TypeError("controller rejected stream")
        },
      },
    )

    expect(result.kind, result.kind === "unavailable" ? result.code : result.kind).toBe("observed")
    if (result.kind !== "observed") return
    expect(result.process.kind, JSON.stringify(result.receipt)).toBe("aborted")
    expect(result.receipt.termination_reason).toBe("aborted")
    expect(result.cleanup).toBe("removed")
    const { stdout } = await execFileAsync(dockerExecutable, [
      "ps",
      "-aq",
      "--filter",
      `label=dev.goppi.attempt=${attemptId}`,
    ])
    expect(stdout.trim()).toBe("")
  }, 30_000)

  it("replays a completed v2 attempt without snapshot, credential, daemon executable or signal", async () => {
    const { root, runRoot } = await fixtureProject()
    const snapshot = await exportBaselineSnapshot(runRoot, await inventoryHarness(root, "harness"))
    const request = { ...requestV2(snapshot.bind, crypto.randomUUID()), argv: ["--version"] }
    const first = await createLocalDockerExecutor({ projectRoot: root, dockerExecutable }).execute(
      request,
      {
        privateEnvironment: () => ({ TEST_SECRET: "dummy" }),
      },
    )
    expect(first.kind).toBe("observed")
    if (first.kind !== "observed") return
    await rm(join(root, snapshot.bind.source_leaf_relative), { recursive: true })
    const privateEnvironment = vi.fn(async () => {
      throw new Error("credential must not be resolved")
    })
    const replay = createLocalDockerExecutor({
      projectRoot: root,
      dockerExecutable: "/missing-goppi-docker",
    })
    expect(
      await replay.execute(request, { privateEnvironment, signal: AbortSignal.abort() }),
    ).toMatchObject({
      kind: "recorded",
      receipt: first.receipt,
      output_available: false,
    })
    expect(
      await replay.execute({ ...request, argv: ["--help"] }, { privateEnvironment }),
    ).toMatchObject({ kind: "unavailable", code: "ATTEMPT_CONFLICT" })
    expect(privateEnvironment).not.toHaveBeenCalled()
  }, 30_000)
})

function requestV2(
  harness_snapshot: DockerProcessRequestV2["harness_snapshot"],
  attempt_id: string,
): DockerProcessRequestV2 {
  return {
    schema: "goppi.docker_process_request.v2",
    attempt_id,
    operation: "conformance",
    image_repo_digest: image,
    executable: "/usr/local/bin/node",
    argv: [
      "-e",
      [
        "setTimeout(()=>{",
        "const fs=require('node:fs')",
        "const source=fs.readFileSync('/goppi/harness/system-prompt.md','utf8')",
        "let sourceWrite='unexpected'",
        "try{fs.writeFileSync('/goppi/harness/system-prompt.md','changed')}catch(error){sourceWrite=error.code}",
        "fs.writeFileSync('/work/probe','work-ok')",
        "process.stdout.write(JSON.stringify({source,sourceWrite,work:fs.readFileSync('/work/probe','utf8'),secret:process.env.TEST_SECRET}))",
        "},500)",
      ].join(";"),
    ],
    working_directory: "/work",
    stdin: { content: "", max_bytes: 1_024 },
    environment: {},
    private_environment_names: ["TEST_SECRET"],
    network: "none",
    limits: {
      workload_timeout_ms: 10_000,
      docker_cli_timeout_ms: REAL_DOCKER_LIMITS.boundCliTimeoutMs,
      output_bytes: 16_384,
      memory_bytes: 128 * 1_024 * 1_024,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 16 * 1_024 * 1_024,
    },
    harness_snapshot,
    work_tmpfs_bytes: 16 * 1_024 * 1_024,
  }
}

/** Waits for the attempt's running container as long as its start may be held (the start wait). */
async function waitForContainer(attemptId: string): Promise<string> {
  const deadline = Date.now() + REAL_DOCKER_LIMITS.boundCliTimeoutMs
  while (Date.now() < deadline) {
    const { stdout } = await execFileAsync(dockerExecutable, [
      "ps",
      "-q",
      "--filter",
      `label=dev.goppi.attempt=${attemptId}`,
    ])
    if (stdout.trim().length > 0) return stdout.trim()
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new TypeError("Docker container did not become visible")
}

async function readTree(root: string): Promise<string> {
  const values: string[] = []
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) values.push(await readFile(path, "utf8"))
    }
  }
  await walk(root)
  return values.join("\n")
}

async function fixtureProject(): Promise<Readonly<{ root: string; runRoot: string }>> {
  const root = await mkdtemp(join(tmpdir(), "goppi,docker-snapshot-"))
  roots.add(root)
  const paths = [
    "system-prompt.md",
    "tool-descriptions/tool.md",
    "tools/tool.ts",
    "middleware/check.ts",
    "skills/check/SKILL.md",
    "subagents/check.md",
    "memory/check.md",
  ]
  for (const path of paths) {
    const target = join(root, "harness", path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, path === "system-prompt.md" ? "system\n" : `${path}\n`)
  }
  const goppi = join(root, ".goppi")
  const workspaces = join(goppi, "workspaces")
  const runRoot = join(workspaces, "docker-run")
  for (const directory of [goppi, workspaces, runRoot]) {
    await mkdir(directory, { mode: 0o700 })
    await chmod(directory, 0o700)
  }
  return { root, runRoot }
}
