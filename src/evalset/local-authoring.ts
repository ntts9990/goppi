import { join } from "node:path"

import { z } from "zod"
import {
  AuthoredCaseFamilySchema,
  AuthoredCaseIdSchema,
  AuthoredInstructionSchema,
  AuthoredSourceClaimSchema,
  AuthoredVerifierBodySchema,
  AuthoredVerifierReferenceSchema,
} from "../case-inventory/authored-case.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { LocalAliasSchema } from "../contracts/local-alias.js"
import { type DevelopmentStage, DevelopmentStageSchema } from "../contracts/stage.js"
import {
  ensurePrivateProjectJsonTemplate,
  type ReadProjectByteBudget,
  type ReadProjectFileOptions,
  readProjectFile,
} from "../project/artifacts.js"
import { writeImmutableProjectJson } from "../project/immutable-artifacts.js"
import {
  createEvalsetApprovalReceipt,
  createEvalsetDraft,
  EvalsetApprovalReceiptSchema,
  type EvalsetDraft,
  LeakageChecklistSchema,
  validateEvalsetDraft,
} from "./authoring.js"
import {
  CANDIDATE_JSON_SCORER_ID,
  type CandidateJsonCall,
  CandidateJsonInvocationSchema,
  calculateCandidateJsonCallDigest,
  isCanonicalCandidateJsonExpectedBody,
} from "./candidate-call-contracts.js"
import { calculateEvalsetDigest } from "./digests.js"
import { LocalEvalsetAuthoringError } from "./local-authoring-error.js"
import {
  createPrivateConfirmArtifact,
  type PrivateConfirmArtifact,
} from "./private-confirm-contracts.js"
import {
  calculatePrivateExploreCaseDigest,
  calculateVerifierLogicDigest,
  createPrivateExploreArtifact,
  type PrivateExploreArtifact,
  PrivateExploreArtifactSchema,
} from "./private-explore-contracts.js"
import {
  assignSplit,
  createAuthoringView,
  partitionEvalset,
  verifyPartitionReceipt,
} from "./split.js"
import {
  AuthoringSplitPolicySchema,
  isFixableSplitSalt,
  type LocalEvalsetAuthoringPorts,
  resolveSplitSalt,
  type SplitSaltRecordState,
  type SplitSaltResolution,
} from "./split-salt.js"
import { partitionForDevelopmentStage } from "./stage-partition.js"
import {
  type ApprovedEvalsetBundle,
  enforceSplitAssignmentBoundary,
  loadApprovedEvalset,
  loadEvalsetDraft,
  loadPrivateConfirm,
  storeApprovedEvalset,
  storeEvalsetDraft,
} from "./storage.js"
import {
  AuthoringViewSchema,
  type EvalCase,
  EvalCaseSchema,
  type Evalset,
  EvalsetSchema,
  PartitionReceiptSchema,
  type SplitPolicy,
  SplitPolicySchema,
} from "./types.js"
import {
  assertNewJsonExpectedKeys,
  prepareLocalEvalsetAuthoringSpec,
} from "./verifier-preparation.js"

export const PRIVATE_CONFIRM_INSTRUCTION_PLACEHOLDER =
  "Private confirmation instruction withheld until held-out evaluation."

const BudgetAuthoringSchema = z
  .object({
    max_steps: z.number().int().positive(),
    max_tokens: z.number().int().positive(),
    max_cost_usd: z.number().nonnegative(),
    timeout_ms: z.number().int().positive(),
  })
  .strict()
  .readonly()

