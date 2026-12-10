import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { Base64Salt32Schema, DigestSchema } from "../contracts/common.js"
import { LocalAliasSchema } from "../contracts/local-alias.js"
import {
  ProjectArtifactTooLargeError,
  ProjectReadBudgetExceededError,
  type ReadProjectFileOptions,
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
  resolveProjectArtifactPath,
} from "../project/artifacts.js"
import { ProjectError } from "../project/errors.js"
import {
  preflightImmutableProjectJson,
  writeImmutableProjectJson,
} from "../project/immutable-artifacts.js"
import { resolveProjectLayout } from "../project/layout.js"
import { isMissing } from "../project/private-filesystem.js"
import {
  type EvalsetApprovalReceipt,
  EvalsetApprovalReceiptSchema,
  type EvalsetDraft,
  EvalsetDraftSchema,
} from "./authoring.js"
import { calculateSplitPolicyDigest } from "./digests.js"
import { LocalEvalsetAuthoringError } from "./local-authoring-error.js"
import {
  type PrivateConfirmArtifact,
  PrivateConfirmArtifactSchema,
} from "./private-confirm-contracts.js"
import {
  assignSplit,
  createAuthoringView,
  PartitionReceiptError,
  verifyPartitionReceipt,
} from "./split.js"
import { claimSplitSaltRecord, readSplitSaltRecord, type SplitSaltOrigin } from "./split-salt.js"
import {
  type AuthoringView,
  AuthoringViewSchema,
  type Evalset,
  EvalsetSchema,
  type PartitionReceipt,
  PartitionReceiptSchema,
  type SplitPolicy,
} from "./types.js"

const STORAGE_CODES = [
  "APPROVED_ARTIFACT_INVALID",
  "ARTIFACT_NOT_FOUND",
  "DRAFT_DIGEST_MISMATCH",
  "IMMUTABLE_ARTIFACT_EXISTS",
  "PRIVATE_CONFIRM_MISMATCH",
  "STORED_ARTIFACT_INVALID",
] as const

export type EvalsetStorageCode = (typeof STORAGE_CODES)[number]

export class EvalsetStorageError extends Error {
  readonly code: EvalsetStorageCode

  constructor(code: EvalsetStorageCode, options?: ErrorOptions) {
    super(code, options)
    this.name = "EvalsetStorageError"
    this.code = code
  }
}

export type ApprovedEvalsetBundle = Readonly<{
  readonly evalset: Evalset
  readonly receipt: EvalsetApprovalReceipt
  readonly partition: PartitionReceipt
  readonly authoring: AuthoringView
}>

const CurrentDraftReferenceSchema = z
  .object({
    schema: z.literal("goppi.local_reference.v1"),
    backend: z.literal("native").optional(),
    kind: z.literal("draft"),
    alias: LocalAliasSchema,
    digest: DigestSchema,
  })
  .strict()
const APPROVED_MEMBER_NAMES = [
  "evalset.json",
  "approval-receipt.json",
  "partition-receipt.json",
  "authoring.json",
] as const
const APPROVED_MEMBER_NAME_SET: ReadonlySet<string> = new Set(APPROVED_MEMBER_NAMES)

export type SplitAssignmentBoundary = Readonly<{
  hasPriorAssignment: boolean
  hasStoredArtifacts: boolean
  salt?: string
  origin?: SplitSaltOrigin
  record?: "created" | "reused"
}>

/**
 * Validates every existing source of a split assignment before any authoring or approval write.
 * A newly chosen salt is first claimed by the existing no-replace private record, then the whole
 * state is read again so concurrent first writers converge on one commitment.
 */
