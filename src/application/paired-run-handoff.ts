import { randomBytes } from "node:crypto"
import type { Stats } from "node:fs"
import { lstat, opendir } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"

import { z } from "zod"

import { PairedTrajectoryCaptureProfileSchema } from "../binding/paired-trajectory.js"
import { parseUtf8Json } from "../content-addressing/exact-utf8.js"
import {
  SALTED_COMMITMENT_PROFILE,
  SALTED_COMMITMENT_SALT_BYTES,
} from "../content-addressing/salted-commitment.js"
import { DigestSchema } from "../contracts/common.js"
import { type RunResponseModel, RunResponseModelSchema } from "../contracts/response-model.js"
import { SplitSaltViewSchema, splitSaltView } from "../evalset/split-salt.js"
import type { ApprovedEvalsetBundle } from "../evalset/storage.js"
import {
  publishPrivateFileNoReplace,
  reserveFreshPrivateExchangeDirectory,
  syncDirectory,
} from "../project/private-filesystem.js"
import {
  PrivateSaltPublicationError,
  publishPrivateSaltBeforeExchange,
} from "../project/private-salt-publication.js"
import { rejectMutableAncestorSymlinks } from "../project/project-path-boundary.js"
import {
  readStableDirectory,
  StableDirectoryReadError,
  sameStableDirectory,
} from "../project/stable-directory-reader.js"
import type { AuthenticatedNativePairedRun } from "./live-execution/paired-run-projection.js"
import { loadPairedTrajectoryForRun } from "./live-execution/paired-trajectory-source.js"
import { projectRunResponseModel } from "./live-execution/run-response-model.js"
import type { PackageMeasurement } from "./package-measurement.js"
import {
  PAIRED_ALL_FILES,
  PAIRED_ASSIGNMENT_SALT_FILE,
  PAIRED_ASSIGNMENT_SALT_MAX_FILE_BYTES,
  PAIRED_MAX_OUTPUT_BYTES,
  serializePairedAssignmentSalt,
} from "./paired-run-exchange.js"
import {
  PairedRunExportError,
  preparePairedRunExport,
  preparePairedRunExportV2,
  preparePairedRunExportV3,
} from "./paired-run-export.js"
import { PairedRunVerifyError, readPairedRunExchange } from "./paired-run-verify.js"
import {
  PairedTrajectoryManifestSchema,
  parseTrajectoryDocument,
  prepareTrajectoryExchange,
  prepareTrajectoryExchangeV2,
  TRAJECTORY_FILES,
  TRAJECTORY_MAX_BYTES,
  TrajectoryAvailabilityCountsSchema,
  type TrajectoryBytes,
  trajectoryFileMaxBytes,
  validateTrajectoryExchange,
} from "./paired-trajectory-exchange.js"
import { responseModelExportRemediation } from "./response-model-text.js"

export { PairedRunExportError, PairedRunVerifyError }

const MAX_READ_MS = 30_000
const MAX_HANDOFF_BYTES = PAIRED_MAX_OUTPUT_BYTES + TRAJECTORY_MAX_BYTES
const ExchangeFormatSchema = z.enum(["v1", "v2", "v3"])
/** The trajectory companion's own format: v3 adds only the analysis plan and reuses v2's. */
const TrajectoryFormatSchema = z.enum(["v1", "v2"])
type ExchangeFormat = z.infer<typeof ExchangeFormatSchema>
function companionFormat(format: ExchangeFormat): z.infer<typeof TrajectoryFormatSchema> {
  return format === "v1" ? "v1" : "v2"
}
const TrajectoryPresentSchema = z
  .object({
    status: z.enum(["exported", "valid"]),
    output: z.string().min(1),
    format: TrajectoryFormatSchema,
    manifest_digest: DigestSchema,
    availability_counts: TrajectoryAvailabilityCountsSchema,
    capture_profile: PairedTrajectoryCaptureProfileSchema,
  })
  .strict()
  .readonly()
const TrajectoryAbsentSchema = z
  .object({
    status: z.literal("not_supplied"),
    output: z.null(),
    format: z.null(),
    manifest_digest: z.null(),
    availability_counts: z.null(),
    capture_profile: z.null(),
  })
  .strict()
  .readonly()

