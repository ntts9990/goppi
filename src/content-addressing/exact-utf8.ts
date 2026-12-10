/**
 * The one owner of text taken from bytes, such as a process's output, which POSIX and Docker
 * deliver as byte streams. Decoding is the WHATWG Encoding Standard's UTF-8 decode in `fatal` error
 * mode with the BOM kept, so text is exact or absent: bytes that are not UTF-8 have no text,
 * rather than a lossy one with U+FFFD in place of each invalid sequence.
 */
export function createExactUtf8Decoder(): TextDecoder {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
}

/** The text these bytes encode, or null when they are not UTF-8. */
export function exactUtf8(bytes: Uint8Array): string | null {
  try {
    return createExactUtf8Decoder().decode(bytes)
  } catch {
    return null
  }
}

/**
 * The bytes this text encodes, or null when it is not well formed: WHATWG's UTF-8 encode turns
 * each lone surrogate into U+FFFD, so two texts would share bytes (ECMAScript `isWellFormed`; RFC
 * 7493 I-JSON, 2.1, refuses such strings).
 */
export function exactUtf8Bytes(text: string): Uint8Array | null {
  return text.isWellFormed() ? new TextEncoder().encode(text) : null
}

/** JSON text exchanged between systems is UTF-8 (RFC 8259, 8.1); other bytes are no JSON text. */
export function parseUtf8Json(bytes: Uint8Array): unknown {
  const text = exactUtf8(bytes)
  if (text === null) throw new SyntaxError("JSON text is not UTF-8")
  return JSON.parse(text) as unknown
}
