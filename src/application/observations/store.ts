import { DigestSchema } from "../../contracts/common.js"
import { type ReadProjectByteBudget, readProjectFile } from "../../project/artifacts.js"
import {
  preflightImmutableProjectJson,
  writeImmutableProjectJson,
} from "../../project/immutable-artifacts.js"
import { isMissing } from "../../project/private-filesystem.js"
import {
  type BaselineAnswerCheckpoint,
  BaselineAnswerCheckpointSchema,
  type BaselineObservationIdentity,
  BaselineObservationIdentitySchema,
  type BaselineObservationManifest,
  BaselineObservationManifestSchema,
  calculateBaselineAnswerCheckpointDigest,
  calculateBaselineObservationId,
  calculateBaselineObservationManifestDigest,
  calculateObservationArtifactDigest,
  type ObservationArtifactKind,
  type ObservationArtifactReference,
  ObservationJsonValueSchema,
  type ObservationObject,
  ObservationObjectSchema,
  type ObservationRetentionProfile,
  ObservationRetentionProfileSchema,
} from "./contracts.js"

import { beginObservationPublication, completeObservationPublication } from "./publication.js"

const JSON_ARTIFACT_MAX_BYTES = 1 * 1_024 * 1_024
export const OBSERVATION_TRACE_MAX_BYTES = 1 * 1_024 * 1_024
const OBSERVATION_TRACE_TOTAL_MAX_BYTES = 2 * OBSERVATION_TRACE_MAX_BYTES
/**
 * An answer of 1 MiB, the longest one that Goppi scores, as JSON: up to six bytes for each byte, and
 * two quotation marks.
 */
const ANSWER_JSON_MAX_BYTES = OBSERVATION_TRACE_MAX_BYTES * 6 + 2
/** An object file that holds such an answer or a private stream. */
const TEXT_JSON_MAX_BYTES = OBSERVATION_TRACE_MAX_BYTES * 6 + 1_024
const MANIFEST_MAX_BYTES = 64 * 1_024

export type SaveBaselineObservationInput = Readonly<{
  identity: BaselineObservationIdentity
  retention_profile: ObservationRetentionProfile
  answer: unknown
  receipt: unknown
  verifier_result: unknown
  /** Private-only, bounded streams. Callers remain responsible for credential scanning. */
  raw_streams?: Readonly<{ stdout: string; stderr: string }>
}>

export type StoredBaselineObservation = Readonly<{
  manifest: BaselineObservationManifest
  artifacts: Readonly<{
    answer?: ObservationObject["value"]
    receipt: ObservationObject["value"]
    verifier_result: ObservationObject["value"]
    stdout?: string
    stderr?: string
  }>
}>

export type StoredBaselineObservationEvidence = Readonly<{
  manifest: BaselineObservationManifest
  artifacts: Readonly<{
    receipt: ObservationObject["value"]
    verifier_result: ObservationObject["value"]
  }>
}>

export type SavePendingBaselineAnswerInput = Readonly<{
  identity: BaselineObservationIdentity
  retention_profile: ObservationRetentionProfile
  answer: unknown
  runner_receipt: unknown
}>

export type StoredPendingBaselineAnswer = Readonly<{
  checkpoint: BaselineAnswerCheckpoint
  answer?: ObservationObject["value"]
  runner_receipt: ObservationObject["value"]
}>

export class ObservationStoreError extends Error {
  constructor(
    readonly code:
      | "OBSERVATION_INPUT_INVALID"
      | "OBSERVATION_ARTIFACT_TOO_LARGE"
      | "OBSERVATION_MANIFEST_INVALID"
      | "OBSERVATION_ARTIFACT_MISSING"
      | "OBSERVATION_ARTIFACT_INVALID",
    options?: ErrorOptions,
  ) {
    super(code, options)
    this.name = "ObservationStoreError"
  }
}

/**
 * Publishes private objects first and the immutable completion manifest last.
 * This validates content addressing only; it does not authenticate the producer of a receipt.
 */
