import { createHash } from "node:crypto"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import {
  OPENAI_COMPATIBLE_PROVIDER,
  OpenAiCompatibleEndpointSchema,
  PiModelIdSchema,
  PiProviderIdSchema,
  ProviderCredentialEnvNameSchema,
} from "../../contracts/pi-provider.js"
import {
  type KnownPiProfileDescriptor,
  matchesPiProfileDescriptor,
  PI_0_84_4_PROFILE_DESCRIPTOR,
  PI_1_3_0_PROFILE_DESCRIPTOR,
  PI_1_8_0_PROFILE_DESCRIPTOR,
} from "./pi-profile-descriptor.js"

/** Legacy aliases retained for historical descriptor references. */
export const PI_PROFILE_ID = PI_0_84_4_PROFILE_DESCRIPTOR.runnerProfile
export const PI_VERSION = PI_0_84_4_PROFILE_DESCRIPTOR.version
export const PI_1_3_0_PROFILE_ID = PI_1_3_0_PROFILE_DESCRIPTOR.runnerProfile
export const PI_1_3_0_VERSION = PI_1_3_0_PROFILE_DESCRIPTOR.version
export const PI_1_8_0_PROFILE_ID = PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile
export const PI_1_8_0_VERSION = PI_1_8_0_PROFILE_DESCRIPTOR.version
export const PI_HARNESS_ROOT = "/goppi/harness" as const
export const PI_AGENT_SCRATCH = "/tmp/pi-agent" as const

export type PiProvider = string
export type PiModel = string

/**
 * Supported Pi thinking levels selectable in plans.
 * Omitting the field keeps the historical default `max` for compatibility with older sealed plans.
 */
export const PI_THINKING_LEVELS = ["low", "high", "max"] as const
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number]

/** Kept for plans sealed without an explicit level so their runner_default marker stays consistent. */
export const PI_DEFAULT_THINKING_LEVEL: PiThinkingLevel = "max"

/** A runner selection as a sealed plan may carry it: a plan sealed before providers were declared has none. */
export type PiProviderSelection = Readonly<{
  readonly provider?: string | undefined
  readonly model: string
  readonly credentialEnvName: string
  readonly endpoint?: string | undefined
}>

export type PiProfileInput = Readonly<{
  readonly provider?: string | undefined
  readonly model: PiModel
  readonly credentialEnvName: string
  readonly endpoint?: string
  readonly thinkingLevel?: PiThinkingLevel
  readonly maxTokens: number
  readonly systemPromptPaths: readonly string[]
  readonly extensionPaths: readonly string[]
  readonly skillPaths: readonly string[]
  readonly controlId?: string
  readonly unsupportedResources?: readonly Readonly<{ component: string; path: string }>[]
}>

export type PiProfileMaterializationForDescriptor<Descriptor extends KnownPiProfileDescriptor> =
  Readonly<{
    readonly profile: Descriptor["runnerProfile"]
    readonly version: Descriptor["version"]
    readonly executable: "/bin/sh"
    readonly argv: readonly string[]
    readonly environmentNames: readonly [string]
    readonly controlFiles: Readonly<{
      readonly models: Readonly<{ path: string; content: string; sha256: string }>
      readonly settings: Readonly<{ path: string; content: string; sha256: string }>
    }>
  }>
export type PiProfileMaterialization = PiProfileMaterializationForDescriptor<
  typeof PI_0_84_4_PROFILE_DESCRIPTOR
>
export type AnyPiProfileMaterialization =
  | PiProfileMaterialization
  | PiProfileMaterializationForDescriptor<typeof PI_1_8_0_PROFILE_DESCRIPTOR>

export function materializePiProfile(input: PiProfileInput): PiProfileMaterialization {
  return materializePiProfileUnchecked(PI_0_84_4_PROFILE_DESCRIPTOR, input)
}

export function materializePiProfileForDescriptor(
  descriptor: KnownPiProfileDescriptor,
  input: PiProfileInput,
): PiProfileMaterializationForDescriptor<typeof PI_1_8_0_PROFILE_DESCRIPTOR> {
  if (!matchesPiProfileDescriptor(descriptor, PI_1_8_0_PROFILE_DESCRIPTOR)) {
    throw new PiProfileError(
      "LEGACY_PI_RUNTIME_UNAVAILABLE",
      "Historical Pi profiles are readable evidence only and cannot author a new profile",
    )
  }
  return materializePiProfileUnchecked(PI_1_8_0_PROFILE_DESCRIPTOR, input)
}

