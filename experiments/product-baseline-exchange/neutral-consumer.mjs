#!/usr/bin/env node

import { createHash } from "node:crypto"
import { lstat, readFile, realpath } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const FILES = ["export.json", "rows.jsonl", "schema.json", "scope.json"]
const DIGEST = /^sha256:[a-f0-9]{64}$/u
const MAX_TOTAL_BYTES = 64 * 1024 * 1024

export async function readProductBaselineExchangeV2(exchangeRoot) {
  const root = await realpath(exchangeRoot)
  const manifestBytes = await boundedRead(join(root, "manifest.json"), 1024 * 1024)
  const manifest = parseJson(manifestBytes)
  exactKeys(manifest, [
    "schema",
    "format_scope",
    "status",
    "manifest_written_last",
    "immutable_fresh_output",
    "source_result_digest",
    "scope_content_digest",
    "files",
    "content_digest",
  ])
  if (
    manifest.schema !== "goppi.baseline_case_exchange.manifest.v2" ||
    manifest.format_scope !== "single_product_baseline_run_with_approved_scope" ||
    manifest.status !== "complete" ||
    manifest.manifest_written_last !== true ||
    manifest.immutable_fresh_output !== true ||
    !Array.isArray(manifest.files) ||
    manifest.files.length !== FILES.length ||
    manifest.content_digest !==
      lengthPrefixedDigest([
        "goppi:baseline-case-exchange-manifest:v2",
        canonicalJson(without(manifest, "content_digest")),
      ])
  )
    fail("NEUTRAL_EXCHANGE_MANIFEST_INVALID")
  const contents = new Map()
  let totalBytes = manifestBytes.byteLength
  for (const [index, claim] of manifest.files.entries()) {
    exactKeys(claim, ["path", "sha256", "bytes"])
    if (
      claim.path !== FILES[index] ||
      !DIGEST.test(claim.sha256) ||
      !Number.isSafeInteger(claim.bytes) ||
      claim.bytes < 1
    )
      fail("NEUTRAL_EXCHANGE_MANIFEST_INVALID")
    totalBytes += claim.bytes
    if (totalBytes > MAX_TOTAL_BYTES) fail("NEUTRAL_EXCHANGE_LIMIT_EXCEEDED")
    const bytes = await boundedRead(join(root, claim.path), claim.bytes)
    if (bytes.byteLength !== claim.bytes || sha256(bytes) !== claim.sha256)
      fail("NEUTRAL_EXCHANGE_FILE_IDENTITY_INVALID")
    contents.set(claim.path, bytes)
  }
  const exported = parseJson(contents.get("export.json"))
  const scope = parseJson(contents.get("scope.json"))
  const schema = parseJson(contents.get("schema.json"))
  const rows = parseRows(contents.get("rows.jsonl"))
  validateCrosslinks(manifest, exported, scope, rows, schema)
  return { root, manifest, manifest_sha256: sha256(manifestBytes), exported, scope, rows }
}

export function interpretProductBaselineExchangeV2(exchange) {
  const metadata = new Map(exchange.scope.cases.map((item) => [item.case_id, item]))
  const families = new Map()
  const sourceKinds = new Map()
  for (const row of exchange.rows) {
    const item = metadata.get(row.case_id)
    if (item === undefined) fail("NEUTRAL_EXCHANGE_SCOPE_INVALID")
    count(families, item.family, row.outcome.primary_status)
    count(sourceKinds, item.source_kind, row.outcome.primary_status)
  }
  return {
    schema: "goppi.product_baseline_neutral_interpretation.v1",
    source_manifest_sha256: exchange.manifest_sha256,
    source_manifest_digest: exchange.manifest.content_digest,
    scope_content_digest: exchange.scope.content_digest,
    evalset_classification: exchange.scope.approved.classification,
    selected_split: "explore",
    row_count: exchange.rows.length,
    counts: countRows(exchange.rows),
    family_groups: grouped(families),
    source_kind_groups: grouped(sourceKinds),
    claims: {
      source_claims_verified: false,
      statistical_inference_performed: false,
      paired_effect_claimed: false,
      real_world_generalization_claimed: false,
      approval_or_deployment_authority: false,
    },
  }
}

