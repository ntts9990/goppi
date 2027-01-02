import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import {
  sealedPlanLimitations,
  worstCasePassLimitations,
} from "../../../src/application/live-execution/criteria.js"
import { loadLocalRunResult } from "../../../src/application/live-execution/run-store.js"
import { localRunView } from "../../../src/application/live-execution/run-view.js"
import { calculateVerifierEvidenceDigest } from "../../../src/binding/verifier-evidence-digest.js"
import {
  type GateClaimRequirement,
  sealGateClaimPolicy,
} from "../../../src/evidence/gate-claim-policy.js"
import { MeasurementPolicyV2Schema } from "../../../src/measurement/policy.js"
import { leastPassingPairs } from "../../../src/measurement/tango-least-pairs.js"
import { publishHistoricalLocalRunResult } from "./historical-run-artifacts.js"
import {
  FIXTURE_KEY,
  fixtureAuthoring,
  reserveFixtureRun,
  runFixtureCycle,
} from "./stored-run-fixtures.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

const RANDOM_SAMPLE =
  "These values assume that the cases are a random sample. With a fixed set of cases, they can be higher."
const NO_CHANGE_WITH_12 =
  "If no held-out pair changes and no outcome is missing, goppi can say at most: not worse by more than 18.4 percentage points. This plan allows a drop of 10 percentage points (non_inferiority_margin), so 12 held-out cases with equal results cannot pass the non-inferiority criterion. For this margin, goppi's rule needs at least 25 such cases. With better results, 12 cases can be enough."
/** Claims that are not one of the two criteria. Each plan must have the second one at held-out. */
const COMPLETE: GateClaimRequirement = { claim_id: "data_completeness", effect: "validity" }
const READY: GateClaimRequirement = { claim_id: "confirmation_readiness", effect: "validity" }
const WITHOUT_CRITERIA = { held_in: [COMPLETE], held_out: [COMPLETE, READY] } as const
/** No local run measures this claim, so a run ends in the first stage that requires it. */
const NEVER_MEASURED: GateClaimRequirement = {
  claim_id: "evaluation_reliability",
  effect: "validity",
}
const IMPROVEMENT: GateClaimRequirement = {
  claim_id: "target_improvement",
  effect: "disqualifying",
}
const BETTER = "that the candidate is better"
const NOT_WORSE = "on the held-out cases that the candidate is not worse"

