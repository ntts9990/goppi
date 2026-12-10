import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { RelativeProjectPathSchema } from "./relative-project-path.js"
import { isSupportedTaskWorldPath } from "./task-world-path.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
const GitOid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)
const FileState = z
  .object({
    mode: z.enum(["100644", "100755"]),
    sha256: Digest,
    size_bytes: z
      .number()
      .int()
      .min(0)
      .max(8 * 1024 * 1024),
  })
  .strict()
const FileChange = z
  .object({
    path: RelativeProjectPathSchema,
    operation: z.enum(["add", "modify", "delete"]),
    before: FileState.optional(),
    after: FileState.optional(),
  })
  .strict()

/** Exact v1 output shape; verification does not change the existing delta producer. */
export const TaskWorldDeltaReceiptSchema = z
  .object({
    schema: z.literal("goppi.task_world_delta.v1"),
    workspace_path: z.string().min(1).max(4_096),
    base_commit: GitOid,
    base_tree_oid: GitOid,
    agent_draft_digest: Digest,
    exposure_digest: Digest,
    base_file_count: z.number().int().min(0).max(5_000),
    observed_file_count: z.number().int().min(0).max(5_000),
    observed_byte_count: z
      .number()
      .int()
      .min(0)
      .max(64 * 1024 * 1024),
    changes: z.array(FileChange).max(10_000),
    status: z.enum(["no_changes_observed", "unattributed_workspace_delta"]),
    observation: z.literal("read_only_workspace_scan"),
    workspace_origin: z.literal("not_established"),
    workspace_quiescence: z.literal("not_attested"),
    producer_identity: z.literal("not_established"),
    agent_execution: z.literal("not_observed"),
    test_execution: z.literal("not_observed"),
    reference_isolation: z.literal("not_established"),
    content_digest: Digest,
  })
  .strict()
  .readonly()

export type TaskWorldDeltaReceipt = z.infer<typeof TaskWorldDeltaReceiptSchema>

type BaseFile = Readonly<{
  path: string
  mode: "100644" | "100755"
  sha256: string
  size_bytes: number
}>

/** Verifies persisted delta structure and its content digest without rereading the workspace. */
export function verifyTaskWorldDeltaReceipt(input: unknown): TaskWorldDeltaReceipt {
  const receipt = TaskWorldDeltaReceiptSchema.parse(input)
  for (let index = 0; index < receipt.changes.length; index += 1) {
    const change = receipt.changes[index]
    const previous = receipt.changes[index - 1]
    if (
      change === undefined ||
      !isSupportedTaskWorldPath(change.path) ||
      (previous !== undefined && previous.path >= change.path) ||
      (change.operation === "add" && (change.before !== undefined || change.after === undefined)) ||
      (change.operation === "delete" &&
        (change.before === undefined || change.after !== undefined)) ||
      (change.operation === "modify" && (change.before === undefined || change.after === undefined))
    )
      throw new TypeError("TASK_WORLD_DELTA_INVALID")
  }
  if (
    (receipt.changes.length === 0 && receipt.status !== "no_changes_observed") ||
    (receipt.changes.length > 0 && receipt.status !== "unattributed_workspace_delta")
  )
    throw new TypeError("TASK_WORLD_DELTA_INVALID")
  const { content_digest: actual, ...payload } = receipt
  const expected = calculateLengthPrefixedSha256([
    "goppi:task-world-delta:v1",
    canonicalJson(payload),
  ])
  if (actual !== expected) throw new TypeError("TASK_WORLD_DELTA_DIGEST_MISMATCH")
  return receipt
}

/** Reconciles a stored delta with the immutable base inventory in a Docker v3 reservation. */
export function verifyTaskWorldDeltaAgainstBaseFiles(
  input: unknown,
  baseFiles: readonly BaseFile[],
): TaskWorldDeltaReceipt {
  const receipt = verifyTaskWorldDeltaReceipt(input)
  const base = new Map(baseFiles.map((file) => [file.path, file]))
  if (base.size !== baseFiles.length || receipt.base_file_count !== baseFiles.length)
    throw new TypeError("TASK_WORLD_DELTA_BASE_BINDING_INVALID")
  let expectedFiles = baseFiles.length
  let expectedBytes = baseFiles.reduce((sum, file) => sum + file.size_bytes, 0)
  for (const change of receipt.changes) {
    const original = base.get(change.path)
    if (change.operation === "add") {
      if (original !== undefined || change.after === undefined)
        throw new TypeError("TASK_WORLD_DELTA_BASE_BINDING_INVALID")
      expectedFiles += 1
      expectedBytes += change.after.size_bytes
    } else {
      if (
        original === undefined ||
        change.before?.mode !== original.mode ||
        change.before.sha256 !== original.sha256 ||
        change.before.size_bytes !== original.size_bytes
      )
        throw new TypeError("TASK_WORLD_DELTA_BASE_BINDING_INVALID")
      if (change.operation === "delete") {
        expectedFiles -= 1
        expectedBytes -= original.size_bytes
      } else {
        if (
          change.after === undefined ||
          (change.after.mode === original.mode &&
            change.after.sha256 === original.sha256 &&
            change.after.size_bytes === original.size_bytes)
        )
          throw new TypeError("TASK_WORLD_DELTA_BASE_BINDING_INVALID")
        expectedBytes += change.after.size_bytes - original.size_bytes
      }
    }
  }
  if (
    receipt.observed_file_count !== expectedFiles ||
    receipt.observed_byte_count !== expectedBytes
  )
    throw new TypeError("TASK_WORLD_DELTA_BASE_BINDING_INVALID")
  return receipt
}
