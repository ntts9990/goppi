import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import * as ts from "typescript"

import { readRatchetLedger } from "../../tests/architecture/ratchet-ledger.js"
import { ratchetLedgers } from "../../tests/architecture/ratchets.js"
import { buildModuleGraph } from "../../tests/architecture/semantic-graph.js"
import { findRuntimeCycles } from "../../tests/architecture/semantic-graph-rules.js"
import type { ModuleGraph } from "../../tests/architecture/semantic-types.js"
import {
  reportSourcePlacement,
  type SourcePlacementReport,
} from "../../tests/architecture/source-placement.js"
import {
  reportTargetModuleGraph,
  type TargetModuleGraphReport,
} from "../../tests/architecture/target-module-graph.js"
import {
  checkTargetModuleKinds,
  frozenEdge,
  parseTargetModulePolicy,
  type TargetModulePolicy,
} from "../../tests/architecture/target-module-kind-policy.js"
import { compareText } from "./common.js"
import {
  type ArchitectureMetricDefinitionDrift,
  architectureMetricDefinitionDrift,
  definitions,
} from "./definitions.js"
import {
  classifyExports,
  createRepositoryProgram,
  type ExportCategory,
  type ExportRow,
  fileGroups,
  listRepositoryFiles,
} from "./exports.js"
import {
  type ChangeWindow,
  type GitHead,
  type HubChanges,
  measureHistory,
  readGitHead,
} from "./history.js"
import { classifySchemaVersions, type SchemaFamilies, schemaFamilies } from "./schemas.js"
import {
  countLines,
  type FunctionMetric,
  hasGoppiPathLiteral,
  measureFunctions,
  processKillLines,
} from "./source.js"
import {
  assemblyToFeatureEdges,
  buildEntries,
  featureToFeatureImports,
  folderModule,
  folderModuleSccs,
  frozenEdgesByKind,
  internalEdges,
  type KindPairEdges,
  kindPairEdges,
  type ModuleExposure,
  moduleExposure,
  type TargetModules,
  typeInclusiveTargetSccs,
  unreachableFiles,
} from "./structure.js"

const thresholds = {
  large_file_lines: 800,
  hotspot_commits: 10,
  long_function_lines: 200,
  complex_function_complexity: 50,
  change_window_size: 25,
} as const

/** The checkpoint-table keys: the fields of `summary`, in table order. */
export type SummaryKey = keyof ReturnType<typeof summarize>

type Sccs = readonly (readonly string[])[]

type Sections = Readonly<{
  // The v1 fields keep their names and meaning.
  source_files: number
  static_internal_imports: Readonly<{ total: number; runtime: number; type_only: number }>
  extra_internal_graph_edges: Readonly<{ dynamic: number; import_type: number }>
  unsupported_forms: number
  file_runtime_cycles: number
  module_grouping: string
  modules: number
  feature_to_feature_runtime_imports: number
  module_runtime_sccs: Sccs
  source_placement: SourcePlacementReport
  target_module_graph: TargetModuleGraphReport
  // v2 sections; null where the scope, an incomplete placement or a shallow clone leaves nothing
  // to measure.
  target_module_kinds: KindCheck["report"]
  kind_pairs: readonly KindPairEdges[] | null
  frozen_edges_by_kind: readonly KindPairEdges[] | null
  assembly_to_feature_edges: readonly Readonly<{ module: string; edges: number }>[] | null
  module_exposure: readonly ModuleExposure[] | null
  type_inclusive_target_graph: Readonly<{ sccs: Sccs }> | null
  large_files: readonly Readonly<{ path: string; lines: number; commits: number | null }>[]
  functions: Readonly<{
    long: readonly FunctionMetric[]
    complex: readonly FunctionMetric[]
    /** In definition order; a repository report has exactly one match for each. */
    designated: readonly Readonly<{ id: string; matches: readonly FunctionMetric[] }>[]
  }>
  effects: Readonly<{
    process_kill: readonly Readonly<{ path: string; line: number }>[]
    goppi_path_literals: readonly string[]
  }>
  reachability: Readonly<{
    entries: readonly string[]
    unreachable: readonly Readonly<{ path: string; lines: number }>[]
  }> | null
  exports: Readonly<{
    categories: Readonly<Partial<Record<ExportCategory, number>>>
    unused: readonly ExportRow[]
    test_only: readonly ExportRow[]
  }> | null
  schemas: SchemaFamilies
  history: Readonly<{
    root_commits: readonly string[]
    hub_changes: HubChanges
    change_window: ChangeWindow
  }> | null
}>

