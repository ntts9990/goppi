import type { z } from "zod"

import {
  ExternalPairedSubmissionSchema,
  ExternalPairedSubmissionV2Schema,
} from "../../contracts/external-paired-submission.js"
import { REPO_HEAD_BUNDLE_MAX_BYTES } from "./repo-head-contract.js"

const NEW_ID = "seal the plan again with a new ID and submit all answers there"
export const NOTHING_STORED =
  "This command stored nothing. If the slot was empty, it is still open."
const OTHER_SLOTS =
  "You can still submit to the empty slots. Do this before you run paired-grade, because it closes every empty slot."
const BEFORE_GRADE =
  "If the assessment still has empty slots that you want to use, submit to them before you run paired-grade, because it closes every empty slot."
export const SLOT_USED = `Goppi recorded a format error for this slot, and paired-grade counts it with no value. You cannot submit this slot again. ${OTHER_SLOTS} To use this result, correct the file, then ${NEW_ID}.`

export const NOT_GRADED =
  "Nothing was graded, and no report was written. Run paired-grade again after the correction."

/**
 * What a person can do after each refusal of an external paired assessment. A code without an entry
 * does not compile in ExternalPairedError, and tests/quality/external-paired-refusals.node.mjs finds
 * a code that is used in another way. Text here is fixed: it holds nothing from a submission.
 */
export const EXTERNAL_PAIRED_REMEDIATIONS = {
  EXTERNAL_PAIRED_SUBMISSION_FORMAT_INVALID: `The file does not agree with the submission format. ${SLOT_USED}`,
  EXTERNAL_PAIRED_SUBMISSION_SLOT_MISMATCH: `The file is for a different slot: the listed fields do not agree with --case, --arm, or --repeat. ${NOTHING_STORED} Correct the options or the file, then submit again.`,
  EXTERNAL_PAIRED_ARTIFACT_KIND_MISMATCH: `The file holds an artifact of a kind that this case does not take. ${NOTHING_STORED} Submit a file of the kind that the case takes.`,
  EXTERNAL_PAIRED_BUNDLE_REQUIRED: `A repo_head artifact needs its bundle file. Add --bundle <project-relative-private.bundle>. ${NOTHING_STORED}`,
  EXTERNAL_PAIRED_BUNDLE_UNEXPECTED: `Only a repo_head artifact has a bundle file. Remove --bundle. ${NOTHING_STORED}`,
  EXTERNAL_PAIRED_BUNDLE_UNREADABLE: `Goppi could not read the bundle file. Give a project-relative path to a regular file that has one name and mode 0600. For example: install -m 600 <bundle> <project>/submission.bundle. ${NOTHING_STORED}`,
  EXTERNAL_PAIRED_BUNDLE_TOO_LARGE: `The bundle file is larger than ${REPO_HEAD_BUNDLE_MAX_BYTES} bytes. A bundle holds the full history of HEAD. Make a commit of the same tree that has no parent, and make the bundle from that commit. ${NOTHING_STORED}`,
  EXTERNAL_PAIRED_BUNDLE_DIGEST_MISMATCH: `The SHA-256 of the bundle file is not the bundle_digest of the submission. Goppi did not open the bundle. Use the bundle that the submission names, or correct bundle_digest with: shasum -a 256 <bundle>. ${NOTHING_STORED}`,
  EXTERNAL_PAIRED_BUNDLE_INVALID: `Goppi could not take the commit from the bundle. Goppi ran nothing from the bundle. ${NOTHING_STORED} Make the bundle again, then submit again.`,
  EXTERNAL_PAIRED_BUNDLE_READ_UNAVAILABLE: `This computer could not read the bundle. ${NOTHING_STORED} Correct the computer, then submit again.`,
  EXTERNAL_PAIRED_REPO_HEAD_REFUSED: `Goppi refused the files of the commit. Goppi ran nothing. ${SLOT_USED}`,
  EXTERNAL_PAIRED_CONTROL_SUBMISSION_INVALID:
    "Goppi refused the files of a control_submission. Nothing was sealed. Correct the plan file and seal it again.",
  EXTERNAL_PAIRED_GIT_UNAVAILABLE: `Goppi found no Git that it can use to read the submitted bundles. ${NOT_GRADED}`,
  EXTERNAL_PAIRED_DOCKER_UNAVAILABLE: `A repo_head case needs Docker, and Goppi could not use it. ${NOT_GRADED}`,
  EXTERNAL_PAIRED_IMAGE_UNAVAILABLE: `Docker does not have the sealed image of a repo_head case. Goppi never pulls an image. ${NOT_GRADED}`,
  EXTERNAL_PAIRED_GRADING_STOPPED:
    "The grading was stopped before its end, and no report was written. Run paired-grade again. It grades each submitted slot again, and it builds each submitted repository again.",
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
  // The refusal of `goppi run verify-paired` for an exchange that `goppi external` wrote.
  EXTERNAL_PAIRED_EXCHANGE_INVALID:
    "A file of the exchange is missing, added, or changed, or does not agree with the others. Do not use its results. Copy the complete exchange directory again without a change. If Goppi refuses it again, run goppi external export-paired in the source project with a new output directory.",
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
