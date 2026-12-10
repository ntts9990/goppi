import { calculateLengthPrefixedSha256 } from "./length-prefixed-sha256.js"

const DECODED_STRING_IDENTITY_DOMAIN = "goppi:source-capture-decoded-string:v1"

/** The same decoded-text identity for source acquisition and authenticated answer binding. */
export function calculateCapturedDecodedStringIdentity(value: string): string {
  return calculateLengthPrefixedSha256([DECODED_STRING_IDENTITY_DOMAIN, value])
}