function validateCrosslinks(manifest, exported, scope, rows, schema) {
  validateExportShape(exported)
  validateScopeShape(scope)
  if (
    exported?.schema !== "goppi.baseline_case_exchange.export.v2" ||
    exported.format_scope !== "single_product_baseline_run_with_approved_scope" ||
    exported.status !== "complete" ||
    scope?.schema !== "goppi.baseline_case_exchange.scope.v1" ||
    schema?.title !== "goppi baseline case exchange v2" ||
    scope.content_digest !==
      lengthPrefixedDigest([
        "goppi:baseline-case-exchange-scope:v1",
        canonicalJson(without(scope, "content_digest")),
      ]) ||
    manifest.scope_content_digest !== scope.content_digest ||
    exported.source?.scope_content_digest !== scope.content_digest ||
    exported.source?.evalset_digest !== scope.approved?.evalset_digest ||
    manifest.source_result_digest !== exported.source?.result_digest ||
    manifest.format_scope !== exported.format_scope ||
    scope.selection?.split !== "explore" ||
    !Array.isArray(scope.selection.case_ids) ||
    !Array.isArray(scope.cases) ||
    scope.selection.case_ids.length !== rows.length ||
    scope.cases.length !== rows.length ||
    scope.exclusions?.private_truth_included !== false ||
    scope.exclusions?.confirm_case_metadata_included !== false ||
    scope.exclusions?.instructions_included !== false ||
    scope.exclusions?.source_references_included !== false ||
    scope.exclusions?.reviewer_details_included !== false ||
    scope.exclusions?.benchmark_claims !== "prohibited" ||
    !["synthetic_fixture", "curated_development"].includes(scope.approved?.classification)
  )
    fail("NEUTRAL_EXCHANGE_SCOPE_INVALID")
  const ids = new Set()
  for (const [index, row] of rows.entries()) {
    validateRowShape(row)
    const selected = scope.selection.case_ids[index]
    const metadata = scope.cases[index]
    if (
      row?.schema !== "goppi.baseline_case_exchange.row.v2" ||
      row.case_id !== selected ||
      metadata?.case_id !== selected ||
      row.split !== "explore" ||
      row.arm !== "baseline" ||
      row.repeat_index !== 0 ||
      row.source_result_digest !== exported.source.result_digest ||
      row.source_result_schema !== exported.source.result_schema ||
      row.run_id !== exported.source.run_id ||
      canonicalJson(row.runner) !== canonicalJson(exported.source.runner) ||
      !["observed_true", "observed_false", "missing"].includes(row.outcome?.primary_status) ||
      ids.has(selected)
    )
      fail("NEUTRAL_EXCHANGE_ROW_INVALID")
    ids.add(selected)
  }
  if (
    exported.counts.planned !== rows.length ||
    canonicalJson(exported.counts) !== canonicalJson(countRows(rows))
  )
    fail("NEUTRAL_EXCHANGE_COUNT_INVALID")
}

function validateExportShape(value) {
  exactKeys(value, [
    "schema",
    "format_scope",
    "status",
    "generated_at",
    "include_answers",
    "source",
    "counts",
    "aggregate_cost",
    "claims",
  ])
  exactKeys(value.source, [
    "alias",
    "run_id",
    "result_digest",
    "result_schema",
    "preparation_digest",
    "evalset_digest",
    "scope_content_digest",
    "runner",
    "snapshot_material",
    "local_authenticated_source_checked",
    "authenticity_scope",
  ])
  exactKeys(value.source.runner, [
    "profile",
    "support_scope",
    "provider_authentication_verified",
    "provider_billing_verified",
  ])
  exactKeys(value.source.snapshot_material, [
    "bind_schema",
    "source_digest",
    "graph_digest",
    "materialization_binding_digest",
    "data_identity_digest",
  ])
  exactKeys(value.counts, ["planned", "observed_true", "observed_false", "missing"])
  exactKeys(value.aggregate_cost, [
    "status",
    "value",
    "unit",
    "source",
    "lower_bound",
    "provider_authentication_verified",
    "provider_billing_verified",
    "provider_billing_cap",
    "missing_values_are_zero",
  ])
  exactKeys(value.claims, [
    "model_contacted_by_exporter",
    "network_contacted_by_exporter",
    "source_project_modified_by_exporter",
    "paired_effect_claimed",
    "human_approval_claimed",
    "conditions_comparability_claimed",
    "producer_scores_independently_regraded",
    "native_receipt_authentication_checked_by_exporter",
    "provider_authentication_verified",
    "provider_billing_verified",
  ])
  if (
    value.source.local_authenticated_source_checked !== true ||
    value.source.authenticity_scope !== "same_local_integrity_key_operator" ||
    value.source.runner.provider_authentication_verified !== false ||
    value.source.runner.provider_billing_verified !== false ||
    !validSnapshotMaterial(value.source.snapshot_material, value.source.result_schema) ||
    value.aggregate_cost.provider_authentication_verified !== false ||
    value.aggregate_cost.provider_billing_verified !== false ||
    value.aggregate_cost.provider_billing_cap !== false ||
    value.aggregate_cost.missing_values_are_zero !== false ||
    Object.values(value.claims).some((claim) => claim !== false)
  )
    fail("NEUTRAL_EXCHANGE_EXPORT_INVALID")
}

