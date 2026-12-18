import { describe, expect, it } from "vitest"

import reference from "../../fixtures/statistics-contract/v0.1.0-draft.json"
import {
  exactMcNemar,
  pairedDelta,
  tangoScoreInterval,
} from "../../src/measurement/fixed-horizon.js"

describe("independent R paired-binary reference", () => {
  it.each(reference.paired_binary)(
    "keeps Goppi's direction and numerical method for $id",
    (vector) => {
      const actual = tangoScoreInterval(vector.counts, 1 - vector.level)
      const screen = exactMcNemar(vector.counts)

      expect(pairedDelta(vector.counts)).toBeCloseTo(vector.delta, 12)
      expect(actual.estimate).toBeCloseTo(vector.delta, 12)
      expect(Math.abs(actual.low - vector.tango_low)).toBeLessThanOrEqual(2e-7)
      expect(Math.abs(actual.high - vector.tango_high)).toBeLessThanOrEqual(2e-7)
      expect(screen.exact_p_value).toBeCloseTo(vector.directional_exact_p, 12)
      expect(screen.mid_p_value).toBeCloseTo(vector.directional_mid_p, 12)
    },
  )

  it("keeps the no-discordance status distinct from an observed zero effect", () => {
    const vector = reference.paired_binary.find((item) => item.id === "concordant")
    if (vector === undefined) throw new Error("concordant R reference is missing")
    expect(vector.delta).toBe(0)
    expect(exactMcNemar(vector.counts)).toMatchObject({
      discordant: 0,
      exact_p_value: 1,
      mid_p_value: 1,
    })
  })
})