function materializePiProfileUnchecked<Descriptor extends KnownPiProfileDescriptor>(
  descriptor: Descriptor,
  input: PiProfileInput,
): PiProfileMaterializationForDescriptor<Descriptor> {
  assertValidPiProviderSelection(input)
  if (!Number.isSafeInteger(input.maxTokens) || input.maxTokens < 1) {
    throw new PiProfileError("INVALID_MODEL_LIMIT", "Pi maxTokens must be a positive safe integer")
  }
  const thinkingLevel = input.thinkingLevel ?? PI_DEFAULT_THINKING_LEVEL
  if (!PI_THINKING_LEVELS.includes(thinkingLevel)) {
    throw new PiProfileError(
      "INVALID_THINKING_LEVEL",
      `Pi thinking level must be one of ${PI_THINKING_LEVELS.join(", ")}`,
    )
  }
  const unsupported = input.unsupportedResources?.[0]
  if (unsupported !== undefined) {
    throw new PiProfileError(
      "UNSUPPORTED_RESOURCE",
      `Pi ${descriptor.version} cannot represent ${unsupported.component} resource ${unsupported.path}`,
    )
  }
  for (const path of [...input.systemPromptPaths, ...input.extensionPaths, ...input.skillPaths]) {
    assertOwnedHarnessPath(path)
  }

  const { modelsContent, settingsContent } = buildPiControlContents(input)
  const controlId =
    input.controlId ??
    createHash("sha256")
      .update(
        `${input.provider}:${input.model}:${input.credentialEnvName}:${input.endpoint ?? ""}:${input.maxTokens}`,
        "utf8",
      )
      .digest("hex")
      .slice(0, 16)
  if (!/^[a-f0-9]{16,64}$/.test(controlId)) {
    throw new PiProfileError(
      "INVALID_CONTROL_ID",
      "Pi controlId must contain 16 to 64 lowercase hexadecimal characters",
    )
  }
  const controlRoot = `${PI_HARNESS_ROOT}/.goppi-runtime/${controlId}`
  const models = controlFile(`${controlRoot}/models.json`, modelsContent)
  const settings = controlFile(`${controlRoot}/settings.json`, settingsContent)
  const piArgs = [
    "--mode",
    "json",
    "-p",
    "--no-session",
    "--offline",
    "--no-context-files",
    "--no-approve",
    "--no-extensions",
    ...input.extensionPaths.flatMap((path) => ["-e", path]),
    ...input.systemPromptPaths.flatMap((path) => ["--append-system-prompt", path]),
    ...(input.skillPaths.length === 0
      ? ["--no-skills"]
      : input.skillPaths.flatMap((path) => ["--skill", path])),
    "--no-prompt-templates",
    "--no-themes",
    "--tools",
    "read,bash,edit,write,grep,find,ls",
    "--model",
    `${input.provider}/${input.model}:${thinkingLevel}`,
  ]

  return Object.freeze({
    profile: descriptor.runnerProfile,
    version: descriptor.version,
    executable: "/bin/sh",
    argv: Object.freeze([
      "-ceu",
      PI_SCRATCH_BOOTSTRAP,
      "goppi-pi-bootstrap",
      models.path,
      settings.path,
      models.sha256.slice("sha256:".length),
      settings.sha256.slice("sha256:".length),
      ...piArgs,
    ]),
    environmentNames: Object.freeze([input.credentialEnvName] as const),
    controlFiles: Object.freeze({ models, settings }),
  })
}

/**
 * Shared Pi control bytes; native and Docker profiles bind the same explicit user-selected
 * provider, model, credential environment variable reference, and optional OpenAI-compatible
 * endpoint. No secret value is ever embedded in `models.json`.
 */
export function buildPiControlContents(
  input: PiProviderSelection & Pick<PiProfileInput, "maxTokens">,
) {
  assertValidPiProviderSelection(input)
  const provider = input.provider
  const providerConfig =
    provider === OPENAI_COMPATIBLE_PROVIDER || input.endpoint !== undefined
      ? {
          api: "openai-completions",
          apiKey: `\${${input.credentialEnvName}}`,
          baseUrl: input.endpoint,
          models: [
            {
              id: input.model,
              name: input.model,
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: input.maxTokens,
              compat: { supportsStore: false, maxTokensField: "max_tokens" },
            },
          ],
        }
      : {
          apiKey: `\${${input.credentialEnvName}}`,
          modelOverrides: { [input.model]: { maxTokens: input.maxTokens } },
        }
  return Object.freeze({
    modelsContent: canonicalJson({
      providers: {
        [provider]: providerConfig,
      },
    }),
    settingsContent: canonicalJson({
      retry: {
        enabled: false,
        maxRetries: 0,
        provider: { timeoutMs: 120_000, maxRetries: 0, maxRetryDelayMs: 1 },
      },
      compaction: { enabled: false },
    }),
  })
}