export async function saveBaselineObservation(
  projectRoot: string,
  input: SaveBaselineObservationInput,
): Promise<BaselineObservationManifest> {
  let identity: BaselineObservationIdentity
  let retentionProfile: ObservationRetentionProfile
  try {
    identity = BaselineObservationIdentitySchema.parse(input.identity)
    retentionProfile = ObservationRetentionProfileSchema.parse(input.retention_profile)
  } catch (cause) {
    throw new ObservationStoreError("OBSERVATION_INPUT_INVALID", { cause })
  }
  validateRawStreams(retentionProfile, input.raw_streams)

  const answer = createObject("answer", input.answer)
  const receipt = createObject("receipt", input.receipt)
  const verifierResult = createObject("verifier_result", input.verifier_result)
  const stdout =
    input.raw_streams === undefined ? undefined : createObject("stdout", input.raw_streams.stdout)
  const stderr =
    input.raw_streams === undefined ? undefined : createObject("stderr", input.raw_streams.stderr)
  const observationId = calculateBaselineObservationId(identity)
  const artifacts = {
    answer: reference(
      answer,
      retentionProfile === "verdict_only" ? "digest_only" : "private_object",
    ),
    receipt: reference(receipt, "private_object"),
    verifier_result: reference(verifierResult, "private_object"),
    ...(stdout === undefined ? {} : { stdout: reference(stdout, "private_object") }),
    ...(stderr === undefined ? {} : { stderr: reference(stderr, "private_object") }),
  }
  const payload = {
    schema: "goppi.baseline_observation_manifest.v1" as const,
    observation_id: observationId,
    arm: "baseline" as const,
    identity,
    retention_profile: retentionProfile,
    artifacts,
  }
  const manifest = BaselineObservationManifestSchema.parse({
    ...payload,
    content_digest: calculateBaselineObservationManifestDigest(payload),
  })
  const pending = await readPendingBaselineAnswer(projectRoot, observationId)
  if (
    pending !== undefined &&
    (pending.checkpoint.answer.content_digest !== manifest.artifacts.answer.content_digest ||
      pending.checkpoint.retention_profile !== manifest.retention_profile)
  ) {
    throw new ObservationStoreError("OBSERVATION_INPUT_INVALID")
  }
  await preflightImmutableProjectJson(projectRoot, manifestPath(observationId), manifest)

  const retained = [receipt, verifierResult]
  if (retentionProfile !== "verdict_only") retained.push(answer)
  if (stdout !== undefined) retained.push(stdout)
  if (stderr !== undefined) retained.push(stderr)
  for (const artifact of retained) assertArtifactSize(artifact)
  const publication = await beginObservationPublication(projectRoot, {
    target: "baseline",
    observation_id: observationId,
    target_digest: manifest.content_digest,
    retention_profile: retentionProfile,
    object_digests: [...new Set(retained.map((artifact) => artifact.content_digest))].sort(),
  })
  for (const artifact of retained) {
    await writeImmutableProjectJson(projectRoot, objectPath(artifact.content_digest), artifact)
  }
  await writeImmutableProjectJson(projectRoot, manifestPath(observationId), manifest)
  await completeObservationPublication(projectRoot, publication)
  return manifest
}

/**
 * Checkpoints a settled answer before verifier dispatch without claiming a final observation.
 * The immutable answer object is reused by a later completion manifest with the same value.
 */
export async function savePendingBaselineAnswer(
  projectRoot: string,
  input: SavePendingBaselineAnswerInput,
): Promise<BaselineAnswerCheckpoint> {
  let identity: BaselineObservationIdentity
  let retentionProfile: ObservationRetentionProfile
  try {
    identity = BaselineObservationIdentitySchema.parse(input.identity)
    retentionProfile = ObservationRetentionProfileSchema.parse(input.retention_profile)
  } catch (cause) {
    throw new ObservationStoreError("OBSERVATION_INPUT_INVALID", { cause })
  }
  const answer = createObject("answer", input.answer)
  const runnerReceipt = createObject("receipt", input.runner_receipt)
  const observationId = calculateBaselineObservationId(identity)
  const payload = {
    schema: "goppi.baseline_answer_checkpoint.v1" as const,
    observation_id: observationId,
    arm: "baseline" as const,
    identity,
    retention_profile: retentionProfile,
    verifier_status: "not_recorded" as const,
    completion_status: "not_published" as const,
    answer: reference(
      answer,
      retentionProfile === "verdict_only" ? "digest_only" : "private_object",
    ),
    runner_receipt: reference(runnerReceipt, "private_object"),
  }
  const checkpoint = BaselineAnswerCheckpointSchema.parse({
    ...payload,
    content_digest: calculateBaselineAnswerCheckpointDigest(payload),
  })
  await preflightImmutableProjectJson(projectRoot, pendingAnswerPath(observationId), checkpoint)
  assertArtifactSize(runnerReceipt)
  if (retentionProfile !== "verdict_only") assertArtifactSize(answer)
  const publication = await beginObservationPublication(projectRoot, {
    target: "pending-baseline",
    observation_id: observationId,
    target_digest: checkpoint.content_digest,
    retention_profile: retentionProfile,
    object_digests: [
      ...new Set([
        runnerReceipt.content_digest,
        ...(retentionProfile === "verdict_only" ? [] : [answer.content_digest]),
      ]),
    ].sort(),
  })
  await writeImmutableProjectJson(
    projectRoot,
    objectPath(runnerReceipt.content_digest),
    runnerReceipt,
  )
  if (retentionProfile !== "verdict_only") {
    assertArtifactSize(answer)
    await writeImmutableProjectJson(projectRoot, objectPath(answer.content_digest), answer)
  }
  await writeImmutableProjectJson(projectRoot, pendingAnswerPath(observationId), checkpoint)
  await completeObservationPublication(projectRoot, publication)
  return checkpoint
}

