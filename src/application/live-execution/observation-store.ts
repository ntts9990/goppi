import { createHmac, timingSafeEqual } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  projectFileExists,
  type ReadProjectByteBudget,
  type ReadProjectFileOptions,
  readProjectFile,
} from "../../project/artifacts.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { isMissing } from "../../project/private-filesystem.js"
import { isSafeDockerAttemptId } from "../../runtime/docker-contracts.js"
import {
  assertRunInventoryScanTime,
  createRunInventoryScanBudget,
  LocalRunInventoryReadLimitError,
  listRunInventoryJsonNames,
  MAX_LOCAL_RUN_INVENTORY_READ_BYTES,
  type RunInventoryScanBudget,
  RunInventoryScanLimitError,
} from "./inventory-file-names.js"
import {
  assertObservedLocalRunInventoryDirectory,
  LocalRunInventoryDirectoryUnavailableError,
  LocalRunInventoryPresenceError,
  readLocalRunInventoryPresenceMarker,
  resolveLocalRunInventoryDirectory,
  resolveObservedLocalRunInventoryDirectory,
  withVerifiedLocalRunInventoryPublication,
} from "./inventory-presence.js"
import {
  type CurrentLocalRunReservation,
  CurrentLocalRunReservationSchema,
  type LocalReceiptObservation,
  LocalReceiptObservationSchema,
  LocalReceiptObservationV1Schema,
  LocalReceiptObservationV2Schema,
} from "./run-store.js"

const EnvelopePayloadV1Schema = z
  .object({
    schema: z.literal("goppi.local_receipt_observation.v1"),
    run_id: DigestSchema,
    observation: LocalReceiptObservationV1Schema,
  })
  .strict()
const EnvelopePayloadV2Schema = EnvelopePayloadV1Schema.extend({
  schema: z.literal("goppi.local_receipt_observation.v2"),
  observation: LocalReceiptObservationV2Schema,
}).strict()
const EnvelopePayloadSchema = z.discriminatedUnion("schema", [
  EnvelopePayloadV1Schema,
  EnvelopePayloadV2Schema,
])
const EnvelopeSchema = z.discriminatedUnion("schema", [
  EnvelopePayloadV1Schema.extend({ authentication_tag: DigestSchema }).strict(),
  EnvelopePayloadV2Schema.extend({ authentication_tag: DigestSchema }).strict(),
])

export const LOCAL_OBSERVATION_MAX_BYTES = 256 * 1024

export async function recordLocalObservation(
  root: string,
  inputReservation: CurrentLocalRunReservation,
  input: LocalReceiptObservation,
  key: Uint8Array,
): Promise<void> {
  const reservation = CurrentLocalRunReservationSchema.parse(inputReservation)
  const runId = reservation.run_id
  const observation = LocalReceiptObservationSchema.parse(input)
  const backend =
    observation.receipt.schema === "goppi.native_process_receipt.v1" ||
    observation.receipt.schema === "goppi.native_process_receipt.v2"
      ? "native"
      : "docker"
  if (reservation.backend !== backend) throw new Error("LOCAL_OBSERVATION_BACKEND_MISMATCH")
  const path = observationPath(runId, observation.receipt.attempt_id, backend)
  const existing = await loadOptional(root, path, runId, key)
  await withVerifiedLocalRunInventoryPublication(
    root,
    reservation,
    key,
    "observations",
    async (parent) => {
      if (existing !== undefined) {
        const {
          usage: oldUsage,
          runner_usage: oldRunnerUsage,
          unknown_cost: oldUnknownCost,
          runner_unknown_cost: oldRunnerUnknownCost,
          ...oldFacts
        } = existing
        const {
          usage: newUsage,
          runner_usage: newRunnerUsage,
          unknown_cost: newUnknownCost,
          runner_unknown_cost: newRunnerUnknownCost,
          ...newFacts
        } = observation
        if (
          canonicalJson(oldFacts) !== canonicalJson(newFacts) ||
          (newUsage !== undefined && canonicalJson(oldUsage ?? null) !== canonicalJson(newUsage)) ||
          (newRunnerUsage !== undefined &&
            canonicalJson(oldRunnerUsage ?? null) !== canonicalJson(newRunnerUsage)) ||
          (newUnknownCost !== undefined &&
            canonicalJson(oldUnknownCost ?? null) !== canonicalJson(newUnknownCost)) ||
          (newRunnerUnknownCost !== undefined &&
            canonicalJson(oldRunnerUnknownCost ?? null) !== canonicalJson(newRunnerUnknownCost))
        ) {
          throw new Error("LOCAL_OBSERVATION_CONFLICT")
        }
        // A replay cannot erase authenticated usage or an unknown-cost lower bound.
        return
      }
      const payload = EnvelopePayloadSchema.parse({
        schema:
          "repeat_index" in observation
            ? "goppi.local_receipt_observation.v2"
            : "goppi.local_receipt_observation.v1",
        run_id: runId,
        observation,
      })
      await writeImmutableProjectJson(
        root,
        path,
        { ...payload, authentication_tag: tag(payload, key) },
        { parent },
      )
    },
  )
}

