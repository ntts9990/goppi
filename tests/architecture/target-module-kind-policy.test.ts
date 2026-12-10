import { readFile } from "node:fs/promises"
import { posix } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  createPilotBoundaryFixture,
  ratchetLedgerText,
  removeFixture,
} from "./module-boundaries-helpers.js"
import { type RatchetEntry, readRatchetLedger } from "./ratchet-ledger.js"
import { ratchetLedgers } from "./ratchets.js"
import { buildModuleGraph } from "./semantic-graph.js"
import type { ModuleGraph } from "./semantic-types.js"
import type { SourcePlacementReport } from "./source-placement.js"
import { reportSourcePlacement } from "./source-placement.js"
import { checkTargetModuleKinds, parseTargetModulePolicy } from "./target-module-kind-policy.js"

const temporaryRoots: string[] = []
const upwardMessage =
  "Move the needed contract down to a kind the importer may depend on, or have the caller pass a value or port; do not relabel the module kind to pass."
const forbiddenMessage =
  "The target architecture forbids this kind pair: hosts reach application work through the assembly or app kernel, and the app kernel does not depend on outer services; route through an allowed kind instead of adding a frozen exception."
const unfrozenMessage =
  "A new dependency between features is not allowed; extract the shared contract to a capability or core owner."

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(removeFixture))
})

