import { randomBytes } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { z } from "zod"

import { canonicalJson } from "../../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../../contracts/common.js"
import { ExternalReviewSchema } from "../../../contracts/external-run.js"
import { PORTABLE_PATH_SEGMENT } from "../../../contracts/path-segment.js"
import { EvidenceSignalSchema } from "../../../evidence/measurement.js"
import { projectFileExists, readProjectFile } from "../../../project/artifacts.js"
import { writeImmutableProjectJson } from "../../../project/immutable-artifacts.js"
import { loadLocalIntegrityKey } from "../../live-execution/integrity-key.js"
import { runGrader } from "../external-paired.js"
import { attachmentReceipt, textDigest as hash, parseUniqueKeyJson } from "./attachment.js"
import { ExternalRunError } from "./errors.js"
import {
  appendExternalEvent,
  EXTERNAL_SPEC_MAX_BYTES,
  externalBase,
  type JournalEvent,
  type JournalSlot,
  readExternalJournal,
  readExternalRecord,
  refuseConflict,
  sealExternalRecord,
  slotEvents,
} from "./journal.js"
import { externalOutcomeOrigin, gradeExactMatch, readExternalInput } from "./service.js"
import {
  EXTERNAL_STAGE_CLAIMS,
  ExternalStagedDeclarationSchema,
  type ExternalStagedSpec,
  ExternalStagedSpecSchema,
  type ExternalStageSpec,
} from "./staged-contract.js"
import {
  classifyStage,
  STAGED_JOURNAL_MAX_EVENTS,
  STAGED_REVIEW_SEQUENCE,
  stageCondition,
  stagedStageEventSpan,
  stageEffectRead,
  stageResult,
  stageRules,
  stageStatistics,
  unreachableEffect,
} from "./staged-rules.js"

const order = ["same_batch", "held_in", "held_out"] as const
type Stage = (typeof order)[number]
export type StageSlot = JournalSlot & { stage: Stage }
const digest = (domain: string, value: unknown) =>
  calculateLengthPrefixedSha256([domain, canonicalJson(value)])
const keyOf = (slot: StageSlot) => `${slot.stage}:${slot.case_id}:${slot.arm}:${slot.repeat}`
const sameSlot = (event: JournalEvent, slot: StageSlot) =>
  event.slot !== undefined && keyOf(event.slot as StageSlot) === keyOf(slot)
const indexOf = (stage: Stage) => order.indexOf(stage)
const stageSpecOf = (spec: ExternalStagedSpec, stage: Stage): ExternalStageSpec => {
  const value = spec.plan.stages[indexOf(stage)]
  if (value === undefined) throw new ExternalRunError("EXTERNAL_STAGE_INVALID")
  return value
}
const roster = (stage: Stage, spec: ExternalStageSpec) =>
  spec.cases.flatMap((item) =>
    (["baseline", "candidate"] as const).flatMap((arm) =>
      Array.from({ length: spec.repeats }, (_, repeat) => ({
        stage,
        case_id: item.case_id,
        arm,
        repeat,
      })),
    ),
  )

const StageEvidencePayloadSchema = z
  .object({
    schema: z.literal("goppi.external_staged_evidence.v1"),
    import_alias: z.string().min(1),
    declaration_digest: DigestSchema,
    stage: z.enum(order),
    stage_plan_digest: DigestSchema,
    gate_policy_digest: DigestSchema,
    verifier_profile: z.enum(["operator_json_stdio_v1", "goppi_exact_match_v1"]),
    outcome_origin: z.enum(["external_judgment_transcribed", "goppi_verifier_recomputed"]),
    origin_counts: z
      .object({
        transcribed: z.number().int().nonnegative(),
        recomputed: z.number().int().nonnegative(),
        not_evaluated: z.number().int().nonnegative(),
        transcription_coverage: z.enum(["none", "partial", "all"]),
      })
      .strict(),
    slot_roster_digest: DigestSchema,
    attachment_set_digest: DigestSchema,
    grade_set_digest: DigestSchema,
    statistics_result_digest: DigestSchema,
    signals: z.array(EvidenceSignalSchema).length(EXTERNAL_STAGE_CLAIMS.length),
    hard_failures: z.tuple([]),
    limitations: z
      .array(
        z.enum([
          "external_execution_not_observed",
          "declaration_before_execution_unverified",
          "reviewer_identity_unverified",
          "confirmation_not_established",
          "external_judgment_transcribed",
        ]),
      )
      .min(4)
      .max(5),
  })
  .strict()
