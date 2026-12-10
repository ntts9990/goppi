import { stronglyConnectedComponents } from "../../tests/architecture/semantic-graph-rules.js"
import type { DependencyEdge, ModuleGraph } from "../../tests/architecture/semantic-types.js"
import { compareText } from "./common.js"

/** An import of one source file by another; every import form, type-only included. */
export type InternalEdge = DependencyEdge & Readonly<{ target: string }>

/** Target-module placement and kinds, as the reviewed placement table and policy give them. */
export type TargetModules = Readonly<{
  moduleOf: ReadonlyMap<string, string>
  kindOf: ReadonlyMap<string, string>
}>

export type KindPairEdges = Readonly<{ source_kind: string; target_kind: string; edges: number }>

export type ModuleExposure = Readonly<{
  module: string
  kind: string
  files: number
  /** Files that a file of another module imports, in any import form. */
  exposed_files: number
}>

type FileEdge = Readonly<{ source: string; target: string }>

export function internalEdges(graph: ModuleGraph): readonly InternalEdge[] {
  const files = new Set(graph.modules)
  return graph.edges.filter(
    (edge): edge is InternalEdge => edge.target !== null && files.has(edge.target),
  )
}

/** Old folder grouping: root file, application feature directory, other top-level directory. */
export function folderModule(path: string): string {
  const parts = path.split("/")
  const first = parts[0]
  if (first === undefined || first.length === 0) throw new Error(`Invalid source path: ${path}`)
  if (parts.length === 1) return `root:${first.replace(/\.(?:[cm]?ts|tsx)$/u, "")}`
  if (first !== "application") return first
  if (parts.length === 2) return "application(root)"
  const feature = parts[1]
  if (feature === undefined || feature.length === 0)
    throw new Error(`Invalid application path: ${path}`)
  return `application/${feature}`
}

/** Folder-module SCCs over static runtime imports (the v1 diagnostic). */
export function folderModuleSccs(
  files: readonly string[],
  runtimeEdges: readonly FileEdge[],
): readonly (readonly string[])[] {
  const targets = new Map(
    [...new Set(files.map(folderModule))]
      .sort(compareText)
      .map((name) => [name, new Set<string>()]),
  )
  for (const edge of runtimeEdges) {
    const source = folderModule(edge.source)
    const target = folderModule(edge.target)
    if (source !== target) targets.get(source)?.add(target)
  }
  return stronglyConnectedComponents(
    new Map([...targets].map(([name, children]) => [name, [...children].sort(compareText)])),
  )
}

export function featureToFeatureImports(runtimeEdges: readonly FileEdge[]): number {
  const isFeature = (name: string) =>
    name.startsWith("application/") && name !== "application(root)"
  return runtimeEdges.filter((edge) => {
    const source = folderModule(edge.source)
    const target = folderModule(edge.target)
    return isFeature(source) && isFeature(target) && source !== target
  }).length
}

/** Cross-module import statements per kind pair, on the kind check's basis. */
export function kindPairEdges(
  graph: ModuleGraph,
  modules: TargetModules,
): readonly KindPairEdges[] {
  return countKindPairs(crossModuleEdges(graph, modules), modules)
}

/** Frozen store entries still matched by the kind check, per kind pair. */
export function frozenEdgesByKind(
  frozen: readonly (readonly [string, string])[],
  stale: readonly (readonly [string, string])[],
  modules: TargetModules,
): readonly KindPairEdges[] {
  const staleKeys = new Set(stale.map((edge) => JSON.stringify(edge)))
  return countKindPairs(
    frozen
      .filter((edge) => !staleKeys.has(JSON.stringify(edge)))
      .map(([source, target]) => ({ source, target })),
    modules,
  )
}

/** Import statements from each assembly module into feature modules (r13 C2: target 0). */
export function assemblyToFeatureEdges(
  graph: ModuleGraph,
  modules: TargetModules,
): readonly Readonly<{ module: string; edges: number }>[] {
  const counts = new Map<string, number>(
    [...modules.kindOf].filter(([, kind]) => kind === "assembly").map(([module]) => [module, 0]),
  )
  for (const edge of crossModuleEdges(graph, modules)) {
    const source = moduleOfFile(edge.source, modules)
    const count = counts.get(source)
    if (count !== undefined && kindOfFile(edge.target, modules) === "feature")
      counts.set(source, count + 1)
  }
  return [...counts]
    .map(([module, count]) => ({ module, edges: count }))
    .sort((left, right) => compareText(left.module, right.module))
}

