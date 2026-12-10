import { createHmac, timingSafeEqual } from "node:crypto"
import { mkdir, opendir } from "node:fs/promises"
import { basename, join } from "node:path"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  ProjectReadBudgetExceededError,
  type ReadProjectByteBudget,
  readProjectFile,
  reserveRunDirectoryClaim,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../project/artifacts.js"
import { ProjectError } from "../../project/errors.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import {
  isExisting,
  isMissing,
  PRIVATE_DIRECTORY_MODE,
  type PrivateEntryIdentity,
  syncDirectory,
  verifyPrivateDirectory,
} from "../../project/private-filesystem.js"
import type { CurrentLocalRunReservation } from "./run-store.js"

export const LOCAL_RUN_INVENTORY_PRESENCE_MAX_BYTES = 4 * 1024

const LocalRunInventoryPresenceReservationSchema = z.object({
  schema: z.literal("goppi.local_run_reservation.v3"),
  run_id: DigestSchema,
  content_digest: DigestSchema,
  backend: z.enum(["native", "docker"]),
})

export type LocalRunInventoryPresenceReservation = z.input<
  typeof LocalRunInventoryPresenceReservationSchema
>

const LocalRunInventoryPresencePayloadV1Schema = z
  .object({
    schema: z.literal("goppi.local_run_inventory_presence.v1"),
    run_id: DigestSchema,
    reservation_digest: DigestSchema,
    backend: z.enum(["native", "docker"]),
  })
  .strict()
/**
 * Version 2 also records the version of the fixed programs the run starts, or null when it starts
 * none, so that a resume can refuse a run another version began. It lives here, beside the run's
 * inventory, rather than in the reservation, which the sealed result carries.
 */
const LocalRunInventoryPresencePayloadV2Schema = LocalRunInventoryPresencePayloadV1Schema.extend({
  schema: z.literal("goppi.local_run_inventory_presence.v2"),
  fixed_program_version: z.number().int().positive().nullable(),
}).strict()

export const LocalRunInventoryPresenceSchema = z.discriminatedUnion("schema", [
  LocalRunInventoryPresencePayloadV1Schema.extend({ authentication_tag: DigestSchema }).strict(),
  LocalRunInventoryPresencePayloadV2Schema.extend({ authentication_tag: DigestSchema }).strict(),
])

export type LocalRunInventoryPresence = z.infer<typeof LocalRunInventoryPresenceSchema>

export type LocalRunInventoryPresencePaths = Readonly<{
  marker: string
  observations: string
  transportWaits: string
  resumeReplays: string
}>

export class LocalRunInventoryPresenceError extends Error {
  readonly code = "LOCAL_RUN_INVENTORY_PRESENCE_INVALID"

  constructor(options: ErrorOptions = {}) {
    super("LOCAL_RUN_INVENTORY_PRESENCE_INVALID", options)
    this.name = "LocalRunInventoryPresenceError"
  }
}

export class LocalRunInventoryOwnershipError extends Error {
  readonly code = "LOCAL_RUN_INVENTORY_OWNERSHIP_CONFLICT"

  constructor(options: ErrorOptions = {}) {
    super("LOCAL_RUN_INVENTORY_OWNERSHIP_CONFLICT", options)
    this.name = "LocalRunInventoryOwnershipError"
  }
}

/** @internal Used by required inventory readers before the composed owner translates it. */
export class LocalRunInventoryDirectoryUnavailableError extends Error {
  readonly code = "LOCAL_RUN_INVENTORY_DIRECTORY_UNAVAILABLE"

  constructor(options: ErrorOptions = {}) {
    super("LOCAL_RUN_INVENTORY_DIRECTORY_UNAVAILABLE", options)
    this.name = "LocalRunInventoryDirectoryUnavailableError"
  }
}

export async function resolveLocalRunInventoryDirectory(
  root: string,
  directory: string,
  required = false,
): Promise<string | undefined> {
  return (await resolveObservedLocalRunInventoryDirectory(root, directory, required))?.path
}

export async function resolveObservedLocalRunInventoryDirectory(
  root: string,
  directory: string,
  required = false,
): Promise<Readonly<{ path: string; identity: PrivateEntryIdentity }> | undefined> {
  try {
    const resolved = await resolveOptionalProjectDirectoryWithIdentity(root, directory)
    if (resolved === undefined && required) throw new LocalRunInventoryDirectoryUnavailableError()
    return resolved
  } catch (cause) {
    if (cause instanceof LocalRunInventoryDirectoryUnavailableError) throw cause
    if (required) throw new LocalRunInventoryDirectoryUnavailableError({ cause })
    throw cause
  }
}

