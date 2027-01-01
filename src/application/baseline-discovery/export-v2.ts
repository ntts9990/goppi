import { createHash } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import type { BaselineResponseModel } from "../../contracts/response-model.js"
import { type SplitSaltView, splitSaltView } from "../../evalset/split-salt.js"
import { readBaselineObservation } from "../observations/store.js"
import { type BaselineExportedRun, baselineExportedRun } from "./command-output.js"
import {
  type AuthenticatedBaselineExchangeSource,
  BaselineCaseExchangeError,
  loadAuthenticatedBaselineExchangeSource,
  publishBaselineExchangeFiles,
  reserveFreshBaselineExchangeOutput,
} from "./export.js"
import {
  BASELINE_CASE_EXCHANGE_V2_FORMAT_SCOPE,
  BASELINE_CASE_EXCHANGE_V2_MANIFEST_DOMAIN,
  BASELINE_CASE_EXCHANGE_V2_MANIFEST_SCHEMA,
  type BaselineCaseExchangeManifestV2,
  BaselineCaseExchangeManifestV2Schema,
} from "./export-manifest-contract.js"
import {
  classifyBaselineOutcome,
  countBaselineRows,
  projectBaselineAnswer,
  projectBaselineAttempt,
  projectBaselinePiUsage,
  reconcileBaselineCost,
} from "./export-row-projection.js"
import {
  baselineOutcomeMap,
  baselineRunnerContext,
  expectedBaselineProfileIdentity,
  parseBaselineObservationOutcome,
  type BaselineReceiptArtifactSchema as ReceiptArtifactSchema,
  BaselineRunnerContextSchema as RunnerContextSchema,
  validateBaselineExchangeOutcomeIdentityV2,
  validateBaselineExchangeReceiptV2,
  validateBaselineObservationManifestReference,
} from "./projection.js"
import {
  type BaselineCaseExchangeScope,
  BaselineCaseExchangeScopeSchema,
  readBaselineCaseExchangeScope,
} from "./scope.js"

export {
  type BaselineCaseExchangeManifestV2,
  BaselineCaseExchangeManifestV2Schema,
} from "./export-manifest-contract.js"
export {
  validateBaselineExchangeOutcomeIdentityV2,
  validateBaselineExchangeReceiptV2,
} from "./projection.js"

const ROW_SCHEMA = "goppi.baseline_case_exchange.row.v2" as const
const EXPORT_SCHEMA = "goppi.baseline_case_exchange.export.v2" as const
const MANIFEST_SCHEMA = BASELINE_CASE_EXCHANGE_V2_MANIFEST_SCHEMA
const FORMAT_SCOPE = BASELINE_CASE_EXCHANGE_V2_FORMAT_SCOPE
const SOURCE_BYTES_MAX = 64 * 1_024 * 1_024
const READ_LIMIT_MS = 30_000

