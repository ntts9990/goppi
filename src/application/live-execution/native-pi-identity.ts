import { createHash } from "node:crypto"
import { lstat, readdir, realpath } from "node:fs/promises"
import { findPackageJSON } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { readStableRegularFile, StableFileReadError } from "../../project/file-descriptors.js"
import {
  type KnownPiProfileDescriptor,
  LegacyPiRuntimeUnavailableError,
  matchesPiProfileDescriptor,
  PI_0_84_4_PROFILE_DESCRIPTOR,
  PI_1_3_0_PROFILE_DESCRIPTOR,
  PI_1_5_0_PROFILE_DESCRIPTOR,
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
/** Internal fixture seam. Product callers use default installed paths; injected paths form a
 * separate identity and are not a supported way to select a different Pi runtime. */
export type NativePiRuntimePaths = Readonly<{ launcherPath?: string; sdkRoot?: string }>
export type NativePiBaseIdentity = Readonly<{
  launcherPath: string
  base_profile_identity_digest: string
  [verified]: KnownPiProfileDescriptor["runnerProfile"]
}>

export class NativePiIdentityError extends Error {
  readonly code = "NATIVE_PI_PROFILE_IDENTITY_MISMATCH"
  constructor() {
    super("NATIVE_PI_PROFILE_IDENTITY_MISMATCH")
    this.name = "NativePiIdentityError"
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
      : descriptor.runnerProfile === PI_1_5_0_PROFILE_DESCRIPTOR.runnerProfile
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
  const sdkRoot = await realpath(
    paths.sdkRoot ??
      dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")))),
  )
  const records: { package: string; path: string; digest: string }[] = []
  let total = 0
  const record = async (name: string, path: string, source: string) => {
    let bytes: Buffer
    try {
      bytes = await readStableRegularFile(source, 64n * 1024n * 1024n)
    } catch (cause) {
      if (cause instanceof StableFileReadError)
        throw new TypeError(
          cause.code === "STABLE_FILE_INVALID"
            ? "NATIVE_PI_RUNTIME_FILE_INVALID"
            : "NATIVE_PI_RUNTIME_CHANGED",
        )
      throw cause
    }
    total += bytes.length
    if (total > 256 * 1024 * 1024 || records.length >= 10000)
      throw new TypeError("NATIVE_PI_RUNTIME_LIMIT")
    records.push({
      package: name,
      path,
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    })
    return bytes
  }
  await record("goppi", "native-pi-launcher", launcherPath)
  for (const name of contract.packages) {
    const root = name === "pi-coding-agent" ? sdkRoot : await findPackage(sdkRoot, name)
    const metadata = z
      .object({
        name: z.literal(`@earendil-works/${name}`),
        version: z.literal(contract.descriptor.version),
      })
      .parse(
        JSON.parse(
          (await record(name, "package.json", join(root, "package.json"))).toString("utf8"),
        ),
      )
    if (metadata.version !== contract.descriptor.version)
      throw new TypeError("NATIVE_PI_VERSION_MISMATCH")
    const walk = async (path: string): Promise<void> => {
      const directory = join(root, path)
      if ((await lstat(directory)).isSymbolicLink()) throw new TypeError("NATIVE_PI_RUNTIME_LINK")
      const entries = await readdir(directory, { withFileTypes: true })
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const entry of entries) {
        const relative = `${path}/${entry.name}`
        if (entry.isDirectory()) await walk(relative)
        else if (entry.isFile()) await record(name, relative, join(root, relative))
        else throw new TypeError("NATIVE_PI_RUNTIME_LINK")
      }
    }
    await walk("dist")
  }
  return Object.freeze({
    launcherPath,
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
  if (identity.base_profile_identity_digest !== expected) throw new NativePiIdentityError()
  return identity
}

export async function verifyNativePiBaseIdentityForProfile(
  descriptor: KnownPiProfileDescriptor,
  expected: string,
  paths: NativePiRuntimePaths = {},
): Promise<NativePiBaseIdentity> {
  const identity = await readNativePiBaseIdentityForProfile(descriptor, paths)
  if (identity.base_profile_identity_digest !== expected) throw new NativePiIdentityError()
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
  if (matchesPiProfileDescriptor(descriptor, PI_1_5_0_PROFILE_DESCRIPTOR)) {
    return {
      descriptor: PI_1_5_0_PROFILE_DESCRIPTOR,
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

async function findPackage(sdkRoot: string, name: string): Promise<string> {
  const metadataPath = findPackageJSON(
    `@earendil-works/${name}`,
    pathToFileURL(join(sdkRoot, "dist/index.js")),
  )
  if (metadataPath === undefined) throw new TypeError("NATIVE_PI_RUNTIME_PACKAGE_MISSING")
  return realpath(dirname(metadataPath))
}