/** Returns undefined for an unpublished/partial observation and never repairs or creates files. */
export async function readBaselineObservation(
  projectRoot: string,
  observationId: string,
  budget?: ReadProjectByteBudget,
): Promise<StoredBaselineObservation | undefined> {
  const manifest = await readBaselineObservationManifest(projectRoot, observationId, budget)
  if (manifest === undefined) return undefined

  const answer = await loadOptionalArtifact(projectRoot, manifest.artifacts.answer, budget)
  const receipt = await loadRequiredArtifact(projectRoot, manifest.artifacts.receipt, budget)
  const verifierResult = await loadRequiredArtifact(
    projectRoot,
    manifest.artifacts.verifier_result,
    budget,
  )
  const stdout = await loadOptionalArtifact(projectRoot, manifest.artifacts.stdout, budget)
  const stderr = await loadOptionalArtifact(projectRoot, manifest.artifacts.stderr, budget)
  return {
    manifest,
    artifacts: {
      ...(answer === undefined ? {} : { answer: answer.value }),
      receipt: receipt.value,
      verifier_result: verifierResult.value,
      ...(stdout === undefined ? {} : { stdout: parseTraceValue(stdout) }),
      ...(stderr === undefined ? {} : { stderr: parseTraceValue(stderr) }),
    },
  }
}

/** Reads only the manifest and required scoring evidence; it never loads answer or stream objects. */
export async function readBaselineObservationEvidence(
  projectRoot: string,
  observationId: string,
  budget?: ReadProjectByteBudget,
): Promise<StoredBaselineObservationEvidence | undefined> {
  const manifest = await readBaselineObservationManifest(projectRoot, observationId, budget)
  if (manifest === undefined) return undefined
  const receipt = await loadRequiredArtifact(projectRoot, manifest.artifacts.receipt, budget)
  const verifierResult = await loadRequiredArtifact(
    projectRoot,
    manifest.artifacts.verifier_result,
    budget,
  )
  return {
    manifest,
    artifacts: { receipt: receipt.value, verifier_result: verifierResult.value },
  }
}

/** Reads a pre-verifier checkpoint without treating it as a completed observation. */
export async function readPendingBaselineAnswer(
  projectRoot: string,
  observationId: string,
): Promise<StoredPendingBaselineAnswer | undefined> {
  let checkpoint: BaselineAnswerCheckpoint
  try {
    checkpoint = BaselineAnswerCheckpointSchema.parse(
      JSON.parse(
        await readProjectFile(projectRoot, pendingAnswerPath(observationId), {
          maxBytes: MANIFEST_MAX_BYTES,
        }),
      ),
    )
  } catch (cause) {
    if (isMissing(cause)) return undefined
    throw new ObservationStoreError("OBSERVATION_MANIFEST_INVALID", { cause })
  }
  if (checkpoint.observation_id !== observationId) {
    throw new ObservationStoreError("OBSERVATION_MANIFEST_INVALID")
  }
  const answer = await loadOptionalArtifact(projectRoot, checkpoint.answer)
  const runnerReceipt = await loadRequiredArtifact(projectRoot, checkpoint.runner_receipt)
  return {
    checkpoint,
    ...(answer === undefined ? {} : { answer: answer.value }),
    runner_receipt: runnerReceipt.value,
  }
}

function createObject(kind: ObservationArtifactKind, input: unknown): ObservationObject {
  try {
    const value = ObservationJsonValueSchema.parse(input)
    return ObservationObjectSchema.parse({
      schema: "goppi.observation_private_object.v1",
      kind,
      content_digest: calculateObservationArtifactDigest(kind, value),
      value,
    })
  } catch (cause) {
    throw new ObservationStoreError("OBSERVATION_INPUT_INVALID", { cause })
  }
}

function reference(
  artifact: ObservationObject,
  availability: ObservationArtifactReference["availability"],
): ObservationArtifactReference {
  return { kind: artifact.kind, content_digest: artifact.content_digest, availability }
}

async function loadRequiredArtifact(
  projectRoot: string,
  artifact: ObservationArtifactReference,
  budget?: ReadProjectByteBudget,
): Promise<ObservationObject> {
  const loaded = await loadOptionalArtifact(projectRoot, artifact, budget)
  if (loaded === undefined) throw new ObservationStoreError("OBSERVATION_ARTIFACT_MISSING")
  return loaded
}

