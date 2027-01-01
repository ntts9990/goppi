import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { lstat, readdir, rename, rm } from "node:fs/promises"
import { hostname } from "node:os"
import { dirname, join } from "node:path"
import { z } from "zod"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { DigestSchema } from "../contracts/common.js"
import {
  ensureIgnoreFile,
  ensurePrivateProjectDirectory,
  type ReadProjectByteBudget,
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
  resolveProjectArtifactPath,
} from "../project/artifacts.js"
import { writeImmutableProjectJson } from "../project/immutable-artifacts.js"
import {
  atomicReplaceCanonicalJson,
  canonicalProjectRoot,
  isMissing,
  publishPrivateFileNoReplace,
  syncDirectory,
  verifyPrivateDirectory,
} from "../project/private-filesystem.js"
import {
  NativeAttemptIdSchema,
  NativeExecutableSourceSchema,
  type NativeProcessReceipt,
  NativeProcessReceiptSchema,
} from "./native-contracts.js"
import { type NativeWorkload, NativeWorkloadSchema } from "./native-workload.js"

export const NATIVE_AUTHENTICATED_STATE_MAX_BYTES = 128 * 1024
const NATIVE_ATTEMPTS_DIRECTORY = ".goppi/native-attempts"
/** Where the records of one attempt stand in the project. */
export function nativeAttemptDirectory(projectRoot: string, attemptId: string): string {
  return join(projectRoot, NATIVE_ATTEMPTS_DIRECTORY, attemptId)
}
/** The length of a run directory name: 64 bits of an HMAC-SHA-256 value, in hexadecimal. */
export const NATIVE_RUN_DIRECTORY_NAME_LENGTH = 16

const metadataSchema = z
  .object({
    attempt_id: NativeAttemptIdSchema,
    request_digest: DigestSchema,
    executable_digest: DigestSchema,
    library_closure_digest: DigestSchema.optional(),
    executable_source: NativeExecutableSourceSchema,
    profile_identity_digest: DigestSchema,
    snapshot_digest: DigestSchema,
  })
  .strict()
  .readonly()
const reservationSchema = z
  .object({
    schema: z.literal("goppi.native_reservation.v1"),
    metadata: metadataSchema,
    owner_instance_id: z.string().uuid(),
    owner_pid: z.number().int().positive(),
    owner_hostname: z.string(),
    project_root_digest: DigestSchema,
  })
  .strict()
  .readonly()
