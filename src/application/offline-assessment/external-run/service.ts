import { randomBytes } from "node:crypto"
import { constants } from "node:fs"
import { open, realpath, writeFile } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import type { z } from "zod"

import { canonicalJson } from "../../../content-addressing/canonical-json.js"
import { exactUtf8 } from "../../../content-addressing/exact-utf8.js"
import { calculateLengthPrefixedSha256 } from "../../../content-addressing/length-prefixed-sha256.js"
import {
  ExternalImportAliasSchema,
  ExternalReviewSchema,
  type ExternalRunSpec,
  ExternalRunSpecSchema,
} from "../../../contracts/external-run.js"
import { PORTABLE_PATH_SEGMENT } from "../../../contracts/path-segment.js"
import { CommonPairedInputSchema } from "../../../measurement/common-paired.js"
import {
  projectFileExists,
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../../project/artifacts.js"
import { writeImmutableProjectJson } from "../../../project/immutable-artifacts.js"
import { reserveFreshPrivateExchangeDirectory } from "../../../project/private-filesystem.js"
import { loadLocalIntegrityKey } from "../../live-execution/integrity-key.js"
import { runGrader } from "../external-paired.js"
import { attachmentReceipt, textDigest as hash, parseUniqueKeyJson } from "./attachment.js"
import { ExternalRunError } from "./errors.js"
import {
  appendExternalEvent,
  EXTERNAL_SPEC_MAX_BYTES,
  externalBase,
  type JournalEvent,
  readExternalJournal,
  readExternalRecord,
  refuseConflict,
  sealExternalRecord,
  slotEvents,
} from "./journal.js"

const maxInput = 1_048_576
type Arm = "baseline" | "candidate"
export type Slot = { case_id: string; arm: Arm; repeat: number }
export type Event = JournalEvent
const base = externalBase
const slotKey = (slot: Slot) => `${slot.case_id}:${slot.arm}:${slot.repeat}`
const sameSlot = (a: Slot | undefined, b: Slot) => a !== undefined && slotKey(a) === slotKey(b)

async function load(root: string, alias: string) {
  const journal = await readExternalJournal(root, alias)
  const parsed = ExternalRunSpecSchema.safeParse(journal.declaration.value)
  if (!parsed.success || parsed.data.import_alias !== alias)
    throw new ExternalRunError("EXTERNAL_DECLARATION_INVALID")
  const spec = parsed.data
  validateJournal(spec, journal.events)
  return { ...journal, spec }
}

/** Lists only local aliases. It reads no case material or verifier source. */
export async function listExternal(root: string) {
  const observed = await resolveOptionalProjectDirectoryWithIdentity(root, ".goppi/external")
  if (observed === undefined) return { schema: "goppi.external_import_list.v1", items: [] }
  const items = await readObservedProjectDirectory(
    observed,
    "external-imports",
    async (entries) => {
      const aliases: string[] = []
      for await (const entry of entries) {
        if (!entry.isDirectory() || !ExternalImportAliasSchema.safeParse(entry.name).success)
          throw new ExternalRunError("EXTERNAL_STORE_INVALID")
        aliases.push(entry.name)
        if (aliases.length > 1000) throw new ExternalRunError("EXTERNAL_STORE_LIMIT")
      }
      return aliases.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    },
  )
  return {
    schema: "goppi.external_import_list.v1",
    items: items.map((import_alias) => ({ import_alias })),
  }
}

/** The export owner receives only a locally authenticated, closed snapshot. */
export async function readClosedExternalSnapshot(root: string, alias: string) {
  const state = await load(root, alias)
  if (state.events.at(-1)?.kind !== "close")
    throw new ExternalRunError("EXTERNAL_EXPORT_INCOMPLETE", true)
  return { spec: state.spec, events: state.events, specDigest: state.specDigest }
}

function validateJournal(spec: ExternalRunSpec, events: Event[]) {
  const reviews = events.filter((event) => event.kind === "review")
  if (reviews.length > 1) throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
  let closed = false
  for (const event of events) {
    if (closed || (event.kind !== "review" && reviews[0]?.sequence !== 1))
      throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
    if (event.kind === "review") continue
    if (event.kind === "close") {
      const planned = spec.cases.flatMap((item) =>
        (["baseline", "candidate"] as const).flatMap((arm) =>
          Array.from({ length: spec.repeats }, (_, repeat) => ({
            case_id: item.case_id,
            arm,
            repeat,
          })),
        ),
      )
      const earlier = events.slice(0, event.sequence - 1)
      const missing = planned
        .filter(
          (slot) => !earlier.some((prior) => prior.kind === "attach" && sameSlot(prior.slot, slot)),
        )
        .map((slot) => ({
          ...slot,
          reason: missingSlotState(earlier, slot, spec.policy.max_infra_retries),
        }))
      if (
        canonicalJson(event.value["missing_slots"]) !== canonicalJson(missing) ||
        planned.some(
          (slot) =>
            earlier.some((prior) => prior.kind === "attach" && sameSlot(prior.slot, slot)) &&
            !earlier.some((prior) => prior.kind === "grade" && sameSlot(prior.slot, slot)),
        )
      )
        throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
      closed = true
      continue
    }
    const slot = event.slot
    if (
      !slot ||
      slot.stage !== undefined ||
      !spec.cases.some((item) => item.case_id === slot.case_id) ||
      !["baseline", "candidate"].includes(slot.arm) ||
      !Number.isInteger(slot.repeat) ||
      slot.repeat < 0 ||
      slot.repeat >= spec.repeats
    )
      throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
    const earlier = events.slice(0, event.sequence - 1)
    if (event.kind === "reserve") {
      const count = reservationCount(earlier, slot)
      const reason = event.value["retry_reason"]
      if (
        count > spec.policy.max_infra_retries ||
        (count === 0
          ? reason !== null
          : !["runner_crashed", "environment_unavailable"].includes(String(reason))) ||
        earlier.some((prior) => prior.kind === "attach" && sameSlot(prior.slot, slot))
      )
        throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
    }
    if (
      event.kind === "attach" &&
      !earlier.some((prior) => prior.kind === "reserve" && sameSlot(prior.slot, slot))
    )
      throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
    if (
      event.kind === "grade" &&
      !earlier.some((prior) => prior.kind === "attach" && sameSlot(prior.slot, slot))
    )
      throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
    if (event.kind === "grade") {
      const status = event.value["status"]
      const origin = event.value["outcome_origin"]
      if (status === "observed") {
        if (
          (event.value["value"] !== 0 && event.value["value"] !== 1) ||
          (origin !== externalOutcomeOrigin(spec) &&
            !(origin === undefined && spec.verifier_profile !== "goppi_exact_match_v1"))
        )
          throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
      } else if (
        status !== "missing" ||
        event.value["reason"] !== "verifier" ||
        (origin !== undefined && origin !== "not_evaluated")
      ) {
        throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
      }
    }
    if (!["reserve", "attach", "grade"].includes(event.kind))
      throw new ExternalRunError("EXTERNAL_JOURNAL_INVALID")
  }
}

const append = appendExternalEvent

export async function declareExternal(root: string, specPath: string) {
  let spec: ExternalRunSpec
  try {
    spec = ExternalRunSpecSchema.parse(
      parseUniqueKeyJson(
        await readProjectFile(root, specPath, { maxBytes: EXTERNAL_SPEC_MAX_BYTES }),
      ),
    )
  } catch {
    throw new ExternalRunError("EXTERNAL_SPEC_INVALID")
  }
  const key = await loadLocalIntegrityKey(root, { create: true })
  const path = `${base(spec.import_alias)}/declaration.json`
  const value = sealExternalRecord(spec, key)
  if (await projectFileExists(root, path)) {
    const old = await readExternalRecord(root, path, key)
    if (old.content_digest !== value.content_digest)
      throw new ExternalRunError("EXTERNAL_IMPORT_EXISTS_DIFFERENT")
    return {
      import_alias: spec.import_alias,
      state: "pending_human_review",
      disposition: "existing",
      spec_digest: old.content_digest,
      planned_slots: spec.cases.length * spec.repeats * 2,
      identity_assurance: "declared",
    }
  }
  await writeImmutableProjectJson(root, path, value).catch(
    refuseConflict("EXTERNAL_IMPORT_EXISTS_DIFFERENT"),
  )
  return {
    import_alias: spec.import_alias,
    state: "pending_human_review",
    disposition: "created",
    spec_digest: value.content_digest,
    planned_slots: spec.cases.length * spec.repeats * 2,
    identity_assurance: "declared",
  }
}

export async function reviewExternal(root: string, alias: string, declarationPath: string) {
  const state = await load(root, alias)
  let review: z.infer<typeof ExternalReviewSchema>
  try {
    review = ExternalReviewSchema.parse(
      parseUniqueKeyJson(await readProjectFile(root, declarationPath, { maxBytes: 65_536 })),
    )
  } catch {
    throw new ExternalRunError("EXTERNAL_REVIEW_INVALID")
  }
  if (review.import_alias !== alias || review.spec_digest !== state.specDigest)
    throw new ExternalRunError("EXTERNAL_REVIEW_DECLARATION_MISMATCH")
  const prior = state.events.find((event) => event.kind === "review")
  if (prior) {
    if (canonicalJson(prior.value) !== canonicalJson(review))
      throw new ExternalRunError("EXTERNAL_REVIEW_ALREADY_RECORDED")
    return {
      import_alias: alias,
      state: "reviewed",
      disposition: "existing",
      identity_authenticated: false,
    }
  }
  await append(root, alias, state, "review", review)
  return {
    import_alias: alias,
    state: "reviewed",
    disposition: "created",
    identity_authenticated: false,
  }
}

function requireReview(state: Awaited<ReturnType<typeof load>>) {
  if (!state.events.some((event) => event.kind === "review"))
    throw new ExternalRunError("EXTERNAL_REVIEW_REQUIRED", true)
}
function requireSlot(spec: ExternalRunSpec, slot: Slot) {
  if (
    !spec.cases.some((item) => item.case_id === slot.case_id) ||
    !Number.isInteger(slot.repeat) ||
    slot.repeat < 0 ||
    slot.repeat >= spec.repeats
  )
    throw new ExternalRunError("EXTERNAL_SLOT_INVALID")
}

export async function reserveExternal(
  root: string,
  alias: string,
  slot: Slot,
  retryReason?: string,
) {
  const state = await load(root, alias)
  requireReview(state)
  requireSlot(state.spec, slot)
  if (state.events.some((event) => event.kind === "close"))
    throw new ExternalRunError("EXTERNAL_IMPORT_CLOSED")
  const reservations = state.events.filter(
    (event) => event.kind === "reserve" && sameSlot(event.slot, slot),
  )
  const attached = state.events.some(
    (event) => event.kind === "attach" && sameSlot(event.slot, slot),
  )
  if (attached) throw new ExternalRunError("EXTERNAL_SLOT_ALREADY_ATTACHED")
  if (reservations.length === 0 && retryReason !== undefined)
    throw new ExternalRunError("EXTERNAL_RETRY_REASON_UNEXPECTED")
  if (
    reservations.length > 0 &&
    (!retryReason || !["runner_crashed", "environment_unavailable"].includes(retryReason))
  )
    throw new ExternalRunError("EXTERNAL_RETRY_REASON_REQUIRED")
  if (reservations.length > state.spec.policy.max_infra_retries)
    throw new ExternalRunError("EXTERNAL_RETRY_LIMIT")
  const nonce = `gx1_${randomBytes(32).toString("hex")}`
  await append(
    root,
    alias,
    state,
    "reserve",
    { nonce_digest: hash(nonce), retry_reason: retryReason ?? null },
    slot,
  )
  return {
    import_alias: alias,
    slot,
    nonce,
    reservation_count: reservations.length + 1,
    identity_assurance: "declared",
  }
}

export async function readExternalInput(
  path: string,
  afterRead?: () => Promise<void>,
): Promise<string> {
  if (!isAbsolute(path) || resolve(path) !== path)
    throw new ExternalRunError("EXTERNAL_FILE_PATH_INVALID")
  const normalizedHostPath =
    process.platform === "darwin" ? path.replace(/^\/(tmp|var)\//u, "/private/$1/") : path
  const unreadable = (): never => {
    throw new ExternalRunError("EXTERNAL_FILE_PATH_INVALID")
  }
  if ((await realpath(path).catch(unreadable)) !== normalizedHostPath) unreadable()
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(unreadable)
  try {
    const before = await handle.stat()
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      before.size > maxInput ||
      (typeof process.getuid === "function" && before.uid !== process.getuid()) ||
      (before.mode & 0o077) !== 0
    )
      throw new ExternalRunError("EXTERNAL_FILE_UNSAFE")
    const buffer = Buffer.alloc(maxInput + 1)
    let size = 0
    while (size <= maxInput) {
      const read = await handle.read(buffer, size, buffer.length - size, size)
      if (read.bytesRead === 0) break
      size += read.bytesRead
    }
    if (size > maxInput) throw new ExternalRunError("EXTERNAL_FILE_UNSAFE")
    const bytes = buffer.subarray(0, size)
    await afterRead?.()
    const after = await handle.stat()
    if (
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs ||
      after.ino !== before.ino ||
      bytes.length !== before.size
    )
      throw new ExternalRunError("EXTERNAL_FILE_CHANGED")
    const text = exactUtf8(bytes)
    if (text === null) throw new ExternalRunError("EXTERNAL_FILE_INVALID")
    return text
  } finally {
    await handle.close()
  }
}

export async function attachExternal(
  root: string,
  alias: string,
  slot: Slot,
  runId: string,
  filePath: string,
) {
  const state = await load(root, alias)
  requireReview(state)
  requireSlot(state.spec, slot)
  if (state.events.some((event) => event.kind === "close"))
    throw new ExternalRunError("EXTERNAL_IMPORT_CLOSED")
  if (!PORTABLE_PATH_SEGMENT.test(runId)) throw new ExternalRunError("EXTERNAL_RUN_ID_INVALID")
  const reservations = state.events.filter(
    (event) => event.kind === "reserve" && sameSlot(event.slot, slot),
  )
  const last = reservations.at(-1)
  if (!last) throw new ExternalRunError("EXTERNAL_RESERVATION_REQUIRED")
  const text = await readExternalInput(filePath)
  const receipt = attachmentReceipt(
    text,
    runId,
    { policy: state.spec.policy, arms: state.spec.arms, arm: slot.arm },
    last,
  )
  const prior = state.events.find((event) => event.kind === "attach" && sameSlot(event.slot, slot))
  if (prior) {
    if (prior.value["file_sha256"] !== receipt.file_sha256)
      throw new ExternalRunError("EXTERNAL_SLOT_ALREADY_ATTACHED")
    return { import_alias: alias, slot, disposition: "existing", file_sha256: receipt.file_sha256 }
  }
  await append(root, alias, state, "attach", receipt, slot)
  return { import_alias: alias, slot, disposition: "created", file_sha256: receipt.file_sha256 }
}

export async function gradeExternal(root: string, alias: string, closeUnattached: boolean) {
  let state = await load(root, alias)
  requireReview(state)
  const slots: Slot[] = state.spec.cases.flatMap((item) =>
    (["baseline", "candidate"] as const).flatMap((arm) =>
      Array.from({ length: state.spec.repeats }, (_, repeat) => ({
        case_id: item.case_id,
        arm,
        repeat,
      })),
    ),
  )
  for (const slot of slots) {
    const attached = state.events.find(
      (event) => event.kind === "attach" && sameSlot(event.slot, slot),
    )
    if (
      !attached ||
      state.events.some((event) => event.kind === "grade" && sameSlot(event.slot, slot))
    )
      continue
    const item = state.spec.cases.find((value) => value.case_id === slot.case_id)
    if (item === undefined) throw new ExternalRunError("EXTERNAL_SLOT_INVALID")
    const value =
      state.spec.verifier_profile === "goppi_exact_match_v1"
        ? gradeExactMatch(item, String(attached.value["answer"]))
        : await runGrader(
            root,
            item,
            String(attached.value["answer"]),
            alias,
            state.specDigest,
            state.key,
          )
    await append(
      root,
      alias,
      state,
      "grade",
      {
        status: value === null ? "missing" : "observed",
        outcome_origin: value === null ? "not_evaluated" : externalOutcomeOrigin(state.spec),
        ...(value === null ? { reason: "verifier" } : { value }),
      },
      slot,
    )
    state = await load(root, alias)
  }
  const missing = slots.filter(
    (slot) => !state.events.some((event) => event.kind === "attach" && sameSlot(event.slot, slot)),
  )
  if (missing.length > 0 && !closeUnattached)
    return { import_alias: alias, state: "incomplete", missing_slots: missing.length }
  if (!state.events.some((event) => event.kind === "close")) {
    await append(root, alias, state, "close", {
      missing_slots: missing.map((slot) => ({
        ...slot,
        reason: missingSlotState(state.events, slot, state.spec.policy.max_infra_retries),
      })),
    })
    state = await load(root, alias)
  }
  const grades = state.events.filter((event) => event.kind === "grade")
  const observed = grades.filter((event) => event.value["status"] === "observed").length
  return {
    import_alias: alias,
    state: "closed",
    observed_slots: observed,
    verifier_missing_slots: grades.length - observed,
    missing_slots: missing.length,
  }
}

export async function showExternal(root: string, alias: string, includeSlots: boolean) {
  const state = await load(root, alias)
  return {
    import_alias: alias,
    state: state.events.some((event) => event.kind === "close")
      ? "closed"
      : state.events.some((event) => event.kind === "review")
        ? "reviewed"
        : "pending_human_review",
    spec_digest: state.specDigest,
    planned_slots: state.spec.cases.length * state.spec.repeats * 2,
    attachment_count: state.events.filter((event) => event.kind === "attach").length,
    grade_count: state.events.filter((event) => event.kind === "grade").length,
    condition_findings: conditionFindings(state.spec, state.events),
    identity_assurance: "declared",
    execution_observed_by_goppi: false,
    ...(includeSlots ? { slots: slotEvents(state.events) } : {}),
  }
}

/** The new private directory of an export. An unusable path has one code. */
export async function reserveExternalOutput(root: string, output: string): Promise<string> {
  return reserveFreshPrivateExchangeDirectory(root, output).catch(() => {
    throw new ExternalRunError("EXTERNAL_OUTPUT_INVALID")
  })
}

export async function exportExternalCommon(root: string, alias: string, output: string) {
  const state = await load(root, alias)
  if (!state.events.some((event) => event.kind === "close"))
    throw new ExternalRunError("EXTERNAL_EXPORT_INCOMPLETE", true)
  const mismatched = new Set(
    conditionFindings(state.spec, state.events)
      .filter((item) => item.mismatch)
      .map((item) => item.case_id),
  )
  const common = CommonPairedInputSchema.parse({
    schema: "goppi_eosa.paired_binary_common_input.v1",
    stage: state.spec.plan.stage,
    split: state.spec.plan.split,
    primary_repeat_index: 0,
    additional_repeat_slots_excluded: state.spec.cases.length * (state.spec.repeats - 1) * 2,
    cases: state.spec.cases.map((item) => ({
      case_id: item.case_id,
      baseline: commonArm(
        state.events,
        { case_id: item.case_id, arm: "baseline", repeat: 0 },
        state.spec.policy.invariant_mismatch === "exclude" && mismatched.has(item.case_id),
      ),
      candidate: commonArm(
        state.events,
        { case_id: item.case_id, arm: "candidate", repeat: 0 },
        state.spec.policy.invariant_mismatch === "exclude" && mismatched.has(item.case_id),
      ),
    })),
  })
  const target = await reserveExternalOutput(root, output)
  const path = join(target, "common-input.json")
  const bytes = `${canonicalJson(common)}\n`
  await writeFile(path, bytes, { mode: 0o600, flag: "wx" })
  const slotHistoryPayload = {
    schema: "goppi.external_slot_history.v1",
    import_alias: alias,
    declaration_digest: state.specDigest,
    source_closure_digest: state.previous,
    common_input_sha256: hash(bytes),
    execution_observed_by_goppi: false,
    retry_reason_source: "operator_declared_unverified",
    slots: state.spec.cases.flatMap((item) =>
      (["baseline", "candidate"] as const).flatMap((arm) =>
        Array.from({ length: state.spec.repeats }, (_, repeat) => {
          const slot = { case_id: item.case_id, arm, repeat }
          return {
            case_id: item.case_id,
            arm,
            repeat_index: repeat,
            ...externalSlotHistory(state.spec, state.events, slot),
          }
        }),
      ),
    ),
  }
  const slotHistory = {
    ...slotHistoryPayload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:external-slot-history:v1",
      canonicalJson(slotHistoryPayload),
    ]),
  }
  const historyPath = join(target, "slot-history.json")
  const historyBytes = `${canonicalJson(slotHistory)}\n`
  await writeFile(historyPath, historyBytes, { mode: 0o600, flag: "wx" })
  const manifestPayload = {
    schema: "goppi.external_common_manifest.v1",
    import_alias: alias,
    declaration_digest: state.specDigest,
    source_closure_digest: state.previous,
    files: [
      { path: "common-input.json", sha256: hash(bytes), bytes: Buffer.byteLength(bytes) },
      {
        path: "slot-history.json",
        sha256: hash(historyBytes),
        bytes: Buffer.byteLength(historyBytes),
      },
    ],
  }
  const manifest = {
    ...manifestPayload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:external-common-manifest:v1",
      canonicalJson(manifestPayload),
    ]),
  }
  const manifestPath = join(target, "common-manifest.json")
  const manifestBytes = `${canonicalJson(manifest)}\n`
  await writeFile(manifestPath, manifestBytes, { mode: 0o600, flag: "wx" })
  return {
    import_alias: alias,
    input_path: path,
    input_sha256: hash(bytes),
    history_path: historyPath,
    history_sha256: hash(historyBytes),
    manifest_path: manifestPath,
    manifest_sha256: hash(manifestBytes),
    condition_findings: conditionFindings(state.spec, state.events),
    identity_assurance: "declared",
    execution_observed_by_goppi: false,
    declaration_precedes_attachment: true,
    declaration_precedes_external_execution: "unverified",
  }
}

