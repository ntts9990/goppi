import { privateDataAccessLine } from "../../contracts/private-data-access.js"
import {
  DocumentVersionError,
  type GoppiVersionRefusalCode,
} from "../../measurement/document-version.js"
import {
  type LocalExecutionCancellationCode,
  LocalExecutionCancellationError,
} from "../live-execution/cancellation.js"
import {
  type LocalAaPairSummary,
  serializeLocalAaPairSummary,
} from "../local-aa/backend-contracts.js"
import { executeLocalAaCommand, LocalAaCommandInputError } from "../local-aa/command.js"
import { LocalAaError, type LocalAaErrorCode } from "../local-aa/errors.js"

export type LocalAaHostResult =
  | Readonly<{
      status: "complete"
      summary: LocalAaPairSummary
      serialized: string
      /** The line about private data for a person. */
      privateDataAccess: string
    }>
  | Readonly<{
      status: "refused"
      code:
        | LocalAaErrorCode
        | LocalExecutionCancellationCode
        | GoppiVersionRefusalCode
        | "LOCAL_AA_COMMAND_FAILED"
      message?: string
      remediation?: string
    }>

/** The Local A/A host boundary: feature execution, serialization and sanitized refusal codes. */
export async function executeLocalAaForHost(input: {
  readonly projectRoot: string
  readonly args: readonly string[]
  readonly signal?: AbortSignal
  readonly hostInput: "valid" | "invalid"
}): Promise<LocalAaHostResult> {
  if (input.hostInput === "invalid") {
    return { status: "refused", code: "LOCAL_AA_INPUT_INVALID" }
  }
  try {
    const summary = await executeLocalAaCommand({
      projectRoot: input.projectRoot,
      args: input.args,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    return {
      status: "complete",
      summary,
      serialized: serializeLocalAaPairSummary(summary),
      privateDataAccess: privateDataAccessLine(summary.private_data_access, { command: "aa" }),
    }
  } catch (cause) {
    if (cause instanceof DocumentVersionError) {
      return {
        status: "refused",
        code: cause.code,
        message: cause.message,
        remediation: cause.remediation,
      }
    }
    // no-excuse-ok: catch — assembly returns only a stable code, never raw private error material.
    return {
      status: "refused",
      code:
        cause instanceof LocalAaError ||
        cause instanceof LocalAaCommandInputError ||
        cause instanceof LocalExecutionCancellationError
          ? cause.code
          : "LOCAL_AA_COMMAND_FAILED",
    }
  }
}
