import { performance } from "node:perf_hooks"
import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import {
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../project/artifacts.js"
import { ProjectError } from "../../project/errors.js"
import {
  BaselineAnswerCheckpointSchema,
  BaselineObservationManifestSchema,
  ObservationObjectSchema,
} from "./contracts.js"
import {
  ObservationPublicationCompletionSchema,
  ObservationPublicationIntentSchema,
  publicationIntentPath,
} from "./publication.js"
import { ObservationRetentionPinSchema, ObservationRetentionTombstoneSchema } from "./retention.js"

export const OBSERVATION_STORE_ROOT = ".goppi/observations/private"
export const OBSERVATION_STORE_DIRECTORIES = [
  "baseline",
  "pending-baseline",
  "objects/sha256",
  "control/intents",
  "control/completions",
  "control/pins",
  "control/tombstones",
] as const
export const ObservationStoreScanLimitsSchema = z
  .object({
    max_files: z.number().int().min(1).max(30000).default(10000),
    max_bytes: z
      .number()
      .int()
      .min(1)
      .max(64 * 1024 * 1024)
      .default(64 * 1024 * 1024),
    max_duration_ms: z.number().int().min(1).max(30000).default(30000),
    max_candidates: z.number().int().min(1).max(10000).default(1000),
  })
  .strict()
  .readonly()
export type ObservationStoreScanLimits = z.input<typeof ObservationStoreScanLimitsSchema>
export class ObservationRootScanError extends Error {
  constructor(
    readonly code:
      | "OBSERVATION_ROOT_SCAN_INVALID"
      | "OBSERVATION_ROOT_SCAN_LIMIT"
      | "OBSERVATION_ROOT_SCAN_CHANGED",
    options?: ErrorOptions,
  ) {
    super(code, options)
    this.name = "ObservationRootScanError"
  }
}
export type ObservationStoreSnapshot = Readonly<{
  records: ReadonlyMap<string, string>
  referencedObjects: ReadonlySet<string>
  objectDigests: readonly string[]
  unreleasedIntents: number
  pins: number
  tombstones: number
  totalBytes: number
}>

/** Private bounded snapshot used by backup and diagnostics. This is not an atomic filesystem snapshot. */
export async function scanObservationStore(
  projectRoot: string,
  options: ObservationStoreScanLimits = {},
): Promise<ObservationStoreSnapshot> {
  const limits = ObservationStoreScanLimitsSchema.parse(options)
  const deadline = performance.now() + limits.max_duration_ms
  const checkTime = () => {
    if (performance.now() > deadline)
      throw new ObservationRootScanError("OBSERVATION_ROOT_SCAN_LIMIT")
  }
  const budget = { remainingBytes: limits.max_bytes }
  const records = new Map<string, string>()
  try {
    const inventory = await listStoreFiles(projectRoot, limits.max_files, checkTime)
    for (const path of inventory.paths) {
      checkTime()
      records.set(
        path,
        await readProjectFile(projectRoot, `${OBSERVATION_STORE_ROOT}/${path}`, {
          maxBytes: path.startsWith("objects/") ? 6 * 1024 * 1024 + 1024 : 1024 * 1024,
          budget,
        }),
      )
    }
    const snapshot = validateRecords(records)
    // Re-read bytes as well as names: a stable directory list alone cannot detect replacement.
    for (const [path, content] of records) {
      checkTime()
      if (
        (await readProjectFile(projectRoot, `${OBSERVATION_STORE_ROOT}/${path}`, {
          maxBytes: Buffer.byteLength(content),
          budget,
        })) !== content
      )
        throw new ObservationRootScanError("OBSERVATION_ROOT_SCAN_CHANGED")
    }
    if (
      canonicalJson(await listStoreFiles(projectRoot, limits.max_files, checkTime)) !==
      canonicalJson(inventory)
    )
      throw new ObservationRootScanError("OBSERVATION_ROOT_SCAN_CHANGED")
    checkTime()
    return snapshot
  } catch (cause) {
    if (cause instanceof ObservationRootScanError) throw cause
    if (cause instanceof Error && "code" in cause && cause.code === "QUERY_READ_BUDGET_EXCEEDED")
      throw new ObservationRootScanError("OBSERVATION_ROOT_SCAN_LIMIT")
    throw new ObservationRootScanError("OBSERVATION_ROOT_SCAN_INVALID", { cause })
  }
}

export function validateObservationStoreSnapshot(
  records: ReadonlyMap<string, string>,
): ObservationStoreSnapshot {
  try {
    return validateRecords(records)
  } catch {
    throw new ObservationRootScanError("OBSERVATION_ROOT_SCAN_INVALID")
  }
}

function validateRecords(records: ReadonlyMap<string, string>): ObservationStoreSnapshot {
  const references = new Set<string>()
  const required = new Set<string>()
  const objects = new Set<string>()
  const targets = new Map<
    string,
    { digest: string; objects: readonly string[]; retention: string }
  >()
  const intents = new Map<string, z.infer<typeof ObservationPublicationIntentSchema>>()
  const completions = new Map<string, z.infer<typeof ObservationPublicationCompletionSchema>>()
  const pins = new Map<string, z.infer<typeof ObservationRetentionPinSchema>>()
  const tombstones: z.infer<typeof ObservationRetentionTombstoneSchema>[] = []
  const retain = (digests: readonly string[], mustExist = true) => {
    for (const digest of digests) {
      references.add(digest)
      if (mustExist) required.add(digest)
    }
  }
  let totalBytes = 0
  for (const [path, content] of records) {
    totalBytes += Buffer.byteLength(content)
    if (
      !/^(?:baseline|pending-baseline|objects\/sha256|control\/(?:intents|completions|pins|tombstones))\/[a-f0-9]{64}\.json$/.test(
        path,
      )
    )
      throw new Error("path")
    const value: unknown = JSON.parse(content)
    const filename = path.slice(path.lastIndexOf("/") + 1, -5)
    if (path.startsWith("objects/")) {
      const object = ObservationObjectSchema.parse(value)
      if (object.content_digest.slice(7) !== filename) throw new Error("object identity")
      objects.add(object.content_digest)
    } else if (path.startsWith("baseline/") || path.startsWith("pending-baseline/")) {
      const pending = path.startsWith("pending-baseline/")
      const record = pending
        ? BaselineAnswerCheckpointSchema.parse(value)
        : BaselineObservationManifestSchema.parse(value)
      if (record.observation_id.slice(7) !== filename) throw new Error("record identity")
      const refs =
        "artifacts" in record
          ? Object.values(record.artifacts)
          : [record.answer, record.runner_receipt]
      const digests = [
        ...new Set(
          refs
            .filter((ref) => ref !== undefined)
            .filter((ref) => ref.availability === "private_object")
            .map((ref) => ref.content_digest),
        ),
      ].sort()
      targets.set(path, {
        digest: record.content_digest,
        objects: digests,
        retention: record.retention_profile,
      })
      retain(digests)
    } else if (path.startsWith("control/intents/")) {
      const intent = ObservationPublicationIntentSchema.parse(value)
      if (`${OBSERVATION_STORE_ROOT}/${path}` !== publicationIntentPath(intent))
        throw new Error("intent path")
      intents.set(intent.content_digest, intent)
      retain(intent.object_digests, false)
    } else if (path.startsWith("control/completions/")) {
      const completion = ObservationPublicationCompletionSchema.parse(value)
      if (completion.intent_digest.slice(7) !== filename) throw new Error("completion path")
      completions.set(completion.intent_digest, completion)
    } else if (path.startsWith("control/pins/")) {
      const pin = ObservationRetentionPinSchema.parse(value)
      if (pin.content_digest.slice(7) !== filename) throw new Error("pin path")
      pins.set(pin.content_digest, pin)
      for (const ref of pin.observations) {
        retain(ref.object_digests)
      }
    } else {
      const tombstone = ObservationRetentionTombstoneSchema.parse(value)
      if (tombstone.pin_digest.slice(7) !== filename) throw new Error("tombstone path")
      tombstones.push(tombstone)
    }
  }
  let unreleasedIntents = 0
  for (const [digest, intent] of intents) {
    const target = targets.get(`${intent.target}/${intent.observation_id.slice(7)}.json`)
    if (
      target !== undefined &&
      (target.digest !== intent.target_digest ||
        target.retention !== intent.retention_profile ||
        canonicalJson(target.objects) !== canonicalJson(intent.object_digests))
    )
      throw new Error("intent target")
    const completion = completions.get(digest)
    if (completion === undefined) unreleasedIntents++
    else if (target === undefined || completion.target_digest !== target.digest)
      throw new Error("completion target")
  }
  for (const digest of completions.keys())
    if (!intents.has(digest)) throw new Error("unknown intent")
  for (const pin of pins.values())
    for (const ref of pin.observations) {
      const target = targets.get(`baseline/${ref.observation_id.slice(7)}.json`)
      if (
        target === undefined ||
        target.digest !== ref.manifest_digest ||
        canonicalJson(target.objects) !== canonicalJson(ref.object_digests)
      )
        throw new Error("pin target")
    }
  for (const tombstone of tombstones)
    if (!pins.has(tombstone.pin_digest)) throw new Error("unknown pin")
  for (const digest of required) if (!objects.has(digest)) throw new Error("missing object")
  return {
    records,
    referencedObjects: references,
    objectDigests: [...objects].sort(),
    unreleasedIntents,
    pins: pins.size,
    tombstones: tombstones.length,
    totalBytes,
  }
}

async function listStoreFiles(
  root: string,
  maxFiles: number,
  checkTime: () => void,
): Promise<
  Readonly<{
    paths: readonly string[]
    directories: readonly string[]
    identities: readonly Readonly<{ relative: string; device: string; inode: string }>[]
  }>
> {
  const paths: string[] = []
  const directories = new Set<string>()
  const identities: { relative: string; device: string; inode: string }[] = []
  const walk = async (
    relative: string,
    expected: readonly string[] | null,
    allowMissingAtResolve = false,
  ) => {
    if (relative !== "" && !directories.has(relative)) return
    checkTime()
    const storePath = `${OBSERVATION_STORE_ROOT}${relative ? `/${relative}` : ""}`
    const observed = await resolveOptionalProjectDirectoryWithIdentity(root, storePath)
    if (observed === undefined) {
      if (allowMissingAtResolve) return
      throw new ObservationRootScanError("OBSERVATION_ROOT_SCAN_CHANGED")
    }
    try {
      await readObservedProjectDirectory(observed, storePath, async (entries) => {
        directories.add(relative)
        for await (const entry of entries) {
          checkTime()
          if (expected !== null) {
            if (!entry.isDirectory() || !expected.includes(entry.name))
              throw new Error("unknown store entry")
            directories.add(relative === "" ? entry.name : `${relative}/${entry.name}`)
          } else {
            if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name))
              throw new Error("unknown record")
            if (paths.length === maxFiles)
              throw new ObservationRootScanError("OBSERVATION_ROOT_SCAN_LIMIT")
            paths.push(`${relative}/${entry.name}`)
          }
        }
      })
    } catch (cause) {
      if (cause instanceof ProjectError && cause.code === "PATH_INVALID")
        throw new ObservationRootScanError("OBSERVATION_ROOT_SCAN_CHANGED", { cause })
      throw cause
    }
    identities.push({
      relative,
      device: observed.identity.dev.toString(),
      inode: observed.identity.ino.toString(),
    })
  }
  await walk("", ["baseline", "pending-baseline", "objects", "control"], true)
  await walk("objects", ["sha256"])
  await walk("control", ["intents", "completions", "pins", "tombstones"])
  for (const directory of OBSERVATION_STORE_DIRECTORIES) await walk(directory, null)
  return { paths: paths.sort(), directories: [...directories].sort(), identities }
}

