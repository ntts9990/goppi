import { rename, rm } from "node:fs/promises"

import { afterEach, describe, expect, it, vi } from "vitest"

import { runLocalAaPair } from "../../../src/application/local-aa/index.js"
import * as nativeExecutor from "../../../src/runtime/native-executor.js"
import { createNativeAaFixture, readNativeAaObservations } from "./native-fixtures.js"

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

/** Stops a native pair as its second runner starts, after the first runner was recorded. */
async function stopAfterFirstRunner(root: string, plan: unknown, alias: string): Promise<void> {
  const original = nativeExecutor.createLocalNativeExecutor
  let runners = 0
  const spy = vi.spyOn(nativeExecutor, "createLocalNativeExecutor").mockImplementation((input) => {
    const executor = original(input)
    return {
      ...executor,
      execute: async (request, options) => {
        if (request.operation === "conformance" && ++runners === 2) throw new Error("fixture stop")
        return executor.execute(request, options)
      },
    }
  })
  await expect(
    runLocalAaPair({ forSelfImprovementGate: true, projectRoot: root, plan, alias }),
  ).rejects.toThrow()
  spy.mockRestore()
  const observed = await readNativeAaObservations(root, alias)
  expect(observed.filter((item) => item.operation === "runner")).toHaveLength(1)
}

describe("native A/A pair runner program", () => {
  it("resumes a pair where it began", async () => {
    const fixture = await createNativeAaFixture()
    roots.push(fixture.root)
    await stopAfterFirstRunner(fixture.root, fixture.plan, "in-place")

    await expect(
      runLocalAaPair({
        forSelfImprovementGate: true,
        projectRoot: fixture.root,
        plan: fixture.plan,
        alias: "in-place",
      }),
    ).resolves.toMatchObject({ planned_pairs: expect.any(Number) })
  }, 90_000)

  it("refuses a pair moved to another project location before any runner starts", async () => {
    const fixture = await createNativeAaFixture()
    await stopAfterFirstRunner(fixture.root, fixture.plan, "moved")
    const moved = `${fixture.root}-moved`
    await rename(fixture.root, moved)
    roots.push(moved)

    // A native runner names the harness by its absolute path, so this argv is not the recorded one.
    await expect(
      runLocalAaPair({
        forSelfImprovementGate: true,
        projectRoot: moved,
        plan: fixture.plan,
        alias: "moved",
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "LOCAL_AA_RUNNER_PROGRAM_CHANGED" }))
    const observed = await readNativeAaObservations(moved, "moved")
    expect(observed.filter((item) => item.operation === "runner")).toHaveLength(1)
  }, 90_000)
})
