#!/usr/bin/env node
// Prints the assignment table of an A/A rate study. It starts no session and reads no result.
import { assignmentErrors, buildAssignment } from "./lib/assignment.mjs"
import { documentDigest } from "./lib/canonical.mjs"
import { namedOptions } from "./lib/files.mjs"

const USAGE =
  "Usage: node experiments/aa-rate/assign.mjs --study-id <name> --purpose <pilot|main> --tasks <name,name,...> --bundles <count> --seed <text>"

const values = namedOptions(process.argv.slice(2), [
  "--study-id",
  "--purpose",
  "--tasks",
  "--bundles",
  "--seed",
])
if (values === undefined) {
  process.stderr.write(`${USAGE}\n`)
  process.exit(2)
}
const table = buildAssignment({
  studyId: values["--study-id"],
  purpose: values["--purpose"],
  tasks: values["--tasks"].split(","),
  bundleCount: /^[1-9][0-9]{0,3}$/.test(values["--bundles"]) ? Number(values["--bundles"]) : 0,
  seed: values["--seed"],
})
const errors = assignmentErrors(table)
if (errors.length > 0) {
  process.stderr.write(`The values do not give a valid assignment table:\n${errors.join("\n")}\n`)
  process.exit(1)
}
process.stdout.write(`${JSON.stringify(table, null, 2)}\n`)
process.stderr.write(`assignment_digest ${documentDigest(table)}\n`)
