import { z } from "zod"

export const PatchStateSchema = z.enum([
  "proposed",
  "screened",
  "confirmed",
  "indeterminate",
  "rejected",
  "revert_candidate",
])

export type PatchState = z.infer<typeof PatchStateSchema>

export function canTransition(from: PatchState, to: PatchState): boolean {
  switch (from) {
    case "proposed":
      return to === "screened" || to === "indeterminate" || to === "rejected"
    case "screened":
      return to === "confirmed" || to === "indeterminate" || to === "rejected"
    case "confirmed":
      return to === "revert_candidate"
    case "indeterminate":
      return to === "screened" || to === "rejected"
    case "rejected":
      return false
    case "revert_candidate":
      return to === "rejected"
    default:
      return assertNever(from)
  }
}

function assertNever(value: never): never {
  throw new Error(`Unexpected patch state: ${value}`)
}
