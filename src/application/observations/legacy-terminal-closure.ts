import { createHash } from "node:crypto"
import { lstat, realpath } from "node:fs/promises"
import { basename, isAbsolute, join, relative, sep } from "node:path"

import { z } from "zod"

import { VerifierEvidenceBundleSchema } from "../../binding/types.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { partitionForDevelopmentStage } from "../../evalset/stage-partition.js"
import { loadApprovedEvalset } from "../../evalset/storage.js"
import {
  assertNotRemovedGoppiDocumentVersion,
  assertNotRemovedGoppiDocumentWithPolicy,
} from "../../measurement/document-version.js"
import {
  MeasurementReceiptV1Schema,
  MeasurementReceiptV2Schema,
} from "../../measurement/receipts.js"
import { calculateRepeatRunId } from "../../measurement/repeat-evidence.js"
import {
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
  resolveProjectArtifactPath,
} from "../../project/artifacts.js"
import { ProjectConfigSchema, RelativeProjectPathSchema } from "../../project/contracts.js"
import { openNonBlockingNoFollow } from "../../project/file-descriptors.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import {
  canonicalProjectRoot,
  isMissing,
  verifyCanonicalDirectory,
} from "../../project/private-filesystem.js"
import {
  PROJECT_DATA_IDENTITY_PATH,
  readProjectDataIdentity,
} from "../../project/project-identity-store.js"
import { loadStoredProposal } from "../../proposals/load.js"
import { validateDockerHarnessSnapshot } from "../../runtime/docker-snapshot.js"
import { openDockerAttemptReader } from "../../runtime/docker-store.js"
import { openNativeAttemptReader } from "../../runtime/native-store.js"
import { verifyStageProvenance } from "../cycle/boundaries.js"
import { verifyExecutionAttestation } from "../cycle/execution-attestation.js"
import { calculateLocalAttemptId } from "../live-execution/attempt-identity.js"
import { loadLocalExecutionScope } from "../live-execution/execution-scope.js"
import { loadLocalIntegrityKey } from "../live-execution/integrity-key.js"
import { loadLocalCyclePlan } from "../live-execution/local-plan.js"
import { validateNativeHarnessSnapshot } from "../live-execution/native-snapshot-validation.js"
import {
  verifyLocalRepeatedEvidence,
  verifyLocalRepeatedStageEvidence,
} from "../live-execution/repeat-replay.js"
import { LocalRunResultSchema, loadLocalRunResult } from "../live-execution/run-store.js"
import { readAuthenticatedLocalPreparedStage } from "../live-execution/stage-store.js"
import { observeLegacyTerminalAttempts } from "./legacy-terminal-attempts.js"
import { LegacyTerminalClosureError } from "./legacy-terminal-errors.js"

export {
  LegacyTerminalClosureError,
  type LegacyTerminalClosureErrorCode,
} from "./legacy-terminal-errors.js"

const MAX_FILES = 20_000
const MAX_FILE_BYTES = 32 * 1024 * 1024
const MAX_BLOB_OBJECT_BYTES = 48 * 1024 * 1024
const MAX_TOTAL_BYTES = 256 * 1024 * 1024
const MAX_OPERATION_MS = 60_000
const MANIFEST_MAX_BYTES = 32 * 1024 * 1024
const CLOSURE_ID_DOMAIN = "goppi:legacy-terminal-closure-identity:v1"
const CLOSURE_DOMAIN = "goppi:legacy-terminal-closure:v1"

const BlobSchema = z
  .object({
    schema: z.literal("goppi.legacy_terminal_blob.v1"),
    raw_sha256: DigestSchema,
    bytes: z.number().int().nonnegative().max(MAX_FILE_BYTES),
    content_base64: z.string(),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const bytes = Buffer.from(value.content_base64, "base64")
    if (
      bytes.length !== value.bytes ||
      bytes.toString("base64") !== value.content_base64 ||
      rawDigest(bytes) !== value.raw_sha256
    ) {
      context.addIssue({ code: "custom", message: "blob digest mismatch" })
    }
  })

const EntrySchema = z
  .object({
    source_path: RelativeProjectPathSchema.refine((path) => path.startsWith(".goppi/")),
    roles: z.array(z.string().min(1)).min(1).readonly(),
    raw_sha256: DigestSchema,
    bytes: z.number().int().nonnegative().max(MAX_FILE_BYTES),
  })
  .strict()
  .readonly()

const ManifestPayloadSchema = z
  .object({
    schema: z.literal("goppi.legacy_terminal_closure.v1"),
    closure_id: DigestSchema,
    alias: LocalAliasSchema,
    run_id: DigestSchema,
    backend: z.enum(["native", "docker"]),
    cycle_status: z.enum(["completed", "stopped", "paused"]),
    terminal_scope: z.enum(["full_cycle", "stopped_terminal", "authenticated_fixed_scope"]),
    writers_quiesced_declared: z.literal(true),
    authenticity: z.literal("content_digest_only"),
    source_verification: z.literal("source_graph_verified_at_export"),
    attempt_journal_verification: z.literal(
      "native_authenticated_or_docker_project_scope_and_receipt_bound",
    ),
    destination_reauthentication: z.literal("not_performed"),
    execution_authority: z.literal("not_included"),
    live_alias_installation: z.literal("not_included"),
    closure_scope: z.literal("internal_inspection_evidence"),
    external_dependencies: z
      .object({
        runtime_executable_bytes: z.literal("not_archived_digest_provenance_only"),
        container_image_bytes: z.literal("not_archived_digest_provenance_only"),
        provider_services: z.literal("not_archived"),
      })
      .strict()
      .readonly(),
    original_root_digest: DigestSchema,
    original_local_integrity_identity_digest: DigestSchema,
    plan_digest: DigestSchema,
    execution_identity_digest: DigestSchema,
    entries: z.array(EntrySchema).min(1).max(MAX_FILES).readonly(),
  })
  .strict()
  .readonly()

