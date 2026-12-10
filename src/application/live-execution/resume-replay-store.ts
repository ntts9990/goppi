import { createHmac, timingSafeEqual } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { DigestSchema } from "../../contracts/common.js"
import { type ReadProjectByteBudget, readProjectFile } from "../../project/artifacts.js"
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
  resolveLocalRunInventoryDirectory,
  resolveObservedLocalRunInventoryDirectory,
  withVerifiedLocalRunInventoryPublication,
} from "./inventory-presence.js"
import { type CurrentLocalRunReservation, CurrentLocalRunReservationSchema } from "./run-store.js"

const RESUME_REPLAY_MAX_BYTES = 64 * 1024

const EnvelopePayloadSchema = z
  .object({
    schema: z.literal("goppi.local_resume_replay.v1"),
    run_id: DigestSchema,
    attempt_id: z.string().refine(isSafeDockerAttemptId, "invalid resume replay attempt id"),
  })
  .strict()
const EnvelopeSchema = EnvelopePayloadSchema.extend({
  authentication_tag: DigestSchema,
}).strict()

/**
 * Records that a resumed run decided a stored runner attempt's unit as `infra` missing because
 * its answer was not stored.
 *
 * It is written as it happens, not held in memory, because a resumed run can itself be
 * interrupted after it has sealed the stage that paid this cost; the next resume reuses that
 * stage and would otherwise never learn it. One record per attempt, and a replay of the same
 * record is a no-op.
 */
export async function recordLocalResumeReplay(
  root: string,
  inputReservation: CurrentLocalRunReservation,
  attemptId: string,
  key: Uint8Array,
): Promise<void> {
  const reservation = CurrentLocalRunReservationSchema.parse(inputReservation)
  const runId = reservation.run_id
  const path = replayPath(runId, attemptId)
  const payload = EnvelopePayloadSchema.parse({
    schema: "goppi.local_resume_replay.v1",
    run_id: runId,
    attempt_id: attemptId,
  })
  const envelope = {
    ...payload,
    authentication_tag: tag(payload, key),
  }
  if (Buffer.byteLength(`${canonicalJson(envelope)}\n`, "utf8") > RESUME_REPLAY_MAX_BYTES)
    throw new Error("LOCAL_RESUME_REPLAY_LIMIT_EXCEEDED")
  await withVerifiedLocalRunInventoryPublication(
    root,
    reservation,
    key,
    "resumeReplays",
    async (parent) => {
      await writeImmutableProjectJson(root, path, envelope, { parent })
    },
  )
}

/** The recorded attempt ids, sorted; empty for a run that was never resumed at a cost. */
export async function loadLocalResumeReplays(
  root: string,
  runId: string,
  key: Uint8Array,
  options: Readonly<{
    budget?: ReadProjectByteBudget
    requiredDirectory?: boolean
    maxEntries?: number
    maxMs?: number
    scanBudget?: RunInventoryScanBudget
  }> = {},
): Promise<readonly string[]> {
  const scanBudget =
    options.scanBudget ??
    createRunInventoryScanBudget(
      options.maxEntries,
      options.maxMs,
      "LOCAL_RESUME_REPLAY_READ_LIMIT_INVALID",
    )
  const readBudget = options.budget ?? { remainingBytes: MAX_LOCAL_RUN_INVENTORY_READ_BYTES }
  const directory = replayDirectory(runId)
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
          ? "LOCAL_RESUME_REPLAY_ENTRY_LIMIT"
          : "LOCAL_RESUME_REPLAY_TIME_LIMIT",
      )
    if (options.requiredDirectory === true)
      throw new LocalRunInventoryDirectoryUnavailableError({ cause })
    throw cause
  }
  const attempts: string[] = []
  for (const name of names) {
    assertRunInventoryScanTime(scanBudget, "LOCAL_RESUME_REPLAY_TIME_LIMIT")
    const attempt = name.slice(0, -5)
    if (!isSafeDockerAttemptId(attempt)) throw new Error("LOCAL_RESUME_REPLAY_IDENTIFIER_INVALID")
    let text: string
    try {
      text = await readProjectFile(root, `${directory}/${name}`, {
        maxBytes: RESUME_REPLAY_MAX_BYTES,
        budget: readBudget,
      })
    } catch (cause) {
      if (isMissing(cause) && options.requiredDirectory === true)
        await resolveLocalRunInventoryDirectory(root, directory, true)
      throw cause
    }
    assertRunInventoryScanTime(scanBudget, "LOCAL_RESUME_REPLAY_TIME_LIMIT")
    const envelope = EnvelopeSchema.parse(JSON.parse(text))
    const { authentication_tag, ...payload } = envelope
    if (
      payload.run_id !== runId ||
      payload.attempt_id !== attempt ||
      !timingSafeEqual(
        Buffer.from(authentication_tag.slice(7), "hex"),
        Buffer.from(tag(payload, key).slice(7), "hex"),
      )
    )
      throw new Error("LOCAL_RESUME_REPLAY_AUTHENTICATION_FAILED")
    assertRunInventoryScanTime(scanBudget, "LOCAL_RESUME_REPLAY_TIME_LIMIT")
    attempts.push(attempt)
  }
  await assertObservedLocalRunInventoryDirectory(resolvedDirectory, directory)
  assertRunInventoryScanTime(scanBudget, "LOCAL_RESUME_REPLAY_TIME_LIMIT")
  return attempts
}

function replayDirectory(runId: string): string {
  return `.goppi/runs/${DigestSchema.parse(runId).slice(7)}/resume-replays`
}

function replayPath(runId: string, attemptId: string): string {
  if (!isSafeDockerAttemptId(attemptId)) throw new Error("LOCAL_RESUME_REPLAY_IDENTIFIER_INVALID")
  return `${replayDirectory(runId)}/${attemptId}.json`
}

function tag(payload: { readonly schema: string }, key: Uint8Array): string {
  return `sha256:${createHmac("sha256", key)
    .update("goppi:local-resume-replay:v1\0")
    .update(canonicalJson(payload))
    .digest("hex")}`
}
