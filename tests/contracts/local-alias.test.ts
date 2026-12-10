import { describe, expect, it } from "vitest"
import { z } from "zod"

import { LocalAliasSchema } from "../../src/contracts/local-alias.js"

// Stored runs, plans, drafts, suites, authorizations and attestations are read back with this
// grammar, and their directory names and digests derive from accepted values. A changed accepted
// set, issue or JSON Schema changes which existing evidence still loads, so these bytes are pinned.
const accepted = [
  "a",
  "A",
  "0",
  "run-1",
  "a.b",
  "a_b",
  "a-b",
  "A".repeat(128),
  `run-${"0".repeat(64)}`,
  `paired-plan-${"f".repeat(64)}`,
]
const rejected = ["", ".a", "-a", "_a", " a", "a ", "a\n", "A".repeat(129), "a/b", "a:b", "ä", "１"]
const nonStrings = [
  [42, "number"],
  [null, "null"],
  [undefined, "undefined"],
  [["a"], "array"],
] as const
const patternIssue =
  '[{"origin":"string","code":"invalid_format","format":"regex","pattern":"/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/","path":[],"message":"Invalid string: must match pattern /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/"}]'
const jsonSchemaFragment = '{"type":"string","pattern":"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"}'

describe("local alias grammar", () => {
  it.each(accepted)("accepts %j without normalizing it", (value) => {
    expect(LocalAliasSchema.safeParse(value)).toEqual({ success: true, data: value })
  })

  it.each(rejected)("rejects %j with the pattern issue", (value) => {
    expect(JSON.stringify(LocalAliasSchema.safeParse(value).error?.issues)).toBe(patternIssue)
  })

  it.each(nonStrings)("rejects %j as a non-string", (value, received) => {
    expect(JSON.stringify(LocalAliasSchema.safeParse(value).error?.issues)).toBe(
      `[{"expected":"string","code":"invalid_type","path":[],"message":"Invalid input: expected string, received ${received}"}]`,
    )
  })

  it("renders one bare JSON Schema fragment alone and as an object property", () => {
    expect(JSON.stringify(z.toJSONSchema(LocalAliasSchema))).toBe(
      `{"$schema":"https://json-schema.org/draft/2020-12/schema",${jsonSchemaFragment.slice(1)}`,
    )
    expect(JSON.stringify(z.toJSONSchema(z.object({ alias: LocalAliasSchema }).strict()))).toBe(
      `{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"alias":${jsonSchemaFragment}},"required":["alias"],"additionalProperties":false}`,
    )
  })
})
