import { posix } from "node:path"

import { buildEntries, unreachableFiles } from "../../scripts/architecture-metrics/structure.js"
import { judgeRatchetLedger, type RatchetEntry, type RatchetVerdicts } from "./ratchet-ledger.js"
import { ratchetLedgers } from "./ratchets.js"
import type { ModuleGraph } from "./semantic-types.js"

/**
 * Every src file that no import chain from a build entry reaches has one entry in the ratchet
 * ledger source-reachability.json (r13 WP-C0.4), so code outside the build stays a recorded
 * decision. The rule is `unreachable_from_build`; the reason is a code this check verifies.
 *
 * - Until `design`, a reason this check proves: `package_script:<name>`, the file is in the runtime
 *   import closure of the scripts/*.ts files that package.json script runs; or
 *   `out_of_graph_program:<path>`, that repository file outside src and tests names a runtime
 *   export of the file.
 * - Until a slice, `in_progress` (the slice connects work under way) or `missing_link` (the
 *   product should call the file, and the slice connects it).
 */
export type SourceReachabilityInputs = Readonly<{
  /** The src graph. */
  graph: ModuleGraph
  /** The build entries, relative to src. */
  entries: readonly string[]
  /** The graph of the scripts directory beside src: package scripts run `scripts/<file>`. */
  scripts: ModuleGraph
  /** package.json scripts by name. */
  packageScripts: ReadonlyMap<string, string>
  /** The text of a file by its repository path; undefined when there is none. */
  readRepositoryFile: (path: string) => string | undefined
}>

export function checkSourceReachability(
  ledgerText: string,
  inputs: SourceReachabilityInputs,
): RatchetVerdicts {
  return judgeRatchetLedger(
    ledgerText,
    ratchetLedgers.source_reachability,
    unreachableFiles(inputs.graph, inputs.entries).map((path) => ({
      subject: path,
      rule: "unreachable_from_build",
      count: 1,
    })),
    (entry) => entryProblem(entry, inputs),
  )
}

function entryProblem(
  { subject: path, until, reason }: RatchetEntry,
  inputs: SourceReachabilityInputs,
): string | undefined {
  if (until === "design") {
    const [, kind, value = ""] = /^([a-z_]+):(\S+)$/u.exec(reason) ?? []
    if (kind === "package_script") return packageScriptProblem(path, value, inputs)
    if (kind === "out_of_graph_program") return programProblem(path, value, inputs)
    return `${path}: an entry until design takes package_script:<name> or out_of_graph_program:<path>, not ${reason}`
  }
  return reason === "in_progress" || reason === "missing_link"
    ? undefined
    : `${path}: an entry until a slice takes in_progress or missing_link, not ${reason}`
}

/** The file is in the runtime import closure of the scripts/*.ts files the package script runs. */
function packageScriptProblem(
  path: string,
  name: string,
  { graph, scripts, packageScripts }: SourceReachabilityInputs,
): string | undefined {
  const command = packageScripts.get(name)
  if (command === undefined) return `${path}: package.json has no script ${name}`
  const runs = buildEntries(command, "scripts")
  if (runs.length === 0) return `${path}: package script ${name} runs no scripts/*.ts file`
  // The script runs what its runtime imports load: through scripts files to the src files they
  // import, then through src. A type-only import loads nothing.
  const runtimeScripts = runtimeImports(scripts)
  const unreachedScripts = new Set(unreachableFiles(runtimeScripts, runs))
  const sourceEntries = runtimeScripts.edges.flatMap(({ source, target }) =>
    !unreachedScripts.has(source) && target?.startsWith("../src/")
      ? [target.slice("../src/".length)]
      : [],
  )
  const unreachedSource = new Set(unreachableFiles(runtimeImports(graph), sourceEntries))
  return graph.modules.includes(path) && !unreachedSource.has(path)
    ? undefined
    : `${path}: package script ${name} runs ${runs.map((file) => `scripts/${file}`).join(", ")}, whose runtime imports do not reach it`
}

function runtimeImports(graph: ModuleGraph): ModuleGraph {
  return { ...graph, edges: graph.edges.filter((edge) => !edge.typeOnly) }
}

/** The program is a repository file outside src and tests that names a runtime export of the file. */
function programProblem(
  path: string,
  program: string,
  { graph, readRepositoryFile }: SourceReachabilityInputs,
): string | undefined {
  const file = posix.normalize(program)
  // Lower case too, since a case-insensitive file system reads SRC/ as src/.
  const top = file.split("/")[0]?.toLowerCase()
  if (posix.isAbsolute(file) || top === ".." || top === "src" || top === "tests")
    return `${path}: out_of_graph_program ${program} is not a repository file outside src and tests`
  const text = readRepositoryFile(file)
  if (text === undefined) return `${path}: out_of_graph_program ${program} does not exist`
  const words = new Set(text.match(/[\w$]+/gu))
  return graph.exports.some(
    (exported) => exported.source === path && !exported.typeOnly && words.has(exported.name),
  )
    ? undefined
    : `${path}: ${program} names no runtime export of it`
}
