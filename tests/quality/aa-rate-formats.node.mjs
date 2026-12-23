import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  ASSIGNMENT_SCHEMA,
  assignmentErrors,
  buildAssignment,
} from "../../experiments/aa-rate/lib/assignment.mjs"
import { canonicalJson, documentDigest } from "../../experiments/aa-rate/lib/canonical.mjs"
import { schemaErrors } from "../../experiments/aa-rate/lib/json-schema-subset.mjs"
import {
  ANALYSIS_DIRECTORY,
  analysisSourceErrors,
  analysisSources,
  DOCUMENT_PATH,
  PREREGISTRATION_SCHEMA,
  preregistrationErrors,
  RULE_SOURCE_DIRECTORY,
  ruleSourceErrors,
  ruleSources,
} from "../../experiments/aa-rate/lib/preregistration.mjs"
import { RESULT_SCHEMA, resultErrors } from "../../experiments/aa-rate/lib/result.mjs"

const study = fileURLToPath(new URL("../../experiments/aa-rate/", import.meta.url))
const example = (name) => JSON.parse(readFileSync(join(study, "examples", name), "utf8"))
const assignment = example("assignment.json")
const pilotAssignment = example("pilot-assignment.json")

/** The example result after `change`, and the faults that the validator finds in it. */
function changed(change) {
  const result = example("result.json")
  change(result)
  return resultErrors(result, assignment)
}

/** The example values after `change`, and the faults that the check finds in them. */
function changedValues(name, table, change) {
  const values = example(name)
  change(values)
  return preregistrationErrors(values, table)
}

const session = (result, sequence) =>
  result.sessions.find((entry) => entry.session_id === assignment.sessions[sequence - 1].session_id)

test("the example assignment table is the table that its five values give", () => {
  assert.deepEqual(assignmentErrors(assignment), [])
  assert.deepEqual(
    buildAssignment({
      studyId: "aa-rate-example",
      purpose: "main",
      tasks: ["task-01", "task-02", "task-03", "task-04", "task-05", "task-06"],
      bundleCount: 3,
      seed: "example-seed",
    }),
    assignment,
  )
  assert.equal(assignment.sessions.length, 36)
  assert.deepEqual(
    assignment.sessions.map((entry) => entry.sequence),
    Array.from({ length: 36 }, (_, index) => index + 1),
  )
})

test("an arm run does all tasks before the other arm run of the bundle starts", () => {
  for (const bundle of assignment.bundles) {
    const arms = assignment.sessions
      .filter((entry) => entry.bundle_id === bundle.bundle_id)
      .map((entry) => entry.arm)
    const second = bundle.first_arm === "a" ? "b" : "a"
    assert.deepEqual(arms, [...Array(6).fill(bundle.first_arm), ...Array(6).fill(second)])
  }
})

test("the two arm orders occur the same number of times", () => {
  for (const bundleCount of [1, 2, 7, 150]) {
    const table = buildAssignment({
      studyId: "balance",
      purpose: "main",
      tasks: ["task-01"],
      bundleCount,
      seed: "example-seed",
    })
    const first = table.bundles.filter((bundle) => bundle.first_arm === "a").length
    assert.equal(first, Math.ceil(bundleCount / 2))
  }
  const orders = ["one", "two", "three"].map((seed) =>
    buildAssignment({ studyId: "balance", purpose: "main", tasks: ["t"], bundleCount: 20, seed })
      .bundles.map((bundle) => bundle.first_arm)
      .join(""),
  )
  // The seed sets which bundle gets which order.
  assert.equal(new Set(orders).size, 3)
})

test("a pilot table has one arm and one session for each task in each bundle", () => {
  assert.deepEqual(assignmentErrors(pilotAssignment), [])
  assert.deepEqual(pilotAssignment.arms, ["a"])
  assert.equal(pilotAssignment.sessions.length, 12)
  assert.ok(pilotAssignment.sessions.every((entry) => entry.arm === "a"))
  assert.ok(pilotAssignment.bundles.every((bundle) => bundle.first_arm === "a"))

  const twoArms = structuredClone(pilotAssignment)
  twoArms.arms = ["a", "b"]
  assert.match(
    assignmentErrors(twoArms).join("\n"),
    /\$\.arms: must be \["a"\] when purpose is pilot/,
  )
})

