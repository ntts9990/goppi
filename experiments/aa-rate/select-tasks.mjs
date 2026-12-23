#!/usr/bin/env node
// Selects the tasks of the main measurement from a pilot with the frozen rule. Prints the
// selection as JSON. This is the selection of the analysis report: there is one calculation.
// Exit code 0: tasks selected. 1: a file is not valid. 2: the command or a file cannot be read.
// 3: the rule selects no task list.
import { analyze } from "./lib/analysis.mjs"
import { findings, InputError, namedOptions, readJson } from "./lib/files.mjs"

const USAGE =
  "Usage: node experiments/aa-rate/select-tasks.mjs --preregistration <pilot-preregistration.json> --assignment <pilot-assignment.json> --result <pilot-result.json>"

try {
  const options = namedOptions(process.argv.slice(2), [
    "--preregistration",
    "--assignment",
    "--result",
  ])
  if (options === undefined) throw new InputError(USAGE)
  const assignment = readJson(options["--assignment"])
  if (assignment.purpose !== "pilot") throw new InputError("The assignment table is not a pilot.")
  const { errors, report } = await analyze({
    preregistration: readJson(options["--preregistration"]),
    assignment,
    result: readJson(options["--result"]),
  })
  if (errors === undefined) {
    process.stdout.write(`${JSON.stringify(report.task_selection, null, 2)}\n`)
    process.exitCode = report.task_selection.status === "selected" ? 0 : 3
  } else process.exitCode = findings(errors)
} catch (cause) {
  if (!(cause instanceof InputError)) throw cause
  process.stderr.write(`${cause.message}\n`)
  process.exitCode = 2
}
