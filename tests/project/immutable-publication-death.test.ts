import { fork } from "node:child_process"
import { once } from "node:events"
import { lstat, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { expect, it } from "vitest"

import { readProjectFile } from "../../src/project/artifacts.js"
import { writeImmutableProjectText } from "../../src/project/immutable-artifacts.js"

const RELATIVE = ".goppi/objects/killed.diff"
const BYTES = "retained exact bytes\n"

type Boundary = "written" | "linked" | "beside" | "renaming"

/**
 * A real SIGKILL inside a private writer, at each boundary a kill can leave something behind:
 * `publishPrivateFileNoReplace` after the temporary is written (one link, no target), after the
 * link (the temporary is a second name for the complete target) and beside an existing target
 * (one link beside it, as a link that met EEXIST leaves), and `atomicReplaceCanonicalJson`
 * before its rename (one link beside the old target). A read looks past each without touching
 * the directory; the next publication into it removes the temporary and nothing else.
 */
it.each(["written", "linked"] as const)(
  "recovers a writer killed at the %s boundary",
  async (boundary) => {
    await withKilledWriter(boundary, async (root, pid) => {
      const directory = join(root, ".goppi/objects")
      const names = (await readdir(directory)).sort()
      const before = await Promise.all(
        names.map(async (name) => ({
          name,
          stat: await lstat(join(directory, name)),
          bytes: await readFile(join(directory, name)),
        })),
      )
      if (boundary === "linked") {
        expect(names).toHaveLength(2)
        expect(names[0]?.startsWith(`.killed.diff.${pid}.`)).toBe(true)
        expect(names[1]).toBe("killed.diff")
        expect(before[0]?.stat.ino).toBe(before[1]?.stat.ino)
        expect(before.every(({ stat }) => stat.nlink === 2)).toBe(true)
        await expect(readProjectFile(root, RELATIVE)).resolves.toBe(BYTES)
      } else {
        expect(names).toHaveLength(1)
        expect(names[0]?.startsWith(`.killed.diff.${pid}.`)).toBe(true)
        expect(before[0]?.stat.nlink).toBe(1)
        await expect(readProjectFile(root, RELATIVE)).rejects.toMatchObject({ code: "ENOENT" })
      }
      // Reading never mutates.
      expect((await readdir(directory)).sort()).toEqual(names)
      for (const entry of before)
        expect(await lstat(join(directory, entry.name))).toMatchObject({
          ino: entry.stat.ino,
          nlink: entry.stat.nlink,
        })

      await expect(writeImmutableProjectText(root, RELATIVE, BYTES)).resolves.toBe(
        boundary === "linked" ? "existing" : "created",
      )
      expect(await readdir(directory)).toEqual(["killed.diff"])
      const target = await lstat(join(directory, "killed.diff"))
      expect(target.nlink).toBe(1)
      if (boundary === "linked") expect(target.ino).toBe(before[0]?.stat.ino)
      await expect(readProjectFile(root, RELATIVE)).resolves.toBe(BYTES)
    })
  },
)

it("recovers a writer killed beside the existing target its link would meet", async () => {
  await withKilledWriter("beside", async (root, pid) => {
    const directory = join(root, ".goppi/objects")
    const names = (await readdir(directory)).sort()
    expect(names).toHaveLength(2)
    expect(names[0]?.startsWith(`.killed.diff.${pid}.`)).toBe(true)
    expect(names[1]).toBe("killed.diff")
    const [temporary, target] = await Promise.all(names.map((name) => lstat(join(directory, name))))
    expect(temporary?.nlink).toBe(1)
    expect(target?.nlink).toBe(1)
    expect(temporary?.ino).not.toBe(target?.ino)

    await expect(readProjectFile(root, RELATIVE)).resolves.toBe(BYTES)
    expect((await readdir(directory)).sort()).toEqual(names)

    await expect(writeImmutableProjectText(root, RELATIVE, BYTES)).resolves.toBe("existing")
    expect(await readdir(directory)).toEqual(["killed.diff"])
    expect(await lstat(join(directory, "killed.diff"))).toMatchObject({
      ino: target?.ino,
      nlink: 1,
    })
  })
})

it("recovers a replacing writer killed before its rename", async () => {
  await withKilledWriter("renaming", async (root, pid) => {
    const directory = join(root, ".goppi/objects")
    const alias = ".goppi/objects/alias.json"
    const names = (await readdir(directory)).sort()
    expect(names).toHaveLength(2)
    expect(names[0]?.startsWith(`.alias.json.${pid}.`)).toBe(true)
    expect(names[1]).toBe("alias.json")
    expect((await lstat(join(directory, names[0] ?? ""))).nlink).toBe(1)

    // The replacement never happened: the old value stands, past the temporary.
    await expect(readProjectFile(root, alias)).resolves.toBe('{"version":1}\n')
    expect((await readdir(directory)).sort()).toEqual(names)

    await expect(writeImmutableProjectText(root, RELATIVE, BYTES)).resolves.toBe("created")
    expect((await readdir(directory)).sort()).toEqual(["alias.json", "killed.diff"])
    await expect(readProjectFile(root, alias)).resolves.toBe('{"version":1}\n')
  })
})

/** Forks the publication worker, kills it with SIGKILL at `boundary`, then runs `check`. */
async function withKilledWriter(
  boundary: Boundary,
  check: (root: string, pid: string) => Promise<void>,
): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-publication-kill-")))
  const worker = fork(
    fileURLToPath(new URL("./fixtures/publication-worker.ts", import.meta.url)),
    [root, boundary],
    {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    },
  )
  const exited = once(worker, "exit")
  try {
    const message = await new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("publication worker timed out")), 4000)
      worker.once("message", (value) => {
        clearTimeout(timeout)
        resolve(value)
      })
      worker.once("exit", () => {
        clearTimeout(timeout)
        reject(new Error("publication worker exited before boundary"))
      })
      worker.once("error", reject)
    })
    expect(message).toEqual({ state: boundary })
    worker.kill("SIGKILL")
    expect(await exited).toEqual([null, "SIGKILL"])
    await check(root, String(worker.pid))
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL")
    await exited
    await rm(root, { recursive: true, force: true })
  }
}
