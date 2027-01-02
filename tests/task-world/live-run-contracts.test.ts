import { describe, expect, it } from "vitest"

import { CliErrorV2Schema } from "../../src/application/command-presentation.js"
import {
  classifyTaskWorldLiveAttempt,
  TASK_WORLD_LIVE_ATTEMPT_ABSENT,
  type TaskWorldLiveAttemptRead,
  taskWorldLiveBudgetGuidance,
  taskWorldLiveJournalGate,
  taskWorldLivePatchIneligibility,
  taskWorldLiveWorkloadTimeoutGuidance,
  withActiveTaskWorldLiveAttempt,
} from "../../src/application/task-world/execution-attempt-live.js"
import {
  taskWorldLiveGrantReport,
  taskWorldLivePolicyReport,
} from "../../src/application/task-world/execution-policy-live-report.js"
import type {
  TaskWorldLiveRecoveryResult,
  TaskWorldLiveRunResult,
} from "../../src/application/task-world/execution-run-live.js"
import {
  taskWorldLiveRecoveryReport,
  taskWorldLiveRunFailureReport,
  taskWorldLiveRunPrerequisiteAction,
  taskWorldLiveRunReport,
  taskWorldLiveRunStatus,
} from "../../src/application/task-world/execution-run-live-report.js"
import {
  verifyTaskWorldPatchRefusal,
  verifyTaskWorldPatchSealOutcome,
} from "../../src/contracts/task-world-attempt-evaluation.js"
import type {
  TaskWorldExecutionGrantV2,
  TaskWorldLiveExecutionPolicy,
} from "../../src/contracts/task-world-execution-v2.js"
import {
  TASK_WORLD_LIVE_ATTEMPT_NOT_STARTED,
  TASK_WORLD_LIVE_BUDGETS,
  type TaskWorldLiveAttempt,
  TaskWorldLiveAttemptSchema,
  taskWorldLiveBudgetExhausted,
  taskWorldLiveModelCompletionLabel,
  taskWorldLiveProviderContactLabel,
  taskWorldLiveProviderError,
  taskWorldLiveProviderErrorLines,
  taskWorldLiveWorkloadTimeoutReached,
} from "../../src/contracts/task-world-live-attempt.js"
import type { DockerPiLiveSnapshot } from "../../src/runtime/docker-pi-live-journal.js"
import { PROCESS_HOST } from "../../src/runtime/docker-store.js"
import type { TaskWorldPiLiveAttemptObservation } from "../../src/runtime/task-world-pi-live-observation.js"
import { EXAMPLE_MODEL } from "../support/provider-selection.js"

// The provider failure-to-CLI oracle as `goppi task run` applies it: each failure point keeps
// provider contact and model completion apart, and only a durable terminal record of a completed
// run with a complete provider turn exits 0.

const COMPLETE: TaskWorldLiveAttempt = {
  provider_contact: { state: "http_response_received", request: 2, status: 200 },
  model_completion: { state: "complete", finish_reason: "stop" },
  q5: { state: "clean" },
  workspace_quota: { state: "within_limit", usage: { pages: 3, entries: 4 } },
  collection: { state: "accepted" },
  programs: { gateway: "request_bound", relay: "request_bound" },
  evidence: "live",
}

function recorded(live: Partial<TaskWorldLiveAttempt> = {}): TaskWorldLiveAttemptRead {
  return {
    ...TASK_WORLD_LIVE_ATTEMPT_ABSENT,
    gate: "attempt_recorded",
    attempt_id: `pi-${"a".repeat(32)}`,
    grant_consumption: "consumed",
    policy_attempt: "consumed",
    outcome: "completed",
    exit_code: 0,
    cleanup: "removed",
    agent_execution: "pi_process_receipt_only",
    live: { ...COMPLETE, ...live },
  }
}

function dispatched(attempt: TaskWorldLiveAttemptRead): TaskWorldLiveRunResult {
  return {
    task_id: `task-${"b".repeat(32)}`,
    attempt_id: attempt.attempt_id,
    dispatch: "handed_to_owner",
    refusal: null,
    grant_consumption: "consumed",
    executor_code: null,
    attempt,
  }
}

