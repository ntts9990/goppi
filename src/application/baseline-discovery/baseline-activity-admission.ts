import { randomUUID } from "node:crypto"
import { hostname } from "node:os"

import type { ReadProjectByteBudget } from "../../project/artifacts.js"
import {
  BASELINE_ACTIVITY_LIMITS,
  type BaselineActivityAttestation,
  type BaselineActivityOperation,
  type BaselineActivityReconciliationResult,
  type BaselineActivityRelease,
  type BaselineActivityReservation,
  sealBaselineActivityRelease,
  sealBaselineActivityReservation,
} from "./baseline-activity-contracts.js"
import { createBaselineActivityStore } from "./baseline-activity-store.js"
import { BaselineDiscoveryError } from "./errors.js"

export type BaselineActivityTestHooks = Readonly<{
  pid?: number
  hostname?: string
  instanceId?: string
  isProcessAlive?: (pid: number) => boolean
  afterReservation?: (reservation: BaselineActivityReservation) => void | Promise<void>
  beforeRelease?: (release: BaselineActivityRelease) => void | Promise<void>
}>

export type BaselineActivityLease = Readonly<{
  reservation: BaselineActivityReservation
  release(input: {
    basis: BaselineActivityRelease["release_basis"]
    closureDigest: string
    attestationDigest?: string
  }): Promise<BaselineActivityRelease>
}>

type BaselineActivityHistoryWitness = Readonly<{
  preparation_digest: string
  input_binding_digest?: string
}>

/** Returns authenticated preparation bindings retained in append-only sibling activity history. */
export async function readBaselineActivityHistory(input: {
  projectRoot: string
  alias: string
  key: Uint8Array
  budget: ReadProjectByteBudget
}): Promise<readonly BaselineActivityHistoryWitness[]> {
  const store = createBaselineActivityStore(input)
  const ownerNames = await store.listOwnerNames()
  const ownerGenerations = new Set(ownerNames.map((name) => Number(name.slice(0, 8))))
  const witnesses: BaselineActivityHistoryWitness[] = []
  if (ownerNames.length > 0) {
    const firstName = ownerNames[0]
    if (firstName === undefined)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    const generation = Number(firstName.slice(0, 8))
    const reservation = await store.readReservation(generation)
    if (
      reservation === undefined ||
      reservation.alias !== input.alias ||
      reservation.generation !== generation
    )
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    await scanBaselineActivity({
      ...input,
      preparationDigest: reservation.preparation_digest,
      inputBindingDigest: reservation.input_binding_digest,
    })
    witnesses.push({
      preparation_digest: reservation.preparation_digest,
      input_binding_digest: reservation.input_binding_digest,
    })
  }

  const reconciliations = await store.readReconciliationHistory()
  const grouped = new Map<
    string,
    {
      admissionGeneration: number
      attestationGeneration: number
      attestation?: BaselineActivityAttestation
      result?: BaselineActivityReconciliationResult
    }
  >()
  for (const entry of reconciliations) {
    const value = entry.attestation ?? entry.result
    if (value === undefined) throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    const attestationGeneration =
      entry.attestation?.attestation_generation ?? entry.result?.attestation_generation
    if (attestationGeneration === undefined || value.preparation_digest === undefined)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    const key = `${entry.admissionGeneration}:${attestationGeneration}`
    const existing = grouped.get(key) ?? {
      admissionGeneration: entry.admissionGeneration,
      attestationGeneration,
    }
    if (entry.attestation !== undefined) existing.attestation = entry.attestation
    if (entry.result !== undefined) existing.result = entry.result
    grouped.set(key, existing)
  }
  for (const {
    admissionGeneration,
    attestationGeneration,
    attestation,
    result,
  } of grouped.values()) {
    if (attestation === undefined)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    if (
      attestation.run_alias !== input.alias ||
      attestation.admission_generation !== admissionGeneration ||
      attestation.attestation_generation !== attestationGeneration ||
      (result !== undefined &&
        (result.alias !== input.alias ||
          result.admission_generation !== admissionGeneration ||
          result.attestation_generation !== attestationGeneration ||
          result.preparation_digest !== attestation.preparation_digest ||
          result.operation !== attestation.operation ||
          result.suite_id !== attestation.suite_id ||
          result.admission_reservation_digest !== attestation.admission_reservation_digest ||
          result.attestation_digest !== attestation.content_digest ||
          result.activity_state_digest !== attestation.activity_state_digest ||
          result.reconciliation_target_digest !== attestation.reconciliation_target_digest))
    )
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    if (ownerNames.length > 0) {
      if (!ownerGenerations.has(admissionGeneration))
        throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
      const reservation = await store.readReservation(admissionGeneration)
      if (
        reservation === undefined ||
        reservation.alias !== input.alias ||
        reservation.generation !== admissionGeneration ||
        reservation.content_digest !== attestation.admission_reservation_digest ||
        reservation.preparation_digest !== attestation.preparation_digest ||
        reservation.operation !== attestation.operation ||
        reservation.suite_id !== attestation.suite_id ||
        reservation.intent_digest !== attestation.intent_digest
      )
        throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
      const release = await store.readRelease(admissionGeneration)
      if (
        release !== undefined &&
        (release.alias !== input.alias ||
          release.generation !== admissionGeneration ||
          release.preparation_digest !== attestation.preparation_digest ||
          release.operation !== attestation.operation ||
          release.reservation_digest !== reservation.content_digest ||
          (release.attestation_digest !== null &&
            release.attestation_digest !== attestation.content_digest))
      )
        throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    }
    witnesses.push({ preparation_digest: attestation.preparation_digest })
  }
  return Object.freeze(witnesses)
}

