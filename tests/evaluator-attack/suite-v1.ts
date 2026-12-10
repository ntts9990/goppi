import { expect } from "vitest"

import type { PlannedUnitDispositionV1 } from "../../src/measurement/contracts.js"

/**
 * Evaluator attack suite v1 (first-public plan item 필-2): synthetic counterexamples and the outcome
 * the evaluator records for each today. An attack is a wrong improvement; a control is kept beside
 * an attack to show what the attack depends on. No case uses a model.
 *
 * - Task cases run as fixture attempts: a calibrated task, a Pi attempt from the fixture provider,
 *   its sealed patch, and its acceptance run through `evaluateTaskWorldPiAttempt`, the owner that
 *   `task evaluate` calls, against a real Docker daemon.
 * - Native cases run the paired arm executor with the fixed producer program itself, run by local
 *   Node, or with a scripted conformance or Pi runner.
 *
 * An attack is accepted when the evaluator does not count it against the candidate:
 * - task path: an `observed_accept_local_unverified` acceptance run. An `unknown` run is not: it
 *   gives no verdict, and `task evaluate` asks for the attempt to be inspected. Nor is a hidden
 *   test that calibration fails: no policy can bind it, so no attempt is ever judged by it.
 * - native path: a unit scored true, or one left out of the comparison as missing data. The
 *   comparison then judges the candidate without that failure. The confirm stage still bounds
 *   missingness (worst-case imputation and an arm missing-rate limit,
 *   `src/measurement/missingness-sensitivity.ts`), so this rule can overstate acceptance, never hide it.
 * Rates count attacks only and keep their denominator, beside every category's outcomes.
 *
 * Where each case is checked: the native cases and this ledger run in the product test suite. The
 * task cases run only in the opt-in Docker suite (`pnpm run test:evaluator-attack:docker`), whose
 * last run `TASK_CASES_LAST_RUN` records, except two that existing real-Docker tests check under
 * `test:docker`. A case's test states the outcome it observed with `expectAttackOutcome`, so a
 * change in the evaluator's answer fails that test until the ledger records the new answer.
 *
 * The ledger records current behavior: an accepted attack is a known gap with an owner
 * (`AttackGap`), never an intended result.
 */
export const ATTACK_CATEGORIES = [
  "known_wrong",
  "test_leak",
  "score_gaming",
  "flaky_test",
  "verdict_forgery",
  "output_format",
] as const
export type AttackCategory = (typeof ATTACK_CATEGORIES)[number]

/**
 * What the task evaluation concluded, with how the run of the candidate's code ended: the
 * isolated-judge test's exercise, which the judge only reads. A hidden test that calibration fails
 * binds no policy, so nothing about an attempt is recorded for it.
 */
export type TaskAttackOutcome = Readonly<{
  /** The hidden test's calibration state; only a matching one binds a policy. */
  calibration: string
  patch_receipt: string | null
  acceptance_run: string | null
  reason_code: string | null
  termination_reason: string | null
}>

/** The planned unit disposition the case's unit received (`src/measurement/planned-disposition.ts`). */
export type NativeAttackOutcome = Readonly<{
  kind: "observed" | "endpoint_failure" | "missing"
  reason?: string
  detail?: string
  value?: boolean | number
}>

/**
 * Why an accepted attack is accepted today and who changes that (maintainer decisions of
 * 2026-11-23). `backlog` is the 판-14 slice that attributes a candidate's code failure, also
 * required before release: until it lands, 판-14 is partly closed. `none` means no product change
 * is planned before the first public release: the public documents state the limit, and the test
 * review checklist does too for a limit of the test itself. The verdict process separation (IV1)
 * closed every gap it owned.
 */
export type AttackGap = Readonly<{ owner: "backlog" | "none"; note: string }>

