// Node.js versions for development. Two different floors apply:
// - Runtime: the installed CLI runs on every release of a supported major (24.x or 26.x).
//   The majors come from src/runtime/node-version.ts, which gates the product; Node loads that
//   file directly by stripping its types.
// - Build: building from source needs the build chain's own floor. tsdown and
//   rolldown-plugin-dts declare `^22.18.0 || >=24.11.0`, so Node 24 needs 24.11.0 or newer.
// Development and CI pin exact versions separately: .nvmrc and the Node 24 CI job.
import {
  isSupportedNodeVersion as isSupportedRuntimeVersion,
  SUPPORTED_NODE_MAJORS,
} from "../src/runtime/node-version.ts"

export { SUPPORTED_NODE_MAJORS }
export const BUILD_NODE_MINIMUMS = Object.freeze({ 24: [24, 11, 0], 26: [26, 0, 0] })

function parse(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version)
  return match === null ? undefined : match.slice(1).map(Number)
}

/** Whether a version such as `26.14.0` or `v24.0.0` can run the installed CLI. */
export function isSupportedNodeVersion(version) {
  return isSupportedRuntimeVersion(version.replace(/^v/, ""))
}

/** Whether a version can build and check the source (the runtime floor plus the build chain's). */
export function isSupportedBuildNodeVersion(version) {
  const parts = parse(version)
  const minimum = parts === undefined ? undefined : BUILD_NODE_MINIMUMS[parts[0]]
  if (minimum === undefined || !isSupportedNodeVersion(version)) return false
  for (let index = 0; index < 3; index += 1)
    if (parts[index] !== minimum[index]) return parts[index] > minimum[index]
  return true
}

export const supportedNodeText = `Node ${SUPPORTED_NODE_MAJORS.join(" or ")}`
export const supportedBuildNodeText = "Node 26, or Node 24.11.0 or newer"
