import { expect, it } from "vitest"

import {
  CANONICAL_JSON_MAX_DEPTH,
  CanonicalJsonError,
  canonicalJson,
} from "../../src/content-addressing/canonical-json.js"
import { CapturedStream } from "../../src/runtime/captured-stream.js"

it("represents only JSON values: plain objects, never one of another kind (RFC 8259, 3)", () => {
  expect(canonicalJson({ b: [1, "x"], a: null })).toBe('{"a":null,"b":[1,"x"]}')
  const bare = Object.assign(Object.create(null) as Record<string, unknown>, { a: true })
  expect(canonicalJson(bare)).toBe('{"a":true}')
  // Each would otherwise become its enumerable properties: `{}` for most, a map of byte indexes
  // for a Buffer, and no trace of a captured stream's bytes.
  class Point {
    readonly x = 1
  }
  for (const value of [
    new Date(0),
    Buffer.from("ab"),
    new Map([["a", 1]]),
    new Point(),
    CapturedStream.of(Uint8Array.of(0xff)),
  ])
    expect(() => canonicalJson({ value }), String(value?.constructor.name)).toThrow(
      "canonical JSON cannot represent an object that is not plain",
    )
})

it("names why a value has no canonical form, as the TypeError it always was", () => {
  for (const [value, reason] of [
    [Number.POSITIVE_INFINITY, "non_finite_number"],
    [{ a: [Number.NaN] }, "non_finite_number"],
    [{ at: new Date(0) }, "object_not_plain"],
    [{ big: 1n }, "not_json"],
    [[undefined], "not_json"],
  ] as const) {
    let refusal: unknown
    try {
      canonicalJson(value)
    } catch (cause) {
      refusal = cause
    }
    expect(refusal).toBeInstanceOf(CanonicalJsonError)
    expect(refusal).toBeInstanceOf(TypeError)
    expect(String(refusal)).toMatch(/^TypeError: canonical JSON cannot represent /u)
    expect((refusal as CanonicalJsonError).reason).toBe(reason)
  }
})

it("holds values nested to its depth limit, refuses one level more, and takes a lower limit", () => {
  const nested = (depth: number) => {
    let value: unknown = 0
    for (let level = 0; level < depth; level += 1) value = level % 2 === 0 ? [value] : { a: value }
    return value
  }
  expect(() => canonicalJson(nested(CANONICAL_JSON_MAX_DEPTH))).not.toThrow()
  for (const depth of [CANONICAL_JSON_MAX_DEPTH + 1, 20_000])
    expect(() => canonicalJson(nested(depth))).toThrow(
      expect.objectContaining({ reason: "too_deep" }),
    )
  // A caller's lower limit binds; a higher one cannot raise canonical JSON's own, and a limit that
  // is no count is refused rather than switching the check off.
  for (const maxDepth of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY])
    expect(() => canonicalJson([], { maxDepth })).toThrow("maxDepth must be a non-negative integer")
  expect(() => canonicalJson(nested(4), { maxDepth: 4 })).not.toThrow()
  expect(() => canonicalJson(nested(5), { maxDepth: 4 })).toThrow(
    expect.objectContaining({ reason: "too_deep" }),
  )
  expect(() =>
    canonicalJson(nested(CANONICAL_JSON_MAX_DEPTH + 1), { maxDepth: CANONICAL_JSON_MAX_DEPTH * 2 }),
  ).toThrow(expect.objectContaining({ reason: "too_deep" }))
})
