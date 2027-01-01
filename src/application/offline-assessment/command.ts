import { z } from "zod"

import { CaseInventoryAuthoringSpecSchema } from "../../case-inventory/contracts.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { readProjectFile } from "../../project/artifacts.js"
import type { ApplicationCommandRequest } from "../command-contracts.js"
import { ApplicationError } from "../errors.js"
import type { LocalCommandOutcome } from "../local-command.js"
import { parseRequiredOptions } from "../required-options.js"
import { createOfflineAssessmentCommandOutput } from "./command-output.js"
import { authorReviewedOfflineAssessmentFromComponents } from "./component-authoring.js"
import {
  gradeExternalPaired,
  inspectExternalPaired,
  sealExternalPaired,
  submitExternalPaired,
} from "./external-paired.js"
import {
  createReviewedOfflineAssessmentCommandOutput,
  type ReviewedOfflineAssessmentOperationOutcome,
} from "./reviewed-command-output.js"
import { exportReviewedAnswerAssessment } from "./reviewed-exchange-export.js"
import { verifyReviewedAnswerExchange } from "./reviewed-exchange-verify.js"
import {
  loadReviewedAssessmentReviewPacket,
  type PreparedReviewedOfflineAssessment,
  prepareReviewedOfflineAssessment,
  ReviewedPreparationDeclarationSchema,
  reviewPreparedOfflineAssessment,
} from "./reviewed-preparation.js"
import {
  assessReviewedOperatorAnswerSet,
  inspectStoredOperatorAnswerAssessment,
} from "./service.js"

const CASE_SPEC_MAX_BYTES = 8 * 1024 * 1024
const DECLARATION_MAX_BYTES = 64 * 1024
const ASSESSMENT_RESOURCES = Object.freeze({
  workload_timeout_ms: 30_000,
  termination_grace_ms: 1_000,
  stdout_bytes: 1024 * 1024,
  stderr_bytes: 1024 * 1024,
})
const UNKNOWN_PRODUCER_CLAIM = Object.freeze({ id: "unknown", version: "unverified" })
const PREPARE_REVIEW_SCOPE = Object.freeze([
  "instructions_and_private_material",
  "controls",
  "verifier_source",
  "source_claims",
  "source_and_mapping",
  "resources",
  "producer_claim",
  "verifier_reference",
  "control_references",
  "trusted_local_verifier_filesystem_and_network_access",
] as const)
const REQUIRED_ANSWER_REVIEW_SCOPE = Object.freeze([
  "source_and_mapping",
  "resources",
  "producer_claim",
  "verifier_reference",
  "control_references",
  "trusted_local_verifier_filesystem_and_network_access",
] as const)

export const AssessmentPreparationCommandOutputSchema = z
  .object({
    schema: z.literal("goppi.reviewed_answer_assessment_preparation_command.v1"),
    action: z.literal("prepare"),
    state: z.literal("pending_human_review"),
    assessment_id: z.string(),
    worksheet_path: z.string(),
    declaration_template_path: z.string(),
    inventory_id: z.string(),
    ready_for_assessment: z.literal(false),
    assessment_started: z.literal(false),
    verifier_process_starts: z.literal(0),
    model_or_provider_calls: z.literal(0),
    producer_claim: z
      .object({ id: z.literal("unknown"), version: z.literal("unverified") })
      .strict(),
    review_scope: z.array(z.enum(PREPARE_REVIEW_SCOPE)).length(PREPARE_REVIEW_SCOPE.length),
    review_material_command: z.string(),
    next_command: z.string(),
  })
  .strict()
  .readonly()

export const AssessmentAuthoringCommandOutputSchema = z
  .object({
    schema: z.literal("goppi.reviewed_answer_assessment_authoring_command.v1"),
    action: z.literal("author"),
    state: z.literal("pending_human_review"),
    assessment_id: z.string(),
    inventory_id: z.string(),
    case_spec_path: z.string(),
    worksheet_path: z.string(),
    declaration_template_path: z.string(),
    ready_for_assessment: z.literal(false),
    assessment_started: z.literal(false),
    verifier_process_starts: z.literal(0),
    model_or_provider_calls: z.literal(0),
    producer_claim: z
      .object({ id: z.literal("unknown"), version: z.literal("unverified") })
      .strict(),
    next_action: z.literal("human_private_review_out_of_band"),
  })
  .strict()
  .readonly()