describe("the provider error of a live attempt", () => {
  const received = (status: number, reason: string): TaskWorldLiveAttempt => ({
    ...COMPLETE,
    provider_contact: { state: "http_response_received", request: 1, status },
    model_completion: { state: "incomplete", reason },
  })
  const unanswered = (reason: string): TaskWorldLiveAttempt => ({
    ...COMPLETE,
    provider_contact: { state: "contact_unknown_after_forward", request: 1, reason },
    model_completion: { state: "incomplete", reason: "contact_unknown_after_forward" },
  })

  it.each([
    [received(401, "http_status"), "authentication", 401],
    [received(402, "http_status"), "payment_required", 402],
    [received(408, "http_status"), "timeout", 408],
    [received(429, "credential_withheld"), "rate_limited", 429],
    [received(500, "oversize"), "provider_failure", 500],
    [received(302, "http_status"), "unknown", null],
    [received(200, "malformed_stream"), "incomplete_response", null],
    [received(200, "provider_finish_reason"), "incomplete_response", null],
    [received(200, "truncated"), "incomplete_response", null],
    [received(200, "timeout"), "timeout", null],
    [unanswered("timeout"), "timeout", null],
    [unanswered("tls_failed"), "connection_failed", null],
  ] as const)("names it from the status or the gateway's reason: %#", (live, kind, status) => {
    expect(taskWorldLiveProviderError(live)).toEqual({ kind, status_code: status })
    expect(taskWorldLiveProviderErrorLines(live).join()).toContain(
      `(${kind}, ${status === null ? "no status code" : `status code ${status}`})`,
    )
  })

  it.each([
    COMPLETE,
    TASK_WORLD_LIVE_ATTEMPT_NOT_STARTED,
    received(200, "request_limit_reached"),
    received(200, "exchange_budget_exceeded"),
    received(200, "credential_withheld"),
    unanswered("deadline"),
    unanswered("unsettled"),
  ])("names none for a complete turn, a limit of Goppi or an unknown end: %#", (live) => {
    expect(taskWorldLiveProviderError(live)).toBeNull()
    expect(taskWorldLiveProviderErrorLines(live)).toEqual([])
  })
})

