import { createHash } from "node:crypto"
import { mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { writeImmutableProjectText } from "../../project/immutable-artifacts.js"

const RECORD_DIRECTORY = "goppi-task-output-"

/**
 * Saves the record and returns the path its `Record:` line prints. An account keeps its records in
 * one private directory below the temporary root, each named by the SHA-256 of its bytes: the same
 * result again is the same file, so a repeated command adds nothing and Goppi removes nothing; the
 * system empties its temporary directory. Another user can create that name first. Unless it is
 * this account's own private directory, and the file there holds exactly these bytes, both stay
 * untouched and the record gets a new private directory of its own.
 */
export async function saveTaskOutputRecord(content: string | (() => string)): Promise<string> {
  const current = typeof content === "string" ? () => content : content
  try {
    return await saveSharedRecord(current)
  } catch {
    return saveSeparateRecord(current)
  }
}

async function saveSharedRecord(current: () => string): Promise<string> {
  const root = await realpath(tmpdir())
  // Only one signal changes the final state. Save again before publishing the path if it arrived during I/O.
  for (;;) {
    const saved = current()
    const digest = createHash("sha256").update(saved).digest("hex")
    const name = `${RECORD_DIRECTORY}${process.geteuid?.() ?? "user"}/${digest}.json`
    const path = join(root, name)
    if ((await writeImmutableProjectText(root, name, saved)) === "existing") {
      // A cleaner that goes by age must count from this command, not from the first one.
      const now = new Date()
      await utimes(path, now, now)
    }
    if (current() === saved) return path
  }
}

async function saveSeparateRecord(current: () => string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), RECORD_DIRECTORY))
  try {
    const path = join(directory, "record.json")
    let saved = current()
    await writeFile(path, saved, { encoding: "utf8", mode: 0o600, flag: "wx" })
    // Only one signal changes the final state. Rewrite before publishing the path if it arrived during I/O.
    for (let latest = current(); latest !== saved; latest = current()) {
      saved = latest
      await writeFile(path, saved, { encoding: "utf8", mode: 0o600, flag: "w" })
    }
    return path
  } catch (cause) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    throw cause
  }
}
