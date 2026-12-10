import { calculateLengthPrefixedSha256 } from "./length-prefixed-sha256.js"

/** The one salted commitment construction that exchanges name in their binding records. */
export const SALTED_COMMITMENT_PROFILE = "salted_length_prefixed_sha256_v1" as const
/** CSPRNG bytes per commitment: 256 bits, above the 128-bit floor salted digests need against guessing. */
export const SALTED_COMMITMENT_SALT_BYTES = 32

/**
 * The length-prefixed SHA-256 of a domain, exactly 32 salt bytes and the committed value: without
 * the salt, which stays outside the exchange, a reader cannot test a guessed value against it.
 */
export function calculateSaltedCommitment(
  domain: string,
  salt: Uint8Array,
  value: string | Uint8Array,
): string {
  if (!(salt instanceof Uint8Array) || salt.byteLength !== SALTED_COMMITMENT_SALT_BYTES)
    throw new RangeError("salted commitment salt must be 32 bytes")
  return calculateLengthPrefixedSha256([domain, salt, value])
}
