import { isAbsolute } from "node:path"
import { z } from "zod"
import { DigestSchema } from "../../contracts/common.js"
import { HarnessPathSchema } from "../../contracts/harness-path.js"
import { PiDeclaredModelSchema } from "../../contracts/pi-declared-model.js"
import {
  OPENAI_COMPATIBLE_PROVIDER,
  OpenAiCompatibleEndpointSchema,
  PiModelIdSchema,
  PiProviderIdSchema,
  ProviderCredentialEnvNameSchema,
} from "../../contracts/pi-provider.js"
import { isNativeEnvironmentName } from "../../runtime/native-contracts.js"
import { ClaudeAccountRunnerSchema } from "./native-claude-account-contracts.js"
import { acceptsPlanThinkingLevel, BUILT_IN_LEVEL_MESSAGE } from "./pi-declared-model.js"
import { PI_THINKING_LEVELS } from "./pi-profile.js"
import {
  PI_0_84_4_PROFILE_DESCRIPTOR,
  PI_1_3_0_PROFILE_DESCRIPTOR,
  PI_1_8_0_PROFILE_DESCRIPTOR,
} from "./pi-profile-descriptor.js"

const environmentNames = z
  .array(z.string().refine(isNativeEnvironmentName))
  .max(256)
  .readonly()
  .refine((names) => new Set(names).size === names.length)
const text = z
  .string()
  .max(1048576)
  .refine((value) => value.isWellFormed() && !value.includes("\0"))
const argv = z.array(text).max(4096).readonly()
const executable = z
  .object({ path: text.refine(isAbsolute), content_digest: DigestSchema })
  .strict()
  .readonly()
const runnerBase = {
  executable,
  profile_identity_digest: DigestSchema,
  ordinary_environment_names: environmentNames.default([]),
}
export const NativeDeterministicRunnerSchema = z
  .object({
    ...runnerBase,
    profile: z.literal("deterministic_node_conformance"),
    credential_environment_names: z.tuple([]).readonly(),
  })
  .strict()
  .readonly()
const nativePiRunnerFields = {
  ...runnerBase,
  /**
   * Optional only so that plans sealed before a provider had to be declared stay readable as
   * evidence. Every newly authored plan requires it (`NativeAuthoringPiRunnerSchema`), and a plan
   * without one never executes (`PROVIDER_UNDECLARED`).
   */
  provider: PiProviderIdSchema.optional(),
  model: PiModelIdSchema,
  endpoint: OpenAiCompatibleEndpointSchema.optional(),
  thinking_level: z.enum(PI_THINKING_LEVELS).optional(),
  credential_environment_names: z.tuple([ProviderCredentialEnvNameSchema]).readonly(),
  pi_resources: z
    .object({ extension_entrypoints: z.array(HarnessPathSchema).max(256).readonly() })
    .strict()
    .readonly(),
  transport_wait_seconds: z.number().int().min(0).max(86400).optional(),
  max_consecutive_transport_failures: z.number().int().min(1).max(100).optional(),
  max_transport_failures: z.number().int().min(1).max(1000).optional(),
  transport_wait_total_seconds: z.number().int().min(0).max(604800).optional(),
}

/** Optional and never defaulted: a plan sealed before the user could declare a model has none. */
const declaredModelField = { declared_model: PiDeclaredModelSchema.optional() }

function validateNativePiProviderBinding(
  runner: Readonly<{
    provider?: string | undefined
    endpoint?: string | undefined
    thinking_level?: string | undefined
    declared_model?: unknown
  }>,
  context: z.RefinementCtx,
): void {
  if (!acceptsPlanThinkingLevel(runner.provider, runner.thinking_level))
    context.addIssue({ code: "custom", message: BUILT_IN_LEVEL_MESSAGE, path: ["thinking_level"] })
  if ("declared_model" in runner) {
    if (runner.declared_model === undefined)
      context.addIssue({
        code: "custom",
        message: "declared model must be omitted rather than set to undefined",
        path: ["declared_model"],
      })
    else if (runner.provider !== OPENAI_COMPATIBLE_PROVIDER)
      context.addIssue({
        code: "custom",
        message: "a model is declared only for openai_compatible; Pi knows its built-in models",
        path: ["declared_model"],
      })
  }
  if ("endpoint" in runner && runner.endpoint === undefined) {
    context.addIssue({
      code: "custom",
      message: "endpoint must be omitted rather than set to undefined",
      path: ["endpoint"],
    })
  }
  if (runner.provider === OPENAI_COMPATIBLE_PROVIDER && runner.endpoint === undefined) {
    context.addIssue({
      code: "custom",
      message: "openai_compatible requires an explicit HTTPS endpoint",
      path: ["endpoint"],
    })
  }
  if (
    runner.provider !== undefined &&
    runner.endpoint !== undefined &&
    runner.provider !== OPENAI_COMPATIBLE_PROVIDER
  ) {
    context.addIssue({
      code: "custom",
      message:
        "endpoint is declared only for openai_compatible; a built-in Pi provider uses its own",
      path: ["endpoint"],
    })
  }
}

/** Stored evidence only. New native plans cannot author this historical runtime. */
export const LegacyNativePiRunnerSchema = z
  .object({
    ...nativePiRunnerFields,
    profile: z.literal(PI_0_84_4_PROFILE_DESCRIPTOR.runnerProfile),
  })
  .strict()
  .readonly()
  .superRefine(validateNativePiProviderBinding)

/** Readable stored Pi profiles; parsing a historical profile grants no execution authority. */
export const NativePiRunnerSchema = z.union([
  z
    .object({
      ...nativePiRunnerFields,
      profile: z.literal(PI_1_3_0_PROFILE_DESCRIPTOR.runnerProfile),
    })
    .strict()
    .readonly()
    .superRefine(validateNativePiProviderBinding),
  z
    .object({
      ...nativePiRunnerFields,
      ...declaredModelField,
      profile: z.literal(PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile),
    })
    .strict()
    .readonly()
    .superRefine(validateNativePiProviderBinding),
])

const NativeAuthoringPiRunnerObjectSchema = z
  .object({
    ...nativePiRunnerFields,
    ...declaredModelField,
    profile: z.literal(PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile),
    provider: PiProviderIdSchema,
  })
  .strict()

/** Selected native runtime for every newly authored plan. */
export const NativeAuthoringPiRunnerSchema =
  NativeAuthoringPiRunnerObjectSchema.readonly().superRefine(validateNativePiProviderBinding)

export const NativeRunnerSchema = z.union([
  NativeDeterministicRunnerSchema,
  LegacyNativePiRunnerSchema,
  NativePiRunnerSchema,
  ClaudeAccountRunnerSchema,
])
export const NativeAuthoringRunnerSchema = z.union([
  NativeDeterministicRunnerSchema,
  NativeAuthoringPiRunnerSchema,
  ClaudeAccountRunnerSchema,
])
export const NativeVerifierSchema = z
  .object({
    executable,
    profile_identity_digest: DigestSchema,
    argv: argv,
    protocol: z.literal("json_stdio_v2"),
  })
  .strict()
  .readonly()
export const NativeResourcesSchema = z
  .object({
    workload_timeout_ms: z.number().int().positive().max(86400000),
    termination_grace_ms: z.number().int().min(0).max(10000),
    stdout_bytes: z.number().int().positive().max(67108864),
    stderr_bytes: z.number().int().positive().max(67108864),
  })
  .strict()
  .readonly()