test("an assignment table that the values do not give is refused", () => {
  const swapped = structuredClone(assignment)
  swapped.sessions[0].sequence = 2
  swapped.sessions[1].sequence = 1
  assert.match(assignmentErrors(swapped).join("\n"), /\$\.sessions: must be the sessions that/)

  const order = structuredClone(assignment)
  order.bundles[0].first_arm = order.bundles[0].first_arm === "a" ? "b" : "a"
  assert.match(assignmentErrors(order).join("\n"), /\$\.bundles: must be the bundles that/)

  const repeated = structuredClone(assignment)
  repeated.tasks[1] = repeated.tasks[0]
  assert.match(assignmentErrors(repeated).join("\n"), /must not name a task two times/)

  // A small file cannot make the check build a large table.
  const large = structuredClone(assignment)
  large.bundle_count = 9999
  assert.deepEqual(assignmentErrors(large), [
    "$.sessions: must have 119988 sessions for these arms, tasks and bundles",
  ])

  const name = structuredClone(assignment)
  name.tasks[0] = "task+one"
  assert.match(assignmentErrors(name).join("\n"), /\$\.tasks\[0\]: must match/)
})

test("the digest of a document does not change with key order or white space", () => {
  const reordered = Object.fromEntries(Object.entries(assignment).reverse())
  assert.equal(documentDigest(reordered), documentDigest(assignment))
  assert.equal(
    canonicalJson({ b: 1, a: ["x", { d: null, c: true }] }),
    '{"a":["x",{"c":true,"d":null}],"b":1}',
  )
  assert.throws(() => canonicalJson({ amount: 0.5 }), /integers and decimal strings/)
  assert.match(documentDigest(assignment), /^sha256:[0-9a-f]{64}$/)
})

test("the example result is valid and shows each session state", () => {
  const result = example("result.json")
  assert.deepEqual(resultErrors(result, assignment), [])
  const states = new Set(
    result.sessions.map((entry) =>
      entry.status === "finished" ? `finished/${entry.end_state}` : entry.status,
    ),
  )
  assert.deepEqual([...states].sort(), [
    "finished/completed",
    "finished/infra",
    "finished/unknown",
    "not_started",
    "started_not_finished",
  ])
  assert.equal(result.runs.length, 2)
  assert.deepEqual(resultErrors(example("pilot-result.json"), pilotAssignment), [])
})

test("a result names the goppi build of each run and the harness of each session that started", () => {
  assert.deepEqual(
    changed((result) => {
      delete result.runs[1].goppi
    }),
    ["$.runs[1]: must have goppi"],
  )
  assert.match(
    changed((result) => {
      result.runs[0].goppi.revision = "094ed766"
    }).join("\n"),
    /^\$\.runs\[0\]\.goppi\.revision: /,
  )
  for (const sequence of [1, 30]) {
    const errors = changed((result) => {
      delete session(result, sequence).harness_digest
    })
    assert.match(errors.at(-1), /^\$\.sessions\[[0-9]+\]: must have harness_digest$/)
  }
  assert.deepEqual(
    changed((result) => {
      delete result.limits.campaign.bundle_reserve_ms
    }),
    ["$.limits.campaign: must have bundle_reserve_ms"],
  )
})

test("an amount that is not known cannot be written as zero", () => {
  assert.match(
    changed((result) => {
      session(result, 1).cost = { amount: "0", currency: "USD", source: "none" }
    }).join("\n"),
    /cost\.amount must be unknown when there is no source, not 0/,
  )
  assert.match(
    changed((result) => {
      session(result, 1).cost = { amount: "0.00", currency: "USD", source: "estimated" }
    }).join("\n"),
    /a zero cost\.amount needs a report as its source, not estimated/,
  )
  assert.match(
    changed((result) => {
      session(result, 1).cost = { amount: "unknown", currency: "USD", source: "cli_reported" }
    }).join("\n"),
    /cost\.source must be none when the amount is unknown/,
  )
  assert.match(
    changed((result) => {
      session(result, 1).cost.currency = "EUR"
    }).join("\n"),
    /cost\.currency must be USD, the currency of the cost limit/,
  )
})

test("a local model has no charge, and a paid provider cannot be written that way", () => {
  const free = (result) => {
    for (const entry of result.sessions)
      if (entry.cost !== undefined && entry.cost.amount !== "unknown")
        entry.cost = { amount: "0", currency: "USD", source: "no_charge" }
    result.totals.cost.amount = "1.500000"
  }
  assert.deepEqual(
    changed((result) => {
      free(result)
      result.evidence = "local_model"
    }),
    [],
  )
  const paid = changed((result) => {
    free(result)
    result.evidence = "paid_provider"
  })
  assert.ok(paid.length > 10)
  assert.ok(
    paid.every((error) =>
      /a paid_provider session is no_charge only when internal_requests is 0$/.test(error),
    ),
  )
  assert.deepEqual(
    changed((result) => {
      free(result)
      result.evidence = "paid_provider"
      for (const entry of result.sessions)
        if (entry.cost?.source === "no_charge") entry.internal_requests = 0
    }),
    [],
  )
  assert.match(
    changed((result) => {
      session(result, 1).cost = { amount: "0.01", currency: "USD", source: "no_charge" }
    }).join("\n"),
    /cost\.amount must be zero when the source is no_charge/,
  )
})

