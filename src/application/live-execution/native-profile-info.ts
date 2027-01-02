import { isAbsolute } from "node:path"
import { z } from "zod"
import { DigestSchema } from "../../contracts/common.js"
import {
  CLAUDE_CODE_MAX_EXECUTABLE_BYTES,
  claudeCodeVersionOutput,
} from "../../runner/claude-code-native-versions.js"
import { inspectNativeExecutable } from "../../runtime/native-material.js"
import { inputTypesText, requestApiText, thinkingLevelText } from "./cost-coverage.js"
import {
  ClaudeAccountRunnerSchema,
  createClaudeAccountRunner,
  probeClaudeCodeVersion,
} from "./native-claude-account.js"
import {
  CLAUDE_CODE_EXPECTED_VERSION_OUTPUT,
  ClaudePreviewRunnerSchema,
  createClaudePreviewProviderPolicy,
  createClaudePreviewRunner,
} from "./native-claude-preview.js"
import { readNativePiBaseIdentityForProfile } from "./native-pi-identity.js"
import { NativeAuthoringPiRunnerSchema } from "./native-plan-profiles.js"
import {
  assertInputTypesUsable,
  assertPiModelDeclaration,
  declaredInputTypes,
  sentRequestApi,
  sentThinkingLevel,
} from "./pi-declared-model.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "./pi-profile-descriptor.js"

export const NativeProfileInfoSchema = z
  .object({
    schema: z.literal("goppi.local_command_output.v1"),
    action: z.literal("native_plan_profile"),
    backend: z.literal("native"),
    executable: z.object({ path: z.string(), content_digest: DigestSchema }).strict(),
    pi: z
      .object({
        version: z.literal(PI_1_8_0_PROFILE_DESCRIPTOR.version),
        runner_profile: z.literal(PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile),
        native_profile: z.literal(PI_1_8_0_PROFILE_DESCRIPTOR.nativeProfile),
        base_profile_identity_digest: DigestSchema,
      })
      .strict(),
    next_command: z.literal("goppi config plan seal --spec <plan-spec>"),
  })
  .strict()

export const NativeClaudeProfileInfoSchema = z
  .object({
    schema: z.literal("goppi.local_command_output.v1"),
    action: z.literal("native_claude_plan_profile"),
    backend: z.literal("native"),
    agent: z.literal("claude"),
    runner: ClaudePreviewRunnerSchema,
    expected_version_output: z.literal(CLAUDE_CODE_EXPECTED_VERSION_OUTPUT),
    support_limits: z
      .object({
        support_scope: z.literal("offline_protocol_only"),
        supported_harness_components: z.tuple([z.literal("system_prompt"), z.literal("memory")]),
        environment_tools: z.tuple([]),
        provider_authentication_verified: z.literal(false),
        provider_billing_verified: z.literal(false),
        real_provider_execution_verified: z.literal(false),
      })
      .strict(),
    credential_loaded: z.literal(false),
    model_contacted: z.literal(false),
    next_command: z.literal("goppi baseline prepare --spec <baseline-v2-spec> --run <alias>"),
  })
  .strict()

export const NativeClaudeAccountProfileInfoSchema = z
  .object({
    schema: z.literal("goppi.local_command_output.v1"),
    action: z.literal("native_claude_account_plan_profile"),
    backend: z.literal("native"),
    agent: z.literal("claude-account"),
    runner: ClaudeAccountRunnerSchema,
    expected_version_output: z.string().min(1),
    credential_loaded: z.literal(false),
    model_contacted: z.literal(false),
    next_command: z.literal("goppi baseline prepare --spec <baseline-v2-spec> --run <alias>"),
  })
  .strict()
  .refine(
    (info) => info.expected_version_output === claudeCodeVersionOutput(info.runner.cli_version),
    "the version output names another version than the runner",
  )

export const NativeBaselineProfileInfoSchema = z
  .object({
    schema: z.literal("goppi.local_command_output.v1"),
    action: z.literal("native_baseline_profile"),
    backend: z.literal("native"),
    context: z.literal("baseline_no_extensions"),
    runner: NativeAuthoringPiRunnerSchema,
    support_limits: z
      .object({
        support_scope: z.literal("no_explicit_extension_entrypoints"),
        credential_loaded: z.literal(false),
        model_contacted: z.literal(false),
      })
      .strict(),
    next_command: z.literal("goppi baseline prepare --spec <baseline-v2-spec> --run <alias>"),
  })
  .strict()

type NativePiRunnerInput = z.input<typeof NativeAuthoringPiRunnerSchema>

