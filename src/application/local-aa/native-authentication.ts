import type { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import {
  canonicalContentAuthenticationMatches,
  canonicalContentAuthenticationTag,
} from "../../project/authenticated-content.js"
import { LocalAaError } from "./errors.js"

export function nativeAaDigest(domain: string, value: unknown): string {
  return calculateLengthPrefixedSha256([`goppi:local-aa-native-${domain}:v2`, canonicalJson(value)])
}
export function nativeAaTag(domain: string, value: unknown, key: Uint8Array): string {
  assertKey(key)
  return canonicalContentAuthenticationTag(`goppi:local-aa-native-${domain}:v2\0`, value, key)
}
export function sealNativeAa<T>(
  schema: z.ZodType<T>,
  domain: string,
  input: unknown,
  key: Uint8Array,
): T {
  const record = objectPayload(input)
  const value = { ...record, content_digest: nativeAaDigest(domain, record) }
  return schema.parse({ ...value, authentication_tag: nativeAaTag(`${domain}-auth`, value, key) })
}
export function verifyNativeAa<T extends { readonly authentication_tag: string }>(
  schema: z.ZodType<T>,
  domain: string,
  input: unknown,
  key: Uint8Array,
): T {
  const value = schema.parse(input)
  const { authentication_tag, ...payload } = value
  assertKey(key)
  if (
    !canonicalContentAuthenticationMatches(
      `goppi:local-aa-native-${domain}-auth:v2\0`,
      payload,
      key,
      authentication_tag,
    )
  )
    throw new LocalAaError("LOCAL_AA_ARTIFACT_INVALID")
  return value
}
export function checkNativeAaContent(
  value: { readonly content_digest: string; readonly authentication_tag: string },
  domain: string,
  context: z.RefinementCtx,
): void {
  const { content_digest, authentication_tag: _tag, ...payload } = value
  if (content_digest !== nativeAaDigest(domain, payload))
    context.addIssue({ code: "custom", message: "native A/A content digest mismatch" })
}
function objectPayload(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new LocalAaError("LOCAL_AA_INPUT_INVALID")
  return Object.fromEntries(Object.entries(value))
}

function assertKey(key: Uint8Array): void {
  if (key.byteLength !== 32) throw new LocalAaError("LOCAL_AA_INPUT_INVALID")
}
