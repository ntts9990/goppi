import { describe, expect, it } from "vitest"

import { localFailureFamily } from "../../../src/application/live-execution/failure-family.js"

describe("local failure families", () => {
  it.each([
    ["LOCAL_REPEAT_RUN_BUDGET_INSUFFICIENT", "budget"],
    ["ISOLATED_EVIDENCE_READ_BUDGET_UNSUPPORTED", "budget"],
    ["LOCAL_OBSERVATION_TIME_LIMIT", "time_limit"],
    ["LOCAL_TRANSPORT_WAIT_TIME_LIMIT", "time_limit"],
    ["LOCAL_EXECUTION_CANCELLED", "cancelled"],
    ["LOCAL_CANCELLATION_CLEANUP_PENDING", "cancelled"],
    ["DOCKER_EXECUTABLE_UNAVAILABLE", "infrastructure"],
    ["NODE_VERSION_UNSUPPORTED", "infrastructure"],
    ["NATIVE_PI_NOT_FOUND", "infrastructure"],
    ["NATIVE_PI_VERSION_UNSUPPORTED", "infrastructure"],
    ["NATIVE_PI_INSTALLATION_INVALID", "infrastructure"],
    ["NATIVE_PI_RUNTIME_CHANGED", "infrastructure"],
    ["LOCAL_RUN_INVENTORY_PRESENCE_INVALID", "integrity"],
    ["LOCAL_RUN_FIXED_PROGRAM_EVIDENCE_UNVERIFIED", "integrity"],
    ["LOCAL_OBSERVATION_ENTRY_LIMIT", "integrity"],
    ["LOCAL_EVALUATION_ALREADY_RUNNING", "in_progress"],
  ] as const)("puts %s in the %s family", (code, family) => {
    expect(localFailureFamily(code)).toBe(family)
  })

  it("names an integrity key, evidence or authentication failure as integrity by its words", () => {
    for (const code of [
      "LOCAL_INTEGRITY_RUN_STATE_UNAVAILABLE",
      "LOCAL_INTEGRITY_SOME_FUTURE_STATE",
      "LOCAL_EVIDENCE_SUBJECT_MISMATCH",
      "LOCAL_STAGE_AUTHENTICATION_FAILED",
      "LOCAL_STAGE_AUTHENTICATION_MISSING",
      "PREPARED_CASE_AUTHENTICATION_FAILED",
      "WORKSPACE_AUTHORITY_AUTHENTICATION_INVALID",
    ])
      expect(localFailureFamily(code)).toBe("integrity")
  })

  it("leaves any other failure a precondition a change can meet", () => {
    for (const code of [
      "PROVIDER_CREDENTIAL_MISSING",
      "PROJECT_CONFIG_MISSING",
      // Another folder is the project, so this is not a lost key and nothing needs a restore.
      "PROJECT_NOT_FOUND",
      "LOCAL_COMMAND_FAILED",
      // A person decides these: whether another host's goppi has ended, or the claim is reset.
      "LOCAL_RUN_CLAIM_UNCONFIRMED",
      "LOCAL_RUN_CLAIM_INVALID",
      "LOCAL_RUN_CLAIM_EXHAUSTED",
    ])
      expect(localFailureFamily(code)).toBeNull()
  })
})
