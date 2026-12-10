import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
const GitOid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)
const ReceiptObjectSchema = z
  .object({
    schema: z.literal("goppi.task_world_candidate_workspace_receipt.v1"),
    workspace_path: z.string().min(1).max(4_096),
    source_base_commit: GitOid,
    source_base_tree_oid: GitOid,
    scope_digest: Digest,
    exposure_digest: Digest,
    derived_tree_oid: GitOid,
    file_count: z.number().int().min(1).max(5_000),
    byte_count: z
      .number()
      .int()
      .min(0)
      .max(64 * 1024 * 1024),
    workspace_type: z.literal("selected_base_tree"),
    reference_fix_object: z.literal("absent"),
    source_remote: z.literal("none"),
    content_review: z.literal("required"),
    answer_leakage_review: z.literal("not_performed"),
    host_filesystem_scope: z.literal("not_assessed"),
    candidate_access: z.literal("not_authorized"),
    agent_execution: z.literal("not_started"),
    content_digest: Digest,
    workspace_binding_digest: Digest,
  })
  .strict()

export const TaskWorldCandidateWorkspaceReceiptSchema = ReceiptObjectSchema.readonly()
const PayloadSchema = ReceiptObjectSchema.omit({
  content_digest: true,
  workspace_binding_digest: true,
})
export type TaskWorldCandidateWorkspaceReceipt = z.infer<
  typeof TaskWorldCandidateWorkspaceReceiptSchema
>

export function sealTaskWorldCandidateWorkspaceReceipt(
  input: unknown,
): TaskWorldCandidateWorkspaceReceipt {
  const payload = PayloadSchema.parse(input)
  const { workspace_path, ...portable } = payload
  const contentDigest = calculateLengthPrefixedSha256([
    "goppi:task-world-candidate-workspace-receipt:v1",
    canonicalJson(portable),
  ])
  return verifyTaskWorldCandidateWorkspaceReceipt({
    ...payload,
    content_digest: contentDigest,
    workspace_binding_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-candidate-workspace-location:v1",
      workspace_path,
      contentDigest,
    ]),
  })
}

export function verifyTaskWorldCandidateWorkspaceReceipt(
  input: unknown,
): TaskWorldCandidateWorkspaceReceipt {
  const receipt = TaskWorldCandidateWorkspaceReceiptSchema.parse(input)
  if (receipt.source_base_tree_oid.length !== receipt.derived_tree_oid.length)
    throw new TypeError("TASK_WORLD_CANDIDATE_WORKSPACE_OID_MISMATCH")
  const {
    content_digest: actual,
    workspace_binding_digest: actualBinding,
    workspace_path,
    ...portable
  } = receipt
  const expected = calculateLengthPrefixedSha256([
    "goppi:task-world-candidate-workspace-receipt:v1",
    canonicalJson(portable),
  ])
  if (actual !== expected) throw new TypeError("TASK_WORLD_CANDIDATE_WORKSPACE_DIGEST_MISMATCH")
  const expectedBinding = calculateLengthPrefixedSha256([
    "goppi:task-world-candidate-workspace-location:v1",
    workspace_path,
    actual,
  ])
  if (actualBinding !== expectedBinding)
    throw new TypeError("TASK_WORLD_CANDIDATE_WORKSPACE_LOCATION_MISMATCH")
  return receipt
}