const LocalAuthoringCaseSchema = z
  .object({
    case_id: AuthoredCaseIdSchema,
    family: AuthoredCaseFamilySchema,
    instruction: AuthoredInstructionSchema.refine(
      (value) => !value.includes("\0"),
      "instruction cannot contain NUL because the pinned Pi prompt transport cannot represent it",
    ),
    verifier: AuthoredVerifierReferenceSchema,
    budget: BudgetAuthoringSchema,
    source: AuthoredSourceClaimSchema,
    verifier_body: AuthoredVerifierBodySchema,
    candidate_call: CandidateJsonInvocationSchema.optional(),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const hasCall = value.candidate_call !== undefined
    const fixedScorer = value.verifier.verifier_id === CANDIDATE_JSON_SCORER_ID
    if (hasCall !== fixedScorer || (hasCall && value.verifier.outcome !== "binary")) {
      context.addIssue({
        code: "custom",
        path: ["candidate_call"],
        message: "the fixed binary JSON scorer and candidate call must be paired",
      })
    }
    if (hasCall && !isCanonicalCandidateJsonExpectedBody(value.verifier_body)) {
      context.addIssue({
        code: "custom",
        path: ["verifier_body"],
        message: "candidate JSON call requires a canonical fixed JSON scorer body",
      })
    }
    if (hasCall && !value.case_id.isWellFormed()) {
      context.addIssue({
        code: "custom",
        path: ["case_id"],
        message: "candidate JSON call case ID must be well-formed Unicode",
      })
    }
    // Lone surrogates encode to U+FFFD, so two such instructions would share a call commitment.
    if (hasCall && !value.instruction.isWellFormed()) {
      context.addIssue({
        code: "custom",
        path: ["instruction"],
        message: "candidate JSON call instruction must be well-formed Unicode",
      })
    }
  })

