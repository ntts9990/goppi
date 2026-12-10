import { createHmac, timingSafeEqual } from "node:crypto"
import { dirname } from "node:path"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  calculateCandidateJsonCallDigest,
  canonicalCandidateJsonExpectedSourceBody,
} from "../../evalset/candidate-call-contracts.js"
import type { LocalPrivateCase } from "../../evalset/local-authoring.js"
import {
  ProjectArtifactTooLargeError,
  ProjectReadBudgetExceededError,
  projectFileExists,
  type ReadProjectByteBudget,
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
  resolveProjectArtifactPath,
} from "../../project/artifacts.js"
import { ProjectError } from "../../project/errors.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { isMissing, syncDirectory } from "../../project/private-filesystem.js"
import {
  HOLDOUT_EXPOSURE_LIMITATIONS,
  HOLDOUT_EXPOSURE_LIMITS,
  type HoldoutExposureBinding,
  type HoldoutExposureLimits,
  type HoldoutHistoryReasonCode,
  HoldoutHistoryReasonCodeSchema,
} from "./holdout-exposure-contracts.js"

const RECEIPTS_ROOT = ".goppi/holdout-exposures"
const RUN_DIRECTORY_PATTERN = /^[a-f0-9]{64}$/
const FINGERPRINT_DOMAIN = "goppi:holdout-case-fingerprint:v1\0"
const RECEIPT_DIGEST_DOMAIN = "goppi:holdout-exposure-receipt:v1"
const RECEIPT_AUTH_DOMAIN = "goppi:holdout-exposure-receipt-auth:v1\0"
/**
 * Upper bound of a sealed history snapshot: 500 references of two digests each
 * plus seven reason codes stay well under 128 KiB, so the material check below
 * decides size refusals before any history is observed.
 */
const HISTORY_RESERVE_BYTES = 128 * 1024

export const HoldoutExposureIdentitySchema = z
  .object({
    run_id: DigestSchema,
    plan_digest: DigestSchema,
    execution_identity_digest: DigestSchema,
    approved_draft_digest: DigestSchema,
    evalset_digest: DigestSchema,
    assignment_digest: DigestSchema,
    baseline_snapshot_digest: DigestSchema,
    candidate_snapshot_digest: DigestSchema,
    planned_repeats: z.number().int().min(1).max(100),
  })
  .strict()
  .readonly()
export type HoldoutExposureIdentity = z.infer<typeof HoldoutExposureIdentitySchema>

const HoldoutExposureCaseSchema = z
  .object({ case_id: z.string().min(1), case_fingerprint: DigestSchema })
  .strict()
  .readonly()

const HoldoutPriorReceiptReferenceSchema = z
  .object({ run_id: DigestSchema, receipt_digest: DigestSchema })
  .strict()
  .readonly()
type HoldoutPriorReceiptReference = z.infer<typeof HoldoutPriorReceiptReferenceSchema>

const HistoryObservationSchema = z
  .object({
    status: z.enum(["scan_complete", "scan_incomplete"]),
    reason_codes: z.array(HoldoutHistoryReasonCodeSchema).readonly(),
    receipts: z
      .array(HoldoutPriorReceiptReferenceSchema)
      .max(HOLDOUT_EXPOSURE_LIMITS.maxPriorReceipts)
      .readonly(),
  })
  .strict()
  .readonly()
type HoldoutHistoryObservation = z.infer<typeof HistoryObservationSchema>

const ReceiptPayloadSchema = HoldoutExposureIdentitySchema.unwrap()
  .extend({
    schema: z.literal("goppi.holdout_exposure_receipt.v1"),
    stage: z.literal("held_out"),
    cases: z
      .array(HoldoutExposureCaseSchema)
      .min(1)
      .max(HOLDOUT_EXPOSURE_LIMITS.maxCases)
      .readonly(),
    history_observation: HistoryObservationSchema,
    scope: z.literal(HOLDOUT_EXPOSURE_LIMITATIONS.scope),
    coverage_limitation: z.literal(HOLDOUT_EXPOSURE_LIMITATIONS.coverage_limitation),
    prior_history: z.literal(HOLDOUT_EXPOSURE_LIMITATIONS.prior_history),
    actual_workload_reads: z.literal(HOLDOUT_EXPOSURE_LIMITATIONS.actual_workload_reads),
  })
  .strict()

