import { z } from "zod"

import { printableText } from "../../project/display-text.js"

const ARMS = ["baseline", "candidate"] as const
/**
 * What the counts read from the rows of an authenticated report. `status` and `value` stay open:
 * a result that this file does not know is shown under its own status, never as a pass or a fail.
 */
const rowsSchema = z.array(
  z.object({
    case_id: z.string(),
    arm: z.enum(ARMS),
    repeat_index: z.number().int().nonnegative(),
    status: z.string(),
    value: z.unknown(),
  }),
)
type Row = z.infer<typeof rowsSchema>[number]
type Outcome = "pass" | "fail"

/** Only a grader's own 1 or 0 is a pass or a fail. Every other slot has neither. */
function outcomeOf(row: Row | undefined): Outcome | undefined {
  if (row?.status !== "observed") return undefined
  if (row.value === 1) return "pass"
  return row.value === 0 ? "fail" : undefined
}

const KNOWN_WITHOUT_VALUE = ["missing", "format_error", "grader_failure"]

function armLine(label: string, rows: readonly Row[]): string {
  const outcomes = (outcome: Outcome) => rows.filter((row) => outcomeOf(row) === outcome).length
  const status = (name: string) => rows.filter((row) => row.status === name).length
  const others = new Map<string, number>()
  for (const row of rows)
    if (outcomeOf(row) === undefined && !KNOWN_WITHOUT_VALUE.includes(row.status))
      others.set(row.status, (others.get(row.status) ?? 0) + 1)
  return `  ${[
    `${label}: ${rows.length} planned`,
    `passed ${outcomes("pass")}`,
    `failed ${outcomes("fail")}`,
    `missing ${status("missing")}`,
    `format errors ${status("format_error")}`,
    `no value from the grader ${status("grader_failure")}`,
    ...[...others].map(
      ([name, count]) => `no pass or fail, status ${printableText(name)} ${count}`,
    ),
  ].join("; ")}.`
}

function firstRunLines(rows: readonly Row[]): string[] {
  const first = rows.filter((row) => row.repeat_index === 0)
  const pairs = [...new Set(first.map((row) => row.case_id))].map((caseId) =>
    ARMS.map((arm) => outcomeOf(first.find((row) => row.case_id === caseId && row.arm === arm))),
  )
  const count = (baseline: Outcome, candidate: Outcome) =>
    pairs.filter(([left, right]) => left === baseline && right === candidate).length
  const open = pairs.filter((pair) => pair.includes(undefined))
  const inOpen = (arm: 0 | 1, outcome: Outcome) =>
    open.filter((pair) => pair[arm] === outcome).length
  const counts = [
    `First run of each case (repeat 0, later runs are not paired), baseline to candidate: ${pairs.length} pairs`,
    `pass to fail ${count("pass", "fail")}`,
    `fail to pass ${count("fail", "pass")}`,
    `pass in both ${count("pass", "pass")}`,
    `fail in both ${count("fail", "fail")}`,
    `not compared ${open.length}`,
  ]
  return [
    `  ${counts.join("; ")}.`,
    // Without this line, a pass whose counterpart is absent would not be visible as such.
    ...(open.length === 0
      ? []
      : [
          `  In the pairs not compared: baseline passed ${inOpen(0, "pass")}, failed ${inOpen(0, "fail")}; candidate passed ${inOpen(1, "pass")}, failed ${inOpen(1, "fail")}. The others have no pass or fail.`,
        ]),
  ]
}

/**
 * Lines for a person. They count the rows and draw no conclusion from the counts. In a plan with a
 * `repo_head` case, a row can fail without a verdict of the grader, so the first line does not say
 * that the grader gave each result.
 */
export function externalPairedResultLines(
  input: unknown,
  { hasRepoHeadCase = false }: Readonly<{ hasRepoHeadCase?: boolean }> = {},
): string[] {
  const rows = rowsSchema.parse(input)
  const arm = (name: Row["arm"]) => rows.filter((row) => row.arm === name)
  return [
    `Results of all runs. ${hasRepoHeadCase ? "" : "Your grader gave each pass and fail. "}Goppi does not judge external answers, and these counts are not a verdict:`,
    armLine("Baseline", arm("baseline")),
    armLine("Candidate", arm("candidate")),
    ...firstRunLines(rows),
    "  Missing: Goppi has no stored answer. No answer was submitted, or Goppi refused the file and stored nothing, for example because it was too large. Format errors: the submitted file was not valid, so it was not graded. No value from the grader: the grader did not give a pass or a fail that Goppi can use, also if it stopped or failed its control check. These three are counted neither as passed nor as failed. Not compared: at least one of the two versions has no pass or fail.",
    "  For the result of each case and run, read rows in the JSON report.",
  ]
}
