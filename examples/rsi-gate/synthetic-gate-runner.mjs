// The order of one gate call, as a synthetic gate runner. The contract is
// docs/RSI_GATE_CONTRACT.md. This file runs no tool: the caller gives each step as a function. It
// shows two rules of the contract that a gate runner must keep.
//
//   1. The checks of the plan's measurement policy (`goppi.measurement_policy.v2`) and of the
//      baseline come before the call budget and before the comparison.
//   2. Each value of `binding` is fixed before the comparison starts. Only the version in use after
//      the comparison is read later, and it is read for each outcome of the comparison.
import {
  baselineNextSteps,
  checkBaselineBeforeComparison,
  checkPlanPolicyBeforeComparison,
  digestOrNull,
  evaluateRsiGate,
  loopView,
} from "./gate-rules.mjs"

/**
 * Runs one gate call. `steps` has these functions, and each can return a promise:
 *
 * - `readPlan()`: the values that the plan and its files fix: `measurement_policy` (with
 *   `schema: "goppi.measurement_policy.v2"`), `loop_id`, `change_digest`,
 *   `measured_change_digest`, `evaluation_side`, `held_out_case_list_digest` and `baseline_digest`.
 * - `readVersionInUse()`: the harness version in use now.
 * - `reserveCall()`: takes one call from the call budget and returns the `sealed_call` values.
 * - `compareAndCheck()`: runs the comparison and the independent check, and returns the evidence.
 * - `finishCall()`: records that the call ended.
 *
 * `result` is for the reviewer. It is null when the runner stopped before the comparison: then no
 * call was made. `next_steps` tells a person what to do after a policy refusal or a baseline code.
 * The loop receives `loop_view` and `exit_code` only. When `readPlan` or `reserveCall` fails,
 * there is no answer and no comparison, and the loop must read that as a rejection.
 */
export async function runGateCall(registrationText, steps) {
  const plan = await steps.readPlan()
  const policy = checkPlanPolicyBeforeComparison(plan)
  if (!policy.proceed)
    return {
      result: null,
      loop_view: policy.loop_view,
      exit_code: policy.exit_code,
      next_steps: policy.next_steps,
      error: {
        code: policy.code,
        reason: policy.reason,
        policy_schema: policy.policy_schema,
      },
    }

  const before = checkBaselineBeforeComparison({
    registrationText,
    comparedDigest: plan.baseline_digest,
    inUseDigest: await readOrNull(steps.readVersionInUse),
  })
  if (!before.proceed)
    return {
      result: null,
      loop_view: before.loop_view,
      exit_code: before.exit_code,
      next_steps: before.next_steps,
    }

  const sealedCall = await steps.reserveCall()
  // A comparison that failed or ran out of time gives no evidence. That is a sealed rejection, the
  // same answer to the loop as for each other one.
  const evidence = await readOrNull(steps.compareAndCheck)
  const inUseAfter = digestOrNull(await readOrNull(steps.readVersionInUse))

  const call = {
    schema: "goppi.rsi_gate_call.v2",
    loop_id: plan.loop_id,
    candidate: { change_digest: plan.change_digest },
    binding: {
      measured_change_digest: plan.measured_change_digest,
      evaluation_side: plan.evaluation_side,
      baseline: { ...before.baseline, in_use_after_digest: inUseAfter },
      held_out_case_list_digest: plan.held_out_case_list_digest,
      sealed_call: sealedCall,
    },
    evidence,
  }
  const result = evaluateRsiGate({ registrationText, callText: callTextOf(call) })
  // The call is already counted. A failure here must not lose the result of the comparison.
  await readOrNull(steps.finishCall)
  return {
    result,
    loop_view: loopView(result),
    exit_code: result.exit_code,
    next_steps: baselineNextSteps(result.reason_codes),
  }
}

/**
 * The JSON text of the call. JSON cannot write some evidence: a very deep object, a cycle or a
 * BigInt. It leaves out other evidence, such as a function. Then the evidence is null, as for a
 * comparison that failed. Without this, the loop would get no answer or `gate_input_invalid`, and it
 * could tell such a comparison from another one that the gate rejects.
 */
function callTextOf(call) {
  try {
    const text = JSON.stringify(call)
    if (Object.hasOwn(JSON.parse(text), "evidence")) return text
  } catch {
    // The evidence is not usable. The next line writes the call without it.
  }
  return JSON.stringify({ ...call, evidence: null })
}

/** The value of a step, or null when the step failed or gave none. The gate never passes null. */
async function readOrNull(step) {
  try {
    return (await step()) ?? null
  } catch {
    return null
  }
}