export const AssessmentReviewCommandOutputSchema = z
  .object({
    schema: z.literal("goppi.reviewed_answer_assessment_review_command.v1"),
    action: z.literal("review"),
    state: z.literal("ready_for_assessment"),
    assessment_id: z.string(),
    ready_for_assessment: z.literal(true),
    assessment_started: z.literal(false),
    verifier_process_starts: z.literal(0),
    model_or_provider_calls: z.literal(0),
    review_authority: z.literal("operator_declaration_unverified_identity"),
    reviewer_id: z.string(),
    reviewed_at: z.string().datetime(),
    case_review: z
      .object({
        reused: z.boolean(),
        reviewer_id: z.string(),
        decided_at: z.string().datetime(),
        identity_authenticated: z.literal(false),
      })
      .strict()
      .readonly(),
    subject_answer_seen_before_decision: z.literal(true),
    external_exposure: z.enum(["none_known", "known", "unknown"]),
    review_scope: z
      .array(z.enum(PREPARE_REVIEW_SCOPE))
      .min(REQUIRED_ANSWER_REVIEW_SCOPE.length)
      .max(PREPARE_REVIEW_SCOPE.length)
      .readonly()
      .superRefine((scope, context) => {
        if (
          new Set(scope).size !== scope.length ||
          REQUIRED_ANSWER_REVIEW_SCOPE.some((required) => !scope.includes(required))
        )
          context.addIssue({ code: "custom", message: "answer review scope is incomplete" })
      }),
    next_command: z.string(),
  })
  .strict()
  .readonly()

const AssessmentReviewPacketOutputSchema = z
  .object({
    schema: z.literal("goppi.reviewed_assessment_review_packet.v1"),
    privacy: z.literal("private_human_review_only"),
    assessment_id: z.string(),
    worksheet: z.object({ path: z.string(), content_digest: z.string() }).strict().readonly(),
    case_source: z
      .object({
        inventory_id: z.string(),
        inventory_digest: z.string(),
        private_closure_tag: z.string(),
      })
      .strict()
      .readonly(),
    existing_case_review: z
      .object({
        reviewer_id: z.string(),
        decided_at: z.string().datetime(),
        review_receipt_tag: z.string(),
        subject_answer_seen_before_decision: z.boolean(),
        external_exposure: z.enum(["none_known", "known", "unknown"]),
        identity_authenticated: z.literal(false),
      })
      .strict()
      .readonly()
      .nullable(),
    case: z
      .object({
        case_id: z.string(),
        instruction: z.string(),
        private_material: z.string(),
        source: z
          .object({
            kind: z.enum(["git_pr", "manual", "synthetic"]),
            reference: z.string(),
            claim_digest: z.string(),
          })
          .strict()
          .readonly(),
        controls: z
          .array(
            z
              .object({
                control_id: z.string(),
                assistant_output: z.string(),
                assistant_output_utf8_base64: z.string(),
                expected_binary: z.boolean(),
                output_digest: z.string(),
              })
              .strict()
              .readonly(),
          )
          .readonly(),
      })
      .strict()
      .readonly(),
    verifier: z
      .object({
        verifier_id: z.string(),
        outcome: z.enum(["binary", "scalar"]),
        protocol: z.literal("json_stdio_assessment_v1"),
        verifier_body: z.string(),
        source_digest: z.string(),
        profile_identity_digest: z.string(),
        verifier_identity_digest: z.string(),
      })
      .strict()
      .readonly(),
    selected_final_answer: z
      .object({
        source_path: z.string(),
        raw_bytes_base64: z.string(),
        text: z.string(),
        raw_sha256: z.string(),
        source_byte_length: z.number().int().nonnegative(),
        decoded_string_identity: z.string(),
        decode_profile: z.literal("utf8_strict_v1"),
        private_capture_digest: z.string(),
      })
      .strict()
      .readonly(),
    resources: z
      .object({
        workload_timeout_ms: z.number().int().positive(),
        termination_grace_ms: z.number().int().positive(),
        stdout_bytes: z.number().int().positive(),
        stderr_bytes: z.number().int().positive(),
      })
      .strict()
      .readonly(),
    producer_claim: z.object({ id: z.string(), version: z.string() }).strict().readonly(),
  })
  .strict()
  .readonly()

