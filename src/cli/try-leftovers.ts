/**
 * Files in a `goppi try` directory that would stop its next write. The private writers
 * (`src/project/private-filesystem.ts`) reserve every name that starts with `.` and ends in `.tmp`
 * for their temporaries, `.<name>.<pid>.<uuid>.tmp`. They resolve a temporary in either crash
 * shape whose writer no longer runs, so that one is passed over here; beside any other -- one
 * whose writer's process number now belongs to another process, one in another shape, or a
 * reserved name that is not a temporary at all -- every later write refuses. So a rerun that
 * would only stop there is refused up front instead, naming each file. `goppi init example`
 * names the task runner's temporary the same way, under `.goppi/examples/`: one a killed writer
 * left there is named here too, and removing it is what a runner it had already linked needs.
 *
 * The scan runs while this run holds the directory's lock, before any step, so no goppi try is
 * writing beside it. goppi try does not remove what it finds: the name records a process number,
 * not that the process was a goppi try, so none of it is provably goppi try's own.
 */

import { opendir } from "node:fs/promises"
import { join } from "node:path"

import {
  crashLeftoverWriterPid,
  isSelfResolvingCrashLeftover,
} from "../application/assembly/try.js"
import { probeTryProcessState } from "./try-lock.js"
import { TryRefusal } from "./try-refusal.js"

/** A try project holds a few hundred entries; this bounds the walk if it somehow holds more. */
const SCAN_ENTRY_LIMIT = 200_000
const LISTED = 5

type Blocker = Readonly<{
  path: string
  kind: "dead" | "live" | "unknown" | "reserved"
  pid?: number
}>

/** Throws `TRY_CRASH_LEFTOVER` naming every file under `root` that would stop a later write. */
export async function refuseCrashLeftovers(root: string): Promise<void> {
  const blockers: Blocker[] = []
  let visited = 0
  const pending = [root]
  while (pending.length > 0 && visited < SCAN_ENTRY_LIMIT) {
    const directory = pending.pop() as string
    for await (const entry of await opendir(directory)) {
      visited += 1
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        pending.push(path)
        continue
      }
      if (!entry.name.startsWith(".") || !entry.name.endsWith(".tmp")) continue
      const pid = crashLeftoverWriterPid(entry.name)
      if (pid === undefined) blockers.push({ path, kind: "reserved" })
      else if (!(await isSelfResolvingCrashLeftover(path)))
        blockers.push({ path, kind: probeTryProcessState(pid), pid })
    }
  }
  if (blockers.length === 0) return
  blockers.sort((left, right) => left.path.localeCompare(right.path))
  const listed = blockers.slice(0, LISTED)
  const more = blockers.length - listed.length
  const nextAction = blockers.some((blocker) => blocker.kind === "unknown")
    ? "At least one writer's status could not be verified. Keep these files until you can confirm no writer is running; or pass --dir <path> naming a new or empty directory to start over."
    : `Check that no goppi command is running in this directory, remove ${blockers.length === 1 ? "that file" : "those files"}, and run the same goppi try again; or pass --dir <path> naming a new or empty directory to start over.`
  throw new TryRefusal({
    failure_code: "TRY_CRASH_LEFTOVER",
    remediation: `goppi try's next write in this directory would refuse because of ${blockers.length === 1 ? "this file" : `these ${blockers.length} files`}: ${listed.map(describe).join("; ")}${more > 0 ? `; and ${more} more` : ""}. goppi try does not delete files it cannot prove it wrote. ${nextAction}`,
  })
}

function describe(blocker: Blocker): string {
  switch (blocker.kind) {
    case "dead":
      return `${blocker.path} (a temporary whose writer, process ${blocker.pid}, no longer runs: a goppi process killed while writing left it)`
    case "live":
      return `${blocker.path} (a temporary named for process ${blocker.pid}, which is running now: if that is a goppi command, wait for it to finish; if it is not, the number was reused and the file is a killed writer's leftover)`
    case "unknown":
      return `${blocker.path} (a temporary named for process ${blocker.pid}; its writer status could not be verified)`
    case "reserved":
      return `${blocker.path} (a name goppi's writers reserve for their temporaries, and not one of theirs)`
  }
}
