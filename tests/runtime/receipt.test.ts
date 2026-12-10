import { describe, expect, it } from "vitest"

import {
  NormalizedProcessReceiptSchema,
  normalizeProcessReceipt,
} from "../../src/runtime/receipt.js"

describe("normalizeProcessReceipt", () => {
  it("produces the same sealed receipt for identical normalized executions", () => {
    // Given
    const input = {
      executable: process.execPath,
      argv: ["-e", "process.stdout.write(process.argv[1])", "$()"],
      environmentNames: ["SAFE_NAME"],
      result: { kind: "completed", exitCode: 0, stdout: "$()", stderr: "" },
    } as const

    // When
    const first = normalizeProcessReceipt(input)
    const second = normalizeProcessReceipt(input)

    // Then
    expect(second).toEqual(first)
    expect(first.contentDigest).toMatch(/^sha256:[a-f0-9]{64}$/)
  })

  it("does not make low-entropy argv or output values testable through receipt digests", () => {
    // Given
    const createInput = (secret: string) =>
      ({
        executable: process.execPath,
        argv: ["-e", secret],
        environmentNames: [],
        result: { kind: "completed", exitCode: 0, stdout: secret, stderr: secret },
      }) as const

    // When
    const first = normalizeProcessReceipt(createInput("guess-one"))
    const second = normalizeProcessReceipt(createInput("guess-two"))

    // Then
    expect(second.commandDigest).toBe(first.commandDigest)
    expect(second.stdoutDigest).toBe(first.stdoutDigest)
    expect(second.stderrDigest).toBe(first.stderrDigest)
    expect(JSON.stringify(first)).not.toContain("guess-one")
  })
  it("classifies actual signal termination as infrastructure with no exit code", () => {
    // Given
    const input = {
      executable: process.execPath,
      argv: [],
      environmentNames: [],
      result: { kind: "signaled", signal: "SIGTERM", stdout: "", stderr: "" },
    } as const
    // When
    const receipt = NormalizedProcessReceiptSchema.parse(normalizeProcessReceipt(input))
    // Then
    expect(receipt).toMatchObject({
      resultKind: "signaled",
      classification: "infrastructure",
      exitCode: null,
    })
  })
})
