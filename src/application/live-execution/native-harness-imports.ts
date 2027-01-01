import type { Stats } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { isBuiltin } from "node:module"
import { dirname, join, posix } from "node:path"
import { printableJsonString } from "../../project/display-text.js"
import { isMissing } from "../../project/private-filesystem.js"
import { CONFORMANCE_RUNNER_PATH } from "./fixed-programs.js"
import { importedModules } from "./imported-modules.js"
import { readSnapshotFiles, readStableUtf8File } from "./native-snapshot-files.js"

const SNAPSHOT_FILE_MODE = 0o444
export const IMPORTS_NAMED = 5
const SCRIPT = /\.[cm]?[jt]sx?$/u
const SKILLS = "skills/"
const NOT_A_FILE: ReadonlySet<unknown> = new Set([
  "ENOTDIR",
  "ENAMETOOLONG",
  "ERR_INVALID_ARG_VALUE",
])
const MANIFEST = "package.json"
/** What a relative import can leave out of the file name. Pi's loader completes it, Node does not. */
const COMPLETIONS = [
  "",
  ...[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].flatMap((extension) => [
    extension,
    `/index${extension}`,
  ]),
  `/${MANIFEST}`,
]

/**
 * The names that Pi 1.8.0 gives to an extension itself, whatever stands in a `node_modules`
 * (`getAliases` in its `dist/core/extensions/loader.js`). It gives exactly these, and no other
 * path of the same packages.
 */
export const PI_1_8_0_EXTENSION_MODULES: ReadonlySet<string> = new Set([
  ...["@earendil-works", "@mariozechner"].flatMap((scope) =>
    [
      "pi-coding-agent",
      "pi-agent-core",
      "pi-tui",
      "pi-ai",
      "pi-ai/compat",
      "pi-ai/models",
      "pi-ai/oauth",
      "pi-ai/providers/all",
    ].map((name) => `${scope}/${name}`),
  ),
  ...["typebox", "@sinclair/typebox"].flatMap((name) => [name, `${name}/compile`, `${name}/value`]),
])

/** The files that start the code of a harness. The paths of extensions start with `harness/`. */
export type HarnessCode =
  | Readonly<{ kind: "conformance" }>
  | Readonly<{ kind: "pi_extensions"; paths: readonly string[] }>

type OutsideImport = Readonly<{ file: string; specifier: string }>

/**
 * The harness imports a file that only the project has. The process runs from a copy of the harness
 * outside the project, so the import would fail, and the failure would count against the arm that
 * has the import although its code is not wrong.
 */
export class HarnessImportOutsideError extends Error {
  readonly name = "HarnessImportOutsideError"
  readonly code = "HARNESS_IMPORT_OUTSIDE"
  readonly context: Readonly<{ remediation: string }>
  constructor(imports: readonly OutsideImport[]) {
    super("HARNESS_IMPORT_OUTSIDE")
    const named = imports
      .slice(0, IMPORTS_NAMED)
      .map(
        ({ file, specifier }) =>
          `${printableJsonString(specifier)} in ${printableJsonString(`harness/${file}`).slice(1, -1)}`,
      )
      .join(", ")
    const more = imports.length - IMPORTS_NAMED
    const directories = [
      ...new Set(imports.map(({ file }) => `harness/${file.split("/", 1)[0]}/node_modules`)),
    ].join(" and ")
    this.context = Object.freeze({
      remediation: `The harness imports files that are outside the harness: ${named}${more > 0 ? ` and ${more} more` : ""}. A native run uses a copy of the harness outside the project, where these imports fail. The failure would count against the harness, so Goppi started no runner. Put a package and its dependencies in ${directories}. Put other code in a harness file and import it with a relative path. If TypeScript uses an import only as a type, write \`import type\`. For a baseline, make a new plan and prepare it with a new run alias. For a comparison whose proposal came from a baseline: if you changed the harness, first run a new baseline, which can cost money, and make a new proposal from it with goppi propose draft --run <new baseline>. In other cases, import the proposal again. Then seal a new plan and use a new run alias.`,
    })
  }
}

