import type { z } from "zod"

import {
  ExternalPairedSubmissionSchema,
  ExternalPairedSubmissionV2Schema,
} from "../../contracts/external-paired-submission.js"

const NEW_ID = "seal the plan again with a new ID and submit all answers there"
const NOTHING_STORED = "This command stored nothing. If the slot was empty, it is still open."
const OTHER_SLOTS =
  "You can still submit to the empty slots. Do this before you run paired-grade, because it closes every empty slot."
const BEFORE_GRADE =
  "If the assessment still has empty slots that you want to use, submit to them before you run paired-grade, because it closes every empty slot."
const SLOT_USED = `Goppi recorded a format error for this slot, and paired-grade counts it with no value. You cannot submit this slot again. ${OTHER_SLOTS} To use this result, correct the file, then ${NEW_ID}.`

/**
 * What a person can do after each refusal of an external paired assessment. A code without an entry
 * does not compile in ExternalPairedError, and tests/quality/external-paired-refusals.node.mjs finds
 * a code that is used in another way. Text here is fixed: it holds nothing from a submission.
 */
export const EXTERNAL_PAIRED_REMEDIATIONS = {
  EXTERNAL_PAIRED_SUBMISSION_FORMAT_INVALID: `The file does not agree with the submission format. ${SLOT_USED}`,
  EXTERNAL_PAIRED_SUBMISSION_SLOT_MISMATCH: `The file is for a different slot: the listed fields do not agree with --case, --arm, or --repeat. ${NOTHING_STORED} Correct the options or the file, then submit again.`,
  EXTERNAL_PAIRED_REPO_HEAD_NOT_GRADED: `This version of Goppi cannot grade a repo_head artifact, so it always refuses this file. ${NOTHING_STORED} You can submit a final_answer or patch artifact for the slot.`,
  EXTERNAL_PAIRED_SLOT_INVALID:
    "The sealed plan does not have this slot. This command stored nothing. Correct the listed options: --case must be a case_id in the plan, and --repeat must be from 0 to one less than repeats in the plan. Then submit again.",
  EXTERNAL_PAIRED_CAPTURE_TOO_LARGE: `The record that Goppi makes from this file is too large. ${NOTHING_STORED} Make the text in the file shorter, then submit again.`,
  EXTERNAL_PAIRED_ALREADY_GRADED: `This assessment has a report, so its submissions are closed. This command stored nothing. To grade a new answer, ${NEW_ID}.`,
  EXTERNAL_PAIRED_GRADING_STARTED: `Grading of this assessment started, so its submissions are closed. This command stored nothing. To grade a new answer, ${NEW_ID}.`,
  EXTERNAL_PAIRED_SEAL_INVALID: `The sealed plan does not agree with its own digest. Find out what changed seal.json. Restore the original file with mode 0600, then run the command again. ${BEFORE_GRADE} If you cannot restore it, ${NEW_ID}.`,
  EXTERNAL_PAIRED_CAPTURE_INVALID: `A stored submission does not agree with its slot or its digest. Find out what changed the file. Restore the original file with mode 0600. ${BEFORE_GRADE} If you cannot restore it, ${NEW_ID}.`,
  EXTERNAL_PAIRED_CHANGED_DURING_GRADING: `A stored file changed after grading started. No report was written. Find out what changed the file. Restore the original file with mode 0600 and grade again. If you cannot, ${NEW_ID}.`,
  EXTERNAL_PAIRED_OTHER_GRADING:
    "Another grading of this assessment stored a different result first. Wait until it ends, then run paired-show.",
  EXTERNAL_PAIRED_CLEANUP_UNRESOLVED: `Goppi could not confirm that all processes of a verifier stopped. No report was written. The submissions are closed, and Goppi keeps them. Stop the processes that the verifier left, then run paired-grade again: it uses the same submissions. If this occurs again, correct the verifier in the plan, then ${NEW_ID}.`,
  EXTERNAL_PAIRED_PRIMARY_SLOT_MISSING:
    "This is a defect in Goppi: a case has no first repeat. No report was written. The submissions are closed, and Goppi keeps them. Keep the project files and report the defect.",
  EXTERNAL_PAIRED_REPORT_INVALID: `The report does not agree with its digest or with the sealed plan. Do not use its results. Find out what changed the files. Restore the original report.json and seal.json with mode 0600, then run the command again. If you cannot, ${NEW_ID}.`,
  EXTERNAL_PAIRED_EXPORT_INVALID: `An eosa input file is not the file that the report names. Do not give it to eosa. Find out what changed it. Restore the original file with mode 0600, then run the command again. If you cannot, ${NEW_ID}.`,
} as const satisfies Readonly<Record<`EXTERNAL_PAIRED_${string}`, string>>

export type ExternalPairedErrorCode = keyof typeof EXTERNAL_PAIRED_REMEDIATIONS

