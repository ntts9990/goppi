import { evaluateRsiGate } from "../../examples/rsi-gate/gate-rules.mjs"
import { evidenceFromGoppiOutput } from "../../examples/rsi-gate/goppi-output.mjs"
import { baseCall, baseRegistration } from "../../examples/rsi-gate/synthetic-scenarios.mjs"

/**
 * What the self-improvement gate reads of the failed tests after an image in one real output of
 * `goppi gate --json`, and its answer to a synthetic call that has only this value of the run.
 */
export function judgeImageAnswers(output) {
  const { unplanned_image_failures } = evidenceFromGoppiOutput(output, {})
  const call = baseCall()
  Object.assign(call.evidence, { unplanned_image_failures })
  const { verdict, reason_codes } = evaluateRsiGate({
    registrationText: JSON.stringify(baseRegistration()),
    callText: JSON.stringify(call),
  })
  return { read: unplanned_image_failures, verdict, reason_codes }
}
