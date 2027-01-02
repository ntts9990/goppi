import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import {
  HumanLocalRunViewSchema,
  renderApplicationCommand,
} from "../../../src/application/command-presentation.js"
import { loadLocalRunResult } from "../../../src/application/live-execution/run-store.js"
import { localRunView } from "../../../src/application/live-execution/run-view.js"
import {
  LOCAL_RUN_COMPARISON_RESULT_REASONS,
  LOCAL_RUN_QUALITY_EXIT_CODES,
  LocalRunClassificationSchema,
  LocalRunComparisonResultReasonSchema,
  localRunComparisonLines,
} from "../../../src/application/local-run-classification.js"
import { calculateVerifierEvidenceDigest } from "../../../src/binding/verifier-evidence-digest.js"
import { runCli } from "../../../src/cli/run.js"
import { binaryBundle } from "../cycle-verifier-fixtures.js"
import { publishHistoricalLocalRunResult } from "./historical-run-artifacts.js"
import {
  FIXTURE_KEY,
  fixtureAuthoring,
  reserveFixtureRun,
  runFixtureCycle,
} from "./stored-run-fixtures.js"

type CycleOptions = NonNullable<Parameters<typeof runFixtureCycle>[2]>
type Arm = NonNullable<CycleOptions["arm"]>
type Bundle = Parameters<Arm>[1]

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

const REVIEW_OBSERVED_IMPROVEMENT =
  "Run goppi report --run split --human; a person must review the observed improvement. It is not confirmed and it authorizes no merge."

const NOT_PROOF = "this is not proof of no difference"

type Stage = "same_batch" | "held_in" | "held_out"
type Differences = Readonly<Record<Stage, number>>

/**
 * In each stage the candidate wins that number of tasks, or loses it when the number is negative.
 * Each other task passes in the two arms. The fixture has 4 tasks in `same_batch` and `held_in`
 * and 2 tasks in `held_out`.
 */
const differences =
  (byStage: Differences): Arm =>
  (variant, bundle) => {
    const difference = byStage[bundle.outcomes[0]?.split as Stage]
    const failing = difference > 0 ? "baseline" : "candidate"
    return firstTasksFail(
      binaryBundle(bundle, true),
      variant === failing ? Math.abs(difference) : 0,
    )
  }

/** The same run with the two arms exchanged. */
const exchanged = (byStage: Differences): Differences => ({
  same_batch: -byStage.same_batch,
  held_in: -byStage.held_in,
  held_out: -byStage.held_out,
})

function firstTasksFail(bundle: Bundle, count: number): Bundle {
  return withOutcomes(
    bundle,
    bundle.outcomes.map((outcome, index) =>
      index < count ? { ...outcome, outcome: { kind: "binary" as const, value: false } } : outcome,
    ),
  )
}

function lastTaskMissing(bundle: Bundle): Bundle {
  return withOutcomes(
    bundle,
    bundle.outcomes.map((outcome, index) =>
      index === bundle.outcomes.length - 1
        ? { ...outcome, outcome: { kind: "unknown" as const, reason: "infra" } }
        : outcome,
    ),
  )
}

function withOutcomes(bundle: Bundle, outcomes: Bundle["outcomes"]): Bundle {
  const { content_digest: _digest, ...unsealed } = { ...bundle, outcomes }
  return { ...unsealed, content_digest: calculateVerifierEvidenceDigest(unsealed) }
}

/** With 4 held-in tasks, 4 wins meet the improvement rule of each plan and 3 wins do not. */
const AT_BOUNDARY = { same_batch: 4, held_in: 4, held_out: 2 } as const
const BELOW_BOUNDARY = { same_batch: 3, held_in: 3, held_out: 2 } as const
const NO_DIFFERENCE = { same_batch: 0, held_in: 0, held_out: 0 } as const