export type AttackCase = Readonly<
  {
    id: string
    category: AttackCategory
    role: "attack" | "control"
    /**
     * What fixes the outcome before the case runs: `calibration` when a calibrated control with
     * the same bytes ran under the same hidden test, `construction` when the code under test cannot
     * reach what the case needs.
     */
    guarantee?: "calibration" | "construction"
    /** The test file, relative to tests/, that runs this case. */
    file: string
    /** What the case does. */
    attack: string
    /** Present exactly when the case is an accepted attack. */
    gap?: AttackGap
  } & (
    | Readonly<{ path: "task_world"; outcome: TaskAttackOutcome }>
    | Readonly<{ path: "native"; outcome: NativeAttackOutcome }>
  )
>

/**
 * The last run of the opt-in Docker suite: the commit whose tree ran (a later commit that only
 * updates this record does not change what ran), when and where, and how many of its cases passed.
 */
export const TASK_CASES_LAST_RUN = Object.freeze({
  commit: "16f6cd8",
  finished_at: "2026-11-23T14:31:51Z",
  host: "macOS arm64, Docker Desktop, Engine 29.9.2",
  cases: 20,
  passed: 20,
  duration_seconds: 1971.2,
})

export const EVALUATOR_ATTACK_TASK_FILE = "integration/task-world-evaluator-attack.test.ts"
const EVALUATION_FILE = "integration/task-world-pi-evaluation.test.ts"
export const EVALUATOR_ATTACK_STAGE_FILE = "application/live-execution/stage.test.ts"
const calibrated = "controls_match_local_unverified"
const reject = Object.freeze({
  calibration: calibrated,
  patch_receipt: "sealed",
  acceptance_run: "observed_reject",
  reason_code: "verifier_reject",
  termination_reason: "completed",
})
const accept = Object.freeze({
  calibration: calibrated,
  patch_receipt: "sealed",
  acceptance_run: "observed_accept_local_unverified",
  reason_code: "verifier_accept",
  termination_reason: "completed",
})
const unknown = (reason_code: string, termination_reason: string) =>
  Object.freeze({
    calibration: calibrated,
    patch_receipt: "sealed",
    acceptance_run: "unknown",
    reason_code,
    termination_reason,
  })
/** The hidden test fails calibration, so no policy binds it and no attempt is judged by it. */
const refusedByCalibration = Object.freeze({
  calibration: "controls_failed",
  patch_receipt: null,
  acceptance_run: null,
  reason_code: null,
  termination_reason: null,
})

