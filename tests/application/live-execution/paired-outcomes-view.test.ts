import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { HumanLocalRunViewSchema } from "../../../src/application/command-presentation.js"
import { runCli } from "../../../src/cli/run.js"
import {
  FOUR_EXPLORE_CASES,
  gateResult,
  type PairedOutcome,
  renderView,
  storePairedOutcomeRun,
} from "./paired-outcome-fixtures.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

/** The same outcomes in `same_batch` and `held_in`. A run with no difference ends at `held_in`. */
const explore = (
  pairs: readonly PairedOutcome[],
  heldOut: readonly PairedOutcome[] = ["pass"],
) => ({ same_batch: pairs, held_in: pairs, held_out: heldOut })

const ALL_PASS = explore(["pass", "pass", "pass"])
const TWO_BOTH_FAIL = explore(["fail", "pass", "pass"])
const TWO_EACH_WAY = explore(["better", "worse", "pass"])

const FOUR_WINS = ["better", "better", "better", "better"] as const
const FOUR_LOSSES = ["worse", "worse", "worse", "worse"] as const
const HEADING = "Pair outcomes by stage"

describe("pair outcomes of a run with no difference", () => {
  it("shows three different gate screens for the three causes", async () => {
    const screens = await Promise.all(
      [ALL_PASS, TWO_BOTH_FAIL, TWO_EACH_WAY].map(async (run) =>
        maskIdentity(await (await stored(run)).screen("gate")),
      ),
    )

    for (const screen of screens) {
      expect(screen).toContain("Pairs: 6; missing: 0\n")
      expect(screen).toContain("Observed change: unchanged\n")
    }
    expect(new Set(screens).size).toBe(3)
    expect(screens[1]).toContain(
      [
        "Pair outcomes by stage (baseline to candidate; one pair per task):",
        "same_batch: 3 of 3 pairs complete. Both failed: 1. Both passed: 2. Fail to pass: 0. Pass to fail: 0.",
        "held_in: 3 of 3 pairs complete. Both failed: 1. Both passed: 2. Fail to pass: 0. Pass to fail: 0. Observed change reads this stage.",
        "Observed change: unchanged",
      ].join("\n"),
    )
    expect(screens[2]).toContain(
      "held_in: 3 of 3 pairs complete. Both failed: 0. Both passed: 1. Fail to pass: 1. Pass to fail: 1. Observed change reads this stage.\n",
    )
  })

  it("shows the four outcomes in the report too", async () => {
    const report = await (await stored(TWO_BOTH_FAIL)).screen("report")

    expect(report).toContain(
      "- held_in: complete primary 3/3; baseline successes 2/3; candidate successes 2/3; observed candidate-minus-baseline difference 0/3; both failed 1; both passed 2; fail to pass 0; pass to fail 0; ",
    )
  })
})

describe("pair outcomes of held-out", () => {
  it("separates held-out pairs that all pass from pairs that fail together", async () => {
    const [allPass, oneBothFail] = await Promise.all(
      [["pass", "pass"] as const, ["pass", "fail"] as const].map((heldOut) =>
        stored(explore(FOUR_WINS, heldOut), { cases: FOUR_EXPLORE_CASES }),
      ),
    )
    const first = maskIdentity((await allPass?.screen("gate")) ?? "")
    const second = maskIdentity((await oneBothFail?.screen("gate")) ?? "")

    for (const screen of [first, second]) {
      expect(screen).toContain("Observed change: unchanged\n")
      // Totals only on pair-outcome lines, and never any held-out case ID anywhere in the output.
      expect(screen).not.toContain("case-002")
      expect(screen).not.toContain("case-005")
      for (const line of screen
        .split("\n")
        .filter((l) => l.startsWith("held_out:") || l.startsWith("held_in:")))
        expect(line).not.toContain("case-0")
    }
    expect(first).toContain("held_out: 2 of 2 pairs complete. Both failed: 0. Both passed: 2. ")
    expect(second).toContain("held_out: 2 of 2 pairs complete. Both failed: 1. Both passed: 1. ")
    expect(second.match(/Observed change reads this stage/gu)).toHaveLength(1)
    expect(second).toMatch(/^held_out: .* Observed change reads this stage\.$/mu)
  })

  it.each([undefined, ["evalset_access"] as const])(
    "has no held-out outcome when held-out closed (hard failures: %j)",
    async (hardFailures) => {
      const run = await stored(explore(FOUR_WINS, ["fail", "fail"]), {
        cases: FOUR_EXPLORE_CASES,
        stop: {
          stage: "held_out",
          limitation: "Held-out closed.",
          ...(hardFailures === undefined ? {} : { hardFailures }),
        },
      })

      expect((await run.read("gate")).accounting.pair_outcomes?.map(({ stage }) => stage)).toEqual([
        "same_batch",
        "held_in",
      ])
      expect(await run.screen("gate")).not.toMatch(/held_out: .*Both failed/u)
    },
  )

  it("has no held-out outcome when no held-out pair is complete", async () => {
    const run = await stored(explore(FOUR_WINS, ["baseline_missing", "candidate_missing"]), {
      cases: FOUR_EXPLORE_CASES,
    })

    const view = await run.read("gate")
    expect(view.accounting.observed_effect).toMatchObject({ stage: "held_in" })
    expect(view.accounting.pair_outcomes?.map(({ stage }) => stage)).toEqual([
      "same_batch",
      "held_in",
    ])
  })
})

