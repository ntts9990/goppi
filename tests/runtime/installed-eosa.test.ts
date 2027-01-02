import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  type EosaHost,
  findInstalledEosa,
  runInstalledEosa,
} from "../../src/runtime/installed-eosa.js"

let root: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "goppi-installed-eosa-")))
  for (const name of ["home", "project"]) await mkdir(join(root, name))
})
afterEach(() => rm(root, { recursive: true, force: true }))

async function program(...path: readonly string[]): Promise<string> {
  const directory = join(root, ...path)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "eosa"), "#!/bin/sh\necho eosa 0.0.7\n")
  await chmod(join(directory, "eosa"), 0o755)
  return directory
}

function find(path: readonly string[], change: Partial<EosaHost> = {}) {
  return findInstalledEosa({
    path: path.join(delimiter),
    home: join(root, "home"),
    workingDirectory: join(root, "project"),
    accountHome: join(root, "home"),
    ...change,
  })
}

describe("findInstalledEosa", () => {
  it("takes the first eosa on PATH and gives the file that a link names", async () => {
    const tool = await program("home", "tools", "eosa", "bin")
    await mkdir(join(root, "links"))
    await symlink(join(tool, "eosa"), join(root, "links", "eosa"))
    const second = await program("second")
    expect(find([join(root, "none"), join(root, "links"), second])).toEqual({
      kind: "found",
      executable: join(tool, "eosa"),
    })
  })

  it("finds the directory of uv when PATH does not have it", async () => {
    const directory = await program("home", ".local", "bin")
    const found = { kind: "found", executable: join(directory, "eosa") }
    expect(find([])).toEqual(found)
    expect(find([], { path: undefined })).toEqual(found)
    expect(find([], { path: undefined, home: undefined })).toEqual({ kind: "not_found" })
  })

  it("ignores empty and relative entries of PATH", async () => {
    await program("project")
    await program("project", "bin")
    const before = process.cwd()
    process.chdir(join(root, "project"))
    try {
      expect(find(["", ".", "bin", "./bin"])).toEqual({ kind: "not_found" })
    } finally {
      process.chdir(before)
    }
  })

  it("skips a planted eosa and takes the installed one after it", async () => {
    const planted = await program("project", ".venv", "bin")
    const installed = await program("installed")
    expect(find([planted, installed])).toEqual({
      kind: "found",
      executable: join(installed, "eosa"),
    })
    expect(find([planted])).toEqual({ kind: "not_trusted", path: join(planted, "eosa") })
  })

  it("does not take one from the working directory, its repositories or a named directory", async () => {
    await mkdir(join(root, "project", ".git"))
    await mkdir(join(root, "project", "part", ".git"), { recursive: true })
    const inRepository = await program("project", "tools")
    const workingDirectory = join(root, "project", "part", "sub")
    await mkdir(workingDirectory)
    expect(find([inRepository], { workingDirectory })).toMatchObject({ kind: "not_trusted" })
    const named = await program("named", "bin")
    expect(find([named]).kind).toBe("found")
    expect(find([named], { untrustedDirectories: [join(root, "named")] })).toMatchObject({
      kind: "not_trusted",
    })
  })

  it("does not take one from node_modules, which npx puts in front of PATH", async () => {
    expect(find([await program("cache", "node_modules", ".bin")])).toMatchObject({
      kind: "not_trusted",
    })
  })

  it("follows links in both directions out of and into the project", async () => {
    const inside = await program("project", "bin")
    const outside = await program("outside")
    await symlink(inside, join(root, "into"))
    await symlink(join(outside, "eosa"), join(root, "project", "eosa"))
    await mkdir(join(root, "links"))
    await symlink(join(inside, "eosa"), join(root, "links", "eosa"))
    expect(find([join(root, "into")])).toMatchObject({ kind: "not_trusted" })
    expect(find([join(root, "links")])).toMatchObject({ kind: "not_trusted" })
    expect(find([join(root, "project")])).toMatchObject({ kind: "not_trusted" })
  })

  it("does not follow a link of the project to a program outside it", async () => {
    const outside = await program("outside")
    await symlink(outside, join(root, "project", "bin"))
    await symlink(join(outside, "eosa"), join(root, "project", "eosa"))
    await symlink(outside, join(root, "node_modules"))
    await mkdir(join(root, "chain"))
    await symlink("../project/eosa", join(root, "chain", "eosa"))
    for (const directory of [join(root, "project", "bin"), join(root, "node_modules")])
      expect(find([directory]), directory).toMatchObject({ kind: "not_trusted" })
    expect(find([join(root, "chain")])).toMatchObject({ kind: "not_trusted" })
    expect(find([outside]).kind).toBe("found")
  })

  it("does not trust a project more because HOME is in it", async () => {
    const tools = await program("project", "tools")
    const home = join(root, "project", ".home")
    await mkdir(home)
    expect(find([tools], { home })).toMatchObject({ kind: "not_trusted" })
  })

  it("passes over a link to a program with another name, as shims have", async () => {
    const directory = await program("home", ".local", "bin")
    const manager = await program("manager")
    await rename(join(manager, "eosa"), join(manager, "manager"))
    await symlink(join(manager, "manager"), join(manager, "eosa"))
    expect(find([manager])).toEqual({ kind: "found", executable: join(directory, "eosa") })
  })

  it("still finds the installed one when Goppi starts in the home directory", async () => {
    const directory = await program("home", ".local", "bin")
    await mkdir(join(root, "home", ".git"))
    await symlink(directory, join(root, "home", "bin"))
    expect(find([join(root, "home", "bin")], { workingDirectory: join(root, "home") }).kind).toBe(
      "found",
    )
    expect(find([directory], { workingDirectory: join(root, "home") }).kind).toBe("found")
    await program("home")
    expect(find([join(root, "home")], { workingDirectory: join(root, "home") })).toEqual({
      kind: "found",
      executable: join(directory, "eosa"),
    })
  })

  it("does not take one that every user can change", async () => {
    const file = await program("file")
    await chmod(join(file, "eosa"), 0o777)
    const directory = await program("open", "bin")
    await chmod(join(root, "open"), 0o777)
    expect(find([file])).toEqual({
      kind: "not_trusted",
      path: join(file, "eosa"),
      writablePath: join(file, "eosa"),
    })
    expect(find([directory])).toEqual({
      kind: "not_trusted",
      path: join(directory, "eosa"),
      writablePath: join(root, "open"),
    })
    await chmod(join(root, "open"), 0o1777)
    expect(find([directory]).kind).toBe("found")
    // Ubuntu gives a new directory to the person's own group.
    await chmod(join(root, "open"), 0o775)
    expect(find([directory]).kind).toBe("found")
  })

  it("passes over what cannot run", async () => {
    const directory = await program("home", ".local", "bin")
    const plain = await program("plain")
    await chmod(join(plain, "eosa"), 0o644)
    await mkdir(join(root, "folder", "eosa"), { recursive: true })
    await mkdir(join(root, "loop"))
    await symlink("eosa", join(root, "loop", "eosa"))
    expect(find([plain, join(root, "folder"), join(root, "loop")])).toEqual({
      kind: "found",
      executable: join(directory, "eosa"),
    })
  })
})

describe("runInstalledEosa", () => {
  const request = {
    argv: [],
    home: undefined,
    timeoutMs: 20_000,
    outputLimitBytes: 100,
    signal: new AbortController().signal,
  }

  it("reports a program that does not start", async () => {
    const executable = join(await program("broken"), "eosa")
    await writeFile(executable, "#!/no/such/python\n")
    expect(await runInstalledEosa({ ...request, executable })).toMatchObject({
      kind: "spawn_error",
      code: "ENOENT",
    })
    expect(await runInstalledEosa({ ...request, executable, argv: ["\0"] })).toMatchObject({
      kind: "spawn_error",
    })
  })

  it("counts stdout and stderr together against the limit", async () => {
    const executable = join(await program("loud"), "eosa")
    const print = (count: number) =>
      writeFile(executable, `#!/bin/sh\nprintf '%0${count}d' 0\nprintf '%050d' 0 >&2\n`)
    await print(50)
    expect(await runInstalledEosa({ ...request, executable })).toMatchObject({ kind: "completed" })
    await print(51)
    expect(await runInstalledEosa({ ...request, executable })).toMatchObject({
      kind: "output_limit",
    })
  })
})