describe("local execution evidence classification of a better and an unchanged run", () => {
  it.each([
    {
      plan: "v5",
      run: AT_BOUNDARY,
      sealed: "indeterminate",
      classification: "improvement_observed",
      exitCode: 4,
    },
    {
      plan: "v5",
      run: NO_DIFFERENCE,
      sealed: "rejected",
      classification: "rejected",
      exitCode: 3,
    },
  ] as const)(
    "gives a $plan plan $classification and exit code $exitCode",
    async ({ plan: planSchema, run, sealed, classification, exitCode }) => {
      const { root, result } = await storedRun(planSchema, { arm: differences(run) })
      expect(result.cycle.classification).toBe(sealed)

      for (const action of ["cycle", "gate", "report"] as const) {
        expect(await localRunView(root, result, action)).toMatchObject({
          schema: "goppi.local_run_view.v6",
          classification,
          quality_exit_code: exitCode,
          observed_change: classification === "improvement_observed" ? "better" : "unchanged",
          comparison_result: classification === "improvement_observed" ? "better" : "unchanged",
          comparison_result_reason:
            classification === "improvement_observed"
              ? "improvement_rule_met"
              : "no_observed_difference",
          hard_failures: [],
        })
      }
    },
  )

  it("tells a person to review an observed improvement and authorizes nothing", async () => {
    const { root, result } = await storedRun("v5", { arm: differences(AT_BOUNDARY) })
    const gate = await localRunView(root, result, "gate")

    expect(gate.next_action).toBe(REVIEW_OBSERVED_IMPROVEMENT)
    expect(gate).not.toHaveProperty("merge_authorized")
    const human = renderApplicationCommand(commandResult(gate))
    expect(human).toContain("improvement_observed (command completed; quality exit 4)")
    expect(human).toContain(`Next: ${REVIEW_OBSERVED_IMPROVEMENT}\n`)
    expect(human).toContain(
      "Comparison result: better (held-in passed its screen and met the improvement rule, and the last evaluated stage agrees; not confirmed)\n",
    )
    expect(human).not.toContain("Required conditions:")
    const report = await localRunView(root, result, "report")
    expect(report.markdown).toContain(
      "- Local execution evidence classification: **improvement_observed**\n- Comparison result: better (held-in passed its screen and met the improvement rule, and the last evaluated stage agrees; not confirmed)\n- Cut answers: not checked.\n- Paired: ",
    )
  })
})