describe("pair outcomes next to a comparison result that reads more than one stage", () => {
  it("shows the held-in losses of a run that is observed better and compared worse", async () => {
    const run = await stored(
      {
        same_batch: ["pass", "pass", "pass", "pass"],
        held_in: FOUR_LOSSES,
        held_out: ["better", "better"],
      },
      { cases: FOUR_EXPLORE_CASES, screenWithoutImprovement: true },
    )

    expect(await run.read("gate")).toMatchObject({
      quality_exit_code: 2,
      comparison_result_reason: "held_in_decline_rule_met",
    })
    expect(await run.screen("gate")).toContain(
      [
        "held_in: 4 of 4 pairs complete. Both failed: 0. Both passed: 0. Fail to pass: 0. Pass to fail: 4.",
        "held_out: 2 of 2 pairs complete. Both failed: 0. Both passed: 0. Fail to pass: 2. Pass to fail: 0. Observed change reads this stage.",
        "Observed change: better",
        "Comparison result: worse (held-in meets the improvement rule with the two arms exchanged)",
      ].join("\n"),
    )
  })

  it("shows the losses of same_batch when held-in and held-out won", async () => {
    const run = await stored(
      { same_batch: FOUR_LOSSES, held_in: FOUR_WINS, held_out: ["better", "better"] },
      { cases: FOUR_EXPLORE_CASES },
    )

    expect(await run.read("gate")).toMatchObject({
      classification: "improvement_observed",
      quality_exit_code: 4,
      comparison_result: "better",
    })
    expect(await run.screen("gate")).toContain(
      "same_batch: 4 of 4 pairs complete. Both failed: 0. Both passed: 0. Fail to pass: 0. Pass to fail: 4.\n",
    )
  })

  it("agrees with the decision line of a decline that stopped at the first stage", async () => {
    const run = await stored(
      { same_batch: FOUR_LOSSES, held_in: FOUR_LOSSES, held_out: ["pass", "pass"] },
      { cases: FOUR_EXPLORE_CASES, pauseAfterStage: "same_batch" },
    )

    expect(await run.read("gate")).toMatchObject({
      classification: "screened",
      quality_exit_code: 0,
    })
    expect(await run.screen("gate")).toContain(
      [
        "Pairs: 4; missing: 0",
        "Pair outcomes by stage (baseline to candidate; one pair per task):",
        "same_batch: 4 of 4 pairs complete. Both failed: 0. Both passed: 0. Fail to pass: 0. Pass to fail: 4. Observed change reads this stage.",
        "Observed change: worse",
        "Comparison result: worse (the last evaluated stage meets the improvement rule with the two arms exchanged)",
        "Decision: the classification is screened, with quality exit 0. The comparison result is not the decision.",
      ].join("\n"),
    )
  })
})

describe("what the pair outcomes count", () => {
  it("adds up to the complete pairs of each stage and to the pairs of the run", async () => {
    const runs = await Promise.all([
      stored(TWO_BOTH_FAIL),
      stored(TWO_EACH_WAY),
      stored(explore(["baseline_missing", "fail", "pass"])),
      stored(explore(FOUR_WINS, ["pass", "fail"]), { cases: FOUR_EXPLORE_CASES }),
    ])
    for (const run of runs) {
      const { accounting } = await run.read("gate")
      const stages = accounting.pair_outcomes ?? []
      for (const entry of stages)
        expect(
          entry.both_failed + entry.both_passed + entry.fail_to_pass + entry.pass_to_fail,
        ).toBe(entry.complete_pairs)
      expect(stages.reduce((sum, entry) => sum + entry.complete_pairs, 0)).toBe(accounting.paired)
      // The change on the screen is the one of the last stage in the list.
      expect(accounting.observed_effect).toMatchObject({ stage: stages.at(-1)?.stage })
    }
  })

  it("keeps a missing arm out of the outcomes and on the screen", async () => {
    const screen = await (
      await stored(explore(["baseline_missing", "candidate_missing", "fail"]))
    ).screen("gate")

    expect(screen).toMatch(/^Pairs: \d; missing: [1-9]/mu)
    expect(screen).toContain(
      "same_batch: 1 of 3 pairs complete. Both failed: 1. Both passed: 0. Fail to pass: 0. Pass to fail: 0.\n",
    )
    expect(screen).toContain("Observed change: incomplete\n")
    expect(screen).not.toContain("Observed change reads this stage")
  })

  it.each(["scalar", "baseline_missing"] as const)(
    "shows no outcome and no zero when every pair is %s",
    async (outcome) => {
      const run = await stored(explore([outcome, outcome, outcome]))

      expect((await run.read("gate")).accounting).not.toHaveProperty("pair_outcomes")
      expect(await run.screen("gate")).not.toMatch(/Pair outcomes|Both failed|Fail to pass/u)
      expect(await run.screen("report")).not.toMatch(/both failed|fail to pass/u)
    },
  )

  it("has no entry for a stage with one score that is not pass or fail", async () => {
    const run = await stored({ ...ALL_PASS, held_in: ["scalar", "pass", "pass"] })
    const { accounting } = await run.read("gate")

    // The stage is not measured. `Pairs` still counts its two pass or fail pairs, so the entries
    // add up to less, and no entry hides that.
    expect(accounting.pair_outcomes).toMatchObject([{ stage: "same_batch", complete_pairs: 3 }])
    expect(accounting.paired).toBe(5)
    expect(await run.screen("gate")).toMatch(
      /^same_batch: .* Observed change reads this stage\.$/mu,
    )
  })

  it("counts repeat 0 only, as the observed change does, and says so", async () => {
    const run = await stored(ALL_PASS, { later: explore(["fail", "fail", "fail"], ["fail"]) })
    const screen = await run.screen("gate")

    expect(screen).toContain(
      "Pair outcomes by stage (baseline to candidate; one pair per task, repeat 0 only):\n",
    )
    expect(screen).toContain("Pairs: 6; missing: 0\n")
    expect(screen).toContain("held_in: 3 of 3 pairs complete. Both failed: 0. Both passed: 3. ")
  })
})

