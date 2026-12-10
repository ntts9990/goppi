import { readObservedProjectDirectory } from "../../project/artifacts.js"
import type { PrivateEntryIdentity } from "../../project/private-filesystem.js"

export const MAX_LOCAL_RUN_INVENTORY_ENTRIES = 50_000
export const MAX_LOCAL_RUN_INVENTORY_SCAN_MS = 30_000
export const MAX_LOCAL_RUN_INVENTORY_READ_BYTES = 64 * 1024 * 1024

export type RunInventoryScanBudget = {
  remainingEntries: number
  deadline: number
}

export class RunInventoryScanLimitError extends Error {
  constructor(readonly reason: "entry_limit" | "time_limit") {
    super(`LOCAL_RUN_INVENTORY_${reason.toUpperCase()}`)
    this.name = "RunInventoryScanLimitError"
  }
}

type LocalRunInventoryReadLimitCode =
  | "LOCAL_OBSERVATION_ENTRY_LIMIT"
  | "LOCAL_OBSERVATION_TIME_LIMIT"
  | "LOCAL_RESUME_REPLAY_ENTRY_LIMIT"
  | "LOCAL_RESUME_REPLAY_TIME_LIMIT"
  | "LOCAL_TRANSPORT_WAIT_ENTRY_LIMIT"
  | "LOCAL_TRANSPORT_WAIT_TIME_LIMIT"
  | "LOCAL_RUN_INVENTORY_BYTE_LIMIT"
  | "LOCAL_RUN_INVENTORY_RECORD_TOO_LARGE"

export class LocalRunInventoryReadLimitError extends Error {
  constructor(
    readonly code: LocalRunInventoryReadLimitCode,
    options: ErrorOptions = {},
  ) {
    super(code, options)
    this.name = "LocalRunInventoryReadLimitError"
  }
}

export function createRunInventoryScanBudget(
  maxEntries = MAX_LOCAL_RUN_INVENTORY_ENTRIES,
  maxMs = MAX_LOCAL_RUN_INVENTORY_SCAN_MS,
  invalidCode = "LOCAL_RUN_INVENTORY_READ_LIMIT_INVALID",
): RunInventoryScanBudget {
  if (
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 1 ||
    !Number.isSafeInteger(maxMs) ||
    maxMs < 1
  )
    throw new TypeError(invalidCode)
  return { remainingEntries: maxEntries, deadline: performance.now() + maxMs }
}

export function assertRunInventoryScanTime(
  budget: RunInventoryScanBudget,
  errorCode?: LocalRunInventoryReadLimitCode,
): void {
  if (performance.now() <= budget.deadline) return
  if (errorCode !== undefined) throw new LocalRunInventoryReadLimitError(errorCode)
  throw new RunInventoryScanLimitError("time_limit")
}

/** Count every entry before filtering; the same budget can span all run inventories. */
export async function listRunInventoryJsonNames(
  observation: Readonly<{ path: string; identity: PrivateEntryIdentity }>,
  artifact: string,
  budget: RunInventoryScanBudget,
): Promise<readonly string[]> {
  const names: string[] = []
  assertRunInventoryScanTime(budget)
  const listed = await readObservedProjectDirectory(observation, artifact, async (entries) => {
    for await (const entry of entries) {
      assertRunInventoryScanTime(budget)
      budget.remainingEntries -= 1
      if (budget.remainingEntries < 0) throw new RunInventoryScanLimitError("entry_limit")
      if (entry.name.endsWith(".json")) names.push(entry.name)
    }
    assertRunInventoryScanTime(budget)
    names.sort()
    assertRunInventoryScanTime(budget)
    return names
  })
  assertRunInventoryScanTime(budget)
  return listed
}