/** `remediation` replaces the text of the code where the command knows more about the refusal. */
type RefusalDetail = Readonly<{ remediation?: string; invalidFields?: readonly string[] }>

export class ExternalPairedError extends Error {
  readonly name = "ExternalPairedError"
  /** The command's failure output takes its remediation from here. */
  readonly context: Readonly<{ remediation?: string }>
  readonly invalidFields: readonly string[] | undefined
  constructor(
    // A used slot keeps the code that every other immutable file has.
    readonly code: ExternalPairedErrorCode | "IMMUTABLE_CONFLICT",
    { remediation, invalidFields }: RefusalDetail = {},
  ) {
    super(code)
    this.context = remediation === undefined ? {} : { remediation }
    this.invalidFields =
      invalidFields === undefined || invalidFields.length === 0 ? undefined : invalidFields
  }
}

/** Fixed text and field names of the format. Neither holds a value or a name from the file. */
export type FormatProblem = Readonly<{ text: string; invalidFields: readonly string[] }>

const MAX_FIELDS = 8
/** Each name that a refusal can show. An issue at any other path is not shown. */
export const SUBMISSION_FIELDS: ReadonlySet<string> = new Set([
  "schema",
  "artifact_kind",
  "answer",
  "case_id",
  "arm",
  "repeat_index",
  "artifact",
  ...["kind", "text", "commit", "bundle_digest", "build_script"].map((name) => `artifact.${name}`),
  "tool",
  ...["provenance", "name", "version", "model"].map((name) => `tool.${name}`),
  "execution",
  ...["provenance", "agent_count", "agent_hours", "cost", "started_at", "finished_at"].map(
    (name) => `execution.${name}`,
  ),
  "execution.cost.currency",
  "execution.cost.amount",
])

/** Tells what is wrong with a file that agrees with no submission format. */
export function submissionFormatProblem(json: unknown): FormatProblem {
  if (typeof json !== "object" || json === null || Array.isArray(json))
    return { text: "The file does not hold one JSON object.", invalidFields: [] }
  const schemas = [ExternalPairedSubmissionSchema, ExternalPairedSubmissionV2Schema]
  const schema = schemas.find(
    (item) => item.shape.schema.value === ("schema" in json ? json.schema : undefined),
  )
  if (schema === undefined)
    return {
      text: "The schema field does not name a submission format that this version of Goppi reads.",
      invalidFields: ["schema"],
    }
  return describeIssues(schema.safeParse(json).error?.issues ?? [])
}

function describeIssues(issues: readonly z.core.$ZodIssue[]): FormatProblem {
  const fields = new Set<string>()
  const places = new Set<string>()
  for (const issue of issues) {
    const path = issue.path.join(".")
    if (issue.code === "unrecognized_keys") {
      // The names of these keys come from the file. Only the object that holds them is named.
      if (path === "") places.add("the top level")
      else if (SUBMISSION_FIELDS.has(path)) places.add(path)
    } else if (issue.code === "custom" && path === "execution") fields.add("execution.finished_at")
    else if (SUBMISSION_FIELDS.has(path)) fields.add(path)
  }
  const text = [
    ...(fields.size === 0
      ? []
      : ["The listed fields are missing or have a value that the format does not permit."]),
    ...(fields.size > MAX_FIELDS ? [`The list shows only the first ${MAX_FIELDS} fields.`] : []),
    ...(places.size === 0
      ? []
      : [
          `The file has a field that the format does not define. Look in: ${[...places].join(", ")}.`,
        ]),
  ]
  return {
    text:
      text.length === 0 ? "The file does not agree with the submission format." : text.join(" "),
    invalidFields: [...fields].slice(0, MAX_FIELDS),
  }
}

export function formatError(problem: FormatProblem): ExternalPairedError {
  return new ExternalPairedError("EXTERNAL_PAIRED_SUBMISSION_FORMAT_INVALID", {
    remediation: `${problem.text} ${SLOT_USED}`,
    invalidFields: problem.invalidFields,
  })
}

/** The slot already holds a different record. A problem of the refused file is told too. */
export function usedSlotError(
  stored: "submitted" | "format_error",
  problem: FormatProblem | undefined,
): ExternalPairedError {
  const reason =
    stored === "submitted"
      ? "This slot already has a submission, and this file is not the same. Goppi keeps the first submission."
      : "This slot already has a format error from an earlier file, so you cannot submit it again."
  const use = `To use this file, ${problem === undefined ? "" : "correct it, then "}${NEW_ID}.`
  return new ExternalPairedError("IMMUTABLE_CONFLICT", {
    remediation: [
      `${reason} This command stored nothing.`,
      ...(problem === undefined ? [] : [`This file also has a format error. ${problem.text}`]),
      OTHER_SLOTS,
      use,
    ].join(" "),
    ...(problem === undefined ? {} : { invalidFields: problem.invalidFields }),
  })
}