export const LegacyTerminalClosureSchema = ManifestPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { content_digest: _contentDigest, ...payload } = value
    if (
      value.entries.some(
        (entry, index) =>
          (index > 0 && entry.source_path <= (value.entries[index - 1]?.source_path ?? "")) ||
          entry.roles.some(
            (role, roleIndex) => roleIndex > 0 && role <= (entry.roles[roleIndex - 1] ?? ""),
          ),
      ) ||
      value.entries.reduce((sum, entry) => sum + entry.bytes, 0) > MAX_TOTAL_BYTES
    ) {
      context.addIssue({ code: "custom", path: ["entries"], message: "invalid closure index" })
    }
    if (
      value.closure_id !== closureId(value) ||
      value.content_digest !==
        calculateLengthPrefixedSha256([CLOSURE_DOMAIN, canonicalJson(payload)])
    ) {
      context.addIssue({ code: "custom", message: "closure digest mismatch" })
    }
  })

export type LegacyTerminalClosure = z.infer<typeof LegacyTerminalClosureSchema>

/**
 * What every closure holds that must stay private, named by category. Collection fails without
 * them: the approved evaluation set with its split salt, both harness snapshots, and the run's
 * execution records. No answer text is collected; attempts pass an allowlist and receipts keep
 * only output digests and lengths.
 */
const LEGACY_TERMINAL_CLOSURE_PRIVATE_CONTENTS = [
  "harness_snapshots",
  "raw_execution_records",
  "split_salt",
] as const

/**
 * The result of writing a closure outside the project: its manifest as stored, where it went,
 * and how to keep it.
 */
export const LegacyTerminalClosureOutputSchema = ManifestPayloadSchema.unwrap()
  .extend({
    content_digest: DigestSchema,
    archive_root: z.string().min(1),
    private_contents: z.tuple([
      z.literal("harness_snapshots"),
      z.literal("raw_execution_records"),
      z.literal("split_salt"),
    ]),
    handling: z.literal("keep_with_private_material_never_shared_or_synced"),
  })
  .strict()
  .readonly()

export function legacyTerminalClosureOutput(closure: LegacyTerminalClosure, archiveRoot: string) {
  return LegacyTerminalClosureOutputSchema.parse({
    ...closure,
    archive_root: archiveRoot,
    private_contents: LEGACY_TERMINAL_CLOSURE_PRIVATE_CONTENTS,
    handling: "keep_with_private_material_never_shared_or_synced",
  })
}

export const ReadOnlyLegacyTerminalRestoreSchema = z
  .object({
    schema: z.literal("goppi.read_only_legacy_terminal_restore.v1"),
    closure_id: DigestSchema,
    evidence_root: z.string().regex(/^\.goppi\/imported-terminal-runs\/private\/[a-f0-9]{64}$/),
    file_count: z.number().int().positive().max(MAX_FILES),
    authenticity: z.literal("content_digest_only"),
    source_verification: z.literal("source_graph_verified_at_export"),
    destination_reauthentication: z.literal("not_performed"),
    runnable: z.literal(false),
  })
  .strict()
  .readonly()

export const ReadOnlyLegacyTerminalProjectionSchema = z
  .object({
    schema: z.literal("goppi.read_only_legacy_terminal_projection.v1"),
    closure_id: DigestSchema,
    alias: LocalAliasSchema,
    run_id: DigestSchema,
    backend: z.enum(["native", "docker"]),
    cycle_status: z.enum(["completed", "stopped", "paused"]),
    terminal_scope: z.enum(["full_cycle", "stopped_terminal", "authenticated_fixed_scope"]),
    classification: z.string().min(1),
    lifecycle_state: z.string().min(1),
    stage_count: z.number().int().nonnegative(),
    observation_count: z.number().int().nonnegative(),
    file_count: z.number().int().positive().max(MAX_FILES),
    total_bytes: z.number().int().nonnegative().max(MAX_TOTAL_BYTES),
    authenticity: z.literal("content_digest_only"),
    original_result_authentication: z.literal("verified_at_export_not_reauthenticated"),
    raw_answers_included_in_view: z.literal(false),
    runnable: z.literal(false),
  })
  .strict()
  .readonly()