test("each session of the table is in the result one time", () => {
  assert.match(
    changed((result) => {
      result.sessions.pop()
    }).join("\n"),
    /session_id b0003\+[ab]\+task-06: is not in the result/,
  )
  assert.match(
    changed((result) => {
      result.sessions.push(structuredClone(result.sessions[0]))
    }).join("\n"),
    /is in the result two times/,
  )
  assert.match(
    changed((result) => {
      result.sessions[0].session_id = "b0009+a+task-01"
    }).join("\n"),
    /session_id b0009\+a\+task-01: is not in the assignment table/,
  )
})

test("the outcome of a session is a copy of goppi, or the rule for a session without one", () => {
  // Sessions 4 and 20 reached a limit of one session. goppi gave no classification to session
  // 4, and the turn limit makes the task failed. goppi graded session 20 at the time limit as
  // failed, and the copy stays as goppi gave it.
  const read = (sequence) => {
    const capped = session(example("result.json"), sequence)
    return [capped.end_state, capped.outcome, capped.end_reason, capped.classified_by]
  }
  assert.deepEqual(read(4), ["completed", "failed", "session_turn_cap", "runner"])
  assert.deepEqual(read(20), ["completed", "failed", "session_time_cap", "goppi"])
  // Without a classification of goppi, the time limit gives no outcome.
  const byRunner = (result) => {
    const entry = session(result, 20)
    delete entry.goppi_file
    delete entry.outcome
    Object.assign(entry, { end_state: "unknown", classified_by: "runner" })
    return entry
  }
  assert.deepEqual(changed(byRunner), [])
  assert.match(
    changed((result) => {
      Object.assign(byRunner(result), { end_state: "completed", outcome: "failed" })
    }).join("\n"),
    /end_state must be unknown when the runner classifies the end_reason session_time_cap/,
  )
  assert.match(
    changed((result) => {
      session(result, 4).outcome = "passed"
    }).join("\n"),
    /outcome must be failed for a session that reached a session limit/,
  )
  assert.match(
    changed((result) => {
      session(result, 4).end_reason = "error"
    }).join("\n"),
    /end_state must be infra when the runner classifies the end_reason error/,
  )
  assert.match(
    changed((result) => {
      const entry = session(result, 1)
      entry.classified_by = "runner"
      delete entry.goppi_file
    }).join("\n"),
    /end_state must be unknown when the runner classifies the end_reason finished/,
  )
  assert.match(
    changed((result) => {
      delete session(result, 1).goppi_file
    }).join("\n"),
    /must have goppi_file when goppi classified the session/,
  )
  assert.match(
    changed((result) => {
      delete session(result, 1).outcome
    }).join("\n"),
    /must have outcome when end_state is completed/,
  )
  assert.match(
    changed((result) => {
      session(result, 14).outcome = "failed"
    }).join("\n"),
    /must not have outcome when end_state is infra/,
  )
  // goppi can classify a session that reached a limit, and the copy stays as goppi gave it.
  assert.deepEqual(
    changed((result) => {
      Object.assign(session(result, 4), {
        classified_by: "goppi",
        goppi_file: session(result, 1).goppi_file,
      })
    }),
    [],
  )
  // One baseline run writes one record, so an arm run cannot name a second goppi file.
  assert.deepEqual(
    changed((result) => {
      session(result, 2).goppi_file = {
        name: "b0001-a-baseline.json",
        sha256: `sha256:${"1".repeat(64)}`,
      }
    }),
    ["session b0001+a+task-02: goppi_file must be the file b0001-a-baseline.json of its arm run"],
  )
})

test("a value that the runner did not observe is unknown, not a number", () => {
  const lost = session(example("result.json"), 14)
  assert.deepEqual(
    [lost.ended_at, lost.duration_ms, lost.turns, lost.internal_requests, lost.cost.amount],
    ["unknown", "unknown", "unknown", "unknown", "unknown"],
  )
  assert.deepEqual(
    changed((result) => {
      session(result, 1).cli.executable_sha256 = "unknown"
    }),
    [],
  )
  assert.match(
    changed((result) => {
      session(result, 1).ended_at = "2026-02-30T00:00:00Z"
    }).join("\n"),
    /ended_at must be a real time/,
  )
  assert.match(
    changed((result) => {
      session(result, 1).ended_at = "2026-12-22T11:59:59Z"
    }).join("\n"),
    /ended_at must not be before started_at/,
  )
})