const ExportResultV1Schema = z
  .object({
    schema: z.literal("goppi.paired_run_export_result.v2"),
    layout: z.literal("paired_trajectory_handoff"),
    format: z.literal("v1"),
    output: z.string().min(1),
    paired_output: z.string().min(1),
    row_count: z.number().int().nonnegative(),
    manifest_digest: DigestSchema,
    trajectory: TrajectoryPresentSchema.unwrap()
      .extend({ status: z.literal("exported"), format: z.literal("v1") })
      .readonly(),
    local_checks: z
      .object({
        source_authentication: z.literal("checked"),
        retained_trace_binding: z.literal("checked_for_retained_units"),
      })
      .strict(),
    portable_checks: z.object({ content_closure: z.literal("valid") }).strict(),
    independent_provenance_established: z.literal(false),
    /** Where the evaluation set's split salt came from; the exchange carries only its digest. */
    split_salt: SplitSaltViewSchema,
    /** Other model names that the provider reported; the exchange itself has no field for them. */
    response_model: RunResponseModelSchema.optional(),
  })
  .strict()
/** v2 adds only the committed assignment and where its salt went; the salt never enters a result. */
const ExportResultV2Schema = ExportResultV1Schema.extend({
  format: z.literal("v2"),
  trajectory: TrajectoryPresentSchema.unwrap()
    .extend({ status: z.literal("exported"), format: z.literal("v2") })
    .readonly(),
  assignment_binding: z
    .object({
      commitment_profile: z.literal(SALTED_COMMITMENT_PROFILE),
      assignment_commitment: DigestSchema,
    })
    .strict()
    .readonly(),
  assignment_salt: z.literal("written_outside_exchange"),
}).strict()
/** v3 adds the digest of the analysis plan that the source cycle plan sealed. */
const ExportResultV3Schema = ExportResultV2Schema.extend({
  format: z.literal("v3"),
  analysis_plan_digest: DigestSchema,
}).strict()
export const PairedRunExportResultSchema = z.union([
  ExportResultV1Schema.readonly(),
  ExportResultV2Schema.readonly(),
  ExportResultV3Schema.readonly(),
])

export const PairedRunVerificationResultSchema = z
  .object({
    schema: z.literal("goppi.paired_run_verification_result.v2"),
    status: z.literal("valid"),
    layout: z.enum(["bare_paired", "paired_trajectory_handoff"]),
    input: z.string().min(1),
    paired_output: z.string().min(1),
    format: ExchangeFormatSchema,
    format_scope: z.literal("terminal_native_paired_run"),
    cycle_status: z.enum(["completed", "stopped"]),
    row_count: z.number().int().nonnegative(),
    manifest_digest: DigestSchema,
    trajectory: z.union([
      TrajectoryPresentSchema.unwrap()
        .extend({ status: z.literal("valid") })
        .readonly(),
      TrajectoryAbsentSchema,
    ]),
    integrity_scope: z.literal("self_consistent_content_closure"),
    authenticity: z.literal("content_digest_only"),
    local_checks: z
      .object({
        source_authentication: z.literal("not_reperformed"),
        retained_trace_binding: z.literal("not_reperformed"),
      })
      .strict(),
    portable_checks: z.object({ content_closure: z.literal("valid") }).strict(),
    source_local_authentication_independently_reverified: z.literal(false),
    producer_projection_independently_verified: z.literal(false),
    independent_provenance_established: z.literal(false),
    privacy_status: z.enum(["private_defaults_match", "private_defaults_differ"]),
  })
  .strict()
  .readonly()
  .superRefine((result, context) => {
    if (
      (result.layout === "bare_paired") !== (result.trajectory.status === "not_supplied") ||
      (result.trajectory.format !== null &&
        result.trajectory.format !== companionFormat(result.format))
    )
      context.addIssue({ code: "custom", message: "handoff result layout mismatch" })
  })

type PairedExportInput = Parameters<typeof preparePairedRunExport>[0] &
  Readonly<{ outputRoot: string }> &
  (
    | Readonly<{ exchangeFormat?: "v1"; assignmentSaltOutput?: undefined }>
    /** v2 and v3 are selected explicitly and write their assignment salt outside the exchange. */
    | Readonly<{ exchangeFormat: "v2" | "v3"; assignmentSaltOutput: string }>
  )