export function conditionFindings(spec: ExternalRunSpec, events: Event[]) {
  return spec.cases.map((item) => {
    const values = (["baseline", "candidate"] as const).map(
      (arm) =>
        events.find(
          (event) =>
            event.kind === "attach" &&
            sameSlot(event.slot, { case_id: item.case_id, arm, repeat: 0 }),
        )?.value["invariant"],
    )
    const condition = {
      expected: spec.policy.invariant_expected,
      // An unattached arm (undefined) has no condition yet. An attached file without one has null.
      attached: values.map((value) => value !== undefined),
      observed: values.map((value) => value ?? null),
    }
    return { case_id: item.case_id, mismatch: breaksFixedCondition(condition), ...condition }
  })
}

/** The exports and `run verify-paired` share this rule: one attached arm can break the condition. */
export function breaksFixedCondition(condition: {
  expected: string | null
  attached: readonly boolean[]
  observed: readonly unknown[]
}): boolean {
  const { expected, attached, observed } = condition
  return expected !== null && attached.some((present, arm) => present && observed[arm] !== expected)
}

function commonArm(events: Event[], slot: Slot, excluded: boolean) {
  // An arm without a result keeps its own reason when the other arm breaks the fixed condition.
  if (excluded && events.some((event) => event.kind === "attach" && sameSlot(event.slot, slot)))
    return { status: "missing", reason: "unknown" }
  const grade = events.find((event) => event.kind === "grade" && sameSlot(event.slot, slot))
  if (grade?.value["status"] === "observed")
    return { status: "observed", value: grade.value["value"] }
  if (grade) return { status: "missing", reason: "verifier" }
  return {
    status: "missing",
    reason: reservationCount(events, slot) > 0 ? "unknown" : "not_started",
  }
}

