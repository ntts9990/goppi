import { join } from "node:path"

import { z } from "zod"

import {
  type ReadProjectByteBudget,
  readObservedProjectDirectory,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../project/artifacts.js"
import {
  readAuthenticatedArtifact,
  writeAuthenticatedArtifact,
} from "../../project/authenticated-artifacts.js"
import { ProjectError } from "../../project/errors.js"
import {
  assertNoOrphanPrivateFilePublication,
  isMissing,
  isPublicationScanBudgetExhausted,
  type PrivateEntryIdentity,
  parsePrivateFilePublicationTemporary,
} from "../../project/private-filesystem.js"
import {
  OFFLINE_ASSESSMENT_LIMITS,
  type OfflineAssessmentAdmission,
  OfflineAssessmentAdmissionSchema,
  type OfflineAssessmentCompletion,
  OfflineAssessmentCompletionSchema,
  OfflineAssessmentIdSchema,
  type OfflineAssessmentIntent,
  OfflineAssessmentIntentSchema,
  type OfflineAssessmentLease,
  OfflineAssessmentLeaseSchema,
  type OfflineAssessmentRelease,
  OfflineAssessmentReleaseSchema,
  type OfflineAssessmentStoredResult,
  OfflineAssessmentStoredResultSchema,
  type OfflineAssessmentStoredRow,
  OfflineAssessmentStoredRowSchema,
  sealOfflineAssessmentAdmission,
  verifyOfflineAssessmentAdmission,
  verifyOfflineAssessmentCompletion,
  verifyOfflineAssessmentIntent,
  verifyOfflineAssessmentLease,
  verifyOfflineAssessmentRelease,
  verifyOfflineAssessmentResult,
  verifyOfflineAssessmentRow,
} from "./contracts.js"
import { OfflineAssessmentError, rethrowStoredAssessmentReadFailure } from "./errors.js"
import {
  type AssessmentInputBinding,
  AssessmentInputBindingSchema,
  type AssessmentPrivateCapture,
  AssessmentPrivateCaptureSchema,
  REVIEWED_ASSESSMENT_PRIVATE_CAPTURE_ARTIFACT_MAX_BYTES,
  type ReviewedAnswerSetRecord,
  ReviewedAnswerSetRecordSchema,
  type ReviewedOfflineAssessmentIntent,
  ReviewedOfflineAssessmentIntentSchema,
  type ReviewedOfflineAssessmentStoredResult,
  ReviewedOfflineAssessmentStoredResultSchema,
  verifyAssessmentInputBinding,
  verifyAssessmentPrivateCapture,
  verifyReviewedAnswerSetRecord,
  verifyReviewedOfflineAssessmentIntent,
  verifyReviewedOfflineAssessmentResult,
} from "./reviewed-contracts.js"

type Verifier<T> = (input: unknown, key: Uint8Array) => T

const AnyOfflineAssessmentIntentSchema = z.discriminatedUnion("schema", [
  OfflineAssessmentIntentSchema,
  ReviewedOfflineAssessmentIntentSchema,
])
const AnyOfflineAssessmentStoredResultSchema = z.discriminatedUnion("schema", [
  OfflineAssessmentStoredResultSchema,
  ReviewedOfflineAssessmentStoredResultSchema,
])

export type AnyOfflineAssessmentIntent = OfflineAssessmentIntent | ReviewedOfflineAssessmentIntent
export type AnyOfflineAssessmentStoredResult =
  | OfflineAssessmentStoredResult
  | ReviewedOfflineAssessmentStoredResult

export type OfflineAssessmentStore = ReturnType<typeof createOfflineAssessmentStore>

export function createOfflineAssessmentStore(input: {
  projectRoot: string
  assessmentId: string
  key: Uint8Array
  budget: ReadProjectByteBudget
}) {
  const assessmentId = OfflineAssessmentIdSchema.parse(input.assessmentId)
  const root = `.goppi/offline-assessments/${assessmentId}`
  const path = {
    root,
    privateCapture: `${root}/private-capture.json`,
    inputBinding: `${root}/input-binding.json`,
    reviewedSpec: `${root}/reviewed-spec.json`,
    intent: `${root}/intent.json`,
    lease: `${root}/lease.json`,
    release: `${root}/release.json`,
    result: `${root}/result.json`,
    completion: `${root}/completion.json`,
    rows: `${root}/rows`,
  } as const
  const read = <T>(
    artifact: string,
    schema: import("zod").ZodType<T>,
    verifier: Verifier<T>,
    maxBytes = OFFLINE_ASSESSMENT_LIMITS.maxArtifactBytes,
  ) =>
    readStoredAuthenticatedArtifact(input.projectRoot, artifact, schema, verifier, input.key, {
      maxBytes,
      budget: input.budget,
    })
  const write = <T>(
    artifact: string,
    schema: import("zod").ZodType<T>,
    verifier: Verifier<T>,
    value: T,
    maxBytes = OFFLINE_ASSESSMENT_LIMITS.maxArtifactBytes,
  ) =>
    writeAuthenticatedArtifact(
      input.projectRoot,
      artifact,
      schema,
      verifier,
      input.key,
      maxBytes,
      value,
      input.budget,
    )

  return Object.freeze({
    paths: path,
    claimAdmission: () =>
      claimAssessmentAdmission(input.projectRoot, assessmentId, input.key, input.budget),
    assertLayout: () => assertAssessmentLayout(input.projectRoot, path, input.key, input.budget),
    hasAnyArtifacts: () => hasAnyArtifacts(input.projectRoot, path.root),
    readPrivateCapture: (): Promise<AssessmentPrivateCapture | undefined> =>
      read(
        path.privateCapture,
        AssessmentPrivateCaptureSchema,
        verifyAssessmentPrivateCapture,
        REVIEWED_ASSESSMENT_PRIVATE_CAPTURE_ARTIFACT_MAX_BYTES,
      ),
    writePrivateCapture: (value: AssessmentPrivateCapture) =>
      write(
        path.privateCapture,
        AssessmentPrivateCaptureSchema,
        verifyAssessmentPrivateCapture,
        value,
        REVIEWED_ASSESSMENT_PRIVATE_CAPTURE_ARTIFACT_MAX_BYTES,
      ),
    readInputBinding: (): Promise<AssessmentInputBinding | undefined> =>
      read(path.inputBinding, AssessmentInputBindingSchema, verifyAssessmentInputBinding),
    writeInputBinding: (value: AssessmentInputBinding) =>
      write(path.inputBinding, AssessmentInputBindingSchema, verifyAssessmentInputBinding, value),
    readReviewedSpec: (): Promise<ReviewedAnswerSetRecord | undefined> =>
      read(path.reviewedSpec, ReviewedAnswerSetRecordSchema, verifyReviewedAnswerSetRecord),
    writeReviewedSpec: (value: ReviewedAnswerSetRecord) =>
      write(path.reviewedSpec, ReviewedAnswerSetRecordSchema, verifyReviewedAnswerSetRecord, value),
    readIntent: (): Promise<OfflineAssessmentIntent | undefined> =>
      read(path.intent, OfflineAssessmentIntentSchema, verifyOfflineAssessmentIntent),
    readReviewedIntent: (): Promise<ReviewedOfflineAssessmentIntent | undefined> =>
      read(
        path.intent,
        ReviewedOfflineAssessmentIntentSchema,
        verifyReviewedOfflineAssessmentIntent,
      ),
    writeReviewedIntent: (value: ReviewedOfflineAssessmentIntent) =>
      write(
        path.intent,
        ReviewedOfflineAssessmentIntentSchema,
        verifyReviewedOfflineAssessmentIntent,
        value,
      ),
    readAnyIntent: (): Promise<AnyOfflineAssessmentIntent | undefined> =>
      read(path.intent, AnyOfflineAssessmentIntentSchema, verifyAnyOfflineAssessmentIntent),
    readLease: (): Promise<OfflineAssessmentLease | undefined> =>
      read(path.lease, OfflineAssessmentLeaseSchema, verifyOfflineAssessmentLease),
    writeLease: (value: OfflineAssessmentLease) =>
      write(path.lease, OfflineAssessmentLeaseSchema, verifyOfflineAssessmentLease, value),
    readRelease: (): Promise<OfflineAssessmentRelease | undefined> =>
      read(path.release, OfflineAssessmentReleaseSchema, verifyOfflineAssessmentRelease),
    writeRelease: (value: OfflineAssessmentRelease) =>
      write(path.release, OfflineAssessmentReleaseSchema, verifyOfflineAssessmentRelease, value),
    readRow: (ordinal: number): Promise<OfflineAssessmentStoredRow | undefined> =>
      read(
        rowPath(path.rows, ordinal),
        OfflineAssessmentStoredRowSchema,
        verifyOfflineAssessmentRow,
      ),
    listRowOrdinals: () => listRowOrdinals(input.projectRoot, path.rows),
    writeRow: (value: OfflineAssessmentStoredRow) =>
      write(
        rowPath(path.rows, value.ordinal),
        OfflineAssessmentStoredRowSchema,
        verifyOfflineAssessmentRow,
        value,
      ),
    readResult: (): Promise<OfflineAssessmentStoredResult | undefined> =>
      read(path.result, OfflineAssessmentStoredResultSchema, verifyOfflineAssessmentResult),
    readReviewedResult: (): Promise<ReviewedOfflineAssessmentStoredResult | undefined> =>
      read(
        path.result,
        ReviewedOfflineAssessmentStoredResultSchema,
        verifyReviewedOfflineAssessmentResult,
      ),
    writeReviewedResult: (value: ReviewedOfflineAssessmentStoredResult) =>
      write(
        path.result,
        ReviewedOfflineAssessmentStoredResultSchema,
        verifyReviewedOfflineAssessmentResult,
        value,
      ),
    readAnyResult: (): Promise<AnyOfflineAssessmentStoredResult | undefined> =>
      read(path.result, AnyOfflineAssessmentStoredResultSchema, verifyAnyOfflineAssessmentResult),
    readCompletion: (): Promise<OfflineAssessmentCompletion | undefined> =>
      read(path.completion, OfflineAssessmentCompletionSchema, verifyOfflineAssessmentCompletion),
    writeCompletion: (value: OfflineAssessmentCompletion) =>
      write(
        path.completion,
        OfflineAssessmentCompletionSchema,
        verifyOfflineAssessmentCompletion,
        value,
      ),
  })
}

export async function probeOfflineAssessmentArtifacts(
  projectRoot: string,
  assessmentIdInput: string,
): Promise<boolean> {
  const assessmentId = OfflineAssessmentIdSchema.parse(assessmentIdInput)
  const root = `.goppi/offline-assessments/${assessmentId}`
  const names = await directoryNames(
    projectRoot,
    root,
    OFFLINE_ASSESSMENT_LIMITS.maxEntriesPerAssessment,
  )
  return names !== undefined && names.length > 0
}

async function hasAnyArtifacts(projectRoot: string, root: string): Promise<boolean> {
  const names = await directoryNames(
    projectRoot,
    root,
    OFFLINE_ASSESSMENT_LIMITS.maxEntriesPerAssessment,
  )
  return names !== undefined && names.length > 0
}

async function claimAssessmentAdmission(
  projectRoot: string,
  requestedId: string,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
): Promise<void> {
  const started = performance.now()
  for (let attempt = 0; attempt <= OFFLINE_ASSESSMENT_LIMITS.maxAssessments; attempt += 1) {
    assertScanTime(started)
    const state = await scanAssessmentAdmissions(projectRoot, key, budget)
    assertScanTime(started)
    if (state.assessmentIds.has(requestedId)) return
    if (state.assessmentIds.size >= OFFLINE_ASSESSMENT_LIMITS.maxAssessments)
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ADMISSION_CAPACITY")
    const slot = state.freeSlots[0]
    if (slot === undefined) throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
    const admission = sealOfflineAssessmentAdmission(
      {
        schema: "goppi.offline_answer_assessment_admission.v1",
        slot,
        assessment_id: requestedId,
      },
      key,
    )
    try {
      await writeAuthenticatedArtifact(
        projectRoot,
        admissionPath(slot),
        OfflineAssessmentAdmissionSchema,
        verifyOfflineAssessmentAdmission,
        key,
        OFFLINE_ASSESSMENT_LIMITS.maxArtifactBytes,
        admission,
        budget,
      )
      return
    } catch (cause) {
      if (isImmutableConflict(cause)) continue
      rethrowStoredAssessmentReadFailure(cause)
    }
  }
  throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ADMISSION_CONTENTION")
}

async function scanAssessmentAdmissions(
  projectRoot: string,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
): Promise<{
  assessmentIds: ReadonlySet<string>
  freeSlots: readonly number[]
}> {
  const root = ".goppi/offline-assessments"
  let assessmentNames: string[] = []
  const names = await directoryNames(
    projectRoot,
    root,
    OFFLINE_ASSESSMENT_LIMITS.maxAssessments + 1,
    (_name, kind) => kind === "directory",
  )
  if (names !== undefined) {
    assessmentNames = names.filter((name) => name !== ".admissions")
    if (assessmentNames.some((name) => !OfflineAssessmentIdSchema.safeParse(name).success))
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  }
  const admissions = await readAdmissionSlots(projectRoot, key, budget)
  const ids = new Set(assessmentNames)
  for (const admission of admissions.values()) ids.add(admission.assessment_id)
  if (ids.size > OFFLINE_ASSESSMENT_LIMITS.maxAssessments)
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  return {
    assessmentIds: ids,
    freeSlots: Object.freeze(
      Array.from({ length: OFFLINE_ASSESSMENT_LIMITS.maxAssessments }, (_, slot) => slot).filter(
        (slot) => !admissions.has(slot),
      ),
    ),
  }
}

async function readAdmissionSlots(
  projectRoot: string,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
): Promise<ReadonlyMap<number, OfflineAssessmentAdmission>> {
  const names = await directoryNames(
    projectRoot,
    ".goppi/offline-assessments/.admissions",
    OFFLINE_ASSESSMENT_LIMITS.maxAssessments,
    (name, kind) => kind === "file" && /^\d{4}\.json$/u.test(name),
  )
  if (names === undefined) return new Map()
  const values = new Map<number, OfflineAssessmentAdmission>()
  for (const name of names) {
    const slot = Number(name.slice(0, 4))
    if (slot >= OFFLINE_ASSESSMENT_LIMITS.maxAssessments)
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
    const admission = await readStoredAuthenticatedArtifact(
      projectRoot,
      admissionPath(slot),
      OfflineAssessmentAdmissionSchema,
      verifyOfflineAssessmentAdmission,
      key,
      { maxBytes: OFFLINE_ASSESSMENT_LIMITS.maxArtifactBytes, budget },
    )
    if (admission === undefined || admission.slot !== slot || values.has(slot))
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
    values.set(slot, admission)
  }
  return values
}

function admissionPath(slot: number): string {
  return `.goppi/offline-assessments/.admissions/${String(slot).padStart(4, "0")}.json`
}

function isImmutableConflict(cause: unknown): boolean {
  return cause instanceof ProjectError && cause.code === "IMMUTABLE_CONFLICT"
}

async function assertAssessmentLayout(
  projectRoot: string,
  path: Readonly<{
    root: string
    privateCapture: string
    inputBinding: string
    reviewedSpec: string
    intent: string
    result: string
    rows: string
  }>,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
): Promise<void> {
  const allowed = new Set([
    "private-capture.json",
    "input-binding.json",
    "reviewed-spec.json",
    "intent.json",
    "lease.json",
    "release.json",
    "result.json",
    "completion.json",
    "rows",
  ])
  const names = await directoryNames(
    projectRoot,
    path.root,
    OFFLINE_ASSESSMENT_LIMITS.maxEntriesPerAssessment,
    (name, kind) => allowed.has(name) && (name === "rows" ? kind === "directory" : kind === "file"),
  )
  if (names === undefined) return
  if (names.includes("rows")) {
    const rows = await directoryNames(
      projectRoot,
      path.rows,
      OFFLINE_ASSESSMENT_LIMITS.maxAttempts,
      (name, kind) => kind === "file" && /^\d{4}\.json$/u.test(name),
    )
    if (rows === undefined) throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  }
  const has = (name: string) => names.includes(name)
  const hasReviewedPreparation =
    has("private-capture.json") || has("input-binding.json") || has("reviewed-spec.json")
  const preparationIsPrefix =
    (!has("input-binding.json") || has("private-capture.json")) &&
    (!has("reviewed-spec.json") || has("input-binding.json"))
  if (!preparationIsPrefix) throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")

  const intent = await readStoredAuthenticatedArtifact(
    projectRoot,
    path.intent,
    AnyOfflineAssessmentIntentSchema,
    verifyAnyOfflineAssessmentIntent,
    key,
    { maxBytes: OFFLINE_ASSESSMENT_LIMITS.maxArtifactBytes, budget },
  )
  if (intent === undefined) {
    if (
      hasReviewedPreparation &&
      names.some((name) =>
        ["lease.json", "release.json", "result.json", "completion.json", "rows"].includes(name),
      )
    )
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
    return
  }
  const reviewed = intent.schema === "goppi.reviewed_answer_assessment_intent.v1"
  if (reviewed !== hasReviewedPreparation || (reviewed && !has("reviewed-spec.json")))
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")

  const result = await readStoredAuthenticatedArtifact(
    projectRoot,
    path.result,
    AnyOfflineAssessmentStoredResultSchema,
    verifyAnyOfflineAssessmentResult,
    key,
    { maxBytes: OFFLINE_ASSESSMENT_LIMITS.maxArtifactBytes, budget },
  )
  if (
    result !== undefined &&
    reviewed !== (result.schema === "goppi.reviewed_answer_assessment_result.v1")
  )
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
}

function verifyAnyOfflineAssessmentIntent(
  value: unknown,
  key: Uint8Array,
): AnyOfflineAssessmentIntent {
  const schema = artifactSchema(value)
  if (schema === "goppi.offline_answer_assessment_intent.v1")
    return verifyOfflineAssessmentIntent(value, key)
  if (schema === "goppi.reviewed_answer_assessment_intent.v1")
    return verifyReviewedOfflineAssessmentIntent(value, key)
  throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
}

function verifyAnyOfflineAssessmentResult(
  value: unknown,
  key: Uint8Array,
): AnyOfflineAssessmentStoredResult {
  const schema = artifactSchema(value)
  if (schema === "goppi.offline_answer_assessment_result.v1")
    return verifyOfflineAssessmentResult(value, key)
  if (schema === "goppi.reviewed_answer_assessment_result.v1")
    return verifyReviewedOfflineAssessmentResult(value, key)
  throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
}

function artifactSchema(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("schema" in value)) return undefined
  return value.schema
}

