import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { countPairedBinary, eBhRejectedCount, pairedDifference } from "./golden/reference.js"
import { CALIBRATION_TOLERANCES, E_BH_VECTORS, PAIRED_BINARY_VECTORS } from "./golden/vectors.js"

describe("fresh measurement reference vectors", () => {
  it.each(PAIRED_BINARY_VECTORS)("matches independently counted paired cells for $id", (vector) => {
    // Given
    const counts = countPairedBinary(vector.pairs)

    // When
    const difference = pairedDifference(counts)

    // Then
    expect({ ...counts, difference }).toEqual(vector.expected)
  })

  it.each(E_BH_VECTORS)("matches the literal e-BH boundary for $id", (vector) => {
    // Given
    const { alpha, eValuesDescending } = vector

    // When
    const rejected = eBhRejectedCount(eValuesDescending, alpha)

    // Then
    expect(rejected).toBe(vector.rejected)
  })

  it("matches the independently pinned vector bundle digest", () => {
    // Given
    const vectorBundle = {
      calibration_tolerances: CALIBRATION_TOLERANCES,
      e_bh: E_BH_VECTORS,
      paired_binary: PAIRED_BINARY_VECTORS,
    }

    // When
    const digest = createHash("sha256").update(canonicalJson(vectorBundle)).digest("hex")

    // Then
    expect(digest).toBe("4b4a59e5ee7f758ef8e526ebd6d07eb61f99910fa00c7d42ebd9c4cbc230daa5")
  })
})
