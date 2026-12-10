import { createHash } from "node:crypto"
import { isAbsolute, relative, sep } from "node:path"
import { performance } from "node:perf_hooks"
import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { readProjectFile } from "../../project/artifacts.js"
import {
  writeImmutableProjectJson,
  writeImmutableProjectText,
} from "../../project/immutable-artifacts.js"
import { canonicalProjectRoot } from "../../project/private-filesystem.js"
import {
  type ObservationStoreSnapshot,
  scanObservationStore,
  validateObservationStoreSnapshot,
} from "./root-scan.js"

const MAX_BYTES = 32 * 1024 * 1024
const payloadSchema = z
  .object({
    schema: z.literal("goppi.observation_store_archive.v1"),
    scope: z.literal("canonical_observation_store_only"),
    authenticity: z.literal("content_digest_only"),
    execution_authority: z.literal("not_included"),
    writers_quiesced: z.literal("operator_declared_source_stability_checked"),
    files: z
      .array(
        z
          .object({
            path: z
              .string()
              .regex(
                /^(?:baseline|pending-baseline|objects\/sha256|control\/(?:intents|completions|pins|tombstones))\/[a-f0-9]{64}\.json$/,
              ),
            sha256: DigestSchema,
            bytes: z
              .number()
              .int()
              .min(1)
              .max(6 * 1024 * 1024 + 1024),
          })
          .strict()
          .readonly(),
      )
      .min(1)
      .max(10000)
      .readonly(),
    total_bytes: z.number().int().min(1).max(MAX_BYTES),
  })
  .strict()
export const ObservationStoreArchiveSchema = payloadSchema
  .extend({ archive_id: DigestSchema })
  .strict()
  .readonly()
  .superRefine((archive, context) => {
    const { archive_id, ...payload } = archive
    if (
      archive_id !== archiveDigest(payload) ||
      archive.total_bytes !== archive.files.reduce((total, file) => total + file.bytes, 0) ||
      archive.files.some(
        (file, index) => index > 0 && file.path <= (archive.files[index - 1]?.path ?? ""),
      )
    )
      context.addIssue({ code: "custom", message: "archive identity or closure mismatch" })
  })
export type ObservationStoreArchive = z.infer<typeof ObservationStoreArchiveSchema>
export class ObservationStoreArchiveError extends Error {
  constructor(
    readonly code:
      | "OBSERVATION_STORE_ARCHIVE_INVALID"
      | "OBSERVATION_STORE_ARCHIVE_QUIESCENCE_REQUIRED"
      | "OBSERVATION_STORE_ARCHIVE_SOURCE_CHANGED"
      | "OBSERVATION_STORE_ARCHIVE_ROOT_CONFLICT",
  ) {
    super(code)
    this.name = "ObservationStoreArchiveError"
  }
}
const archivePrefix = (id: string) =>
  `.goppi/observation-store-archives/${DigestSchema.parse(id).slice(7)}`
const importPrefix = (id: string) =>
  `.goppi/imported-observation-stores/${DigestSchema.parse(id).slice(7)}`