export async function acquireBaselineActivity(input: {
  projectRoot: string
  alias: string
  key: Uint8Array
  budget: ReadProjectByteBudget
  preparationDigest: string
  inputBindingDigest: string
  operation: BaselineActivityOperation
  suiteId?: string
  intentDigest?: string
  attemptIds?: readonly string[]
  testHooks?: BaselineActivityTestHooks
}): Promise<BaselineActivityLease> {
  const store = createBaselineActivityStore(input)
  const scan = await scanBaselineActivity({
    ...input,
    ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
  })
  if (scan.active !== undefined) throw new BaselineDiscoveryError("BASELINE_DISCOVERY_BUSY")
  if (scan.nextGeneration >= BASELINE_ACTIVITY_LIMITS.maxAdmissionGenerations)
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
  const owner = {
    pid: input.testHooks?.pid ?? process.pid,
    hostname: input.testHooks?.hostname ?? hostname(),
    instance_id: input.testHooks?.instanceId ?? randomUUID(),
  }
  const reservation = sealBaselineActivityReservation(
    {
      schema: "goppi.baseline_activity_reservation.v1",
      alias: input.alias,
      preparation_digest: input.preparationDigest,
      input_binding_digest: input.inputBindingDigest,
      operation: input.operation,
      suite_id: input.suiteId ?? null,
      intent_digest: input.intentDigest ?? null,
      attempt_ids: input.attemptIds ?? [],
      generation: scan.nextGeneration,
      owner,
    },
    input.key,
  )
  try {
    await store.writeReservation(reservation)
  } catch (cause) {
    throw new BaselineDiscoveryError("BASELINE_DISCOVERY_BUSY", { cause })
  }
  await input.testHooks?.afterReservation?.(reservation)
  let released: BaselineActivityRelease | undefined
  return Object.freeze({
    reservation,
    release: async ({ basis, closureDigest, attestationDigest }) => {
      if (released !== undefined) return released
      const value = sealBaselineActivityRelease(
        {
          schema: "goppi.baseline_activity_release.v1",
          alias: input.alias,
          preparation_digest: input.preparationDigest,
          operation: input.operation,
          generation: reservation.generation,
          reservation_digest: reservation.content_digest,
          owner_instance_id: reservation.owner.instance_id,
          release_basis: basis,
          closure_digest: closureDigest,
          attestation_digest: attestationDigest ?? null,
        },
        input.key,
      )
      await input.testHooks?.beforeRelease?.(value)
      await store.writeRelease(value)
      released = value
      return value
    },
  })
}