test("a failed preparation is recorded with its cause", () => {
  assert.match(
    changed((result) => {
      session(result, 1).preparations = 2
    }).join("\n"),
    /must have first_preparation_failure, because a preparation failed/,
  )
  assert.match(
    changed((result) => {
      session(result, 1).first_preparation_failure = "workspace_copy_failed"
    }).join("\n"),
    /must not have first_preparation_failure, because no preparation failed/,
  )
  const stopped = (change) =>
    changed((result) => {
      result.stop = { reason: "preparation_failed" }
      result.runs.at(-1).stop_reason = "preparation_failed"
      const entry = session(result, 31)
      entry.reason = "preparation_failed"
      change(entry)
    })
  assert.deepEqual(
    stopped((entry) => {
      Object.assign(entry, { preparations: 2, first_preparation_failure: "image_pull_failed" })
    }),
    [],
  )
  assert.match(
    stopped(() => {}).join("\n"),
    /must have preparations when the reason is preparation_failed/,
  )
})

test("an arm run that ends early does not stop the campaign", () => {
  // In the example, session 14 ended with an error and session 20 reached the time limit.
  const reasons = (from, to) =>
    assignment.sessions
      .slice(from - 1, to)
      .map((entry) => session(example("result.json"), entry.sequence).reason)
  assert.deepEqual(reasons(15, 18), Array(4).fill("arm_run_ended"))
  assert.deepEqual(reasons(21, 24), Array(4).fill("session_time_cap"))
  assert.match(
    changed((result) => {
      session(result, 20).end_reason = "finished"
    }).join("\n"),
    /session b0002\+\S+: the reason is session_time_cap, but no session before it in its arm run has that end_reason/,
  )
  assert.match(
    changed((result) => {
      delete session(result, 15).detail
    }).join("\n"),
    /must have detail when the reason is arm_run_ended/,
  )
  assert.match(
    changed((result) => {
      const entry = session(result, 13)
      for (const key of Object.keys(entry)) if (key !== "session_id") delete entry[key]
      Object.assign(entry, { status: "not_started", reason: "arm_run_ended", detail: "example" })
    }).join("\n"),
    /must not start after a session of its arm run that did not start/,
  )
  // A campaign in which only arm runs ended early is completed.
  const pilot = example("pilot-result.json")
  const last = pilot.sessions.find(
    (entry) => entry.session_id === pilotAssignment.sessions.at(-1).session_id,
  )
  for (const key of Object.keys(last)) if (key !== "session_id") delete last[key]
  Object.assign(last, { status: "not_started", reason: "arm_run_ended", detail: "example" })
  Object.assign(pilot.totals, {
    sessions: 11,
    turns: 55,
    cost: { amount: "0.44", currency: "USD" },
  })
  assert.deepEqual(resultErrors(pilot, pilotAssignment), [])
  pilot.stop.reason = "operator_stop"
  pilot.runs[0].stop_reason = "operator_stop"
  assert.deepEqual(resultErrors(pilot, pilotAssignment), [
    "$.stop.reason: must be completed when each session started or its arm run ended early",
  ])
})

test("the stop reason agrees with the sessions and the limits", () => {
  assert.match(
    changed((result) => {
      result.stop.reason = "completed"
      result.runs.at(-1).stop_reason = "completed"
    }).join("\n"),
    /\$\.stop\.reason: must not be completed when a session did not start/,
  )
  assert.match(
    changed((result) => {
      result.stop.reason = "amount_above_worst_case"
      result.runs.at(-1).stop_reason = "amount_above_worst_case"
    }).join("\n"),
    /is amount_above_worst_case, but no session cost more than worst_case_cost/,
  )
  assert.deepEqual(
    changed((result) => {
      result.stop.reason = "amount_above_worst_case"
      result.runs.at(-1).stop_reason = "amount_above_worst_case"
      session(result, 2).cost.amount = "0.75"
      result.totals.cost.amount = "3.214000"
    }),
    [],
  )
  assert.match(
    changed((result) => {
      result.limits.session.worst_case = "not_verified"
    }).join("\n"),
    /no session can start when limits\.session\.worst_case is not_verified/,
  )
  assert.match(
    changed((result) => {
      result.stop.reason = "worst_case_unverified"
      result.runs.at(-1).stop_reason = "worst_case_unverified"
    }).join("\n"),
    /is worst_case_unverified, but limits\.session\.worst_case is verified/,
  )
  assert.match(
    changed((result) => {
      result.limits.session.worst_case_cost.currency = "EUR"
    }).join("\n"),
    /\$\.limits\.session\.worst_case_cost\.currency: must be USD/,
  )
})

