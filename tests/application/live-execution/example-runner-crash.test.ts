import { spawnSync } from "node:child_process"
import { link, lstat, readdir, readFile, realpath, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import type { ApplicationCommandRequest } from "../../../src/application/command-contracts.js"
import { createLocalDockerCommandPort } from "../../../src/application/live-execution/command.js"
import {
  assertLocalExampleUnchanged,
  initLocalExample,
} from "../../../src/application/live-execution/example.js"
import { inventoryHarness } from "../../../src/application/live-execution/harness-snapshot.js"
import { temporaryDirectory } from "../../support/temporary-directory.js"

const RUNNER = "harness/tools/task-runner.mjs"
const STAGING = ".goppi/examples"
const APPROVAL = { reviewer_id: "example-driver", decided_at: "2026-09-10T02:00:00Z" }
const GENERIC_REMEDIATION =
  "Inspect the referenced local artifact or execution prerequisite, then retry."

/**
 * When `armed`, the next file created for the task runner writes half its bytes and fails. When
 * `linkError` is set, the next link to the task runner fails with that code.
 */
const injection = vi.hoisted(() => ({ armed: false, linkError: undefined as string | undefined }))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  const { constants } = await import("node:fs")
  const { basename } = await import("node:path")
  const open: typeof actual.open = async (path, flags, mode) => {
    const handle = await actual.open(path, flags, mode)
    if (
      !injection.armed ||
      typeof flags !== "number" ||
      (flags & constants.O_CREAT) === 0 ||
      !basename(String(path)).includes("task-runner.mjs")
    ) {
      return handle
    }
    injection.armed = false
    return new Proxy(handle, {
      get(target, key) {
        if (key === "writeFile") {
          return async (data: string) => {
            const bytes = Buffer.from(data, "utf8")
            await target.write(bytes.subarray(0, Math.floor(bytes.length / 2)))
            throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
              code: "ENOSPC",
            })
          }
        }
        const value: unknown = Reflect.get(target, key, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
  }
  const link: typeof actual.link = async (existingPath, newPath) => {
    const code = injection.linkError
    if (code === undefined || basename(String(newPath)) !== "task-runner.mjs") {
      return actual.link(existingPath, newPath)
    }
    injection.linkError = undefined
    throw Object.assign(new Error(`${code}: injected link failure`), { code })
  }
  return { ...actual, default: { ...actual, open, link }, open, link }
})

async function project(): Promise<string> {
  return realpath(await temporaryDirectory("goppi-example-runner-crash-"))
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

function temporaryName(pid: number): string {
  return `.task-runner.mjs.${pid}.2b541edf-05c1-47bc-8f80-5ffa818f0f80.tmp`
}

function initExample(root: string): ApplicationCommandRequest {
  return {
    schema: "goppi.command_request.v1",
    command: "init",
    args: ["example", "--scenario", "better"],
    format: "json",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
  }
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""])
  if (child.pid === undefined) throw new Error("no child pid")
  return child.pid
}