/**
 * The one owner of the rule that a model-backed run needs an explicitly declared provider, model
 * and credential environment variable. A plan sealed before a provider had to be declared stays
 * readable, but nothing starts under it: `PROVIDER_UNDECLARED`.
 */
export function assertValidPiProviderSelection(
  input: Pick<PiProviderSelection, "provider" | "model" | "credentialEnvName" | "endpoint">,
): asserts input is PiProviderSelection & Readonly<{ provider: string }> {
  if (input.provider === undefined) {
    throw new PiProfileError(
      "PROVIDER_UNDECLARED",
      "This plan declares no provider: it was sealed before one had to be declared, stays readable as evidence, and cannot start an attempt. Author a new plan with an explicit provider, model and credential environment variable.",
    )
  }
  if (!PiProviderIdSchema.safeParse(input.provider).success) {
    throw new PiProfileError("INVALID_PROVIDER", "Pi provider identifier is invalid")
  }
  if (!PiModelIdSchema.safeParse(input.model).success) {
    throw new PiProfileError("INVALID_MODEL", "Pi model identifier is invalid")
  }
  if (!ProviderCredentialEnvNameSchema.safeParse(input.credentialEnvName).success) {
    throw new PiProfileError("INVALID_CREDENTIAL_ENV", "Pi credential environment name is invalid")
  }
  if (input.provider === OPENAI_COMPATIBLE_PROVIDER && input.endpoint === undefined) {
    throw new PiProfileError(
      "INVALID_ENDPOINT",
      "An explicit HTTPS endpoint is required for openai_compatible",
    )
  }
  if (
    input.endpoint !== undefined &&
    !OpenAiCompatibleEndpointSchema.safeParse(input.endpoint).success
  ) {
    throw new PiProfileError("INVALID_ENDPOINT", "Pi endpoint must be a canonical HTTPS URL")
  }
}

export class PiProfileError extends Error {
  readonly code:
    | "PROVIDER_UNDECLARED"
    | "INVALID_PROVIDER"
    | "INVALID_MODEL"
    | "INVALID_CREDENTIAL_ENV"
    | "INVALID_ENDPOINT"
    | "INVALID_MODEL_LIMIT"
    | "INVALID_THINKING_LEVEL"
    | "INVALID_CONTROL_ID"
    | "UNSUPPORTED_RESOURCE"
    | "UNOWNED_RESOURCE_PATH"
    | "LEGACY_PI_RUNTIME_UNAVAILABLE"

  constructor(code: PiProfileError["code"], message: string) {
    super(message)
    this.name = "PiProfileError"
    this.code = code
  }
}

const PI_SCRATCH_BOOTSTRAP = [
  `scratch=${PI_AGENT_SCRATCH}`,
  'models_source="$1"',
  'settings_source="$2"',
  'models_digest="$3"',
  'settings_digest="$4"',
  "shift 4",
  "umask 077",
  'test ! -e "$scratch"',
  'mkdir "$scratch"',
  'cp "$models_source" "$scratch/models.json"',
  'cp "$settings_source" "$scratch/settings.json"',
  'test "$(sha256sum "$scratch/models.json" | cut -d " " -f 1)" = "$models_digest"',
  'test "$(sha256sum "$scratch/settings.json" | cut -d " " -f 1)" = "$settings_digest"',
  `export PI_CODING_AGENT_DIR=${PI_AGENT_SCRATCH}`,
  // Preserve trailing newlines through POSIX command substitution; the stage rejects NUL before execution.
  "instruction_with_sentinel=$(cat; printf x)",
  "instruction=\u0024{instruction_with_sentinel%x}",
  'exec pi "$@" -- "$instruction"',
].join("\n")

function controlFile(path: string, content: string) {
  return Object.freeze({
    path,
    content,
    sha256: `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`,
  })
}

function assertOwnedHarnessPath(path: string): void {
  if (
    !path.startsWith(`${PI_HARNESS_ROOT}/`) ||
    path.includes("\0") ||
    path.split("/").includes("..")
  ) {
    throw new PiProfileError(
      "UNOWNED_RESOURCE_PATH",
      `Pi resource path must be below ${PI_HARNESS_ROOT}`,
    )
  }
}