const envelopeSchema = z
  .object({
    schema: z.literal("goppi.native_authenticated_state.v1"),
    payload: z.unknown(),
    authentication: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
  .readonly()
const keySchema = z
  .object({
    schema: z.literal("goppi.native_authentication_key.v1"),
    key: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
  .readonly()
export class NativeStorageError extends Error {
  readonly name = "NativeStorageError"
  constructor(readonly code: string) {
    super(code)
  }
}
export type NativeReservationMetadata = z.infer<typeof metadataSchema>
export type NativeReservation = z.infer<typeof reservationSchema>
export type NativeAttemptSnapshot = Readonly<{
  reservation: NativeReservation
  receipt: NativeProcessReceipt | null
  cleanup: "complete" | "pending"
}>
export type NativeAttemptStore = Readonly<{
  root: string
  reserve(
    metadata: NativeReservationMetadata,
  ): Promise<
    | Readonly<{ kind: "reserved"; reservation: NativeReservation }>
    | Readonly<{ kind: "existing"; snapshot: NativeAttemptSnapshot }>
  >
  inspect(attemptId: string): Promise<NativeAttemptSnapshot | null>
  persistReceipt(attemptId: string, receipt: NativeProcessReceipt): Promise<NativeProcessReceipt>
  /**
   * Records that the run directory is gone. The record of the program becomes this record by one
   * rename, so no moment has neither of them. A finished attempt has the files that Goppi 0.0.6
   * knows, whose `goppi run archive-terminal` refuses any other.
   */
  persistCleanup(attemptId: string): Promise<void>
  /** Records which process group a run started. It stays until the cleanup is recorded. */
  persistWorkload(attemptId: string, workload: NativeWorkload): Promise<void>
  /**
   * The record of the program of an attempt. `cleaned` is one that `persistCleanup` was killed on:
   * the run directory was gone by then. A record that is damaged gives an error.
   */
  readWorkload(attemptId: string): Promise<NativeWorkload | "cleaned" | null>
  /** Whether a temporary file stands beside the recorded cleanup. `persistCleanup` removes it. */
  hasCleanupResidue(attemptId: string): Promise<boolean>
  /**
   * The name of the directory outside the project that one attempt runs in. Only a holder of this
   * project's authentication key can calculate it, so the name of a directory shows which project
   * and attempt it belongs to, and it shows the project to nobody else.
   */
  runDirectoryName(attemptId: string): string
  /** The attempts that have a directory in this project's records, whatever it holds. */
  attemptIds(): Promise<readonly string[]>
}>

export async function createNativeAttemptStore(projectRoot: string): Promise<NativeAttemptStore> {
  return openNativeAttemptStore(projectRoot, true)
}

/** Reports whether an existing attempt directory retains any state without creating store data. */
export async function hasNativeAttemptState(
  projectRoot: string,
  attemptId: string,
): Promise<boolean> {
  const parsedAttemptId = NativeAttemptIdSchema.parse(attemptId)
  const relative = `${NATIVE_ATTEMPTS_DIRECTORY}/${parsedAttemptId}`
  const observed = await resolveOptionalProjectDirectoryWithIdentity(projectRoot, relative)
  if (observed === undefined) return false
  return readObservedProjectDirectory(observed, relative, async (entries) => {
    for await (const _entry of entries) return true
    return false
  })
}

/** Initial absence differs from an observed empty namespace; later loss is invalid. */
export async function inspectNativeAttemptNamespace(
  projectRoot: string,
): Promise<"absent" | "empty" | "occupied"> {
  const observed = await resolveOptionalProjectDirectoryWithIdentity(
    projectRoot,
    NATIVE_ATTEMPTS_DIRECTORY,
  )
  if (observed === undefined) return "absent"
  return readObservedProjectDirectory(observed, NATIVE_ATTEMPTS_DIRECTORY, async (entries) => {
    await verifyPrivateDirectory(observed.path, "native-attempts")
    for await (const _entry of entries) return "occupied"
    return "empty"
  })
}

async function requireExistingNativeAttemptNamespace(projectRoot: string) {
  const observed = await resolveOptionalProjectDirectoryWithIdentity(
    projectRoot,
    NATIVE_ATTEMPTS_DIRECTORY,
  )
  if (observed === undefined) throw new NativeStorageError("ATTEMPT_NAMESPACE_MISSING")
  await readObservedProjectDirectory(observed, NATIVE_ATTEMPTS_DIRECTORY, async () => {
    await verifyPrivateDirectory(observed.path, "native-attempts")
  })
  return observed
}

export type NativeAttemptReader = Pick<NativeAttemptStore, "root" | "inspect">

/** Authenticate existing evidence without creating directories, keys, or attempts. */
export async function openNativeAttemptReader(
  projectRoot: string,
  options: Readonly<{ budget?: ReadProjectByteBudget }> = {},
): Promise<NativeAttemptReader> {
  const store = await openNativeAttemptStore(projectRoot, false, options.budget)
  const observed = await requireExistingNativeAttemptNamespace(store.root)
  return Object.freeze({
    root: store.root,
    inspect: (attemptId: string) =>
      readObservedProjectDirectory(observed, NATIVE_ATTEMPTS_DIRECTORY, async () =>
        store.inspect(attemptId),
      ),
  })
}

async function openNativeAttemptStore(
  projectRoot: string,
  initialize: boolean,
  budget?: ReadProjectByteBudget,
): Promise<NativeAttemptStore> {
  const root = await canonicalProjectRoot(projectRoot)
  const keyPath = ".goppi/native-authentication-key.json"
  let keyValue = await optionalJson(root, keyPath, budget)
  if (keyValue === null) {
    if (!initialize) throw new NativeStorageError("AUTHENTICATION_KEY_MISSING")
    await ensurePrivateProjectDirectory(root, NATIVE_ATTEMPTS_DIRECTORY)
    if ((await inspectNativeAttemptNamespace(root)) !== "empty")
      throw new NativeStorageError("AUTHENTICATION_KEY_MISSING")
    const key = {
      schema: "goppi.native_authentication_key.v1",
      key: randomBytes(32).toString("hex"),
    }
    await publishPrivateFileNoReplace({
      target: await resolveProjectArtifactPath(root, keyPath),
      artifact: "native-authentication-key.json",
      content: `${canonicalJson(key)}\n`,
    })
    keyValue = await optionalJson(root, keyPath, budget)
  } else if (initialize) {
    await requireExistingNativeAttemptNamespace(root)
  }
  const key = Buffer.from(keySchema.parse(keyValue).key, "hex")
  const owner = randomUUID()
  const rootDigest = `sha256:${createHmac("sha256", key).update(root).digest("hex")}`
  const path = (attemptId: string, artifact: string): string => {
    NativeAttemptIdSchema.parse(attemptId)
    return `${NATIVE_ATTEMPTS_DIRECTORY}/${attemptId}/${artifact}`
  }
  const authenticate = (artifact: string, payload: unknown): string =>
    createHmac("sha256", key).update(canonicalJson({ root, artifact, payload })).digest("hex")
  const envelope = (artifact: string, payload: unknown) => ({
    schema: "goppi.native_authenticated_state.v1",
    payload,
    authentication: authenticate(artifact, payload),
  })
  const read = async (artifact: string): Promise<unknown | null> => {
    const input = await optionalJson(root, artifact, budget)
    if (input === null) return null
    const parsed = envelopeSchema.parse(input)
    const expected = authenticate(artifact, parsed.payload)
    if (!timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(parsed.authentication, "hex")))
      throw new NativeStorageError("AUTHENTICATION_INVALID")
    return parsed.payload
  }
  async function inspect(attemptId: string): Promise<NativeAttemptSnapshot | null> {
    const value = await read(path(attemptId, "reservation.json"))
    if (value === null) return null
    const reservation = reservationSchema.parse(value)
    if (
      reservation.metadata.attempt_id !== attemptId ||
      reservation.project_root_digest !== rootDigest
    )
      throw new NativeStorageError("RESERVATION_BINDING_INVALID")
    const receiptValue = await read(path(attemptId, "receipt.json"))
    const receipt = receiptValue === null ? null : NativeProcessReceiptSchema.parse(receiptValue)
    if (
      receipt !== null &&
      (receipt.attempt_id !== attemptId ||
        receipt.request_digest !== reservation.metadata.request_digest ||
        receipt.executable_digest !== reservation.metadata.executable_digest ||
        (receipt.schema === "goppi.native_process_receipt.v2"
          ? receipt.library_closure_digest !== reservation.metadata.library_closure_digest
          : reservation.metadata.library_closure_digest !== undefined) ||
        receipt.executable_source !== reservation.metadata.executable_source ||
        receipt.profile_identity_digest !== reservation.metadata.profile_identity_digest ||
        receipt.snapshot_digest !== reservation.metadata.snapshot_digest)
    )
      throw new NativeStorageError("RECEIPT_BINDING_INVALID")
    const cleaned = await read(path(attemptId, "cleanup.json"))
    if (cleaned !== null) {
      const parsed = z
        .object({ schema: z.literal("goppi.native_cleanup.v1"), attempt_id: NativeAttemptIdSchema })
        .strict()
        .parse(cleaned)
      if (parsed.attempt_id !== attemptId) throw new NativeStorageError("CLEANUP_BINDING_INVALID")
    }
    return { reservation, receipt, cleanup: cleaned === null ? "pending" : "complete" }
  }
  const cleanupPayload = (attemptId: string) => ({
    schema: "goppi.native_cleanup.v1",
    attempt_id: attemptId,
  })
  const readWorkload: NativeAttemptStore["readWorkload"] = async (attemptId) => {
    const artifact = path(attemptId, "workload.json")
    // Finished attempts have none, and a project can have thousands of them.
    if ((await entryAt(join(root, artifact))) === undefined) return null
    const stored = await optionalJson(root, artifact, budget)
    if (stored === null) return null
    const cleanup = envelope(path(attemptId, "cleanup.json"), cleanupPayload(attemptId))
    if (canonicalJson(stored) === canonicalJson(cleanup)) return "cleaned"
    return NativeWorkloadSchema.parse(await read(artifact))
  }
  const publish = async (artifact: string, payload: unknown): Promise<"created" | "existing"> => {
    const content = `${canonicalJson(envelope(artifact, payload))}\n`
    if (Buffer.byteLength(content) > NATIVE_AUTHENTICATED_STATE_MAX_BYTES)
      throw new NativeStorageError("STATE_TOO_LARGE")
    const target = await resolveProjectArtifactPath(root, artifact)
    await ensureIgnoreFile(root, artifact)
    return publishPrivateFileNoReplace({
      target,
      artifact: artifact.split("/").at(-1) ?? "state.json",
      content,
    })
  }
  return Object.freeze({
    root,
    inspect,
    runDirectoryName: (attemptId) =>
      authenticate("native-run-directory", {
        schema: "goppi.native_run_directory_name.v1",
        attempt_id: NativeAttemptIdSchema.parse(attemptId),
      }).slice(0, NATIVE_RUN_DIRECTORY_NAME_LENGTH),
    attemptIds: async () => {
      const observed = await requireExistingNativeAttemptNamespace(root)
      return readObservedProjectDirectory(observed, NATIVE_ATTEMPTS_DIRECTORY, async (entries) => {
        const ids: string[] = []
        for await (const { name } of entries)
          if (NativeAttemptIdSchema.safeParse(name).success) ids.push(name)
        return ids
      })
    },
    reserve: async (metadata) => {
      const parsed = metadataSchema.parse(metadata)
      await ensurePrivateProjectDirectory(root, `.goppi/native-attempts/${parsed.attempt_id}`)
      const reservation = reservationSchema.parse({
        schema: "goppi.native_reservation.v1",
        metadata: parsed,
        owner_instance_id: owner,
        owner_pid: process.pid,
        owner_hostname: hostname(),
        project_root_digest: rootDigest,
      })
      if ((await publish(path(parsed.attempt_id, "reservation.json"), reservation)) === "created")
        return { kind: "reserved", reservation }
      const snapshot = await inspect(parsed.attempt_id)
      if (snapshot === null) throw new NativeStorageError("RESERVATION_MISSING")
      return { kind: "existing", snapshot }
    },
    persistReceipt: async (attemptId, receipt) => {
      const reservation = await inspect(attemptId)
      if (
        reservation === null ||
        reservation.reservation.metadata.request_digest !== receipt.request_digest
      )
        throw new NativeStorageError("RECEIPT_BINDING_INVALID")
      await publish(path(attemptId, "receipt.json"), NativeProcessReceiptSchema.parse(receipt))
      const snapshot = await inspect(attemptId)
      if (snapshot?.receipt === null || snapshot?.receipt === undefined)
        throw new NativeStorageError("RECEIPT_MISSING")
      return snapshot.receipt
    },
    persistCleanup: async (attemptId) => {
      const artifact = path(attemptId, "cleanup.json")
      const value = envelope(artifact, cleanupPayload(attemptId))
      const target = await resolveProjectArtifactPath(root, artifact)
      const workload = join(dirname(target), "workload.json")
      const left = await entryAt(workload)
      if (left !== undefined) {
        // The program can have changed its record. What it says does not matter any more.
        if ((await optionalJson(root, artifact, budget)) === null && left.isFile()) {
          // Written beside it and renamed: a killed process leaves the old record or the new one.
          await atomicReplaceCanonicalJson({ target: workload, value })
          try {
            // Another process can record the cleanup only here, and then with the same bytes.
            await rename(workload, target)
          } catch (cause) {
            if (!isMissing(cause)) throw cause
          }
        } else {
          await writeImmutableProjectJson(root, artifact, value)
          await rm(workload, { recursive: true, force: true })
        }
        await syncDirectory(dirname(target))
      }
      // This also removes the temporary file of a writer that was killed in this directory.
      await writeImmutableProjectJson(root, artifact, value)
    },
    persistWorkload: async (attemptId, workload) => {
      await publish(path(attemptId, "workload.json"), NativeWorkloadSchema.parse(workload))
    },
    readWorkload,
    hasCleanupResidue: async (attemptId) => {
      const names = await readdir(join(root, dirname(path(attemptId, "cleanup.json"))))
      return names.includes("cleanup.json") && names.some((name) => name.endsWith(".tmp"))
    },
  })
}
async function entryAt(path: string) {
  try {
    return await lstat(path)
  } catch (cause) {
    if (isMissing(cause)) return undefined
    throw cause
  }
}
async function optionalJson(
  root: string,
  path: string,
  budget?: ReadProjectByteBudget,
): Promise<unknown | null> {
  try {
    const text = await readProjectFile(root, path, {
      maxBytes: NATIVE_AUTHENTICATED_STATE_MAX_BYTES,
      ...(budget === undefined ? {} : { budget }),
    })
    const value: unknown = JSON.parse(text)
    if (text !== `${canonicalJson(value)}\n`) throw new NativeStorageError("STATE_NOT_CANONICAL")
    return value
  } catch (cause) {
    if (isMissing(cause)) return null
    throw cause
  }
}
