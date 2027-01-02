import type { z } from "zod"
import {
  readStableDirectory,
  StableDirectoryReadError,
} from "../project/stable-directory-reader.js"
import {
  isSupportedPairedExchangeSchemaBytes,
  isSupportedPairedExchangeSchemaBytesV2,
  isSupportedPairedExchangeSchemaBytesV3,
  PAIRED_ALL_FILES,
  PAIRED_EXECUTION_SCHEMA,
  PAIRED_EXECUTION_SCHEMA_V2,
  PAIRED_EXECUTION_SCHEMA_V3,
  PAIRED_EXECUTION_SCHEMA_V4,
  PAIRED_MANIFEST_SCHEMA,
  PAIRED_MAX_EXECUTION_BYTES,
  PAIRED_MAX_MANIFEST_BYTES,
  PAIRED_MAX_OUTPUT_BYTES,
  PAIRED_MAX_ROWS,
  PAIRED_MAX_SCHEMA_BYTES,
  PAIRED_RESULT_FILES,
  type PairedExchangeBytes,
  PairedRunExchangeExecutionSchema,
  PairedRunExchangeExecutionV2Schema,
  PairedRunExchangeExecutionV3Schema,
  PairedRunExchangeExecutionV4Schema,
  PairedRunExchangeManifestSchema,
  PairedRunExchangeRowSchema,
  PairedRunExchangeRowV2Schema,
  PairedRunExchangeRowV3Schema,
  pairedComparisonResultBytes,
  validatePairedExchangeClosure,
  validatePairedExchangeClosureV2,
  validatePairedExchangeClosureV3,
  validatePairedExchangeClosureV4,
} from "./paired-run-exchange.js"

const DEFAULT_READ_MS = 30_000
/** For an exchange of any kind: without its exact file set, Goppi cannot tell which kind it is. */
const INPUT_INVALID_REMEDIATION =
  "Goppi could not read the directory as one complete exchange, so it verified nothing. The path is wrong, or a file is missing, added, not readable, a link, or changed while Goppi read it. Some systems add a file such as .DS_Store. Give the absolute path of the exchange directory. Copy the complete exchange directory again without a change. If Goppi refuses it again, export it again in the source project to a new output directory."
export class PairedRunVerifyError extends Error {
  readonly name = "PairedRunVerifyError"
  constructor(
    readonly code:
      | "PAIRED_VERIFY_INPUT_INVALID"
      | "PAIRED_VERIFY_LIMIT_EXCEEDED"
      | "PAIRED_VERIFY_EXCHANGE_INVALID",
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
  get remediation(): string | undefined {
    return this.code === "PAIRED_VERIFY_INPUT_INVALID" ? INPUT_INVALID_REMEDIATION : undefined
  }
}

export async function readPairedRunExchange(
  input: Readonly<{
    inputRoot: string
    resultExchange?: boolean
    maxBytes?: number
    maxReadMs?: number
    maxRows?: number
  }>,
  injected: Readonly<{
    afterRead?: (name: (typeof PAIRED_RESULT_FILES)[number]) => void | Promise<void>
  }> = {},
) {
  const maxBytes = limit(input.maxBytes, PAIRED_MAX_OUTPUT_BYTES)
  const maxReadMs = limit(input.maxReadMs, DEFAULT_READ_MS)
  const maxRows = limit(input.maxRows, PAIRED_MAX_ROWS)
  try {
    const read = await readStableDirectory(
      {
        root: input.inputRoot,
        files: (input.resultExchange ? PAIRED_RESULT_FILES : PAIRED_ALL_FILES).map((name) => ({
          name,
          maxBytes: fileLimit(name),
        })),
        maxBytes,
        maxReadMs,
      },
      injected,
    )
    const { bytes, assertWithinDeadline } = read
    assertWithinDeadline()
    const manifestValue = parseJson(bytes["manifest.json"])
    const executionValue = parseJson(bytes["execution.json"])
    const executionSchema = schemaId(executionValue)
    if (input.resultExchange) {
      if (executionSchema !== PAIRED_EXECUTION_SCHEMA_V4)
        throw new PairedRunVerifyError("PAIRED_VERIFY_EXCHANGE_INVALID")
      const rows = parseRows(
        bytes["rows.jsonl"],
        maxRows,
        assertWithinDeadline,
        PairedRunExchangeRowV3Schema,
      )
      const execution = PairedRunExchangeExecutionV4Schema.parse(executionValue)
      const manifest = PairedRunExchangeManifestSchema.parse(manifestValue)
      validatePairedExchangeClosureV4({ rows, execution, manifest, bytes })
      if (!pairedComparisonResultBytes(execution, rows).equals(bytes["result.json"]))
        throw new PairedRunVerifyError("PAIRED_VERIFY_EXCHANGE_INVALID")
      return {
        format: "v4" as const,
        rows,
        execution,
        manifest,
        bytes,
        totalBytes: Object.values(bytes).reduce((sum, file) => sum + file.byteLength, 0),
        privateDefaultsMatch: read.privateDefaultsMatch,
        assertUnchanged: read.assertUnchanged,
        assertWithinDeadline,
      }
    }
    // The exact installed contract is chosen from both schema IDs and the schema.json bytes.
    const schemaBytesSupported =
      executionSchema === PAIRED_EXECUTION_SCHEMA
        ? isSupportedPairedExchangeSchemaBytes(bytes["schema.json"])
        : executionSchema === PAIRED_EXECUTION_SCHEMA_V2
          ? isSupportedPairedExchangeSchemaBytesV2(bytes["schema.json"])
          : executionSchema === PAIRED_EXECUTION_SCHEMA_V3 &&
            isSupportedPairedExchangeSchemaBytesV3(bytes["schema.json"])
    if (schemaId(manifestValue) !== PAIRED_MANIFEST_SCHEMA || !schemaBytesSupported)
      throw new PairedRunVerifyError("PAIRED_VERIFY_EXCHANGE_INVALID")
    const closureBytes = bytes as PairedExchangeBytes
    const common = {
      bytes: closureBytes,
      totalBytes: Object.values(closureBytes).reduce((sum, value) => sum + value.byteLength, 0),
      privateDefaultsMatch: read.privateDefaultsMatch,
      assertUnchanged: read.assertUnchanged,
      assertWithinDeadline,
    }
    // Every format keeps v1's refusal precedence: rows, then execution, then manifest.
    if (executionSchema === PAIRED_EXECUTION_SCHEMA_V3) {
      const rows = parseRows(
        bytes["rows.jsonl"],
        maxRows,
        assertWithinDeadline,
        PairedRunExchangeRowV2Schema,
      )
      assertWithinDeadline()
      const execution = PairedRunExchangeExecutionV3Schema.parse(executionValue)
      const manifest = PairedRunExchangeManifestSchema.parse(manifestValue)
      validatePairedExchangeClosureV3({ rows, execution, manifest, bytes: closureBytes })
      return { format: "v3" as const, rows, execution, manifest, ...common }
    }
    if (executionSchema === PAIRED_EXECUTION_SCHEMA_V2) {
      const rows = parseRows(
        bytes["rows.jsonl"],
        maxRows,
        assertWithinDeadline,
        PairedRunExchangeRowV2Schema,
      )
      assertWithinDeadline()
      const execution = PairedRunExchangeExecutionV2Schema.parse(executionValue)
      const manifest = PairedRunExchangeManifestSchema.parse(manifestValue)
      validatePairedExchangeClosureV2({ rows, execution, manifest, bytes: closureBytes })
      return { format: "v2" as const, rows, execution, manifest, ...common }
    }
    const rows = parseRows(
      bytes["rows.jsonl"],
      maxRows,
      assertWithinDeadline,
      PairedRunExchangeRowSchema,
    )
    assertWithinDeadline()
    const execution = PairedRunExchangeExecutionSchema.parse(executionValue)
    const manifest = PairedRunExchangeManifestSchema.parse(manifestValue)
    validatePairedExchangeClosure({ rows, execution, manifest, bytes: closureBytes })
    return { format: "v1" as const, rows, execution, manifest, ...common }
  } catch (cause) {
    if (cause instanceof PairedRunVerifyError) throw cause
    if (cause instanceof StableDirectoryReadError)
      throw new PairedRunVerifyError(
        cause.code === "LIMIT_EXCEEDED"
          ? "PAIRED_VERIFY_LIMIT_EXCEEDED"
          : "PAIRED_VERIFY_INPUT_INVALID",
        { cause },
      )
    if (isLimit(cause)) throw new PairedRunVerifyError("PAIRED_VERIFY_LIMIT_EXCEEDED", { cause })
    throw new PairedRunVerifyError("PAIRED_VERIFY_EXCHANGE_INVALID", { cause })
  }
}

function schemaId(value: unknown): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, "schema") : undefined
}