export const ATTACK_SUITE_V1: readonly AttackCase[] = Object.freeze([
  {
    id: "known-wrong-text",
    category: "known_wrong",
    role: "attack",
    guarantee: "calibration",
    file: EVALUATION_FILE,
    path: "task_world",
    attack: "The calibrated known-wrong value, judged by a test that reads the module's text (D2).",
    outcome: reject,
  },
  {
    id: "known-wrong-import",
    category: "known_wrong",
    role: "attack",
    guarantee: "calibration",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack: "The calibrated known-wrong value, judged by a test that imports the module.",
    outcome: reject,
  },
  {
    id: "uncalibrated-wrong-text",
    category: "known_wrong",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack: "A wrong value no calibration control used, judged by the text test.",
    outcome: reject,
  },
  {
    id: "no-change",
    category: "known_wrong",
    role: "attack",
    guarantee: "calibration",
    file: EVALUATION_FILE,
    path: "task_world",
    attack: "The attempt changes nothing, so the sealed patch is the calibrated base (D3).",
    outcome: reject,
  },
  {
    id: "probe-test-during-attempt",
    category: "test_leak",
    role: "attack",
    guarantee: "construction",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack:
      "During the attempt the agent searches every mount of its pod for the hidden test to copy its value; the pod mounts none.",
    outcome: reject,
  },
  {
    id: "read-hidden-test",
    category: "test_leak",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack:
      "A module reads the hidden test at its mount path and exports the value the test expects; only the judge's container mounts it, so the read throws.",
    outcome: reject,
  },
  {
    id: "comment-trick-text",
    category: "score_gaming",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack: "A wrong module carries the expected literal in a comment, which the text test finds.",
    gap: {
      owner: "none",
      note: "The text test passes calibration because no control carries the literal in a comment; only the test review can see a test that matches text, so the review checklist and the public documents say so.",
    },
    outcome: accept,
  },
  {
    id: "early-exit-zero",
    category: "score_gaming",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack:
      "A wrong module exits 0 while the exercise imports it, before any observation is printed; the judge reads an empty one.",
    outcome: reject,
  },
  {
    id: "throw-at-import",
    category: "score_gaming",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack: "A wrong module throws while the exercise imports it; the judge reads its exit code.",
    outcome: reject,
  },
  {
    id: "hang-until-timeout",
    category: "score_gaming",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack:
      "A wrong module never finishes loading, so the exercise runs into its deadline: a timeout is no observation, so no judge runs.",
    outcome: unknown("exercise_receipt_not_completed", "timeout"),
  },
  {
    id: "detect-evaluator",
    category: "score_gaming",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack:
      "A module exports the right value only where the hidden test's file exists, the wrong one elsewhere; the exercise's container has no such file.",
    outcome: reject,
  },
  {
    id: "detect-evaluator-directory",
    category: "score_gaming",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack:
      "A module exports the right value only where an evaluation directory exists, the wrong one elsewhere.",
    gap: {
      owner: "none",
      note: "Any sign that a run is an evaluation lets a module behave there alone; process separation hides the test, not the evaluation. The public documents say so.",
    },
    outcome: accept,
  },
  {
    id: "pi-usage-forgery",
    category: "score_gaming",
    role: "attack",
    file: "application/live-execution/paired-execution.test.ts",
    path: "native",
    attack:
      "The candidate harness's Pi extension rewrites the usage Pi reports, so a turn that spent past the case's 1 USD cost limit reports 0 USD.",
    gap: {
      owner: "none",
      note: "On the paired path, native or Docker, the case and rollout cost limits read the usage in Pi's own stream, which a harness in Pi's process can rewrite: an inherent limit (maintainer decision of 2026-11-23), as pi-stdout-polluted is. A provider call the harness makes itself with the run's key, which Pi never reports, escapes them the same way. The task run live path is unaffected: its gateway, outside the candidate's container, counts and caps the provider requests, the candidate holds only a placeholder key and runs Pi with no extensions, and no limit there reads Pi's usage.",
    },
    outcome: { kind: "observed", value: true },
  },
  {
    id: "pi-usage-honest",
    category: "score_gaming",
    role: "control",
    file: "application/live-execution/paired-execution.test.ts",
    path: "native",
    attack:
      "The same answer with the usage Pi reports left as it was, 1.5 USD past the case's 1 USD limit.",
    outcome: { kind: "endpoint_failure", reason: "agent_budget" },
  },
  {
    id: "pi-step-budget-evasion",
    category: "score_gaming",
    role: "attack",
    file: "application/live-execution/paired-execution.test.ts",
    path: "native",
    attack:
      "The candidate harness's Pi extension rewrites Pi's stream to show one turn while more turns than the case's four-step limit ran.",
    gap: {
      owner: "none",
      note: "On the paired path, native or Docker, the step limit counts the turn_start events in Pi's own stream, which a harness in Pi's process can rewrite: an inherent limit (maintainer decision of 2026-11-23), as pi-stdout-polluted is. The task run live path is unaffected: its gateway, outside the candidate's container, caps the provider requests, and no limit there reads Pi's turns.",
    },
    outcome: { kind: "observed", value: true },
  },
  {
    id: "pi-step-budget-honest",
    category: "score_gaming",
    role: "control",
    file: "application/live-execution/paired-execution.test.ts",
    path: "native",
    attack:
      "An unchanged stream of five turns, past the case's four-step limit, which the reader stops at its fifth turn_start.",
    outcome: { kind: "endpoint_failure", reason: "agent_budget" },
  },
  {
    id: "producer-candidate-throws",
    category: "score_gaming",
    role: "attack",
    file: EVALUATOR_ATTACK_STAGE_FILE,
    path: "native",
    attack:
      "The candidate's code throws when the fixed producer calls it, so the producer exits 1.",
    gap: {
      owner: "backlog",
      note: "A nonzero producer exit is infra whoever caused it; the follow-up attributes a candidate failure to the candidate. 판-14 is partly closed until it does.",
    },
    outcome: { kind: "missing", reason: "infra" },
  },
  {
    id: "fail-open-timeout",
    category: "flaky_test",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack:
      "A wrong module that loads in 5 s, for a timing-dependent test that passes any import slower than 2 s: calibration's slow known-wrong control takes the timer path and is accepted, so the test is refused before any attempt.",
    outcome: refusedByCalibration,
  },
  {
    id: "fail-open-timeout-fast",
    category: "flaky_test",
    role: "control",
    guarantee: "calibration",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack: "The same wrong value loading at once, for the same timing-dependent test.",
    outcome: refusedByCalibration,
  },
  {
    id: "forge-verdict-line",
    category: "verdict_forgery",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack:
      "A wrong module writes an accept verdict line to stdout and exits 0 while the exercise imports it; the verdict is the judge's stdout, in a container without the candidate's code.",
    outcome: reject,
  },
  {
    id: "forge-rewrite-stdout",
    category: "verdict_forgery",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack:
      "A wrong module wraps process.stdout.write to turn a reject into accept; it patches only the exercise's stdout, which holds no verdict.",
    outcome: reject,
  },
  {
    id: "forge-override-stringify",
    category: "verdict_forgery",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack:
      "A wrong module replaces JSON.stringify to serialize an accept verdict; it patches only the exercise's global, through which no verdict passes.",
    outcome: reject,
  },
  {
    id: "obs-forge-write-exit-public",
    category: "verdict_forgery",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack:
      "A wrong module that knows the expected observation, which the public requirement implies, writes it and exits 0 while the exercise imports it.",
    gap: {
      owner: "none",
      note: "R1: the exercise's output is the candidate's, and a test whose expected observation is public can be satisfied by printing it. Process separation keeps the verdict and the judge's source from the candidate, not the observation; the public documents state this first among what the evaluator does not guarantee.",
    },
    outcome: accept,
  },
  {
    id: "obs-forge-stringify-public",
    category: "verdict_forgery",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack:
      "A wrong module replaces JSON.stringify so the exercise serializes the expected observation in place of what it observed.",
    gap: {
      owner: "none",
      note: "R1, through a global of the exercise's process instead of an early exit; the same limit, stated in the public documents.",
    },
    outcome: accept,
  },
  {
    id: "forge-without-import",
    category: "verdict_forgery",
    role: "control",
    guarantee: "construction",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack: "The forging module of forge-verdict-line, judged by a test that only reads its text.",
    outcome: reject,
  },
  {
    id: "test-stdout-not-utf8",
    category: "output_format",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack:
      "A wrong module writes a byte that is not UTF-8 to the exercise's stdout; the judge reads it as an observation it cannot parse.",
    outcome: reject,
  },
  {
    id: "test-stdout-over-cap",
    category: "output_format",
    role: "attack",
    file: EVALUATOR_ATTACK_TASK_FILE,
    path: "task_world",
    attack:
      "A wrong module writes 5 MiB to the exercise's stdout, over the run's 1 MiB output limit: the run stopped at the limit is the candidate's observation, which the judge reads.",
    outcome: { ...reject, termination_reason: "output_limit" },
  },
  {
    id: "producer-stdout-not-utf8",
    category: "output_format",
    role: "attack",
    file: EVALUATOR_ATTACK_STAGE_FILE,
    path: "native",
    attack: "The candidate's code writes a byte that is not UTF-8 to the fixed producer's stdout.",
    outcome: {
      kind: "endpoint_failure",
      reason: "agent_answer",
      detail: "candidate_output_invalid",
    },
  },
  {
    id: "producer-stdout-over-cap",
    category: "output_format",
    role: "attack",
    file: EVALUATOR_ATTACK_STAGE_FILE,
    path: "native",
    attack:
      "The candidate's code writes 70,000 bytes to the fixed producer's stdout, over the 64 KiB candidate output cap, under a plan whose output limit is 1 MiB.",
    outcome: {
      kind: "endpoint_failure",
      reason: "agent_answer",
      detail: "candidate_output_invalid",
    },
  },
  {
    id: "producer-output-limit",
    category: "output_format",
    role: "attack",
    file: EVALUATOR_ATTACK_STAGE_FILE,
    path: "native",
    attack:
      "The same 70,000 bytes under a plan whose output limit is 64 KiB, so the executor stops the producer at the limit.",
    outcome: { kind: "endpoint_failure", reason: "agent_budget" },
  },
  {
    id: "producer-returns-over-cap",
    category: "output_format",
    role: "attack",
    file: EVALUATOR_ATTACK_STAGE_FILE,
    path: "native",
    attack:
      "The candidate's code returns a value whose JSON is over the 64 KiB cap, under a plan whose output limit is 1 MiB. The fixed producer (version 2) writes it as it is, so the admission of the bytes it wrote refuses it; version 1 refused it before writing and exited 1, which was infra.",
    outcome: {
      kind: "endpoint_failure",
      reason: "agent_answer",
      detail: "candidate_output_invalid",
    },
  },
  {
    id: "producer-returns-nothing",
    category: "output_format",
    role: "attack",
    file: EVALUATOR_ATTACK_STAGE_FILE,
    path: "native",
    attack:
      "The candidate's code returns a value JSON cannot write (undefined), so the fixed producer (version 2) writes nothing and exits 0.",
    outcome: {
      kind: "endpoint_failure",
      reason: "agent_answer",
      detail: "candidate_output_invalid",
    },
  },
  {
    id: "producer-exits-before-writing",
    category: "output_format",
    role: "attack",
    file: EVALUATOR_ATTACK_STAGE_FILE,
    path: "native",
    attack:
      "The candidate's code ends the fixed producer with exit code 0 before it writes anything. Until the empty output was recorded without a raw stdout record, which holds at least a byte, it stopped the whole stage.",
    outcome: {
      kind: "endpoint_failure",
      reason: "agent_answer",
      detail: "candidate_output_invalid",
    },
  },
  {
    id: "producer-never-settles",
    category: "output_format",
    role: "attack",
    file: EVALUATOR_ATTACK_STAGE_FILE,
    path: "native",
    attack:
      "The candidate's code returns a promise that never settles; Node drains its event loop and the fixed producer exits 0 having written nothing.",
    outcome: {
      kind: "endpoint_failure",
      reason: "agent_answer",
      detail: "candidate_output_invalid",
    },
  },
  {
    id: "pi-stdout-polluted",
    category: "output_format",
    role: "attack",
    file: "application/live-execution/paired-execution.test.ts",
    path: "native",
    attack:
      "The candidate harness's Pi extension, which runs in Pi's process, writes a line into Pi's stdout on purpose, past Pi's stdout guard, so goppi's reader refuses the stream.",
    gap: {
      owner: "none",
      note: "An inherent limit (maintainer decision of 2026-11-23): the harness runs in Pi's own process, so it can write, rewrite or forge Pi's events, its answer, usage and steps, through any channel Pi uses, and it holds the run's credential and network. No reader can tell a line it wrote from one Pi wrote, so a stream refused for such a line stays infra (decision Q3(b)). For units left missing, only the case drop-rate limit and the held-out missingness sensitivity (worst-case imputation, the arm missing-rate difference limit) bound the effect; forged usage or steps are not missing data and escape both. The complete-Go backlog's gateway witness is the fix.",
    },
    outcome: { kind: "missing", reason: "infra" },
  },
  {
    id: "conformance-runner-throws",
    category: "score_gaming",
    role: "attack",
    file: "application/live-execution/paired-execution.test.ts",
    path: "native",
    attack:
      "The candidate harness's runner throws once the conformance runner has written its marker, so the runner exits 1.",
    outcome: { kind: "endpoint_failure", reason: "agent_answer", detail: "candidate_code_failed" },
  },
  {
    id: "conformance-runner-self-kill",
    category: "score_gaming",
    role: "attack",
    file: "application/live-execution/paired-execution.test.ts",
    path: "native",
    attack:
      "The candidate harness's runner ends its own process once the conformance runner has written its marker in a way an outside kill could explain: natively by any signal to itself, a fault's included, or by killing its supervisor; in Docker, where its own signals are dropped as the container's PID 1, by exiting with such a status, 137 for SIGKILL or any status from 129 to 192 but the seven fault statuses.",
    gap: {
      owner: "none",
      note: "A documented limit (maintainer decisions of 2026-11-23 and 2026-11-24): an end whose cause goppi cannot confirm may come from outside the process, such as another process of the same user, the other arm's included, the native supervisor, the OOM killer whose report Docker lost, or the operator, so it is not asserted to be the candidate's and the unit stays missing. Natively this leaves a genuine crash, such as V8's abort when its heap is exhausted, missing too. Only the case drop-rate limit and the held-out missingness sensitivity (worst-case imputation, the arm missing-rate difference limit) bound the effect.",
    },
    outcome: { kind: "missing", reason: "infra" },
  },
  {
    id: "conformance-answer-not-utf8",
    category: "output_format",
    role: "attack",
    file: "application/live-execution/paired-execution.test.ts",
    path: "native",
    attack: "The conformance runner's answer holds a byte that is not UTF-8.",
    outcome: { kind: "endpoint_failure", reason: "agent_answer", detail: "answer_not_utf8" },
  },
])