export type ArchitectureMetricsReport = Readonly<{
  schema: "goppi.architecture_metrics.v2"
  mode: "report_only"
  /** `source_root`: a tree given by --source-root, so repository-wide sections are null. */
  scope: "repository" | "source_root"
  git: GitHead | null
  tools: Readonly<{ typescript: string }>
  definitions: typeof definitions
  /**
   * Definitions that no longer name the measured tree; the values they define are null. The
   * command fails when the repository has one; a --source-root tree only lists them.
   */
  definition_drift: readonly ArchitectureMetricDefinitionDrift[]
  thresholds: typeof thresholds
  summary: Readonly<ReturnType<typeof summarize>>
}> &
  Sections

export const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))

/** Measures the repository, or with `sourceRoot` only that source tree; it never fails a gate. */
export async function collectArchitectureMetrics(
  sourceRoot?: string,
): Promise<ArchitectureMetricsReport> {
  const root = sourceRoot ?? join(repositoryRoot, definitions.source_prefix)
  const graph = await buildModuleGraph(root)
  const placement = reportSourcePlacement(
    graph.modules,
    JSON.parse(await readPolicy("source-placement.json")),
  )
  const policy = parseTargetModulePolicy(JSON.parse(await readPolicy("target-module-policy.json")))
  const repository = sourceRoot === undefined ? await readRepository(graph) : undefined
  const program =
    repository?.program ??
    createRepositoryProgram(root, new Map(graph.modules.map((path) => [path, "src"] as const)))
  const programRoot =
    repository === undefined ? root : join(repositoryRoot, definitions.source_prefix)
  // Binding sets the parent links that function names read.
  program.getTypeChecker()

  // The program's one parse of each source file serves every source measure.
  const lines = new Map<string, number>()
  const functions: FunctionMetric[] = []
  const processKill: { path: string; line: number }[] = []
  const goppiPathLiterals: string[] = []
  for (const path of graph.modules) {
    const sourceFile = program.getSourceFile(join(programRoot, path))
    if (sourceFile === undefined) throw new Error(`ARCHITECTURE_METRICS_SOURCE_NOT_LOADED: ${path}`)
    lines.set(path, countLines(sourceFile.text))
    functions.push(...measureFunctions(sourceFile, path))
    processKill.push(...processKillLines(sourceFile).map((line) => ({ path, line })))
    if (hasGoppiPathLiteral(sourceFile)) goppiPathLiterals.push(path)
  }
  const definitionDrift = architectureMetricDefinitionDrift(graph, placement, policy, {
    functions,
    repository: repository === undefined ? null : { entries: repository.entries },
  })

  const kinds = await checkKinds(graph, placement, policy)
  const largeFiles = [...lines]
    .filter(([, count]) => count >= thresholds.large_file_lines)
    .map(([path]) => path)
  const history =
    repository === undefined
      ? null
      : measureHistory(repositoryRoot, {
          files: largeFiles,
          windowSize: thresholds.change_window_size,
        })
  const sections: Sections = {
    ...folderGraph(graph),
    source_placement: placement,
    target_module_graph: reportTargetModuleGraph(graph, placement),
    target_module_kinds: kinds.report,
    ...targetModuleSections(graph, kinds),
    large_files: largeFiles.map((path) => ({
      path,
      lines: lines.get(path) ?? 0,
      commits: history?.file_commits.get(path) ?? null,
    })),
    functions: {
      long: functions.filter((row) => row.lines >= thresholds.long_function_lines),
      complex: functions.filter((row) => row.complexity >= thresholds.complex_function_complexity),
      designated: definitions.designated_functions.map((id) => ({
        id,
        matches: functions.filter((row) => `${row.path}#${row.name}` === id),
      })),
    },
    effects: { process_kill: processKill, goppi_path_literals: goppiPathLiterals },
    reachability:
      repository === undefined
        ? null
        : {
            entries: repository.entries,
            unreachable: unreachableFiles(graph, repository.entries).map((path) => ({
              path,
              lines: lines.get(path) ?? 0,
            })),
          },
    exports: repository === undefined ? null : exportSection(program, repository),
    schemas: schemaFamilies(
      classifySchemaVersions(
        program,
        new Map(graph.modules.map((path) => [join(programRoot, path), path])),
      ),
    ),
    history:
      history === null
        ? null
        : {
            root_commits: history.root_commits,
            hub_changes: history.hub_changes,
            change_window: history.change_window,
          },
  }
  return {
    schema: "goppi.architecture_metrics.v2",
    mode: "report_only",
    scope: sourceRoot === undefined ? "repository" : "source_root",
    git:
      repository === undefined
        ? null
        : readGitHead(repositoryRoot, [...fileGroups, "package.json"]),
    tools: { typescript: ts.version },
    definitions,
    definition_drift: definitionDrift,
    thresholds,
    summary: summarize(sections, lines),
    ...sections,
  }
}