test("the runs hold the time that the campaign ran, and each session is in a run", () => {
  // The time of a run comes from a timer, and its two times come from the system clock. A
  // change of the system clock can make the timer larger than the time between the two times.
  const longer = (difference) =>
    changed((result) => {
      result.runs[0].duration_ms += difference
    })
  assert.deepEqual(longer(5_000), [])
  assert.deepEqual(longer(60_000), [])
  assert.match(
    changed((result) => {
      result.runs[1].started_at = result.runs[0].started_at
    }).join("\n"),
    /\$\.runs\[1\]\.started_at: must not be before the end of the run before it/,
  )
  // A campaign that ended does not continue in a later run.
  for (const reason of ["completed", "operator_stop", "time_cap"])
    assert.deepEqual(
      changed((result) => {
        result.runs[0].stop_reason = reason
      }),
      [
        "$.runs[0].stop_reason: a run before the last run can have only the reason paused, preparation_failed or runner_error",
      ],
    )
  assert.deepEqual(
    changed((result) => {
      result.runs[1].stop_reason = "runner_error"
    }),
    ["$.runs[1].stop_reason: the last run must have the reason of $.stop"],
  )
  // The operator ends a paused campaign that does not continue: the last run stays paused, and
  // the stop reason of the campaign is operator_stop.
  assert.deepEqual(
    changed((result) => {
      result.runs[1].stop_reason = "paused"
    }),
    [],
  )
  assert.match(
    changed((result) => {
      session(result, 1).started_at = "2026-12-22T11:00:00Z"
    }).join("\n"),
    /started_at must be in the time of a run/,
  )
  assert.match(
    changed((result) => {
      session(result, 13).ended_at = "2026-12-23T12:00:01Z"
    }).join("\n"),
    /ended_at must be in the run in which the session started/,
  )
})

test("each total is the value that the file gives, and an unknown part makes it a lower limit", () => {
  assert.match(
    changed((result) => {
      result.totals.sessions += 1
    }).join("\n"),
    /\$\.totals\.sessions: must be 22, the number of sessions that started/,
  )
  assert.match(
    changed((result) => {
      result.totals.duration_ms += 1
    }).join("\n"),
    /\$\.totals\.duration_ms: must be 86760140, the larger of the time from the start of the first run to the end of the last run \(86760140\) and the sum of duration_ms of the runs \(706640\)/,
  )
  assert.match(
    changed((result) => {
      result.totals.turns = 10
    }).join("\n"),
    /\$\.totals\.turns: must be unknown, or not less than the sum of the known values/,
  )
  assert.deepEqual(
    changed((result) => {
      result.totals.turns = "unknown"
      result.totals.cost.amount = "unknown"
    }),
    [],
  )
  const pilot = example("pilot-result.json")
  pilot.totals.cost.amount = "0.48"
  assert.deepEqual(resultErrors(pilot, pilotAssignment), [])
  pilot.totals.turns = 61
  pilot.totals.cost.amount = "0.50"
  assert.deepEqual(resultErrors(pilot, pilotAssignment), [
    "$.totals.turns: must be the sum of the sessions, because each session has a value",
    "$.totals.cost.amount: must be the sum of the sessions, because each session has a value",
  ])
})

test("a result names its assignment table by digest", () => {
  assert.deepEqual(resultErrors(example("result.json"), pilotAssignment).slice(0, 2), [
    "$.study_id: must be the study_id of the assignment table",
    "$.assignment_digest: must be the digest of the assignment table",
  ])
})

test("the example values can be frozen, and they name their table", () => {
  assert.deepEqual(preregistrationErrors(example("preregistration.json"), assignment), [])
  assert.deepEqual(
    preregistrationErrors(example("pilot-preregistration.json"), pilotAssignment),
    [],
  )
  assert.deepEqual(preregistrationErrors(example("preregistration.json"), pilotAssignment), [
    "$.study_id: must be the study_id of the assignment table",
    "$.assignment_digest: must be the digest of the assignment table",
    "$.purpose: must be the purpose of the assignment table",
    "$.tasks: must name the tasks of the assignment table in the same order",
  ])
  assert.equal(
    example("result.json").preregistration_digest,
    documentDigest(example("preregistration.json")),
  )
  // The limits have one definition, and the result file carries a copy of the frozen limits.
  for (const name of ["limits", "money", "sampling"])
    assert.deepEqual(PREREGISTRATION_SCHEMA.$defs[name], RESULT_SCHEMA.$defs[name])
  assert.deepEqual(example("result.json").limits, example("preregistration.json").limits)
})