export const AssessmentReviewMaterialCommandOutputSchema = z
  .object({
    schema: z.literal("goppi.reviewed_answer_assessment_review_material_command.v1"),
    action: z.literal("review_material"),
    review_material: AssessmentReviewPacketOutputSchema,
  })
  .strict()
  .readonly()

export type AssessmentReviewMaterialCommandOutput = z.infer<
  typeof AssessmentReviewMaterialCommandOutputSchema
>

export function parseAssessmentReviewMaterialCommandOutput(
  input: unknown,
): AssessmentReviewMaterialCommandOutput {
  return AssessmentReviewMaterialCommandOutputSchema.parse(input)
}

export type AssessmentCommandOptions = Readonly<{
  signal?: AbortSignal
  /** The configured Docker CLI. Only the grading of a `repo_head` case uses Docker. */
  dockerExecutable?: string
}>

export async function executeAssessmentCommand(
  request: ApplicationCommandRequest,
  options: AssessmentCommandOptions = {},
): Promise<LocalCommandOutcome> {
  switch (request.args[0]) {
    case "paired-seal": {
      if (request.host.kind !== "cli") return invalidInput("paired assessment host")
      const options = assessmentOptions(request.args, "paired-seal", ["--spec"])
      return success(
        await sealExternalPaired(request.system.cwd, requiredOption(options, "--spec")),
      )
    }
    case "paired-submit": {
      if (request.host.kind !== "cli") return invalidInput("paired assessment host")
      // `--bundle` goes with a `repo_head` artifact only, so it is the one optional option.
      const bundle = request.args.filter((value) => value === "--bundle").length === 1
      const options = assessmentOptions(request.args, "paired-submit", [
        "--assessment",
        "--case",
        "--arm",
        "--repeat",
        "--input",
        ...(bundle ? ["--bundle"] : []),
      ])
      const arm = requiredOption(options, "--arm")
      if (arm !== "baseline" && arm !== "candidate") return invalidInput("--arm value")
      const repeatText = requiredOption(options, "--repeat")
      if (!/^(0|[1-9][0-9]*)$/u.test(repeatText)) return invalidInput("--repeat value")
      return success(
        await submitExternalPaired({
          root: request.system.cwd,
          planId: requiredOption(options, "--assessment"),
          caseId: requiredOption(options, "--case"),
          arm,
          repeat: Number(repeatText),
          inputPath: requiredOption(options, "--input"),
          ...(bundle ? { bundlePath: requiredOption(options, "--bundle") } : {}),
        }),
      )
    }
    case "paired-grade": {
      if (request.host.kind !== "cli") return invalidInput("paired assessment host")
      const parsed = assessmentOptions(request.args, "paired-grade", ["--assessment"])
      return success(
        await gradeExternalPaired(
          request.system.cwd,
          requiredOption(parsed, "--assessment"),
          options,
        ),
      )
    }
    case "paired-show": {
      if (request.host.kind !== "cli") return invalidInput("paired assessment host")
      const options = assessmentOptions(request.args, "paired-show", ["--assessment"])
      return success(
        await inspectExternalPaired(request.system.cwd, requiredOption(options, "--assessment")),
      )
    }
    case "author":
      return authorCommand(request)
    case "prepare":
      return prepareCommand(request)
    case "review":
      return reviewCommand(request)
    case "review-material":
      return reviewMaterialCommand(request)
    case "execute":
      return executeCommand(request, options)
    case "show":
      return showCommand(request)
    case "export":
      return exportCommand(request)
    case "verify-exchange":
      return verifyExchangeCommand(request)
    default:
      return invalidInput("assessment action")
  }
}