describe("local example task runner: a writer stopped part way", () => {
  it("leaves no task runner when the write fails part way, and a rerun creates it whole", async () => {
    const root = await project()
    injection.armed = true

    await expect(initLocalExample(root, { scenario: "better" })).rejects.toMatchObject({
      code: "ENOSPC",
    })

    expect(injection.armed).toBe(false)
    expect(await exists(join(root, RUNNER))).toBe(false)
    // The failed writer removed its own temporary.
    expect((await readdir(join(root, STAGING))).filter((name) => name.endsWith(".tmp"))).toEqual([])

    const rerun = await initLocalExample(root, { scenario: "better" })

    expect(rerun.created).toEqual([RUNNER])
    expect((await lstat(join(root, RUNNER))).nlink).toBe(1)
    expect((await lstat(join(root, RUNNER))).mode & 0o777).toBe(0o644)
    await assertLocalExampleUnchanged(root, { scenario: "better", approval: APPROVAL })
  })

  it("ignores a temporary a writer killed before the link left, in init and in the harness", async () => {
    const root = await project()
    await initLocalExample(root, { scenario: "better" })
    await unlink(join(root, RUNNER))
    const leftover = join(root, STAGING, temporaryName(deadPid()))
    await writeFile(leftover, "export async function runTask(", { mode: 0o644 })

    const rerun = await initLocalExample(root, { scenario: "better" })

    expect(rerun.created).toEqual([RUNNER])
    expect(await readFile(leftover, "utf8")).toBe("export async function runTask(")
    const inventory = await inventoryHarness(root, "harness")
    expect(inventory.files.map((file) => file.path)).toEqual([RUNNER])
    await assertLocalExampleUnchanged(root, { scenario: "better", approval: APPROVAL })
  })

  it("refuses a task runner a writer killed after the link left at two links", async () => {
    const root = await project()
    await initLocalExample(root, { scenario: "better" })
    const generated = await readFile(join(root, RUNNER), "utf8")
    const leftover = join(root, STAGING, temporaryName(deadPid()))
    await link(join(root, RUNNER), leftover)

    await expect(initLocalExample(root, { scenario: "better" })).rejects.toMatchObject({
      code: "HARNESS_PATH_INVALID",
    })
    await expect(
      assertLocalExampleUnchanged(root, { scenario: "better", approval: APPROVAL }),
    ).rejects.toMatchObject({ code: "HARNESS_PATH_INVALID" })
    expect(await readFile(join(root, RUNNER), "utf8")).toBe(generated)
    expect(await exists(leftover)).toBe(true)
  })

  // A process number alone does not prove a goppi writer left the temporary, so `goppi init
  // example` gives its usual advice and neither names the temporary nor tells anyone to remove it.
  it.each([
    ["named for a process that no longer runs", deadPid, "link"],
    ["named for a process that is running now", () => process.pid, "link"],
    ["that is not the runner's file", deadPid, "copy"],
  ] as const)("does not name a second link's temporary %s", async (_kind, pid, how) => {
    const root = await project()
    await initLocalExample(root, { scenario: "better" })
    const temporary = join(root, STAGING, temporaryName(pid()))
    if (how === "link") await link(join(root, RUNNER), temporary)
    else {
      await writeFile(temporary, await readFile(join(root, RUNNER)), { mode: 0o644 })
      await link(join(root, RUNNER), join(root, "elsewhere.mjs"))
    }
    const execute = createLocalDockerCommandPort({ resolveCredential: async () => ({}) })

    const refused = await execute(initExample(root))

    expect(refused).toMatchObject({
      status: "refused",
      data: { failure_code: "HARNESS_PATH_INVALID", remediation: GENERIC_REMEDIATION },
    })
    const remediation = String((refused.data as { remediation?: unknown }).remediation)
    expect(remediation).not.toContain(temporary)
    expect(remediation).not.toContain("remov")
    expect(remediation).not.toContain("goppi command")
    expect(await exists(temporary)).toBe(true)
  })

  it("keeps the in-place write for a harness no link from .goppi can reach", async () => {
    const root = await project()
    injection.linkError = "EXDEV"

    const result = await initLocalExample(root, { scenario: "better" })

    expect(injection.linkError).toBeUndefined()
    expect(result.created).toContain(RUNNER)
    expect((await lstat(join(root, RUNNER))).nlink).toBe(1)
    expect((await lstat(join(root, RUNNER))).mode & 0o777).toBe(0o644)
    expect((await readdir(join(root, STAGING))).filter((name) => name.endsWith(".tmp"))).toEqual([])
    await assertLocalExampleUnchanged(root, { scenario: "better", approval: APPROVAL })

    injection.linkError = "EXDEV"
    expect((await initLocalExample(root, { scenario: "better" })).existing).toContain(RUNNER)
    expect((await readdir(join(root, STAGING))).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  it("still refuses a link failure that is not a crossed filesystem, leaving nothing", async () => {
    const root = await project()
    injection.linkError = "EPERM"

    await expect(initLocalExample(root, { scenario: "better" })).rejects.toMatchObject({
      code: "EPERM",
    })

    expect(await exists(join(root, RUNNER))).toBe(false)
    expect((await readdir(join(root, STAGING))).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })
})