export async function assertObservedLocalRunInventoryDirectory(
  observed: Readonly<{ path: string; identity: PrivateEntryIdentity }>,
  directory: string,
): Promise<void> {
  try {
    const current = await verifyPrivateDirectory(observed.path, basename(directory))
    if (current.dev !== observed.identity.dev || current.ino !== observed.identity.ino)
      throw new LocalRunInventoryDirectoryUnavailableError()
  } catch (cause) {
    if (cause instanceof LocalRunInventoryDirectoryUnavailableError) throw cause
    throw new LocalRunInventoryDirectoryUnavailableError({ cause })
  }
}

export function deriveLocalRunInventoryPresencePaths(
  input: LocalRunInventoryPresenceReservation,
): LocalRunInventoryPresencePaths {
  const reservation = parseReservation(input)
  const runDirectory = `.goppi/runs/${reservation.run_id.slice("sha256:".length)}`
  return {
    marker: `${runDirectory}/inventory-presence.json`,
    observations: `${runDirectory}/${reservation.backend}-observations`,
    transportWaits: `${runDirectory}/transport-waits`,
    resumeReplays: `${runDirectory}/resume-replays`,
  }
}

export function createLocalRunInventoryPresenceMarker(
  input: LocalRunInventoryPresenceReservation,
  key: Uint8Array,
  fixedProgramVersion: number | null,
): LocalRunInventoryPresence {
  const reservation = parseReservation(input)
  assertIntegrityKey(key)
  const payload = LocalRunInventoryPresencePayloadV2Schema.parse({
    schema: "goppi.local_run_inventory_presence.v2",
    run_id: reservation.run_id,
    reservation_digest: reservation.content_digest,
    backend: reservation.backend,
    fixed_program_version: fixedProgramVersion,
  })
  return { ...payload, authentication_tag: authenticationTag(payload, key) }
}

export function verifyLocalRunInventoryPresenceMarker(
  input: unknown,
  expected: LocalRunInventoryPresenceReservation,
  key: Uint8Array,
): LocalRunInventoryPresence {
  try {
    const reservation = LocalRunInventoryPresenceReservationSchema.parse(expected)
    assertIntegrityKey(key)
    const marker = LocalRunInventoryPresenceSchema.parse(input)
    const { authentication_tag, ...payload } = marker
    if (
      marker.run_id !== reservation.run_id ||
      marker.reservation_digest !== reservation.content_digest ||
      marker.backend !== reservation.backend ||
      !timingSafeEqual(
        digestBytes(authentication_tag),
        digestBytes(authenticationTag(payload, key)),
      )
    ) {
      throw new LocalRunInventoryPresenceError()
    }
    return marker
  } catch (cause) {
    if (cause instanceof LocalRunInventoryPresenceError) throw cause
    throw new LocalRunInventoryPresenceError({ cause })
  }
}

export async function readLocalRunInventoryPresenceMarker(
  root: string,
  reservation: LocalRunInventoryPresenceReservation,
  key: Uint8Array,
  budget?: ReadProjectByteBudget,
): Promise<LocalRunInventoryPresence> {
  try {
    const { marker } = deriveLocalRunInventoryPresencePaths(reservation)
    const text = await readProjectFile(root, marker, {
      maxBytes: LOCAL_RUN_INVENTORY_PRESENCE_MAX_BYTES,
      ...(budget === undefined ? {} : { budget }),
    })
    return verifyLocalRunInventoryPresenceMarker(JSON.parse(text) as unknown, reservation, key)
  } catch (cause) {
    if (cause instanceof ProjectReadBudgetExceededError) throw cause
    if (cause instanceof LocalRunInventoryPresenceError) throw cause
    throw new LocalRunInventoryPresenceError({ cause })
  }
}

/**
 * Authenticates directory presence only, and returns the marker that vouches for it;
 * record-roster completeness is a separate contract.
 */
export async function verifyLocalRunInventoryPresence(
  root: string,
  reservation: LocalRunInventoryPresenceReservation,
  key: Uint8Array,
  budget?: ReadProjectByteBudget,
): Promise<LocalRunInventoryPresence> {
  const marker = await readLocalRunInventoryPresenceMarker(root, reservation, key, budget)
  const paths = deriveLocalRunInventoryPresencePaths(reservation)
  try {
    for (const relative of [paths.observations, paths.transportWaits, paths.resumeReplays]) {
      const observed = await resolveObservedLocalRunInventoryDirectory(root, relative, true)
      if (observed === undefined) throw new LocalRunInventoryDirectoryUnavailableError()
      await assertObservedLocalRunInventoryDirectory(observed, relative)
    }
  } catch (cause) {
    throw new LocalRunInventoryPresenceError({ cause })
  }
  return marker
}

