import { lstat } from "node:fs/promises"
import { basename, dirname, isAbsolute, join } from "node:path"
import { shellSingleQuote } from "../project/display-text.js"
import { isMissing } from "../project/private-filesystem.js"
import { removeAbandonedNativeRunDirectories } from "./native-run-directory.js"
import type { NativeAttemptStore } from "./native-store.js"
import { isOfThisBoot, judgeNativeWorkload, sharesNativeWorkloadPaths } from "./native-workload.js"

/** Why Goppi cannot tell whether the program of a run ended. */
type Doubt = "no_record" | "damaged" | "elsewhere"
const REASONS: Readonly<Record<Doubt, string>> = {
  no_record:
    "no record names their programs. Goppi 0.0.6 made no such record. A run also has none when it was killed as it started, or when Goppi could not write it",
  damaged: "the record of their programs is damaged",
  elsewhere:
    "their programs ran in another container or namespace, or this system does not tell about them",
}

/**
 * Removes the run directories below `runRoot` that dead runs of this project left, and records
 * their cleanup. A directory whose program still runs stays. One whose program cannot be judged
 * stays too, and a warning names it. `ownerMayBeAlive` tells whether the Goppi process of an
 * attempt can still be there; it says yes for the attempt of another host.
 */
export async function removeRunsOfDeadOwners(
  store: NativeAttemptStore,
  runRoot: string,
  ownerMayBeAlive: (attemptId: string) => Promise<boolean>,
): Promise<void> {
  const kept = new Map<Doubt, string[]>()
  await removeAbandonedNativeRunDirectories(store, runRoot, async (attemptId) => {
    if (await ownerMayBeAlive(attemptId)) return false
    const state = await workloadState(store, attemptId)
    if (state === "ended" || state === "running") return state === "ended"
    const directory = join(runRoot, store.runDirectoryName(attemptId))
    kept.set(state, [...(kept.get(state) ?? []), directory])
    return false
  })
  for (const attemptId of await store.attemptIds()) {
    try {
      await concludeRemovedRun(store, runRoot, attemptId, ownerMayBeAlive)
    } catch (cause) {
      // The cleanup of one attempt stays pending; it does not stop the others.
      if (!(cause instanceof Error)) throw cause
    }
  }
  for (const [doubt, directories] of kept) warnOfKeptRuns(doubt, directories)
}

async function workloadState(
  store: NativeAttemptStore,
  attemptId: string,
): Promise<"ended" | "running" | Doubt> {
  let workload: Awaited<ReturnType<NativeAttemptStore["readWorkload"]>>
  try {
    workload = await store.readWorkload(attemptId)
  } catch (cause) {
    if (cause instanceof Error) return "damaged"
    throw cause
  }
  if (workload === null) return "no_record"
  // Goppi removed a directory of this name before. What stands there now is not known.
  if (workload === "cleaned") return "damaged"
  const state = judgeNativeWorkload(workload)
  return state === "unknown" ? "elsewhere" : state
}

/**
 * Records the cleanup of a dead run whose directory is gone, which a process that was killed after
 * the removal did not do. The record holds the absolute path, so another TMPDIR does not look like
 * a removal. An attempt whose record does not give that path stays pending.
 */
async function concludeRemovedRun(
  store: NativeAttemptStore,
  runRoot: string,
  attemptId: string,
  ownerMayBeAlive: (attemptId: string) => Promise<boolean>,
): Promise<void> {
  const workload = await store.readWorkload(attemptId)
  if (workload === null) {
    // A process that was killed after it recorded the cleanup can leave a temporary file.
    if ((await store.hasCleanupResidue(attemptId)) && !(await ownerMayBeAlive(attemptId)))
      await store.persistCleanup(attemptId)
    return
  }
  if (await ownerMayBeAlive(attemptId)) return
  if (workload === "cleaned") {
    if (!(await isGone(join(runRoot, store.runDirectoryName(attemptId))))) return
  } else {
    const directory = workload.run_directory
    if (
      !isAbsolute(directory) ||
      basename(directory) !== store.runDirectoryName(attemptId) ||
      !sharesNativeWorkloadPaths(workload) ||
      // After another boot, the record can also be of another computer with the same host name.
      !isOfThisBoot(workload) ||
      judgeNativeWorkload(workload) !== "ended" ||
      // Without its per-user root, the whole file system of the directory can be away.
      (await isGone(dirname(directory))) ||
      !(await isGone(directory))
    )
      return
  }
  await store.persistCleanup(attemptId)
}

async function isGone(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return false
  } catch (cause) {
    if (isMissing(cause)) return true
    throw cause
  }
}

function warnOfKeptRuns(doubt: Doubt, directories: readonly string[]): void {
  // All are named: nobody can list the directory above them.
  process.emitWarning(
    `Goppi was killed during earlier runs, and it kept their directories: ${directories.map(shellSingleQuote).join(", ")}. It cannot tell whether their programs still run, because ${REASONS[doubt]}. When no program of those runs is left, for example after a restart of the computer, you can remove each directory: run chmod -R u+rwX and then rm -rf with its path as it is written here, with the quotation marks. Goppi does not need them.`,
    { type: "Goppi" },
  )
}
