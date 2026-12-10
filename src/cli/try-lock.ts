/**
 * The lock a `goppi try` takes in its directory before it decides the claim, and holds until the
 * run ends, so two runs never decide or use one directory at once: the second refuses with
 * `TRY_DIRECTORY_BUSY`. A lock already there is either a `goppi try` still running, which the
 * operator is told to wait for, or one that was killed before it could release it; goppi try does
 * not remove that on its own, because it cannot tell a crashed run's lock from one a second run
 * has just taken.
 */

import type { Stats } from "node:fs"
import { lstat, rm } from "node:fs/promises"
import { join } from "node:path"

import { z } from "zod"
import { readFileAtMost } from "../project/file-descriptors.js"
import { isMissing } from "../project/private-filesystem.js"
import {
  createExclusiveJson,
  type FileIdentity,
  isSameFile,
  openNonBlockingNoFollow,
  STATE_FILE_MAX_BYTES,
} from "./try-files.js"
import { TryRefusal } from "./try-refusal.js"

export const TRY_LOCK = ".goppi-try.lock"

const TryLockSchema = z
  .object({ schema: z.literal("goppi.try_lock.v1"), pid: z.number().int().positive() })
  .strict()

/**
 * Removes the lock this run took. False when it did not: the removal failed, or the path no longer
 * shows this run's lock because the directory holding it was moved away.
 */
export type TryLockRelease = () => Promise<boolean>

/**
 * A lock that is created but not yet written reads as empty. Its writer fills it within
 * microseconds, so an empty or partial lock is read again for this long before it is called one a
 * killed goppi try left behind.
 */
const LOCK_SETTLE_ATTEMPTS = 20
const LOCK_SETTLE_DELAY_MS = 10

/** A lock released between this run's create and its read is taken again, this many times. */
const VANISHED_LOCK_RETRIES = 3

/**
 * Takes the lock exclusively and returns its release. Releasing never fails the run, and removes
 * only the file this call created: a lock that could not be removed is what the next run
 * reports, by its path, as one a goppi try left behind.
 */
export async function acquireTryLock(root: string): Promise<TryLockRelease> {
  const path = join(root, TRY_LOCK)
  for (let attempt = 0; ; attempt += 1) {
    const created = await createExclusiveJson(path, {
      schema: "goppi.try_lock.v1",
      pid: process.pid,
    })
    if (created !== undefined) return releaseOf(path, created)
    const holder = await lockHolder(path)
    if (holder === "missing" && attempt < VANISHED_LOCK_RETRIES) continue
    throw heldLockRefusal(path, holder === "missing" ? undefined : holder)
  }
}

/** A probe failure other than ESRCH/EPERM says nothing about liveness. */
export function probeTryProcessState(pid: number): "live" | "dead" | "unknown" {
  try {
    process.kill(pid, 0)
    return "live"
  } catch (cause) {
    if (cause instanceof Error && "code" in cause) {
      if (cause.code === "ESRCH") return "dead"
      if (cause.code === "EPERM") return "live"
    }
    return "unknown"
  }
}

function releaseOf(path: string, created: FileIdentity): TryLockRelease {
  return async () => {
    const current = await lstat(path).catch(() => undefined)
    if (current === undefined || !isSameFile(current, created)) return false
    return rm(path).then(
      () => true,
      () => false,
    )
  }
}

function heldLockRefusal(path: string, pid: number | undefined): TryRefusal {
  const state = pid === undefined ? undefined : probeTryProcessState(pid)
  if (pid !== undefined && state === "live") {
    return new TryRefusal({
      failure_code: "TRY_DIRECTORY_BUSY",
      remediation: `Another goppi try (process ${pid}) is running in this directory. Wait for it to finish, then run the same goppi try again. If process ${pid} is not a goppi try, remove ${path} and run it again.`,
    })
  }
  if (pid === undefined) {
    // Empty, partial or not a lock at all: nothing shows which process holds it, or whether any
    // still does. A goppi try whose write of it is slow reads the same way for a while.
    return new TryRefusal({
      failure_code: "TRY_LOCK_UNCONFIRMED",
      remediation: `${path} is empty or is not a lock goppi try wrote, so goppi try cannot confirm which process holds this directory or whether it is still running. goppi try does not remove it on its own. Remove that file only if no other goppi try is running in this directory, then run the same goppi try again.`,
    })
  }
  if (state === "unknown") {
    return new TryRefusal({
      failure_code: "TRY_LOCK_UNCONFIRMED",
      remediation: `${path} names process ${pid}, but its process status could not be verified. goppi try keeps the lock and starts no work. Confirm the writer has stopped before removing this file; if uncertain, leave it in place and use --dir <path> for a new empty directory.`,
    })
  }
  return new TryRefusal({
    failure_code: "TRY_LOCK_STALE",
    remediation: `${path} was left by a goppi try (process ${pid}) that is no longer running: it was killed before it could release the directory. goppi try does not remove it on its own. Check that no goppi try is running in this directory, remove that file, and run the same goppi try again.`,
  })
}

/**
 * The process a lock names, `"missing"` when the lock is gone, or undefined for anything that is
 * not a lock goppi try wrote.
 */
async function lockHolder(path: string): Promise<number | "missing" | undefined> {
  for (let attempt = 1; ; attempt += 1) {
    const holder = await readLockHolder(path)
    if (holder !== undefined || attempt === LOCK_SETTLE_ATTEMPTS) return holder
    await new Promise((resolve) => setTimeout(resolve, LOCK_SETTLE_DELAY_MS))
  }
}

async function readLockHolder(path: string): Promise<number | "missing" | undefined> {
  let stats: Stats
  try {
    stats = await lstat(path)
  } catch (cause) {
    return isMissing(cause) ? "missing" : undefined
  }
  if (!stats.isFile() || stats.size > STATE_FILE_MAX_BYTES) return undefined
  try {
    const handle = await openNonBlockingNoFollow(path)
    try {
      const bytes = await readFileAtMost(handle, STATE_FILE_MAX_BYTES)
      return TryLockSchema.parse(JSON.parse(bytes.toString("utf8"))).pid
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}