describe("limitations of a sealed plan", () => {
  it.each([12, 6])(
    "names the pair count with the highest risk for minimum 2 and %d approved held-in cases",
    (approved) => {
      const [, chance] = sealed({ minimum_pairs: 2 }, { held_in: approved, held_out: 12 })

      expect(chance).toBe(
        `A criterion can pass by chance more often than the 5% that this plan allows (alpha). For improvement, the risk is highest if the run ends with 3 complete pairs from its ${approved} held-in cases. If the true improvement is 5 percentage points or less, this criterion passes by chance in up to 14.5% of runs with 3 pairs. If a held-in outcome is missing, a run that is not paused answers incomplete or rejected, also when this criterion passes. In a new plan, a minimum_pairs above 3 and up to ${approved} lowers this risk, but not necessarily to 5% or less. If the true decrease is 10 percentage points or more, non-inferiority passes by chance in up to 6.18% of runs with 12 held-out cases. ${RANDOM_SAMPLE}`,
      )
    },
  )

  it("does not advise a higher minimum when the approved cases have the highest risk", () => {
    const [, chance] = sealed({ minimum_pairs: 12 }, { held_in: 12, held_out: 12 })

    expect(chance).toContain(
      "(alpha). Improvement can pass only if the run ends with 12 complete pairs from its 12 held-in cases. If the true improvement is 5 percentage points or less, this criterion passes by chance in up to 5.87% of runs with 12 pairs. If the true decrease is 10 ",
    )
  })

  it("does not advise a higher minimum that the held-out cases cannot reach", () => {
    const line = (held_out: number) => sealed({ minimum_pairs: 5 }, { held_in: 70, held_out })[0]

    expect(line(63)).toContain("passes by chance in up to 10.1% of runs with 63 pairs. ")
    expect(line(63)).not.toContain("In a new plan")
    expect(line(64)).toContain(
      "In a new plan, a minimum_pairs above 63 and up to 64 lowers this risk, but not necessarily to 5% or less.",
    )
    expect(line(100)).toContain("a minimum_pairs above 63 and up to 70 lowers this risk, but")
  })

  it("uses only the approved cases for non-inferiority, because missing outcomes never help", () => {
    // 3 pairs alone have 9.12%, but 9 missing outcomes count against the candidate.
    const [, chance] = sealed({ minimum_pairs: 3 }, { held_in: 12, held_out: 12 })

    expect(chance).toContain("passes by chance in up to 6.18% of runs with 12 held-out cases.")
    expect(chance).not.toContain("9.12%")
  })

  it("names one criterion alone in the singular", () => {
    // Improvement: 4.98% with 5 pairs. Non-inferiority: 8.846% with 8 cases.
    expect(sealed({ minimum_pairs: 5 }, { held_in: 5, held_out: 8 })[1]).toBe(
      "A criterion can pass by chance more often than the 5% that this plan allows (alpha). If the true decrease is 10 percentage points or more, non-inferiority passes by chance in up to 8.85% of runs with 8 held-out cases. This value assumes that the cases are a random sample. With a fixed set of cases, it can be higher.",
    )
  })

  it("stays silent when the cases are enough and no criterion passes too often", () => {
    // Improvement: 19.76%. Non-inferiority: 19.89%. Without a change, 3 held-out cases are enough.
    const horizon = {
      alpha: 0.2,
      minimum_meaningful_improvement: 0.4,
      non_inferiority_margin: 0.2,
      minimum_pairs: 10,
    }

    expect(sealed(horizon, { held_in: 10, held_out: 10 })).toEqual([])
  })

  it("names the highest risk up to 200 pairs as such and does not advise a higher minimum", () => {
    // A separate calculation gives 7.2% for 214 pairs, but goppi stops at 200.
    expect(sealed({ minimum_pairs: 200 }, { held_in: 250, held_out: 250 })).toEqual([
      "A criterion can pass by chance more often than the 5% that this plan allows (alpha). For improvement with at most 200 pairs, the risk is highest if the run ends with 200 complete pairs from its 250 held-in cases. If the true improvement is 5 percentage points or less, this criterion passes by chance in up to 5.89% of runs with 200 pairs. If a held-in outcome is missing, a run that is not paused answers incomplete or rejected, also when this criterion passes. This value assumes that the cases are a random sample. With a fixed set of cases, it can be higher. Above 200 pairs, goppi does not calculate how often improvement and non-inferiority can pass by chance.",
    ])
  })

  it("says that values above 200 pairs were not calculated", () => {
    const horizon = { minimum_pairs: 2 }
    const [chance, ...others] = sealed(horizon, { held_in: 201, held_out: 201 })

    expect(others).toEqual([])
    expect(chance).toMatch(
      /^A criterion .* For improvement with at most 200 pairs, the risk is highest if the run ends with 3 complete pairs from its 201 held-in cases\. .* it can be higher\. Above 200 pairs, goppi does not calculate how often improvement and non-inferiority can pass by chance\.$/u,
    )
    // The risk above 200 pairs is not known, so no higher minimum is advised.
    expect(chance).not.toContain("In a new plan")
    expect(sealed({ minimum_pairs: 201 }, { held_in: 201, held_out: 201 })).toEqual([
      "Above 200 pairs, goppi does not calculate how often improvement and non-inferiority can pass by chance.",
    ])
  })

  it.each([
    { held_out: 12, limit: "18.4", least: 25, margin: 0.1 },
    { held_out: 24, limit: "10.2", least: 25, margin: 0.1 },
    { held_out: 6, limit: "31.1", least: 52, margin: 0.05 },
    { held_out: 10, limit: "21.3", least: 11, margin: 0.2 },
    { held_out: 1, limit: "73.1", least: 2, margin: 0.7 },
    { held_out: 250, limit: "1.08", least: 268, margin: 0.01 },
  ])(
    "says what $held_out unchanged held-out cases show for margin $margin",
    ({ held_out, limit, least, margin }) => {
      const horizon = { minimum_pairs: 1, non_inferiority_margin: margin }
      const cases = held_out === 1 ? "1 held-out case" : `${held_out} held-out cases`
      const drop = margin === 0.01 ? "1 percentage point" : `${margin * 100} percentage points`

      expect(sealed(horizon, { held_in: 12, held_out })[0]).toBe(
        `If no held-out pair changes and no outcome is missing, goppi can say at most: not worse by more than ${limit} percentage points. This plan allows a drop of ${drop} (non_inferiority_margin), so ${cases} with equal results cannot pass the non-inferiority criterion. For this margin, goppi's rule needs at least ${least} such cases. With better results, ${held_out === 1 ? "1 case" : `${held_out} cases`} can be enough.`,
      )
      expect(leastPassingPairs(policyV2(horizon)).non_inferiority).toBeLessThanOrEqual(held_out)
    },
  )

  it.each([
    [0.05, 52],
    [0.1, 25],
    [0.2, 11],
  ])(
    "says nothing about unchanged pairs for margin %d with %d held-out cases",
    (margin, held_out) => {
      const horizon = { minimum_pairs: 2, non_inferiority_margin: margin }

      expect(sealed(horizon, { held_in: 12, held_out }).join()).not.toContain("pair changes")
      expect(sealed(horizon, { held_in: 12, held_out: held_out - 1 })[0]).toContain(
        `goppi's rule needs at least ${held_out} such cases.`,
      )
    },
  )

  it("names no number of cases for a margin that no number of cases can reach", () => {
    // The policy refuses the margin 0. This is the value next to it.
    const horizon = { minimum_pairs: 12, non_inferiority_margin: Number.MIN_VALUE }

    expect(sealed(horizon, { held_in: 12, held_out: 12 })[0]).toContain(
      "For this margin, no number of such cases is enough for goppi's rule. With better results, 12 cases can be enough.",
    )
    expect(sealed(horizon, { held_in: 12, held_out: 4 })[0]).toContain(
      "but only 4 held-out cases are approved. With equal results, no number of held-out cases for non-inferiority is enough for goppi's rule.",
    )
  })

  it("says only that a plan can never pass when both stages have too few cases", () => {
    expect(sealed({ minimum_pairs: 12 }, { held_in: 6, held_out: 6 })).toEqual([
      "The improvement criterion can never pass: minimum_pairs is 12, but only 6 held-in cases are approved. The non-inferiority criterion can never pass: minimum_pairs is 12, but only 6 held-out cases are approved. With equal results, goppi's rule needs at least 25 held-out cases for non-inferiority. Even with perfect results, a run of this plan cannot show that the candidate is better, so the run answers indeterminate. Approve more cases and seal a new plan. A new plan with minimum_pairs 6 or lower can also pass, but its evidence is weaker.",
    ])
  })

  it.each([
    [6, 4],
    [4, 6],
  ])(
    "names the lower count as the new minimum for %d held-in and %d held-out cases",
    (held_in, held_out) => {
      expect(sealed({ minimum_pairs: 12 }, { held_in, held_out })[0]).toContain(
        "A new plan with minimum_pairs 4 or lower can also pass, but its evidence is weaker.",
      )
    },
  )

  it("leaves out the risk of a stage that no run reaches", () => {
    // Improvement cannot pass, so each run ends before the held-out cases.
    const approved = { held_in: 11, held_out: 12 }
    const horizon = { minimum_pairs: 12 }
    const unnamed = fixturePlan({ horizon, claims: { same_batch: [COMPLETE, NEVER_MEASURED] } })

    expect(sealedPlanLimitations(unnamed.sealed, approved)).toEqual([
      expect.stringContaining(`cannot show ${BETTER}. Approve more cases`),
    ])
    expect(sealed(horizon, approved)).toEqual([
      "The improvement criterion can never pass: minimum_pairs is 12, but only 11 held-in cases are approved. With equal results, goppi's rule needs at least 25 held-out cases for non-inferiority. Even with perfect results, a run of this plan cannot show that the candidate is better, so the run answers indeterminate. Approve more cases and seal a new plan. A new plan with minimum_pairs 11 or lower can also pass, but its evidence is weaker.",
    ])
  })

  it("names the cases for equal results only when minimum_pairs does not need more", () => {
    const line = (minimum_pairs: number) =>
      sealed({ minimum_pairs }, { held_in: 6, held_out: 6 })[0]

    expect(line(24)).toContain("goppi's rule needs at least 25 held-out cases for non-inferiority.")
    expect(line(25)).not.toContain("With equal results")
  })

  it("keeps the risk of the first stage when only the second stage can never pass", () => {
    expect(sealed({ minimum_pairs: 12 }, { held_in: 12, held_out: 4 })).toEqual([
      "The non-inferiority criterion can never pass: minimum_pairs is 12, but only 4 held-out cases are approved. With equal results, goppi's rule needs at least 25 held-out cases for non-inferiority. Even with perfect results, a run of this plan cannot show on the held-out cases that the candidate is not worse. Approve more cases and seal a new plan. A new plan with minimum_pairs 4 or lower can also pass, but its evidence is weaker.",
      expect.stringMatching(
        /^A criterion .* up to 5\.87% of runs with 12 pairs\. This value .* it can be higher\.$/u,
      ),
    ])
  })

  it("finds plans that can never pass although they reach their minimum", () => {
    // The best result of 4 pairs has the lower limit 0.19. The gate then rejects each run.
    const horizon = { minimum_pairs: 1, minimum_meaningful_improvement: 0.2 }

    expect(sealed(horizon, { held_in: 4, held_out: 25 })).toEqual([
      "The improvement criterion can never pass: goppi's rule needs at least 5 complete pairs, but only 4 held-in cases are approved. Even with perfect results, a run of this plan cannot show that the candidate is better, so the run answers rejected. Approve more cases and seal a new plan.",
    ])
    expect(sealed(horizon, { held_in: 1, held_out: 1 })[0]).toContain(
      "The non-inferiority criterion can never pass: goppi's rule needs at least 3 complete pairs, but only 1 held-out case is approved. With equal results, goppi's rule needs at least 25 held-out cases for non-inferiority.",
    )
  })

  it.each<Plan & Readonly<{ shows: string; answer?: string; classification?: string }>>([
    { horizon: { minimum_pairs: 5 }, shows: BETTER, answer: "indeterminate" },
    {
      horizon: { minimum_pairs: 1, minimum_meaningful_improvement: 0.3 },
      shows: BETTER,
      answer: "rejected",
    },
    {
      // The 4 approved held-in cases are exactly the minimum.
      horizon: { minimum_pairs: 4, minimum_meaningful_improvement: 0.3 },
      shows: BETTER,
      answer: "rejected",
    },
    {
      horizon: { minimum_pairs: 1, minimum_meaningful_improvement: 0.3 },
      claims: { held_in: [{ ...IMPROVEMENT, effect: "validity" }] },
      shows: BETTER,
      answer: "indeterminate",
    },
    {
      horizon: { minimum_pairs: 1, minimum_meaningful_improvement: 0.3 },
      claims: { held_in: [IMPROVEMENT, NEVER_MEASURED] },
      shows: BETTER,
      answer: "rejected",
    },
    // More cases do not change the answers below. Thus, the line does not name them.
    {
      horizon: { minimum_pairs: 1, minimum_meaningful_improvement: 0.3 },
      claims: { same_batch: [COMPLETE, NEVER_MEASURED] },
      shows: BETTER,
      classification: "indeterminate",
    },
    {
      horizon: { minimum_pairs: 5 },
      claims: { held_in: [IMPROVEMENT, NEVER_MEASURED] },
      shows: BETTER,
      classification: "indeterminate",
    },
    {
      horizon: { minimum_pairs: 5 },
      claims: WITHOUT_CRITERIA,
      shows: BETTER,
      classification: "indeterminate",
    },
    { horizon: { minimum_pairs: 3 }, shows: NOT_WORSE, classification: "improvement_observed" },
    {
      horizon: { minimum_pairs: 3 },
      claims: { held_in: [IMPROVEMENT, NEVER_MEASURED] },
      shows: NOT_WORSE,
      classification: "indeterminate",
    },
    {
      horizon: { minimum_pairs: 3 },
      claims: { held_in: [COMPLETE] },
      shows: NOT_WORSE,
      classification: "indeterminate",
    },
  ])(
    "says for $schema $horizon $claims that perfect results cannot show $shows (named: $answer)",
    async ({ shows, answer, classification = answer, ...plan }) => {
      // The fixture has 4 held-in and 2 held-out cases.
      const [line] = sealedPlanLimitations(fixturePlan(plan).sealed, { held_in: 4, held_out: 2 })
      const { root, result } = await storedRun(plan, (variant, bundle) =>
        withOutcomes(bundle, () => ({ kind: "binary", value: variant === "candidate" })),
      )
      const view = await localRunView(root, result, "gate")
      const signals = result.cycle.stage_artifacts.flatMap((artifact) =>
        artifact.status === "evaluated" ? artifact.measurement_receipt.signals : [],
      )

      expect(line).toContain(" criterion can never pass: ")
      expect(line).toContain(
        ` a run of this plan cannot show ${shows}${answer === undefined ? "" : `, so the run answers ${answer}`}. Approve more cases`,
      )
      expect(view.classification).toBe(classification)
      if (shows === BETTER) expect(view.comparison_result).not.toBe("better")
      expect(signals).not.toContainEqual(
        expect.objectContaining({ claim_id: "non_regression", read: "pass" }),
      )
    },
  )

  it.each<
    Plan &
      Readonly<{
        run: string
        /** The repeat in which one held-in outcome of the candidate is missing. */
        missing?: number
        pause?: Stage
        answer: string
        improvement?: "pass"
      }>
  >([
    { run: "a missing outcome", missing: 0, answer: "incomplete", improvement: "pass" },
    {
      run: "a missing outcome, and no criterion in the gate policy",
      claims: WITHOUT_CRITERIA,
      missing: 0,
      answer: "incomplete",
    },
    {
      // This run has no complete held-in pair, but also no missing outcome.
      run: "an end before the held-in cases",
      claims: { same_batch: [COMPLETE, NEVER_MEASURED] },
      answer: "indeterminate",
    },
    {
      run: "a missing outcome and a pause",
      claims: { held_in: [IMPROVEMENT] },
      missing: 0,
      pause: "held_in",
      answer: "screened",
      improvement: "pass",
    },
    {
      run: "a missing outcome in the first of two repeats",
      repeats: 2,
      missing: 0,
      answer: "incomplete",
      improvement: "pass",
    },
    {
      run: "a missing outcome only in the second repeat",
      repeats: 2,
      missing: 1,
      answer: "improvement_observed",
      improvement: "pass",
    },
  ])(
    "says truly what a run with missing outcomes answers: $run",
    async ({ missing, pause, answer, improvement, ...rest }) => {
      const plan: Plan = { horizon: { minimum_pairs: 3 }, ...rest }
      const lines = sealedPlanLimitations(fixturePlan(plan).sealed, { held_in: 4, held_out: 2 })
      const stages: Record<number, string[]> = {}
      const { root, result } = await storedRun(
        plan,
        (variant, bundle, repeat = 0) => {
          stages[repeat] ??= ["same_batch", "held_in", "held_out"]
          const stage = variant === "candidate" ? stages[repeat].shift() : undefined
          return withOutcomes(bundle, (_, index) =>
            stage === "held_in" && repeat === missing && index === 0
              ? { kind: "unknown", reason: "infra" }
              : { kind: "binary", value: variant === "candidate" },
          )
        },
        pause,
      )
      const view = await localRunView(root, result, "gate")
      const heldIn = result.cycle.stage_artifacts.flatMap((artifact) =>
        artifact.stage === "held_in" && artifact.status === "evaluated"
          ? artifact.measurement_receipt.signals
          : [],
      )

      expect(lines.join()).toContain(
        `If a held-in outcome is missing${rest.repeats === 2 ? " in the first repeat" : ""}, a run that is not paused answers incomplete or rejected, also when this criterion passes.`,
      )
      expect(view.classification).toBe(answer)
      expect(heldIn.find(({ claim_id }) => claim_id === "target_improvement")?.read).toBe(
        improvement,
      )
    },
  )

  it("names the same criteria when the gate policy does not require them, but no answer", () => {
    const { sealed: plan } = fixturePlan({
      horizon: { minimum_pairs: 12 },
      claims: WITHOUT_CRITERIA,
    })
    const improvement =
      "The improvement criterion can never pass: minimum_pairs is 12, but only 6 held-in cases are approved."
    const rest =
      "With equal results, goppi's rule needs at least 25 held-out cases for non-inferiority. Even with perfect results, a run of this plan cannot show that the candidate is better. Approve more cases and seal a new plan. A new plan with minimum_pairs 6 or lower can also pass, but its evidence is weaker."

    expect(sealedPlanLimitations(plan, { held_in: 6, held_out: 6 })).toEqual([
      `${improvement} The non-inferiority criterion can never pass: minimum_pairs is 12, but only 6 held-out cases are approved. ${rest}`,
    ])
    // This gate policy lets the run go on to the held-out cases, so their risk counts.
    expect(sealedPlanLimitations(plan, { held_in: 6, held_out: 12 })).toEqual([
      `${improvement} ${rest}`,
      expect.stringContaining("in up to 6.18% of runs with 12 held-out cases."),
    ])
  })

  it.each([
    { claims: { held_in: [COMPLETE] }, required: "non-inferiority" },
    { claims: { held_out: [COMPLETE, READY] }, required: "improvement" },
  ])("also looks at the other criterion when the gate requires only $required", ({ claims }) => {
    const { sealed: plan } = fixturePlan({ horizon: { minimum_pairs: 12 }, claims })
    const first = (held_in: number, held_out: number) =>
      sealedPlanLimitations(plan, { held_in, held_out })[0]

    expect(first(6, 30)).toContain("The improvement criterion can never pass: ")
    expect(first(12, 6)).toContain("The non-inferiority criterion can never pass: ")
    expect(first(12, 12)).toBe(NO_CHANGE_WITH_12)
  })

  it("uses at most two lines and at most 25 words in each sentence", () => {
    const sizes = [1, 2, 6, 12]
    const plans = [
      ...sizes.flatMap((minimum_pairs) =>
        sizes.flatMap((held_in) =>
          sizes.map((held_out) => [minimum_pairs, { held_in, held_out }] as const),
        ),
      ),
      [199, { held_in: 201, held_out: 201 }] as const,
      [201, { held_in: 200, held_out: 201 }] as const,
    ]
    const gates: readonly NonNullable<Plan["claims"]>[] = [
      {},
      { held_in: WITHOUT_CRITERIA.held_in },
      { held_out: WITHOUT_CRITERIA.held_out },
      WITHOUT_CRITERIA,
    ]
    let sentences = 0
    for (const [minimum_pairs, approved] of plans)
      for (const [minimum_meaningful_improvement, non_inferiority_margin] of [
        [0.05, 0.05],
        [0.3, 0.125],
        [0.99, 0.01],
      ] as const)
        for (const claims of gates) {
          const horizon = { minimum_pairs, minimum_meaningful_improvement, non_inferiority_margin }
          const lines = sealedPlanLimitations(fixturePlan({ horizon, claims }).sealed, approved)
          expect(lines.length).toBeLessThanOrEqual(2)
          for (const sentence of lines.flatMap((line) => line.split(/(?<=\.) /u))) {
            sentences += 1
            expect(sentence.split(" ").length, sentence).toBeLessThanOrEqual(25)
          }
        }
    expect(sentences).toBeGreaterThan(1_000)
  })

  it("does not speak of the risk when more than 200 cases can never pass", () => {
    const horizon = {
      minimum_pairs: 100,
      minimum_meaningful_improvement: 0.99,
      non_inferiority_margin: 0.01,
    }

    expect(sealed(horizon, { held_in: 250, held_out: 250 })).toEqual([
      "The improvement criterion can never pass: goppi's rule needs at least 539 complete pairs, but only 250 held-in cases are approved. With equal results, goppi's rule needs at least 268 held-out cases for non-inferiority. Even with perfect results, a run of this plan cannot show that the candidate is better, so the run answers rejected. Approve more cases and seal a new plan.",
    ])
  })

  it("finishes the largest range of pairs within its time limit", () => {
    const before = process.cpuUsage()
    const lines = sealed({ minimum_pairs: 1 }, { held_in: 1_000, held_out: 200 })
    const { user, system } = process.cpuUsage(before)

    expect(lines.join()).toContain("ends with 3 complete pairs from its 1000 held-in cases")
    // About 1 s on the development host. CPU time does not include waiting for other processes.
    expect((user + system) / 1_000).toBeLessThan(10_000)
  }, 60_000)
})

