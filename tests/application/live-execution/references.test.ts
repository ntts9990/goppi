import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { localReferenceExists } from "../../../src/application/live-execution/references.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("local reference existence", () => {
  it("is false when no reference is stored under the alias", async () => {
    const root = await createRoot()

    await expect(localReferenceExists(root, "draft", "no-such-draft")).resolves.toBe(false)
  })

  it("is true for a stored reference even when its contents are unreadable as one", async () => {
    const root = await createRoot()
    await writeReference(root, "damaged-draft.json", "not json")

    await expect(localReferenceExists(root, "draft", "damaged-draft")).resolves.toBe(true)
  })

  it("is false for a name outside the alias grammar, which can name no stored reference", async () => {
    const root = await createRoot()

    await expect(localReferenceExists(root, "draft", "../escape")).resolves.toBe(false)
    await expect(localReferenceExists(root, "draft", "with space")).resolves.toBe(false)
  })

  it("refuses a symlinked reference instead of answering", async () => {
    const root = await createRoot()
    await writeFile(join(root, "elsewhere.json"), "{}", { mode: 0o600 })
    await mkdir(join(root, ".goppi/local-references/draft"), { recursive: true, mode: 0o700 })
    await symlink(
      join(root, "elsewhere.json"),
      join(root, ".goppi/local-references/draft/linked-draft.json"),
    )

    await expect(localReferenceExists(root, "draft", "linked-draft")).rejects.toThrow()
  })
})

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-local-reference-"))
  roots.push(root)
  return root
}

async function writeReference(root: string, name: string, text: string): Promise<void> {
  const directory = join(root, ".goppi/local-references/draft")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await writeFile(join(directory, name), text, { mode: 0o600 })
}
