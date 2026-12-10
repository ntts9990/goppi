import { createHash } from "node:crypto"
import { mkdir, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path"

import { z } from "zod"
import { ExternalVerifierOutcomeSchema, VerifierEvidenceBundleSchema } from "../../binding/types.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import {
  writeImmutableProjectBatch,
  writeImmutableProjectJson,
} from "../../project/immutable-artifacts.js"
import { NativeProcessReceiptSchema } from "../../runtime/native-contracts.js"
import { loadLocalIntegrityKey } from "../live-execution/integrity-key.js"
import { readBaselineObservation } from "../observations/store.js"
import {
  AnyBaselineDiscoveryResultSchema,
  type BaselineDiscoveryPlan,
  type BaselineDiscoveryPreparation,
  type BaselineDiscoveryResult,
  BaselineDiscoveryResultSchema,
} from "./contracts.js"
import { BaselineCaseExchangeError } from "./errors.js"
import {
  BASELINE_CASE_EXCHANGE_V1_FORMAT_SCOPE,
  BASELINE_CASE_EXCHANGE_V1_MANIFEST_DOMAIN,
  BASELINE_CASE_EXCHANGE_V1_MANIFEST_SCHEMA,
  type BaselineCaseExchangeManifest,
  BaselineCaseExchangeManifestSchema,
  type BaselineCaseExchangeManifestV2,
} from "./export-manifest-contract.js"
import {
  classifyBaselineOutcome,
  countBaselineRows,
  projectBaselineAnswer,
  projectBaselineAttempt,
} from "./export-row-projection.js"
import { inspectBaselineDiscovery } from "./service.js"
import { createBaselineDiscoveryStore } from "./store.js"

export { BaselineCaseExchangeError, type BaselineCaseExchangeErrorCode } from "./errors.js"
export {
  type BaselineCaseExchangeManifest,
  BaselineCaseExchangeManifestSchema,
} from "./export-manifest-contract.js"

const READ_BUDGET = 64 * 1_024 * 1_024
const EXPORT_SOURCE_BYTES_MAX = 64 * 1_024 * 1_024
const EXPORT_READ_LIMIT_MS = 30_000
const ROW_SCHEMA = "goppi.baseline_case_exchange.row.v1" as const
const EXPORT_SCHEMA = "goppi.baseline_case_exchange.export.v1" as const
const MANIFEST_SCHEMA = BASELINE_CASE_EXCHANGE_V1_MANIFEST_SCHEMA
const FORMAT_SCOPE = BASELINE_CASE_EXCHANGE_V1_FORMAT_SCOPE

const OutcomeSchema = z
  .object({
    primary_status: z.enum(["observed_true", "observed_false", "missing"]),
    reason: z.string().min(1),
    producer_recorded: z.literal(true),
    independently_regraded: z.literal(false),
  })
  .strict()
  .readonly()
const AttemptSchema = z
  .object({
    status: z.enum(["available", "missing"]),
    attempt_id: z.string().nullable(),
    request_digest: DigestSchema.nullable(),
    receipt_digest: DigestSchema.nullable(),
    termination_reason: z.string().nullable(),
    duration_ms: z.number().nonnegative().nullable(),
    local_receipt_content_digest_checked: z.boolean(),
  })
  .strict()
  .readonly()
const UsageSchema = z
  .object({
    status: z.enum(["observed", "partial", "unknown", "not_stored_per_case"]),
    input_tokens: z.number().int().nonnegative().nullable(),
    output_tokens: z.number().int().nonnegative().nullable(),
    total_tokens: z.number().int().nonnegative().nullable(),
    cache_read_tokens: z.number().int().nonnegative().nullable(),
    cache_write_tokens: z.number().int().nonnegative().nullable(),
    reported_cost: z.number().finite().nonnegative().nullable(),
    cost_unit: z.literal("USD"),
    source: z.enum([
      "pi_reported_runner_usage",
      "runner_unknown_cost",
      "product_result_stores_aggregate_only",
    ]),
    lower_bound: z.boolean(),
    missing_values_are_zero: z.literal(false),
  })
  .strict()
  .readonly()
  .superRefine((usage, context) => {
    const coreValues = [
      usage.input_tokens,
      usage.output_tokens,
      usage.total_tokens,
      usage.reported_cost,
    ]
    const measured = usage.status === "observed" || usage.status === "partial"
    if (
      (measured && coreValues.some((value) => value === null)) ||
      (!measured && coreValues.some((value) => value !== null))
    )
      context.addIssue({ code: "custom", message: "usage measurement mismatch" })
    if (!measured && (usage.cache_read_tokens !== null || usage.cache_write_tokens !== null))
      context.addIssue({ code: "custom", message: "unobserved cache usage must be null" })
    if (usage.status === "observed" && usage.lower_bound)
      context.addIssue({ code: "custom", message: "observed usage cannot be lower bound" })
    if (usage.status === "unknown" && usage.source !== "runner_unknown_cost")
      context.addIssue({ code: "custom", message: "unknown usage source mismatch" })
  })