export const LocalEvalsetAuthoringSpecSchema = z
  .object({
    schema: z.literal("goppi.evalset_authoring_spec.v1"),
    /**
     * Also the draft's local alias, so it takes the alias grammar before anything is written. The
     * bound also keeps every private split salt record far below the size it is read back at.
     */
    evalset_id: LocalAliasSchema,
    created_at: z.string().datetime(),
    classification: z.enum(["synthetic_fixture", "curated_development"]),
    split_policy: AuthoringSplitPolicySchema,
    cases: z.array(LocalAuthoringCaseSchema).min(2).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((spec, context) => {
    if (
      spec.classification === "synthetic_fixture" &&
      !isFixableSplitSalt(spec.split_policy.salt)
    ) {
      context.addIssue({
        code: "custom",
        path: ["split_policy", "salt"],
        message: "a synthetic fixture salt must be a nonempty string",
      })
    }
    const ids = spec.cases.map(({ case_id: caseId }) => caseId)
    if (new Set(ids).size !== ids.length) {
      context.addIssue({ code: "custom", message: "authoring case IDs must be unique" })
    }
    const callCount = spec.cases.filter((evalCase) => evalCase.candidate_call !== undefined).length
    if (callCount > 0 && callCount !== spec.cases.length) {
      context.addIssue({
        code: "custom",
        path: ["cases"],
        message: "the first isolated JSON profile requires a call for every case",
      })
    }
  })

export type LocalEvalsetAuthoringSpec = z.infer<typeof LocalEvalsetAuthoringSpecSchema>

/** The authored spec after drafting bound each call to its private commitment nonce. */
export type PreparedLocalEvalsetAuthoringSpec = Readonly<
  Omit<LocalEvalsetAuthoringSpec, "cases"> & {
    cases: readonly Readonly<
      Omit<LocalEvalsetAuthoringSpec["cases"][number], "candidate_call"> & {
        candidate_call?: CandidateJsonCall
      }
    >[]
  }
>

export const LocalEvalsetApprovalSpecSchema = z
  .object({
    schema: z.literal("goppi.evalset_approval_spec.v1"),
    decision: z.literal("approved"),
    reviewer_id: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine(
        (value) => !/^(?:todo|tbd|placeholder|replace-me|your-name|unknown)$/i.test(value),
        "reviewer_id must identify the reviewer",
      ),
    decided_at: z.string().datetime(),
    leakage_checklist: LeakageChecklistSchema,
    case_ids: z.array(z.string().min(1)).min(1).readonly(),
  })
  .strict()
  .readonly()

export type LocalEvalsetApprovalSpec = z.infer<typeof LocalEvalsetApprovalSpecSchema>

const LEAKAGE_CHECKLIST_KEYS = LeakageChecklistSchema.unwrap().keyof().options

export type LocalEvalsetApprovalWorksheet = Readonly<{
  approval_spec_path: string
  approval_spec_status: "created" | "existing_preserved"
}>

export type AuthoredLocalEvalset = Readonly<{
  draft: EvalsetDraft
  partition: ReturnType<typeof partitionEvalset>["receipt"]
  public_case_ids: readonly string[]
  verifier_digests: Readonly<Record<string, string>>
  private_explore_digest: string
  private_confirm_digest: string
  split_salt_record: SplitSaltRecordState
}>

export type LocalPrivateCase = Readonly<{
  case_id: string
  instruction: string
  verifier_body: string
  verifier_digest: string
  outcome: "binary" | "scalar"
  candidate_call?: CandidateJsonCall
}>

export async function authorLocalEvalset(
  projectRoot: string,
  specInput: unknown,
  ports: LocalEvalsetAuthoringPorts,
): Promise<AuthoredLocalEvalset> {
  const authored = LocalEvalsetAuthoringSpecSchema.parse(specInput)
  assertNewJsonExpectedKeys(authored)
  const caseIds = authored.cases.map(({ case_id: caseId }) => caseId)
  const earlier = await enforceSplitAssignmentBoundary(projectRoot, {
    evalsetId: authored.evalset_id,
  })
  const retainedSyntheticSalt =
    authored.classification === "synthetic_fixture" &&
    authored.split_policy.salt === undefined &&
    earlier.origin === "synthetic_fixture_fixed"
      ? earlier.salt
      : undefined
  const boundAuthored =
    retainedSyntheticSalt === undefined
      ? authored
      : {
          ...authored,
          split_policy: { ...authored.split_policy, salt: retainedSyntheticSalt },
        }
  if (earlier.salt !== undefined && authored.split_policy.salt === undefined) {
    await enforceSplitAssignmentBoundary(projectRoot, {
      evalsetId: authored.evalset_id,
      salt: earlier.salt,
      ...(earlier.origin === undefined ? {} : { saltOrigin: earlier.origin }),
      assignmentPolicy: splitPolicyWith(boundAuthored, earlier.salt),
      caseIds,
    })
  }
  const assignmentPorts = {
    hasEarlierDraft: async (evalsetId: string) =>
      earlier.hasPriorAssignment || (await ports.hasEarlierDraft(evalsetId)),
  }
  const resolved: SplitSaltResolution = await resolveSplitSalt(
    projectRoot,
    boundAuthored,
    caseIds,
    assignmentPorts,
  )
  const claimed = await enforceSplitAssignmentBoundary(projectRoot, {
    evalsetId: authored.evalset_id,
    salt: resolved.salt,
    saltOrigin: resolved.origin,
    assignmentPolicy: splitPolicyWith(boundAuthored, resolved.salt),
    caseIds,
    claim: true,
    acceptGeneratedWinner: resolved.kind === "drawn",
  })
  const committed = await resolveSplitSalt(projectRoot, boundAuthored, caseIds, assignmentPorts)
  const spec = await prepareLocalEvalsetAuthoringSpec(projectRoot, boundAuthored)
  const prepared = prepareEvalset(spec, splitPolicyWith(boundAuthored, committed.salt))
  const splitSaltRecord: SplitSaltRecordState = claimed.record ?? "reused"
  // Both splits are nonempty: every salt was checked above, and the partition receipt requires it.
  const partition = partitionEvalset(prepared.evalset)

  const exploreById = new Map(spec.cases.map((evalCase) => [evalCase.case_id, evalCase]))
  const privateExplore = createPrivateExploreArtifact({
    evalset_digest: prepared.evalset.content_digest,
    explore_cases: partition.explore.map(({ case_id: caseId }) => {
      const authored = requiredCase(exploreById, caseId)
      const value = {
        case_id: caseId,
        verifier_body: authored.verifier_body,
        ...(authored.candidate_call === undefined
          ? {}
          : { candidate_call: authored.candidate_call }),
      }
      return { ...value, content_digest: calculatePrivateExploreCaseDigest(value) }
    }),
  })
  const privateConfirm = createPrivateConfirmArtifact({
    evalset_digest: prepared.evalset.content_digest,
    confirm_cases: partition.confirm.map(({ case_id: caseId }) => {
      const authored = requiredCase(exploreById, caseId)
      const value = {
        case_id: caseId,
        instruction: authored.instruction,
        verifier_body: authored.verifier_body,
        ...(authored.candidate_call === undefined
          ? {}
          : { candidate_call: authored.candidate_call }),
      }
      return { ...value, content_digest: calculatePrivateConfirmCaseDigest(value) }
    }),
  })
  const draft = createEvalsetDraft({
    schema: "goppi.evalset_draft.v1",
    evalset: prepared.evalset,
    private_confirm_digest: privateConfirm.content_digest,
    // Every salt goppi generated is marked, whether this draft kept it or reused it.
    ...(resolved.kind === "supplied" ? {} : { split_salt_origin: "csprng_generated" }),
  })
  const projectFile = localProjectFile(projectRoot)
  await storeEvalsetDraft(projectFile, draft, privateConfirm)
  await writeImmutableProjectJson(
    projectRoot,
    privateExplorePath(prepared.evalset.content_digest),
    privateExplore,
  )

  return {
    draft,
    partition: partition.receipt,
    public_case_ids: prepared.evalset.cases.map(({ case_id: caseId }) => caseId),
    verifier_digests: Object.fromEntries(
      prepared.evalset.cases.map((evalCase) => [
        evalCase.case_id,
        evalCase.verifier.verifier_digest,
      ]),
    ),
    private_explore_digest: privateExplore.content_digest,
    private_confirm_digest: privateConfirm.content_digest,
    split_salt_record: splitSaltRecord,
  }
}

function splitPolicyWith(authored: LocalEvalsetAuthoringSpec, salt: string): SplitPolicy {
  return SplitPolicySchema.parse({ ...authored.split_policy, salt })
}

/**
 * Publishes a review worksheet containing only facts fixed by the validated draft. The worksheet
 * is deliberately invalid for approval until a person supplies review identity, time, decision,
 * and independently verified checklist values.
 */
export async function prepareLocalEvalsetApprovalWorksheet(
  projectRoot: string,
  authored: AuthoredLocalEvalset,
): Promise<LocalEvalsetApprovalWorksheet> {
  const draft = authored.draft
  const caseIds = authored.public_case_ids
  const approvalSpecPath = `.goppi/authoring/evalset-approval-${draft.content_digest.slice("sha256:".length)}.json`
  const state = await ensurePrivateProjectJsonTemplate(projectRoot, approvalSpecPath, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "pending",
    reviewer_id: "TODO",
    decided_at: "TODO",
    leakage_checklist: Object.fromEntries(LEAKAGE_CHECKLIST_KEYS.map((key) => [key, false])),
    case_ids: caseIds,
  })
  return {
    approval_spec_path: approvalSpecPath,
    approval_spec_status: state === "created" ? "created" : "existing_preserved",
  }
}

export async function approveLocalEvalset(
  projectRoot: string,
  draftDigest: string,
  specInput: unknown,
): Promise<ApprovedEvalsetBundle> {
  const spec = LocalEvalsetApprovalSpecSchema.parse(specInput)
  const projectFile = localProjectFile(projectRoot)
  const draft = await loadEvalsetDraft(projectFile, draftDigest)
  const privateConfirm = (await loadPrivateConfirm(projectFile, draft.evalset.content_digest))
    .artifact
  const privateExplore = await loadPrivateExplore(projectRoot, draft.evalset.content_digest)
  verifyPrivateBindings(
    draft.evalset,
    partitionEvalset(draft.evalset).receipt,
    privateExplore,
    privateConfirm,
    draft.private_confirm_digest,
  )
  const validation = validateEvalsetDraft({
    draft,
    private_confirm_digest: privateConfirm.content_digest,
    private_confirm_case_ids: privateConfirm.confirm_cases.map(({ case_id: caseId }) => caseId),
  })
  const receipt = createEvalsetApprovalReceipt(draft, validation, {
    draft_digest: draftDigest,
    reviewer_id: spec.reviewer_id,
    leakage_checklist: spec.leakage_checklist,
    case_ids: spec.case_ids,
    decided_at: spec.decided_at,
  })
  await storeApprovedEvalset(
    projectFile,
    draft,
    receipt,
    validation.partition,
    validation.authoring,
  )
  return loadApprovedEvalset(projectFile, draftDigest)
}

export type LocalPrivateCaseReleaseOptions = Readonly<{
  /** One caller-owned allowance shared by approval and private-material reads. */
  readOptions?: ReadProjectFileOptions
  /**
   * Awaited after the private material is verified and before any case is
   * returned. A rejection releases nothing, so callers can make a durable
   * record a precondition of release.
   */
  beforeRelease?: (cases: readonly LocalPrivateCase[]) => Promise<void>
}>

export async function loadLocalPrivateCases(
  projectRoot: string,
  approvedInput: ApprovedEvalsetBundle | string,
  stageInput: DevelopmentStage,
  options: LocalPrivateCaseReleaseOptions = {},
): Promise<readonly LocalPrivateCase[]> {
  const stage = DevelopmentStageSchema.parse(stageInput)
  const approved = await loadApprovedEvalset(
    localProjectFile(projectRoot),
    typeof approvedInput === "string" ? approvedInput : approvedInput.receipt.draft_digest,
    options.readOptions,
  )
  if (
    typeof approvedInput !== "string" &&
    canonicalJson(approvedInput) !== canonicalJson(approved)
  ) {
    throw new LocalEvalsetAuthoringError("PRIVATE_MATERIAL_MISMATCH")
  }
  verifyPartitionReceipt(approved.evalset, approved.partition)
  const split = partitionForDevelopmentStage(stage)
  const materialById =
    split === "explore"
      ? await loadAndVerifyExplore(projectRoot, approved, options.readOptions)
      : await loadAndVerifyConfirm(projectRoot, approved, options.readOptions)
  const cases = approved.evalset.cases
    .filter((evalCase) =>
      split === "explore"
        ? approved.partition.explore_case_ids.includes(evalCase.case_id)
        : approved.partition.confirm_case_ids.includes(evalCase.case_id),
    )
    .map((evalCase) => {
      const material = requiredCase(materialById, evalCase.case_id)
      return {
        case_id: evalCase.case_id,
        instruction:
          split === "explore"
            ? evalCase.instruction
            : (material as PrivateConfirmArtifact["confirm_cases"][number]).instruction,
        verifier_body: material.verifier_body,
        verifier_digest: evalCase.verifier.verifier_digest,
        outcome: evalCase.verifier.outcome,
        ...(material.candidate_call === undefined
          ? {}
          : { candidate_call: material.candidate_call }),
      }
    })
  await options.beforeRelease?.(cases)
  return cases
}

/** Internal A/A path: the authenticated enrollment, not mutable approval files, is authoritative. */
export async function loadFrozenLocalExploreCases(
  projectRoot: string,
  frozenApproved: ApprovedEvalsetBundle,
  options: Readonly<{ maxBytes: number; readBudget: ReadProjectByteBudget }>,
): Promise<readonly LocalPrivateCase[]> {
  const ceiling = 8 * 1024 * 1024
  if (
    !Number.isSafeInteger(options.maxBytes) ||
    options.maxBytes < 1 ||
    options.maxBytes > ceiling ||
    !Number.isSafeInteger(options.readBudget.remainingBytes) ||
    options.readBudget.remainingBytes < 0 ||
    options.readBudget.remainingBytes > ceiling
  ) {
    throw new TypeError("FROZEN_EXPLORE_READ_LIMIT_INVALID")
  }
  const approved = z
    .strictObject({
      evalset: EvalsetSchema,
      receipt: EvalsetApprovalReceiptSchema,
      partition: PartitionReceiptSchema,
      authoring: AuthoringViewSchema,
    })
    .parse(frozenApproved)
  verifyPartitionReceipt(approved.evalset, approved.partition)
  if (
    approved.receipt.evalset_digest !== approved.evalset.content_digest ||
    approved.receipt.assignment_digest !== approved.partition.assignment_digest ||
    approved.receipt.case_ids.length !== approved.evalset.cases.length ||
    approved.evalset.cases.some((value) => !approved.receipt.case_ids.includes(value.case_id)) ||
    canonicalJson(approved.authoring) !== canonicalJson(createAuthoringView(approved.evalset))
  ) {
    throw new LocalEvalsetAuthoringError("PRIVATE_MATERIAL_MISMATCH")
  }
  const material = await loadPrivateExplore(projectRoot, approved.evalset.content_digest, {
    maxBytes: options.maxBytes,
    budget: options.readBudget,
  })
  verifyExploreBindings(approved.evalset, approved.partition, material)
  const materialById = new Map(material.explore_cases.map((value) => [value.case_id, value]))
  const publicById = new Map(approved.evalset.cases.map((value) => [value.case_id, value]))
  return approved.partition.explore_case_ids.map((caseId) => {
    const evalCase = publicById.get(caseId)
    if (evalCase === undefined) throw new LocalEvalsetAuthoringError("PRIVATE_MATERIAL_MISMATCH")
    const material = requiredCase(materialById, caseId)
    return {
      case_id: caseId,
      instruction: evalCase.instruction,
      verifier_body: material.verifier_body,
      verifier_digest: evalCase.verifier.verifier_digest,
      outcome: evalCase.verifier.outcome,
      ...(material.candidate_call === undefined ? {} : { candidate_call: material.candidate_call }),
    }
  })
}

function prepareEvalset(
  spec: PreparedLocalEvalsetAuthoringSpec,
  splitPolicy: SplitPolicy,
): Readonly<{ evalset: Evalset }> {
  const cases = spec.cases.map((authored): EvalCase => {
    const source = {
      ...authored.source,
      content_digest: calculateLocalSourceDigest(authored.source),
    }
    const verifier = {
      verifier_id: authored.verifier.verifier_id,
      verifier_digest: calculateVerifierLogicDigest({
        ...authored.verifier,
        protocol: "json_stdio_v2",
        verifier_body: authored.verifier_body,
      }),
      outcome: authored.verifier.outcome,
      deterministic: true as const,
    }
    const publicInstruction =
      assignSplit(authored.case_id, splitPolicy) === "confirm"
        ? PRIVATE_CONFIRM_INSTRUCTION_PLACEHOLDER
        : authored.instruction
    const withoutDigest = {
      case_id: authored.case_id,
      family: authored.family,
      instruction: publicInstruction,
      verifier,
      budget: authored.budget,
      source,
      ...(authored.candidate_call === undefined
        ? {}
        : { candidate_call_digest: calculateCandidateJsonCallDigest(authored.candidate_call) }),
    }
    return EvalCaseSchema.parse({
      ...withoutDigest,
      content_digest: calculateLocalCaseDigest(withoutDigest),
    })
  })
  const withoutDigest = {
    schema: "goppi.evalset.v1" as const,
    evalset_id: spec.evalset_id,
    created_at: spec.created_at,
    purpose: "development" as const,
    classification: spec.classification,
    reporting: { benchmark_claims: "prohibited" as const },
    split_policy: splitPolicy,
    cases,
  }
  return {
    evalset: EvalsetSchema.parse({
      ...withoutDigest,
      content_digest: calculateEvalsetDigest(withoutDigest),
    }),
  }
}

export function calculateLocalSourceDigest(source: {
  readonly kind: string
  readonly reference: string
}): string {
  return calculateLengthPrefixedSha256([
    "goppi:local-evalset-source-digest:v1",
    source.kind,
    source.reference,
  ])
}

export function calculateLocalCaseDigest(value: Omit<EvalCase, "content_digest">): string {
  return calculateLengthPrefixedSha256(["goppi:local-evalset-case-digest:v1", canonicalJson(value)])
}

export function calculatePrivateConfirmCaseDigest(value: {
  readonly case_id: string
  readonly instruction: string
  readonly verifier_body: string
  readonly candidate_call?: CandidateJsonCall
}): string {
  return calculateLengthPrefixedSha256([
    "goppi:private-confirm-case-digest:v1",
    value.case_id,
    value.instruction,
    value.verifier_body,
    ...(value.candidate_call === undefined
      ? []
      : ["candidate-call", calculateCandidateJsonCallDigest(value.candidate_call)]),
  ])
}

async function loadPrivateExplore(
  projectRoot: string,
  evalsetDigest: string,
  options: ReadProjectFileOptions = {},
): Promise<PrivateExploreArtifact> {
  return PrivateExploreArtifactSchema.parse(
    JSON.parse(await readProjectFile(projectRoot, privateExplorePath(evalsetDigest), options)),
  )
}

function verifyPrivateBindings(
  evalset: Evalset,
  partition: ApprovedEvalsetBundle["partition"],
  privateExplore: PrivateExploreArtifact,
  privateConfirm: PrivateConfirmArtifact,
  expectedPrivateConfirmDigest: string,
): void {
  verifyExploreBindings(evalset, partition, privateExplore)
  verifyConfirmBindings(evalset, partition, privateConfirm, expectedPrivateConfirmDigest)
}

function verifyExploreBindings(
  evalset: Evalset,
  partition: ApprovedEvalsetBundle["partition"],
  privateExplore: PrivateExploreArtifact,
): void {
  if (
    privateExplore.evalset_digest !== evalset.content_digest ||
    !sameOrderedIds(
      partition.explore_case_ids,
      privateExplore.explore_cases.map(({ case_id: caseId }) => caseId),
    )
  ) {
    throw new LocalEvalsetAuthoringError("PRIVATE_MATERIAL_MISMATCH")
  }
  const materialById = new Map(
    privateExplore.explore_cases.map((evalCase) => [evalCase.case_id, evalCase]),
  )
  for (const evalCase of evalset.cases.filter(({ case_id: caseId }) =>
    partition.explore_case_ids.includes(caseId),
  )) {
    verifyCaseBinding(evalCase, requiredCase(materialById, evalCase.case_id), true)
  }
}

function verifyConfirmBindings(
  evalset: Evalset,
  partition: ApprovedEvalsetBundle["partition"],
  privateConfirm: PrivateConfirmArtifact,
  expectedPrivateConfirmDigest: string,
): void {
  if (
    privateConfirm.evalset_digest !== evalset.content_digest ||
    privateConfirm.content_digest !== expectedPrivateConfirmDigest ||
    !sameOrderedIds(
      partition.confirm_case_ids,
      privateConfirm.confirm_cases.map(({ case_id: caseId }) => caseId),
    )
  ) {
    throw new LocalEvalsetAuthoringError("PRIVATE_MATERIAL_MISMATCH")
  }
  const materialById = new Map(
    privateConfirm.confirm_cases.map((evalCase) => [evalCase.case_id, evalCase]),
  )
  for (const evalCase of evalset.cases.filter(({ case_id: caseId }) =>
    partition.confirm_case_ids.includes(caseId),
  )) {
    verifyCaseBinding(evalCase, requiredCase(materialById, evalCase.case_id), false)
  }
}

function verifyCaseBinding(
  evalCase: EvalCase,
  material:
    | PrivateExploreArtifact["explore_cases"][number]
    | PrivateConfirmArtifact["confirm_cases"][number],
  isExplore: boolean,
): void {
  const instruction = isExplore
    ? evalCase.instruction
    : (material as PrivateConfirmArtifact["confirm_cases"][number]).instruction
  if (instruction.includes("\0")) {
    throw new LocalEvalsetAuthoringError("INSTRUCTION_NUL_UNSUPPORTED")
  }
  if (!isExplore && evalCase.instruction !== PRIVATE_CONFIRM_INSTRUCTION_PLACEHOLDER) {
    throw new LocalEvalsetAuthoringError("PRIVATE_MATERIAL_MISMATCH")
  }
  if (
    evalCase.verifier.verifier_digest !==
      calculateVerifierLogicDigest({
        verifier_id: evalCase.verifier.verifier_id,
        outcome: evalCase.verifier.outcome,
        protocol: "json_stdio_v2",
        verifier_body: material.verifier_body,
      }) ||
    (material.candidate_call === undefined
      ? evalCase.candidate_call_digest !== undefined
      : evalCase.candidate_call_digest !==
        calculateCandidateJsonCallDigest(material.candidate_call)) ||
    (isExplore && instruction === PRIVATE_CONFIRM_INSTRUCTION_PLACEHOLDER) ||
    evalCase.source.content_digest !== calculateLocalSourceDigest(evalCase.source) ||
    evalCase.content_digest !== calculateLocalCaseDigest(withoutCaseDigest(evalCase)) ||
    (!isExplore &&
      material.content_digest !==
        calculatePrivateConfirmCaseDigest({
          case_id: evalCase.case_id,
          instruction,
          verifier_body: material.verifier_body,
          ...(material.candidate_call === undefined
            ? {}
            : { candidate_call: material.candidate_call }),
        }))
  ) {
    throw new LocalEvalsetAuthoringError("PRIVATE_MATERIAL_MISMATCH")
  }
}

async function loadAndVerifyExplore(
  projectRoot: string,
  approved: ApprovedEvalsetBundle,
  options: ReadProjectFileOptions = {},
): Promise<ReadonlyMap<string, PrivateExploreArtifact["explore_cases"][number]>> {
  const artifact = await loadPrivateExplore(projectRoot, approved.evalset.content_digest, options)
  verifyExploreBindings(approved.evalset, approved.partition, artifact)
  return new Map(artifact.explore_cases.map((evalCase) => [evalCase.case_id, evalCase]))
}

async function loadAndVerifyConfirm(
  projectRoot: string,
  approved: ApprovedEvalsetBundle,
  options: ReadProjectFileOptions = {},
): Promise<ReadonlyMap<string, PrivateConfirmArtifact["confirm_cases"][number]>> {
  const projectFile = localProjectFile(projectRoot)
  const artifact = (await loadPrivateConfirm(projectFile, approved.evalset.content_digest, options))
    .artifact
  const draft = await loadEvalsetDraft(projectFile, approved.receipt.draft_digest, options)
  if (draft.evalset.content_digest !== approved.evalset.content_digest) {
    throw new LocalEvalsetAuthoringError("PRIVATE_MATERIAL_MISMATCH")
  }
  verifyConfirmBindings(
    approved.evalset,
    approved.partition,
    artifact,
    draft.private_confirm_digest,
  )
  return new Map(artifact.confirm_cases.map((evalCase) => [evalCase.case_id, evalCase]))
}

function withoutCaseDigest(evalCase: EvalCase): Omit<EvalCase, "content_digest"> {
  const { content_digest: _contentDigest, ...value } = evalCase
  return value
}

function sameOrderedIds(expected: readonly string[], actual: readonly string[]): boolean {
  return (
    expected.length === actual.length && expected.every((value, index) => value === actual[index])
  )
}

function requiredCase<T>(cases: ReadonlyMap<string, T>, caseId: string): T {
  const value = cases.get(caseId)
  if (value === undefined) throw new LocalEvalsetAuthoringError("PRIVATE_MATERIAL_MISMATCH")
  return value
}

function localProjectFile(projectRoot: string): string {
  return join(projectRoot, "goppi.project.json")
}

function privateExplorePath(evalsetDigest: string): string {
  return `.goppi/evalset/private/${evalsetDigest.slice("sha256:".length)}/explore.json`
}