export async function enforceSplitAssignmentBoundary(
  projectRoot: string,
  input: Readonly<{
    evalsetId: string
    salt?: string
    saltOrigin?: SplitSaltOrigin
    assignmentPolicy?: SplitPolicy
    caseIds?: readonly string[]
    claim?: boolean
    acceptGeneratedWinner?: boolean
    approvedPrefix?: Readonly<{ digest: string; bundle: ApprovedEvalsetBundle }>
  }>,
): Promise<SplitAssignmentBoundary> {
  if (
    input.claim === true &&
    input.salt !== undefined &&
    (input.assignmentPolicy === undefined || input.caseIds === undefined)
  )
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_UNVERIFIABLE")
  const before = await inspectSplitAssignment(
    projectRoot,
    input.evalsetId,
    input.salt,
    input.saltOrigin,
    input.assignmentPolicy,
    input.caseIds,
    input.acceptGeneratedWinner,
    input.approvedPrefix,
  )
  if (input.salt === undefined || input.claim !== true) return before
  if (input.assignmentPolicy !== undefined && input.assignmentPolicy.salt !== input.salt)
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")

  const requestedOrigin = input.saltOrigin ?? "csprng_generated"
  const assignmentPolicy =
    input.assignmentPolicy === undefined
      ? undefined
      : { ...input.assignmentPolicy, salt: before.salt ?? input.salt }
  const claimed = await claimSplitSaltRecord(
    projectRoot,
    input.evalsetId,
    input.salt,
    requestedOrigin,
    assignmentPolicy === undefined ? undefined : calculateSplitPolicyDigest(assignmentPolicy),
  )
  const salt = claimed.salt
  if (
    (salt !== input.salt || claimed.origin !== requestedOrigin) &&
    (!input.acceptGeneratedWinner ||
      before.hasStoredArtifacts ||
      claimed.origin !== "csprng_generated")
  )
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")

  const committedPolicy =
    input.assignmentPolicy === undefined ? undefined : { ...input.assignmentPolicy, salt }
  const after = await inspectSplitAssignment(
    projectRoot,
    input.evalsetId,
    salt,
    claimed.origin,
    committedPolicy,
    input.caseIds,
    false,
    input.approvedPrefix,
  )
  return { ...after, salt, record: claimed.record }
}