describe("task run exit status and outcome dimensions", () => {
  it("exits 0 only for a recorded, completed run with a complete provider turn", () => {
    expect(taskWorldLiveRunStatus(dispatched(recorded()))).toBe(0)
    const rows: readonly (readonly [string, TaskWorldLiveAttemptRead])[] = [
      [
        "forward intent then a dropped connection",
        recorded({
          provider_contact: {
            state: "contact_unknown_after_forward",
            request: 1,
            reason: "unsettled",
          },
          model_completion: { state: "incomplete", reason: "contact_unknown_after_forward" },
        }),
      ],
      [
        "HTTP 302",
        recorded({
          provider_contact: { state: "http_response_received", request: 1, status: 302 },
        }),
      ],
      [
        "HTTP 429",
        recorded({
          provider_contact: { state: "http_response_received", request: 1, status: 429 },
        }),
      ],
      [
        "HTTP 503",
        recorded({
          provider_contact: { state: "http_response_received", request: 1, status: 503 },
        }),
      ],
      [
        "HTTP 2xx with a malformed or truncated stream",
        recorded({ model_completion: { state: "incomplete", reason: "sse_malformed" } }),
      ],
      ["a withheld credential match", recorded({ q5: { state: "credential_withheld" } })],
      ["a scan that could not finish", recorded({ q5: { state: "scan_failed" } })],
      [
        "a clean response whose commit failed",
        recorded({ model_completion: { state: "incomplete", reason: "settlement_missing" } }),
      ],
      ["a run that timed out", { ...recorded(), outcome: "timeout", exit_code: null }],
      ["an attempt still awaiting recovery", { ...recorded(), gate: "attempt_recovery_needed" }],
    ]
    const expectedReasons = [
      "contact_unknown_after_forward",
      "http_302",
      "http_429",
      "http_503",
      "sse_malformed",
      "credential_withheld",
      "scan_failed",
      "settlement_missing",
      "timeout",
      "attempt_recovery_needed",
    ]
    for (const [index, [row, attempt]] of rows.entries()) {
      expect(taskWorldLiveRunStatus(dispatched(attempt)), row).toBe(3)
      const report = taskWorldLiveRunReport(dispatched(attempt), null)
      expect(report.failure_reason, row).toBe(expectedReasons[index])
      expect(JSON.parse(report.json)).not.toHaveProperty("failure_reason")
      const error = taskWorldLiveProviderError(attempt.live)
      expect(report.provider_error, row).toBe(
        error === null
          ? undefined
          : `${error.kind} (${error.status_code === null ? "no status code" : `status code ${error.status_code}`})`,
      )
      expect(JSON.parse(report.json)).not.toHaveProperty("provider_error")
    }
    // No dispatch: the grant may be consumed, but nothing ran.
    expect(
      taskWorldLiveRunStatus({
        ...dispatched(TASK_WORLD_LIVE_ATTEMPT_ABSENT),
        dispatch: "refused",
        refusal: "credential_missing",
        grant_consumption: "not_consumed",
      }),
    ).toBe(3)
  })

  it("names what to do about each spent budget: which policy field, and how far it goes", () => {
    expect(taskWorldLiveBudgetGuidance("request_limit_reached")).toContain("max_gateway_requests")
    expect(taskWorldLiveBudgetGuidance("request_limit_reached")).toContain(
      "whose policy and grant set max_gateway_requests higher, for example twice as many, at most 100",
    )
    expect(taskWorldLiveBudgetGuidance("request_bytes_exceeded")).toContain(
      "max_gateway_request_bytes",
    )
    expect(taskWorldLiveBudgetGuidance("request_bytes_exceeded")).toContain(
      "for example twice as large, at most 524288; at 524288 already, split the change",
    )
    expect(taskWorldLiveBudgetGuidance("exchange_budget_exceeded")).toContain(
      "fixed exchange budget of 524288 bytes, which no policy field raises",
    )
    for (const budget of TASK_WORLD_LIVE_BUDGETS) {
      expect(taskWorldLiveBudgetGuidance(budget)).toMatch(/^Budget: /u)
      // A raised limit still runs into the exchange budget every request and response share.
      expect(taskWorldLiveBudgetGuidance(budget)).toContain("exchange budget of 524288 bytes")
    }
    expect(taskWorldLiveBudgetGuidance("request_limit_reached")).toContain(
      "the agent asked for more requests",
    )
    // A response over the whole budget alone ran out of the exchange budget too.
    expect(taskWorldLiveBudgetExhausted({ state: "incomplete", reason: "oversize" })).toBe(
      "exchange_budget_exceeded",
    )
    // Every other end the gateway names is no budget.
    for (const reason of [
      "request_policy",
      "request_json",
      "deadline",
      "exception",
      "request_commit_failed",
      "exchange_conflict",
      "http_status",
      "credential_withheld",
      "scan_failed",
      "contact_unknown_after_forward",
    ])
      expect(taskWorldLiveBudgetExhausted({ state: "incomplete", reason }), reason).toBeNull()
    // Only a budget is named one; another cut, or a complete turn, is none.
    expect(
      taskWorldLiveBudgetExhausted({ state: "incomplete", reason: "request_policy" }),
    ).toBeNull()
    expect(taskWorldLiveBudgetExhausted({ state: "complete", finish_reason: "stop" })).toBeNull()
  })

  it("puts the spent budget's next step in the run's and the recovery's human output", () => {
    const view = {
      next_action: "inspect_attempt_result",
      sentence: "The view's sentence.",
    } as const
    const cut = recorded({
      model_completion: { state: "incomplete", reason: "normalized_request_bytes" },
    })
    const step = taskWorldLiveBudgetGuidance("request_bytes_exceeded")
    expect(taskWorldLiveRunReport(dispatched(cut), view).text).toContain(step)
    const recovery: TaskWorldLiveRecoveryResult = {
      task_id: `task-${"b".repeat(32)}`,
      attempt_id: cut.attempt_id,
      recovery: "recovered",
      refusal: null,
      grant_consumption: "consumed",
      executor_code: null,
      attempt: cut,
    }
    expect(taskWorldLiveRecoveryReport(recovery, view).text).toContain(step)
    // Another end names no budget.
    expect(taskWorldLiveRunReport(dispatched(recorded()), view).text).not.toContain("Budget:")
  })

  it("gives the workload deadline separate guidance and keeps the result unsealable", () => {
    const view = {
      next_action: "inspect_attempt_result",
      sentence: "The view's sentence.",
    } as const
    const deadline = recorded({
      model_completion: { state: "incomplete", reason: "deadline" },
    })
    const guidance = taskWorldLiveWorkloadTimeoutGuidance()
    expect(taskWorldLiveWorkloadTimeoutReached(deadline.live.model_completion)).toBe(true)
    expect(guidance).toContain("workload_timeout_ms")
    expect(guidance).toContain("new task")
    expect(taskWorldLiveRunReport(dispatched(deadline), view).text).toContain(guidance)
    expect(
      taskWorldLiveRunReport(
        dispatched({ ...recorded({ model_completion: { state: "unknown" } }), outcome: "timeout" }),
        view,
      ).text,
    ).not.toContain(guidance)
    const recovery: TaskWorldLiveRecoveryResult = {
      task_id: "task-" + "b".repeat(32),
      attempt_id: deadline.attempt_id,
      recovery: "recovered",
      refusal: null,
      grant_consumption: "consumed",
      executor_code: null,
      attempt: deadline,
    }
    expect(taskWorldLiveRecoveryReport(recovery, view).text).toContain(guidance)
    expect(
      taskWorldLiveWorkloadTimeoutReached(
        recorded({ model_completion: { state: "incomplete", reason: "request_policy" } }).live
          .model_completion,
      ),
    ).toBe(false)
  })

  it("labels an incomplete model turn with its reason, so a person reads why it ended", () => {
    expect(
      taskWorldLiveModelCompletionLabel({ state: "incomplete", reason: "request_limit_reached" }),
    ).toBe("incomplete(request_limit_reached)")
    expect(taskWorldLiveModelCompletionLabel({ state: "complete", finish_reason: "stop" })).toBe(
      "complete",
    )
    expect(taskWorldLiveModelCompletionLabel({ state: "not_reached" })).toBe("not_reached")
  })

  it("labels provider contact by state alone and never as model success", () => {
    expect(taskWorldLiveProviderContactLabel({ state: "not_contacted" })).toBe("not_contacted")
    expect(
      taskWorldLiveProviderContactLabel({
        state: "not_contacted",
        reason: "ledger_absent_gateway_never_listened",
      }),
    ).toBe("not_contacted")
    expect(
      taskWorldLiveProviderContactLabel({
        state: "http_response_received",
        request: 1,
        status: 200,
      }),
    ).toBe("http_response_received(200)")
    expect(TaskWorldLiveAttemptSchema.parse(TASK_WORLD_LIVE_ATTEMPT_NOT_STARTED)).toEqual(
      TASK_WORLD_LIVE_ATTEMPT_NOT_STARTED,
    )
    // A provider value outside the metadata grammar never reaches a public result.
    expect(
      TaskWorldLiveAttemptSchema.safeParse({
        ...COMPLETE,
        model_completion: { state: "complete", finish_reason: "stop\nAuthorization: x" },
      }).success,
    ).toBe(false)
  })

  it("names one fix for each refusal that consumed nothing", () => {
    expect(taskWorldLiveRunPrerequisiteAction("credential_missing")).toBe("configure_credential")
    expect(taskWorldLiveRunPrerequisiteAction("host_unsupported")).toBe("fix_host_prerequisite")
    expect(taskWorldLiveRunPrerequisiteAction("pi_image_unavailable")).toBe("fix_host_prerequisite")
    expect(taskWorldLiveRunPrerequisiteAction("grant_expired")).toBe("seal_new_grant")
    expect(taskWorldLiveRunPrerequisiteAction("claim_outcome_unknown")).toBe("preserve_evidence")
    // A consumed grant follows the task view's next action instead.
    const report = taskWorldLiveRunReport(dispatched(recorded()), {
      next_action: "evaluate_attempt",
      sentence: "The view's own sentence.",
    })
    expect(JSON.parse(report.json)).toMatchObject({
      state: "handed_to_owner",
      grant_consumption: "consumed",
      grant_consumed: true,
      next_action: "evaluate_attempt",
      provider_contact: { state: "http_response_received", status: 200 },
    })
    expect(report.text).toContain("Neither establishes acceptance of the patch or a billed amount")
  })

  it("says the attempt measures no cost instead of naming a reported cost", () => {
    const report = taskWorldLiveRunReport(dispatched(recorded()), {
      next_action: "evaluate_attempt",
      sentence: "The view's own sentence.",
    })
    expect(JSON.parse(report.json).limits).toEqual({
      exit_status: "zero_means_terminal_record_read_with_complete_provider_turn",
      acceptance: "not_established",
      cost: "not_measured",
    })
    expect(report.text).toContain(
      "Neither establishes acceptance of the patch or a billed amount; this attempt measures no cost.",
    )
    expect(report.text).not.toContain("reported cost")
  })
})