const OutcomeSchema = z
  .object({
    primary_status: z.enum(["observed_true", "observed_false", "missing"]),
    reason: z.string().min(1).max(256),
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

/** Where a cost of an `openai_compatible` run comes from. Costs of two sources never add up. */
const DECLARED_COST_SOURCES = ["user_declared_token_prices", "provider_reported"] as const

const UsageSchema = z
  .object({
    /** `cost_unknown`: the three token values are known, and only the cost is unknown. */
    status: z.enum(["observed", "partial", "unknown", "not_stored_per_case", "cost_unknown"]),
    input_tokens: z.number().int().nonnegative().nullable(),
    output_tokens: z.number().int().nonnegative().nullable(),
    total_tokens: z.number().int().nonnegative().nullable(),
    cache_read_tokens: z.number().int().nonnegative().nullable(),
    cache_write_tokens: z.number().int().nonnegative().nullable(),
    reported_cost: z.number().finite().nonnegative().nullable(),
    cost_unit: z.literal("USD"),
    source: z.enum([
      "pi_reported_runner_usage",
      "claude_cli_reported",
      "runner_unknown_cost",
      "product_result_stores_aggregate_only",
      ...DECLARED_COST_SOURCES,
    ]),
    lower_bound: z.boolean(),
    provider_authentication_verified: z.literal(false),
    provider_billing_verified: z.literal(false),
    missing_values_are_zero: z.literal(false),
  })
  .strict()
  .readonly()
  .superRefine((usage, context) => {
    const costKnown = isCostKnown(usage)
    const costUnknown = usage.status === "cost_unknown"
    const tokens = [usage.input_tokens, usage.output_tokens, usage.total_tokens]
    if (
      tokens.some((value) => (value !== null) !== (costKnown || costUnknown)) ||
      (usage.reported_cost !== null) !== costKnown ||
      (usage.status === "observed" && usage.lower_bound) ||
      (costUnknown && usage.source !== "runner_unknown_cost") ||
      (isDeclaredCostSource(usage.source) && !costKnown)
    ) {
      context.addIssue({ code: "custom", message: "usage state mismatch" })
    }
  })
type Usage = z.infer<typeof UsageSchema>

function isCostKnown({ status }: { readonly status: string }): boolean {
  return status === "observed" || status === "partial"
}

function isDeclaredCostSource(source: string): source is (typeof DECLARED_COST_SOURCES)[number] {
  return DECLARED_COST_SOURCES.some((known) => known === source)
}

const AnswerSchema = z
  .object({
    included: z.boolean(),
    availability: z.enum(["included_private", "omitted_by_default", "not_retained", "missing"]),
    value: z.json().optional(),
  })
  .strict()
  .readonly()
  .superRefine((answer, context) => {
    if (
      answer.included !== (answer.availability === "included_private") ||
      (answer.value !== undefined) !== answer.included
    ) {
      context.addIssue({ code: "custom", message: "answer state mismatch" })
    }
  })

const SnapshotMaterialSchema = z
  .object({
    bind_schema: z.enum([
      "goppi.native_harness_snapshot_bind.v1",
      "goppi.native_harness_snapshot_bind.v2",
    ]),
    source_digest: DigestSchema,
    graph_digest: DigestSchema.nullable(),
    materialization_binding_digest: DigestSchema.nullable(),
    data_identity_digest: DigestSchema.nullable(),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const v2 = value.bind_schema === "goppi.native_harness_snapshot_bind.v2"
    if (
      v2 !== (value.graph_digest !== null) ||
      v2 !== (value.materialization_binding_digest !== null) ||
      v2 !== (value.data_identity_digest !== null)
    )
      context.addIssue({ code: "custom", message: "snapshot material version mismatch" })
  })

export const BaselineCaseExchangeRowV2Schema = z
  .object({
    schema: z.literal(ROW_SCHEMA),
    source_result_digest: DigestSchema,
    source_result_schema: z.enum([
      "goppi.baseline_discovery_result.v1",
      "goppi.baseline_discovery_result.v2",
    ]),
    run_id: DigestSchema,
    case_id: z.string().min(1),
    split: z.literal("explore"),
    arm: z.literal("baseline"),
    repeat_index: z.literal(0),
    runner: RunnerContextSchema,
    observation_id: DigestSchema.nullable(),
    observation_manifest_digest: DigestSchema.nullable(),
    outcome: OutcomeSchema,
    attempt: AttemptSchema,
    usage: UsageSchema,
    answer: AnswerSchema,
  })
  .strict()
  .readonly()

export type BaselineCaseExchangeRowV2 = z.infer<typeof BaselineCaseExchangeRowV2Schema>

const AggregateCostSchema = z
  .object({
    status: z.enum(["known_zero", "reported_estimate", "unknown"]),
    value: z.number().finite().nonnegative().nullable(),
    unit: z.literal("USD"),
    source: z.enum([
      "deterministic_runner_no_model_cost",
      "source_result.pi_reported_cost_usd",
      "source_result.runner_reported_cost_usd",
      ...DECLARED_COST_SOURCES,
      "mixed_cost_sources",
    ]),
    lower_bound: z.boolean(),
    provider_authentication_verified: z.literal(false),
    provider_billing_verified: z.literal(false),
    provider_billing_cap: z.literal(false),
    missing_values_are_zero: z.literal(false),
  })
  .strict()
  .readonly()

export const BaselineCaseExchangeExportV2Schema = z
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
        result_schema: z.enum([
          "goppi.baseline_discovery_result.v1",
          "goppi.baseline_discovery_result.v2",
        ]),
        preparation_digest: DigestSchema,
        evalset_digest: DigestSchema,
        scope_content_digest: DigestSchema,
        runner: RunnerContextSchema,
        snapshot_material: SnapshotMaterialSchema,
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
    aggregate_cost: AggregateCostSchema,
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
        provider_authentication_verified: z.literal(false),
        provider_billing_verified: z.literal(false),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const v2Result = value.source.result_schema === "goppi.baseline_discovery_result.v2"
    const v2Material =
      value.source.snapshot_material.bind_schema === "goppi.native_harness_snapshot_bind.v2"
    if (v2Result !== v2Material)
      context.addIssue({
        code: "custom",
        path: ["source", "snapshot_material"],
        message: "result and material versions differ",
      })
  })

