import { describe, expect, it } from "vitest"
import { calculateCalibrationArtifactDigest } from "../../src/calibration/digests.js"
import {
  createHistoricalCalibrationPlan,
  HistoricalCalibrationPlanSchema,
} from "../../src/calibration/index.js"
import { createPlan } from "./fixtures.js"

describe("historical calibration sealed plan", () => {
  it.each([
    ".",
    "./verifier.ts",
    "tests//verifier.ts",
    "tests/./verifier.ts",
    "tests/../verifier.ts",
    ".git/config",
    "tests/.GIT/config",
    "tests/verifier.ts/",
    "tests/verifier\u0000.ts",
    "tests/verifier\n.ts",
    "/tests/verifier.ts",
    "tests\\verifier.ts",
    "C:/tests/verifier.ts",
  ])("rejects the noncanonical verifier path %j", (verifierPath) => {
    const plan = createPlan()
    const { content_digest: _digest, ...draft } = plan
    const firstCase = draft.cases[0]
    if (firstCase === undefined) throw new TypeError("fixture case required")

    const create = () =>
      createHistoricalCalibrationPlan({
        ...draft,
        cases: [
          {
            ...firstCase,
            base: { ...firstCase.base, verifier_path: verifierPath },
            head: { ...firstCase.head, verifier_path: verifierPath },
          },
          ...draft.cases.slice(1),
        ],
      })

    expect(create).toThrow()
  })

  it("seals a deterministic pre-outcome plan when case order changes", () => {
    // Given
    const first = createPlan()
    const { content_digest: _digest, ...draft } = first

    // When
    const second = createHistoricalCalibrationPlan({
      ...draft,
      cases: [...draft.cases].reverse(),
    })

    // Then
    expect(second.content_digest).toBe(first.content_digest)
    expect(Object.isFrozen(second)).toBe(true)
    expect(JSON.stringify(second)).not.toContain("outcome")
  })

  it.each(["main", "HEAD", "refs/heads/main", "abc123"])(
    "rejects the mutable or abbreviated git reference %s",
    (reference) => {
      // Given
      const plan = createPlan()
      const { content_digest: _digest, ...draft } = plan
      const firstCase = draft.cases[0]
      if (firstCase === undefined) throw new TypeError("fixture case required")

      // When
      const parsed = HistoricalCalibrationPlanSchema.safeParse({
        ...draft,
        cases: [
          { ...firstCase, base: { ...firstCase.base, sha: reference } },
          ...draft.cases.slice(1),
        ],
      })

      // Then
      expect(parsed.success).toBe(false)
    },
  )

  it("rejects a plan that leaks outcomes into the sealed pre-outcome artifact", () => {
    // Given
    const plan = createPlan()

    // When
    const parsed = HistoricalCalibrationPlanSchema.safeParse({ ...plan, outcome: true })

    // Then
    expect(parsed.success).toBe(false)
  })

  it("rejects re-digested noncanonical case ordering", () => {
    // Given
    const plan = createPlan()
    const { content_digest: _digest, ...draft } = plan
    const reordered = { ...draft, cases: [...draft.cases].reverse() }

    // When
    const parsed = HistoricalCalibrationPlanSchema.safeParse({
      ...reordered,
      content_digest: calculateCalibrationArtifactDigest("plan", reordered),
    })

    // Then
    expect(parsed.success).toBe(false)
  })

  it("rejects an unrelated base that is not the sealed first parent of head", () => {
    // Given
    const plan = createPlan()
    const { content_digest: _digest, ...draft } = plan
    const firstCase = draft.cases[0]
    if (firstCase === undefined) throw new TypeError("fixture case required")

    // When
    const parsed = HistoricalCalibrationPlanSchema.safeParse({
      ...draft,
      cases: [
        {
          ...firstCase,
          relationship: { ...firstCase.relationship, head_first_parent_sha: firstCase.head.sha },
        },
        ...draft.cases.slice(1),
      ],
      content_digest: plan.content_digest,
    })

    // Then
    expect(parsed.success).toBe(false)
  })

  it.each(["repository_digest", "verifier_digest", "config_digest"] as const)(
    "rejects a base/head %s mismatch",
    (field) => {
      // Given
      const plan = createPlan()
      const { content_digest: _digest, ...draft } = plan
      const firstCase = draft.cases[0]
      if (firstCase === undefined) throw new TypeError("fixture case required")

      // When
      const parsed = HistoricalCalibrationPlanSchema.safeParse({
        ...draft,
        cases: [
          {
            ...firstCase,
            head: { ...firstCase.head, [field]: firstCase.head.command_digest },
          },
          ...draft.cases.slice(1),
        ],
        content_digest: plan.content_digest,
      })

      // Then
      expect(parsed.success).toBe(false)
    },
  )
})
