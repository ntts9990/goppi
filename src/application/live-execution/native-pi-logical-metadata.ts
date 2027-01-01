import { createHash } from "node:crypto"
import { join } from "node:path"
import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { PiOutputLimitFieldSchema } from "../../contracts/pi-declared-model.js"
import { PiModelIdSchema, PiProviderIdSchema } from "../../contracts/pi-provider.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { readProjectDataIdentity } from "../../project/project-identity-store.js"
import { createNativePiLogicalProfileIdentityForDescriptor } from "./native-pi-logical-profile.js"
import type {
  materializeNativePiProfile,
  materializeNativePiProfileForDescriptor,
} from "./native-pi-profile.js"
import type { NativeHarnessSnapshot } from "./native-snapshot.js"
import {
  PI_LAUNCH_THINKING_LEVELS,
  PI_THINKING_LEVELS,
  type PiLaunchThinkingLevel,
  type PiThinkingLevel,
} from "./pi-declared-model.js"
import {
  PI_0_84_4_PROFILE_DESCRIPTOR,
  PI_1_3_0_PROFILE_DESCRIPTOR,
  PI_1_8_0_PROFILE_DESCRIPTOR,
} from "./pi-profile-descriptor.js"

type Profile =
  | Awaited<ReturnType<typeof materializeNativePiProfile>>
  | Awaited<ReturnType<typeof materializeNativePiProfileForDescriptor>>

const LaunchMaterialSchema = z
  .object({
    version: z.union([
      z.literal(PI_0_84_4_PROFILE_DESCRIPTOR.version),
      z.literal(PI_1_3_0_PROFILE_DESCRIPTOR.version),
      z.literal(PI_1_8_0_PROFILE_DESCRIPTOR.version),
    ]),
    provider: PiProviderIdSchema.optional(),
    model: PiModelIdSchema,
    thinkingLevel: z.enum(PI_LAUNCH_THINKING_LEVELS),
    modelsContent: z.string(),
    settingsContent: z.string(),
    modelsDigest: DigestSchema,
    settingsDigest: DigestSchema,
    systemPromptPaths: z.array(z.string()),
    extensionPaths: z.array(z.string()),
    skillPaths: z.array(z.string()),
  })
  .strict()

const BuiltinProviderControlSchema = z
  .object({
    apiKey: z.string().min(1).optional(),
    modelOverrides: z.record(
      z.string(),
      z.object({ maxTokens: z.number().int().positive() }).strict(),
    ),
  })
  .strict()