/**
 * Refuses when a harness file that the runner loads imports a file that Node finds from the
 * snapshot in the project, but outside the snapshot. Goppi reads the files for this: it neither
 * runs them nor uses what a run printed. An import that finds nothing from there either is not
 * refused: then the harness is wrong, and its run shows that.
 *
 * Only a name that the source has as text is found. A name that the code computes is not, and
 * neither is a file that the code opens itself.
 */
export async function assertHarnessImportsInside(
  snapshotPaths: readonly string[],
  code: HarnessCode,
): Promise<void> {
  const found = new Map<string, OutsideImport>()
  for (const path of snapshotPaths) {
    // The paths in this list start at the snapshot. The lists that callers have differ in that.
    const files = new Set((await readSnapshotFiles(path)).map((file) => file.path))
    const snapshot = { path, files }
    const outside =
      code.kind === "conformance"
        ? await outsideImports(snapshot, [CONFORMANCE_RUNNER_PATH], new Set())
        : [
            ...(await outsideImports(
              snapshot,
              code.paths.map((path) => path.slice("harness/".length)),
              PI_1_8_0_EXTENSION_MODULES,
            )),
            // The model can run the scripts of a skill, with Node and not in Pi.
            ...(await outsideImports(snapshot, [...files].filter(isSkillScript), new Set())),
          ]
    for (const item of outside) found.set(`${item.file}\0${item.specifier}`, item)
  }
  if (found.size > 0) throw new HarnessImportOutsideError([...found.values()])
}

function isSkillScript(path: string): boolean {
  return (
    path.startsWith(SKILLS) &&
    SCRIPT.test(path) &&
    !path.includes("/node_modules/") &&
    !/\.(?:test|spec)\.[a-z]+$/u.test(path)
  )
}

/** Whether a module that code in `directory` names is a file of the project or above it. */
export async function isInProject(directory: string, specifier: string): Promise<boolean> {
  if (specifier.startsWith("."))
    return someIsFile(relativeTargets(specifier).map((target) => join(directory, target)))
  const code = join(directory, "code")
  if (specifier.startsWith("#")) return names((await projectManifest(code))?.imports, specifier)
  const name = packageName(specifier)
  return (
    name !== undefined &&
    ((await isAboveSnapshot(code, name)) || exportsItself(await projectManifest(code), name))
  )
}

async function outsideImports(
  snapshot: Readonly<{ path: string; files: ReadonlySet<string> }>,
  entrypoints: readonly string[],
  provided: ReadonlySet<string>,
): Promise<readonly OutsideImport[]> {
  const { files } = snapshot
  const nearest = (directory: string, path: string) =>
    parents(directory)
      .map((parent) => posix.join(parent, path))
      .find((candidate) => files.has(candidate))
  const outside: OutsideImport[] = []
  // A Set visits the entries that are added while it is read, each once.
  const reached = new Set(entrypoints)
  for (const file of reached) {
    if (!files.has(file)) continue
    const directory = posix.dirname(file)
    const manifest = posix.basename(file) === MANIFEST
    if (!manifest && !SCRIPT.test(file)) continue
    const text = await readStableUtf8File(join(snapshot.path, file), SNAPSHOT_FILE_MODE)
    for (const specifier of manifest ? manifestModules(text) : importedModules(text)) {
      if (specifier.startsWith(".")) {
        const targets = relativeTargets(posix.join(directory, specifier))
        const inside = targets.find((path) => files.has(path))
        if (inside !== undefined) reached.add(inside)
        else if (await someIsFile(targets.map((path) => join(snapshot.path, path))))
          outside.push({ file, specifier })
        continue
      }
      if (specifier.startsWith("#")) {
        // The nearest package.json gives these names their files.
        const scope = nearest(directory, MANIFEST)
        if (scope !== undefined) reached.add(scope)
        else if (names((await projectManifest(snapshot.path))?.imports, specifier))
          outside.push({ file, specifier })
        continue
      }
      const name = packageName(specifier)
      if (name === undefined || provided.has(specifier)) continue
      const inside = nearest(directory, posix.join("node_modules", name, MANIFEST))
      if (inside !== undefined) reached.add(inside)
      else if (
        (await isAboveSnapshot(snapshot.path, name)) ||
        (nearest(directory, MANIFEST) === undefined &&
          exportsItself(await projectManifest(snapshot.path), name))
      )
        outside.push({ file, specifier })
    }
  }
  return outside
}