/** The values that the base schema has. It keeps its bytes. */
const BaseUsageSchema = UsageSchema.unwrap()
  .extend({
    status: UsageSchema.unwrap().shape.status.exclude(["cost_unknown"]),
    source: UsageSchema.unwrap().shape.source.exclude(DECLARED_COST_SOURCES),
  })
  .strict()
  .readonly()
const BaseAggregateCostSchema = AggregateCostSchema.unwrap()
  .extend({
    source: AggregateCostSchema.unwrap().shape.source.exclude([
      ...DECLARED_COST_SOURCES,
      "mixed_cost_sources",
    ]),
  })
  .strict()
  .readonly()

export async function exportBaselineDiscoveryV2(
  input: Readonly<{
    projectRoot: string
    alias: string
    outputRoot: string
    includeAnswers?: boolean
    generatedAt?: string
  }>,
  limits: Readonly<{ maxSourceBytes?: number; maxReadMs?: number }> = {},
): Promise<
  Readonly<{
    output: string
    rows: number
    manifest: BaselineCaseExchangeManifestV2
    split_salt: SplitSaltView
    run: BaselineExportedRun
    response_model?: BaselineResponseModel
  }>
> {
  const alias = LocalAliasSchema.parse(input.alias)
  const includeAnswers = input.includeAnswers ?? false
  const generatedAt = z
    .string()
    .datetime()
    .parse(input.generatedAt ?? new Date().toISOString())
  const destination = await reserveFreshBaselineExchangeOutput(input.projectRoot, input.outputRoot)
  try {
    const source = await loadAuthenticatedBaselineExchangeSource(input.projectRoot, alias)
    const runner = baselineRunnerContext(source)
    const material = snapshotMaterial(source)
    const { approved, scope } = await readBaselineCaseExchangeScope(
      input.projectRoot,
      source.preparation,
    )
    const splitSalt = splitSaltView({
      classification: approved.evalset.classification,
      split_salt_origin: approved.receipt.split_salt_origin,
    })
    const rows = await buildRows(input.projectRoot, source, scope, includeAnswers, {
      maxSourceBytes: parseLimit(limits.maxSourceBytes, SOURCE_BYTES_MAX),
      deadline: performance.now() + parseLimit(limits.maxReadMs, READ_LIMIT_MS),
    })
    const counts = countBaselineRows(rows)
    if (
      counts.planned !== source.result.planned_cases ||
      counts.observed_true !== source.result.observed_true ||
      counts.observed_false !== source.result.observed_false ||
      counts.missing !== source.result.missing
    ) {
      throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
    }
    const exported = BaselineCaseExchangeExportV2Schema.parse({
      schema: EXPORT_SCHEMA,
      format_scope: FORMAT_SCOPE,
      status: "complete",
      generated_at: generatedAt,
      include_answers: includeAnswers,
      source: {
        alias,
        run_id: source.result.run_id,
        result_digest: source.result.content_digest,
        result_schema: source.result.schema,
        preparation_digest: source.preparation.content_digest,
        evalset_digest: source.preparation.approved.evalset_digest,
        scope_content_digest: scope.content_digest,
        runner,
        snapshot_material: material,
        local_authenticated_source_checked: true,
        authenticity_scope: "same_local_integrity_key_operator",
      },
      counts,
      aggregate_cost: aggregateCost(source, rows, runner),
      claims: {
        model_contacted_by_exporter: false,
        network_contacted_by_exporter: false,
        source_project_modified_by_exporter: false,
        paired_effect_claimed: false,
        human_approval_claimed: false,
        conditions_comparability_claimed: false,
        producer_scores_independently_regraded: false,
        native_receipt_authentication_checked_by_exporter: false,
        provider_authentication_verified: false,
        provider_billing_verified: false,
      },
    })
    const contents = [
      ["export.json", `${canonicalJson(exported)}\n`],
      ["rows.jsonl", `${rows.map((row) => canonicalJson(row)).join("\n")}\n`],
      ["schema.json", `${canonicalJson(strictSchema(schemaVariant(rows, exported)))}\n`],
      ["scope.json", `${canonicalJson(scope)}\n`],
    ] as const
    const files = contents.map(([path, content]) => file(path, content))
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
      source_result_digest: source.result.content_digest,
      scope_content_digest: scope.content_digest,
      files: files.map(({ content: _content, ...entry }) => entry),
    }
    const manifest = BaselineCaseExchangeManifestV2Schema.parse({
      ...manifestPayload,
      content_digest: calculateLengthPrefixedSha256([
        BASELINE_CASE_EXCHANGE_V2_MANIFEST_DOMAIN,
        canonicalJson(manifestPayload),
      ]),
    })
    await publishBaselineExchangeFiles(
      destination.parent,
      publicationFiles,
      `${destination.directory}/manifest.json`,
      manifest,
    )
    // The manifest is the exchange file's own object; the split salt origin, the state of the run and
    // the model names, for which the exchange has no field, stay beside it.
    const responseModel =
      "response_model" in source.result ? source.result.response_model : undefined
    return {
      output: destination.output,
      rows: rows.length,
      manifest,
      split_salt: splitSalt,
      run: baselineExportedRun(source.result),
      ...(responseModel === undefined ? {} : { response_model: responseModel }),
    }
  } catch (cause) {
    if (cause instanceof BaselineCaseExchangeError) throw cause
    throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID", { cause })
  }
}

