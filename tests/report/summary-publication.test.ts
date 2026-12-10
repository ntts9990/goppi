import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { writeSummaryPair } from "../../scripts/run-summary-table/write.js"

const faults = vi.hoisted(() => ({ write: false, rename: false }))
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      await actual.writeFile(...args)
      if (faults.write && String(args[0]).includes(".json."))
        throw new Error("injected partial write")
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      if (faults.write && String(args[0]).includes(".json.")) {
        const write = handle.writeFile.bind(handle)
        handle.writeFile = async (...writeArgs: Parameters<typeof handle.writeFile>) => {
          await write(...writeArgs)
          throw new Error("injected partial write")
        }
      }
      return handle
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (faults.rename && String(args[1]).endsWith(".json"))
        throw new Error("injected second rename")
      await actual.rename(...args)
    },
  }
})

const roots: string[] = []
afterEach(async () => {
  faults.write = false
  faults.rename = false
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-report-publication-"))
  roots.push(root)
  await writeFile(join(root, "unrelated.txt"), "keep")
  return { root, markdown: join(root, "summary.md"), json: join(root, "summary.json") }
}

describe("derived summary publication", () => {
  it("writes both complete files and no temporaries", async () => {
    const f = await fixture()
    await writeSummaryPair([f.markdown, "# report"], [f.json, '{"ok":true}'])
    expect(await readFile(f.markdown, "utf8")).toBe("# report")
    expect(await readFile(f.json, "utf8")).toBe('{"ok":true}')
    expect((await readdir(f.root)).sort()).toEqual(["summary.json", "summary.md", "unrelated.txt"])
  })

  it.each(["write", "rename"] as const)(
    "leaves no result or temporary after handled %s failure",
    async (fault) => {
      const f = await fixture()
      faults[fault] = true
      await expect(
        writeSummaryPair([f.markdown, "# report"], [f.json, '{"ok":true}']),
      ).rejects.toThrow("injected")
      expect(await readdir(f.root)).toEqual(["unrelated.txt"])
      expect(await readFile(join(f.root, "unrelated.txt"), "utf8")).toBe("keep")
    },
  )
})
