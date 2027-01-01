import { createHash } from "node:crypto"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import type { PiDeclaredModel } from "../../contracts/pi-declared-model.js"
import {
  OPENAI_COMPATIBLE_PROVIDER,
  OpenAiCompatibleEndpointSchema,
  PI_UNKNOWN_CONTEXT_TOKENS,
  PiModelIdSchema,
  PiProviderIdSchema,
  ProviderCredentialEnvNameSchema,
} from "../../contracts/pi-provider.js"
import {
  acceptsPlanThinkingLevel,
  PI_THINKING_LEVELS,
  type PiLaunchThinkingLevel,
  type PiModelRunner,
  type PiThinkingLevel,
  piLaunchThinkingLevel,
  piThinkingLevelRequest,
  sentRequestApi,
} from "./pi-declared-model.js"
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
export {
  PI_DEFAULT_THINKING_LEVEL,
  PI_THINKING_LEVELS,
  type PiThinkingLevel,
} from "./pi-declared-model.js"

/** A runner selection as a sealed plan may carry it: a plan sealed before providers were declared has none. */
export type PiProviderSelection = Readonly<{
  readonly provider?: string | undefined
  readonly model: string
  readonly credentialEnvName: string
  readonly endpoint?: string | undefined
  readonly thinkingLevel?: PiThinkingLevel | undefined
  readonly declaredModel?: PiDeclaredModel | undefined
}>

export type PiProfileInput = PiProviderSelection &
  Readonly<{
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
  const thinkingLevel = selectedLaunchThinkingLevel(input)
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
      .update(input.declaredModel === undefined ? "" : modelsContent, "utf8")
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
  const prices = input.declaredModel?.token_prices_usd_per_million
  const level = selectedLevel(input)
  const responses = sentRequestApi(modelRunner(input)) === "responses"
  const providerConfig =
    provider === OPENAI_COMPATIBLE_PROVIDER || input.endpoint !== undefined
      ? {
          api: responses ? "openai-responses" : "openai-completions",
          apiKey: `\${${input.credentialEnvName}}`,
          baseUrl: input.endpoint,
          models: [
            {
              id: input.model,
              name: input.model,
              input: input.declaredModel?.input_types ?? ["text"],
              // Without declared prices the endpoint reports its own cost, or nothing runs.
              cost: {
                input: prices?.input ?? 0,
                output: prices?.output ?? 0,
                cacheRead: prices?.cache_read ?? 0,
                cacheWrite: prices?.cache_write ?? 0,
              },
              contextWindow: PI_UNKNOWN_CONTEXT_TOKENS,
              maxTokens: input.maxTokens,
              ...(responses
                ? responsesControl(level)
                : chatControl(level, input.declaredModel?.output_limit_request_field)),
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

/** The level of the plan, and the one that Pi starts with for it. */
type SelectedLevel = Readonly<{ launch: PiLaunchThinkingLevel; sent: PiThinkingLevel }>

function selectedLevel(input: PiProviderSelection): SelectedLevel | undefined {
  const launch = selectedLaunchThinkingLevel(input)
  const request = piThinkingLevelRequest(modelRunner(input))
  return request.sent ? { launch, sent: request.level } : undefined
}

/**
 * Pi lowers a level that its model does not list. The control therefore lists only the level that Pi
 * starts with, and maps it to the level of the plan, which is what Pi sends.
 */
function levelMap({ launch, sent }: SelectedLevel) {
  return {
    off: null,
    minimal: null,
    low: null,
    medium: null,
    high: null,
    xhigh: null,
    max: null,
    [launch]: sent,
  }
}

/**
 * Pi guesses the request field of the level and of the output limit from the address, so the control
 * names both. Pi then sends the level in `reasoning_effort`, or nothing.
 */
function chatControl(
  level: SelectedLevel | undefined,
  outputLimitField: PiDeclaredModel["output_limit_request_field"],
) {
  const compat = { supportsStore: false, maxTokensField: outputLimitField ?? "max_tokens" }
  if (level === undefined) return { reasoning: false, compat }
  return {
    reasoning: true,
    thinkingLevelMap: levelMap(level),
    compat: { ...compat, supportsReasoningEffort: true, thinkingFormat: "openai" },
  }
}

/**
 * Pi asks the Responses API for a summary of the reasoning with each level. Goppi does not use it,
 * and a provider can refuse it for an account, so `samplingParams` replaces the field with the level
 * alone. Pi writes `samplingParams` over the request as its last step.
 *
 * Without a level, Pi does not ask for the encrypted reasoning, but still gives the reasoning item back
 * after a tool call. The provider did not store it (`store: false`), so it refuses that request. A
 * model can reason by default, so the control asks for the encrypted reasoning itself.
 */
function responsesControl(level: SelectedLevel | undefined) {
  if (level === undefined)
    return { reasoning: false, samplingParams: { include: ["reasoning.encrypted_content"] } }
  return {
    reasoning: true,
    thinkingLevelMap: levelMap(level),
    samplingParams: { reasoning: { effort: level.sent } },
  }
}

/** The level a launch asks Pi for, after a check of the level the plan names. */
export function selectedLaunchThinkingLevel(
  input: Pick<PiProviderSelection, "provider" | "thinkingLevel" | "declaredModel">,
): PiLaunchThinkingLevel {
  if (!acceptsPlanThinkingLevel(input.provider, input.thinkingLevel))
    throw new PiProfileError(
      "INVALID_THINKING_LEVEL",
      `Pi thinking level must be one of ${PI_THINKING_LEVELS.filter((level) => acceptsPlanThinkingLevel(input.provider, level)).join(", ")}`,
    )
  return piLaunchThinkingLevel(modelRunner(input))
}

function modelRunner(
  input: Pick<PiProviderSelection, "provider" | "thinkingLevel" | "declaredModel">,
): PiModelRunner {
  return {
    provider: input.provider,
    thinking_level: input.thinkingLevel,
    declared_model: input.declaredModel,
  }
}

/** The selection a sealed runner makes, for every path that launches Pi from a plan. */
export function piRunnerSelection(
  runner: PiModelRunner &
    Readonly<{ model: string; credential_environment_names: readonly [string] }>,
): PiProviderSelection {
  return {
    provider: runner.provider,
    model: runner.model,
    credentialEnvName: runner.credential_environment_names[0],
    ...(runner.endpoint === undefined ? {} : { endpoint: runner.endpoint }),
    ...(runner.thinking_level === undefined ? {} : { thinkingLevel: runner.thinking_level }),
    ...(runner.declared_model === undefined ? {} : { declaredModel: runner.declared_model }),
  }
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
