import { relative, sep } from "node:path"

import { BaseSequencer, type TestSpecification } from "vitest/node"

import {
  fileWeights,
  heaviestFirst,
  planShards,
  readRecordedDurations,
} from "./vitest-shard-plan.mjs"

/**
 * This repository's Vitest `sequence.sequencer`: a `--shard` run takes its share of a plan made
 * from recorded file times (`vitest-shard-plan.mjs`) instead of a slice of path-hash order, and
 * every run starts its heaviest files first so its workers finish close together. A file without
 * a recorded time weighs the mean, and without the durations file every file weighs the same.
 */
// biome-ignore lint/style/noDefaultExport: Vitest constructs the sequencer class its config names.
export default class DurationSequencer extends BaseSequencer {
  private recorded: ReadonlyMap<string, number> | undefined

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard
    if (shard === undefined) return files
    const byPath = this.byPath(files)
    const plan = planShards([...byPath.keys()], this.record(), shard.count)
    return (plan[shard.index - 1] ?? []).map((path) => this.specification(byPath, path))
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const byPath = this.byPath(files)
    const paths = [...byPath.keys()]
    return heaviestFirst(paths, fileWeights(paths, this.record())).map((path) =>
      this.specification(byPath, path),
    )
  }

  private record(): ReadonlyMap<string, number> {
    this.recorded ??= readRecordedDurations(this.ctx.config.root)
    return this.recorded
  }

  /** Each specification by its repository-relative path; this config has one project. */
  private byPath(files: readonly TestSpecification[]): Map<string, TestSpecification> {
    const byPath = new Map<string, TestSpecification>()
    for (const specification of files) {
      const path = relative(this.ctx.config.root, specification.moduleId).split(sep).join("/")
      if (byPath.has(path)) throw new Error(`Vitest listed ${path} twice`)
      byPath.set(path, specification)
    }
    return byPath
  }

  private specification(byPath: ReadonlyMap<string, TestSpecification>, path: string) {
    const specification = byPath.get(path)
    if (specification === undefined) throw new Error(`no Vitest specification for ${path}`)
    return specification
  }
}
