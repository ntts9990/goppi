import type { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { createAuthoringView, verifyPartitionReceipt } from "../../evalset/split.js"
import { calculateHarnessManifestDigest } from "../../proposals/digests.js"
import type { LocalAaPairEnrollmentV1 } from "./contracts.js"
import {
  calculateLocalAaHarnessManifest,
  deriveLocalAaRunId,
  deriveLocalAaWorkspaceNamespace,
} from "./identity-contracts.js"

type EnrollmentFacts = Omit<LocalAaPairEnrollmentV1, "schema" | "harness"> & {
  readonly harness: Omit<LocalAaPairEnrollmentV1["harness"], "snapshot_bind"> & {
    readonly snapshot_bind: {
      readonly source_leaf_relative: string
      readonly source_digest: string
    }
  }
}
export function checkLocalAaEnrollment(
  enrollment: EnrollmentFacts,
  context: z.RefinementCtx,
): void {
  const approved = enrollment.approved
  try {
    verifyPartitionReceipt(approved.evalset, approved.partition_receipt)
  } catch {
    context.addIssue({ code: "custom", message: "partition receipt is invalid" })
  }
  if (
    approved.draft_digest !== approved.approval_receipt.draft_digest ||
    approved.evalset.content_digest !== approved.approval_receipt.evalset_digest ||
    approved.evalset.content_digest !== approved.partition_receipt.evalset_digest ||
    approved.evalset.content_digest !== approved.authoring_view.evalset_digest ||
    approved.partition_receipt.assignment_digest !== approved.approval_receipt.assignment_digest ||
    approved.partition_receipt.assignment_digest !== approved.authoring_view.assignment_digest ||
    !sameStringSet(
      approved.approval_receipt.case_ids,
      approved.evalset.cases.map((evalCase) => evalCase.case_id),
    ) ||
    canonicalJson(enrollment.ordered_case_ids) !==
      canonicalJson(approved.partition_receipt.explore_case_ids) ||
    canonicalJson(approved.authoring_view) !== canonicalJson(createAuthoringView(approved.evalset))
  ) {
    context.addIssue({ code: "custom", message: "approved enrollment bindings mismatch" })
  }
  if (
    enrollment.workspace_namespace !==
    deriveLocalAaWorkspaceNamespace(enrollment.plan_digest, enrollment.alias)
  ) {
    context.addIssue({ code: "custom", message: "workspace namespace mismatch" })
  }
  if (
    enrollment.aa_run_id !==
    deriveLocalAaRunId({
      alias: enrollment.alias,
      planDigest: enrollment.plan_digest,
      approvalReceiptDigest: approved.approval_receipt.content_digest,
      evalsetDigest: approved.evalset.content_digest,
      assignmentDigest: approved.partition_receipt.assignment_digest,
      configDigest: enrollment.project_config.content_digest,
      snapshotSourceDigest: enrollment.harness.snapshot_bind.source_digest,
      orderedCaseIds: enrollment.ordered_case_ids,
      armOrder: enrollment.arm_order,
    })
  ) {
    context.addIssue({ code: "custom", message: "A/A run ID mismatch" })
  }
  if (
    enrollment.harness.snapshot_bind.source_leaf_relative !==
    `.goppi/workspaces/${enrollment.workspace_namespace}/baseline`
  ) {
    context.addIssue({ code: "custom", message: "snapshot bind namespace mismatch" })
  }
  if (
    enrollment.harness.harness_version !==
    calculateHarnessManifestDigest(enrollment.harness.manifest)
  ) {
    context.addIssue({ code: "custom", message: "harness version mismatch" })
  }
  const filePaths = enrollment.harness.files.map((file) => file.path)
  if (
    new Set(filePaths).size !== filePaths.length ||
    filePaths.some((path, index) => index > 0 && (filePaths[index - 1] ?? "") >= path)
  ) {
    context.addIssue({ code: "custom", message: "harness files must be sorted and unique" })
  }
  if (
    canonicalJson(enrollment.harness.manifest) !==
    canonicalJson(calculateLocalAaHarnessManifest(enrollment.harness.files))
  ) {
    context.addIssue({ code: "custom", message: "harness file manifest mismatch" })
  }
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    new Set(left).size === left.length &&
    left.every((value) => right.includes(value))
  )
}