/** Reads installation identities only; no project state or provider credentials are needed. */
export async function readNativeProfileInfo(): Promise<z.infer<typeof NativeProfileInfoSchema>> {
  const [identity, inspectedExecutable] = await Promise.all([
    readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR),
    inspectNativeExecutable(process.execPath),
  ])
  return NativeProfileInfoSchema.parse({
    schema: "goppi.local_command_output.v1",
    action: "native_plan_profile",
    backend: "native",
    executable: {
      path: process.execPath,
      content_digest: inspectedExecutable.contentDigest,
    },
    pi: {
      version: PI_1_8_0_PROFILE_DESCRIPTOR.version,
      runner_profile: PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile,
      native_profile: PI_1_8_0_PROFILE_DESCRIPTOR.nativeProfile,
      base_profile_identity_digest: identity.base_profile_identity_digest,
    },
    next_command: "goppi config plan seal --spec <plan-spec>",
  })
}

export async function readNativeBaselineProfileInfo(input: {
  provider: NativePiRunnerInput["provider"]
  model: NativePiRunnerInput["model"]
  credentialEnvName: string
  endpoint?: string
  thinkingLevel?: NativePiRunnerInput["thinking_level"] | undefined
  declaredModel?: NativePiRunnerInput["declared_model"] | undefined
}): Promise<z.infer<typeof NativeBaselineProfileInfoSchema>> {
  assertInputTypesUsable({
    runner: { provider: input.provider, declared_model: input.declaredModel },
  })
  const profile = await readNativeProfileInfo()
  const runner = NativeAuthoringPiRunnerSchema.parse({
    profile: profile.pi.runner_profile,
    executable: profile.executable,
    profile_identity_digest: profile.pi.base_profile_identity_digest,
    provider: input.provider,
    model: input.model,
    ...(input.endpoint === undefined ? {} : { endpoint: input.endpoint }),
    ...(input.thinkingLevel === undefined ? {} : { thinking_level: input.thinkingLevel }),
    ...(input.declaredModel === undefined ? {} : { declared_model: input.declaredModel }),
    ordinary_environment_names: [],
    credential_environment_names: [input.credentialEnvName],
    pi_resources: { extension_entrypoints: [] },
  })
  assertPiModelDeclaration(runner)
  return NativeBaselineProfileInfoSchema.parse({
    schema: "goppi.local_command_output.v1",
    action: "native_baseline_profile",
    backend: "native",
    context: "baseline_no_extensions",
    runner,
    support_limits: {
      support_scope: "no_explicit_extension_entrypoints",
      credential_loaded: false,
      model_contacted: false,
    },
    next_command: "goppi baseline prepare --spec <baseline-v2-spec> --run <alias>",
  })
}

export async function readNativeClaudeProfileInfo(input: {
  executable: string
  providerBaseUrl: string
  model: string
}): Promise<z.infer<typeof NativeClaudeProfileInfoSchema>> {
  if (!isAbsolute(input.executable)) throw new TypeError("CLAUDE_EXECUTABLE_PATH_INVALID")
  const inspectedExecutable = await inspectNativeExecutable(input.executable)
  const executable = {
    path: inspectedExecutable.realPath,
    content_digest: inspectedExecutable.contentDigest,
  }
  const url = new URL(input.providerBaseUrl)
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost"
  const providerPolicy = createClaudePreviewProviderPolicy({
    selectedBaseUrl: input.providerBaseUrl,
    allowedBaseUrls: [input.providerBaseUrl],
    endpointClass: loopback ? "loopback_conformance" : "provider_https",
  })
  return NativeClaudeProfileInfoSchema.parse({
    schema: "goppi.local_command_output.v1",
    action: "native_claude_plan_profile",
    backend: "native",
    agent: "claude",
    runner: createClaudePreviewRunner({ executable, providerPolicy, model: input.model }),
    expected_version_output: CLAUDE_CODE_EXPECTED_VERSION_OUTPUT,
    support_limits: {
      support_scope: "offline_protocol_only",
      supported_harness_components: ["system_prompt", "memory"],
      environment_tools: [],
      provider_authentication_verified: false,
      provider_billing_verified: false,
      real_provider_execution_verified: false,
    },
    credential_loaded: false,
    model_contacted: false,
    next_command: "goppi baseline prepare --spec <baseline-v2-spec> --run <alias>",
  })
}
export async function readNativeClaudeAccountProfileInfo(input: {
  executable: string
  credentialEnvName: string
  model: string
}): Promise<z.infer<typeof NativeClaudeAccountProfileInfoSchema>> {
  if (!isAbsolute(input.executable)) throw new TypeError("CLAUDE_EXECUTABLE_PATH_INVALID")
  const inspected = await inspectNativeExecutable(
    input.executable,
    CLAUDE_CODE_MAX_EXECUTABLE_BYTES,
  )
  const cliVersion = await probeClaudeCodeVersion({ executable: inspected.realPath })
  return NativeClaudeAccountProfileInfoSchema.parse({
    schema: "goppi.local_command_output.v1",
    action: "native_claude_account_plan_profile",
    backend: "native",
    agent: "claude-account",
    runner: createClaudeAccountRunner({
      executable: { path: inspected.realPath, content_digest: inspected.contentDigest },
      cliVersion,
      model: input.model,
      credentialEnvName: input.credentialEnvName,
    }),
    expected_version_output: claudeCodeVersionOutput(cliVersion),
    credential_loaded: false,
    model_contacted: false,
    next_command: "goppi baseline prepare --spec <baseline-v2-spec> --run <alias>",
  })
}
export function renderNativeProfileInfo(data: z.infer<typeof NativeProfileInfoSchema>): string {
  return [
    "goppi config plan profile: success (read-only)",
    `Node executable: ${data.executable.path}`,
    `Node executable digest: ${data.executable.content_digest}`,
    `Pi version: ${data.pi.version}; runner profile: ${data.pi.runner_profile}; native profile: ${data.pi.native_profile}`,
    `Pi base profile digest: ${data.pi.base_profile_identity_digest}`,
    "Copy executable into runner.executable and Pi base profile digest into runner.profile_identity_digest.",
    `Next: ${data.next_command}`,
    "",
  ].join("\n")
}

