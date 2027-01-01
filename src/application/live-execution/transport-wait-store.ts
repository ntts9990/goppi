import { createHmac, timingSafeEqual } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  atomicWriteCanonicalJson,
  ensureIgnoreFile,
  type ReadProjectByteBudget,
  type ReadProjectFileOptions,
  readProjectFile,
  resolveProjectArtifactPath,
} from "../../project/artifacts.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { isMissing, type ParentDirectoryPolicy } from "../../project/private-filesystem.js"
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
  resolveLocalRunInventoryDirectory,
  resolveObservedLocalRunInventoryDirectory,
  withVerifiedLocalRunInventoryPublication,
} from "./inventory-presence.js"
import { type CurrentLocalRunReservation, CurrentLocalRunReservationSchema } from "./run-store.js"
import { type LocalTransportWait, LocalTransportWaitSchema } from "./transport-wait-contracts.js"

const EnvelopePayloadSchema = z
  .object({
    schema: z.literal("goppi.local_transport_wait.v1"),
    run_id: DigestSchema,
    wait: LocalTransportWaitSchema,
  })
  .strict()
const EnvelopeSchema = EnvelopePayloadSchema.extend({
  authentication_tag: DigestSchema,
}).strict()
export const LOCAL_TRANSPORT_WAIT_MAX_BYTES = 4 * 1024 * 1024

export class LocalTransportWaitRecordLimitError extends Error {
  readonly code = "LOCAL_TRANSPORT_WAIT_RECORD_LIMIT"

  constructor() {
    super("LOCAL_TRANSPORT_WAIT_RECORD_LIMIT")
    this.name = "LocalTransportWaitRecordLimitError"
  }
}

/**
 * Writes a connectivity wait as it progresses rather than at the end of the run.
 *
 * A hotspot run is interrupted and resumed; a wait that a crash swallowed is exactly the
 * downtime an auditor would want back. The caller writes after every probe, so what survives a
 * crash or a cancel is the wait up to its latest probe, still marked `waiting`. Each wait is
 * keyed by the transport-failed attempt that triggered it, so a run has at most one wait per
 * attempt. A later snapshot of that same wait replaces a `waiting` record; a replay of an
 * identical record is a no-op; anything else -- a different wait, or a change to one that had
 * already ended -- is a conflict.
 */
export async function recordLocalTransportWait(
  root: string,
  inputReservation: CurrentLocalRunReservation,
  input: LocalTransportWait,
  key: Uint8Array,
): Promise<void> {
  const reservation = CurrentLocalRunReservationSchema.parse(inputReservation)
  await persistLocalTransportWait(root, reservation.run_id, input, key, (write) =>
    withVerifiedLocalRunInventoryPublication(root, reservation, key, "transportWaits", write),
  )
}

/** @internal Shared byte-compatible writer for the live-run and authenticated study owners. */
export async function persistLocalTransportWait(
  root: string,
  runIdInput: string,
  input: LocalTransportWait,
  key: Uint8Array,
  authorizePublication: (write: (parent: ParentDirectoryPolicy) => Promise<void>) => Promise<void>,
): Promise<void> {
  const runId = DigestSchema.parse(runIdInput)
  const wait = LocalTransportWaitSchema.parse(input)
  const path = waitPath(runId, wait.attempt_id)
  const payload = EnvelopePayloadSchema.parse({
    schema: "goppi.local_transport_wait.v1",
    run_id: runId,
    wait,
  })
  const envelope = { ...payload, authentication_tag: tag(payload, key) }
  if (Buffer.byteLength(`${canonicalJson(envelope)}\n`, "utf8") > LOCAL_TRANSPORT_WAIT_MAX_BYTES)
    throw new LocalTransportWaitRecordLimitError()
  const existing = await loadOptional(root, path, runId, key, {
    maxBytes: LOCAL_TRANSPORT_WAIT_MAX_BYTES,
  })
  await authorizePublication(async (parent) => {
    if (existing === undefined) {
      await writeImmutableProjectJson(root, path, envelope, { parent })
      return
    }
    if (canonicalJson(existing) === canonicalJson(wait)) return
    if (!continuesWait(existing, wait)) throw new Error("LOCAL_TRANSPORT_WAIT_CONFLICT")
    const target = await resolveProjectArtifactPath(root, path)
    await ensureIgnoreFile(root, path)
    await atomicWriteCanonicalJson({
      target,
      value: envelope,
      parent,
    })
  })
}

