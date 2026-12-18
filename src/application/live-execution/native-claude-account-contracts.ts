import { isAbsolute } from "node:path"
import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { PiModelIdSchema } from "../../contracts/pi-provider.js"

/** Only the installed Claude CLI may open its account data. Goppi binds the directory path. */
export const CLAUDE_ACCOUNT_BINDING = "installed_claude_login_v1" as const
export const CLAUDE_ACCOUNT_RUNNER_PROFILE = "claude_code_2_1_341_native" as const
export const CLAUDE_ACCOUNT_CLI_VERSION = "2.1.341" as const

const runnerPayloadSchema = z
  .object({
    profile: z.literal(CLAUDE_ACCOUNT_RUNNER_PROFILE),
    executable: z
      .object({ path: z.string().refine(isAbsolute), content_digest: DigestSchema })
      .strict()
      .readonly(),
    cli_version: z.literal(CLAUDE_ACCOUNT_CLI_VERSION),
    model: PiModelIdSchema,
    config_directory: z.string().refine(isAbsolute),
    credential_binding: z.literal(CLAUDE_ACCOUNT_BINDING),
    ordinary_environment_names: z.array(z.literal("CI")).length(0).readonly(),
    credential_environment_names: z.tuple([]).readonly(),
    provider: z.never().optional(),
    endpoint: z.never().optional(),
    thinking_level: z.never().optional(),
    environment_tools: z.tuple([]).readonly(),
  })
  .strict()
  .readonly()

export const ClaudeAccountRunnerSchema = runnerPayloadSchema
  .unwrap()
  .extend({ profile_identity_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { profile_identity_digest: _digest, ...payload } = value
    if (value.profile_identity_digest !== accountRunnerDigest(payload))
      context.addIssue({
        code: "custom",
        path: ["profile_identity_digest"],
        message: "digest mismatch",
      })
  })

export type ClaudeAccountRunner = z.infer<typeof ClaudeAccountRunnerSchema>

export const ClaudeAccountProfileMaterialSchema = z
  .object({
    schema: z.literal("goppi.native_claude_account_profile.v1"),
    runner_profile_identity_digest: DigestSchema,
    executable: runnerPayloadSchema.unwrap().shape.executable,
    model: PiModelIdSchema,
    system_prompt_control: z
      .object({
        path: z.string().regex(/^\.goppi-runtime\/[a-f0-9]{64}\/system-prompt\.md$/),
        digest: DigestSchema,
        bytes: z.number().int().positive(),
      })
      .strict()
      .readonly(),
    launch_profile_identity_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    if (value.launch_profile_identity_digest !== value.runner_profile_identity_digest)
      context.addIssue({ code: "custom", message: "account profile identity mismatch" })
  })

export type ClaudeAccountProfileMaterial = z.infer<typeof ClaudeAccountProfileMaterialSchema>

export function claudeAccountProfileMaterial(
  runnerInput: ClaudeAccountRunner,
  control: ClaudeAccountProfileMaterial["system_prompt_control"],
): ClaudeAccountProfileMaterial {
  const runner = ClaudeAccountRunnerSchema.parse(runnerInput)
  return ClaudeAccountProfileMaterialSchema.parse({
    schema: "goppi.native_claude_account_profile.v1",
    runner_profile_identity_digest: runner.profile_identity_digest,
    executable: runner.executable,
    model: runner.model,
    system_prompt_control: control,
    launch_profile_identity_digest: runner.profile_identity_digest,
  })
}

export function createClaudeAccountRunner(input: {
  executable: Readonly<{ path: string; content_digest: string }>
  model: string
  configDirectory: string
}): ClaudeAccountRunner {
  const payload = runnerPayloadSchema.parse({
    profile: CLAUDE_ACCOUNT_RUNNER_PROFILE,
    executable: input.executable,
    cli_version: CLAUDE_ACCOUNT_CLI_VERSION,
    model: input.model,
    config_directory: input.configDirectory,
    credential_binding: CLAUDE_ACCOUNT_BINDING,
    ordinary_environment_names: [],
    credential_environment_names: [],
    environment_tools: [],
  })
  return ClaudeAccountRunnerSchema.parse({
    ...payload,
    profile_identity_digest: accountRunnerDigest(payload),
  })
}

function accountRunnerDigest(payload: unknown): string {
  return calculateLengthPrefixedSha256(["goppi:claude-account-runner:v1", canonicalJson(payload)])
}