describe("enforced target module kinds and frozen edges", () => {
  it("pins all 46 target modules to their reviewed kind", async () => {
    const policy = parseTargetModulePolicy(await repositoryJson("./target-module-policy.json"))
    const reviewedKinds = {
      host: ["cli", "commands", "extension", "mcp", "root:cli", "root:extension", "root:index"],
      assembly: ["application/agent-surface", "application/assembly", "application/orchestration"],
      feature: [
        "application/baseline-discovery",
        "application/fixture-pilot",
        "application/local-aa",
        "application/observations",
        "application/offline-assessment",
        "application/paired-cycle",
        "application/run-views",
        "application/task-world",
      ],
      capability: [
        "cap:evalset-authoring",
        "cap:execution",
        "cap:local-integrity",
        "cap:observation-store",
        "cap:plan-model",
        "cap:runs",
        "cap:stage-loop",
      ],
      "app-kernel": ["application/kernel"],
      "outer-service": ["artifacts", "measurement", "report", "runner"],
      core: [
        "adapters",
        "binding",
        "calibration",
        "case-inventory",
        "contracts",
        "evalset",
        "evidence",
        "gates",
        "lifecycle",
        "project",
        "proposals",
        "runtime",
        "security",
        "verifier",
      ],
      "shared-kernel": ["content-addressing", "root:package-info"],
    }

    expect(
      Object.fromEntries(
        Object.entries(policy.modules).map(([module, { kind }]) => [module, kind]),
      ),
    ).toEqual(
      Object.fromEntries(
        Object.entries(reviewedKinds).flatMap(([kind, modules]) =>
          modules.map((module) => [module, kind]),
        ),
      ),
    )
  })

  it("applies the r12 Plate 13 matrix to every pair of distinct kinds", async () => {
    const directoriesInKindOrder = {
      host: "cli",
      assembly: "application/assembly",
      feature: "application/baseline-discovery",
      capability: "application/runs",
      "app-kernel": "application/kernel",
      "outer-service": "measurement",
      core: "runtime",
      "shared-kernel": "content-addressing",
    }
    const directories = Object.values(directoriesInKindOrder)
    const report = await fixtureReport(
      Object.fromEntries(
        directories.map((source) => [
          `${source}/matrix.ts`,
          directories
            .filter((target) => target !== source)
            .map((target) => `import "${posix.relative(source, target)}/anchor.js"`)
            .join("\n"),
        ]),
      ),
    )
    const kinds = Object.keys(directoriesInKindOrder)
    const downwardForbidden = [
      "host->feature",
      "host->capability",
      "host->outer-service",
      "host->core",
      "app-kernel->outer-service",
    ]

    expect(
      report.violations
        .map(({ source_kind, target_kind, reason }) => `${source_kind}->${target_kind} ${reason}`)
        .sort(),
    ).toEqual(
      kinds
        .flatMap((source, row) =>
          kinds.flatMap((target, column) =>
            row > column
              ? [`${source}->${target} upward_kind_dependency`]
              : downwardForbidden.includes(`${source}->${target}`)
                ? [`${source}->${target} forbidden_kind_dependency`]
                : [],
          ),
        )
        .sort(),
    )
    expect(report.violations).toHaveLength(33)
  })

  it("rejects upward kind dependencies in every import form", async () => {
    const report = await fixtureReport({
      "application/execution/inline.ts":
        'import { type Model } from "../baseline-discovery/model.js"; export type Inline = Model',
      "application/kernel/config.ts":
        'export async function load() { return import("../runs/store.js") }',
      "application/runs/store.ts":
        'import type { Model } from "../baseline-discovery/model.js"; export type Stored = Model; export const store = 1',
      "application/baseline-discovery/model.ts": "export type Model = string",
      "content-addressing/star.ts": 'export * from "../runtime/anchor.js"',
      "measurement/view.ts": 'export { contract } from "../application/local-aa/contracts.js"',
      "runtime/namespace.ts": 'export * as kernel from "../application/kernel/anchor.js"',
      "runtime/run.ts": 'import { score } from "../measurement/score.js"; export const run = score',
      "measurement/score.ts": "export const score = 1",
      "runtime/types.ts":
        'export type Command = import("../application/assembly/command.js").Command',
      "application/assembly/command.ts": "export type Command = string",
    })

    expect(report.violations).toMatchObject([
      {
        source: "application/execution/inline.ts",
        target: "application/baseline-discovery/model.ts",
        source_module: "cap:execution",
        target_module: "application/baseline-discovery",
        source_kind: "capability",
        target_kind: "feature",
        kind: "import",
        type_only: false,
        reason: "upward_kind_dependency",
      },
      {
        source: "application/kernel/config.ts",
        target: "application/runs/store.ts",
        source_module: "application/kernel",
        target_module: "cap:runs",
        source_kind: "app-kernel",
        target_kind: "capability",
        kind: "dynamic",
        type_only: false,
        reason: "upward_kind_dependency",
      },
      {
        source: "application/runs/store.ts",
        target: "application/baseline-discovery/model.ts",
        source_module: "cap:runs",
        target_module: "application/baseline-discovery",
        source_kind: "capability",
        target_kind: "feature",
        kind: "import",
        type_only: true,
        reason: "upward_kind_dependency",
      },
      {
        source: "content-addressing/star.ts",
        target: "runtime/anchor.ts",
        source_module: "content-addressing",
        target_module: "runtime",
        source_kind: "shared-kernel",
        target_kind: "core",
        kind: "export",
        type_only: false,
        reason: "upward_kind_dependency",
      },
      {
        source: "measurement/view.ts",
        target: "application/local-aa/contracts.ts",
        source_module: "measurement",
        target_module: "application/local-aa",
        source_kind: "outer-service",
        target_kind: "feature",
        kind: "export",
        type_only: false,
        reason: "upward_kind_dependency",
      },
      {
        source: "runtime/namespace.ts",
        target: "application/kernel/anchor.ts",
        source_module: "runtime",
        target_module: "application/kernel",
        source_kind: "core",
        target_kind: "app-kernel",
        kind: "export",
        type_only: false,
        reason: "upward_kind_dependency",
      },
      {
        source: "runtime/run.ts",
        target: "measurement/score.ts",
        source_module: "runtime",
        target_module: "measurement",
        source_kind: "core",
        target_kind: "outer-service",
        kind: "import",
        type_only: false,
        reason: "upward_kind_dependency",
      },
      {
        source: "runtime/types.ts",
        target: "application/assembly/command.ts",
        source_module: "runtime",
        target_module: "application/assembly",
        source_kind: "core",
        target_kind: "assembly",
        kind: "import_type",
        type_only: true,
        reason: "upward_kind_dependency",
      },
    ])
    expect(report.violations.every(({ message }) => message === upwardMessage)).toBe(true)
  })

  it("forbids the downward pairs of the r12 matrix except frozen file edges", async () => {
    const report = await fixtureReport(
      {
        "cli/main.ts":
          'import { run } from "../runtime/run.js"; import { other } from "../runtime/other.js"; import { score } from "../measurement/score.js"; export const main = [run, other, score]',
        "commands/help.ts":
          'import { contract } from "../application/local-aa/contracts.js"; export const help = contract',
        "application/kernel/config.ts":
          'import { score } from "../../measurement/score.js"; export const config = score',
        "runtime/run.ts": "export const run = 1",
        "runtime/other.ts": "export const other = 1",
        "measurement/score.ts": "export const score = 1",
      },
      [
        ["cli/main.ts", "application/local-aa/contracts.ts"],
        ["cli/main.ts", "runtime/run.ts"],
      ],
    )

    expect(report.violations).toMatchObject([
      {
        source: "application/kernel/config.ts",
        target: "measurement/score.ts",
        source_module: "application/kernel",
        target_module: "measurement",
        source_kind: "app-kernel",
        target_kind: "outer-service",
        reason: "forbidden_kind_dependency",
      },
      {
        source: "cli/main.ts",
        target: "measurement/score.ts",
        source_module: "cli",
        target_module: "measurement",
        source_kind: "host",
        target_kind: "outer-service",
        reason: "forbidden_kind_dependency",
      },
      {
        source: "cli/main.ts",
        target: "runtime/other.ts",
        source_module: "cli",
        target_module: "runtime",
        source_kind: "host",
        target_kind: "core",
        reason: "forbidden_kind_dependency",
      },
      {
        source: "commands/help.ts",
        target: "application/local-aa/contracts.ts",
        source_module: "commands",
        target_module: "application/local-aa",
        source_kind: "host",
        target_kind: "feature",
        reason: "forbidden_kind_dependency",
      },
    ])
    expect(report.violations.every(({ message }) => message === forbiddenMessage)).toBe(true)
    expect(report.stale_frozen_edges).toEqual([
      ["cli/main.ts", "application/local-aa/contracts.ts"],
    ])
    expect(report.stats).toEqual({
      cross_module_edges: 5,
      feature_to_feature_edges: 0,
      frozen_edges: 1,
    })
  })

  it("permits downward and same-kind edges outside features", async () => {
    const report = await fixtureReport({
      "application/local-aa/service.ts":
        'import { run } from "../../runtime/run.js"; export const service = run',
      "runtime/run.ts": "export const run = 1",
      "application/runs/store.ts":
        'import { execute } from "../execution/run.js"; export const store = execute',
      "application/execution/run.ts": "export const execute = 1",
      "commands/help.ts": 'import { main } from "../cli/main.js"; export const help = main',
      "cli/main.ts": "export const main = 1",
    })

    expect(report).toMatchObject({
      schema: "goppi.target_module_kinds.v2",
      mode: "enforced_kind_direction_and_frozen_edges",
      kind_order: [
        "host",
        "assembly",
        "feature",
        "capability",
        "app-kernel",
        "outer-service",
        "core",
        "shared-kernel",
      ],
    })
    expect(report.violations).toEqual([])
    expect(report.stats).toEqual({
      cross_module_edges: 3,
      feature_to_feature_edges: 0,
      frozen_edges: 0,
    })
  })

  it("leaves external packages and unresolved relative paths to the boundary report", async () => {
    const report = await fixtureReport({
      "content-addressing/hash.ts":
        'import { createHash } from "node:crypto"; import { missing } from "../runtime/missing.js"; export const hash = [createHash, missing]',
    })

    expect(report.violations).toEqual([])
    expect(report.stats.cross_module_edges).toBe(0)
  })

  it("rejects a dependency between features that is not frozen", async () => {
    const report = await fixtureReport({
      "application/baseline-discovery/service.ts":
        'import { contract } from "../local-aa/contracts.js"; export const service = contract',
    })

    expect(report.violations).toEqual([
      {
        source: "application/baseline-discovery/service.ts",
        target: "application/local-aa/contracts.ts",
        source_module: "application/baseline-discovery",
        target_module: "application/local-aa",
        source_kind: "feature",
        target_kind: "feature",
        kind: "import",
        type_only: false,
        reason: "unfrozen_feature_dependency",
        message: unfrozenMessage,
      },
    ])
  })

  it("passes a dependency between features only as its frozen file edge", async () => {
    const report = await fixtureReport(
      {
        "application/baseline-discovery/service.ts":
          'import { contract } from "../local-aa/contracts.js"; import { owner } from "../local-aa/owner.js"; export const service = [contract, owner]',
        "application/local-aa/owner.ts": "export const owner = 1",
      },
      [
        [
          "application/baseline-discovery/service.ts",
          "application/local-aa/owner.ts",
          "unfrozen_feature_dependency",
        ],
      ],
    )

    expect(report.violations.map(({ target, reason }) => ({ target, reason }))).toEqual([
      { target: "application/local-aa/contracts.ts", reason: "unfrozen_feature_dependency" },
    ])
    expect(report.stale_frozen_edges).toEqual([])
    expect(report.stats).toEqual({
      cross_module_edges: 2,
      feature_to_feature_edges: 2,
      frozen_edges: 1,
    })
  })

  it("freezes every import form between the same two files with one entry", async () => {
    const report = await fixtureReport(
      {
        "cli/main.ts": [
          'import type { Run } from "../runtime/run.js"',
          'import { run } from "../runtime/run.js"',
          'export { run as again } from "../runtime/run.js"',
          'export type Later = import("../runtime/run.js").Run',
          'export const load = () => import("../runtime/run.js")',
          "export const main: Run = run",
        ].join("\n"),
        "runtime/run.ts": "export type Run = number; export const run = 1",
      },
      [["cli/main.ts", "runtime/run.ts"]],
    )

    expect(report.violations).toEqual([])
    expect(report.stale_frozen_edges).toEqual([])
    expect(report.stats).toEqual({
      cross_module_edges: 5,
      feature_to_feature_edges: 0,
      frozen_edges: 1,
    })
  })

  it("reports a stored edge as stale unless it is a remaining downward or feature violation", async () => {
    const stored: readonly FrozenFixture[] = [
      ["application/execution/run.ts", "runtime/run.ts"],
      ["cli/ghost.ts", "runtime/run.ts"],
      ["runtime/run.ts", "measurement/score.ts"],
      ["runtime/run.ts", "runtime/anchor.ts"],
    ]
    const report = await fixtureReport(
      {
        "application/execution/run.ts":
          'import { run } from "../../runtime/run.js"; export const execute = run',
        "runtime/run.ts":
          'import { anchor } from "./anchor.js"; import { score } from "../measurement/score.js"; export const run = [anchor, score]',
        "measurement/score.ts": "export const score = 1",
      },
      stored,
    )

    expect(
      report.violations.map(({ source, target, reason }) => ({ source, target, reason })),
    ).toEqual([
      {
        source: "runtime/run.ts",
        target: "measurement/score.ts",
        reason: "upward_kind_dependency",
      },
    ])
    expect(report.stale_frozen_edges).toEqual(stored)
    expect(report.stats.frozen_edges).toBe(0)
  })

  it("matches a stored edge only under the reason the edge is forbidden for", async () => {
    const report = await fixtureReport(
      {
        "cli/main.ts": 'import { run } from "../runtime/run.js"; export const main = run',
        "runtime/run.ts": "export const run = 1",
      },
      [["cli/main.ts", "runtime/run.ts", "unfrozen_feature_dependency"]],
    )

    expect(report.violations.map(({ source, reason }) => `${source} ${reason}`)).toEqual([
      "cli/main.ts forbidden_kind_dependency",
    ])
    expect(report.stale_frozen_edges).toEqual([["cli/main.ts", "runtime/run.ts"]])
  })

  it.each([
    ["a placed module without a kind", withoutModule("runtime"), "module without a kind: runtime"],
    [
      "a module the placement does not hold",
      withModule("ghost", { kind: "core" }),
      "unknown module: ghost",
    ],
    [
      "a runtime module relabeled as a feature",
      withModule("runtime", { kind: "feature" }),
      "runtime/anchor.ts cannot belong to runtime as feature",
    ],
  ])("refuses a policy that drifts from placement: %s", async (_label, value, reason) => {
    const { graph, placement } = await fixtureGraph({})

    expect(() => kindReport(graph, placement, value)).toThrow(
      `TARGET_MODULE_POLICY_DRIFT: ${reason}`,
    )
  })

  it("keys frozen edges by file, so placement edits neither borrow nor widen them", async () => {
    const fixture = await fixtureGraph({
      "cli/main.ts": 'import { run } from "../runtime/run.js"; export const main = run',
      "commands/probe.ts": 'import { run } from "../runtime/run.js"; export const probe = run',
      "runtime/run.ts": "export const run = 1",
    })
    const verdict = (rule: unknown, value: unknown = policy()) => {
      const placement = reportSourcePlacement(fixture.graph.modules, {
        ...table(),
        rules: [...table().rules, rule],
      })
      const report = kindReport(fixture.graph, placement, value, [
        ["cli/main.ts", "runtime/run.ts"],
      ])
      return [
        ...report.violations.map(
          ({ source, source_module, target_module, reason }) =>
            `${source} ${source_module}->${target_module} ${reason}`,
        ),
        ...report.stale_frozen_edges.map((edge) => `stale ${edge.join(" -> ")}`),
      ]
    }

    // A host file placed in the module of a frozen edge's source cannot borrow that edge.
    expect(
      verdict({ id: "moved", module: "cli", role: "host", files: ["commands/probe.ts"] }),
    ).toEqual(["commands/probe.ts cli->runtime forbidden_kind_dependency"])
    // Placing the frozen edge's own source in another host module leaves the same edge.
    expect(
      verdict({ id: "moved", module: "commands", role: "host", files: ["cli/main.ts"] }),
    ).toEqual(["commands/probe.ts commands->runtime forbidden_kind_dependency"])
    // Placing its target in another core module does not open that module to other host files.
    expect(
      verdict(
        { id: "moved", module: "contracts", role: "domain", files: ["runtime/run.ts"] },
        withModule("contracts", { kind: "core" }),
      ),
    ).toEqual(["commands/probe.ts commands->contracts forbidden_kind_dependency"])
  })

  it("refuses placement that moves a path outside the kinds its top-level location holds", async () => {
    const base = await fixtureGraph({})
    const relabeled = reportSourcePlacement(base.graph.modules, {
      ...table(),
      rules: table().rules.map((rule) =>
        rule.id === "runtime" ? { ...rule, module: "application/baseline-discovery" } : rule,
      ),
    })
    expect(() => kindReport(base.graph, relabeled, withoutModule("runtime"))).toThrow(
      "TARGET_MODULE_POLICY_DRIFT: runtime/anchor.ts cannot belong to application/baseline-discovery as feature",
    )

    for (const [path, rule] of [
      [
        "plugins/hook.ts",
        { id: "plugins", module: "plugins", role: "domain", directories: ["plugins"] },
      ],
      ["tools.ts", { id: "tools", module: "plugins", role: "domain", files: ["tools.ts"] }],
    ] as const) {
      const fixture = await fixtureGraph({ [path]: "export const added = 1" })
      const unclassified = reportSourcePlacement(fixture.graph.modules, {
        ...table(),
        rules: [...table().rules, rule],
      })
      expect(() =>
        kindReport(fixture.graph, unclassified, withModule("plugins", { kind: "core" })),
      ).toThrow(`TARGET_MODULE_POLICY_DRIFT: ${path} cannot belong to plugins as core`)
    }
  })

  it.each([
    [
      "the v1 schema",
      { ...policy(), schema: "goppi.target_module_policy.v1" },
      "invalid policy header",
    ],
    [
      "an unknown policy key",
      { ...policy(), basis_commit: "0".repeat(40) },
      "invalid policy header",
    ],
    ["modules given as an array", { ...policy(), modules: [] }, "invalid policy header"],
    [
      "a module entry that is not an object",
      withModule("runtime", "core"),
      "invalid module entry: runtime",
    ],
    [
      "an unknown module key",
      withModule("runtime", { kind: "core", owner: "x" }),
      "invalid module entry: runtime",
    ],
    ["an unknown kind", withModule("runtime", { kind: "service" }), "unknown kind for runtime"],
  ])("rejects an invalid policy: %s", (_label, value, reason) => {
    expect(() => parseTargetModulePolicy(value)).toThrow(`TARGET_MODULE_POLICY_INVALID: ${reason}`)
  })

  it("refuses a stored upward edge and an until other than a WP-C4 group", () => {
    const reason = "A frozen fixture edge with a reason long enough."
    const text = ratchetLedgerText("target_module_frozen_edges", [
      ["cli/main.ts runtime/run.ts", "forbidden_kind_dependency", 1, "design", reason],
      ["runtime/run.ts cli/main.ts", "upward_kind_dependency", 1, "C4.3", `${reason} Again.`],
    ])

    expect(readRatchetLedger(text, ratchetLedgers.target_module_frozen_edges).invalid).toEqual([
      "entry 0 (cli/main.ts runtime/run.ts forbidden_kind_dependency): until is one of C4.1, C4.2, C4.3, C4.4, not design",
      "entry 1 (runtime/run.ts cli/main.ts upward_kind_dependency): upward_kind_dependency is a hard rule; remove the finding instead of listing it",
    ])
  })

  it.each([
    [
      "a declaration file",
      {
        "application/assembly/command-types.d.ts": "export type Command = string",
        "runtime/types.ts":
          'import type { Command } from "../application/assembly/command-types.js"; export type Local = Command',
      },
    ],
    [
      "a JSON file",
      {
        "measurement/data.json": '{"score":1}',
        "runtime/data.ts":
          'import data from "../measurement/data.json" with { type: "json" }; export const local = data',
      },
    ],
  ])(
    "withholds a kind verdict for an import of %s outside the source inventory",
    async (_label, files) => {
      const { graph, placement } = await fixtureGraph(files)

      expect(() => kindReport(graph, placement)).toThrow("TARGET_MODULE_KINDS_INCOMPLETE")
    },
  )

  it("withholds a kind verdict for unmapped, missing registered files or computed imports", async () => {
    const unmapped = await fixtureGraph({ "unknown/file.ts": "export const unknown = 1" })
    expect(() => kindReport(unmapped.graph, unmapped.placement)).toThrow(
      "TARGET_MODULE_KINDS_INCOMPLETE",
    )

    const registered = await fixtureGraph({})
    const missing = reportSourcePlacement(registered.graph.modules, {
      ...table(),
      rules: [
        ...table().rules,
        { id: "ghost", module: "runtime", role: "execution", files: ["runtime/ghost.ts"] },
      ],
    })
    expect(missing.missing_registered_files).toEqual(["runtime/ghost.ts"])
    expect(() => kindReport(registered.graph, missing)).toThrow("TARGET_MODULE_KINDS_INCOMPLETE")

    const computed = await fixtureGraph({
      "runtime/run.ts":
        'const path = "../application/assembly/anchor.js"; export async function load() { return import(path) }',
    })
    expect(computed.graph.unsupported).toMatchObject([
      { source: "runtime/run.ts", kind: "computed_import" },
    ])
    expect(() => kindReport(computed.graph, computed.placement)).toThrow(
      "TARGET_MODULE_KINDS_INCOMPLETE",
    )
  })
})

