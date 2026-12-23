import { describe, expect, it } from "vitest"

import {
  projectRunAttemptDiagnostics,
  RunAttemptDiagnosticsSchema,
} from "../../../src/application/live-execution/attempt-diagnostics.js"
import type {
  LocalReceiptObservation,
  LocalRunResult,
} from "../../../src/application/live-execution/run-store.js"
import {
  type NativeProcessReceipt,
  sealNativeProcessReceipt,
} from "../../../src/runtime/native-contracts.js"

const DIGEST = `sha256:${"a".repeat(64)}`

function receipt(
  attemptId: string,
  terminationReason: NativeProcessReceipt["termination_reason"],
  exitCode: number | null,
  exitSignal: string | null = null,
): NativeProcessReceipt {
  return sealNativeProcessReceipt({
    schema: "goppi.native_process_receipt.v1",
    backend: "native",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: attemptId,
    request_digest: DIGEST,
    executable_digest: DIGEST,
    executable_source: "private_content_snapshot",
    profile_identity_digest: DIGEST,
    snapshot_digest: DIGEST,
    platform: "linux",
    architecture: "secret-architecture-canary",
    process_instance_id: "a51a2e02-ebae-4f93-bd7b-b9d23a6b12c0",
    observed_pid: 4242,
    observed_pgid: 4343,
    observed_start_token: "secret-start-token-canary",
    termination_reason: terminationReason,
    exit_code: exitCode,
    exit_signal: exitSignal,
    output_available: true,
    stdout: { bytes: 20, digest: DIGEST, truncated: false },
    stderr: { bytes: 30, digest: DIGEST, truncated: false },
    observed_started_at: "2026-10-12T00:00:00.000Z",
    observed_finished_at: "2026-10-12T00:00:01.000Z",
    duration_ms: 1000,
  })
}

function observation(
  operation: "runner" | "verifier",
  processReceipt: NativeProcessReceipt,
  metadata: Readonly<Record<string, unknown>> = {},
): LocalReceiptObservation {
  return {
    stage: "same_batch",
    variant: "baseline",
    case_id: "same-private-case-canary",
    operation,
    receipt: processReceipt,
    ...metadata,
  } as LocalReceiptObservation
}

/** Completes an `unknown_cost` that names only its provider error. */
function withTransportKind(item: LocalReceiptObservation): LocalReceiptObservation {
  if (item.unknown_cost === undefined) return item
  return {
    ...item,
    unknown_cost: {
      ...item.unknown_cost,
      kind: "transport_error",
      completed_assistant_messages: 0,
      lower_bound: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        pi_reported_cost_usd: 0,
      },
    },
  }
}

function result(
  observations: readonly LocalReceiptObservation[] = [],
  stageArtifacts: readonly unknown[] = [],
  backend: "native" | "docker" = "native",
): LocalRunResult {
  return {
    schema: "goppi.local_run_result.v1",
    ...(backend === "native" ? { backend } : {}),
    reservation: { ...(backend === "native" ? { backend } : {}) },
    cycle: { stage_artifacts: stageArtifacts },
    profile: "pi_0_84_4",
    observations,
    authentication_tag: DIGEST,
  } as unknown as LocalRunResult
}

it("does not project a Docker-only candidate output attempt as native diagnostics", () => {
  const native = observation("runner", receipt("candidate-output", "completed", 0))
  expect(() =>
    projectRunAttemptDiagnostics(
      result([{ ...native, operation: "candidate_output" } as LocalReceiptObservation]),
    ),
  ).toThrow("native attempt diagnostics require native process receipts")
})

function evaluatedStage(
  missing: Readonly<{
    infra: number
    verifier_infra: number
    exhausted_retries: number
    not_started: number
  }>,
  endpoint: Readonly<{ agent_timeout: number; agent_budget: number; agent_answer?: number }>,
) {
  return {
    status: "evaluated",
    measurement_receipt: {
      accounting: {
        unique_cases: 1,
        planned_primary_pairs: 1,
        primary_complete_pairs: 0,
        all_complete_pairs: 0,
        variant_attempts: 2,
        missing_units: {
          total: Object.values(missing).reduce((total, count) => total + count, 0),
          baseline: 0,
          candidate: 0,
          by_reason: missing,
        },
        endpoint_failures: {
          total: Object.values(endpoint).reduce((total, count) => total + count, 0),
          baseline: 0,
          candidate: 0,
          by_reason: endpoint,
        },
      },
    },
  }
}