const sha = (text: string) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`
const archiveDigest = (value: unknown) =>
  calculateLengthPrefixedSha256(["goppi:observation-store-archive:v1", canonicalJson(value)])

/** The caller must quiesce writers. Stability checks detect changes; they do not lock another process. */
export async function createObservationStoreArchive(
  input: Readonly<{
    sourceProjectRoot: string
    archiveProjectRoot: string
    writersQuiesced: true
    beforeSourceRecheck?: () => Promise<void>
  }>,
): Promise<ObservationStoreArchive> {
  if (input.writersQuiesced !== true)
    throw new ObservationStoreArchiveError("OBSERVATION_STORE_ARCHIVE_QUIESCENCE_REQUIRED")
  await differentRoots(input.sourceProjectRoot, input.archiveProjectRoot)
  return guarded(async () => {
    const source = await scanObservationStore(input.sourceProjectRoot)
    if (source.unreleasedIntents !== 0)
      throw new ObservationStoreArchiveError("OBSERVATION_STORE_ARCHIVE_QUIESCENCE_REQUIRED")
    const payload = payloadSchema.parse({
      schema: "goppi.observation_store_archive.v1",
      scope: "canonical_observation_store_only",
      authenticity: "content_digest_only",
      execution_authority: "not_included",
      writers_quiesced: "operator_declared_source_stability_checked",
      files: [...source.records]
        .map(([path, text]) => ({ path, sha256: sha(text), bytes: Buffer.byteLength(text) }))
        .sort((a, b) => a.path.localeCompare(b.path)),
      total_bytes: source.totalBytes,
    })
    const archive = ObservationStoreArchiveSchema.parse({
      ...payload,
      archive_id: archiveDigest(payload),
    })
    const prefix = archivePrefix(archive.archive_id)
    await writeFiles(input.archiveProjectRoot, prefix, archive, source.records)
    await input.beforeSourceRecheck?.()
    const rechecked = await scanObservationStore(input.sourceProjectRoot)
    if (canonicalJson([...source.records]) !== canonicalJson([...rechecked.records]))
      throw new ObservationStoreArchiveError("OBSERVATION_STORE_ARCHIVE_SOURCE_CHANGED")
    await writeImmutableProjectJson(input.archiveProjectRoot, `${prefix}/completion.json`, archive)
    await readObservationStoreArchive(input.archiveProjectRoot, archive.archive_id)
    return archive
  })
}

export async function readObservationStoreArchive(
  projectRoot: string,
  archiveId: string,
): Promise<
  Readonly<{
    archive: ObservationStoreArchive
    snapshot: ObservationStoreSnapshot
  }>
> {
  return guarded(() => readClosure(projectRoot, archivePrefix(archiveId), archiveId))
}

/** Never restores into canonical observations, identity, grants, aliases, workspaces or attempt state. */
export async function restoreObservationStoreArchiveReadOnly(
  archiveRoot: string,
  destinationRoot: string,
  archiveId: string,
) {
  await differentRoots(archiveRoot, destinationRoot)
  return guarded(async () => {
    const { archive, snapshot } = await readObservationStoreArchive(archiveRoot, archiveId)
    const prefix = importPrefix(archiveId)
    await writeFiles(destinationRoot, prefix, archive, snapshot.records)
    await writeImmutableProjectJson(destinationRoot, `${prefix}/completion.json`, archive)
    await readClosure(destinationRoot, prefix, archiveId)
    return projection(archive, snapshot, prefix)
  })
}

export async function inspectRestoredObservationStore(projectRoot: string, archiveId: string) {
  return guarded(async () => {
    const prefix = importPrefix(archiveId)
    const { archive, snapshot } = await readClosure(projectRoot, prefix, archiveId)
    return projection(archive, snapshot, prefix)
  })
}

async function readClosure(root: string, prefix: string, expectedId: string) {
  const deadline = performance.now() + 30000
  const archive = ObservationStoreArchiveSchema.parse(
    JSON.parse(
      await readProjectFile(root, `${prefix}/completion.json`, { maxBytes: 3 * 1024 * 1024 }),
    ),
  )
  if (archive.archive_id !== expectedId) throw new Error("archive identity")
  const records = new Map<string, string>()
  const budget = { remainingBytes: MAX_BYTES }
  for (const file of archive.files) {
    if (performance.now() > deadline) throw new Error("deadline")
    const content = await readProjectFile(root, `${prefix}/source/${file.path}`, {
      maxBytes: file.bytes,
      budget,
    })
    if (sha(content) !== file.sha256 || Buffer.byteLength(content) !== file.bytes)
      throw new Error("file identity")
    records.set(file.path, content)
  }
  const snapshot = validateObservationStoreSnapshot(records)
  if (snapshot.unreleasedIntents !== 0 || snapshot.totalBytes !== archive.total_bytes)
    throw new Error("incomplete snapshot")
  return { archive, snapshot }
}

async function writeFiles(
  root: string,
  prefix: string,
  archive: ObservationStoreArchive,
  records: ReadonlyMap<string, string>,
) {
  const deadline = performance.now() + 30000
  for (const file of archive.files) {
    if (performance.now() > deadline) throw new Error("deadline")
    const content = records.get(file.path)
    if (content === undefined || sha(content) !== file.sha256) throw new Error("closure incomplete")
    await writeImmutableProjectText(root, `${prefix}/source/${file.path}`, content)
  }
}
function projection(
  archive: ObservationStoreArchive,
  snapshot: ObservationStoreSnapshot,
  prefix: string,
) {
  return {
    schema: "goppi.read_only_observation_store.v1",
    archive_id: archive.archive_id,
    scope: archive.scope,
    authenticity: archive.authenticity,
    runnable: false,
    execution_authority: "not_imported",
    evidence_root: prefix,
    file_count: archive.files.length,
    bytes: archive.total_bytes,
    object_count: snapshot.objectDigests.length,
    retention_pins: snapshot.pins,
    retention_tombstones: snapshot.tombstones,
  }
}
async function differentRoots(left: string, right: string) {
  const a = await canonicalProjectRoot(left),
    b = await canonicalProjectRoot(right)
  const contains = (x: string, y: string) => {
    const path = relative(x, y)
    return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))
  }
  if (contains(a, b) || contains(b, a))
    throw new ObservationStoreArchiveError("OBSERVATION_STORE_ARCHIVE_ROOT_CONFLICT")
}
async function guarded<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action()
  } catch (cause) {
    if (cause instanceof ObservationStoreArchiveError) throw cause
    throw new ObservationStoreArchiveError("OBSERVATION_STORE_ARCHIVE_INVALID")
  }
}