function reservationCount(events: Event[], slot: Slot): number {
  return events.filter((event) => event.kind === "reserve" && sameSlot(event.slot, slot)).length
}

function missingSlotState(events: Event[], slot: Slot, maxInfraRetries: number) {
  const count = reservationCount(events, slot)
  return count === 0
    ? "not_started"
    : count > maxInfraRetries
      ? "abandoned_retry_limit"
      : "abandoned"
}

function slotHistoryState(events: Event[], slot: Slot, maxInfraRetries: number) {
  const grade = events.find((event) => event.kind === "grade" && sameSlot(event.slot, slot))
  if (grade?.value["status"] === "observed") return "graded_observed"
  if (grade) return "graded_missing"
  if (events.some((event) => event.kind === "attach" && sameSlot(event.slot, slot)))
    return "attached_ungraded"
  return missingSlotState(events, slot, maxInfraRetries)
}

export function externalOutcomeOrigin(spec: Pick<ExternalRunSpec, "verifier_profile">) {
  return spec.verifier_profile === "goppi_exact_match_v1"
    ? ("goppi_verifier_recomputed" as const)
    : ("external_judgment_transcribed" as const)
}

export function gradeExactMatch(
  item: ExternalRunSpec["cases"][number],
  answer: string,
): 0 | 1 | null {
  if (item.control_pass !== item.private_material || item.control_fail === item.private_material)
    return null
  return answer === item.private_material ? 1 : 0
}

export function externalSlotHistory(spec: ExternalRunSpec, events: Event[], slot: Slot) {
  const reservation_count = reservationCount(events, slot)
  const grade = events.find((event) => event.kind === "grade" && sameSlot(event.slot, slot))
  return {
    reserved: reservation_count > 0,
    reservation_count,
    max_infra_retries: spec.policy.max_infra_retries,
    terminal_state: slotHistoryState(events, slot, spec.policy.max_infra_retries),
    outcome_origin:
      grade?.value["status"] === "observed"
        ? externalOutcomeOrigin(spec)
        : ("not_evaluated" as const),
  }
}
