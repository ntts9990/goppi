import { z } from "zod"

/** A durable patch lifecycle state, excluding transient evaluation conclusions. */
export const PatchLifecycleStateSchema = z.enum(["proposed", "screened", "confirmed", "rejected"])

export type PatchLifecycleState = z.infer<typeof PatchLifecycleStateSchema>
