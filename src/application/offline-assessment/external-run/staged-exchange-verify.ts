import { createHash } from "node:crypto"
import { isAbsolute, resolve } from "node:path"
import type { z } from "zod"

import { canonicalJson } from "../../../content-addressing/canonical-json.js"
import { exactUtf8 } from "../../../content-addressing/exact-utf8.js"
import { calculateLengthPrefixedSha256 } from "../../../content-addressing/length-prefixed-sha256.js"
import { ExternalFixedConditionSchema } from "../../../contracts/external-run.js"
import { calculateCommonPaired } from "../../../measurement/common-paired.js"
import { readStableDirectory } from "../../../project/stable-directory-reader.js"
import { EXTERNAL_STAGE_CLAIMS } from "./staged-contract.js"
import {
  EXTERNAL_STAGED_FILES,
  EXTERNAL_STAGED_MAX_BYTES,
  EXTERNAL_STAGED_SCOPE,
  ExternalStagedDocumentSchema,
  ExternalStagedExchangeError,
  ExternalStagedManifestSchema,
  ExternalStagedVerificationSchema,
  externalStagedManifestDigest,
  externalStagedSchemaBytes,
} from "./staged-exchange-contract.js"
import {
  classifyStage,
  STAGED_REVIEW_SEQUENCE,
  stageCondition,
  stagedStageGateSequence,
  stageEffectRead,
  stageResult,
  stageStatistics,
} from "./staged-rules.js"

type Document = z.infer<typeof ExternalStagedDocumentSchema>
type Stage = Document["stages"][number]
const order = ["same_batch", "held_in", "held_out"] as const
const hash = (data: Uint8Array) => `sha256:${createHash("sha256").update(data).digest("hex")}`
const digest = (domain: string, value: unknown) =>
  calculateLengthPrefixedSha256([domain, canonicalJson(value)])
const reject = (): never => {
  throw new ExternalStagedExchangeError()
}

function parseCanonical(data: Buffer): unknown {
  const text = exactUtf8(data)
  if (text === null || !text.endsWith("\n")) return reject()
  const value: unknown = JSON.parse(text)
  if (Buffer.compare(data, Buffer.from(`${canonicalJson(value)}\n`)) !== 0) return reject()
  return value
}

function conditionOf(stage: Stage, caseId: string) {
  return stageCondition(
    stage,
    (["baseline", "candidate"] as const).map((arm) => {
      const row = primaryRow(stage, caseId, arm)
      return row.attachment_digest === null ? undefined : row.invariant_value
    }),
  )
}
function primaryRow(stage: Stage, caseId: string, arm: "baseline" | "candidate") {
  const row = stage.rows.find(
    (item) => item.case_id === caseId && item.arm === arm && item.repeat_index === 0,
  )
  return row ?? reject()
}

