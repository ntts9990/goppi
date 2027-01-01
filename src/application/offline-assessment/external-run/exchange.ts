import { createHash } from "node:crypto"
import { lstat, mkdir, readdir } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { z } from "zod"

import { canonicalJson } from "../../../content-addressing/canonical-json.js"
import { exactUtf8 } from "../../../content-addressing/exact-utf8.js"
import { calculateLengthPrefixedSha256 } from "../../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../../contracts/common.js"
import { ExternalImportAliasSchema } from "../../../contracts/external-run.js"
import { publishPrivateFileNoReplace, syncDirectory } from "../../../project/private-filesystem.js"
import { readStableDirectory } from "../../../project/stable-directory-reader.js"
import { EXTERNAL_PAIRED_REMEDIATIONS } from "../external-paired-refusals.js"
import {
  breaksFixedCondition,
  conditionFindings,
  type Event,
  externalOutcomeOrigin,
  externalSlotHistory,
  readClosedExternalSnapshot,
  reserveExternalOutput,
  type Slot,
} from "./service.js"

const scope = "external_declared_paired_run" as const
const pairedFiles = ["rows.jsonl", "execution.json", "schema.json", "manifest.json"] as const
const trajectoryFiles = ["trajectory.json", "schema.json", "manifest.json"] as const
const hash = (bytes: Uint8Array | string) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`
const jsonBytes = (value: unknown) => Buffer.from(`${canonicalJson(value)}\n`)
const id = ExternalImportAliasSchema
const result = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("observed"),
      value_kind: z.literal("binary"),
      verifier_value: z.boolean(),
      scored_value: z.boolean(),
    })
    .strict(),
  z
    .object({
      status: z.literal("missing"),
      verifier_value: z.null(),
      scored_value: z.null(),
      reason: z.enum(["unknown", "verifier"]),
    })
    .strict(),
])
const origin = z.enum(["goppi_verifier_recomputed", "external_judgment_transcribed"])
const slotOrigin = z.enum([
  "goppi_verifier_recomputed",
  "external_judgment_transcribed",
  "not_evaluated",
])
const OriginCountsSchema = z
  .object({
    transcribed: z.number().int().min(0).max(80),
    recomputed: z.number().int().min(0).max(80),
    not_evaluated: z.number().int().min(0).max(80),
    transcription_coverage: z.enum(["none", "partial", "all"]),
  })
  .strict()
const SlotHistorySchema = z
  .object({
    reserved: z.boolean(),
    reservation_count: z.number().int().min(0).max(4),
    max_infra_retries: z.number().int().min(0).max(3),
    terminal_state: z.enum([
      "not_started",
      "abandoned",
      "abandoned_retry_limit",
      "graded_observed",
      "graded_missing",
      "attached_ungraded",
    ]),
    outcome_origin: slotOrigin,
  })
  .strict()
export const ExternalRowSchema = z
  .object({
    schema: z.literal("goppi.external_paired_exchange.row.v1"),
    import_id: id,
    slot_key: z.string().min(1),
    attachment_set_digest: DigestSchema,
    grade_digest: DigestSchema,
    stage: z.enum(["same_batch", "held_out"]),
    split: z.enum(["explore", "confirm"]),
    case_id: z.string().min(1),
    arm: z.enum(["baseline", "candidate"]),
    repeat_index: z.number().int().min(0).max(9),
    repeat_proof: z.enum(["external_reserved", "external_declared"]),
    primary_inference: z.boolean(),
    planned: z.literal(true),
    slot_history: SlotHistorySchema,
    verifier: z
      .object({
        verifier_id: z.string().min(1),
        verifier_digest: DigestSchema,
        outcome_origin: slotOrigin,
      })
      .strict(),
    result,
  })
  .strict()

function countOrigins(rows: readonly z.infer<typeof ExternalRowSchema>[]) {
  const transcribed = rows.filter(
    (row) => row.verifier.outcome_origin === "external_judgment_transcribed",
  ).length
  const recomputed = rows.filter(
    (row) => row.verifier.outcome_origin === "goppi_verifier_recomputed",
  ).length
  const not_evaluated = rows.filter((row) => row.verifier.outcome_origin === "not_evaluated").length
  const n = rows.length
  return OriginCountsSchema.parse({
    transcribed,
    recomputed,
    not_evaluated,
    transcription_coverage: transcribed === 0 ? "none" : transcribed === n ? "all" : "partial",
  })
}
export const ExternalExecutionSchema = z
  .object({
    schema: z.literal("goppi.external_paired_exchange.execution.v1"),
    format_scope: z.literal(scope),
    status: z.literal("complete"),
    import_id: id,
    declaration_digest: DigestSchema,
    stage: z.enum(["same_batch", "held_out"]),
    split: z.enum(["explore", "confirm"]),
    case_ids: z.array(z.string().min(1)).min(1).max(40),
    case_verifiers: z
      .array(z.object({ case_id: z.string().min(1), verifier_digest: DigestSchema }).strict())
      .min(1)
      .max(40),
    repeats: z.number().int().min(1).max(10),
    runner: z
      .object({
        profile: z.literal("external_declared_v1"),
        runner_name: z.string().min(1),
        model_route: z.string().min(1),
        human_in_loop: z.enum(["none", "scripted_confirmation", "real_person", "mixed"]),
        identity_assurance: z.literal("declared"),
      })
      .strict(),
    arms: z
      .object({
        baseline: z
          .object({
            kind: z.enum(["git_commit", "package_version", "opaque_label"]),
            value: z.string().min(1),
          })
          .strict(),
        candidate: z
          .object({
            kind: z.enum(["git_commit", "package_version", "opaque_label"]),
            value: z.string().min(1),
          })
          .strict(),
      })
      .strict(),
    conditions: z
      .object({
        invariant_expected: z.string().nullable(),
        invariant_mismatch: z.enum(["record", "exclude"]),
      })
      .strict(),
    retry_policy: z.object({ max_infra_retries: z.number().int().min(0).max(3) }).strict(),
    condition_findings: z
      .array(
        z
          .object({
            case_id: z.string().min(1),
            mismatch: z.boolean(),
            expected: z.string().nullable(),
            attached: z.tuple([z.boolean(), z.boolean()]),
            observed: z.tuple([z.string().nullable(), z.string().nullable()]),
          })
          .strict(),
      )
      .min(1)
      .max(40),
    verifier: z
      .object({
        profile: z.enum(["operator_json_stdio_v1", "goppi_exact_match_v1"]),
        outcome_origin: origin,
      })
      .strict(),
    claims: z
      .object({
        execution_observed_by_goppi: z.literal(false),
        declaration_precedes_attachment: z.literal(true),
        declaration_precedes_external_execution: z.literal("unverified"),
        reviewer_identity_authenticated: z.literal(false),
        source_local_authentication_checked: z.literal(true),
        external_judgment_transcribed: z.boolean(),
        independent_provenance_established: z.literal(false),
        human_review: z.literal("required"),
        merge_authorized: z.literal(false),
        revert_authorized: z.literal(false),
      })
      .strict(),
    counts: z
      .object({
        planned_slots: z.number().int().positive().max(80),
        row_count: z.number().int().positive().max(80),
        observed: z.number().int().nonnegative(),
        missing: z.number().int().nonnegative(),
        origin_counts: OriginCountsSchema,
      })
      .strict(),
  })
  .strict()
const fileClaim = <T extends string>(values: readonly T[]) =>
  z
    .object({ path: z.enum(values), sha256: DigestSchema, bytes: z.number().int().nonnegative() })
    .strict()
export const ExternalManifestSchema = z
  .object({
    schema: z.literal("goppi.external_paired_exchange.manifest.v1"),
    format_scope: z.literal(scope),
    status: z.literal("complete"),
    import_id: id,
    row_count: z.number().int().positive().max(80),
    files: z.array(fileClaim(pairedFiles.slice(0, 3))),
    content_digest: DigestSchema,
  })
  .strict()
export const ExternalTrajectorySchema = z
  .object({
    schema: z.literal("goppi.external_trajectory_exchange.document.v1"),
    format_scope: z.literal(scope),
    profile: z.literal("external_declared_none.v1"),
    import_id: id,
    paired_manifest_digest: DigestSchema,
    paired_manifest_sha256: DigestSchema,
    units: z
      .array(
        z
          .object({
            import_id: id,
            slot_key: z.string().min(1),
            attachment_set_digest: DigestSchema,
            grade_digest: DigestSchema,
            availability: z.literal("unsupported"),
          })
          .strict(),
      )
      .max(80),
    availability_counts: z
      .object({
        unsupported: z.number().int().nonnegative(),
        total: z.number().int().nonnegative(),
      })
      .strict(),
    claims: z
      .object({
        native_capture: z.literal(false),
        span_observed: z.literal(false),
        retained_trace_observed: z.literal(false),
        execution_observed_by_goppi: z.literal(false),
      })
      .strict(),
  })
  .strict()
export const ExternalTrajectoryManifestSchema = z
  .object({
    schema: z.literal("goppi.external_trajectory_exchange.manifest.v1"),
    format_scope: z.literal(scope),
    import_id: id,
    paired_manifest_digest: DigestSchema,
    paired_manifest_sha256: DigestSchema,
    files: z.array(fileClaim(trajectoryFiles.slice(0, 2))),
    content_digest: DigestSchema,
  })
  .strict()
export const ExternalPairedVerificationSchema = z
  .object({
    schema: z.literal("goppi.external_paired_verification.v1"),
    verified: z.literal(true),
    format_scope: z.literal(scope),
    import_id: id,
    row_count: z.number().int().positive(),
    unsupported_units: z.number().int().positive(),
    outcome_origin: origin,
    origin_counts: OriginCountsSchema,
    paired_manifest_digest: DigestSchema,
    trajectory_manifest_digest: DigestSchema,
    file_sha256: z
      .object({
        paired: z
          .object({
            "rows.jsonl": DigestSchema,
            "execution.json": DigestSchema,
            "schema.json": DigestSchema,
            "manifest.json": DigestSchema,
          })
          .strict(),
        trajectory: z
          .object({
            "trajectory.json": DigestSchema,
            "schema.json": DigestSchema,
            "manifest.json": DigestSchema,
          })
          .strict(),
      })
      .strict(),
    slots: z
      .array(
        z
          .object({
            slot_key: z.string().min(1),
            history: SlotHistorySchema,
            outcome_origin: slotOrigin,
            result_status: z.enum(["observed", "missing"]),
          })
          .strict(),
      )
      .min(1)
      .max(80),
    claims: ExternalExecutionSchema.shape.claims,
    integrity_scope: z.literal("self_consistent_content_closure"),
    authenticity: z.literal("content_digest_only"),
  })
  .strict()

const pairedSchemaBytes = () =>
  jsonBytes({
    schema: "goppi.external_paired_exchange.schema.v1",
    format_scope: scope,
    row: z.toJSONSchema(ExternalRowSchema),
    execution: z.toJSONSchema(ExternalExecutionSchema),
    manifest: z.toJSONSchema(ExternalManifestSchema),
  })
const trajectorySchemaBytes = () =>
  jsonBytes({
    schema: "goppi.external_trajectory_exchange.schema.v1",
    format_scope: scope,
    document: z.toJSONSchema(ExternalTrajectorySchema),
    manifest: z.toJSONSchema(ExternalTrajectoryManifestSchema),
  })
const manifestDigest = (domain: string, value: unknown) =>
  calculateLengthPrefixedSha256([domain, canonicalJson(value)])
const slotKey = (slot: Slot) => `${slot.case_id}:${slot.arm}:${slot.repeat}`
const sameSlot = (event: Event, slot: Slot) =>
  event.slot !== undefined && slotKey(event.slot) === slotKey(slot)
const receiptDigest = (domain: string, slot: Slot, event?: Event) =>
  manifestDigest(domain, { slot, sequence: event?.sequence ?? null, value: event?.value ?? null })

export class ExternalPairedExchangeError extends Error {
  readonly name = "ExternalPairedExchangeError"
  readonly code = "EXTERNAL_PAIRED_EXCHANGE_INVALID"
  readonly remediation = EXTERNAL_PAIRED_REMEDIATIONS.EXTERNAL_PAIRED_EXCHANGE_INVALID
  constructor(options?: ErrorOptions) {
    super("EXTERNAL_PAIRED_EXCHANGE_INVALID", options)
  }
}

export async function exportExternalPairedExchange(
  projectRoot: string,
  alias: string,
  outputRoot: string,
) {
  const { spec, events, specDigest } = await readClosedExternalSnapshot(projectRoot, alias)
  const declaredOrigin = externalOutcomeOrigin(spec)
  const findings = conditionFindings(spec, events)
  const excluded = new Set(
    spec.policy.invariant_mismatch === "exclude"
      ? findings.filter((item) => item.mismatch).map((item) => item.case_id)
      : [],
  )
  const rows = spec.cases.flatMap((item) =>
    (["baseline", "candidate"] as const).flatMap((arm) =>
      Array.from({ length: spec.repeats }, (_, repeat) => {
        const slot = { case_id: item.case_id, arm, repeat }
        const attachment = events.find((event) => event.kind === "attach" && sameSlot(event, slot))
        const grade = events.find((event) => event.kind === "grade" && sameSlot(event, slot))
        const history = externalSlotHistory(spec, events, slot)
        const conditionExcluded = repeat === 0 && excluded.has(item.case_id)
        const observed = grade?.value["status"] === "observed" && !conditionExcluded
        const value = grade?.value["value"]
        return ExternalRowSchema.parse({
          schema: "goppi.external_paired_exchange.row.v1",
          import_id: alias,
          slot_key: slotKey(slot),
          attachment_set_digest: receiptDigest(
            "goppi:external-attachment-set:v1",
            slot,
            attachment,
          ),
          grade_digest: receiptDigest("goppi:external-grade:v1", slot, grade),
          stage: spec.plan.stage,
          split: spec.plan.split,
          case_id: item.case_id,
          arm,
          repeat_index: repeat,
          repeat_proof: history.reserved ? "external_reserved" : "external_declared",
          primary_inference: repeat === 0,
          planned: true,
          slot_history: history,
          verifier: {
            verifier_id: item.case_id,
            verifier_digest: hash(item.verifier_source),
            outcome_origin: history.outcome_origin,
          },
          result:
            observed && (value === 0 || value === 1)
              ? {
                  status: "observed",
                  value_kind: "binary",
                  verifier_value: value === 1,
                  scored_value: value === 1,
                }
              : {
                  status: "missing",
                  verifier_value: null,
                  scored_value: null,
                  reason: grade && !conditionExcluded ? "verifier" : "unknown",
                },
        })
      }),
    ),
  )
  const originCounts = countOrigins(rows)
  const execution = ExternalExecutionSchema.parse({
    schema: "goppi.external_paired_exchange.execution.v1",
    format_scope: scope,
    status: "complete",
    import_id: alias,
    declaration_digest: specDigest,
    stage: spec.plan.stage,
    split: spec.plan.split,
    case_ids: spec.cases.map((item) => item.case_id),
    case_verifiers: spec.cases.map((item) => ({
      case_id: item.case_id,
      verifier_digest: hash(item.verifier_source),
    })),
    repeats: spec.repeats,
    runner: spec.runner,
    arms: spec.arms,
    conditions: {
      invariant_expected: spec.policy.invariant_expected,
      invariant_mismatch: spec.policy.invariant_mismatch,
    },
    retry_policy: { max_infra_retries: spec.policy.max_infra_retries },
    condition_findings: findings,
    verifier: {
      profile: spec.verifier_profile ?? "operator_json_stdio_v1",
      outcome_origin: declaredOrigin,
    },
    claims: {
      execution_observed_by_goppi: false,
      declaration_precedes_attachment: true,
      declaration_precedes_external_execution: "unverified",
      reviewer_identity_authenticated: false,
      source_local_authentication_checked: true,
      external_judgment_transcribed: originCounts.transcribed > 0,
      independent_provenance_established: false,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    },
    counts: {
      planned_slots: rows.length,
      row_count: rows.length,
      observed: rows.filter((row) => row.result.status === "observed").length,
      missing: rows.filter((row) => row.result.status === "missing").length,
      origin_counts: originCounts,
    },
  })
  const pairedData = {
    "rows.jsonl": Buffer.from(rows.map((row) => canonicalJson(row)).join("\n") + "\n"),
    "execution.json": jsonBytes(execution),
    "schema.json": pairedSchemaBytes(),
  }
  const pairedPayload = {
    schema: "goppi.external_paired_exchange.manifest.v1",
    format_scope: scope,
    status: "complete",
    import_id: alias,
    row_count: rows.length,
    files: (["rows.jsonl", "execution.json", "schema.json"] as const).map((path) => ({
      path,
      sha256: hash(pairedData[path]),
      bytes: pairedData[path].length,
    })),
  }
  const pairedManifest = ExternalManifestSchema.parse({
    ...pairedPayload,
    content_digest: manifestDigest("goppi:external-paired-manifest:v1", pairedPayload),
  })
  const pairedManifestBytes = jsonBytes(pairedManifest)
  const trajectory = ExternalTrajectorySchema.parse({
    schema: "goppi.external_trajectory_exchange.document.v1",
    format_scope: scope,
    profile: "external_declared_none.v1",
    import_id: alias,
    paired_manifest_digest: pairedManifest.content_digest,
    paired_manifest_sha256: hash(pairedManifestBytes),
    units: rows.map((row) => ({
      import_id: alias,
      slot_key: row.slot_key,
      attachment_set_digest: row.attachment_set_digest,
      grade_digest: row.grade_digest,
      availability: "unsupported",
    })),
    availability_counts: { unsupported: rows.length, total: rows.length },
    claims: {
      native_capture: false,
      span_observed: false,
      retained_trace_observed: false,
      execution_observed_by_goppi: false,
    },
  })
  const trajectoryData = {
    "trajectory.json": jsonBytes(trajectory),
    "schema.json": trajectorySchemaBytes(),
  }
  const trajectoryPayload = {
    schema: "goppi.external_trajectory_exchange.manifest.v1",
    format_scope: scope,
    import_id: alias,
    paired_manifest_digest: pairedManifest.content_digest,
    paired_manifest_sha256: hash(pairedManifestBytes),
    files: (["trajectory.json", "schema.json"] as const).map((path) => ({
      path,
      sha256: hash(trajectoryData[path]),
      bytes: trajectoryData[path].length,
    })),
  }
  const trajectoryManifest = ExternalTrajectoryManifestSchema.parse({
    ...trajectoryPayload,
    content_digest: manifestDigest("goppi:external-trajectory-manifest:v1", trajectoryPayload),
  })
  const root = await reserveExternalOutput(projectRoot, outputRoot)
  for (const directory of ["paired", "trajectory"] as const)
    await mkdir(join(root, directory), { mode: 0o700 })
  await writeMembers(join(root, "paired"), { ...pairedData, "manifest.json": pairedManifestBytes })
  await writeMembers(join(root, "trajectory"), {
    ...trajectoryData,
    "manifest.json": jsonBytes(trajectoryManifest),
  })
  await syncDirectory(root)
  return {
    schema: "goppi.external_paired_export.v1",
    output: root,
    import_id: alias,
    row_count: rows.length,
    unsupported_units: rows.length,
    paired_manifest_digest: pairedManifest.content_digest,
    trajectory_manifest_digest: trajectoryManifest.content_digest,
    execution_observed_by_goppi: false,
  }
}

async function writeMembers(root: string, members: Record<string, Buffer>) {
  for (const [name, bytes] of Object.entries(members)) {
    const content = exactUtf8(bytes)
    if (content === null) throw new ExternalPairedExchangeError()
    await publishPrivateFileNoReplace({
      target: join(root, name),
      artifact: name,
      content,
    })
  }
  await syncDirectory(root)
}

export async function isExternalPairedExchange(inputRoot: string): Promise<boolean> {
  try {
    const read = await readStableDirectory({
      root: join(inputRoot, "paired"),
      files: pairedFiles.map((name) => ({
        name,
        maxBytes: name === "rows.jsonl" ? 16_777_216 : 1_048_576,
      })),
      maxBytes: 20_971_520,
      maxReadMs: 30_000,
    })
    if (read.bytes["schema.json"].equals(pairedSchemaBytes())) return true
    const execution = parseCanonicalJson(read.bytes["execution.json"])
    return (
      typeof execution === "object" &&
      execution !== null &&
      Reflect.get(execution, "schema") === "goppi.external_paired_exchange.execution.v1"
    )
  } catch {
    return false
  }
}

export async function verifyExternalPairedExchange(inputRoot: string) {
  try {
    if (!isAbsolute(inputRoot) || resolve(inputRoot) !== inputRoot)
      throw new ExternalPairedExchangeError()
    const before = await lstat(inputRoot)
    if (!before.isDirectory() || before.isSymbolicLink()) throw new ExternalPairedExchangeError()
    const names = (await readdir(inputRoot, { withFileTypes: true }))
      .map((item) => item.name)
      .sort()
    if (names.join("|") !== "paired|trajectory") throw new ExternalPairedExchangeError()
    const paired = await readStableDirectory({
      root: join(inputRoot, "paired"),
      files: pairedFiles.map((name) => ({
        name,
        maxBytes: name === "rows.jsonl" ? 16_777_216 : 1_048_576,
      })),
      maxBytes: 20_971_520,
      maxReadMs: 30_000,
    })
    const trajectory = await readStableDirectory({
      root: join(inputRoot, "trajectory"),
      files: trajectoryFiles.map((name) => ({ name, maxBytes: 1_048_576 })),
      maxBytes: 3_145_728,
      maxReadMs: 30_000,
    })
    if (
      !paired.bytes["schema.json"].equals(pairedSchemaBytes()) ||
      !trajectory.bytes["schema.json"].equals(trajectorySchemaBytes())
    )
      throw new ExternalPairedExchangeError()
    const rows = parseRows(paired.bytes["rows.jsonl"])
    const execution = ExternalExecutionSchema.parse(
      parseCanonicalJson(paired.bytes["execution.json"]),
    )
    const pairedManifest = ExternalManifestSchema.parse(
      parseCanonicalJson(paired.bytes["manifest.json"]),
    )
    const trajectoryDocument = ExternalTrajectorySchema.parse(
      parseCanonicalJson(trajectory.bytes["trajectory.json"]),
    )
    const trajectoryManifest = ExternalTrajectoryManifestSchema.parse(
      parseCanonicalJson(trajectory.bytes["manifest.json"]),
    )
    checkManifest(pairedManifest, paired.bytes, "goppi:external-paired-manifest:v1")
    checkManifest(trajectoryManifest, trajectory.bytes, "goppi:external-trajectory-manifest:v1")
    if (
      execution.import_id !== pairedManifest.import_id ||
      rows.length !== pairedManifest.row_count ||
      execution.counts.planned_slots !== rows.length ||
      execution.counts.row_count !== rows.length ||
      execution.counts.observed !== rows.filter((row) => row.result.status === "observed").length ||
      execution.counts.missing !== rows.filter((row) => row.result.status === "missing").length
    )
      throw new ExternalPairedExchangeError()
    const declaredOrigin =
      execution.verifier.profile === "goppi_exact_match_v1"
        ? "goppi_verifier_recomputed"
        : "external_judgment_transcribed"
    const originCounts = countOrigins(rows)
    if (
      execution.verifier.outcome_origin !== declaredOrigin ||
      originCounts.transcribed + originCounts.recomputed + originCounts.not_evaluated !==
        rows.length ||
      canonicalJson(execution.counts.origin_counts) !== canonicalJson(originCounts) ||
      execution.claims.external_judgment_transcribed !== originCounts.transcribed > 0
    )
      throw new ExternalPairedExchangeError()
    if (
      execution.split !== (execution.stage === "held_out" ? "confirm" : "explore") ||
      execution.case_verifiers.length !== execution.case_ids.length ||
      execution.condition_findings.length !== execution.case_ids.length ||
      execution.case_ids.some(
        (caseId, index) =>
          index > 0 &&
          Buffer.compare(Buffer.from(execution.case_ids[index - 1] ?? ""), Buffer.from(caseId)) >=
            0,
      ) ||
      execution.case_verifiers.some((item, index) => item.case_id !== execution.case_ids[index]) ||
      execution.condition_findings.some(
        (item, index) =>
          item.case_id !== execution.case_ids[index] ||
          item.expected !== execution.conditions.invariant_expected ||
          item.mismatch !== breaksFixedCondition(item) ||
          item.observed.some((value, arm) => !item.attached[arm] && value !== null),
      )
    )
      throw new ExternalPairedExchangeError()
    const expected = execution.case_ids.flatMap((case_id) =>
      (["baseline", "candidate"] as const).flatMap((arm) =>
        Array.from({ length: execution.repeats }, (_, repeat) => `${case_id}:${arm}:${repeat}`),
      ),
    )
    if (new Set(expected).size !== expected.length || expected.length !== rows.length)
      throw new ExternalPairedExchangeError()
    const findingOf = (row: z.infer<typeof ExternalRowSchema>) =>
      execution.condition_findings[execution.case_ids.indexOf(row.case_id)]
    for (const [index, row] of rows.entries()) {
      if (
        row.slot_key !== expected[index] ||
        row.import_id !== execution.import_id ||
        row.stage !== execution.stage ||
        row.split !== execution.split ||
        row.primary_inference !== (row.repeat_index === 0) ||
        row.verifier.outcome_origin !== row.slot_history.outcome_origin ||
        row.verifier.verifier_id !== row.case_id ||
        row.verifier.verifier_digest !==
          execution.case_verifiers[execution.case_ids.indexOf(row.case_id)]?.verifier_digest ||
        (row.result.status === "observed" && row.repeat_proof !== "external_reserved") ||
        (row.repeat_index === 0 &&
          findingOf(row)?.attached[row.arm === "baseline" ? 0 : 1] !==
            row.slot_history.terminal_state.startsWith("graded_")) ||
        (row.repeat_index === 0 &&
          execution.conditions.invariant_mismatch === "exclude" &&
          findingOf(row)?.mismatch === true &&
          (row.result.status !== "missing" || row.result.reason !== "unknown")) ||
        row.slot_key !== `${row.case_id}:${row.arm}:${row.repeat_index}` ||
        (row.result.status === "observed" && row.result.verifier_value !== row.result.scored_value)
      )
        throw new ExternalPairedExchangeError()
      const excluded =
        row.repeat_index === 0 &&
        execution.conditions.invariant_mismatch === "exclude" &&
        findingOf(row)?.mismatch === true
      validateRowHistory(row, execution, excluded)
    }
    if (
      trajectoryDocument.import_id !== execution.import_id ||
      trajectoryManifest.import_id !== execution.import_id ||
      trajectoryDocument.paired_manifest_digest !== pairedManifest.content_digest ||
      trajectoryManifest.paired_manifest_digest !== pairedManifest.content_digest ||
      trajectoryDocument.paired_manifest_sha256 !== hash(paired.bytes["manifest.json"]) ||
      trajectoryManifest.paired_manifest_sha256 !== hash(paired.bytes["manifest.json"]) ||
      trajectoryDocument.units.length !== rows.length ||
      trajectoryDocument.availability_counts.unsupported !== rows.length ||
      trajectoryDocument.availability_counts.total !== rows.length
    )
      throw new ExternalPairedExchangeError()
    for (const [index, unit] of trajectoryDocument.units.entries()) {
      const row = rows[index]
      if (
        row === undefined ||
        unit.import_id !== row.import_id ||
        unit.slot_key !== row.slot_key ||
        unit.attachment_set_digest !== row.attachment_set_digest ||
        unit.grade_digest !== row.grade_digest
      )
        throw new ExternalPairedExchangeError()
    }
    await paired.assertUnchanged()
    await trajectory.assertUnchanged()
    const after = await lstat(inputRoot)
    if (
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs
    )
      throw new ExternalPairedExchangeError()
    return ExternalPairedVerificationSchema.parse({
      schema: "goppi.external_paired_verification.v1",
      verified: true,
      format_scope: scope,
      import_id: execution.import_id,
      row_count: rows.length,
      unsupported_units: rows.length,
      outcome_origin: execution.verifier.outcome_origin,
      origin_counts: originCounts,
      paired_manifest_digest: pairedManifest.content_digest,
      trajectory_manifest_digest: trajectoryManifest.content_digest,
      file_sha256: {
        paired: Object.fromEntries(pairedFiles.map((name) => [name, hash(paired.bytes[name])])),
        trajectory: Object.fromEntries(
          trajectoryFiles.map((name) => [name, hash(trajectory.bytes[name])]),
        ),
      },
      slots: rows.map((row) => ({
        slot_key: row.slot_key,
        history: row.slot_history,
        outcome_origin: row.verifier.outcome_origin,
        result_status: row.result.status,
      })),
      claims: execution.claims,
      integrity_scope: "self_consistent_content_closure",
      authenticity: "content_digest_only",
    })
  } catch (cause) {
    if (cause instanceof ExternalPairedExchangeError) throw cause
    throw new ExternalPairedExchangeError({ cause })
  }
}

function validateRowHistory(
  row: z.infer<typeof ExternalRowSchema>,
  execution: Pick<z.infer<typeof ExternalExecutionSchema>, "retry_policy" | "verifier">,
  excluded: boolean,
) {
  const history = row.slot_history
  if (
    history.reserved !== history.reservation_count > 0 ||
    history.reservation_count > history.max_infra_retries + 1 ||
    history.max_infra_retries !== execution.retry_policy.max_infra_retries ||
    row.repeat_proof !== (history.reserved ? "external_reserved" : "external_declared")
  )
    throw new ExternalPairedExchangeError()
  const missing = row.result.status === "missing"
  const reason = row.result.status === "missing" ? row.result.reason : null
  if (history.terminal_state === "not_started") {
    if (
      history.reservation_count !== 0 ||
      !missing ||
      reason !== "unknown" ||
      history.outcome_origin !== "not_evaluated"
    )
      throw new ExternalPairedExchangeError()
  } else if (history.terminal_state === "abandoned") {
    if (
      history.reservation_count < 1 ||
      history.reservation_count > history.max_infra_retries ||
      !missing ||
      reason !== "unknown" ||
      history.outcome_origin !== "not_evaluated"
    )
      throw new ExternalPairedExchangeError()
  } else if (history.terminal_state === "abandoned_retry_limit") {
    if (
      history.reservation_count !== history.max_infra_retries + 1 ||
      !missing ||
      reason !== "unknown" ||
      history.outcome_origin !== "not_evaluated"
    )
      throw new ExternalPairedExchangeError()
  } else if (history.terminal_state === "graded_missing") {
    if (
      !history.reserved ||
      !missing ||
      reason !== (excluded ? "unknown" : "verifier") ||
      history.outcome_origin !== "not_evaluated"
    )
      throw new ExternalPairedExchangeError()
  } else if (history.terminal_state === "graded_observed") {
    if (
      !history.reserved ||
      history.outcome_origin !== execution.verifier.outcome_origin ||
      (excluded ? !missing || reason !== "unknown" : missing)
    )
      throw new ExternalPairedExchangeError()
  } else throw new ExternalPairedExchangeError()
}

function parseCanonicalJson(bytes: Buffer): unknown {
  const text = exactUtf8(bytes)
  if (text === null || !text.endsWith("\n")) throw new ExternalPairedExchangeError()
  const value = JSON.parse(text)
  if (!bytes.equals(jsonBytes(value))) throw new ExternalPairedExchangeError()
  return value
}
function parseRows(bytes: Buffer) {
  const text = exactUtf8(bytes)
  if (text === null || !text.endsWith("\n")) throw new ExternalPairedExchangeError()
  const lines = text.slice(0, -1).split("\n")
  if (lines.length < 1 || lines.length > 80 || lines.some((line) => line.length === 0))
    throw new ExternalPairedExchangeError()
  return lines.map((line) => {
    const value = ExternalRowSchema.parse(JSON.parse(line))
    if (canonicalJson(value) !== line) throw new ExternalPairedExchangeError()
    return value
  })
}
function checkManifest(
  manifest:
    | z.infer<typeof ExternalManifestSchema>
    | z.infer<typeof ExternalTrajectoryManifestSchema>,
  bytes: Record<string, Buffer>,
  domain: string,
) {
  const { content_digest, ...payload } = manifest
  if (content_digest !== manifestDigest(domain, payload)) throw new ExternalPairedExchangeError()
  const expected =
    manifest.schema === "goppi.external_paired_exchange.manifest.v1"
      ? pairedFiles.slice(0, 3)
      : trajectoryFiles.slice(0, 2)
  if (
    manifest.files.length !== expected.length ||
    manifest.files.some((file, index) => file.path !== expected[index])
  )
    throw new ExternalPairedExchangeError()
  for (const file of manifest.files)
    if (
      file.sha256 !== hash(bytes[file.path] ?? Buffer.alloc(0)) ||
      file.bytes !== bytes[file.path]?.length
    )
      throw new ExternalPairedExchangeError()
}