function validSnapshotMaterial(value, resultSchema) {
  const v1 = value.bind_schema === "goppi.native_harness_snapshot_bind.v1"
  const v2 = value.bind_schema === "goppi.native_harness_snapshot_bind.v2"
  if (!DIGEST.test(value.source_digest) || (!v1 && !v2)) return false
  if (v1)
    return (
      resultSchema === "goppi.baseline_discovery_result.v1" &&
      value.graph_digest === null &&
      value.materialization_binding_digest === null &&
      value.data_identity_digest === null
    )
  return (
    resultSchema === "goppi.baseline_discovery_result.v2" &&
    DIGEST.test(value.graph_digest) &&
    DIGEST.test(value.materialization_binding_digest) &&
    DIGEST.test(value.data_identity_digest)
  )
}

function validateScopeShape(value) {
  exactKeys(value, ["schema", "approved", "selection", "cases", "exclusions", "content_digest"])
  exactKeys(value.approved, [
    "draft_digest",
    "evalset_digest",
    "approval_receipt_digest",
    "split_policy_digest",
    "assignment_digest",
    "classification",
  ])
  exactKeys(value.selection, ["split", "case_ids"])
  exactKeys(value.exclusions, [
    "benchmark_claims",
    "private_truth_included",
    "confirm_case_metadata_included",
    "instructions_included",
    "source_references_included",
    "reviewer_details_included",
  ])
  if (!Array.isArray(value.cases)) fail("NEUTRAL_EXCHANGE_SCOPE_INVALID")
  for (const item of value.cases) {
    exactKeys(item, [
      "case_id",
      "family",
      "source_kind",
      "case_content_digest",
      "verifier_id",
      "verifier_digest",
      "verifier_outcome",
    ])
    if (
      typeof item.case_id !== "string" ||
      typeof item.family !== "string" ||
      !["git_pr", "manual", "synthetic"].includes(item.source_kind) ||
      !DIGEST.test(item.case_content_digest) ||
      typeof item.verifier_id !== "string" ||
      !DIGEST.test(item.verifier_digest) ||
      !["binary", "scalar"].includes(item.verifier_outcome)
    )
      fail("NEUTRAL_EXCHANGE_SCOPE_INVALID")
  }
}