test("the values of a main measurement hold the judgement, the theory and the gate budget", () => {
  const main = (change) => changedValues("preregistration.json", assignment, change).join("\n")
  assert.match(
    main((values) => {
      values.judgement.minimum_pairs = 7
    }),
    /\$\.judgement\.minimum_pairs: must be the number of tasks of the assignment table/,
  )
  assert.match(
    main((values) => {
      values.judgement.minimum_pairs = 5
    }),
    /must be at least 6/,
  )
  assert.match(
    main((values) => {
      values.judgement.sources.path = "src/gates"
    }),
    /\$\.judgement\.sources\.path: must be "src\/measurement"/,
  )
  assert.match(
    main((values) => {
      values.theory.planning_signal_probability = "0.02"
    }),
    /\$\.theory\.planning_signal_probability: must not be more than the maximum/,
  )
  assert.match(
    main((values) => {
      values.gate_budget.loop_budgets = ["0.20", "0.10"]
    }),
    /\$\.gate_budget\.loop_budgets: the values must rise/,
  )
  assert.match(
    main((values) => {
      values.gate_budget.minimum_calls = 11
    }),
    /\$\.gate_budget\.minimum_calls: must not be more than maximum_calls/,
  )
  assert.match(
    main((values) => {
      values.counting.maximum_not_available_share = "0"
    }),
    /\$\.counting\.maximum_not_available_share: must be more than 0 and less than 1/,
  )
  assert.match(
    main((values) => {
      values.task_selection = example("pilot-preregistration.json").task_selection
    }),
    /matches no variant/,
  )
})

test("the values can name the harness file that puts sampling values into the request", () => {
  const main = (change) => changedValues("preregistration.json", assignment, change)
  assert.match(
    example("preregistration.json").configuration.harness.request_extension.sha256,
    /^sha256:[0-9a-f]{64}$/,
  )
  assert.deepEqual(
    main((values) => {
      delete values.configuration.harness.request_extension
    }),
    [],
  )
  assert.notDeepEqual(
    main((values) => {
      delete values.configuration.harness.request_extension.sha256
    }),
    [],
  )
  assert.notDeepEqual(
    main((values) => {
      values.configuration.harness.request_extension.sha256 = "not yet known"
    }),
    [],
  )
})

test("the values of a pilot hold the task selection rule and the size rule", () => {
  const pilot = (change) =>
    changedValues("pilot-preregistration.json", pilotAssignment, change).join("\n")
  assert.match(
    pilot((values) => {
      values.task_selection.bundles = 10
    }),
    /\$\.task_selection\.bundles: must be the number of bundles of the assignment table/,
  )
  assert.match(
    pilot((values) => {
      values.task_selection.minimum_complete_bundles = 4
    }),
    /\$\.task_selection\.minimum_complete_bundles: must not be more than bundles/,
  )
  for (const [range, end, value, message] of [
    [
      "first_range",
      "minimum_pass_rate",
      "0.1",
      "fallback_range.minimum_pass_rate: must not be more than first_range.minimum_pass_rate",
    ],
    [
      "first_range",
      "minimum_pass_rate",
      "0.75",
      "first_range.minimum_pass_rate: must not be more than first_range.maximum_pass_rate",
    ],
    [
      "first_range",
      "maximum_pass_rate",
      "0.9",
      "first_range.maximum_pass_rate: must not be more than fallback_range.maximum_pass_rate",
    ],
    [
      "fallback_range",
      "maximum_pass_rate",
      "1.5",
      "fallback_range.maximum_pass_rate: must not be more than 1",
    ],
  ])
    assert.ok(
      pilot((values) => {
        values.task_selection[range][end] = value
      }).includes(`$.task_selection.${message}`),
      message,
    )
  assert.match(
    pilot((values) => {
      values.task_selection.tasks_needed = 5
    }),
    /\$\.task_selection\.tasks_needed: must not be more than the number of tasks/,
  )
  assert.match(
    pilot((values) => {
      values.main_size.bundle_counts = [5, 10]
    }),
    /\$\.main_size\.bundle_counts: the values must fall/,
  )
  assert.match(
    pilot((values) => {
      values.main_size.sessions_per_bundle = 24
    }),
    /\$\.main_size\.sessions_per_bundle: must be two times task_selection\.tasks_needed/,
  )
})