/** Only the caller that created the immutable alias may initialize this run's empty inventory. */
export async function initializeLocalRunInventoryPresence(
  root: string,
  reservation: LocalRunInventoryPresenceReservation,
  key: Uint8Array,
  owner: Readonly<{
    runsRoot: string
    assertAliasOwner: () => Promise<void>
  }>,
  fixedProgramVersion: number | null,
): Promise<void> {
  const marker = createLocalRunInventoryPresenceMarker(reservation, key, fixedProgramVersion)
  const paths = deriveLocalRunInventoryPresencePaths(reservation)
  const directories = [paths.observations, paths.transportWaits, paths.resumeReplays]
  await owner.assertAliasOwner()
  let claim: Awaited<ReturnType<typeof reserveRunDirectoryClaim>>
  try {
    // A fresh run root is the exclusive owner claim; required-parent mode cannot recreate the
    // alias's parent after it disappears.
    claim = await reserveRunDirectoryClaim(owner.runsRoot, reservation.run_id, {
      parent: "require_existing",
    })
  } catch (cause) {
    await owner.assertAliasOwner()
    if (
      cause instanceof ProjectError &&
      (cause.code === "RUN_ALREADY_RESERVED" ||
        cause.code === "PATH_INVALID" ||
        cause.code === "PATH_SYMLINK_REJECTED")
    )
      throw new LocalRunInventoryOwnershipError({ cause })
    throw cause
  }
  await owner.assertAliasOwner()
  const runRoot = claim.path
  const runRootIdentity = claim.identity
  await requireRunRootIdentity(runRoot, runRootIdentity)
  const leaves: Array<Readonly<{ relative: string; identity: PrivateEntryIdentity }>> = []
  for (const directory of directories) {
    await owner.assertAliasOwner()
    leaves.push({
      relative: directory,
      identity: await createInventoryLeaf(runRoot, runRootIdentity, directory),
    })
    await owner.assertAliasOwner()
  }
  await requireInventories(root, runRoot, runRootIdentity, leaves, true)
  await owner.assertAliasOwner()
  let publication: "created" | "existing"
  try {
    publication = await writeImmutableProjectJson(root, paths.marker, marker, {
      parent: "require_existing",
    })
  } catch (cause) {
    if (cause instanceof ProjectError && cause.code === "IMMUTABLE_CONFLICT")
      throw new LocalRunInventoryOwnershipError({ cause })
    throw cause
  }
  if (publication !== "created") throw new LocalRunInventoryOwnershipError()
  await owner.assertAliasOwner()
  await requireRunRootIdentity(runRoot, runRootIdentity)
  await readLocalRunInventoryPresenceMarker(root, reservation, key)
  // Marker publication is the readiness point. Legitimate writers may now add records, so
  // readback verifies original directory identities without requiring continued emptiness.
  await requireInventories(root, runRoot, runRootIdentity, leaves, false)
  await owner.assertAliasOwner()
}

async function createInventoryLeaf(
  runRoot: string,
  identity: PrivateEntryIdentity,
  relative: string,
): Promise<PrivateEntryIdentity> {
  await requireRunRootIdentity(runRoot, identity)
  const leaf = basename(relative)
  try {
    await mkdir(join(runRoot, leaf), { mode: PRIVATE_DIRECTORY_MODE })
  } catch (cause) {
    if (isExisting(cause)) throw new LocalRunInventoryOwnershipError({ cause })
    if (isMissing(cause)) throw new LocalRunInventoryPresenceError({ cause })
    throw cause
  }
  const leafIdentity = await verifyPrivateDirectory(join(runRoot, leaf), leaf)
  await requireRunRootIdentity(runRoot, identity)
  await syncDirectory(runRoot)
  await requireRunRootIdentity(runRoot, identity)
  await requirePrivateIdentity(join(runRoot, leaf), leaf, leafIdentity)
  return leafIdentity
}

async function requireRunRootIdentity(
  runRoot: string,
  expected: PrivateEntryIdentity,
): Promise<void> {
  let actual: PrivateEntryIdentity
  try {
    actual = await verifyPrivateDirectory(runRoot, "run_directory")
  } catch (cause) {
    throw new LocalRunInventoryPresenceError({ cause })
  }
  if (actual.dev !== expected.dev || actual.ino !== expected.ino)
    throw new LocalRunInventoryOwnershipError()
}

