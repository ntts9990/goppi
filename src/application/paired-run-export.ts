import type { VerifierEvidenceBundle } from "../binding/types.js"
import { SALTED_COMMITMENT_PROFILE } from "../content-addressing/salted-commitment.js"
import type { ProducerBuild } from "../contracts/producer-build.js"
import type { RunResponseModel, RunSelectedModel } from "../contracts/response-model.js"
import { splitSaltView } from "../evalset/split-salt.js"
import { partitionForDevelopmentStage } from "../evalset/stage-partition.js"
import { DocumentVersionError } from "../measurement/document-version.js"
import { plannedDisposition } from "../measurement/planned-disposition.js"
import { PRIMARY_INFERENCE_REPEAT_INDEX } from "../measurement/policy.js"
import { comparisonInputs } from "./live-execution/comparison-run.js"

export { mixedOrderKept } from "./live-execution/comparison-run.js"

import type { LocalNativeCyclePlan } from "./live-execution/native-plan.js"
import {
  loadAuthenticatedNativePairedRun,
  PairedRunProjectionError,
  type PairedRunSource,
  slotKey,
  unplannedImageSlots,
} from "./live-execution/paired-run-projection.js"
import { piThinkingLevelRequest } from "./live-execution/pi-declared-model.js"

import { type PackageMeasurement, processPackageMeasurement } from "./package-measurement.js"
import {
  calculatePairedManifestDigest,
  PAIRED_EXECUTION_SCHEMA as EXECUTION_SCHEMA,
  PAIRED_EXECUTION_SCHEMA_V2 as EXECUTION_SCHEMA_V2,
  PAIRED_EXECUTION_SCHEMA_V3 as EXECUTION_SCHEMA_V3,
  PAIRED_FORMAT_SCOPE as FORMAT_SCOPE,
  PAIRED_MANIFEST_SCHEMA as MANIFEST_SCHEMA,
  PAIRED_MAX_EXECUTION_BYTES as MAX_EXECUTION_BYTES,
  PAIRED_MAX_MANIFEST_BYTES as MAX_MANIFEST_BYTES,
  PAIRED_MAX_OUTPUT_BYTES as MAX_OUTPUT_BYTES,
  PAIRED_MAX_ROWS as MAX_ROWS,
  PAIRED_MAX_SCHEMA_BYTES as MAX_SCHEMA_BYTES,
  PAIRED_EXECUTION_SCHEMA_V4,
  PAIRED_PLANNED_STAGES,
  PAIRED_ROW_SCHEMA_V3,
  type PairedExchangeBytes,
  type PairedRunExchangeExecution,
  PairedRunExchangeExecutionSchema,
  type PairedRunExchangeExecutionV2,
  PairedRunExchangeExecutionV2Schema,
  type PairedRunExchangeExecutionV3,
  PairedRunExchangeExecutionV3Schema,
  type PairedRunExchangeExecutionV4,
  PairedRunExchangeExecutionV4Schema,
  type PairedRunExchangeManifest,
  PairedRunExchangeManifestSchema,
  type PairedRunExchangeRow,
  PairedRunExchangeRowSchema,
  type PairedRunExchangeRowV2,
  PairedRunExchangeRowV2Schema,
  type PairedRunExchangeRowV3,
  PairedRunExchangeRowV3Schema,
  type PairedRunnerDeclaration,
  PairedRunResultSchema,
  PairedRunRunnerProfileSchema,
  type PairedRunStageV2,
  pairedAssignmentCommitment,
  pairedComparisonResultBytes,
  pairedExchangeSchemaBytes,
  pairedExchangeSchemaBytesFor,
  pairedExchangeSchemaBytesV4,
  pairedExecutionBytes,
  pairedFileClaim,
  pairedManifestBytes,
  pairedNotRunReasonAfter,
  pairedRowsBytes,
  PAIRED_ROW_SCHEMA as ROW_SCHEMA,
  PAIRED_ROW_SCHEMA_V2 as ROW_SCHEMA_V2,
  validatePairedExchangeClosure,
  validatePairedExchangeClosureV2,
  validatePairedExchangeClosureV3,
  validatePairedExchangeClosureV4,
} from "./paired-run-exchange.js"