export async function createLegacyTerminalClosure(input: {
  sourceProjectRoot: string
  archiveProjectRoot: string
  alias: string
  writersQuiesced: true
  ports?: Readonly<{ beforeFinalStabilityCheck?: () => void | Promise<void> }>
}): Promise<LegacyTerminalClosure> {
  if (input.writersQuiesced !== true)
    throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_WRITERS_NOT_QUIESCED")
  await assertSeparateRoots(input.sourceProjectRoot, input.archiveProjectRoot)
  const deadline = performance.now() + MAX_OPERATION_MS
  const alias = LocalAliasSchema.parse(input.alias)
  const key = await loadLocalIntegrityKey(input.sourceProjectRoot, { create: false })
  const result = await loadLocalRunResult(input.sourceProjectRoot, alias, key, {
    reservationMaxBytes: 1 * 1024 * 1024,
    resultMaxBytes: 32 * 1024 * 1024,
    readBudget: { remainingBytes: 64 * 1024 * 1024 },
  })
  await verifyLocalRepeatedEvidence(input.sourceProjectRoot, result, {
    maxBytes: 32 * 1024 * 1024,
  })
  const terminalScope = await terminalScopeFor(input.sourceProjectRoot, result, key)
  const backend = result.reservation.backend ?? "docker"
  const attemptObservation = await observeLegacyTerminalAttempts(
    input.sourceProjectRoot,
    deadline,
    MAX_FILES,
  )
  const plan = await loadLocalCyclePlan(
    input.sourceProjectRoot,
    result.reservation.plan_digest,
    backend,
  )
  const [proposal, approved] = await Promise.all([
    loadStoredProposal(input.sourceProjectRoot, plan.proposal),
    loadApprovedEvalset(`${input.sourceProjectRoot}/goppi.project.json`, plan.approved_draft),
  ])
  const config = ProjectConfigSchema.parse(
    JSON.parse(await readProjectFile(input.sourceProjectRoot, ".goppi/config.json")),
  )
  const collector = new SourceCollector(input.sourceProjectRoot, deadline)
  await collector.add(".goppi/config.json", "project_config")
  await collector.add(".goppi/local-integrity/identity.json", "original_auth_context")
  if ((await readProjectDataIdentity(input.sourceProjectRoot)) !== undefined)
    await collector.add(PROJECT_DATA_IDENTITY_PATH, "portable_data_identity")
  await collector.add(
    `.goppi/runs/${result.cycle.run_id.slice(7)}/local-result.json`,
    "authenticated_result",
  )
  await collector.add(
    backend === "native"
      ? `.goppi/native-plans/${plan.content_digest.slice(7)}.json`
      : `.goppi/docker-plans/${plan.content_digest.slice(7)}.json`,
    "sealed_plan",
  )
  await collector.add(`.goppi/proposals/${plan.proposal.slice(7)}.json`, "proposal")
  await collector.add(`.goppi/proposals/${plan.proposal.slice(7)}.diff`, "proposal_diff")
  const approvedRoot = `.goppi/evalset/approved/${plan.approved_draft.slice(7)}`
  for (const leaf of [
    "evalset.json",
    "approval-receipt.json",
    "partition-receipt.json",
    "authoring.json",
  ])
    await collector.add(`${approvedRoot}/${leaf}`, "approved_evalset")
  if (result.reservation.execution_scope_digest !== undefined) {
    await collector.add(`.goppi/execution-scopes/${alias}.json`, "fixed_execution_scope")
  }
  if (result.holdout_exposure !== undefined && result.holdout_exposure.status === "recorded") {
    await collector.add(
      `.goppi/holdout-exposures/${result.cycle.run_id.slice(7)}/receipt.json`,
      "holdout_exposure_receipt",
    )
  }
  await collectSnapshots(collector, result, backend)
  for (const stage of result.cycle.stage_artifacts) {
    const prepared = await readAuthenticatedLocalPreparedStage({
      projectRoot: input.sourceProjectRoot,
      key,
      executionIdentityDigest: result.reservation.execution_identity_digest,
      runId: stage.run_id,
      stage: stage.stage,
      stageInputDigest: stage.stage_input_digest,
      deadline,
      verifyArtifact: (artifact) =>
        verifyLocalRepeatedStageEvidence(
          input.sourceProjectRoot,
          result.reservation.plan_digest,
          artifact,
          backend,
        ),
    })
    if (canonicalJson(prepared.artifact) !== canonicalJson(stage)) {
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
    }
    const runHex = stage.run_id.slice(7)
    const inputHex = stage.stage_input_digest.slice(7)
    await collector.add(
      `.goppi/runs/${runHex}/local-stages/${stage.stage}/${inputHex}.json`,
      "authenticated_stage",
    )
    await collector.add(
      `.goppi/runs/${runHex}/artifacts/${stage.content_digest.slice(7)}.json`,
      "stage_artifact",
    )
    await collector.add(
      `.goppi/runs/${runHex}/stages/${stage.stage}/${inputHex}.json`,
      "stage_reference",
    )
    if (stage.status === "evaluated") {
      const bundleDigests =
        stage.execution_attestation.schema === "goppi.stage_execution_attestation.v1"
          ? [
              stage.execution_attestation.baseline.evidence_digest,
              stage.execution_attestation.candidate.evidence_digest,
            ]
          : stage.execution_attestation.repeats.flatMap((repeat) => [
              repeat.baseline.evidence_digest,
              repeat.candidate.evidence_digest,
            ])
      const bundles = new Map<string, z.infer<typeof VerifierEvidenceBundleSchema>>()
      for (const digest of new Set(bundleDigests)) {
        const bundle = VerifierEvidenceBundleSchema.parse(
          JSON.parse(
            await readProjectFile(
              input.sourceProjectRoot,
              `.goppi/evidence/verifier/${digest.slice(7)}.json`,
            ),
          ),
        )
        if (bundle.content_digest !== digest)
          throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
        bundles.set(digest, bundle)
        await collector.add(`.goppi/evidence/verifier/${digest.slice(7)}.json`, "verifier_evidence")
      }
      if (stage.execution_attestation.schema === "goppi.stage_execution_attestation.v1") {
        const baseline = bundles.get(stage.execution_attestation.baseline.evidence_digest)
        const candidate = bundles.get(stage.execution_attestation.candidate.evidence_digest)
        if (baseline === undefined || candidate === undefined)
          throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
        const execution = { kind: "completed" as const, baseline, candidate }
        verifyStageProvenance(
          execution,
          approved,
          proposal.manifest,
          config.content_digest,
          stage.stage,
        )
        verifyExecutionAttestation(execution, stage.execution_attestation, {
          runId: stage.run_id,
          stage: stage.stage,
          stageInputDigest: stage.stage_input_digest,
          projectConfigDigest: config.content_digest,
          expectedRepeats: 1,
          caseIds: approved.partition.assignments
            .filter((assignment) => assignment.split === partitionForDevelopmentStage(stage.stage))
            .map((assignment) => assignment.case_id),
        })
      }
      const measurementDigest = stage.measurement_reference.receipt_digest
      const measurementText = await readProjectFile(
        input.sourceProjectRoot,
        `.goppi/evidence/measurements/${measurementDigest.slice(7)}.json`,
      )
      const measurementInput: unknown = JSON.parse(measurementText)
      const measurement =
        MeasurementReceiptV1Schema.safeParse(measurementInput).data ??
        MeasurementReceiptV2Schema.parse(measurementInput)
      if (
        measurement.content_digest !== measurementDigest ||
        canonicalJson(measurement) !== canonicalJson(stage.measurement_receipt)
      )
        throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
      await collector.add(
        `.goppi/evidence/measurements/${measurementDigest.slice(7)}.json`,
        "measurement_receipt",
      )
    }
  }
  const plannedAttemptIds = derivePlannedAttemptIds(result, approved, backend, plan.repeats)
  const observedAttemptIds = new Set(
    result.observations.map((observation) => observation.receipt.attempt_id),
  )
  if (backend === "native") {
    const attemptReader = await openNativeAttemptReader(input.sourceProjectRoot)
    for (const attemptId of plannedAttemptIds) {
      const attempt = await attemptReader.inspect(attemptId)
      if (!observedAttemptIds.has(attemptId)) {
        if (attempt !== null)
          throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL")
        continue
      }
      const observation = result.observations.find((item) => item.receipt.attempt_id === attemptId)
      if (
        observation === undefined ||
        attempt === null ||
        attempt.cleanup !== "complete" ||
        attempt.receipt?.content_digest !== observation.receipt.content_digest
      )
        throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INCOMPLETE")
      await collector.addTree(`.goppi/native-attempts/${attemptId}`, "terminal_attempt")
    }
  } else {
    const attemptReader = await openDockerAttemptReader(input.sourceProjectRoot)
    for (const attemptId of plannedAttemptIds) {
      const attempt = await attemptReader.inspect(attemptId)
      if (!observedAttemptIds.has(attemptId)) {
        if (attempt !== null)
          throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL")
        continue
      }
      const observation = result.observations.find((item) => item.receipt.attempt_id === attemptId)
      if (
        observation === undefined ||
        attempt === null ||
        attempt.cleanup !== "removed" ||
        attempt.terminalObserved?.content_digest !== observation.receipt.content_digest ||
        attempt.receipt?.content_digest !== observation.receipt.content_digest
      )
        throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INCOMPLETE")
      await collector.addTree(`.goppi/docker-attempts/${attemptId}`, "terminal_attempt")
    }
  }
  if (result.transport_waits !== undefined)
    await collector.addTree(
      `.goppi/runs/${result.cycle.run_id.slice(7)}/transport-waits`,
      "transport_wait",
    )
  if (result.resume_replays !== undefined)
    await collector.addTree(
      `.goppi/runs/${result.cycle.run_id.slice(7)}/resume-replays`,
      "resume_replay",
    )
  const originalIdentityText = await readProjectFile(
    input.sourceProjectRoot,
    ".goppi/local-integrity/identity.json",
  )
  const originalIdentity = z
    .object({ schema: z.literal("goppi.local_integrity_identity.v1"), key_digest: DigestSchema })
    .strict()
    .parse(JSON.parse(originalIdentityText))
  await collector.verifyStable()
  const entries = collector.entries()
  const payload = {
    schema: "goppi.legacy_terminal_closure.v1" as const,
    closure_id: calculateLengthPrefixedSha256([
      CLOSURE_ID_DOMAIN,
      alias,
      result.cycle.run_id,
      canonicalJson(entries),
    ]),
    alias,
    run_id: result.cycle.run_id,
    backend,
    cycle_status: result.cycle.status,
    terminal_scope: terminalScope,
    writers_quiesced_declared: true as const,
    authenticity: "content_digest_only" as const,
    source_verification: "source_graph_verified_at_export" as const,
    attempt_journal_verification:
      "native_authenticated_or_docker_project_scope_and_receipt_bound" as const,
    destination_reauthentication: "not_performed" as const,
    execution_authority: "not_included" as const,
    live_alias_installation: "not_included" as const,
    closure_scope: "internal_inspection_evidence" as const,
    external_dependencies: {
      runtime_executable_bytes: "not_archived_digest_provenance_only" as const,
      container_image_bytes: "not_archived_digest_provenance_only" as const,
      provider_services: "not_archived" as const,
    },
    original_root_digest: calculateLengthPrefixedSha256([
      "goppi:legacy-terminal-original-root:v1",
      await canonicalProjectRoot(input.sourceProjectRoot),
    ]),
    original_local_integrity_identity_digest: originalIdentity.key_digest,
    plan_digest: plan.content_digest,
    execution_identity_digest: result.reservation.execution_identity_digest,
    entries,
  }
  const manifest = LegacyTerminalClosureSchema.parse({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([CLOSURE_DOMAIN, canonicalJson(payload)]),
  })
  await input.ports?.beforeFinalStabilityCheck?.()
  await attemptObservation.verifyUnchanged()
  await collector.verifyStable()
  await publishClosure(input.archiveProjectRoot, manifest, collector)
  return manifest
}

