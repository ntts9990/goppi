import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import type { HarnessManifest } from "../contracts/common.js"

export type ComponentFileDigest = Readonly<{
  readonly path: string
  readonly digest: string
}>

export function calculateHarnessFileDigest(content: string): string {
  return calculateLengthPrefixedSha256(["goppi:harness-file:v1", content])
}

export function calculateComponentSnapshotDigest(files: readonly ComponentFileDigest[]): string {
  const ordered = [...files].sort((left, right) => left.path.localeCompare(right.path))
  return calculateLengthPrefixedSha256([
    "goppi:harness-component-snapshot:v1",
    canonicalJson(ordered),
  ])
}

export function calculateHarnessManifestDigest(manifest: HarnessManifest): string {
  return calculateLengthPrefixedSha256(["goppi:harness-manifest:v1", canonicalJson(manifest)])
}
