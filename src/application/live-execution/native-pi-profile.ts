import { createHash } from "node:crypto"
import { isAbsolute, relative } from "node:path"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { inspectNativeExecutable } from "../../runtime/native-material.js"
import {
  type NativePiBaseIdentity,
  nativePiBaseIdentityMatchesProfile,
  readNativePiBaseIdentity,
  readNativePiBaseIdentityForProfile,
} from "./native-pi-identity.js"
import {
  assertValidPiProviderSelection,
  buildPiControlContents,
  PI_DEFAULT_THINKING_LEVEL,
  PI_THINKING_LEVELS,
  type PiModel,
  PiProfileError,
  type PiThinkingLevel,
} from "./pi-profile.js"
import {
  type KnownPiProfileDescriptor,
  matchesPiProfileDescriptor,
  PI_0_84_4_PROFILE_DESCRIPTOR,
  PI_1_8_0_PROFILE_DESCRIPTOR,
} from "./pi-profile-descriptor.js"

/** Legacy alias retained for historical profile descriptors. */
export const NATIVE_PI_PROFILE_ID = PI_0_84_4_PROFILE_DESCRIPTOR.nativeProfile
export const NATIVE_PI_1_8_0_PROFILE_ID = PI_1_8_0_PROFILE_DESCRIPTOR.nativeProfile
export type AnyNativePiProfileMaterialization =
  | Awaited<ReturnType<typeof materializeNativePiProfile>>
  | Awaited<ReturnType<typeof materializeNativePiProfileForDescriptor>>
export type NativePiProfileInput = Readonly<{
  harnessRoot: string
  provider?: string | undefined
  model: PiModel
  credentialEnvName: string
  endpoint?: string
  thinkingLevel?: PiThinkingLevel
  maxTokens: number
  systemPromptPaths: readonly string[]
  extensionPaths: readonly string[]
  skillPaths: readonly string[]
  launcherPath?: string
  controlId?: string
  unsupportedResources?: readonly Readonly<{ component: string; path: string }>[]
}>

export type NativePiControlFiles = Readonly<{
  models: Readonly<{ content: string; sha256: string }>
  settings: Readonly<{ content: string; sha256: string }>
}>

export function createNativePiControlFiles(input: {
  provider?: string | undefined
  model: PiModel
  credentialEnvName: string
  endpoint?: string
  maxTokens: number
}): NativePiControlFiles {
  if (!Number.isSafeInteger(input.maxTokens) || input.maxTokens < 1)
    throw new PiProfileError("INVALID_MODEL_LIMIT", "Pi maxTokens must be a positive safe integer")
  const { modelsContent, settingsContent } = buildPiControlContents(input)
  return Object.freeze({
    models: controlFile(modelsContent),
    settings: controlFile(settingsContent),
  })
}

export async function materializeNativePiProfile(
  input: NativePiProfileInput,
  verifiedBase?: NativePiBaseIdentity,
) {
  return materializeNativePiProfileUnchecked(PI_0_84_4_PROFILE_DESCRIPTOR, input, verifiedBase)
}

export async function materializeNativePiProfileForDescriptor(
  descriptor: KnownPiProfileDescriptor,
  input: NativePiProfileInput,
  verifiedBase?: NativePiBaseIdentity,
) {
  if (!matchesPiProfileDescriptor(descriptor, PI_1_8_0_PROFILE_DESCRIPTOR)) {
    throw new PiProfileError(
      "LEGACY_PI_RUNTIME_UNAVAILABLE",
      "Historical native Pi profiles are readable evidence only and cannot author a new profile",
    )
  }
  return materializeNativePiProfileUnchecked(PI_1_8_0_PROFILE_DESCRIPTOR, input, verifiedBase)
}

