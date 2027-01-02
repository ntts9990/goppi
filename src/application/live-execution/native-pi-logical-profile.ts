import { isAbsolute, relative, sep } from "node:path"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { PiModelIdSchema, PiProviderIdSchema } from "../../contracts/pi-provider.js"
import {
  PI_DEFAULT_THINKING_LEVEL,
  PI_NO_THINKING_LEVEL,
  PI_THINKING_LEVELS,
  type PiLaunchThinkingLevel,
  type PiThinkingLevel,
} from "./pi-declared-model.js"
import type { PI_VERSION, PiModel, PiProvider } from "./pi-profile.js"
import {
  type KnownPiProfileDescriptor,
  matchesPiProfileDescriptor,
  PI_0_84_4_PROFILE_DESCRIPTOR,
  PI_1_3_0_PROFILE_DESCRIPTOR,
  PI_1_8_0_PROFILE_DESCRIPTOR,
} from "./pi-profile-descriptor.js"

const DigestPattern = /^sha256:[a-f0-9]{64}$/u

export const NATIVE_PI_LOGICAL_PROFILE_SCHEMA = "goppi.native_pi_logical_profile.v1" as const
export const NATIVE_PI_LOGICAL_PROFILE_V2_SCHEMA = "goppi.native_pi_logical_profile.v2" as const

export type NativePiLogicalResourceInput = Readonly<{
  /** Absolute launch location whose harness-relative name is identity-bearing. */
  path: string
  /** Digest from a stable, verified read performed before this pure projection. */
  contentDigest: string
}>

export type NativePiLogicalProfileInput = Readonly<{
  harnessRoot: string
  provider?: string | undefined
  model: PiModel
  /** The level that Pi sends, not the one that it starts with. */
  thinkingLevel?: PiThinkingLevel | PiLaunchThinkingLevel
  maxTokens: number
  systemPrompts: readonly NativePiLogicalResourceInput[]
  extensions: readonly NativePiLogicalResourceInput[]
  skills: readonly NativePiLogicalResourceInput[]
  /** Full verified snapshot closure, including imported helpers and skill attachments. */
  sourceFiles: readonly NativePiLogicalResourceInput[]
  controlFiles: Readonly<{
    modelsContentDigest: string
    settingsContentDigest: string
  }>
}>

export type NativePiLogicalResource = Readonly<{
  name: string
  content_digest: string
}>

export type NativePiLogicalProfileMaterial = Readonly<{
  profile: "native_pi"
  version: typeof PI_VERSION
  /** Null for a plan sealed before a provider had to be declared; such a plan never executes. */
  provider: PiProvider | null
  model: PiModel
  /** `off` when the launch asked the model for no reasoning level. */
  thinking_level: PiThinkingLevel | PiLaunchThinkingLevel
  max_tokens: number
  resources: Readonly<{
    system_prompts: readonly NativePiLogicalResource[]
    extensions: readonly NativePiLogicalResource[]
    skills: readonly NativePiLogicalResource[]
  }>
  source_files: readonly NativePiLogicalResource[]
  controls: Readonly<{
    models: Readonly<{ name: "models.json"; content_digest: string }>
    settings: Readonly<{ name: "settings.json"; content_digest: string }>
  }>
}>

export type NativePiLogicalProfileIdentity = Readonly<{
  schema: typeof NATIVE_PI_LOGICAL_PROFILE_SCHEMA
  material: NativePiLogicalProfileMaterial
  logical_profile_identity_digest: string
}>

export type NativePiLogicalProfileV2Material = Readonly<
  Omit<NativePiLogicalProfileMaterial, "profile" | "version"> & {
    profile:
      | typeof PI_1_3_0_PROFILE_DESCRIPTOR.nativeProfile
      | typeof PI_1_8_0_PROFILE_DESCRIPTOR.nativeProfile
    version: typeof PI_1_3_0_PROFILE_DESCRIPTOR.version | typeof PI_1_8_0_PROFILE_DESCRIPTOR.version
  }
>

export type NativePiLogicalProfileV2Identity = Readonly<{
  schema: typeof NATIVE_PI_LOGICAL_PROFILE_V2_SCHEMA
  material: NativePiLogicalProfileV2Material
  logical_profile_identity_digest: string
}>

/**
 * Projects verified launch resources into a location-independent identity.
 * This does not replace the existing launch-bound `profile_identity_digest`.
 */
export function createNativePiLogicalProfileIdentity(
  input: NativePiLogicalProfileInput,
): NativePiLogicalProfileIdentity {
  return createLogicalIdentity(
    PI_0_84_4_PROFILE_DESCRIPTOR,
    input,
  ) as NativePiLogicalProfileIdentity
}

/** Creates the selected Pi 1.8.0 identity for newly authored native execution metadata. */
export function createSelectedNativePiLogicalProfileIdentity(
  input: NativePiLogicalProfileInput,
): NativePiLogicalProfileV2Identity {
  return createLogicalIdentity(
    PI_1_8_0_PROFILE_DESCRIPTOR,
    input,
  ) as NativePiLogicalProfileV2Identity
}

export function createNativePiLogicalProfileIdentityForDescriptor(
  descriptor: KnownPiProfileDescriptor,
  input: NativePiLogicalProfileInput,
): NativePiLogicalProfileIdentity | NativePiLogicalProfileV2Identity {
  return createLogicalIdentity(descriptor, input)
}

