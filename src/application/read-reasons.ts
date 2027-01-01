import { z } from "zod"

import { PI_INSTALLATION_CODES } from "../runtime/pi-installation.js"

/**
 * The reason codes of the application's read queries: why a project, plan or run reads as it
 * does. The read models carry them, and an agent result's verdict names the ones that explain it.
 */
export const ReadReasonCodeSchema = z.enum([
  ...PI_INSTALLATION_CODES,
  "NATIVE_PI_PROFILE_IDENTITY_MISMATCH",
  "VERSION_NOT_READ",
  "activity_unknown",
  "artifact_too_large",
  "execution_not_ready",
  "execution_ready",
  "execution_readiness_unknown",
  "integrity_material_unavailable",
  "inventory_coverage_unavailable",
  "plan_evalset_invalid",
  "plan_invalid",
  "plan_proposal_invalid",
  "plan_reference_invalid",
  "plan_resource_invalid",
  "plan_rollout_budget_invalid",
  "plan_unavailable",
  "plan_valid",
  "project_initialized",
  "project_invalid",
  "project_missing",
  "query_read_budget_exceeded",
  "run_directory_entry_limit_exceeded",
  "run_directory_entry_invalid",
  "gate_lock_missing",
  "run_fixed_program_changed",
  "run_inventory_unavailable",
  "run_inventory_scan_limit_exceeded",
  "run_not_found",
  "run_reservation_invalid",
  "run_result_complete",
  "run_result_invalid",
  "run_result_unavailable",
  "run_unfinished",
])
