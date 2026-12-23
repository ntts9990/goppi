import { createHash } from "node:crypto"
import { lstat, readdir, realpath } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { shellSingleQuote } from "../../project/display-text.js"
import { readStableRegularFile, StableFileReadError } from "../../project/file-descriptors.js"
import { isMissing, isSymbolicLinkError } from "../../project/private-filesystem.js"
import {
  findPiInstallation,
  PiInstallationError,
  packageJsonPath,
  reinstallPi,
} from "../../runtime/pi-installation.js"
import {
  type KnownPiProfileDescriptor,
  LegacyPiRuntimeUnavailableError,
  matchesPiProfileDescriptor,
  PI_0_84_4_PROFILE_DESCRIPTOR,
  PI_1_3_0_PROFILE_DESCRIPTOR,
  PI_1_8_0_PROFILE_DESCRIPTOR,
} from "./pi-profile-descriptor.js"

const V1_PACKAGES = [
  "pi-coding-agent",
  "pi-agent-core",
  "pi-ai",
  "pi-client",
  "pi-protocol",
  "pi-tui",
] as const
const V2_PACKAGES = [
  "pi-coding-agent",
  "pi-agent-core",
  "pi-ai",
  "pi-codemode",
  "pi-mcp",
  "pi-telemetry",
  "pi-tui",
] as const
const V3_PACKAGES = [...V2_PACKAGES, "pi-schema"] as const
type FirstPartyPiPackage =
  | (typeof V1_PACKAGES)[number]
  | (typeof V2_PACKAGES)[number]
  | (typeof V3_PACKAGES)[number]
type NativePiIdentityContract = Readonly<{
  descriptor: KnownPiProfileDescriptor
  digestDomain: "goppi:native-pi-runtime:v1" | "goppi:native-pi-runtime:v2"
  implementation: "sdk_print_runtime_v1" | "sdk_print_runtime_v2"
  packages: readonly FirstPartyPiPackage[]
}>
const verified = Symbol("verified native Pi runtime")
/** Internal fixture seam. Product callers use Goppi's launcher and the Pi that the user installed;
 * injected paths are not a supported way to select a different Pi runtime. */
export type NativePiRuntimePaths = Readonly<{ launcherPath?: string; sdkRoot?: string }>
export type NativePiBaseIdentity = Readonly<{
  launcherPath: string
  /** The installed Pi SDK module that the launcher imports. The digest binds its bytes. */
  sdkEntryPath: string
  base_profile_identity_digest: string
  [verified]: KnownPiProfileDescriptor["runnerProfile"]
}>

const identityMismatchRemediation = (version: string) =>
  `This plan was made for a different Goppi launcher or for different Pi files, so Goppi refuses it. If you did not change Goppi, your Pi files can be damaged or changed. ${reinstallPi(version)} Then run the command again. Seal a new plan only if this message stays: run goppi config plan profile --human to read the current identity, then seal a new plan with this digest in runner.profile_identity_digest. If goppi config plan draft made the plan, do not edit the digest: run a new baseline, then draft and seal a new plan. This command did not start a model call.`

/** The plan names another launcher or other Pi files than the installed ones. */
export class NativePiIdentityError extends Error {
  readonly code = "NATIVE_PI_PROFILE_IDENTITY_MISMATCH"
  readonly context: Readonly<{ remediation: string }>

  constructor(version: string) {
    super("NATIVE_PI_PROFILE_IDENTITY_MISMATCH")
    this.name = "NativePiIdentityError"
    this.context = Object.freeze({ remediation: identityMismatchRemediation(version) })
  }
}

export async function readNativePiBaseIdentity(
  paths: NativePiRuntimePaths = {},
): Promise<NativePiBaseIdentity> {
  return readNativePiBaseIdentityForProfile(PI_0_84_4_PROFILE_DESCRIPTOR, paths)
}