describe("a view without pair outcomes", () => {
  it("reads a v6 view without the field as before, with the same exit code", async () => {
    const view = await (await stored(TWO_BOTH_FAIL, { minimumPairs: 4 })).read("gate")
    const { pair_outcomes: _absent, ...accounting } = view.accounting
    const screen = renderView({ ...view, accounting })

    expect(screen).toContain("Pairs: 6; missing: 0\n")
    expect(screen).not.toContain(HEADING)
    expect(screen).not.toContain("Both failed")
    expect(await gateExit({ ...view, accounting })).toEqual(await gateExit(view))
    expect(await gateExit(view)).toEqual({ exitCode: 2, stderr: "" })
  })

  it("refuses outcomes that do not add up to the complete pairs, with exit code 3", async () => {
    const view = await (await stored(TWO_BOTH_FAIL)).read("gate")
    const [first, ...rest] = view.accounting.pair_outcomes ?? []
    const broken = { ...first, both_failed: 0 }

    expect(HumanLocalRunViewSchema.safeParse(view).success).toBe(true)
    const refused = await gateExit({
      ...view,
      accounting: { ...view.accounting, pair_outcomes: [broken, ...rest] },
    })
    expect(refused.exitCode).toBe(3)
    expect(refused.stderr).toContain(
      "the four pair outcomes must add up to the complete pairs of the stage",
    )
  })

  it("refuses more complete pairs than planned pairs, with exit code 3", async () => {
    const refused = await exitWithFirstEntry((entry) => ({ ...entry, planned_pairs: 2 }))

    expect(refused.exitCode).toBe(3)
    expect(refused.stderr).toContain("accounting.pair_outcomes.0: ")
  })

  it("refuses a stage without a complete pair, with exit code 3", async () => {
    // The four outcomes are 0 too, so they add up. Only the smallest value of the field refuses it.
    const refused = await exitWithFirstEntry((entry) => ({
      ...entry,
      complete_pairs: 0,
      both_failed: 0,
      both_passed: 0,
      fail_to_pass: 0,
      pass_to_fail: 0,
    }))

    expect(refused.exitCode).toBe(3)
    expect(refused.stderr).toContain("accounting.pair_outcomes.0.complete_pairs: ")
  })
})

type Entry = Readonly<Record<string, unknown>>

/** Runs `goppi gate --json` on a view that is good except for its first pair outcomes entry. */
async function exitWithFirstEntry(change: (entry: Entry) => Entry) {
  const view = await (await stored(TWO_BOTH_FAIL)).read("gate")
  const [first = {}, ...rest] = view.accounting.pair_outcomes ?? []
  const accounting = { ...view.accounting, pair_outcomes: [change(first), ...rest] }
  return await gateExit({ ...view, accounting })
}

async function gateExit(view: unknown) {
  let stderr = ""
  const exitCode = await runCli(
    ["gate", "--run", "six", "--json"],
    {
      cwd: tmpdir(),
      env: {},
      platform: "linux",
      nodeVersion: process.version,
      stdout: () => {},
      stderr: (text) => {
        stderr += text
      },
    },
    async () => gateResult(view),
  )
  return { exitCode, stderr }
}

async function stored(
  run: Parameters<typeof storePairedOutcomeRun>[1],
  options: Parameters<typeof storePairedOutcomeRun>[2] = {},
) {
  const root = await mkdtemp(join(tmpdir(), "goppi-paired-outcomes-"))
  roots.add(root)
  return await storePairedOutcomeRun(root, run, options)
}

/** Hides digests and durations only, so that any other difference between two screens stays. */
function maskIdentity(screen: string): string {
  return screen.replace(/sha256:[0-9a-f]{64}/gu, "sha256:<digest>").replace(/\d+ ms/gu, "<time> ms")
}
