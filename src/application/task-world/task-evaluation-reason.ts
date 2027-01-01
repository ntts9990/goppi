import {
  type TaskWorldAttemptEvaluationReason,
  type TaskWorldAttemptEvaluationRefusal,
  TaskWorldPatchIneligibilitySchema,
} from "../../contracts/task-world-attempt-evaluation.js"

const NONE: readonly TaskWorldAttemptEvaluationReason[] = []

/**
 * The stored reasons that say more than each refusal. A stored reason can be left from an earlier
 * call, so a refusal names its call's reason unless it is only the wide form of a reason that is
 * still true: one read from the attempt or its evidence. A new refusal needs an entry here.
 */
const STORED_REASONS_THAT_SAY_MORE: Readonly<
  Record<TaskWorldAttemptEvaluationRefusal, readonly TaskWorldAttemptEvaluationReason[]>
> = {
  // Says only that the attempt has no patch to test; the reason says why.
  attempt_not_eligible: TaskWorldPatchIneligibilitySchema.options,
  attempt_not_recorded: NONE,
  execution_evidence_invalid: NONE,
  policy_missing: NONE,
  provider_profile_not_enabled: NONE,
  attempt_copy_changed: NONE,
  unexpected_git_entry: NONE,
  controls_changed: NONE,
  collected_workspace_changed: NONE,
  task_workspace_changed: NONE,
  patch_too_large: NONE,
  evaluation_evidence_invalid: NONE,
  evaluation_root_invalid: NONE,
  evaluation_inputs_unavailable: NONE,
  patch_seal_unavailable: NONE,
  // Says only that a record was not written; damaged evidence, read after that, ends the evaluation.
  evaluation_record_unavailable: ["evaluation_evidence_invalid"],
  test_profile_retired: NONE,
}

/** The one reason an evaluation that did not conclude shows: its code and its remedy follow it. */
export function taskEvaluationReason(
  result: Readonly<{
    refusal: string | null
    storedReason: string | null
    executorCode: string | null
  }>,
): string {
  const { refusal, storedReason, executorCode } = result
  if (refusal !== null)
    return storedReason !== null && storedSaysMore(refusal, storedReason) ? storedReason : refusal
  // The executor also names what stopped this call; a stored reason can be left from an earlier test
  // whose start was not seen. The first line keeps the form of the stored reasons.
  return executorCode?.toLowerCase() ?? storedReason ?? "evaluation_incomplete"
}

function storedSaysMore(refusal: string, storedReason: string): boolean {
  const wider: Readonly<Record<string, readonly string[]>> = STORED_REASONS_THAT_SAY_MORE
  return Object.hasOwn(wider, refusal) && wider[refusal]?.includes(storedReason) === true
}