const AnswerSchema = z
  .object({
    included: z.boolean(),
    availability: z.enum(["included_private", "omitted_by_default", "not_retained", "missing"]),
    value: z.json().optional(),
  })
  .strict()
  .readonly()
  .superRefine((answer, context) => {
    if (answer.included !== (answer.availability === "included_private"))
      context.addIssue({ code: "custom", message: "answer inclusion mismatch" })
    if ((answer.value !== undefined) !== answer.included)
      context.addIssue({ code: "custom", message: "answer value mismatch" })
  })
export const BaselineCaseExchangeRowSchema = z
  .object({
    schema: z.literal(ROW_SCHEMA),
    source_result_digest: DigestSchema,
    run_id: DigestSchema,
    case_id: z.string().min(1),
    split: z.literal("explore"),
    arm: z.literal("baseline"),
    repeat_index: z.literal(0),
    observation_id: DigestSchema.nullable(),
    observation_manifest_digest: DigestSchema.nullable(),
    outcome: OutcomeSchema,
    attempt: AttemptSchema,
    usage: UsageSchema,
    answer: AnswerSchema,
  })
  .strict()
  .readonly()
export type BaselineCaseExchangeRow = z.infer<typeof BaselineCaseExchangeRowSchema>

const RunnerUsageSchema = z
  .object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    total_tokens: z.number().int().nonnegative(),
    pi_reported_cost_usd: z.number().finite().nonnegative(),
    cache_tokens: z
      .object({ read: z.number().int().nonnegative(), write: z.number().int().nonnegative() })
      .strict()
      .readonly()
      .optional(),
  })
  .strict()
  .readonly()
