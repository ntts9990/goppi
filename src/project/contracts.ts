import { isAbsolute } from "node:path"

import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import { ProjectError } from "./errors.js"

/** The largest file one `readProjectFile` call reads, whatever `maxBytes` its caller asks for. */
export const PROJECT_FILE_READ_MAX_BYTES = 64 * 1024 * 1024

const PROJECT_CONFIG_DIGEST_DOMAIN = "goppi:project-config-digest:v1"
const SHELL_EXECUTABLES = new Set([
  "ash",
  "bash",
  "cmd",
  "csh",
  "dash",
  "fish",
  "ksh",
  "powershell",
  "pwsh",
  "sh",
  "tcsh",
  "wsl",
  "zsh",
])
const SHELL_EXECUTABLE_EXTENSION = /\.(?:exe|com|cmd|bat|ps1)$/
const SHELL_SYNTAX = /[;&|`$<>]/
const SECRET_NAME = /(?:api[_-]?key|token|secret|password|credential|private[_-]?key)/i

export const RelativeProjectPathSchema = z
  .string()
  .trim()
  .min(1)
  .superRefine((path, context) => {
    const segments = path.replaceAll("\\", "/").split("/")
    if (
      isAbsolute(path) ||
      path.includes("\\") ||
      segments.includes("..") ||
      segments.includes(".")
    ) {
      context.addIssue({ code: "custom", message: "path must remain relative to the project" })
    }
  })

export const EnvironmentNameSchema = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]*$/)
  .refine((name) => !SECRET_NAME.test(name), "secret-looking environment names are prohibited")

export const CommandSpecSchema = z
  .object({
    schema: z.literal("goppi.runner_command.v1"),
    executable: z.string().trim().min(1),
    argv: z.array(z.string()).readonly(),
  })
  .strict()
  .readonly()
  .superRefine(validateCommandSpec)

export const VerifierCommandSpecSchema = CommandSpecSchema.unwrap()
  .extend({
    schema: z.literal("goppi.verifier_command.v1"),
    protocol: z.literal("json_stdio_v1"),
  })
  .strict()
  .readonly()
  .superRefine(validateCommandSpec)

export const BudgetLimitSchema = z
  .object({
    max_rollouts: z.number().int().positive(),
    max_tokens: z.number().int().positive(),
    max_cost_usd: z.number().positive(),
    timeout_ms: z.number().int().positive(),
  })
  .strict()
  .readonly()

export const ThreeLevelBudgetSchema = z
  .object({ case: BudgetLimitSchema, stage: BudgetLimitSchema, run: BudgetLimitSchema })
  .strict()
  .readonly()
  .superRefine((budgets, context) => {
    const keys = ["max_rollouts", "max_tokens", "max_cost_usd", "timeout_ms"] as const
    for (const key of keys) {
      if (budgets.case[key] > budgets.stage[key] || budgets.stage[key] > budgets.run[key]) {
        context.addIssue({
          code: "custom",
          message: `${key} must increase from case to stage to run`,
        })
      }
    }
  })

export const ProposalProviderSchema = z.discriminatedUnion("kind", [
  z
    .object({
      schema: z.literal("goppi.proposal_provider.v1"),
      kind: z.literal("deterministic"),
      enabled: z.literal(true),
    })
    .strict()
    .readonly(),
  z
    .object({
      schema: z.literal("goppi.proposal_provider.v1"),
      kind: z.literal("import"),
      enabled: z.literal(true),
      artifact_path: RelativeProjectPathSchema,
    })
    .strict()
    .readonly(),
  z
    .object({
      schema: z.literal("goppi.proposal_provider.v1"),
      kind: z.literal("llm"),
      enabled: z.literal(false),
      provider_name: z.string().min(1),
    })
    .strict()
    .readonly(),
])

export const ProjectConfigPayloadSchema = z
  .object({
    schema: z.literal("goppi.project_config.v1"),
    project_id: z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/),
    target_root: RelativeProjectPathSchema,
    environment_allowlist: z.array(EnvironmentNameSchema).readonly(),
    runner: CommandSpecSchema,
    verifier: VerifierCommandSpecSchema,
    budgets: ThreeLevelBudgetSchema,
    proposal_provider: ProposalProviderSchema,
  })
  .strict()
  .readonly()
  .superRefine((config, context) => {
    if (new Set(config.environment_allowlist).size !== config.environment_allowlist.length) {
      context.addIssue({ code: "custom", message: "environment allowlist must be unique" })
    }
  })

export type ProjectConfig = z.infer<typeof ProjectConfigSchema>

export type ProjectConfigPayload = z.infer<typeof ProjectConfigPayloadSchema>

export const ProjectConfigSchema = ProjectConfigPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((config, context) => {
    const { content_digest: _contentDigest, ...payload } = config
    if (calculateProjectConfigDigest(payload) !== config.content_digest) {
      context.addIssue({
        code: "custom",
        message: "project config digest mismatch",
        path: ["content_digest"],
      })
    }
  })

export function sealProjectConfig(input: unknown): ProjectConfig {
  const payload = ProjectConfigPayloadSchema.parse(input)
  return ProjectConfigSchema.parse({
    ...payload,
    content_digest: calculateProjectConfigDigest(payload),
  })
}

export type MigrationCheck =
  | Readonly<{ readonly kind: "up_to_date"; readonly schema: "goppi.project_config.v1" }>
  | Readonly<{
      readonly kind: "migration_required"
      readonly from_schema: string
      readonly target_schema: "goppi.project_config.v1"
      readonly automatic: false
    }>

export function checkProjectConfigMigration(input: unknown): MigrationCheck {
  const header = z.object({ schema: z.string() }).passthrough().safeParse(input)
  if (!header.success) {
    throw new ProjectError(
      "PROJECT_CONFIG_INVALID",
      { reason: "schema_missing" },
      { cause: header.error },
    )
  }
  if (header.data.schema !== "goppi.project_config.v1") {
    return {
      kind: "migration_required",
      from_schema: header.data.schema,
      target_schema: "goppi.project_config.v1",
      automatic: false,
    }
  }
  const parsed = ProjectConfigSchema.safeParse(input)
  if (!parsed.success) {
    throw new ProjectError(
      "PROJECT_CONFIG_INVALID",
      { reason: "v1_invalid" },
      { cause: parsed.error },
    )
  }
  return { kind: "up_to_date", schema: parsed.data.schema }
}

function calculateProjectConfigDigest(payload: ProjectConfigPayload): string {
  return calculateLengthPrefixedSha256([PROJECT_CONFIG_DIGEST_DOMAIN, canonicalJson(payload)])
}

function validateCommandSpec(
  command: Readonly<{ readonly executable: string; readonly argv: readonly string[] }>,
  context: z.core.$RefinementCtx,
): void {
  const executableName = (
    command.executable.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase() ?? ""
  ).replace(SHELL_EXECUTABLE_EXTENSION, "")
  if (SHELL_EXECUTABLES.has(executableName) || SHELL_SYNTAX.test(command.executable)) {
    context.addIssue({ code: "custom", message: "shell executables and syntax are prohibited" })
  }
  if (command.argv.some((argument) => SHELL_SYNTAX.test(argument))) {
    context.addIssue({ code: "custom", message: "shell syntax is prohibited in argv" })
  }
}