export async function readLegacyTerminalClosure(
  archiveProjectRoot: string,
  closureIdInput: string,
): Promise<LegacyTerminalClosure> {
  const closureId = DigestSchema.parse(closureIdInput)
  const base = archiveBase(closureId)
  let manifest: LegacyTerminalClosure
  try {
    manifest = LegacyTerminalClosureSchema.parse(
      JSON.parse(
        await readProjectFile(archiveProjectRoot, `${base}/completion.json`, {
          maxBytes: MANIFEST_MAX_BYTES,
        }),
      ),
    )
  } catch (cause) {
    if (isMissing(cause)) throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INCOMPLETE")
    throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
  }
  if (manifest.closure_id !== closureId)
    throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
  await readClosureObjects(archiveProjectRoot, base, manifest)
  return manifest
}

export async function restoreLegacyTerminalClosureReadOnly(
  archiveProjectRoot: string,
  destinationProjectRoot: string,
  closureId: string,
) {
  await assertSeparateRoots(archiveProjectRoot, destinationProjectRoot)
  const manifest = await readLegacyTerminalClosure(archiveProjectRoot, closureId)
  const sourceBase = archiveBase(manifest.closure_id)
  const destinationBase = importedBase(manifest.closure_id)
  const objects = await readClosureObjects(archiveProjectRoot, sourceBase, manifest)
  for (const object of objects) {
    await writeImmutableProjectJson(
      destinationProjectRoot,
      `${destinationBase}/objects/sha256/${object.raw_sha256.slice(7)}.json`,
      object,
    )
  }
  await writeImmutableProjectJson(
    destinationProjectRoot,
    `${destinationBase}/completion.json`,
    manifest,
  )
  return ReadOnlyLegacyTerminalRestoreSchema.parse({
    schema: "goppi.read_only_legacy_terminal_restore.v1",
    closure_id: manifest.closure_id,
    evidence_root: destinationBase,
    file_count: manifest.entries.length,
    authenticity: "content_digest_only",
    source_verification: "source_graph_verified_at_export",
    destination_reauthentication: "not_performed",
    runnable: false,
  })
}