export const StageEvidenceSchema = StageEvidencePayloadSchema.extend({
  content_digest: DigestSchema,
}).strict()

function requireStage(stage: string): Stage {
  if (!order.includes(stage as Stage)) throw new ExternalRunError("EXTERNAL_STAGE_INVALID")
  return stage as Stage
}
function validateSlot(spec: ExternalStagedSpec, slot: StageSlot) {
  const planned = stageSpecOf(spec, slot.stage)
  if (
    !planned.cases.some((item) => item.case_id === slot.case_id) ||
    !Number.isInteger(slot.repeat) ||
    slot.repeat < 0 ||
    slot.repeat >= planned.repeats ||
    !["baseline", "candidate"].includes(slot.arm)
  )
    throw new ExternalRunError("EXTERNAL_SLOT_INVALID")
}
async function loadStaged(root: string, alias: string) {
  const journal = await readExternalJournal(root, alias, STAGED_JOURNAL_MAX_EVENTS)
  const declaration = ExternalStagedDeclarationSchema.safeParse(journal.declaration.value)
  if (!declaration.success || declaration.data.spec.import_alias !== alias)
    throw new ExternalRunError("EXTERNAL_DECLARATION_INVALID")
  const { spec, assignment_salt: assignmentSalt } = declaration.data
  validateStagedJournal(spec, journal.events, journal.specDigest)
  return { ...journal, spec, assignmentSalt }
}

export async function declareStagedExternal(root: string, specPath: string) {
  let spec: ExternalStagedSpec
  try {
    spec = ExternalStagedSpecSchema.parse(
      parseUniqueKeyJson(
        await readProjectFile(root, specPath, { maxBytes: EXTERNAL_SPEC_MAX_BYTES }),
      ),
    )
  } catch {
    throw new ExternalRunError("EXTERNAL_SPEC_INVALID")
  }
  const key = await loadLocalIntegrityKey(root, { create: true })
  const path = `${externalBase(spec.import_alias)}/declaration.json`
  const declared = (disposition: "created" | "existing", spec_digest: string) => ({
    import_alias: spec.import_alias,
    shape: "staged",
    state: "pending_human_review",
    disposition,
    spec_digest,
    planned_slots: spec.plan.stages.reduce(
      (total, stage) => total + stage.cases.length * stage.repeats * 2,
      0,
    ),
    identity_assurance: "declared",
  })
  if (await projectFileExists(root, path)) {
    const old = await readExternalRecord(root, path, key)
    const declaration = ExternalStagedDeclarationSchema.safeParse(old.value)
    if (!declaration.success || canonicalJson(declaration.data.spec) !== canonicalJson(spec))
      throw new ExternalRunError("EXTERNAL_IMPORT_EXISTS_DIFFERENT")
    return declared("existing", old.content_digest)
  }
  const record = sealExternalRecord(
    ExternalStagedDeclarationSchema.parse({
      schema: "goppi.external_staged_declaration.v1",
      spec,
      assignment_salt: randomBytes(32).toString("base64"),
    }),
    key,
  )
  await writeImmutableProjectJson(root, path, record).catch(
    refuseConflict("EXTERNAL_IMPORT_EXISTS_DIFFERENT"),
  )
  return declared("created", record.content_digest)
}