async function inspectSplitAssignment(
  projectRoot: string,
  evalsetIdInput: string,
  candidateSalt?: string,
  candidateOrigin?: SplitSaltOrigin,
  candidatePolicy?: SplitPolicy,
  candidateCaseIds?: readonly string[],
  acceptGeneratedWinner = false,
  approvedPrefix?: Readonly<{ digest: string; bundle: ApprovedEvalsetBundle }>,
): Promise<SplitAssignmentBoundary> {
  const evalsetId = LocalAliasSchema.parse(evalsetIdInput)
  const layout = resolveProjectLayout(`${projectRoot}/goppi.project.json`)
  const keyRecord = await readSplitSaltRecord(layout.projectRoot, evalsetId)
  const keySalt = keyRecord?.salt
  const assignments: {
    salt: string
    generated: boolean
    classification: "synthetic_fixture" | "curated_development"
    policy: SplitPolicy
    caseIds: readonly string[]
  }[] = []
  let hasPriorAssignment = keyRecord !== undefined

  const currentPath = `.goppi/local-references/draft/${evalsetId}.json`
  try {
    const referenceText = await readProjectFile(layout.projectRoot, currentPath)
    let reference: z.infer<typeof CurrentDraftReferenceSchema>
    try {
      reference = CurrentDraftReferenceSchema.parse(JSON.parse(referenceText))
    } catch {
      throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_UNVERIFIABLE")
    }
    if (reference.alias !== evalsetId)
      throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_UNVERIFIABLE")
    const draft = await readAssignmentDraft(layout.projectRoot, reference.digest)
    if (draft.evalset.evalset_id !== evalsetId)
      throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
    hasPriorAssignment = true
    assignments.push({
      salt: draft.evalset.split_policy.salt,
      generated: draft.split_salt_origin === "csprng_generated",
      classification: draft.evalset.classification,
      policy: draft.evalset.split_policy,
      caseIds: draft.evalset.cases.map(({ case_id }) => case_id),
    })
  } catch (cause) {
    if (cause instanceof LocalEvalsetAuthoringError) throw cause
    if (!isMissing(cause)) throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_UNVERIFIABLE")
  }

  for (const digest of await listDraftDigests(layout.projectRoot)) {
    const draft = await readAssignmentDraft(layout.projectRoot, digest)
    if (draft.evalset.evalset_id !== evalsetId) continue
    hasPriorAssignment = true
    assignments.push({
      salt: draft.evalset.split_policy.salt,
      generated: draft.split_salt_origin === "csprng_generated",
      classification: draft.evalset.classification,
      policy: draft.evalset.split_policy,
      caseIds: draft.evalset.cases.map(({ case_id }) => case_id),
    })
  }

  for (const digest of await listApprovedDigests(layout.projectRoot)) {
    let approved: ApprovedEvalsetBundle
    try {
      approved = await readAssignmentApproval(layout.projectRoot, digest)
    } catch (cause) {
      if (approvedPrefix?.digest !== digest) throw cause
      await assertApprovedPrefixMatches(layout.projectRoot, digest, approvedPrefix.bundle)
      approved = approvedPrefix.bundle
    }
    if (approved.evalset.evalset_id !== evalsetId) continue
    hasPriorAssignment = true
    assignments.push({
      salt: approved.evalset.split_policy.salt,
      generated: approved.receipt.split_salt_origin === "csprng_generated",
      classification: approved.evalset.classification,
      policy: approved.evalset.split_policy,
      caseIds: approved.evalset.cases.map(({ case_id }) => case_id),
    })
  }

  if (keySalt === undefined && assignments.some(({ generated }) => generated))
    throw new LocalEvalsetAuthoringError("SPLIT_SALT_RECORD_MISSING")

  if (keySalt !== undefined && assignments.some(({ salt }) => salt !== keySalt))
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
  const hasStoredArtifacts = assignments.length > 0
  const policyDigests = assignments.map(({ policy }) => calculateSplitPolicyDigest(policy))
  if (policyDigests.some((digest) => digest !== policyDigests[0]))
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
  if (
    keyRecord?.splitPolicyDigest !== undefined &&
    policyDigests.some((digest) => digest !== keyRecord.splitPolicyDigest)
  )
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
  const firstAssignment = assignments[0]
  if (
    firstAssignment !== undefined &&
    assignments.some(
      ({ salt, classification }) =>
        salt !== firstAssignment.salt || classification !== firstAssignment.classification,
    )
  )
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
  if (
    keyRecord !== undefined &&
    assignments.some(({ generated, classification }) =>
      keyRecord.origin === "csprng_generated" ? !generated : classification !== "synthetic_fixture",
    )
  )
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
  const generatedWinnerAllowed =
    acceptGeneratedWinner &&
    !hasStoredArtifacts &&
    keyRecord?.origin === "csprng_generated" &&
    keySalt !== undefined
  if (
    candidateSalt !== undefined &&
    assignments.some(({ salt }) => salt !== candidateSalt) &&
    !generatedWinnerAllowed
  )
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
  if (
    keySalt !== undefined &&
    candidateSalt !== undefined &&
    keySalt !== candidateSalt &&
    !generatedWinnerAllowed
  )
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
  if (candidatePolicy !== undefined && candidatePolicy.salt !== candidateSalt)
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
  if (candidatePolicy !== undefined && candidateCaseIds === undefined)
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_UNVERIFIABLE")
  const policyForCandidate =
    candidatePolicy === undefined
      ? undefined
      : generatedWinnerAllowed && keySalt !== undefined
        ? { ...candidatePolicy, salt: keySalt }
        : candidatePolicy
  const candidatePolicyDigest =
    policyForCandidate === undefined ? undefined : calculateSplitPolicyDigest(policyForCandidate)
  if (
    keyRecord?.splitPolicyDigest !== undefined &&
    candidatePolicyDigest !== undefined &&
    keyRecord.splitPolicyDigest !== candidatePolicyDigest
  )
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
  if (
    candidatePolicyDigest !== undefined &&
    policyDigests.some((digest) => digest !== candidatePolicyDigest)
  )
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
  if (
    keyRecord !== undefined &&
    candidateOrigin !== undefined &&
    keyRecord.origin !== candidateOrigin
  )
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
  const priorSplits = new Map<string, string>()
  for (const assignment of assignments) {
    for (const caseId of assignment.caseIds) {
      const split = assignSplit(caseId, assignment.policy)
      const prior = priorSplits.get(caseId)
      if (prior !== undefined && prior !== split)
        throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
      priorSplits.set(caseId, split)
    }
  }
  if (policyForCandidate !== undefined && candidateCaseIds !== undefined) {
    for (const caseId of candidateCaseIds) {
      const split = assignSplit(caseId, policyForCandidate)
      const prior = priorSplits.get(caseId)
      if (prior !== undefined && prior !== split)
        throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
    }
  }
  if (
    candidateOrigin !== undefined &&
    assignments.some(({ generated, classification }) =>
      candidateOrigin === "csprng_generated" ? !generated : classification !== "synthetic_fixture",
    )
  )
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
  const salt = assignments[0]?.salt ?? keySalt ?? candidateSalt
  const origin =
    keyRecord?.origin ??
    (firstAssignment?.classification === "synthetic_fixture"
      ? "synthetic_fixture_fixed"
      : undefined)
  return {
    hasPriorAssignment,
    hasStoredArtifacts,
    ...(salt === undefined ? {} : { salt }),
    ...(origin === undefined ? {} : { origin }),
  }
}

