import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { buildModuleGraph } from "./semantic-graph.js"
import { reportSourcePlacement } from "./source-placement.js"
import { reportTargetModuleGraph } from "./target-module-graph.js"

const temporaryRoots: string[] = []
const basisCommit = "0".repeat(40)

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})

describe("target module graph diagnostic", () => {
  it("finds a cycle through a static and a dynamic runtime import", async () => {
    const root = await sourceTree({
      "feature/agent.ts": 'import { run } from "../runtime/runner.js"; export const agent = run',
      "feature/types.ts": "export type FeatureType = string",
      "runtime/runner.ts": 'export async function run() { return import("../feature/agent.js") }',
      "runtime/types.ts":
        'import type { FeatureType } from "../feature/types.js"; export type R = FeatureType',
    })
    const graph = await buildModuleGraph(root)
    const placement = reportSourcePlacement(graph.modules, table())

    expect(reportTargetModuleGraph(graph, placement)).toMatchObject({
      schema: "goppi.target_module_graph_report.v1",
      mode: "report_only",
      analysis_status: "complete",
      modules: 2,
      unsupported_forms: 0,
      cross_module_runtime_edges: 2,
      cross_module_dynamic_edges: 1,
      runtime_module_sccs: [["feature", "runtime"]],
    })
  })

  it("does not count type-only imports and withholds SCCs for unmapped source", async () => {
    const root = await sourceTree({
      "feature/agent.ts":
        'import type { RuntimeType } from "../runtime/types.js"; export type Agent = RuntimeType',
      "runtime/types.ts": "export type RuntimeType = string",
    })
    const graph = await buildModuleGraph(root)
    expect(
      reportTargetModuleGraph(graph, reportSourcePlacement(graph.modules, table())),
    ).toMatchObject({
      analysis_status: "complete",
      cross_module_runtime_edges: 0,
      cross_module_dynamic_edges: 0,
      runtime_module_sccs: [],
    })

    await writeFile(join(root, "new-unmapped.ts"), "export const value = 1\n")
    const incompleteGraph = await buildModuleGraph(root)
    const incomplete = reportTargetModuleGraph(
      incompleteGraph,
      reportSourcePlacement(incompleteGraph.modules, table()),
    )
    expect(incomplete).toMatchObject({
      analysis_status: "incomplete_mapping",
      cross_module_runtime_edges: null,
      cross_module_dynamic_edges: null,
      runtime_module_sccs: null,
    })
    expect(() =>
      reportTargetModuleGraph(graph, reportSourcePlacement(incompleteGraph.modules, table())),
    ).toThrow("TARGET_MODULE_GRAPH_INVENTORY_MISMATCH")
  })

  it("counts emitted empty imports and exports in a runtime module cycle", async () => {
    const root = await sourceTree({
      "feature/agent.ts": `
        import { type RuntimeType } from "../runtime/types.js"
        export { type RuntimeType as PublicType } from "../runtime/types.js"
        export const agent = 1
      `,
      "runtime/types.ts":
        'import { agent } from "../feature/agent.js"; export type RuntimeType = typeof agent',
    })
    const graph = await buildModuleGraph(root)

    expect(
      reportTargetModuleGraph(graph, reportSourcePlacement(graph.modules, table())),
    ).toMatchObject({
      analysis_status: "complete",
      cross_module_runtime_edges: 3,
      runtime_module_sccs: [["feature", "runtime"]],
    })
  })

  it("withholds a zero-cycle claim when a computed import could close the cycle", async () => {
    const root = await sourceTree({
      "feature/agent.ts": 'import { run } from "../runtime/runner.js"; export const agent = run',
      "runtime/runner.ts":
        'const target = "../feature/agent.js"; export async function run() { return import(target) }',
    })
    const graph = await buildModuleGraph(root)
    const report = reportTargetModuleGraph(graph, reportSourcePlacement(graph.modules, table()))

    expect(graph.unsupported).toMatchObject([{ kind: "computed_import" }])
    expect(report).toMatchObject({
      analysis_status: "unsupported_syntax",
      unsupported_forms: 1,
      cross_module_runtime_edges: null,
      cross_module_dynamic_edges: null,
      runtime_module_sccs: null,
    })
  })
})

function table() {
  return {
    schema: "goppi.source_placement.v1",
    basis_commit: basisCommit,
    source_root: "src",
    rules: [
      { id: "feature", module: "feature", role: "application", directories: ["feature"] },
      { id: "runtime", module: "runtime", role: "execution", directories: ["runtime"] },
    ],
  } as const
}

async function sourceTree(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-target-modules-"))
  temporaryRoots.push(root)
  for (const [path, text] of Object.entries(files)) {
    const target = join(root, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, `${text}\n`)
  }
  return root
}
