import { basename } from "node:path"

import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema, type HardFailure, HardFailureSchema } from "../contracts/common.js"
import { classifyProcessResult, type ProcessResult } from "./process-executor.js"

const RECEIPT_DOMAIN = "goppi:normalized-process-receipt:v1"

export const NormalizedProcessReceiptSchema = z
  .object({
    schema: z.literal("goppi.normalized_process_receipt.v1"),
    commandDigest: DigestSchema,
    environmentNames: z.array(z.string()).readonly(),
    classification: z.enum(["success", "verifier", "infrastructure"]),
    hardFailures: z.array(HardFailureSchema).readonly(),
    resultKind: z.enum([
      "completed",
      "signaled",
      "timeout",
      "aborted",
      "output_limit",
      "input_limit",
      "stdin_error",
      "spawn_error",
      "invalid_request",
    ]),
    exitCode: z.number().int().nullable(),
    stdoutDigest: DigestSchema,
    stderrDigest: DigestSchema,
    contentDigest: DigestSchema,
  })
  .strict()
  .readonly()

export type NormalizedProcessReceipt = z.infer<typeof NormalizedProcessReceiptSchema>

export function normalizeProcessReceipt(
  input: Readonly<{
    readonly executable: string
    readonly argv: readonly string[]
    readonly environmentNames: readonly string[]
    readonly result: ProcessResult
    readonly hardFailures?: readonly HardFailure[]
  }>,
): NormalizedProcessReceipt {
  const payload = {
    schema: "goppi.normalized_process_receipt.v1",
    commandDigest: digest(
      "command-shape",
      canonicalJson({
        executable: normalizeExecutable(input.executable),
        arguments: input.argv.map(normalizeArgument),
      }),
    ),
    environmentNames: [...input.environmentNames].sort(),
    classification:
      input.hardFailures !== undefined && input.hardFailures.length > 0
        ? "infrastructure"
        : classifyProcessResult(input.result),
    hardFailures: [...(input.hardFailures ?? [])].sort(),
    resultKind: input.result.kind,
    exitCode: input.result.kind === "completed" ? input.result.exitCode : null,
    stdoutDigest: digest("stdout-shape", streamShape(input.result.stdout)),
    stderrDigest: digest("stderr-shape", streamShape(input.result.stderr)),
  } as const
  return { ...payload, contentDigest: digest("receipt", canonicalJson(payload)) }
}

const SAFE_EXECUTABLE = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/
const SAFE_OPTION = /^--?[a-zA-Z][a-zA-Z0-9-]{0,63}$/
const SECRET_SHAPED = /(?:api[_-]?key|token|secret|password|credential|private[_-]?key)/iu

function normalizeExecutable(executable: string): string {
  const name = basename(executable)
  return SAFE_EXECUTABLE.test(name) && !SECRET_SHAPED.test(name) ? name : "custom-executable"
}

function normalizeArgument(argument: string): string {
  return SAFE_OPTION.test(argument) && !SECRET_SHAPED.test(argument)
    ? `option:${argument}`
    : "value"
}

function streamShape(value: string): string {
  return value.length === 0 ? "empty" : "nonempty"
}

function digest(kind: string, value: string): string {
  return calculateLengthPrefixedSha256([RECEIPT_DOMAIN, kind, value])
}
