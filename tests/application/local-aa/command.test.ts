import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { executeLocalAaCommand } from "../../../src/application/local-aa/command.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
describe("installed A/A command boundary", () => {
  it.each([
    ["--run", "one"],
    ["--plan", "../outside.json", "--run", "one"],
    ["--run", "one", "--run", "two", "--plan", ".goppi/input.json"],
  ])("refuses invalid args before allocating execution state: %j", async (...args) => {
    // Given an uninitialized project root.
    const root = await mkdtemp(join(tmpdir(), "goppi-aa-command-"))
    roots.push(root)
    // When the command receives invalid authoring arguments.
    await expect(executeLocalAaCommand({ projectRoot: root, args })).rejects.toMatchObject({
      code: "LOCAL_AA_INPUT_INVALID",
    })
    // Then no execution artifact directory exists.
    await expect(stat(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })
})