export async function reviewStagedExternal(root: string, alias: string, declarationPath: string) {
  const state = await loadStaged(root, alias)
  let review: z.infer<typeof ExternalReviewSchema>
  try {
    review = ExternalReviewSchema.parse(
      parseUniqueKeyJson(await readProjectFile(root, declarationPath, { maxBytes: 65_536 })),
    )
  } catch {
    throw new ExternalRunError("EXTERNAL_REVIEW_INVALID")
  }
  if (review.import_alias !== alias || review.spec_digest !== state.specDigest)
    throw new ExternalRunError("EXTERNAL_REVIEW_DECLARATION_MISMATCH")
  const prior = state.events.find((event) => event.kind === "review")
  if (prior && canonicalJson(prior.value) !== canonicalJson(review))
    throw new ExternalRunError("EXTERNAL_REVIEW_ALREADY_RECORDED")
  if (!prior) await appendExternalEvent(root, alias, state, "review", review)
  return {
    import_alias: alias,
    shape: "staged",
    state: "reviewed",
    disposition: prior ? "existing" : "created",
    identity_authenticated: false,
  }
}

function requireReview(events: readonly JournalEvent[]) {
  if (events[0]?.kind !== "review") throw new ExternalRunError("EXTERNAL_REVIEW_REQUIRED", true)
}
function requireReachedStage(events: readonly JournalEvent[], stage: Stage) {
  requireReview(events)
  if (stage === "same_batch") return
  const previous = order[indexOf(stage) - 1]
  const gate = events.find((event) => event.kind === "gate" && event.value["stage"] === previous)
  if (gate?.value["classification"] !== "screened")
    throw new ExternalRunError("EXTERNAL_STAGE_GATE_REQUIRED", true)
}
function requireOpenStage(events: readonly JournalEvent[], stage: Stage) {
  requireReachedStage(events, stage)
  if (events.some((event) => event.kind === "close" && event.value["stage"] === stage))
    throw new ExternalRunError("EXTERNAL_STAGE_CLOSED")
}

export async function reserveStagedExternal(
  root: string,
  alias: string,
  slot: StageSlot,
  retryReason?: string,
) {
  const state = await loadStaged(root, alias)
  validateSlot(state.spec, slot)
  requireOpenStage(state.events, slot.stage)
  if (state.events.some((event) => event.kind === "attach" && sameSlot(event, slot)))
    throw new ExternalRunError("EXTERNAL_SLOT_ALREADY_ATTACHED")
  const reservations = state.events.filter(
    (event) => event.kind === "reserve" && sameSlot(event, slot),
  )
  const stageSpec = stageSpecOf(state.spec, slot.stage)
  if (reservations.length === 0 && retryReason !== undefined)
    throw new ExternalRunError("EXTERNAL_RETRY_REASON_UNEXPECTED")
  if (
    reservations.length > 0 &&
    !["runner_crashed", "environment_unavailable"].includes(retryReason ?? "")
  )
    throw new ExternalRunError("EXTERNAL_RETRY_REASON_REQUIRED")
  if (reservations.length > stageSpec.policy.max_infra_retries)
    throw new ExternalRunError("EXTERNAL_RETRY_LIMIT")
  const nonce = `gx1_${randomBytes(32).toString("hex")}`
  await appendExternalEvent(
    root,
    alias,
    state,
    "reserve",
    { nonce_digest: hash(nonce), retry_reason: retryReason ?? null },
    slot,
  )
  return {
    import_alias: alias,
    slot,
    nonce,
    reservation_count: reservations.length + 1,
    execution_observed_by_goppi: false,
  }
}

