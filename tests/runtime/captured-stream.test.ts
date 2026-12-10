import { describe, expect, it } from "vitest"

import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { CapturedStream, NO_OUTPUT } from "../../src/runtime/captured-stream.js"

describe("a captured process stream", () => {
  it("is exact UTF-8 text or none, with a BOM kept as written", () => {
    expect(CapturedStream.of(Buffer.from("가 é\n")).exactText()).toBe("가 é\n")
    expect(CapturedStream.of(Buffer.from("﻿{}")).exactText()).toBe("﻿{}")
    // An invalid byte, a lone continuation and a cut character have no text, not a U+FFFD.
    for (const bytes of [[0x22, 0xff, 0x22], [0x80], [0xe2, 0x82]])
      expect(CapturedStream.of(Uint8Array.from(bytes)).exactText()).toBeNull()
    // A U+FFFD the process wrote is exact text.
    expect(CapturedStream.of(Buffer.from("�")).exactText()).toBe("�")
  })

  it("reads one JSON text only from UTF-8 bytes (RFC 8259, 8.1)", () => {
    expect(CapturedStream.of(Buffer.from(' {"a":1}\n')).json()).toEqual({ a: 1 })
    expect(() => CapturedStream.of(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d])).json()).toThrow(
      SyntaxError,
    )
  })

  it("names its bytes by the receipt digest, which keeps its value for valid UTF-8", () => {
    const text = "verdict 가\n"
    const stream = CapturedStream.of(Buffer.from(text))
    // The receipt digest of valid UTF-8 output is the one the text framing always gave.
    expect(stream.digest("stdout")).toBe(
      calculateLengthPrefixedSha256(["goppi:docker-stdout:v1", text]),
    )
    expect(stream.digest("stderr")).toBe(
      calculateLengthPrefixedSha256(["goppi:docker-stderr:v1", text]),
    )
    // Bytes that are not UTF-8 never share a digest with the replacement characters they decode to.
    expect(CapturedStream.of(Uint8Array.of(0xff)).digest("stdout")).not.toBe(
      CapturedStream.of(Buffer.from("�")).digest("stdout"),
    )
    expect(CapturedStream.of(Uint8Array.of(0xff)).base64()).toBe("/w==")
  })

  it("builds a stream from text only when the text has UTF-8 bytes", () => {
    expect(CapturedStream.ofExactText("é")?.base64()).toBe(Buffer.from("é").toString("base64"))
    // WHATWG's UTF-8 encode turns a lone surrogate into U+FFFD, so two texts would share bytes;
    // such a string is no text with UTF-8 bytes (ECMAScript isWellFormed, RFC 7493 2.1).
    expect(CapturedStream.ofExactText("\uD800")).toBeNull()
    expect(CapturedStream.ofExactText("a\uDC00b")).toBeNull()
  })

  it("keeps its bytes from the caller's buffer and from a reader of its copy", () => {
    const source = Buffer.from("abc")
    const stream = CapturedStream.of(source)
    source[0] = 0x7a
    const copy = stream.bytes()
    copy[1] = 0x7a
    expect(stream.exactText()).toBe("abc")
    expect(Buffer.isBuffer(copy)).toBe(false)
    expect(stream.byteLength).toBe(3)
  })

  it("never becomes text implicitly", () => {
    const stream = CapturedStream.of(Uint8Array.of(0xff))
    expect(() => `${stream}`).toThrow("CAPTURED_STREAM_TEXT_IMPLICIT")
    expect(() => String(stream)).toThrow("CAPTURED_STREAM_TEXT_IMPLICIT")
    // biome-ignore lint/style/useTemplate: the concatenation is the conversion under test.
    expect(() => stream + "").toThrow("CAPTURED_STREAM_TEXT_IMPLICIT")
    expect(() => stream.toString()).toThrow("CAPTURED_STREAM_TEXT_IMPLICIT")
    // Neither a lossy text nor an empty object.
    expect(() => JSON.stringify({ stdout: stream })).toThrow("CAPTURED_STREAM_TEXT_IMPLICIT")
    expect(() => JSON.stringify(NO_OUTPUT)).toThrow("CAPTURED_STREAM_TEXT_IMPLICIT")
  })
})
