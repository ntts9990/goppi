import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { loadAuthenticatedLocalRunView } from "../../../src/application/live-execution/run-view.js"
import type { VerifierEvidenceBundle } from "../../../src/binding/types.js"
import { calculateVerifierEvidenceDigest } from "../../../src/binding/verifier-evidence-digest.js"
import type { DevelopmentStage } from "../../../src/contracts/stage.js"
import { createEvalset } from "../../evalset/fixtures.js"
import { publishHistoricalLocalRunResult } from "./historical-run-artifacts.js"
import { fixtureAuthoring, reserveFixtureRun, runFixtureCycle } from "./stored-run-fixtures.js"

type Outcome = VerifierEvidenceBundle["outcomes"][number]["outcome"]
const PASS: Outcome = { kind: "binary", value: true }
const FAIL: Outcome = { kind: "binary", value: false }
const MISSING: Outcome = { kind: "unknown", reason: "infra" }

/** What the two arms did on one task: baseline first, candidate second. */
const PAIRS = {
  pass: [PASS, PASS],
  fail: [FAIL, FAIL],
  better: [FAIL, PASS],
  worse: [PASS, FAIL],
  baseline_missing: [MISSING, FAIL],
  candidate_missing: [FAIL, MISSING],
  scalar: [
    { kind: "scalar", value: 0.5 },
    { kind: "scalar", value: 0.5 },
  ],
} as const satisfies Readonly<Record<string, readonly [Outcome, Outcome]>>

export type PairedOutcome = keyof typeof PAIRS
export type StageOutcomes = Readonly<Record<DevelopmentStage, readonly PairedOutcome[]>>

/** Three explore cases and one confirm case. `same_batch` and `held_in` measure the same three. */
const THREE_EXPLORE_CASES = ["case-001", "case-002", "case-003", "case-004"]
/** Four explore cases and two confirm cases, so that four held-in wins open `held_out`. */
export const FOUR_EXPLORE_CASES = [...THREE_EXPLORE_CASES, "case-005", "case-006"]

/**
 * Stores one completed run whose pairs have the given outcomes, in the result format that runs
 * had before the current view. `later` gives the outcomes of repeat 1.
 */
export async function storePairedOutcomeRun(
  root: string,
  run: StageOutcomes,
  options: Readonly<{
    cases?: readonly string[]
    later?: StageOutcomes
    stop?: NonNullable<Parameters<typeof runFixtureCycle>[2]>["stop"]
    pauseAfterStage?: DevelopmentStage
    /** Leaves the improvement claim out of the held-in screen, so a held-in decline passes it. */
    screenWithoutImprovement?: boolean
    /** The smallest number of pairs of the improvement rule. The fixture policy has 1. */
    minimumPairs?: number
  }> = {},
) {
  const repeated = options.later !== undefined
  const authoring = fixtureAuthoring("v5", repeated ? 2 : 1)
  if (options.minimumPairs !== undefined)
    authoring.measurement_policy.fixed_horizon.minimum_pairs = options.minimumPairs
  if (options.screenWithoutImprovement === true)
    authoring.gate_policy.required_claims = {
      ...authoring.gate_policy.required_claims,
      held_in: [{ claim_id: "data_completeness", effect: "validity" }],
    }
  const { plan, cycle } = await runFixtureCycle(root, authoring, {
    evalset: createEvalset(options.cases ?? THREE_EXPLORE_CASES),
    ...(options.stop === undefined ? {} : { stop: options.stop }),
    ...(options.pauseAfterStage === undefined ? {} : { pauseAfterStage: options.pauseAfterStage }),
    arm: (variant, bundle, repeatIndex) =>
      withOutcomes(bundle, variant, repeatIndex === 0 ? run : (options.later ?? run)),
  })
  const key = await loadLocalIntegrityKey(root, { create: true })
  const reservation = await reserveFixtureRun(root, plan, cycle, "six")
  await publishHistoricalLocalRunResult(
    root,
    {
      schema: repeated ? "goppi.local_run_result.v2" : "goppi.local_run_result.v1",
      reservation,
      cycle,
      profile: "synthetic_conformance",
      observations: [],
    },
    key,
  )
  const read = async (action: "gate" | "report") => {
    const { view } = await loadAuthenticatedLocalRunView(root, "six", action)
    if (view.schema !== "goppi.local_run_view.v6") throw new Error("expected gate view")
    return view
  }
  return { read, screen: async (action: "gate" | "report") => renderView(await read(action)) }
}

/** The human output of a run view, as `goppi gate --human` and `goppi report --human` print it. */
export function renderView(view: unknown): string {
  return renderApplicationCommand(gateResult(view))
}

/** The command result that carries a run view, before the CLI reads its quality exit code. */
export function gateResult(view: unknown) {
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

function withOutcomes(
  bundle: Parameters<NonNullable<NonNullable<Parameters<typeof runFixtureCycle>[2]>["arm"]>>[1],
  variant: "baseline" | "candidate",
  run: StageOutcomes,
) {
  const { content_digest: _digest, ...unsealed } = {
    ...bundle,
    outcomes: bundle.outcomes.map((item, index) => {
      const pair = run[item.split as DevelopmentStage][index]
      if (pair === undefined) throw new Error("each case of a stage needs an outcome")
      return { ...item, outcome: PAIRS[pair][variant === "baseline" ? 0 : 1] }
    }),
  }
  return { ...unsealed, content_digest: calculateVerifierEvidenceDigest(unsealed) }
}