const UnknownCostSchema = z
  .object({
    kind: z.literal("transport_error"),
    error_message: z.string().min(1),
    completed_assistant_messages: z.literal(0),
    lower_bound: z
      .object({
        input_tokens: z.literal(0),
        output_tokens: z.literal(0),
        total_tokens: z.literal(0),
        pi_reported_cost_usd: z.literal(0),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
const ProviderOutageSchema = z
  .object({
    errorMessage: z.string().min(1),
    completedAssistantMessages: z.number().int().positive(),
  })
  .strict()
  .readonly()
const ReceiptArtifactSchema = z
  .object({
    runner: NativeProcessReceiptSchema,
    verifier: NativeProcessReceiptSchema.optional(),
    runner_usage: RunnerUsageSchema.optional(),
    runner_unknown_cost: UnknownCostSchema.optional(),
    runner_provider_outage: ProviderOutageSchema.optional(),
  })
  .strict()
  .readonly()
  .superRefine((receipt, context) => {
    if (receipt.runner_usage !== undefined && receipt.runner_unknown_cost !== undefined)
      context.addIssue({ code: "custom", message: "runner cost state conflict" })
    if (receipt.runner_provider_outage !== undefined && receipt.runner_usage === undefined)
      context.addIssue({ code: "custom", message: "outage requires observed partial usage" })
  })

export const BaselineCaseExchangeExportSchema = z
  .object({
    schema: z.literal(EXPORT_SCHEMA),
    format_scope: z.literal(FORMAT_SCOPE),
    status: z.literal("complete"),
    generated_at: z.string().datetime(),
    include_answers: z.boolean(),
    source: z
      .object({
        alias: LocalAliasSchema,
        run_id: DigestSchema,
        result_digest: DigestSchema,
        preparation_digest: DigestSchema,
        evalset_digest: DigestSchema,
        local_authenticated_source_checked: z.literal(true),
        authenticity_scope: z.literal("same_local_integrity_key_operator"),
      })
      .strict()
      .readonly(),
    counts: z
      .object({
        planned: z.number().int().positive(),
        observed_true: z.number().int().nonnegative(),
        observed_false: z.number().int().nonnegative(),
        missing: z.number().int().nonnegative(),
      })
      .strict()
      .readonly(),
    aggregate_cost: z
      .object({
        status: z.enum(["known_zero", "reported_estimate", "unknown"]),
        value: z.number().finite().nonnegative().nullable(),
        unit: z.literal("USD"),
        source: z.enum([
          "deterministic_runner_no_model_cost",
          "source_result.pi_reported_cost_usd",
        ]),
        lower_bound: z.boolean(),
        provider_billing_cap: z.literal(false),
        missing_values_are_zero: z.literal(false),
      })
      .strict()
      .readonly()
      .superRefine((cost, context) => {
        if ((cost.status === "unknown") !== (cost.value === null))
          context.addIssue({ code: "custom", message: "aggregate cost availability mismatch" })
        if (
          cost.status === "known_zero" &&
          (cost.value !== 0 || cost.source !== "deterministic_runner_no_model_cost")
        )
          context.addIssue({ code: "custom", message: "known zero cost source mismatch" })
      }),
    claims: z
      .object({
        model_contacted_by_exporter: z.literal(false),
        network_contacted_by_exporter: z.literal(false),
        source_project_modified_by_exporter: z.literal(false),
        paired_effect_claimed: z.literal(false),
        human_approval_claimed: z.literal(false),
        conditions_comparability_claimed: z.literal(false),
        producer_scores_independently_regraded: z.literal(false),
        native_receipt_authentication_checked_by_exporter: z.literal(false),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()

export type AuthenticatedBaselineExchangeSource = Readonly<{
  result: BaselineDiscoveryResult
  preparation: BaselineDiscoveryPreparation
  plan: BaselineDiscoveryPlan
}>

/** Internal authenticated source projection shared by versioned exporters; it performs no writes. */
export async function loadAuthenticatedBaselineExchangeSource(
  projectRoot: string,
  aliasInput: string,
): Promise<AuthenticatedBaselineExchangeSource> {
  const alias = LocalAliasSchema.parse(aliasInput)
  const inspected = await inspectBaselineDiscovery({ projectRoot, alias })
  const result = AnyBaselineDiscoveryResultSchema.safeParse(inspected.result)
  if (!result.success) throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INCOMPLETE")
  const budget = { remainingBytes: READ_BUDGET }
  const key = await loadLocalIntegrityKey(projectRoot, { create: false, budget })
  const store = createBaselineDiscoveryStore({ projectRoot, alias, key, budget })
  const [preparation, plan] = await Promise.all([store.readPreparation(), store.readPlan()])
  if (preparation === undefined || preparation.content_digest !== result.data.preparation_digest)
    throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
  if (plan === undefined || preparation.plan_digest !== plan.content_digest)
    throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
  return { result: result.data, preparation, plan }
}

export async function exportBaselineDiscovery(
  input: Readonly<{
    projectRoot: string
    alias: string
    outputRoot: string
    includeAnswers?: boolean
    generatedAt?: string
  }>,
  limits: Readonly<{ maxSourceBytes?: number; maxReadMs?: number }> = {},
): Promise<Readonly<{ output: string; rows: number; manifest: BaselineCaseExchangeManifest }>> {
  const alias = LocalAliasSchema.parse(input.alias)
  const includeAnswers = input.includeAnswers ?? false
  const generatedAt = z
    .string()
    .datetime()
    .parse(input.generatedAt ?? new Date().toISOString())
  const destination = await reserveFreshBaselineExchangeOutput(input.projectRoot, input.outputRoot)
  const output = destination.output
  try {
    const source = await loadAuthenticatedBaselineExchangeSource(input.projectRoot, alias)
    const result = BaselineDiscoveryResultSchema.safeParse(source.result)
    if (!result.success) throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INCOMPLETE")
    const { preparation, plan } = source
    const rows = await buildRows(
      input.projectRoot,
      preparation.approved.explore_case_ids,
      preparation.approved.evalset_digest,
      result.data,
      includeAnswers,
      {
        maxSourceBytes: parseLimit(limits.maxSourceBytes, EXPORT_SOURCE_BYTES_MAX),
        deadline: performance.now() + parseLimit(limits.maxReadMs, EXPORT_READ_LIMIT_MS),
      },
    )
    const counts = countBaselineRows(rows)
    if (
      counts.planned !== result.data.planned_cases ||
      counts.observed_true !== result.data.observed_true ||
      counts.observed_false !== result.data.observed_false ||
      counts.missing !== result.data.missing
    )
      throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
    const aggregateCost = aggregateCostFor(
      rows,
      plan.runner.profile,
      result.data.fresh_runner_attempts_started,
      result.data.pi_reported_cost_usd,
      result.data.cost_is_lower_bound,
    )
    const exported = BaselineCaseExchangeExportSchema.parse({
      schema: EXPORT_SCHEMA,
      format_scope: FORMAT_SCOPE,
      status: "complete",
      generated_at: generatedAt,
      include_answers: includeAnswers,
      source: {
        alias,
        run_id: result.data.run_id,
        result_digest: result.data.content_digest,
        preparation_digest: preparation.content_digest,
        evalset_digest: preparation.approved.evalset_digest,
        local_authenticated_source_checked: true,
        authenticity_scope: "same_local_integrity_key_operator",
      },
      counts,
      aggregate_cost: aggregateCost,
      claims: {
        model_contacted_by_exporter: false,
        network_contacted_by_exporter: false,
        source_project_modified_by_exporter: false,
        paired_effect_claimed: false,
        human_approval_claimed: false,
        conditions_comparability_claimed: false,
        producer_scores_independently_regraded: false,
        native_receipt_authentication_checked_by_exporter: false,
      },
    })
    const rowText = `${rows.map((row) => canonicalJson(row)).join("\n")}\n`
    const exportText = `${canonicalJson(exported)}\n`
    const schemaText = `${canonicalJson(strictSchema())}\n`
    const files = [
      file("export.json", exportText),
      file("rows.jsonl", rowText),
      file("schema.json", schemaText),
    ]
    const publicationFiles = files.map((entry) => ({
      path: `${destination.directory}/${entry.path}`,
      content: entry.content,
    }))
    const manifestPayload = {
      schema: MANIFEST_SCHEMA,
      format_scope: FORMAT_SCOPE,
      status: "complete" as const,
      manifest_written_last: true as const,
      immutable_fresh_output: true as const,
      source_result_digest: result.data.content_digest,
      files: files.map(({ content: _content, ...entry }) => entry),
    }
    const manifest = BaselineCaseExchangeManifestSchema.parse({
      ...manifestPayload,
      content_digest: calculateLengthPrefixedSha256([
        BASELINE_CASE_EXCHANGE_V1_MANIFEST_DOMAIN,
        canonicalJson(manifestPayload),
      ]),
    })
    await publishBaselineExchangeFiles(
      destination.parent,
      publicationFiles,
      `${destination.directory}/manifest.json`,
      manifest,
    )
    return { output, rows: rows.length, manifest }
  } catch (cause) {
    if (cause instanceof BaselineCaseExchangeError) throw cause
    throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID", { cause })
  }
}

async function buildRows(
  projectRoot: string,
  plannedCaseIds: readonly string[],
  evalsetDigest: string,
  result: z.infer<typeof BaselineDiscoveryResultSchema>,
  includeAnswers: boolean,
  limits: Readonly<{ maxSourceBytes: number; deadline: number }>,
): Promise<readonly BaselineCaseExchangeRow[]> {
  if (new Set(plannedCaseIds).size !== plannedCaseIds.length)
    throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
  const outcomes =
    result.baseline_evidence === undefined
      ? new Map<string, z.infer<typeof ExternalVerifierOutcomeSchema>>()
      : outcomeMap(VerifierEvidenceBundleSchema.parse(result.baseline_evidence).outcomes)
  const observations = new Map<string, Awaited<ReturnType<typeof readBaselineObservation>>>()
  let sourceBytes = 0
  for (const reference of result.observation_refs) {
    if (performance.now() > limits.deadline)
      throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
    const stored = await readBaselineObservation(projectRoot, reference.observation_id)
    if (stored !== undefined) sourceBytes += Buffer.byteLength(canonicalJson(stored), "utf8")
    if (sourceBytes > limits.maxSourceBytes || performance.now() > limits.deadline)
      throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
    if (
      stored === undefined ||
      stored.manifest.content_digest !== reference.manifest_digest ||
      stored.manifest.identity.evalset_digest !== evalsetDigest ||
      stored.manifest.identity.repeat_index !== 0 ||
      !plannedCaseIds.includes(stored.manifest.identity.case_id) ||
      observations.has(stored.manifest.identity.case_id)
    )
      throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
    observations.set(stored.manifest.identity.case_id, stored)
  }
  const rows: BaselineCaseExchangeRow[] = []
  for (const caseId of plannedCaseIds) {
    const stored = observations.get(caseId)
    const artifactOutcome =
      stored === undefined ? undefined : observationOutcome(stored.artifacts.verifier_result)
    const outcome = outcomes.get(caseId) ?? artifactOutcome
    const primary = OutcomeSchema.parse(classifyBaselineOutcome(outcome))
    const receipt = stored === undefined ? undefined : receiptArtifact(stored.artifacts.receipt)
    rows.push(
      BaselineCaseExchangeRowSchema.parse({
        schema: ROW_SCHEMA,
        source_result_digest: result.content_digest,
        run_id: result.run_id,
        case_id: caseId,
        split: "explore",
        arm: "baseline",
        repeat_index: 0,
        observation_id: stored?.manifest.observation_id ?? null,
        observation_manifest_digest: stored?.manifest.content_digest ?? null,
        outcome: primary,
        attempt: projectBaselineAttempt(receipt),
        usage: exportUsage(receipt),
        answer: projectBaselineAnswer(stored, includeAnswers),
      }),
    )
  }
  return rows
}

function observationOutcome(
  value: unknown,
): z.infer<typeof ExternalVerifierOutcomeSchema> | undefined {
  const direct = ExternalVerifierOutcomeSchema.safeParse(value)
  if (direct.success) return direct.data
  if (!isRecord(value)) return undefined
  const nested = ExternalVerifierOutcomeSchema.safeParse(Reflect.get(value, "outcome"))
  return nested.success ? nested.data : undefined
}

function receiptArtifact(value: unknown): z.infer<typeof ReceiptArtifactSchema> {
  const parsed = ReceiptArtifactSchema.safeParse(value)
  if (!parsed.success) throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
  return parsed.data
}

function exportUsage(receipt: z.infer<typeof ReceiptArtifactSchema> | undefined) {
  if (receipt?.runner_unknown_cost !== undefined)
    return {
      status: "unknown" as const,
      input_tokens: null,
      output_tokens: null,
      total_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      reported_cost: null,
      cost_unit: "USD" as const,
      source: "runner_unknown_cost" as const,
      lower_bound: true,
      missing_values_are_zero: false,
    }
  const usage = receipt?.runner_usage
  if (usage === undefined)
    return {
      status: "not_stored_per_case" as const,
      input_tokens: null,
      output_tokens: null,
      total_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      reported_cost: null,
      cost_unit: "USD" as const,
      source: "product_result_stores_aggregate_only" as const,
      lower_bound: false,
      missing_values_are_zero: false,
    }
  return {
    status:
      receipt?.runner_provider_outage === undefined ? ("observed" as const) : ("partial" as const),
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
    cache_read_tokens: usage.cache_tokens?.read ?? null,
    cache_write_tokens: usage.cache_tokens?.write ?? null,
    reported_cost: usage.pi_reported_cost_usd,
    cost_unit: "USD" as const,
    source: "pi_reported_runner_usage" as const,
    lower_bound: receipt?.runner_provider_outage !== undefined,
    missing_values_are_zero: false,
  }
}

function outcomeMap(outcomes: readonly z.infer<typeof ExternalVerifierOutcomeSchema>[]) {
  return new Map(outcomes.map((outcome) => [outcome.case_id, outcome]))
}

function aggregateCostFor(
  rows: readonly BaselineCaseExchangeRow[],
  runnerProfile: string,
  freshAttempts: number,
  resultCost: number,
  resultLowerBound: boolean,
) {
  if (runnerProfile === "deterministic_node_conformance")
    return {
      status: "known_zero" as const,
      value: 0,
      unit: "USD" as const,
      source: "deterministic_runner_no_model_cost" as const,
      lower_bound: false,
      provider_billing_cap: false,
      missing_values_are_zero: false,
    }
  const measured = rows.filter(
    (row) => row.usage.status === "observed" || row.usage.status === "partial",
  )
  const observedCost = measured.reduce((sum, row) => sum + (row.usage.reported_cost ?? 0), 0)
  const coveredAttempts = rows.filter((row) => row.attempt.status === "available").length
  const incompleteCoverage =
    rows.some(
      (row) =>
        row.attempt.status === "available" &&
        (row.usage.status === "unknown" || row.usage.status === "not_stored_per_case"),
    ) || coveredAttempts < freshAttempts
  if (observedCost !== resultCost)
    throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
  const lowerBound =
    resultLowerBound || incompleteCoverage || measured.some((row) => row.usage.lower_bound)
  return {
    status:
      observedCost === 0 && lowerBound ? ("unknown" as const) : ("reported_estimate" as const),
    value: observedCost === 0 && lowerBound ? null : observedCost,
    unit: "USD" as const,
    source: "source_result.pi_reported_cost_usd" as const,
    lower_bound: lowerBound,
    provider_billing_cap: false,
    missing_values_are_zero: false,
  }
}

function strictSchema(): Readonly<Record<string, unknown>> {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "goppi baseline case exchange v1",
    oneOf: [{ $ref: "#/$defs/row" }, { $ref: "#/$defs/export" }, { $ref: "#/$defs/manifest" }],
    $defs: {
      row: z.toJSONSchema(BaselineCaseExchangeRowSchema),
      export: z.toJSONSchema(BaselineCaseExchangeExportSchema),
      manifest: z.toJSONSchema(BaselineCaseExchangeManifestSchema),
    },
  }
}

function file(path: string, content: string) {
  return {
    path,
    sha256: `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`,
    bytes: Buffer.byteLength(content, "utf8"),
    content,
  }
}

function parseLimit(value: number | undefined, fallback: number): number {
  return z
    .number()
    .int()
    .positive()
    .max(fallback)
    .parse(value ?? fallback)
}

export async function reserveFreshBaselineExchangeOutput(
  projectRoot: string,
  requested: string,
): Promise<Readonly<{ output: string; parent: string; directory: string }>> {
  const output = resolve(requested)
  if (!isAbsolute(requested) || output !== requested)
    throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_OUTPUT_INVALID")
  const source = await realpath(projectRoot)
  let parent: string
  try {
    parent = await realpath(dirname(output))
  } catch (cause) {
    throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_OUTPUT_INVALID", { cause })
  }
  const planned = resolve(parent, basename(output))
  if (containsPath(source, planned) || containsPath(planned, source))
    throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_OUTPUT_INVALID")
  try {
    await mkdir(planned, { mode: 0o700 })
  } catch (cause) {
    throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_OUTPUT_INVALID", { cause })
  }
  return { output: planned, parent, directory: basename(planned) }
}

function containsPath(root: string, target: string): boolean {
  const relation = relative(root, target)
  return (
    relation === "" ||
    (relation !== ".." && !relation.startsWith(`..${sep}`) && !isAbsolute(relation))
  )
}

export async function publishBaselineExchangeFiles(
  parent: string,
  files: readonly Readonly<{ path: string; content: string }>[],
  manifestPath: string,
  manifest: BaselineCaseExchangeManifest | BaselineCaseExchangeManifestV2,
): Promise<void> {
  try {
    await writeImmutableProjectBatch(parent, files)
    await writeImmutableProjectJson(parent, manifestPath, manifest)
  } catch (cause) {
    throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_OUTPUT_INVALID", { cause })
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
