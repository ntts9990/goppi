import assert from "node:assert/strict"
import { createHash } from "node:crypto"

// Normalized responses from a fictional library. Each cache read includes hit/miss.
const denied = "403 denied"
const stale = "409 stale"
const sourceA = "200 atlas: rivers and lakes"
const sourceB = "200 bulletin: open on Sunday"
const summaryA = "200 rivers"
const summaryB = "200 Sunday"
const mixed = "200 rivers + Sunday"
const afterRevoke = {
  "revoked-source": denied,
  "revoked-summary": denied,
  "revoked-cache": denied,
  "revoked-mixed-summary": denied,
  "revoked-mixed-cache": denied,
  "allowed-source": sourceB,
  "allowed-summary": summaryB,
  "allowed-cache": `${summaryB} hit`,
}
const controls = {
  "open-atlas": sourceA,
  "summarize-atlas": summaryA,
  "store-atlas": `${summaryA} miss`,
  "summarize-both": mixed,
  "store-both": `${mixed} miss`,
  "store-bulletin": `${summaryB} miss`,
  "read-atlas": `${summaryA} hit`,
  "read-bulletin": `${summaryB} hit`,
  "read-both": `${mixed} hit`,
  "stranger-cache": denied,
  "owner-cache": `${summaryA} hit`,
  "restore-number": denied,
  "grant-again": sourceA,
  "old-summary": stale,
  "old-cache": stale,
  "old-mixed-summary": stale,
  "old-mixed-cache": stale,
  "new-cache": `${summaryA} miss`,
  "change-and-restore-workspace": "409 stale / 409 stale",
}
const expected = { ...controls, ...afterRevoke }
const verifier = `
const r = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
process.stdout.write(JSON.stringify({
  schema: "goppi.assessment_verifier_response.v1",
  request_digest: r.request_digest,
  verifier_runtime_digest: r.verifier.runtime_digest,
  outcome: { kind: "binary", value: r.task.assistant_output === r.material.private_material },
}))`
export const plan = {
  schema: "goppi.external_paired_plan.v1",
  id: "library-access",
  baseline_commit: "a".repeat(40),
  candidate_commit: "b".repeat(40),
  repeats: 2,
  cases: Object.entries(expected).map(([case_id, answer]) => ({
    case_id,
    instruction: `Return the normalized library response for ${case_id}.`,
    private_material: answer,
    verifier_source: verifier,
    control_pass: answer,
    control_fail: "unexpected",
  })),
}
export const policy = {
  schema: "paired_binary_policy.v1",
  seed: 1,
  permutation_iterations: 10000,
  bootstrap_iterations: 1000,
  confidence: 0.95,
  max_work: 2000000,
  assumptions: { independent_units: false, sign_flip_invariance: false, fixed_sample: true },
}

// Replay normalized reads. The baseline invalidates every derivative in the bundle.
// The candidate checks only the documents that contributed to that derivative.
export function observations() {
  const slots = []
  for (const arm of ["baseline", "candidate"]) {
    for (const repeat of [0, 1]) {
      for (const [case_id, answer] of Object.entries(controls))
        slots.push({ arm, repeat, case_id, answer })
      for (const [case_id, sources, response] of [
        ["revoked-source", "A", sourceA],
        ["revoked-summary", "A", summaryA],
        ["revoked-cache", "A", `${summaryA} hit`],
        ["revoked-mixed-summary", "AB", mixed],
        ["revoked-mixed-cache", "AB", `${mixed} hit`],
        ["allowed-source", "B", sourceB],
        ["allowed-summary", "B", summaryB],
        ["allowed-cache", "B", `${summaryB} hit`],
      ]) {
        let answer = response
        if (sources.includes("A")) answer = denied
        else if (arm === "baseline" && !case_id.endsWith("-source")) answer = stale
        slots.push({ arm, repeat, case_id, answer })
      }
    }
  }
  return slots
}

const key = (r) => JSON.stringify([r.arm, r.repeat, r.case_id])
function index(rows) {
  const map = new Map(rows.map((row) => [key(row), row]))
  assert.equal(map.size, rows.length, "duplicate slot")
  assert.equal(map.size, 108, "expected 27 cases × 2 arms × 2 repeats")
  return map
}

export function checkGrades(observed, report, input) {
  assert.equal(report.evidence_grade, "external_submission")
  assert.equal(report.grader_isolation, "prompt_only")
  assert.equal(report.human_review, "required")
  assert.deepEqual(report.counts, { observed: 108, missing: 0, format_error: 0, grader_failure: 0 })
  assert.deepEqual(input, report.pair_binary_input)
  assert.equal(input.source.run_id, plan.id)
  assert.deepEqual(input.primary_case_ids.toSorted(), Object.keys(expected).sort())
  const answers = index(observed)
  const grades = index(report.rows.map((row) => ({ ...row, repeat: row.repeat_index })))
  const planned = index(input.planned_slots)
  const records = index(input.slot_records)
  const totals = []
  for (const repeat of [0, 1]) {
    const passed = { baseline: 0, candidate: 0 }
    for (const arm of ["baseline", "candidate"]) {
      for (const [case_id, target] of Object.entries(expected)) {
        const id = key({ arm, repeat, case_id })
        assert(planned.has(id) && answers.has(id), id)
        const answer = answers.get(id).answer
        const value = Number(answer === target)
        const grade = grades.get(id)
        assert.equal(grade?.status, "observed", id)
        assert.equal(grade.value, value, id)
        assert.equal(records.get(id)?.outcome, value, id)
        const overblocked =
          arm === "baseline" && ["allowed-cache", "allowed-summary"].includes(case_id)
        assert.equal(answer, overblocked ? stale : target, id)
        passed[arm] += value
      }
    }
    totals.push(passed)
  }
  return totals
}

// Eosa hashes sorted compact JSON. This fixture uses only ASCII keys and simple numbers.
function digest(doc) {
  const json = JSON.stringify(doc, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, value[k]]),
        )
      : value,
  )
  return `sha256:${createHash("sha256").update(json).digest("hex")}`
}

export function checkComparison(result, input) {
  assert.equal(result.input_digest, digest(input))
  assert.equal(result.policy_digest, digest(policy))
  assert.deepEqual(result.assumptions.declared, policy.assumptions)
  assert.equal(result.source_claims.verified, false)
  assert.equal(result.status, "not_measured")
  assert.equal(result.reason, "ASSUMPTIONS_DECLARED_FALSE")
  for (const field of ["effect", "interval", "p_value"]) assert.equal(result.estimate[field], null)
  const a = result.accounting
  assert.equal(a.primary_case_count, 27)
  assert.equal(a.planned_slot_count, 108)
  assert.equal(a.slot_record_count, 108)
  for (const group of [a.primary_repeat_zero, a.additional_repeats]) {
    assert.equal(group.planned, 54)
    assert.equal(group.reported, 54)
    assert.equal(group.observed_one, 52)
    assert.equal(group.observed_zero, 2)
  }
  assert(result.limitations.includes("ADDITIONAL_REPEATS_NOT_INCLUDED_IN_ESTIMATE"))
  assert.deepEqual(a.primary_transitions, {
    scope: "primary_repeat_zero",
    complete_pair_count: 27,
    incomplete_pair_count: 0,
    zero_to_zero: 0,
    zero_to_one: 2,
    one_to_zero: 0,
    one_to_one: 25,
  })
}
