// Node.js versions for development. Two different floors apply:
// - Runtime: the installed CLI runs from SUPPORTED_NODE_MINIMUMS up within each supported major.
//   They come from src/runtime/node-version.ts, which gates the product; Node loads that file
//   directly by stripping its types.
// - Build: building from source also needs the build chain's own floor. tsdown and
//   rolldown-plugin-dts declare `^22.18.0 || >=24.11.0`, so Node 24 needs 24.11.0 or newer.
// Development and CI pin exact versions separately: .nvmrc and the Node 24 CI job.
import {
  isSameMajorFrom,
  isSupportedNodeVersion as isSupportedRuntimeVersion,
  nodeReleasesText,
  SUPPORTED_NODE_MAJORS,
  SUPPORTED_NODE_MINIMUMS,
  SUPPORTED_NODE_TEXT,
} from "../src/runtime/node-version.ts"

export { SUPPORTED_NODE_MAJORS, SUPPORTED_NODE_MINIMUMS }

const BUILD_CHAIN_NODE_24_MINIMUM = "24.11.0"
const BUILD_NODE_MINIMUMS = SUPPORTED_NODE_MINIMUMS.map((minimum) =>
  minimum.startsWith("24.") ? BUILD_CHAIN_NODE_24_MINIMUM : minimum,
)

/** Whether a version such as `26.15.1` or `v24.0.0` can run the installed CLI. */
export function isSupportedNodeVersion(version) {
  return isSupportedRuntimeVersion(version.replace(/^v/, ""))
}

/** Whether a version can build and check the source (the runtime floor plus the build chain's). */
export function isSupportedBuildNodeVersion(version) {
  const plain = version.replace(/^v/, "")
  return BUILD_NODE_MINIMUMS.some((minimum) => isSameMajorFrom(plain, minimum))
}

export const supportedNodeText = SUPPORTED_NODE_TEXT
export const supportedBuildNodeText = nodeReleasesText(BUILD_NODE_MINIMUMS)
