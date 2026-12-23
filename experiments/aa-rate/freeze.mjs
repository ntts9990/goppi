#!/usr/bin/env node
// Checks the pre-registration values against the assignment table and prints their digest.
// The values of a main measurement are also checked against the three files of the pilot.
// Exit code 0: the values can be frozen. 1: not valid. 2: the command or a file cannot be read.
import { pilotLinkErrors, theoryErrors } from "./lib/analysis.mjs"
import { assignmentErrors } from "./lib/assignment.mjs"
import { documentDigest } from "./lib/canonical.mjs"
import { findings, InputError, main, namedOptions, readJson } from "./lib/files.mjs"
import {
  analysisSourceErrors,
  analysisSources,
  documentValueErrors,
  MEASUREMENT_EVIDENCE,
  preregistrationErrors,
  ruleSourceErrors,
  ruleSources,
} from "./lib/preregistration.mjs"

const PILOT_FILES = ["--pilot-preregistration", "--pilot-assignment", "--pilot-result"]
const USAGE = [
  "Usage: node experiments/aa-rate/freeze.mjs <preregistration.json> --assignment <assignment.json>",
  "         [--pilot-preregistration <file> --pilot-assignment <file> --pilot-result <file>]",
  "       node experiments/aa-rate/freeze.mjs --rule-sources",
  "       node experiments/aa-rate/freeze.mjs --analysis-sources",
].join("\n")
const PRINTS = { "--rule-sources": ruleSources, "--analysis-sources": analysisSources }

main(async () => {
  const [file, ...rest] = process.argv.slice(2)
  if (PRINTS[file] !== undefined && rest.length === 0) {
    process.stdout.write(`${JSON.stringify(PRINTS[file](), null, 2)}\n`)
    return 0
  }
  const options = namedOptions(rest, ["--assignment"], PILOT_FILES)
  const pilot = PILOT_FILES.filter((name) => options?.[name] !== undefined)
  if (file === undefined || options === undefined || ![0, 3].includes(pilot.length))
    throw new InputError(USAGE)
  const table = readJson(options["--assignment"])
  const tableErrors = assignmentErrors(table)
  if (tableErrors.length > 0) return findings(tableErrors.map((error) => `assignment: ${error}`))
  const values = readJson(file)
  const errors = preregistrationErrors(values, table)
  if (errors.length === 0)
    errors.push(
      ...documentValueErrors(values, table),
      ...ruleSourceErrors(values),
      ...analysisSourceErrors(values),
      ...(await theoryErrors(values)),
    )
  if (errors.length === 0 && values.purpose === "main") {
    if (pilot.length === 3)
      errors.push(
        ...(await pilotLinkErrors(values, table, {
          preregistration: readJson(options["--pilot-preregistration"]),
          assignment: readJson(options["--pilot-assignment"]),
          result: readJson(options["--pilot-result"]),
        })),
      )
    else if (MEASUREMENT_EVIDENCE.includes(values.execution.evidence))
      errors.push("$.pilot: the values of a main measurement are frozen with the three pilot files")
  }
  if (errors.length > 0) return findings(errors)
  process.stdout.write(
    `valid\npreregistration_digest ${documentDigest(values)}\nassignment_digest ${documentDigest(table)}\n`,
  )
  // The report of the study gives a change of the analysis code after the pilot as a deviation.
  if (pilot.length === 3) {
    const frozen = readJson(options["--pilot-preregistration"]).analysis
    const same = JSON.stringify(frozen) === JSON.stringify(values.analysis)
    process.stdout.write(`pilot_analysis ${same ? "same" : "different"}\n`)
  }
  return 0
})