describe("an untrusted host authorization state", () => {
  const taskId = `task-${"c".repeat(32)}`
  const reports = (cause: "host_state_unsafe" | "record_invalid", location: string) => [
    taskWorldLivePolicyReport(
      {
        state: "refused",
        refusal: "authorization_state_unknown",
        cause,
        location,
        host_capability: { state: "supported", duration_ms: 12, cleanup: "removed" },
      },
      taskId,
      null,
    ),
    taskWorldLiveGrantReport(
      { state: "refused", refusal: "authorization_state_unknown", cause, location },
      taskId,
      null,
    ),
    taskWorldLiveRunReport(
      {
        task_id: taskId,
        attempt_id: `pi-${"a".repeat(32)}`,
        dispatch: "refused",
        refusal: "authorization_state_unknown",
        cause,
        location,
        grant_consumption: "not_consumed",
        executor_code: null,
        attempt: { ...recorded(), gate: "policy_prepared", outcome: null },
      },
      null,
    ),
  ]

  it("keeps live refusal context inside the strict guided error contract", () => {
    for (const report of reports("host_state_unsafe", ".local")) {
      expect(report.status).toBe(3)
      const parsed = CliErrorV2Schema.parse(JSON.parse(report.json))
      expect(parsed.schema).toBe("goppi.cli_error.v2")
      expect(parsed.error).toMatchObject({
        code: "authorization_state_unknown",
        cause: "host_state_unsafe",
        location: ".local",
        next_action: expect.any(String),
        remediation: expect.any(String),
      })
    }
  })

  it("names the refused directory and the chmod for a group-writable one", () => {
    // Ubuntu's umask 002 leaves a ~/.local that another program created like this; the store
    // accepts no group write there, even for the account's own user private group.
    for (const report of reports("host_state_unsafe", ".local")) {
      expect(report.text).toContain("cannot be trusted (host_state_unsafe) at ~/.local.")
      expect(report.text).toContain("Goppi never repairs or replaces it.")
      // The command stands alone on its line, so copying that line runs nothing else.
      const lines = report.text.split("\n")
      const command = lines.findIndex((line) => line.includes("chmod"))
      expect(lines[command]).toBe("chmod go-w ~/'.local'")
      expect(lines[command - 1]).toMatch(/HOME unchanged .*group- or other-writable, run:$/u)
    }
    // The policy's host capability sentence comes before the command, not after it.
    const [policy] = reports("host_state_unsafe", ".local")
    expect(policy?.text).toMatch(
      /Host capability check: supported in 12 ms\..*\nchmod go-w ~\/'\.local'$/su,
    )
  })

  it("offers no chmod for a cause a mode cannot fix", () => {
    for (const report of reports("record_invalid", ".local/state/goppi/authorizations")) {
      expect(report.text).toContain("Inspect it; Goppi never repairs or replaces it.")
      expect(report.text).not.toContain("chmod")
    }
  })
})