export async function attachStagedExternal(
  root: string,
  alias: string,
  slot: StageSlot,
  runId: string,
  filePath: string,
) {
  const state = await loadStaged(root, alias)
  validateSlot(state.spec, slot)
  requireOpenStage(state.events, slot.stage)
  if (!PORTABLE_PATH_SEGMENT.test(runId)) throw new ExternalRunError("EXTERNAL_RUN_ID_INVALID")
  const reservations = state.events.filter(
    (event) => event.kind === "reserve" && sameSlot(event, slot),
  )
  const last = reservations.at(-1)
  if (!last) throw new ExternalRunError("EXTERNAL_RESERVATION_REQUIRED")
  const text = await readExternalInput(filePath)
  const receipt = attachmentReceipt(text, runId, attachmentSlot(state.spec, slot), last)
  const prior = state.events.find((event) => event.kind === "attach" && sameSlot(event, slot))
  if (prior) {
    if (prior.value["file_sha256"] !== receipt.file_sha256)
      throw new ExternalRunError("EXTERNAL_SLOT_ALREADY_ATTACHED")
    return { import_alias: alias, slot, disposition: "existing", file_sha256: receipt.file_sha256 }
  }
  await appendExternalEvent(root, alias, state, "attach", receipt, slot)
  return { import_alias: alias, slot, disposition: "created", file_sha256: receipt.file_sha256 }
}

export async function gradeStagedExternal(
  root: string,
  alias: string,
  stage: Stage,
  closeUnattached: boolean,
) {
  let state = await loadStaged(root, alias)
  requireReachedStage(state.events, stage)
  const stageSpec = stageSpecOf(state.spec, stage)
  const slots = roster(stage, stageSpec)
  for (const slot of slots) {
    const attachment = state.events.find(
      (event) => event.kind === "attach" && sameSlot(event, slot),
    )
    if (
      !attachment ||
      state.events.some((event) => event.kind === "grade" && sameSlot(event, slot))
    )
      continue
    const item = stageSpec.cases.find((value) => value.case_id === slot.case_id)
    if (item === undefined) throw new ExternalRunError("EXTERNAL_SLOT_INVALID")
    const value =
      stageSpec.verifier_profile === "goppi_exact_match_v1"
        ? gradeExactMatch(item, String(attachment.value["answer"]))
        : await runGrader(
            root,
            item,
            String(attachment.value["answer"]),
            alias,
            state.specDigest,
            state.key,
          )
    await appendExternalEvent(
      root,
      alias,
      state,
      "grade",
      {
        status: value === null ? "missing" : "observed",
        outcome_origin: value === null ? "not_evaluated" : externalOutcomeOrigin(stageSpec),
        ...(value === null ? { reason: "verifier" } : { value }),
      },
      slot,
    )
    state = await loadStaged(root, alias)
  }
  const missing = slots.filter(
    (slot) => !state.events.some((event) => event.kind === "attach" && sameSlot(event, slot)),
  )
  if (missing.length > 0 && !closeUnattached)
    return { import_alias: alias, stage, state: "incomplete", missing_slots: missing.length }
  if (!state.events.some((event) => event.kind === "close" && event.value["stage"] === stage)) {
    await appendExternalEvent(root, alias, state, "close", {
      stage,
      missing_slots: missing.map((slot) => ({
        ...slot,
        reason: state.events.some((event) => event.kind === "reserve" && sameSlot(event, slot))
          ? "abandoned"
          : "not_started",
      })),
    })
    state = await loadStaged(root, alias)
  }
  const grades = state.events.filter(
    (event) => event.kind === "grade" && event.slot?.stage === stage,
  )
  const observed = grades.filter((event) => event.value["status"] === "observed").length
  return {
    import_alias: alias,
    stage,
    state: "closed",
    observed_slots: observed,
    verifier_missing_slots: grades.length - observed,
    missing_slots: missing.length,
  }
}

