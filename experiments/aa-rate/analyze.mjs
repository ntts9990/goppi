#!/usr/bin/env node
// Makes the analysis report of a study from its frozen values, its assignment table and its
// result file. Prints the report as JSON. With --release-rule, a measurement is also judged with
// judgement code that is not the frozen code, and the report tells that.
// Exit code 0: report printed. 1: a file is not valid. 2: the command or a file cannot be read.
import { analyze } from "./lib/analysis.mjs"
import { findings, InputError, namedOptions, readJson } from "./lib/files.mjs"

const USAGE =
  "Usage: node experiments/aa-rate/analyze.mjs --preregistration <preregistration.json> --assignment <assignment.json> --result <result.json> [--release-rule]"

try {
  const args = process.argv.slice(2)
  const releaseRule = args.at(-1) === "--release-rule"
  const options = namedOptions(releaseRule ? args.slice(0, -1) : args, [
    "--preregistration",
    "--assignment",
    "--result",
  ])
  if (options === undefined) throw new InputError(USAGE)
  const { errors, report } = await analyze({
    releaseRule,
    preregistration: readJson(options["--preregistration"]),
    assignment: readJson(options["--assignment"]),
    result: readJson(options["--result"]),
  })
  if (errors === undefined) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  else process.exitCode = findings(errors)
} catch (cause) {
  if (!(cause instanceof InputError)) throw cause
  process.stderr.write(`${cause.message}\n`)
  process.exitCode = 2
}
