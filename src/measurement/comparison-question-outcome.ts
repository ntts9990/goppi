// The rule text is COMPARISON_QUESTION_V1.md in ntts9990/eosa. This file has the table of its section
// "Outcomes". No other place decides the class of an outcome.

/** The outcome of a slot that has no record. */
export const NO_RECORD = "no_record"
const STOP_REASONS = ["agent_timeout", "agent_budget", "agent_build", "agent_answer"] as const

export type Arm = "baseline" | "candidate"
export type StopReason = (typeof STOP_REASONS)[number]
export type SlotClass = "pass" | "fail" | "stopped" | "blank"

/** The two questions have the same cells. Each outcome that the table does not name is a blank. */
export function classOf(outcome: string, arm: Arm): SlotClass {
  if (outcome === "pass" || outcome === "fail") return outcome
  if (!STOP_REASONS.some((reason) => reason === outcome)) return "blank"
  return arm === "baseline" ? "stopped" : "fail"
}