/** A later snapshot of the same unfinished wait: same start, and every earlier probe kept. */
function continuesWait(existing: LocalTransportWait, next: LocalTransportWait): boolean {
  return (
    existing.outcome === "waiting" &&
    existing.started_at === next.started_at &&
    existing.budget_seconds === next.budget_seconds &&
    next.probes.length >= existing.probes.length &&
    existing.probes.every(
      (probe, index) => canonicalJson(probe) === canonicalJson(next.probes[index] ?? null),
    )
  )
}

/** Ordered by the attempt that triggered each wait, which is how the results are keyed. */
export async function loadLocalTransportWaits(
  root: string,
  runId: string,
  key: Uint8Array,
  options: Readonly<{
    maxEntries?: number
    maxBytesPerRecord?: number
    budget?: ReadProjectByteBudget
    requiredDirectory?: boolean
    maxMs?: number
    scanBudget?: RunInventoryScanBudget
  }> = {},
): Promise<readonly LocalTransportWait[]> {
  if (
    options.maxBytesPerRecord !== undefined &&
    (!Number.isSafeInteger(options.maxBytesPerRecord) || options.maxBytesPerRecord < 1)
  )
    throw new TypeError("LOCAL_TRANSPORT_WAIT_READ_LIMIT_INVALID")
  const scanBudget =
    options.scanBudget ??
    createRunInventoryScanBudget(
      options.maxEntries,
      options.maxMs,
      "LOCAL_TRANSPORT_WAIT_READ_LIMIT_INVALID",
    )
  const readBudget = options.budget ?? { remainingBytes: MAX_LOCAL_RUN_INVENTORY_READ_BYTES }
  const directory = waitDirectory(runId)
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
          ? "LOCAL_TRANSPORT_WAIT_ENTRY_LIMIT"
          : "LOCAL_TRANSPORT_WAIT_TIME_LIMIT",
      )
    if (options.requiredDirectory === true)
      throw new LocalRunInventoryDirectoryUnavailableError({ cause })
    throw cause
  }
  const waits: LocalTransportWait[] = []
  for (const name of names) {
    assertRunInventoryScanTime(scanBudget, "LOCAL_TRANSPORT_WAIT_TIME_LIMIT")
    const attempt = name.slice(0, -5)
    if (!isSafeDockerAttemptId(attempt)) throw new Error("LOCAL_TRANSPORT_WAIT_IDENTIFIER_INVALID")
    const wait = await loadOptional(root, `${directory}/${name}`, runId, key, {
      maxBytes: options.maxBytesPerRecord ?? LOCAL_TRANSPORT_WAIT_MAX_BYTES,
      budget: readBudget,
    })
    assertRunInventoryScanTime(scanBudget, "LOCAL_TRANSPORT_WAIT_TIME_LIMIT")
    if (wait === undefined && options.requiredDirectory === true)
      await resolveLocalRunInventoryDirectory(root, directory, true)
    if (wait === undefined || wait.attempt_id !== attempt)
      throw new Error("LOCAL_TRANSPORT_WAIT_IDENTITY_MISMATCH")
    waits.push(wait)
  }
  await assertObservedLocalRunInventoryDirectory(resolvedDirectory, directory)
  assertRunInventoryScanTime(scanBudget, "LOCAL_TRANSPORT_WAIT_TIME_LIMIT")
  return waits
}

async function loadOptional(
  root: string,
  path: string,
  runId: string,
  key: Uint8Array,
  options: ReadProjectFileOptions = {},
): Promise<LocalTransportWait | undefined> {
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
    throw new Error("LOCAL_TRANSPORT_WAIT_AUTHENTICATION_FAILED")
  return envelope.wait
}

function waitDirectory(runId: string): string {
  return `.goppi/runs/${DigestSchema.parse(runId).slice(7)}/transport-waits`
}

function waitPath(runId: string, attemptId: string): string {
  if (!isSafeDockerAttemptId(attemptId)) throw new Error("LOCAL_TRANSPORT_WAIT_IDENTIFIER_INVALID")
  return `${waitDirectory(runId)}/${attemptId}.json`
}

function tag(payload: { readonly schema: string }, key: Uint8Array): string {
  return `sha256:${createHmac("sha256", key)
    .update("goppi:local-transport-wait:v1\0")
    .update(canonicalJson(payload))
    .digest("hex")}`
}
