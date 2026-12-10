import { z } from "zod"
import { LocalAliasSchema } from "../contracts/local-alias.js"
import { EvaluationClassificationSchema } from "../lifecycle/classification.js"
import { GetRunResultDataSchema } from "./usability-contracts.js"

/** A read projection, never a replacement for sealed run results or process inspection. */
export const ExecutionStateSchema = z
  .object({
    schema: z.literal("goppi.execution_state.v1"),
    action: z.literal("get_execution_state"),
    run_alias: LocalAliasSchema,
    result_record: z.enum(["complete", "unfinished", "unavailable", "invalid"]),
    activity: z.literal("unknown"),
    decision: z.union([EvaluationClassificationSchema, z.literal("incomplete")]).nullable(),
    fresh_attempts_started: z.literal(0),
    resume_possible: z.enum(["requires_validation", "not_applicable", "no", "unknown"]),
    cleanup_state: z.literal("unknown"),
    may_have_charged: z.enum(["possible", "unknown"]),
    merge_authorized: z.literal(false),
    deployment_state: z.literal("not_observed"),
  })
  .strict()
  .readonly()

export function projectExecutionState(runAlias: string, input: unknown) {
  const run = GetRunResultDataSchema.parse(input)
  // A sealed rejected/incomplete result is still a completed record. It says nothing about
  // current process liveness, cleanup, billing settlement, or deployment.
  return ExecutionStateSchema.parse({
    schema: "goppi.execution_state.v1",
    action: "get_execution_state",
    run_alias: runAlias,
    result_record:
      run.storage_state === "reserved"
        ? "unfinished"
        : run.storage_state === "missing"
          ? "unavailable"
          : run.storage_state,
    activity: "unknown",
    decision: run.storage_state === "complete" ? (run.view?.classification ?? null) : null,
    fresh_attempts_started: 0,
    resume_possible:
      run.storage_state === "reserved"
        ? run.next_actions.some((action) => action.action === "evaluate")
          ? "requires_validation"
          : run.reason_codes.includes("run_fixed_program_changed")
            ? "no"
            : "unknown"
        : run.storage_state === "complete"
          ? "not_applicable"
          : "unknown",
    cleanup_state: "unknown",
    may_have_charged: run.reservation === undefined ? "unknown" : "possible",
    merge_authorized: false,
    deployment_state: "not_observed",
  })
}