type PairedExportHooks = Readonly<{
  beforeWrite?: (name: string) => void | Promise<void>
  afterAssignmentSaltWrite?: () => void | Promise<void>
  /** Fixture seam for deterministic producer-build records. */
  packageMeasurement?: PackageMeasurement
}>

export async function exportPairedRun(input: PairedExportInput, injected: PairedExportHooks = {}) {
  try {
    const deadline = performance.now() + boundedLimit(input.limits?.maxReadMs, MAX_READ_MS)
    if (input.exchangeFormat === "v2" || input.exchangeFormat === "v3")
      return await exportSaltedPairedRun(input, deadline, injected)
    const paired = await preparePairedRunExport(input)
    const responseModel = exportableResponseModel(paired.source, input.alias)
    const units = await loadPairedTrajectoryForRun({
      projectRoot: input.projectRoot,
      source: paired.source,
      budget: { remainingBytes: TRAJECTORY_MAX_BYTES },
      deadline,
    })
    const trajectory = prepareTrajectoryExchange(paired, units)
    remainingMs(deadline)
    if (paired.totalBytes + trajectory.totalBytes > MAX_HANDOFF_BYTES)
      throw new PairedRunExportError("PAIRED_EXPORT_LIMIT_EXCEEDED")
    const splitSalt = approvedSplitSalt(paired.source)
    const output = await publishHandoff(input, paired.bytes, trajectory.bytes, injected)
    return PairedRunExportResultSchema.parse({
      schema: "goppi.paired_run_export_result.v2",
      layout: "paired_trajectory_handoff",
      format: "v1",
      output,
      paired_output: join(output, "paired"),
      row_count: paired.rows.length,
      manifest_digest: paired.manifest.content_digest,
      trajectory: {
        status: "exported",
        output: join(output, "trajectory"),
        format: "v1",
        manifest_digest: trajectory.manifest.content_digest,
        availability_counts: trajectory.document.availability_counts,
        capture_profile: trajectory.document.profile,
      },
      local_checks: {
        source_authentication: "checked",
        retained_trace_binding: "checked_for_retained_units",
      },
      portable_checks: { content_closure: "valid" },
      independent_provenance_established: false,
      split_salt: splitSalt,
      ...(responseModel === undefined ? {} : { response_model: responseModel }),
    })
  } catch (cause) {
    if (cause instanceof PairedRunExportError) throw cause
    throw new PairedRunExportError(
      isLimit(cause) ? "PAIRED_EXPORT_LIMIT_EXCEEDED" : "PAIRED_EXPORT_SOURCE_INVALID",
      { cause },
    )
  }
}

/**
 * Follows the reviewed answer export: one fresh CSPRNG salt per export, both destinations checked
 * before either is written, the salt published and read back first, then the exchange.
 */
