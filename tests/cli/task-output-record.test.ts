import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { existsSync, readdirSync } from "node:fs"
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { text } from "node:stream/consumers"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { saveTaskOutputRecord } from "../../src/application/assembly/task-output-record.js"
import { runTaskCli } from "../../src/cli/task.js"
import { ownTemporaryRoot, temporaryDirectory } from "../support/temporary-directory.js"

const UNKNOWN_TASK = `task-${"0".repeat(32)}`

beforeEach(ownTemporaryRoot)
beforeEach(() => {
  vi.stubEnv("LC_ALL", "C")
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

/** The one directory below the temporary root that holds this account's records. */
function sharedDirectory(): string {
  return join(tmpdir(), `goppi-task-output-${process.geteuid?.() ?? "user"}`)
}

async function permissions(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777
}

/** The record went to a new private directory of its own, as when the shared one cannot be used. */
async function expectSeparateRecord(path: string, content: string): Promise<void> {
  expect(basename(dirname(path))).toMatch(/^goppi-task-output-[A-Za-z0-9]{6}$/u)
  expect(basename(dirname(path))).not.toBe(basename(sharedDirectory()))
  expect(await readFile(path, "utf8")).toBe(content)
  expect(await permissions(dirname(path))).toBe(0o700)
  expect(await permissions(path)).toBe(0o600)
}

describe("the record of a --human task result", () => {
  it("is one private file per result, named by the SHA-256 of its bytes", async () => {
    const first = await saveTaskOutputRecord("one result\n")
    expect(await saveTaskOutputRecord("one result\n")).toBe(first)
    const other = await saveTaskOutputRecord("another result\n")

    expect(await readdir(tmpdir())).toEqual([basename(sharedDirectory())])
    expect((await readdir(sharedDirectory())).sort()).toEqual(
      [first, other].map((path) => basename(path)).sort(),
    )
    expect(await permissions(sharedDirectory())).toBe(0o700)
    for (const [path, content] of [
      [first, "one result\n"],
      [other, "another result\n"],
    ] as const) {
      expect(basename(path)).toBe(`${createHash("sha256").update(content).digest("hex")}.json`)
      expect(await readFile(path, "utf8")).toBe(content)
      expect(await permissions(path)).toBe(0o600)
    }
  })

  // Every user of the host can create an entry in a shared temporary directory first.
  it.each<[string, (place: string, elsewhere: string) => Promise<unknown>]>([
    ["a link to a private directory", (place, elsewhere) => symlink(elsewhere, place)],
    ["a link to nothing", (place, elsewhere) => symlink(join(elsewhere, "absent"), place)],
    ["a file", (place) => writeFile(place, "not a directory\n", { mode: 0o600 })],
    [
      "a directory that others can read",
      async (place) => {
        await mkdir(place)
        await chmod(place, 0o755)
      },
    ],
    [
      "a directory that others can write",
      async (place) => {
        await mkdir(place)
        await chmod(place, 0o777)
      },
    ],
  ])("does not use %s in its place", async (_name, prepare) => {
    const elsewhere = await temporaryDirectory("goppi-elsewhere-")
    await prepare(sharedDirectory(), elsewhere)
    const before = await lstat(sharedDirectory())

    await expectSeparateRecord(await saveTaskOutputRecord("result\n"), "result\n")

    const after = await lstat(sharedDirectory())
    expect([after.ino, after.mode, after.mtimeMs]).toEqual([
      before.ino,
      before.mode,
      before.mtimeMs,
    ])
    expect(await readdir(elsewhere)).toEqual([])
  })

  it.runIf(process.geteuid !== undefined)("does not use a directory of another user", async () => {
    const owner = process.geteuid?.() ?? 0
    vi.spyOn(process, "geteuid").mockReturnValue(owner + 1)
    await mkdir(sharedDirectory(), { mode: 0o700 })

    await expectSeparateRecord(await saveTaskOutputRecord("result\n"), "result\n")
    expect(await readdir(sharedDirectory())).toEqual([])
  })

  it("does not write or read through a link that has the record's name", async () => {
    const path = await saveTaskOutputRecord("result\n")
    const elsewhere = join(await temporaryDirectory("goppi-elsewhere-"), "file")
    for (const content of ["result\n", "other bytes\n"]) {
      await rm(path)
      await writeFile(elsewhere, content, { mode: 0o600 })
      await symlink(elsewhere, path)
      await expectSeparateRecord(await saveTaskOutputRecord("result\n"), "result\n")
      expect(await readFile(elsewhere, "utf8")).toBe(content)
      expect((await lstat(path)).isSymbolicLink()).toBe(true)
    }
  })

  it("is as young as the last command that named it, for a cleaner that goes by age", async () => {
    const path = await saveTaskOutputRecord("result\n")
    const old = new Date(Date.now() - 9 * 24 * 60 * 60 * 1000)
    await utimes(path, old, old)
    const before = Date.now()
    expect(await saveTaskOutputRecord("result\n")).toBe(path)
    const { atimeMs, mtimeMs } = await stat(path)
    expect(Math.min(atimeMs, mtimeMs)).toBeGreaterThan(before - 1000)
  })

  // Goppi never deletes a user's record, however old it is and whichever way the next one is saved.
  it("stays when it is old and later commands save other records", async () => {
    const earlier = await saveTaskOutputRecord("earlier result\n")
    const separate = join(tmpdir(), "goppi-task-output-Ab12Cd")
    await mkdir(separate, { mode: 0o700 })
    await writeFile(join(separate, "record.json"), "result of 0.0.6\n", { mode: 0o600 })
    const records = [earlier, join(separate, "record.json")]
    const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000)
    for (const path of [...records, sharedDirectory(), separate]) await utimes(path, old, old)

    const other = await saveTaskOutputRecord("another result\n")
    expect(await saveTaskOutputRecord("another result\n")).toBe(other)
    await writeFile(other, "changed by its user\n")
    await expectSeparateRecord(await saveTaskOutputRecord("another result\n"), "another result\n")

    expect(await Promise.all(records.map((path) => readFile(path, "utf8")))).toEqual([
      "earlier result\n",
      "result of 0.0.6\n",
    ])
    expect(await readFile(other, "utf8")).toBe("changed by its user\n")
    for (const path of records) expect((await stat(path)).mtimeMs).toBe(old.getTime())
  })

  it("holds the state after a signal that arrives while it is saved in its own directory", async () => {
    await mkdir(sharedDirectory())
    await chmod(sharedDirectory(), 0o755)
    // The first write makes the file, so the state changes between that write and the end.
    const isWritten = () =>
      readdirSync(tmpdir()).some((name) => existsSync(join(tmpdir(), name, "record.json")))
    const path = await saveTaskOutputRecord(() => (isWritten() ? "after\n" : "before\n"))
    await expectSeparateRecord(path, "after\n")
  })

  it("stays whole while commands of one process and of two processes save together", async () => {
    const together = await Promise.all(
      Array.from({ length: 24 }, async (_, index) => {
        const content = `result ${index % 4}\n`
        return [await saveTaskOutputRecord(content), content] as const
      }),
    )
    expect(new Set(together.map(([path]) => path)).size).toBe(4)

    const module = new URL("../../src/application/assembly/task-output-record.ts", import.meta.url)
      .href
    const script = `
      import { saveTaskOutputRecord } from ${JSON.stringify(module)}
      process.stderr.write("ready")
      for await (const _ of process.stdin) break
      const saved = []
      for (let index = 0; index < 24; index += 1) {
        const content = "result " + (index % 8) + "\\n"
        saved.push([await saveTaskOutputRecord(content), content])
      }
      process.stdout.write(JSON.stringify(saved))
    `
    const workers = [0, 1].map(() => {
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", script],
        { stdio: "pipe" },
      )
      return {
        child,
        ready: new Promise((resolve) => child.stderr.once("data", resolve)),
        output: text(child.stdout),
        exited: new Promise((resolve) => child.once("close", resolve)),
      }
    })
    await Promise.all(workers.map(({ ready }) => ready))
    for (const { child } of workers) child.stdin.end("go")
    expect(await Promise.all(workers.map(({ exited }) => exited))).toEqual([0, 0])

    // Both commands have ended; every path that either of them named still holds its own result.
    const apart = await Promise.all(workers.map(async ({ output }) => JSON.parse(await output)))
    for (const [path, content] of [...together, ...apart.flat()] as (readonly [string, string])[]) {
      expect(await readFile(path, "utf8")).toBe(content)
      expect(await permissions(path)).toBe(0o600)
      expect(await permissions(dirname(path))).toBe(0o700)
    }
  }, 60_000)

  it.each([
    ["check", [], "", ""],
    ["evaluate", ["--workspace-root", "/evaluator-only"], "", ""],
    [
      "run",
      ["--workspace-root", "/attempts", "--grant-file", "/absent.json"],
      "; grant unknown; provider not_contacted; next list_tasks",
      " This run consumed nothing and contacted no provider. Whether the grant was already consumed is unknown here: only the host records of the account, host and host key it was sealed with can show that.",
    ],
  ])(
    "does not exist for an unknown task, whose whole %s result is on the screen",
    async (action, options, details, shown) => {
      const project = await temporaryDirectory("goppi-unknown-task-")
      const output = { stdout: "", stderr: "" }
      const code = await runTaskCli(
        [action, "--project", project, "--task", UNKNOWN_TASK, ...options, "--human"],
        {
          cwd: project,
          stdout: (part) => {
            output.stdout += part
          },
          stderr: (part) => {
            output.stderr += part
          },
          signalSource: new EventEmitter(),
        },
      )
      expect(code).toBe(3)
      expect(output).toEqual({
        stdout: "",
        stderr: `ERROR: task_not_found\nCases: 0; passed: 0; failed: 0; unknown: 0${details}\nRecord: none.${shown}\nFix: Check the --project path. Then find the task ID with goppi task list --project <evidence-directory>.\n`,
      })
      expect(await readdir(tmpdir())).toEqual([basename(project)])
      expect(await readdir(project)).toEqual([])
    },
  )

  it("exists for a task whose stored records cannot be read", async () => {
    const project = await temporaryDirectory("goppi-unreadable-task-")
    const stored = join(project, ".goppi", "task-world-tasks", UNKNOWN_TASK)
    await mkdir(stored, { recursive: true, mode: 0o700 })
    await writeFile(join(stored, "00-intent.json"), "{}\n", { mode: 0o600 })
    let screen = ""
    const print = (part: string) => {
      screen += part
    }
    const code = await runTaskCli(
      ["check", "--project", project, "--task", UNKNOWN_TASK, "--human"],
      { cwd: project, stdout: print, stderr: print },
    )
    expect(code).toBe(3)
    expect(screen).toMatch(/^ERROR: task_read_failed\n/u)
    const path = screen.match(/^Record: (\/.+)$/mu)?.[1] ?? ""
    expect(dirname(path)).toBe(sharedDirectory())
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      action: "check",
      exit_code: 3,
      reason: "task_read_failed",
    })
  })
})