it("keeps an unexpected live run failure closed in the versioned stderr contract", () => {
  const report = taskWorldLiveRunFailureReport(`task-${"e".repeat(32)}`)
  expect(report.status).toBe(3)
  expect(report.stream).toBe("stderr")
  expect(CliErrorV2Schema.parse(JSON.parse(report.json)).error).toMatchObject({
    code: "task_run_failed",
    grant_consumption: "unknown",
    grant_consumed: null,
    next_action: "preserve_evidence",
    remediation: "Preserve the project directory for diagnosis. Do not replace stored records.",
  })
})

describe("the pod owner's unconcluded answer", () => {
  it("shows the fixed detail code behind the owner's answer", () => {
    const report = taskWorldLiveRunReport(
      {
        ...dispatched({ ...recorded(), gate: "attempt_recovery_needed" }),
        executor_code: "STORAGE_FAILED",
        executor_detail: "DOCKER_TASK_WORLD_PI_RECORD_INVALID",
      },
      null,
    )
    expect(JSON.parse(report.json).attempt).toMatchObject({
      executor_code: "STORAGE_FAILED",
      executor_detail: "DOCKER_TASK_WORLD_PI_RECORD_INVALID",
    })
    expect(report.text).toContain(
      "the pod owner answered STORAGE_FAILED (DOCKER_TASK_WORLD_PI_RECORD_INVALID)",
    )
    // Without a detail the answer reads as before.
    const bare = taskWorldLiveRunReport(
      { ...dispatched(recorded()), executor_code: "STORAGE_FAILED" },
      null,
    )
    expect(JSON.parse(bare.json).attempt).not.toHaveProperty("executor_detail")
    expect(bare.text).toContain("the pod owner answered STORAGE_FAILED.")
  })
})