describe("limitations of an ended run", () => {
  it("names what happened, the probability and alpha when the probability is above alpha", () => {
    expect(ended({}, { held_in: [3, 12], held_out: [12, 12] })).toEqual([
      `A criterion can pass by chance more often than the 5% that this plan allows (alpha). For improvement, this run ended with 3 complete pairs from its 12 held-in cases. If the true improvement is 5 percentage points or less, this criterion passes by chance in up to 14.5% of runs with 3 pairs. If the true decrease is 10 percentage points or more, non-inferiority passes by chance in up to 6.18% of runs with 12 held-out cases. ${RANDOM_SAMPLE}`,
    ])
  })

  it.each([
    { minimum: 3, cases: 12, highest: "3 pairs", improvement: 14.5 },
    // The highest risk is not at an end of the range.
    { minimum: 5, cases: 70, highest: "63 pairs", improvement: 10.1 },
  ])(
    "never names a higher risk than the sealed plan with minimum $minimum and $cases cases did",
    ({ minimum, cases, highest, improvement }) => {
      const horizon = { minimum_pairs: minimum }
      const seal = sealed(horizon, { held_in: cases, held_out: cases }).at(-1)
      const runs = Array.from({ length: cases + 1 }, (_, complete) => {
        const stage = [complete, cases] as const
        return risks(ended(horizon, { held_in: stage, held_out: stage })[0])
      })
      const named = risks(seal)

      expect(seal).toContain(`passes by chance in up to ${improvement}% of runs with ${highest}. `)
      expect(named.improvement).toBe(improvement)
      expect(Math.max(...runs.map((run) => run.improvement))).toBe(improvement)
      expect(new Set(runs.map((run) => run.non_inferiority))).toEqual(
        new Set([0, named.non_inferiority]),
      )
      // Below the minimum, no run passes.
      expect(runs.slice(0, minimum)).toEqual(
        Array.from({ length: minimum }, () => ({ improvement: 0, non_inferiority: 0 })),
      )
    },
  )

  it("stays silent when the probability is at most alpha", () => {
    // 4.98% and 4.35% at 5 and 6 pairs; no table with 1 or 2 pairs passes.
    for (const pairs of [1, 2, 5, 6]) expect(ended({}, { held_in: [pairs, pairs] })).toEqual([])
    for (const pairs of [1, 2]) expect(ended({}, { held_out: [pairs, pairs] })).toEqual([])
  })

  it("stays silent below the minimum pairs, where the criterion cannot pass", () => {
    expect(ended({ minimum_pairs: 4 }, { held_in: [3, 12], held_out: [3, 12] })).toEqual([])
  })

  it("never rounds a probability down", () => {
    const horizon = { minimum_meaningful_improvement: 0.1 }

    expect(ended(horizon, { held_in: [12, 12] })[0]).toContain("up to 5.08% of runs with")
    expect(ended(horizon, { held_in: [4, 12] })[0]).toContain("up to 9.16% of runs with")
    // Exactly 16% before the safety margin of the calculation.
    expect(ended({ non_inferiority_margin: 0.2 }, { held_out: [2, 2] })[0]).toContain(
      "in up to 16.1% of runs with 2 held-out cases.",
    )
  })

  it("says that no value was calculated above the pair limit", () => {
    expect(ended({}, { held_in: [200, 201] })[0]).toContain("up to 5.89% of runs with")
    expect(ended({}, { held_in: [201, 201] })).toEqual([
      "Above 200 pairs, goppi does not calculate how often improvement can pass by chance.",
    ])
  })

  it.each(["cycle", "measure", "gate", "report"] as const)(
    "shows the pair count of a stored run in the human %s output",
    async (action) => {
      const output = await humanOutput(action, { minimum_meaningful_improvement: 0.05 })

      expect(output).toContain(
        "Limitation: A criterion can pass by chance more often than the 5% that this plan allows (alpha). For improvement, this run ended with 4 complete pairs from its 4 held-in cases. If the true improvement is 5 percentage points or less, this criterion passes by chance in up to 7.6% of runs with 4 pairs. This value assumes that the cases are a random sample. With a fixed set of cases, it can be higher.\n",
      )
    },
  )

  it("counts the complete pairs and not the planned cases for improvement", async () => {
    // The candidate result of one held-in case is unknown, so 3 of 4 pairs are complete.
    const output = await humanOutput("report", {}, "held_in")

    expect(output).toContain("this run ended with 3 complete pairs from its 4 held-in cases.")
    expect(output).toContain("in up to 14.5% of runs with 3 pairs.")
    expect(output).not.toContain("7.6%")
  })

  it("counts the planned cases for non-inferiority, because a missing outcome never helps", async () => {
    // One of the 2 held-out pairs is incomplete. One pair alone could never pass.
    const output = await humanOutput("report", { non_inferiority_margin: 0.2 }, "held_out")

    expect(output).toContain("in up to 16.1% of runs with 2 held-out cases.")
  })

  it.each(["cycle", "measure", "gate", "report"] as const)(
    "adds nothing to the human %s output when the probability is at most alpha",
    async (action) => {
      const output = await humanOutput(action, { minimum_meaningful_improvement: 0.3 })

      expect(output).toContain("Minimum meaningful improvement: 0.3")
      expect(output).not.toContain("by chance")
    },
  )
})