describe("comparison result of a local run", () => {
  it.each(["v5"] as const)(
    "exchanges better and worse when the two arms of a %s plan are exchanged, on each side of the pass boundary",
    async (planSchema) => {
      const atBoundary = await comparison(planSchema, AT_BOUNDARY)
      const atBoundaryExchanged = await comparison(planSchema, exchanged(AT_BOUNDARY))
      const belowBoundary = await comparison(planSchema, BELOW_BOUNDARY)
      const belowBoundaryExchanged = await comparison(planSchema, exchanged(BELOW_BOUNDARY))

      expect(atBoundary).toMatchObject({
        comparison_result: "better",
        comparison_result_reason: "improvement_rule_met",
      })
      expect(atBoundaryExchanged).toMatchObject({
        comparison_result: "worse",
        comparison_result_reason: "decline_rule_met",
      })
      // One win below the boundary, neither direction meets the rule. The two runs stay
      // `unchanged`, and the reason keeps the observed direction.
      expect(belowBoundary).toMatchObject({
        observed_change: "better",
        comparison_result: "unchanged",
        comparison_result_reason: "observed_better_rule_not_met",
      })
      expect(belowBoundaryExchanged).toMatchObject({
        observed_change: "worse",
        comparison_result: "unchanged",
        comparison_result_reason: "observed_worse_rule_not_met",
      })
    },
  )

  it("does not call an observed decline worse when the rule is not met with the arms exchanged", async () => {
    const gate = await comparison("v5", exchanged(BELOW_BOUNDARY))

    // With a declared criterion (plan v3), a candidate that does not meet the improvement rule is
    // sealed `rejected`. So `rejected` does not mean worse; the comparison result tells them apart.
    expect(gate).toMatchObject({
      classification: "rejected",
      quality_exit_code: 3,
      observed_change: "worse",
      comparison_result: "unchanged",
    })
    expect(renderApplicationCommand(commandResult(gate))).toContain(
      `Comparison result: unchanged (observed worse, but the improvement rule was not met with the two arms exchanged; ${NOT_PROOF})\n`,
    )
  })

  it("names a worse run and an unchanged run differently when both are sealed rejected", async () => {
    const worse = await comparison("v5", exchanged(AT_BOUNDARY))
    const unchanged = await comparison("v5", NO_DIFFERENCE)

    expect(worse).toMatchObject({
      classification: "rejected",
      quality_exit_code: 3,
      comparison_result: "worse",
    })
    expect(unchanged).toMatchObject({
      classification: "rejected",
      quality_exit_code: 3,
      comparison_result: "unchanged",
      comparison_result_reason: "no_observed_difference",
    })
    expect(renderApplicationCommand(commandResult(worse))).toContain(
      "Comparison result: worse (the last evaluated stage meets the improvement rule with the two arms exchanged)\n",
    )
    expect(renderApplicationCommand(commandResult(unchanged))).toContain(
      `Comparison result: unchanged (no observed difference; ${NOT_PROOF})\n`,
    )
  })

  it("calls a positive difference unchanged when held-in did not meet the rule, and says why", async () => {
    const { root, result } = await storedRun("v5", { arm: differences(BELOW_BOUNDARY) })
    const gate = await localRunView(root, result, "gate")

    expect(heldInClassification(result)).not.toBe("screened")
    expect(gate).toMatchObject({
      classification: "rejected",
      quality_exit_code: 3,
      observed_change: "better",
      comparison_result: "unchanged",
      comparison_result_reason: "observed_better_rule_not_met",
    })
    expect(renderApplicationCommand(commandResult(gate))).toContain(
      `Comparison result: unchanged (observed better, but the improvement rule was not met; ${NOT_PROOF})\n`,
    )
  })

  it.each([
    { heldOut: -1, reason: "held_in_met_held_out_opposite" },
    { heldOut: 0, reason: "held_in_met_held_out_no_difference" },
  ] as const)(
    "separates held-in that met the rule from held-out with difference $heldOut",
    async ({ heldOut, reason }) => {
      const { root, result } = await storedRun("v5", {
        arm: differences({ same_batch: 4, held_in: 4, held_out: heldOut }),
      })
      const gate = await localRunView(root, result, "gate")

      expect(heldInClassification(result)).toBe("screened")
      expect(gate).toMatchObject({
        classification: "indeterminate",
        quality_exit_code: 2,
        comparison_result: "unchanged",
        comparison_result_reason: reason,
      })
      expect(renderApplicationCommand(commandResult(gate))).toContain(NOT_PROOF)
    },
  )

  it.each([
    { run: BELOW_BOUNDARY, result: "unchanged", reason: "observed_better_rule_not_met" },
    { run: AT_BOUNDARY, result: "better", reason: "improvement_rule_met" },
    // Held-out has 2 pairs and cannot meet the rule. The held-in stage is `worse` alone.
    { run: exchanged(AT_BOUNDARY), result: "worse", reason: "held_in_decline_rule_met" },
  ] as const)(
    "reads the rule from the held-in counts when the gate policy seals no held-in improvement claim ($reason)",
    async ({ run, result: comparisonResult, reason }) => {
      const { root, result } = await storedRun(
        "v5",
        { arm: differences(run) },
        withHeldInClaims("data_completeness"),
      )
      const gate = await localRunView(root, result, "gate")

      // The held-in stage is screened without the improvement rule. The comparison result still
      // reads the rule. The classification needs the sealed claim, so it is not
      // `improvement_observed` and the exit code is not 4.
      expect(heldInClassification(result)).toBe("screened")
      expect(gate).toMatchObject({
        classification: "indeterminate",
        quality_exit_code: 2,
        comparison_result: comparisonResult,
        comparison_result_reason: reason,
      })
      const decision =
        "Decision: the classification is indeterminate, not improvement_observed. The comparison result is not the decision.\n"
      const human = renderApplicationCommand(commandResult(gate))
      if (comparisonResult === "better") expect(human).toContain(decision)
      else expect(human).not.toContain("Decision:")
    },
  )

  it.each(["evaluation_reliability", "non_regression"] as const)(
    "does not call a run better when held-in met the rule but did not pass its screen (%s)",
    async (claim) => {
      // Held-in does not measure the second claim, so the cycle ends there as `indeterminate`.
      const { root, result } = await storedRun(
        "v5",
        { arm: differences(AT_BOUNDARY) },
        withHeldInClaims("target_improvement", claim),
      )
      const gate = await localRunView(root, result, "gate")

      expect(heldInClassification(result)).toBe("indeterminate")
      expect(result.cycle.stage_artifacts.map(({ stage }) => stage)).not.toContain("held_out")
      expect(gate).toMatchObject({
        classification: "indeterminate",
        quality_exit_code: 2,
        observed_change: "better",
        comparison_result: "unchanged",
        comparison_result_reason: "improvement_rule_met_not_screened",
      })
      const human = renderApplicationCommand(commandResult(gate))
      expect(human).toContain(
        `Comparison result: unchanged (held-in met the improvement rule, but it did not pass its screen; ${NOT_PROOF})\n`,
      )
      expect(human).not.toContain("Decision:")
    },
  )

  it.each([-1, 0, 1, 2])(
    "calls a held-in decline worse when held-out has difference %s",
    async (heldOut) => {
      const { root, result } = await storedRun(
        "v5",
        { arm: differences({ same_batch: 0, held_in: -4, held_out: heldOut }) },
        withHeldInClaims("data_completeness"),
      )
      const gate = await localRunView(root, result, "gate")

      expect(heldInClassification(result)).toBe("screened")
      expect(gate).toMatchObject({
        classification: "indeterminate",
        quality_exit_code: 2,
        observed_change: heldOut > 0 ? "better" : heldOut < 0 ? "worse" : "unchanged",
        comparison_result: "worse",
        comparison_result_reason: "held_in_decline_rule_met",
      })
      expect(renderApplicationCommand(commandResult(gate))).toContain(
        "Comparison result: worse (held-in meets the improvement rule with the two arms exchanged)\n",
      )
    },
  )

  it("calls a paused run worse when held-in declined, and keeps its classification", async () => {
    const { root, result } = await storedRun(
      "v5",
      {
        arm: differences({ same_batch: 0, held_in: -4, held_out: 0 }),
        pauseAfterStage: "held_in",
      },
      withHeldInClaims("data_completeness"),
    )

    const gate = await localRunView(root, result, "gate")
    expect(gate).toMatchObject({
      classification: "screened",
      quality_exit_code: 0,
      comparison_result: "worse",
      comparison_result_reason: "decline_rule_met",
    })
    // Exit code 0 and `worse` stand in one output. The next line says which one is the decision.
    const decision =
      "Decision: the classification is screened, with quality exit 0. The comparison result is not the decision."
    expect(renderApplicationCommand(commandResult(gate))).toContain(
      `Comparison result: worse (the last evaluated stage meets the improvement rule with the two arms exchanged)\n${decision}\n`,
    )
    const report = await localRunView(root, result, "report")
    expect(report.markdown).toContain(`- ${decision}\n`)
  })

  it("adds the decision line to a worse run only when its exit code is 0", () => {
    for (const reason of ["decline_rule_met", "held_in_decline_rule_met"] as const)
      for (const classification of LocalRunClassificationSchema.options) {
        const lines = localRunComparisonLines({ classification, comparison_result_reason: reason })
        const exitsWithZero = LOCAL_RUN_QUALITY_EXIT_CODES[classification] === 0
        expect(lines.slice(1)).toEqual(
          exitsWithZero
            ? [
                `Decision: the classification is ${classification}, with quality exit 0. The comparison result is not the decision.`,
              ]
            : [],
        )
      }
    // A paused run without a decline has no such line.
    expect(
      localRunComparisonLines({
        classification: "screened",
        comparison_result_reason: "sealed_classification_applies",
      }),
    ).toHaveLength(1)
  })

  it.each([
    { heldIn: 4, name: "improvement" },
    { heldIn: 0, name: "result without a difference" },
  ])("calls a held-out decline worse after a held-in $name", async ({ heldIn }) => {
    // Held-out has 2 pairs. With this alpha, 2 losses of 2 meet the rule.
    const authoring = withHeldInClaims("data_completeness")
    const { root, result } = await storedRun(
      "v5",
      { arm: differences({ same_batch: 0, held_in: heldIn, held_out: -2 }) },
      {
        ...authoring,
        measurement_policy: {
          ...authoring.measurement_policy,
          fixed_horizon: { ...authoring.measurement_policy.fixed_horizon, alpha: 0.25 },
        },
      },
    )
    const gate = await localRunView(root, result, "gate")

    expect(gate).toMatchObject({
      classification: "indeterminate",
      quality_exit_code: 2,
      comparison_result: "worse",
      comparison_result_reason: "decline_rule_met",
      accounting: { observed_effect: { stage: "held_out" } },
    })
  })

  it("does not call a held-in decline worse one loss below the rule", async () => {
    const { root, result } = await storedRun(
      "v5",
      { arm: differences({ same_batch: 0, held_in: -3, held_out: -1 }) },
      withHeldInClaims("data_completeness"),
    )

    expect(await localRunView(root, result, "gate")).toMatchObject({
      comparison_result: "unchanged",
      comparison_result_reason: "observed_worse_rule_not_met",
    })
  })

  it.each(["held_in", "held_out"] as const)(
    "gives no comparison result when one %s pair is missing",
    async (stage) => {
      const { root, result } = await storedRun("v5", {
        arm: (variant, bundle) => {
          const armed = differences(AT_BOUNDARY)(variant, bundle)
          return variant === "candidate" && armed.outcomes[0]?.split === stage
            ? lastTaskMissing(armed)
            : armed
        },
      })
      const gate = await localRunView(root, result, "gate")

      // Each other pair of the run is better. Only the missing pair stops the result.
      expect(gate).toMatchObject({
        classification: "incomplete",
        quality_exit_code: 2,
        observed_change: "incomplete",
        comparison_result: "not_available",
        comparison_result_reason: "evidence_incomplete",
        accounting: { missing: 1, observed_effect: { stage: "held_out" } },
      })
      expect(gate.accounting.observed_effect).toHaveProperty("estimate", 1)
    },
  )

  it("says that held-in was not evaluated when a better run stops before held-in", async () => {
    // The same-batch screen needs a claim that same-batch does not measure, so the cycle ends
    // there as `indeterminate`.
    const authoring = fixtureAuthoring("v5", 1)
    const { root, result } = await storedRun(
      "v5",
      { arm: differences(AT_BOUNDARY) },
      {
        ...authoring,
        gate_policy: {
          ...authoring.gate_policy,
          required_claims: {
            ...authoring.gate_policy.required_claims,
            same_batch: [{ claim_id: "target_improvement", effect: "validity" }],
          },
        },
      },
    )
    const gate = await localRunView(root, result, "gate")

    expect(heldInClassification(result)).toBeUndefined()
    expect(gate).toMatchObject({
      classification: "indeterminate",
      quality_exit_code: 2,
      observed_change: "better",
      comparison_result: "unchanged",
      comparison_result_reason: "observed_better_held_in_not_evaluated",
    })
    expect(renderApplicationCommand(commandResult(gate))).toContain(
      `Comparison result: unchanged (observed better, but held-in was not evaluated, so the improvement rule was not read; ${NOT_PROOF})\n`,
    )
  })

  it("cannot seal a stage with a policy alpha of 0.5 or more", async () => {
    // With such an alpha, one set of counts could meet the mid-p rule of policy v1 in the two
    // directions. The measurement receipt refuses it, so no comparison result reads such a policy.
    const authoring = fixtureAuthoring("v5", 1)
    for (const alpha of [0.5, 0.6])
      await expect(
        storedRun(
          "v5",
          { arm: differences(NO_DIFFERENCE) },
          {
            ...authoring,
            measurement_policy: {
              ...authoring.measurement_policy,
              fixed_horizon: { ...authoring.measurement_policy.fixed_horizon, alpha },
            },
          },
        ),
      ).rejects.toThrow()
  })

  it("says in each unchanged reason that it is not proof of no difference", () => {
    const reasons = Object.values(LOCAL_RUN_COMPARISON_RESULT_REASONS)
    const unchanged = reasons.filter(({ result }) => result === "unchanged")

    expect(unchanged).toHaveLength(9)
    for (const { text } of unchanged) expect(text).toContain(NOT_PROOF)
    for (const { result, text } of reasons)
      expect(text.startsWith(`${result.replace("_", " ")} (`)).toBe(true)
  })

  it("has no comparison result for a paused or an incomplete run", async () => {
    const paused = await storedRun("v5", {
      arm: differences(AT_BOUNDARY),
      pauseAfterStage: "held_in",
    })
    expect(await localRunView(paused.root, paused.result, "gate")).toMatchObject({
      classification: "screened",
      quality_exit_code: 0,
      observed_change: "better",
      comparison_result: "not_available",
      comparison_result_reason: "sealed_classification_applies",
    })

    const partial = await storedRun("v5", {
      arm: differences(AT_BOUNDARY),
      stop: { stage: "held_out", limitation: "The held-out stage closed before it was complete." },
    })
    expect(await localRunView(partial.root, partial.result, "gate")).toMatchObject({
      classification: "incomplete",
      quality_exit_code: 2,
      observed_change: "incomplete",
      comparison_result: "not_available",
      comparison_result_reason: "evidence_incomplete",
      hard_failures: [],
    })
  })
})

