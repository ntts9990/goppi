import { createHash, createHmac } from "node:crypto"
import { lstat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import {
  EXTERNAL_SUBMISSION_MAX_BYTES,
  ExternalPairedSubmissionSchema,
  ExternalPairedSubmissionV2Schema,
  ExternalSubmissionExecutionSchema,
  ExternalSubmissionToolSchema,
  ExternalSubmissionTextSchema as text,
} from "../../contracts/external-paired-submission.js"
import { PORTABLE_PATH_SEGMENT } from "../../contracts/path-segment.js"
import { hasDuplicateJsonKey } from "../../contracts/strict-json-text.js"
import {
  CommonPairedInputSchema,
  ExternalPairedInputSchema,
} from "../../measurement/common-paired.js"
import {
  ProjectArtifactTooLargeError,
  projectFileExists,
  readProjectFile,
  readProjectFileBytes,
} from "../../project/artifacts.js"
import { ProjectError } from "../../project/errors.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { isMissing } from "../../project/private-filesystem.js"
import { runNativeProcess } from "../../runtime/native-kernel.js"
import {
  createAssessmentVerifierRequest,
  encodeAssessmentVerifierRequest,
  parseAssessmentVerifierResponse,
} from "../../verifier/assessment-protocol.js"
import { loadLocalIntegrityKey } from "../live-execution/integrity-key.js"
import { nativeAaDigest, sealNativeAa, verifyNativeAa } from "../local-aa/native-authentication.js"
import {
  ExternalPairedError,
  type FormatProblem,
  formatError,
  NOT_GRADED,
  NOTHING_STORED,
  SLOT_USED,
  submissionFormatProblem,
  usedSlotError,
} from "./external-paired-refusals.js"
import { compareExternalTools, ExternalToolComparisonSchema } from "./external-paired-tools.js"
import {
  isRepoHeadBundleRefusal,
  REPO_HEAD_BUNDLE_BASE64_MAX_LENGTH,
  REPO_HEAD_BUNDLE_MAX_BYTES,
  REPO_HEAD_STATIC_REFUSAL_TEXT,
  type RepoHeadCapture,
  RepoHeadCaptureSchema,
  type RepoHeadCase,
  RepoHeadCaseSchema,
  RepoHeadCountsByArmSchema,
  RepoHeadRowSchema,
} from "./repo-head-contract.js"
import {
  gradeRepoHeadSlot,
  prepareRepoHeadGrading,
  RepoHeadGradingStopped,
  RepoHeadGradingUnavailable,
  type RepoHeadHost,
} from "./repo-head-grader.js"
import {
  checkRepoHeadFiles,
  inspectRepoHeadBundle,
  RepoHeadReadUnavailable,
  repoHeadControlFiles,
} from "./repo-head-intake.js"

const id = z.string().regex(PORTABLE_PATH_SEGMENT)
const commit = z.string().regex(/^[a-f0-9]{40}$/u)
// The accepted JSON text can fill the input limit. The authenticated capture adds fixed
// identities and field names; the 2 KiB allowance bounds that internal serialization.
const INTERNAL_CAPTURE_MAX_BYTES = EXTERNAL_SUBMISSION_MAX_BYTES + 2_048
// The record of a `repo_head` slot also holds the accepted bundle as base64, and its identities.
const REPO_HEAD_CAPTURE_MAX_BYTES =
  INTERNAL_CAPTURE_MAX_BYTES + REPO_HEAD_BUNDLE_BASE64_MAX_LENGTH + 1_024
// At most 160 slots, each with a case ID and one digest.
const STARTED_MAX_BYTES = 262_144
const caseSchema = z
  .object({
    case_id: id,
    instruction: text.min(1),
    private_material: text,
    verifier_source: text.max(65_536),
    control_pass: text,
    control_fail: text,
  })
  .strict()
const planFields = {
  id,
  baseline_commit: commit,
  candidate_commit: commit,
  repeats: z.number().int().min(2).max(42),
}
function checkPlan(
  plan: Readonly<{ cases: readonly Readonly<{ case_id: string }>[]; repeats: number }>,
  context: z.RefinementCtx,
): void {
  if (new Set(plan.cases.map((item) => item.case_id)).size !== plan.cases.length)
    context.addIssue({ code: "custom", message: "duplicate case ID" })
  if (plan.cases.length * plan.repeats > 80)
    context.addIssue({ code: "custom", message: "planned case-repeat limit exceeded" })
}
export const ExternalPairedPlanSchema = z
  .object({
    schema: z.literal("goppi.external_paired_plan.v1"),
    ...planFields,
    cases: z.array(caseSchema).min(2).max(40),
  })
  .strict()
  .superRefine(checkPlan)
/**
 * A v2 plan takes every case of v1 and also `repo_head` cases. A v2 file with no `repo_head` case
 * is sealed as the v1 plan with the same content, so its digest is that of the v1 plan.
 */
export const ExternalPairedPlanV2Schema = z
  .object({
    schema: z.literal("goppi.external_paired_plan.v2"),
    ...planFields,
    cases: z
      .array(z.union([caseSchema, RepoHeadCaseSchema]))
      .min(2)
      .max(40),
  })
  .strict()
  .superRefine(checkPlan)
const planSchema = z.union([ExternalPairedPlanSchema, ExternalPairedPlanV2Schema])
type Plan = z.infer<typeof planSchema>
type PlanCase = Plan["cases"][number]
type TextCase = z.infer<typeof caseSchema>
const isRepoHead = (item: PlanCase): item is RepoHeadCase => "grader" in item
export const ExternalPairedSealSchema = z
  .object({
    schema: z.literal("goppi.external_paired_seal.v1"),
    plan: planSchema,
    grader_isolation: z.enum(["execute_only", "unreadable", "prompt_only"]),
    content_digest: z.string(),
    authentication_tag: z.string(),
  })
  .strict()
/** What the submitter declared. It never reaches a verifier, a verdict or an eosa input. */
const declarationShape = {
  tool: ExternalSubmissionToolSchema.nullable(),
  execution: ExternalSubmissionExecutionSchema.nullable(),
}
const submissionSchema = z
  .object({
    schema: z.literal("goppi.external_paired_capture.v1"),
    plan_digest: z.string(),
    case_id: id,
    arm: z.enum(["baseline", "candidate"]),
    repeat_index: z.number().int().nonnegative(),
    /** `not_submitted` is what a grading stores in an empty slot to close it. */
    status: z.enum(["submitted", "format_error", "not_submitted"]),
    artifact_kind: z.enum(["final_answer", "patch", "repo_head"]).nullable(),
    answer: text.nullable(),
    /** Only for a `repo_head` artifact. A record of another kind has no such key. */
    repo_head: RepoHeadCaptureSchema.optional(),
    ...declarationShape,
    content_digest: z.string(),
    authentication_tag: z.string(),
  })
  .strict()
  .refine(
    ({ artifact_kind, repo_head, status }) =>
      (artifact_kind === "repo_head") === (repo_head !== undefined) &&
      (repo_head === undefined || (status === "submitted") === (repo_head.refusal === null)),
    { message: "a repo_head record differs from its status" },
  )
type Capture = z.infer<typeof submissionSchema>
/** A record as a grading holds it for every slot: without the bundle, which can be 32 MiB. */
type HeldCapture = Omit<Capture, "repo_head"> & { repo_head?: Omit<RepoHeadCapture, "bundle"> }
const gradingStartedSchema = z
  .object({
    schema: z.literal("goppi.external_paired_grading_started.v1"),
    plan_digest: z.string(),
    slots: z.array(
      z
        .object({
          case_id: id,
          arm: z.enum(["baseline", "candidate"]),
          repeat_index: z.number().int().nonnegative(),
          capture: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
        })
        .strict(),
    ),
    content_digest: z.string(),
    authentication_tag: z.string(),
  })
  .strict()
type GradingStarted = z.infer<typeof gradingStartedSchema>
const graderIsolationSchema = z.enum(["execute_only", "unreadable", "prompt_only"])
export type GraderIsolation = z.infer<typeof graderIsolationSchema>

/** Only Goppi's own observed access check may strengthen an isolation claim. */
export function graderIsolationFromObservation(observation: {
  checked_by_goppi: boolean
  candidate_can_execute: boolean
  candidate_can_read_grader: boolean
  candidate_can_read_cases: boolean
}): GraderIsolation {
  if (!observation.checked_by_goppi) return "prompt_only"
  if (!observation.candidate_can_read_grader && !observation.candidate_can_read_cases)
    return "unreadable"
  if (observation.candidate_can_execute && !observation.candidate_can_read_grader)
    return "execute_only"
  return "prompt_only"
}

const defaultIsolation = graderIsolationFromObservation({
  checked_by_goppi: false,
  candidate_can_execute: false,
  candidate_can_read_grader: true,
  candidate_can_read_cases: true,
})
const base = (planId: string) => `.goppi/external-paired/${id.parse(planId)}`
const capturePath = (planId: string, caseId: string, arm: string, repeat: number) =>
  `${base(planId)}/submissions/${id.parse(caseId)}-${arm}-${repeat}.json`
/** Its presence closes the submissions. Its content is not used, so it is not signed. */
const closedPath = (planId: string) => `${base(planId)}/submissions-closed.json`
const startedPath = (planId: string) => `${base(planId)}/grading-started.json`
const sha = (value: string | Uint8Array) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`
export async function sealExternalPaired(root: string, specPath: string) {
  const spec = planSchema.parse(
    JSON.parse(await readProjectFile(root, specPath, { maxBytes: 8_388_608 })),
  )
  const plan: Plan =
    spec.schema === "goppi.external_paired_plan.v2" && !spec.cases.some(isRepoHead)
      ? ExternalPairedPlanSchema.parse({ ...spec, schema: "goppi.external_paired_plan.v1" })
      : spec
  // A control is a repository that Goppi builds, so it passes the rules of a submitted tree.
  for (const item of plan.cases) {
    if (!isRepoHead(item)) continue
    const control = item.control_submission
    const refusal = checkRepoHeadFiles(repoHeadControlFiles(control), control.build_script)
    if (refusal !== null)
      throw new ExternalPairedError("EXTERNAL_PAIRED_CONTROL_SUBMISSION_INVALID", {
        remediation: `Case ${item.case_id}: the files of control_submission are refused: ${refusal}. ${REPO_HEAD_STATIC_REFUSAL_TEXT[refusal]} Correct the plan file and seal it again. Nothing was sealed.`,
      })
  }
  const key = await loadLocalIntegrityKey(root, { create: true })
  const sealed = sealNativeAa(
    ExternalPairedSealSchema,
    "external-paired-seal",
    {
      schema: "goppi.external_paired_seal.v1",
      plan,
      grader_isolation: defaultIsolation,
    },
    key,
  )
  await writeImmutableProjectJson(root, `${base(plan.id)}/seal.json`, sealed)
  return {
    schema: "goppi.external_paired_seal_result.v1",
    id: plan.id,
    plan_digest: sealed.content_digest,
    planned_slots: plan.cases.length * plan.repeats * 2,
    evidence_grade: "external_submission",
    grader_isolation: defaultIsolation,
    human_review: "required",
  }
}

async function readSeal(root: string, planId: string) {
  const key = await loadLocalIntegrityKey(root, { create: false })
  const raw = JSON.parse(
    await readProjectFile(root, `${base(planId)}/seal.json`, { maxBytes: 8_500_000 }),
  )
  const sealed = verifyNativeAa(ExternalPairedSealSchema, "external-paired-seal", raw, key)
  if (
    sealed.content_digest !==
    nativeAaDigest("external-paired-seal", {
      schema: sealed.schema,
      plan: sealed.plan,
      grader_isolation: sealed.grader_isolation,
    })
  )
    throw new ExternalPairedError("EXTERNAL_PAIRED_SEAL_INVALID")
  return { sealed, key }
}

type RepoHeadArtifact = Pick<RepoHeadCapture, "commit" | "bundle_digest" | "build_script">
type ReadSubmission = Pick<Capture, "tool" | "execution"> &
  (
    | { artifact_kind: "final_answer" | "patch"; answer: string }
    | { artifact_kind: "repo_head"; artifact: RepoHeadArtifact }
  )

/**
 * A format problem is an error that the slot records. A valid v2 file for another slot is refused
 * before anything is recorded, so the slot stays open for the right file.
 */
function readSubmission(
  content: string,
  slot: { caseId: string; arm: string; repeat: number },
): ReadSubmission | { problem: FormatProblem } {
  let json: unknown
  try {
    json = JSON.parse(content)
  } catch {
    return { problem: { text: "The file is not valid JSON.", invalidFields: [] } }
  }
  const v1 = ExternalPairedSubmissionSchema.safeParse(json)
  if (v1.success)
    return {
      artifact_kind: v1.data.artifact_kind,
      answer: v1.data.answer,
      tool: null,
      execution: null,
    }
  const v2 = ExternalPairedSubmissionV2Schema.safeParse(json)
  if (!v2.success) return { problem: submissionFormatProblem(json) }
  const { case_id, arm, repeat_index, artifact, tool, execution = null } = v2.data
  const invalidFields = [
    ...(case_id === slot.caseId ? [] : ["case_id"]),
    ...(arm === slot.arm ? [] : ["arm"]),
    ...(repeat_index === slot.repeat ? [] : ["repeat_index"]),
  ]
  if (invalidFields.length > 0)
    throw new ExternalPairedError("EXTERNAL_PAIRED_SUBMISSION_SLOT_MISMATCH", { invalidFields })
  if (artifact.kind === "repo_head") {
    const { commit, bundle_digest, build_script } = artifact
    return {
      artifact_kind: "repo_head",
      artifact: { commit, bundle_digest, build_script },
      tool,
      execution,
    }
  }
  return { artifact_kind: artifact.kind, answer: artifact.text, tool, execution }
}

/**
 * Reads the bundle of a `repo_head` artifact without running anything in it. Each refusal here
 * records nothing: the file is absent, is not the declared one, is not a bundle that holds the
 * commit, or this host could not read it. Only a refusal of the tree is returned to be recorded:
 * Git read the whole tree of the declared commit, so the refusal is a property of the submitted
 * files and not of the file that carried them or of this host.
 */
async function readRepoHeadSubmission(
  root: string,
  artifact: RepoHeadArtifact,
  bundlePath: string | undefined,
): Promise<RepoHeadCapture> {
  if (bundlePath === undefined) throw new ExternalPairedError("EXTERNAL_PAIRED_BUNDLE_REQUIRED")
  const bundle = await readProjectFileBytes(root, bundlePath, {
    maxBytes: REPO_HEAD_BUNDLE_MAX_BYTES,
  }).catch((cause: unknown) => {
    throw cause instanceof ProjectArtifactTooLargeError
      ? new ExternalPairedError("EXTERNAL_PAIRED_BUNDLE_TOO_LARGE")
      : new ExternalPairedError("EXTERNAL_PAIRED_BUNDLE_UNREADABLE")
  })
  // The hash decides before Git opens the file.
  if (sha(bundle) !== artifact.bundle_digest)
    throw new ExternalPairedError("EXTERNAL_PAIRED_BUNDLE_DIGEST_MISMATCH")
  const { commit, bundle_digest, build_script } = artifact
  const refusal = await inspectRepoHeadBundle({ bundle, commit, buildScript: build_script }).catch(
    (cause: unknown) => {
      if (!(cause instanceof RepoHeadReadUnavailable)) throw cause
      throw new ExternalPairedError("EXTERNAL_PAIRED_BUNDLE_READ_UNAVAILABLE", {
        remediation: `${BUNDLE_READ_UNAVAILABLE[cause.code]} ${NOTHING_STORED}`,
      })
    },
  )
  if (refusal !== null && isRepoHeadBundleRefusal(refusal))
    throw new ExternalPairedError("EXTERNAL_PAIRED_BUNDLE_INVALID", {
      remediation: `Goppi could not take the commit from the bundle: ${refusal}. ${REPO_HEAD_STATIC_REFUSAL_TEXT[refusal]} Goppi ran nothing from the bundle. ${NOTHING_STORED}`,
    })
  return {
    commit,
    bundle_digest,
    build_script,
    bundle_bytes: bundle.byteLength,
    refusal,
    bundle: refusal === null ? bundle.toString("base64") : null,
  }
}

const BUNDLE_READ_UNAVAILABLE = {
  git_unavailable:
    "Goppi found no Git that it can use to read the bundle. Install Git 2.45 or later at /usr/bin/git, /usr/local/bin/git or /opt/homebrew/bin/git.",
  read_time_limit:
    "Git did not read the bundle in the time limit. Submit again when this computer has less work.",
  host_failed:
    "Goppi could not make a temporary directory to read the bundle. Make sure that the temporary directory of this computer is writable and has space.",
} as const satisfies Record<RepoHeadReadUnavailable["code"], string>

export async function submitExternalPaired(input: {
  root: string
  planId: string
  caseId: string
  arm: "baseline" | "candidate"
  repeat: number
  inputPath: string
  /** The bundle file of a `repo_head` artifact. */
  bundlePath?: string
}) {
  const { sealed, key } = await readSeal(input.root, input.planId)
  const item = sealed.plan.cases.find((item) => item.case_id === input.caseId)
  const repeatInPlan =
    Number.isInteger(input.repeat) && input.repeat >= 0 && input.repeat < sealed.plan.repeats
  const invalidFields = [
    ...(item !== undefined ? [] : ["--case"]),
    ...(repeatInPlan ? [] : ["--repeat"]),
  ]
  if (item === undefined || invalidFields.length > 0)
    throw new ExternalPairedError("EXTERNAL_PAIRED_SLOT_INVALID", { invalidFields })
  if (await projectFileExists(input.root, `${base(input.planId)}/report.json`))
    throw new ExternalPairedError("EXTERNAL_PAIRED_ALREADY_GRADED")
  if (await projectFileExists(input.root, closedPath(input.planId))) throw startedError()
  const content = await readProjectFile(input.root, input.inputPath, {
    maxBytes: EXTERNAL_SUBMISSION_MAX_BYTES,
  })
  const read = readSubmission(content, input)
  const problem = "problem" in read ? read.problem : undefined
  const parsed = "problem" in read ? undefined : read
  let repoHead: RepoHeadCapture | undefined
  if (parsed !== undefined) {
    // A valid file of the other kind is the wrong file for this case, as one for another slot is.
    if ((parsed.artifact_kind === "repo_head") !== isRepoHead(item))
      throw new ExternalPairedError("EXTERNAL_PAIRED_ARTIFACT_KIND_MISMATCH", {
        remediation: `Case ${item.case_id} takes ${isRepoHead(item) ? "a repo_head artifact with its bundle file" : "a final_answer or patch artifact"}. This file holds a ${parsed.artifact_kind} artifact. ${NOTHING_STORED}`,
      })
    if (parsed.artifact_kind === "repo_head")
      repoHead = await readRepoHeadSubmission(input.root, parsed.artifact, input.bundlePath)
    else if (input.bundlePath !== undefined)
      throw new ExternalPairedError("EXTERNAL_PAIRED_BUNDLE_UNEXPECTED")
  }
  const refusal = repoHead?.refusal ?? null
  const refusedFiles: FormatProblem | undefined =
    refusal === null
      ? undefined
      : {
          text: `Goppi refused the files of the commit: ${refusal}. ${REPO_HEAD_STATIC_REFUSAL_TEXT[refusal]}`,
          invalidFields: [],
        }
  const capture = sealNativeAa(
    submissionSchema,
    "external-paired-capture",
    {
      schema: "goppi.external_paired_capture.v1",
      plan_digest: sealed.content_digest,
      case_id: input.caseId,
      arm: input.arm,
      repeat_index: input.repeat,
      status: parsed === undefined || refusal !== null ? "format_error" : "submitted",
      artifact_kind: parsed?.artifact_kind ?? null,
      answer: parsed !== undefined && "answer" in parsed ? parsed.answer : null,
      ...(repoHead === undefined ? {} : { repo_head: repoHead }),
      tool: parsed?.tool ?? null,
      execution: parsed?.execution ?? null,
    },
    key,
  )
  if (Buffer.byteLength(`${canonicalJson(capture)}\n`) > captureLimit(item))
    throw new ExternalPairedError("EXTERNAL_PAIRED_CAPTURE_TOO_LARGE")
  const slot = { case_id: input.caseId, arm: input.arm, repeat_index: input.repeat }
  await writeImmutableProjectJson(
    input.root,
    capturePath(input.planId, input.caseId, input.arm, input.repeat),
    capture,
  ).catch(async (cause: unknown) => {
    // A grading can store its mark after the check above. From there the slot's own file decides,
    // because it is created only once: this submission is stored and graded, or it is refused.
    if (isConflict(cause)) {
      const stored = await readStored(input.root, sealed.plan, slot)
      if (stored !== null) {
        const { status } = authenticateCapture(stored, slot, { sealed, key })
        if (status === "not_submitted") throw startedError()
        throw usedSlotError(status, problem ?? refusedFiles)
      }
    }
    throw cause
  })
  if (problem !== undefined) throw formatError(problem)
  if (refusedFiles !== undefined)
    throw new ExternalPairedError("EXTERNAL_PAIRED_REPO_HEAD_REFUSED", {
      remediation: `${refusedFiles.text} Goppi ran nothing. ${SLOT_USED}`,
    })
  return {
    schema: "goppi.external_paired_capture_result.v1",
    id: input.planId,
    case_id: input.caseId,
    arm: input.arm,
    repeat_index: input.repeat,
    status: "submitted",
    verdict_disclosed: false,
  }
}

type Arm = z.infer<typeof ExternalPairedInputSchema>["cases"][number]["baseline"]
const rowSchema = z
  .object({
    case_id: id,
    arm: z.enum(["baseline", "candidate"]),
    repeat_index: z.number().int().nonnegative(),
    /**
     * `build_failure` and `infrastructure_failure` are outcomes of a `repo_head` case only. A build
     * failure is the submission's and has no verdict. An infrastructure failure is this host's.
     */
    status: z.enum([
      "observed",
      "missing",
      "format_error",
      "grader_failure",
      "build_failure",
      "infrastructure_failure",
    ]),
    value: z.union([z.literal(0), z.literal(1), z.null()]),
    grader_isolation: graderIsolationSchema,
    /** Only in a row of a `repo_head` case whose slot is not empty. */
    repo_head: RepoHeadRowSchema.optional(),
    ...declarationShape,
  })
  .strict()
  .refine(
    ({ status, repo_head }) =>
      (status !== "build_failure" && status !== "infrastructure_failure") ||
      repo_head !== undefined,
    { message: "only a repo_head row has a build or infrastructure failure" },
  )
type Row = z.infer<typeof rowSchema>
const reportSchema = z
  .object({
    schema: z.literal("goppi.external_paired_report.v1"),
    plan_digest: z.string(),
    evidence_grade: z.literal("external_submission"),
    grader_isolation: graderIsolationSchema,
    human_review: z.literal("required"),
    baseline_commit: commit,
    candidate_commit: commit,
    rows: z.array(rowSchema),
    // The last two counts and `counts_by_arm` are only in the report of a plan that has a
    // `repo_head` case. The report of another plan keeps its earlier form.
    counts: z
      .object({
        missing: z.number(),
        format_error: z.number(),
        grader_failure: z.number(),
        observed: z.number(),
        build_failure: z.number().optional(),
        infrastructure_failure: z.number().optional(),
      })
      .strict(),
    counts_by_arm: RepoHeadCountsByArmSchema.optional(),
    // Submitted slots only. `no_cost` is an unknown cost, not a zero cost.
    cost_declarations: z.object({ declared: z.number(), no_cost: z.number() }).strict(),
    // Absent in a report from before this field, and when no submission declares a tool.
    tool_comparison: ExternalToolComparisonSchema.optional(),
    common_input: z.union([CommonPairedInputSchema, ExternalPairedInputSchema]),
    common_input_digest: z.string(),
    pair_binary_input: z.json(),
    pair_binary_input_digest: z.string(),
    common_input_path: z.string(),
    pair_binary_input_path: z.string(),
    content_digest: z.string(),
    authentication_tag: z.string(),
  })
  .strict()

export async function inspectExternalPaired(root: string, planId: string) {
  const { sealed, key } = await readSeal(root, planId)
  const text = await readProjectFile(root, `${base(planId)}/report.json`, { maxBytes: 8_388_608 })
  const raw = JSON.parse(text)
  if (hasDuplicateJsonKey(text)) throw new ExternalPairedError("EXTERNAL_PAIRED_REPORT_INVALID")
  const report = verifyNativeAa(reportSchema, "external-paired-report", raw, key)
  const { authentication_tag: _tag, content_digest, ...payload } = report
  if (
    content_digest !== nativeAaDigest("external-paired-report", payload) ||
    report.plan_digest !== sealed.content_digest ||
    report.grader_isolation !== sealed.grader_isolation
  )
    throw new ExternalPairedError("EXTERNAL_PAIRED_REPORT_INVALID")
  const commonPath = `${base(planId)}/common-input.json`
  const pairPath = `${base(planId)}/pair-binary-input.json`
  if (
    report.common_input_path !== resolve(root, commonPath) ||
    report.pair_binary_input_path !== resolve(root, pairPath)
  )
    throw new ExternalPairedError("EXTERNAL_PAIRED_REPORT_INVALID", {
      remediation:
        "The report is for a project in a different directory. It holds the full paths of its eosa input files, so you cannot use it after you move or copy the project. Run the command in the original directory, or move the project back there.",
    })
  const commonBytes = await readProjectFile(root, commonPath, { maxBytes: 8_388_608 })
  const pairBytes = await readProjectFile(root, pairPath, { maxBytes: 8_388_608 })
  if (
    commonBytes !== `${canonicalJson(report.common_input)}\n` ||
    pairBytes !== `${canonicalJson(report.pair_binary_input)}\n` ||
    sha(commonBytes) !== report.common_input_digest ||
    sha(pairBytes) !== report.pair_binary_input_digest
  )
    throw new ExternalPairedError("EXTERNAL_PAIRED_EXPORT_INVALID")
  return report
}

type Sealed = Awaited<ReturnType<typeof readSeal>>
type Slot = Omit<GradingStarted["slots"][number], "capture">

function plannedSlots(plan: Plan): Slot[] {
  return plan.cases.flatMap(({ case_id }) =>
    Array.from({ length: plan.repeats }, (_, repeat_index) =>
      (["baseline", "candidate"] as const).map((arm) => ({ case_id, arm, repeat_index })),
    ).flat(),
  )
}

const captureLimit = (item: PlanCase | undefined) =>
  item !== undefined && isRepoHead(item) ? REPO_HEAD_CAPTURE_MAX_BYTES : INTERNAL_CAPTURE_MAX_BYTES

async function readStored(root: string, plan: Plan, slot: Slot): Promise<string | null> {
  const path = capturePath(plan.id, slot.case_id, slot.arm, slot.repeat_index)
  const item = plan.cases.find((item) => item.case_id === slot.case_id)
  try {
    return await readProjectFile(root, path, { maxBytes: captureLimit(item) })
  } catch (cause) {
    if (isMissing(cause)) return null
    throw cause
  }
}

function authenticateCapture(stored: string, slot: Slot, { sealed, key }: Sealed) {
  const capture = verifyNativeAa(
    submissionSchema,
    "external-paired-capture",
    JSON.parse(stored),
    key,
  )
  const { authentication_tag: _tag, content_digest, ...payload } = capture
  const item = sealed.plan.cases.find((item) => item.case_id === slot.case_id)
  if (
    content_digest !== nativeAaDigest("external-paired-capture", payload) ||
    capture.plan_digest !== sealed.content_digest ||
    capture.case_id !== slot.case_id ||
    capture.arm !== slot.arm ||
    capture.repeat_index !== slot.repeat_index ||
    item === undefined ||
    // A case takes one kind of artifact, so a record of the other kind is not of this plan.
    (capture.artifact_kind !== null && (capture.artifact_kind === "repo_head") !== isRepoHead(item))
  )
    throw new ExternalPairedError("EXTERNAL_PAIRED_CAPTURE_INVALID")
  const head = capture.repo_head
  if (head !== undefined && head.bundle !== null) {
    // The stored bundle is the one whose hash the submission declared.
    const bundle = Buffer.from(head.bundle, "base64")
    if (bundle.byteLength !== head.bundle_bytes || sha(bundle) !== head.bundle_digest)
      throw new ExternalPairedError("EXTERNAL_PAIRED_CAPTURE_INVALID")
  }
  return capture
}

/** The hash of a stored record and its authenticated content without the bundle. */
function holdCapture(
  stored: string,
  slot: Slot,
  seal: Sealed,
): Readonly<{ digest: string; capture: HeldCapture }> {
  const { repo_head, ...capture } = authenticateCapture(stored, slot, seal)
  if (repo_head === undefined) return { digest: sha(stored), capture }
  const { bundle: _bundle, ...head } = repo_head
  return { digest: sha(stored), capture: { ...capture, repo_head: head } }
}

/** Stores a closing record in an empty slot, or returns the submission that was stored first. */
async function closeSlot(root: string, slot: Slot, seal: Sealed): Promise<string> {
  const { plan } = seal.sealed
  const closing = sealNativeAa(
    submissionSchema,
    "external-paired-capture",
    {
      schema: "goppi.external_paired_capture.v1",
      plan_digest: seal.sealed.content_digest,
      ...slot,
      status: "not_submitted",
      artifact_kind: null,
      answer: null,
      tool: null,
      execution: null,
    },
    seal.key,
  )
  const path = capturePath(plan.id, slot.case_id, slot.arm, slot.repeat_index)
  await writeImmutableProjectJson(root, path, closing).catch((cause: unknown) => {
    if (!isConflict(cause)) throw cause
  })
  const stored = await readStored(root, plan, slot)
  if (stored === null)
    throw new ExternalPairedError("EXTERNAL_PAIRED_CAPTURE_INVALID", {
      remediation:
        "A slot file was removed while paired-grade closed the submissions. The submissions stay closed. Find out what removed the file. If the slot had a submission, restore its file with mode 0600. Then run paired-grade again.",
    })
  return stored
}

const isConflict = (cause: unknown) =>
  cause instanceof ProjectError && cause.code === "IMMUTABLE_CONFLICT"

const startedError = () => new ExternalPairedError("EXTERNAL_PAIRED_GRADING_STARTED")

const STARTED_LABEL = "the record of the started grading"
const slotLabel = (slot: Slot) => `case ${slot.case_id}, ${slot.arm}, repeat ${slot.repeat_index}`

function changedError(changed: readonly string[]): ExternalPairedError {
  return new ExternalPairedError("EXTERNAL_PAIRED_CHANGED_DURING_GRADING", {
    remediation: `Changed since grading started: ${changed.join("; ")}. No report was written. Find out what changed these files. Restore the original files with mode 0600 and grade again, or seal the plan under a new ID and submit the answers again.`,
  })
}

/** A file with another mode is not read, so its mode is what a person must correct first. */
async function withMode(root: string, path: string, label: string): Promise<string> {
  const stats = await lstat(join(root, path)).catch(() => null)
  const mode = stats === null ? 0o600 : stats.mode & 0o777
  if (mode === 0o600) return label
  return `${label} (its file mode is ${mode.toString(8).padStart(4, "0")} and must be 0600)`
}

const changedSlot = (root: string, planId: string, slot: Slot) =>
  withMode(root, capturePath(planId, slot.case_id, slot.arm, slot.repeat_index), slotLabel(slot))

async function readStarted(
  root: string,
  planId: string,
  key: Uint8Array,
): Promise<GradingStarted | null> {
  if (!(await projectFileExists(root, startedPath(planId)))) return null
  try {
    const raw = JSON.parse(
      await readProjectFile(root, startedPath(planId), { maxBytes: STARTED_MAX_BYTES }),
    )
    return verifyNativeAa(gradingStartedSchema, "external-paired-grading-started", raw, key)
  } catch {
    throw changedError([await withMode(root, startedPath(planId), STARTED_LABEL)])
  }
}

/**
 * Compares the stored files with the record. A program that ran in between can change them.
 * `plan` is the plan that this grading authenticated at its start.
 */
async function refuseChange(root: string, plan: Plan, started: GradingStarted): Promise<void> {
  const changed: string[] = []
  // Writing the same bytes again checks the record, and puts it back when it was removed.
  const record = await writeImmutableProjectJson(root, startedPath(plan.id), started).catch(
    () => "changed",
  )
  if (record !== "existing") changed.push(await withMode(root, startedPath(plan.id), STARTED_LABEL))
  const digest = await readSeal(root, plan.id).then(
    ({ sealed }) => sealed.content_digest,
    () => "unreadable",
  )
  if (digest !== started.plan_digest)
    changed.push(await withMode(root, `${base(plan.id)}/seal.json`, "the sealed plan"))
  for (const slot of started.slots) {
    const capture = await readStored(root, plan, slot).then(
      (stored) => (stored === null ? "removed" : sha(stored)),
      () => "unreadable",
    )
    if (capture !== slot.capture) changed.push(await changedSlot(root, plan.id, slot))
  }
  if (changed.length > 0) throw changedError(changed)
}

/** The first of two gradings at the same time keeps its files. The other ends with that report. */
async function keepFirstGrading(root: string, planId: string, write: () => Promise<void>) {
  try {
    await write()
  } catch (cause) {
    if (!isConflict(cause)) throw cause
    if (!(await projectFileExists(root, `${base(planId)}/report.json`)))
      throw new ExternalPairedError("EXTERNAL_PAIRED_OTHER_GRADING", {
        remediation: `Another grading of this assessment stored a different result first. Wait until it ends, then run paired-show. If no other grading runs, one was stopped before its report: remove common-input.json and pair-binary-input.json from ${base(planId)} and grade again.`,
      })
  }
  return inspectExternalPaired(root, planId)
}

export type ExternalPairedGradingOptions = Readonly<{
  /** The configured Docker CLI for `repo_head` cases; `docker` on the host PATH when absent. */
  dockerExecutable?: string
  /** Stops the grading of `repo_head` slots. A stopped grading writes no report. */
  signal?: AbortSignal
}>

const REPO_HEAD_HOST_UNAVAILABLE = {
  git_unavailable: [
    "EXTERNAL_PAIRED_GIT_UNAVAILABLE",
    "Goppi found no Git that it can use to read the submitted bundles. Install Git 2.45 or later at /usr/bin/git, /usr/local/bin/git or /opt/homebrew/bin/git.",
  ],
  docker_executable_unavailable: [
    "EXTERNAL_PAIRED_DOCKER_UNAVAILABLE",
    "Goppi found no Docker CLI, which a repo_head case needs. Install Docker, or set GOPPI_DOCKER_EXECUTABLE to the path of the Docker CLI.",
  ],
  docker_unavailable: [
    "EXTERNAL_PAIRED_DOCKER_UNAVAILABLE",
    "The Docker daemon did not answer, and a repo_head case needs it. Start Docker.",
  ],
  image_unavailable: [
    "EXTERNAL_PAIRED_IMAGE_UNAVAILABLE",
    "Docker does not have the sealed image of a repo_head case. Goppi never pulls an image. Pull the image with docker pull.",
  ],
  image_identity_mismatch: [
    "EXTERNAL_PAIRED_IMAGE_UNAVAILABLE",
    "Docker has an image for the sealed reference of a repo_head case, but not under that exact repository digest, or it is not a Linux image. Pull the sealed reference with docker pull.",
  ],
} as const satisfies Record<RepoHeadGradingUnavailable["code"], readonly [string, string]>

/**
 * What the submitted `repo_head` slots among these records need on this host. A refusal here
 * comes before the grading closes a slot, so the operator can correct the host and lose nothing.
 */
async function prepareRepoHeadHost(
  plan: Plan,
  captures: readonly HeldCapture[],
  options: ExternalPairedGradingOptions,
  known: RepoHeadHost | null,
): Promise<RepoHeadHost | null> {
  const needed = new Set<string>()
  for (const capture of captures) {
    const item = plan.cases.find((item) => item.case_id === capture.case_id)
    if (capture.status === "submitted" && item !== undefined && isRepoHead(item))
      needed.add(item.image)
  }
  const images = [...needed].filter((image) => known?.images.has(image) !== true)
  if (images.length === 0) return known
  try {
    const host = await prepareRepoHeadGrading({
      dockerExecutable: options.dockerExecutable,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      images,
    })
    return { docker: host.docker, images: new Map([...(known?.images ?? []), ...host.images]) }
  } catch (cause) {
    if (!(cause instanceof RepoHeadGradingUnavailable)) throw cause
    const [code, remediation] = REPO_HEAD_HOST_UNAVAILABLE[cause.code]
    throw new ExternalPairedError(code, {
      remediation: `${remediation}${cause.image === null ? "" : ` Image: ${cause.image}.`} ${NOT_GRADED}`,
    })
  }
}

/** What Goppi observed when submitted code ran only in containers that passed its inspection. */
const containedIsolation = graderIsolationFromObservation({
  checked_by_goppi: true,
  candidate_can_execute: false,
  candidate_can_read_grader: false,
  candidate_can_read_cases: false,
})

export async function gradeExternalPaired(
  root: string,
  planId: string,
  options: ExternalPairedGradingOptions = {},
) {
  if (await projectFileExists(root, `${base(planId)}/report.json`))
    return inspectExternalPaired(root, planId)
  try {
    return await gradeSealed(root, planId, options)
  } catch (cause) {
    if (!(cause instanceof RepoHeadGradingStopped)) throw cause
    throw new ExternalPairedError("EXTERNAL_PAIRED_GRADING_STOPPED")
  }
}

async function gradeSealed(root: string, planId: string, options: ExternalPairedGradingOptions) {
  const seal = await readSeal(root, planId)
  const { sealed, key } = seal
  const { plan } = sealed
  const earlier = await readStarted(root, planId, key)
  if (earlier !== null) await refuseChange(root, plan, earlier)
  // Every capture is read before the first verifier starts, because a verifier can change files.
  const slots = []
  for (const slot of plannedSlots(plan)) {
    const stored = await readStored(root, plan, slot)
    slots.push({ slot, found: stored === null ? null : holdCapture(stored, slot, seal) })
  }
  // A host that cannot build the submitted `repo_head` slots refuses the grading here, before the
  // mark, so the submissions stay open while the operator corrects the host.
  const found = slots.flatMap((item) => (item.found === null ? [] : [item.found.capture]))
  let host = await prepareRepoHeadHost(plan, found, options, null)
  // The signal can change at each wait, so each check reads it again.
  const refuseStop = () => {
    if (options.signal?.aborted === true) throw new RepoHeadGradingStopped()
  }
  // A stop that arrived before the mark leaves the submissions open.
  refuseStop()
  // Nothing above refused the grading, so this mark closes the submissions. A submission that
  // passed its check before the mark can still store its file until its slot is closed below. It
  // ended as submitted, so it is graded. The slots that are graded therefore come from the slot
  // files, not from the mark, also when a grading stops here and a later one continues.
  await writeImmutableProjectJson(root, closedPath(planId), {
    schema: "goppi.external_paired_submissions_closed.v1",
    plan_digest: sealed.content_digest,
  })
  const captures = []
  for (const { slot, found } of slots)
    captures.push({
      slot,
      ...(found ?? holdCapture(await closeSlot(root, slot, seal), slot, seal)),
    })
  // A submission that was stored while the slots closed is graded too.
  host = await prepareRepoHeadHost(
    plan,
    captures.map(({ capture }) => capture),
    options,
    host,
  )
  const started = sealNativeAa(
    gradingStartedSchema,
    "external-paired-grading-started",
    {
      schema: "goppi.external_paired_grading_started.v1",
      plan_digest: sealed.content_digest,
      slots: captures.map(({ slot, digest }) => ({ ...slot, capture: digest })),
    },
    key,
  )
  await writeImmutableProjectJson(root, startedPath(planId), started)
  const cases = new Map(plan.cases.map((item) => [item.case_id, item]))
  const rows: Row[] = []
  for (const { slot, digest, capture } of captures) {
    // A stop takes effect between two rows of any kind, and at once while a container runs.
    refuseStop()
    const item = cases.get(slot.case_id)
    if (item === undefined)
      throw new ExternalPairedError("EXTERNAL_PAIRED_SLOT_INVALID", {
        remediation:
          "This is a defect in Goppi: a slot has no case in the sealed plan. No report was written. The submissions are closed, and Goppi keeps them. Keep the project files and report the defect.",
      })
    const judge = verifier(root, item, plan.id, sealed.content_digest, key)
    const outcome = isRepoHead(item)
      ? await gradeRepoHeadRow({ root, seal, slot, digest, capture, item, host, judge })
      : await gradeTextRow(capture, item, judge)
    rows.push({
      case_id: slot.case_id,
      arm: slot.arm,
      repeat_index: slot.repeat_index,
      grader_isolation: sealed.grader_isolation,
      ...outcome,
      tool: capture.tool,
      execution: capture.execution,
    })
  }
  // A signal that ended a verifier or a Docker command also arrived here, and such a row is not
  // a result. So a stop at any time before this line writes no report.
  refuseStop()
  await refuseChange(root, plan, started)
  const primary = plan.cases.map((item) => {
    const baseline = rows.find(
      (row) => row.case_id === item.case_id && row.arm === "baseline" && row.repeat_index === 0,
    )
    const candidate = rows.find(
      (row) => row.case_id === item.case_id && row.arm === "candidate" && row.repeat_index === 0,
    )
    if (baseline === undefined || candidate === undefined)
      throw new ExternalPairedError("EXTERNAL_PAIRED_PRIMARY_SLOT_MISSING")
    return {
      case_id: item.case_id,
      baseline: toCommonArm(baseline),
      candidate: toCommonArm(candidate),
    }
  })
  const common_input = ExternalPairedInputSchema.parse({
    schema: "goppi_eosa.paired_binary_common_input.v2",
    source: "external",
    one_means: "pass",
    mixed_order_kept: null,
    stage: "held_out",
    split: "confirm",
    primary_repeat_index: 0,
    additional_repeat_slots_excluded: plan.cases.length * (plan.repeats - 1) * 2,
    cases: primary,
  })
  const eosaInput = {
    schema: "paired_binary_input.v1",
    source: { producer: "goppi", version: "external-paired-v1", run_id: planId },
    outcome_definition: {
      name: "sealed_verifier_binary",
      positive_means: "The sealed verifier returned true.",
    },
    metadata: {
      baseline_context_id: plan.baseline_commit,
      candidate_context_id: plan.candidate_commit,
      evaluator_id: sealed.content_digest,
      evidence_grade: "external_submission",
      grader_isolation: sealed.grader_isolation,
    },
    primary_case_ids: plan.cases.map((item) => item.case_id),
    planned_slots: rows.map((row) => ({
      case_id: row.case_id,
      arm: row.arm,
      repeat: row.repeat_index,
    })),
    slot_records: rows.map((row) => ({
      case_id: row.case_id,
      arm: row.arm,
      repeat: row.repeat_index,
      ...(row.status === "observed"
        ? { outcome: row.value }
        : { missing_reason: missingReason(row.status), source_reason: row.status }),
    })),
  }
  const submitted = rows.filter((row) => row.status !== "missing")
  const tool_comparison = compareExternalTools(rows)
  const commonInputPath = `${base(planId)}/common-input.json`
  const eosaInputPath = `${base(planId)}/pair-binary-input.json`
  const count = (status: Row["status"], arm?: Row["arm"]) =>
    rows.filter((row) => row.status === status && (arm === undefined || row.arm === arm)).length
  const countsOf = (arm: Row["arm"]) => ({
    observed: count("observed", arm),
    missing: count("missing", arm),
    format_error: count("format_error", arm),
    grader_failure: count("grader_failure", arm),
    build_failure: count("build_failure", arm),
    infrastructure_failure: count("infrastructure_failure", arm),
  })
  const hasRepoHead = plan.cases.some(isRepoHead)
  const report = sealNativeAa(
    reportSchema,
    "external-paired-report",
    {
      schema: "goppi.external_paired_report.v1",
      plan_digest: sealed.content_digest,
      evidence_grade: "external_submission",
      grader_isolation: sealed.grader_isolation,
      human_review: "required",
      baseline_commit: plan.baseline_commit,
      candidate_commit: plan.candidate_commit,
      rows,
      counts: {
        missing: count("missing"),
        format_error: count("format_error"),
        grader_failure: count("grader_failure"),
        observed: count("observed"),
        ...(hasRepoHead
          ? {
              build_failure: count("build_failure"),
              infrastructure_failure: count("infrastructure_failure"),
            }
          : {}),
      },
      // Each side has its own counts, so a build failure is never one total for both.
      ...(hasRepoHead
        ? { counts_by_arm: { baseline: countsOf("baseline"), candidate: countsOf("candidate") } }
        : {}),
      cost_declarations: {
        declared: submitted.filter((row) => row.execution?.cost !== undefined).length,
        no_cost: submitted.filter((row) => row.execution?.cost === undefined).length,
      },
      ...(tool_comparison === undefined ? {} : { tool_comparison }),
      common_input,
      common_input_digest: sha(`${canonicalJson(common_input)}\n`),
      pair_binary_input: eosaInput,
      pair_binary_input_digest: sha(`${canonicalJson(eosaInput)}\n`),
      common_input_path: resolve(root, commonInputPath),
      pair_binary_input_path: resolve(root, eosaInputPath),
    },
    key,
  )
  return keepFirstGrading(root, planId, async () => {
    await writeImmutableProjectJson(root, commonInputPath, common_input)
    await writeImmutableProjectJson(root, eosaInputPath, eosaInput)
    await writeImmutableProjectJson(root, `${base(planId)}/report.json`, report)
  })
}

/** The verdict on one text, after the two sealed controls. Null: a control or the verifier failed. */
async function judgeText(
  item: Pick<TextCase, "case_id" | "control_pass" | "control_fail">,
  answer: string,
  judge: Judge,
): Promise<0 | 1 | null> {
  if (
    (await judge(item.control_pass, "control", "positive")) !== 1 ||
    (await judge(item.control_fail, "control", "negative")) !== 0
  )
    return null
  return judge(answer, "subject", item.case_id)
}

/** Judges one text of a case for a reviewed external run, as `paired-grade` judges a text case. */
export async function runGrader(
  root: string,
  item: TextCase,
  answer: string,
  planId: string,
  planDigest: string,
  key: Uint8Array,
): Promise<0 | 1 | null> {
  return judgeText(item, answer, verifier(root, item, planId, planDigest, key))
}

type RowOutcome = Pick<Row, "status" | "value"> &
  Partial<Pick<Row, "grader_isolation" | "repo_head">>
type Judge = ReturnType<typeof verifier>

async function gradeTextRow(
  capture: HeldCapture,
  item: TextCase,
  judge: Judge,
): Promise<RowOutcome> {
  if (capture.status === "not_submitted") return { status: "missing", value: null }
  if (capture.status === "format_error") return { status: "format_error", value: null }
  const value = await judgeText(item, capture.answer ?? "", judge)
  return { status: value === null ? "grader_failure" : "observed", value }
}

/**
 * One slot of a `repo_head` case. The bundle is read again from the slot's file, and it is used
 * only when that file still has the hash that the record of the started grading holds.
 */
async function gradeRepoHeadRow(
  input: Readonly<{
    root: string
    seal: Sealed
    slot: Slot
    digest: string
    capture: HeldCapture
    item: RepoHeadCase
    host: RepoHeadHost | null
    judge: Judge
  }>,
): Promise<RowOutcome> {
  const { capture, item, slot, judge } = input
  if (capture.status === "not_submitted") return { status: "missing", value: null }
  if (capture.status === "format_error")
    return {
      status: "format_error",
      value: null,
      repo_head: {
        cause: "submission",
        reason: capture.repo_head?.refusal ?? "submission_format_invalid",
        control: null,
        submission: null,
      },
    }
  const stored = await readStored(input.root, input.seal.sealed.plan, slot).catch(() => null)
  if (stored === null || sha(stored) !== input.digest)
    throw changedError([await changedSlot(input.root, input.seal.sealed.plan.id, slot)])
  const head = authenticateCapture(stored, slot, input.seal).repo_head
  const image = input.host?.images.get(item.image)
  if (head === undefined || head.bundle === null || input.host === null || image === undefined)
    throw new ExternalPairedError("EXTERNAL_PAIRED_CAPTURE_INVALID")
  const result = await gradeRepoHeadSlot({
    docker: input.host.docker,
    image,
    item,
    submission: {
      commit: head.commit,
      build_script: head.build_script,
      bundle: Buffer.from(head.bundle, "base64"),
    },
    judge: (observation, judgement) =>
      judgement === "subject"
        ? judge(observation, "subject", item.case_id)
        : judge(observation, "control", judgement === "control_pass" ? "positive" : "negative"),
  })
  return {
    status: result.status,
    value: result.value,
    // The claim is for this row only, and only when the submitted code ran in Goppi's containers.
    ...(result.submitted_code_ran ? { grader_isolation: containedIsolation } : {}),
    repo_head: result.detail,
  }
}

function missingReason(status: Exclude<Row["status"], "observed">) {
  if (status === "missing") return "not_started"
  if (status === "grader_failure") return "verifier"
  // Only the separate pair-binary file uses unknown for builds. Common input v2 preserves agent_build.
  return status === "infrastructure_failure" ? "infra" : "unknown"
}

function toCommonArm(row: Row): Arm {
  if (row.status === "observed") return { status: "observed", value: row.value as 0 | 1, run: null }
  // The common policy decides what an endpoint failure of the primary repeat means.
  if (row.status === "build_failure")
    return { status: "endpoint_failure", reason: "agent_build", run: null }
  if (row.status === "format_error")
    return { status: "endpoint_failure", reason: "agent_answer", run: null }
  return { status: "missing", reason: missingReason(row.status), run: null }
}

/** Runs the sealed verifier of one case on one text. Null: the verifier itself failed. */
function verifier(
  root: string,
  item: Pick<TextCase, "case_id" | "instruction" | "private_material" | "verifier_source">,
  planId: string,
  planDigest: string,
  key: Uint8Array,
) {
  const sourceDigest = sha(item.verifier_source)
  const identity = sha(`${planDigest}:${item.case_id}:${sourceDigest}`)
  return async (
    output: string,
    slotKind: "control" | "subject",
    slotId: string,
  ): Promise<0 | 1 | null> => {
    const request = createAssessmentVerifierRequest({
      schema: "goppi.assessment_verifier_request.v1",
      assessment_id: planId,
      case_id: item.case_id,
      slot_kind: slotKind,
      slot_id: slotId,
      input_binding_digest: planDigest,
      case_source: {
        kind: "reviewed_inventory",
        inventory_id: planId,
        inventory_digest: planDigest,
        private_closure_tag: identity,
        review_receipt_tag: identity,
      },
      submission_fingerprint: `hmac-sha256:${createHmac("sha256", key).update(output).digest("hex")}`,
      verifier: {
        verifier_id: item.case_id,
        verifier_identity_digest: identity,
        source_digest: sourceDigest,
        profile_identity_digest: identity,
        runtime_digest: identity,
      },
      task: { assistant_output: output },
      material: { instruction: item.instruction, private_material: item.private_material },
    })
    const stdout = await runVerifier(
      root,
      item.verifier_source,
      encodeAssessmentVerifierRequest(request),
    )
    if (stdout === null) return null
    const result = parseAssessmentVerifierResponse(stdout, request)
    return "verdict" in result ? (result.verdict === "pass" ? 1 : 0) : null
  }
}

async function runVerifier(root: string, source: string, stdin: string): Promise<string | null> {
  const observation = await runNativeProcess({
    executable: process.execPath,
    argv: ["-e", source],
    cwd: root,
    environment: {},
    stdin,
    limits: {
      workload_timeout_ms: 30_000,
      termination_grace_ms: 1_000,
      stdout_bytes: 1_048_576,
      stderr_bytes: 1_048_576,
    },
  })
  if (observation.cleanup !== "complete")
    throw new ExternalPairedError("EXTERNAL_PAIRED_CLEANUP_UNRESOLVED")
  if (observation.process.kind !== "completed" || observation.process.exitCode !== 0) return null
  return observation.output.stdout.exactText()
}