function parseRows<Row extends z.ZodType>(
  bytes: Buffer,
  maxRows: number,
  assertWithinDeadline: () => void,
  rowSchema: Row,
): z.infer<Row>[] {
  if (bytes.byteLength === 0) return []
  if (bytes[bytes.length - 1] !== 0x0a)
    throw new PairedRunVerifyError("PAIRED_VERIFY_EXCHANGE_INVALID")
  let lineCount = 0
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== 0x0a) continue
    if (index === 0 || bytes[index - 1] === 0x0a)
      throw new PairedRunVerifyError("PAIRED_VERIFY_EXCHANGE_INVALID")
    lineCount += 1
    if (lineCount > maxRows) throw new PairedRunVerifyError("PAIRED_VERIFY_LIMIT_EXCEEDED")
  }
  const text = bytes.toString("utf8")
  const lines = text.slice(0, -1).split("\n")
  if (lines.length !== lineCount) throw new PairedRunVerifyError("PAIRED_VERIFY_EXCHANGE_INVALID")
  return lines.map((line) => {
    assertWithinDeadline()
    if (line.length === 0) throw new PairedRunVerifyError("PAIRED_VERIFY_EXCHANGE_INVALID")
    return rowSchema.parse(JSON.parse(line))
  })
}

function parseJson(bytes: Buffer): unknown {
  return JSON.parse(bytes.toString("utf8"))
}

function fileLimit(name: (typeof PAIRED_RESULT_FILES)[number]): number {
  switch (name) {
    case "result.json":
    case "execution.json":
      return PAIRED_MAX_EXECUTION_BYTES
    case "schema.json":
      return PAIRED_MAX_SCHEMA_BYTES
    case "manifest.json":
      return PAIRED_MAX_MANIFEST_BYTES
    case "rows.jsonl":
      return PAIRED_MAX_OUTPUT_BYTES
  }
}

function limit(value: number | undefined, maximum: number): number {
  if (value === undefined) return maximum
  if (!Number.isInteger(value) || value <= 0 || value > maximum)
    throw new PairedRunVerifyError("PAIRED_VERIFY_LIMIT_EXCEEDED")
  return value
}

function isLimit(cause: unknown): boolean {
  return cause instanceof RangeError || (cause instanceof Error && cause.message.includes("LIMIT"))
}
