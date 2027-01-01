import { createHash } from "node:crypto"
import { isAbsolute } from "node:path"
import { z } from "zod"

import { parseUtf8Json } from "../content-addressing/exact-utf8.js"
import { summarizeCostScore } from "../measurement/cost-score.js"
import { CostScoreRecordsError, parseCostScoreRecords } from "../measurement/cost-score-records.js"
import { readStableRegularFile } from "../project/file-descriptors.js"
import { renderCostScoreMarkdown } from "../report/cost-score-markdown.js"
import type { ApplicationCommandRequest } from "./command-contracts.js"
import { fieldPaths } from "./field-paths.js"
import type { LocalCommandOutcome } from "./local-command.js"

export const COST_SCORE_REPORT_SCHEMA = "goppi.cost_score_report.v1" as const

const RECORDS_MAX_BYTES = 8_388_608n
const RECORD_FORMAT = "https://github.com/ntts9990/goppi/blob/main/docs/COST_SCORE_REPORT.md"

const RECORDS_LIMIT_TEXT = `${RECORDS_MAX_BYTES.toLocaleString("en-US")} bytes`

/** Why the file cannot be read and what to do, by the code of the error. */
const UNREADABLE_FILE: Readonly<Record<string, string>> = {
  ENOENT: "There is no file at this path. Check the path.",
  ENOTDIR: "There is no file at this path. Check the path.",
  EACCES: "Goppi has no permission to read this file. Give your user read permission.",
  ELOOP: "The path is a symbolic link. Give the path of the file itself.",
  STABLE_FILE_INVALID: `The path is not a regular file, or the file has more than ${RECORDS_LIMIT_TEXT}. Give one file that is not larger.`,
  STABLE_FILE_CHANGED:
    "The file changed while Goppi read it. Run the command again when no program writes to it.",
}

/** The form of `goppi report` that reads one records file. It needs no project and no run. */
export function isCostScoreCommand({ command, args }: ApplicationCommandRequest): boolean {
  return command === "report" && args.includes("--cost-records")
}

/** Describes the recorded runs. It starts no run, writes no file and decides nothing. */
export async function executeCostScoreCommand(
  args: readonly string[],
): Promise<LocalCommandOutcome> {
  const [flag, path, ...rest] = args
  if (flag !== "--cost-records" || path === undefined || !isAbsolute(path) || rest.length > 0)
    return refused(
      "COST_SCORE_USAGE_INVALID",
      "Give one absolute path: goppi report --cost-records <absolute-records.json> --human",
    )
  let bytes: Buffer
  try {
    bytes = await readStableRegularFile(path, RECORDS_MAX_BYTES)
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : ""
    return refused(
      "COST_SCORE_FILE_UNREADABLE",
      UNREADABLE_FILE[code] ?? "Goppi could not read this file. Check the path and the disk.",
    )
  }
  let value: unknown
  try {
    value = parseUtf8Json(bytes)
  } catch {
    return refused(
      "COST_SCORE_FILE_UNREADABLE",
      `The file is not complete JSON in UTF-8. Make the file again. Record format: ${RECORD_FORMAT}`,
    )
  }
  try {
    const summary = summarizeCostScore(parseCostScoreRecords(value))
    const records = {
      file_sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    }
    return {
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      data: z.json().parse({
        schema: COST_SCORE_REPORT_SCHEMA,
        records,
        ...summary,
        markdown: renderCostScoreMarkdown(summary, records),
      }),
    }
  } catch (error) {
    if (!(error instanceof CostScoreRecordsError)) throw error
    return refused(
      error.code,
      `${error.rule} ${error.next} Record format: ${RECORD_FORMAT}`,
      fieldPaths(error.issues, "records"),
    )
  }
}

function refused(
  failure_code: string,
  remediation: string,
  invalid_fields?: readonly string[],
): LocalCommandOutcome {
  return {
    status: "refused",
    code: "COMMAND_INPUT_INVALID",
    exit_code: 3,
    data: z.json().parse({
      failure_code,
      ...(invalid_fields === undefined ? {} : { invalid_fields }),
      remediation,
    }),
  }
}
