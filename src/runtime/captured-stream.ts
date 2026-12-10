import { exactUtf8, exactUtf8Bytes, parseUtf8Json } from "../content-addressing/exact-utf8.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"

/**
 * One captured process stream: the bytes a process wrote to its stdout or stderr, which POSIX and
 * the Docker Engine API's attach deliver as a byte stream. It is the one way from those bytes to
 * text, which is exact UTF-8 or none (WHATWG Encoding, `fatal`), and it never becomes text
 * implicitly: `String()`, a template literal, `+ ""` and `JSON.stringify` throw instead of producing
 * a lossy text or `{}`.
 */
export class CapturedStream {
  static readonly EMPTY: CapturedStream = new CapturedStream(Buffer.alloc(0))
  readonly #bytes: Buffer
  readonly #digests = new Map<string, string>()

  private constructor(bytes: Buffer) {
    this.#bytes = bytes
  }

  /** A stream of a copy of these bytes. */
  static of(bytes: Uint8Array): CapturedStream {
    return new CapturedStream(Buffer.from(bytes))
  }

  /** The stream whose bytes this text encodes, or null when the text is not well formed. */
  static ofExactText(text: string): CapturedStream | null {
    const bytes = exactUtf8Bytes(text)
    return bytes === null ? null : new CapturedStream(Buffer.from(bytes))
  }

  /**
   * The stream whose canonical base64 (RFC 4648, 4, padded) this value is, as `base64()` writes
   * it, or null for any other value: one encoding per stream (RFC 4648, 3.5).
   */
  static ofBase64(value: unknown): CapturedStream | null {
    if (typeof value !== "string") return null
    const stream = new CapturedStream(Buffer.from(value, "base64"))
    return stream.base64() === value ? stream : null
  }

  get byteLength(): number {
    return this.#bytes.byteLength
  }

  /** The text these bytes encode, or null when they are not UTF-8. */
  exactText(): string | null {
    return exactUtf8(this.#bytes)
  }

  /** The bytes as one JSON text, which must be UTF-8 (RFC 8259, 8.1); a `SyntaxError` otherwise. */
  json(): unknown {
    return parseUtf8Json(this.#bytes)
  }

  /** The `stdout_digest` or `stderr_digest` a receipt names these bytes by, hashed once. */
  digest(stream: "stdout" | "stderr"): string {
    let digest = this.#digests.get(stream)
    if (digest === undefined) {
      digest = calculateLengthPrefixedSha256([`goppi:docker-${stream}:v1`, this.#bytes])
      this.#digests.set(stream, digest)
    }
    return digest
  }

  base64(): string {
    return this.#bytes.toString("base64")
  }

  /** A copy of the bytes for a reader that needs them; a plain array, so it has no text form. */
  bytes(): Uint8Array {
    return new Uint8Array(this.#bytes)
  }

  toString(): never {
    throw new TypeError("CAPTURED_STREAM_TEXT_IMPLICIT")
  }

  [Symbol.toPrimitive](): never {
    throw new TypeError("CAPTURED_STREAM_TEXT_IMPLICIT")
  }

  toJSON(): never {
    throw new TypeError("CAPTURED_STREAM_TEXT_IMPLICIT")
  }
}

/** A process's two captured streams. */
export type CapturedOutput = Readonly<{ stdout: CapturedStream; stderr: CapturedStream }>

/** The output of a process that wrote nothing, or whose receipt vouches for none. */
export const NO_OUTPUT: CapturedOutput = Object.freeze({
  stdout: CapturedStream.EMPTY,
  stderr: CapturedStream.EMPTY,
})
