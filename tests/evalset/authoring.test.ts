import { lstat, readdir, readFile, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { describe, expect, it } from "vitest"
import {
  approveEvalset,
  draftEvalset,
  partitionEvalset,
  showEvalsetAuthoring,
  validateEvalset,
} from "../../src/application/evalset.js"
import {
  calculateEvalsetApprovalReceiptDigest,
  createEvalsetApprovalReceipt,
  createEvalsetDraft,
  EvalsetApprovalReceiptSchema,
  EvalsetDraftSchema,
  EvalsetWorkflowError,
  validateEvalsetDraft,
} from "../../src/evalset/authoring.js"
import { calculateEvalsetDigest } from "../../src/evalset/digests.js"
import { createPrivateConfirmArtifact } from "../../src/evalset/private-confirm-contracts.js"
import {
  createAuthoringView,
  partitionEvalset as createPartition,
} from "../../src/evalset/split.js"
import { storeApprovedEvalset, verifyApprovedEvalsetBundle } from "../../src/evalset/storage.js"
import { ensurePrivateProjectDirectory } from "../../src/project/artifacts.js"
import { createSyntheticPrivateConfirmArtifact } from "../fixtures/pilot/private-confirm.js"
import { createSyntheticPilotEvalset } from "../fixtures/pilot/synthetic-evalset.js"
import { temporaryDirectory } from "../support/temporary-directory.js"
import { CASE_IDS, createEvalset, DIGEST_A } from "./fixtures.js"

const CHECKLIST = {
  no_solution_diffs: true,
  no_hidden_verifier_in_authoring: true,
  split_fixed_before_candidate_results: true,
  private_confirm_separated: true,
} as const

const DECIDED_AT = "2026-08-27T12:00:00.000Z"

async function createProjectFile(): Promise<string> {
  const root = await temporaryDirectory("goppi-evalset-authoring-")
  const projectFile = join(root, "goppi.json")
  await writeFile(projectFile, "{}\n", "utf8")
  return projectFile
}

describe("evalset authoring workflow", () => {
  it("persists a byte-stable explicit approval while exposing only explore material", async () => {
    // Given
    const projectFile = await createProjectFile()
    const evalset = createSyntheticPilotEvalset()
    const privateConfirm = createSyntheticPrivateConfirmArtifact()

    // When
    const draft = await draftEvalset({ projectFile, evalset, privateConfirm })
    const validation = await validateEvalset({ projectFile, draft_digest: draft.content_digest })
    const approvalInput = {
      projectFile,
      draft_digest: draft.content_digest,
      reviewer_id: "reviewer-42",
      leakage_checklist: CHECKLIST,
      case_ids: evalset.cases.map(({ case_id: caseId }) => caseId),
      decided_at: DECIDED_AT,
    }
    const approved = await approveEvalset(approvalInput)
    const receipt = await partitionEvalset({ projectFile, draft_digest: draft.content_digest })
    const authoring = await showEvalsetAuthoring({
      projectFile,
      draft_digest: draft.content_digest,
    })
    const repeated = await approveEvalset(approvalInput)
    const redrafted = await draftEvalset({ projectFile, evalset, privateConfirm })
    const revalidated = await validateEvalset({ projectFile, draft_digest: draft.content_digest })
    const repartitioned = await partitionEvalset({
      projectFile,
      draft_digest: draft.content_digest,
    })
    const reauthored = await showEvalsetAuthoring({
      projectFile,
      draft_digest: draft.content_digest,
    })

    // Then
    expect(validation.partition).toEqual(receipt)
    expect(draft).toEqual(redrafted)
    expect(validation).toEqual(revalidated)
    expect(receipt).toEqual(repartitioned)
    expect(authoring).toEqual(reauthored)
    expect(approved.receipt).toEqual(repeated.receipt)
    expect(authoring.cases.map(({ case_id: caseId }) => caseId)).toEqual(receipt.explore_case_ids)
    expect(JSON.stringify(authoring)).not.toContain("synthetic-private-confirm-material")
    expect(approved.private_confirm_path).not.toContain("approved")
    expect((await lstat(approved.private_confirm_path)).mode & 0o077).toBe(0)
  })

  it("rejects stale, incomplete, and duplicate approvals without writing receipts", async () => {
    // Given
    const projectFile = await createProjectFile()
    const evalset = createSyntheticPilotEvalset()
    const privateConfirm = createSyntheticPrivateConfirmArtifact()
    const draft = await draftEvalset({ projectFile, evalset, privateConfirm })
    const baseInput = {
      projectFile,
      draft_digest: draft.content_digest,
      reviewer_id: "reviewer-42",
      leakage_checklist: CHECKLIST,
      case_ids: evalset.cases.map(({ case_id: caseId }) => caseId),
      decided_at: DECIDED_AT,
    }

    // When
    await expect(
      approveEvalset({ ...baseInput, draft_digest: `sha256:${"f".repeat(64)}` }),
    ).rejects.toMatchObject({ code: "STALE_DRAFT_DIGEST" })
    await expect(
      approveEvalset({
        projectFile,
        draft_digest: draft.content_digest,
        reviewer_id: "reviewer-42",
        case_ids: baseInput.case_ids,
        decided_at: DECIDED_AT,
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" })
    await expect(
      approveEvalset({ ...baseInput, case_ids: [...baseInput.case_ids, baseInput.case_ids[0]] }),
    ).rejects.toMatchObject({ code: "DUPLICATE_CASE_ID" })

    // Then
    await expect(
      readFile(
        join(
          projectFile,
          "..",
          ".goppi",
          "evalset",
          "approved",
          draft.content_digest.slice("sha256:".length),
          "approval-receipt.json",
        ),
        "utf8",
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("drafts only synthetic fixtures from a caller's evaluation set", async () => {
    // Given
    const projectFile = await createProjectFile()
    const synthetic = createEvalset()
    const { content_digest: _digest, ...payload } = {
      ...synthetic,
      classification: "curated_development",
      cases: synthetic.cases.map((item) => ({
        ...item,
        source: { ...item.source, kind: "manual" },
      })),
    }
    const curated = { ...payload, content_digest: calculateEvalsetDigest(payload) }
    const privateConfirm = createPrivateConfirmArtifact({
      evalset_digest: curated.content_digest,
      confirm_cases: createPartition(curated).confirm.map((item) => ({
        case_id: item.case_id,
        instruction: "private fixture instruction",
        verifier_body: "private fixture verifier",
        content_digest: DIGEST_A,
      })),
    })

    // When
    const drafted = draftEvalset({ projectFile, evalset: curated, privateConfirm })

    // Then
    await expect(drafted).rejects.toMatchObject({ code: "CURATED_DRAFT_REQUIRES_AUTHORING" })
    await expect(readdir(join(dirname(projectFile), ".goppi"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("rejects approval when a draft has no deterministic confirm partition", async () => {
    // Given
    const projectFile = await createProjectFile()
    const evalset = createEvalset(["case-001", "case-003"])
    const privateConfirm = createPrivateConfirmArtifact({
      evalset_digest: evalset.content_digest,
      confirm_cases: [
        {
          case_id: "not-a-confirm-case",
          instruction: "private fixture instruction",
          verifier_body: "private fixture verifier",
          content_digest: DIGEST_A,
        },
      ],
    })
    const draft = await draftEvalset({ projectFile, evalset, privateConfirm })

    // When
    const approval = approveEvalset({
      projectFile,
      draft_digest: draft.content_digest,
      reviewer_id: "reviewer-42",
      leakage_checklist: CHECKLIST,
      case_ids: evalset.cases.map(({ case_id: caseId }) => caseId),
      decided_at: DECIDED_AT,
    })

    // Then
    await expect(approval).rejects.toMatchObject({ code: "CONFIRM_PARTITION_EMPTY" })
  })

  it("rejects approval when stored draft source no longer matches the copied digest", async () => {
    // Given
    const projectFile = await createProjectFile()
    const evalset = createSyntheticPilotEvalset()
    const privateConfirm = createSyntheticPrivateConfirmArtifact()
    const draft = await draftEvalset({ projectFile, evalset, privateConfirm })
    const draftPath = join(
      projectFile,
      "..",
      ".goppi",
      "evalset",
      "draft",
      `${draft.content_digest.slice("sha256:".length)}.json`,
    )
    const storedDraft = JSON.parse(await readFile(draftPath, "utf8"))
    await writeFile(
      draftPath,
      JSON.stringify({ ...storedDraft, private_confirm_digest: `sha256:${"e".repeat(64)}` }),
      "utf8",
    )

    // When
    const approval = approveEvalset({
      projectFile,
      draft_digest: draft.content_digest,
      reviewer_id: "reviewer-42",
      leakage_checklist: CHECKLIST,
      case_ids: evalset.cases.map(({ case_id: caseId }) => caseId),
      decided_at: DECIDED_AT,
    })

    // Then
    await expect(approval).rejects.toMatchObject({ code: "STALE_DRAFT_DIGEST" })
  })

  it("verifies the partition receipt every time approved authoring is loaded", async () => {
    // Given
    const projectFile = await createProjectFile()
    const evalset = createSyntheticPilotEvalset()
    const privateConfirm = createSyntheticPrivateConfirmArtifact()
    const draft = await draftEvalset({ projectFile, evalset, privateConfirm })
    await approveEvalset({
      projectFile,
      draft_digest: draft.content_digest,
      reviewer_id: "reviewer-42",
      leakage_checklist: CHECKLIST,
      case_ids: evalset.cases.map(({ case_id: caseId }) => caseId),
      decided_at: DECIDED_AT,
    })
    const forgedPartition = createPartition(createEvalset([...CASE_IDS, "case-new"])).receipt
    const receiptPath = join(
      projectFile,
      "..",
      ".goppi",
      "evalset",
      "approved",
      draft.content_digest.slice("sha256:".length),
      "partition-receipt.json",
    )
    await writeFile(receiptPath, JSON.stringify(forgedPartition), "utf8")

    // When
    const authoring = showEvalsetAuthoring({ projectFile, draft_digest: draft.content_digest })

    // Then
    await expect(authoring).rejects.toMatchObject({ code: "APPROVED_ARTIFACT_INVALID" })
  })

  it("rejects a self-digested approval receipt whose explicit case list is incomplete", async () => {
    // Given
    const projectFile = await createProjectFile()
    const evalset = createSyntheticPilotEvalset()
    const privateConfirm = createSyntheticPrivateConfirmArtifact()
    const draft = await draftEvalset({ projectFile, evalset, privateConfirm })
    const approved = await approveEvalset({
      projectFile,
      draft_digest: draft.content_digest,
      reviewer_id: "reviewer-42",
      leakage_checklist: CHECKLIST,
      case_ids: evalset.cases.map(({ case_id: caseId }) => caseId),
      decided_at: DECIDED_AT,
    })
    const withoutDigest = { ...approved.receipt, case_ids: approved.receipt.case_ids.slice(1) }
    const forgedReceipt = {
      ...withoutDigest,
      content_digest: calculateEvalsetApprovalReceiptDigest(withoutDigest),
    }
    const receiptPath = join(
      projectFile,
      "..",
      ".goppi",
      "evalset",
      "approved",
      draft.content_digest.slice("sha256:".length),
      "approval-receipt.json",
    )
    await writeFile(receiptPath, JSON.stringify(forgedReceipt), "utf8")

    // When
    const authoring = showEvalsetAuthoring({ projectFile, draft_digest: draft.content_digest })

    // Then
    await expect(authoring).rejects.toMatchObject({ code: "APPROVED_ARTIFACT_INVALID" })
  })

  it("fails closed before authoring output when a storage path traverses or symlinks toward private confirm data", async () => {
    // Given
    const projectFile = await createProjectFile()
    const evalset = createSyntheticPilotEvalset()
    const privateConfirm = createSyntheticPrivateConfirmArtifact()
    const draft = await draftEvalset({ projectFile, evalset, privateConfirm })
    const root = join(projectFile, "..")
    const approvedRoot = join(root, ".goppi", "evalset", "approved")
    const privateRoot = join(root, ".goppi", "evalset", "private")
    await ensurePrivateProjectDirectory(root, ".goppi/evalset/approved")
    await symlink(privateRoot, join(approvedRoot, draft.content_digest.slice("sha256:".length)))

    // When
    const traversal = () =>
      showEvalsetAuthoring({ projectFile, draft_digest: "../../private/approved-confirm.json" })
    const symlinked = () =>
      showEvalsetAuthoring({ projectFile, draft_digest: draft.content_digest })

    // Then
    await expect(traversal()).rejects.toBeInstanceOf(EvalsetWorkflowError)
    await expect(symlinked()).rejects.toMatchObject({ code: "PATH_SYMLINK_REJECTED" })
  })
})

describe("generated split salt origin", () => {
  it("copies the draft's origin into the approval receipt and binds it in both digests", () => {
    const generated = approvedWithOrigin(GENERATED_SALT)

    expect(generated.receipt.split_salt_origin).toBe("csprng_generated")
    expect(generated.draft.content_digest).not.toBe(
      approvedWithOrigin(GENERATED_SALT, { origin: false }).draft.content_digest,
    )
    const { split_salt_origin: _draftOrigin, ...draftWithout } = generated.draft
    const { split_salt_origin: _receiptOrigin, ...receiptWithout } = generated.receipt
    expect(EvalsetDraftSchema.safeParse(draftWithout).success).toBe(false)
    expect(EvalsetApprovalReceiptSchema.safeParse(receiptWithout).success).toBe(false)
  })

  it("keeps the draft and receipt digests of records without an origin", () => {
    const plain = approvedWithOrigin(GENERATED_SALT, { origin: false })

    expect(plain.draft).not.toHaveProperty("split_salt_origin")
    expect(plain.receipt).not.toHaveProperty("split_salt_origin")
    expect(EvalsetApprovalReceiptSchema.parse(plain.receipt).content_digest).toBe(
      calculateEvalsetApprovalReceiptDigest(plain.receipt),
    )
  })

  it("refuses a generated origin on a salt that is not 32 bytes of canonical base64", () => {
    const evalset = evalsetWithSalt("goppi-evalset-v1")
    expect(() =>
      createEvalsetDraft({
        schema: "goppi.evalset_draft.v1",
        evalset,
        private_confirm_digest: DIGEST_A,
        split_salt_origin: "csprng_generated",
      }),
    ).toThrow()

    const plain = approvedWithOrigin("goppi-evalset-v1", { origin: false })
    const { content_digest: _digest, ...payload } = {
      ...plain.receipt,
      split_salt_origin: "csprng_generated" as const,
    }
    const receipt = { ...payload, content_digest: calculateEvalsetApprovalReceiptDigest(payload) }
    expect(() => verifyApprovedEvalsetBundle({ ...plain.bundle, receipt })).toThrow(
      expect.objectContaining({ code: "APPROVED_ARTIFACT_INVALID" }),
    )
    expect(verifyApprovedEvalsetBundle(plain.bundle).receipt).toEqual(plain.receipt)
  })

  it("stores an approval only when the receipt and draft agree on the origin", async () => {
    const generated = approvedWithOrigin(GENERATED_SALT)
    const plain = approvedWithOrigin(GENERATED_SALT, { origin: false })
    const { content_digest: _digest, ...payload } = {
      ...plain.receipt,
      split_salt_origin: "csprng_generated" as const,
    }
    const claimed = { ...payload, content_digest: calculateEvalsetApprovalReceiptDigest(payload) }
    const projectFile = await createProjectFile()

    await expect(
      storeApprovedEvalset(
        projectFile,
        plain.draft,
        claimed,
        plain.bundle.partition,
        plain.bundle.authoring,
      ),
    ).rejects.toMatchObject({ code: "APPROVED_ARTIFACT_INVALID" })
    const { split_salt_origin: _origin, ...withoutPayload } = generated.receipt
    const { content_digest: _withoutDigest, ...unclaimedPayload } = withoutPayload
    await expect(
      storeApprovedEvalset(
        projectFile,
        generated.draft,
        {
          ...unclaimedPayload,
          content_digest: calculateEvalsetApprovalReceiptDigest(unclaimedPayload),
        },
        generated.bundle.partition,
        generated.bundle.authoring,
      ),
    ).rejects.toMatchObject({ code: "APPROVED_ARTIFACT_INVALID" })
    await expect(readdir(join(dirname(projectFile), ".goppi"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })
})

const GENERATED_SALT = Buffer.alloc(32, 7).toString("base64")

function evalsetWithSalt(salt: string) {
  const { content_digest: _digest, ...payload } = createEvalset()
  const evalset = { ...payload, split_policy: { ...payload.split_policy, salt } }
  return { ...evalset, content_digest: calculateEvalsetDigest(evalset) }
}

function approvedWithOrigin(salt: string, options: Readonly<{ origin?: boolean }> = {}) {
  const evalset = evalsetWithSalt(salt)
  const partition = createPartition(evalset)
  const draft = createEvalsetDraft({
    schema: "goppi.evalset_draft.v1",
    evalset,
    private_confirm_digest: DIGEST_A,
    ...(options.origin === false ? {} : { split_salt_origin: "csprng_generated" }),
  })
  const validation = validateEvalsetDraft({
    draft,
    private_confirm_digest: DIGEST_A,
    private_confirm_case_ids: partition.confirm.map(({ case_id: caseId }) => caseId),
  })
  const receipt = createEvalsetApprovalReceipt(draft, validation, {
    draft_digest: draft.content_digest,
    reviewer_id: "reviewer-42",
    leakage_checklist: CHECKLIST,
    case_ids: evalset.cases.map(({ case_id: caseId }) => caseId),
    decided_at: DECIDED_AT,
  })
  return {
    draft,
    receipt,
    bundle: {
      evalset: draft.evalset,
      receipt,
      partition: validation.partition,
      authoring: createAuthoringView(draft.evalset),
    },
  }
}