async function materializeNativePiProfileUnchecked<Descriptor extends KnownPiProfileDescriptor>(
  descriptor: Descriptor,
  selection: NativePiProfileInput,
  verifiedBase?: NativePiBaseIdentity,
) {
  assertValidPiProviderSelection(selection)
  const input: NativePiProfileInput & Readonly<{ provider: string }> = selection
  if (!Number.isSafeInteger(input.maxTokens) || input.maxTokens < 1)
    throw new PiProfileError("INVALID_MODEL_LIMIT", "Pi maxTokens must be a positive safe integer")
  const thinkingLevel = input.thinkingLevel ?? PI_DEFAULT_THINKING_LEVEL
  if (!PI_THINKING_LEVELS.includes(thinkingLevel))
    throw new PiProfileError("INVALID_THINKING_LEVEL", "Unsupported Pi thinking level")
  if (input.unsupportedResources?.length)
    throw new PiProfileError("UNSUPPORTED_RESOURCE", "Unsupported Pi resource")
  if (!isAbsolute(input.harnessRoot))
    throw new PiProfileError("UNOWNED_RESOURCE_PATH", "Native harness root must be absolute")
  for (const path of [...input.systemPromptPaths, ...input.extensionPaths, ...input.skillPaths]) {
    const owned = relative(input.harnessRoot, path)
    if (
      !isAbsolute(path) ||
      owned === ".." ||
      owned.startsWith("../") ||
      isAbsolute(owned) ||
      path.includes("\0")
    )
      throw new PiProfileError(
        "UNOWNED_RESOURCE_PATH",
        "Native Pi resource must be below its harness root",
      )
  }
  const base =
    verifiedBase ??
    (matchesPiProfileDescriptor(descriptor, PI_0_84_4_PROFILE_DESCRIPTOR)
      ? await readNativePiBaseIdentity(
          input.launcherPath === undefined ? {} : { launcherPath: input.launcherPath },
        )
      : await readNativePiBaseIdentityForProfile(
          descriptor,
          input.launcherPath === undefined ? {} : { launcherPath: input.launcherPath },
        ))
  if (!nativePiBaseIdentityMatchesProfile(base, descriptor)) {
    throw new TypeError("NATIVE_PI_PROFILE_IDENTITY_MISMATCH")
  }
  const launcherPath = base.launcherPath
  const controlFiles = createNativePiControlFiles({
    provider: input.provider,
    model: input.model,
    credentialEnvName: input.credentialEnvName,
    ...(input.endpoint === undefined ? {} : { endpoint: input.endpoint }),
    maxTokens: input.maxTokens,
  })
  const modelsContent = controlFiles.models.content
  const settingsContent = controlFiles.settings.content
  const material = {
    version: descriptor.version,
    provider: input.provider,
    model: input.model,
    thinkingLevel,
    modelsContent,
    settingsContent,
    modelsDigest: digest(Buffer.from(modelsContent)),
    settingsDigest: digest(Buffer.from(settingsContent)),
    systemPromptPaths: input.systemPromptPaths,
    extensionPaths: input.extensionPaths,
    skillPaths: input.skillPaths,
  }
  const argv = Object.freeze([launcherPath, canonicalJson(material)])
  const inspectedExecutable = await inspectNativeExecutable(process.execPath)
  return Object.freeze({
    profile: descriptor.nativeProfile,
    version: descriptor.version,
    executable: Object.freeze({
      path: process.execPath,
      content_digest: inspectedExecutable.contentDigest,
    }),
    argv,
    environmentNames: Object.freeze([input.credentialEnvName] as const),
    controlFiles: Object.freeze({
      models: controlFiles.models,
      settings: controlFiles.settings,
    }),
    base_profile_identity_digest: base.base_profile_identity_digest,
    profile_identity_digest: calculateLengthPrefixedSha256([
      matchesPiProfileDescriptor(descriptor, PI_0_84_4_PROFILE_DESCRIPTOR)
        ? "goppi:native-pi-profile:v1"
        : "goppi:native-pi-profile:v2",
      base.base_profile_identity_digest,
      canonicalJson(material),
    ]),
  })
}
function digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}
function controlFile(content: string) {
  return Object.freeze({ content, sha256: digest(Buffer.from(content, "utf8")) })
}