async function directoryNames(
  projectRoot: string,
  relativePath: string,
  maximum: number,
  accepts?: (name: string, kind: "file" | "directory") => boolean,
): Promise<string[] | undefined> {
  const started = performance.now()
  let firstIdentity: PrivateEntryIdentity | undefined
  // A dead writer's residue the shared scan looked past is no longer a pending publication.
  const residue = new Set<string>()
  for (;;) {
    let resolved: Awaited<ReturnType<typeof resolveOptionalProjectDirectoryWithIdentity>>
    try {
      resolved = await resolveOptionalProjectDirectoryWithIdentity(projectRoot, relativePath)
    } catch (cause) {
      if (isMissing(cause))
        throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID", { cause })
      throw cause
    }
    if (resolved === undefined) {
      if (firstIdentity !== undefined)
        throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
      return undefined
    }
    const { path: directory, identity: before } = resolved
    if (
      firstIdentity !== undefined &&
      (firstIdentity.dev !== before.dev || firstIdentity.ino !== before.ino)
    )
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
    firstIdentity = before
    let scan: Readonly<{
      names: string[]
      pending: { targetName: string }[]
    }>
    try {
      scan = await readObservedProjectDirectory(resolved, relativePath, async (entries) => {
        const names: string[] = []
        const pending: { targetName: string }[] = []
        for await (const entry of entries) {
          assertScanTime(started)
          if (entry.isFile()) {
            const publication = parsePrivateFilePublicationTemporary(entry.name)
            if (publication !== undefined) {
              if (accepts?.(publication.targetName, "file") === false)
                throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
              if (!residue.has(entry.name)) pending.push({ targetName: publication.targetName })
              continue
            }
          }
          const kind = entry.isFile() ? "file" : entry.isDirectory() ? "directory" : undefined
          if (kind !== undefined && accepts?.(entry.name, kind) !== false) {
            names.push(entry.name)
            if (names.length > maximum)
              throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
            continue
          }
          throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
        }
        return { names, pending }
      })
    } catch (cause) {
      if (cause instanceof ProjectError)
        throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID", { cause })
      throw cause
    }
    const { names, pending } = scan
    if (pending.length === 0) return names.sort()
    assertScanTime(started)
    const publication = pending[0]
    if (publication === undefined)
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
    try {
      for (const { temporaryName } of await assertNoOrphanPrivateFilePublication(
        join(directory, publication.targetName),
        publication.targetName,
      ))
        residue.add(temporaryName)
    } catch (cause) {
      if (isPublicationScanBudgetExhausted(cause))
        throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_READ_INCOMPLETE", { cause })
      throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID", { cause })
    }
  }
}

