import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  declareAndReview,
  external,
  externalWorkspace,
  goppi,
  IMPORT_ALIAS,
  writePrivateJson,
} from "./fixture.js"
import { STAGED_ALIAS, stagedSpec } from "./staged-fixture.js"

const { project, cleanup } = externalWorkspace()
afterEach(cleanup)

const runList = async (root: string) => {
  const result = await goppi(root, ["run", "list"], "--human")
  expect(result.exit).toBe(0)
  return result.stdout
}

describe("the way from goppi run list to a stored external import", () => {
  it("names commands that open an import with one stage and an import with three stages", async () => {
    const root = await project()
    const without = await runList(root)
    await declareAndReview(root)
    await writePrivateJson(join(root, "staged.json"), stagedSpec())
    expect((await external(root, "staged-declare", "--spec", "staged.json")).exit).toBe(0)

    const text = await runList(root)
    expect(text).toBe(without)
    expect(text).toContain("Stored runs: 0")
    const line = text.split("\n").find((item) => item.includes(".goppi/external)")) ?? ""
    const commands = [...line.matchAll(/goppi (external \S+) --import <alias> --human/gu)]
    expect(commands.map((item) => item[1])).toEqual(["external show", "external staged-show"])
    for (const [index, alias] of [IMPORT_ALIAS, STAGED_ALIAS].entries()) {
      const args = [...(commands[index]?.[1] ?? "").split(" "), "--import", alias]
      const shown = await goppi(root, args, "--human")
      expect(shown.exit, shown.stderr).toBe(0)
      expect(shown.stdout).toContain(alias)
    }
  })

  it("prints the same list when an external import is damaged", async () => {
    const root = await project()
    const without = await runList(root)
    await declareAndReview(root)
    const store = join(root, ".goppi/external")
    await rm(join(store, IMPORT_ALIAS), { recursive: true })
    await mkdir(join(store, IMPORT_ALIAS, "events"), { recursive: true })
    await writeFile(join(store, IMPORT_ALIAS, "events/00000000.json"), "not JSON")
    await writeFile(join(store, "stray"), "")
    expect((await external(root, "show", "--import", IMPORT_ALIAS)).exit).not.toBe(0)
    expect(await runList(root)).toBe(without)
  })
})
