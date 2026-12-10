import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { writeImmutableProjectJson } from "../../src/project/immutable-artifacts.js"

it("gives regular and repair outcomes one immutable control-slot winner", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-calibration-outcome-race-"))
  try {
    const directory = join(root, ".goppi/task-world-tests/task-race/test-race")
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const path = ".goppi/task-world-tests/task-race/test-race/40-base.json"
    const regular = { schema: "goppi.task_world_calibration_control.v2", control_id: "base" }
    const repair = { schema: "goppi.task_world_calibration_repair_required.v1", control_id: "base" }
    const outcomes = await Promise.allSettled([
      writeImmutableProjectJson(root, path, regular, { parent: "require_existing" }),
      writeImmutableProjectJson(root, path, repair, { parent: "require_existing" }),
    ])
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1)
    expect(await readdir(directory)).toEqual(["40-base.json"])
    expect([`${canonicalJson(regular)}\n`, `${canonicalJson(repair)}\n`]).toContain(
      await readFile(join(root, path), "utf8"),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
