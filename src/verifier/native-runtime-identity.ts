import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import type { NativeProcessRequest } from "../runtime/native-contracts.js"

export function calculateNativeVerifierRuntimeDigest(
  input: Readonly<{
    verifierLogicDigest: string
    executable: NativeProcessRequest["executable"]
    profileIdentityDigest: string
    argv: readonly string[]
  }>,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:native-verifier-runtime-digest:v1",
    DigestSchema.parse(input.verifierLogicDigest),
    "json_stdio_v2",
    DigestSchema.parse(input.executable.content_digest),
    DigestSchema.parse(input.profileIdentityDigest),
    input.executable.path,
    canonicalJson(input.argv),
  ])
}
