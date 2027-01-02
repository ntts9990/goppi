import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { exactUtf8 } from "../content-addressing/exact-utf8.js"
import { hasDuplicateJsonKey } from "../contracts/strict-json-text.js"
import {
  COMMON_PAIRED_REASONS_RESULT_SCHEMA,
  type CommonPairedInput,
  CommonPairedInputError,
  calculateCommonPaired,
} from "../measurement/common-paired.js"
import { verifyPairedRunExchange } from "./paired-run-handoff.js"
import type { readPairedRunExchange } from "./paired-run-verify.js"
import { parseRequiredOptions } from "./required-options.js"

const INPUT_MAX_BYTES = 8_388_608
const POLICY_MAX_BYTES = 33_554_432
const MAX_JSON_DEPTH = 16
const REPORT_SCHEMA = "goppi_eosa.paired_binary_common_report.v1"
/** The wrapper of a result with two or more reasons. */
const REASONS_REPORT_SCHEMA = "goppi_eosa.paired_binary_common_report.v3"
const LIMITATIONS = [
  "source_authentication_not_independently_verified",
  "independence_not_verified",
  "resampling_declaration_not_verified",
  "statistical_result_advisory",
] as const

type VerifiedRead = Awaited<ReturnType<typeof readPairedRunExchange>>

export async function executeCommonPairedCommand(args: readonly string[]) {
  const direct = args.includes("--input")
  const options = parseRequiredOptions(
    args,
    direct ? ["--input", "--policy"] : ["--exchange", "--stage", "--split", "--policy"],
    "run",
  )
  const policyPath = options.get("--policy")
  if (policyPath === undefined || !isAbsolute(policyPath)) throw new CommonPairedInputError()
  const policyFile = await readBoundedJson(policyPath, POLICY_MAX_BYTES)
  let input: unknown
  let source: {
    kind: "operator_supplied" | "verified_goppi_exchange"
    identity: string
    identity_scope: "input_file_bytes" | "paired_manifest_content"
    portable_content_verified: boolean
    authentication: "not_independently_verified"
  }
  if (direct) {
    const path = options.get("--input")
    if (path === undefined || !isAbsolute(path)) throw new CommonPairedInputError()
    const file = await readBoundedJson(path, INPUT_MAX_BYTES)
    input = file.value
    source = {
      kind: "operator_supplied",
      identity: file.sha256,
      identity_scope: "input_file_bytes",
      portable_content_verified: false,
      authentication: "not_independently_verified",
    }
  } else {
    const path = options.get("--exchange")
    const stage = options.get("--stage")
    const split = options.get("--split")
    if (path === undefined || !isAbsolute(path) || stage === undefined || split === undefined)
      throw new CommonPairedInputError()
    let captured: VerifiedRead | undefined
    const verified = await verifyPairedRunExchange(
      { inputRoot: path },
      {
        onVerified: (read) => {
          captured = read
        },
      },
    )
    if (
      verified.format === "v1" ||
      verified.layout !== "paired_trajectory_handoff" ||
      captured === undefined ||
      captured.format === "v1" ||
      captured.format === "v4"
    )
      throw new CommonPairedInputError()
    input = projectExchange(captured, stage, split)
    source = {
      kind: "verified_goppi_exchange",
      identity: verified.manifest_digest,
      identity_scope: "paired_manifest_content",
      portable_content_verified: true,
      authentication: "not_independently_verified",
    }
  }
  const result = calculateCommonPaired(input, policyFile.value)
  return {
    schema:
      result.schema === COMMON_PAIRED_REASONS_RESULT_SCHEMA ? REASONS_REPORT_SCHEMA : REPORT_SCHEMA,
    source,
    policy: { file_sha256: policyFile.sha256 },
    selection: { stage: result.stage, split: result.split, primary_repeat_index: 0 },
    limitations: LIMITATIONS,
    result,
  }
}

function projectExchange(
  read: Extract<VerifiedRead, { format: "v2" | "v3" }>,
  stage: string,
  split: string,
): CommonPairedInput {
  const selected = read.execution.stages.find((item) => item.stage === stage)
  if (
    selected?.execution_status !== "evaluated" ||
    selected.split !== split ||
    selected.primary_inference_repeat_index !== 0
  )
    throw new CommonPairedInputError()
  const cases = new Map<
    string,
    {
      baseline?: CommonPairedInput["cases"][number]["baseline"]
      candidate?: CommonPairedInput["cases"][number]["candidate"]
    }
  >()
  let additional = 0
  for (const row of read.rows) {
    if (row.stage !== stage) continue
    if (row.repeat_index !== 0) {
      additional += 1
      continue
    }
    if (row.split !== split || !row.primary_inference) throw new CommonPairedInputError()
    const pair = cases.get(row.case_id) ?? {}
    if (pair[row.arm] !== undefined) throw new CommonPairedInputError()
    pair[row.arm] = projectArm(row.result)
    cases.set(row.case_id, pair)
  }
  if (cases.size !== selected.planned_case_count) throw new CommonPairedInputError()
  return {
    schema: "goppi_eosa.paired_binary_common_input.v1",
    stage: selected.stage,
    split: selected.split,
    primary_repeat_index: 0,
    additional_repeat_slots_excluded: additional,
    cases: [...cases].map(([case_id, pair]) => {
      if (pair.baseline === undefined || pair.candidate === undefined)
        throw new CommonPairedInputError()
      return { case_id, baseline: pair.baseline, candidate: pair.candidate }
    }),
  }
}

function projectArm(
  result: Extract<VerifiedRead, { format: "v2" | "v3" }>["rows"][number]["result"],
): CommonPairedInput["cases"][number]["baseline"] {
  if (result.status === "observed") {
    if (result.value_kind !== "binary") throw new CommonPairedInputError()
    return { status: "observed", value: result.verifier_value ? 1 : 0 }
  }
  if (result.status === "endpoint_failure")
    return { status: "endpoint_failure", reason: result.reason }
  return { status: "missing", reason: result.reason }
}

async function readBoundedJson(path: string, maximum: number) {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const before = await handle.stat()
    if (!before.isFile() || before.size > maximum) throw new CommonPairedInputError()
    const chunks: Buffer[] = []
    let total = 0
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(65_536, maximum - total + 1))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > maximum) throw new CommonPairedInputError()
      chunks.push(chunk.subarray(0, bytesRead))
    }
    const after = await handle.stat()
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs
    )
      throw new CommonPairedInputError()
    const bytes = Buffer.concat(chunks, total)
    const text = exactUtf8(bytes)
    if (text === null || !withinJsonDepth(text)) throw new CommonPairedInputError()
    const value: unknown = JSON.parse(text)
    if (hasDuplicateJsonKey(text)) throw new CommonPairedInputError()
    return {
      value,
      sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    }
  } catch {
    throw new CommonPairedInputError()
  } finally {
    await handle?.close()
  }
}

function withinJsonDepth(text: string): boolean {
  let depth = -1
  let quoted = false
  let escaped = false
  for (const char of text) {
    if (quoted) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') quoted = false
    } else if (char === '"') {
      quoted = true
    } else if (char === "{" || char === "[") {
      depth += 1
      if (depth > MAX_JSON_DEPTH) return false
    } else if (char === "}" || char === "]") {
      depth -= 1
    }
  }
  return true
}