/** The percentage that a line names for each criterion, or 0 when it names none. */
function risks(line = "") {
  const percentage = (cases: string) =>
    Number(
      new RegExp(`in up to ([\\d.]+)% of runs with \\d+ ${cases}\\.`, "u").exec(line)?.[1] ?? 0,
    )
  return { improvement: percentage("pairs?"), non_inferiority: percentage("held-out cases?") }
}

type FixedHorizon = Readonly<{
  alpha: number
  minimum_meaningful_improvement: number
  non_inferiority_margin: number
  minimum_pairs: number
}>
type Stage = "held_in" | "held_out"
type Plan = Readonly<{
  /** The v3 authoring has measurement policy v2. */
  schema?: "v5"
  repeats?: 1 | 2
  horizon?: Partial<FixedHorizon>
  /** Replaces the claims that the gate policy requires in a stage. */
  claims?: Readonly<Partial<Record<"same_batch" | Stage, readonly GateClaimRequirement[]>>>
}>

function fixturePlan({ schema = "v5", repeats = 1, horizon = {}, claims = {} }: Plan) {
  const authored = fixtureAuthoring(schema, repeats)
  const measurementPolicy = MeasurementPolicyV2Schema.parse({
    ...authored.measurement_policy,
    fixed_horizon: { ...authored.measurement_policy.fixed_horizon, ...horizon },
  })
  const gate = {
    ...authored.gate_policy,
    required_claims: { ...authored.gate_policy.required_claims, ...claims },
  }
  return {
    authoring: { ...authored, measurement_policy: measurementPolicy, gate_policy: gate },
    sealed: { measurement_policy: measurementPolicy, gate_policy: sealGateClaimPolicy(gate) },
  }
}