function validateRowShape(row) {
  exactKeys(row, [
    "schema",
    "source_result_digest",
    "source_result_schema",
    "run_id",
    "case_id",
    "split",
    "arm",
    "repeat_index",
    "runner",
    "observation_id",
    "observation_manifest_digest",
    "outcome",
    "attempt",
    "usage",
    "answer",
  ])
  exactKeys(row.runner, [
    "profile",
    "support_scope",
    "provider_authentication_verified",
    "provider_billing_verified",
  ])
  exactKeys(row.outcome, [
    "primary_status",
    "reason",
    "producer_recorded",
    "independently_regraded",
  ])
  exactKeys(row.attempt, [
    "status",
    "attempt_id",
    "request_digest",
    "receipt_digest",
    "termination_reason",
    "duration_ms",
    "local_receipt_content_digest_checked",
  ])
  exactKeys(row.usage, [
    "status",
    "input_tokens",
    "output_tokens",
    "total_tokens",
    "cache_read_tokens",
    "cache_write_tokens",
    "reported_cost",
    "cost_unit",
    "source",
    "lower_bound",
    "provider_authentication_verified",
    "provider_billing_verified",
    "missing_values_are_zero",
  ])
  const answerKeys = row.answer?.included
    ? ["included", "availability", "value"]
    : ["included", "availability"]
  exactKeys(row.answer, answerKeys)
  const runner = row.runner
  const runnerValid =
    (runner.profile === "deterministic_node_conformance" &&
      runner.support_scope === "deterministic_conformance") ||
    (runner.profile === "pi_0_84_4" && runner.support_scope === "existing_pi") ||
    (runner.profile === "claude_code_2_1_283_preview" &&
      runner.support_scope === "preview_protocol")
  if (
    !runnerValid ||
    runner.provider_authentication_verified !== false ||
    runner.provider_billing_verified !== false ||
    row.outcome.producer_recorded !== true ||
    row.outcome.independently_regraded !== false ||
    typeof row.outcome.reason !== "string" ||
    row.usage.provider_authentication_verified !== false ||
    row.usage.provider_billing_verified !== false ||
    row.usage.missing_values_are_zero !== false ||
    row.usage.cost_unit !== "USD" ||
    (runner.profile === "claude_code_2_1_283_preview" &&
      ![
        "claude_cli_reported",
        "runner_unknown_cost",
        "product_result_stores_aggregate_only",
      ].includes(row.usage.source)) ||
    (runner.profile === "pi_0_84_4" && row.usage.source === "claude_cli_reported") ||
    (runner.profile === "deterministic_node_conformance" &&
      !["product_result_stores_aggregate_only"].includes(row.usage.source)) ||
    typeof row.answer.included !== "boolean" ||
    (row.answer.included && row.answer.availability !== "included_private") ||
    (!row.answer.included && row.answer.availability === "included_private")
  )
    fail("NEUTRAL_EXCHANGE_ROW_INVALID")
}

function count(map, category, status) {
  const value = map.get(category) ?? { observed_true: 0, observed_false: 0, missing: 0 }
  value[status] += 1
  map.set(category, value)
}

function grouped(map) {
  return [...map.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([category, counts]) => ({
      category,
      ...counts,
      cases: Object.values(counts).reduce((a, b) => a + b, 0),
    }))
}

function countRows(rows) {
  return {
    planned: rows.length,
    observed_true: rows.filter((row) => row.outcome.primary_status === "observed_true").length,
    observed_false: rows.filter((row) => row.outcome.primary_status === "observed_false").length,
    missing: rows.filter((row) => row.outcome.primary_status === "missing").length,
  }
}

function parseRows(bytes) {
  const text = Buffer.from(bytes).toString("utf8")
  if (!text.endsWith("\n")) fail("NEUTRAL_EXCHANGE_ROWS_INVALID")
  const lines = text.trimEnd().split("\n")
  if (lines.length < 1 || lines.length > 400) fail("NEUTRAL_EXCHANGE_LIMIT_EXCEEDED")
  return lines.map((line) => JSON.parse(line))
}

async function boundedRead(path, maximum) {
  const stats = await lstat(path)
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size < 1 || stats.size > maximum)
    fail("NEUTRAL_EXCHANGE_FILE_INVALID")
  return readFile(path)
}

function parseJson(bytes) {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"))
  } catch {
    fail("NEUTRAL_EXCHANGE_JSON_INVALID")
  }
}

function exactKeys(value, keys) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    fail("NEUTRAL_EXCHANGE_SHAPE_INVALID")
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index]))
    fail("NEUTRAL_EXCHANGE_SHAPE_INVALID")
}

function without(value, key) {
  return Object.fromEntries(Object.entries(value).filter(([name]) => name !== key))
}

function sha256(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}

function lengthPrefixedDigest(parts) {
  const hash = createHash("sha256")
  for (const part of parts) {
    hash.update(String(Buffer.byteLength(part, "utf8")))
    hash.update(":")
    hash.update(part)
  }
  return `sha256:${hash.digest("hex")}`
}

function canonicalJson(value) {
  if (value === null) return "null"
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (typeof value === "object")
    return `{${Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`)
      .join(",")}}`
  if (["string", "number", "boolean"].includes(typeof value)) return JSON.stringify(value)
  fail("NEUTRAL_EXCHANGE_CANONICAL_INVALID")
}

function fail(code) {
  throw new TypeError(code)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2)
    if (args.length !== 2 || args[0] !== "--exchange") fail("NEUTRAL_EXCHANGE_USAGE_INVALID")
    const exchange = await readProductBaselineExchangeV2(resolve(args[1]))
    process.stdout.write(`${JSON.stringify(interpretProductBaselineExchangeV2(exchange))}\n`)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "NEUTRAL_EXCHANGE_FAILED"}\n`)
    process.exitCode = 2
  }
}
