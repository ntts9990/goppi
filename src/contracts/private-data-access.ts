import { z } from "zod"

/**
 * Whether the evaluated program could read the private data: the hidden answers and the signing
 * key. The names and meanings are those of `private_data_access` in docs/RSI_GATE_CONTRACT.md. The
 * order is from worst to best, and a comparison shows its worst value.
 */
const FROM_WORST = ["possible", "unknown", "blocked"] as const

export const PrivateDataAccessSchema = z.enum(FROM_WORST)

export type PrivateDataAccess = z.infer<typeof PrivateDataAccessSchema>

/** A record of no evaluated process does not tell, so an empty list is `unknown`. */
export function worstPrivateDataAccess(values: readonly PrivateDataAccess[]): PrivateDataAccess {
  return FROM_WORST.find((value) => values.includes(value)) ?? "unknown"
}

/**
 * Reads the value from the receipt of one evaluated process. It is computed at each reading and
 * never stored, so a record of an earlier Goppi gets the same value.
 *
 * `blocked` holds only for a runner of `goppi cycle` and `goppi aa` on Docker: its container gets
 * one folder of the project, the read-only harness copy. A test of the arguments of
 * `docker create` keeps this true. Do not use this function for the containers of `goppi task`.
 */
export function runnerPrivateDataAccess(receiptSchema: string): PrivateDataAccess {
  if (/^goppi\.native_process_receipt\.v\d+$/.test(receiptSchema)) return "possible"
  return receiptSchema === "goppi.docker_process_receipt.v1" ? "blocked" : "unknown"
}

/** A native run is `possible` also without a receipt: Goppi can lose the receipt of a started process. */
export function runPrivateDataAccess(
  run: Readonly<{
    backend?: string | undefined
    observations: readonly Readonly<{ operation: string; receipt: Readonly<{ schema: string }> }>[]
  }>,
): PrivateDataAccess {
  return worstPrivateDataAccess([
    ...(run.backend === "native" ? (["possible"] as const) : []),
    ...run.observations
      .filter(({ operation }) => operation === "runner")
      .map(({ receipt }) => runnerPrivateDataAccess(receipt.schema)),
  ])
}

const CHECK = "Look for copied private data in the answers before you rely on this result."

/** The one line that each screen shows. A record without the value is read as `unknown`. */
export function privateDataAccessLine(
  access: PrivateDataAccess | undefined,
  run: Readonly<{ command: "cycle" | "aa" | "baseline"; profile?: string | undefined }>,
): string {
  switch (access) {
    case "blocked":
      return "Private data access: blocked. The evaluated program ran in a Docker container. The only project folder that Goppi put there is the read-only harness copy. Goppi did not look for private data in the image, in the harness or on the network that the container can reach."
    case "possible":
      return `Private data access: possible. This run is native, so no system boundary kept the evaluated program from the hidden answers and the signing key. ${nativeAdvice(run)}`
    case "unknown":
    case undefined:
      return `Private data access: unknown. The record does not show whether the evaluated program could read the hidden answers and the signing key. Read this as possible. ${CHECK}`
  }
}

function nativeAdvice(run: Parameters<typeof privateDataAccessLine>[1]): string {
  // Neither Claude Code nor a baseline has a Docker route.
  if (run.profile?.startsWith("claude_code_") === true)
    return `Goppi turned off the tools of Claude Code, but that is not a system boundary. ${CHECK}`
  if (run.command === "baseline") return CHECK
  return run.command === "aa"
    ? "To keep them out of its reach, use a Docker A/A plan."
    : "To keep them out of its reach, use a Docker plan (goppi cycle --docker-plan)."
}
