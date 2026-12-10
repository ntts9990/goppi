import { stronglyConnectedComponents } from "./semantic-graph-rules.js"
import type { ModuleGraph } from "./semantic-types.js"
import type { SourcePlacementReport } from "./source-placement.js"

export type TargetModuleGraphReport = Readonly<{
  schema: "goppi.target_module_graph_report.v1"
  mode: "report_only"
  analysis_status: "complete" | "incomplete_mapping" | "unsupported_syntax"
  modules: number
  unsupported_forms: number
  cross_module_runtime_edges: number | null
  cross_module_dynamic_edges: number | null
  runtime_module_sccs: readonly (readonly string[])[] | null
}>

/** Projects the existing semantic graph through the reviewed placement table. */
export function reportTargetModuleGraph(
  graph: ModuleGraph,
  placement: SourcePlacementReport,
): TargetModuleGraphReport {
  const assignment = new Map(placement.assignments.map(({ path, module }) => [path, module]))
  const unmapped = new Set(placement.unmapped_files)
  const sourceFiles = new Set(graph.modules)
  if (
    placement.source_files !== graph.modules.length ||
    sourceFiles.size !== graph.modules.length ||
    placement.mapped_files !== assignment.size ||
    placement.unmapped_files.length !== unmapped.size ||
    assignment.size + unmapped.size !== graph.modules.length ||
    placement.assignments.some(({ path }) => !sourceFiles.has(path)) ||
    placement.unmapped_files.some((path) => !sourceFiles.has(path)) ||
    graph.modules.some((path) => !assignment.has(path) && !unmapped.has(path))
  ) {
    throw new Error("TARGET_MODULE_GRAPH_INVENTORY_MISMATCH")
  }
  const moduleNames = [...new Set(assignment.values())].sort(compareText)
  const base = {
    schema: "goppi.target_module_graph_report.v1" as const,
    mode: "report_only" as const,
    modules: moduleNames.length,
    unsupported_forms: graph.unsupported.length,
  }
  if (unmapped.size > 0 || graph.unsupported.length > 0) {
    return {
      ...base,
      analysis_status: unmapped.size > 0 ? "incomplete_mapping" : "unsupported_syntax",
      cross_module_runtime_edges: null,
      cross_module_dynamic_edges: null,
      runtime_module_sccs: null,
    }
  }

  const targets = new Map(moduleNames.map((name) => [name, new Set<string>()]))
  let crossModuleRuntimeEdges = 0
  let crossModuleDynamicEdges = 0
  for (const edge of graph.edges) {
    if (
      edge.typeOnly ||
      edge.kind === "import_type" ||
      edge.target === null ||
      !sourceFiles.has(edge.target)
    )
      continue
    const sourceModule = assignment.get(edge.source)
    const targetModule = assignment.get(edge.target)
    if (sourceModule === undefined || targetModule === undefined) {
      throw new Error("TARGET_MODULE_GRAPH_INVENTORY_MISMATCH")
    }
    if (sourceModule === targetModule) continue
    crossModuleRuntimeEdges += 1
    if (edge.kind === "dynamic") crossModuleDynamicEdges += 1
    const children = targets.get(sourceModule)
    if (children === undefined) throw new Error("TARGET_MODULE_GRAPH_INVENTORY_MISMATCH")
    children.add(targetModule)
  }
  const adjacency = new Map(
    [...targets].map(([name, children]) => [name, [...children].sort(compareText)]),
  )
  return {
    ...base,
    analysis_status: "complete",
    cross_module_runtime_edges: crossModuleRuntimeEdges,
    cross_module_dynamic_edges: crossModuleDynamicEdges,
    runtime_module_sccs: [...stronglyConnectedComponents(adjacency)].sort((left, right) =>
      compareText(left.join("\0"), right.join("\0")),
    ),
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