export const HoldoutExposureReceiptSchema = ReceiptPayloadSchema.extend({
  content_digest: DigestSchema,
  authentication_tag: DigestSchema,
})
  .strict()
  .readonly()
  .superRefine((receipt, context) => {
    const { content_digest, authentication_tag: _tag, ...payload } = receipt
    if (content_digest !== receiptDigest(payload))
      context.addIssue({ code: "custom", message: "holdout exposure receipt digest mismatch" })
    const caseIds = receipt.cases.map(({ case_id: caseId }) => caseId)
    if (new Set(caseIds).size !== caseIds.length)
      context.addIssue({ code: "custom", message: "holdout exposure case IDs must be unique" })
    const history = receipt.history_observation
    if (!isSortedUnique(history.reason_codes))
      context.addIssue({
        code: "custom",
        message: "history reason codes must be sorted and unique",
      })
    if ((history.status === "scan_complete") !== (history.reason_codes.length === 0))
      context.addIssue({ code: "custom", message: "history status must match its reason codes" })
    const runIds = history.receipts.map(({ run_id: runId }) => runId)
    if (!isSortedUnique(runIds) || runIds.includes(receipt.run_id))
      context.addIssue({ code: "custom", message: "history references must be sorted prior runs" })
  })
export type HoldoutExposureReceipt = z.infer<typeof HoldoutExposureReceiptSchema>

export type HoldoutExposureErrorCode =
  | "HOLDOUT_EXPOSURE_ADMISSION_REQUIRED"
  | "HOLDOUT_EXPOSURE_CASE_LIMIT"
  | "HOLDOUT_EXPOSURE_RECEIPT_BLOCKED"
  | "HOLDOUT_EXPOSURE_RECEIPT_CONFLICT"
  | "HOLDOUT_EXPOSURE_RECEIPT_INVALID"
  | "HOLDOUT_EXPOSURE_RECEIPT_TOO_LARGE"
  | "LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID"

/** Carries a stable code only; never private material or filesystem detail. */
export class HoldoutExposureError extends Error {
  readonly code: HoldoutExposureErrorCode

  constructor(code: HoldoutExposureErrorCode, options?: ErrorOptions) {
    super(code, options)
    this.name = "HoldoutExposureError"
    this.code = code
  }
}

export type HoldoutExposureReceiptRead =
  | Readonly<{ kind: "valid"; receipt: HoldoutExposureReceipt }>
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "invalid" }>
  | Readonly<{ kind: "unavailable" }>

type ReceiptCaseMaterial = Pick<
  LocalPrivateCase,
  "case_id" | "instruction" | "verifier_body" | "outcome" | "candidate_call"
>

/**
 * Keyed identity of exact private held-out material. Labels, ordering, run and
 * plan are excluded, so renamed identical material matches. The private nonce that
 * blinds a canonical JSON scorer is excluded from exposure identity; its v1 scoring
 * payload remains identical, including for exposure recorded before v2 authoring.
 */
export function calculateHoldoutCaseFingerprint(
  key: Uint8Array,
  material: Pick<LocalPrivateCase, "instruction" | "verifier_body" | "outcome" | "candidate_call">,
): string {
  const hmac = createHmac("sha256", key).update(FINGERPRINT_DOMAIN, "utf8")
  const parts = [material.instruction, exposureVerifierBody(material), material.outcome]
  if (material.candidate_call !== undefined) {
    parts.push(calculateCandidateJsonCallDigest(material.candidate_call))
  }
  for (const part of parts) {
    hmac.update(`${Buffer.byteLength(part, "utf8")}:`, "utf8")
    hmac.update(part, "utf8")
  }
  return `sha256:${hmac.digest("hex")}`
}

function exposureVerifierBody(
  material: Pick<LocalPrivateCase, "verifier_body" | "candidate_call">,
) {
  if (material.candidate_call === undefined) return material.verifier_body
  try {
    return canonicalCandidateJsonExpectedSourceBody(material.verifier_body)
  } catch {
    // Malformed bodies keep their former exact-byte identity; admission rejects them elsewhere.
    return material.verifier_body
  }
}

function holdoutExposureReceiptPath(runId: string): string {
  return `${RECEIPTS_ROOT}/${DigestSchema.parse(runId).slice("sha256:".length)}/receipt.json`
}

/**
 * Publishes, or reuses, the run's immutable receipt before any held-out case is
 * released. A valid existing receipt with the same identity and material is
 * reused without history reads or writes. Nothing here removes, renames,
 * overwrites, or repairs an existing receipt path.
 */
