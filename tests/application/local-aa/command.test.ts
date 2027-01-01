import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { executeLocalAaCommand } from "../../../src/application/local-aa/command.js"
import { runAa } from "../../../src/cli/aa.js"
import { writeImmutableProjectJson } from "../../../src/project/immutable-artifacts.js"
import { createNativeAaFixture } from "./native-fixtures.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
describe("installed A/A command boundary", () => {
  it("requires an explicit statement before sealing and running a native v2 A/A pair", async () => {
    const { root, plan } = await createNativeAaFixture({ exploreCases: 1 })
    roots.push(root)
    await writeImmutableProjectJson(root, ".goppi/test.json", plan)
    const args = ["--plan", ".goppi/test.json", "--run", "gate-test", "--json"]
    const output: string[] = []
    const context = { cwd: root, stdout: (text: string) => output.push(text) }
    const pair = join(root, ".goppi/aa-pairs/gate-test")
    expect(await runAa(args, context)).toBe(3)
    expect(JSON.parse(output.join(""))).toMatchObject({ code: "VERSION_ONLY_FOR_THE_GATE" })
    await expect(stat(pair)).rejects.toMatchObject({ code: "ENOENT" })
    output.length = 0
    expect(await runAa([...args, "--for-self-improvement-gate"], context), output.join("")).toBe(0)
    const stored = JSON.parse(await readFile(join(pair, "plan.json"), "utf8"))
    expect(JSON.parse(await readFile(join(pair, "plan.gate.json"), "utf8"))).toMatchObject({
      plan_digest: stored.content_digest,
      stated_for_the_gate: true,
    })
    await rm(join(pair, "plan.gate.json"))
    expect(await runAa(args, context)).toBe(0)
  })
  it.each([
    [
      "--plan",
      ".goppi/input.json",
      "--run",
      "one",
      "--for-self-improvement-gate",
      "--for-self-improvement-gate",
    ],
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