export async function readNativePiBaseIdentityForProfile(
  descriptor: KnownPiProfileDescriptor,
  paths: NativePiRuntimePaths = {},
): Promise<NativePiBaseIdentity> {
  if (
    descriptor.runnerProfile === PI_0_84_4_PROFILE_DESCRIPTOR.runnerProfile &&
    (paths.launcherPath === undefined || paths.sdkRoot === undefined)
  )
    throw new LegacyPiRuntimeUnavailableError()
  const contract = nativePiIdentityContract(descriptor)
  const launcherName =
    descriptor.runnerProfile === PI_1_3_0_PROFILE_DESCRIPTOR.runnerProfile
      ? "native-pi-launcher-v2"
      : descriptor.runnerProfile === PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile
        ? "native-pi-launcher-v3"
        : "native-pi-launcher"
  const launcherPath =
    paths.launcherPath ??
    fileURLToPath(
      new URL(
        new URL(import.meta.url).pathname.endsWith(".ts")
          ? `../../runtime/${launcherName}.ts`
          : `./runtime/${launcherName}.mjs`,
        import.meta.url,
      ),
    )
  const { version } = contract.descriptor
  const records: { package: string; path: string; digest: string }[] = []
  let total = 0
  const record = async (name: string, path: string, source: string) => {
    let bytes: Buffer
    try {
      bytes = await readStableRegularFile(source, 64n * 1024n * 1024n)
    } catch (cause) {
      if (
        isSymbolicLinkError(cause) ||
        (cause instanceof StableFileReadError && cause.code === "STABLE_FILE_INVALID")
      )
        throw unusablePiFile(source, version)
      // Node.js names the package.json of a package folder also when the file is missing.
      if (isMissing(cause) && path === "package.json")
        throw damagedPi(source, version, "is missing")
      if (cause instanceof StableFileReadError || isMissing(cause))
        throw new PiInstallationError(
          "NATIVE_PI_RUNTIME_CHANGED",
          version,
          `${shellSingleQuote(source)} changed while Goppi read it.`,
        )
      throw cause
    }
    // Pi 1.8.0 has no empty file.
    if (bytes.length === 0 && name !== "goppi") throw damagedPi(source, version, "is empty")
    total += bytes.length
    if (total > 256 * 1024 * 1024 || records.length >= 10000)
      throw new PiInstallationError(
        "NATIVE_PI_INSTALLATION_INVALID",
        version,
        "The Pi installation has more than 256 MiB of data or 10,000 files.",
      )
    records.push({
      package: name,
      path,
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    })
    return bytes
  }
  await record("goppi", "native-pi-launcher", launcherPath)
  const sdkRoot = await realpath(paths.sdkRoot ?? (await findPiInstallation(version)).root)
  const sdkEntryPath = join(sdkRoot, "dist/index.js")
  for (const name of contract.packages) {
    const packageName = `@earendil-works/${name}`
    const metadataPath =
      name === "pi-coding-agent"
        ? join(sdkRoot, "package.json")
        : packageJsonPath(packageName, pathToFileURL(sdkEntryPath).href)
    if (metadataPath === undefined)
      throw incompletePiInstallation(sdkRoot, version, `has no ${packageName} package`)
    const root = await realpath(dirname(metadataPath))
    const metadataFile = join(root, "package.json")
    let metadataValue: unknown
    try {
      metadataValue = JSON.parse(
        (await record(name, "package.json", metadataFile)).toString("utf8"),
      )
    } catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause
      throw damagedPi(metadataFile, version, "is not a JSON file")
    }
    const metadata = z
      .object({ name: z.literal(packageName), version: z.literal(version) })
      .safeParse(metadataValue)
    if (!metadata.success)
      throw incompletePiInstallation(sdkRoot, version, `needs ${packageName} ${version}`)
    const walk = async (path: string): Promise<void> => {
      const directory = join(root, path)
      const stat = await lstat(directory).catch((cause: unknown) => {
        throw path === "dist" && isMissing(cause)
          ? damagedPi(directory, version, "is missing")
          : cause
      })
      if (stat.isSymbolicLink()) throw unusablePiFile(directory, version)
      const entries = await readdir(directory, { withFileTypes: true })
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const entry of entries) {
        const relative = `${path}/${entry.name}`
        if (entry.isDirectory()) await walk(relative)
        else if (entry.isFile()) await record(name, relative, join(root, relative))
        else throw unusablePiFile(join(root, relative), version)
      }
    }
    await walk("dist")
    if (!records.some((file) => file.package === name && file.path === "dist/index.js"))
      throw damagedPi(join(root, "dist/index.js"), version, "is missing")
  }
  return Object.freeze({
    launcherPath,
    sdkEntryPath,
    base_profile_identity_digest: calculateLengthPrefixedSha256([
      contract.digestDomain,
      contract.descriptor.version,
      contract.implementation,
      canonicalJson(records),
    ]),
    [verified]: contract.descriptor.runnerProfile,
  })
}