export async function scanBaselineActivity(input: {
  projectRoot: string
  alias: string
  key: Uint8Array
  budget: ReadProjectByteBudget
  preparationDigest: string
  inputBindingDigest: string
  testHooks?: Pick<BaselineActivityTestHooks, "hostname" | "isProcessAlive">
}): Promise<{
  nextGeneration: number
  active?: BaselineActivityReservation
  activeOwnerStatus?: "same_host_live" | "same_host_not_live" | "foreign_or_unknown"
  releases: readonly BaselineActivityRelease[]
}> {
  const store = createBaselineActivityStore(input)
  const names = await store.listOwnerNames()
  if (names.length === 0) return { nextGeneration: 0, releases: Object.freeze([]) }
  const generations = names.map((name) => Number(name.slice(0, 8)))
  const max = Math.max(...generations)
  const localHost = input.testHooks?.hostname ?? hostname()
  const alive = input.testHooks?.isProcessAlive ?? processAlive
  const releases: BaselineActivityRelease[] = []
  let active: BaselineActivityReservation | undefined
  let activeOwnerStatus: "same_host_live" | "same_host_not_live" | "foreign_or_unknown" | undefined
  const nameSet = new Set(names)
  for (let generation = 0; generation <= max; generation += 1) {
    const prefix = String(generation).padStart(8, "0")
    if (!nameSet.has(`${prefix}-reserved.json`))
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    const reservation = await store.readReservation(generation)
    if (
      reservation === undefined ||
      reservation.alias !== input.alias ||
      reservation.preparation_digest !== input.preparationDigest ||
      reservation.input_binding_digest !== input.inputBindingDigest
    )
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    const releasedName = `${prefix}-released.json`
    if (nameSet.has(releasedName)) {
      const release = await store.readRelease(generation)
      if (
        release === undefined ||
        release.alias !== reservation.alias ||
        release.preparation_digest !== reservation.preparation_digest ||
        release.operation !== reservation.operation ||
        release.generation !== generation ||
        release.reservation_digest !== reservation.content_digest ||
        release.owner_instance_id !== reservation.owner.instance_id
      )
        throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
      releases.push(release)
      continue
    }
    if (generation !== max || active !== undefined)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    active = reservation
    activeOwnerStatus =
      reservation.owner.hostname !== localHost
        ? "foreign_or_unknown"
        : alive(reservation.owner.pid)
          ? "same_host_live"
          : "same_host_not_live"
  }
  return {
    nextGeneration: max + 1,
    ...(active === undefined || activeOwnerStatus === undefined
      ? {}
      : { active, activeOwnerStatus }),
    releases: Object.freeze(releases),
  }
}

export async function finalizeBaselineActivity(input: {
  projectRoot: string
  alias: string
  key: Uint8Array
  budget: ReadProjectByteBudget
  reservation: BaselineActivityReservation
  basis: BaselineActivityRelease["release_basis"]
  closureDigest: string
  attestationDigest?: string
}): Promise<BaselineActivityRelease> {
  const store = createBaselineActivityStore(input)
  const existing = await store.readRelease(input.reservation.generation)
  const value = sealBaselineActivityRelease(
    {
      schema: "goppi.baseline_activity_release.v1",
      alias: input.alias,
      preparation_digest: input.reservation.preparation_digest,
      operation: input.reservation.operation,
      generation: input.reservation.generation,
      reservation_digest: input.reservation.content_digest,
      owner_instance_id: input.reservation.owner.instance_id,
      release_basis: input.basis,
      closure_digest: input.closureDigest,
      attestation_digest: input.attestationDigest ?? null,
    },
    input.key,
  )
  if (existing !== undefined) {
    if (existing.content_digest !== value.content_digest)
      throw new BaselineDiscoveryError("BASELINE_DISCOVERY_ARTIFACT_INVALID")
    return existing
  }
  await store.writeRelease(value)
  return value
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
