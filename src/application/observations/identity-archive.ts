import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { readProjectFile } from "../../project/artifacts.js"
import {
  preflightImmutableProjectJson,
  writeImmutableProjectJson,
} from "../../project/immutable-artifacts.js"
import { isMissing } from "../../project/private-filesystem.js"
import {
  type ProjectDataIdentity,
  ProjectDataIdentitySchema,
} from "../../project/project-identity-contracts.js"
import {
  ProjectDataIdentityError,
  readProjectDataIdentity,
} from "../../project/project-identity-store.js"
import {
  createPortableObservationArchive,
  ObservationArchiveError,
  type PortableObservationArchive,
  readPortableObservationArchive,
  restorePortableObservationArchiveReadOnly,
} from "./archive.js"

const COMPLETION_MAX_BYTES = 64 * 1_024

const PortableArchiveReferenceSchema = z
  .object({ archive_id: DigestSchema, content_digest: DigestSchema })
  .strict()
  .readonly()

const IdentityArchivePayloadSchema = z
  .object({
    schema: z.literal("goppi.identity_observation_archive.v2"),
    identity_archive_id: DigestSchema,
    authenticity: z.literal("content_digest_only"),
    execution_authority: z.literal("not_included"),
    source_data_identity: ProjectDataIdentitySchema,
    portable_archive: PortableArchiveReferenceSchema,
  })
  .strict()
  .readonly()

export const IdentityBearingObservationArchiveSchema = IdentityArchivePayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((archive, context) => {
    const { content_digest: _contentDigest, ...payload } = archive
    if (archive.identity_archive_id !== calculateIdentityArchiveId(archive)) {
      context.addIssue({
        code: "custom",
        path: ["identity_archive_id"],
        message: "identity mismatch",
      })
    }
    if (archive.content_digest !== calculateIdentityArchiveDigest(payload)) {
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
    }
  })

export type IdentityBearingObservationArchive = z.infer<
  typeof IdentityBearingObservationArchiveSchema
>

export const ReadOnlyIdentityObservationRestoreSchema = z
  .object({
    schema: z.literal("goppi.read_only_identity_observation_restore.v2"),
    identity_archive_id: DigestSchema,
    portable_archive_id: DigestSchema,
    evidence_root: z.string().regex(/^\.goppi\/imported-observations\/private\/[a-f0-9]{64}$/),
    identity_provenance_root: z
      .string()
      .regex(/^\.goppi\/imported-identities\/private\/[a-f0-9]{64}$/),
    source_data_id: z.string().uuid(),
    source_data_identity_digest: DigestSchema,
    authenticity: z.literal("content_digest_only"),
    execution_authority: z.literal("not_imported"),
    canonical_data_identity_written: z.literal(false),
    workspace_authority_written: z.literal(false),
  })
  .strict()
  .readonly()

export type ReadOnlyIdentityObservationRestore = z.infer<
  typeof ReadOnlyIdentityObservationRestoreSchema
>

export class IdentityObservationArchiveError extends Error {
  constructor(
    readonly code:
      | "IDENTITY_OBSERVATION_ARCHIVE_IDENTITY_REQUIRED"
      | "IDENTITY_OBSERVATION_ARCHIVE_MISSING"
      | "IDENTITY_OBSERVATION_ARCHIVE_INVALID",
    options?: ErrorOptions,
  ) {
    super(code, options)
    this.name = "IdentityObservationArchiveError"
  }
}

/** Creates a v2 identity wrapper after publishing the referenced, byte-compatible v1 closure. */
export async function createIdentityBearingObservationArchive(
  sourceProjectRoot: string,
  archiveProjectRoot: string,
  selectedObservationIds: readonly string[],
  expectedManifestDigests?: ReadonlyMap<string, string>,
): Promise<IdentityBearingObservationArchive> {
  const identity = await requireSourceIdentity(sourceProjectRoot)
  const portable = await createPortableObservationArchive(
    sourceProjectRoot,
    archiveProjectRoot,
    selectedObservationIds,
    expectedManifestDigests,
  )
  const archive = createWrapper(identity, portable)
  await writeImmutableProjectJson(
    archiveProjectRoot,
    identityArchiveCompletionPath(archive.identity_archive_id),
    archive,
  )
  return archive
}

/** Reads v2 metadata only after validating the complete referenced v1 observation closure. */
export async function readIdentityBearingObservationArchive(
  archiveProjectRoot: string,
  identityArchiveId: string,
): Promise<IdentityBearingObservationArchive> {
  const parsedId = parseIdentityArchiveId(identityArchiveId)
  let archive: IdentityBearingObservationArchive
  try {
    archive = IdentityBearingObservationArchiveSchema.parse(
      JSON.parse(
        await readProjectFile(archiveProjectRoot, identityArchiveCompletionPath(parsedId), {
          maxBytes: COMPLETION_MAX_BYTES,
        }),
      ),
    )
  } catch (cause) {
    if (isMissing(cause)) {
      throw new IdentityObservationArchiveError("IDENTITY_OBSERVATION_ARCHIVE_MISSING", { cause })
    }
    throw invalid(cause)
  }
  if (archive.identity_archive_id !== parsedId) throw invalid()
  let portable: PortableObservationArchive
  try {
    portable = await readPortableObservationArchive(
      archiveProjectRoot,
      archive.portable_archive.archive_id,
    )
  } catch (cause) {
    throw invalid(cause)
  }
  if (portable.content_digest !== archive.portable_archive.content_digest) throw invalid()
  return archive
}

