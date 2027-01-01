import { existsSync, renameSync } from "node:fs"
import fsp from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"

const OPERATIONS = ["lstat", "open", "opendir", "realpath", "stat"] as const

/** The callers of a file operation, deeper than the ten frames an error keeps by default. */
function callers(): string {
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 60
  try {
    return new Error("operation").stack ?? ""
  } finally {
    Error.stackTraceLimit = limit
  }
}

export type FolderMove = Readonly<{
  /** Whether the folder went away, and whether it is in its place now. */
  moved: () => boolean
  inPlace: () => boolean
  /** Puts the folder and the file operations back. */
  restore: () => void
}>

/**
 * Moves `folder` away just before the first file operation that `when` picks, and back just before
 * the `span`th operation after it (`Infinity`: it stays away). It forces the order of a move and a
 * lookup without a timer: `node:fs/promises` itself does the move.
 */
export function moveFolderDuring(
  input: Readonly<{
    folder: string
    when: (operation: Readonly<{ path: unknown; stack: () => string }>) => boolean
    span: number
  }>,
): FolderMove {
  const away = `${input.folder}-away`
  const originals = OPERATIONS.map((name) => [name, fsp[name]] as const)
  let moved = false
  let left = 0
  const back = () => {
    if (existsSync(away)) renameSync(away, input.folder)
  }
  for (const [name, original] of originals) {
    const call = original as (...args: unknown[]) => unknown
    Reflect.set(fsp, name, (...args: unknown[]) => {
      if (moved && --left === 0) back()
      if (!moved && input.when({ path: args[0], stack: callers })) {
        moved = true
        left = input.span
        renameSync(input.folder, away)
      }
      return call(...args)
    })
  }
  syncBuiltinESMExports()
  return {
    moved: () => moved,
    inPlace: () => !existsSync(away),
    restore: () => {
      for (const [name, original] of originals) Reflect.set(fsp, name, original)
      syncBuiltinESMExports()
      back()
    },
  }
}
