import { afterEach, expect, it, vi } from "vitest"

import { declareAndReview, external, externalWorkspace, IMPORT_ALIAS, slotArgs } from "./fixture.js"
import { declareAndReviewStaged, stagedSlotArgs, stagedSpec } from "./staged-fixture.js"

/** Holds two writes until both commands have read the same journal, then lets them go in turn. */
const race = vi.hoisted(() => ({ waiting: undefined as (() => void)[] | undefined }))
vi.mock("../../../src/project/immutable-artifacts.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../src/project/immutable-artifacts.js")>()
  return {
    ...actual,
    writeImmutableProjectJson: async (
      ...args: Parameters<typeof actual.writeImmutableProjectJson>
    ) => {
      if (race.waiting === undefined) return actual.writeImmutableProjectJson(...args)
      const { waiting } = race
      const turn = new Promise<void>((resolve) => waiting.push(resolve))
      if (waiting.length === 2) waiting.shift()?.()
      await turn
      return actual.writeImmutableProjectJson(...args).finally(() => waiting.shift()?.())
    },
  }
})

const workspace = externalWorkspace()
afterEach(async () => {
  race.waiting = undefined
  await workspace.cleanup()
})

it("names the write that lost to another command and stores nothing for it", async () => {
  const root = await workspace.project()
  await declareAndReview(root)
  race.waiting = []
  const results = await Promise.all(
    (["baseline", "candidate"] as const).map((arm) =>
      external(root, "reserve", ...slotArgs("pipe-b", arm)),
    ),
  )
  race.waiting = undefined
  const [stored, lost] = results.toSorted((a, b) => a.exit - b.exit)
  expect(lost).toMatchObject({
    exit: 3,
    data: {
      failure_code: "EXTERNAL_IMPORT_CHANGED",
      remediation: expect.stringContaining("goppi external show"),
    },
  })
  const shown = await external(root, "show", "--import", IMPORT_ALIAS, "--include-slots")
  expect(shown.data.slots).toEqual([{ sequence: 2, kind: "reserve", slot: stored?.data.slot }])
})

it("names the staged write that lost to another command", async () => {
  const root = await workspace.temporary("goppi-external-staged-")
  await declareAndReviewStaged(root, stagedSpec())
  race.waiting = []
  const results = await Promise.all(
    (["baseline", "candidate"] as const).map((arm) =>
      external(root, "staged-reserve", ...stagedSlotArgs("same_batch", "explore-a", arm)),
    ),
  )
  race.waiting = undefined
  expect(results.map((item) => item.exit).toSorted()).toEqual([0, 3])
  expect(results.find((item) => item.exit === 3)?.data).toMatchObject({
    failure_code: "EXTERNAL_IMPORT_CHANGED",
    remediation: expect.stringContaining("goppi external show"),
  })
})