export async function loadLocalObservations(
  root: string,
  runId: string,
  key: Uint8Array,
  backend: "native" | "docker" = "docker",
  options: Readonly<{
    budget?: ReadProjectByteBudget
    requiredDirectory?: boolean
    maxEntries?: number
    maxMs?: number
    scanBudget?: RunInventoryScanBudget
  }> = {},
): Promise<readonly LocalReceiptObservation[]> {
  const scanBudget =
    options.scanBudget ??
    createRunInventoryScanBudget(
      options.maxEntries,
      options.maxMs,
      "LOCAL_OBSERVATION_READ_LIMIT_INVALID",
    )
  const readBudget = options.budget ?? { remainingBytes: MAX_LOCAL_RUN_INVENTORY_READ_BYTES }
  const directory = observationDirectory(runId, backend)
  const resolvedDirectory = await resolveObservedLocalRunInventoryDirectory(
    root,
    directory,
    options.requiredDirectory,
  )
  if (resolvedDirectory === undefined) return []
  let names: readonly string[]
  try {
    names = await listRunInventoryJsonNames(resolvedDirectory, directory, scanBudget)
  } catch (cause) {
    if (cause instanceof RunInventoryScanLimitError)
      throw new LocalRunInventoryReadLimitError(
        cause.reason === "entry_limit"
          ? "LOCAL_OBSERVATION_ENTRY_LIMIT"
          : "LOCAL_OBSERVATION_TIME_LIMIT",
      )
    if (options.requiredDirectory === true)
      throw new LocalRunInventoryDirectoryUnavailableError({ cause })
    throw cause
  }
  const observations: LocalReceiptObservation[] = []
  for (const name of names) {
    assertRunInventoryScanTime(scanBudget, "LOCAL_OBSERVATION_TIME_LIMIT")
    const attempt = name.slice(0, -5)
    if (!isSafeDockerAttemptId(attempt)) throw new Error("LOCAL_OBSERVATION_IDENTIFIER_INVALID")
    const observation = await loadOptional(root, `${directory}/${name}`, runId, key, {
      maxBytes: LOCAL_OBSERVATION_MAX_BYTES,
      budget: readBudget,
    })
    assertRunInventoryScanTime(scanBudget, "LOCAL_OBSERVATION_TIME_LIMIT")
    if (observation === undefined && options.requiredDirectory === true)
      await resolveLocalRunInventoryDirectory(root, directory, true)
    if (
      observation === undefined ||
      observation.receipt.attempt_id !== attempt ||
      (observation.receipt.schema === "goppi.native_process_receipt.v1" ||
      observation.receipt.schema === "goppi.native_process_receipt.v2"
        ? "native"
        : "docker") !== backend
    )
      throw new Error("LOCAL_OBSERVATION_IDENTITY_MISMATCH")
    observations.push(observation)
  }
  await assertObservedLocalRunInventoryDirectory(resolvedDirectory, directory)
  assertRunInventoryScanTime(scanBudget, "LOCAL_OBSERVATION_TIME_LIMIT")
  return observations
}

/** Authenticates only the observation inventory needed by a local evidence audit. */
export async function loadRequiredLocalObservations(
  root: string,
  inputReservation: CurrentLocalRunReservation,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
  options: Readonly<{ maxEntries?: number; maxMs?: number }> = {},
): Promise<readonly LocalReceiptObservation[]> {
  const reservation = CurrentLocalRunReservationSchema.parse(inputReservation)
  await readLocalRunInventoryPresenceMarker(root, reservation, key, budget)
  try {
    return await loadLocalObservations(root, reservation.run_id, key, reservation.backend, {
      requiredDirectory: true,
      budget,
      ...(options.maxEntries === undefined ? {} : { maxEntries: options.maxEntries }),
      ...(options.maxMs === undefined ? {} : { maxMs: options.maxMs }),
    })
  } catch (cause) {
    if (cause instanceof LocalRunInventoryDirectoryUnavailableError)
      throw new LocalRunInventoryPresenceError({ cause })
    throw cause
  }
}