async function requireInventories(
  root: string,
  runRoot: string,
  identity: PrivateEntryIdentity,
  leaves: readonly Readonly<{ relative: string; identity: PrivateEntryIdentity }>[],
  requireEmpty: boolean,
): Promise<void> {
  for (const leaf of leaves) {
    await requireRunRootIdentity(runRoot, identity)
    await requirePrivateInventory(root, leaf.relative, leaf.identity, requireEmpty)
    await requireRunRootIdentity(runRoot, identity)
  }
}

async function requirePrivateInventory(
  root: string,
  relative: string,
  identity: PrivateEntryIdentity,
  requireEmpty: boolean,
): Promise<void> {
  let path: string | undefined
  try {
    path = await resolveLocalRunInventoryDirectory(root, relative, true)
  } catch (cause) {
    throw new LocalRunInventoryPresenceError({ cause })
  }
  if (path === undefined) throw new LocalRunInventoryPresenceError()
  await requirePrivateIdentity(path, basename(relative), identity)
  if (requireEmpty) {
    const handle = await opendir(path)
    try {
      if ((await handle.read()) !== null) throw new LocalRunInventoryOwnershipError()
    } finally {
      await handle.close().catch(() => undefined)
    }
  }
  await requirePrivateIdentity(path, basename(relative), identity)
}

async function requirePrivateIdentity(
  path: string,
  name: string,
  expected: PrivateEntryIdentity,
): Promise<void> {
  let actual: PrivateEntryIdentity
  try {
    actual = await verifyPrivateDirectory(path, name)
  } catch (cause) {
    throw new LocalRunInventoryPresenceError({ cause })
  }
  if (actual.dev !== expected.dev || actual.ino !== expected.ino)
    throw new LocalRunInventoryOwnershipError()
}

/** Keeps marker and required-parent policy at the single live-publication boundary. */
export async function withVerifiedLocalRunInventoryPublication<T>(
  root: string,
  reservation: CurrentLocalRunReservation,
  key: Uint8Array,
  inventory: "observations" | "transportWaits" | "resumeReplays",
  publish: (parent: "require_existing") => Promise<T>,
): Promise<T> {
  const directory = deriveLocalRunInventoryPresencePaths(reservation)[inventory]
  await readLocalRunInventoryPresenceMarker(root, reservation, key)
  let observed: Awaited<ReturnType<typeof resolveObservedLocalRunInventoryDirectory>>
  try {
    observed = await resolveObservedLocalRunInventoryDirectory(root, directory, true)
    if (observed === undefined) throw new LocalRunInventoryDirectoryUnavailableError()
    await assertObservedLocalRunInventoryDirectory(observed, directory)
  } catch (cause) {
    throw new LocalRunInventoryPresenceError({ cause })
  }
  let value: T
  try {
    value = await publish("require_existing")
  } catch (cause) {
    if (
      cause instanceof ProjectError &&
      (cause.code === "PATH_INVALID" || cause.code === "PATH_SYMLINK_REJECTED") &&
      cause.context["artifact"] === basename(directory)
    )
      throw new LocalRunInventoryPresenceError({ cause })
    try {
      await assertObservedLocalRunInventoryDirectory(observed, directory)
    } catch {
      throw new LocalRunInventoryPresenceError({ cause })
    }
    throw cause
  }
  try {
    await assertObservedLocalRunInventoryDirectory(observed, directory)
  } catch (cause) {
    throw new LocalRunInventoryPresenceError({ cause })
  }
  return value
}

function parseReservation(
  input: LocalRunInventoryPresenceReservation,
): z.infer<typeof LocalRunInventoryPresenceReservationSchema> {
  try {
    return LocalRunInventoryPresenceReservationSchema.parse(input)
  } catch (cause) {
    throw new LocalRunInventoryPresenceError({ cause })
  }
}

function assertIntegrityKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32)
    throw new LocalRunInventoryPresenceError()
}

function authenticationTag(
  payload:
    | z.infer<typeof LocalRunInventoryPresencePayloadV1Schema>
    | z.infer<typeof LocalRunInventoryPresencePayloadV2Schema>,
  key: Uint8Array,
): string {
  return `sha256:${createHmac("sha256", key)
    .update("goppi:local-run-inventory-presence:v1\0")
    .update(canonicalJson(payload))
    .digest("hex")}`
}

function digestBytes(digest: string): Buffer {
  return Buffer.from(digest.slice("sha256:".length), "hex")
}
