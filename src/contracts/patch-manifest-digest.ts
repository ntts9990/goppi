import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import type { PatchManifestV2, PatchManifestV2Payload } from "./patch-manifest-v2.js"

const PATCH_MANIFEST_V2_DIGEST_DOMAIN = "goppi:patch-manifest-digest:v2"

/** Calculates the content-derived identifier for a fully declared v2 patch manifest. */
export function calculatePatchManifestV2Digest(
  manifest: PatchManifestV2Payload | PatchManifestV2,
): string {
  const payload = withoutContentDigest(manifest)
  return calculateLengthPrefixedSha256([PATCH_MANIFEST_V2_DIGEST_DOMAIN, canonicalJson(payload)])
}

function withoutContentDigest(
  manifest: PatchManifestV2Payload | PatchManifestV2,
): PatchManifestV2Payload {
  if (!("content_digest" in manifest)) {
    return manifest
  }
  const { content_digest: _contentDigest, ...payload } = manifest
  return payload
}