function policyV2(horizon: Partial<FixedHorizon>) {
  return fixturePlan({ horizon }).sealed.measurement_policy
}

function sealed(
  horizon: Partial<FixedHorizon>,
  approved: Readonly<Record<Stage, number>>,
): readonly string[] {
  return sealedPlanLimitations(fixturePlan({ horizon }).sealed, approved)
}

function ended(
  overrides: Partial<FixedHorizon>,
  stages: Readonly<Partial<Record<Stage, readonly [complete: number, planned: number]>>>,
): readonly string[] {
  return worstCasePassLimitations(
    policyV2(overrides),
    Object.fromEntries(
      Object.entries(stages).map(([stage, [complete, planned]]) => [
        stage,
        { complete_cases: complete, planned_cases: planned },
      ]),
    ),
  )
}

async function humanOutput(
  action: "cycle" | "measure" | "gate" | "report",
  horizon: Partial<FixedHorizon>,
  unknownCandidate?: Stage,
): Promise<string> {
  // The fixture asks for the candidate once in each stage, in this order.
  const stages = ["same_batch", "held_in", "held_out"]
  const { root, result } = await storedRun({ horizon }, (variant, bundle) =>
    variant !== "candidate" || stages.shift() !== unknownCandidate
      ? bundle
      : withOutcomes(bundle, (outcome, index) =>
          index === 0 ? { kind: "unknown", reason: "infra" } : outcome,
        ),
  )
  return renderApplicationCommand(
    sealApplicationCommandResult({
      schema: "goppi.command_result.v1",
      command: action,
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      data: await localRunView(root, result, action),
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    }),
  )
}