/**
 * Imports evidence and source identity provenance under namespaces no execution service consumes.
 * It never writes the canonical data identity or any workspace authority material.
 */
export async function restoreIdentityBearingObservationArchive(
  archiveProjectRoot: string,
  destinationProjectRoot: string,
  identityArchiveId: string,
): Promise<ReadOnlyIdentityObservationRestore> {
  const archive = await readIdentityBearingObservationArchive(archiveProjectRoot, identityArchiveId)
  const provenanceRoot = importedIdentityBase(archive.identity_archive_id)
  try {
    await preflightImmutableProjectJson(
      destinationProjectRoot,
      `${provenanceRoot}/source.json`,
      archive.source_data_identity,
    )
    await preflightImmutableProjectJson(
      destinationProjectRoot,
      `${provenanceRoot}/completion.json`,
      archive,
    )
    const restored = await restorePortableObservationArchiveReadOnly(
      archiveProjectRoot,
      destinationProjectRoot,
      archive.portable_archive.archive_id,
    )
    await writeImmutableProjectJson(
      destinationProjectRoot,
      `${provenanceRoot}/source.json`,
      archive.source_data_identity,
    )
    await writeImmutableProjectJson(
      destinationProjectRoot,
      `${provenanceRoot}/completion.json`,
      archive,
    )
    return ReadOnlyIdentityObservationRestoreSchema.parse({
      schema: "goppi.read_only_identity_observation_restore.v2",
      identity_archive_id: archive.identity_archive_id,
      portable_archive_id: archive.portable_archive.archive_id,
      evidence_root: restored.evidence_root,
      identity_provenance_root: provenanceRoot,
      source_data_id: archive.source_data_identity.data_id,
      source_data_identity_digest: archive.source_data_identity.content_digest,
      authenticity: "content_digest_only",
      execution_authority: "not_imported",
      canonical_data_identity_written: false,
      workspace_authority_written: false,
    })
  } catch (cause) {
    if (cause instanceof IdentityObservationArchiveError) throw cause
    if (cause instanceof ObservationArchiveError) throw invalid(cause)
    throw invalid(cause)
  }
}

function createWrapper(
  identity: ProjectDataIdentity,
  portable: PortableObservationArchive,
): IdentityBearingObservationArchive {
  const identityArchiveId = calculateLengthPrefixedSha256([
    "goppi:identity-observation-archive-identity:v2",
    identity.content_digest,
    portable.archive_id,
    portable.content_digest,
  ])
  const payload = {
    schema: "goppi.identity_observation_archive.v2" as const,
    identity_archive_id: identityArchiveId,
    authenticity: "content_digest_only" as const,
    execution_authority: "not_included" as const,
    source_data_identity: identity,
    portable_archive: {
      archive_id: portable.archive_id,
      content_digest: portable.content_digest,
    },
  }
  return IdentityBearingObservationArchiveSchema.parse({
    ...payload,
    content_digest: calculateIdentityArchiveDigest(payload),
  })
}

async function requireSourceIdentity(root: string): Promise<ProjectDataIdentity> {
  try {
    const identity = await readProjectDataIdentity(root)
    if (identity === undefined) {
      throw new IdentityObservationArchiveError("IDENTITY_OBSERVATION_ARCHIVE_IDENTITY_REQUIRED")
    }
    return identity
  } catch (cause) {
    if (cause instanceof IdentityObservationArchiveError) throw cause
    if (cause instanceof ProjectDataIdentityError) throw invalid(cause)
    throw cause
  }
}

function calculateIdentityArchiveId(archive: {
  source_data_identity: ProjectDataIdentity
  portable_archive: { archive_id: string; content_digest: string }
}): string {
  return calculateLengthPrefixedSha256([
    "goppi:identity-observation-archive-identity:v2",
    archive.source_data_identity.content_digest,
    archive.portable_archive.archive_id,
    archive.portable_archive.content_digest,
  ])
}

function calculateIdentityArchiveDigest(
  payload: z.infer<typeof IdentityArchivePayloadSchema>,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:identity-observation-archive:v2",
    canonicalJson(payload),
  ])
}

function parseIdentityArchiveId(value: string): string {
  try {
    return DigestSchema.parse(value)
  } catch (cause) {
    throw invalid(cause)
  }
}

function identityArchiveBase(identityArchiveId: string): string {
  return `.goppi/identity-observation-archives/private/${DigestSchema.parse(identityArchiveId).slice(7)}`
}

function identityArchiveCompletionPath(identityArchiveId: string): string {
  return `${identityArchiveBase(identityArchiveId)}/completion.json`
}

function importedIdentityBase(identityArchiveId: string): string {
  return `.goppi/imported-identities/private/${DigestSchema.parse(identityArchiveId).slice(7)}`
}

function invalid(cause?: unknown): IdentityObservationArchiveError {
  return new IdentityObservationArchiveError(
    "IDENTITY_OBSERVATION_ARCHIVE_INVALID",
    cause === undefined ? undefined : { cause },
  )
}
