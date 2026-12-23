#!/usr/bin/env node
// Checks an assignment table, or a result file against its assignment table.
// Exit code 0: valid. 1: not valid. 2: the command or a file cannot be read.
import { assignmentErrors } from "./lib/assignment.mjs"
import { documentDigest } from "./lib/canonical.mjs"
import { findings, InputError, main, namedOptions, readJson } from "./lib/files.mjs"
import { resultErrors } from "./lib/result.mjs"

const USAGE = [
  "Usage: node experiments/aa-rate/validate.mjs assignment <assignment.json>",
  "       node experiments/aa-rate/validate.mjs result <result.json> --assignment <assignment.json>",
].join("\n")

main(() => {
  const [kind, file, ...rest] = process.argv.slice(2)
  if (kind === "assignment" && file !== undefined && rest.length === 0) {
    const table = readJson(file)
    const errors = assignmentErrors(table)
    if (errors.length > 0) return findings(errors)
    process.stdout.write(`valid\nassignment_digest ${documentDigest(table)}\n`)
    return 0
  }
  const options = namedOptions(rest, ["--assignment"])
  if (kind !== "result" || file === undefined || options === undefined) throw new InputError(USAGE)
  const table = readJson(options["--assignment"])
  const tableErrors = assignmentErrors(table)
  if (tableErrors.length > 0) return findings(tableErrors.map((error) => `assignment: ${error}`))
  const result = readJson(file)
  const errors = resultErrors(result, table)
  if (errors.length > 0) return findings(errors)
  process.stdout.write(`valid\nresult_digest ${documentDigest(result)}\n`)
  return 0
})
