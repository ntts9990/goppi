import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { loadOperatorAnswerUme1SchemaBytes } from "../src/operator-answer-exchange-resource.js"

describe("packaged operator-answer UME-1 resource", () => {
  it("matches the byte-pinned conformance resource", async () => {
    const fixture = readFileSync(
      join(
        import.meta.dirname,
        "../fixtures/conformance/operator-answer-exchange/ume1-schema.json",
      ),
    )
    expect(Buffer.from(await loadOperatorAnswerUme1SchemaBytes())).toEqual(fixture)
  })
})
