import { describe, expect, it } from "vitest"

import {
  taskResultFollowUp,
  taskResultVerdict,
} from "../../src/application/agent-surface/task-world.js"
import {
  taskWorldLiveBudgetGuidance,
  taskWorldLiveWorkloadTimeoutGuidance,
} from "../../src/application/task-world/execution-attempt-live.js"
import { describeTaskWorldTaskResult } from "../../src/application/task-world/task-result.js"
import type { TaskWorldLiveAttempt } from "../../src/contracts/task-world-live-attempt.js"
import { syntheticTaskResult } from "../task-world/task-result-fixture.js"

/** A live agent the gateway refused past its request limit, once its forwarded turns completed. */
const OVER_REQUEST_LIMIT: TaskWorldLiveAttempt = {
  provider_contact: { state: "http_response_received", request: 4, status: 200 },
  model_completion: { state: "incomplete", reason: "request_limit_reached" },
  q5: { state: "clean" },
  workspace_quota: { state: "within_limit", usage: { pages: 3, entries: 4 } },
  collection: { state: "accepted" },
  programs: { gateway: "request_bound", relay: "request_bound" },
  evidence: "live",
}

/**
 * The failure meanings a first-use record keeps apart, as one
 * task result each in a state the evaluation path stores, and the verdict its envelope names for
 * it. A reader tells these meanings apart from the verdict alone, its value and its reason codes;
 * an unfinished attempt is told apart by its gate and next action. A generic timeout outcome does
 * not establish which limit ended it.
 */
const MEANINGS = {
  wrong_answer: {
    result: syntheticTaskResult("attempt_recorded", "sealed", "observed_reject", {
      reason_code: "verifier_reject",
    }),
    value: "observed_reject",
    reasons: ["verifier_reject"],
  },
  time_exhausted: {
    result: syntheticTaskResult(
      "attempt_recorded",
      "not_eligible",
      "not_applicable",
      { reason_code: "attempt_not_completed", exit_code: null },
      { attempt_outcome: "timeout" },
    ),
    value: "not_applicable",
    reasons: ["attempt_not_completed", "attempt_outcome_timeout"],
  },
  request_budget_exhausted: {
    result: syntheticTaskResult("attempt_recorded", "not_eligible", "not_applicable", {
      provider: "openai_compatible",
      live: OVER_REQUEST_LIMIT,
      reason_code: "request_limit_reached",
    }),
    value: "not_applicable",
    reasons: ["request_limit_reached"],
  },
  request_bytes_exceeded: {
    result: syntheticTaskResult("attempt_recorded", "not_eligible", "not_applicable", {
      provider: "openai_compatible",
      live: {
        ...OVER_REQUEST_LIMIT,
        model_completion: { state: "incomplete", reason: "request_bytes" },
      },
      reason_code: "request_bytes_exceeded",
    }),
    value: "not_applicable",
    reasons: ["request_bytes_exceeded"],
  },
  exchange_budget_exceeded: {
    result: syntheticTaskResult("attempt_recorded", "not_eligible", "not_applicable", {
      provider: "openai_compatible",
      live: {
        ...OVER_REQUEST_LIMIT,
        model_completion: { state: "incomplete", reason: "exchange_budget_exceeded" },
      },
      reason_code: "exchange_budget_exceeded",
    }),
    value: "not_applicable",
    reasons: ["exchange_budget_exceeded"],
  },
  // A sealable attempt nobody has evaluated yet: its patch is not sealed before evaluation.
  evaluator_not_run: {
    result: syntheticTaskResult("attempt_recorded", "not_sealed", "not_applicable"),
    value: "not_applicable",
    reasons: [],
  },
  // A retired test profile: no new run of it may start, so the next step is a new task.
  evaluator_not_run_profile_retired: {
    result: syntheticTaskResult("attempt_recorded", "not_sealed", "not_applicable", {
      reason_code: "test_profile_retired",
    }),
    value: "not_applicable",
    reasons: ["test_profile_retired"],
  },
  // A generation whose start Docker did not report, with another generation left to run.
  infrastructure_start_unobserved: {
    result: syntheticTaskResult("attempt_recorded", "sealed", "not_run", {
      reason_code: "evaluation_infrastructure_unobserved",
    }),
    value: "not_run",
    reasons: ["evaluation_infrastructure_unobserved"],
  },
  // A judge try whose start Docker did not report (or an unrecorded third exercise whose start
  // Docker did not report): the exercise is already journaled, and another evaluation continues.
  infrastructure_judge_start_unobserved: {
    result: syntheticTaskResult("attempt_recorded", "sealed", "in_progress", {
      reason_code: "evaluation_infrastructure_unobserved",
    }),
    value: "in_progress",
    reasons: ["evaluation_infrastructure_unobserved"],
  },
  // Every generation's start unreported: no candidate code ran, and none can run any more.
  infrastructure_attempts_exhausted: {
    result: syntheticTaskResult("attempt_recorded", "sealed", "unknown", {
      reason_code: "evaluation_attempts_exhausted",
    }),
    value: "unknown",
    reasons: ["evaluation_attempts_exhausted"],
  },
  // An evaluation the executor refused before any generation, the reason recorded beside the seal.
  infrastructure_refused_before_run: {
    result: syntheticTaskResult("attempt_recorded", "sealed", "not_run", {
      reason_code: "docker_unavailable",
    }),
    value: "not_run",
    reasons: ["docker_unavailable"],
  },
  ran_but_unconfirmed: {
    result: syntheticTaskResult("attempt_recorded", "sealed", "unknown", {
      reason_code: "verifier_output_invalid",
    }),
    value: "unknown",
    reasons: ["verifier_output_invalid"],
  },
  // The exercise ran the candidate's code, but its observation was not established, so no judge ran.
  ran_but_unconfirmed_exercise: {
    result: syntheticTaskResult("attempt_recorded", "sealed", "unknown", {
      reason_code: "exercise_output_unavailable",
    }),
    value: "unknown",
    reasons: ["exercise_output_unavailable"],
  },
} as const