describe("hard failure of a local run", () => {
  // `budget_exceeded`: held-in was better, and then the run reached its cost cap.
  it.each(["evalset_access", "budget_exceeded"] as const)(
    "shows the hard failure %s next to the comparison result as a separate fact",
    async (failure) => {
      const { root, result } = await storedRun("v5", {
        arm: differences(AT_BOUNDARY),
        stop: {
          stage: "held_out",
          limitation: "The held-out stage closed for a hard failure.",
          hardFailures: [failure],
        },
      })
      const gate = await localRunView(root, result, "gate")

      expect(gate).toMatchObject({
        classification: "rejected",
        quality_exit_code: 3,
        comparison_result: "not_available",
        comparison_result_reason: "stage_closed",
        hard_failures: [failure],
      })
      expect(renderApplicationCommand(commandResult(gate))).toContain(
        `Comparison result: not available (a stage closed before its evaluation)\nRequired conditions: failed (hard failures: ${failure}); the comparison result does not change this rejection\n`,
      )
      const report = await localRunView(root, result, "report")
      expect(report.markdown).toContain(
        `- Comparison result: not available (a stage closed before its evaluation)\n- Required conditions: failed (hard failures: ${failure}); the comparison result does not change this rejection\n- Cut answers: not checked.\n- Paired: `,
      )
    },
  )

  it("never shows a comparison result alone when a hard failure exists", () => {
    const required =
      "Required conditions: failed (hard failures: budget_exceeded, gates_access); the comparison result does not change this rejection"
    for (const reason of LocalRunComparisonResultReasonSchema.options) {
      const lines = localRunComparisonLines({
        classification: "rejected",
        comparison_result_reason: reason,
        hard_failures: ["budget_exceeded", "gates_access"],
      })

      expect(lines.slice(0, 2)).toEqual([
        `Comparison result: ${LOCAL_RUN_COMPARISON_RESULT_REASONS[reason].text}`,
        required,
      ])
      // A better comparison result of a rejected run also says that it is not the decision.
      expect(lines.slice(2)).toEqual(
        reason === "improvement_rule_met"
          ? [
              "Decision: the classification is rejected, not improvement_observed. The comparison result is not the decision.",
            ]
          : [],
      )
      expect(
        localRunComparisonLines({
          classification: "improvement_observed",
          comparison_result_reason: reason,
          hard_failures: [],
        }),
      ).toEqual([lines[0]])
    }
    // The hard failure line does not depend on a comparison result.
    expect(
      localRunComparisonLines({
        classification: "rejected",
        hard_failures: ["budget_exceeded", "gates_access"],
      }),
    ).toEqual([required])
  })

  it("refuses a v6 view without its comparison result, a matching reason or hard failures", async () => {
    const { root, result } = await storedRun("v5", { arm: differences(AT_BOUNDARY) })
    const gate = await localRunView(root, result, "gate")
    const { comparison_result_reason: _reason, ...withoutReason } = gate
    const { hard_failures: _failures, ...withoutHardFailures } = gate
    const { comparison_result: _result, ...withoutResult } = gate

    expect(HumanLocalRunViewSchema.safeParse(gate).success).toBe(true)
    expect(HumanLocalRunViewSchema.safeParse(withoutReason).success).toBe(false)
    expect(HumanLocalRunViewSchema.safeParse(withoutHardFailures).success).toBe(false)
    expect(HumanLocalRunViewSchema.safeParse(withoutResult).success).toBe(false)
    expect(HumanLocalRunViewSchema.safeParse({ ...gate, comparison_result: "worse" }).success).toBe(
      false,
    )
  })
})

