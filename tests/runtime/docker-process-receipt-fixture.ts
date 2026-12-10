import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import type { DockerProcessReceipt } from "../../src/runtime/docker-contracts.js"

/** Hash a test fixture without applying current writer rules to historical or invalid payloads. */
export function sealDockerProcessReceiptFixture(
  payload: Omit<DockerProcessReceipt, "content_digest">,
): DockerProcessReceipt {
  return {
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:docker-process-receipt:v1",
      canonicalJson(payload),
    ]),
  }
}