export {
  PairedRunExchangeExecutionSchema,
  PairedRunExchangeManifestSchema,
  PairedRunExchangeRowSchema,
} from "./paired-run-exchange.js"

export type PairedRunExportErrorDetails =
  | Readonly<{
      response_model: RunResponseModel
      remediation: string
    }>
  | Readonly<{
      selected_model: RunSelectedModel
      remediation: string
    }>

export class PairedRunExportError extends Error {
  readonly name = "PairedRunExportError"
  constructor(
    readonly code:
      | "PAIRED_EXPORT_UNSUPPORTED_SOURCE"
      | "PAIRED_EXPORT_SOURCE_INVALID"
      | "PAIRED_EXPORT_LIMIT_EXCEEDED"
      | "PAIRED_EXPORT_OUTPUT_INVALID"
      | "PAIRED_EXPORT_SALT_OUTPUT_INVALID"
      | "PAIRED_EXPORT_RESPONSE_MODELS_DIFFER"
      | "PAIRED_EXPORT_SELECTED_MODEL_CHANGED",
    options?: ErrorOptions,
    /** What a person needs beside the code. Only the model-refusal errors carry it. */
    readonly details?: PairedRunExportErrorDetails,
  ) {
    super(code, options)
  }
}

/** Prepares the unchanged four-file closure once, before either handoff directory is published. */
export async function preparePairedRunExport(
  input: {
    readonly projectRoot: string
    readonly alias: string
    readonly limits?: Readonly<{
      maxSourceBytes?: number
      maxReadMs?: number
      maxRows?: number
      maxOutputBytes?: number
    }>
  },
  options: Readonly<{ includeLocalStageAttestations?: boolean }> = {},
) {
  const maxRows = limit(input.limits?.maxRows, MAX_ROWS)
  const maxOutputBytes = limit(input.limits?.maxOutputBytes, MAX_OUTPUT_BYTES)
  let source: PairedRunSource
  try {
    source = await loadAuthenticatedNativePairedRun({
      projectRoot: input.projectRoot,
      alias: input.alias,
      ...(input.limits?.maxSourceBytes === undefined
        ? {}
        : { maxSourceBytes: input.limits.maxSourceBytes }),
      ...(input.limits?.maxReadMs === undefined ? {} : { maxReadMs: input.limits.maxReadMs }),
      ...(options.includeLocalStageAttestations === true
        ? { includeLocalStageAttestations: true }
        : {}),
    })
  } catch (cause) {
    if (cause instanceof DocumentVersionError) throw cause
    if (cause instanceof PairedRunProjectionError)
      throw new PairedRunExportError(cause.code, { cause })
    throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID", { cause })
  }
  if (!PairedRunRunnerProfileSchema.safeParse(source.plan.runner.profile).success)
    throw new PairedRunExportError("PAIRED_EXPORT_UNSUPPORTED_SOURCE")

  try {
    const plannedRows = sum(source.stages, (stage) =>
      stage.executionStatus === "closed"
        ? 0
        : stage.facts.plannedCaseIds.length * 2 * stage.facts.repeats.length,
    )
    if (!Number.isSafeInteger(plannedRows) || plannedRows > maxRows)
      throw new PairedRunExportError("PAIRED_EXPORT_LIMIT_EXCEEDED")
    const rows = buildRows(source)
    if (rows.length !== plannedRows) throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID")
    const execution = buildExecution(source, rows.length)
    return {
      source,
      ...sealExchange({
        source,
        rows,
        execution,
        schemaBytes: pairedExchangeSchemaBytes(),
        maxOutputBytes,
        validate: validatePairedExchangeClosure,
      }),
    }
  } catch (cause) {
    if (cause instanceof PairedRunExportError) throw cause
    throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID", { cause })
  }
}