async function exportSaltedPairedRun(
  input: Extract<PairedExportInput, { exchangeFormat: "v2" | "v3" }>,
  deadline: number,
  injected: PairedExportHooks,
) {
  const salt = randomBytes(SALTED_COMMITMENT_SALT_BYTES)
  const prepare =
    input.exchangeFormat === "v3" ? preparePairedRunExportV3 : preparePairedRunExportV2
  const paired = await prepare(input, salt, {
    ...(injected.packageMeasurement === undefined
      ? {}
      : { packageMeasurement: injected.packageMeasurement }),
  })
  const responseModel = exportableResponseModel(paired.source, input.alias)
  const units = await loadPairedTrajectoryForRun({
    projectRoot: input.projectRoot,
    source: paired.source,
    budget: { remainingBytes: TRAJECTORY_MAX_BYTES },
    deadline,
  })
  const trajectory = prepareTrajectoryExchangeV2(paired, units, paired.plainAssignmentDigest)
  remainingMs(deadline)
  if (paired.totalBytes + trajectory.totalBytes > MAX_HANDOFF_BYTES)
    throw new PairedRunExportError("PAIRED_EXPORT_LIMIT_EXCEEDED")
  const splitSalt = approvedSplitSalt(paired.source)
  const assignmentCommitment = paired.execution.source.assignment_digest
  try {
    await publishPrivateSaltBeforeExchange({
      projectRoot: input.projectRoot,
      exchangeOutput: input.outputRoot,
      saltOutput: input.assignmentSaltOutput,
      saltFile: PAIRED_ASSIGNMENT_SALT_FILE,
      saltBytes: serializePairedAssignmentSalt(salt, assignmentCommitment),
      maxSaltBytes: PAIRED_ASSIGNMENT_SALT_MAX_FILE_BYTES,
      ...(injected.afterAssignmentSaltWrite === undefined
        ? {}
        : { afterSaltWrite: injected.afterAssignmentSaltWrite }),
    })
  } catch (cause) {
    throw new PairedRunExportError(
      cause instanceof PrivateSaltPublicationError && cause.destination === "exchange"
        ? "PAIRED_EXPORT_OUTPUT_INVALID"
        : "PAIRED_EXPORT_SALT_OUTPUT_INVALID",
      { cause },
    )
  }
  const output = await publishHandoff(input, paired.bytes, trajectory.bytes, injected, {
    rejectAncestorSymlinks: true,
  })
  return PairedRunExportResultSchema.parse({
    schema: "goppi.paired_run_export_result.v2",
    layout: "paired_trajectory_handoff",
    format: input.exchangeFormat,
    output,
    paired_output: join(output, "paired"),
    row_count: paired.rows.length,
    manifest_digest: paired.manifest.content_digest,
    trajectory: {
      status: "exported",
      output: join(output, "trajectory"),
      format: "v2",
      manifest_digest: trajectory.manifest.content_digest,
      availability_counts: trajectory.document.availability_counts,
      capture_profile: trajectory.document.profile,
    },
    local_checks: {
      source_authentication: "checked",
      retained_trace_binding: "checked_for_retained_units",
    },
    portable_checks: { content_closure: "valid" },
    independent_provenance_established: false,
    split_salt: splitSalt,
    ...(responseModel === undefined ? {} : { response_model: responseModel }),
    assignment_binding: {
      commitment_profile: SALTED_COMMITMENT_PROFILE,
      assignment_commitment: assignmentCommitment,
    },
    assignment_salt: "written_outside_exchange",
    ...("analysis_plan_digest" in paired.execution.source
      ? { analysis_plan_digest: paired.execution.source.analysis_plan_digest }
      : {}),
  })
}

/** Writes each child completely, its manifest last; an interruption leaves no complete child. */
async function publishHandoff(
  input: Readonly<{ projectRoot: string; outputRoot: string }>,
  pairedBytes: Readonly<Record<(typeof PAIRED_ALL_FILES)[number], Buffer>>,
  trajectoryBytes: TrajectoryBytes,
  injected: PairedExportHooks,
  options: Readonly<{ rejectAncestorSymlinks?: boolean }> = {},
): Promise<string> {
  try {
    if (options.rejectAncestorSymlinks === true)
      await rejectMutableAncestorSymlinks(dirname(input.outputRoot))
    const output = await reserveFreshPrivateExchangeDirectory(input.projectRoot, input.outputRoot)
    const pairedRoot = await reserveFreshPrivateExchangeDirectory(
      input.projectRoot,
      join(output, "paired"),
    )
    const trajectoryRoot = await reserveFreshPrivateExchangeDirectory(
      input.projectRoot,
      join(output, "trajectory"),
    )
    for (const [root, prefix, bytes, names] of [
      [pairedRoot, "paired", pairedBytes, PAIRED_ALL_FILES],
      [trajectoryRoot, "trajectory", trajectoryBytes, TRAJECTORY_FILES],
    ] as const) {
      for (const name of names) {
        await injected.beforeWrite?.(`${prefix}/${name}`)
        const content = (bytes as Readonly<Record<string, Buffer>>)[name]
        if (content === undefined) throw new Error("missing prepared file")
        const publication = await publishPrivateFileNoReplace({
          target: join(root, name),
          artifact: name,
          content: content.toString("utf8"),
        })
        if (publication !== "created") throw new Error("handoff destination exists")
      }
      await syncDirectory(root)
    }
    await syncDirectory(output)
    return output
  } catch (cause) {
    throw new PairedRunExportError("PAIRED_EXPORT_OUTPUT_INVALID", { cause })
  }
}