const CustomProviderControlSchema = z
  .object({
    api: z.enum(["openai-completions", "openai-responses"]),
    apiKey: z.string().min(1),
    baseUrl: z.string().min(1),
    models: z
      .array(
        z
          .object({
            id: z.string().min(1),
            name: z.string().min(1),
            reasoning: z.boolean(),
            thinkingLevelMap: z
              .record(z.string(), z.enum(PI_THINKING_LEVELS).nullable())
              .optional(),
            samplingParams: z
              .union([
                z
                  .object({
                    reasoning: z.object({ effort: z.enum(PI_THINKING_LEVELS) }).strict(),
                  })
                  .strict(),
                z.object({ include: z.tuple([z.literal("reasoning.encrypted_content")]) }).strict(),
              ])
              .optional(),
            input: z.array(z.string()),
            cost: z
              .object({
                input: z.number(),
                output: z.number(),
                cacheRead: z.number(),
                cacheWrite: z.number(),
              })
              .strict(),
            contextWindow: z.number().int().positive(),
            maxTokens: z.number().int().positive(),
            compat: z
              .object({
                supportsStore: z.boolean(),
                maxTokensField: PiOutputLimitFieldSchema,
                supportsReasoningEffort: z.literal(true).optional(),
                thinkingFormat: z.literal("openai").optional(),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .length(1),
  })
  .strict()

const ModelsControlSchema = z
  .object({
    providers: z.record(
      z.string().min(1),
      z.union([BuiltinProviderControlSchema, CustomProviderControlSchema]),
    ),
  })
  .strict()

/** Projects a published snapshot, not a second read of the mutable authoring harness. */
export function projectNativePiLogicalProfiles(input: {
  harnessRoot: string
  snapshot: NativeHarnessSnapshot
  profiles: ReadonlyMap<string, Profile>
  cases: readonly Readonly<{ case_id: string; budget: { max_tokens: number } }>[]
}) {
  const sourceFiles = input.snapshot.files.map((file) => {
    if (!file.path.startsWith("harness/")) throw new Error("LOGICAL_PROFILE_SOURCE_INVALID")
    return {
      path: join(input.harnessRoot, file.path.slice("harness/".length)),
      contentDigest: file.digest,
    }
  })
  const sourceByPath = new Map(sourceFiles.map((file) => [file.path, file]))
  const cases = new Map(input.cases.map((item) => [item.case_id, item]))
  return [...input.profiles]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([caseId, profile]) => {
      const material = LaunchMaterialSchema.parse(JSON.parse(profile.argv[1] ?? "null"))
      const descriptor =
        profile.profile === PI_0_84_4_PROFILE_DESCRIPTOR.nativeProfile
          ? PI_0_84_4_PROFILE_DESCRIPTOR
          : profile.profile === PI_1_3_0_PROFILE_DESCRIPTOR.nativeProfile
            ? PI_1_3_0_PROFILE_DESCRIPTOR
            : profile.profile === PI_1_8_0_PROFILE_DESCRIPTOR.nativeProfile
              ? PI_1_8_0_PROFILE_DESCRIPTOR
              : undefined
      const item = cases.get(caseId)
      if (
        descriptor === undefined ||
        material.version !== descriptor.version ||
        item === undefined ||
        material.modelsContent !== profile.controlFiles.models.content ||
        material.settingsContent !== profile.controlFiles.settings.content ||
        rawDigest(material.modelsContent) !== material.modelsDigest ||
        rawDigest(material.settingsContent) !== material.settingsDigest ||
        material.modelsDigest !== profile.controlFiles.models.sha256 ||
        material.settingsDigest !== profile.controlFiles.settings.sha256
      )
        throw new Error("LOGICAL_PROFILE_CONTROL_MISMATCH")
      const models = ModelsControlSchema.parse(JSON.parse(material.modelsContent))
      const providerKeys = Object.keys(models.providers)
      // Only a launch material with a declared provider is projected; such a plan never executes
      // otherwise, and the control file must name exactly that one provider.
      if (material.provider === undefined) throw new Error("LOGICAL_PROFILE_CONTROL_MISMATCH")
      const providerKey = material.provider
      const providerControl = models.providers[providerKey]
      if (providerKeys.length !== 1 || providerControl === undefined) {
        throw new Error("LOGICAL_PROFILE_MODEL_LIMIT_MISMATCH")
      }
      const configuredMaxTokens =
        "modelOverrides" in providerControl
          ? providerControl.modelOverrides[material.model]?.maxTokens
          : providerControl.models[0]?.id === material.model
            ? providerControl.models[0]?.maxTokens
            : undefined
      if (configuredMaxTokens !== item.budget.max_tokens)
        throw new Error("LOGICAL_PROFILE_MODEL_LIMIT_MISMATCH")
      const resources = (paths: readonly string[]) =>
        paths.map((path) => {
          const source = sourceByPath.get(path)
          if (source === undefined) throw new Error("LOGICAL_PROFILE_SOURCE_MISSING")
          return source
        })
      return {
        case_id: caseId,
        launch_profile_identity_digest: profile.profile_identity_digest,
        logical_profile: createNativePiLogicalProfileIdentityForDescriptor(descriptor, {
          harnessRoot: input.harnessRoot,
          provider: providerKey,
          model: material.model,
          thinkingLevel: requestedLevel(material.thinkingLevel, providerControl),
          maxTokens: item.budget.max_tokens,
          systemPrompts: resources(material.systemPromptPaths),
          extensions: resources(material.extensionPaths),
          skills: resources(material.skillPaths),
          sourceFiles,
          controlFiles: {
            modelsContentDigest: material.modelsDigest,
            settingsContentDigest: material.settingsDigest,
          },
        }),
      }
    })
}

/** The level that Pi sends: the control maps the level that Pi starts with to it. */
function requestedLevel(
  launch: PiLaunchThinkingLevel,
  control: z.infer<typeof ModelsControlSchema>["providers"][string],
): PiThinkingLevel | PiLaunchThinkingLevel {
  const map = "models" in control ? control.models[0]?.thinkingLevelMap : undefined
  return map?.[launch] ?? launch
}

/** Additive content metadata only; never replaces a launch identity or execution grant. */
export async function saveNativePiLogicalProfileMetadata(input: {
  projectRoot: string
  planDigest: string
  harnessRoot: string
  snapshot: NativeHarnessSnapshot
  profiles: ReadonlyMap<string, Profile>
  cases: readonly Readonly<{ case_id: string; budget: { max_tokens: number } }>[]
}) {
  if (input.profiles.size === 0) return undefined
  const identity = await readProjectDataIdentity(input.projectRoot)
  if (identity === undefined) return undefined
  const projected = projectNativePiLogicalProfiles(input)
  const logicalProfiles = new Map(
    projected.map((item) => [
      item.logical_profile.logical_profile_identity_digest,
      item.logical_profile,
    ]),
  )
  for (const [digest, profile] of logicalProfiles) {
    await writeImmutableProjectJson(
      input.projectRoot,
      `.goppi/identity/logical-profiles/${digest.slice(7)}.json`,
      profile,
    )
  }
  const payload = {
    schema: "goppi.native_pi_logical_profile_metadata.v1" as const,
    data_identity_digest: identity.content_digest,
    plan_digest: DigestSchema.parse(input.planDigest),
    snapshot_digest: input.snapshot.reference.source_digest,
    evidence_class: "content_metadata_not_execution_authority" as const,
    profiles: projected.map((item) => ({
      case_id: item.case_id,
      launch_profile_identity_digest: item.launch_profile_identity_digest,
      logical_profile_identity_digest: item.logical_profile.logical_profile_identity_digest,
    })),
  }
  const contentDigest = calculateLengthPrefixedSha256([
    "goppi:native-pi-logical-profile-metadata:v1",
    canonicalJson(payload),
  ])
  const metadata = { ...payload, content_digest: contentDigest }
  await writeImmutableProjectJson(
    input.projectRoot,
    `.goppi/identity/logical-profile-bindings/${contentDigest.slice(7)}.json`,
    metadata,
  )
  return metadata
}

function rawDigest(value: string) {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`
}
