import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, it } from "vitest"
import type { TestSpecification, Vitest } from "vitest/node"

import DurationSequencer from "../../scripts/vitest-duration-sequencer.js"
import { DURATIONS_PATH, DURATIONS_SCHEMA, planShards } from "../../scripts/vitest-shard-plan.mjs"

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function project(seconds: Readonly<Record<string, number>> | null) {
  const root = await mkdtemp(join(tmpdir(), "goppi-sequencer-"))
  roots.push(root)
  await mkdir(join(root, "tests"))
  if (seconds !== null)
    await writeFile(
      join(root, DURATIONS_PATH),
      JSON.stringify({ schema: DURATIONS_SCHEMA, seconds }),
    )
  return root
}

function sequencer(root: string, shard?: { index: number; count: number }) {
  const context = { config: { root, ...(shard === undefined ? {} : { shard }) } }
  return new DurationSequencer(context as unknown as Vitest)
}

const specifications = (root: string, paths: readonly string[]) =>
  paths.map((path) => ({ moduleId: join(root, path) }) as unknown as TestSpecification)

const paths = (root: string, files: readonly TestSpecification[]) =>
  files.map((file) => file.moduleId.slice(root.length + 1))

it("takes the share of the recorded-time plan that its shard index names", async () => {
  const seconds = { "tests/a.test.ts": 9, "tests/b.test.ts": 7, "tests/c.test.ts": 6 }
  const root = await project(seconds)
  const files = ["tests/c.test.ts", "tests/new.test.ts", "tests/a.test.ts", "tests/b.test.ts"]
  const plan = planShards(files, new Map(Object.entries(seconds)), 2)
  for (const [index, share] of plan.entries()) {
    const shard = sequencer(root, { index: index + 1, count: 2 })
    expect(paths(root, await shard.shard(specifications(root, files)))).toEqual(share)
  }
  // The new file weighs the mean of the recorded ones, 22 / 3, so it follows a and precedes b.
  expect(plan).toEqual([
    ["tests/a.test.ts", "tests/c.test.ts"],
    ["tests/new.test.ts", "tests/b.test.ts"],
  ])
})

it("gives each shard job its share of one plan, whatever order Vitest lists the files in", async () => {
  const root = await project({
    "tests/a.test.ts": 1,
    "tests/b.test.ts": 1.2,
    "tests/c.test.ts": 1.1,
  })
  const shares = async (files: readonly string[]) => {
    const taken: string[][] = []
    for (const index of [1, 2, 3])
      taken.push(
        paths(root, await sequencer(root, { index, count: 3 }).shard(specifications(root, files))),
      )
    return taken
  }
  const listed = await shares([
    "tests/a.test.ts",
    "tests/b.test.ts",
    "tests/c.test.ts",
    "tests/z.test.ts",
  ])
  expect(
    await shares(["tests/c.test.ts", "tests/b.test.ts", "tests/a.test.ts", "tests/z.test.ts"]),
  ).toEqual(listed)
  expect(listed.flat().sort()).toEqual([
    "tests/a.test.ts",
    "tests/b.test.ts",
    "tests/c.test.ts",
    "tests/z.test.ts",
  ])
})

it("leaves an unsharded run whole and starts its heaviest files first", async () => {
  const root = await project({ "tests/a.test.ts": 1, "tests/b.test.ts": 3 })
  const files = specifications(root, ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts"])
  const unsharded = sequencer(root)
  expect(await unsharded.shard(files)).toBe(files)
  // c has no recorded time and weighs the mean, 2.
  expect(paths(root, await unsharded.sort(files))).toEqual([
    "tests/b.test.ts",
    "tests/c.test.ts",
    "tests/a.test.ts",
  ])
})

it("still shards and sorts without the durations file, every file weighing the same", async () => {
  const root = await project(null)
  const files = ["tests/d.test.ts", "tests/c.test.ts", "tests/b.test.ts", "tests/a.test.ts"]
  const first = sequencer(root, { index: 1, count: 2 })
  expect(paths(root, await first.shard(specifications(root, files)))).toEqual([
    "tests/a.test.ts",
    "tests/c.test.ts",
  ])
  expect(paths(root, await first.sort(specifications(root, files)))).toEqual([
    "tests/a.test.ts",
    "tests/b.test.ts",
    "tests/c.test.ts",
    "tests/d.test.ts",
  ])
})