/** No deletion authority, even after a stable scan; a future writer can change reachability. */
export async function dryRunObservationRootsV2(
  projectRoot: string,
  options: ObservationStoreScanLimits = {},
): Promise<unknown> {
  const started = performance.now()
  const limits = ObservationStoreScanLimitsSchema.parse(options)
  const common = {
    schema: "goppi.observation_maintenance_dry_run.v2",
    action: "none",
    authenticity: "content_digest_only",
    deletion_authorized: false,
    scope: "canonical_observation_store_only",
    retention_policy: "all_pins_retained_including_tombstones",
    active_writer_state: "publication_roots_checked_not_process_liveness",
  }
  try {
    const snapshot = await scanObservationStore(projectRoot, limits)
    const candidates = snapshot.objectDigests.filter(
      (digest) => !snapshot.referencedObjects.has(digest),
    )
    const complete = snapshot.unreleasedIntents === 0 && candidates.length <= limits.max_candidates
    return {
      ...common,
      complete,
      reason:
        snapshot.unreleasedIntents > 0
          ? "unreleased_publication_intents"
          : complete
            ? null
            : "candidate_limit",
      files_scanned: snapshot.records.size,
      bytes_scanned: snapshot.totalBytes * 2,
      elapsed_ms: performance.now() - started,
      root_classes: [
        "completed_manifests",
        "pending_answers",
        "publication_intents",
        "retention_pins",
      ],
      unreleased_intents: snapshot.unreleasedIntents,
      retention_pins: snapshot.pins,
      retention_tombstones: snapshot.tombstones,
      referenced_object_count: snapshot.referencedObjects.size,
      unreferenced_candidates: complete ? candidates : [],
    }
  } catch (cause) {
    return {
      ...common,
      complete: false,
      reason:
        cause instanceof ObservationRootScanError ? cause.code : "OBSERVATION_ROOT_SCAN_INVALID",
      elapsed_ms: performance.now() - started,
      unreferenced_candidates: [],
    }
  }
}