describe("live patch eligibility", () => {
  const observation = (
    overrides: Partial<TaskWorldPiLiveAttemptObservation> = {},
  ): TaskWorldPiLiveAttemptObservation => ({
    schema: "goppi.task_world_pi_live_attempt_observation.v1",
    attempt_id: `pi-${"a".repeat(32)}`,
    request_digest: `sha256:${"1".repeat(64)}`,
    receipt_digest: `sha256:${"2".repeat(64)}`,
    collection_files_digest: `sha256:${"3".repeat(64)}`,
    collected_workspace: "matches_collection",
    delta_status: "unattributed_workspace_delta",
    changes: [
      {
        path: "src/state.js",
        operation: "modify",
        before: { mode: "100644", sha256: `sha256:${"4".repeat(64)}`, size_bytes: 3 },
        after: { mode: "100644", sha256: `sha256:${"5".repeat(64)}`, size_bytes: 4 },
      },
    ],
    scope: "within_allowed_paths",
    scope_violations: [],
    attribution: "unattributed",
    content_digest: `sha256:${"6".repeat(64)}`,
    ...overrides,
  })

  it("seals only a complete, collected, live provider turn with a derived delta", () => {
    expect(taskWorldLivePatchIneligibility(recorded(), observation())).toBeNull()
    expect(
      taskWorldLivePatchIneligibility(
        recorded({
          provider_contact: { state: "http_response_received", request: 1, status: 500 },
        }),
        observation(),
      ),
    ).toBe("provider_turn_incomplete")
    expect(
      taskWorldLivePatchIneligibility(
        recorded({ q5: { state: "credential_withheld" } }),
        observation(),
      ),
    ).toBe("provider_turn_incomplete")
    // An agent refused past its request limit never finished: its budget ended the attempt first,
    // so it is named whatever end the run then took, an exit or a timeout while it kept asking.
    const overBudget = recorded({
      model_completion: { state: "incomplete", reason: "request_limit_reached" },
    })
    for (const end of [{}, { exit_code: 1 }, { outcome: "timeout" as const, exit_code: null }])
      expect(taskWorldLivePatchIneligibility({ ...overBudget, ...end }, observation())).toBe(
        "request_limit_reached",
      )
    // The byte budgets are named as the request limit is: one request over the policy's byte limit
    // (as received or once normalized), or the attempt's fixed exchange budget.
    for (const [reason, budget] of [
      ["request_bytes", "request_bytes_exceeded"],
      ["normalized_request_bytes", "request_bytes_exceeded"],
      ["exchange_budget_exceeded", "exchange_budget_exceeded"],
    ] as const)
      for (const end of [{}, { exit_code: 1 }, { outcome: "timeout" as const, exit_code: null }])
        expect(
          taskWorldLivePatchIneligibility(
            { ...recorded({ model_completion: { state: "incomplete", reason } }), ...end },
            observation(),
          ),
        ).toBe(budget)
    // A cleanup still pending speaks first: nothing is read before the attempt's resources are gone.
    expect(
      taskWorldLivePatchIneligibility({ ...overBudget, cleanup: "pending" }, observation()),
    ).toBe("cleanup_not_removed")
    // A session cut for another reason, such as a request the policy refuses, names no budget: it is
    // an incomplete turn, named after the outcome and the exit as before.
    const cut = recorded({ model_completion: { state: "incomplete", reason: "request_policy" } })
    expect(taskWorldLivePatchIneligibility({ ...cut, outcome: "timeout" }, observation())).toBe(
      "attempt_not_completed",
    )
    expect(taskWorldLivePatchIneligibility(cut, observation())).toBe("provider_turn_incomplete")
    const workloadDeadline = recorded({
      model_completion: { state: "incomplete", reason: "deadline" },
    })
    expect(taskWorldLivePatchIneligibility(workloadDeadline, observation())).toBe(
      "provider_turn_incomplete",
    )
    // A v2 ledger with a truncated terminal refusal reads unknown, so the completed prior turn
    // cannot make the patch eligible for evaluation.
    expect(
      taskWorldLivePatchIneligibility(
        recorded({ model_completion: { state: "unknown" } }),
        observation(),
      ),
    ).toBe("provider_turn_incomplete")
    const testProfile = recorded({
      programs: { gateway: "test_profile", relay: "test_profile" },
      evidence: "test_profile_not_live_evidence",
    })
    expect(taskWorldLivePatchIneligibility(testProfile, observation())).toBe(
      "test_profile_not_live_evidence",
    )
    expect(
      taskWorldLivePatchIneligibility(testProfile, observation(), "test_profile_admitted"),
    ).toBeNull()
    expect(
      taskWorldLivePatchIneligibility(
        recorded({
          workspace_quota: {
            state: "workspace_quota_exceeded",
            usage: { pages: 32_769, entries: 4 },
          },
        }),
        observation(),
      ),
    ).toBe("workspace_quota_exceeded")
    expect(
      taskWorldLivePatchIneligibility(
        recorded({ collection: { state: "refused" } }),
        observation(),
      ),
    ).toBe("workspace_not_collected")
    // Not derived yet: still sealable, since evaluation derives the delta before sealing.
    expect(taskWorldLivePatchIneligibility(recorded(), null)).toBeNull()
    expect(
      taskWorldLivePatchIneligibility(
        recorded(),
        observation({ collected_workspace: "changed", delta_status: "unavailable", changes: [] }),
      ),
    ).toBe("delta_unavailable")
    expect(
      taskWorldLivePatchIneligibility(
        recorded(),
        observation({ scope: "scope_violation", scope_violations: [".github/x.yml"] }),
      ),
    ).toBe("scope_violation")
    expect(
      taskWorldLivePatchIneligibility({ ...recorded(), cleanup: "retained_for_operator" }, null),
    ).toBe("cleanup_not_removed")
  })

  it("keeps fixture and live sealing outcomes apart", () => {
    const refusal = {
      schema: "goppi.task_world_patch_refusal.v1",
      task_id: `task-${"b".repeat(32)}`,
      attempt_id: `pi-${"a".repeat(32)}`,
      policy_digest: `sha256:${"1".repeat(64)}`,
      claim_digest: `sha256:${"2".repeat(64)}`,
      request_digest: `sha256:${"3".repeat(64)}`,
      receipt_digest: `sha256:${"4".repeat(64)}`,
      observation_digest: `sha256:${"5".repeat(64)}`,
      base_inventory_digest: `sha256:${"6".repeat(64)}`,
      reason: "collected_workspace_changed",
      writer_exclusivity: "same_user_not_excluded",
      producer_authenticity: "project_local_not_established",
      content_digest: `sha256:${"7".repeat(64)}`,
    }
    expect(() => verifyTaskWorldPatchRefusal(refusal)).toThrow()
    expect(() =>
      verifyTaskWorldPatchSealOutcome({ ...refusal, schema: "goppi.task_world_patch_refusal.v2" }),
    ).toThrow()
  })
})

