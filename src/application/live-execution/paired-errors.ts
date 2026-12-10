import type { DockerCleanupState } from "../../runtime/docker-contracts.js"
import type { LocalProcessCleanupState } from "../../runtime/local-process-contracts.js"
export class LocalDockerStageError extends Error {
  readonly code:
    | "CREDENTIAL_LEAK_DETECTED"
    | "CREDENTIAL_SCAN_FAILED"
    | "EXECUTION_BUSY"
    | "EXECUTION_CONFLICT"
    | "EXECUTION_RECOVERY_REQUIRED"
    | "INVALID_RUNNER_START_INDEX"
    | "ISOLATED_JSON_EXECUTION_NOT_READY"
    | "ISOLATED_JSON_METHOD_INVALID"
    | "ISOLATED_JSON_VERIFIER_PLAN_MISMATCH"
    | "ISOLATED_EVIDENCE_READ_BUDGET_UNSUPPORTED"
    | "PI_PROFILE_UNAVAILABLE"
    | "PRIVATE_CASE_IDENTITY_MISMATCH"
    | "PRODUCER_CREDENTIAL_SCAN_UNATTESTED"
    | "RUN_RESULT_MISSING"
    | "VERIFIER_CASE_INPUT_LIMIT"

  /**
   * Owned-container state at the moment the stage gave up, when the throw happens after
   * an attempt was observed. `throwAfterLocalCancellation` carries the same value into a
   * cancellation code; a stage error carries it here so the caller can record whether
   * cleanup still has to be reconciled. It is `undefined` when no container was owned.
   */
  readonly cleanup: DockerCleanupState | LocalProcessCleanupState | undefined

  constructor(
    code: LocalDockerStageError["code"],
    cleanup?: DockerCleanupState | LocalProcessCleanupState,
  ) {
    super(code)
    this.name = "LocalDockerStageError"
    this.code = code
    this.cleanup = cleanup
  }
}