export async function admitHoldoutExposure(input: {
  readonly projectRoot: string
  readonly key: Uint8Array
  readonly identity: HoldoutExposureIdentity
  readonly cases: readonly ReceiptCaseMaterial[]
  /** Test seam for exercising resource bounds; production uses the defaults. */
  readonly limits?: Partial<HoldoutExposureLimits>
  /** Test seam for the discovery deadline; production uses performance.now. */
  readonly now?: () => number
}): Promise<HoldoutExposureReceipt> {
  const limits = { ...HOLDOUT_EXPOSURE_LIMITS, ...input.limits }
  if (input.cases.length === 0 || input.cases.length > limits.maxCases)
    throw new HoldoutExposureError("HOLDOUT_EXPOSURE_CASE_LIMIT")
  const identity = HoldoutExposureIdentitySchema.parse(input.identity)
  const material = {
    schema: "goppi.holdout_exposure_receipt.v1" as const,
    ...identity,
    stage: "held_out" as const,
    cases: input.cases.map((evalCase) => ({
      case_id: evalCase.case_id,
      case_fingerprint: calculateHoldoutCaseFingerprint(input.key, evalCase),
    })),
    ...HOLDOUT_EXPOSURE_LIMITATIONS,
  }

  // Refuse by material size alone, with room reserved for any history snapshot, so the
  // outcome never depends on how many prior receipts happen to exist.
  if (
    Buffer.byteLength(canonicalJson(material), "utf8") >
    limits.maxReceiptBytes - HISTORY_RESERVE_BYTES
  )
    throw new HoldoutExposureError("HOLDOUT_EXPOSURE_RECEIPT_TOO_LARGE")

  const existing = await readCurrentReceipt(input.projectRoot, identity.run_id, input.key)
  if (existing.kind === "valid")
    return adoptDurableReceipt(input.projectRoot, existing.receipt, material)
  if (existing.kind !== "missing") throw currentReceiptFailure(existing)

  const history = await observePriorReceipts(
    input.projectRoot,
    identity.run_id,
    input.key,
    limits,
    input.now ?? (() => performance.now()),
  )
  const receipt = sealHoldoutExposureReceipt(
    { ...material, history_observation: history },
    input.key,
  )
  if (Buffer.byteLength(`${canonicalJson(receipt)}\n`, "utf8") > limits.maxReceiptBytes)
    throw new HoldoutExposureError("HOLDOUT_EXPOSURE_RECEIPT_TOO_LARGE")
  try {
    await writeImmutableProjectJson(
      input.projectRoot,
      holdoutExposureReceiptPath(identity.run_id),
      receipt,
    )
  } catch (cause) {
    if (!(cause instanceof ProjectError)) throw cause
    if (cause.code !== "IMMUTABLE_CONFLICT")
      throw new HoldoutExposureError("HOLDOUT_EXPOSURE_RECEIPT_BLOCKED", { cause })
    // A concurrent same-run publisher won. Only its transient history may differ.
    const winner = await readCurrentReceipt(input.projectRoot, identity.run_id, input.key)
    if (winner.kind === "valid")
      return adoptDurableReceipt(input.projectRoot, winner.receipt, material)
    throw currentReceiptFailure(winner)
  }
  return receipt
}

/**
 * Reuses an existing receipt only after its identity and material match, then
 * flushes its directory entry: a previous publisher may have crashed after
 * linking the file but before synchronizing the directory.
 */
async function adoptDurableReceipt(
  root: string,
  receipt: HoldoutExposureReceipt,
  material: Omit<z.input<typeof ReceiptPayloadSchema>, "history_observation">,
): Promise<HoldoutExposureReceipt> {
  const matching = reuseMatchingReceipt(receipt, material)
  try {
    await syncDirectory(
      dirname(await resolveProjectArtifactPath(root, holdoutExposureReceiptPath(receipt.run_id))),
    )
  } catch (cause) {
    if (!isFilesystemError(cause)) throw cause
    throw new HoldoutExposureError("HOLDOUT_EXPOSURE_RECEIPT_BLOCKED", { cause })
  }
  return matching
}

async function readCurrentReceipt(
  root: string,
  runId: string,
  key: Uint8Array,
): Promise<HoldoutExposureReceiptRead> {
  try {
    return await readHoldoutExposureReceipt(root, runId, key)
  } catch (cause) {
    if (isFilesystemError(cause))
      throw new HoldoutExposureError("HOLDOUT_EXPOSURE_RECEIPT_BLOCKED", { cause })
    throw cause
  }
}