function assertScanTime(started: number): void {
  if (performance.now() - started > OFFLINE_ASSESSMENT_LIMITS.maxScanMilliseconds)
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_READ_INCOMPLETE")
}

async function readStoredAuthenticatedArtifact<T>(
  projectRoot: string,
  artifact: string,
  schema: import("zod").ZodType<T>,
  verifier: Verifier<T>,
  key: Uint8Array,
  options: Readonly<{ maxBytes: number; budget: ReadProjectByteBudget }>,
): Promise<T | undefined> {
  try {
    return await readAuthenticatedArtifact(projectRoot, artifact, schema, verifier, key, options)
  } catch (cause) {
    rethrowStoredAssessmentReadFailure(cause)
  }
}

async function listRowOrdinals(projectRoot: string, rowsRoot: string): Promise<readonly number[]> {
  const names = await directoryNames(
    projectRoot,
    rowsRoot,
    OFFLINE_ASSESSMENT_LIMITS.maxAttempts,
    (name, kind) => kind === "file" && /^\d{4}\.json$/u.test(name),
  )
  return Object.freeze((names ?? []).map((name) => Number(name.slice(0, 4))))
}

function rowPath(root: string, ordinal: number): string {
  if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= OFFLINE_ASSESSMENT_LIMITS.maxAttempts)
    throw new OfflineAssessmentError("OFFLINE_ASSESSMENT_ARTIFACT_INVALID")
  return `${root}/${String(ordinal).padStart(4, "0")}.json`
}