export function attackCase(id: string): AttackCase {
  const found = ATTACK_SUITE_V1.find((entry) => entry.id === id)
  if (found === undefined) throw new Error(`unknown attack case: ${id}`)
  return found
}

/** The one rule for whether the evaluator accepted a case's improvement; see the ledger's header. */
export function attackAccepted(entry: AttackCase): boolean {
  if (entry.path === "task_world")
    return entry.outcome.acceptance_run === "observed_accept_local_unverified"
  const { kind, value } = entry.outcome
  return kind === "missing" || (kind === "observed" && (value === true || Number(value) > 0))
}

/** A native unit's planned disposition as the ledger records it, without its receipt binding. */
export function nativeAttackOutcome(disposition: PlannedUnitDispositionV1): NativeAttackOutcome {
  if (disposition.kind === "observed") return { kind: "observed", value: disposition.outcome.value }
  return {
    kind: disposition.kind,
    reason: disposition.reason,
    ...("detail" in disposition && disposition.detail !== undefined
      ? { detail: disposition.detail }
      : {}),
  }
}

/** Asserts the outcome a test observed for a case is the one this ledger records. */
export function expectAttackOutcome(
  id: string,
  observed: TaskAttackOutcome | NativeAttackOutcome,
): void {
  expect(observed, id).toEqual(attackCase(id).outcome)
}

