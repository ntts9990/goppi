import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"

export function defaultLocalRunAlias(planDigest: string): string {
  const digest = DigestSchema.parse(planDigest)
  return LocalAliasSchema.parse(`run-${digest.slice("sha256:".length)}`)
}