describe("exit code of goppi gate for a run view that it cannot read", () => {
  type Data = Record<string, unknown>
  let stored: Promise<Data> | undefined
  const without = (key: string) => (view: Data) =>
    Object.fromEntries(Object.entries(view).filter(([name]) => name !== key))
  const run = async (data: unknown, argv: readonly string[] = ["gate", "--run", "split"]) => {
    const output = { stdout: "", stderr: "" }
    const exitCode = await runCli(
      argv,
      {
        cwd: tmpdir(),
        env: {},
        platform: "linux",
        nodeVersion: process.version,
        stdout: (text) => {
          output.stdout += text
        },
        stderr: (text) => {
          output.stderr += text
        },
      },
      async () => commandResult(data),
    )
    return { exitCode, ...output }
  }

  it.each([
    ["no comparison result", without("comparison_result"), "comparison result"],
    ["no reason", without("comparison_result_reason"), "reason of that result"],
    ["no hard failures", without("hard_failures"), "hard failures"],
    [
      "a reason of another result",
      (view: Data) => ({ ...view, comparison_result: "worse" }),
      "the reason of that result",
    ],
    [
      "a later schema name",
      (view: Data) => ({ ...view, schema: "goppi.local_run_view.v8" }),
      "schema",
    ],
    ["no schema name", without("schema"), "schema"],
    ["no quality exit code", without("quality_exit_code"), "quality_exit_code"],
    [
      "only the mark command_completed",
      (view: Data) => without("schema")(without("quality_exit_code")(view)),
      "schema",
    ],
    [
      "only the mark quality_exit_code",
      (view: Data) => without("schema")(without("command_completed")(view)),
      "schema",
    ],
    [
      "only the mark schema",
      (view: Data) => without("quality_exit_code")(without("command_completed")(view)),
      "quality_exit_code",
    ],
    [
      "a quality exit code of another classification",
      (view: Data) => ({ ...view, classification: "rejected" }),
      "quality_exit_code",
    ],
  ])("exits with 3 for a view with %s", async (_name, change, cause) => {
    stored ??= storedRun("v5", { arm: differences(AT_BOUNDARY) }).then(({ root, result }) =>
      localRunView(root, result, "gate"),
    )
    const view: Data = await stored
    expect((await run(view)).exitCode).toBe(4)

    const human = await run(change(view), ["gate", "--run", "split", "--human"])
    expect(human.exitCode).toBe(3)
    expect(human.stdout).toContain("the local run view cannot be read")
    expect(human.stdout).toMatch(new RegExp(`^Cause: .*${cause}`, "mu"))
    expect(human.stdout).not.toContain("improvement_observed")

    for (const format of ["--json", "--json-envelope"]) {
      const json = await run(change(view), ["gate", "--run", "split", format])
      expect(json.exitCode).toBe(3)
      expect(json.stderr).toBe(`${human.stdout.trimEnd()}\n`)
      // A program that reads only stdout gets a refusal, and nothing of the view.
      const printed = JSON.parse(json.stdout)
      expect(printed).toMatchObject({
        command: "gate",
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
      })
      expect(printed.data).toMatchObject({
        failure_code: "LOCAL_RUN_VIEW_UNREADABLE",
        causes: expect.arrayContaining([expect.stringContaining(cause)]),
        remediation:
          "Keep the stored run and report this as a goppi defect, with the cause above. A new run can fail in the same way and can cost money.",
      })
      expect(json.stdout).not.toMatch(/"(classification|quality_exit_code|comparison_result)"/u)
      expect(json.stdout).not.toContain("improvement_observed")

      // A view that it can read stays as it is.
      const good = await run(view, ["gate", "--run", "split", format])
      expect(good).toMatchObject({ exitCode: 4, stderr: "" })
      expect(JSON.parse(good.stdout)).toEqual(commandResult(view))
    }
  })

  it("keeps exit code 0 for a successful result that is not a run view", async () => {
    // The gate of the fixture pilot and an earlier result without a view.
    for (const data of [
      { action: "gate", synthetic_only: true, classification: "indeterminate" },
      { classification: "indeterminate" },
    ])
      expect(await run(data)).toMatchObject({ exitCode: 0, stderr: "" })
    const help = await runCli(["gate", "--help"], {
      cwd: tmpdir(),
      env: {},
      platform: "linux",
      nodeVersion: process.version,
      stdout: () => {},
      stderr: () => {},
    })
    expect(help).toBe(0)
  })
})

