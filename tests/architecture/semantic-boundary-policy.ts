import { readFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { join } from "node:path"

import * as ts from "typescript"

import { findRuntimeCycles, runtimeAdjacency, shortestPath } from "./semantic-graph-rules.js"
import type {
  ArchitectureFinding,
  DependencyEdge,
  ImportedBinding,
  ModuleGraph,
  SymbolOrigin,
} from "./semantic-types.js"

// A directory here must remain independent of application composition. Membership
// does not claim that every file is pure: project, runtime and case-inventory also
// contain effect-owning adapters whose dependencies point inward.
const inwardLayers = new Set([
  "adapters",
  "binding",
  "calibration",
  "case-inventory",
  "content-addressing",
  "contracts",
  "evalset",
  "evidence",
  "gates",
  "lifecycle",
  "project",
  "proposals",
  "runtime",
  "security",
  "verifier",
])
// Measurement remains a conservative forbidden target under the existing policy;
// the artifacts aggregate depends on it. Their responsibility-level classification
// is a separate migration from this direction guard.
const forbiddenInwardTargets = new Set([
  "application",
  "artifacts",
  "cli",
  "commands",
  "extension",
  "mcp",
  "measurement",
  "report",
  "runner",
])
const forbiddenPilotTargets: Readonly<Record<string, ReadonlySet<string>>> = {
  cli: new Set(["extension", "measurement", "report", "runner"]),
  extension: new Set(["cli", "measurement", "report", "runner"]),
  application: new Set(["cli", "extension"]),
  measurement: new Set(["cli", "extension", "application", "report", "runner"]),
  report: new Set(["cli", "extension", "application", "runner"]),
  runner: new Set(["cli", "extension", "application", "measurement", "report"]),
}

// These modules own process acquisition. Their pure dependencies are not enumerated. A Git owner
// also passes every call `env: readOnlyGitEnvironment()`, adding at most the commit identity and
// Git's allocation limit, which only restricts Git, so no call drops the overrides that keep
// repository config from naming a command for Git to run.
const processOwners = new Map([
  ["runtime/docker-cli.ts", { binding: "spawn", gitEnvironment: false }],
  ["runtime/native-kernel.ts", { binding: "spawn", gitEnvironment: false }],
  ["runtime/native-supervisor.ts", { binding: "spawn", gitEnvironment: false }],
  // Asks ps and sysctl of macOS when a process started. It starts no evaluated program.
  ["runtime/native-workload.ts", { binding: "execFileSync", gitEnvironment: false }],
  // Runs the eosa that a person installed, with a fixed environment. It starts no evaluated program.
  ["runtime/installed-eosa.ts", { binding: "spawn", gitEnvironment: false }],
  ["evalset/git-executable.ts", { binding: "spawnSync", gitEnvironment: true }],
  ["evalset/git-read-process.ts", { binding: "execFileSync", gitEnvironment: true }],
  ["runtime/task-world-git-process.ts", { binding: "spawnSync", gitEnvironment: true }],
])
const gitEnvironmentOwner = "evalset/git-executable.ts"
const gitIdentityKeys = new Set([
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
])
// `GIT_ALLOC_LIMIT` makes Git refuse one allocation above a size; it can name no command.
const gitRestrictionKeys = new Set(["GIT_ALLOC_LIMIT"])
const internalAuthority = new Set([
  "claimExecutionAuthorityForInternalUse",
  "validateExecutionAuthorityForInternalUse",
])
const storageWriters = new Set([
  "writeAuthenticatedArtifact",
  "atomicWriteCanonicalJson",
  "atomicReplaceCanonicalJson",
  "writeImmutableProjectJson",
  "writeImmutableProjectText",
  "writeImmutableProjectBatch",
  "ensurePrivateProjectJsonTemplate",
  "publishPrivateFileNoReplace",
  "ensurePrivateProjectDirectory",
  "ensureAbsoluteDirectory",
  "reserveRunDirectory",
  "openExclusiveFile",
  "removeTemporary",
])
const projectStorageModules = new Set([
  "project/authenticated-artifacts.ts",
  "project/artifacts.ts",
  "project/immutable-artifacts.ts",
  "project/private-filesystem.ts",
])
const filesystemWriters = new Set([
  "appendFile",
  "writeFile",
  "writeFileSync",
  "appendFileSync",
  "createWriteStream",
  "copyFile",
  "copyFileSync",
  "cp",
  "cpSync",
  "mkdir",
  "mkdirSync",
  "rename",
  "renameSync",
  "rm",
  "rmSync",
  "rmdir",
  "rmdirSync",
  "unlink",
  "unlinkSync",
  "link",
  "linkSync",
  "symlink",
  "symlinkSync",
  "open",
  "openSync",
  "chmod",
  "chmodSync",
  "chown",
  "chownSync",
  "truncate",
  "truncateSync",
])
const taskWorldRuntimePorts = new Set([
  // A run's stored output reaches its judgment only as captured bytes and exact UTF-8 text.
  "runtime/captured-stream.ts",
  // A run resolves the Docker executable once for its image checks, probe and attempt.
  // Process execution stays with the reviewed Docker owners; the application only resolves the
  // executable path.
  "runtime/docker-cli.ts",
  "runtime/docker-contracts.ts",
  "runtime/docker-executor.ts",
  // The preclaim check reuses the v5 owner's exact RepoDigest/Id/linux image inspection.
  "runtime/docker-image-identity.ts",
  // A live run builds and validates its v6 request through the request contract's own builder and
  // validator, so the application never copies a policy constant or computes a program digest.
  "runtime/docker-pi-live-contracts.ts",
  // The live read model takes a v6 journal's outcome dimensions from the journal's one projection.
  "runtime/docker-pi-live-journal.ts",
  "runtime/docker-store.ts",
  // A fixture attempt reads the daemon's user namespace (rootless or not) through its one owner,
  // which runs `docker info` via the reviewed CLI owner, and maps the workspace owner to the
  // container user by the same rule the executors apply.
  "runtime/docker-user-namespace.ts",
  // The patch seal rechecks the Pi controls with the v5 owner's own read-only controls check.
  "runtime/docker-workspace-source.ts",
  "runtime/task-world-git-process.ts",
  "runtime/task-world-workspace-reader.ts",
  "runtime/task-world-workspace-writer.ts",
  "runtime/task-world-task-store.ts",
  "runtime/task-world-acceptance-store.ts",
  "runtime/task-world-calibration-store.ts",
  "runtime/task-world-calibration-loader.ts",
  // An isolated-judge test's exercise hands its judge one observation: the run's first owner, a
  // resumed run and the store's record verification derive it here from the receipt and output.
  "runtime/task-world-exercise-observation.ts",
  "runtime/task-world-execution-store.ts",
  // A live claim acquires the operator's host-scoped one-use records before its project claim, and
  // verifies host-binding MACs only through the store, which keeps the host key.
  "runtime/task-world-host-authorization-store.ts",
  // Live policy preparation runs the no-provider host capability check (Engine API and a probe
  // workspace volume) through its one runtime owner before sealing.
  "runtime/task-world-live-host-probe.ts",
  "runtime/task-world-pi-gateway-source.ts",
  // A live attempt's delta is its observation of the collected workspace, sealed and verified
  // against the v6 journal by its one runtime owner.
  "runtime/task-world-pi-live-observation.ts",
  // Live policy preparation applies the workspace volume's own initial roster precheck. It is a
  // pure rule: it moves to contracts after the TR3-F2 integration (follow-up), not into a copy.
  "runtime/task-world-workspace-volume.ts",
])
const taskWorldDockerCliMessage =
  "Task-world may import only resolveDockerExecutable from runtime/docker-cli.ts; process execution stays with the reviewed Docker owners."
const taskWorldApplicationFilesystemReads = new Set(["existsSync", "lstatSync", "realpathSync"])
const taskWorldRuntimeReaderFilesystemReads = new Set([
  "closeSync",
  "constants",
  "fstatSync",
  "lstatSync",
  "opendirSync",
  "openSync",
  "readSync",
  "realpathSync",
])

export function checkSemanticArchitecture(graph: ModuleGraph): readonly ArchitectureFinding[] {
  const findings: ArchitectureFinding[] = []
  const writerOrigins = exportedOrigins(graph, projectStorageModules, storageWriters)
  const isWriter = (origin: SymbolOrigin) => isStorageWriter(origin, writerOrigins)
  const add = (rule: string, path: readonly string[], message: string) => {
    findings.push({ rule, path, message })
  }

  for (const edge of graph.edges) {
    const sourceLayer = layer(edge.source)
    const target = edge.target
    const external = canonicalExternal(edge.specifier)
    if (target === null && edge.specifier.startsWith(".")) {
      add(
        "UNRESOLVED_RELATIVE",
        [edge.source, edge.specifier],
        "Resolve the relative module before assessing its boundary.",
      )
      continue
    }
    // The private metadata owner reads the package manifest, never executable source outside src.
    const packageMetadataImport =
      edge.source === "package-info.ts" &&
      edge.kind === "import" &&
      edge.specifier === "../package.json" &&
      target === "../package.json"
    if (target?.startsWith("../") && !packageMetadataImport)
      add(
        "OUTSIDE_SOURCE_ROOT",
        [edge.source, target],
        "Keep source dependencies inside the declared graph root.",
      )
    if (
      isHostPackage(external) &&
      sourceLayer !== "extension" &&
      !(
        edge.source === "runtime/native-pi-launcher-v3.ts" &&
        external === "@earendil-works/pi-coding-agent"
      )
    )
      add(
        "HOST_DEPENDENCY",
        [edge.source, external],
        "Keep host SDK dependencies at the extension boundary.",
      )
    if (target !== null) {
      if (
        edge.source.startsWith("application/task-world/") &&
        target.startsWith("runtime/") &&
        !taskWorldRuntimePorts.has(target)
      )
        add(
          "TASK_WORLD_RUNTIME_PORT",
          [edge.source, target],
          "Review each runtime port acquired by the task-world application.",
        )
      if (
        edge.source.startsWith("application/task-world/") &&
        target === "runtime/docker-cli.ts" &&
        !taskWorldDockerCliAllowed(graph, edge)
      )
        add("TASK_WORLD_RUNTIME_PORT", [edge.source, target], taskWorldDockerCliMessage)
      const targetLayer = layer(target)
      if (inwardLayers.has(sourceLayer) && forbiddenInwardTargets.has(targetLayer))
        add(
          "CORE_REVERSE_DEPENDENCY",
          [edge.source, target],
          "Inward owners must not depend on application, host or disallowed peer composition.",
        )
      if (forbiddenPilotTargets[sourceLayer]?.has(targetLayer))
        add(
          "PILOT_DIRECTION",
          [edge.source, target],
          "Keep CLI/extension -> application -> measurement/report/runner dependencies one-way.",
        )
      if (edge.source === "index.ts" && target.startsWith("application/"))
        add(
          "ROOT_PRIVATE_DEPENDENCY",
          [edge.source, target],
          "The SDK root must not depend on application command seams.",
        )
      if (
        target.endsWith("/index.ts") &&
        !edge.source.endsWith("/index.ts") &&
        edge.source !== "index.ts"
      )
        add(
          "INDEX_BARREL_IMPORT",
          [edge.source, target],
          "Import the declared contract or implementation directly, not an index barrel.",
        )
    }
    if (external === "node:child_process" && !edge.typeOnly) {
      const bindings = graph.bindings.filter(
        (binding) =>
          binding.source === edge.source &&
          binding.specifier === edge.specifier &&
          !binding.typeOnly,
      )
      if (bindings.length === 0 || bindings.some((binding) => binding.kind === "side_effect"))
        add(
          "PROCESS_OWNER",
          [edge.source, external],
          "Acquire only the process owner's explicitly approved binding.",
        )
    }
  }

  for (const binding of graph.bindings) {
    if (
      binding.source.startsWith("application/task-world/") &&
      binding.origins.some(
        (origin) =>
          origin.module === "runtime/docker-cli.ts" && origin.name !== "resolveDockerExecutable",
      )
    )
      add(
        "TASK_WORLD_RUNTIME_PORT",
        originPath(graph, binding, "runtime/docker-cli.ts"),
        taskWorldDockerCliMessage,
      )
    if (binding.typeOnly) continue
    const processOrigins = binding.origins.filter(
      (origin) => canonicalExternal(origin.module) === "node:child_process",
    )
    if (processOrigins.length > 0) {
      const allowed = processOwners.get(binding.source)?.binding
      if (allowed === undefined || processOrigins.some((origin) => origin.name !== allowed)) {
        add(
          "PROCESS_OWNER",
          originPath(graph, binding, "node:child_process"),
          allowed === undefined
            ? "Only an approved process adapter may acquire child-process bindings."
            : `This process owner may acquire only the original ${allowed} binding.`,
        )
      }
    }
    for (const origin of binding.origins) {
      const filesystemOrigin =
        canonicalExternal(origin.module) === "node:fs" ||
        canonicalExternal(origin.module) === "node:fs/promises"
      if (
        binding.source.startsWith("application/task-world/") &&
        filesystemOrigin &&
        !(origin.module === "node:fs" && taskWorldApplicationFilesystemReads.has(origin.name))
      )
        add(
          "TASK_WORLD_WORKSPACE_WRITER_OWNER",
          originPath(graph, binding, origin.module),
          "Keep task-world filesystem effects behind reviewed runtime ports.",
        )
      if (
        (binding.source.startsWith("application/task-world/") ||
          binding.source.startsWith("runtime/task-world-")) &&
        canonicalExternal(origin.module) === "node:module" &&
        origin.name === "createRequire"
      )
        add(
          "TASK_WORLD_UNSUPPORTED_SYNTAX",
          originPath(graph, binding, origin.module),
          "Do not acquire a dynamic CommonJS loader in task-world code.",
        )
      if (
        binding.source.startsWith("runtime/task-world-") &&
        binding.source !== "runtime/task-world-workspace-writer.ts" &&
        filesystemOrigin &&
        !(
          binding.source === "runtime/task-world-workspace-reader.ts" &&
          origin.module === "node:fs" &&
          taskWorldRuntimeReaderFilesystemReads.has(origin.name)
        )
      )
        add(
          "TASK_WORLD_WORKSPACE_WRITER_OWNER",
          originPath(graph, binding, origin.module),
          "Keep task-world runtime filesystem effects in the declared reader or writer.",
        )
      if (
        origin.module === "security/execution-authority.ts" &&
        (internalAuthority.has(origin.name) || origin.name === "*")
      )
        add(
          "EXECUTION_AUTHORITY_OWNER",
          originPath(graph, binding, origin.module),
          "Internal claim/validate authority and the whole module stay inside security/execution-authority.ts.",
        )
    }
  }

  for (const form of graph.unsupported) {
    if (
      form.source.startsWith("application/task-world/") ||
      form.source.startsWith("runtime/task-world-") ||
      taskWorldRuntimePorts.has(form.source)
    )
      add(
        "TASK_WORLD_UNSUPPORTED_SYNTAX",
        [form.source, String(form.line)],
        "Review task-world computed loading before claiming its effect boundary.",
      )
  }

  for (const exported of graph.exports) {
    if (exported.source !== "index.ts") continue
    for (const origin of exported.origins) {
      if (
        origin.module.startsWith("application/") ||
        (!exported.typeOnly &&
          (isWriter(origin) ||
            canonicalExternal(origin.module) === "node:child_process" ||
            (origin.module === "security/execution-authority.ts" &&
              internalAuthority.has(origin.name))))
      ) {
        add(
          "ROOT_PRIVATE_EXPORT",
          [exported.source, origin.module],
          `Do not expose private authority through SDK export ${exported.name}.`,
        )
      }
    }
  }
  for (const wildcard of graph.wildcards)
    add(
      "WILDCARD_EXPORT",
      [wildcard.source, wildcard.specifier],
      "Use explicit named exports so the facade's public surface remains reviewable.",
    )

  const adjacency = runtimeAdjacency(graph)
  const seam = "application/live-command.ts"
  if (graph.modules.includes(seam)) {
    const path = shortestPath(
      adjacency,
      seam,
      (target) => processOwners.has(target) || projectStorageModules.has(target),
    )
    if (path !== undefined)
      add(
        "DEFAULT_SEAM_AUTHORITY",
        path,
        "The default refusal seam must not depend on process or storage adapters.",
      )
  }
  findings.push(...findRuntimeCycles(graph), ...findGitEnvironmentViolations(graph))
  return [...new Map(findings.map((finding) => [JSON.stringify(finding), finding])).values()].sort(
    (left, right) => compareText(JSON.stringify(left), JSON.stringify(right)),
  )
}

function findGitEnvironmentViolations(graph: ModuleGraph): readonly ArchitectureFinding[] {
  const findings: ArchitectureFinding[] = []
  for (const [owner, { gitEnvironment }] of processOwners) {
    if (!gitEnvironment || !graph.modules.includes(owner)) continue
    const localNames = (matches: (origin: SymbolOrigin) => boolean) =>
      new Set(
        graph.bindings
          .filter(
            (binding) =>
              binding.source === owner && !binding.typeOnly && binding.origins.some(matches),
          )
          .map((binding) => binding.local),
      )
    const processNames = localNames(
      (origin) => canonicalExternal(origin.module) === "node:child_process",
    )
    const environmentNames =
      owner === gitEnvironmentOwner
        ? new Set(["readOnlyGitEnvironment"])
        : localNames(
            (origin) =>
              origin.module === gitEnvironmentOwner && origin.name === "readOnlyGitEnvironment",
          )
    const file = ts.createSourceFile(
      owner,
      readFileSync(join(graph.root, owner), "utf8"),
      ts.ScriptTarget.ESNext,
      true,
    )
    const report = (node: ts.Node, message: string) =>
      findings.push({
        rule: "GIT_ENVIRONMENT_OWNER",
        path: [owner, String(file.getLineAndCharacterOfPosition(node.getStart()).line + 1)],
        message,
      })
    const visit = (node: ts.Node): void => {
      // A local declaration of any name the environment is imported as would shadow the import that
      // makes the check below meaningful, so only the environment owner itself may declare one.
      if (
        owner !== gitEnvironmentOwner &&
        [...environmentNames].some((name) => isLocalDeclarationOf(node, name))
      )
        report(node, "Do not shadow readOnlyGitEnvironment; import it from its owner.")
      if (ts.isIdentifier(node) && processNames.has(node.text) && !isBindingName(node)) {
        const call = node.parent
        if (
          !ts.isCallExpression(call) ||
          call.expression !== node ||
          !passesGitEnvironment(call.arguments[2], environmentNames)
        )
          report(
            node,
            "Start Git only with env: readOnlyGitEnvironment(), adding at most the identity and the allocation limit.",
          )
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
  }
  return findings
}

function isBindingName(node: ts.Identifier): boolean {
  return (
    ts.isImportSpecifier(node.parent) ||
    ts.isImportClause(node.parent) ||
    ts.isNamespaceImport(node.parent) ||
    ts.isExportSpecifier(node.parent) ||
    ts.isNamespaceExport(node.parent)
  )
}

/** A value binding (function, variable, parameter, class) introducing `name`, not an import of it. */
function isLocalDeclarationOf(node: ts.Node, name: string): boolean {
  const named =
    (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name?.text === name
  const bound =
    (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) &&
    ts.isIdentifier(node.name) &&
    node.name.text === name
  return named || bound
}

/**
 * `env` is the owner's call, or that call spread first with only commit identity keys and the
 * allocation limit after it.
 */
function passesGitEnvironment(
  options: ts.Expression | undefined,
  environmentNames: ReadonlySet<string>,
): boolean {
  if (options === undefined || !ts.isObjectLiteralExpression(options)) return false
  const isOwnerCall = (expression: ts.Expression) =>
    ts.isCallExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    environmentNames.has(expression.expression.text) &&
    expression.arguments.length === 0
  let environment: ts.ObjectLiteralElementLike | undefined
  for (const property of options.properties) {
    if (ts.isSpreadAssignment(property)) return false
    const name = staticPropertyName(property.name)
    if (name === undefined || (name === "env" && environment !== undefined)) return false
    if (name === "env") environment = property
  }
  if (environment === undefined || !ts.isPropertyAssignment(environment)) return false
  if (isOwnerCall(environment.initializer)) return true
  if (!ts.isObjectLiteralExpression(environment.initializer)) return false
  const [first, ...rest] = environment.initializer.properties
  return (
    first !== undefined &&
    ts.isSpreadAssignment(first) &&
    isOwnerCall(first.expression) &&
    rest.every((property) => {
      const name = ts.isPropertyAssignment(property) ? staticPropertyName(property.name) : undefined
      return name !== undefined && (gitIdentityKeys.has(name) || gitRestrictionKeys.has(name))
    })
  )
}

function staticPropertyName(name: ts.PropertyName | undefined): string | undefined {
  return name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name))
    ? name.text
    : undefined
}

function layer(module: string): string {
  return module.split("/")[0]?.replace(/\.ts$/, "") ?? ""
}

function canonicalExternal(specifier: string): string {
  return isBuiltin(specifier) ? `node:${specifier.replace(/^node:/, "")}` : specifier
}

function isHostPackage(specifier: string): boolean {
  return (
    specifier === "@earendil-works/pi-coding-agent" ||
    specifier === "@mariozechner/pi-coding-agent" ||
    specifier.startsWith("@oh-my-pi/") ||
    specifier === "oh-my-pi" ||
    specifier === "omp"
  )
}

function taskWorldDockerCliAllowed(graph: ModuleGraph, edge: DependencyEdge): boolean {
  const bindings = graph.bindings.filter(
    (binding) => binding.source === edge.source && binding.specifier === edge.specifier,
  )
  return (
    edge.kind === "import" &&
    bindings.length > 0 &&
    bindings.every(
      (binding) => binding.kind === "named" && binding.imported === "resolveDockerExecutable",
    )
  )
}

function isStorageWriter(origin: SymbolOrigin, writerOrigins: ReadonlySet<string>): boolean {
  const module = canonicalExternal(origin.module)
  return (
    writerOrigins.has(originKey(origin)) ||
    (projectStorageModules.has(module) && origin.name === "*") ||
    ((module === "node:fs" || module === "node:fs/promises") &&
      (origin.name === "*" || origin.name === "default" || filesystemWriters.has(origin.name)))
  )
}

function exportedOrigins(
  graph: ModuleGraph,
  modules: ReadonlySet<string>,
  names: ReadonlySet<string>,
): ReadonlySet<string> {
  return new Set(
    graph.exports.flatMap((binding) =>
      modules.has(binding.source) && names.has(binding.name) && !binding.typeOnly
        ? binding.origins.map(originKey)
        : [],
    ),
  )
}

function originKey(origin: SymbolOrigin): string {
  return JSON.stringify([canonicalExternal(origin.module), origin.name])
}

function originPath(
  graph: ModuleGraph,
  binding: ImportedBinding,
  target: string,
): readonly string[] {
  const edge = graph.edges.find(
    (candidate) => candidate.source === binding.source && candidate.specifier === binding.specifier,
  )
  const first = edge?.target ?? canonicalExternal(binding.specifier)
  if (first === target || first === binding.source) return [binding.source, target]
  const adjacency = new Map<string, string[]>()
  for (const dependency of graph.edges) {
    if (dependency.typeOnly) continue
    const destinations = adjacency.get(dependency.source) ?? []
    destinations.push(dependency.target ?? canonicalExternal(dependency.specifier))
    adjacency.set(dependency.source, destinations.sort())
  }
  const tail = shortestPath(adjacency, first, (module) => module === target)
  return tail === undefined ? [binding.source, first, target] : [binding.source, ...tail]
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
