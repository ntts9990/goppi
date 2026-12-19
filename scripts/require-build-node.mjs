// Refuse a Node version that the build chain does not support, before it fails less clearly.
import { isSupportedBuildNodeVersion, supportedBuildNodeText } from "./supported-node.mjs"

if (!isSupportedBuildNodeVersion(process.version)) {
  process.stderr.write(
    `Building goppi needs ${supportedBuildNodeText}; found ${process.version}. Use .nvmrc (26.15.1).\n`,
  )
  process.exit(1)
}
