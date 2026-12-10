import { execFileSync, fork } from "node:child_process"
import { once } from "node:events"
import { link, lstat, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import { ensurePrivateProjectDirectory, readProjectFile } from "../../src/project/artifacts.js"
import { verifyPrivateRegularFile } from "../../src/project/private-filesystem.js"

const openRace = vi.hoisted(() => ({
  path: undefined as string | undefined,
  sawNonblockingOpen: false,
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  const { execFileSync } = await import("node:child_process")
  const { constants } = await import("node:fs")
  const open: typeof actual.open = async (path, flags, mode) => {
    if (openRace.path !== undefined && String(path) === openRace.path) {
      const target = openRace.path
      openRace.path = undefined
      if (typeof flags !== "number" || (flags & constants.O_NONBLOCK) === 0) {
        throw Object.assign(new Error("blocking target open refused by test"), {
          code: "BLOCKING_OPEN_REFUSED_BY_TEST",
        })
      }
      openRace.sawNonblockingOpen = true
      await actual.unlink(target)
      execFileSync("mkfifo", ["-m", "600", target])
    }
    return actual.open(path, flags, mode)
  }
  return { ...actual, default: { ...actual, open }, open }
})

async function probe(root: string, operation: string): Promise<unknown> {
  const child = fork(
    fileURLToPath(new URL("./fixtures/special-file-reader.ts", import.meta.url)),
    [root, operation],
    {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { ...process.env, OMX_ROOT: undefined, OMX_STATE_ROOT: undefined },
    },
  )
  const exited = once(child, "exit")
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("reader startup timed out")), 5000)
      child.on("message", (message: { kind: string }) => {
        if (message.kind === "ready") {
          clearTimeout(timeout)
          timeout = setTimeout(() => resolve({ status: "hung" }), 1500)
        } else if (message.kind === "result") resolve(message)
      })
      child.once("error", reject)
      child.once("exit", () => reject(new Error("reader exited without result")))
    })
  } finally {
    clearTimeout(timeout)
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await exited
  }
}

describe("private special-file rejection", () => {
  it.each(["read", "validate", "template"])(
    "%s refuses a FIFO without waiting for a writer",
    async (operation) => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-fifo-reader-")))
      try {
        const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
        const path = join(directory, "input.json")
        execFileSync("mkfifo", ["-m", "600", path])
        const before = await lstat(path)
        expect(await probe(root, operation)).toMatchObject({
          status: "rejected",
          code: "PATH_INVALID",
        })
        const after = await lstat(path)
        expect(after.isFIFO()).toBe(true)
        expect(after.ino).toBe(before.ino)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it("read refuses a FIFO swapped in immediately before open", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-fifo-swap-reader-")))
    try {
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const path = join(directory, "input.json")
      await writeFile(path, '{"value":0}\n', { mode: 0o600 })
      const budget = { remainingBytes: 64 }
      openRace.path = path
      openRace.sawNonblockingOpen = false

      await expect(
        readProjectFile(root, ".goppi/objects/input.json", { budget }),
      ).rejects.toMatchObject({ code: "PATH_INVALID" })
      expect(openRace.sawNonblockingOpen).toBe(true)
      expect(budget.remainingBytes).toBe(64)
      expect((await lstat(path)).isFIFO()).toBe(true)
    } finally {
      openRace.path = undefined
      await rm(root, { recursive: true, force: true })
    }
  })

  it("publication refuses a FIFO swapped in immediately before final open", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-fifo-swap-reader-")))
    try {
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const path = join(directory, "input.json")
      expect(await probe(root, "publish-swap")).toMatchObject({
        status: "rejected",
        code: "PATH_INVALID",
      })
      expect((await lstat(path)).isFIFO()).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(["read", "validate", "template"])(
    "%s still accepts a regular private file",
    async (operation) => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-regular-reader-")))
      try {
        const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
        await writeFile(join(directory, "input.json"), '{"value":1}\n', { mode: 0o600 })
        expect(await probe(root, operation)).toMatchObject({ status: "accepted" })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it("rejects a private regular file with a second hard link without changing either name", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-hardlink-reader-")))
    try {
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const path = join(directory, "input.json")
      const secondPath = join(directory, "second.json")
      const content = '{"value":1}\n'
      await writeFile(path, content, { mode: 0o600 })
      await link(path, secondPath)
      const before = await lstat(path)

      await expect(verifyPrivateRegularFile(path, "input.json")).rejects.toMatchObject({
        code: "PATH_INVALID",
      })

      const [after, secondAfter, originalBytes, secondBytes] = await Promise.all([
        lstat(path),
        lstat(secondPath),
        readFile(path, "utf8"),
        readFile(secondPath, "utf8"),
      ])
      expect(after.ino).toBe(before.ino)
      expect(secondAfter.ino).toBe(before.ino)
      expect(after.nlink).toBe(2)
      expect([originalBytes, secondBytes]).toEqual([content, content])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("rejects a private regular file reached through a parent symlink without changing it", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-parent-alias-reader-")))
    try {
      const directory = await ensurePrivateProjectDirectory(root, ".goppi/objects")
      const path = join(directory, "input.json")
      const alias = join(root, ".goppi/objects-alias")
      const content = '{"value":1}\n'
      await writeFile(path, content, { mode: 0o600 })
      await symlink("objects", alias)

      await expect(
        verifyPrivateRegularFile(join(alias, "input.json"), "input.json"),
      ).rejects.toMatchObject({ code: "PATH_SYMLINK_REJECTED" })

      expect(await readFile(path, "utf8")).toBe(content)
      expect((await lstat(alias)).isSymbolicLink()).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
