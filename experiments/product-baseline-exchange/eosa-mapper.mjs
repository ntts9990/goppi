#!/usr/bin/env node

import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

import {
  interpretProductBaselineExchangeV2,
  readProductBaselineExchangeV2,
} from "./neutral-consumer.mjs"

export async function mapProductBaselineExchangeToEosa(exchangeRoot) {
  const exchange = await readProductBaselineExchangeV2(exchangeRoot)
  const interpretation = interpretProductBaselineExchangeV2(exchange)
  const primary = [...exchange.scope.selection.case_ids]
  const plannedSlots = primary.flatMap((caseId) =>
    ["baseline", "candidate"].map((arm) => ({ case_id: caseId, arm, repeat: 0 })),
  )
  const baselineByCase = new Map(exchange.rows.map((row) => [row.case_id, row]))
  const slotRecords = primary.flatMap((caseId) => {
    const row = baselineByCase.get(caseId)
    if (row === undefined) fail("EOSA_MAPPING_ROW_MISSING")
    const baseline = {
      case_id: caseId,
      arm: "baseline",
      repeat: 0,
      ...(row.outcome.primary_status === "missing"
        ? { missing_reason: missingReason(row.outcome.reason) }
        : { outcome: row.outcome.primary_status === "observed_true" ? 1 : 0 }),
      source_reason: boundedReason(row.outcome.reason),
    }
    return [
      baseline,
      {
        case_id: caseId,
        arm: "candidate",
        repeat: 0,
        missing_reason: "not_started",
        source_reason: "candidate_not_executed_baseline_only",
      },
    ]
  })
  const evaluatorId = lengthPrefixedDigest([
    "goppi:product-baseline-exchange-evaluator:v1",
    canonicalJson(
      exchange.scope.cases.map((item) => ({
        case_id: item.case_id,
        verifier_id: item.verifier_id,
        verifier_digest: item.verifier_digest,
        verifier_outcome: item.verifier_outcome,
      })),
    ),
  ])
  const pairedInput = {
    schema: "paired_binary_input.v1",
    source: {
      producer: "goppi-product-baseline-exchange",
      version: exchange.manifest.schema,
      run_id: exchange.exported.source.run_id,
    },
    outcome_definition: {
      name: "producer_recorded_binary_task_success",
      positive_means: "the sealed producer verifier recorded binary success",
    },
    metadata: {
      baseline_context_id: exchange.exported.source.result_digest,
      candidate_context_id: "not_available_baseline_only",
      evaluator_id: evaluatorId,
      evalset_classification: exchange.scope.approved.classification,
      scope_content_digest: exchange.scope.content_digest,
      snapshot_source_digest: exchange.exported.source.snapshot_material.source_digest,
      workspace_graph_digest:
        exchange.exported.source.snapshot_material.graph_digest ?? "not_applicable_legacy_v1",
      materialization_binding_digest:
        exchange.exported.source.snapshot_material.materialization_binding_digest ??
        "not_applicable_legacy_v1",
      data_identity_digest:
        exchange.exported.source.snapshot_material.data_identity_digest ??
        "not_applicable_legacy_v1",
      mapping_scope: "baseline_only_candidate_explicitly_not_started",
    },
    primary_case_ids: primary,
    planned_slots: plannedSlots,
    slot_records: slotRecords,
  }
  const policy = {
    schema: "paired_binary_policy.v1",
    seed: Number.parseInt(exchange.scope.content_digest.slice(7, 20), 16),
    permutation_iterations: 10_000,
    bootstrap_iterations: 1_000,
    confidence: 0.95,
    max_work: primary.length * 11_000,
    assumptions: {
      independent_units: false,
      sign_flip_invariance: false,
      // A missing row, for example of a run that stopped early, is not missing by chance.
      fixed_sample: exchange.rows.every((row) => row.outcome.primary_status !== "missing"),
    },
  }
  const familyGroups = groups(exchange.scope.cases, "family")
  const sourceKindGroups = groups(exchange.scope.cases, "source_kind")
  return {
    schema: "goppi.product_baseline_eosa_mapping.v1",
    status: "mapped_not_analyzed",
    source_manifest_sha256: exchange.manifest_sha256,
    source_manifest_digest: exchange.manifest.content_digest,
    scope_content_digest: exchange.scope.content_digest,
    paired_input: pairedInput,
    policy,
    family_groups: familyGroups,
    source_kind_groups: sourceKindGroups,
    neutral_interpretation_digest: sha256(Buffer.from(canonicalJson(interpretation))),
    counts: {
      primary_cases: primary.length,
      planned_slots: plannedSlots.length,
      baseline_records: primary.length,
      candidate_not_started_records: primary.length,
    },
    claims: {
      source_claims_verified: false,
      assumptions_verified: false,
      candidate_executed: false,
      paired_effect_claimed: false,
      analysis_performed: false,
      approval_or_deployment_authority: false,
    },
  }
}

function groups(cases, field) {
  const categories = new Map()
  for (const item of cases) {
    const category = item[field]
    const members = categories.get(category) ?? []
    members.push(item.case_id)
    categories.set(category, members)
  }
  return [
    ...[...categories.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([category, case_ids]) => ({ category, case_ids })),
    { category: null, case_ids: [] },
  ]
}

function missingReason(reason) {
  if (reason.includes("verifier")) return "verifier"
  if (reason.includes("not_started")) return "not_started"
  if (reason.includes("infra") || reason.includes("transport")) return "infra"
  return "unknown"
}

function boundedReason(value) {
  return value.length <= 128 ? value : value.slice(0, 128)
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
  fail("EOSA_MAPPING_CANONICAL_INVALID")
}

function fail(code) {
  throw new TypeError(code)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2)
    if (args.length !== 2 || args[0] !== "--exchange") fail("EOSA_MAPPING_USAGE_INVALID")
    process.stdout.write(
      `${JSON.stringify(await mapProductBaselineExchangeToEosa(resolve(args[1])))}\n`,
    )
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "EOSA_MAPPING_FAILED"}\n`)
    process.exitCode = 2
  }
}