async function listDraftDigests(projectRoot: string): Promise<readonly string[]> {
  const artifact = ".goppi/evalset/draft"
  const observed = await resolveOptionalProjectDirectoryWithIdentity(projectRoot, artifact)
  if (observed === undefined) return []
  return readObservedProjectDirectory(observed, artifact, async (entries) => {
    const digests: string[] = []
    for await (const entry of entries) {
      if (!entry.isFile() || !/^[0-9a-f]{64}\.json$/.test(entry.name))
        throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_UNVERIFIABLE")
      digests.push(parseDigest(`sha256:${entry.name.slice(0, -5)}`))
    }
    return digests.sort()
  })
}

async function listApprovedDigests(projectRoot: string): Promise<readonly string[]> {
  const artifact = ".goppi/evalset/approved"
  const observed = await resolveOptionalProjectDirectoryWithIdentity(projectRoot, artifact)
  if (observed === undefined) return []
  return readObservedProjectDirectory(observed, artifact, async (entries) => {
    const digests: string[] = []
    for await (const entry of entries) {
      if (!entry.isDirectory() || !/^[0-9a-f]{64}$/.test(entry.name))
        throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_UNVERIFIABLE")
      digests.push(parseDigest(`sha256:${entry.name}`))
    }
    return digests.sort()
  })
}

async function readAssignmentDraft(projectRoot: string, digest: string): Promise<EvalsetDraft> {
  try {
    return await loadEvalsetDraft(`${projectRoot}/goppi.project.json`, digest)
  } catch {
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_UNVERIFIABLE")
  }
}

async function readAssignmentApproval(
  projectRoot: string,
  digest: string,
): Promise<ApprovedEvalsetBundle> {
  try {
    const members = await listApprovedBundleMembers(projectRoot, digest)
    if (
      members.length !== APPROVED_MEMBER_NAMES.length ||
      APPROVED_MEMBER_NAMES.some((name) => !members.includes(name))
    )
      throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_UNVERIFIABLE")
    return await loadApprovedEvalset(`${projectRoot}/goppi.project.json`, digest)
  } catch {
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_UNVERIFIABLE")
  }
}

async function listApprovedBundleMembers(
  projectRoot: string,
  digest: string,
): Promise<readonly string[]> {
  const artifact = `.goppi/evalset/approved/${digestName(digest)}`
  const observed = await resolveOptionalProjectDirectoryWithIdentity(projectRoot, artifact)
  if (observed === undefined) throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_UNVERIFIABLE")
  return readObservedProjectDirectory(observed, artifact, async (entries) => {
    const members: string[] = []
    for await (const entry of entries) {
      if (!entry.isFile() || !APPROVED_MEMBER_NAME_SET.has(entry.name))
        throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_UNVERIFIABLE")
      members.push(entry.name)
    }
    return members.sort()
  })
}

async function assertApprovedPrefixMatches(
  projectRoot: string,
  digest: string,
  bundle: ApprovedEvalsetBundle,
): Promise<void> {
  const root = `.goppi/evalset/approved/${digestName(digest)}`
  await listApprovedBundleMembers(projectRoot, digest)
  const expected = [
    ["evalset.json", bundle.evalset],
    ["approval-receipt.json", bundle.receipt],
    ["partition-receipt.json", bundle.partition],
    ["authoring.json", bundle.authoring],
  ] as const
  for (const [name, value] of expected) {
    let actual: string
    try {
      actual = await readProjectFile(projectRoot, `${root}/${name}`)
    } catch (cause) {
      if (isMissing(cause)) continue
      throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_UNVERIFIABLE")
    }
    // A stored member of this very approval with other bytes is an immutable conflict, as the
    // writer would report it, not a split of another assignment.
    if (actual !== `${canonicalJson(value)}\n`)
      throw new EvalsetStorageError("IMMUTABLE_ARTIFACT_EXISTS")
  }
}