async function buildRows(
  projectRoot: string,
  source: AuthenticatedBaselineExchangeSource,
  scope: BaselineCaseExchangeScope,
  includeAnswers: boolean,
  limits: Readonly<{ maxSourceBytes: number; deadline: number }>,
): Promise<readonly BaselineCaseExchangeRowV2[]> {
  const planned = scope.selection.case_ids
  const outcomes = baselineOutcomeMap(source.result.baseline_evidence)
  const observations = new Map<string, Awaited<ReturnType<typeof readBaselineObservation>>>()
  let sourceBytes = 0
  for (const reference of source.result.observation_refs) {
    if (performance.now() > limits.deadline)
      throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
    const stored = await readBaselineObservation(projectRoot, reference.observation_id)
    if (stored !== undefined) sourceBytes += Buffer.byteLength(canonicalJson(stored), "utf8")
    if (sourceBytes > limits.maxSourceBytes || performance.now() > limits.deadline)
      throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
    try {
      validateBaselineObservationManifestReference(stored?.manifest, reference, scope, observations)
    } catch (cause) {
      throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID", { cause })
    }
    if (stored === undefined)
      throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
    observations.set(stored.manifest.identity.case_id, stored)
  }
  const runner = baselineRunnerContext(source)
  const scopeByCase = new Map(scope.cases.map((item) => [item.case_id, item]))
  return planned.map((caseId) => {
    const stored = observations.get(caseId)
    const artifactOutcome =
      stored === undefined
        ? undefined
        : parseBaselineObservationOutcome(stored.artifacts.verifier_result)
    const bundleOutcome = outcomes.get(caseId)
    if (
      bundleOutcome !== undefined &&
      artifactOutcome !== undefined &&
      canonicalJson(bundleOutcome) !== canonicalJson(artifactOutcome)
    ) {
      throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
    }
    const outcome = bundleOutcome ?? artifactOutcome
    const receipt =
      stored === undefined
        ? undefined
        : validateBaselineExchangeReceiptV2(stored.artifacts.receipt, runner.profile)
    const caseScope = scopeByCase.get(caseId)
    if (caseScope === undefined)
      throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
    if (stored !== undefined && receipt !== undefined) {
      const identity = stored.manifest.identity
      if (
        identity.attempt_id !== receipt.runner.attempt_id ||
        identity.input_digest !== receipt.runner.request_digest ||
        identity.verifier_digest !== caseScope.verifier_digest ||
        receipt.runner.snapshot_digest !== source.preparation.harness.reference.source_digest ||
        receipt.runner.profile_identity_digest !== expectedBaselineProfileIdentity(source, caseId)
      ) {
        throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
      }
    }
    if (outcome !== undefined)
      validateBaselineExchangeOutcomeIdentityV2(
        outcome,
        source,
        caseScope,
        scope.approved.split_policy_digest,
      )
    return BaselineCaseExchangeRowV2Schema.parse({
      schema: ROW_SCHEMA,
      source_result_digest: source.result.content_digest,
      source_result_schema: source.result.schema,
      run_id: source.result.run_id,
      case_id: caseId,
      split: "explore",
      arm: "baseline",
      repeat_index: 0,
      runner,
      observation_id: stored?.manifest.observation_id ?? null,
      observation_manifest_digest: stored?.manifest.content_digest ?? null,
      outcome: OutcomeSchema.parse(classifyBaselineOutcome(outcome)),
      attempt: projectBaselineAttempt(receipt),
      usage: exportUsage(source.plan.runner, receipt),
      answer: projectBaselineAnswer(stored, includeAnswers),
    })
  })
}

