import { isAbsolute, relative, sep } from "node:path"
import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../project/artifacts.js"
import {
  preflightImmutableProjectJson,
  writeImmutableProjectJson,
} from "../../project/immutable-artifacts.js"
import { canonicalProjectRoot } from "../../project/private-filesystem.js"
import {
  type BaselineObservationManifest,
  BaselineObservationManifestSchema,
  type ObservationArtifactReference,
  type ObservationJsonValue,
  type ObservationObject,
  ObservationObjectSchema,
} from "./contracts.js"
import { readBaselineObservation, type StoredBaselineObservation } from "./store.js"

const ARCHIVE_COMPLETION_MAX_BYTES = 1 * 1_024 * 1_024
const ARCHIVE_OBSERVATION_MANIFEST_MAX_BYTES = 64 * 1_024
const ARCHIVE_OBJECT_MAX_BYTES = 6 * 1_024 * 1_024 + 1_024
const ARCHIVE_TOTAL_OBJECT_BYTES_MAX = 64 * 1_024 * 1_024
const ARCHIVE_SELECTION_MAX = 4_000
const ARCHIVE_OPERATION_LIMIT_MS = 30_000

const PortableArchiveEntrySchema = z
  .object({
    observation_id: DigestSchema,
    manifest_digest: DigestSchema,
  })
  .strict()
  .readonly()

const PortableObservationArchivePayloadSchema = z
  .object({
    schema: z.literal("goppi.portable_observation_archive.v1"),
    archive_id: DigestSchema,
    authenticity: z.literal("content_digest_only"),
    execution_authority: z.literal("not_included"),
    observations: z.array(PortableArchiveEntrySchema).min(1).max(ARCHIVE_SELECTION_MAX).readonly(),
  })
  .strict()

export const PortableObservationArchiveSchema = PortableObservationArchivePayloadSchema.extend({
  content_digest: DigestSchema,
})
  .strict()
  .readonly()
  .superRefine((archive, context) => {
    const { content_digest, ...payload } = archive
    if (archive.archive_id !== calculateArchiveId(archive.observations)) {
      context.addIssue({ code: "custom", path: ["archive_id"], message: "identity mismatch" })
    }
    if (content_digest !== calculateArchiveManifestDigest(payload)) {
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
    }
    if (
      archive.observations.some(
        (entry, index) =>
          index > 0 &&
          entry.observation_id <= (archive.observations[index - 1]?.observation_id ?? ""),
      )
    ) {
      context.addIssue({ code: "custom", path: ["observations"], message: "not sorted unique" })
    }
  })
export type PortableObservationArchive = z.infer<typeof PortableObservationArchiveSchema>

export const ReadOnlyObservationRestoreSchema = z
  .object({
    schema: z.literal("goppi.read_only_observation_restore.v1"),
    archive_id: DigestSchema,
    evidence_root: z.string().regex(/^\.goppi\/imported-observations\/private\/[a-f0-9]{64}$/),
    observation_count: z.number().int().positive().max(ARCHIVE_SELECTION_MAX),
    authenticity: z.literal("content_digest_only"),
    execution_authority: z.literal("not_imported"),
  })
  .strict()
  .readonly()
export type ReadOnlyObservationRestore = z.infer<typeof ReadOnlyObservationRestoreSchema>

export class ObservationArchiveError extends Error {
  constructor(
    readonly code:
      | "OBSERVATION_ARCHIVE_SELECTION_INVALID"
      | "OBSERVATION_ARCHIVE_ROOT_CONFLICT"
      | "OBSERVATION_ARCHIVE_MISSING"
      | "OBSERVATION_ARCHIVE_INVALID"
      | "OBSERVATION_ARCHIVE_LIMIT_EXCEEDED",
    options?: ErrorOptions,
  ) {
    super(code, options)
    this.name = "ObservationArchiveError"
  }
}

