import { randomBytes } from "node:crypto"

import { z } from "zod"

import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { Base64Salt32Schema, DigestSchema } from "../contracts/common.js"
import {
  ensurePrivateProjectJsonTemplate,
  isNotUtf8ProjectFileRefusal,
  isRefusalAboutProjectFile,
  ProjectArtifactTooLargeError,
  readProjectFile,
} from "../project/artifacts.js"
import { ProjectError } from "../project/errors.js"
import { isMissing } from "../project/private-filesystem.js"
import { calculateSplitPolicyDigest } from "./digests.js"
import { LocalEvalsetAuthoringError } from "./local-authoring-error.js"
import { assignSplit } from "./split.js"
import { type SplitPolicy, SplitPolicySchema } from "./types.js"

/** CSPRNG bytes per generated split salt: 256 bits, above the 128-bit floor against guessing. */
const SPLIT_SALT_BYTES = 32

/**
 * Draws before a generated salt is refused. One random salt leaves a split empty with probability
 * (1 - f)^n + f^n for n cases and confirm fraction f, so 64 draws all fail at most 3.1e-6 when
 * n >= 2 and f is in [0.1, 0.9]. Only settings with n * f far below 1 keep failing, and they need
 * more cases or another fraction rather than more draws.
 */
const SPLIT_SALT_MAX_DRAWS = 64

const SPLIT_SALT_RECORD_SCHEMA = "goppi.private_split_salt.v1"
const SPLIT_SALT_KEY_DOMAIN = "goppi:private-split-salt-key:v1"
/** A record holds an evalset_id of at most 128 characters, so goppi's own stay far below this. */
const SPLIT_SALT_RECORD_MAX_BYTES = 4 * 1024
/** Context key that names the record in a failure to read it as a private file. */
const UNREADABLE_RECORD_KEY = "split_salt_record"

const SplitSaltRecordSchema = z
  .object({
    schema: z.literal(SPLIT_SALT_RECORD_SCHEMA),
    evalset_id: z.string().min(1),
    salt: z.string().min(1),
    origin: z.enum(["csprng_generated", "synthetic_fixture_fixed"]).optional(),
    split_policy_digest: DigestSchema.optional(),
  })
  .strict()
  .readonly()
  .superRefine((record, context) => {
    if (
      record.origin === "synthetic_fixture_fixed"
        ? !SuppliedSaltSchema.safeParse(record.salt).success
        : !Base64Salt32Schema.safeParse(record.salt).success
    )
      context.addIssue({ code: "custom", message: "split salt record value is invalid" })
  })

/** A salt that a synthetic fixture spec fixes follows the stored policy's own salt rule. */
const SuppliedSaltSchema = SplitPolicySchema.unwrap().shape.salt

/**
 * The stored split policy with its salt left to drafting. Any salt key a spec writes is kept as
 * written, even `""` or `null`, so drafting can refuse it for a curated evaluation set by name
 * instead of as a malformed field.
 */
export const AuthoringSplitPolicySchema = SplitPolicySchema.unwrap()
  .extend({ salt: z.unknown().optional() })
  .strict()
  .readonly()

export type AuthoringSplitPolicy = z.infer<typeof AuthoringSplitPolicySchema>

/** Whether a spec's own salt is one a synthetic fixture may fix: absent or a nonempty string. */
export function isFixableSplitSalt(salt: unknown): boolean {
  return salt === undefined || SuppliedSaltSchema.safeParse(salt).success
}

/**
 * What happened to the private split salt record: drafting kept a newly generated salt, reused
 * the one kept for this evalset_id, or used the salt a synthetic fixture spec fixed.
 */
export type SplitSaltRecordState = "created" | "reused" | "not_used"

/** Where an approved evaluation set's split salt came from, as approval and exports report it. */
const SplitSaltOriginSchema = z.enum([
  "csprng_generated",
  "synthetic_fixture_fixed",
  "human_supplied",
])

/**
 * `split_salt_guessable`: a salt goppi did not generate may be guessed from the
 * split_policy_digest that exports publish, which reveals the split of any guessed case ID.
 */
const SplitSaltLimitationSchema = z.enum(["split_salt_guessable"])