function buildStageEvidence(
  spec: ExternalStagedSpec,
  specDigest: string,
  stage: Stage,
  events: readonly JournalEvent[],
) {
  const stageSpec = stageSpecOf(spec, stage)
  const slots = roster(stage, stageSpec)
  const attachment = (slot: StageSlot) =>
    events.find((event) => event.kind === "attach" && sameSlot(event, slot))
  const grade = (slot: StageSlot) =>
    events.find((event) => event.kind === "grade" && sameSlot(event, slot))
  const rules = stageRules(stageSpec)
  const pairs = new Map(
    stageSpec.cases.map((item) => {
      const slot = (arm: "baseline" | "candidate") => ({
        stage,
        case_id: item.case_id,
        arm,
        repeat: 0,
      })
      const condition = stageCondition(
        rules,
        (["baseline", "candidate"] as const).map(
          (arm) => attachment(slot(arm))?.value["invariant"],
        ),
      )
      const excluded = condition.mismatch && rules.invariant_mismatch === "exclude"
      const result = (arm: "baseline" | "candidate") => {
        const graded = grade(slot(arm))
        const value = graded?.value["status"] === "observed" ? graded.value["value"] : null
        return stageResult({ graded: graded !== undefined, value, excluded })
      }
      return [
        item.case_id,
        { condition, baseline: result("baseline"), candidate: result("candidate") },
      ] as const
    }),
  )
  const pairOf = (caseId: string) => {
    const pair = pairs.get(caseId)
    if (pair === undefined) throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
    return pair
  }
  const statistics = stageStatistics(rules, pairOf)
  const allGrades = slots.every((slot) => grade(slot)?.value["status"] === "observed")
  const transcribed = slots.filter(
    (slot) => grade(slot)?.value["outcome_origin"] === "external_judgment_transcribed",
  ).length
  const recomputed = slots.filter(
    (slot) => grade(slot)?.value["outcome_origin"] === "goppi_verifier_recomputed",
  ).length
  const originCounts = {
    transcribed,
    recomputed,
    not_evaluated: slots.length - transcribed - recomputed,
    transcription_coverage:
      transcribed === 0 ? "none" : transcribed === slots.length ? "all" : "partial",
  }
  const controlsRead = allGrades ? "pass" : "not_measured"
  const conditions = [...pairs.values()].map((pair) => pair.condition)
  const conditionsRead = conditions.some((item) => item.mismatch)
    ? "fail"
    : conditions.every((item) => item.complete)
      ? "pass"
      : "not_measured"
  const effectRead = stageEffectRead(rules, statistics)
  const signals = [
    {
      kind: "reliability" as const,
      claim_id: "external_conditions",
      read: conditionsRead,
      method: "verified_external_fixed_condition.v1",
      score: conditionsRead === "pass" ? 1 : 0,
    },
    {
      kind: "reliability" as const,
      claim_id: "external_controls",
      read: controlsRead,
      method: "goppi_sealed_verifier_controls.v1",
      score: controlsRead === "pass" ? 1 : 0,
    },
    {
      kind: "reliability" as const,
      claim_id: "external_paired_effect",
      read: effectRead,
      method: "goppi_common_paired_gate.v1",
      score: effectRead === "pass" ? 1 : 0,
    },
  ].map((signal) => EvidenceSignalSchema.parse(signal))
  const payload = StageEvidencePayloadSchema.parse({
    schema: "goppi.external_staged_evidence.v1",
    import_alias: spec.import_alias,
    declaration_digest: specDigest,
    stage,
    stage_plan_digest: digest("goppi:external-stage-plan:v1", stageSpec),
    gate_policy_digest: spec.gate_claim_policy.content_digest,
    verifier_profile: stageSpec.verifier_profile,
    outcome_origin: externalOutcomeOrigin(stageSpec),
    origin_counts: originCounts,
    slot_roster_digest: digest("goppi:external-stage-roster:v1", slots),
    attachment_set_digest: digest(
      "goppi:external-stage-attachments:v1",
      slots.map((slot) => ({
        slot,
        sequence: attachment(slot)?.sequence ?? null,
        file_sha256: attachment(slot)?.value["file_sha256"] ?? null,
      })),
    ),
    grade_set_digest: digest(
      "goppi:external-stage-grades:v1",
      slots.map((slot) => ({
        slot,
        sequence: grade(slot)?.sequence ?? null,
        value: grade(slot)?.value ?? null,
      })),
    ),
    statistics_result_digest: digest("goppi:external-stage-statistics:v1", statistics),
    signals,
    hard_failures: [],
    limitations: [
      "external_execution_not_observed",
      "declaration_before_execution_unverified",
      "reviewer_identity_unverified",
      "confirmation_not_established",
      ...(transcribed > 0 ? ["external_judgment_transcribed"] : []),
    ],
  })
  return StageEvidenceSchema.parse({
    ...payload,
    content_digest: digest("goppi:external-staged-evidence:v1", payload),
  })
}

