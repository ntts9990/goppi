import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { canonicalJson } from "./canonical.mjs"
import { schemaErrors } from "./json-schema-subset.mjs"

export const ASSIGNMENT_SCHEMA = JSON.parse(
  readFileSync(new URL("../schemas/assignment.v1.schema.json", import.meta.url), "utf8"),
)

const ARMS = { pilot: ["a"], main: ["a", "b"] }

/**
 * Makes the assignment table that five values give. An arm run does all tasks before the other
 * arm run of the bundle starts, because one arm run is one baseline run of goppi.
 */
export function buildAssignment({ studyId, purpose, tasks, bundleCount, seed }) {
  const arms = ARMS[purpose] ?? []
  const first = firstArms(seed, studyId, bundleCount, arms)
  const bundles = []
  const sessions = []
  for (let number = 1; number <= bundleCount; number += 1) {
    const bundleId = `b${String(number).padStart(4, "0")}`
    const firstArm = first[number - 1]
    bundles.push({ bundle_id: bundleId, number, first_arm: firstArm })
    for (const arm of [firstArm, ...arms.filter((other) => other !== firstArm)])
      for (const taskId of tasks)
        sessions.push({
          session_id: `${bundleId}+${arm}+${taskId}`,
          bundle_id: bundleId,
          arm,
          task_id: taskId,
          sequence: sessions.length + 1,
        })
  }
  return {
    schema: "goppi.aa_rate_assignment.v1",
    study_id: studyId,
    purpose,
    arms: [...arms],
    tasks: [...tasks],
    bundle_count: bundleCount,
    order: { method: "sha256_balanced_first_arm.v1", seed },
    bundles,
    sessions,
  }
}

/**
 * `sha256_balanced_first_arm.v1`: for each bundle number, take the SHA-256 of the JSON text of
 * `[seed, study_id, number]` with no white space, as lower-case hexadecimal text. Put the bundle
 * numbers in the order of that text. Arm `a` runs first in the first half of that order, and arm
 * `b` runs first in the remainder. With an odd count, the half with `a` first has one bundle
 * more. So the two orders occur the same number of times, and the seed sets which bundle gets
 * which order. A table with one arm has no order to set: arm `a` is first in each bundle.
 */
function firstArms(seed, studyId, bundleCount, arms) {
  if (arms.length < 2) return Array.from({ length: bundleCount }, () => "a")
  const ranked = Array.from({ length: bundleCount }, (_, index) => ({
    index,
    key: createHash("sha256")
      .update(JSON.stringify([seed, studyId, index + 1]), "utf8")
      .digest("hex"),
  })).sort((left, right) => (left.key < right.key ? -1 : 1))
  const first = new Array(bundleCount)
  for (const [rank, { index }] of ranked.entries())
    first[index] = rank < Math.ceil(bundleCount / 2) ? "a" : "b"
  return first
}

/** Returns one message for each fault in an assignment table. No message means a valid table. */
export function assignmentErrors(document) {
  const errors = schemaErrors(ASSIGNMENT_SCHEMA, document)
  if (errors.length > 0) return errors
  const arms = ARMS[document.purpose]
  if (canonicalJson(document.arms) !== canonicalJson(arms))
    errors.push(`$.arms: must be ${JSON.stringify(arms)} when purpose is ${document.purpose}`)
  if (new Set(document.tasks).size !== document.tasks.length)
    errors.push("$.tasks: must not name a task two times")
  // The size of the file bounds the work: build the table only for a file that has its size.
  const sessions = arms.length * document.tasks.length * document.bundle_count
  if (document.sessions.length !== sessions)
    errors.push(`$.sessions: must have ${sessions} sessions for these arms, tasks and bundles`)
  if (errors.length > 0) return errors
  const expected = buildAssignment({
    studyId: document.study_id,
    purpose: document.purpose,
    tasks: document.tasks,
    bundleCount: document.bundle_count,
    seed: document.order.seed,
  })
  for (const part of ["bundles", "sessions"])
    if (canonicalJson(document[part]) !== canonicalJson(expected[part]))
      errors.push(
        `$.${part}: must be the ${part} that study_id, purpose, tasks, bundle_count and order give`,
      )
  return errors
}