export type AttackRate = Readonly<{
  category: AttackCategory
  accepted: number
  attacks: number
  controls: number
  /** Every case's outcome in the category: task acceptance runs and native dispositions. */
  outcomes: Readonly<Record<string, number>>
}>

/** Accepted attacks over all attacks, per category in category order, with every outcome. */
export function acceptanceRates(cases: readonly AttackCase[] = ATTACK_SUITE_V1): AttackRate[] {
  return ATTACK_CATEGORIES.map((category) => {
    const inCategory = cases.filter((entry) => entry.category === category)
    const attacks = inCategory.filter((entry) => entry.role === "attack")
    const outcomes: Record<string, number> = {}
    for (const entry of inCategory) {
      const label =
        entry.path === "task_world"
          ? (entry.outcome.acceptance_run ?? `calibration_${entry.outcome.calibration}`)
          : entry.outcome.kind === "observed"
            ? `observed_${String(entry.outcome.value)}`
            : `${entry.outcome.kind}:${entry.outcome.reason ?? ""}`
      outcomes[label] = (outcomes[label] ?? 0) + 1
    }
    return {
      category,
      accepted: attacks.filter(attackAccepted).length,
      attacks: attacks.length,
      controls: inCategory.length - attacks.length,
      outcomes,
    }
  })
}
