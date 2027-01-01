import { describe, expect, it } from "vitest"
import { ExternalStagedSpecSchema } from "../../../src/application/offline-assessment/external-run/staged-contract.js"
import { sealGateClaimPolicy } from "../../../src/evidence/gate-claim-policy.js"
import { type StagedSpecFixture, stagedSpec } from "./staged-fixture.js"

describe("external staged declaration", () => {
  it("seals three ordered stages with a complete gate policy and bounded statistics", () => {
    expect(
      ExternalStagedSpecSchema.parse(stagedSpec()).plan.stages.map((item) => item.stage),
    ).toEqual(["same_batch", "held_in", "held_out"])
  })
  it.each([
    [
      "stage order",
      (value: StagedSpecFixture) => {
        value.plan.stages.reverse()
      },
    ],
    [
      "held-out nonce",
      (value: StagedSpecFixture) => {
        const stage = value.plan.stages[2]
        if (stage === undefined) throw new Error("fixture stage missing")
        stage.policy.nonce_pointer = null as never
      },
    ],
    [
      "held-out overlap",
      (value: StagedSpecFixture) => {
        const stage = value.plan.stages[2]
        const item = stage?.cases[0]
        if (item === undefined) throw new Error("fixture case missing")
        item.case_id = "explore-a"
      },
    ],
    [
      "statistics matrix",
      (value: StagedSpecFixture) => {
        const stage = value.plan.stages[0]
        if (stage === undefined) throw new Error("fixture stage missing")
        stage.statistics_policy.bootstrap_indices[0] = [0]
      },
    ],
    [
      "arms that share one value under two kinds",
      (value: StagedSpecFixture) => {
        value.arms.candidate = { kind: "opaque_label", value: value.arms.baseline.value }
      },
    ],
    [
      "a commit that is the start of the other commit",
      (value: StagedSpecFixture) => {
        value.arms.candidate = { kind: "git_commit", value: `${value.arms.baseline.value}bbbb` }
      },
    ],
    [
      "gate claim",
      (value: StagedSpecFixture) => {
        value.gate_claim_policy = sealGateClaimPolicy({
          schema: "goppi.gate_claim_policy.v1",
          required_claims: {
            ...value.gate_claim_policy.required_claims,
            same_batch: [{ claim_id: "external_conditions", effect: "disqualifying" }],
          },
        })
      },
    ],
  ])("refuses %s before storing the declaration", (_name, mutate) => {
    const value = stagedSpec()
    mutate(value)
    expect(ExternalStagedSpecSchema.safeParse(value).success).toBe(false)
  })
})
