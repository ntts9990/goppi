/**
 * The family of a local command's failure code: what stopped the work, which decides whether
 * changing something, waiting or nothing at all can help. A code no family names is a
 * precondition that a change to the project or its inputs can meet.
 *
 * - `budget`: the sealed plan's work exceeds a budget or ceiling it declares; nothing started.
 * - `time_limit`: a bounded read of the run's stored inventory ran out of its time allowance; work
 *   may have run and charged, so its state is read before anything else.
 * - `cancelled`: the evaluation was cancelled; the same run alias recovers its durable work once
 *   owned cleanup is reconciled.
 * - `infrastructure`: Docker, the Node runtime, the platform, the user's Pi, a runner or storage is
 *   unavailable.
 * - `integrity`: stored evidence, its key or a bounded record could not be read or verified;
 *   nothing is repaired or retried, and the evidence is preserved.
 * - `in_progress`: another evaluation holds the same run alias; waiting for it and reading its
 *   result helps, while a new alias would run and charge the evaluation again.
 */
export type LocalFailureFamily =
  | "budget"
  | "time_limit"
  | "cancelled"
  | "infrastructure"
  | "integrity"
  | "in_progress"

const FAMILY_CODES: Readonly<Record<LocalFailureFamily, readonly string[]>> = {
  budget: [
    "ISOLATED_EVIDENCE_READ_BUDGET_UNSUPPORTED",
    "LOCAL_REPEAT_RUN_BUDGET_INSUFFICIENT",
    "LOCAL_RUN_INVENTORY_PLAN_LIMIT",
  ],
  time_limit: [
    "LOCAL_OBSERVATION_TIME_LIMIT",
    "LOCAL_RESUME_REPLAY_TIME_LIMIT",
    "LOCAL_TRANSPORT_WAIT_TIME_LIMIT",
  ],
  cancelled: ["LOCAL_CANCELLATION_CLEANUP_PENDING", "LOCAL_EXECUTION_CANCELLED"],
  infrastructure: [
    "DOCKER_EXECUTABLE_UNAVAILABLE",
    "DOCKER_IMAGE_INSPECTION_FAILED",
    "DOCKER_IMAGE_INSPECTION_TIMEOUT",
    "DOCKER_TRANSPORT_FAILED",
    "DOCKER_UNAVAILABLE",
    "GATEWAY_UNAVAILABLE",
    "IMAGE_UNAVAILABLE",
    "LEGACY_PI_RUNTIME_UNAVAILABLE",
    "NATIVE_PI_INSTALLATION_INVALID",
    "NATIVE_PI_MODEL_UNAVAILABLE",
    "NATIVE_PI_NOT_FOUND",
    "NATIVE_PI_RUNTIME_CHANGED",
    "NATIVE_PI_VERSION_UNSUPPORTED",
    "NATIVE_PLATFORM_UNSUPPORTED",
    "NODE_VERSION_UNSUPPORTED",
    "PAIRED_TRAJECTORY_STORAGE_FAILED",
    "PI_HOST_CAPABILITY_UNAVAILABLE",
    "PI_PROFILE_UNAVAILABLE",
    "RUN_DIRECTORY_UNAVAILABLE",
    "SPAWN_FAILED",
    "STORAGE_FAILED",
    "WINDOWS_UNSUPPORTED",
  ],
  integrity: [
    "HOLDOUT_EXPOSURE_RECEIPT_INVALID",
    "LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID",
    "LOCAL_OBSERVATION_ENTRY_LIMIT",
    "LOCAL_OBSERVATION_IDENTITY_MISMATCH",
    "LOCAL_REPEAT_BUNDLE_MISMATCH",
    "LOCAL_REPEAT_MEASUREMENT_MISMATCH",
    "LOCAL_REPEAT_OBSERVATION_MISMATCH",
    "LOCAL_REPEAT_STAGE_MISMATCH",
    "LOCAL_REPEAT_VERIFIER_MISMATCH",
    "LOCAL_RESUME_REPLAY_ENTRY_LIMIT",
    "LOCAL_RUN_INVENTORY_BYTE_LIMIT",
    "LOCAL_RUN_INVENTORY_OWNERSHIP_CONFLICT",
    "LOCAL_RUN_INVENTORY_PRESENCE_INVALID",
    "LOCAL_RUN_INVENTORY_RECORD_TOO_LARGE",
    "LOCAL_RUN_FIXED_PROGRAM_EVIDENCE_UNVERIFIED",
    "LOCAL_RUN_VIEW_UNREADABLE",
    "LOCAL_TRANSPORT_WAIT_ENTRY_LIMIT",
    "LOCAL_TRANSPORT_WAIT_IDENTITY_MISMATCH",
    "LOCAL_TRANSPORT_WAIT_RECORD_LIMIT",
    "PAIRED_TRAJECTORY_ADMISSION_MISMATCH",
    "PAIRED_TRAJECTORY_CAPTURE_CONFLICT",
  ],
  in_progress: ["LOCAL_EVALUATION_ALREADY_RUNNING"],
}

const FAMILY_OF = new Map<string, LocalFailureFamily>(
  (Object.entries(FAMILY_CODES) as [LocalFailureFamily, readonly string[]][]).flatMap(
    ([family, codes]) => codes.map((code) => [code, family] as const),
  ),
)

/**
 * The family of `code`, or null for a precondition. A code that names an integrity key, stored
 * evidence or a failed authentication is an integrity failure even when no list names it, so a
 * new one is never told to change and retry.
 */
export function localFailureFamily(code: string): LocalFailureFamily | null {
  const listed = FAMILY_OF.get(code)
  if (listed !== undefined) return listed
  return code.startsWith("LOCAL_INTEGRITY_") ||
    code.startsWith("LOCAL_EVIDENCE_") ||
    code.endsWith("_AUTHENTICATION_FAILED") ||
    code.endsWith("_AUTHENTICATION_INVALID") ||
    code.endsWith("_AUTHENTICATION_MISSING")
    ? "integrity"
    : null
}
