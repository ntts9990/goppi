/** The largest stdout chunk-arrival index stored by a Pi candidate output record. */
export const TASK_WORLD_PI_STDOUT_ARRIVALS_MAX = 65_536

const UNIX_NANO = /^(?:0|[1-9][0-9]{0,19})$/u

/** When stdout arrived: each chunk's cumulative end offset and observed Unix nanoseconds. */
export type TaskWorldPiStdoutArrivals = Readonly<{
  stdout_arrivals: readonly (readonly [end: number, observedAtUnixNano: string])[]
  /** `truncated` means more chunks arrived than the index keeps. */
  arrivals: "complete" | "truncated"
}>

/**
 * The one pure validation of a stdout arrival index. When `stdoutBytes` is supplied, a complete
 * index ends exactly at the stream and a truncated full index ends before it. `maxOffset` keeps a
 * stored index within the output cap even when the output bytes were withheld.
 */
export function validatedTaskWorldPiStdoutArrivals(
  entries: unknown,
  arrivals: unknown,
  input: Readonly<{ maxOffset: number; stdoutBytes?: number }>,
): TaskWorldPiStdoutArrivals | null {
  const state = arrivals === "complete" || arrivals === "truncated" ? arrivals : null
  if (
    state === null ||
    !Number.isSafeInteger(input.maxOffset) ||
    input.maxOffset < 0 ||
    !Array.isArray(entries) ||
    entries.length > TASK_WORLD_PI_STDOUT_ARRIVALS_MAX ||
    (state === "truncated" && entries.length !== TASK_WORLD_PI_STDOUT_ARRIVALS_MAX)
  )
    return null
  let end = 0
  let observedAt = -1n
  for (const entry of entries as unknown[]) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== "number" ||
      !Number.isSafeInteger(entry[0]) ||
      entry[0] <= end ||
      entry[0] > input.maxOffset ||
      typeof entry[1] !== "string" ||
      !UNIX_NANO.test(entry[1]) ||
      BigInt(entry[1]) < observedAt
    )
      return null
    end = entry[0]
    observedAt = BigInt(entry[1])
  }
  if (
    input.stdoutBytes !== undefined &&
    (input.stdoutBytes > input.maxOffset ||
      (state === "complete" ? end !== input.stdoutBytes : end >= input.stdoutBytes))
  )
    return null
  return {
    stdout_arrivals: entries as TaskWorldPiStdoutArrivals["stdout_arrivals"],
    arrivals: state,
  }
}