function gateValue(
  spec: ExternalStagedSpec,
  stage: Stage,
  evidence: z.infer<typeof StageEvidenceSchema>,
) {
  const result = classifyStage(spec.gate_claim_policy, stage, evidence)
  const next = order[indexOf(stage) + 1] ?? null
  const not_run_reason =
    next === null || result.classification === "screened"
      ? null
      : result.classification === "rejected"
        ? "earlier_stage_rejected"
        : "earlier_stage_indeterminate"
  return {
    stage,
    evidence_digest: evidence.content_digest,
    classification: result.classification,
    reason_codes: result.reason_codes,
    next_stage: next,
    not_run_reason,
    execution_observed_by_goppi: false,
    confirmed: false,
  }
}

export async function gateStagedExternal(root: string, alias: string, stage: Stage) {
  let state = await loadStaged(root, alias)
  requireReview(state.events)
  if (!state.events.some((event) => event.kind === "close" && event.value["stage"] === stage))
    throw new ExternalRunError("EXTERNAL_STAGE_INCOMPLETE", true)
  const priorGate = state.events.find(
    (event) => event.kind === "gate" && event.value["stage"] === stage,
  )
  // Not part of the stored gate: it follows from the plan alone and tells why no result can pass.
  const unreachable = unreachableEffect(stageRules(stageSpecOf(state.spec, stage)))
  const explained = unreachable === null ? {} : { unreachable_effect: unreachable }
  if (priorGate)
    return {
      import_alias: alias,
      stage,
      ...priorGate.value,
      ...explained,
      disposition: "existing",
    }
  const evidence = buildStageEvidence(state.spec, state.specDigest, stage, state.events)
  const priorEvidence = state.events.find(
    (event) => event.kind === "evidence" && event.value["stage"] === stage,
  )
  if (priorEvidence) {
    if (canonicalJson(priorEvidence.value) !== canonicalJson(evidence))
      throw new ExternalRunError("EXTERNAL_STAGE_EVIDENCE_INVALID")
  } else {
    await appendExternalEvent(root, alias, state, "evidence", evidence)
    state = await loadStaged(root, alias)
  }
  const value = gateValue(state.spec, stage, evidence)
  await appendExternalEvent(root, alias, state, "gate", value)
  return { import_alias: alias, ...value, ...explained, disposition: "created" }
}

/** Why a stage never runs: the gate that stopped the run. Null while the stage can still open. */
export function stageNotRunReason(events: readonly JournalEvent[], stage: Stage): string | null {
  const blocking = events.find(
    (event) =>
      event.kind === "gate" &&
      event.value["not_run_reason"] !== null &&
      order.indexOf(event.value["stage"] as Stage) < indexOf(stage),
  )
  return blocking === undefined ? null : String(blocking.value["not_run_reason"])
}