test("a measurement is judged only with the frozen judgement code", () => {
  const values = example("preregistration.json")
  // The example is not a measurement, and its digests are example digests.
  assert.deepEqual(ruleSourceErrors(values), [])
  values.execution.evidence = "local_model"
  assert.equal(ruleSourceErrors(values).length, 1)
  // The digest of the folder is the digest of the list of its files.
  const { list, ...frozen } = ruleSources()
  assert.equal(frozen.path, RULE_SOURCE_DIRECTORY)
  assert.equal(frozen.files, list.length)
  assert.equal(frozen.sha256, documentDigest(list))
  for (const name of ["fixed-horizon.ts", "provider-claims.ts", "provider.ts", "paired.ts"])
    assert.ok(list.some((entry) => entry.path === `${RULE_SOURCE_DIRECTORY}/${name}`))
  assert.deepEqual(
    list.map((entry) => entry.path),
    list.map((entry) => entry.path).sort(),
  )
  values.judgement.sources = frozen
  assert.deepEqual(ruleSourceErrors(values), [])
  // A study against a model needs approved limits, and a main measurement names its pilot.
  assert.deepEqual(preregistrationErrors(values, assignment), [
    "$.execution.approval: a study against a model needs approved limits",
    "$.pilot: a main measurement names the pilot that selected its tasks",
  ])
  values.execution.approval = { status: "approved", reference: "example approval" }
  values.pilot = {
    preregistration_digest: documentDigest(example("pilot-preregistration.json")),
    result_digest: documentDigest(example("pilot-result.json")),
    cycle_record_sha256: `sha256:${"2".repeat(64)}`,
  }
  assert.deepEqual(preregistrationErrors(values, assignment), [])
  values.judgement.sources = { ...frozen, sha256: `sha256:${"0".repeat(64)}` }
  assert.deepEqual(ruleSourceErrors(values), [
    `$.judgement.sources: src/measurement in this checkout has ${frozen.files} files and the digest ${frozen.sha256}, not the frozen values`,
  ])
  values.judgement.sources = { ...frozen, files: frozen.files + 1 }
  assert.equal(ruleSourceErrors(values).length, 1)
})

test("a measurement is analysed only with the frozen analysis code and document", () => {
  // The analysis code is each command of the study folder and each file of `lib` and `schemas`.
  const { sources, document } = analysisSources()
  const { list, ...frozen } = sources
  assert.equal(frozen.path, ANALYSIS_DIRECTORY)
  assert.equal(frozen.files, list.length)
  assert.equal(frozen.sha256, documentDigest(list))
  const paths = list.map((entry) => entry.path)
  for (const name of [
    "analyze.mjs",
    "freeze.mjs",
    "select-tasks.mjs",
    "validate.mjs",
    "lib/analysis.mjs",
    "lib/preregistration.mjs",
    "lib/result.mjs",
    "schemas/result.v1.schema.json",
  ])
    assert.ok(paths.includes(`${ANALYSIS_DIRECTORY}/${name}`), name)
  // The document has its own digest. The examples and the README are not analysis code.
  assert.equal(
    paths.some((path) => path.endsWith(".md") || path.includes("/examples/")),
    false,
  )
  assert.deepEqual(document, {
    path: DOCUMENT_PATH,
    sha256: `sha256:${createHash("sha256")
      .update(readFileSync(join(study, "PREREGISTRATION.md")))
      .digest("hex")}`,
  })
  // The values must hold the two digests.
  assert.match(
    changedValues("preregistration.json", assignment, (values) => {
      delete values.analysis
    }).join("\n"),
    /must have analysis/,
  )
  assert.match(
    changedValues("pilot-preregistration.json", pilotAssignment, (values) => {
      values.analysis.document.path = "README.md"
    }).join("\n"),
    /\$\.analysis\.document\.path: must be "experiments\/aa-rate\/PREREGISTRATION\.md"/,
  )
  // The example is not a measurement, and its digests are example digests.
  for (const name of ["preregistration.json", "pilot-preregistration.json"]) {
    const values = example(name)
    assert.deepEqual(analysisSourceErrors(values), [])
    values.execution.evidence = "local_model"
    assert.deepEqual(analysisSourceErrors(values), [
      `$.analysis.sources: the analysis code in this checkout has ${frozen.files} files and the digest ${frozen.sha256}, not the frozen values`,
      `$.analysis.document: ${DOCUMENT_PATH} in this checkout has the SHA-256 ${document.sha256}, not the frozen value`,
    ])
    values.analysis = { sources: frozen, document }
    assert.deepEqual(analysisSourceErrors(values), [])
  }
})

test("the limits of the values hold the table and the time that one bundle needs", () => {
  assert.deepEqual(
    changedValues("preregistration.json", assignment, (values) => {
      values.limits.campaign.sessions = 35
    }),
    ["$.limits.campaign.sessions: the assignment table has 36 sessions, more than this limit"],
  )
  assert.deepEqual(
    changedValues("pilot-preregistration.json", pilotAssignment, (values) => {
      values.limits.campaign.bundle_reserve_ms = values.limits.campaign.duration_ms + 1
    }),
    ["$.limits.campaign.bundle_reserve_ms: must not be more than duration_ms"],
  )
  assert.match(
    changedValues("preregistration.json", assignment, (values) => {
      delete values.limits.campaign.bundle_reserve_ms
    }).join("\n"),
    /\$\.limits\.campaign: must have bundle_reserve_ms/,
  )
})