/**
 * Projects the verified v1 closure of the same stored run into v2: the assignment digest becomes
 * the salted commitment in every row and in the source, every planned stage is listed, and the
 * sealed plan's runner is declared. The v1 closure is checked first and never published.
 */
export async function preparePairedRunExportV2(
  input: Parameters<typeof preparePairedRunExport>[0],
  assignmentSalt: Uint8Array,
  options: Readonly<{ packageMeasurement?: PackageMeasurement }> = {},
) {
  const prepared = await prepareSaltedProjection(input, assignmentSalt, options)
  try {
    return {
      source: prepared.source,
      plainAssignmentDigest: prepared.plainAssignmentDigest,
      ...sealExchange({
        source: prepared.source,
        rows: prepared.rows,
        execution: prepared.execution,
        schemaBytes: pairedExchangeSchemaBytesFor(prepared.execution),
        maxOutputBytes: prepared.maxOutputBytes,
        validate: validatePairedExchangeClosureV2,
      }),
    }
  } catch (cause) {
    if (cause instanceof PairedRunExportError) throw cause
    throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID", { cause })
  }
}

/**
 * The v2 projection with the analysis plan that the source cycle plan sealed before any stage ran.
 * A source plan without an analysis plan is refused, because v3 exists only to carry one.
 */
export async function preparePairedRunExportV3(
  input: Parameters<typeof preparePairedRunExport>[0],
  assignmentSalt: Uint8Array,
  options: Readonly<{ packageMeasurement?: PackageMeasurement }> = {},
) {
  const prepared = await prepareSaltedProjection(input, assignmentSalt, options)
  const { analysis_plan: analysisPlan, analysis_plan_digest: analysisPlanDigest } =
    prepared.source.plan
  if (analysisPlan === undefined || analysisPlanDigest === undefined)
    throw new PairedRunExportError("PAIRED_EXPORT_UNSUPPORTED_SOURCE")
  try {
    const execution: PairedRunExchangeExecutionV3 = PairedRunExchangeExecutionV3Schema.parse({
      ...prepared.execution,
      schema: EXECUTION_SCHEMA_V3,
      source: {
        ...prepared.execution.source,
        analysis_plan: analysisPlan,
        analysis_plan_digest: analysisPlanDigest,
      },
    })
    return {
      source: prepared.source,
      plainAssignmentDigest: prepared.plainAssignmentDigest,
      ...sealExchange({
        source: prepared.source,
        rows: prepared.rows,
        execution,
        schemaBytes: pairedExchangeSchemaBytesFor(execution),
        maxOutputBytes: prepared.maxOutputBytes,
        validate: validatePairedExchangeClosureV3,
      }),
    }
  } catch (cause) {
    if (cause instanceof PairedRunExportError) throw cause
    throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID", { cause })
  }
}

/** The salted rows and v2 execution document that v2 and v3 share. */
async function prepareSaltedProjection(
  input: Parameters<typeof preparePairedRunExport>[0],
  assignmentSalt: Uint8Array,
  options: Readonly<{ packageMeasurement?: PackageMeasurement }>,
) {
  const maxOutputBytes = limit(input.limits?.maxOutputBytes, MAX_OUTPUT_BYTES)
  const packageMeasurement = options.packageMeasurement ?? processPackageMeasurement
  void packageMeasurement.start()
  const v1 = await preparePairedRunExport(input, { includeLocalStageAttestations: true })
  const exportBuild = await packageMeasurement.confirm()
  try {
    const plainAssignmentDigest = v1.execution.source.assignment_digest
    const assignmentCommitment = pairedAssignmentCommitment(assignmentSalt, plainAssignmentDigest)
    const rows: readonly PairedRunExchangeRowV2[] = Object.freeze(
      v1.rows.map((row) => {
        if (row.assignment_digest !== plainAssignmentDigest)
          throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID")
        return PairedRunExchangeRowV2Schema.parse({
          ...row,
          schema: ROW_SCHEMA_V2,
          assignment_digest: assignmentCommitment,
        })
      }),
    )
    const execution = PairedRunExchangeExecutionV2Schema.parse(
      buildSaltedExecution(v1.source, v1.execution, assignmentCommitment, exportBuild),
    )
    return { source: v1.source, plainAssignmentDigest, rows, execution, maxOutputBytes }
  } catch (cause) {
    if (cause instanceof PairedRunExportError) throw cause
    throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID", { cause })
  }
}

