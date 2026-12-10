import type { ModuleGraph } from "../../tests/architecture/semantic-types.js"
import type { SourcePlacementReport } from "../../tests/architecture/source-placement.js"
import type { TargetModulePolicy } from "../../tests/architecture/target-module-kind-policy.js"
import type { FunctionMetric } from "./source.js"
import { folderModule } from "./structure.js"

/** A move of a hub file: `from` stays in its history series, `since` is the moving commit. */
export type HubRename = Readonly<{ from: string; to: string; since: string }>

export type ArchitectureMetricDefinitions = Readonly<{
  source_prefix: string
  orchestration_module: Readonly<{ module: string; kind: string }>
  designated_functions: readonly string[]
  hub_files: readonly string[]
  hub_renames: readonly HubRename[]
  line_share_folders: Readonly<{ runtime_lines: string; live_execution_lines: string }>
  build_entries: string
  public_entry: string
  hotspot_history: string
  change_files: string
}>

/**
 * Every name the report looks up in the measured tree; the report carries it as `definitions`.
 * Paths are relative to the source root. When one no longer names the tree, the repository
 * report fails instead of turning its row into a silent zero.
 */
export const definitions = {
  source_prefix: "src",
  /** Row 8: the assembly module whose import statements into feature modules are counted. */
  orchestration_module: { module: "application/orchestration", kind: "assembly" },
  /** Row 14: the C5 designated functions, `path#name`. */
  designated_functions: [
    "application/live-execution/cycle.ts#runLocalCycle",
    "application/baseline-discovery/service.ts#executeBaselineDiscovery",
    "application/baseline-discovery/verifier-control-service.ts#reconcileBaselineActivity",
    "application/command-presentation.ts#renderApplicationCommand",
    "runtime/docker-executor.ts#executeReserved",
    "cli/task.ts#runTaskCli",
  ],
  /** Row 16: the command hubs of the W0 change-coupling formula (ARCHITECTURE_R5_BASELINE.ko.md). */
  hub_files: [
    "application/command-presentation.ts",
    "application/orchestration/command-service.ts",
    "application/live-execution/command.ts",
    "application/local-command.ts",
    "commands/help.ts",
  ],
  /**
   * Earlier paths of the hub files. When a hub moves, add its old path with the current one as
   * `to` and keep every entry, so its history stays one series.
   */
  hub_renames: [
    {
      from: "application/command-service.ts",
      to: "application/orchestration/command-service.ts",
      since: "f450656be29f4732d4e47fa8a176f5c8a8ad3cd8",
    },
  ] as const satisfies readonly HubRename[],
  /** Row 18: the folder module whose source lines each summary key counts. */
  line_share_folders: {
    runtime_lines: "runtime",
    live_execution_lines: "application/live-execution",
  },
  /** Rows 22 and 23: the `src/` arguments of this script are the build entries. */
  build_entries: "package.json scripts.build",
  /** Row 23: the build entry whose exports are the public SDK (package.json exports "."). */
  public_entry: "index.ts",
  /** Row 12. */
  hotspot_history:
    "cumulative: every non-merge commit reachable from HEAD that changed the file, renames followed, root commits excluded; no time window",
  /** Rows 16 and 17 and the commit Friction keys. */
  change_files:
    "files under src/ only; a rename counts as one file, and both of its paths count toward folder modules and hub files",
} as const satisfies ArchitectureMetricDefinitions

export type DefinitionInputs = Readonly<{
  /** Function rows of at least the designated files, as `measureFunctions` gives them. */
  functions: readonly FunctionMetric[]
  /** The build entries; null for a tree measured without its repository (no history or build). */
  repository: Readonly<{ entries: readonly string[] }> | null
}>

/** A definition that no longer names the measured tree. */
export type ArchitectureMetricDefinitionDrift = Readonly<{
  /** The `definitions` field to fix. */
  definition: keyof ArchitectureMetricDefinitions
  expected: string
  actual: string
}>

/**
 * Every definition that no longer names the measured tree; empty when all hold. It reads only
 * what the caller passes, so a gate can hand over the graph, placement and policy it has.
 */
export function architectureMetricDefinitionDrift(
  graph: ModuleGraph,
  placement: SourcePlacementReport,
  policy: TargetModulePolicy,
  inputs: DefinitionInputs,
  bundle: ArchitectureMetricDefinitions = definitions,
): readonly ArchitectureMetricDefinitionDrift[] {
  const files = new Set(graph.modules)
  const drift: ArchitectureMetricDefinitionDrift[] = []
  const add = (
    definition: ArchitectureMetricDefinitionDrift["definition"],
    expected: string,
    actual: string,
  ) => drift.push({ definition, expected, actual })
  const { module, kind } = bundle.orchestration_module
  const policyKind = policy.modules[module]?.kind
  if (policyKind !== kind)
    add(
      "orchestration_module",
      `${module} of kind ${kind} in the target-module policy`,
      policyKind === undefined ? "no such module" : `kind ${policyKind}`,
    )
  else if (!placement.assignments.some((assignment) => assignment.module === module))
    add("orchestration_module", `files placed in ${module}`, "no placed file")
  for (const id of bundle.designated_functions) {
    const matches = inputs.functions.filter((row) => `${row.path}#${row.name}` === id).length
    if (matches !== 1) add("designated_functions", `one function ${id}`, `${matches} functions`)
  }
  for (const folder of Object.values(bundle.line_share_folders))
    if (!graph.modules.some((path) => folderModule(path) === folder))
      add("line_share_folders", `source files in ${folder}`, "no source file")
  if (inputs.repository === null) return drift
  for (const path of bundle.hub_files)
    if (!files.has(path)) add("hub_files", `source file ${path}`, "no such file")
  for (const { from, to } of bundle.hub_renames) {
    if (!bundle.hub_files.includes(to))
      add("hub_renames", `${to}, where ${from} moved, in hub_files`, "not a hub file")
    if (files.has(from)) add("hub_renames", `${from} gone from the tree`, "a source file again")
  }
  const { entries } = inputs.repository
  if (entries.length === 0)
    add("build_entries", `src entries in ${bundle.build_entries}`, "no entry")
  for (const entry of entries)
    if (!files.has(entry)) add("build_entries", `source file ${entry}`, "no such file")
  if (!entries.includes(bundle.public_entry))
    add(
      "public_entry",
      `${bundle.public_entry} among the build entries`,
      entries.length === 0 ? "no entry" : entries.join(", "),
    )
  return drift
}
