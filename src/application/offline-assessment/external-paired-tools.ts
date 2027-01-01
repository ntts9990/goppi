import { z } from "zod"

import { ExternalSubmissionToolSchema } from "../../contracts/external-paired-submission.js"
import { printableJsonString } from "../../project/display-text.js"

type Tool = z.infer<typeof ExternalSubmissionToolSchema>

const count = z.number().int().nonnegative()
const armSchema = z
  .object({
    submissions: count,
    /** Submissions that do not declare the value. Each one is unknown, not equal to another. */
    not_declared: count,
    values: z.array(z.object({ value: z.string(), submissions: count }).strict()),
  })
  .strict()
const fieldSchema = z
  .object({
    status: z.enum(["same", "different", "mixed", "not_comparable", "unknown"]),
    baseline: armSchema,
    candidate: armSchema,
  })
  .strict()
/**
 * Compares what the submitters declared about their tools. It informs a person only: no verdict,
 * exit code or eosa input uses it.
 */
export const ExternalToolComparisonSchema = z
  .object({
    provenance: ExternalSubmissionToolSchema.shape.provenance,
    name: fieldSchema,
    version: fieldSchema,
    model: fieldSchema,
  })
  .strict()
type ToolComparison = z.infer<typeof ExternalToolComparisonSchema>
type FieldComparison = z.infer<typeof fieldSchema>
type ArmValues = z.infer<typeof armSchema>
type Field = "name" | "version" | "model"

function armValues(tools: readonly (Tool | null)[], field: Field): ArmValues {
  const counts = new Map<string, number>()
  for (const tool of tools) {
    const value = tool?.[field]
    if (value !== undefined) counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  const values = [...counts].map(([value, submissions]) => ({ value, submissions }))
  const declared = values.reduce((sum, { submissions }) => sum + submissions, 0)
  return { submissions: tools.length, not_declared: tools.length - declared, values }
}

/** Values are compared exactly. An unknown value never makes two arms the same. */
function compareArms(baseline: ArmValues, candidate: ArmValues): FieldComparison["status"] {
  if (baseline.values.length > 1 || candidate.values.length > 1) return "mixed"
  const [left, right] = [baseline.values[0], candidate.values[0]]
  if (left === undefined && right === undefined) return "unknown"
  if (left === undefined || right === undefined) return "not_comparable"
  if (left.value !== right.value) return "different"
  return baseline.not_declared + candidate.not_declared === 0 ? "same" : "not_comparable"
}

/**
 * Undefined when no accepted submission declares a tool, as with version 1 of the format, so the
 * report of such an assessment keeps its bytes. Every submission that Goppi accepted is compared,
 * also one that did not build or could not be judged: its tool is one that the arm used. A missing
 * slot and a format error are not compared. The row of a refused repository keeps its declared
 * tool, but Goppi did not accept that submission.
 */
export function compareExternalTools(
  rows: readonly Readonly<{
    arm: "baseline" | "candidate"
    status:
      | "observed"
      | "missing"
      | "format_error"
      | "grader_failure"
      | "build_failure"
      | "infrastructure_failure"
    tool: Tool | null
  }>[],
): ToolComparison | undefined {
  const accepted = rows.filter(({ status }) => status !== "missing" && status !== "format_error")
  if (accepted.every(({ tool }) => tool === null)) return undefined
  const toolsOf = (arm: "baseline" | "candidate") =>
    accepted.filter((row) => row.arm === arm).map(({ tool }) => tool)
  const [baselineTools, candidateTools] = [toolsOf("baseline"), toolsOf("candidate")]
  const compare = (field: Field): FieldComparison => {
    const baseline = armValues(baselineTools, field)
    const candidate = armValues(candidateTools, field)
    return { status: compareArms(baseline, candidate), baseline, candidate }
  }
  return {
    provenance: "operator_declared_unverified",
    name: compare("name"),
    version: compare("version"),
    model: compare("model"),
  }
}

const STATUS_TEXT = {
  same: "same",
  different: "DIFFERENT",
  mixed: "MIXED in one arm or both",
  not_comparable: "cannot be compared",
  unknown: "unknown",
} as const satisfies Record<FieldComparison["status"], string>
const SHOWN_VALUES = 5

function armText({ submissions, not_declared, values }: ArmValues): string {
  if (submissions === 0) return "no accepted submission"
  const parts = values
    .slice(0, SHOWN_VALUES)
    .map((item) => ({ text: printableJsonString(item.value), submissions: item.submissions }))
  if (not_declared > 0) parts.push({ text: "unknown", submissions: not_declared })
  const hidden = values.length - SHOWN_VALUES
  return [
    ...parts.map((part) => `${part.text} (${part.submissions})`),
    ...(hidden > 0 ? [`${hidden} more in the JSON report`] : []),
  ].join(", ")
}

/** Lines for a person. Each value is quoted, because a value can contain spaces and commas. */
export function externalToolComparisonLines(input: unknown): string[] {
  if (input === undefined) return []
  const comparison = ExternalToolComparisonSchema.parse(input)
  const line = (label: string, { status, baseline, candidate }: FieldComparison) =>
    `  ${label}: ${STATUS_TEXT[status]}. Baseline: ${armText(baseline)}. Candidate: ${armText(candidate)}.`
  const statuses = [comparison.name, comparison.version, comparison.model].map((it) => it.status)
  return [
    "Declared tools in all repeats, with the number of submissions (the submitter wrote these values; Goppi did not check them):",
    line("Tool name", comparison.name),
    line("Tool version", comparison.version),
    line("Declared model", comparison.model),
    ...(statuses.some((status) => status === "different" || status === "mixed")
      ? ["  These differences can also cause a difference between the results."]
      : []),
    "  This comparison does not change the results.",
  ]
}