type Arm = NonNullable<NonNullable<Parameters<typeof runFixtureCycle>[2]>["arm"]>
type Bundle = Parameters<Arm>[1]
type Outcome = Bundle["outcomes"][number]["outcome"]

function withOutcomes(
  bundle: Bundle,
  change: (outcome: Outcome, index: number) => Outcome,
): Bundle {
  const { content_digest: _digest, outcomes, ...rest } = bundle
  const payload = {
    ...rest,
    outcomes: outcomes.map((item, index) => ({ ...item, outcome: change(item.outcome, index) })),
  }
  return { ...payload, content_digest: calculateVerifierEvidenceDigest(payload) }
}

async function storedRun(plan: Plan, arm: Arm, pauseAfterStage?: Stage) {
  const root = await mkdtemp(join(tmpdir(), "goppi-worst-case-output-"))
  roots.add(root)
  const { plan: stored, cycle } = await runFixtureCycle(root, fixturePlan(plan).authoring, {
    arm,
    ...(pauseAfterStage === undefined ? {} : { pauseAfterStage }),
  })
  await publishHistoricalLocalRunResult(
    root,
    {
      schema:
        cycle.schema === "goppi.manual_cycle_result.v2"
          ? "goppi.local_run_result.v2"
          : "goppi.local_run_result.v1",
      reservation: await reserveFixtureRun(root, stored, cycle, "worst-case"),
      cycle,
      profile: "synthetic_conformance",
      observations: [],
    },
    FIXTURE_KEY,
  )
  return { root, result: await loadLocalRunResult(root, "worst-case", FIXTURE_KEY) }
}
