import { createHash } from "node:crypto"
import { join } from "node:path"

import { canonicalJson } from "../../../content-addressing/canonical-json.js"
import { exactUtf8 } from "../../../content-addressing/exact-utf8.js"
import { calculateLengthPrefixedSha256 } from "../../../content-addressing/length-prefixed-sha256.js"
import {
  calculateSaltedCommitment,
  SALTED_COMMITMENT_PROFILE,
} from "../../../content-addressing/salted-commitment.js"
import { publishPrivateFileNoReplace, syncDirectory } from "../../../project/private-filesystem.js"
import {
  PrivateSaltPublicationError,
  publishPrivateSaltBeforeExchange,
} from "../../../project/private-salt-publication.js"
import { ExternalRunError } from "./errors.js"
import type { JournalEvent } from "./journal.js"
import { reserveExternalOutput } from "./service.js"
import { readTerminalStagedSnapshot, StageEvidenceSchema, stageNotRunReason } from "./staged.js"
import type { ExternalStagedSpec, ExternalStageSpec } from "./staged-contract.js"
import {
  EXTERNAL_STAGED_SALT_FILE,
  EXTERNAL_STAGED_SCOPE,
  ExternalStagedDocumentSchema,
  ExternalStagedExchangeError,
  ExternalStagedGateSchema,
  ExternalStagedManifestSchema,
  ExternalStagedRowSchema,
  ExternalStagedSaltSchema,
  externalStagedManifestDigest,
  externalStagedSchemaBytes,
} from "./staged-exchange-contract.js"
import { stageCondition, stageResult, stageRules } from "./staged-rules.js"