export async function readRestoredLegacyTerminalClosure(
  destinationProjectRoot: string,
  closureIdInput: string,
): Promise<LegacyTerminalClosure> {
  const closureId = DigestSchema.parse(closureIdInput)
  const base = importedBase(closureId)
  let manifest: LegacyTerminalClosure
  try {
    manifest = LegacyTerminalClosureSchema.parse(
      JSON.parse(
        await readProjectFile(destinationProjectRoot, `${base}/completion.json`, {
          maxBytes: MANIFEST_MAX_BYTES,
        }),
      ),
    )
  } catch {
    throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
  }
  if (manifest.closure_id !== closureId)
    throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
  await readClosureObjects(destinationProjectRoot, base, manifest)
  return manifest
}

function decodeClosureBlobJson(blob: z.infer<typeof BlobSchema>): unknown {
  try {
    return JSON.parse(Buffer.from(blob.content_base64, "base64").toString("utf8"))
  } catch {
    throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
  }
}

function assertRestoredClosureVersions(
  manifest: LegacyTerminalClosure,
  objects: readonly z.infer<typeof BlobSchema>[],
): unknown {
  const resultEntry = manifest.entries.find((entry) => entry.roles.includes("authenticated_result"))
  const resultObject = objects.find((object) => object.raw_sha256 === resultEntry?.raw_sha256)
  let rawResult: unknown
  if (resultObject !== undefined) {
    rawResult = decodeClosureBlobJson(resultObject)
    assertNotRemovedGoppiDocumentVersion(rawResult)
  }
  const planEntry = manifest.entries.find((entry) => entry.roles.includes("sealed_plan"))
  const planObject = objects.find((object) => object.raw_sha256 === planEntry?.raw_sha256)
  if (planObject !== undefined) {
    assertNotRemovedGoppiDocumentWithPolicy(decodeClosureBlobJson(planObject))
  }
  return rawResult
}