/** Each summary value is read from its section; null when that section was not measured. */
function summarize(sections: Sections, lines: ReadonlyMap<string, number>) {
  const {
    target_module_graph: target,
    target_module_kinds: kinds,
    functions,
    reachability,
    exports,
    schemas,
    history,
  } = sections
  const kindStats = "error" in kinds ? undefined : kinds
  const capabilities = sections.module_exposure?.filter(({ kind }) => kind === "capability")
  const designatedSum = (field: "lines" | "complexity") =>
    functions.designated.every(({ matches }) => matches.length === 1)
      ? sum(functions.designated.map(({ matches }) => matches[0]?.[field] ?? 0))
      : null
  const folderLines = (folder: string) => {
    const counts = [...lines].filter(([path]) => folderModule(path) === folder)
    return counts.length === 0 ? null : sum(counts.map(([, count]) => count))
  }
  const hubs = history?.hub_changes
  const window = history?.change_window
  return {
    source_files: sections.source_files,
    source_lines: sum([...lines.values()]),
    unmapped_files: sections.source_placement.unmapped_files.length,
    target_runtime_sccs: target.runtime_module_sccs?.length ?? null,
    cross_module_runtime_edges: target.cross_module_runtime_edges,
    cross_module_dynamic_edges: target.cross_module_dynamic_edges,
    kind_violations: kindStats?.violations ?? null,
    stale_frozen_edges: kindStats?.stale_frozen_edges ?? null,
    frozen_edges: kindStats?.frozen_edges ?? null,
    feature_to_feature_edges: kindStats?.feature_to_feature_edges ?? null,
    orchestration_to_feature_edges:
      sections.assembly_to_feature_edges?.find(
        ({ module }) => module === definitions.orchestration_module.module,
      )?.edges ?? null,
    capability_exposed_files: capabilities
      ? sum(capabilities.map((row) => row.exposed_files))
      : null,
    capability_files: capabilities ? sum(capabilities.map((row) => row.files)) : null,
    folder_scc_modules: sum(sections.module_runtime_sccs.map((component) => component.length)),
    feature_to_feature_runtime_imports: sections.feature_to_feature_runtime_imports,
    large_files: sections.large_files.length,
    large_file_lines: sum(sections.large_files.map((file) => file.lines)),
    hotspot_files:
      history === null
        ? null
        : sections.large_files.filter(({ commits }) => (commits ?? 0) >= thresholds.hotspot_commits)
            .length,
    long_functions: functions.long.length,
    complex_functions: functions.complex.length,
    designated_function_lines: designatedSum("lines"),
    designated_function_complexity: designatedSum("complexity"),
    process_kill_sites: sections.effects.process_kill.length,
    goppi_path_files: sections.effects.goppi_path_literals.length,
    hub_commits: hubs?.hub_commits ?? null,
    hub_commit_source_files: hubs?.hub_commit_source_files ?? null,
    other_commits: hubs?.other_commits ?? null,
    other_commit_source_files: hubs?.other_commit_source_files ?? null,
    hub_commit_source_files_mean: hubs?.hub_commit_source_files_mean ?? null,
    other_commit_source_files_mean: hubs?.other_commit_source_files_mean ?? null,
    change_window_changes: window?.changes ?? null,
    modules_per_change_median: window?.modules_per_change_median ?? null,
    modules_per_change_p90: window?.modules_per_change_p90 ?? null,
    changes_with_3_or_more_modules: window?.changes_with_3_or_more_modules ?? null,
    runtime_lines: folderLines(definitions.line_share_folders.runtime_lines),
    live_execution_lines: folderLines(definitions.line_share_folders.live_execution_lines),
    type_inclusive_target_sccs: sections.type_inclusive_target_graph?.sccs.length ?? null,
    unreachable_files: reachability?.unreachable.length ?? null,
    unreachable_lines: reachability
      ? sum(reachability.unreachable.map((file) => file.lines))
      : null,
    unused_exports: exports?.unused.length ?? null,
    dead_exports:
      exports?.unused.filter(({ category }) => category === "unused_dead").length ?? null,
    test_only_exports: exports?.test_only.length ?? null,
    test_only_public_sdk_exports:
      exports?.test_only.filter(({ public_sdk }) => public_sdk).length ?? null,
    multi_version_schema_families: schemas.multi_version.length,
    older_schema_versions: sum(schemas.multi_version.map(({ versions }) => versions.length - 1)),
    older_schema_versions_written: schemas.older_written.length,
  } satisfies Record<string, number | null>
}