/** Serializes, bounds, manifests and closure-checks the prepared documents of either format. */
function sealExchange<
  Row extends PairedRunExchangeRow | PairedRunExchangeRowV2 | PairedRunExchangeRowV3,
  Execution extends
    | PairedRunExchangeExecution
    | PairedRunExchangeExecutionV2
    | PairedRunExchangeExecutionV3
    | PairedRunExchangeExecutionV4,
>(
  input: Readonly<{
    source: PairedRunSource
    rows: readonly Row[]
    execution: Execution
    schemaBytes: Buffer
    maxOutputBytes: number
    validate: (
      closure: Readonly<{
        rows: readonly Row[]
        execution: Execution
        manifest: PairedRunExchangeManifest
        bytes: PairedExchangeBytes
      }>,
    ) => void
  }>,
) {
  const { source, rows, execution, schemaBytes } = input
  const rowsBytes = boundedRows(rows, input.maxOutputBytes)
  const executionBytes = pairedExecutionBytes(execution)
  if (executionBytes.byteLength > MAX_EXECUTION_BYTES || schemaBytes.byteLength > MAX_SCHEMA_BYTES)
    throw new PairedRunExportError("PAIRED_EXPORT_LIMIT_EXCEEDED")
  const files = [
    pairedFileClaim("rows.jsonl", rowsBytes),
    pairedFileClaim("execution.json", executionBytes),
    pairedFileClaim("schema.json", schemaBytes),
  ] as const
  const manifestPayload = {
    schema: MANIFEST_SCHEMA,
    format_scope: FORMAT_SCOPE,
    status: "complete" as const,
    source_result_authentication_tag: source.result.authentication_tag,
    source_plan_digest: source.plan.content_digest,
    row_count: rows.length,
    files,
  }
  const manifest = PairedRunExchangeManifestSchema.parse({
    ...manifestPayload,
    content_digest: calculatePairedManifestDigest(manifestPayload),
  })
  const manifestBytes = pairedManifestBytes(manifest)
  const bytes = {
    "rows.jsonl": rowsBytes,
    "execution.json": executionBytes,
    "schema.json": schemaBytes,
    "manifest.json": manifestBytes,
  }
  input.validate({ rows, execution, manifest, bytes })
  const totalBytes =
    rowsBytes.byteLength +
    executionBytes.byteLength +
    schemaBytes.byteLength +
    manifestBytes.byteLength
  if (manifestBytes.byteLength > MAX_MANIFEST_BYTES || totalBytes > input.maxOutputBytes)
    throw new PairedRunExportError("PAIRED_EXPORT_LIMIT_EXCEEDED")
  return { rows, execution, manifest, bytes, totalBytes }
}