export async function storeEvalsetDraft(
  projectFile: string,
  draftInput: unknown,
  privateConfirmInput: unknown,
): Promise<Readonly<{ readonly privateConfirmPath: string }>> {
  const draft = EvalsetDraftSchema.parse(draftInput)
  const privateConfirm = PrivateConfirmArtifactSchema.parse(privateConfirmInput)
  if (
    privateConfirm.evalset_digest !== draft.evalset.content_digest ||
    privateConfirm.content_digest !== draft.private_confirm_digest
  ) {
    throw new EvalsetStorageError("PRIVATE_CONFIRM_MISMATCH")
  }
  const layout = resolveProjectLayout(projectFile)
  const saltOrigin =
    draft.split_salt_origin === "csprng_generated"
      ? "csprng_generated"
      : draft.evalset.classification === "synthetic_fixture"
        ? "synthetic_fixture_fixed"
        : undefined
  await enforceSplitAssignmentBoundary(layout.projectRoot, {
    evalsetId: draft.evalset.evalset_id,
    salt: draft.evalset.split_policy.salt,
    ...(saltOrigin === undefined ? {} : { saltOrigin }),
    assignmentPolicy: draft.evalset.split_policy,
    caseIds: draft.evalset.cases.map(({ case_id }) => case_id),
    claim: saltOrigin !== undefined,
  })
  const draftRelative = `evalset/draft/${digestName(draft.content_digest)}.json`
  const privateConfirmRelative = `evalset/private/${digestName(draft.evalset.content_digest)}/confirm.json`
  await preflightImmutableJson(layout.projectRoot, draftRelative, draft)
  await preflightImmutableJson(layout.projectRoot, privateConfirmRelative, privateConfirm)
  await writeImmutableJson(projectFile, draftRelative, draft)
  await writeImmutableJson(projectFile, privateConfirmRelative, privateConfirm)
  const privateConfirmPath = await artifactPath(projectFile, privateConfirmRelative)
  return { privateConfirmPath }
}

export async function loadEvalsetDraft(
  projectFile: string,
  digestInput: unknown,
  options: ReadProjectFileOptions = {},
): Promise<EvalsetDraft> {
  const digest = parseDigest(digestInput)
  const relativePath = `evalset/draft/${digestName(digest)}.json`
  const draft = await readJson(projectFile, relativePath, EvalsetDraftSchema, options)
  if (draft.content_digest !== digest) {
    throw new EvalsetStorageError("DRAFT_DIGEST_MISMATCH")
  }
  return draft
}

export async function loadPrivateConfirm(
  projectFile: string,
  evalsetDigestInput: unknown,
  options: ReadProjectFileOptions = {},
): Promise<Readonly<{ readonly artifact: PrivateConfirmArtifact; readonly path: string }>> {
  const evalsetDigest = parseDigest(evalsetDigestInput)
  const relativePath = `evalset/private/${digestName(evalsetDigest)}/confirm.json`
  const artifact = await readJson(projectFile, relativePath, PrivateConfirmArtifactSchema, options)
  if (artifact.evalset_digest !== evalsetDigest) {
    throw new EvalsetStorageError("PRIVATE_CONFIRM_MISMATCH")
  }
  return { artifact, path: await artifactPath(projectFile, relativePath) }
}

