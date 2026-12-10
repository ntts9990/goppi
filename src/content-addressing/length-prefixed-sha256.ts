import { createHash } from "node:crypto"

/**
 * Produces a SHA-256 identifier for an ordered sequence of byte strings: raw bytes as given, and
 * text as its UTF-8 bytes, so a text part and its UTF-8 bytes have one identity.
 *
 * Every part is framed by its byte length, so distinct part boundaries cannot collapse into the
 * same byte stream.
 */
export function calculateLengthPrefixedSha256(parts: readonly (string | Uint8Array)[]): string {
  const hash = createHash("sha256")
  for (const part of parts) {
    const length = typeof part === "string" ? Buffer.byteLength(part, "utf8") : part.byteLength
    hash.update(`${length}:`).update(part)
  }
  return `sha256:${hash.digest("hex")}`
}