function buildRows(source: PairedRunSource): readonly PairedRunExchangeRow[]
function buildRows(source: PairedRunSource, commitment: string): readonly PairedRunExchangeRowV3[]
function buildRows(source: PairedRunSource, commitment?: string) {
  const rows: (PairedRunExchangeRow | PairedRunExchangeRowV3)[] = []
  const images = commitment === undefined ? new Set<string>() : unplannedImageSlots(source)
  const schema =
    commitment === undefined ? PairedRunExchangeRowSchema : PairedRunExchangeRowV3Schema
  const primary = PRIMARY_INFERENCE_REPEAT_INDEX
  for (const stage of source.stages) {
    if (stage.executionStatus === "closed") continue
    const { artifact, facts } = stage
    const split = partitionForDevelopmentStage(artifact.stage)
    const cases = new Map(source.approved.evalset.cases.map((item) => [item.case_id, item]))
    for (const repeat of facts.repeats)
      for (const [arm, bundle] of [
        ["baseline", repeat.baseline],
        ["candidate", repeat.candidate],
      ] as const) {
        const outcomes = new Map(bundle.outcomes.map((outcome) => [outcome.case_id, outcome]))
        if (
          outcomes.size !== facts.plannedCaseIds.length ||
          bundle.outcomes.length !== outcomes.size ||
          bundle.assignment_digest !== source.approved.partition.assignment_digest
        )
          throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID")
        for (const caseId of facts.plannedCaseIds) {
          const outcome = outcomes.get(caseId)
          const evalCase = cases.get(caseId)
          if (
            outcome === undefined ||
            evalCase === undefined ||
            outcome.verifier.verifier_id !== evalCase.verifier.verifier_id ||
            outcome.verifier.verifier_digest !== evalCase.verifier.verifier_digest
          )
            throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID")
          rows.push(
            schema.parse({
              schema: commitment === undefined ? ROW_SCHEMA : PAIRED_ROW_SCHEMA_V3,
              cycle_run_id: source.result.cycle.run_id,
              stage_run_id: facts.stageRunId,
              repeat_run_id: repeat.repeatRunId,
              stage: artifact.stage,
              split,
              case_id: caseId,
              arm,
              repeat_index: repeat.repeatIndex,
              repeat_proof: repeat.proof,
              primary_inference:
                repeat.proof === "v1_primary_only" || repeat.repeatIndex === primary,
              planned: true,
              evidence_digest: bundle.content_digest,
              trace_digest: bundle.trace_digest,
              evalset_digest: bundle.evalset_digest,
              split_policy_digest: bundle.split_policy_digest,
              assignment_digest: commitment ?? bundle.assignment_digest,
              config_digest: outcome.config_hash,
              verifier: {
                verifier_id: evalCase.verifier.verifier_id,
                verifier_digest: evalCase.verifier.verifier_digest,
              },
              result: exportDisposition(
                outcome.outcome,
                bundle.content_digest,
                images.has(slotKey(artifact.stage, repeat.repeatIndex, caseId, arm)),
              ),
            }),
          )
        }
      }
  }
  const keys = rows.map((row) =>
    [row.stage, row.case_id, row.arm, row.repeat_index, row.repeat_run_id].join("\0"),
  )
  if (new Set(keys).size !== keys.length)
    throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID")
  return Object.freeze(rows)
}

function exportDisposition(
  outcome: VerifierEvidenceBundle["outcomes"][number]["outcome"],
  digest: string,
  unplannedImage: boolean,
) {
  const disposition = plannedDisposition(outcome, digest, unplannedImage)
  if (disposition.kind === "observed") {
    if (outcome.kind !== "binary" && outcome.kind !== "scalar")
      throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID")

    return PairedRunResultSchema.parse({
      status: "observed",
      value_kind: outcome.kind,
      verifier_value: outcome.value,
      scored_value: outcome.value,
    })
  }
  if (disposition.kind === "endpoint_failure")
    return {
      status: "endpoint_failure",
      verifier_value: null,
      scored_value: false,
      reason: disposition.reason,
    }
  return {
    status: "missing",
    verifier_value: null,
    scored_value: null,
    reason: disposition.reason,
  }
}

