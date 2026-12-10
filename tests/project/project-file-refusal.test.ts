import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { isRefusalAboutProjectFile } from "../../src/project/artifacts.js"
import { ProjectError } from "../../src/project/errors.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("whether a refusal is about the project file itself", () => {
  it("answers false, and never throws, for input it cannot judge", async () => {
    const root = await projectRoot()
    const refusal = new ProjectError("PATH_INVALID", { artifact: "r.json" })

    for (const input of ["../r.json", "/r.json", "", ".goppi/../../r.json", 42, undefined])
      await expect(isRefusalAboutProjectFile(root, input, refusal)).resolves.toBe(false)
    await expect(
      isRefusalAboutProjectFile(join(root, "missing"), ".goppi/r.json", refusal),
    ).resolves.toBe(false)
    for (const cause of [
      new Error("PATH_INVALID"),
      "PATH_INVALID",
      undefined,
      { code: "PATH_INVALID", context: { artifact: "r.json" } },
    ])
      await expect(isRefusalAboutProjectFile(root, ".goppi/r.json", cause)).resolves.toBe(false)
  })

  it("answers true only while the named file is not a private regular file", async () => {
    const root = await projectRoot()
    await writeFile(join(root, ".goppi/r.json"), "{}", { mode: 0o644 })
    const refusal = new ProjectError("PATH_INVALID", { artifact: "r.json" })

    await expect(isRefusalAboutProjectFile(root, ".goppi/r.json", refusal)).resolves.toBe(true)
    await chmod(join(root, ".goppi/r.json"), 0o600)
    await expect(isRefusalAboutProjectFile(root, ".goppi/r.json", refusal)).resolves.toBe(false)
  })
})

async function projectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-project-file-refusal-"))
  roots.push(root)
  await mkdir(join(root, ".goppi"), { mode: 0o700 })
  return root
}
