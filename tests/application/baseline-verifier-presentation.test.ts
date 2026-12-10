import { describe, expect, it } from "vitest"
import { sealApplicationCommandResult } from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"

const digest = `sha256:${"a".repeat(64)}`
const next = "goppi baseline inspect-activity --run controls --suite review --human"
function render(data: unknown, code = "COMMAND_FAILED", success = false) {
  return renderApplicationCommand(
    sealApplicationCommandResult({
      schema: "goppi.command_result.v1",
      command: "baseline",
      status: success ? "success" : "refused",
      code,
      exit_code: success ? 0 : 3,
      data,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    }),
  )
}
function controls(execution_status = "completed", controls_match: boolean | null = false) {
  return {
    schema: "goppi.baseline_verifier_control_result.v1",
    action: "baseline_check_verifier",
    alias: "controls",
    suite_id: "review",
    execution_status,
    controls_match,
    counts: { planned: 2, observed: 2, matched: controls_match === true ? 2 : 1, unstarted: 0 },
    controls: [
      {
        control_id: "correct",
        expected_category: "binary_true",
        observed_category: "binary_true",
        matched: true,
        operational_code: null,
      },
      {
        control_id: "wrong",
        expected_category: "binary_false",
        observed_category: controls_match === true ? "binary_false" : "binary_true",
        matched: controls_match === true,
        operational_code: null,
      },
    ],
    evidence_scope: "verifier_control_observation",
    goppi_runner_started: false,
    goppi_credential_resolver_called: false,
    goppi_model_credentials_injected: false,
    verifier_external_network_or_model_contact: "not_observed",
    grant_consumed: false,
    evaluation_outcome: false,
    approval_created: false,
    calibration_established: false,
    verifier_execution_scope: "trusted_local_unsandboxed",
    next_command: next,
  }
}
describe("baseline verifier human results", () => {
  it("explains a matched false result without changing sealed JSON or its digest", () => {
    const data = controls("completed", true)
    const result = sealApplicationCommandResult({
      schema: "goppi.command_result.v1",
      command: "baseline",
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      data,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    })
    const serialized = JSON.stringify(result)
    const originalDigest = result.content_digest
    const text = renderApplicationCommand(result)
    expect(text).toContain("wrong: expected binary_false; observed binary_false; match")
    expect(text).toContain("full expected and observed outcomes")
    expect(text).toContain("verifier returned false for the supplied answer")
    expect(text).toContain("grading reasons; operational codes describe execution problems")
    expect(JSON.stringify(result)).toBe(serialized)
    expect(result.content_digest).toBe(originalDigest)
  })

  it("preserves a mismatch even when the displayed unknown categories agree", () => {
    const data = controls("completed", true)
    data.controls_match = false
    data.controls.push({
      control_id: "unknown-detail",
      expected_category: "unknown",
      observed_category: "unknown",
      matched: false,
      operational_code: null,
    })
    data.counts = { planned: 3, observed: 3, matched: 2, unstarted: 0 }
    const text = render(data, "COMMAND_COMPLETED")
    expect(text).toContain("Controls matched: no")
    expect(text).toContain("unknown-detail: expected unknown; observed unknown; mismatch")
    expect(text).toContain("full expected and observed outcomes")
  })

  it("renders a completed mismatch before the success-only baseline branch", () => {
    const text = render(controls(), "COMMAND_COMPLETED")
    expect(text).toContain("Execution: completed")
    expect(text).toContain("Controls matched: no")
    expect(text).toContain("wrong: expected binary_false; observed binary_true; mismatch")
    expect(text).toContain(next)
    expect(text).toContain("does not establish verifier accuracy")
    expect(text).toContain("calibration")
    expect(text).toContain("consumed no execution grant")
  })
  it.each(["operational_failure", "incomplete_terminal", "incomplete_operator_attested"])(
    "keeps %s distinct from mismatch",
    (state) => {
      const data = {
        ...controls(state, null),
        counts: {
          planned: 2,
          observed: state === "operational_failure" ? 1 : 0,
          matched: 0,
          unstarted: state === "operational_failure" ? 1 : 2,
        },
        controls: controls().controls.map((row, index) => ({
          ...row,
          observed_category:
            state === "operational_failure" && index === 0
              ? "operational_failure"
              : "not_started_after_cancellation",
          operational_code:
            state === "operational_failure" && index === 0 ? "verifier_timeout" : "not_started",
          matched: null,
        })),
      }
      const text = render(data)
      expect(text).toContain(`Execution: ${state}`)
      expect(text).toContain("Controls matched: not established")
      expect(text).toContain(
        state === "operational_failure" ? "code: verifier_timeout" : "code: not_started",
      )
      expect(text).toContain(next)
      expect(text).toContain("Verifier external network/model activity: not observed")
    },
  )
  it("renders busy inspection data even in a refused command result", () => {
    const text = render({
      schema: "goppi.baseline_activity_inspection.v1",
      action: "baseline_inspect_activity",
      alias: "controls",
      operation: "check_verifier",
      suite_id: "review",
      state: "activity_unknown",
      activity_state_digest: digest,
      reconciliation_target_digest: digest,
      owner_status: "same_host_live",
      attempt_counts: {
        expected: 2,
        absent: 1,
        reserved: 1,
        receipted: 0,
        cleanup_complete: 0,
        cleanup_pending: 1,
      },
      next_command: next,
      pending_attestation_template: null,
    })
    expect(text).toContain("Activity: activity_unknown")
    expect(text).toContain("Cleanup pending: 1")
    expect(text).toContain(next)
  })
  it.each([
    "verifier_controls_incomplete_operator_attested",
    "verifier_preintent_operator_attested",
    "preconsumption_operator_attested",
  ])("does not turn %s reconciliation into observed cleanup", (status) => {
    const operation =
      status === "preconsumption_operator_attested" ? "execute_baseline" : "check_verifier"
    const hasControls = status === "verifier_controls_incomplete_operator_attested"
    const text = render(
      {
        schema: "goppi.baseline_activity_reconciliation_output.v1",
        action: "baseline_reconcile_activity",
        alias: "controls",
        operation,
        suite_id: operation === "check_verifier" ? "review" : null,
        reconciliation_status: status,
        activity_state_digest: digest,
        reconciliation_target_digest: digest,
        preparation_digest: digest,
        admission_reservation_digest: digest,
        attestation_digest: digest,
        grant_consumed: false,
        baseline_dispatch_started: false,
        quiescence_basis: "operator_attestation",
        quiescence_observed: false,
        ...(hasControls ? { summary_digest: digest } : { reconciliation_result_digest: digest }),
        ...(hasControls ? { controls_match: null } : {}),
        native_state_mutated: false,
        authority_granted: false,
        next_command: next,
      },
      "COMMAND_COMPLETED",
      !hasControls,
    )
    expect(text).toContain("Operator attestation recorded; cleanup was not independently observed")
    expect(text).toContain(next)
    if (!hasControls) expect(text).not.toContain("Controls matched:")
    else expect(text).toContain("Controls matched: not established")
  })
})