function buildExecution(source: PairedRunSource, rowCount: number) {
  const stages = source.stages.map((stage) => {
    const { artifact } = stage
    const plannedCaseCount = source.approved.partition.assignments.filter(
      (assignment) => assignment.split === partitionForDevelopmentStage(artifact.stage),
    ).length
    if (stage.executionStatus === "closed") {
      if (artifact.status !== "closed")
        throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID")
      return {
        execution_status: "closed" as const,
        stage: artifact.stage,
        split: partitionForDevelopmentStage(artifact.stage),
        stage_run_id: artifact.run_id,
        stage_input_digest: artifact.stage_input_digest,
        stage_artifact_digest: artifact.content_digest,
        classification: artifact.classification,
        stop_receipt_digest: artifact.stop_receipt.content_digest,
        stop_reason: artifact.stop_receipt.reason,
        reason_code: artifact.reason_codes[0],
        planned_case_count: plannedCaseCount,
        authenticated_repeat_count: 0 as const,
        exported_row_count: 0 as const,
      }
    }
    if (artifact.status !== "evaluated")
      throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID")
    const { facts } = stage
    return {
      execution_status: "evaluated" as const,
      stage: artifact.stage,
      split: partitionForDevelopmentStage(artifact.stage),
      stage_run_id: artifact.run_id,
      stage_input_digest: artifact.stage_input_digest,
      stage_artifact_digest: artifact.content_digest,
      execution_attestation_digest: artifact.execution_attestation.content_digest,
      measurement_receipt_digest: artifact.measurement_reference.receipt_digest,
      decision_digest: artifact.decision.content_digest,
      planned_case_count: facts.plannedCaseIds.length,
      authenticated_repeat_count: facts.repeats.length,
      primary_inference_repeat_index: PRIMARY_INFERENCE_REPEAT_INDEX,
      exported_row_count: facts.plannedCaseIds.length * 2 * facts.repeats.length,
    }
  })
  const execution = {
    schema: EXECUTION_SCHEMA,
    format_scope: FORMAT_SCOPE,
    status: "complete",
    source: {
      cycle_run_id: source.result.cycle.run_id,
      cycle_status: source.result.cycle.status,
      result_authentication_tag: source.result.authentication_tag,
      plan_digest: source.plan.content_digest,
      proposal_digest: source.plan.proposal,
      project_config_digest: source.config.content_digest,
      evalset_digest: source.approved.evalset.content_digest,
      split_policy_digest: source.approved.partition.split_policy_digest,
      assignment_digest: source.approved.partition.assignment_digest,
      execution_identity_digest: source.result.reservation.execution_identity_digest,
      baseline_snapshot_digest: source.result.reservation.baseline_snapshot_digest,
      candidate_snapshot_digest: source.result.reservation.candidate_snapshot_digest,
      runner: {
        profile: source.plan.runner.profile,
        profile_identity_digest: source.plan.runner.profile_identity_digest,
        executable_digest: source.plan.runner.executable.content_digest,
      },
      verifier: {
        profile_identity_digest: source.plan.verifier.profile_identity_digest,
        executable_digest: source.plan.verifier.executable.content_digest,
        protocol: source.plan.verifier.protocol,
      },
    },
    stages,
    counts: {
      stage_artifact_count: stages.length,
      evaluated_stage_count: stages.filter((stage) => stage.execution_status === "evaluated")
        .length,
      closed_stage_count: stages.filter((stage) => stage.execution_status === "closed").length,
      planned_stage_case_count_total: sum(stages, (stage) => stage.planned_case_count),
      authenticated_repeat_count_total: sum(stages, (stage) => stage.authenticated_repeat_count),
      row_count: rowCount,
    },
    claims: {
      local_result_authentication_checked: true,
      subordinate_content_and_crosslinks_checked: true,
      outcome_harness_binding: source.stages.every((stage) => stage.executionStatus === "closed")
        ? "not_applicable_no_evaluated_stages"
        : source.plan.repeats === 1
          ? "v1_not_reverified"
          : "v2_verified_against_patch_manifest",
      independently_regraded: false,
      model_contacted_by_exporter: false,
      network_contacted_by_exporter: false,
      source_project_modified_by_exporter: false,
      approval_created_by_exporter: false,
    },
    authority: {
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    },
  }
  return PairedRunExchangeExecutionSchema.parse(execution)
}