export async function storeApprovedEvalset(
  projectFile: string,
  draftInput: unknown,
  receiptInput: unknown,
  partitionInput: unknown,
  authoringInput: unknown,
): Promise<void> {
  const draft = EvalsetDraftSchema.parse(draftInput)
  const receipt = EvalsetApprovalReceiptSchema.parse(receiptInput)
  const partition = PartitionReceiptSchema.parse(partitionInput)
  const authoring = AuthoringViewSchema.parse(authoringInput)
  if (
    receipt.draft_digest !== draft.content_digest ||
    receipt.evalset_digest !== draft.evalset.content_digest ||
    receipt.assignment_digest !== partition.assignment_digest ||
    receipt.split_salt_origin !== draft.split_salt_origin ||
    !sameCaseIds(
      receipt.case_ids,
      draft.evalset.cases.map((evalCase) => evalCase.case_id),
    ) ||
    canonicalJson(authoring) !== canonicalJson(createAuthoringView(draft.evalset))
  ) {
    throw new EvalsetStorageError("APPROVED_ARTIFACT_INVALID")
  }
  try {
    verifyPartitionReceipt(draft.evalset, partition)
  } catch (cause) {
    if (cause instanceof PartitionReceiptError) {
      throw new EvalsetStorageError("APPROVED_ARTIFACT_INVALID", { cause })
    }
    throw cause
  }
  const layout = resolveProjectLayout(projectFile)
  const saltOrigin =
    draft.split_salt_origin === "csprng_generated"
      ? "csprng_generated"
      : draft.evalset.classification === "synthetic_fixture"
        ? "synthetic_fixture_fixed"
        : undefined
  await enforceSplitAssignmentBoundary(layout.projectRoot, {
    evalsetId: draft.evalset.evalset_id,
    salt: draft.evalset.split_policy.salt,
    ...(saltOrigin === undefined ? {} : { saltOrigin }),
    assignmentPolicy: draft.evalset.split_policy,
    caseIds: draft.evalset.cases.map(({ case_id }) => case_id),
    claim: saltOrigin !== undefined,
    approvedPrefix: {
      digest: draft.content_digest,
      bundle: { evalset: draft.evalset, receipt, partition, authoring },
    },
  })
  const root = `evalset/approved/${digestName(draft.content_digest)}`
  await preflightImmutableJson(layout.projectRoot, `${root}/evalset.json`, draft.evalset)
  await preflightImmutableJson(layout.projectRoot, `${root}/approval-receipt.json`, receipt)
  await preflightImmutableJson(layout.projectRoot, `${root}/partition-receipt.json`, partition)
  await preflightImmutableJson(layout.projectRoot, `${root}/authoring.json`, authoring)
  await writeImmutableJson(projectFile, `${root}/evalset.json`, draft.evalset)
  await writeImmutableJson(projectFile, `${root}/approval-receipt.json`, receipt)
  await writeImmutableJson(projectFile, `${root}/partition-receipt.json`, partition)
  await writeImmutableJson(projectFile, `${root}/authoring.json`, authoring)
}

export async function loadApprovedEvalset(
  projectFile: string,
  draftDigestInput: unknown,
  options: ReadProjectFileOptions = {},
): Promise<ApprovedEvalsetBundle> {
  const draftDigest = parseDigest(draftDigestInput)
  const root = `evalset/approved/${digestName(draftDigest)}`
  const layout = resolveProjectLayout(projectFile)
  const artifactRoot = `.goppi/${root}`
  const observed = await resolveOptionalProjectDirectoryWithIdentity(
    layout.projectRoot,
    artifactRoot,
  )
  if (observed === undefined) throw new EvalsetStorageError("ARTIFACT_NOT_FOUND")
  return readObservedProjectDirectory(observed, artifactRoot, async () => {
    let evalset: Evalset
    let receipt: EvalsetApprovalReceipt
    let partition: PartitionReceipt
    let authoring: AuthoringView
    try {
      evalset = await readJson(projectFile, `${root}/evalset.json`, EvalsetSchema, options)
      receipt = await readJson(
        projectFile,
        `${root}/approval-receipt.json`,
        EvalsetApprovalReceiptSchema,
        options,
      )
      partition = await readJson(
        projectFile,
        `${root}/partition-receipt.json`,
        PartitionReceiptSchema,
        options,
      )
      authoring = await readJson(
        projectFile,
        `${root}/authoring.json`,
        AuthoringViewSchema,
        options,
      )
    } catch (cause) {
      if (cause instanceof EvalsetStorageError && cause.code === "ARTIFACT_NOT_FOUND")
        throw new EvalsetStorageError("APPROVED_ARTIFACT_INVALID", { cause })
      throw cause
    }
    return verifyApprovedEvalsetBundle({ evalset, receipt, partition, authoring }, draftDigest)
  })
}

