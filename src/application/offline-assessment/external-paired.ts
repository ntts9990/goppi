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
import { CommonPairedInputSchema } from "../../measurement/common-paired.js"
import { projectFileExists, readProjectFile } from "../../project/artifacts.js"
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
  submissionFormatProblem,
  usedSlotError,
} from "./external-paired-refusals.js"
import { compareExternalTools, ExternalToolComparisonSchema } from "./external-paired-tools.js"

const id = z.string().regex(PORTABLE_PATH_SEGMENT)
const commit = z.string().regex(/^[a-f0-9]{40}$/u)
// The accepted JSON text can fill the input limit. The authenticated capture adds fixed
// identities and field names; the 2 KiB allowance bounds that internal serialization.
const INTERNAL_CAPTURE_MAX_BYTES = EXTERNAL_SUBMISSION_MAX_BYTES + 2_048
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
export const ExternalPairedPlanSchema = z
  .object({
    schema: z.literal("goppi.external_paired_plan.v1"),
    id,
    baseline_commit: commit,
    candidate_commit: commit,
    repeats: z.number().int().min(2).max(42),
    cases: z.array(caseSchema).min(2).max(40),
  })
  .strict()
  .superRefine((plan, context) => {
    if (new Set(plan.cases.map((item) => item.case_id)).size !== plan.cases.length)
      context.addIssue({ code: "custom", message: "duplicate case ID" })
    if (plan.cases.length * plan.repeats > 80)
      context.addIssue({ code: "custom", message: "planned case-repeat limit exceeded" })
  })