const order = ["same_batch", "held_in", "held_out"] as const
type Stage = (typeof order)[number]
const sha = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`
const bytes = (value: unknown) => Buffer.from(`${canonicalJson(value)}\n`)
const digest = (domain: string, value: unknown) =>
  calculateLengthPrefixedSha256([domain, canonicalJson(value)])
const key = (slot: { stage: Stage; case_id: string; arm: string; repeat: number }) =>
  `${slot.stage}:${slot.case_id}:${slot.arm}:${slot.repeat}`
const eventFor = (
  events: readonly JournalEvent[],
  kind: string,
  slot: { stage: Stage; case_id: string; arm: string; repeat: number },
) =>
  events.find(
    (event) =>
      event.kind === kind &&
      event.slot !== undefined &&
      key(event.slot as typeof slot) === key(slot),
  )

function stageRows(stage: Stage, spec: ExternalStageSpec, events: readonly JournalEvent[]) {
  const rules = stageRules(spec)
  const mismatched = new Set(
    rules.case_ids.filter(
      (case_id) =>
        stageCondition(
          rules,
          (["baseline", "candidate"] as const).map(
            (arm) =>
              eventFor(events, "attach", { stage, case_id, arm, repeat: 0 })?.value["invariant"],
          ),
        ).mismatch,
    ),
  )
  return spec.cases.flatMap((item) =>
    (["baseline", "candidate"] as const).flatMap((arm) =>
      Array.from({ length: spec.repeats }, (_, repeat) => {
        const slot = { stage, case_id: item.case_id, arm, repeat }
        const reservations = events.filter(
          (event) =>
            event.kind === "reserve" &&
            event.slot !== undefined &&
            key(event.slot as typeof slot) === key(slot),
        )
        const attachment = eventFor(events, "attach", slot)
        const grade = eventFor(events, "grade", slot)
        if (attachment && !grade) throw new ExternalStagedExchangeError()
        const observed = grade?.value["status"] === "observed"
        const excluded =
          repeat === 0 &&
          spec.policy.invariant_mismatch === "exclude" &&
          mismatched.has(item.case_id)
        const gradeValue = observed ? grade?.value["value"] : null
        const result = stageResult({ graded: grade !== undefined, value: gradeValue, excluded })
        const terminal_state = observed
          ? "graded_observed"
          : grade
            ? "graded_missing"
            : reservations.length === 0
              ? "not_started"
              : reservations.length > spec.policy.max_infra_retries
                ? "abandoned_retry_limit"
                : "abandoned"
        return ExternalStagedRowSchema.parse({
          schema: "goppi.external_staged_exchange.row.v1",
          stage,
          slot_key: key(slot),
          case_id: item.case_id,
          arm,
          repeat_index: repeat,
          primary_inference: repeat === 0,
          planned: true,
          reserved: reservations.length > 0,
          reservation_count: reservations.length,
          max_infra_retries: spec.policy.max_infra_retries,
          terminal_state,
          attachment_digest: attachment?.value["file_sha256"] ?? null,
          attachment_sequence: attachment?.sequence ?? null,
          grade_digest: grade
            ? digest("goppi:external-staged-grade-ref:v1", {
                slot,
                sequence: grade.sequence,
                value: grade.value,
              })
            : null,
          grade_sequence: grade?.sequence ?? null,
          grade_status: observed ? "observed" : grade ? "missing" : null,
          grade_value: gradeValue,
          grade_reason: grade && !observed ? "verifier" : null,
          invariant_value:
            typeof attachment?.value["invariant"] === "string"
              ? attachment.value["invariant"]
              : null,
          outcome_origin: observed ? grade?.value["outcome_origin"] : "not_evaluated",
          result: result.status === "observed" ? { ...result, value_kind: "binary" } : result,
          trajectory_availability: "unsupported",
        })
      }),
    ),
  )
}

function terminalStages(spec: ExternalStagedSpec, events: readonly JournalEvent[]) {
  return spec.plan.stages.map((stageSpec, index) => {
    const stage = order[index]
    if (stage === undefined) throw new ExternalStagedExchangeError()
    const gateEvent = events.find(
      (event) => event.kind === "gate" && event.value["stage"] === stage,
    )
    const evidenceEvent = events.find(
      (event) => event.kind === "evidence" && event.value["stage"] === stage,
    )
    const not_run_reason = stageNotRunReason(events, stage)
    const common = {
      ...stageRules(stageSpec),
      stage_plan_digest: digest("goppi:external-stage-plan:v1", stageSpec),
      max_infra_retries: stageSpec.policy.max_infra_retries,
      planned_slots: stageSpec.cases.length * stageSpec.repeats * 2,
    }
    if (gateEvent && evidenceEvent) {
      const evidence = StageEvidenceSchema.parse(evidenceEvent.value)
      const gate = ExternalStagedGateSchema.parse(gateEvent.value)
      return {
        ...common,
        execution_status: "evaluated" as const,
        rows: stageRows(stage, stageSpec, events),
        evidence,
        gate,
        not_run_reason: null,
      }
    }
    if (gateEvent || evidenceEvent || not_run_reason === null)
      throw new ExternalStagedExchangeError()
    return {
      ...common,
      execution_status: "not_run" as const,
      rows: [],
      evidence: null,
      gate: null,
      not_run_reason,
    }
  })
}

export async function exportExternalStagedExchange(
  projectRoot: string,
  alias: string,
  outputRoot: string,
  saltOutput: string,
) {
  try {
    const snapshot = await readTerminalStagedSnapshot(projectRoot, alias)
    const assignment = snapshot.spec.plan.stages.map((item) => ({
      stage: item.stage,
      split: item.split,
      case_ids: item.cases.map((caseItem) => caseItem.case_id),
    }))
    const assignmentCommitment = calculateSaltedCommitment(
      "goppi:external-staged-assignment:v1",
      Buffer.from(snapshot.assignmentSalt, "base64"),
      canonicalJson(assignment),
    )
    const saltRecord = ExternalStagedSaltSchema.parse({
      schema: "goppi.external_staged_assignment_salt.v1",
      declaration_digest: snapshot.specDigest,
      assignment_commitment: assignmentCommitment,
      salt: snapshot.assignmentSalt,
    })
    const stages = terminalStages(snapshot.spec, snapshot.events)
    const row_count = stages.reduce((sum, stage) => sum + stage.rows.length, 0)
    const document = ExternalStagedDocumentSchema.parse({
      schema: "goppi.external_staged_exchange.document.v1",
      format_scope: EXTERNAL_STAGED_SCOPE,
      status: "terminal",
      import_id: alias,
      declaration_digest: snapshot.specDigest,
      runner: snapshot.spec.runner,
      gate_claim_policy: snapshot.spec.gate_claim_policy,
      assignment_binding: {
        commitment_profile: SALTED_COMMITMENT_PROFILE,
        assignment_commitment: assignmentCommitment,
      },
      stages,
      counts: {
        planned_slots: stages.reduce((sum, stage) => sum + stage.planned_slots, 0),
        row_count,
        unsupported_units: row_count,
      },
      claims: {
        execution_observed_by_goppi: false,
        declaration_precedes_attachment: true,
        declaration_precedes_external_execution: "unverified",
        reviewer_identity_authenticated: false,
        independent_provenance_established: false,
        confirmed: false,
        human_review: "required",
        merge_authorized: false,
      },
    })
    const members = { "stages.json": bytes(document), "schema.json": externalStagedSchemaBytes() }
    const payload = ExternalStagedManifestSchema.omit({ content_digest: true }).parse({
      schema: "goppi.external_staged_exchange.manifest.v1",
      format_scope: EXTERNAL_STAGED_SCOPE,
      import_id: alias,
      declaration_digest: snapshot.specDigest,
      assignment_commitment: assignmentCommitment,
      files: (["stages.json", "schema.json"] as const).map((path) => ({
        path,
        sha256: sha(members[path]),
        bytes: members[path].length,
      })),
    })
    const manifest = ExternalStagedManifestSchema.parse({
      ...payload,
      content_digest: externalStagedManifestDigest(payload),
    })
    await publishPrivateSaltBeforeExchange({
      projectRoot,
      exchangeOutput: outputRoot,
      saltOutput,
      saltFile: EXTERNAL_STAGED_SALT_FILE,
      saltBytes: bytes(saltRecord),
      maxSaltBytes: 1024,
    })
    const root = await reserveExternalOutput(projectRoot, outputRoot)
    for (const [name, content] of Object.entries({
      ...members,
      "manifest.json": bytes(manifest),
    })) {
      const text = exactUtf8(content)
      if (text === null) throw new ExternalStagedExchangeError()
      await publishPrivateFileNoReplace({ target: join(root, name), artifact: name, content: text })
    }
    await syncDirectory(root)
    return {
      schema: "goppi.external_staged_export.v1",
      output: root,
      import_id: alias,
      row_count,
      unsupported_units: row_count,
      manifest_digest: manifest.content_digest,
      assignment_commitment: assignmentCommitment,
      assignment_salt: "written_outside_exchange",
      confirmed: false,
      execution_observed_by_goppi: false,
    }
  } catch (cause) {
    if (cause instanceof ExternalStagedExchangeError || cause instanceof ExternalRunError)
      throw cause
    if (cause instanceof PrivateSaltPublicationError)
      throw new ExternalRunError("EXTERNAL_OUTPUT_INVALID")
    throw new ExternalStagedExchangeError({ cause })
  }
}
