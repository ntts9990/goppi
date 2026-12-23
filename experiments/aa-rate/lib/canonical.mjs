import { createHash } from "node:crypto"

/**
 * Canonical JSON text of a study document: object keys in UTF-16 code unit order and no
 * white space. The study formats hold only objects, arrays, strings, booleans, null and safe
 * integers, so that the same document gives the same bytes in each language. A decimal value is
 * a string. The product's canonical JSON is TypeScript inside the build. These scripts have no
 * build step, because the host that runs a study needs only Node.js.
 */
export function canonicalJson(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value)
  if (typeof value === "string") return JSON.stringify(value)
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value))
      throw new TypeError(`a study document holds integers and decimal strings, not ${value}`)
    return String(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`
  throw new TypeError(`a study document cannot hold a value of type ${typeof value}`)
}

/** The digest that names a study document: `sha256:` and the SHA-256 of its canonical JSON. */
export function documentDigest(value) {
  return `sha256:${createHash("sha256").update(canonicalJson(value), "utf8").digest("hex")}`
}