/**
 * Copies an explicitly selected, already completed observation closure into a private archive.
 * It never enumerates or changes the source and never includes grants, keys, harnesses, or caches.
 */
export async function createPortableObservationArchive(
  sourceProjectRoot: string,
  archiveProjectRoot: string,
  selectedObservationIds: readonly string[],
  expectedManifestDigests?: ReadonlyMap<string, string>,
): Promise<PortableObservationArchive> {
  await assertDifferentRoots(sourceProjectRoot, archiveProjectRoot)
  const selected = parseSelection(selectedObservationIds)
  const closures: ObservationClosure[] = []
  let retainedBytes = 0
  const deadline = performance.now() + ARCHIVE_OPERATION_LIMIT_MS
  const expected = parseExpectedManifestDigests(selected, expectedManifestDigests)
  for (const observationId of selected) {
    assertBeforeDeadline(deadline)
    const stored = await readBaselineObservation(sourceProjectRoot, observationId)
    assertBeforeDeadline(deadline)
    if (stored === undefined) throw new ObservationArchiveError("OBSERVATION_ARCHIVE_MISSING")
    const closure = createClosure(stored)
    if (expected !== undefined && closure.manifest.content_digest !== expected.get(observationId)) {
      throw new ObservationArchiveError("OBSERVATION_ARCHIVE_INVALID")
    }
    retainedBytes += closureBytes(closure)
    if (retainedBytes > ARCHIVE_TOTAL_OBJECT_BYTES_MAX) {
      throw new ObservationArchiveError("OBSERVATION_ARCHIVE_LIMIT_EXCEEDED")
    }
    closures.push(closure)
  }

  const observations = closures.map(({ manifest }) => ({
    observation_id: manifest.observation_id,
    manifest_digest: manifest.content_digest,
  }))
  const archiveId = calculateArchiveId(observations)
  const payload = {
    schema: "goppi.portable_observation_archive.v1" as const,
    archive_id: archiveId,
    authenticity: "content_digest_only" as const,
    execution_authority: "not_included" as const,
    observations,
  }
  const archive = PortableObservationArchiveSchema.parse({
    ...payload,
    content_digest: calculateArchiveManifestDigest(payload),
  })
  const completionPath = archiveCompletionPath(archiveId)
  await preflightImmutableProjectJson(archiveProjectRoot, completionPath, archive)
  await publishClosure(archiveProjectRoot, archiveBase(archiveId), closures)
  await writeImmutableProjectJson(archiveProjectRoot, completionPath, archive)
  return archive
}

/** Reads archive metadata only after re-validating the complete selected artifact closure. */
export async function readPortableObservationArchive(
  archiveProjectRoot: string,
  archiveId: string,
): Promise<PortableObservationArchive> {
  return (await readArchiveClosure(archiveProjectRoot, archiveBase(archiveId), archiveId)).archive
}

/** Restores only immutable evidence under a namespace that no execution service consumes. */
export async function restorePortableObservationArchiveReadOnly(
  archiveProjectRoot: string,
  destinationProjectRoot: string,
  archiveId: string,
): Promise<ReadOnlyObservationRestore> {
  await assertDifferentRoots(archiveProjectRoot, destinationProjectRoot)
  const closure = await readArchiveClosure(archiveProjectRoot, archiveBase(archiveId), archiveId)
  const destinationBase = importedBase(closure.archive.archive_id)
  const completionPath = `${destinationBase}/completion.json`
  await preflightImmutableProjectJson(destinationProjectRoot, completionPath, closure.archive)
  await publishClosure(destinationProjectRoot, destinationBase, closure.observations)
  await writeImmutableProjectJson(destinationProjectRoot, completionPath, closure.archive)
  return ReadOnlyObservationRestoreSchema.parse({
    schema: "goppi.read_only_observation_restore.v1",
    archive_id: closure.archive.archive_id,
    evidence_root: destinationBase,
    observation_count: closure.observations.length,
    authenticity: "content_digest_only",
    execution_authority: "not_imported",
  })
}