test("the schema reader stops at a keyword that it does not support", () => {
  assert.throws(
    () => schemaErrors({ allOf: [] }, {}),
    /schema keyword allOf at \$ is not supported/,
  )
  assert.throws(() => schemaErrors({ type: "number" }, 1), /schema type "number" is not supported/)
  assert.throws(
    () => schemaErrors({ $ref: "other.json#/x" }, 1),
    /schema reference other\.json#\/x is not supported/,
  )
  for (const schema of [ASSIGNMENT_SCHEMA, RESULT_SCHEMA, PREREGISTRATION_SCHEMA])
    assert.doesNotThrow(() => schemaErrors(schema, {}))
})

test("the commands report valid, not valid and unreadable input with exit codes", () => {
  const run = (script, ...args) =>
    spawnSync(process.execPath, [join(study, script), ...args], { encoding: "utf8" })
  const file = (name) => join(study, "examples", name)
  const directory = mkdtempSync(join(tmpdir(), "aa-rate-"))
  try {
    const valid = run("validate.mjs", "assignment", file("assignment.json"))
    assert.equal(valid.status, 0)
    assert.equal(valid.stdout, `valid\nassignment_digest ${documentDigest(assignment)}\n`)

    const result = run(
      "validate.mjs",
      "result",
      file("result.json"),
      "--assignment",
      file("assignment.json"),
    )
    assert.equal(result.status, 0)
    assert.match(result.stdout, /^valid\nresult_digest sha256:[0-9a-f]{64}\n$/)

    const broken = example("result.json")
    session(broken, 1).cost = { amount: "0", currency: "USD", source: "none" }
    const brokenPath = join(directory, "broken.json")
    writeFileSync(brokenPath, JSON.stringify(broken))
    const notValid = run(
      "validate.mjs",
      "result",
      brokenPath,
      "--assignment",
      file("assignment.json"),
    )
    assert.equal(notValid.status, 1)
    assert.match(
      notValid.stdout,
      /^not valid: 1 finding\nsession b0001\+[ab]\+task-01: cost\.amount must be unknown/,
    )

    const unreadable = run("validate.mjs", "assignment", join(directory, "missing.json"))
    assert.equal(unreadable.status, 2)
    assert.match(unreadable.stderr, /is not a readable JSON file/)
    assert.equal(run("validate.mjs").status, 2)

    const made = run(
      "assign.mjs",
      "--study-id",
      "aa-rate-example-pilot",
      "--purpose",
      "pilot",
      "--tasks",
      "candidate-01,candidate-02,candidate-03,candidate-04",
      "--bundles",
      "3",
      "--seed",
      "example-seed",
    )
    assert.equal(made.status, 0)
    assert.deepEqual(JSON.parse(made.stdout), pilotAssignment)
    assert.equal(made.stderr, `assignment_digest ${documentDigest(pilotAssignment)}\n`)
    assert.equal(run("assign.mjs", "--study-id", "x").status, 2)
    assert.equal(
      run(
        "assign.mjs",
        "--study-id",
        "x",
        "--purpose",
        "trial",
        "--tasks",
        "t",
        "--bundles",
        "1",
        "--seed",
        "s",
      ).status,
      1,
    )

    const frozen = run(
      "freeze.mjs",
      file("preregistration.json"),
      "--assignment",
      file("assignment.json"),
    )
    assert.equal(frozen.status, 0)
    assert.equal(
      frozen.stdout,
      `valid\npreregistration_digest ${documentDigest(example("preregistration.json"))}\nassignment_digest ${documentDigest(assignment)}\n`,
    )
    const wrongTable = run(
      "freeze.mjs",
      file("preregistration.json"),
      "--assignment",
      file("pilot-assignment.json"),
    )
    assert.equal(wrongTable.status, 1)
    const sources = run("freeze.mjs", "--rule-sources")
    assert.equal(sources.status, 0)
    assert.deepEqual(JSON.parse(sources.stdout), ruleSources())
    const analysis = run("freeze.mjs", "--analysis-sources")
    assert.equal(analysis.status, 0)
    assert.deepEqual(JSON.parse(analysis.stdout), analysisSources())
    // The three pilot files go together.
    const onePilotFile = run(
      "freeze.mjs",
      file("preregistration.json"),
      "--assignment",
      file("assignment.json"),
      "--pilot-result",
      file("pilot-result.json"),
    )
    assert.equal(onePilotFile.status, 2)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
