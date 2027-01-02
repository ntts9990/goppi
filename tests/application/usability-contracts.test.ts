import { describe, expect, it } from "vitest"

import {
  ExistingLocalRunViewSchema,
  InspectProjectResultDataSchema,
  ReadQueryInputSchema,
  RunListResultDataSchema,
} from "../../src/application/usability-contracts.js"

describe("usability contracts", () => {
  it("accepts the current v6 local view and refuses removed v1..v5 views", () => {
    const base = {
      schema: "goppi.local_run_view.v6",
      action: "gate",
      run_id: `sha256:${"a".repeat(64)}`,
      run_alias: "partial-run",
      command_completed: true,
      classification: "incomplete",
      quality_exit_code: 2,
      evidence_scope: {
        schema: "goppi.local_evidence_scope.v1",
        subject: {
          run_id: `sha256:${"a".repeat(64)}`,
          reservation_digest: `sha256:${"a".repeat(64)}`,
          cycle_digest: `sha256:${"a".repeat(64)}`,
          result_payload_digest: `sha256:${"a".repeat(64)}`,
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
    }
    expect(ExistingLocalRunViewSchema.safeParse(base).success).toBe(true)
    for (const version of [1, 2, 3, 4, 5]) {
      expect(
        ExistingLocalRunViewSchema.safeParse({
          ...base,
          schema: `goppi.local_run_view.v${version}`,
        }).success,
      ).toBe(false)
    }
  })

  it("accepts only bounded aliases or digests for plan validation", () => {
    expect(
      ReadQueryInputSchema.safeParse({ action: "validate_plan", plan: "release-plan" }).success,
    ).toBe(true)
    expect(
      ReadQueryInputSchema.safeParse({ action: "validate_plan", plan: `sha256:${"a".repeat(64)}` })
        .success,
    ).toBe(true)
    expect(
      ReadQueryInputSchema.safeParse({ action: "validate_plan", plan: "../private/plan.json" })
        .success,
    ).toBe(false)
  })

  it("requires sorted unique evidence and reason codes", () => {
    const input = {
      schema: "goppi.inspect_project_result.v1",
      action: "inspect_project",
      assessment_status: "complete",
      reason_codes: ["project_initialized", "execution_readiness_unknown"],
      evidence_refs: [".goppi/config.json"],
      next_actions: [],
      required_fields: [],
      requires_user_decision: false,
      project: { state: "initialized" },
      read_tools_ready: true,
      execution_readiness: "unknown",
      capabilities: { run_query: true, plan_validation: true, evaluation_available: false },
      checks: [
        { code: "project_config", status: "pass" },
        { code: "execution_prerequisites", status: "advisory" },
      ],
    }
    expect(InspectProjectResultDataSchema.safeParse(input).success).toBe(false)
    expect(
      InspectProjectResultDataSchema.safeParse({
        ...input,
        reason_codes: ["execution_readiness_unknown", "project_initialized"],
      }).success,
    ).toBe(true)
  })

  it("binds evaluation next actions to an explicit user decision", () => {
    const input = {
      schema: "goppi.run_list_result.v1",
      action: "list_runs",
      assessment_status: "complete",
      reason_codes: [],
      evidence_refs: [".goppi/runs/by-alias"],
      next_actions: [
        { action: "evaluate", arguments: { plan: "release-plan", run_alias: "release-run" } },
      ],
      required_fields: [],
      requires_user_decision: false,
      items: [],
    }
    expect(RunListResultDataSchema.safeParse(input).success).toBe(false)
    expect(
      RunListResultDataSchema.safeParse({ ...input, requires_user_decision: true }).success,
    ).toBe(true)
  })

  it("requires a user decision for a synthetic first-run suggestion", () => {
    const input = {
      schema: "goppi.run_list_result.v1",
      action: "list_runs",
      assessment_status: "complete",
      reason_codes: [],
      evidence_refs: [".goppi/config.json", ".goppi/runs/by-alias"],
      next_actions: [{ action: "try", arguments: {} }],
      required_fields: [],
      requires_user_decision: false,
      items: [],
    }

    expect(RunListResultDataSchema.safeParse(input).success).toBe(false)
    expect(
      RunListResultDataSchema.safeParse({ ...input, requires_user_decision: true }).success,
    ).toBe(true)
  })
})
