import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import {
  copyNativeHarnessSnapshot,
  relocateNativePath,
  searchPathOutsideProject,
} from "../../src/runtime/native-run-launch.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"

const created: string[] = []
afterEach(async () => {
  for (const path of created.splice(0)) await rm(path, { recursive: true, force: true })
})
async function directory(): Promise<string> {
  const path = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-native-run-launch-"))
  created.push(path)
  return path
}

describe("paths of a harness snapshot in a native launch", () => {
  const leaf = `.goppi/workspaces/${"a".repeat(64)}/baseline`
  const canonical = `/mnt/work/project/${leaf}`
  const given = `/work/project/${leaf}`
  const to = "/tmp/goppi-501/0123456789abcdef/s"
  const relocate = (value: string) => relocateNativePath(value, [canonical, given], to)

  it.each([
    ["the directory itself", canonical, to],
    ["a file below it", `${canonical}/prompts/system.md`, `${to}/prompts/system.md`],
    ["the name the caller gave", `${given}/prompts/system.md`, `${to}/prompts/system.md`],
    [
      "an option value",
      `--system-prompt-file=${canonical}/a.md`,
      `--system-prompt-file=${to}/a.md`,
    ],
    ["each path of a list", `${canonical}/a:${given}/b`, `${to}/a:${to}/b`],
    [
      "each path in JSON text",
      JSON.stringify({ systemPromptPaths: [`${canonical}/a.md`], skillPaths: [canonical, given] }),
      JSON.stringify({ systemPromptPaths: [`${to}/a.md`], skillPaths: [to, to] }),
    ],
  ])("replaces %s", (_label, value, expected) => {
    expect(relocate(value)).toBe(expected)
  })
  it.each([
    ["a longer name beside the directory", `${canonical}-old/a.md`],
    ["a name that only starts like it", `${canonical}2`],
    ["a path that only ends like it", `/backup${canonical}/a.md`],
    ["another directory of the project", "/mnt/work/project/.goppi/evalset/private"],
    ["text without a path", "--tools"],
    ["an empty value", ""],
  ])("keeps %s", (_label, value) => {
    expect(relocate(value)).toBe(value)
  })
  it("replaces a path whose characters JSON escapes", () => {
    // Given: a project directory with a quotation mark, a reverse solidus and a non-ASCII name
    const root = `/work/"quoted"\\평가/${leaf}`
    const material = JSON.stringify({ extensionPaths: [`${root}/extensions/tool/index.mjs`] })
    // When
    const relocated = relocateNativePath(material, [root], to)
    // Then
    expect(JSON.parse(relocated)).toEqual({
      extensionPaths: [`${to}/extensions/tool/index.mjs`],
    })
  })
})

describe("file URLs of a harness snapshot in a native launch", () => {
  it.each([
    ["as they are", "/work/project"],
    ["percent-encoded", "/work/평가 100% #1"],
  ])("replaces a URL whose characters are %s", (_name, project) => {
    // Given: the deterministic runner gets the URL of its harness file in its program text
    const root = `${project}/.goppi/workspaces/${"a".repeat(64)}/baseline`
    const to = "/tmp/goppi-501/0123456789abcdef/s"
    const program = `import(${JSON.stringify(pathToFileURL(`${root}/tools/task-runner.mjs`).href)})`
    // When / Then
    expect(relocateNativePath(program, [root], to)).toBe(
      `import(${JSON.stringify(pathToFileURL(`${to}/tools/task-runner.mjs`).href)})`,
    )
  })
})

describe("copy of a harness snapshot for a native run", () => {
  it("copies every file with the same bytes, read-only, into private directories", async () => {
    // Given
    const source = join(await directory(), "snapshot")
    const target = join(await directory(), "s")
    await mkdir(join(source, "extensions/tool"), { recursive: true })
    await mkdir(target, { mode: 0o700 })
    await writeFile(join(source, ".goppi-snapshot.json"), "{}\n", { mode: 0o444 })
    await writeFile(join(source, "extensions/tool/index.mjs"), Buffer.from([0xff, 0x00, 0x0a]))
    // When
    await copyNativeHarnessSnapshot(source, target)
    // Then
    expect((await readdir(target, { recursive: true })).sort()).toEqual([
      ".goppi-snapshot.json",
      "extensions",
      "extensions/tool",
      "extensions/tool/index.mjs",
    ])
    expect(await readFile(join(target, ".goppi-snapshot.json"), "utf8")).toBe("{}\n")
    expect(await readFile(join(target, "extensions/tool/index.mjs"))).toEqual(
      Buffer.from([0xff, 0x00, 0x0a]),
    )
    expect((await lstat(join(target, "extensions/tool/index.mjs"))).mode & 0o777).toBe(0o400)
    expect((await lstat(join(target, "extensions/tool"))).mode & 0o777).toBe(0o700)
  })
  it("copies nothing from a snapshot that is not there", async () => {
    // Given
    const target = await directory()
    // When
    await copyNativeHarnessSnapshot(join(await directory(), "missing"), target)
    // Then
    expect(await readdir(target)).toEqual([])
  })
  it("refuses a link, which can lead back into the project", async () => {
    // Given
    const root = await directory()
    const source = join(root, "snapshot")
    const target = join(root, "s")
    await mkdir(join(source, "prompts"), { recursive: true })
    await mkdir(target)
    await writeFile(join(root, "answers.json"), "hidden")
    await symlink(join(root, "answers.json"), join(source, "prompts/system.md"))
    // When / Then
    await expect(copyNativeHarnessSnapshot(source, target)).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    })
    await expect(lstat(join(target, "prompts/system.md"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })
  it("does not replace a file that is already in the target", async () => {
    // Given
    const root = await directory()
    const source = join(root, "snapshot")
    const target = join(root, "s")
    await mkdir(source)
    await mkdir(target)
    await writeFile(join(source, "system.md"), "new")
    await writeFile(join(target, "system.md"), "old")
    // When / Then
    await expect(copyNativeHarnessSnapshot(source, target)).rejects.toMatchObject({
      code: "EEXIST",
    })
    expect(await readFile(join(target, "system.md"), "utf8")).toBe("old")
  })
})

describe("search path of a native run", () => {
  it("drops each directory that is the project or is in it and keeps the others in order", async () => {
    // Given
    const project = await directory()
    const outside = await directory()
    await mkdir(join(project, "node_modules/.bin"), { recursive: true })
    await symlink(join(project, "node_modules/.bin"), join(outside, "linked-bin"))
    const searchPath = [
      join(project, "node_modules/.bin"),
      "/usr/bin",
      join(project, "missing/bin"),
      project,
      join(outside, "linked-bin"),
      join(outside, "missing"),
      "",
      "relative/bin",
      "/bin",
    ].join(delimiter)
    // When
    const kept = await searchPathOutsideProject(searchPath, [project])
    // Then
    expect(kept.split(delimiter)).toEqual([
      "/usr/bin",
      join(outside, "missing"),
      "",
      "relative/bin",
      "/bin",
    ])
  })
  it("drops a directory under each name of the project", async () => {
    // Given: the name the caller gave differs from the canonical one, and its directory is missing
    const project = await directory()
    const given = "/given/name/of/project"
    // When
    const kept = await searchPathOutsideProject(
      [`${given}/node_modules/.bin`, "/usr/bin"].join(delimiter),
      [project, given],
    )
    // Then
    expect(kept).toBe("/usr/bin")
  })
  it("gives the default search path when no directory stays", async () => {
    // Given
    const project = await directory()
    // When / Then
    expect(await searchPathOutsideProject(join(project, "bin"), [project])).toBe("/usr/bin:/bin")
  })
})