export function moduleExposure(
  graph: ModuleGraph,
  modules: TargetModules,
): readonly ModuleExposure[] {
  const files = new Map<string, number>()
  for (const path of graph.modules) {
    const module = moduleOfFile(path, modules)
    files.set(module, (files.get(module) ?? 0) + 1)
  }
  const exposed = new Map<string, Set<string>>()
  for (const edge of crossModuleEdges(graph, modules)) {
    const module = moduleOfFile(edge.target, modules)
    const targets = exposed.get(module) ?? new Set<string>()
    targets.add(edge.target)
    exposed.set(module, targets)
  }
  return [...files]
    .map(([module, count]) => ({
      module,
      kind: requiredKind(module, modules),
      files: count,
      exposed_files: exposed.get(module)?.size ?? 0,
    }))
    .sort((left, right) => compareText(left.module, right.module))
}

/** Target-module SCCs once type-only imports count; a package split would need these acyclic. */
export function typeInclusiveTargetSccs(
  graph: ModuleGraph,
  modules: TargetModules,
): readonly (readonly string[])[] {
  const targets = new Map(
    [...new Set(modules.moduleOf.values())]
      .sort(compareText)
      .map((module) => [module, new Set<string>()]),
  )
  for (const edge of crossModuleEdges(graph, modules))
    targets.get(moduleOfFile(edge.source, modules))?.add(moduleOfFile(edge.target, modules))
  const adjacency = new Map(
    [...targets].map(([module, children]) => [module, [...children].sort(compareText)]),
  )
  return [...stronglyConnectedComponents(adjacency)].sort((left, right) =>
    compareText(left.join("\0"), right.join("\0")),
  )
}

/**
 * Source files no import chain from a build entry point reaches; every import form counts,
 * dynamic and type-only included. A child process started by path is not an import.
 */
export function unreachableFiles(
  graph: ModuleGraph,
  entries: readonly string[],
): readonly string[] {
  const targets = new Map<string, string[]>()
  for (const edge of internalEdges(graph)) {
    const children = targets.get(edge.source) ?? []
    children.push(edge.target)
    targets.set(edge.source, children)
  }
  const reached = new Set(entries)
  const pending = [...entries]
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    for (const target of targets.get(path) ?? []) {
      if (reached.has(target)) continue
      reached.add(target)
      pending.push(target)
    }
  }
  return graph.modules.filter((path) => !reached.has(path))
}

/** The source entry files of the package build script (`tsdown src/...`), relative to src. */
export function buildEntries(buildScript: string, sourcePrefix: string): readonly string[] {
  return buildScript
    .split(/\s+/u)
    .filter((token) => token.startsWith(`${sourcePrefix}/`) && /\.(?:[cm]?ts|tsx)$/u.test(token))
    .map((token) => token.slice(sourcePrefix.length + 1))
    .sort(compareText)
}

function countKindPairs(
  edges: readonly FileEdge[],
  modules: TargetModules,
): readonly KindPairEdges[] {
  const counts = new Map<string, KindPairEdges>()
  for (const edge of edges) {
    const sourceKind = kindOfFile(edge.source, modules)
    const targetKind = kindOfFile(edge.target, modules)
    const key = `${sourceKind}\0${targetKind}`
    counts.set(key, {
      source_kind: sourceKind,
      target_kind: targetKind,
      edges: (counts.get(key)?.edges ?? 0) + 1,
    })
  }
  return [...counts.values()].sort(
    (left, right) =>
      right.edges - left.edges ||
      compareText(left.source_kind, right.source_kind) ||
      compareText(left.target_kind, right.target_kind),
  )
}

function crossModuleEdges(graph: ModuleGraph, modules: TargetModules): readonly InternalEdge[] {
  return internalEdges(graph).filter(
    (edge) => moduleOfFile(edge.source, modules) !== moduleOfFile(edge.target, modules),
  )
}

function moduleOfFile(path: string, modules: TargetModules): string {
  const module = modules.moduleOf.get(path)
  if (module === undefined) throw new Error(`ARCHITECTURE_METRICS_UNPLACED_FILE: ${path}`)
  return module
}

function kindOfFile(path: string, modules: TargetModules): string {
  return requiredKind(moduleOfFile(path, modules), modules)
}

function requiredKind(module: string, modules: TargetModules): string {
  const kind = modules.kindOf.get(module)
  if (kind === undefined) throw new Error(`ARCHITECTURE_METRICS_MODULE_WITHOUT_KIND: ${module}`)
  return kind
}
