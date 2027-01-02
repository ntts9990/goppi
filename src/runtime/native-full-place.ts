/** Whether an error, or one that caused it, says that a file system or a quota has no space left. */
export function isNoSpace(cause: unknown): boolean {
  for (let at = cause, depth = 0; at instanceof Error && depth < 8; at = at.cause, depth += 1)
    if ("code" in at && (at.code === "ENOSPC" || at.code === "EDQUOT")) return true
  return false
}

/**
 * Whether a program wrote the name or the text of these errors. On Linux, `ENOSPC` also says that
 * there are too many file watchers, which has nothing to do with a disk.
 */
export function saysNoSpace(stderr: string | null): boolean {
  const written = (stderr ?? "").replace(/^.*(?:\bfile watchers\b|inotify).*$/gmu, "")
  if (/No space left on device|Disk quota exceeded/iu.test(written)) return true
  return written === (stderr ?? "") && /\b(?:ENOSPC|EDQUOT)\b/u.test(written)
}

const named = new Set<string>()

/**
 * Names a full place on standard error, once for each place. The result of a run stays as it is: a
 * program can fail for its own reasons, or write this text without a full disk.
 */
export function warnOfFullPlace(directory: string, fact: string): void {
  if (named.has(directory)) return
  named.add(directory)
  process.emitWarning(
    `${fact} If the place is full, make space there. Goppi uses TMPDIR for the files of a run, so you can also name a directory on another file system in it. The path must be short. Look at the state of the run before you run it again.`,
    { type: "Goppi" },
  )
}