async function authorCommand(request: ApplicationCommandRequest): Promise<LocalCommandOutcome> {
  const options = assessmentAuthorOptions(request.args)
  const authored = await authorReviewedOfflineAssessmentFromComponents({
    projectRoot: request.system.cwd,
    assessmentId: requiredOption(options, "--assessment"),
    instructionPath: requiredOption(options, "--instruction"),
    privateMaterialPath: requiredOption(options, "--private-material"),
    verifierPath: requiredOption(options, "--verifier"),
    positiveControlPath: requiredOption(options, "--control-pass"),
    negativeControlPath: requiredOption(options, "--control-fail"),
    finalAnswerPath: requiredOption(options, "--answer"),
    resources: ASSESSMENT_RESOURCES,
    producerClaim: UNKNOWN_PRODUCER_CLAIM,
    family: options.get("--family"),
    sourceKind: options.get("--source-kind"),
    sourceReference: options.get("--source-reference"),
  })
  return success(
    AssessmentAuthoringCommandOutputSchema.parse({
      schema: "goppi.reviewed_answer_assessment_authoring_command.v1",
      action: "author",
      state: "pending_human_review",
      ...pendingAssessmentOutputFields(authored.prepared),
      case_spec_path: authored.caseSpecPath,
      next_action: "human_private_review_out_of_band",
    }),
  )
}

async function prepareCommand(request: ApplicationCommandRequest): Promise<LocalCommandOutcome> {
  const options = assessmentOptions(request.args, "prepare", [
    "--case-spec",
    "--answer",
    "--assessment",
  ])
  const caseSpec = await readCaseSpec(request.system.cwd, requiredOption(options, "--case-spec"))
  const assessmentId = requiredOption(options, "--assessment")
  const prepared = await prepareReviewedOfflineAssessment({
    projectRoot: request.system.cwd,
    assessmentId,
    caseSpec,
    finalAnswerPath: requiredOption(options, "--answer"),
    resources: ASSESSMENT_RESOURCES,
    producerClaim: UNKNOWN_PRODUCER_CLAIM,
  })
  return success(
    AssessmentPreparationCommandOutputSchema.parse({
      schema: "goppi.reviewed_answer_assessment_preparation_command.v1",
      action: "prepare",
      state: "pending_human_review",
      ...pendingAssessmentOutputFields(prepared),
      review_scope: PREPARE_REVIEW_SCOPE,
      review_material_command: `goppi assessment review-material --assessment ${assessmentId} --include-private --human`,
      next_command: `goppi assessment review-material --assessment ${assessmentId} --include-private --human`,
    }),
  )
}

function pendingAssessmentOutputFields(prepared: PreparedReviewedOfflineAssessment) {
  return {
    assessment_id: prepared.assessment_id,
    worksheet_path: prepared.worksheet_path,
    declaration_template_path: prepared.declaration_template_path,
    inventory_id: prepared.inventory_id,
    ready_for_assessment: prepared.ready_for_assessment,
    assessment_started: prepared.assessment_started,
    verifier_process_starts: 0,
    model_or_provider_calls: 0,
    producer_claim: UNKNOWN_PRODUCER_CLAIM,
  } as const
}

async function reviewCommand(request: ApplicationCommandRequest): Promise<LocalCommandOutcome> {
  const options = assessmentOptions(request.args, "review", ["--assessment", "--declaration"])
  const assessmentId = requiredOption(options, "--assessment")
  const declaration = await readCanonicalDeclaration(
    request.system.cwd,
    requiredOption(options, "--declaration"),
  )
  const reviewed = await reviewPreparedOfflineAssessment({
    projectRoot: request.system.cwd,
    assessmentId,
    declaration,
  })
  return success(
    AssessmentReviewCommandOutputSchema.parse({
      schema: "goppi.reviewed_answer_assessment_review_command.v1",
      action: "review",
      state: "ready_for_assessment",
      assessment_id: reviewed.assessment_id,
      ready_for_assessment: reviewed.ready_for_assessment,
      assessment_started: reviewed.assessment_started,
      verifier_process_starts: 0,
      model_or_provider_calls: 0,
      review_authority: "operator_declaration_unverified_identity",
      reviewer_id: declaration.reviewer_id,
      reviewed_at: declaration.reviewed_at,
      case_review: reviewed.case_review,
      subject_answer_seen_before_decision: declaration.subject_answer_seen_before_decision,
      external_exposure: declaration.external_exposure,
      review_scope: explicitReviewScope(declaration),
      next_command: `goppi assessment execute --assessment ${assessmentId}`,
    }),
  )
}