function checkRows(stage: Stage): void {
  if (stage.planned_slots !== stage.case_ids.length * stage.repeats * 2) reject()
  if (
    new Set(stage.case_ids).size !== stage.case_ids.length ||
    stage.case_ids.some(
      (caseId, index) =>
        index > 0 &&
        Buffer.compare(Buffer.from(stage.case_ids[index - 1] ?? ""), Buffer.from(caseId)) >= 0,
    )
  )
    reject()
  const slots = stage.case_ids.flatMap((caseId) =>
    (["baseline", "candidate"] as const).flatMap((arm) =>
      Array.from({ length: stage.repeats }, (_, repeat) => ({ caseId, arm, repeat })),
    ),
  )
  if (stage.rows.length !== slots.length) reject()
  const mismatchCases = new Set(
    stage.case_ids.filter((caseId) => conditionOf(stage, caseId).mismatch),
  )
  for (const [index, row] of stage.rows.entries()) {
    const expectedSlot = slots[index]
    if (expectedSlot === undefined) throw new ExternalStagedExchangeError()
    const attached = row.attachment_digest !== null
    const graded = row.grade_digest !== null
    const observed = row.grade_status === "observed"
    const excluded =
      row.repeat_index === 0 &&
      stage.invariant_mismatch === "exclude" &&
      mismatchCases.has(row.case_id)
    const expectedState = observed
      ? "graded_observed"
      : graded
        ? "graded_missing"
        : row.reservation_count === 0
          ? "not_started"
          : row.reservation_count > row.max_infra_retries
            ? "abandoned_retry_limit"
            : "abandoned"
    const expectedOrigin = observed
      ? stage.verifier_profile === "goppi_exact_match_v1"
        ? "goppi_verifier_recomputed"
        : "external_judgment_transcribed"
      : "not_evaluated"
    const result = stageResult({ graded, value: row.grade_value, excluded })
    const expectedResult =
      result.status === "observed" ? { ...result, value_kind: "binary" } : result
    if (
      row.slot_key !==
        `${stage.stage}:${expectedSlot.caseId}:${expectedSlot.arm}:${expectedSlot.repeat}` ||
      row.stage !== stage.stage ||
      row.case_id !== expectedSlot.caseId ||
      row.arm !== expectedSlot.arm ||
      row.repeat_index !== expectedSlot.repeat ||
      row.primary_inference !== (row.repeat_index === 0) ||
      row.max_infra_retries !== stage.max_infra_retries ||
      row.reservation_count > row.max_infra_retries + 1 ||
      row.reserved !== row.reservation_count > 0 ||
      row.terminal_state !== expectedState ||
      (row.attachment_sequence === null) !== !attached ||
      (row.grade_sequence === null) !== !graded ||
      (row.grade_sequence !== null &&
        row.attachment_sequence !== null &&
        row.grade_sequence <= row.attachment_sequence) ||
      (attached && !row.reserved) ||
      (attached && !graded) ||
      (!attached && (row.invariant_value !== null || graded)) ||
      (row.grade_status === null) !== !graded ||
      row.grade_reason !== (graded && !observed ? "verifier" : null) ||
      observed !== (row.grade_value !== null) ||
      canonicalJson(row.result) !== canonicalJson(expectedResult) ||
      row.outcome_origin !== expectedOrigin ||
      row.trajectory_availability !== "unsupported"
    )
      reject()
    if (graded) {
      const value = observed
        ? { status: "observed", outcome_origin: expectedOrigin, value: row.grade_value }
        : { status: "missing", outcome_origin: "not_evaluated", reason: "verifier" }
      if (
        row.grade_digest !==
        digest("goppi:external-staged-grade-ref:v1", {
          slot: { stage: row.stage, case_id: row.case_id, arm: row.arm, repeat: row.repeat_index },
          sequence: row.grade_sequence,
          value,
        })
      )
        reject()
    }
  }
}

function expectedEvidence(stage: Stage, document: Document) {
  const evidence = stage.evidence
  if (evidence === null) return reject()
  const rows = stage.rows
  const slots = rows.map((row) => ({
    stage: row.stage,
    case_id: row.case_id,
    arm: row.arm,
    repeat: row.repeat_index,
  }))
  const commonArm = ({ result }: Stage["rows"][number]) =>
    result.status === "observed" ? { status: result.status, value: result.value } : result
  const statistics = stageStatistics(stage, (caseId) => ({
    baseline: commonArm(primaryRow(stage, caseId, "baseline")),
    candidate: commonArm(primaryRow(stage, caseId, "candidate")),
  }))
  const conditions = stage.case_ids.map((caseId) => conditionOf(stage, caseId))
  const conditionsRead = conditions.some((item) => item.mismatch)
    ? "fail"
    : conditions.every((item) => item.complete)
      ? "pass"
      : "not_measured"
  const controlsRead = rows.every((row) => row.grade_status === "observed")
    ? "pass"
    : "not_measured"
  const effectRead = stageEffectRead(stage, statistics)
  const reads = [conditionsRead, controlsRead, effectRead]
  const methods = [
    "verified_external_fixed_condition.v1",
    "goppi_sealed_verifier_controls.v1",
    "goppi_common_paired_gate.v1",
  ]
  const expectedSignals = EXTERNAL_STAGE_CLAIMS.map((claimId, index) => ({
    kind: "reliability",
    claim_id: claimId,
    read: reads[index],
    method: methods[index],
    score: reads[index] === "pass" ? 1 : 0,
  }))
  const transcribed = rows.filter(
    (row) => row.outcome_origin === "external_judgment_transcribed",
  ).length
  const recomputed = rows.filter((row) => row.outcome_origin === "goppi_verifier_recomputed").length
  const originCounts = {
    transcribed,
    recomputed,
    not_evaluated: rows.length - transcribed - recomputed,
    transcription_coverage:
      transcribed === 0 ? "none" : transcribed === rows.length ? "all" : "partial",
  }
  const expectedLimitations = [
    "external_execution_not_observed",
    "declaration_before_execution_unverified",
    "reviewer_identity_unverified",
    "confirmation_not_established",
    ...(transcribed > 0 ? ["external_judgment_transcribed"] : []),
  ]
  const payload = { ...evidence }
  delete (payload as Partial<typeof payload>).content_digest
  if (
    evidence.import_alias !== document.import_id ||
    evidence.declaration_digest !== document.declaration_digest ||
    evidence.stage !== stage.stage ||
    evidence.stage_plan_digest !== stage.stage_plan_digest ||
    evidence.gate_policy_digest !== document.gate_claim_policy.content_digest ||
    evidence.verifier_profile !== stage.verifier_profile ||
    evidence.outcome_origin !==
      (stage.verifier_profile === "goppi_exact_match_v1"
        ? "goppi_verifier_recomputed"
        : "external_judgment_transcribed") ||
    canonicalJson(evidence.origin_counts) !== canonicalJson(originCounts) ||
    evidence.slot_roster_digest !== digest("goppi:external-stage-roster:v1", slots) ||
    evidence.attachment_set_digest !==
      digest(
        "goppi:external-stage-attachments:v1",
        rows.map((row) => ({
          slot: { stage: row.stage, case_id: row.case_id, arm: row.arm, repeat: row.repeat_index },
          sequence: row.attachment_sequence,
          file_sha256: row.attachment_digest,
        })),
      ) ||
    evidence.grade_set_digest !==
      digest(
        "goppi:external-stage-grades:v1",
        rows.map((row) => ({
          slot: { stage: row.stage, case_id: row.case_id, arm: row.arm, repeat: row.repeat_index },
          sequence: row.grade_sequence,
          value:
            row.grade_status === "observed"
              ? { status: "observed", outcome_origin: row.outcome_origin, value: row.grade_value }
              : row.grade_status === "missing"
                ? { status: "missing", outcome_origin: "not_evaluated", reason: "verifier" }
                : null,
        })),
      ) ||
    evidence.statistics_result_digest !==
      digest("goppi:external-stage-statistics:v1", statistics) ||
    canonicalJson(evidence.signals) !== canonicalJson(expectedSignals) ||
    canonicalJson(evidence.limitations) !== canonicalJson(expectedLimitations) ||
    evidence.hard_failures.length !== 0 ||
    evidence.content_digest !== digest("goppi:external-staged-evidence:v1", payload)
  )
    reject()
  return evidence
}

