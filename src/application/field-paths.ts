/** A problem in a structured input, located by its path from the root of that input. */
export type FieldIssue = Readonly<{
  path: readonly PropertyKey[]
}>

/**
 * Up to eight distinct field paths, such as `runs[2].cost`, for a refusal that a person reads. A
 * path longer than 128 characters, or with a key that is not a plain identifier, is shown as
 * `root`, so no other text from the input reaches the output.
 */
export function fieldPaths(issues: readonly FieldIssue[], root = "spec"): readonly string[] {
  const paths = new Set<string>()
  for (const issue of issues) {
    let path = ""
    for (const part of issue.path) {
      if (typeof part === "number" && Number.isSafeInteger(part) && part >= 0) {
        path += `[${part}]`
      } else if (typeof part === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(part)) {
        path += `${path ? "." : ""}${part}`
      } else {
        path = root
        break
      }
      if (path.length > 128) {
        path = root
        break
      }
    }
    paths.add(path || root)
    if (paths.size === 8) break
  }
  return [...paths]
}