async function reviewMaterialCommand(
  request: ApplicationCommandRequest,
): Promise<LocalCommandOutcome> {
  const options = assessmentOptions(request.args, "review-material", ["--assessment"], true)
  if (request.host.kind !== "cli" || request.format !== "human")
    return invalidInput("review material output mode")
  const packet = await loadReviewedAssessmentReviewPacket({
    projectRoot: request.system.cwd,
    assessmentId: requiredOption(options, "--assessment"),
  })
  return success(
    AssessmentReviewMaterialCommandOutputSchema.parse({
      schema: "goppi.reviewed_answer_assessment_review_material_command.v1",
      action: "review_material",
      review_material: packet,
    }),
  )
}

async function executeCommand(
  request: ApplicationCommandRequest,
  options: AssessmentCommandOptions,
): Promise<LocalCommandOutcome> {
  const parsed = assessmentOptions(request.args, "execute", ["--assessment"])
  const outcome = await assessReviewedOperatorAnswerSet({
    projectRoot: request.system.cwd,
    assessmentId: requiredOption(parsed, "--assessment"),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  return assessmentOutcome(outcome)
}

async function showCommand(request: ApplicationCommandRequest): Promise<LocalCommandOutcome> {
  const options = assessmentOptions(request.args, "show", ["--assessment"])
  const stored = await inspectStoredOperatorAnswerAssessment({
    projectRoot: request.system.cwd,
    assessmentId: requiredOption(options, "--assessment"),
  })
  return success(
    stored.kind === "reviewed"
      ? createReviewedOfflineAssessmentCommandOutput(stored.outcome)
      : createOfflineAssessmentCommandOutput(stored.outcome),
  )
}

async function exportCommand(request: ApplicationCommandRequest): Promise<LocalCommandOutcome> {
  if (request.host.kind !== "cli") return invalidInput("assessment export host")
  const options = assessmentOptions(request.args, "export", [
    "--assessment",
    "--output",
    "--source-salt-output",
  ])
  return success(
    await exportReviewedAnswerAssessment({
      projectRoot: request.system.cwd,
      assessmentId: requiredOption(options, "--assessment"),
      outputRoot: requiredOption(options, "--output"),
      sourceSaltOutput: requiredOption(options, "--source-salt-output"),
    }),
  )
}

async function verifyExchangeCommand(
  request: ApplicationCommandRequest,
): Promise<LocalCommandOutcome> {
  if (request.host.kind !== "cli") return invalidInput("assessment verify-exchange host")
  const supplied = request.args.slice(1)
  const optional = ["--source", "--source-salt"].filter(
    (flag) => supplied.filter((value, index) => index % 2 === 0 && value === flag).length === 1,
  )
  const options = assessmentOptions(request.args, "verify-exchange", ["--input", ...optional])
  return success(
    await verifyReviewedAnswerExchange({
      inputRoot: requiredOption(options, "--input"),
      ...(optional.includes("--source") ? { sourcePath: requiredOption(options, "--source") } : {}),
      ...(optional.includes("--source-salt")
        ? { sourceSaltPath: requiredOption(options, "--source-salt") }
        : {}),
    }),
  )
}

function explicitReviewScope(declaration: z.infer<typeof ReviewedPreparationDeclarationSchema>) {
  const declared = {
    instructions_and_private_material: declaration.instructions_and_private_material_reviewed,
    controls: declaration.controls_reviewed,
    verifier_source: declaration.verifier_source_reviewed,
    source_claims: declaration.source_claims_reviewed,
    source_and_mapping: declaration.source_and_mapping_reviewed,
    resources: declaration.resources_reviewed,
    producer_claim: declaration.producer_claim_reviewed,
    verifier_reference: declaration.verifier_reference_reviewed,
    control_references: declaration.control_references_reviewed,
    trusted_local_verifier_filesystem_and_network_access:
      declaration.trusted_local_verifier_filesystem_and_network_access_acknowledged,
  } satisfies Record<(typeof PREPARE_REVIEW_SCOPE)[number], boolean>
  return PREPARE_REVIEW_SCOPE.filter((scope) => declared[scope])
}

function assessmentOutcome(
  outcome: ReviewedOfflineAssessmentOperationOutcome,
): LocalCommandOutcome {
  const output = createReviewedOfflineAssessmentCommandOutput(outcome)
  switch (outcome.assessment.terminal_status) {
    case "complete":
      return success(output)
    case "blocked_controls":
      return { status: "refused", code: "COMMAND_COMPLETED", exit_code: 3, data: output }
    case "partial_operational":
      return { status: "refused", code: "COMMAND_FAILED", exit_code: 3, data: output }
    case null:
      return invalidInput("terminal assessment state")
  }
}

async function readCaseSpec(projectRoot: string, path: string): Promise<unknown> {
  let text: string
  let value: unknown
  try {
    text = await readProjectFile(projectRoot, path, { maxBytes: CASE_SPEC_MAX_BYTES })
    value = JSON.parse(text)
  } catch (cause) {
    if (cause instanceof SyntaxError) return invalidInput("case spec JSON")
    throw cause
  }
  const parsed = CaseInventoryAuthoringSpecSchema.parse(value)
  if (text !== `${canonicalJson(parsed)}\n`) return invalidInput("canonical case spec bytes")
  return parsed
}

async function readCanonicalDeclaration(projectRoot: string, path: string) {
  let text: string
  let value: unknown
  try {
    text = await readProjectFile(projectRoot, path, { maxBytes: DECLARATION_MAX_BYTES })
    value = JSON.parse(text)
  } catch (cause) {
    if (cause instanceof SyntaxError) return invalidInput("declaration JSON")
    throw cause
  }
  const declaration = ReviewedPreparationDeclarationSchema.parse(value)
  if (text !== `${canonicalJson(declaration)}\n`) return invalidInput("canonical declaration bytes")
  return declaration
}

function assessmentOptions(
  args: readonly string[],
  action: string,
  required: readonly string[],
  includePrivate = false,
): ReadonlyMap<string, string> {
  if (args[0] !== action) return invalidInput("assessment action")
  const entries = args.slice(1)
  const privateFlags = entries.filter((value) => value === "--include-private")
  if (privateFlags.length !== (includePrivate ? 1 : 0))
    return invalidInput("assessment command arguments")
  try {
    return parseRequiredOptions(
      entries.filter((value) => value !== "--include-private"),
      required,
      "assessment",
    )
  } catch (cause) {
    if (cause instanceof ApplicationError && cause.code === "CLI_USAGE_INVALID")
      return invalidInput("assessment command arguments")
    throw cause
  }
}

function assessmentAuthorOptions(args: readonly string[]): ReadonlyMap<string, string> {
  const required = [
    "--assessment",
    "--instruction",
    "--private-material",
    "--verifier",
    "--control-pass",
    "--control-fail",
    "--answer",
  ] as const
  const optional = ["--family", "--source-kind", "--source-reference"] as const
  if (args[0] !== "author") return invalidInput("assessment author arguments")
  const supplied = args.filter((_, index) => index > 0 && index % 2 === 1)
  const suppliedOptional = optional.filter((flag) => supplied.includes(flag))
  try {
    const parsed = parseRequiredOptions(
      args.slice(1),
      [...required, ...suppliedOptional],
      "assessment author",
    )
    const sourceKind = parsed.get("--source-kind") ?? "manual"
    if (
      (sourceKind !== "manual" && sourceKind !== "synthetic" && sourceKind !== "git_pr") ||
      (sourceKind !== "manual" && parsed.get("--source-reference") === undefined)
    )
      return invalidInput("assessment author --source-kind/--source-reference")
    return parsed
  } catch (cause) {
    if (cause instanceof ApplicationError && cause.code === "CLI_USAGE_INVALID")
      return invalidInput("assessment author arguments")
    throw cause
  }
}

function requiredOption(options: ReadonlyMap<string, string>, name: string): string {
  return options.get(name) ?? invalidInput(`${name} value`)
}

function invalidInput(detail: string): never {
  throw new z.ZodError([{ code: "custom", path: [], message: `invalid ${detail}`, input: detail }])
}

function success(data: unknown): LocalCommandOutcome {
  return {
    status: "success",
    code: "COMMAND_COMPLETED",
    exit_code: 0,
    data: z.json().parse(data),
  }
}