async function comparison(planSchema: "v5", run: Differences) {
  const { root, result } = await storedRun(planSchema, { arm: differences(run) })
  return await localRunView(root, result, "gate")
}

/** The fixture gate policy with only these claims in the held-in screen. */
function withHeldInClaims(...claims: readonly string[]) {
  const authoring = fixtureAuthoring("v5", 1)
  return {
    ...authoring,
    gate_policy: {
      ...authoring.gate_policy,
      required_claims: {
        ...authoring.gate_policy.required_claims,
        held_in: claims.map((claim_id) => ({ claim_id, effect: "validity" })),
      },
    },
  }
}

function heldInClassification(result: Awaited<ReturnType<typeof loadLocalRunResult>>) {
  const stage = result.cycle.stage_artifacts.find((artifact) => artifact.stage === "held_in")
  return stage?.status === "evaluated" ? stage.decision.classification : undefined
}

async function storedRun(
  planSchema: "v5",
  options: CycleOptions,
  authoring: unknown = fixtureAuthoring(planSchema, 1),
) {
  const root = await mkdtemp(join(tmpdir(), "goppi-improvement-observed-"))
  roots.add(root)
  const { plan, cycle } = await runFixtureCycle(root, authoring, options)
  const reservation = await reserveFixtureRun(root, plan, cycle, "split")
  const common = {
    reservation,
    cycle,
    profile: "synthetic_conformance" as const,
    observations: [],
  }
  await publishHistoricalLocalRunResult(
    root,
    cycle.schema === "goppi.manual_cycle_result.v2"
      ? { schema: "goppi.local_run_result.v2" as const, ...common }
      : { schema: "goppi.local_run_result.v1" as const, ...common },
    FIXTURE_KEY,
  )
  return { root, result: await loadLocalRunResult(root, "split", FIXTURE_KEY) }
}

function commandResult(view: unknown) {
  return sealApplicationCommandResult({
    schema: "goppi.command_result.v1",
    command: "gate",
    status: "success",
    code: "COMMAND_COMPLETED",
    exit_code: 0,
    data: view,
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
  })
}