function checkStages(document: Document) {
  const seen = new Set<string>()
  for (const stage of document.stages) {
    if (
      stage.planned_slots !== stage.case_ids.length * stage.repeats * 2 ||
      !ExternalFixedConditionSchema.safeParse(stage.invariant_expected).success ||
      new Set(stage.case_ids).size !== stage.case_ids.length ||
      stage.case_ids.some(
        (caseId, index) =>
          index > 0 &&
          Buffer.compare(Buffer.from(stage.case_ids[index - 1] ?? ""), Buffer.from(caseId)) >= 0,
      )
    )
      reject()
    const claims = document.gate_claim_policy.required_claims[stage.stage]
      .map((item) => item.claim_id)
      .sort()
    if (
      claims.length !== EXTERNAL_STAGE_CLAIMS.length ||
      claims.some((claim, index) => claim !== EXTERNAL_STAGE_CLAIMS[index]) ||
      (stage.stage === "held_out" && stage.case_ids.some((caseId) => seen.has(caseId)))
    )
      reject()
    try {
      calculateCommonPaired(
        {
          schema: "goppi_eosa.paired_binary_common_input.v1",
          stage: stage.stage,
          split: stage.split,
          primary_repeat_index: 0,
          additional_repeat_slots_excluded: stage.case_ids.length * (stage.repeats - 1) * 2,
          cases: stage.case_ids.map((caseId) => ({
            case_id: caseId,
            baseline: { status: "missing", reason: "not_started" },
            candidate: { status: "missing", reason: "not_started" },
          })),
        },
        stage.statistics_policy,
      )
    } catch {
      reject()
    }
    for (const caseId of stage.case_ids) seen.add(caseId)
  }
  let blockedReason: "earlier_stage_indeterminate" | "earlier_stage_rejected" | null = null
  let rows = 0
  let previousBoundary = STAGED_REVIEW_SEQUENCE
  for (const [index, stage] of document.stages.entries()) {
    if (
      stage.stage !== order[index] ||
      stage.split !== (stage.stage === "held_out" ? "confirm" : "explore")
    )
      reject()
    if (blockedReason !== null) {
      if (
        stage.execution_status !== "not_run" ||
        stage.rows.length !== 0 ||
        stage.evidence !== null ||
        stage.gate !== null ||
        stage.not_run_reason !== blockedReason
      )
        reject()
      continue
    }
    if (
      stage.execution_status !== "evaluated" ||
      stage.not_run_reason !== null ||
      stage.gate === null
    )
      reject()
    checkRows(stage)
    // One journal numbers its events consecutively from review through each stage's reserves,
    // attachments, grades, close, evidence, and gate, within the staged journal event limit.
    previousBoundary = stagedStageGateSequence(previousBoundary, stage.rows) ?? reject()
    rows += stage.rows.length
    const evidence = expectedEvidence(stage, document)
    const result = classifyStage(document.gate_claim_policy, stage.stage, evidence)
    const next = order[index + 1] ?? null
    const reason =
      next === null || result.classification === "screened"
        ? null
        : result.classification === "rejected"
          ? "earlier_stage_rejected"
          : "earlier_stage_indeterminate"
    const gate = stage.gate
    if (gate === null) throw new ExternalStagedExchangeError()
    if (
      gate.stage !== stage.stage ||
      gate.evidence_digest !== evidence.content_digest ||
      gate.classification !== result.classification ||
      canonicalJson(gate.reason_codes) !== canonicalJson(result.reason_codes) ||
      gate.next_stage !== next ||
      gate.not_run_reason !== reason
    )
      reject()
    blockedReason = reason
  }
  if (
    document.counts.row_count !== rows ||
    document.counts.unsupported_units !== rows ||
    document.counts.planned_slots !==
      document.stages.reduce((total, stage) => total + stage.planned_slots, 0)
  )
    reject()
}