describe("live journal gate", () => {
  it("reads an unsettled journal this process owns as awaiting recovery once its call returned", async () => {
    const attemptId = `pi-${"c".repeat(32)}`
    const snapshot = {
      ownerScopeVerified: true,
      receipt: null,
      cleanup: "pending",
      reservation: {
        attempt_id: attemptId,
        owner: { pid: process.pid, hostname: PROCESS_HOST, instance_id: "owner" },
      },
    } as unknown as DockerPiLiveSnapshot
    expect(taskWorldLiveJournalGate(snapshot)).toBe("attempt_recovery_needed")
    expect(
      await withActiveTaskWorldLiveAttempt(attemptId, async () =>
        taskWorldLiveJournalGate(snapshot),
      ),
    ).toBe("attempt_in_progress")
    const foreign = {
      ...snapshot,
      reservation: {
        ...snapshot.reservation,
        owner: { pid: 1, hostname: "elsewhere", instance_id: "x" },
      },
    } as unknown as DockerPiLiveSnapshot
    expect(taskWorldLiveJournalGate(foreign)).toBe("attempt_owner_other_host")
  })

  it("does not offer same-host recovery when the owner namespace sidecar was not verified", () => {
    const snapshot = {
      ownerScopeVerified: false,
      ownerPidNamespaceIdentity: null,
      receipt: null,
      cleanup: "pending",
      reservation: {
        attempt_id: `pi-${"d".repeat(32)}`,
        owner: { pid: 2_147_483_647, hostname: PROCESS_HOST, instance_id: "owner" },
      },
    } as unknown as DockerPiLiveSnapshot
    expect(taskWorldLiveJournalGate(snapshot)).toBe("execution_evidence_invalid")
  })

  it.skipIf(process.platform !== "darwin")(
    "distinguishes a verified Darwin owner namespace from a missing sidecar",
    () => {
      const snapshot = {
        ownerPidNamespaceIdentity: null,
        receipt: null,
        cleanup: "pending",
        reservation: {
          attempt_id: `pi-${"e".repeat(32)}`,
          owner: { pid: 2_147_483_647, hostname: PROCESS_HOST, instance_id: "owner" },
        },
      } as unknown as DockerPiLiveSnapshot
      expect(taskWorldLiveJournalGate({ ...snapshot, ownerScopeVerified: true })).toBe(
        "attempt_recovery_needed",
      )
      expect(taskWorldLiveJournalGate({ ...snapshot, ownerScopeVerified: false })).toBe(
        "execution_evidence_invalid",
      )
    },
  )
})

describe("an unclaimed live attempt read where its claim is not recorded", () => {
  it("is decided on the policy host, unless its recorded grant already expired", () => {
    const nowMs = Date.parse("2026-11-23T00:00:00.000Z")
    const policy = {
      schema: "goppi.task_world_execution_policy.v4",
      provider: "openai_compatible",
      attempt_id: `pi-${"d".repeat(32)}`,
      model: EXAMPLE_MODEL,
    } as unknown as TaskWorldLiveExecutionPolicy
    const grant = (expiresAt: string) =>
      ({
        authorized_at: "2026-11-22T00:00:00.000Z",
        expires_at: expiresAt,
      }) as unknown as TaskWorldExecutionGrantV2
    const read = (
      hostRecords: Parameters<typeof classifyTaskWorldLiveAttempt>[0]["hostRecords"],
      recorded: TaskWorldExecutionGrantV2 | null,
      read: TaskWorldLiveExecutionPolicy = policy,
    ) =>
      classifyTaskWorldLiveAttempt({
        policy: read,
        grant: recorded,
        claim: null,
        snapshot: null,
        nowMs,
        hostRecords,
      })
    const later = grant("2026-11-23T12:00:00.000Z")
    const expired = grant("2026-11-22T12:00:00.000Z")
    expect(read("not_here", null)).toMatchObject({
      gate: "policy_prepared",
      policy_attempt: "decided_on_policy_host",
      grant_consumption: "unknown",
    })
    expect(read("not_here", later)).toMatchObject({ policy_attempt: "decided_on_policy_host" })
    // An expired recorded grant leaves the attempt to no grant on any host.
    expect(read("not_here", expired)).toMatchObject({
      gate: "policy_prepared",
      policy_attempt: "recorded_grant_expired",
      grant_consumption: "unknown",
    })
    expect(read("not_consumed", later)).toMatchObject({
      policy_attempt: "available_to_recorded_grant",
      grant_consumption: "not_consumed",
    })
    expect(read("consumed", expired)).toMatchObject({
      gate: "grant_consumed_claim_unrecorded",
      policy_attempt: "consumed",
    })
    // Another explicitly selected model has the same host/grant state; v3 retires no model name.
    const alternateModel = { ...policy, model: "example-model-2" } as TaskWorldLiveExecutionPolicy
    for (const [hostRecords, recorded, expected] of [
      ["not_consumed", null, "available"],
      ["not_consumed", later, "available_to_recorded_grant"],
      ["not_here", null, "decided_on_policy_host"],
      ["not_here", expired, "recorded_grant_expired"],
    ] as const)
      expect(read(hostRecords, recorded, alternateModel)).toMatchObject({
        gate: "policy_prepared",
        policy_attempt: expected,
        grant_consumption: hostRecords === "not_here" ? "unknown" : "not_consumed",
      })
    expect(read("consumed", later, alternateModel)).toMatchObject({
      gate: "grant_consumed_claim_unrecorded",
      policy_attempt: "consumed",
    })
  })
})