function buildSaltedExecution(
  source: PairedRunSource,
  v1: PairedRunExchangeExecution,
  assignmentCommitment: string,
  exportBuild: ProducerBuild,
) {
  const executed = v1.stages.map(
    (stage, index): Exclude<PairedRunStageV2, { execution_status: "not_run" }> => {
      const sourceStage = source.stages[index]
      if (sourceStage === undefined || sourceStage.artifact.stage !== stage.stage)
        throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID")
      const artifact = sourceStage.artifact
      const attestation = sourceStage.localAttestation
      if (attestation === undefined) throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID")
      const stageBuild = stageBuildRecord(attestation)
      if (stage.execution_status === "closed")
        return {
          ...stage,
          planned: true,
          not_run_reason: null,
          decision_digest: null,
          stage_build: stageBuild,
        }
      if (artifact.status !== "evaluated")
        throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID")
      return {
        ...stage,
        planned: true,
        not_run_reason: null,
        classification: artifact.decision.classification,
        stage_build: stageBuild,
      }
    },
  )
  const terminal = executed.at(-1)
  const notRun = PAIRED_PLANNED_STAGES.slice(executed.length).map((stage) => {
    const reason = terminal === undefined ? undefined : pairedNotRunReasonAfter(terminal)
    if (reason === undefined) throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID")
    const split = partitionForDevelopmentStage(stage)
    return {
      execution_status: "not_run" as const,
      stage,
      split,
      planned: true as const,
      not_run_reason: reason,
      classification: "not_evaluated" as const,
      decision_digest: null,
      planned_case_count: source.approved.partition.assignments.filter(
        (assignment) => assignment.split === split,
      ).length,
      authenticated_repeat_count: 0 as const,
      exported_row_count: 0 as const,
      stage_build: null,
    }
  })
  const stages = [...executed, ...notRun]
  return {
    ...v1,
    schema: EXECUTION_SCHEMA_V2,
    export_build: producerBuildRecord(exportBuild),
    source: {
      ...v1.source,
      assignment_digest: assignmentCommitment,
      assignment_binding: { commitment_profile: SALTED_COMMITMENT_PROFILE },
      split_salt: splitSaltView({
        classification: source.approved.evalset.classification,
        split_salt_origin: source.approved.receipt.split_salt_origin,
      }),
      runner_declaration: pairedRunnerDeclaration(source.plan.runner),
    },
    stages,
    counts: {
      ...v1.counts,
      not_run_stage_count: notRun.length,
      planned_stage_case_count_total: sum(stages, (stage) => stage.planned_case_count),
    },
  }
}

/**
 * Copies the sealed plan's runner: the provider the plan declares (`undeclared` for a plan sealed
 * before a provider had to be declared), the model, and the thinking level that Goppi sent, or
 * `not_sent`. For an OpenAI-compatible provider, Goppi sends the level of the plan only if the plan
 * declares the request field for it. It is a declaration, not an authenticated provider identity.
 */
function pairedRunnerDeclaration(runner: LocalNativeCyclePlan["runner"]): PairedRunnerDeclaration {
  if (runner.profile === "deterministic_node_conformance")
    return {
      provider: null,
      model: null,
      thinking_level: null,
      thinking_level_source: null,
      profile: runner.profile,
      identity_assurance: "declared",
    }
  if (runner.profile === "claude_code_2_1_341_native")
    return {
      provider: "claude_code",
      model: runner.model,
      thinking_level: null,
      thinking_level_source: null,
      profile: runner.profile,
      identity_assurance: "declared",
    }
  const request = piThinkingLevelRequest(runner)
  return {
    provider: runner.provider ?? "undeclared",
    model: runner.model,
    ...(request.sent
      ? { thinking_level: request.level, thinking_level_source: request.source }
      : { thinking_level: null, thinking_level_source: "not_sent" }),
    profile: runner.profile,
    identity_assurance: "declared",
  }
}

function producerBuildRecord(build: ProducerBuild) {
  return {
    record_state: "recorded" as const,
    ...build,
    identity_assurance: "self_reported" as const,
  }
}

function stageBuildRecord(
  attestation: NonNullable<PairedRunSource["stages"][number]["localAttestation"]>,
) {
  if (attestation.schema === "goppi.stored_artifact_attestation.v2")
    return producerBuildRecord(attestation.producer_build)
  return {
    record_state: "not_recorded" as const,
    package_name: null,
    package_version: null,
    build_digest: null,
    build_digest_unavailable_reason: null,
    identity_assurance: null,
  }
}