function relativeTargets(target: string): readonly string[] {
  // TypeScript names the file that it writes: `./x.js` for `./x.ts`.
  const source = target.replace(/\.([cm]?)js$/u, ".$1ts")
  return [...COMPLETIONS.map((completion) => posix.join(target + completion)), source]
}

type Manifest = Readonly<{
  name?: unknown
  exports?: unknown
  imports?: unknown
  dependencies?: unknown
}>

/** A module can import the package that it is part of by its name, when that has `exports`. */
function exportsItself(manifest: Manifest | undefined, name: string): boolean {
  return manifest?.name === name && manifest.exports !== undefined
}

/** Whether `imports` of a package.json has the name, or a pattern such as `#lib/*` that fits. */
function names(imports: unknown, specifier: string): boolean {
  return Object.keys(typeof imports === "object" && imports !== null ? imports : {}).some((key) => {
    const star = key.indexOf("*")
    return star === -1 ? key === specifier : specifier.startsWith(key.slice(0, star))
  })
}

function parseManifest(text: string): Manifest | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === "object" && parsed !== null ? parsed : undefined
  } catch (cause) {
    if (cause instanceof SyntaxError) return undefined
    throw cause
  }
}

/** What a package in the harness needs: its dependencies, which are not optional, and `imports`. */
function manifestModules(text: string): readonly string[] {
  const { dependencies, imports } = parseManifest(text) ?? {}
  const targets = JSON.stringify(imports ?? {}).matchAll(/:"([^"\\*]+)"/gu)
  return [
    ...(typeof dependencies === "object" && dependencies !== null ? Object.keys(dependencies) : []),
    ...[...targets].map((target) => target[1] ?? ""),
  ]
}

/** The package of an import that Node looks up in `node_modules` directories. */
function packageName(specifier: string): string | undefined {
  if (isBuiltin(specifier) || /^(?:\/|[a-z][a-z0-9+.-]*:)/iu.test(specifier)) return undefined
  return /^(?:@[^/]+\/)?[^/]+/u.exec(specifier)?.[0]
}

function parents(directory: string): readonly string[] {
  return directory === "." ? ["."] : [directory, ...parents(posix.dirname(directory))]
}

/** In the project and in each directory above it, as in a monorepo. */
async function isAboveSnapshot(snapshotPath: string, name: string): Promise<boolean> {
  for (const directory of directoriesAbove(snapshotPath))
    if ((await statOrNothing(join(directory, "node_modules", name))) !== undefined) return true
  return false
}

/** The package.json that Node takes for a file of the snapshot when the harness has none. */
async function projectManifest(snapshotPath: string): Promise<Manifest | undefined> {
  for (const directory of directoriesAbove(snapshotPath)) {
    const path = join(directory, MANIFEST)
    if ((await statOrNothing(path))?.isFile()) return parseManifest(await readFile(path, "utf8"))
  }
  return undefined
}

function directoriesAbove(path: string): readonly string[] {
  const parent = dirname(path)
  return parent === path ? [] : [parent, ...directoriesAbove(parent)]
}

async function someIsFile(paths: readonly string[]): Promise<boolean> {
  for (const path of paths) if ((await statOrNothing(path))?.isFile()) return true
  return false
}

/** A text that is too long for a path, or that has a NUL, names no file. */
export async function statOrNothing(path: string): Promise<Stats | undefined> {
  try {
    return await stat(path)
  } catch (cause) {
    if (isMissing(cause)) return undefined
    if (cause instanceof Error && "code" in cause && NOT_A_FILE.has(cause.code)) return undefined
    throw cause
  }
}
