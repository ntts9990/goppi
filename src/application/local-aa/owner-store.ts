import { randomBytes } from "node:crypto"
import { hostname as currentHostname } from "node:os"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import {
  type ReadProjectByteBudget,
  readObservedProjectDirectory,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../project/artifacts.js"
import {
  type LocalAaOwnerReleaseV1,
  LocalAaOwnerReleaseV1Schema,
  type LocalAaOwnerReservationV1,
  LocalAaOwnerReservationV1Schema,
  sealLocalAaOwnerRelease,
  sealLocalAaOwnerReservation,
  verifyLocalAaOwnerRelease,
  verifyLocalAaOwnerReservation,
} from "./contracts.js"
import { LocalAaError, type LocalAaErrorCode } from "./errors.js"
import { LOCAL_AA_LIMITS } from "./identity-contracts.js"
import { readAuthenticatedArtifact, writeAuthenticatedArtifact } from "./store.js"

export type LocalAaOwnerBinding = Readonly<{
  alias: string
  aa_run_id: string
  enrollment_digest: string
  arm_order: readonly ["baseline", "candidate"] | readonly ["candidate", "baseline"]
}>

export type LocalAaOwnerLease = Readonly<{
  reservation: LocalAaOwnerReservationV1
  release(): Promise<void>
}>

export type LocalAaOwnerStoreTestOptions = Readonly<{
  pid?: number
  hostname?: string
  instanceId?: string
  isProcessAlive?: (pid: number) => boolean
  beforeReservationWrite?: (generation: number) => void | Promise<void>
  afterReservationWrite?: (reservation: LocalAaOwnerReservationV1) => void | Promise<void>
  afterReleaseWrite?: (release: LocalAaOwnerReleaseV1) => void | Promise<void>
}>

export type AcquireLocalAaOwnerInput = Readonly<{
  projectRoot: string
  key: Uint8Array
  budget: ReadProjectByteBudget
  binding: LocalAaOwnerBinding
  /** @internal */
  testOptions?: LocalAaOwnerStoreTestOptions
}>

export async function acquireLocalAaOwner(
  input: AcquireLocalAaOwnerInput,
): Promise<LocalAaOwnerLease> {
  const alias = LocalAliasSchema.parse(input.binding.alias)
  const binding = Object.freeze({ ...input.binding, alias })
  const test = input.testOptions ?? {}
  const localHostname = test.hostname ?? currentHostname()
  const owner = Object.freeze({
    pid: test.pid ?? process.pid,
    hostname: localHostname,
    instance_id: test.instanceId ?? `sha256:${randomBytes(32).toString("hex")}`,
  })
  const scan = await scanOwners(input, binding, localHostname, test.isProcessAlive ?? processAlive)
  if (scan.active !== undefined) throw localAaFailure("LOCAL_AA_BUSY")
  if (scan.nextGeneration >= LOCAL_AA_LIMITS.maxOwnerGenerations)
    throw localAaFailure("LOCAL_AA_OWNER_EXHAUSTED")

  const generation = scan.nextGeneration
  const reservation = sealLocalAaOwnerReservation(
    {
      schema: "goppi.local_aa_pair_owner_reservation.v1",
      ...binding,
      generation,
      owner,
    },
    input.key,
  )
  await test.beforeReservationWrite?.(generation)
  try {
    await writeAuthenticatedArtifact(
      input.projectRoot,
      reservationPath(alias, generation),
      LocalAaOwnerReservationV1Schema,
      verifyLocalAaOwnerReservation,
      input.key,
      LOCAL_AA_LIMITS.maxControlArtifactBytes,
      reservation,
      input.budget,
    )
  } catch (cause) {
    // A competing immutable winner is busy; no contender state is repaired or removed.
    if (isConflict(cause)) throw localAaFailure("LOCAL_AA_BUSY", cause)
    throw cause
  }
  await test.afterReservationWrite?.(reservation)
  let released = false
  return Object.freeze({
    reservation,
    release: async () => {
      if (released) return
      const release = sealLocalAaOwnerRelease(
        {
          schema: "goppi.local_aa_pair_owner_release.v1",
          ...binding,
          generation,
          owner_instance_id: owner.instance_id,
        },
        input.key,
      )
      await writeAuthenticatedArtifact(
        input.projectRoot,
        releasePath(alias, generation),
        LocalAaOwnerReleaseV1Schema,
        verifyLocalAaOwnerRelease,
        input.key,
        LOCAL_AA_LIMITS.maxControlArtifactBytes,
        release,
        input.budget,
      )
      released = true
      await test.afterReleaseWrite?.(release)
    },
  })
}

type OwnerScan = Readonly<{
  nextGeneration: number
  active?: LocalAaOwnerReservationV1
}>

async function scanOwners(
  input: AcquireLocalAaOwnerInput,
  binding: LocalAaOwnerBinding,
  localHostname: string,
  isProcessAlive: (pid: number) => boolean,
): Promise<OwnerScan> {
  const directory = `.goppi/aa-pairs/${binding.alias}/owners`
  const entries = await readOwnerDirectory(
    input.projectRoot,
    directory,
    LOCAL_AA_LIMITS.maxOwnerScanEntries,
  )
  const names = new Set(entries)
  if (names.size !== entries.length || entries.some((name) => !OWNER_NAME.test(name)))
    throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
  if (entries.length === 0) return { nextGeneration: 0 }

  const generations = entries.map((name) => Number(name.slice(0, 8)))
  const maximum = Math.max(...generations)
  if (maximum >= LOCAL_AA_LIMITS.maxOwnerGenerations)
    throw localAaFailure("LOCAL_AA_HISTORY_INVALID")

  let active: LocalAaOwnerReservationV1 | undefined
  for (let generation = 0; generation <= maximum; generation += 1) {
    const reservedName = ownerName(generation, "reserved")
    const releasedName = ownerName(generation, "released")
    if (!names.has(reservedName)) throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
    const reservation = await readAuthenticatedArtifact(
      input.projectRoot,
      `${directory}/${reservedName}`,
      LocalAaOwnerReservationV1Schema,
      verifyLocalAaOwnerReservation,
      input.key,
      { maxBytes: LOCAL_AA_LIMITS.maxControlArtifactBytes, budget: input.budget },
    )
    if (reservation === undefined || !ownerBindingMatches(reservation, binding, generation))
      throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
    const releaseExpected = names.has(releasedName)
    const release = releaseExpected
      ? await readAuthenticatedArtifact(
          input.projectRoot,
          `${directory}/${releasedName}`,
          LocalAaOwnerReleaseV1Schema,
          verifyLocalAaOwnerRelease,
          input.key,
          { maxBytes: LOCAL_AA_LIMITS.maxControlArtifactBytes, budget: input.budget },
        )
      : undefined
    if (releaseExpected && release === undefined) throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
    if (release !== undefined && !releaseMatches(release, reservation, binding, generation))
      throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
    if (release === undefined) {
      if (reservation.owner.hostname !== localHostname || isProcessAlive(reservation.owner.pid)) {
        if (generation !== maximum) throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
        active = reservation
      }
    }
  }
  return active === undefined
    ? { nextGeneration: maximum + 1 }
    : { nextGeneration: maximum + 1, active }
}

const OWNER_NAME = /^\d{8}-(?:reserved|released)\.json$/

async function readOwnerDirectory(
  projectRoot: string,
  relative: string,
  maximum: number,
): Promise<string[]> {
  let observed: Awaited<ReturnType<typeof resolveOptionalProjectDirectoryWithIdentity>>
  try {
    observed = await resolveOptionalProjectDirectoryWithIdentity(projectRoot, relative)
  } catch (cause) {
    throw localAaFailure("LOCAL_AA_HISTORY_INVALID", cause)
  }
  if (observed === undefined) return []
  try {
    return await readObservedProjectDirectory(observed, relative, async (directory) => {
      const entries: string[] = []
      for await (const entry of directory) {
        entries.push(entry.name)
        if (entries.length > maximum) throw localAaFailure("LOCAL_AA_HISTORY_INVALID")
      }
      return entries
    })
  } catch (cause) {
    if (cause instanceof LocalAaError) throw cause
    throw localAaFailure("LOCAL_AA_HISTORY_INVALID", cause)
  }
}

function ownerName(generation: number, state: "reserved" | "released"): string {
  return `${String(generation).padStart(8, "0")}-${state}.json`
}

function reservationPath(alias: string, generation: number): string {
  return `.goppi/aa-pairs/${alias}/owners/${ownerName(generation, "reserved")}`
}

function releasePath(alias: string, generation: number): string {
  return `.goppi/aa-pairs/${alias}/owners/${ownerName(generation, "released")}`
}

function ownerBindingMatches(
  value: LocalAaOwnerReservationV1,
  binding: LocalAaOwnerBinding,
  generation: number,
): boolean {
  return (
    value.alias === binding.alias &&
    value.aa_run_id === binding.aa_run_id &&
    value.enrollment_digest === binding.enrollment_digest &&
    value.generation === generation &&
    value.arm_order[0] === binding.arm_order[0] &&
    value.arm_order[1] === binding.arm_order[1]
  )
}

function releaseMatches(
  value: LocalAaOwnerReleaseV1,
  reservation: LocalAaOwnerReservationV1,
  binding: LocalAaOwnerBinding,
  generation: number,
): boolean {
  return (
    value.alias === binding.alias &&
    value.aa_run_id === binding.aa_run_id &&
    value.enrollment_digest === binding.enrollment_digest &&
    value.generation === generation &&
    value.owner_instance_id === reservation.owner.instance_id &&
    value.arm_order[0] === binding.arm_order[0] &&
    value.arm_order[1] === binding.arm_order[1]
  )
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (cause) {
    return !(
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      cause.code === "ESRCH"
    )
  }
}

function isConflict(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    (cause.message === "LOCAL_AA_IDENTITY_CONFLICT" || cause.message === "IMMUTABLE_CONFLICT")
  )
}

function localAaFailure(code: LocalAaErrorCode, cause?: unknown): Error {
  return new LocalAaError(code, {}, cause === undefined ? undefined : { cause })
}
