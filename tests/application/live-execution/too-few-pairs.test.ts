import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { LOCAL_RUN_COMPARISON_RESULT_REASONS } from "../../../src/application/local-run-classification.js"
import { partitionEvalset } from "../../../src/evalset/split.js"
import { EvalsetSchema } from "../../../src/evalset/types.js"
import { createEvalset } from "../../evalset/fixtures.js"
import {
  FOUR_EXPLORE_CASES,
  type PairedOutcome,
  type StageOutcomes,
  storePairedOutcomeRun,
} from "./paired-outcome-fixtures.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

type Options = NonNullable<Parameters<typeof storePairedOutcomeRun>[2]>

/** 4 pairs in `same_batch` and in held-in, and 2 pairs in held-out. */
const run = (
  heldIn: readonly PairedOutcome[],
  heldOut: readonly PairedOutcome[] = ["pass", "pass"],
): StageOutcomes => ({ same_batch: heldIn, held_in: heldIn, held_out: heldOut })

const THREE_WINS = ["better", "better", "better", "pass"] as const
const FOUR_WINS = ["better", "better", "better", "better"] as const
const THREE_LOSSES = ["worse", "worse", "worse", "pass"] as const
const FOUR_LOSSES = ["worse", "worse", "worse", "worse"] as const
const FOUR_TIES = ["pass", "pass", "pass", "pass"] as const

describe("a run in which too few pairs stop the improvement rule", () => {
  it.each([
    // One pair below the minimum, at the minimum, and one pair above it.
    [5, THREE_WINS, "observed_better_too_few_pairs"],
    [4, THREE_WINS, "observed_better_rule_not_met"],
    [3, THREE_WINS, "observed_better_rule_not_met"],
    [5, THREE_LOSSES, "observed_worse_too_few_pairs"],
    [4, THREE_LOSSES, "observed_worse_rule_not_met"],
    [3, THREE_LOSSES, "observed_worse_rule_not_met"],
    // The best and the worst result there is.
    [5, FOUR_WINS, "observed_better_too_few_pairs"],
    [4, FOUR_WINS, "held_in_met_held_out_no_difference"],
    [5, FOUR_LOSSES, "observed_worse_too_few_pairs"],
    [4, FOUR_LOSSES, "decline_rule_met"],
    // More pairs without a difference do not meet the rule, so the minimum is not the cause.
    [5, FOUR_TIES, "no_observed_difference"],
  ] as const)("minimum %i with the 4 pairs %j gives %s", async (minimumPairs, pairs, reason) => {
    const { view, screen } = await stored(run(pairs), { minimumPairs })

    expect(view.comparison_result_reason).toBe(reason)
    expect(view.comparison_result).toBe(LOCAL_RUN_COMPARISON_RESULT_REASONS[reason].result)
    expect(screen).toContain(
      `Comparison result: ${LOCAL_RUN_COMPARISON_RESULT_REASONS[reason].text}\n`,
    )
  })

  it("keeps the classification and the exit code of a run without enough evidence", async () => {
    const { view } = await stored(run(FOUR_WINS), { minimumPairs: 5 })

    expect(view).toMatchObject({
      classification: "indeterminate",
      quality_exit_code: 2,
      comparison_result: "unchanged",
    })
  })

  it("does not name the minimum when it is met but no result of so few pairs meets the rule", async () => {
    const wins = ["better", "better"] as const
    const { view } = await stored(run(wins, ["pass"]), {
      cases: casesBySplit(2, 1),
      minimumPairs: 1,
    })

    expect(view.comparison_result_reason).toBe("observed_better_rule_not_met")
  })

  it.each([
    ["better", "observed_better_rule_not_met"],
    ["worse", "observed_worse_rule_not_met"],
  ] as const)(
    "does not name the minimum when held-in has other scores than pass or fail (%s)",
    async (outcome, reason) => {
      const { view } = await stored(
        {
          same_batch: [outcome, outcome, outcome, "pass"],
          held_in: [outcome, outcome, outcome, "scalar"],
          held_out: ["pass", "pass"],
        },
        { minimumPairs: 5 },
      )

      expect(view.accounting).toMatchObject({ missing: 0 })
      expect(view.accounting.pair_outcomes?.map(({ stage }) => stage)).toEqual(["same_batch"])
      expect(view.comparison_result_reason).toBe(reason)
    },
  )

  it("names a missing pair and not the minimum when a pair is missing", async () => {
    const { view } = await stored(run(["better", "better", "better", "candidate_missing"]), {
      minimumPairs: 4,
    })

    expect(view.comparison_result_reason).toBe("evidence_incomplete")
  })
})

describe("too few pairs in one of the two stages that a decline reads", () => {
  const throughHeldOut = { screenWithoutImprovement: true } as const

  it.each([
    // Held-in has the minimum and could have met the rule. Only held-out has too few pairs.
    [4, "observed_worse_rule_not_met"],
    [5, "observed_worse_too_few_pairs"],
    [2, "observed_worse_rule_not_met"],
  ] as const)(
    "minimum %i with 4 held-in and 2 held-out pairs gives %s",
    async (minimum, reason) => {
      const { view } = await stored(run(FOUR_TIES, ["worse", "pass"]), {
        ...throughHeldOut,
        minimumPairs: minimum,
      })

      expect(view.accounting.observed_effect).toMatchObject({ stage: "held_out" })
      expect(view.comparison_result_reason).toBe(reason)
    },
  )

  it("does not name the minimum when only held-in has too few pairs", async () => {
    const { view } = await stored(run(["pass", "pass"], ["worse", "pass", "pass", "pass"]), {
      ...throughHeldOut,
      cases: casesBySplit(2, 4),
      minimumPairs: 4,
    })

    expect(view.accounting.pair_outcomes?.map((entry) => entry.complete_pairs)).toEqual([2, 2, 4])
    expect(view.comparison_result_reason).toBe("observed_worse_rule_not_met")
  })

  it("reads only held-in for an observed improvement", async () => {
    const { view } = await stored(run(FOUR_TIES, ["better", "better"]), {
      ...throughHeldOut,
      minimumPairs: 4,
    })

    // Held-out has 2 pairs, but the rule for an improvement does not read it.
    expect(view.accounting.observed_effect).toMatchObject({ stage: "held_out" })
    expect(view.comparison_result_reason).toBe("observed_better_rule_not_met")
  })
})

async function stored(outcomes: StageOutcomes, options: Options) {
  const root = await mkdtemp(join(tmpdir(), "goppi-too-few-pairs-"))
  roots.add(root)
  const stores = await storePairedOutcomeRun(root, outcomes, {
    cases: FOUR_EXPLORE_CASES,
    ...options,
  })
  return { view: await stores.read("gate"), screen: await stores.screen("gate") }
}

/** The first case IDs that give this number of held-in and held-out cases. */
function casesBySplit(explore: number, confirm: number): readonly string[] {
  const ids = Array.from({ length: 40 }, (_, index) => `case-${String(index + 1).padStart(3, "0")}`)
  const { assignments } = partitionEvalset(EvalsetSchema.parse(createEvalset(ids))).receipt
  const first = (split: "explore" | "confirm", count: number) =>
    assignments.filter((item) => item.split === split).slice(0, count)
  return [...first("explore", explore), ...first("confirm", confirm)]
    .map((item) => item.case_id)
    .toSorted()
}
