import { realpath } from "node:fs/promises"
import { findPackageJSON } from "node:module"
import { delimiter, dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import { exactUtf8 } from "../content-addressing/exact-utf8.js"
import { shellSingleQuote } from "../project/display-text.js"
import { readStableRegularFile } from "../project/file-descriptors.js"
import { resolveDockerExecutable as resolveHostExecutable } from "./docker-cli.js"

const PI_PACKAGE = "@earendil-works/pi-coding-agent"
const PI_EXECUTABLE_VARIABLE = "GOPPI_PI_EXECUTABLE"
const SMALL_FILE_MAX_BYTES = 64n * 1024n
const VersionSchema = z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/u)
const PiPackageSchema = z.object({ name: z.literal(PI_PACKAGE), version: VersionSchema })

/** Why Goppi cannot use a Pi: each code is a fact about the installation, not about a plan. */
export const PI_INSTALLATION_CODES = [
  "NATIVE_PI_NOT_FOUND",
  "NATIVE_PI_VERSION_UNSUPPORTED",
  "NATIVE_PI_INSTALLATION_INVALID",
  "NATIVE_PI_RUNTIME_CHANGED",
] as const
export type PiInstallationCode = (typeof PI_INSTALLATION_CODES)[number]
export type PiInstallation = Readonly<{ root: string; version: string }>
/** The package.json of a Pi package that is missing or that Goppi cannot read as JSON. */
type DamagedPi = Readonly<{ damaged: string }>

export function isPiInstallationCode(code: string): code is PiInstallationCode {
  return (PI_INSTALLATION_CODES as readonly string[]).includes(code)
}

/** Says what is wrong with the user's Pi and how to correct it. */
export class PiInstallationError extends Error {
  readonly code: PiInstallationCode
  readonly context: Readonly<{ remediation: string }>

  constructor(code: PiInstallationCode, version: string, problem: string) {
    super(code)
    this.name = "PiInstallationError"
    this.code = code
    const separate = `install Pi ${version} in a separate folder. Then set ${PI_EXECUTABLE_VARIABLE} to the absolute path of node_modules/.bin/pi in that folder.`
    const correction =
      code === "NATIVE_PI_INSTALLATION_INVALID"
        ? `${reinstallPi(version)} To keep a different default Pi, ${separate}`
        : code === "NATIVE_PI_RUNTIME_CHANGED"
          ? `Wait until package installations and updates on this computer are complete, then run the command again. pnpm can connect the same package in two projects with hard links, and a new or removed link also changes the file. To keep your Pi files apart from other projects, use npm to ${separate}`
          : `Run npm install -g --ignore-scripts ${PI_PACKAGE}@${version} to make Pi ${version} your default Pi. To keep a different default Pi, ${separate}`
    this.context = Object.freeze({
      remediation: `${problem} ${correction} This command did not start a model call.`,
    })
  }
}

/** Replaces damaged Pi files. npm repairs a global package, but not the files in a project folder. */
export function reinstallPi(version: string): string {
  return `To install Pi again, run npm install -g --ignore-scripts ${PI_PACKAGE}@${version}. If your Pi is in a project folder, delete the node_modules folder there and install its packages again, because an installation over damaged files does not repair them.`
}

/**
 * Finds the Pi that the user installed, because the Goppi package includes no Pi and no AI
 * provider SDK. It reads files only and does not start Pi. The first Pi of `version` is used.
 */
export async function findPiInstallation(
  version: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  from: string = import.meta.url,
): Promise<PiInstallation> {
  let other: PiInstallation | undefined
  let unknownCommand: string | undefined
  let damaged: string | undefined
  for await (const candidate of piCandidates(env, from)) {
    if (typeof candidate === "string") unknownCommand ??= candidate
    else if ("damaged" in candidate) damaged ??= candidate.damaged
    else if (candidate.version === version) return candidate
    else other ??= candidate
  }
  if (other !== undefined)
    throw new PiInstallationError(
      "NATIVE_PI_VERSION_UNSUPPORTED",
      version,
      `Native Pi runs need Pi ${version}, but Goppi found Pi ${other.version} in ${shellSingleQuote(other.root)}.`,
    )
  if (damaged !== undefined)
    throw new PiInstallationError(
      "NATIVE_PI_INSTALLATION_INVALID",
      version,
      `The Pi installation is damaged: ${shellSingleQuote(damaged)} is missing or is not a readable JSON file.`,
    )
  const configured = env[PI_EXECUTABLE_VARIABLE]
  throw new PiInstallationError(
    "NATIVE_PI_NOT_FOUND",
    version,
    unknownCommand !== undefined
      ? `Goppi found ${shellSingleQuote(unknownCommand)}, but it does not start an npm installation of Pi.`
      : configured !== undefined
        ? `${PI_EXECUTABLE_VARIABLE} is ${shellSingleQuote(configured)}, but Goppi found no executable file there.`
        : "Native Pi runs use the Pi that you install, but Goppi did not find one.",
  )
}