function snapshotMaterial(source: AuthenticatedBaselineExchangeSource) {
  const reference = source.preparation.harness.reference
  if ("schema" in reference)
    return SnapshotMaterialSchema.parse({
      bind_schema: reference.schema,
      source_digest: reference.source_digest,
      graph_digest: reference.graph_digest,
      materialization_binding_digest: reference.materialization_binding_digest,
      data_identity_digest: reference.data_identity_digest,
    })
  return SnapshotMaterialSchema.parse({
    bind_schema: "goppi.native_harness_snapshot_bind.v1",
    source_digest: reference.source_digest,
    graph_digest: null,
    materialization_binding_digest: null,
    data_identity_digest: null,
  })
}

function exportUsage(
  runner: AuthenticatedBaselineExchangeSource["plan"]["runner"],
  receipt: z.infer<typeof ReceiptArtifactSchema> | undefined,
): Usage {
  return UsageSchema.parse({
    ...projectUsage(runner, receipt),
    cost_unit: "USD",
    provider_authentication_verified: false,
    provider_billing_verified: false,
    missing_values_are_zero: false,
  })
}

function projectUsage(
  runner: AuthenticatedBaselineExchangeSource["plan"]["runner"],
  receipt: z.infer<typeof ReceiptArtifactSchema> | undefined,
) {
  const usage = receipt?.runner_usage
  const unknown = receipt?.runner_unknown_cost
  if (usage !== undefined && "runner_reported_cost_usd" in usage) {
    const interrupted = receipt?.runner_provider_outage !== undefined
    return {
      status: interrupted ? "partial" : "observed",
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      total_tokens: usage.total_tokens,
      cache_read_tokens: usage.cache_tokens?.read ?? null,
      cache_write_tokens: usage.cache_tokens?.write ?? null,
      reported_cost: usage.runner_reported_cost_usd,
      source: usage.cost_source,
      lower_bound: interrupted,
    }
  }
  const atLeast = unknown?.lower_bound
  return projectBaselinePiUsage(runner, {
    runner_usage: usage,
    ...(unknown === undefined || atLeast === undefined
      ? {}
      : {
          runner_unknown_cost: {
            kind: unknown.kind,
            lower_bound:
              "runner_reported_cost_usd" in atLeast
                ? { ...atLeast, pi_reported_cost_usd: atLeast.runner_reported_cost_usd }
                : atLeast,
          },
        }),
    runner_provider_outage: receipt?.runner_provider_outage,
    ...(receipt === undefined ? {} : { runner: receipt.runner }),
  })
}