export async function readBaselineObservationManifest(
  projectRoot: string,
  observationId: string,
  budget?: ReadProjectByteBudget,
): Promise<BaselineObservationManifest | undefined> {
  let manifest: BaselineObservationManifest
  try {
    manifest = BaselineObservationManifestSchema.parse(
      JSON.parse(
        await readProjectFile(projectRoot, manifestPath(observationId), {
          maxBytes: MANIFEST_MAX_BYTES,
          ...(budget === undefined ? {} : { budget }),
        }),
      ),
    )
  } catch (cause) {
    if (isMissing(cause)) return undefined
    throw new ObservationStoreError("OBSERVATION_MANIFEST_INVALID", { cause })
  }
  if (manifest.observation_id !== observationId)
    throw new ObservationStoreError("OBSERVATION_MANIFEST_INVALID")
  return manifest
}

async function loadOptionalArtifact(
  projectRoot: string,
  artifact: ObservationArtifactReference | undefined,
  budget?: ReadProjectByteBudget,
): Promise<ObservationObject | undefined> {
  if (artifact === undefined || artifact.availability === "digest_only") return undefined
  try {
    const loaded = ObservationObjectSchema.parse(
      JSON.parse(
        await readProjectFile(projectRoot, objectPath(artifact.content_digest), {
          ...(budget === undefined ? {} : { budget }),
          maxBytes:
            artifact.kind === "stdout" || artifact.kind === "stderr" || artifact.kind === "answer"
              ? TEXT_JSON_MAX_BYTES
              : JSON_ARTIFACT_MAX_BYTES + 1_024,
        }),
      ),
    )
    if (loaded.kind !== artifact.kind || loaded.content_digest !== artifact.content_digest) {
      throw new ObservationStoreError("OBSERVATION_ARTIFACT_INVALID")
    }
    return loaded
  } catch (cause) {
    if (cause instanceof ObservationStoreError) throw cause
    if (isMissing(cause)) throw new ObservationStoreError("OBSERVATION_ARTIFACT_MISSING", { cause })
    throw new ObservationStoreError("OBSERVATION_ARTIFACT_INVALID", { cause })
  }
}

function validateRawStreams(
  profile: ObservationRetentionProfile,
  streams: SaveBaselineObservationInput["raw_streams"],
): void {
  if ((profile === "full_trace_private") !== (streams !== undefined)) {
    throw new ObservationStoreError("OBSERVATION_INPUT_INVALID")
  }
  if (streams === undefined) return
  if (
    !streams.stdout.isWellFormed() ||
    !streams.stderr.isWellFormed() ||
    streams.stdout.includes("\0") ||
    streams.stderr.includes("\0")
  ) {
    throw new ObservationStoreError("OBSERVATION_INPUT_INVALID")
  }
  const stdoutBytes = Buffer.byteLength(streams.stdout)
  const stderrBytes = Buffer.byteLength(streams.stderr)
  if (
    stdoutBytes > OBSERVATION_TRACE_MAX_BYTES ||
    stderrBytes > OBSERVATION_TRACE_MAX_BYTES ||
    stdoutBytes + stderrBytes > OBSERVATION_TRACE_TOTAL_MAX_BYTES
  ) {
    throw new ObservationStoreError("OBSERVATION_ARTIFACT_TOO_LARGE")
  }
}

function assertArtifactSize(artifact: ObservationObject): void {
  if (artifact.kind === "stdout" || artifact.kind === "stderr") return
  const limit = artifact.kind === "answer" ? ANSWER_JSON_MAX_BYTES : JSON_ARTIFACT_MAX_BYTES
  if (Buffer.byteLength(JSON.stringify(artifact.value)) > limit) {
    throw new ObservationStoreError("OBSERVATION_ARTIFACT_TOO_LARGE")
  }
}

function parseTraceValue(artifact: ObservationObject): string {
  if (typeof artifact.value !== "string") {
    throw new ObservationStoreError("OBSERVATION_ARTIFACT_INVALID")
  }
  return artifact.value
}

function objectPath(contentDigest: string): string {
  const digest = DigestSchema.parse(contentDigest)
  return `.goppi/observations/private/objects/sha256/${digest.slice("sha256:".length)}.json`
}

function manifestPath(observationId: string): string {
  const digest = DigestSchema.parse(observationId)
  return `.goppi/observations/private/baseline/${digest.slice("sha256:".length)}.json`
}

function pendingAnswerPath(observationId: string): string {
  const digest = DigestSchema.parse(observationId)
  return `.goppi/observations/private/pending-baseline/${digest.slice("sha256:".length)}.json`
}
