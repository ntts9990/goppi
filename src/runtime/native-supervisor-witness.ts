import { z } from "zod"
import { DigestSchema } from "../contracts/common.js"
import { NativeAttemptIdSchema } from "./native-contracts.js"
import { removeNativeRunDirectory } from "./native-run-directory.js"
import { createNativeAttemptStore } from "./native-store.js"
import type { NativeWorkload } from "./native-workload.js"

const decimalSchema = z.string().regex(/^\d{1,20}$/u)

export const NativeDurableAttemptReferenceSchema = z
  .object({
    project_root: z.string().min(1),
    attempt_id: NativeAttemptIdSchema,
    request_digest: DigestSchema,
    /**
     * The run directory of the attempt, outside the project, with its device and inode numbers.
     * JSON has no 64-bit integers, so they are decimal text.
     */
    run_directory: z
      .object({ path: z.string().min(1), dev: decimalSchema, ino: decimalSchema })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
export type NativeDurableAttemptReference = z.infer<typeof NativeDurableAttemptReferenceSchema>

/**
 * Records the program of an attempt, for a later run that finds its directory after Goppi and this
 * supervisor were killed. Without the record, that run keeps the directory.
 */
export async function persistNativeSupervisorWorkload(
  reference: NativeDurableAttemptReference,
  workload: NativeWorkload,
): Promise<void> {
  const store = await createNativeAttemptStore(reference.project_root)
  await store.persistWorkload(reference.attempt_id, workload)
}

/**
 * Removes the run directory of an attempt whose process group is gone, then records the cleanup in
 * the project. The project can be gone or moved by now; the run directory is removed all the same.
 * A directory that cannot be recognized stays, and then no cleanup is recorded.
 */
export async function persistNativeSupervisorCleanup(
  reference: NativeDurableAttemptReference,
): Promise<void> {
  const { path, dev, ino } = reference.run_directory
  await removeNativeRunDirectory({
    directory: path,
    attemptId: reference.attempt_id,
    identity: { dev: BigInt(dev), ino: BigInt(ino) },
  })
  const store = await createNativeAttemptStore(reference.project_root)
  const snapshot = await store.inspect(reference.attempt_id)
  if (
    snapshot === null ||
    snapshot.reservation.metadata.request_digest !== reference.request_digest
  )
    throw new TypeError("NATIVE_SUPERVISOR_RESERVATION_MISMATCH")
  // This is emitted only after the live supervisor has observed its whole owned group disappear.
  await store.persistCleanup(reference.attempt_id)
}