function createLogicalIdentity(
  descriptor: KnownPiProfileDescriptor,
  input: NativePiLogicalProfileInput,
): NativePiLogicalProfileIdentity | NativePiLogicalProfileV2Identity {
  if (!isAbsolute(input.harnessRoot) || input.harnessRoot.includes("\0")) {
    throw new NativePiLogicalProfileError(
      "INVALID_HARNESS_ROOT",
      "Native Pi logical harness root must be absolute",
    )
  }
  if (input.provider !== undefined && !PiProviderIdSchema.safeParse(input.provider).success) {
    throw new NativePiLogicalProfileError("INVALID_PROVIDER", "Unsupported Pi provider")
  }
  if (!PiModelIdSchema.safeParse(input.model).success) {
    throw new NativePiLogicalProfileError("INVALID_MODEL", "Unsupported Pi model")
  }
  if (!Number.isSafeInteger(input.maxTokens) || input.maxTokens < 1) {
    throw new NativePiLogicalProfileError(
      "INVALID_MODEL_LIMIT",
      "Pi maxTokens must be a positive safe integer",
    )
  }
  const thinkingLevel = input.thinkingLevel ?? PI_DEFAULT_THINKING_LEVEL
  if (thinkingLevel !== PI_NO_THINKING_LEVEL && !PI_THINKING_LEVELS.includes(thinkingLevel)) {
    throw new NativePiLogicalProfileError("INVALID_THINKING_LEVEL", "Unsupported Pi thinking level")
  }
  assertDigest(input.controlFiles.modelsContentDigest)
  assertDigest(input.controlFiles.settingsContentDigest)

  const resources = Object.freeze({
    system_prompts: projectResources(input.harnessRoot, input.systemPrompts),
    extensions: projectResources(input.harnessRoot, input.extensions),
    skills: projectResources(input.harnessRoot, input.skills),
  })
  const sourceFiles = Object.freeze(
    [...projectResources(input.harnessRoot, input.sourceFiles)].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    ),
  )
  const sourceByName = new Map(sourceFiles.map((file) => [file.name, file.content_digest]))
  for (const resource of Object.values(resources).flat()) {
    if (sourceByName.get(resource.name) !== resource.content_digest)
      throw new NativePiLogicalProfileError(
        "RESOURCE_CLOSURE_MISMATCH",
        "Every logical entrypoint must match the verified snapshot closure",
      )
  }
  const selected =
    matchesPiProfileDescriptor(descriptor, PI_1_3_0_PROFILE_DESCRIPTOR) ||
    matchesPiProfileDescriptor(descriptor, PI_1_8_0_PROFILE_DESCRIPTOR)
  if (!selected && !matchesPiProfileDescriptor(descriptor, PI_0_84_4_PROFILE_DESCRIPTOR)) {
    throw new TypeError("NATIVE_PI_PROFILE_DESCRIPTOR_MISMATCH")
  }
  const material = Object.freeze({
    profile: selected ? descriptor.nativeProfile : "native_pi",
    version: descriptor.version,
    provider: input.provider ?? null,
    model: input.model,
    thinking_level: thinkingLevel,
    max_tokens: input.maxTokens,
    resources,
    source_files: sourceFiles,
    controls: Object.freeze({
      models: Object.freeze({
        name: "models.json" as const,
        content_digest: input.controlFiles.modelsContentDigest,
      }),
      settings: Object.freeze({
        name: "settings.json" as const,
        content_digest: input.controlFiles.settingsContentDigest,
      }),
    }),
  })
  return Object.freeze({
    schema: selected ? NATIVE_PI_LOGICAL_PROFILE_V2_SCHEMA : NATIVE_PI_LOGICAL_PROFILE_SCHEMA,
    material,
    logical_profile_identity_digest: calculateLengthPrefixedSha256([
      selected ? "goppi:native-pi-logical-profile:v2" : "goppi:native-pi-logical-profile:v1",
      canonicalJson(material),
    ]),
  }) as NativePiLogicalProfileIdentity | NativePiLogicalProfileV2Identity
}

export class NativePiLogicalProfileError extends Error {
  constructor(
    readonly code:
      | "INVALID_HARNESS_ROOT"
      | "INVALID_PROVIDER"
      | "INVALID_MODEL"
      | "INVALID_MODEL_LIMIT"
      | "INVALID_THINKING_LEVEL"
      | "INVALID_CONTENT_DIGEST"
      | "UNOWNED_RESOURCE_PATH"
      | "DUPLICATE_RESOURCE_NAME"
      | "RESOURCE_CLOSURE_MISMATCH",
    message: string,
  ) {
    super(message)
    this.name = "NativePiLogicalProfileError"
  }
}

function projectResources(
  harnessRoot: string,
  values: readonly NativePiLogicalResourceInput[],
): readonly NativePiLogicalResource[] {
  const seen = new Set<string>()
  const result = values.map((value) => {
    assertDigest(value.contentDigest)
    const owned = relative(harnessRoot, value.path)
    if (
      !isAbsolute(value.path) ||
      value.path.includes("\0") ||
      owned.length === 0 ||
      owned === ".." ||
      owned.startsWith(`..${sep}`) ||
      isAbsolute(owned)
    ) {
      throw new NativePiLogicalProfileError(
        "UNOWNED_RESOURCE_PATH",
        "Native Pi logical resource must be below its harness root",
      )
    }
    const name = sep === "/" ? owned : owned.split(sep).join("/")
    if (seen.has(name)) {
      throw new NativePiLogicalProfileError(
        "DUPLICATE_RESOURCE_NAME",
        "Native Pi logical resource names must be unique within their category",
      )
    }
    seen.add(name)
    return Object.freeze({ name, content_digest: value.contentDigest })
  })
  return Object.freeze(result)
}

function assertDigest(value: string): void {
  if (!DigestPattern.test(value)) {
    throw new NativePiLogicalProfileError(
      "INVALID_CONTENT_DIGEST",
      "Native Pi logical resources require a SHA-256 content digest",
    )
  }
}