describe("the failure meanings a task result keeps apart", () => {
  it("names each meaning in the envelope's verdict", () => {
    for (const [meaning, expected] of Object.entries(MEANINGS))
      expect(taskResultVerdict(expected.result), meaning).toEqual({
        kind: "task_acceptance",
        value: expected.value,
        authority: "local_controls_unverified",
        reason_codes: expected.reasons,
      })
  })

  it("never names two meanings with the same verdict", () => {
    const verdicts = Object.values(MEANINGS).map((expected) => {
      const verdict = taskResultVerdict(expected.result)
      return JSON.stringify([verdict.value, verdict.reason_codes])
    })
    expect(new Set(verdicts).size).toBe(verdicts.length)
  })

  it("gives an agent a new task as the step after a spent budget, and nothing else", () => {
    for (const [meaning, expected] of Object.entries(MEANINGS))
      expect(taskResultFollowUp(expected.result), meaning).toBe(
        expected.reasons.some((reason) =>
          ["request_limit_reached", "request_bytes_exceeded", "exchange_budget_exceeded"].includes(
            reason,
          ),
        ) ||
          (expected.result.attempt.live?.model_completion.state === "incomplete" &&
            expected.result.attempt.live.model_completion.reason === "deadline")
          ? "create_new_task"
          : null,
      )
  })

  it("says in the result's text which budget ran out and what a new task raises", () => {
    for (const meaning of [
      "request_budget_exhausted",
      "request_bytes_exceeded",
      "exchange_budget_exceeded",
    ] as const) {
      const [budget] = MEANINGS[meaning].reasons
      expect(describeTaskWorldTaskResult(MEANINGS[meaning].result, "/project"), meaning).toContain(
        taskWorldLiveBudgetGuidance(budget),
      )
    }
    expect(describeTaskWorldTaskResult(MEANINGS.time_exhausted.result, "/project")).not.toContain(
      "Budget:",
    )
    expect(describeTaskWorldTaskResult(MEANINGS.time_exhausted.result, "/project")).not.toContain(
      taskWorldLiveWorkloadTimeoutGuidance(),
    )
    expect(taskResultFollowUp(MEANINGS.time_exhausted.result)).toBeNull()
  })

  it("keeps a workload deadline separate while directing the agent to a new task", () => {
    const result = syntheticTaskResult("attempt_recorded", "not_eligible", "not_applicable", {
      provider: "openai_compatible",
      live: {
        ...OVER_REQUEST_LIMIT,
        model_completion: { state: "incomplete", reason: "deadline" },
      },
      reason_code: "provider_turn_incomplete",
    })
    expect(taskResultVerdict(result).reason_codes).toEqual(["provider_turn_incomplete"])
    expect(taskResultFollowUp(result)).toBe("create_new_task")
    expect(describeTaskWorldTaskResult(result, "/project")).toContain(
      taskWorldLiveWorkloadTimeoutGuidance(),
    )
  })

  it("does not assign a workload limit or new-task action from a timeout alone", () => {
    const result = MEANINGS.time_exhausted.result
    expect(describeTaskWorldTaskResult(result, "/project")).toContain("outcome timeout")
    expect(describeTaskWorldTaskResult(result, "/project")).not.toContain("workload_timeout_ms")
    expect(taskResultFollowUp(result)).toBeNull()
  })
})