export async function showStagedExternal(root: string, alias: string, includeSlots = false) {
  const state = await loadStaged(root, alias)
  const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null)
  return {
    schema: "goppi.external_staged_state.v1",
    import_alias: alias,
    declaration_digest: state.specDigest,
    identity_assurance: "declared",
    execution_observed_by_goppi: false,
    declaration_precedes_external_execution: "unverified",
    stages: order.map((stage) => {
      const gate = state.events.find(
        (event) => event.kind === "gate" && event.value["stage"] === stage,
      )
      const close = state.events.find(
        (event) => event.kind === "close" && event.value["stage"] === stage,
      )
      const previous =
        indexOf(stage) === 0
          ? null
          : state.events.find(
              (event) =>
                event.kind === "gate" && event.value["stage"] === order[indexOf(stage) - 1],
            )
      return {
        stage,
        state: gate
          ? "gated"
          : close
            ? "closed"
            : previous?.value["classification"] === "screened" || stage === "same_batch"
              ? "available"
              : "not_run",
        classification: textOrNull(gate?.value["classification"]),
        reason_codes: z.array(z.string()).parse(gate?.value["reason_codes"] ?? []),
        evidence_digest: textOrNull(gate?.value["evidence_digest"]),
        not_run_reason: stageNotRunReason(state.events, stage),
        planned_slots:
          stageSpecOf(state.spec, stage).cases.length * stageSpecOf(state.spec, stage).repeats * 2,
      }
    }),
    ...(includeSlots ? { slots: slotEvents(state.events) } : {}),
  }
}

/** Only a terminal, locally authenticated staged run may be exported. */
export async function readTerminalStagedSnapshot(root: string, alias: string) {
  const state = await loadStaged(root, alias)
  const firstPending = order.find(
    (stage) =>
      !state.events.some((event) => event.kind === "gate" && event.value["stage"] === stage),
  )
  if (firstPending !== undefined) {
    const previous = order[indexOf(firstPending) - 1]
    const gate =
      previous === undefined
        ? undefined
        : state.events.find((event) => event.kind === "gate" && event.value["stage"] === previous)
    if (gate?.value["classification"] === "screened" || gate === undefined)
      throw new ExternalRunError("EXTERNAL_EXPORT_INCOMPLETE", true)
  }
  return {
    spec: state.spec,
    events: state.events,
    specDigest: state.specDigest,
    assignmentSalt: state.assignmentSalt,
  }
}

function attachmentSlot(spec: ExternalStagedSpec, slot: StageSlot) {
  return { policy: stageSpecOf(spec, slot.stage).policy, arms: spec.arms, arm: slot.arm }
}

/** A stored attachment must equal the receipt that its own stored file gives. */
function validateStoredAttachment(
  spec: ExternalStagedSpec,
  slot: StageSlot,
  event: JournalEvent,
  earlier: readonly JournalEvent[],
) {
  const { file_text: text, external_run_id: runId } = event.value
  const last = earlier.filter((item) => item.kind === "reserve" && sameSlot(item, slot)).at(-1)
  try {
    if (
      last &&
      typeof text === "string" &&
      typeof runId === "string" &&
      isDeepStrictEqual(
        event.value,
        attachmentReceipt(text, runId, attachmentSlot(spec, slot), last),
      )
    )
      return
  } catch (cause) {
    if (!(cause instanceof ExternalRunError)) throw cause
  }
  throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
}