export async function verifyPairedRunExchange(
  input: Readonly<{ inputRoot: string; maxBytes?: number; maxReadMs?: number; maxRows?: number }>,
  injected: Readonly<{
    afterRead?: (name: string) => void | Promise<void>
    onVerified?: (read: Awaited<ReturnType<typeof readPairedRunExchange>>) => void | Promise<void>
  }> = {},
) {
  try {
    const deadline = performance.now() + boundedLimit(input.maxReadMs, MAX_READ_MS)
    const topology = await readHandoffTopology(input.inputRoot, deadline)
    const outer = topology.layout === "paired_trajectory_handoff"
    const maximumBytes = boundedLimit(
      input.maxBytes,
      outer ? MAX_HANDOFF_BYTES : PAIRED_MAX_OUTPUT_BYTES,
    )
    const pairedRoot = outer ? join(input.inputRoot, "paired") : input.inputRoot
    const paired = await readPairedRunExchange(
      {
        inputRoot: pairedRoot,
        maxBytes: Math.min(maximumBytes, PAIRED_MAX_OUTPUT_BYTES),
        maxReadMs: remainingMs(deadline),
        ...(input.maxRows === undefined ? {} : { maxRows: input.maxRows }),
      },
      { afterRead: (name) => injected.afterRead?.(outer ? `paired/${name}` : name) },
    )
    let privateDefaultsMatch = topology.privateDefaultsMatch && paired.privateDefaultsMatch
    let trajectory:
      | z.infer<typeof TrajectoryPresentSchema>
      | z.infer<typeof TrajectoryAbsentSchema> = {
      status: "not_supplied",
      output: null,
      format: null,
      manifest_digest: null,
      availability_counts: null,
      capture_profile: null,
    }
    if (outer) {
      const trajectoryRoot = join(input.inputRoot, "trajectory")
      const remainingBytes = maximumBytes - paired.totalBytes
      if (remainingBytes <= 0) throw new PairedRunVerifyError("PAIRED_VERIFY_LIMIT_EXCEEDED")
      const read = await readStableDirectory(
        {
          root: trajectoryRoot,
          files: TRAJECTORY_FILES.map((name) => ({ name, maxBytes: trajectoryFileMaxBytes(name) })),
          maxBytes: Math.min(remainingBytes, TRAJECTORY_MAX_BYTES),
          maxReadMs: remainingMs(deadline),
        },
        { afterRead: (name) => injected.afterRead?.(`trajectory/${name}`) },
      )
      const document = parseTrajectoryDocument(parseUtf8Json(read.bytes["trajectory.json"]), paired)
      const manifest = PairedTrajectoryManifestSchema.parse(
        parseUtf8Json(read.bytes["manifest.json"]),
      )
      validateTrajectoryExchange(
        { document, manifest, bytes: read.bytes as TrajectoryBytes },
        paired,
      )
      trajectory = {
        status: "valid",
        output: trajectoryRoot,
        format: companionFormat(paired.format),
        manifest_digest: manifest.content_digest,
        availability_counts: document.availability_counts,
        capture_profile: document.profile,
      }
      privateDefaultsMatch &&= read.privateDefaultsMatch
      await read.assertUnchanged()
    }
    await injected.onVerified?.(paired)
    await paired.assertUnchanged()
    await topology.assertUnchanged()
    remainingMs(deadline)
    return PairedRunVerificationResultSchema.parse({
      schema: "goppi.paired_run_verification_result.v2",
      status: "valid",
      layout: topology.layout,
      input: input.inputRoot,
      paired_output: pairedRoot,
      format: paired.format,
      format_scope: paired.execution.format_scope,
      cycle_status: paired.execution.source.cycle_status,
      row_count: paired.rows.length,
      manifest_digest: paired.manifest.content_digest,
      trajectory,
      integrity_scope: "self_consistent_content_closure",
      authenticity: "content_digest_only",
      local_checks: {
        source_authentication: "not_reperformed",
        retained_trace_binding: "not_reperformed",
      },
      portable_checks: { content_closure: "valid" },
      source_local_authentication_independently_reverified: false,
      producer_projection_independently_verified: false,
      independent_provenance_established: false,
      privacy_status: privateDefaultsMatch ? "private_defaults_match" : "private_defaults_differ",
    })
  } catch (cause) {
    if (cause instanceof PairedRunVerifyError) throw cause
    if (cause instanceof StableDirectoryReadError)
      throw new PairedRunVerifyError(
        cause.code === "LIMIT_EXCEEDED"
          ? "PAIRED_VERIFY_LIMIT_EXCEEDED"
          : "PAIRED_VERIFY_INPUT_INVALID",
        { cause },
      )
    throw new PairedRunVerifyError(
      isLimit(cause) ? "PAIRED_VERIFY_LIMIT_EXCEEDED" : "PAIRED_VERIFY_EXCHANGE_INVALID",
      { cause },
    )
  }
}