export async function verifyNativePiBaseIdentity(
  expected: string,
  paths: NativePiRuntimePaths = {},
): Promise<NativePiBaseIdentity> {
  const identity = await readNativePiBaseIdentity(paths)
  if (identity.base_profile_identity_digest !== expected)
    throw new NativePiIdentityError(PI_0_84_4_PROFILE_DESCRIPTOR.version)
  return identity
}

export async function verifyNativePiBaseIdentityForProfile(
  descriptor: KnownPiProfileDescriptor,
  expected: string,
  paths: NativePiRuntimePaths = {},
): Promise<NativePiBaseIdentity> {
  const identity = await readNativePiBaseIdentityForProfile(descriptor, paths)
  if (identity.base_profile_identity_digest !== expected)
    throw new NativePiIdentityError(descriptor.version)
  return identity
}

function nativePiIdentityContract(descriptor: KnownPiProfileDescriptor): NativePiIdentityContract {
  if (matchesPiProfileDescriptor(descriptor, PI_0_84_4_PROFILE_DESCRIPTOR)) {
    return {
      descriptor: PI_0_84_4_PROFILE_DESCRIPTOR,
      digestDomain: "goppi:native-pi-runtime:v1",
      implementation: "sdk_print_runtime_v1",
      packages: V1_PACKAGES,
    }
  }
  if (matchesPiProfileDescriptor(descriptor, PI_1_3_0_PROFILE_DESCRIPTOR)) {
    return {
      descriptor: PI_1_3_0_PROFILE_DESCRIPTOR,
      digestDomain: "goppi:native-pi-runtime:v2",
      implementation: "sdk_print_runtime_v2",
      packages: V2_PACKAGES,
    }
  }
  if (matchesPiProfileDescriptor(descriptor, PI_1_8_0_PROFILE_DESCRIPTOR)) {
    return {
      descriptor: PI_1_8_0_PROFILE_DESCRIPTOR,
      digestDomain: "goppi:native-pi-runtime:v2",
      implementation: "sdk_print_runtime_v2",
      packages: V3_PACKAGES,
    }
  }
  throw new TypeError("NATIVE_PI_PROFILE_DESCRIPTOR_MISMATCH")
}

export function nativePiBaseIdentityMatchesProfile(
  identity: NativePiBaseIdentity,
  descriptor: KnownPiProfileDescriptor,
): boolean {
  return identity[verified] === descriptor.runnerProfile
}

function damagedPi(path: string, version: string, problem: string): PiInstallationError {
  return new PiInstallationError(
    "NATIVE_PI_INSTALLATION_INVALID",
    version,
    `The Pi installation is damaged: ${shellSingleQuote(path)} ${problem}.`,
  )
}

function unusablePiFile(path: string, version: string): PiInstallationError {
  return new PiInstallationError(
    "NATIVE_PI_INSTALLATION_INVALID",
    version,
    `${shellSingleQuote(path)} is a link, a special file or larger than 64 MiB.`,
  )
}

function incompletePiInstallation(
  sdkRoot: string,
  version: string,
  problem: string,
): PiInstallationError {
  return new PiInstallationError(
    "NATIVE_PI_INSTALLATION_INVALID",
    version,
    `The Pi installation in ${shellSingleQuote(sdkRoot)} is not complete: it ${problem}.`,
  )
}