/** Reads restored evidence without adopting it into executable baseline observation state. */
export async function readRestoredBaselineObservation(
  destinationProjectRoot: string,
  archiveId: string,
  observationId: string,
): Promise<StoredBaselineObservation | undefined> {
  const parsedArchiveId = DigestSchema.parse(archiveId)
  const parsedObservationId = DigestSchema.parse(observationId)
  const base = importedBase(parsedArchiveId)
  const archive = await readArchiveManifest(destinationProjectRoot, base, parsedArchiveId)
  if (archive === undefined) return undefined
  const selected = archive.observations.find(
    (entry) => entry.observation_id === parsedObservationId,
  )
  if (selected === undefined) return undefined
  const closure = await readOneClosure(destinationProjectRoot, base, selected)
  return storedFromClosure(closure)
}

type ArchiveEntry = z.infer<typeof PortableArchiveEntrySchema>
type ObservationClosure = Readonly<{
  manifest: BaselineObservationManifest
  objects: readonly ObservationObject[]
}>

/** An absent namespace is optional; an observed but incomplete namespace is invalid. */
async function readArchiveManifest(
  root: string,
  base: string,
  expectedArchiveId: string,
): Promise<PortableObservationArchive | undefined> {
  let archive: PortableObservationArchive
  try {
    const observed = await resolveOptionalProjectDirectoryWithIdentity(root, base)
    if (observed === undefined) return undefined
    const completion = await readObservedProjectDirectory(observed, base, () =>
      readProjectFile(root, `${base}/completion.json`, {
        maxBytes: ARCHIVE_COMPLETION_MAX_BYTES,
      }),
    )
    archive = PortableObservationArchiveSchema.parse(JSON.parse(completion))
  } catch (cause) {
    throw new ObservationArchiveError("OBSERVATION_ARCHIVE_INVALID", { cause })
  }
  if (archive.archive_id !== expectedArchiveId)
    throw new ObservationArchiveError("OBSERVATION_ARCHIVE_INVALID")
  return archive
}

async function readArchiveClosure(
  root: string,
  base: string,
  archiveId: string,
): Promise<Readonly<{ archive: PortableObservationArchive; observations: ObservationClosure[] }>> {
  const parsedArchiveId = DigestSchema.parse(archiveId)
  const archive = await readArchiveManifest(root, base, parsedArchiveId)
  if (archive === undefined) throw new ObservationArchiveError("OBSERVATION_ARCHIVE_MISSING")
  const observations: ObservationClosure[] = []
  let retainedBytes = 0
  const deadline = performance.now() + ARCHIVE_OPERATION_LIMIT_MS
  for (const entry of archive.observations) {
    assertBeforeDeadline(deadline)
    const observation = await readOneClosure(root, base, entry)
    assertBeforeDeadline(deadline)
    retainedBytes += closureBytes(observation)
    if (retainedBytes > ARCHIVE_TOTAL_OBJECT_BYTES_MAX) {
      throw new ObservationArchiveError("OBSERVATION_ARCHIVE_LIMIT_EXCEEDED")
    }
    observations.push(observation)
  }
  return { archive, observations }
}

