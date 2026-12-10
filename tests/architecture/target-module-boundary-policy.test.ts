import { afterEach, describe, expect, it } from "vitest"

import { createPilotBoundaryFixture, removeFixture } from "./module-boundaries-helpers.js"
import { buildModuleGraph } from "./semantic-graph.js"
import { reportSourcePlacement } from "./source-placement.js"
import { checkTargetModuleBoundary } from "./target-module-boundary-policy.js"

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(removeFixture))
})

describe("enforced foundation and host direction", () => {
  it("permits contracts to use foundation bytes while runtime can use contracts", async () => {
    const report = await fixtureReport({
      "content-addressing/hash.ts": "export const hash = 1",
      "contracts/state.ts":
        'import { hash } from "../content-addressing/hash.js"; export const state = hash',
      "runtime/run.ts": 'import { state } from "../contracts/state.js"; export const run = state',
    })
    expect(report).toEqual({
      schema: "goppi.target_module_boundary.v2",
      mode: "enforced_foundation_and_host_direction",
      enforced_modules: ["content-addressing", "contracts"],
      enforced_roles: ["host"],
      violations: [],
    })
  })

  it("rejects runtime dependencies from contracts even when type-only or dynamic", async () => {
    const report = await fixtureReport({
      "contracts/state.ts":
        'import type { Run } from "../runtime/run.js"; export type State = Run; export async function load() { return import("../runtime/run.js") }',
      "runtime/run.ts": "export type Run = number; export const run = 1",
    })
    expect(report.violations).toMatchObject([
      {
        source: "contracts/state.ts",
        target: "runtime/run.ts",
        source_module: "contracts",
        target_module: "runtime",
        kind: "dynamic",
        reason: "forbidden_target",
      },
      {
        source: "contracts/state.ts",
        target: "runtime/run.ts",
        source_module: "contracts",
        target_module: "runtime",
        kind: "import",
        type_only: true,
        reason: "forbidden_target",
      },
    ])
  })

  it("rejects a foundation module importing its higher contract owner", async () => {
    const report = await fixtureReport({
      "content-addressing/hash.ts":
        'import { state } from "../contracts/state.js"; export const hash = state',
      "contracts/state.ts": "export const state = 1",
    })
    expect(report.violations).toMatchObject([
      {
        source: "content-addressing/hash.ts",
        target: "contracts/state.ts",
        source_module: "content-addressing",
        target_module: "contracts",
        reason: "forbidden_target",
      },
    ])
  })

  it("rejects re-exports, import types, and unresolved relative paths from contracts", async () => {
    const report = await fixtureReport({
      "contracts/state.ts":
        'export { run } from "../runtime/run.js"; export type RunType = import("../runtime/run.js").Run; import { missing } from "../runtime/missing.js"; export const value = missing',
      "runtime/run.ts": "export type Run = number; export const run = 1",
    })
    expect(report.violations).toMatchObject([
      { kind: "import", target: "../runtime/missing.js", reason: "unresolved_relative" },
      { kind: "export", target: "runtime/run.ts", reason: "forbidden_target" },
      { kind: "import_type", target: "runtime/run.ts", reason: "forbidden_target" },
    ])
  })

  it("refuses a placement table that relabels the reviewed contracts directory", async () => {
    const { graph } = await fixtureGraph({
      "contracts/state.ts": 'import { run } from "../runtime/run.js"; export const state = run',
      "runtime/run.ts": "export const run = 1",
    })
    const reviewedTable = table()
    const changed = {
      ...reviewedTable,
      rules: reviewedTable.rules.map((rule) =>
        rule.id === "contracts" ? { ...rule, module: "runtime" } : rule,
      ),
    }
    const relabeled = reportSourcePlacement(graph.modules, changed)
    expect(() => checkTargetModuleBoundary(graph, relabeled)).toThrow(
      "TARGET_MODULE_BOUNDARY_PLACEMENT_DRIFT",
    )
  })

  it("rejects every inward host dependency form while allowing host composition", async () => {
    const inward = await fixtureReport({
      "application/usage.ts":
        'import type { Help } from "../commands/help.js"; export type Usage = Help; export { help } from "../commands/help.js"; export type Late = import("../commands/help.js").Help; export async function load() { return import("../commands/help.js") }',
      "commands/help.ts": "export type Help = string; export const help = 'help'",
    })
    expect(inward.violations).toHaveLength(4)
    expect(inward.violations.every((item) => item.reason === "inward_host_dependency")).toBe(true)
    expect(inward.violations.map((item) => item.kind).sort()).toEqual([
      "dynamic",
      "export",
      "import",
      "import_type",
    ])
    const outward = await fixtureReport({
      "application/usage.ts": "export const usage = 'usage'",
      "commands/help.ts":
        'import { usage } from "../application/usage.js"; export const help = usage',
    })
    expect(outward.violations).toEqual([])
  })

  it("refuses a placement relabel that would hide the host boundary", async () => {
    const { graph } = await fixtureGraph({
      "application/usage.ts":
        'import { help } from "../commands/help.js"; export const usage = help',
      "commands/help.ts": "export const help = 'help'",
    })
    const relabeled = reportSourcePlacement(graph.modules, {
      ...table(),
      rules: table().rules.map((rule) =>
        rule.id === "commands" ? { ...rule, role: "application" } : rule,
      ),
    })
    expect(() => checkTargetModuleBoundary(graph, relabeled)).toThrow(
      "TARGET_MODULE_BOUNDARY_PLACEMENT_DRIFT",
    )
  })

  it("rejects a target module cycle and an unresolved relative import outside foundation", async () => {
    const cycle = await fixtureGraph({
      "application/usage.ts": 'import { run } from "../runtime/run.js"; export const usage = run',
      "runtime/run.ts": 'import { usage } from "../application/usage.js"; export const run = usage',
    })
    expect(() => checkTargetModuleBoundary(cycle.graph, cycle.placement)).toThrow(
      "TARGET_MODULE_BOUNDARY_CYCLE",
    )
    const unresolved = await fixtureReport({
      "application/usage.ts":
        'import type { Help } from "../commands/missing.js"; export type Usage = Help',
    })
    expect(unresolved.violations).toMatchObject([
      {
        source: "application/usage.ts",
        target: "../commands/missing.js",
        type_only: true,
        reason: "unresolved_relative",
      },
    ])
  })

  it("refuses module-name merging that hides a cycle in the placement graph", async () => {
    const fixture = await fixtureGraph({
      "application/usage.ts": 'import { run } from "../runtime/run.js"; export const usage = run',
      "runtime/run.ts": 'import { usage } from "../application/usage.js"; export const run = usage',
    })
    const relabeled = reportSourcePlacement(fixture.graph.modules, {
      ...table(),
      rules: table().rules.map((rule) =>
        rule.id === "runtime" ? { ...rule, module: "application/orchestration" } : rule,
      ),
    })
    expect(() => checkTargetModuleBoundary(fixture.graph, relabeled)).toThrow(
      "TARGET_MODULE_BOUNDARY_PLACEMENT_DRIFT",
    )
  })

  it("rejects internal package self-imports that resolve through the host entry", async () => {
    const report = await fixtureReport({
      "application/usage.ts":
        'import type { Result } from "@ntts9990/goppi"; export type Usage = Result; export async function load() { return import("@ntts9990/goppi") }',
    })
    expect(report.violations).toMatchObject([
      {
        source: "application/usage.ts",
        target: "@ntts9990/goppi",
        kind: "dynamic",
        reason: "self_package_import",
      },
      {
        source: "application/usage.ts",
        target: "@ntts9990/goppi",
        kind: "import",
        type_only: true,
        reason: "self_package_import",
      },
    ])
  })

  it("withholds an enforced pass for unmapped or computed imports", async () => {
    const unmapped = await fixtureGraph({
      "contracts/state.ts": "export const state = 1",
      "unknown/file.ts": "export const unknown = 1",
    })
    expect(() => checkTargetModuleBoundary(unmapped.graph, unmapped.placement)).toThrow(
      'TARGET_MODULE_BOUNDARY_INCOMPLETE: {"unsupported_syntax":[],"unmapped_files":["unknown/file.ts"],"missing_registered_files":[]}',
    )
    const computed = await fixtureGraph({
      "contracts/state.ts":
        'const path = "../runtime/run.js"; export async function load() { return import(path) }',
      "runtime/run.ts": "export const run = 1",
    })
    expect(() => checkTargetModuleBoundary(computed.graph, computed.placement)).toThrow(
      'TARGET_MODULE_BOUNDARY_INCOMPLETE: {"unsupported_syntax":[{"source":"contracts/state.ts","kind":"computed_import","line":1}],"unmapped_files":[],"missing_registered_files":[]}',
    )
    const dynamicFunction = await fixtureGraph({
      "contracts/state.ts":
        'export const load = new Function("return import(\\"../runtime/run.js\\")")',
      "runtime/run.ts": "export const run = 1",
    })
    expect(dynamicFunction.graph.unsupported).toMatchObject([
      { source: "contracts/state.ts", kind: "dynamic_function" },
    ])
    expect(() =>
      checkTargetModuleBoundary(dynamicFunction.graph, dynamicFunction.placement),
    ).toThrow("TARGET_MODULE_BOUNDARY_INCOMPLETE")
    const importEquals = await fixtureGraph({
      "contracts/state.ts": 'import run = require("../runtime/run.js"); export const state = run',
      "runtime/run.ts": "export const run = 1",
    })
    expect(importEquals.graph.unsupported).toMatchObject([
      { source: "contracts/state.ts", kind: "import_equals" },
    ])
    expect(() => checkTargetModuleBoundary(importEquals.graph, importEquals.placement)).toThrow(
      "TARGET_MODULE_BOUNDARY_INCOMPLETE",
    )
  })
})

