import { PACKAGE_NAME } from "../../src/package-info.js"
import type { ModuleGraph } from "./semantic-types.js"
import type { SourcePlacementReport } from "./source-placement.js"
import { reportTargetModuleGraph } from "./target-module-graph.js"

const allowedTargets: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["content-addressing", new Set()],
  ["contracts", new Set(["content-addressing"])],
])
const reviewedOwners = [
  { directory: "content-addressing/", module: "content-addressing", role: "foundation" },
  { directory: "contracts/", module: "contracts", role: "domain" },
] as const
const hostDirectories = ["cli/", "commands/", "extension/", "mcp/"] as const
const hostRootFiles = new Set(["cli.ts", "extension.ts", "index.ts"])
const reviewedSharedModules: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    "application/offline-assessment",
    new Set(["dir-application-offline-assessment", "file-root-offline-assessment"]),
  ],
  ["cap:local-integrity", new Set(["file-local-aa-integrity", "file-live-integrity"])],
])

export type TargetModuleBoundaryViolation = Readonly<{
  source: string
  target: string
  source_module: string
  target_module: string | null
  kind: "import" | "export" | "dynamic" | "import_type"
  type_only: boolean
  reason:
    | "forbidden_target"
    | "unresolved_relative"
    | "inward_host_dependency"
    | "self_package_import"
}>

/** Enforces foundation direction and the host entry boundary; other role pairs remain report-only. */
export function checkTargetModuleBoundary(
  graph: ModuleGraph,
  placement: SourcePlacementReport,
): Readonly<{
  schema: "goppi.target_module_boundary.v2"
  mode: "enforced_foundation_and_host_direction"
  enforced_modules: readonly string[]
  enforced_roles: readonly string[]
  violations: readonly TargetModuleBoundaryViolation[]
}> {
  const targetGraph = reportTargetModuleGraph(graph, placement)
  if (targetGraph.analysis_status !== "complete" || placement.missing_registered_files.length > 0)
    throw new Error(
      `TARGET_MODULE_BOUNDARY_INCOMPLETE: ${JSON.stringify({
        unsupported_syntax: graph.unsupported,
        unmapped_files: placement.unmapped_files,
        missing_registered_files: placement.missing_registered_files,
      })}`,
    )
  const moduleRules = new Map<string, Set<string>>()
  for (const { module, rule } of placement.assignments) {
    const rules = moduleRules.get(module) ?? new Set<string>()
    rules.add(rule)
    moduleRules.set(module, rules)
  }
  for (const [module, rules] of moduleRules) {
    if (rules.size < 2) continue
    const reviewed = reviewedSharedModules.get(module)
    if (
      reviewed === undefined ||
      rules.size !== reviewed.size ||
      [...rules].some((rule) => !reviewed.has(rule))
    )
      throw new Error("TARGET_MODULE_BOUNDARY_PLACEMENT_DRIFT")
  }
  if (targetGraph.runtime_module_sccs === null || targetGraph.runtime_module_sccs.length > 0)
    throw new Error("TARGET_MODULE_BOUNDARY_CYCLE")
  for (const owner of reviewedOwners) {
    const assigned = placement.assignments.filter(({ path }) => path.startsWith(owner.directory))
    if (
      assigned.length === 0 ||
      assigned.some(({ module, role }) => module !== owner.module || role !== owner.role) ||
      placement.assignments.some(
        ({ path, module }) => module === owner.module && !path.startsWith(owner.directory),
      )
    )
      throw new Error("TARGET_MODULE_BOUNDARY_PLACEMENT_DRIFT")
  }
  for (const { path, role } of placement.assignments) {
    const hostPath =
      hostRootFiles.has(path) || hostDirectories.some((prefix) => path.startsWith(prefix))
    if ((role === "host") !== hostPath) throw new Error("TARGET_MODULE_BOUNDARY_PLACEMENT_DRIFT")
  }
  const assignments = new Map(placement.assignments.map(({ path, module }) => [path, module]))
  const roles = new Map(placement.assignments.map(({ path, role }) => [path, role]))
  const violations: TargetModuleBoundaryViolation[] = []
  for (const edge of graph.edges) {
    const sourceModule = assignments.get(edge.source)
    if (sourceModule === undefined) throw new Error("TARGET_MODULE_BOUNDARY_INCOMPLETE")
    const targetModule = edge.target === null ? null : (assignments.get(edge.target) ?? null)
    if (edge.specifier === PACKAGE_NAME || edge.specifier.startsWith(`${PACKAGE_NAME}/`)) {
      violations.push({
        source: edge.source,
        target: edge.specifier,
        source_module: sourceModule,
        target_module: null,
        kind: edge.kind,
        type_only: edge.typeOnly,
        reason: "self_package_import",
      })
      continue
    }
    if (edge.target === null && edge.specifier.startsWith(".")) {
      violations.push({
        source: edge.source,
        target: edge.specifier,
        source_module: sourceModule,
        target_module: null,
        kind: edge.kind,
        type_only: edge.typeOnly,
        reason: "unresolved_relative",
      })
      continue
    }
    if (
      edge.target !== null &&
      roles.get(edge.source) !== "host" &&
      roles.get(edge.target) === "host"
    ) {
      violations.push({
        source: edge.source,
        target: edge.target,
        source_module: sourceModule,
        target_module: targetModule,
        kind: edge.kind,
        type_only: edge.typeOnly,
        reason: "inward_host_dependency",
      })
      continue
    }
    const allowed = allowedTargets.get(sourceModule)
    if (allowed === undefined) continue
    if (edge.target === null) continue
    if (targetModule === sourceModule || (targetModule !== null && allowed.has(targetModule)))
      continue
    violations.push({
      source: edge.source,
      target: edge.target ?? edge.specifier,
      source_module: sourceModule,
      target_module: targetModule,
      kind: edge.kind,
      type_only: edge.typeOnly,
      reason: targetModule === null ? "unresolved_relative" : "forbidden_target",
    })
  }
  violations.sort(
    (left, right) =>
      compareText(left.source, right.source) ||
      compareText(left.target, right.target) ||
      compareText(left.kind, right.kind),
  )
  return {
    schema: "goppi.target_module_boundary.v2",
    mode: "enforced_foundation_and_host_direction",
    enforced_modules: [...allowedTargets.keys()],
    enforced_roles: ["host"],
    violations,
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
