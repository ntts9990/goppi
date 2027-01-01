import { type RefinementCtx, z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"

const COMMAND_RESULT_DOMAIN = "goppi:command-result:v1"

export const APPLICATION_COMMANDS = [
  "init",
  "doctor",
  "config",
  "evalset",
  "run",
  "measure",
  "gate",
  "propose",
  "report",
  "cycle",
  "baseline",
  "assessment",
  "external",
  "setup",
] as const

export const ApplicationCommandNameSchema = z.enum(APPLICATION_COMMANDS)
export type ApplicationCommandName = z.infer<typeof ApplicationCommandNameSchema>

export const EvalsetHelpTopicSchema = z.enum([
  "generate",
  "export-authoring",
  "verify-authoring-exchange",
  "export-assessment",
  "verify-assessment-exchange",
  "compare-assessments",
])
export type EvalsetHelpTopic = z.infer<typeof EvalsetHelpTopicSchema>

export function evalsetHelpTopic(input: unknown): EvalsetHelpTopic | undefined {
  const parsed = EvalsetHelpTopicSchema.safeParse(input)
  return parsed.success ? parsed.data : undefined
}

export const ApplicationHelpDataSchema = z
  .object({ help: z.literal(true), topic: EvalsetHelpTopicSchema.optional() })
  .strict()

const CommandHostSchema = z
  .object({
    kind: z.enum(["cli", "pi_extension"]),
    trusted: z.boolean(),
    has_ui: z.boolean(),
  })
  .strict()
  .readonly()

const CommandSystemSchema = z
  .object({
    cwd: z.string().trim().min(1),
    env: z.record(z.string(), z.string().optional()).readonly(),
    node_version: z.string().trim().min(1),
    platform: z.string().trim().min(1),
  })
  .strict()
  .readonly()

export const ApplicationCommandRequestSchema = z
  .object({
    schema: z.literal("goppi.command_request.v1"),
    command: ApplicationCommandNameSchema,
    args: z.array(z.string()).readonly(),
    format: z.enum(["json", "human"]),
    host: CommandHostSchema,
    system: CommandSystemSchema,
  })
  .strict()
  .readonly()

export const ApplicationCommandRequestV2Schema = ApplicationCommandRequestSchema.unwrap()
  .extend({
    schema: z.literal("goppi.command_request.v2"),
    format: z.literal("json"),
    host: z
      .object({
        kind: z.literal("mcp"),
        trusted: z.literal(true),
        has_ui: z.literal(false),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()

export const InternalApplicationCommandRequestSchema = z.union([
  ApplicationCommandRequestSchema,
  ApplicationCommandRequestV2Schema,
])

export type ApplicationCommandRequest = z.infer<typeof InternalApplicationCommandRequestSchema>

const ApplicationCommandResultPayloadObjectSchema = z
  .object({
    schema: z.literal("goppi.command_result.v1"),
    command: ApplicationCommandNameSchema,
    status: z.enum(["success", "setup_incomplete", "refused"]),
    code: z.enum([
      "COMMAND_COMPLETED",
      "COMMAND_FAILED",
      "COMMAND_HELP",
      "COMMAND_INPUT_INVALID",
      "ISOLATED_EXECUTION_UNAVAILABLE",
      "PROJECT_UNTRUSTED",
    ]),
    exit_code: z.union([z.literal(0), z.literal(2), z.literal(3)]),
    data: z.json(),
    human_review: z.literal("required"),
    merge_authorized: z.literal(false),
    revert_authorized: z.literal(false),
  })
  .strict()

export const ApplicationCommandResultPayloadSchema =
  ApplicationCommandResultPayloadObjectSchema.readonly().superRefine((result, context) => {
    refineCommandResultTuple(result, context)
  })

export const ApplicationCommandResultSchema = ApplicationCommandResultPayloadObjectSchema.extend({
  content_digest: DigestSchema,
})
  .strict()
  .readonly()
  .superRefine((result, context) => {
    if (
      refineCommandResultTuple(result, context) &&
      result.content_digest !== calculateApplicationCommandResultDigest(result)
    ) {
      context.addIssue({ code: "custom", message: "command result digest mismatch" })
    }
  })

export type ApplicationCommandResult = z.infer<typeof ApplicationCommandResultSchema>
export type ApplicationCommandResultPayload = z.infer<typeof ApplicationCommandResultPayloadSchema>

type CommandResultTuple = Pick<ApplicationCommandResultPayload, "status" | "code" | "exit_code">

function refineCommandResultTuple<Result extends CommandResultTuple>(
  result: Result,
  context: RefinementCtx<Result>,
): boolean {
  if (isValidCommandResultTuple(result)) {
    return true
  }
  context.addIssue({ code: "custom", message: "invalid command result tuple" })
  return false
}

function isValidCommandResultTuple(result: CommandResultTuple): boolean {
  switch (result.status) {
    case "success":
      return (
        result.exit_code === 0 &&
        (result.code === "COMMAND_COMPLETED" || result.code === "COMMAND_HELP")
      )
    case "setup_incomplete":
      return (
        result.exit_code === 2 &&
        (result.code === "COMMAND_COMPLETED" || result.code === "ISOLATED_EXECUTION_UNAVAILABLE")
      )
    case "refused":
      return (
        result.exit_code === 3 &&
        (result.code === "COMMAND_COMPLETED" ||
          result.code === "COMMAND_FAILED" ||
          result.code === "COMMAND_INPUT_INVALID" ||
          result.code === "PROJECT_UNTRUSTED")
      )
  }
}

export function sealApplicationCommandResult(input: unknown): ApplicationCommandResult {
  const payload = ApplicationCommandResultPayloadSchema.parse(input)
  return ApplicationCommandResultSchema.parse({
    ...payload,
    content_digest: calculateApplicationCommandResultDigest(payload),
  })
}

export function calculateApplicationCommandResultDigest(
  input: ApplicationCommandResult | ApplicationCommandResultPayload,
): string {
  const payload = "content_digest" in input ? withoutDigest(input) : input
  return calculateLengthPrefixedSha256([COMMAND_RESULT_DOMAIN, canonicalJson(payload)])
}

function withoutDigest(input: ApplicationCommandResult): ApplicationCommandResultPayload {
  const { content_digest: _digest, ...payload } = input
  return ApplicationCommandResultPayloadSchema.parse(payload)
}