export const ExternalPairedSealSchema = z
  .object({
    schema: z.literal("goppi.external_paired_seal.v1"),
    plan: ExternalPairedPlanSchema,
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
    artifact_kind: z.enum(["final_answer", "patch"]).nullable(),
    answer: text.nullable(),
    ...declarationShape,
    content_digest: z.string(),
    authentication_tag: z.string(),
  })
  .strict()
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
const sha = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`

export async function sealExternalPaired(root: string, specPath: string) {
  const plan = ExternalPairedPlanSchema.parse(
    JSON.parse(await readProjectFile(root, specPath, { maxBytes: 8_388_608 })),
  )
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

type ReadSubmission = Pick<
  z.infer<typeof submissionSchema>,
  "artifact_kind" | "answer" | "tool" | "execution"
>

/**
 * A format problem is an error that the slot records. A valid v2 file for another slot, or one
 * whose artifact this release cannot grade, is refused before anything is recorded, so the slot
 * stays open for the right file.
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
  if (artifact.kind === "repo_head")
    throw new ExternalPairedError("EXTERNAL_PAIRED_REPO_HEAD_NOT_GRADED")
  return { artifact_kind: artifact.kind, answer: artifact.text, tool, execution }
}

export async function submitExternalPaired(input: {
  root: string
  planId: string
  caseId: string
  arm: "baseline" | "candidate"
  repeat: number
  inputPath: string
}) {
  const { sealed, key } = await readSeal(input.root, input.planId)
  const repeatInPlan =
    Number.isInteger(input.repeat) && input.repeat >= 0 && input.repeat < sealed.plan.repeats
  const invalidFields = [
    ...(sealed.plan.cases.some((item) => item.case_id === input.caseId) ? [] : ["--case"]),
    ...(repeatInPlan ? [] : ["--repeat"]),
  ]
  if (invalidFields.length > 0)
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
  const capture = sealNativeAa(
    submissionSchema,
    "external-paired-capture",
    {
      schema: "goppi.external_paired_capture.v1",
      plan_digest: sealed.content_digest,
      case_id: input.caseId,
      arm: input.arm,
      repeat_index: input.repeat,
      status: parsed === undefined ? "format_error" : "submitted",
      artifact_kind: parsed?.artifact_kind ?? null,
      answer: parsed?.answer ?? null,
      tool: parsed?.tool ?? null,
      execution: parsed?.execution ?? null,
    },
    key,
  )
  if (Buffer.byteLength(`${canonicalJson(capture)}\n`) > INTERNAL_CAPTURE_MAX_BYTES)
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
      const stored = await readStored(input.root, input.planId, slot)
      if (stored !== null) {
        const { status } = authenticateCapture(stored, slot, { sealed, key })
        if (status === "not_submitted") throw startedError()
        throw usedSlotError(status, problem)
      }
    }
    throw cause
  })
  if (problem !== undefined) throw formatError(problem)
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

type Arm = z.infer<typeof CommonPairedInputSchema>["cases"][number]["baseline"]
const rowSchema = z
  .object({
    case_id: id,
    arm: z.enum(["baseline", "candidate"]),
    repeat_index: z.number().int().nonnegative(),
    status: z.enum(["observed", "missing", "format_error", "grader_failure"]),
    value: z.union([z.literal(0), z.literal(1), z.null()]),
    grader_isolation: graderIsolationSchema,
    ...declarationShape,
  })
  .strict()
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
    counts: z
      .object({
        missing: z.number(),
        format_error: z.number(),
        grader_failure: z.number(),
        observed: z.number(),
      })
      .strict(),
    // Submitted slots only. `no_cost` is an unknown cost, not a zero cost.
    cost_declarations: z.object({ declared: z.number(), no_cost: z.number() }).strict(),
    // Absent in a report from before this field, and when no submission declares a tool.
    tool_comparison: ExternalToolComparisonSchema.optional(),
    common_input: CommonPairedInputSchema,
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
  const raw = JSON.parse(
    await readProjectFile(root, `${base(planId)}/report.json`, { maxBytes: 8_388_608 }),
  )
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

function plannedSlots(plan: z.infer<typeof ExternalPairedPlanSchema>): Slot[] {
  return plan.cases.flatMap(({ case_id }) =>
    Array.from({ length: plan.repeats }, (_, repeat_index) =>
      (["baseline", "candidate"] as const).map((arm) => ({ case_id, arm, repeat_index })),
    ).flat(),
  )
}

async function readStored(root: string, planId: string, slot: Slot): Promise<string | null> {
  const path = capturePath(planId, slot.case_id, slot.arm, slot.repeat_index)
  try {
    return await readProjectFile(root, path, { maxBytes: INTERNAL_CAPTURE_MAX_BYTES })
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
  if (
    content_digest !== nativeAaDigest("external-paired-capture", payload) ||
    capture.plan_digest !== sealed.content_digest ||
    capture.case_id !== slot.case_id ||
    capture.arm !== slot.arm ||
    capture.repeat_index !== slot.repeat_index
  )
    throw new ExternalPairedError("EXTERNAL_PAIRED_CAPTURE_INVALID")
  return capture
}

/** Stores a closing record in an empty slot, or returns the submission that was stored first. */
async function closeSlot(root: string, slot: Slot, seal: Sealed): Promise<string> {
  const planId = seal.sealed.plan.id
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
  const path = capturePath(planId, slot.case_id, slot.arm, slot.repeat_index)
  await writeImmutableProjectJson(root, path, closing).catch((cause: unknown) => {
    if (!isConflict(cause)) throw cause
  })
  const stored = await readStored(root, planId, slot)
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

/** Compares the stored files with the record. A program that ran in between can change them. */
async function refuseChange(root: string, planId: string, started: GradingStarted): Promise<void> {
  const changed: string[] = []
  // Writing the same bytes again checks the record, and puts it back when it was removed.
  const record = await writeImmutableProjectJson(root, startedPath(planId), started).catch(
    () => "changed",
  )
  if (record !== "existing") changed.push(await withMode(root, startedPath(planId), STARTED_LABEL))
  const plan = await readSeal(root, planId).then(
    ({ sealed }) => sealed.content_digest,
    () => "unreadable",
  )
  if (plan !== started.plan_digest)
    changed.push(await withMode(root, `${base(planId)}/seal.json`, "the sealed plan"))
  for (const slot of started.slots) {
    const capture = await readStored(root, planId, slot).then(
      (stored) => (stored === null ? "removed" : sha(stored)),
      () => "unreadable",
    )
    if (capture !== slot.capture) {
      const path = capturePath(planId, slot.case_id, slot.arm, slot.repeat_index)
      const label = `case ${slot.case_id}, ${slot.arm}, repeat ${slot.repeat_index}`
      changed.push(await withMode(root, path, label))
    }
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

export async function gradeExternalPaired(root: string, planId: string) {
  if (await projectFileExists(root, `${base(planId)}/report.json`))
    return inspectExternalPaired(root, planId)
  const seal = await readSeal(root, planId)
  const { sealed, key } = seal
  const earlier = await readStarted(root, planId, key)
  if (earlier !== null) await refuseChange(root, planId, earlier)
  // Every capture is read before the first verifier starts, because a verifier can change files.
  const slots = []
  for (const slot of plannedSlots(sealed.plan)) {
    const stored = await readStored(root, planId, slot)
    if (stored !== null) authenticateCapture(stored, slot, seal)
    slots.push({ slot, stored })
  }
  // Nothing above refused the grading, so this mark closes the submissions. A submission that
  // passed its check before the mark can still store its file until its slot is closed below. It
  // ended as submitted, so it is graded. The slots that are graded therefore come from the slot
  // files, not from the mark, also when a grading stops here and a later one continues.
  await writeImmutableProjectJson(root, closedPath(planId), {
    schema: "goppi.external_paired_submissions_closed.v1",
    plan_digest: sealed.content_digest,
  })
  const captures = []
  for (const { slot, stored: found } of slots) {
    const stored = found ?? (await closeSlot(root, slot, seal))
    captures.push({ slot, digest: sha(stored), capture: authenticateCapture(stored, slot, seal) })
  }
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
  const cases = new Map(sealed.plan.cases.map((item) => [item.case_id, item]))
  const rows: Row[] = []
  for (const { slot, capture } of captures) {
    const item = cases.get(slot.case_id)
    if (item === undefined)
      throw new ExternalPairedError("EXTERNAL_PAIRED_SLOT_INVALID", {
        remediation:
          "This is a defect in Goppi: a slot has no case in the sealed plan. No report was written. The submissions are closed, and Goppi keeps them. Keep the project files and report the defect.",
      })
    let status: Row["status"] = "missing"
    let value: 0 | 1 | null = null
    if (capture.status === "format_error") status = "format_error"
    else if (capture.status === "submitted") {
      value = await runGrader(
        root,
        item,
        capture.answer ?? "",
        sealed.plan.id,
        sealed.content_digest,
        key,
      )
      status = value === null ? "grader_failure" : "observed"
    }
    rows.push({
      case_id: slot.case_id,
      arm: slot.arm,
      repeat_index: slot.repeat_index,
      status,
      value,
      grader_isolation: sealed.grader_isolation,
      tool: capture.tool,
      execution: capture.execution,
    })
  }
  await refuseChange(root, planId, started)
  const primary = sealed.plan.cases.map((item) => {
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
  const common_input = CommonPairedInputSchema.parse({
    schema: "goppi_eosa.paired_binary_common_input.v1",
    stage: "held_out",
    split: "confirm",
    primary_repeat_index: 0,
    additional_repeat_slots_excluded: sealed.plan.cases.length * (sealed.plan.repeats - 1) * 2,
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
      baseline_context_id: sealed.plan.baseline_commit,
      candidate_context_id: sealed.plan.candidate_commit,
      evaluator_id: sealed.content_digest,
      evidence_grade: "external_submission",
      grader_isolation: sealed.grader_isolation,
    },
    primary_case_ids: sealed.plan.cases.map((item) => item.case_id),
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
        : {
            missing_reason:
              row.status === "missing"
                ? "not_started"
                : row.status === "grader_failure"
                  ? "verifier"
                  : "unknown",
            source_reason: row.status,
          }),
    })),
  }
  const submitted = rows.filter((row) => row.status !== "missing")
  const tool_comparison = compareExternalTools(rows)
  const commonInputPath = `${base(planId)}/common-input.json`
  const eosaInputPath = `${base(planId)}/pair-binary-input.json`
  const report = sealNativeAa(
    reportSchema,
    "external-paired-report",
    {
      schema: "goppi.external_paired_report.v1",
      plan_digest: sealed.content_digest,
      evidence_grade: "external_submission",
      grader_isolation: sealed.grader_isolation,
      human_review: "required",
      baseline_commit: sealed.plan.baseline_commit,
      candidate_commit: sealed.plan.candidate_commit,
      rows,
      counts: {
        missing: rows.filter((row) => row.status === "missing").length,
        format_error: rows.filter((row) => row.status === "format_error").length,
        grader_failure: rows.filter((row) => row.status === "grader_failure").length,
        observed: rows.filter((row) => row.status === "observed").length,
      },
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

function toCommonArm(row: Row): Arm {
  if (row.status === "observed") return { status: "observed", value: row.value as 0 | 1 }
  return {
    status: "missing",
    reason:
      row.status === "missing"
        ? "not_started"
        : row.status === "grader_failure"
          ? "verifier"
          : "unknown",
  }
}

async function runGrader(
  root: string,
  item: z.infer<typeof caseSchema>,
  answer: string,
  planId: string,
  planDigest: string,
  key: Uint8Array,
): Promise<0 | 1 | null> {
  const sourceDigest = sha(item.verifier_source)
  const identity = sha(`${planDigest}:${item.case_id}:${sourceDigest}`)
  async function attempt(output: string, slotKind: "control" | "subject", slotId: string) {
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
  if ((await attempt(item.control_pass, "control", "positive")) !== 1) return null
  if ((await attempt(item.control_fail, "control", "negative")) !== 0) return null
  return attempt(answer, "subject", item.case_id)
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
