import { createHmac, timingSafeEqual } from "node:crypto"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"

/** Construct the digest-bearing record before authenticating its canonical bytes. */
export function createCanonicalAuthenticatedRecord(
  contentDomain: string,
  authenticationDomainPrefix: string,
  payload: Readonly<Record<string, unknown>>,
  key: Uint8Array,
): Readonly<Record<string, unknown> & { content_digest: string; authentication_tag: string }> {
  const withDigest = {
    ...payload,
    content_digest: calculateLengthPrefixedSha256([contentDomain, canonicalJson(payload)]),
  }
  return {
    ...withDigest,
    authentication_tag: canonicalContentAuthenticationTag(
      authenticationDomainPrefix,
      withDigest,
      key,
    ),
  }
}

/** HMAC-SHA256 over the caller's exact domain prefix followed by canonical JSON payload bytes. */
export function canonicalContentAuthenticationTag(
  domainPrefix: string,
  payload: unknown,
  key: Uint8Array,
): string {
  return `sha256:${createHmac("sha256", key)
    .update(domainPrefix)
    .update(canonicalJson(payload))
    .digest("hex")}`
}

/** Constant-time comparison after strict tag-shape and equal-length checks. */
export function canonicalContentAuthenticationMatches(
  domainPrefix: string,
  payload: unknown,
  key: Uint8Array,
  actualTag: unknown,
): boolean {
  if (typeof actualTag !== "string" || !/^sha256:[a-f0-9]{64}$/.test(actualTag)) return false
  const expected = Buffer.from(
    canonicalContentAuthenticationTag(domainPrefix, payload, key).slice(7),
    "hex",
  )
  const actual = Buffer.from(actualTag.slice(7), "hex")
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}
