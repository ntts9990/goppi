import { isAbsolute } from "node:path"
import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { PiModelIdSchema, ProviderCredentialEnvNameSchema } from "../../contracts/pi-provider.js"
import { CLAUDE_CODE_NATIVE_PROFILE } from "../../runner/claude-agent-runner.js"
import {
  type ClaudeCodeNativeVersion,
  ClaudeCodeVersionSchema,
} from "../../runner/claude-code-native-versions.js"

/** The plan names the variable that holds the key. Only the Claude process receives the value. */
export const CLAUDE_API_KEY_BINDING = "api_key_environment_v1" as const
/** What 0.0.5 sealed. Its records stay readable, but no new run starts with a claude.ai login. */
export const CLAUDE_ACCOUNT_BINDING = "installed_claude_login_v1" as const
export const CLAUDE_ACCOUNT_RUNNER_PROFILE = CLAUDE_CODE_NATIVE_PROFILE

const runnerFields = {
  profile: z.literal(CLAUDE_ACCOUNT_RUNNER_PROFILE),
  executable: z
    .object({ path: z.string().refine(isAbsolute), content_digest: DigestSchema })
    .strict()
    .readonly(),
  /** The version the plan binds. Any version is readable; `verifyClaudeAccountPreflight` admits. */
  cli_version: ClaudeCodeVersionSchema,
  model: PiModelIdSchema,
  ordinary_environment_names: z.array(z.literal("CI")).length(0).readonly(),
  provider: z.never().optional(),
  endpoint: z.never().optional(),
  thinking_level: z.never().optional(),
  environment_tools: z.tuple([]).readonly(),
  profile_identity_digest: DigestSchema,
} as const

const ClaudeApiKeyRunnerSchema = z
  .object({
    ...runnerFields,
    credential_binding: z.literal(CLAUDE_API_KEY_BINDING),
    credential_environment_names: z.tuple([ProviderCredentialEnvNameSchema]).readonly(),
  })
  .strict()
  .readonly()
  .superRefine(checkRunnerDigest)

const ClaudeLoginRunnerSchema = z
  .object({
    ...runnerFields,
    config_directory: z.string().refine(isAbsolute),
    credential_binding: z.literal(CLAUDE_ACCOUNT_BINDING),
    credential_environment_names: z.tuple([]).readonly(),
  })
  .strict()
  .readonly()
  .superRefine(checkRunnerDigest)

export const ClaudeAccountRunnerSchema = z.union([
  ClaudeApiKeyRunnerSchema,
  ClaudeLoginRunnerSchema,
])

export type ClaudeAccountRunner = z.infer<typeof ClaudeAccountRunnerSchema>
export type ClaudeApiKeyRunner = z.infer<typeof ClaudeApiKeyRunnerSchema>

export const ClaudeAccountProfileMaterialSchema = z
  .object({
    schema: z.literal("goppi.native_claude_account_profile.v1"),
    runner_profile_identity_digest: DigestSchema,
    executable: runnerFields.executable,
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
  cliVersion: ClaudeCodeNativeVersion
  model: string
  credentialEnvName: string
}): ClaudeApiKeyRunner {
  const payload = {
    profile: CLAUDE_ACCOUNT_RUNNER_PROFILE,
    executable: input.executable,
    cli_version: input.cliVersion,
    model: input.model,
    credential_binding: CLAUDE_API_KEY_BINDING,
    ordinary_environment_names: [],
    credential_environment_names: [input.credentialEnvName],
    environment_tools: [],
  }
  return ClaudeApiKeyRunnerSchema.parse({
    ...payload,
    profile_identity_digest: accountRunnerDigest(payload),
  })
}

function checkRunnerDigest(
  value: Readonly<{ profile_identity_digest: string }>,
  context: z.RefinementCtx,
): void {
  const { profile_identity_digest: digest, ...payload } = value
  if (digest !== accountRunnerDigest(payload))
    context.addIssue({
      code: "custom",
      path: ["profile_identity_digest"],
      message: "digest mismatch",
    })
}

function accountRunnerDigest(payload: unknown): string {
  return calculateLengthPrefixedSha256(["goppi:claude-account-runner:v1", canonicalJson(payload)])
}
