// One gate call of the synthetic gate runner in its own process, with a fake comparison:
//   node gate-call-process.mjs <case>
// The process gives the loop what the loop receives: the loop view and the exit code. It writes the
// names of the steps that ran, and the codes for the reviewer, to file descriptor 3.
import { writeSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { runGateCall } from "../../examples/rsi-gate/synthetic-gate-runner.mjs"
import {
  ADOPTED_VERSION,
  BASELINE,
  baseCall,
  baseRegistration,
} from "../../examples/rsi-gate/synthetic-scenarios.mjs"

const withEvidence = (changes) => ({ ...baseCall().evidence, ...changes })
const nested = (levels, wrap) => {
  let value = null
  for (let level = 0; level < levels; level += 1) value = wrap(value)
  return value
}
const throws = (message) => () => {
  throw new Error(message)
}

/** Each comparison that ends without a usable record. */
export const FAILED_COMPARISONS = {
  "a comparison that failed": throws("the comparison ended with an error"),
  "a comparison that ran out of time": () =>
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error("timeout")), 5)
    }),
  "a comparison without a result": () => undefined,
}

/** Evidence that JSON cannot write, or that JSON leaves out of the call. */
export const UNWRITABLE_EVIDENCE = {
  ...Object.fromEntries(
    [1_000, 3_000, 5_000, 7_000, 10_000, 200_000].flatMap((levels) => [
      [`objects in ${levels} levels`, () => nested(levels, (value) => ({ value }))],
      [
        `a record with lists in ${levels} levels`,
        () => withEvidence({ extra: nested(levels, (value) => [value]) }),
      ],
    ]),
  ),
  "a cycle": () => {
    const evidence = withEvidence({})
    evidence.self = evidence
    return evidence
  },
  "a BigInt": () => withEvidence({ cost: 1n }),
  "a function": () => () => "evidence",
  "a symbol": () => Symbol("evidence"),
  "a toJSON that gives undefined": () => withEvidence({ toJSON: () => undefined }),
  "a toJSON that gives undefined only the first time": () => {
    let calls = 0
    return withEvidence({
      toJSON: () => {
        calls += 1
        return calls === 1 ? undefined : baseCall().evidence
      },
    })
  },
  "a toJSON that throws": () => withEvidence({ toJSON: throws("toJSON") }),
  "a value whose toJSON throws": () => withEvidence({ cost: { toJSON: throws("toJSON") } }),
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [name, change] = process.argv.slice(2)
  const base = baseCall()
  const log = []
  const step = (label, run) => () => {
    log.push(label)
    return run()
  }
  const answer = await runGateCall(JSON.stringify(baseRegistration()), {
    readPlan: () => ({
      measurement_policy: { schema: "goppi.measurement_policy.v2" },
      loop_id: base.loop_id,
      change_digest: base.candidate.change_digest,
      measured_change_digest: base.binding.measured_change_digest,
      evaluation_side: base.binding.evaluation_side,
      held_out_case_list_digest: base.binding.held_out_case_list_digest,
      baseline_digest: BASELINE,
    }),
    readVersionInUse: step("in use", () =>
      change === "adopted" && log.includes("compare") ? ADOPTED_VERSION : BASELINE,
    ),
    reserveCall: step("reserve", () => base.binding.sealed_call),
    compareAndCheck: step("compare", { ...FAILED_COMPARISONS, ...UNWRITABLE_EVIDENCE }[name]),
    finishCall: step("finish", () => undefined),
  })
  writeSync(3, JSON.stringify({ log, reason_codes: answer.result.reason_codes }))
  process.stdout.write(`${JSON.stringify(answer.loop_view)}\n`)
  process.exitCode = answer.exit_code
}