describe("host authorization state another publication left unjudged", () => {
  const taskId = `task-${"b".repeat(32)}`
  const host = { cause: "publication_unsettled", location: ".local/state/goppi/authorizations/key" }
  const capability = { state: "not_checked", duration_ms: null, cleanup: "not_needed" } as const
  const run = (
    detail: Readonly<{ cause: string; location: string }>,
    grant_consumption: TaskWorldLiveRunResult["grant_consumption"],
  ): TaskWorldLiveRunResult => ({
    task_id: taskId,
    attempt_id: `pi-${"a".repeat(32)}`,
    dispatch: "refused",
    refusal: "authorization_state_unknown",
    ...detail,
    grant_consumption,
    ...(grant_consumption === "not_consumed" ? { presented_grant: "claimable" as const } : {}),
    executor_code: null,
    attempt: { ...TASK_WORLD_LIVE_ATTEMPT_ABSENT, attempt_id: `pi-${"a".repeat(32)}` },
  })
  const policy = (detail: Readonly<{ cause: string; location: string }>) =>
    taskWorldLivePolicyReport(
      {
        state: "refused",
        refusal: "authorization_state_unknown",
        host_capability: capability,
        ...detail,
      },
      taskId,
      null,
    )
  const grant = (detail: Readonly<{ cause: string; location: string }>) =>
    taskWorldLiveGrantReport(
      { state: "refused", refusal: "authorization_state_unknown", ...detail },
      taskId,
      null,
    )

  it("sends every command to run again instead of inspecting state nothing showed damaged", () => {
    const reports = [
      [policy(host), "prepare_policy_again"],
      [grant(host), "seal_grant"],
      [taskWorldLiveRunReport(run(host, "not_consumed"), null), "run_again"],
    ] as const
    for (const [report, action] of reports) {
      expect(JSON.parse(report.json).error).toMatchObject({ next_action: action, ...host })
      // A scan that ran out of time confirmed nothing; it never reads as a second, concurrent run.
      expect(report.text).toContain(
        `could not confirm this account's host authorization state at ~/${host.location} within its wait limit (about 10 seconds), so it judged nothing (publication_unsettled).`,
      )
      expect(report.text).not.toContain("cannot be trusted")
      expect(report.text).not.toMatch(/another process|still writing/)
      // Nothing was judged unsafe, so the host_state_unsafe chmod line never follows it.
      expect(report.text).not.toContain("chmod")
    }
    expect(policy(host).text).toContain("Run the same command again.")
    expect(grant(host).text).toContain("Run the same command again.")
    const runReport = taskWorldLiveRunReport(run(host, "not_consumed"), null)
    expect(runReport.text).toContain(
      'Run the same command again only once this account\'s host records show the grant unused; see "Task Pi foreign-host recovery limit" in docs/OPERATIONS_RUNBOOK.md for what to check and preserve.',
    )
    expect(runReport.text).toContain("The grant was not consumed")
    expect(runReport.text).toContain("Next: run_again. Run the same command again.")
    expect(runReport.text).not.toContain("ps -p")
    expect(
      taskWorldLiveRunPrerequisiteAction(
        "authorization_state_unknown",
        undefined,
        "publication_unsettled",
      ),
    ).toBe("run_again")
  })

  it("still preserves evidence when the grant's consumption is unknown", () => {
    const report = taskWorldLiveRunReport(run(host, "unknown"), null)
    expect(JSON.parse(report.json).error).toMatchObject({
      next_action: "preserve_evidence",
      grant_consumed: null,
    })
    expect(report.text).toContain(
      "Next: preserve_evidence. Preserve the project evidence and this account's host state for diagnosis.",
    )
    expect(report.text).not.toContain("Next: run_again")
  })

  it("still sends residue to inspection", () => {
    const residue = { ...host, cause: "publication_residue" }
    for (const report of [
      policy(residue),
      grant(residue),
      taskWorldLiveRunReport(run(residue, "not_consumed"), null),
    ]) {
      expect(JSON.parse(report.json).error.next_action).toBe("inspect_host_state")
      expect(report.text).toContain("cannot be trusted")
    }
  })
})
