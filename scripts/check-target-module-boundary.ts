import { execFileSync } from "node:child_process"
import { lstatSync, readdirSync, readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"

import * as ts from "typescript"

import { identifierGrammarFindings } from "../tests/architecture/identifier-grammar-owners.js"
import { checkPackageImports } from "../tests/architecture/package-imports.js"
import {
  judgeRatchetLedger,
  type RatchetFinding,
  type RatchetLedgerSpec,
  type RatchetProblem,
  type RatchetVerdicts,
  readRatchetLedger,
} from "../tests/architecture/ratchet-ledger.js"
import { ratchetLedgers } from "../tests/architecture/ratchets.js"
import { checkSemanticArchitecture } from "../tests/architecture/semantic-boundary-policy.js"
import { buildModuleGraph } from "../tests/architecture/semantic-graph.js"
import {
  checkV4ConclusionOwners,
  sourcePatternFindings,
} from "../tests/architecture/source-patterns.js"
import { reportSourcePlacement } from "../tests/architecture/source-placement.js"
import { checkSourceReachability } from "../tests/architecture/source-reachability.js"
import {
  checkCompareVerifierGeneratorCallers,
  checkLocalAliasOwner,
  checkRawTransportWaitOwner,
} from "../tests/architecture/symbol-owner-policy.js"
import { checkTargetModuleBoundary } from "../tests/architecture/target-module-boundary-policy.js"
import {
  checkTargetModuleKinds,
  parseTargetModulePolicy,
  type TargetModulePolicy,
} from "../tests/architecture/target-module-kind-policy.js"
import {
  checkRealDockerLimitOwner,
  checkRealTreeRootInTests,
  checkTemporaryRootCreation,
  temporaryRootFindings,
  walkProblems,
} from "../tests/architecture/test-tree-policy.js"
import {
  architectureMetricDefinitionDrift,
  definitions,
} from "./architecture-metrics/definitions.js"
import { measureFunctions } from "./architecture-metrics/source.js"
import { buildEntries } from "./architecture-metrics/structure.js"

// The real roots belong to this gate alone: tests judge fixtures, and the whole tree is judged here
// once (real_tree_root_in_test).
const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
const sourceDirectory = join(repositoryRoot, "src")
const graph = await buildModuleGraph(sourceDirectory)
const experiments = await buildModuleGraph(join(repositoryRoot, "experiments"))
const placement = reportSourcePlacement(
  graph.modules,
  JSON.parse(
    await readFile(new URL("../tests/architecture/source-placement.json", import.meta.url), "utf8"),
  ),
)
// A withheld boundary verdict is reported like a kind error, so the verdicts after it still run.
let report: ReturnType<typeof checkTargetModuleBoundary> | Readonly<{ error: string }>
try {
  report = checkTargetModuleBoundary(graph, placement)
} catch (cause) {
  report = { error: cause instanceof Error ? cause.message : String(cause) }
}
// Each ledger's problems are listed as ratchet_invalid; a frozen edge store without readable
// entries withholds the kind verdict, as an unreadable policy does.
const ratchetInvalid: RatchetProblem[] = []
let policy: TargetModulePolicy | undefined
let kinds: ReturnType<typeof checkTargetModuleKinds> | Readonly<{ error: string }>
try {
  const policyUrl = new URL("../tests/architecture/target-module-policy.json", import.meta.url)
  policy = parseTargetModulePolicy(JSON.parse(await readFile(policyUrl, "utf8")))
  const frozen = ratchetLedgers.target_module_frozen_edges
  const store = readRatchetLedger(await readFile(join(repositoryRoot, frozen.path), "utf8"), frozen)
  ratchetInvalid.push(...store.invalid.map((problem) => ({ ledger: frozen.ledger, problem })))
  if (store.entries === undefined)
    throw new Error(`TARGET_MODULE_FROZEN_EDGES_INVALID: ${store.invalid.join("; ")}`)
  kinds = checkTargetModuleKinds(graph, placement, policy, store.entries)
} catch (cause) {
  kinds = { error: cause instanceof Error ? cause.message : String(cause) }
}
console.log(
  JSON.stringify({
    ...report,
    source_files: graph.modules.length,
    mapped_files: placement.mapped_files,
    target_module_kinds: kinds,
  }),
)
if (
  "error" in report ||
  report.violations.length > 0 ||
  "error" in kinds ||
  kinds.violations.length > 0 ||
  kinds.stale_frozen_edges.length > 0
)
  process.exitCode = 1
// The build entries and the designated functions' rows, read as architecture:metrics reads them.
// An unreadable package.json or ledger is reported as the reachability finding, like a kind error,
// so the verdicts after it still run.
let entries: readonly string[] = []
let dependencies: Readonly<Record<string, string>> | undefined
let reachability: RatchetVerdicts
try {
  const packageJson = JSON.parse(await readFile(join(repositoryRoot, "package.json"), "utf8")) as {
    scripts: Readonly<Record<string, string>>
    dependencies?: Readonly<Record<string, string>>
  }
  dependencies = packageJson.dependencies ?? {}
  const packageScripts = new Map(Object.entries(packageJson.scripts))
  entries = buildEntries(packageScripts.get("build") ?? "", definitions.source_prefix)
  const { path } = ratchetLedgers.source_reachability
  reachability = checkSourceReachability(await readFile(join(repositoryRoot, path), "utf8"), {
    graph,
    entries,
    scripts: await buildModuleGraph(join(repositoryRoot, "scripts")),
    packageScripts,
    readRepositoryFile: (path) => {
      try {
        return readFileSync(join(repositoryRoot, path), "utf8")
      } catch {
        return undefined
      }
    },
  })
} catch (cause) {
  reachability = unchecked(ratchetLedgers.source_reachability, cause)
}
// One walk of src and of tests feeds every rule over file text; the TypeScript rules read the
// graph's modules from it, and Git's file list checks that it missed nothing.
const sourceTree = readTree(sourceDirectory)
const sources = new Map(graph.modules.map((path) => [path, sourceTree.get(path) ?? ""] as const))
const sourceScripts = new Map([...sourceTree].filter(([path]) => /\.[cm]?[jt]sx?$/u.test(path)))
const tests = readTree(join(repositoryRoot, "tests"))
const ratchets = [
  reachability,
  judge(ratchetLedgers.identifier_grammar_copies, () => identifierGrammarFindings(sources)),
  judge(ratchetLedgers.source_patterns, () => sourcePatternFindings(sources)),
  judge(ratchetLedgers.test_temporary_root, () => temporaryRootFindings(tests)),
]
const designated = new Set(definitions.designated_functions.map((id) => id.split("#")[0]))
const functions = graph.modules
  .filter((path) => designated.has(path))
  .map((path) =>
    measureFunctions(
      ts.createSourceFile(path, sources.get(path) ?? "", ts.ScriptTarget.ESNext, true),
      path,
    ),
  )
// Each failed verdict prints its name with its violations; the frozen edge store is judged in the
// kind result above.
for (const [verdict, violations] of Object.entries({
  // Git's list holds tracked files and untracked ones it does not ignore; its stderr is piped, so
  // only JSON reaches the output.
  tree_walk_incomplete: walkProblems(
    new Set([
      ...[...sourceTree.keys()].map((path) => `src/${path}`),
      ...[...tests.keys()].map((path) => `tests/${path}`),
    ]),
    () =>
      execFileSync(
        "git",
        ["-C", repositoryRoot, "ls-files", "-z", "-co", "--exclude-standard", "--", "src", "tests"],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
      )
        .split("\0")
        .filter((path) => path.length > 0),
    (path) => lstatSync(join(repositoryRoot, path)).isFile(),
  ),
  semantic_violations: checkSemanticArchitecture(graph),
  // An unreadable package.json has already failed the reachability verdict.
  undeclared_package_imports:
    dependencies === undefined ? [] : checkPackageImports(graph, dependencies),
  local_alias_owner: checkLocalAliasOwner(graph),
  raw_transport_wait_owner: checkRawTransportWaitOwner(graph, experiments),
  compare_verifier_generator_callers: checkCompareVerifierGeneratorCallers(graph, sourceScripts),
  v4_conclusion_owners: checkV4ConclusionOwners(sources),
  real_docker_limit_owner: checkRealDockerLimitOwner(tests),
  macos_temporary_root_creation: checkTemporaryRootCreation(tests),
  real_tree_root_in_test: checkRealTreeRootInTests(tests),
  ratchet_new: ratchets.flatMap(({ new: added }) => added),
  ratchet_stale: ratchets.flatMap(({ stale }) => stale),
  ratchet_hard: ratchets.flatMap(({ hard }) => hard),
  ratchet_invalid: [...ratchetInvalid, ...ratchets.flatMap(({ invalid }) => invalid)],
  // An unreadable policy has already failed the kind verdict.
  architecture_metrics_definition_drift:
    policy === undefined
      ? []
      : architectureMetricDefinitionDrift(graph, placement, policy, {
          functions: functions.flat(),
          repository: { entries },
        }),
})) {
  if (violations.length === 0) continue
  console.error(JSON.stringify({ [verdict]: violations }))
  process.exitCode = 1
}

/** Judges a static ledger; a ledger or input it cannot read is that ledger's one problem. */
function judge(
  spec: RatchetLedgerSpec,
  findings: () => readonly RatchetFinding[],
): RatchetVerdicts {
  try {
    return judgeRatchetLedger(
      readFileSync(join(repositoryRoot, spec.path), "utf8"),
      spec,
      findings(),
    )
  } catch (cause) {
    return unchecked(spec, cause)
  }
}

/** The verdicts of a ledger the gate could not check, so the verdicts after it still run. */
function unchecked(spec: RatchetLedgerSpec, cause: unknown): RatchetVerdicts {
  const problem = `cannot check the ledger: ${cause instanceof Error ? cause.message : String(cause)}`
  return { new: [], stale: [], hard: [], invalid: [{ ledger: spec.ledger, problem }] }
}

/** The text of every file under a directory, by its path relative to it, in code-unit order. */
function readTree(root: string): ReadonlyMap<string, string> {
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort()
  return new Map(files.map((file) => [file, readFileSync(join(root, file), "utf8")] as const))
}
