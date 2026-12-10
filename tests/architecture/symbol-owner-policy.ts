import { isDeepStrictEqual } from "node:util"

import * as ts from "typescript"

import type { ArchitectureFinding, ModuleGraph, SymbolOrigin } from "./semantic-types.js"

const aliasOwner = "contracts/local-alias.ts"
const aliasName = "LocalAliasSchema"
const aliasOwnerExport = {
  source: aliasOwner,
  name: aliasName,
  typeOnly: false,
  origins: [{ module: aliasOwner, name: aliasName }],
}
const aliasMessage =
  "Plan, local-aa, baseline-discovery and host readers accept the same stored aliases only while they share one grammar: contracts/local-alias.ts exports LocalAliasSchema once, and no module defines another or re-exports that file."
const transportWaitStore = "application/live-execution/transport-wait-store.ts"
const transportWaitWriter = "persistLocalTransportWait"
// Named by file name alone: the public snapshot leaves the study out, and the rule holds there too.
const studyAdapterFile = "native-study-transport-wait.ts"
const transportWaitMessage =
  "Raw transport-wait persistence stays private to the authenticated study adapter: application/live-execution/transport-wait-store.ts defines persistLocalTransportWait once, no src module imports it or exports it from index.ts, and at most one experiments module, the study's native-study-transport-wait.ts, imports it."
const scorerModule = "compare-verifier-scripts"
const scorerGenerator = `verifier/${scorerModule}.ts`
const scorerOwner = "application/live-execution/isolated-scorer-program.ts"
const scorerMessage =
  "The JSON scorer program is built through one application owner, so stage admission and settlement validation build the same program: application/live-execution/isolated-scorer-program.ts imports verifier/compare-verifier-scripts.ts, and no other module imports, re-exports, lazily loads or names it in a string."

/**
 * Lists each way the local alias grammar leaves its owner: another export of the name or of the
 * owner's bindings, a re-export of the owner, or the owner's own export missing or repeated.
 */
export function checkLocalAliasOwner(graph: ModuleGraph): readonly ArchitectureFinding[] {
  const findings: ArchitectureFinding[] = []
  const add = (path: readonly string[]) => {
    findings.push({ rule: "LOCAL_ALIAS_OWNER", path, message: aliasMessage })
  }
  let owned = 0
  for (const exported of graph.exports) {
    // A namespace re-export records the owner module under a path-like name, so match the module.
    if (
      exported.name !== aliasName &&
      !exported.origins.some(({ module }) => module === aliasOwner)
    )
      continue
    if (isDeepStrictEqual(exported, aliasOwnerExport)) owned += 1
    else add([exported.source, exported.name])
  }
  // Requiring the owner's export keeps a match that finds nothing from passing.
  if (owned !== 1) add([aliasOwner, aliasName])
  for (const edge of graph.edges)
    if (edge.kind === "export" && edge.target === aliasOwner) add([edge.source, aliasOwner])
  return findings
}

/**
 * Lists each import of the raw transport-wait writer in src, each SDK root export of it, each
 * experiments import outside the study adapter or beyond its one, and the writer's own definition
 * missing or repeated. Experiments paths carry an `experiments/` prefix; src paths are relative to
 * src. A tree without the study, such as the public snapshot, has no importer to own.
 */
export function checkRawTransportWaitOwner(
  source: ModuleGraph,
  experiments: ModuleGraph,
): readonly ArchitectureFinding[] {
  const findings: ArchitectureFinding[] = []
  const add = (path: readonly string[]) => {
    findings.push({ rule: "RAW_TRANSPORT_WAIT_OWNER", path, message: transportWaitMessage })
  }
  const reaches = ({ origins }: Readonly<{ origins: readonly SymbolOrigin[] }>) =>
    origins.some(({ name }) => name === transportWaitWriter)
  // Requiring the writer's one definition keeps a match that finds nothing from passing.
  const defined = source.exports.filter(
    (exported) => exported.source === transportWaitStore && exported.name === transportWaitWriter,
  ).length
  if (defined !== 1) add([transportWaitStore, transportWaitWriter])
  const studyImports = experiments.bindings.filter(reaches)
  for (const binding of studyImports)
    if (binding.source.split("/").at(-1) !== studyAdapterFile || studyImports.length > 1)
      add([`experiments/${binding.source}`, binding.specifier])
  for (const binding of source.bindings.filter(reaches)) add([binding.source, binding.specifier])
  for (const exported of source.exports)
    if (exported.source === "index.ts" && reaches(exported)) add([exported.source, exported.name])
  return findings
}

/**
 * Lists each module that reaches the compare verifier generator other than its one owner, and the
 * owner's own import when it is missing. A module reaches it by any import form (static, type-only,
 * re-export, lazy or side-effect) or by a string literal that names it, such as a path handed to
 * `new URL`; `sources` holds the text of every JavaScript and TypeScript file under src, so a file
 * outside the TypeScript graph is read too. Only string literals count, read with the TypeScript
 * parser from the files whose text names the module: a name in a comment does not. A barrel that
 * re-exports the generator is listed itself, so its importers cannot load the generator unnoticed,
 * and a computed import already withholds the boundary verdict.
 */
export function checkCompareVerifierGeneratorCallers(
  graph: ModuleGraph,
  sources: ReadonlyMap<string, string>,
): readonly ArchitectureFinding[] {
  const importers = new Set(
    graph.edges.filter(({ target }) => target === scorerGenerator).map(({ source }) => source),
  )
  const naming = [...sources]
    .filter(
      ([path, text]) =>
        path !== scorerGenerator && text.includes(scorerModule) && namesInString(path, text),
    )
    .map(([path]) => path)
  const findings = [...new Set([...importers, ...naming])]
    .filter((caller) => caller !== scorerOwner)
    .sort()
    .map(
      (caller): ArchitectureFinding => ({
        rule: "COMPARE_VERIFIER_GENERATOR_CALLERS",
        path: [caller, scorerGenerator],
        message: scorerMessage,
      }),
    )
  // Requiring the owner's import keeps a match that finds nothing from passing.
  if (!importers.has(scorerOwner))
    findings.push({
      rule: "COMPARE_VERIFIER_GENERATOR_CALLERS",
      path: [scorerOwner, scorerGenerator],
      message: scorerMessage,
    })
  return findings
}

/** Whether a string literal or template text of the file names the generator module. */
function namesInString(file: string, text: string): boolean {
  let named = false
  const visit = (node: ts.Node): void => {
    if (named) return
    if (
      (ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)) &&
      node.text.includes(scorerModule)
    )
      named = true
    else ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, false))
  return named
}
