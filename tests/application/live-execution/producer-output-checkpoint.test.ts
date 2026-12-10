import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"
import {
  ProducerOutputPayloadSchema,
  sealProducerOutput,
  verifyProducerOutput,
} from "../../../src/application/live-execution/producer-output-checkpoint.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { DIGEST_A } from "../../contracts/fixtures.js"
import { PREPARED_CASE_TEST_KEY as key } from "./evaluation-checkpoint-fixtures.js"
import { producerOutputFixture as producer } from "./producer-output-fixture.js"

function withOutputText(text: string) {
  return producer({
    output_text: text,
    raw_stdout_bytes: Buffer.byteLength(text, "utf8"),
    raw_stdout_sha256: `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`,
  })
}

describe("isolated JSON producer output checkpoint", () => {
  it("seals exact JSON spelling and authenticates the producer record", () => {
    const first = sealProducerOutput(producer(), key)
    const second = sealProducerOutput(producer(), key)

    expect(second).toEqual(first)
    expect(first.output_text).toBe('{"value":10e-1}')
    const bytes = `${canonicalJson(first)}\n`
    expect({
      content_digest: first.content_digest,
      authentication_tag: first.authentication_tag,
      bytes: Buffer.byteLength(bytes),
      sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    }).toEqual({
      content_digest: "sha256:0ac83138d0bc41af2e374d0372862eb88d1b08a3ed6ff78135966655680b5448",
      authentication_tag: "sha256:62a8d955e8be52ce08d6be4514a8b8b7dfa42bfd238170b74ed269a94a6a5a53",
      bytes: 1324,
      sha256: "sha256:71e10e2c06033267c7edacc9259f51c5b791ea0fc61122cccedfaba1a14a6dd7",
    })
    expect(verifyProducerOutput(first, key)).toEqual(first)
    expect(() => verifyProducerOutput(first, new Uint8Array(32).fill(8))).toThrow(
      "PRODUCER_OUTPUT_AUTHENTICATION_FAILED",
    )
  })

  it("rejects a byte count or raw digest that disagrees with the exact text", () => {
    expect(() => sealProducerOutput(producer({ raw_stdout_bytes: 1 }), key)).toThrow()
    expect(() => sealProducerOutput(producer({ raw_stdout_sha256: DIGEST_A }), key)).toThrow()
  })

  it("refuses ambiguous output, forged repeat identity and changed authenticated content", () => {
    for (const invalid of ['{"x":1,"x":2}', "{}{}"]) {
      const parsed = ProducerOutputPayloadSchema.safeParse(withOutputText(invalid))
      expect(parsed.success).toBe(false)
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ["output_text"], message: "candidate output invalid" }),
          ]),
        )
      }
    }
    expect(() =>
      sealProducerOutput(producer({ evidence_run_id: DIGEST_A, repeat_count: 2 }), key),
    ).toThrow()
    const sealed = sealProducerOutput(producer(), key)
    const changed = withOutputText("2")
    expect(ProducerOutputPayloadSchema.safeParse(changed).success).toBe(true)
    expect(() => verifyProducerOutput({ ...sealed, ...changed }, key)).toThrow()
  })
})
