const NEW_RESULT_FILE =
  "Correct the file that your adapter writes, then run goppi external attach again."
const OWN_SLOT_RESULT =
  "Attach the result of the run that used the nonce of this slot's last reservation. Run goppi external show --import <alias> --include-slots --json to inspect the slots."
const REVIEW_AGAIN =
  "Write the review for the spec_digest that goppi external declare returned and name each object key once. Then run goppi external review again."
const KEEP_RECORDS =
  "Preserve the project directory. Do not edit its stored records. Run goppi external show --help."
const RECORDS_DISAGREE =
  "The stored gate records do not agree with the stored results. A record changed, or another version of Goppi made them. Preserve the project directory and do not edit it. Read this import with the version that made it, or give the spec a new import_alias and run goppi external declare again."
/** Every code has its own next step: a code without an entry does not compile in ExternalRunError. */
const REMEDIATION = {
  EXTERNAL_SPEC_INVALID:
    "Compare the private spec with docs/EXTERNAL_RUN.md and name each object key once. Then run goppi external declare again.",
  EXTERNAL_IMPORT_EXISTS_DIFFERENT:
    "Give the changed spec a new import_alias, then run goppi external declare again. Goppi does not replace a declaration.",
  EXTERNAL_IMPORT_NOT_FOUND:
    "Run goppi external list to see the stored aliases, or goppi external declare to create an import.",
  EXTERNAL_DECLARATION_INVALID:
    "Use the goppi external staged- commands for a staged import and the other commands for a single-stage import. Run goppi external show --import <alias> to see the shape.",
  EXTERNAL_STORE_INVALID:
    "Keep only import directories in .goppi/external. Move any other entry away, then run goppi external list again.",
  EXTERNAL_REVIEW_REQUIRED:
    "A person must inspect the private spec outside the agent transcript. Then run goppi external review --help.",
  EXTERNAL_REVIEW_INVALID: REVIEW_AGAIN,
  EXTERNAL_REVIEW_DECLARATION_MISMATCH: REVIEW_AGAIN,
  EXTERNAL_REVIEW_ALREADY_RECORDED:
    "Keep the stored review. Declare a new import with goppi external declare for another review.",
  EXTERNAL_SLOT_INVALID:
    "Use a case, arm and zero-based repeat that the spec plans, then run the goppi external command again.",
  EXTERNAL_RETRY_REASON_UNEXPECTED:
    "Omit --retry-reason from the first goppi external reserve of a slot.",
  EXTERNAL_RETRY_REASON_REQUIRED:
    "Add --retry-reason runner_crashed or --retry-reason environment_unavailable to goppi external reserve.",
  EXTERNAL_RETRY_LIMIT:
    "The spec allows no more reservations for this slot. Use its last nonce, or run goppi external grade --close-unattached.",
  EXTERNAL_RESERVATION_REQUIRED:
    "Run goppi external reserve for this slot, then run your agent with the new nonce.",
  EXTERNAL_SLOT_ALREADY_ATTACHED:
    "Goppi does not replace an attached result. Run goppi external show --import <alias> --include-slots --json to inspect it.",
  EXTERNAL_IMPORT_CHANGED:
    "Another command wrote to this import first, and Goppi did not store this one. Run goppi external show --import <alias> --include-slots --json, then run the refused command again if its slot still needs it.",
  EXTERNAL_IMPORT_CLOSED:
    "Goppi does not change a closed import. Run goppi external show --import <alias> --json to read it.",
  EXTERNAL_FILE_PATH_INVALID:
    "Pass an existing file as result=<absolute-path> without a symbolic link, then run goppi external attach again.",
  EXTERNAL_FILE_UNSAFE:
    "Use one regular file of at most 1 MiB with mode 0600 and no hard link, then run goppi external attach again.",
  EXTERNAL_FILE_CHANGED: "Wait until the file is complete, then run goppi external attach again.",
  EXTERNAL_FILE_INVALID:
    "Write one UTF-8 JSON value without repeated object keys, then run goppi external attach again.",
  EXTERNAL_SECRET_DETECTED: `Remove the credential. ${NEW_RESULT_FILE}`,
  EXTERNAL_FORBIDDEN_FIELD: `Remove the declared forbidden field. ${NEW_RESULT_FILE}`,
  EXTERNAL_FORBIDDEN_POINTER_UNREADABLE: `The file has an array where a declared forbidden pointer has no array index, so Goppi cannot check that field. Write an object there, or declare a new import whose forbidden pointer names an array item. ${NEW_RESULT_FILE}`,
  EXTERNAL_NONCE_MISSING: OWN_SLOT_RESULT,
  EXTERNAL_NONCE_MISMATCH: OWN_SLOT_RESULT,
  EXTERNAL_CONDITION_MISMATCH:
    "Attach a result whose treatment value names this arm. A commit abbreviation must have at least seven characters and match one arm only. Run goppi external attach --help.",
  EXTERNAL_CONDITION_INVALID: `Write the fixed condition as text of at most 1 KiB. ${NEW_RESULT_FILE}`,
  EXTERNAL_ANSWER_INVALID: `Write the answer as valid Unicode text at the declared pointer. ${NEW_RESULT_FILE}`,
  EXTERNAL_RUN_ID_INVALID:
    "Use letters, digits, dots, underscores and hyphens in --external-run-id, then run goppi external attach again.",
  EXTERNAL_STAGE_CLOSED:
    "Goppi does not change a closed stage. Run goppi external staged-gate --import <alias> --stage <stage>.",
  EXTERNAL_STAGE_GATE_REQUIRED:
    "A stage opens only after the earlier stage's gate is screened. Run goppi external staged-show --import <alias> to read the gates.",
  EXTERNAL_STAGE_INCOMPLETE:
    "Run goppi external staged-grade for this stage, or add --close-unattached to record unfilled slots as missing.",
  EXTERNAL_EXPORT_INCOMPLETE:
    "Run goppi external grade, or add --close-unattached to record unfilled slots as missing. A staged import also needs goppi external staged-gate for each stage that opened.",
  EXTERNAL_OUTPUT_INVALID:
    "Choose a new absolute directory outside the project under an existing parent, then run the goppi external export again.",
  EXTERNAL_STAGE_INVALID: "Use the stage same_batch, held_in or held_out.",
  EXTERNAL_STAGE_EVIDENCE_INVALID: RECORDS_DISAGREE,
  EXTERNAL_STAGE_GATE_INVALID: RECORDS_DISAGREE,
  EXTERNAL_JOURNAL_TEMPORARY_FILE:
    "A command is writing to this import, or a command stopped before its end and left a temporary file. Wait until no other goppi external command runs, then try again. If Goppi refuses again, delete only the files in .goppi/external/<alias>/events/ whose names start with a dot and end in .tmp. Goppi does not delete them. Then run goppi external show --import <alias> --include-slots --json to see if the stopped command stored its result.",
  EXTERNAL_JOURNAL_INVALID: KEEP_RECORDS,
  EXTERNAL_JOURNAL_LIMIT: KEEP_RECORDS,
  EXTERNAL_RECORD_INVALID: KEEP_RECORDS,
  EXTERNAL_STORE_LIMIT:
    "Goppi lists at most 1000 imports in one project. Use a new project directory for more imports. Do not edit the stored records.",
} as const satisfies Readonly<Record<`EXTERNAL_${string}`, string>>
export type ExternalRunErrorCode = keyof typeof REMEDIATION

export class ExternalRunError extends Error {
  readonly name = "ExternalRunError"
  constructor(
    readonly code: ExternalRunErrorCode,
    readonly incomplete = false,
  ) {
    super(code)
  }
}

/**
 * One fixed next step for a refusal. It repeats no argument, path or stored text. A staged command
 * names the staged form of the next command; show keeps its name, since it reads both shapes.
 */
export function externalRemediation(code: ExternalRunErrorCode, staged: boolean): string {
  const step = REMEDIATION[code]
  return staged
    ? step.replace(
        /goppi external (?=(?:declare|review|reserve|attach|grade)\b)/gu,
        "goppi external staged-",
      )
    : step
}
