/**
 * The lowest supported release of each supported Node.js major: the one source of the runtime gate,
 * its messages, `package.json` engines and the development tooling. Node.js 26 starts at 26.15.1,
 * which fixes CVE-2026-143945 in JSON.parse().
 */
export const SUPPORTED_NODE_MINIMUMS = Object.freeze(["24.0.0", "26.15.1"] as const)

/** The supported host runtime majors, shared by diagnostics and example execution ingress. */
export const SUPPORTED_NODE_MAJORS: readonly string[] = Object.freeze(
  SUPPORTED_NODE_MINIMUMS.map(majorOf),
)

/** The supported host runtime, shared by diagnostics and example execution ingress. */
export function isSupportedNodeVersion(version: string): boolean {
  return SUPPORTED_NODE_MINIMUMS.some((minimum) => isSameMajorFrom(version, minimum))
}

/** Whether an exact release `x.y.z` has the major of `minimum` and is not older than it. */
export function isSameMajorFrom(version: string, minimum: string): boolean {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false
  const [major, minor = 0, patch = 0] = version.split(".").map(Number)
  const [lowestMajor, lowestMinor = 0, lowestPatch = 0] = minimum.split(".").map(Number)
  if (major !== lowestMajor) return false
  return minor === lowestMinor ? patch >= lowestPatch : minor > lowestMinor
}

/** "Node.js 24.x or 26.x (26.15.1 or later)", for remediation text. */
export const SUPPORTED_NODE_TEXT = nodeReleasesText(SUPPORTED_NODE_MINIMUMS)

/** Each minimum's release line, with the minimum itself where it is not the line's first release. */
export function nodeReleasesText(minimums: readonly string[]): string {
  const lines = minimums.map((minimum) => {
    const line = `${majorOf(minimum)}.x`
    return minimum.endsWith(".0.0") ? line : `${line} (${minimum} or later)`
  })
  return `Node.js ${lines.join(" or ")}`
}

function majorOf(version: string): string {
  return version.slice(0, version.indexOf("."))
}