/** Seals a receipt payload with its content digest and local-key authentication tag. */
export function sealHoldoutExposureReceipt(
  payload: z.input<typeof ReceiptPayloadSchema>,
  key: Uint8Array,
): HoldoutExposureReceipt {
  const parsed = ReceiptPayloadSchema.parse(payload)
  const withDigest = { ...parsed, content_digest: receiptDigest(parsed) }
  return HoldoutExposureReceiptSchema.parse({
    ...withDigest,
    authentication_tag: authenticationTag(withDigest, key),
  })
}

/**
 * Reads one run's receipt without mutation. Schema, digest, authentication,
 * size, and path-identity failures are "invalid"; filesystem-safety refusals
 * are "unavailable". Read-budget exhaustion propagates to the caller.
 */
export async function readHoldoutExposureReceipt(
  root: string,
  runId: string,
  key: Uint8Array,
  options: Readonly<{ budget?: ReadProjectByteBudget }> = {},
): Promise<HoldoutExposureReceiptRead> {
  let bytes: string
  try {
    bytes = await readProjectFile(root, holdoutExposureReceiptPath(runId), {
      maxBytes: HOLDOUT_EXPOSURE_LIMITS.maxReceiptBytes,
      ...(options.budget === undefined ? {} : { budget: options.budget }),
    })
  } catch (cause) {
    if (cause instanceof ProjectReadBudgetExceededError) throw cause
    if (isMissing(cause)) return { kind: "missing" }
    if (cause instanceof ProjectArtifactTooLargeError) return { kind: "invalid" }
    if (cause instanceof ProjectError) return { kind: "unavailable" }
    throw cause
  }
  let receipt: HoldoutExposureReceipt
  try {
    receipt = HoldoutExposureReceiptSchema.parse(JSON.parse(bytes))
  } catch {
    return { kind: "invalid" }
  }
  const { authentication_tag, ...authenticated } = receipt
  if (
    receipt.run_id !== runId ||
    !timingSafeEqual(
      Buffer.from(authentication_tag.slice("sha256:".length), "hex"),
      Buffer.from(authenticationTag(authenticated, key).slice("sha256:".length), "hex"),
    )
  )
    return { kind: "invalid" }
  return { kind: "valid", receipt }
}

/** True when the run's receipt file exists. Never reads or creates receipt bytes. */
export async function holdoutExposureReceiptExists(root: string, runId: string): Promise<boolean> {
  return projectFileExists(root, holdoutExposureReceiptPath(runId))
}

/**
 * Chooses the binding for a completing run. A published receipt is always
 * bound (potential exposure is conservative); not_reached is possible only
 * when the held-out stage never ran and no receipt exists.
 */
export async function resolveHoldoutExposureBinding(
  root: string,
  runId: string,
  key: Uint8Array,
  heldOutReached: boolean,
): Promise<HoldoutExposureBinding> {
  const read = await readHoldoutExposureReceipt(root, runId, key)
  if (read.kind === "valid")
    return { status: "recorded", receipt_digest: read.receipt.content_digest }
  if (read.kind === "missing" && !heldOutReached) return { status: "not_reached" }
  throw new HoldoutExposureError("LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID")
}

/**
 * Verifies a completed result's exposure binding: a recorded binding must name
 * the run's authenticated receipt with matching identity; not_reached requires
 * that no receipt was ever published for the run. A missing receipt is a
 * binding failure, never ENOENT: replay treats a missing result as resumable
 * work, and a deleted receipt must not trigger replacement execution.
 */
export async function verifyHoldoutExposureBinding(
  root: string,
  input: Readonly<{
    binding: HoldoutExposureBinding
    run_id: string
    plan_digest: string
    execution_identity_digest: string
    baseline_snapshot_digest: string
    candidate_snapshot_digest: string
    planned_repeats: number
  }>,
  key: Uint8Array,
  options: Readonly<{ budget?: ReadProjectByteBudget }> = {},
): Promise<void> {
  if (input.binding.status === "not_reached") {
    let exists: boolean
    try {
      exists = await holdoutExposureReceiptExists(root, input.run_id)
    } catch (cause) {
      // Absence cannot be proven through an unsafe path.
      throw new HoldoutExposureError("LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID", { cause })
    }
    if (exists) throw new HoldoutExposureError("LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID")
    return
  }
  const read = await readHoldoutExposureReceipt(root, input.run_id, key, options)
  if (
    read.kind !== "valid" ||
    read.receipt.content_digest !== input.binding.receipt_digest ||
    read.receipt.plan_digest !== input.plan_digest ||
    read.receipt.execution_identity_digest !== input.execution_identity_digest ||
    read.receipt.baseline_snapshot_digest !== input.baseline_snapshot_digest ||
    read.receipt.candidate_snapshot_digest !== input.candidate_snapshot_digest ||
    read.receipt.planned_repeats !== input.planned_repeats
  )
    throw new HoldoutExposureError("LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID")
}