export const SplitSaltViewSchema = z
  .object({
    origin: SplitSaltOriginSchema,
    limitations: z.array(SplitSaltLimitationSchema).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((view, context) => {
    const expected = view.origin === "csprng_generated" ? [] : ["split_salt_guessable"]
    if (
      view.limitations.length !== expected.length ||
      view.limitations.some((limitation, index) => limitation !== expected[index])
    )
      context.addIssue({
        code: "custom",
        message: "split salt limitations do not match its origin",
      })
  })
export type SplitSaltView = z.infer<typeof SplitSaltViewSchema>

/**
 * Reads where a stored split salt came from. goppi marks every salt it generates; a draft or
 * approval receipt without the mark holds a salt its spec supplied, which for a curated
 * evaluation set means a person, since every record from before generated salts has no mark.
 */
export function splitSaltView(
  stored: Readonly<{
    classification: "synthetic_fixture" | "curated_development"
    split_salt_origin?: "csprng_generated" | undefined
  }>,
): SplitSaltView {
  if (stored.split_salt_origin === "csprng_generated")
    return { origin: "csprng_generated", limitations: [] }
  return {
    origin:
      stored.classification === "synthetic_fixture" ? "synthetic_fixture_fixed" : "human_supplied",
    limitations: ["split_salt_guessable"],
  }
}

/**
 * The split salt record that a refusal found is not a private file of at most 4 KiB: one with the
 * wrong mode or owner, a second hard link, a directory or symlink in its place, or too many bytes.
 * The refusal keeps its own code. One about a directory on the way or the scan beside the record,
 * or one a retry may clear, names no record and keeps its own guidance.
 */
export function unreadableSplitSaltRecord(cause: unknown): string | undefined {
  return cause instanceof ProjectError || cause instanceof ProjectArtifactTooLargeError
    ? cause.context[UNREADABLE_RECORD_KEY]
    : undefined
}

/** Application facts that drafting needs but does not own. */
export type LocalEvalsetAuthoringPorts = Readonly<{
  /**
   * Whether any verified earlier artifact binds this evalset_id to an assignment. The authoring
   * boundary also inventories immutable drafts and approvals, including drafts without aliases.
   */
  hasEarlierDraft: (evalsetId: string) => Promise<boolean>
}>

/**
 * The one private record of the salt goppi generated for an evalset_id, named by a digest of it
 * because an evalset_id is not a path segment. Redrafting reads it, so the split stays fixed while
 * the cases are edited, and a new split takes a new evalset_id.
 */
export function splitSaltRecordPath(evalsetId: string): string {
  const key = calculateLengthPrefixedSha256([SPLIT_SALT_KEY_DOMAIN, evalsetId])
  return `.goppi/authoring/private/split-salts/${key.slice("sha256:".length)}.json`
}

/** Whether this salt puts at least one of these cases in explore and one in confirm. */
function leavesBothSplitsNonempty(
  salt: string,
  caseIds: readonly string[],
  confirmFraction: number,
): boolean {
  const policy = {
    schema: "goppi.split_policy.v1",
    algorithm: "sha256_threshold_v1",
    salt,
    confirm_fraction: confirmFraction,
  } as const
  const splits = new Set(caseIds.map((caseId) => assignSplit(caseId, policy)))
  return splits.has("explore") && splits.has("confirm")
}

/**
 * Discards every draw that would leave explore or confirm empty, the simple discard method of NIST
 * SP 800-90A Rev. 1 appendix A.5.1, and gives up after SPLIT_SALT_MAX_DRAWS. The kept split is the
 * random split conditioned on both sides being nonempty: a case is confirm with probability
 * (f - f^n) / (1 - (1 - f)^n - f^n) instead of f. Only that condition becomes known, and approval
 * already requires it.
 */
export function chooseGeneratedSplitSalt(
  draw: () => Uint8Array,
  caseIds: readonly string[],
  confirmFraction: number,
): string | undefined {
  for (let index = 0; index < SPLIT_SALT_MAX_DRAWS; index += 1) {
    const salt = Base64Salt32Schema.parse(Buffer.from(draw()).toString("base64"))
    if (leavesBothSplitsNonempty(salt, caseIds, confirmFraction)) return salt
  }
  return undefined
}

export type SplitSaltOrigin = "csprng_generated" | "synthetic_fixture_fixed"
export type SplitSaltResolution = Readonly<{
  kind: "supplied" | "kept" | "drawn"
  salt: string
  origin: SplitSaltOrigin
}>

/**
 * Takes a synthetic fixture's own salt, the salt kept for this evalset_id, or a newly drawn one,
 * and decides every salt refusal from case IDs and the fraction alone. It only reads; the caller
 * establishes the assignment boundary before writing any authoring material.
 */
export async function resolveSplitSalt(
  projectRoot: string,
  authored: Readonly<{
    evalset_id: string
    classification: "synthetic_fixture" | "curated_development"
    split_policy: AuthoringSplitPolicy
  }>,
  caseIds: readonly string[],
  ports: LocalEvalsetAuthoringPorts,
): Promise<SplitSaltResolution> {
  const supplied = authored.split_policy.salt
  const confirmFraction = authored.split_policy.confirm_fraction
  // A salt a person writes can be guessed from the split_policy_digest that exports publish, so a
  // curated evaluation set never takes one, whatever value the key holds.
  if (authored.classification === "curated_development" && supplied !== undefined)
    throw new LocalEvalsetAuthoringError("SPLIT_SALT_SUPPLIED", {
      fieldPaths: ["split_policy.salt"],
    })
  let resolved: SplitSaltResolution
  if (supplied !== undefined) {
    // Only a synthetic fixture fixes its salt. It is published test and example data, so its split
    // is public by design, and its spec is the one place to change it.
    resolved = {
      kind: "supplied",
      salt: SuppliedSaltSchema.parse(supplied),
      origin: "synthetic_fixture_fixed",
    }
  } else {
    resolved = await keptOrDrawnSplitSalt(projectRoot, authored.evalset_id, ports, () =>
      chooseGeneratedSplitSalt(drawSplitSaltBytes, caseIds, confirmFraction),
    )
  }
  if (authored.classification === "curated_development" && resolved.origin !== "csprng_generated")
    throw new LocalEvalsetAuthoringError("SPLIT_ASSIGNMENT_MISMATCH")
  if (!leavesBothSplitsNonempty(resolved.salt, caseIds, confirmFraction))
    throw new LocalEvalsetAuthoringError("PARTITION_INCOMPLETE")
  return resolved
}

/**
 * Keeps a drawn salt unless another draft of this evalset_id kept its own first. That salt is
 * used once and never replaced by another draw: a split it would leave empty is refused.
 */
export async function keepDrawnSplitSalt(
  projectRoot: string,
  evalsetId: string,
  drawn: string,
  caseIds: readonly string[],
  confirmFraction: number,
): Promise<Readonly<{ salt: string; record: "created" | "reused" }>> {
  const splitPolicy: SplitPolicy = {
    schema: "goppi.split_policy.v1",
    algorithm: "sha256_threshold_v1",
    salt: drawn,
    confirm_fraction: confirmFraction,
  }
  const kept = await claimSplitSaltRecord(
    projectRoot,
    evalsetId,
    drawn,
    "csprng_generated",
    calculateSplitPolicyDigest(splitPolicy),
  )
  if (
    kept.origin !== "csprng_generated" ||
    !leavesBothSplitsNonempty(kept.salt, caseIds, confirmFraction)
  )
    throw new LocalEvalsetAuthoringError("PARTITION_INCOMPLETE")
  return kept
}

/** Atomically claims or reads the existing per-ID salt commitment without replacing it. */
export async function claimSplitSaltRecord(
  projectRoot: string,
  evalsetId: string,
  salt: string,
  origin: SplitSaltOrigin = "csprng_generated",
  splitPolicyDigest?: string,
): Promise<
  Readonly<{
    salt: string
    origin: SplitSaltOrigin
    splitPolicyDigest?: string
    record: "created" | "reused"
  }>
> {
  const record = SplitSaltRecordSchema.parse({
    schema: SPLIT_SALT_RECORD_SCHEMA,
    evalset_id: evalsetId,
    salt,
    ...(origin === "synthetic_fixture_fixed" ? { origin } : {}),
    ...(splitPolicyDigest === undefined
      ? {}
      : { split_policy_digest: DigestSchema.parse(splitPolicyDigest) }),
  })
  const state = await ensurePrivateProjectJsonTemplate(
    projectRoot,
    splitSaltRecordPath(evalsetId),
    record,
  )
  const stored = await readKeptSalt(projectRoot, evalsetId)
  if (stored === undefined)
    throw new LocalEvalsetAuthoringError("SPLIT_SALT_RECORD_INVALID", {
      recordPath: splitSaltRecordPath(evalsetId),
    })
  return {
    ...stored,
    record:
      state === "created" &&
      stored.salt === salt &&
      stored.origin === origin &&
      stored.splitPolicyDigest === splitPolicyDigest
        ? "created"
        : "reused",
  }
}

/** Reads the existing private salt commitment, preserving path and file refusal details. */
export async function readSplitSaltRecord(
  projectRoot: string,
  evalsetId: string,
): Promise<
  Readonly<{ salt: string; origin: SplitSaltOrigin; splitPolicyDigest?: string }> | undefined
> {
  return readKeptSalt(projectRoot, evalsetId)
}

async function keptOrDrawnSplitSalt(
  projectRoot: string,
  evalsetId: string,
  ports: LocalEvalsetAuthoringPorts,
  draw: () => string | undefined,
): Promise<SplitSaltResolution> {
  const kept = await readKeptSalt(projectRoot, evalsetId)
  if (kept !== undefined) return { kind: "kept", salt: kept.salt, origin: kept.origin }
  if (await ports.hasEarlierDraft(evalsetId)) {
    // A concurrent first draft may have kept its salt since the read above; reuse it if so.
    const keptSince = await readKeptSalt(projectRoot, evalsetId)
    if (keptSince !== undefined)
      return { kind: "kept", salt: keptSince.salt, origin: keptSince.origin }
    // Without the kept salt, a new one would quietly re-split the cases this evalset_id drafted.
    throw new LocalEvalsetAuthoringError("SPLIT_SALT_RECORD_MISSING", {
      recordPath: splitSaltRecordPath(evalsetId),
    })
  }
  const drawn = draw()
  if (drawn === undefined) throw new LocalEvalsetAuthoringError("PARTITION_INCOMPLETE")
  return { kind: "drawn", salt: drawn, origin: "csprng_generated" }
}

function drawSplitSaltBytes(): Uint8Array {
  return randomBytes(SPLIT_SALT_BYTES)
}

/**
 * Reads the kept salt of an evalset_id. Bytes that are not this evalset_id's record, bytes that are
 * not UTF-8 included, are refused as an invalid record. Path safety, permission and size failures
 * keep the project's own errors and codes; one about the record file itself is marked with it, so
 * the guidance can name its repair.
 */
async function readKeptSalt(
  projectRoot: string,
  evalsetId: string,
): Promise<
  Readonly<{ salt: string; origin: SplitSaltOrigin; splitPolicyDigest?: string }> | undefined
> {
  const recordPath = splitSaltRecordPath(evalsetId)
  let text: string
  try {
    text = await readProjectFile(projectRoot, recordPath, {
      maxBytes: SPLIT_SALT_RECORD_MAX_BYTES,
    })
  } catch (cause) {
    if (isMissing(cause)) return undefined
    // Bytes that are not UTF-8 are a damaged record, as bad JSON is; the file itself was sound.
    if (isNotUtf8ProjectFileRefusal(cause))
      throw new LocalEvalsetAuthoringError("SPLIT_SALT_RECORD_INVALID", { recordPath })
    const marked = { [UNREADABLE_RECORD_KEY]: recordPath }
    if (cause instanceof ProjectArtifactTooLargeError)
      throw new ProjectArtifactTooLargeError(marked, { cause })
    if (
      cause instanceof ProjectError &&
      (await isRefusalAboutProjectFile(projectRoot, recordPath, cause))
    )
      throw new ProjectError(cause.code, { ...marked, ...cause.context }, { cause })
    throw cause
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    value = undefined
  }
  const record = SplitSaltRecordSchema.safeParse(value)
  if (!record.success || record.data.evalset_id !== evalsetId)
    throw new LocalEvalsetAuthoringError("SPLIT_SALT_RECORD_INVALID", {
      recordPath: splitSaltRecordPath(evalsetId),
    })
  return {
    salt: record.data.salt,
    origin: record.data.origin ?? "csprng_generated",
    ...(record.data.split_policy_digest === undefined
      ? {}
      : { splitPolicyDigest: record.data.split_policy_digest }),
  }
}
