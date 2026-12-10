import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  listRunInventoryJsonNames,
  type RunInventoryScanLimitError,
} from "../../../src/application/live-execution/inventory-file-names.js"
import { verifyPrivateDirectory } from "../../../src/project/private-filesystem.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("run inventory file-name scans", () => {
  it("shares one entry budget across directories and counts non-JSON entries", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-inventory-file-names-")))
    roots.add(root)
    const observations = join(root, "observations")
    const replays = join(root, "replays")
    await Promise.all([mkdir(observations, { mode: 0o700 }), mkdir(replays, { mode: 0o700 })])
    await Promise.all([
      writeFile(join(observations, "attempt-b.json"), "{}\n"),
      mkdir(join(observations, "non-json-entry")),
      writeFile(join(replays, "attempt-a.json"), "{}\n"),
    ])
    const budget = { remainingEntries: 2, deadline: Number.POSITIVE_INFINITY }
    const observedObservations = {
      path: observations,
      identity: await verifyPrivateDirectory(observations, basename(observations)),
    }
    const observedReplays = {
      path: replays,
      identity: await verifyPrivateDirectory(replays, basename(replays)),
    }

    await expect(
      listRunInventoryJsonNames(observedObservations, "observations", budget),
    ).resolves.toEqual(["attempt-b.json"])
    expect(budget.remainingEntries).toBe(0)
    await expect(
      listRunInventoryJsonNames(observedReplays, "replays", budget),
    ).rejects.toMatchObject({
      reason: "entry_limit",
    } satisfies Partial<RunInventoryScanLimitError>)
    expect(budget.remainingEntries).toBe(-1)
  })
})