export async function inspectRestoredLegacyTerminalClosure(
  destinationProjectRoot: string,
  closureId: string,
) {
  const manifest = await readRestoredLegacyTerminalClosure(destinationProjectRoot, closureId)
  const objects = await readClosureObjects(
    destinationProjectRoot,
    importedBase(manifest.closure_id),
    manifest,
  )
  const rawResult = assertRestoredClosureVersions(manifest, objects)
  if (rawResult === undefined)
    throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
  const result = LocalRunResultSchema.parse(rawResult)
  if (result.cycle.run_id !== manifest.run_id || result.reservation.alias !== manifest.alias)
    throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
  return ReadOnlyLegacyTerminalProjectionSchema.parse({
    schema: "goppi.read_only_legacy_terminal_projection.v1",
    closure_id: manifest.closure_id,
    alias: manifest.alias,
    run_id: manifest.run_id,
    backend: manifest.backend,
    cycle_status: manifest.cycle_status,
    terminal_scope: manifest.terminal_scope,
    classification: result.cycle.classification,
    lifecycle_state: result.cycle.lifecycle_state,
    stage_count: result.cycle.stage_artifacts.length,
    observation_count: result.observations.length,
    file_count: manifest.entries.length,
    total_bytes: manifest.entries.reduce((sum, entry) => sum + entry.bytes, 0),
    authenticity: "content_digest_only",
    original_result_authentication: "verified_at_export_not_reauthenticated",
    raw_answers_included_in_view: false,
    runnable: false,
  })
}

export async function exportRestoredLegacyTerminalClosure(
  destinationProjectRoot: string,
  archiveProjectRoot: string,
  closureId: string,
): Promise<LegacyTerminalClosure> {
  await assertSeparateRoots(destinationProjectRoot, archiveProjectRoot)
  const manifest = await readRestoredLegacyTerminalClosure(destinationProjectRoot, closureId)
  const objects = await readClosureObjects(
    destinationProjectRoot,
    importedBase(manifest.closure_id),
    manifest,
  )
  assertRestoredClosureVersions(manifest, objects)
  const base = archiveBase(manifest.closure_id)
  for (const object of objects) {
    await writeImmutableProjectJson(
      archiveProjectRoot,
      `${base}/objects/sha256/${object.raw_sha256.slice(7)}.json`,
      object,
    )
  }
  await writeImmutableProjectJson(archiveProjectRoot, `${base}/completion.json`, manifest)
  return readLegacyTerminalClosure(archiveProjectRoot, manifest.closure_id)
}

async function terminalScopeFor(
  root: string,
  result: Awaited<ReturnType<typeof loadLocalRunResult>>,
  key: Uint8Array,
) {
  if (result.cycle.status === "completed") return "full_cycle" as const
  if (result.cycle.status === "stopped") return "stopped_terminal" as const
  if (result.cycle.status !== "paused" || result.reservation.execution_scope_digest === undefined)
    throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL")
  const scope = await loadLocalExecutionScope(root, result.reservation.alias, key)
  if (scope?.content_digest !== result.reservation.execution_scope_digest)
    throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL")
  return "authenticated_fixed_scope" as const
}

async function collectSnapshots(
  collector: SourceCollector,
  result: Awaited<ReturnType<typeof loadLocalRunResult>>,
  backend: "native" | "docker",
): Promise<void> {
  for (const [variant, sourceDigest] of [
    ["baseline", result.reservation.baseline_snapshot_digest],
    ["candidate", result.reservation.candidate_snapshot_digest],
  ] as const) {
    const sourceLeaf = `.goppi/workspaces/${result.reservation.workspace_namespace}/${variant}`
    if (backend === "native")
      await validateNativeHarnessSnapshot(collector.root, {
        source_leaf_relative: sourceLeaf,
        source_digest: sourceDigest,
      })
    else
      await validateDockerHarnessSnapshot(collector.root, {
        source_leaf_relative: sourceLeaf,
        source_digest: sourceDigest,
        target: "/goppi/harness",
        mode: "readonly",
      })
    await collector.addTree(sourceLeaf, `${variant}_snapshot`)
  }
}