/** Exactly two layouts, with fixed child paths; no manifest-controlled path discovery. */
async function readHandoffTopology(root: string, deadline: number) {
  const invalid = (): never => {
    throw new StableDirectoryReadError("INPUT_INVALID")
  }
  if (!isAbsolute(root) || resolve(root) !== root) invalid()
  const before = await directoryStats(root)
  const names = await directoryNames(root, deadline)
  const outer = names.join(",") === "paired,trajectory"
  if (!outer && names.join(",") !== [...PAIRED_ALL_FILES].sort().join(",")) invalid()
  const children = new Map<string, Stats>()
  if (outer) for (const name of names) children.set(name, await directoryStats(join(root, name)))
  const assertUnchanged = async () => {
    if (
      !sameStableDirectory(before, await directoryStats(root)) ||
      (await directoryNames(root, deadline)).join(",") !== names.join(",")
    )
      invalid()
    for (const [name, stats] of children)
      if (!sameStableDirectory(stats, await directoryStats(join(root, name)))) invalid()
  }
  return {
    layout: outer ? ("paired_trajectory_handoff" as const) : ("bare_paired" as const),
    privateDefaultsMatch: before.uid === process.geteuid?.() && (before.mode & 0o777) === 0o700,
    assertUnchanged,
  }
}

async function directoryStats(path: string): Promise<Stats> {
  try {
    const stats = await lstat(path)
    if (!stats.isDirectory() || stats.isSymbolicLink())
      throw new StableDirectoryReadError("INPUT_INVALID")
    return stats
  } catch (cause) {
    if (cause instanceof StableDirectoryReadError) throw cause
    throw new StableDirectoryReadError("INPUT_INVALID", { cause })
  }
}
async function directoryNames(root: string, deadline: number): Promise<string[]> {
  const names: string[] = []
  const directory = await opendir(root)
  try {
    for await (const entry of directory) {
      remainingMs(deadline)
      names.push(entry.name)
      if (names.length > PAIRED_ALL_FILES.length || (!entry.isFile() && !entry.isDirectory()))
        throw new StableDirectoryReadError("INPUT_INVALID")
    }
  } finally {
    await directory.close().catch(() => undefined)
  }
  return names.sort()
}

/** Computed before anything is published, so a published exchange always gets its result. */
function approvedSplitSalt(source: Readonly<{ approved: ApprovedEvalsetBundle }>) {
  return splitSaltView({
    classification: source.approved.evalset.classification,
    split_salt_origin: source.approved.receipt.split_salt_origin,
  })
}

/**
 * Refuses a run whose two arms certainly had different model names, or in which an arm certainly
 * had more than one, before anything is published. With more than one name, the names can differ in
 * each pair although the two arms had the same set. The exchange cannot carry the names, so its
 * reader could not see that the models may differ.
 */
function exportableResponseModel(
  source: Pick<AuthenticatedNativePairedRun, "plan" | "result">,
  alias: string,
): RunResponseModel | undefined {
  const model = projectRunResponseModel(source.result, source.plan.runner)
  if (model !== undefined && (model.name_sets === "different" || model.names_mixed))
    throw new PairedRunExportError("PAIRED_EXPORT_RESPONSE_MODELS_DIFFER", undefined, {
      response_model: model,
      remediation: responseModelExportRemediation(alias),
    })
  return model
}

function boundedLimit(value: number | undefined, maximum: number): number {
  if (value === undefined) return maximum
  if (!Number.isInteger(value) || value <= 0 || value > maximum)
    throw new RangeError("HANDOFF_LIMIT_EXCEEDED")
  return value
}
function remainingMs(deadline: number): number {
  const remaining = Math.floor(deadline - performance.now())
  if (remaining < 1) throw new RangeError("HANDOFF_LIMIT_EXCEEDED")
  return remaining
}
function isLimit(cause: unknown): boolean {
  return cause instanceof RangeError || (cause instanceof Error && cause.message.includes("LIMIT"))
}