async function fixtureReport(files: Readonly<Record<string, string>>) {
  const { graph, placement } = await fixtureGraph(files)
  return checkTargetModuleBoundary(graph, placement)
}

async function fixtureGraph(files: Readonly<Record<string, string>>) {
  const fixture = await createPilotBoundaryFixture({
    "content-addressing/anchor.ts": "export const foundationAnchor = true",
    "contracts/anchor.ts": "export const contractAnchor = true",
    ...files,
  })
  temporaryRoots.push(fixture.directory)
  const graph = await buildModuleGraph(fixture.directory)
  return { graph, placement: reportSourcePlacement(graph.modules, table()) }
}

function table() {
  return {
    schema: "goppi.source_placement.v1",
    basis_commit: "0".repeat(40),
    source_root: "src",
    rules: [
      {
        id: "foundation",
        module: "content-addressing",
        role: "foundation",
        directories: ["content-addressing"],
      },
      { id: "contracts", module: "contracts", role: "domain", directories: ["contracts"] },
      { id: "runtime", module: "runtime", role: "execution", directories: ["runtime"] },
      {
        id: "application",
        module: "application/orchestration",
        role: "orchestration",
        directories: ["application"],
      },
      { id: "commands", module: "commands", role: "host", directories: ["commands"] },
    ],
  } as const
}