function derivePlannedAttemptIds(
  result: Awaited<ReturnType<typeof loadLocalRunResult>>,
  approved: Awaited<ReturnType<typeof loadApprovedEvalset>>,
  backend: "native" | "docker",
  repeats: number,
): Set<string> {
  const ids = new Set<string>()
  const stages =
    result.cycle.schema === "goppi.manual_cycle_result.v1"
      ? (["same_batch", "held_in", "held_out"] as const).map((stage) => ({
          stage,
          repeatRunIds: undefined,
        }))
      : result.cycle.stage_artifacts.map((stage) => ({
          stage: stage.stage,
          repeatRunIds: Array.from({ length: repeats }, (_, repeatIndex) =>
            calculateRepeatRunId({
              runId: result.cycle.run_id,
              stage: stage.stage,
              stageInputDigest: stage.stage_input_digest,
              repeatIndex,
            }),
          ),
        }))
  for (const stage of stages) {
    const identity = { run_id: result.cycle.run_id, stage: stage.stage }
    const caseIds = approved.partition.assignments
      .filter((assignment) => assignment.split === partitionForDevelopmentStage(stage.stage))
      .map((assignment) => assignment.case_id)
    const repeatRunIds = stage.repeatRunIds
    for (const caseId of caseIds) {
      for (const variant of ["baseline", "candidate"] as const) {
        for (const operation of ["runner", "verifier"] as const) {
          if (repeatRunIds === undefined) {
            ids.add(
              calculateLocalAttemptId(identity, variant, caseId, operation, undefined, backend),
            )
          } else {
            for (const repeatRunId of repeatRunIds) {
              ids.add(
                calculateLocalAttemptId(
                  identity,
                  variant,
                  caseId,
                  operation,
                  { runId: repeatRunId },
                  backend,
                ),
              )
            }
          }
        }
      }
    }
  }
  if (result.observations.some((item) => !ids.has(item.receipt.attempt_id))) {
    throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
  }
  return ids
}

type ObservedSourceDirectory = NonNullable<
  Awaited<ReturnType<typeof resolveOptionalProjectDirectoryWithIdentity>>
>
type SourceDirectoryMember = Readonly<{ name: string; kind: "directory" | "file" }>

class SourceCollector {
  private readonly values = new Map<string, { bytes: Buffer; roles: Set<string>; target: string }>()
  private readonly directories = new Map<
    string,
    Readonly<{ observed: ObservedSourceDirectory; members: readonly SourceDirectoryMember[] }>
  >()
  private totalBytes = 0
  private totalDirectoryEntries = 0
  constructor(
    readonly root: string,
    private readonly deadline: number,
  ) {}

  async add(path: string, role: string): Promise<void> {
    await this.addAt(path, role, await resolveProjectArtifactPath(this.root, path))
  }

  private async addAt(path: string, role: string, target: string): Promise<void> {
    this.checkLimits()
    if (forbiddenSourcePath(path))
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
    const existing = this.values.get(path)
    if (existing !== undefined) {
      existing.roles.add(role)
      return
    }
    const bytes = await readStableBytes(target)
    this.values.set(path, { bytes, roles: new Set([role]), target })
    this.totalBytes += bytes.length
    this.checkLimits()
  }

  async addTree(path: string, role: string): Promise<void> {
    const walk = async (relativePath: string, observed: ObservedSourceDirectory): Promise<void> => {
      this.checkLimits()
      const previous = this.directories.get(relativePath)
      const members = await this.readDirectory(relativePath, observed)
      if (previous !== undefined && canonicalJson(previous.members) !== canonicalJson(members))
        throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
      if (previous === undefined) this.totalDirectoryEntries += members.length
      this.directories.set(relativePath, { observed, members })
      this.checkLimits()
      for (const member of members) {
        const childRelative = `${relativePath}/${member.name}`
        const child = join(observed.path, member.name)
        if (member.kind === "directory") {
          const previousChild = this.directories.get(childRelative)
          const childObserved = previousChild?.observed ?? (await this.observeChildDirectory(child))
          await walk(childRelative, childObserved)
        } else await this.addAt(childRelative, role, child)
      }
    }
    const existing = this.directories.get(path)
    let observed: ObservedSourceDirectory | undefined
    try {
      observed =
        existing?.observed ?? (await resolveOptionalProjectDirectoryWithIdentity(this.root, path))
    } catch {
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
    }
    if (observed === undefined)
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INCOMPLETE")
    await walk(path, observed)
  }

  private async observeChildDirectory(path: string): Promise<ObservedSourceDirectory> {
    try {
      return { path, identity: await verifyCanonicalDirectory(path, basename(path)) }
    } catch (cause) {
      const missing = isMissing(cause) || (cause instanceof Error && isMissing(cause.cause))
      throw new LegacyTerminalClosureError(
        missing ? "LEGACY_TERMINAL_CLOSURE_INCOMPLETE" : "LEGACY_TERMINAL_CLOSURE_INVALID",
      )
    }
  }

  private async readDirectory(
    path: string,
    observed: ObservedSourceDirectory,
  ): Promise<readonly SourceDirectoryMember[]> {
    try {
      return await readObservedProjectDirectory(observed, path, async (directory) => {
        const members: SourceDirectoryMember[] = []
        for await (const entry of directory) {
          this.checkLimits()
          if (members.length >= MAX_FILES)
            throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_LIMIT_EXCEEDED")
          if (entry.isDirectory()) members.push({ name: entry.name, kind: "directory" })
          else if (entry.isFile()) members.push({ name: entry.name, kind: "file" })
          else throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
        }
        return members.sort((left, right) => left.name.localeCompare(right.name))
      })
    } catch (cause) {
      if (cause instanceof LegacyTerminalClosureError) throw cause
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
    }
  }

