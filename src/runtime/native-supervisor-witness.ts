import { rm } from "node:fs/promises"
import { z } from "zod"
import { DigestSchema } from "../contracts/common.js"
import { resolveProjectArtifactPath } from "../project/artifacts.js"
import { NativeAttemptIdSchema } from "./native-contracts.js"
import { createNativeAttemptStore } from "./native-store.js"

export const NativeDurableAttemptReferenceSchema = z
  .object({
    project_root: z.string().min(1),
    attempt_id: NativeAttemptIdSchema,
    request_digest: DigestSchema,
  })
  .strict()
  .readonly()
export type NativeDurableAttemptReference = z.infer<typeof NativeDurableAttemptReferenceSchema>
export async function persistNativeSupervisorCleanup(
  reference: NativeDurableAttemptReference,
): Promise<void> {
  const store = await createNativeAttemptStore(reference.project_root)
  const snapshot = await store.inspect(reference.attempt_id)
  if (
    snapshot === null ||
    snapshot.reservation.metadata.request_digest !== reference.request_digest
  )
    throw new TypeError("NATIVE_SUPERVISOR_RESERVATION_MISMATCH")
  for (const leaf of ["work", "home", "tmp"]) {
    const path = await resolveProjectArtifactPath(
      store.root,
      `.goppi/native-attempts/${reference.attempt_id}/${leaf}`,
    )
    await rm(path, { recursive: true, force: true })
  }
  // This is emitted only after the live supervisor has observed its whole owned group disappear.
  await store.persistCleanup(reference.attempt_id)
}
