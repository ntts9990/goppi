import { isAbsolute } from "node:path"
import { z } from "zod"
import { DigestSchema } from "../../contracts/common.js"
import { HarnessPathSchema } from "../../contracts/harness-path.js"
import { isNativeEnvironmentName } from "../../runtime/native-contracts.js"
import { PI_THINKING_LEVELS } from "./pi-profile.js"
import {
  PI_0_84_4_PROFILE_DESCRIPTOR,
  PI_1_3_0_PROFILE_DESCRIPTOR,
  PI_1_5_0_PROFILE_DESCRIPTOR,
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
  model: z.enum(["glm-5.3-flash", "glm-5.3"]),
  thinking_level: z.enum(PI_THINKING_LEVELS).optional(),
  credential_environment_names: z.tuple([z.literal("ZAI_API_KEY")]).readonly(),
  pi_resources: z
    .object({ extension_entrypoints: z.array(HarnessPathSchema).max(256).readonly() })
    .strict()
    .readonly(),
  transport_wait_seconds: z.number().int().min(0).max(86400).optional(),
  max_consecutive_transport_failures: z.number().int().min(1).max(100).optional(),
  max_transport_failures: z.number().int().min(1).max(1000).optional(),
  transport_wait_total_seconds: z.number().int().min(0).max(604800).optional(),
}

/** Stored evidence only. New native plans cannot author this historical runtime. */
export const LegacyNativePiRunnerSchema = z
  .object({
    ...nativePiRunnerFields,
    profile: z.literal(PI_0_84_4_PROFILE_DESCRIPTOR.runnerProfile),
  })
  .strict()
  .readonly()

/** Readable stored Pi profiles; parsing a historical profile grants no execution authority. */
export const NativePiRunnerSchema = z.discriminatedUnion("profile", [
  z
    .object({
      ...nativePiRunnerFields,
      profile: z.literal(PI_1_3_0_PROFILE_DESCRIPTOR.runnerProfile),
    })
    .strict()
    .readonly(),
  z
    .object({
      ...nativePiRunnerFields,
      profile: z.literal(PI_1_5_0_PROFILE_DESCRIPTOR.runnerProfile),
    })
    .strict()
    .readonly(),
])

/** Selected native runtime for every newly authored plan. */
export const NativeAuthoringPiRunnerSchema = z
  .object({
    ...nativePiRunnerFields,
    profile: z.literal(PI_1_5_0_PROFILE_DESCRIPTOR.runnerProfile),
  })
  .strict()
  .readonly()

export const NativeRunnerSchema = z.union([
  NativeDeterministicRunnerSchema,
  LegacyNativePiRunnerSchema,
  NativePiRunnerSchema,
])
export const NativeAuthoringRunnerSchema = z.discriminatedUnion("profile", [
  NativeDeterministicRunnerSchema,
  NativeAuthoringPiRunnerSchema,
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