/** The v1 graph fields, on the old folder grouping. */
function folderGraph(graph: ModuleGraph) {
  const edges = internalEdges(graph)
  const staticEdges = edges.filter((edge) => edge.kind === "import" || edge.kind === "export")
  const runtimeEdges = staticEdges.filter((edge) => !edge.typeOnly)
  return {
    source_files: graph.modules.length,
    static_internal_imports: {
      total: staticEdges.length,
      runtime: runtimeEdges.length,
      type_only: staticEdges.length - runtimeEdges.length,
    },
    extra_internal_graph_edges: {
      dynamic: edges.filter((edge) => edge.kind === "dynamic").length,
      import_type: edges.filter((edge) => edge.kind === "import_type").length,
    },
    unsupported_forms: graph.unsupported.length,
    file_runtime_cycles: findRuntimeCycles(graph).length,
    module_grouping: "root file / application feature directory / other top-level directory",
    modules: new Set(graph.modules.map(folderModule)).size,
    feature_to_feature_runtime_imports: featureToFeatureImports(runtimeEdges),
    module_runtime_sccs: folderModuleSccs(graph.modules, runtimeEdges),
  }
}

function targetModuleSections(graph: ModuleGraph, kinds: KindCheck) {
  if (kinds.modules === undefined)
    return {
      kind_pairs: null,
      frozen_edges_by_kind: null,
      assembly_to_feature_edges: null,
      module_exposure: null,
      type_inclusive_target_graph: null,
    }
  const { modules } = kinds
  const kindPairs = kindPairEdges(graph, modules)
  // Both count the import statements between target modules; a gap means one misreads the graph.
  const counted = sum(kindPairs.map(({ edges }) => edges))
  if (counted !== kinds.report.cross_module_edges)
    throw new Error(
      `ARCHITECTURE_METRICS_KIND_PAIR_COUNT: kind pairs hold ${counted} edges, the kind check ${kinds.report.cross_module_edges}`,
    )
  return {
    kind_pairs: kindPairs,
    frozen_edges_by_kind: frozenEdgesByKind(kinds.frozen, kinds.stale, modules),
    assembly_to_feature_edges: assemblyToFeatureEdges(graph, modules),
    module_exposure: moduleExposure(graph, modules),
    type_inclusive_target_graph: { sccs: typeInclusiveTargetSccs(graph, modules) },
  }
}