/** Exported for a test: no plan can give one run two cost sources. */
export function aggregateCost(
  source: Readonly<{
    result: Pick<
      AuthenticatedBaselineExchangeSource["result"],
      "fresh_runner_attempts_started" | "cost_is_lower_bound"
    > &
      (
        | Readonly<{ schema: "goppi.baseline_discovery_result.v1"; pi_reported_cost_usd: number }>
        | Readonly<{
            schema: "goppi.baseline_discovery_result.v2"
            runner_reported_cost_usd: number | null
          }>
      )
  }>,
  rows: readonly Pick<BaselineCaseExchangeRowV2, "usage" | "attempt">[],
  runner: Pick<z.infer<typeof RunnerContextSchema>, "profile">,
): z.infer<typeof AggregateCostSchema> {
  const unverified = {
    unit: "USD",
    provider_authentication_verified: false,
    provider_billing_verified: false,
    provider_billing_cap: false,
    missing_values_are_zero: false,
  } as const
  if (runner.profile === "deterministic_node_conformance")
    return {
      ...unverified,
      status: "known_zero",
      value: 0,
      source: "deterministic_runner_no_model_cost",
      lower_bound: false,
    }
  const measured = rows.filter((row) => isCostKnown(row.usage))
  const attempted = rows.filter((row) => row.attempt.status === "available")
  const everyAttemptHasRow = attempted.length >= source.result.fresh_runner_attempts_started
  const reported =
    source.result.schema === "goppi.baseline_discovery_result.v1"
      ? source.result.pi_reported_cost_usd
      : source.result.runner_reported_cost_usd
  const observed = reconcileBaselineCost(
    measured.reduce((sum, row) => sum + (row.usage.reported_cost ?? 0), 0),
    reported ?? 0,
    everyAttemptHasRow,
  )
  const [costSource, ...otherSources] = new Set(measured.map((row) => row.usage.source))
  if (otherSources.length > 0)
    return {
      ...unverified,
      status: "unknown",
      value: null,
      source: "mixed_cost_sources",
      lower_bound: true,
    }
  const lowerBound =
    source.result.cost_is_lower_bound ||
    attempted.some((row) => !isCostKnown(row.usage)) ||
    !everyAttemptHasRow ||
    measured.some((row) => row.usage.lower_bound)
  const unknown = observed === 0 && lowerBound
  return {
    ...unverified,
    status: unknown ? "unknown" : "reported_estimate",
    value: unknown ? null : observed,
    source:
      costSource !== undefined && isDeclaredCostSource(costSource)
        ? costSource
        : source.result.schema === "goppi.baseline_discovery_result.v1"
          ? "source_result.pi_reported_cost_usd"
          : "source_result.runner_reported_cost_usd",
    lower_bound: lowerBound,
  }
}

type SchemaVariant = "base" | "extended"

/** An export has the extended schema only if it contains a value that the base one refuses. */
function schemaVariant(
  rows: readonly BaselineCaseExchangeRowV2[],
  exported: z.infer<typeof BaselineCaseExchangeExportV2Schema>,
): SchemaVariant {
  return BaseAggregateCostSchema.safeParse(exported.aggregate_cost).success &&
    rows.every((row) => BaseUsageSchema.safeParse(row.usage).success)
    ? "base"
    : "extended"
}

function strictSchema(variant: SchemaVariant): Readonly<Record<string, unknown>> {
  const row = BaselineCaseExchangeRowV2Schema
  const exported = BaselineCaseExchangeExportV2Schema
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "goppi baseline case exchange v2",
    oneOf: [
      { $ref: "#/$defs/row" },
      { $ref: "#/$defs/export" },
      { $ref: "#/$defs/manifest" },
      { $ref: "#/$defs/scope" },
    ],
    $defs: {
      row: z.toJSONSchema(
        variant === "extended"
          ? row
          : row.unwrap().extend({ usage: BaseUsageSchema }).strict().readonly(),
      ),
      export: z.toJSONSchema(
        variant === "extended"
          ? exported
          : exported
              .unwrap()
              .extend({ aggregate_cost: BaseAggregateCostSchema })
              .strict()
              .readonly(),
      ),
      manifest: z.toJSONSchema(BaselineCaseExchangeManifestV2Schema),
      scope: z.toJSONSchema(BaselineCaseExchangeScopeSchema),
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