export function renderNativeClaudeProfileInfo(
  data: z.infer<typeof NativeClaudeProfileInfoSchema>,
): string {
  const runner = data.runner
  return [
    "goppi config plan profile --agent claude: success (read-only)",
    `Claude executable: ${runner.executable.path}`,
    `Claude executable digest: ${runner.executable.content_digest}`,
    `Expected prepare-time version: ${JSON.stringify(data.expected_version_output.trimEnd())}`,
    `Pinned model: ${runner.model}; support: ${data.support_limits.support_scope}`,
    `Provider endpoint: ${runner.provider_policy.selected_base_url}`,
    "Credentials loaded: false; model contacted: false; provider auth/billing unverified.",
    `Next: ${data.next_command}`,
    "",
  ].join("\n")
}
export function renderNativeClaudeAccountProfileInfo(
  data: z.infer<typeof NativeClaudeAccountProfileInfoSchema>,
): string {
  return [
    "goppi config plan profile --agent claude-account: success (read-only)",
    `Claude executable: ${data.runner.executable.path}`,
    `Claude executable digest: ${data.runner.executable.content_digest}`,
    `Claude Code version: ${data.runner.cli_version}`,
    `Model: ${data.runner.model}; API key variable: ${data.runner.credential_environment_names.join(", ")}`,
    "Credentials loaded: false; model contacted: false. Goppi reads the key when a run starts and gives it to Claude Code only.",
    `Next: ${data.next_command}`,
    "",
  ].join("\n")
}

export function renderNativeBaselineProfileInfo(
  data: z.infer<typeof NativeBaselineProfileInfoSchema>,
): string {
  const runner = data.runner
  const api = sentRequestApi(runner)
  const inputTypes = declaredInputTypes(runner)
  const level = sentThinkingLevel(runner)
  return [
    "goppi config plan profile --context baseline-no-extensions: success (read-only)",
    `Node executable: ${runner.executable.path}`,
    `Node executable digest: ${runner.executable.content_digest}`,
    `Pi runner profile: ${runner.profile}; provider: ${runner.provider}; model: ${runner.model}; credential env: ${runner.credential_environment_names[0]}${runner.endpoint === undefined ? "" : `; endpoint: ${runner.endpoint}`}`,
    ...(runner.declared_model === undefined
      ? []
      : [`Declared model: ${JSON.stringify(runner.declared_model)}`]),
    ...(api === undefined ? [] : [`${requestApiText(api)}.`]),
    ...(level === undefined ? [] : [`${thinkingLevelText(level)}.`]),
    ...(inputTypes === undefined ? [] : [`${inputTypesText(inputTypes)}.`]),
    `Pi base profile digest: ${runner.profile_identity_digest}`,
    "No explicit extension entrypoints; baseline prepare may still bind reviewed system prompt, memory, and skill material.",
    "Credentials loaded: false; model contacted: false.",
    `Next: ${data.next_command}`,
    "",
  ].join("\n")
}
