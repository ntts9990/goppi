/**
 * The code that a `--version` line of goppi or eosa shows after exactly this name and version:
 * 12 hex digits, "unknown", or "" for releases up to 0.0.6, which print no code. `undefined` for any
 * other text, such as another version or anything after the line.
 */
export function versionLineCode(text, name, version) {
  const line = `${name} ${version}`
  if (!text.startsWith(line)) return undefined
  const rest = text.slice(line.length)
  return rest === "" ? "" : /^ \(code ([0-9a-f]{12}|unknown)\)$/u.exec(rest)?.[1]
}