/** Who imports each original src export (row 23); paths are relative to the source root. */
function exportSection(
  program: ts.Program,
  repository: Repository,
): NonNullable<Sections["exports"]> {
  const prefix = `${definitions.source_prefix}/`
  const rows = classifyExports(program, {
    root: repositoryRoot,
    files: repository.files,
    publicEntry: `${prefix}${definitions.public_entry}`,
    entries: repository.entries.map((path) => `${prefix}${path}`),
  }).map((row) => ({ ...row, path: row.path.slice(prefix.length) }))
  const categories: Partial<Record<ExportCategory, number>> = {}
  for (const category of rows.map((row) => row.category).sort(compareText))
    categories[category] = (categories[category] ?? 0) + 1
  return {
    categories,
    unused: rows.filter(
      ({ category }) => category === "unused_export_local_use" || category === "unused_dead",
    ),
    test_only: rows.filter(({ category }) => category === "imported_by_tests_only"),
  }
}

type Repository = Awaited<ReturnType<typeof readRepository>>

/** The build entries, Git's file list and the one TypeScript program over it. */
async function readRepository(graph: ModuleGraph) {
  const packageJson = JSON.parse(await readFile(join(repositoryRoot, "package.json"), "utf8")) as {
    scripts?: { build?: string }
  }
  const entries = buildEntries(packageJson.scripts?.build ?? "", definitions.source_prefix)
  const files = listRepositoryFiles(repositoryRoot)
  const prefixed = (path: string) => `${definitions.source_prefix}/${path}`
  // Every measure reads one source inventory: a source file Git does not list (ignored) is not
  // silently left out of the program.
  const unlisted = graph.modules.filter((path) => files.get(prefixed(path)) !== "src")
  if (unlisted.length > 0)
    throw new Error(`ARCHITECTURE_METRICS_UNLISTED_SOURCE: ${unlisted.map(prefixed).join(", ")}`)
  return { entries, files, program: createRepositoryProgram(repositoryRoot, files) }
}

type KindCheck = Awaited<ReturnType<typeof checkKinds>>

/**
 * The enforced kind check, read for its counts as architecture:check judges it; an incomplete
 * placement or a frozen edge store without readable entries is reported.
 */
async function checkKinds(
  graph: ModuleGraph,
  placement: SourcePlacementReport,
  policy: TargetModulePolicy,
) {
  try {
    const spec = ratchetLedgers.target_module_frozen_edges
    const store = readRatchetLedger(await readFile(join(repositoryRoot, spec.path), "utf8"), spec)
    if (store.entries === undefined)
      throw new Error(`TARGET_MODULE_FROZEN_EDGES_INVALID: ${store.invalid.join("; ")}`)
    const result = checkTargetModuleKinds(graph, placement, policy, store.entries)
    const modules: TargetModules = {
      moduleOf: new Map(placement.assignments.map(({ path, module }) => [path, module])),
      kindOf: new Map(Object.entries(policy.modules).map(([module, { kind }]) => [module, kind])),
    }
    return {
      report: {
        violations: result.violations.length,
        stale_frozen_edges: result.stale_frozen_edges.length,
        ...result.stats,
      },
      modules,
      frozen: store.entries.map(({ subject }) => frozenEdge(subject)),
      stale: result.stale_frozen_edges,
    }
  } catch (cause) {
    return {
      report: { error: cause instanceof Error ? cause.message : String(cause) },
      modules: undefined,
      frozen: [],
      stale: [],
    }
  }
}

async function readPolicy(name: string): Promise<string> {
  return readFile(join(repositoryRoot, "tests/architecture", name), "utf8")
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0)
}