async function repositoryJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"))
}

/** A stored file edge, frozen as forbidden_kind_dependency unless it names another rule. */
type FrozenFixture = readonly [source: string, target: string, rule?: string]

async function fixtureReport(
  files: Readonly<Record<string, string>>,
  edges: readonly FrozenFixture[] = [],
) {
  const { graph, placement } = await fixtureGraph(files)
  return kindReport(graph, placement, policy(), edges)
}

function kindReport(
  graph: ModuleGraph,
  placement: SourcePlacementReport,
  value: unknown = policy(),
  edges: readonly FrozenFixture[] = [],
) {
  return checkTargetModuleKinds(
    graph,
    placement,
    parseTargetModulePolicy(value),
    edges.map(frozenEntry),
  )
}

function frozenEntry([
  source,
  target,
  rule = "forbidden_kind_dependency",
]: FrozenFixture): RatchetEntry {
  return { subject: `${source} ${target}`, rule, count: 1, until: "C4.1", reason: "A frozen edge." }
}

async function fixtureGraph(files: Readonly<Record<string, string>>) {
  const fixture = await createPilotBoundaryFixture({
    "cli/anchor.ts": "export const anchor = 1",
    "commands/anchor.ts": "export const anchor = 1",
    "application/assembly/anchor.ts": "export const anchor = 1",
    "application/baseline-discovery/anchor.ts": "export const anchor = 1",
    "application/local-aa/contracts.ts": "export const contract = 1",
    "application/runs/anchor.ts": "export const anchor = 1",
    "application/execution/anchor.ts": "export const anchor = 1",
    "application/kernel/anchor.ts": "export const anchor = 1",
    "measurement/anchor.ts": "export const anchor = 1",
    "runtime/anchor.ts": "export const anchor = 1",
    "content-addressing/anchor.ts": "export const anchor = 1",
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
      { id: "cli", module: "cli", role: "host", directories: ["cli"] },
      { id: "commands", module: "commands", role: "host", directories: ["commands"] },
      {
        id: "assembly",
        module: "application/assembly",
        role: "composition",
        directories: ["application/assembly"],
      },
      {
        id: "baseline-discovery",
        module: "application/baseline-discovery",
        role: "application",
        directories: ["application/baseline-discovery"],
      },
      {
        id: "local-aa",
        module: "application/local-aa",
        role: "application",
        directories: ["application/local-aa"],
      },
      { id: "runs", module: "cap:runs", role: "storage", directories: ["application/runs"] },
      {
        id: "execution",
        module: "cap:execution",
        role: "execution",
        directories: ["application/execution"],
      },
      {
        id: "kernel",
        module: "application/kernel",
        role: "application",
        directories: ["application/kernel"],
      },
      { id: "measurement", module: "measurement", role: "domain", directories: ["measurement"] },
      { id: "runtime", module: "runtime", role: "execution", directories: ["runtime"] },
      {
        id: "foundation",
        module: "content-addressing",
        role: "foundation",
        directories: ["content-addressing"],
      },
    ],
  } as const
}

function policy() {
  return {
    schema: "goppi.target_module_policy.v2",
    modules: {
      cli: { kind: "host" },
      commands: { kind: "host" },
      "application/assembly": { kind: "assembly" },
      "application/baseline-discovery": { kind: "feature" },
      "application/local-aa": { kind: "feature" },
      "cap:runs": { kind: "capability" },
      "cap:execution": { kind: "capability" },
      "application/kernel": { kind: "app-kernel" },
      measurement: { kind: "outer-service" },
      runtime: { kind: "core" },
      "content-addressing": { kind: "shared-kernel" },
    },
  }
}

function withModule(module: string, entry: unknown) {
  const base = policy()
  return { ...base, modules: { ...base.modules, [module]: entry } }
}

function withoutModule(module: string) {
  const base = policy()
  return {
    ...base,
    modules: Object.fromEntries(Object.entries(base.modules).filter(([name]) => name !== module)),
  }
}
