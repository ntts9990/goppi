import { lstat, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const mkdirRace = vi.hoisted(() => ({ swapTo: undefined as string | undefined }))
const lstatRace = vi.hoisted(() => ({ target: undefined as string | undefined, victim: "" }))
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    // After the real mkdir, an attacker with write access to the parent swaps in a symbolic link.
    async mkdir(...args: Parameters<typeof actual.mkdir>) {
      const created = await actual.mkdir(...args)
      const victim = mkdirRace.swapTo
      if (victim !== undefined) {
        mkdirRace.swapTo = undefined
        await actual.rmdir(String(args[0]))
        await actual.symlink(victim, String(args[0]))
      }
      return created
    },
    // Swaps the reserved directory for a link right after its identity is read, the window in
    // which a path chmod would follow the link.
    async lstat(...args: Parameters<typeof actual.lstat>) {
      const result = await actual.lstat(...args)
      const options = args[1] as { bigint?: boolean } | undefined
      if (lstatRace.target === String(args[0]) && options?.bigint === true) {
        lstatRace.target = undefined
        await actual.rmdir(String(args[0]))
        await actual.symlink(lstatRace.victim, String(args[0]))
      }
      return result
    },
  }
})

import {
  freshOutputOutsideProject,
  reserveFreshPrivateExchangeDirectory,
} from "../../src/project/private-filesystem.js"

const roots = new Set<string>()

afterEach(async () => {
  mkdirRace.swapTo = undefined
  lstatRace.target = undefined
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("private exchange directory reservation", () => {
  it("sets the mode through the created directory, not a link swapped in after mkdir", async () => {
    const project = await temporary("goppi-exchange-project-")
    const parent = await temporary("goppi-exchange-parent-")
    const victim = join(parent, "victim.txt")
    await writeFile(victim, "victim\n", { mode: 0o644 })
    mkdirRace.swapTo = victim

    await expect(
      reserveFreshPrivateExchangeDirectory(project, join(parent, "exchange")),
    ).rejects.toThrow()
    expect((await stat(victim)).mode & 0o777).toBe(0o644)
    expect((await lstat(join(parent, "exchange"))).isSymbolicLink()).toBe(true)
  })

  it("changes the mode through the held handle, not a link swapped in after the identity check", async () => {
    const project = await temporary("goppi-exchange-project-")
    const parent = await realpath(await temporary("goppi-exchange-parent-"))
    const victim = join(parent, "victim.txt")
    await writeFile(victim, "victim\n", { mode: 0o644 })
    lstatRace.target = join(parent, "exchange")
    lstatRace.victim = victim

    await reserveFreshPrivateExchangeDirectory(project, join(parent, "exchange")).catch(
      () => undefined,
    )
    expect(lstatRace.target).toBeUndefined()
    expect((await stat(victim)).mode & 0o777).toBe(0o644)
    expect((await lstat(join(parent, "exchange"))).isSymbolicLink()).toBe(true)
  })

  it("reserves a private directory and refuses the project or an existing entry", async () => {
    const project = await temporary("goppi-exchange-project-")
    const parent = await temporary("goppi-exchange-parent-")
    const reserved = await reserveFreshPrivateExchangeDirectory(project, join(parent, "exchange"))
    expect((await stat(reserved)).mode & 0o777).toBe(0o700)
    expect(await readdir(reserved)).toEqual([])
    await expect(
      reserveFreshPrivateExchangeDirectory(project, join(parent, "exchange")),
    ).rejects.toThrow("exchange output exists")
    await expect(freshOutputOutsideProject(project, join(project, "inside"))).rejects.toThrow(
      "unsafe exchange output containment",
    )
    await expect(freshOutputOutsideProject(project, `${parent}/../outside`)).rejects.toThrow(
      "exchange output must be normalized and absolute",
    )
  })

  it.runIf(process.platform === "darwin")(
    "compares directory identity, so a firmlink alias of the project is still inside it",
    async () => {
      const project = await realpath(await temporary("goppi-exchange-project-"))
      const alias = `/System/Volumes/Data${project}`
      expect((await stat(alias)).ino).toBe((await stat(project)).ino)
      await expect(
        reserveFreshPrivateExchangeDirectory(project, join(alias, ".goppi-like", "exchange")),
      ).rejects.toThrow()
      await expect(freshOutputOutsideProject(project, join(alias, "exchange"))).rejects.toThrow(
        "unsafe exchange output containment",
      )
      await expect(lstat(join(project, "exchange"))).rejects.toMatchObject({ code: "ENOENT" })
    },
  )
})

async function temporary(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.add(root)
  return root
}
