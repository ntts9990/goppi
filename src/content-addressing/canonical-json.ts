/**
 * How deeply values may nest, counting containers from the outermost one at depth 0. Canonical
 * JSON defines a form only within it (RFC 8259, 9 lets a parser limit nesting depth): a deeper
 * value is refused once serialization reaches the limit, so however deep a value is, the stack it
 * needs is bounded by the limit's depth; before, a deep value failed only when the stack ran out.
 * goppi's own records nest far less deeply.
 */
export const CANONICAL_JSON_MAX_DEPTH = 1_000

/**
 * Why a value has no canonical JSON form. It is still a `TypeError`, named as one and with the
 * message it had before the reason was named, so callers that read either see no change.
 */
export class CanonicalJsonError extends TypeError {
  constructor(
    readonly reason: "non_finite_number" | "object_not_plain" | "not_json" | "too_deep",
    message: string,
  ) {
    super(message)
  }
}

/**
 * Serializes JSON values with deterministic object-key ordering.
 *
 * Arrays retain their input order. Numbers and strings use the platform JSON
 * representation, matching the v1 digest contract. Only JSON values serialize (RFC 8259, 3):
 * an object other than a plain one, such as a Date, a Buffer or a captured stream, throws
 * instead of becoming its enumerable properties, which `JSON.stringify` would reach through
 * `toJSON` and this never calls. A value nested more deeply than `maxDepth` (at most, and by
 * default, `CANONICAL_JSON_MAX_DEPTH`) throws too; every refusal is a `CanonicalJsonError`.
 */
export function canonicalJson(
  value: unknown,
  options: Readonly<{ maxDepth?: number }> = {},
): string {
  const maxDepth = options.maxDepth ?? CANONICAL_JSON_MAX_DEPTH
  // A limit that is no count would switch the check off (any comparison with NaN is false).
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0)
    throw new TypeError("canonical JSON maxDepth must be a non-negative integer")
  return serialize(value, 0, Math.min(maxDepth, CANONICAL_JSON_MAX_DEPTH))
}

function serialize(value: unknown, depth: number, maxDepth: number): string {
  if (value === null) {
    return "null"
  }
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false"
    case "number":
      if (!Number.isFinite(value)) {
        throw new CanonicalJsonError(
          "non_finite_number",
          "canonical JSON cannot represent a non-finite number",
        )
      }
      return JSON.stringify(value)
    case "string":
      return JSON.stringify(value)
    case "object": {
      if (depth >= maxDepth) {
        throw new CanonicalJsonError(
          "too_deep",
          `canonical JSON cannot represent values nested more than ${maxDepth} deep`,
        )
      }
      if (Array.isArray(value)) {
        return `[${value.map((item) => serialize(item, depth + 1, maxDepth)).join(",")}]`
      }
      const prototype: unknown = Object.getPrototypeOf(value)
      if (prototype !== Object.prototype && prototype !== null) {
        throw new CanonicalJsonError(
          "object_not_plain",
          "canonical JSON cannot represent an object that is not plain",
        )
      }
      return `{${Object.entries(value)
        .sort(([left], [right]) => compareKeys(left, right))
        .map(([key, nested]) => `${JSON.stringify(key)}:${serialize(nested, depth + 1, maxDepth)}`)
        .join(",")}}`
    }
    default:
      throw new CanonicalJsonError("not_json", `canonical JSON cannot represent ${typeof value}`)
  }
}

function compareKeys(left: string, right: string): number {
  if (left < right) {
    return -1
  }
  if (left > right) {
    return 1
  }
  return 0
}
