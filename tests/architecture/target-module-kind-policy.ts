import { compareRatchetLedger, type RatchetEntry } from "./ratchet-ledger.js"
import { ratchetLedgers } from "./ratchets.js"
import type { DependencyEdge, ModuleGraph } from "./semantic-types.js"
import type { SourcePlacementReport } from "./source-placement.js"
import { reportTargetModuleGraph } from "./target-module-graph.js"

const kindOrder = [
  "host",
  "assembly",
  "feature",
  "capability",
  "app-kernel",
  "outer-service",
  "core",
  "shared-kernel",
] as const
type TargetModuleKind = (typeof kindOrder)[number]

// r12 Plate 13: a row may import the columns, in kindOrder, marked ✓; △ and — are its own kind.
// Upward ✕ never passes; downward ✕ and feature pairs pass only as frozen file edges.
const plate13: Readonly<Record<TargetModuleKind, string>> = {
  host: "△ ✓ ✕ ✕ ✓ ✕ ✕ ✓",
  assembly: "✕ — ✓ ✓ ✓ ✓ ✓ ✓",
  feature: "✕ ✕ △ ✓ ✓ ✓ ✓ ✓",
  capability: "✕ ✕ ✕ △ ✓ ✓ ✓ ✓",
  "app-kernel": "✕ ✕ ✕ ✕ — ✕ ✓ ✓",
  "outer-service": "✕ ✕ ✕ ✕ ✕ △ ✓ ✓",
  core: "✕ ✕ ✕ ✕ ✕ ✕ △ ✓",
  "shared-kernel": "✕ ✕ ✕ ✕ ✕ ✕ ✕ —",
}
// Top-level directories and root files hold only these kinds; an unlisted one fails until reviewed.
// Kind relabels fail the policy snapshot test; frozen edges are file paths, so placement edits
// cannot borrow them; moves within application/ that change a kind remain review-only.
const pathKinds: readonly (readonly [readonly TargetModuleKind[], readonly string[]])[] = [
  [["host"], ["cli/", "commands/", "extension/", "mcp/", "cli.ts", "extension.ts", "index.ts"]],
  [
    ["assembly", "feature", "capability", "app-kernel"],
    ["application/", "operator-answer-exchange-resource.ts"],
  ],
  [["outer-service"], ["artifacts/", "measurement/", "report/", "runner/"]],
  [
    ["core"],
    [
      "adapters/",
      "binding/",
      "calibration/",
      "case-inventory/",
      "contracts/",
      "evalset/",
      "evidence/",
      "gates/",
      "lifecycle/",
      "project/",
      "proposals/",
      "runtime/",
      "security/",
      "verifier/",
    ],
  ],
  [["shared-kernel"], ["content-addressing/", "package-info.ts"]],
]
const messages = {
  upward_kind_dependency:
    "Move the needed contract down to a kind the importer may depend on, or have the caller pass a value or port; do not relabel the module kind to pass.",
  forbidden_kind_dependency:
    "The target architecture forbids this kind pair: hosts reach application work through the assembly or app kernel, and the app kernel does not depend on outer services; route through an allowed kind instead of adding a frozen exception.",
  unfrozen_feature_dependency:
    "A new dependency between features is not allowed; extract the shared contract to a capability or core owner.",
} as const

/** An import edge [source, target] between src/ files; every statement between them shares it. */
export type FrozenEdge = readonly [source: string, target: string]

export type TargetModulePolicy = Readonly<{
  schema: "goppi.target_module_policy.v2"
  modules: Readonly<Record<string, Readonly<{ kind: TargetModuleKind }>>>
}>

export type TargetModuleKindViolation = Readonly<{
  source: string
  target: string
  source_module: string
  target_module: string
  source_kind: TargetModuleKind
  target_kind: TargetModuleKind
  kind: DependencyEdge["kind"]
  type_only: boolean
  reason: keyof typeof messages
  message: string
}>

/** Validates the closed policy shape; placement drift is checked with the source graph. */
export function parseTargetModulePolicy(value: unknown): TargetModulePolicy {
  if (
    !record(value) ||
    Object.keys(value).some((key) => key !== "schema" && key !== "modules") ||
    value.schema !== "goppi.target_module_policy.v2" ||
    !record(value.modules)
  )
    invalidPolicy("invalid policy header")
  const modules = Object.entries(value.modules).map(([module, entry]) => {
    if (!record(entry) || Object.keys(entry).some((key) => key !== "kind"))
      invalidPolicy(`invalid module entry: ${module}`)
    const kind = kindOrder.find((candidate) => candidate === entry.kind)
    if (kind === undefined) invalidPolicy(`unknown kind for ${module}`)
    return [module, { kind }] as const
  })
  return { schema: "goppi.target_module_policy.v2", modules: Object.fromEntries(modules) }
}

/**
 * Enforces the r12 kind matrix for every import form. The frozen edges are the entries of the
 * violation store, as in ArchUnit FreezingArchRule: a ratchet ledger whose subject is a file edge
 * `source target` and whose rule is the reason the edge is forbidden. Only a stored downward or
 * feature edge stays frozen; an upward edge never passes.
 */
