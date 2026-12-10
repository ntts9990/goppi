import { RelativeProjectPathSchema } from "./relative-project-path.js"

const HELD_MATERIAL_NAME_PATTERN =
  /^(?:__(?:tests?|specs?|fixtures?)__|tests?|specs?|verifiers?|judges?|oracles?|hidden|private|fixtures?)(?:[._-]|$)/iu
const TEST_FILE_NAME_PATTERN = /\.(?:test|spec)\.[^/]+$/iu
const NON_ASCII_PATH_PATTERN = /[^\x20-\x7e]/u

/**
 * Files admitted to a base-only task world or its observed workspace tree. A versioned admission
 * rule that also re-validates stored task worlds, deltas and seals, so its `.git` normalization stays
 * fixed; new host writes add `taskWorldWorkspaceCollisionKey`.
 */
export function isSupportedTaskWorldPath(value: string): boolean {
  const parsed = RelativeProjectPathSchema.safeParse(value)
  return (
    parsed.success &&
    !/[\p{Cc}\p{Cf}]/u.test(parsed.data) &&
    parsed.data.split("/").every((segment) => {
      const normalized = segment.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "")
      return segment.trim() === segment && normalized.replace(/\.+$/u, "") !== ".git"
    })
  )
}

/**
 * The key under which a target file system that folds case or ignores Unicode normalization,
 * combining marks or trailing dots may merge two path segments, for new writes and collections
 * only: two segments with one key must not both enter a tree Goppi writes to the host. Upper then
 * lower case approximates full case folding (`ß`/`ss`, `σ`/`ς`, U+0345/`ι`, `ı`/`i` share a key);
 * it may merge names a file system keeps apart, refusing more, never less, and an exclusive create
 * there stays the final check. This is not `isSupportedTaskWorldPath`'s `.git` rule: that versioned
 * admission rule also re-validates stored task worlds, deltas and seals, so it keeps its own
 * normalization unchanged while this key may tighten for the safety of new host writes.
 */
export function taskWorldWorkspaceCollisionKey(segment: string): string {
  return segment
    .normalize("NFKD")
    .toUpperCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\.+$/u, "")
}

/** First coding profile: conservatively withhold non-ASCII names and recognized held-name paths. */
export function isHeldTaskWorldPath(path: string): boolean {
  if (NON_ASCII_PATH_PATTERN.test(path)) return true
  return path
    .split("/")
    .some(
      (segment) =>
        segment.startsWith(".") ||
        HELD_MATERIAL_NAME_PATTERN.test(segment) ||
        TEST_FILE_NAME_PATTERN.test(segment),
    )
}