function validateStagedJournal(
  spec: ExternalStagedSpec,
  events: readonly JournalEvent[],
  specDigest: string,
) {
  const closed = new Set<Stage>()
  const evidence = new Map<Stage, z.infer<typeof StageEvidenceSchema>>()
  const gates = new Map<Stage, ReturnType<typeof gateValue>>()
  let previousBoundary = STAGED_REVIEW_SEQUENCE
  for (const [index, event] of events.entries()) {
    const earlier = events.slice(0, index)
    if (index === 0 && event.kind !== "review")
      throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
    if (event.kind === "review") {
      const parsed = ExternalReviewSchema.parse(event.value)
      if (
        index !== 0 ||
        parsed.import_alias !== spec.import_alias ||
        parsed.spec_digest !== specDigest
      )
        throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
      continue
    }
    if (gates.has("held_out")) throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
    if (event.kind === "reserve" || event.kind === "attach" || event.kind === "grade") {
      const slotValue = event.slot
      if (!slotValue || slotValue.stage === undefined)
        throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
      const slot = { ...slotValue, stage: requireStage(slotValue.stage) } as StageSlot
      validateSlot(spec, slot)
      if (closed.has(slot.stage)) throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
      if (
        slot.stage !== "same_batch" &&
        gates.get(order[indexOf(slot.stage) - 1] ?? "same_batch")?.classification !== "screened"
      )
        throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
      if (event.kind === "reserve") {
        const count = earlier.filter(
          (item) => item.kind === "reserve" && sameSlot(item, slot),
        ).length
        if (
          earlier.some((item) => item.kind === "attach" && sameSlot(item, slot)) ||
          count > stageSpecOf(spec, slot.stage).policy.max_infra_retries ||
          (count === 0
            ? event.value["retry_reason"] !== null
            : !["runner_crashed", "environment_unavailable"].includes(
                String(event.value["retry_reason"]),
              ))
        )
          throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
      }
      if (event.kind === "attach") {
        if (earlier.some((item) => item.kind === "attach" && sameSlot(item, slot)))
          throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
        validateStoredAttachment(spec, slot, event, earlier)
      }
      if (event.kind === "grade") {
        if (
          !earlier.some((item) => item.kind === "attach" && sameSlot(item, slot)) ||
          earlier.some((item) => item.kind === "grade" && sameSlot(item, slot))
        )
          throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
        const status = event.value["status"]
        const expectedOrigin = externalOutcomeOrigin(stageSpecOf(spec, slot.stage))
        if (
          !(
            status === "observed" &&
            (event.value["value"] === 0 || event.value["value"] === 1) &&
            event.value["outcome_origin"] === expectedOrigin
          ) &&
          !(
            status === "missing" &&
            event.value["reason"] === "verifier" &&
            event.value["outcome_origin"] === "not_evaluated"
          )
        )
          throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
      }
      continue
    }
    const stage = requireStage(String(event.value["stage"]))
    if (
      stage !== "same_batch" &&
      gates.get(order[indexOf(stage) - 1] ?? "same_batch")?.classification !== "screened"
    )
      throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
    if (event.kind === "close") {
      if (closed.has(stage)) throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
      const slots = roster(stage, stageSpecOf(spec, stage))
      const missing = slots
        .filter((slot) => !earlier.some((item) => item.kind === "attach" && sameSlot(item, slot)))
        .map((slot) => ({
          ...slot,
          reason: earlier.some((item) => item.kind === "reserve" && sameSlot(item, slot))
            ? "abandoned"
            : "not_started",
        }))
      if (
        !slots
          .filter((slot) => earlier.some((item) => item.kind === "attach" && sameSlot(item, slot)))
          .every((slot) => earlier.some((item) => item.kind === "grade" && sameSlot(item, slot))) ||
        canonicalJson(event.value["missing_slots"]) !== canonicalJson(missing)
      )
        throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
      closed.add(stage)
      continue
    }
    if (event.kind === "evidence") {
      if (!closed.has(stage) || evidence.has(stage))
        throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
      const expected = buildStageEvidence(spec, specDigest, stage, earlier)
      if (canonicalJson(event.value) !== canonicalJson(expected))
        throw new ExternalRunError("EXTERNAL_STAGE_EVIDENCE_INVALID")
      evidence.set(stage, expected)
      continue
    }
    if (event.kind === "gate") {
      const bundle = evidence.get(stage)
      if (!bundle || gates.has(stage)) throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
      const span = stagedStageEventSpan(
        previousBoundary,
        earlier.filter((item) => item.kind === "reserve" && item.slot?.stage === stage).length,
        earlier.filter((item) => item.kind === "attach" && item.slot?.stage === stage).length,
      )
      if (span === null || event.sequence !== span.gateSequence)
        throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
      const expected = gateValue(spec, stage, bundle)
      if (canonicalJson(event.value) !== canonicalJson(expected))
        throw new ExternalRunError("EXTERNAL_STAGE_GATE_INVALID")
      gates.set(stage, expected)
      previousBoundary = span.gateSequence
      continue
    }
    throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
  }
}