  entries() {
    return [...this.values]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([source_path, value]) => ({
        source_path,
        roles: [...value.roles].sort(),
        raw_sha256: rawDigest(value.bytes),
        bytes: value.bytes.length,
      }))
  }

  objects() {
    const objects = new Map<string, z.infer<typeof BlobSchema>>()
    for (const value of this.values.values()) {
      const digest = rawDigest(value.bytes)
      if (objects.has(digest)) continue
      objects.set(
        digest,
        BlobSchema.parse({
          schema: "goppi.legacy_terminal_blob.v1",
          raw_sha256: digest,
          bytes: value.bytes.length,
          content_base64: value.bytes.toString("base64"),
        }),
      )
    }
    return objects
  }

  async verifyStable(): Promise<void> {
    for (const [path, { observed, members }] of this.directories) {
      this.checkLimits()
      if (canonicalJson(await this.readDirectory(path, observed)) !== canonicalJson(members))
        throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
    }
    for (const value of this.values.values()) {
      this.checkLimits()
      const current = await readStableBytes(value.target)
      if (!current.equals(value.bytes))
        throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
    }
  }

  private checkLimits() {
    if (
      this.values.size > MAX_FILES ||
      this.directories.size > MAX_FILES ||
      this.totalDirectoryEntries > MAX_FILES ||
      this.totalBytes > MAX_TOTAL_BYTES ||
      performance.now() > this.deadline
    )
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_LIMIT_EXCEEDED")
  }
}

async function publishClosure(
  archiveRoot: string,
  manifest: LegacyTerminalClosure,
  collector: SourceCollector,
) {
  const base = archiveBase(manifest.closure_id)
  const objects = collector.objects()
  for (const digest of new Set(manifest.entries.map((entry) => entry.raw_sha256))) {
    const object = objects.get(digest)
    if (object === undefined)
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
    await writeImmutableProjectJson(
      archiveRoot,
      `${base}/objects/sha256/${digest.slice(7)}.json`,
      object,
    )
  }
  await writeImmutableProjectJson(archiveRoot, `${base}/completion.json`, manifest)
}

async function readClosureObjects(root: string, base: string, manifest: LegacyTerminalClosure) {
  const objects = []
  const total = { bytes: 0 }
  const deadline = performance.now() + MAX_OPERATION_MS
  for (const digest of new Set(manifest.entries.map((entry) => entry.raw_sha256))) {
    if (performance.now() > deadline)
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_LIMIT_EXCEEDED")
    const object = BlobSchema.parse(
      JSON.parse(
        await readProjectFile(root, `${base}/objects/sha256/${digest.slice(7)}.json`, {
          maxBytes: MAX_BLOB_OBJECT_BYTES,
        }),
      ),
    )
    if (object.raw_sha256 !== digest)
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
    total.bytes += object.bytes
    if (total.bytes > MAX_TOTAL_BYTES)
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_LIMIT_EXCEEDED")
    objects.push(object)
  }
  for (const entry of manifest.entries) {
    const object = objects.find((value) => value.raw_sha256 === entry.raw_sha256)
    if (object === undefined || object.bytes !== entry.bytes)
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
  }
  return objects
}

async function readStableBytes(path: string): Promise<Buffer> {
  const handle = await openNonBlockingNoFollow(path)
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(MAX_FILE_BYTES))
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
    const buffer = Buffer.allocUnsafe(Number(before.size) + 1)
    let length = 0
    while (length < buffer.length) {
      const read = await handle.read(buffer, length, buffer.length - length, length)
      if (read.bytesRead === 0) break
      length += read.bytesRead
    }
    if (length !== Number(before.size))
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
    const bytes = buffer.subarray(0, length)
    const [after, current] = await Promise.all([
      handle.stat({ bigint: true }),
      lstat(path, { bigint: true }),
    ])
    if (
      !current.isFile() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      after.dev !== current.dev ||
      after.ino !== current.ino
    )
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
    return bytes
  } finally {
    await handle.close()
  }
}

async function assertSeparateRoots(left: string, right: string) {
  const canonicalLeft = await realpath(left)
  const canonicalRight = await realpath(right)
  const contained = (parent: string, child: string) => {
    const nested = relative(parent, child)
    return (
      nested.length > 0 && nested !== ".." && !nested.startsWith(`..${sep}`) && !isAbsolute(nested)
    )
  }
  if (
    canonicalLeft === canonicalRight ||
    contained(canonicalLeft, canonicalRight) ||
    contained(canonicalRight, canonicalLeft)
  )
    throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_ROOT_CONFLICT")
}

function forbiddenSourcePath(path: string) {
  return (
    path === ".goppi/local-integrity/key.json" ||
    path === ".goppi/native-authentication-key.json" ||
    path === ".goppi/identity/workspace-authority/key.json" ||
    path.endsWith("/.env") ||
    path === ".env"
  )
}

function closureId(value: { alias: string; run_id: string; entries: readonly unknown[] }) {
  return calculateLengthPrefixedSha256([
    CLOSURE_ID_DOMAIN,
    value.alias,
    value.run_id,
    canonicalJson(value.entries),
  ])
}

function archiveBase(closureId: string) {
  return `.goppi/legacy-terminal-closures/private/${DigestSchema.parse(closureId).slice(7)}`
}

function importedBase(closureId: string) {
  return `.goppi/imported-terminal-runs/private/${DigestSchema.parse(closureId).slice(7)}`
}

function rawDigest(bytes: Uint8Array) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}