async function readOneClosure(
  root: string,
  base: string,
  entry: ArchiveEntry,
): Promise<ObservationClosure> {
  try {
    const manifest = BaselineObservationManifestSchema.parse(
      JSON.parse(
        await readProjectFile(root, `${base}/baseline/${entry.observation_id.slice(7)}.json`, {
          maxBytes: ARCHIVE_OBSERVATION_MANIFEST_MAX_BYTES,
        }),
      ),
    )
    if (
      manifest.observation_id !== entry.observation_id ||
      manifest.content_digest !== entry.manifest_digest
    ) {
      throw new ObservationArchiveError("OBSERVATION_ARCHIVE_INVALID")
    }
    const objects: ObservationObject[] = []
    for (const reference of references(manifest)) {
      if (reference.availability === "digest_only") continue
      const object = ObservationObjectSchema.parse(
        JSON.parse(
          await readProjectFile(
            root,
            `${base}/objects/sha256/${reference.content_digest.slice(7)}.json`,
            {
              maxBytes: ARCHIVE_OBJECT_MAX_BYTES,
            },
          ),
        ),
      )
      if (object.kind !== reference.kind || object.content_digest !== reference.content_digest) {
        throw new ObservationArchiveError("OBSERVATION_ARCHIVE_INVALID")
      }
      objects.push(object)
    }
    return { manifest, objects }
  } catch (cause) {
    if (cause instanceof ObservationArchiveError) throw cause
    throw new ObservationArchiveError("OBSERVATION_ARCHIVE_INVALID", { cause })
  }
}

function createClosure(stored: StoredBaselineObservation): ObservationClosure {
  const values = new Map<string, ObservationJsonValue>()
  if (stored.artifacts.answer !== undefined) values.set("answer", stored.artifacts.answer)
  values.set("receipt", stored.artifacts.receipt)
  values.set("verifier_result", stored.artifacts.verifier_result)
  if (stored.artifacts.stdout !== undefined) values.set("stdout", stored.artifacts.stdout)
  if (stored.artifacts.stderr !== undefined) values.set("stderr", stored.artifacts.stderr)
  const objects = references(stored.manifest)
    .filter((reference) => reference.availability === "private_object")
    .map((reference) => {
      const value = values.get(reference.kind)
      if (value === undefined) throw new ObservationArchiveError("OBSERVATION_ARCHIVE_INVALID")
      const object = ObservationObjectSchema.parse({
        schema: "goppi.observation_private_object.v1",
        kind: reference.kind,
        content_digest: reference.content_digest,
        value,
      })
      return object
    })
  return { manifest: stored.manifest, objects }
}

async function publishClosure(
  root: string,
  base: string,
  closures: readonly ObservationClosure[],
): Promise<void> {
  const objects = new Map<string, ObservationObject>()
  for (const closure of closures) {
    for (const object of closure.objects) objects.set(object.content_digest, object)
  }
  for (const object of [...objects.values()].sort((left, right) =>
    left.content_digest.localeCompare(right.content_digest),
  )) {
    await writeImmutableProjectJson(
      root,
      `${base}/objects/sha256/${object.content_digest.slice(7)}.json`,
      object,
    )
  }
  for (const { manifest } of closures) {
    await writeImmutableProjectJson(
      root,
      `${base}/baseline/${manifest.observation_id.slice(7)}.json`,
      manifest,
    )
  }
}

function storedFromClosure(closure: ObservationClosure): StoredBaselineObservation {
  const values = new Map(closure.objects.map((object) => [object.kind, object.value]))
  const answer = values.get("answer")
  const stdout = values.get("stdout")
  const stderr = values.get("stderr")
  const receipt = values.get("receipt")
  const verifierResult = values.get("verifier_result")
  if (receipt === undefined || verifierResult === undefined) {
    throw new ObservationArchiveError("OBSERVATION_ARCHIVE_INVALID")
  }
  if (
    (stdout !== undefined && typeof stdout !== "string") ||
    (stderr !== undefined && typeof stderr !== "string")
  ) {
    throw new ObservationArchiveError("OBSERVATION_ARCHIVE_INVALID")
  }
  return {
    manifest: closure.manifest,
    artifacts: {
      ...(answer === undefined ? {} : { answer }),
      receipt,
      verifier_result: verifierResult,
      ...(stdout === undefined ? {} : { stdout }),
      ...(stderr === undefined ? {} : { stderr }),
    },
  }
}

