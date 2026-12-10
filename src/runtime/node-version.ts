/** The supported host runtime majors, shared by diagnostics and example execution ingress. */
export const SUPPORTED_NODE_MAJORS = Object.freeze(["24", "26"] as const)

/** The supported host runtime, shared by diagnostics and example execution ingress. */
export function isSupportedNodeVersion(version: string): boolean {
  const match = /^(\d+)\.\d+\.\d+$/.exec(version)
  return match !== null && (SUPPORTED_NODE_MAJORS as readonly string[]).includes(match[1] ?? "")
}

/** "any 24.x or 26.x release of Node.js", for installed users, who have no `.nvmrc`. */
export const SUPPORTED_NODE_RELEASES_TEXT = `any ${SUPPORTED_NODE_MAJORS.map((major) => `${major}.x`).join(" or ")} release of Node.js`

/** "Node.js 24 or 26", for remediation text. */
export const SUPPORTED_NODE_TEXT = `Node.js ${SUPPORTED_NODE_MAJORS.join(" or ")}`