/** Reads one authenticated observation without enumerating the run inventory. */
export async function readLocalObservation(
  root: string,
  inputReservation: CurrentLocalRunReservation,
  attemptId: string,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
): Promise<LocalReceiptObservation | undefined> {
  const reservation = CurrentLocalRunReservationSchema.parse(inputReservation)
  const directory = observationDirectory(reservation.run_id, reservation.backend)
  const path = observationPath(reservation.run_id, attemptId, reservation.backend)

  await readLocalRunInventoryPresenceMarker(root, reservation, key, budget)
  const observedDirectory = await requireObservationDirectory(root, directory)
  const existed = await projectFileExists(root, path)
  if (!existed) {
    await requireObservationDirectoryIdentity(observedDirectory, directory)
    return undefined
  }
  const observation = await loadOptional(root, path, reservation.run_id, key, {
    maxBytes: LOCAL_OBSERVATION_MAX_BYTES,
    budget,
  })
  await requireObservationDirectoryIdentity(observedDirectory, directory)

  if (observation === undefined) throw new Error("LOCAL_OBSERVATION_IDENTITY_MISMATCH")
  if (
    observation.receipt.attempt_id !== attemptId ||
    (observation.receipt.schema === "goppi.native_process_receipt.v1" ||
    observation.receipt.schema === "goppi.native_process_receipt.v2"
      ? "native"
      : "docker") !== reservation.backend
  )
    throw new Error("LOCAL_OBSERVATION_IDENTITY_MISMATCH")
  return observation
}

async function requireObservationDirectory(
  root: string,
  directory: string,
): Promise<NonNullable<Awaited<ReturnType<typeof resolveObservedLocalRunInventoryDirectory>>>> {
  try {
    const observed = await resolveObservedLocalRunInventoryDirectory(root, directory, true)
    if (observed === undefined) throw new LocalRunInventoryDirectoryUnavailableError()
    return observed
  } catch (cause) {
    if (cause instanceof LocalRunInventoryDirectoryUnavailableError)
      throw new LocalRunInventoryPresenceError({ cause })
    throw cause
  }
}

async function requireObservationDirectoryIdentity(
  observed: NonNullable<Awaited<ReturnType<typeof resolveObservedLocalRunInventoryDirectory>>>,
  directory: string,
): Promise<void> {
  try {
    await assertObservedLocalRunInventoryDirectory(observed, directory)
  } catch (cause) {
    if (cause instanceof LocalRunInventoryDirectoryUnavailableError)
      throw new LocalRunInventoryPresenceError({ cause })
    throw cause
  }
}

async function loadOptional(
  root: string,
  path: string,
  runId: string,
  key: Uint8Array,
  options: ReadProjectFileOptions = {},
): Promise<LocalReceiptObservation | undefined> {
  let envelope: z.infer<typeof EnvelopeSchema>
  try {
    envelope = EnvelopeSchema.parse(JSON.parse(await readProjectFile(root, path, options)))
  } catch (cause) {
    if (isMissing(cause)) return undefined
    throw cause
  }
  const { authentication_tag, ...payload } = envelope
  if (
    payload.run_id !== runId ||
    !timingSafeEqual(
      Buffer.from(authentication_tag.slice(7), "hex"),
      Buffer.from(tag(payload, key).slice(7), "hex"),
    )
  )
    throw new Error("LOCAL_OBSERVATION_AUTHENTICATION_FAILED")
  return envelope.observation
}

function observationDirectory(runId: string, backend: "native" | "docker" = "docker"): string {
  return `.goppi/runs/${DigestSchema.parse(runId).slice(7)}/${backend}-observations`
}
function observationPath(runId: string, attemptId: string, backend: "native" | "docker"): string {
  if (!isSafeDockerAttemptId(attemptId)) throw new Error("LOCAL_OBSERVATION_IDENTIFIER_INVALID")
  return `${observationDirectory(runId, backend)}/${attemptId}.json`
}
function tag(payload: { readonly schema: string }, key: Uint8Array): string {
  const domain =
    payload.schema === "goppi.local_receipt_observation.v2"
      ? "goppi:local-receipt-observation:v2\0"
      : "goppi:local-receipt-observation:v1\0"
  return `sha256:${createHmac("sha256", key).update(domain).update(canonicalJson(payload)).digest("hex")}`
}