/** Reuse the approved artifact's cross-file invariants at in-memory evidence consumers. */
export function verifyApprovedEvalsetBundle(
  input: ApprovedEvalsetBundle,
  expectedDraftDigest?: string,
): ApprovedEvalsetBundle {
  const evalset = EvalsetSchema.parse(input.evalset)
  const receipt = EvalsetApprovalReceiptSchema.parse(input.receipt)
  const partition = PartitionReceiptSchema.parse(input.partition)
  const authoring = AuthoringViewSchema.parse(input.authoring)
  try {
    verifyPartitionReceipt(evalset, partition)
  } catch (cause) {
    if (cause instanceof PartitionReceiptError)
      throw new EvalsetStorageError("APPROVED_ARTIFACT_INVALID", { cause })
    throw cause
  }
  if (
    (expectedDraftDigest !== undefined && receipt.draft_digest !== expectedDraftDigest) ||
    receipt.evalset_digest !== evalset.content_digest ||
    receipt.assignment_digest !== partition.assignment_digest ||
    (receipt.split_salt_origin !== undefined &&
      !Base64Salt32Schema.safeParse(evalset.split_policy.salt).success) ||
    !sameCaseIds(
      receipt.case_ids,
      evalset.cases.map((evalCase) => evalCase.case_id),
    ) ||
    canonicalJson(authoring) !== canonicalJson(createAuthoringView(evalset))
  ) {
    throw new EvalsetStorageError("APPROVED_ARTIFACT_INVALID")
  }
  return { evalset, receipt, partition, authoring }
}

async function artifactPath(projectFile: string, relativePath: string): Promise<string> {
  const layout = resolveProjectLayout(projectFile)
  return resolveProjectArtifactPath(layout.projectRoot, `.goppi/${relativePath}`)
}

async function writeImmutableJson(
  projectFile: string,
  relativePath: string,
  value: unknown,
): Promise<void> {
  const layout = resolveProjectLayout(projectFile)
  try {
    await writeImmutableProjectJson(layout.projectRoot, `.goppi/${relativePath}`, value)
  } catch (cause) {
    throw mappedImmutableConflict(cause)
  }
}

async function preflightImmutableJson(
  projectRoot: string,
  relativePath: string,
  value: unknown,
): Promise<void> {
  try {
    await preflightImmutableProjectJson(projectRoot, `.goppi/${relativePath}`, value)
  } catch (cause) {
    throw mappedImmutableConflict(cause)
  }
}

function mappedImmutableConflict(cause: unknown): unknown {
  if (cause instanceof ProjectError && cause.code === "IMMUTABLE_CONFLICT")
    return new EvalsetStorageError("IMMUTABLE_ARTIFACT_EXISTS", { cause })
  return cause
}

async function readJson<T>(
  projectFile: string,
  relativePath: string,
  schema: { readonly parse: (input: unknown) => T },
  options: ReadProjectFileOptions = {},
): Promise<T> {
  const layout = resolveProjectLayout(projectFile)
  try {
    return schema.parse(
      JSON.parse(await readProjectFile(layout.projectRoot, `.goppi/${relativePath}`, options)),
    )
  } catch (cause) {
    if (cause instanceof ProjectError) throw cause
    if (
      cause instanceof ProjectArtifactTooLargeError ||
      cause instanceof ProjectReadBudgetExceededError
    )
      throw cause
    if (isMissingFile(cause)) {
      throw new EvalsetStorageError("ARTIFACT_NOT_FOUND")
    }
    throw new EvalsetStorageError("STORED_ARTIFACT_INVALID")
  }
}

function digestName(digest: string): string {
  return digest.slice("sha256:".length)
}

function isMissingFile(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "ENOENT"
}

function parseDigest(input: unknown): string {
  const parsed = DigestSchema.safeParse(input)
  if (!parsed.success) throw new EvalsetStorageError("STORED_ARTIFACT_INVALID")
  return parsed.data
}

function sameCaseIds(expected: readonly string[], actual: readonly string[]): boolean {
  return (
    expected.length === actual.length &&
    expected.every((caseId) => actual.includes(caseId)) &&
    new Set(actual).size === actual.length
  )
}