describe("native run attempt diagnostics", () => {
  it("keeps missing and completed non-native results distinct without manufactured counts", () => {
    expect(projectRunAttemptDiagnostics(undefined)).toEqual({
      schema: "goppi.run_attempt_diagnostics.v1",
      status: "unavailable",
    })
    expect(projectRunAttemptDiagnostics(result([], [], "docker"))).toEqual({
      schema: "goppi.run_attempt_diagnostics.v1",
      status: "not_applicable",
    })
  })

  it("reports an explicitly empty retained native observation scope", () => {
    expect(projectRunAttemptDiagnostics(result())).toEqual({
      schema: "goppi.run_attempt_diagnostics.v1",
      status: "available",
      scope: "authenticated_retained_receipt_observations",
      operations: {
        runner: emptyOperation(),
        verifier: emptyOperation(),
      },
      evaluated_evidence: { status: "unavailable" },
    })
  })

  it("buckets every terminal reason, bounded exit codes, signals, and overlapping transport markers", () => {
    const observations = [
      observation("runner", receipt("completed-zero", "completed", 0)),
      observation("runner", receipt("completed-one-a", "completed", 1)),
      observation("runner", receipt("completed-one-b", "completed", 1)),
      observation("runner", receipt("completed-255", "completed", 255)),
      observation("runner", receipt("completed-negative", "completed", -9)),
      observation("runner", receipt("completed-large", "completed", 256)),
      observation("runner", receipt("timeout", "timeout", null), {
        unknown_cost: {
          kind: "transport_error",
          error_message: "secret-transport-message-canary",
          completed_assistant_messages: 0,
          lower_bound: {
            input_tokens: 0,
            output_tokens: 0,
            total_tokens: 0,
            pi_reported_cost_usd: 0,
          },
        },
      }),
      observation("runner", receipt("aborted", "aborted", null)),
      observation("runner", receipt("output-limit", "output_limit", null)),
      observation("runner", receipt("stdin-error", "stdin_error", null)),
      observation("runner", receipt("start-failed", "start_failed", null)),
      observation("runner", receipt("signaled-known", "signaled", null, "SIGTERM"), {
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
          pi_reported_cost_usd: 0.1,
        },
        provider_outage: {
          error_message: "secret-provider-message-canary",
          completed_assistant_messages: 1,
        },
      }),
      observation("runner", receipt("signaled-known-reverse-first", "signaled", null, "SIGUSR1")),
      observation("runner", receipt("signaled-known-reverse-second", "signaled", null, "SIGABRT")),
      observation("runner", receipt("signaled-unknown", "signaled", null, "SECRET_SIGNAL_CANARY")),
      observation("runner", receipt("signaled-null", "signaled", null)),
      observation("runner", receipt("unknown-after-start", "outcome_unknown_after_start", null)),
    ]
    const before = structuredClone(observations)

    const projected = projectRunAttemptDiagnostics(result(observations))

    expect(projected).toMatchObject({
      status: "available",
      operations: {
        runner: {
          recorded_receipt_count: 17,
          terminal_counts: {
            completed_zero: 1,
            completed_nonzero: 5,
            timeout: 1,
            aborted: 1,
            output_limit: 1,
            stdin_error: 1,
            start_failed: 1,
            signaled: 5,
            outcome_unknown_after_start: 1,
          },
          nonzero_exit_codes: [
            { exit_code: 1, count: 2 },
            { exit_code: 255, count: 1 },
          ],
          other_nonzero_exit_code_count: 2,
          signals: [
            { signal: "SIGABRT", count: 1 },
            { signal: "SIGTERM", count: 1 },
            { signal: "SIGUSR1", count: 1 },
          ],
          other_or_unspecified_signal_count: 2,
          transport_marker_count: 2,
        },
      },
      // Both records hold text of the provider, and neither text names a cause.
      provider_errors: [{ kind: "unknown", status_code: null, attempts: 2 }],
    })
    expect(observations).toEqual(before)
    expect(JSON.stringify(projected)).not.toMatch(
      /secret|same-private-case|completed-one|4242|4343|sha256/u,
    )
  })

  it("counts provider errors by attempt, with one rule for old and new records", () => {
    const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, pi_reported_cost_usd: 0.1 }
    const runner = (id: string, metadata: Readonly<Record<string, unknown>>) =>
      observation("runner", receipt(id, "completed", 0), metadata)
    const projected = projectRunAttemptDiagnostics(
      result(
        [
          runner("new-timeout", {
            unknown_cost: { provider_error: { kind: "timeout", status_code: null } },
          }),
          runner("old-transport", {
            unknown_cost: { error_message: "401: secret-old-text-canary fake-key****cdef" },
          }),
          runner("old-outage", {
            usage,
            provider_outage: {
              error_message: "OpenAI API error (401): secret-old-text-canary",
              completed_assistant_messages: 1,
            },
          }),
          runner("new-outage", {
            usage,
            provider_outage: {
              provider_error: { kind: "authentication", status_code: 403 },
              completed_assistant_messages: 1,
            },
          }),
          runner("no-error", { usage }),
        ].map(withTransportKind),
      ),
    )

    expect(projected).toMatchObject({
      operations: { runner: { recorded_receipt_count: 5, transport_marker_count: 4 } },
      provider_errors: [
        { kind: "authentication", status_code: 401, attempts: 2 },
        { kind: "authentication", status_code: 403, attempts: 1 },
        { kind: "timeout", status_code: null, attempts: 1 },
      ],
    })
    expect(JSON.stringify(projected)).not.toMatch(/secret|fake-key/u)
    expect(
      RunAttemptDiagnosticsSchema.safeParse({
        ...projected,
        provider_errors: [{ kind: "authentication", status_code: 401, attempts: 1 }],
      }).success,
    ).toBe(false)
  })

  it("does not count an answer without usage or cost as a provider error", () => {
    const lower_bound = {
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      pi_reported_cost_usd: 0,
    }
    const unreported = (kind: "usage_not_reported" | "cost_not_reported") => ({
      unknown_cost: { kind, completed_assistant_messages: 1, lower_bound },
    })
    const provider_error = { kind: "rate_limited", status_code: 429 }
    const outage = { provider_error, completed_assistant_messages: 1 }
    const projected = projectRunAttemptDiagnostics(
      result([
        observation(
          "runner",
          receipt("no-usage", "completed", 0),
          unreported("usage_not_reported"),
        ),
        observation("runner", receipt("no-cost", "completed", 0), unreported("cost_not_reported")),
        observation("runner", receipt("no-usage-then-refused", "completed", 0), {
          ...unreported("usage_not_reported"),
          provider_outage: outage,
        }),
        observation("runner", receipt("refused", "completed", 0), {
          unknown_cost: {
            kind: "transport_error",
            provider_error,
            completed_assistant_messages: 0,
            lower_bound,
          },
        }),
      ]),
    )
    expect(projected).toMatchObject({
      operations: { runner: { recorded_receipt_count: 4, transport_marker_count: 2 } },
      provider_errors: [{ ...provider_error, attempts: 2 }],
    })
  })

  it("omits provider errors when no attempt record holds one, which does not deny one", () => {
    // A timeout, and a refusal that a Claude run records as a plain exit, say nothing of a cause.
    const projected = projectRunAttemptDiagnostics(
      result([
        observation("runner", receipt("timeout", "timeout", null)),
        observation("runner", receipt("plain-exit", "completed", 1)),
      ]),
    )
    expect(projected).not.toHaveProperty("provider_errors")
    // An output of goppi 0.0.5 counts the marker and has no provider errors. It stays valid.
    if (projected.status !== "available") throw new Error("expected native diagnostics")
    const runner = { ...projected.operations.runner, transport_marker_count: 1 }
    expect(
      RunAttemptDiagnosticsSchema.safeParse({
        ...projected,
        operations: { ...projected.operations, runner },
      }).success,
    ).toBe(true)
  })

  it("counts repeated receipts rather than treating a repeated case as one independent unit", () => {
    const projected = projectRunAttemptDiagnostics(
      result([
        observation("runner", receipt("repeat-0", "completed", 0)),
        observation("runner", receipt("repeat-1", "completed", 0)),
      ]),
    )
    expect(projected.status === "available" && projected.operations.runner).toMatchObject({
      recorded_receipt_count: 2,
      terminal_counts: { completed_zero: 2 },
    })
  })

  it("keeps verifier process completion separate from evaluated false or invalid-answer evidence", () => {
    const verifier = observation("verifier", receipt("verifier-zero", "completed", 0))
    const ordinaryFalse = projectRunAttemptDiagnostics(
      result(
        [verifier],
        [
          evaluatedStage(
            { infra: 0, verifier_infra: 0, exhausted_retries: 0, not_started: 0 },
            { agent_timeout: 0, agent_budget: 0 },
          ),
        ],
      ),
    )
    const invalidAnswer = projectRunAttemptDiagnostics(
      result(
        [verifier],
        [
          evaluatedStage(
            { infra: 0, verifier_infra: 1, exhausted_retries: 0, not_started: 0 },
            { agent_timeout: 0, agent_budget: 0 },
          ),
        ],
      ),
    )

    expect(ordinaryFalse).toMatchObject({
      operations: { verifier: { terminal_counts: { completed_zero: 1 } } },
      evaluated_evidence: {
        status: "available",
        missing_units: { by_reason: { verifier_infra: 0 } },
        endpoint_failures: {
          total: 0,
          by_reason: { agent_timeout: 0, agent_budget: 0, agent_answer: 0 },
        },
      },
    })
    expect(invalidAnswer).toMatchObject({
      operations: { verifier: { terminal_counts: { completed_zero: 1 } } },
      evaluated_evidence: {
        status: "available",
        missing_units: { by_reason: { verifier_infra: 1 } },
        endpoint_failures: {
          total: 0,
          by_reason: { agent_timeout: 0, agent_budget: 0, agent_answer: 0 },
        },
      },
    })
  })

  it("aggregates evaluated-stage reason counts and refuses incompatible native receipt backends", () => {
    const aggregate = projectRunAttemptDiagnostics(
      result(
        [],
        [
          evaluatedStage(
            { infra: 1, verifier_infra: 2, exhausted_retries: 3, not_started: 4 },
            { agent_timeout: 5, agent_budget: 6 },
          ),
          evaluatedStage(
            { infra: 10, verifier_infra: 20, exhausted_retries: 30, not_started: 40 },
            { agent_timeout: 50, agent_budget: 60, agent_answer: 70 },
          ),
        ],
      ),
    )
    expect(aggregate).toMatchObject({
      evaluated_evidence: {
        status: "available",
        missing_units: {
          total: 110,
          by_reason: { infra: 11, verifier_infra: 22, exhausted_retries: 33, not_started: 44 },
        },
        endpoint_failures: {
          total: 191,
          by_reason: { agent_timeout: 55, agent_budget: 66, agent_answer: 70 },
        },
      },
    })

    const incompatible = observation("runner", receipt("native", "completed", 0))
    const dockerReceipt = { ...incompatible.receipt, schema: "goppi.docker_process_receipt.v1" }
    expect(() =>
      projectRunAttemptDiagnostics(
        result([{ ...incompatible, receipt: dockerReceipt } as unknown as LocalReceiptObservation]),
      ),
    ).toThrow("native attempt diagnostics require native process receipts")
  })

  it("enforces strict bounded count, histogram, and total invariants", () => {
    const valid = projectRunAttemptDiagnostics(
      result([observation("runner", receipt("one", "completed", 1))]),
    )
    expect(RunAttemptDiagnosticsSchema.safeParse(valid).success).toBe(true)
    expect(
      RunAttemptDiagnosticsSchema.safeParse({
        ...valid,
        operations: {
          ...(valid.status === "available" ? valid.operations : {}),
          runner: {
            ...(valid.status === "available" ? valid.operations.runner : emptyOperation()),
            recorded_receipt_count: -1,
          },
        },
      }).success,
    ).toBe(false)
    expect(
      RunAttemptDiagnosticsSchema.safeParse({
        ...valid,
        operations: {
          ...(valid.status === "available" ? valid.operations : {}),
          runner: {
            ...(valid.status === "available" ? valid.operations.runner : emptyOperation()),
            transport_marker_count: 2,
          },
        },
      }).success,
    ).toBe(false)
    expect(
      RunAttemptDiagnosticsSchema.safeParse({
        ...valid,
        operations: {
          ...(valid.status === "available" ? valid.operations : {}),
          runner: {
            ...(valid.status === "available" ? valid.operations.runner : emptyOperation()),
            recorded_receipt_count: Number.MAX_SAFE_INTEGER + 1,
          },
        },
      }).success,
    ).toBe(false)
    expect(
      RunAttemptDiagnosticsSchema.safeParse({
        ...valid,
        operations: {
          ...(valid.status === "available" ? valid.operations : {}),
          runner: {
            ...(valid.status === "available" ? valid.operations.runner : emptyOperation()),
            nonzero_exit_codes: [
              { exit_code: 2, count: 1 },
              { exit_code: 1, count: 0 },
            ],
          },
        },
      }).success,
    ).toBe(false)
    expect(
      RunAttemptDiagnosticsSchema.safeParse({
        ...valid,
        operations: {
          ...(valid.status === "available" ? valid.operations : {}),
          runner: {
            ...(valid.status === "available" ? valid.operations.runner : emptyOperation()),
            signals: [{ signal: "SECRET_SIGNAL_CANARY", count: 0 }],
          },
        },
      }).success,
    ).toBe(false)
    expect(
      RunAttemptDiagnosticsSchema.safeParse({
        ...valid,
        unexpected_private_field: "secret",
      }).success,
    ).toBe(false)
  })
})

function emptyOperation() {
  return {
    recorded_receipt_count: 0,
    terminal_counts: {
      completed_zero: 0,
      completed_nonzero: 0,
      timeout: 0,
      aborted: 0,
      output_limit: 0,
      stdin_error: 0,
      start_failed: 0,
      signaled: 0,
      outcome_unknown_after_start: 0,
    },
    nonzero_exit_codes: [],
    other_nonzero_exit_code_count: 0,
    signals: [],
    other_or_unspecified_signal_count: 0,
    transport_marker_count: 0,
  }
}