export function checkTargetModuleKinds(
  graph: ModuleGraph,
  placement: SourcePlacementReport,
  policy: TargetModulePolicy,
  frozenEdges: readonly RatchetEntry[],
): Readonly<{
  schema: "goppi.target_module_kinds.v2"
  mode: "enforced_kind_direction_and_frozen_edges"
  kind_order: readonly TargetModuleKind[]
  violations: readonly TargetModuleKindViolation[]
  stale_frozen_edges: readonly FrozenEdge[]
  /** Edge counts are import statements; frozen_edges counts the entries their edges match. */
  stats: Readonly<{
    cross_module_edges: number
    feature_to_feature_edges: number
    frozen_edges: number
  }>
}> {
  const targetGraph = reportTargetModuleGraph(graph, placement)
  if (targetGraph.analysis_status !== "complete" || placement.missing_registered_files.length > 0)
    throw new Error("TARGET_MODULE_KINDS_INCOMPLETE")
  const placedModules = new Set(placement.assignments.map(({ module }) => module))
  const kinds = new Map(Object.entries(policy.modules).map(([module, { kind }]) => [module, kind]))
  for (const module of placedModules)
    if (!kinds.has(module)) policyDrift(`module without a kind: ${module}`)
  for (const module of kinds.keys())
    if (!placedModules.has(module)) policyDrift(`unknown module: ${module}`)
  const owners = new Map<string, Readonly<{ module: string; kind: TargetModuleKind }>>()
  for (const { path, module } of placement.assignments) {
    const slash = path.indexOf("/")
    const top = slash === -1 ? path : path.slice(0, slash + 1)
    const allowed = pathKinds.find(([, paths]) => paths.includes(top))?.[0]
    const kind = kinds.get(module)
    if (allowed === undefined || kind === undefined || !allowed.includes(kind))
      policyDrift(`${path} cannot belong to ${module} as ${kind}`)
    owners.set(path, { module, kind })
  }

  const violations: TargetModuleKindViolation[] = []
  let crossModuleEdges = 0
  let featureToFeatureEdges = 0
  for (const edge of graph.edges) {
    // External and unresolved imports have no target; ../ targets lie outside the source root.
    if (edge.target === null || edge.target.startsWith("../")) continue
    const source = owners.get(edge.source)
    const target = owners.get(edge.target)
    if (source === undefined || target === undefined)
      throw new Error("TARGET_MODULE_KINDS_INCOMPLETE")
    if (source.module === target.module) continue
    crossModuleEdges += 1
    const betweenFeatures = source.kind === "feature" && target.kind === "feature"
    if (betweenFeatures) featureToFeatureEdges += 1
    // A non-host import of a host is also an inward_host_dependency; both rules report it.
    let reason: keyof typeof messages | undefined
    if (forbiddenKindPair(source.kind, target.kind))
      reason =
        kindOrder.indexOf(source.kind) > kindOrder.indexOf(target.kind)
          ? "upward_kind_dependency"
          : "forbidden_kind_dependency"
    else if (betweenFeatures) reason = "unfrozen_feature_dependency"
    if (reason === undefined) continue
    violations.push({
      source: edge.source,
      target: edge.target,
      source_module: source.module,
      target_module: target.module,
      source_kind: source.kind,
      target_kind: target.kind,
      kind: edge.kind,
      type_only: edge.typeOnly,
      reason,
      message: messages[reason],
    })
  }
  // Every statement between two files shares their entry; upward edges are hard and never pass.
  const store = compareRatchetLedger(
    frozenEdges,
    violations.map(({ source, target, reason }) => ({
      subject: `${source} ${target}`,
      rule: reason,
      count: 1,
    })),
    ratchetLedgers.target_module_frozen_edges,
  )
  const failing = new Set(
    [...store.new, ...store.hard].map(({ subject, rule }) => `${subject} ${rule}`),
  )
  return {
    schema: "goppi.target_module_kinds.v2",
    mode: "enforced_kind_direction_and_frozen_edges",
    kind_order: [...kindOrder],
    violations: violations
      .filter(({ source, target, reason }) => failing.has(`${source} ${target} ${reason}`))
      .sort(
        (left, right) =>
          compareText(left.source, right.source) ||
          compareText(left.target, right.target) ||
          compareText(left.kind, right.kind),
      ),
    stale_frozen_edges: store.stale.map(({ subject }) => frozenEdge(subject)),
    stats: {
      cross_module_edges: crossModuleEdges,
      feature_to_feature_edges: featureToFeatureEdges,
      frozen_edges: store.held.length,
    },
  }
}

/** The [source, target] files of a frozen edge entry's subject. */
export function frozenEdge(subject: string): FrozenEdge {
  const [source = "", target = ""] = subject.split(" ")
  return [source, target]
}

function forbiddenKindPair(source: TargetModuleKind, target: TargetModuleKind): boolean {
  return plate13[source].split(" ")[kindOrder.indexOf(target)] === "✕"
}

type JsonRecord = Readonly<{
  schema?: unknown
  modules?: unknown
  kind?: unknown
}>

function record(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function invalidPolicy(reason: string): never {
  throw new Error(`TARGET_MODULE_POLICY_INVALID: ${reason}`)
}

function policyDrift(reason: string): never {
  throw new Error(`TARGET_MODULE_POLICY_DRIFT: ${reason}`)
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