export async function isExternalStagedExchange(inputRoot: string): Promise<boolean> {
  try {
    const read = await readStableDirectory({
      root: inputRoot,
      files: EXTERNAL_STAGED_FILES.map((name) => ({
        name,
        maxBytes: name === "stages.json" ? EXTERNAL_STAGED_MAX_BYTES : 1_048_576,
      })),
      maxBytes: EXTERNAL_STAGED_MAX_BYTES + 2_097_152,
      maxReadMs: 30_000,
    })
    return read.bytes["schema.json"].equals(externalStagedSchemaBytes())
  } catch {
    return false
  }
}

export async function verifyExternalStagedExchange(inputRoot: string) {
  try {
    if (!isAbsolute(inputRoot) || resolve(inputRoot) !== inputRoot) reject()
    const read = await readStableDirectory({
      root: inputRoot,
      files: EXTERNAL_STAGED_FILES.map((name) => ({
        name,
        maxBytes: name === "stages.json" ? EXTERNAL_STAGED_MAX_BYTES : 1_048_576,
      })),
      maxBytes: EXTERNAL_STAGED_MAX_BYTES + 2_097_152,
      maxReadMs: 30_000,
    })
    if (!read.bytes["schema.json"].equals(externalStagedSchemaBytes())) reject()
    const document = ExternalStagedDocumentSchema.parse(parseCanonical(read.bytes["stages.json"]))
    const manifest = ExternalStagedManifestSchema.parse(parseCanonical(read.bytes["manifest.json"]))
    const { content_digest, ...payload } = manifest
    if (
      manifest.content_digest !== externalStagedManifestDigest(payload) ||
      manifest.import_id !== document.import_id ||
      manifest.declaration_digest !== document.declaration_digest ||
      manifest.assignment_commitment !== document.assignment_binding.assignment_commitment ||
      manifest.format_scope !== EXTERNAL_STAGED_SCOPE
    )
      reject()
    for (const item of manifest.files)
      if (
        item.sha256 !== hash(read.bytes[item.path]) ||
        item.bytes !== read.bytes[item.path].length
      )
        reject()
    checkStages(document)
    await read.assertUnchanged()
    return ExternalStagedVerificationSchema.parse({
      schema: "goppi.external_staged_verification.v1",
      verified: true,
      format_scope: EXTERNAL_STAGED_SCOPE,
      import_id: document.import_id,
      row_count: document.counts.row_count,
      unsupported_units: document.counts.unsupported_units,
      assignment_commitment: document.assignment_binding.assignment_commitment,
      assignment_salt_verified: false,
      stages: document.stages.map((stage) => ({
        stage: stage.stage,
        execution_status: stage.execution_status,
        classification: stage.gate?.classification ?? null,
        not_run_reason: stage.not_run_reason,
      })),
      file_sha256: {
        "stages.json": hash(read.bytes["stages.json"]),
        "schema.json": hash(read.bytes["schema.json"]),
        "manifest.json": hash(read.bytes["manifest.json"]),
      },
      claims: document.claims,
      integrity_scope: "self_consistent_content_closure",
      source_local_authentication_independently_verified: false,
    })
  } catch (cause) {
    if (cause instanceof ExternalStagedExchangeError) throw cause
    throw new ExternalStagedExchangeError({ cause })
  }
}