function references(manifest: BaselineObservationManifest): ObservationArtifactReference[] {
  return [
    manifest.artifacts.answer,
    manifest.artifacts.receipt,
    manifest.artifacts.verifier_result,
    ...(manifest.artifacts.stdout === undefined ? [] : [manifest.artifacts.stdout]),
    ...(manifest.artifacts.stderr === undefined ? [] : [manifest.artifacts.stderr]),
  ]
}

function closureBytes(closure: ObservationClosure): number {
  return (
    Buffer.byteLength(canonicalJson(closure.manifest)) +
    closure.objects.reduce((total, object) => total + Buffer.byteLength(canonicalJson(object)), 0)
  )
}

function parseSelection(input: readonly string[]): string[] {
  if (input.length < 1 || input.length > ARCHIVE_SELECTION_MAX) {
    throw new ObservationArchiveError("OBSERVATION_ARCHIVE_SELECTION_INVALID")
  }
  let parsed: string[]
  try {
    parsed = input.map((value) => DigestSchema.parse(value)).sort()
  } catch (cause) {
    throw new ObservationArchiveError("OBSERVATION_ARCHIVE_SELECTION_INVALID", { cause })
  }
  if (parsed.some((value, index) => index > 0 && value === parsed[index - 1])) {
    throw new ObservationArchiveError("OBSERVATION_ARCHIVE_SELECTION_INVALID")
  }
  return parsed
}

function parseExpectedManifestDigests(
  selected: readonly string[],
  input: ReadonlyMap<string, string> | undefined,
): ReadonlyMap<string, string> | undefined {
  if (input === undefined) return undefined
  if (input.size !== selected.length) {
    throw new ObservationArchiveError("OBSERVATION_ARCHIVE_SELECTION_INVALID")
  }
  const parsed = new Map<string, string>()
  try {
    for (const observationId of selected) {
      const digest = input.get(observationId)
      if (digest === undefined) {
        throw new ObservationArchiveError("OBSERVATION_ARCHIVE_SELECTION_INVALID")
      }
      parsed.set(observationId, DigestSchema.parse(digest))
    }
  } catch (cause) {
    if (cause instanceof ObservationArchiveError) throw cause
    throw new ObservationArchiveError("OBSERVATION_ARCHIVE_SELECTION_INVALID", { cause })
  }
  return parsed
}

async function assertDifferentRoots(left: string, right: string): Promise<void> {
  const canonicalLeft = await canonicalProjectRoot(left)
  const canonicalRight = await canonicalProjectRoot(right)
  if (
    canonicalLeft === canonicalRight ||
    isContained(canonicalLeft, canonicalRight) ||
    isContained(canonicalRight, canonicalLeft)
  ) {
    throw new ObservationArchiveError("OBSERVATION_ARCHIVE_ROOT_CONFLICT")
  }
}

function isContained(parent: string, child: string): boolean {
  const nested = relative(parent, child)
  return (
    nested.length > 0 && nested !== ".." && !nested.startsWith(`..${sep}`) && !isAbsolute(nested)
  )
}

function assertBeforeDeadline(deadline: number): void {
  if (performance.now() > deadline) {
    throw new ObservationArchiveError("OBSERVATION_ARCHIVE_LIMIT_EXCEEDED")
  }
}

function calculateArchiveId(observations: readonly ArchiveEntry[]): string {
  return calculateLengthPrefixedSha256([
    "goppi:portable-observation-archive-identity:v1",
    canonicalJson(observations),
  ])
}

function calculateArchiveManifestDigest(
  payload: z.infer<typeof PortableObservationArchivePayloadSchema>,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:portable-observation-archive:v1",
    canonicalJson(payload),
  ])
}

function archiveBase(archiveId: string): string {
  return `.goppi/observation-archives/private/${DigestSchema.parse(archiveId).slice(7)}`
}

function archiveCompletionPath(archiveId: string): string {
  return `${archiveBase(archiveId)}/completion.json`
}

function importedBase(archiveId: string): string {
  return `.goppi/imported-observations/private/${DigestSchema.parse(archiveId).slice(7)}`
}