/**
 * Each installed or damaged Pi, or the path of a command that starts no npm installation of Pi, from:
 *
 * 1. `GOPPI_PI_EXECUTABLE`, the `pi` command to use. If it is set, Goppi searches nowhere else.
 * 2. The Pi that Node.js resolves from Goppi's own module, such as a global npm install of both.
 * 3. Each `pi` command on `PATH`.
 */
async function* piCandidates(
  env: Readonly<Record<string, string | undefined>>,
  from: string,
): AsyncGenerator<PiInstallation | DamagedPi | string> {
  const path = env["PATH"] ?? ""
  const configured = env[PI_EXECUTABLE_VARIABLE]
  if (configured !== undefined) {
    const command = resolveHostExecutable(configured, path)
    if (command !== null) yield (await piPackageOfCommand(command)) ?? command
    return
  }
  const beside = await readPiPackage(packageJsonPath(PI_PACKAGE, from))
  if (beside !== null) yield beside
  for (const directory of path.split(delimiter)) {
    const command = resolveHostExecutable("pi", directory)
    if (command !== null) yield (await piPackageOfCommand(command)) ?? command
  }
}

/**
 * The Pi package a resolved `pi` command starts. npm, Yarn and Bun link the command to a file in
 * the package. pnpm writes a shell script that names the file relative to itself. Pi's own
 * installer writes a shell script that starts the release named in `install/current-version`.
 */
async function piPackageOfCommand(command: string): Promise<PiInstallation | DamagedPi | null> {
  // Node.js looks in the parent folders when a package has no readable package.json.
  const folder = /^.*\/@earendil-works\/pi-coding-agent(?=\/)/u.exec(command)?.[0]
  const linked = await readPiPackage(
    folder === undefined
      ? packageJsonPath(pathToFileURL(command).href)
      : join(folder, "package.json"),
  )
  if (linked !== null) return linked
  const directory = dirname(command)
  const shimTarget = /"\$basedir\/([^"]+\/@earendil-works\/pi-coding-agent)\//u.exec(
    (await readSmallText(command)) ?? "",
  )?.[1]
  if (shimTarget !== undefined) return readPiPackage(join(directory, shimTarget, "package.json"))
  const install = join(directory, "../install")
  const release = VersionSchema.safeParse(
    (await readSmallText(join(install, "current-version")))?.trim(),
  )
  return release.success
    ? readPiPackage(
        join(install, "releases", release.data, "node_modules", PI_PACKAGE, "package.json"),
      )
    : null
}

async function readPiPackage(path: string | undefined): Promise<PiInstallation | DamagedPi | null> {
  if (path === undefined) return null
  let value: unknown
  try {
    value = JSON.parse((await readSmallText(path)) ?? "")
  } catch {
    return path.endsWith(join("/", PI_PACKAGE, "package.json")) ? { damaged: path } : null
  }
  const metadata = PiPackageSchema.safeParse(value)
  return metadata.success
    ? { root: await realpath(dirname(path)), version: metadata.data.version }
    : null
}

/** The package.json Node.js finds for a package name or a file, or undefined when it finds none. */
export function packageJsonPath(specifier: string, from?: string): string | undefined {
  try {
    return findPackageJSON(specifier, from)
  } catch {
    return undefined
  }
}

async function readSmallText(path: string): Promise<string | null> {
  try {
    return exactUtf8(await readStableRegularFile(path, SMALL_FILE_MAX_BYTES))
  } catch {
    return null
  }
}
