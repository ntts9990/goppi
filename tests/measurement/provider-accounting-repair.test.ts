import { describe, expect, it } from "vitest"
import { measureStableBinary } from "../../src/measurement/provider.js"
import { auditRawInput } from "../../src/measurement/provider-audit.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"

describe("malformed provider accounting", () => {
  it("does not count a duplicated condition observation as a complete outcome", () => {
    const fixture = createProviderFixture({ pairs: [[true, true]] })
    const original = fixture.request.input.observations[0]
    if (original === undefined) throw new Error("missing baseline fixture")
    const request = {
      ...fixture.request,
      input: {
        ...fixture.request.input,
        observations: [
          ...fixture.request.input.observations,
          { ...original, condition_digest: `sha256:${"d".repeat(64)}` },
        ],
      },
    }
    const audit = auditRawInput(request, fixture.expected_case_ids)
    expect(audit.status).not.toBe("pass")
    const result = measureStableBinary({ ...fixture, request })
    expect(result.accounting).toMatchObject({
      planned_primary_pairs: 1,
      primary_complete_pairs: 0,
      all_complete_pairs: 0,
      variant_attempts: null,
      missing_units: {
        total: 2,
        baseline: 1,
        candidate: 1,
        by_reason: { infra: 2, not_started: 0 },
      },
    })
    expect(result.observations).toMatchObject({ paired: 0, missing: 1 })
  })

  it("retains unambiguous observation recovery when only the policy is invalid", () => {
    const fixture = createProviderFixture({ pairs: [[true, true]] })
    const result = measureStableBinary({
      ...fixture,
      request: { ...fixture.request, policy: { ...fixture.request.policy, profile: "invalid" } },
    })
    expect(result.accounting).toMatchObject({
      planned_primary_pairs: 1,
      primary_complete_pairs: 1,
      all_complete_pairs: 1,
      variant_attempts: 2,
      missing_units: { total: 0 },
    })
  })
})
