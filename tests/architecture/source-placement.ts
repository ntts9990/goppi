import { posix } from "node:path"

type PlacementRule = Readonly<{
  id: string
  module: string
  role: string
  directories?: readonly string[]
  files?: readonly string[]
}>

type PlacementTable = Readonly<{
  schema: "goppi.source_placement.v1"
  basis_commit: string
  source_root: "src"
  rules: readonly PlacementRule[]
}>

type Assignment = Readonly<{ path: string; rule: string; module: string; role: string }>

export type SourcePlacementReport = Readonly<{
  schema: "goppi.source_placement_report.v1"
  mode: "report_only"
  basis_commit: string
  inventory: "semantic_graph.modules"
  source_root: "src"
  source_files: number
  mapped_files: number
  assignments: readonly Assignment[]
  unmapped_files: readonly string[]
  missing_registered_files: readonly string[]
}>

/** Classifies the graph's complete source inventory; it does not enforce placement. */
export function reportSourcePlacement(
  modules: readonly string[],
  input: unknown,
): SourcePlacementReport {
  const table = parseTable(input)
  const exact = new Map<string, PlacementRule>()
  const directories = new Map<string, PlacementRule>()
  const ids = new Set<string>()
  for (const rule of table.rules) {
    if (ids.has(rule.id)) invalidTable(`duplicate rule id: ${rule.id}`)
    ids.add(rule.id)
    for (const file of rule.files ?? []) {
      if (exact.has(file)) invalidTable(`duplicate file: ${file}`)
      exact.set(file, rule)
    }
    for (const directory of rule.directories ?? []) {
      if (directories.has(directory)) invalidTable(`duplicate directory: ${directory}`)
      directories.set(directory, rule)
    }
  }

  const inventory = new Set<string>()
  const assignments: Assignment[] = []
  const unmapped: string[] = []
  for (const path of modules) {
    if (!validPath(path) || !sourceFile(path) || inventory.has(path)) {
      throw new Error(`SOURCE_PLACEMENT_INVENTORY_INVALID: ${path}`)
    }
    inventory.add(path)
    const rule = exact.get(path) ?? directories.get(posix.dirname(path))
    if (rule === undefined) {
      unmapped.push(path)
    } else {
      assignments.push({ path, rule: rule.id, module: rule.module, role: rule.role })
    }
  }

  assignments.sort((left, right) => compareText(left.path, right.path))
  unmapped.sort(compareText)
  const missing = [...exact.keys()].filter((path) => !inventory.has(path)).sort(compareText)
  return {
    schema: "goppi.source_placement_report.v1",
    mode: "report_only",
    basis_commit: table.basis_commit,
    inventory: "semantic_graph.modules",
    source_root: table.source_root,
    source_files: modules.length,
    mapped_files: assignments.length,
    assignments,
    unmapped_files: unmapped,
    missing_registered_files: missing,
  }
}

function parseTable(input: unknown): PlacementTable {
  if (!record(input)) invalidTable("table must be an object")
  if (
    Object.keys(input).some(
      (key) => !["schema", "basis_commit", "source_root", "rules"].includes(key),
    ) ||
    input.schema !== "goppi.source_placement.v1" ||
    input.source_root !== "src" ||
    typeof input.basis_commit !== "string" ||
    !/^[a-f0-9]{40}$/u.test(input.basis_commit) ||
    !Array.isArray(input.rules)
  ) {
    invalidTable("invalid table header")
  }
  const rules: PlacementRule[] = input.rules.map((value: unknown) => {
    if (!record(value)) invalidTable("rule must be an object")
    const keys = Object.keys(value)
    if (
      keys.some((key) => !["id", "module", "role", "directories", "files"].includes(key)) ||
      !nonempty(value.id) ||
      !nonempty(value.module) ||
      !nonempty(value.role)
    ) {
      invalidTable("invalid rule identity")
    }
    const hasFiles = Object.hasOwn(value, "files")
    const hasDirectories = Object.hasOwn(value, "directories")
    if (hasFiles === hasDirectories) invalidTable(`rule ${value.id} needs exactly one path kind`)
    const paths = hasFiles ? value.files : value.directories
    if (
      !Array.isArray(paths) ||
      paths.length === 0 ||
      paths.some(
        (path: unknown) =>
          typeof path !== "string" || !validPath(path) || (hasFiles && !sourceFile(path)),
      )
    ) {
      invalidTable(`rule ${value.id} has invalid paths`)
    }
    return {
      id: value.id,
      module: value.module,
      role: value.role,
      ...(hasFiles ? { files: paths } : { directories: paths }),
    }
  })
  return {
    schema: "goppi.source_placement.v1",
    basis_commit: input.basis_commit,
    source_root: "src",
    rules,
  }
}

function validPath(value: string): boolean {
  return (
    value.length > 0 &&
    !value.startsWith("/") &&
    !value.includes("\\") &&
    !value.includes(":") &&
    [...value].every((character) => character.charCodeAt(0) >= 32) &&
    value.split("/").every((part) => part.length > 0 && part !== "." && part !== "..")
  )
}

function sourceFile(path: string): boolean {
  return /\.(?:[cm]?ts|tsx)$/u.test(path) && !/\.d\.[cm]?ts$/u.test(path)
}

type PlacementRecord = Readonly<{
  schema?: unknown
  basis_commit?: unknown
  source_root?: unknown
  rules?: unknown
  id?: unknown
  module?: unknown
  role?: unknown
  files?: unknown
  directories?: unknown
}>

function record(value: unknown): value is PlacementRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function invalidTable(reason: string): never {
  throw new Error(`SOURCE_PLACEMENT_TABLE_INVALID: ${reason}`)
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