function boundedRows(
  rows: readonly (PairedRunExchangeRow | PairedRunExchangeRowV2 | PairedRunExchangeRowV3)[],
  maxBytes: number,
): Buffer {
  try {
    return pairedRowsBytes(rows, maxBytes)
  } catch (cause) {
    if (cause instanceof RangeError)
      throw new PairedRunExportError("PAIRED_EXPORT_LIMIT_EXCEEDED", { cause })
    throw cause
  }
}

function limit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0 || value > fallback)
    throw new PairedRunExportError("PAIRED_EXPORT_LIMIT_EXCEEDED")
  return value
}

function sum<T>(values: readonly T[], select: (value: T) => number): number {
  return values.reduce((total, value) => total + select(value), 0)
}

export async function preparePairedRunExportV4(
  input: Parameters<typeof preparePairedRunExport>[0],
  salt: Uint8Array,
  options: Readonly<{ packageMeasurement?: PackageMeasurement }> = {},
) {
  const measurement = options.packageMeasurement ?? processPackageMeasurement
  void measurement.start()
  try {
    const source = await loadAuthenticatedNativePairedRun({
      ...input,
      ...input.limits,
      includeLocalStageAttestations: true,
      comparison: true,
    })
    return projectPairedRunV4(source, salt, await measurement.confirm(), input.limits)
  } catch (cause) {
    if (cause instanceof RangeError)
      throw new PairedRunExportError("PAIRED_EXPORT_LIMIT_EXCEEDED", { cause })
    if (cause instanceof PairedRunProjectionError)
      throw new PairedRunExportError(cause.code, { cause })
    if (cause instanceof PairedRunExportError || cause instanceof DocumentVersionError) throw cause
    throw new PairedRunExportError("PAIRED_EXPORT_SOURCE_INVALID", { cause })
  }
}

/** The caller authenticates the complete local run before handing it to this projection. */
export function projectPairedRunV4(
  source: PairedRunSource,
  salt: Uint8Array,
  build: ProducerBuild,
  limits?: Parameters<typeof preparePairedRunExport>[0]["limits"],
) {
  const maxOutputBytes = limit(limits?.maxOutputBytes, MAX_OUTPUT_BYTES)
  const plainAssignmentDigest = source.approved.partition.assignment_digest
  const commitment = pairedAssignmentCommitment(salt, plainAssignmentDigest)
  const rows = buildRows(source, commitment)
  const comparison = comparisonInputs(source, rows)
  if (rows.length > limit(limits?.maxRows, MAX_ROWS))
    throw new PairedRunExportError("PAIRED_EXPORT_LIMIT_EXCEEDED")
  const base = buildSaltedExecution(source, buildExecution(source, rows.length), commitment, build)
  const { cycle_status: _status, ...identity } = base.source
  const stages = base.stages.map(
    ({ classification: _classification, decision_digest: _decision, ...stage }) => ({
      ...stage,
      not_run_reason:
        stage.not_run_reason === "earlier_stage_rejected" ||
        stage.not_run_reason === "earlier_stage_indeterminate"
          ? "earlier_stage_not_passed"
          : stage.not_run_reason,
    }),
  )
  const execution = PairedRunExchangeExecutionV4Schema.parse({
    ...base,
    schema: PAIRED_EXECUTION_SCHEMA_V4,
    source: identity,
    stages,
    comparison,
  })
  const sealed = sealExchange({
    source,
    rows,
    execution,
    schemaBytes: pairedExchangeSchemaBytesV4(),
    maxOutputBytes,
    validate: validatePairedExchangeClosureV4,
  })
  const result = pairedComparisonResultBytes(execution, rows)
  const totalBytes = sealed.totalBytes + result.byteLength
  if (totalBytes > maxOutputBytes || result.byteLength > MAX_EXECUTION_BYTES)
    throw new PairedRunExportError("PAIRED_EXPORT_LIMIT_EXCEEDED")
  return {
    ...sealed,
    source,
    plainAssignmentDigest,
    totalBytes,
    bytes: { ...sealed.bytes, "result.json": result },
  }
}