/**
 * Bounded, non-atomic traversal of other runs' receipts. Candidate names are
 * sorted before authentication so the captured set is deterministic for one
 * filesystem state. Unrelated damage degrades knowledge; it never blocks.
 */
async function observePriorReceipts(
  root: string,
  runId: string,
  key: Uint8Array,
  limits: HoldoutExposureLimits,
  now: () => number,
): Promise<HoldoutHistoryObservation> {
  const reasons = new Set<HoldoutHistoryReasonCode>()
  const deadline = now() + limits.discoveryTimeMs
  const self = DigestSchema.parse(runId).slice("sha256:".length)
  const candidates: string[] = []
  try {
    const observed = await resolveOptionalProjectDirectoryWithIdentity(root, RECEIPTS_ROOT)
    if (observed !== undefined)
      await readObservedProjectDirectory(observed, RECEIPTS_ROOT, async (entries) => {
        let visited = 0
        for await (const entry of entries) {
          if (now() > deadline) {
            reasons.add("time_limit")
            break
          }
          visited += 1
          if (visited > limits.maxDiscoveryEntries) {
            reasons.add("entry_limit")
            break
          }
          // Hidden operating-system metadata can never be a run directory.
          if (entry.name.startsWith(".")) continue
          if (!RUN_DIRECTORY_PATTERN.test(entry.name)) reasons.add("invalid_entry")
          else if (entry.name !== self) candidates.push(entry.name)
        }
      })
  } catch {
    // Initial absence is represented by `undefined`; loss after observation is incomplete.
    reasons.add("unavailable_receipt")
  }
  candidates.sort()

  const receipts: HoldoutPriorReceiptReference[] = []
  const budget: ReadProjectByteBudget = { remainingBytes: limits.discoveryReadBytes }
  for (const candidate of candidates) {
    if (receipts.length >= limits.maxPriorReceipts) {
      reasons.add("receipt_limit")
      break
    }
    if (now() > deadline) {
      reasons.add("time_limit")
      break
    }
    let read: HoldoutExposureReceiptRead
    try {
      read = await readHoldoutExposureReceipt(root, `sha256:${candidate}`, key, { budget })
    } catch (cause) {
      if (cause instanceof ProjectReadBudgetExceededError) {
        reasons.add("read_budget")
        break
      }
      if (!isFilesystemError(cause)) throw cause
      read = { kind: "unavailable" }
    }
    if (read.kind === "valid")
      receipts.push({ run_id: read.receipt.run_id, receipt_digest: read.receipt.content_digest })
    else reasons.add(read.kind === "invalid" ? "invalid_receipt" : "unavailable_receipt")
  }
  const reasonCodes = [...reasons].sort()
  return {
    status: reasonCodes.length === 0 ? "scan_complete" : "scan_incomplete",
    reason_codes: reasonCodes,
    receipts,
  }
}

function reuseMatchingReceipt(
  receipt: HoldoutExposureReceipt,
  material: Omit<z.input<typeof ReceiptPayloadSchema>, "history_observation">,
): HoldoutExposureReceipt {
  const {
    history_observation: _history,
    content_digest: _digest,
    authentication_tag: _tag,
    ...existing
  } = receipt
  if (canonicalJson(existing) !== canonicalJson(material))
    throw new HoldoutExposureError("HOLDOUT_EXPOSURE_RECEIPT_CONFLICT")
  return receipt
}

function currentReceiptFailure(
  read: Exclude<HoldoutExposureReceiptRead, { kind: "valid" }>,
): HoldoutExposureError {
  return new HoldoutExposureError(
    read.kind === "invalid"
      ? "HOLDOUT_EXPOSURE_RECEIPT_INVALID"
      : "HOLDOUT_EXPOSURE_RECEIPT_BLOCKED",
  )
}

function receiptDigest(payload: unknown): string {
  return calculateLengthPrefixedSha256([RECEIPT_DIGEST_DOMAIN, canonicalJson(payload)])
}

function authenticationTag(value: unknown, key: Uint8Array): string {
  return `sha256:${createHmac("sha256", key).update(RECEIPT_AUTH_DOMAIN).update(canonicalJson(value)).digest("hex")}`
}

/** Operating-system and project storage failures carry a string code; programming errors do not. */
export function isFilesystemError(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && typeof cause.code === "string"
}

function isSortedUnique(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || (values[index - 1] ?? "") < value)
}
