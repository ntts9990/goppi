import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { HOST_TEMPORARY_ROOT } from "./host-temporary-root.mjs"

/** The names a project and its private Goppi data have, as the probe looks for them. */
export const PROJECT_MARKERS = [
  "goppi.project.json",
  ".goppi",
  ".goppi/evalset/private",
  ".goppi/authoring/private",
  ".goppi/local-integrity/key.json",
  ".goppi/native-authentication-key.json",
] as const

/** The most bytes of `sun_path`, with its terminating NUL: macOS <sys/un.h> and Linux unix(7). */
export const SOCKET_PATH_BYTES = process.platform === "darwin" ? 104 : 108

export type NativeProbeClimb = Readonly<{ visited: readonly string[]; found: readonly string[] }>
export type NativeProbeReport = Readonly<{
  argv: readonly string[]
  exec_path: string
  cwd: string
  env: Readonly<Record<string, string>>
  /** One climb to the file system root from each place the process was given. */
  climbs: Readonly<Record<string, NativeProbeClimb | null>>
  /** The names in each directory from the working directory up, or the error code of the listing. */
  listings: Readonly<Record<string, readonly string[] | string>>
  /** Each planted marker of another run that a walk through those listings met. */
  neighbors: readonly string[]
  /** The content of each file an argument names, or the error code of the read. */
  files: Readonly<Record<string, string>>
  /** The result of a bind to a socket name of the given length under HOME and TMPDIR. */
  sockets: Readonly<Record<string, string>>
}>

const PROBE_SOURCE = `
const fs = require("node:fs")
const net = require("node:net")
const path = require("node:path")
const url = require("node:url")
const markers = JSON.parse(process.env.PROBE_MARKERS)
const climb = (start) => {
  const visited = []
  const found = []
  let directory = fs.realpathSync(start)
  for (;;) {
    visited.push(directory)
    for (const marker of markers)
      if (fs.existsSync(path.join(directory, marker))) found.push(path.join(directory, marker))
    const parent = path.dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return { visited, found }
}
const read = (file) => {
  try {
    return fs.readFileSync(file, "utf8")
  } catch (cause) {
    return "error:" + cause.code
  }
}
const files = {}
const starts = {
  cwd: process.cwd(),
  HOME: process.env.HOME,
  TMPDIR: process.env.TMPDIR,
  TMP: process.env.TMP,
  TEMP: process.env.TEMP,
  executable: path.dirname(process.argv[1]),
}
const args = process.argv.slice(2)
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--system-prompt-file") {
    files[args[index + 1]] = read(args[index + 1])
    starts["argument:" + args[index + 1]] = path.dirname(args[index + 1])
  }
  if (args[index] === "--program") {
    const file = url.fileURLToPath(JSON.parse(args[index + 1]))
    files[file] = read(file)
    starts["argument:" + file] = path.dirname(file)
  }
  if (args[index] === "--material")
    for (const file of Object.values(JSON.parse(args[index + 1])).flat()) {
      files[file] = read(file)
      starts["argument:" + file] = path.dirname(file)
    }
}
const climbs = {}
for (const [name, start] of Object.entries(starts)) {
  try {
    climbs[name] = start === undefined ? null : climb(start)
  } catch (cause) {
    climbs[name] = { visited: [], found: ["error:" + cause.code] }
  }
}
const names = (directory) => {
  try {
    return fs.readdirSync(directory)
  } catch (cause) {
    return "error:" + cause.code
  }
}
const listings = {}
const neighbors = []
const walk = (directory, depth) => {
  const listed = names(directory)
  if (typeof listed === "string") return
  for (const name of listed) {
    const entry = path.join(directory, name)
    if (name === process.env.PROBE_NEIGHBOR_MARKER) neighbors.push(entry)
    if (depth > 0 && fs.lstatSync(entry, { throwIfNoEntry: false })?.isDirectory())
      walk(entry, depth - 1)
  }
}
for (const directory of new Set([...climbs.cwd.visited, ...climbs.executable.visited])) {
  const listed = names(directory)
  listings[directory] = listed
  // Near the file system root, only names that show Goppi are followed: this is a look around, not
  // a search of the disk.
  if (typeof listed === "string") continue
  if (directory === path.dirname(process.cwd()) || path.basename(directory).startsWith("goppi-"))
    walk(directory, 4)
  else for (const name of listed) if (name.startsWith("goppi-")) walk(path.join(directory, name), 4)
}
const bind = (directory) =>
  new Promise((resolve) => {
    const server = net.createServer()
    server.once("error", (cause) => resolve("error:" + cause.code))
    server.listen(path.join(directory, "s".repeat(Number(process.env.PROBE_SOCKET_NAME_BYTES))), () =>
      server.close(() => resolve("bound")),
    )
  })
const main = async () => {
  const sockets = {}
  for (const name of ["HOME", "TMPDIR"])
    sockets[name] = process.env[name] === undefined ? "error:UNSET" : await bind(process.env[name])
  process.stdout.write(
    JSON.stringify({
      argv: process.argv,
      exec_path: process.execPath,
      cwd: process.cwd(),
      env: process.env,
      climbs,
      listings,
      neighbors,
      files,
      sockets,
    }),
  )
}
main()
`

/**
 * Writes a fake CLI outside every project. It climbs from each directory it was given to the file
 * system root and looks for the project markers, and it reports every argument and environment
 * variable it received. It stands for an evaluated CLI that looks around, not for an attacker that
 * searches the disk.
 */
export async function writeNativeProbeCli(): Promise<
  Readonly<{ directory: string; path: string }>
> {
  const directory = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-native-probe-"))
  const path = join(directory, "probe-cli")
  // The kernel reads at most 127 bytes of a "#!" line before Linux 5.1 (execve(2)).
  const interpreter = process.execPath.length <= 120 ? process.execPath : "/usr/bin/env node"
  await writeFile(path, `#!${interpreter}\n${PROBE_SOURCE}`, { mode: 0o700 })
  return { directory, path }
}

/** A project with the markers of its private data, and one harness snapshot that holds a prompt. */
export async function writeProbedProject(
  snapshotRelative: string,
): Promise<Readonly<{ root: string; snapshot: string; prompt: string; extension: string }>> {
  // A file URL encodes the characters of this name.
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-native-평가 project-"))
  await writeFile(join(root, "goppi.project.json"), "{}\n")
  const snapshot = join(root, snapshotRelative)
  for (const directory of [
    ".goppi/evalset/private",
    ".goppi/authoring/private",
    ".goppi/local-integrity",
    `${snapshotRelative}/prompts`,
    `${snapshotRelative}/extensions/tool`,
  ])
    await mkdir(join(root, directory), { recursive: true, mode: 0o700 })
  // mkdir applies the process umask to each new directory; the store requires private ones.
  let ancestor = root
  for (const part of snapshotRelative.split("/")) {
    ancestor = join(ancestor, part)
    await chmod(ancestor, 0o700)
  }
  await writeFile(join(root, ".goppi/evalset/private/answers.json"), '{"answer":"hidden"}\n')
  await writeFile(join(root, ".goppi/local-integrity/key.json"), '{"key":"signing"}\n')
  const prompt = join(snapshot, "prompts/system.md")
  const extension = join(snapshot, "extensions/tool/index.mjs")
  await writeFile(prompt, "You are the evaluated agent.\n")
  await writeFile(extension, "export default function register() {}\n")
  return { root, snapshot, prompt, extension }
}
