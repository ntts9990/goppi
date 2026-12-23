import { open, readFile, realpath } from "node:fs/promises"
import { basename, join, relative } from "node:path"
import { readNativeExecutable } from "../../runtime/native-material.js"
import { relocateNativePath } from "../../runtime/native-run-launch.js"
import { nativeAttemptDirectory } from "../../runtime/native-store.js"
import { importedModules } from "./imported-modules.js"
import { IMPORTS_NAMED, isInProject, statOrNothing } from "./native-harness-imports.js"

/** Goppi 0.0.5 and earlier ran a copy of the executable from a directory at this depth. */
const FORMER_EXECUTABLE_DIRECTORY = ".goppi/native-runtime/executables/digest"
const CODE_OPTIONS = new Set(["-e", "--eval", "-p", "--print", "-pe"])
const MODULE_OPTIONS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader"])
/** Other options of Node that can take the next argument as their value. */
const VALUE_OPTIONS = new Set([
  ...["-C", "--conditions", "--input-type", "--env-file", "--env-file-if-exists", "--title"],
  ...["--disable-warning", "--unhandled-rejections", "--redirect-warnings", "--openssl-config"],
])
/** A path to a file or a directory. Another text, such as `.5` or `.json`, is not one. */
const RELATIVE_PATH = /^\.\.?(?:\/|$)/u

type NativeVerifier = Readonly<{
  executable: Readonly<{ path: string; content_digest: string }>
  argv: readonly string[]
}>
type ProjectFile = Readonly<{ name: string; place: string }>

/**
 * The verifier uses a file that it found from its former working directory in the project. A native
 * run now starts it outside the project, so it would fail after the model answered and was paid.
 */
export class VerifierImportOutsideError extends Error {
  readonly name = "VerifierImportOutsideError"
  readonly code = "VERIFIER_IMPORT_OUTSIDE"
  readonly context: Readonly<{ remediation: string }>
  constructor(files: readonly ProjectFile[]) {
    super("VERIFIER_IMPORT_OUTSIDE")
    const named = files
      .slice(0, IMPORTS_NAMED)
      .map(({ name, place }) => `${JSON.stringify(name)} in ${place}`)
      .join(", ")
    const more = files.length - IMPORTS_NAMED
    this.context = Object.freeze({
      remediation: `The verifier uses files that are outside its working directory: ${named}${more > 0 ? ` and ${more} more` : ""}. A native run starts the verifier in an empty directory outside the project, where it does not find these files. The model calls would cost money, and then the grading would fail. So Goppi started no run. Put the code that the verifier needs in the one verifier file. Or use an absolute path: \`require("/absolute/path/of/your/project/node_modules/lodash")\` in the code. For a script, make Node the executable and give the absolute path of the script in the arguments. Then make a new plan with the changed verifier, and use a new run alias. If the plan of goppi cycle came from a baseline, first make a new baseline plan with that verifier, and run that baseline.`,
    })
  }
}

/**
 * Refuses when the verifier names a file that it found where Goppi 0.0.5 ran it, in the project, and
 * that it does not find in the directory of a native run. Goppi reads the arguments, and the
 * executable when it is a Node script. It runs neither. A name that finds nothing in the project
 * either is not refused: the run shows that, as before.
 *
 * `harnessLeaves` are the harness snapshots, as paths from the project. The process gets a copy of
 * them, and the executor changes their paths to the copy, so a path to them is not refused.
 */
export async function assertVerifierImportsInside(
  projectRoot: string,
  verifier: NativeVerifier,
  harnessLeaves: readonly string[],
): Promise<void> {
  const root = await realpath(projectRoot)
  const work = join(nativeAttemptDirectory(root, "attempt"), "work")
  const harness = harnessLeaves.map((leaf) => relative(work, join(root, leaf)))
  const argv = verifier.argv.map((value) => relocateNativePath(value, harness, "/harness"))
  const found = new Map<string, ProjectFile>()
  const refuse = (name: string, place: string) => {
    if (!found.has(name)) found.set(name, { name, place })
  }
  if (/^node(?:js)?[\d.-]*$/u.test(basename(verifier.executable.path)))
    for (const { name, place } of nodeModules(argv))
      if (await isInProject(work, name)) refuse(name, place)
  for (const argument of argv) {
    const value = argument.startsWith("-") ? argument.replace(/^[^=]*=?/u, "") : argument
    if (RELATIVE_PATH.test(value) && (await statOrNothing(join(work, value))) !== undefined)
      refuse(value, "an argument")
  }
  for (const name of importedModules((await nodeScript(verifier)) ?? ""))
    if (await isInProject(join(root, FORMER_EXECUTABLE_DIRECTORY), name))
      refuse(name, "the verifier program")
  if (found.size > 0) throw new VerifierImportOutsideError([...found.values()])
}

/**
 * The modules that the options of Node name, and the script, whose name Node completes. What follows
 * the script name belongs to the script.
 */
function nodeModules(argv: readonly string[]): readonly ProjectFile[] {
  const modules: ProjectFile[] = []
  let hasCode = false
  for (let at = 0; at < argv.length; at += 1) {
    const argument = argv[at] ?? ""
    if (!argument.startsWith("-") || argument === "-" || argument === "--") {
      const script = argument === "--" ? (argv[at + 1] ?? "") : argument
      if (!hasCode && RELATIVE_PATH.test(script))
        modules.push({ name: script, place: "an argument" })
      break
    }
    const [, written = argument, attached] = /^(--[^=]+)=([\s\S]*)$/u.exec(argument) ?? []
    // Node reads `--experimental_loader` as `--experimental-loader`.
    const option = written.startsWith("--") ? `--${written.slice(2).replaceAll("_", "-")}` : written
    const isCode = CODE_OPTIONS.has(option)
    hasCode ||= isCode
    const isModule = MODULE_OPTIONS.has(option)
    if (!isCode && !isModule && !VALUE_OPTIONS.has(option)) continue
    const next = argv[at + 1]
    // `-p -e code`: the option without a value prints what the other one gives.
    if (attached === undefined && isCode && next?.startsWith("-")) continue
    if (attached === undefined) at += 1
    const value = attached ?? next ?? ""
    if (isCode)
      for (const name of importedModules(value)) modules.push({ name, place: "the verifier code" })
    if (isModule) modules.push({ name: value, place: `the option ${option}` })
  }
  return modules
}

/** The text of an executable that is a script for Node, when a run uses a copy of it. */
async function nodeScript({ executable }: NativeVerifier): Promise<string | undefined> {
  try {
    if (!(await startsAsScript(executable.path))) return undefined
    // Goppi runs a file of the system in place, now as before.
    const { executionSource } = await readNativeExecutable({ executable })
    if (executionSource === "verified_host_system_path") return undefined
    const script = await readFile(executable.path, "utf8")
    return /^#![^\n]*\bnode(?:js)?\b/u.test(script) ? script.replace(/^[^\n]*/u, "") : undefined
  } catch {
    // Without the file of the plan there is no text to read. What starts the verifier checks its
    // file and refuses with its own code. A stored result stays readable without the file.
    return undefined
  }
}

/** Reads two bytes, because an executable such as Node is large. */
async function startsAsScript(path: string): Promise<boolean> {
  const handle = await open(path)
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(2), 0, 2, 0)
    return bytesRead === 2 && buffer.toString("latin1") === "#!"
  } finally {
    await handle.close()
  }
}
