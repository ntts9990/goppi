import { createHash } from "node:crypto"

/** The digest of bytes, in the form that goppi and the study formats use. */
export function digestOf(bytes: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}
