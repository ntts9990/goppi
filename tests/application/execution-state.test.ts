import { describe, expect, it } from "vitest"
import { projectExecutionState } from "../../src/application/execution-state.js"

const digest = `sha256:${"a".repeat(64)}`
const common = {
  schema: "goppi.run_get_result.v1",
  action: "get_run",
  assessment_status: "complete",
  reason_codes: [],
  evidence_refs: [],
  next_actions: [],
  required_fields: [],
  requires_user_decision: false,
  activity: "unknown",
}

describe("execution state projection", () => {
  it.each(["rejected", "indeterminate", "screened", "confirmed", "incomplete"])(
    "keeps completed evidence separate from %s quality and unknown deployment",
    (classification) => {
      const state = projectExecutionState("test-run", {
        ...common,
        storage_state: "complete",
        reservation: { run_alias: "test-run", run_id: digest, plan_digest: digest },
        view: {
          schema: "goppi.local_run_view.v6",
          action: "gate",
          run_id: digest,
          run_alias: "test-run",
          command_completed: true,
          classification,
          quality_exit_code: 2,
          evidence_scope: {
            schema: "goppi.local_evidence_scope.v1",
            subject: {
              run_id: digest,
              reservation_digest: digest,
              cycle_digest: digest,
              result_payload_digest: digest,
            },
            result_authentication: "not_checked",
            stages: [],
            producer_origin: "not_established",
            limits: {
              verifier_validity: "not_established",
              statistical_independence: "not_established",
              operator_independence: "not_established",
              container_identity_separation: "not_compared",
            },
          },
        },
      })
      expect(state).toMatchObject({
        result_record: "complete",
        decision: classification,
        fresh_attempts_started: 0,
        resume_possible: "not_applicable",
        cleanup_state: "unknown",
        may_have_charged: "possible",
        activity: "unknown",
        merge_authorized: false,
        deployment_state: "not_observed",
      })
    },
  )

  it("does not turn a reservation into a live process or authorization to resume", () => {
    expect(
      projectExecutionState("test-run", {
        ...common,
        storage_state: "reserved",
        next_actions: [{ action: "evaluate", arguments: { plan: digest, run_alias: "test-run" } }],
        requires_user_decision: true,
      }),
    ).toMatchObject({
      result_record: "unfinished",
      decision: null,
      fresh_attempts_started: 0,
      resume_possible: "requires_validation",
      activity: "unknown",
      cleanup_state: "unknown",
      may_have_charged: "unknown",
    })
  })

  it("does not infer resume eligibility from a reservation without an evaluate action", () => {
    expect(
      projectExecutionState("test-run", { ...common, storage_state: "reserved" }),
    ).toMatchObject({
      result_record: "unfinished",
      resume_possible: "unknown",
    })
  })

  it.each(["missing", "invalid"])("does not invent a verdict from %s evidence", (storage_state) => {
    expect(projectExecutionState("test-run", { ...common, storage_state })).toMatchObject({
      result_record: storage_state === "missing" ? "unavailable" : "invalid",
      decision: null,
      resume_possible: "unknown",
    })
  })
})
