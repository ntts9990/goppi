import { canonicalJson } from "../content-addressing/canonical-json.js"

// The recheck a Pi pod records immediately before its candidate container is created (`12`), with
// one meaning for the v5 and v6 journals: the sources still match the request, and the caller
// confirmed its stored policy and claim.

/** Outcome of the caller's required policy/claim recheck (`confirmBinding`). */
export type TaskWorldPiBindingCheck =
  | "caller_confirmed"
  | "caller_rejected"
  | "caller_timeout"
  | "caller_error"
  | "caller_aborted"
  | "not_supplied"
  | "not_reached"

/** Recheck immediately before the candidate container is created. */
export type TaskWorldPiPrecreateCheck = Readonly<{
  schema: "goppi.task_world_pi_precreate_checked.v1"
  status: "matches_request" | "workspace_changed" | "controls_changed" | "binding_unconfirmed"
  binding_check: TaskWorldPiBindingCheck
}>

const UNCONFIRMED_BINDINGS = new Set([
  "caller_rejected",
  "caller_timeout",
  "caller_error",
  "caller_aborted",
  "not_supplied",
])

export function verifyTaskWorldPiPrecreateCheck(input: unknown): TaskWorldPiPrecreateCheck {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  const record = input as Record<string, unknown>
  const status = record["status"]
  const binding = record["binding_check"]
  // The binding recheck is mandatory: only an explicit caller confirmation matches the request.
  const consistent =
    status === "matches_request"
      ? binding === "caller_confirmed"
      : status === "binding_unconfirmed"
        ? typeof binding === "string" && UNCONFIRMED_BINDINGS.has(binding)
        : (status === "workspace_changed" || status === "controls_changed") &&
          binding === "not_reached"
  const expected: TaskWorldPiPrecreateCheck = {
    schema: "goppi.task_world_pi_precreate_checked.v1",
    status: status as TaskWorldPiPrecreateCheck["status"],
    binding_check: binding as TaskWorldPiBindingCheck,
  }
  if (!consistent || canonicalJson(input) !== canonicalJson(expected))
    throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  return Object.freeze(expected)
}
