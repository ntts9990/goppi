/**
 * Task-world identifiers: a kind prefix and 32 lowercase hex digits (128 random or
 * digest-derived bits). The record schemas and the runtime request checks test these same
 * patterns, so each grammar has one literal. Keep them free of the `g` and `y` flags: callers
 * share each RegExp object, and those flags make `test` depend on the previous call.
 */
export const TASK_WORLD_TASK_ID_PATTERN = /^task-[a-f0-9]{32}$/u
export const TASK_WORLD_TEST_ID_PATTERN = /^test-[a-f0-9]{32}$/u
export const TASK_WORLD_PI_ATTEMPT_ID_PATTERN = /^pi-[a-f0-9]{32}$/u
export const TASK_WORLD_EXTERNAL_SUBMISSION_ID_PATTERN = /^sub-[a-f0-9]{32}$/u
export const TASK_WORLD_ATTEMPT_ACCEPTANCE_ID_PATTERN = /^acc-[a-f0-9]{32}$/u
export const TASK_WORLD_CALIBRATION_ATTEMPT_ID_PATTERN = /^cal-[a-f0-9]{32}$/u
