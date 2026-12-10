import { z } from "zod"

export const LocalTransportWaitSchema = z
  .object({
    schema: z.literal("goppi.transport_wait.v1"),
    /** The transport-failed attempt this wait followed. */
    attempt_id: z.string().min(1),
    started_at: z.string().min(1),
    /** When the wait ended, or, for a `waiting` record, when its latest probe was taken. */
    ended_at: z.string().min(1),
    /** A sealed `waiting` record was interrupted before its next probe. */
    outcome: z.enum(["waiting", "connected", "budget_exhausted"]),
    budget_seconds: z.number().int().nonnegative(),
    /** Wall-clock seconds, probe time included, not a sum of sleeps. */
    waited_seconds: z.number().int().nonnegative(),
    probes: z
      .array(
        z
          .object({
            delay_seconds: z.number().int().nonnegative(),
            connected: z.boolean(),
            observed_at: z.string().min(1),
          })
          .strict()
          .readonly(),
      )
      .min(1)
      .readonly(),
  })
  .strict()
  .readonly()

export type LocalTransportWait = z.infer<typeof LocalTransportWaitSchema>

/** Every wait names one distinct attempt from the caller-derived eligible attempt set. */
export function validateTransportWaitBindings(
  waits: readonly LocalTransportWait[],
  eligibleAttemptIds: ReadonlySet<string>,
  context: z.RefinementCtx,
): void {
  if (waits.length === 0) return
  const waited = waits.map((wait) => wait.attempt_id)
  if (
    new Set(waited).size !== waited.length ||
    waited.length > eligibleAttemptIds.size ||
    waited.some((attemptId) => !eligibleAttemptIds.has(attemptId))
  )
    context.addIssue({
      code: "custom",
      message:
        "a transport wait must follow a recorded transport failure or provider outage, at most once",
      path: ["transport_waits"],
    })
}
