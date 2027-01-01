import { isAbsolute, posix, relative, sep } from "node:path"

import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import {
  ensurePrivateProjectJsonTemplate,
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../project/artifacts.js"
import { writeImmutableProjectJson } from "../project/immutable-artifacts.js"
import { GOPPI_IGNORE_FILE } from "../project/layout.js"
import {
  canonicalProjectRoot,
  isMissing,
  verifyCanonicalDirectory,
} from "../project/private-filesystem.js"
import type { ProjectDataIdentity } from "../project/project-identity-contracts.js"
import {
  PROJECT_DATA_IDENTITY_PATH,
  readProjectDataIdentity,
} from "../project/project-identity-store.js"
import {
  activateWorkspaceAuthority,
  readWorkspaceAuthority,
  type VerifiedWorkspaceAuthority,
  WORKSPACE_AUTHORITY_PATHS,
} from "../project/workspace-authority-store.js"
import { readPortableObservationArchive } from "./observations/archive.js"
import { BaselineObservationManifestSchema } from "./observations/contracts.js"
import {
  type IdentityBearingObservationArchive,
  readIdentityBearingObservationArchive,
  restoreIdentityBearingObservationArchive,
} from "./observations/identity-archive.js"

const INTENT_PATH = ".goppi/adoptions/intent.json"
const COMPLETION_PATH = ".goppi/adoptions/completion.json"
const MAX_CONTROL_BYTES = 64 * 1_024
const MAX_SCAN_ENTRIES = 40_000
const MAX_SCAN_MS = 10_000
const INTENT_DOMAIN = "goppi:project-adoption-intent:v1"
const COMPLETION_DOMAIN = "goppi:project-adoption-completion:v1"

const adoptionIntentPayloadSchema = z
  .object({
    schema: z.literal("goppi.project_adoption_intent.v1"),
    identity_archive_id: DigestSchema,
    identity_archive_digest: DigestSchema,
    portable_archive_id: DigestSchema,
    portable_archive_digest: DigestSchema,
    source_data_identity_digest: DigestSchema,
    status: z.literal("adoption_started"),
  })
  .strict()
  .readonly()

export const ProjectAdoptionIntentSchema = adoptionIntentPayloadSchema
  .unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { content_digest: _contentDigest, ...payload } = value
    if (value.content_digest !== digest(INTENT_DOMAIN, payload)) {
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
    }
  })

export type ProjectAdoptionIntent = z.infer<typeof ProjectAdoptionIntentSchema>

const adoptionCompletionPayloadSchema = z
  .object({
    schema: z.literal("goppi.project_adoption_completion.v1"),
    intent_digest: DigestSchema,
    identity_archive_id: DigestSchema,
    identity_archive_digest: DigestSchema,
    portable_archive_id: DigestSchema,
    portable_archive_digest: DigestSchema,
    data_id: z.string().uuid(),
    data_identity_digest: DigestSchema,
    workspace_authority_id: z.string().uuid(),
    workspace_authority_epoch: z.literal(1),
    workspace_authority_record_digest: DigestSchema,
    workspace_authority_binding_digest: DigestSchema,
    authenticity: z.literal("content_digest_only"),
    source_verification: z.literal("archive_closure_verified_at_adoption"),
    destination_reauthentication: z.literal("not_performed"),
    imported_execution_authority: z.literal(false),
    imported_grants_or_aliases: z.literal(false),
    status: z.literal("adopted_read_only_evidence_fresh_authority"),
  })
  .strict()
  .readonly()

export const ProjectAdoptionCompletionSchema = adoptionCompletionPayloadSchema
  .unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { content_digest: _contentDigest, ...payload } = value
    if (value.content_digest !== digest(COMPLETION_DOMAIN, payload)) {
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
    }
  })

export type ProjectAdoptionCompletion = z.infer<typeof ProjectAdoptionCompletionSchema>

export type ProjectAdoptionErrorCode =
  | "PROJECT_ADOPTION_DESTINATION_NOT_FRESH"
  | "PROJECT_ADOPTION_IDENTITY_CONFLICT"
  | "PROJECT_ADOPTION_INVALID"
  | "PROJECT_ADOPTION_SCAN_INCOMPLETE"

export class ProjectAdoptionError extends Error {
  readonly name = "ProjectAdoptionError"

  constructor(readonly code: ProjectAdoptionErrorCode) {
    super(code)
  }
}

export async function adoptIdentityBearingObservationArchive(input: {
  archiveProjectRoot: string
  destinationProjectRoot: string
  identityArchiveId: string
  ports?: Readonly<{
    afterIntent?: () => void | Promise<void>
    afterRestore?: () => void | Promise<void>
    afterIdentity?: () => void | Promise<void>
    afterAuthority?: () => void | Promise<void>
    scanMaxEntries?: number
    scanMaxMs?: number
  }>
}): Promise<ProjectAdoptionCompletion> {
  await assertDifferentRoots(input.archiveProjectRoot, input.destinationProjectRoot)
  const archive = await readIdentityBearingObservationArchive(
    input.archiveProjectRoot,
    input.identityArchiveId,
  )
  const scanLimits = parseScanLimits(input.ports)
  const expected = await expectedDestinationClosure(input.archiveProjectRoot, archive)
  const intent = createIntent(archive)
  const existingIntent = await readOptional(
    input.destinationProjectRoot,
    INTENT_PATH,
    ProjectAdoptionIntentSchema,
  )
  if (existingIntent !== undefined && existingIntent.content_digest !== intent.content_digest) {
    throw new ProjectAdoptionError("PROJECT_ADOPTION_DESTINATION_NOT_FRESH")
  }
  await assertDestinationFiles(
    input.destinationProjectRoot,
    existingIntent === undefined ? expected.importFiles : expected.allFiles,
    expected.allDirectories,
    scanLimits,
  )
  if (existingIntent === undefined) {
    if (await readProjectDataIdentity(input.destinationProjectRoot)) {
      throw new ProjectAdoptionError("PROJECT_ADOPTION_DESTINATION_NOT_FRESH")
    }
    await writeImmutableProjectJson(input.destinationProjectRoot, INTENT_PATH, intent)
  }
  await input.ports?.afterIntent?.()
  await assertDestinationFiles(
    input.destinationProjectRoot,
    expected.allFiles,
    expected.allDirectories,
    scanLimits,
  )

  await restoreIdentityBearingObservationArchive(
    input.archiveProjectRoot,
    input.destinationProjectRoot,
    archive.identity_archive_id,
  )
  await assertDestinationFiles(
    input.destinationProjectRoot,
    expected.allFiles,
    expected.allDirectories,
    scanLimits,
  )
  await input.ports?.afterRestore?.()
  await assertDestinationFiles(
    input.destinationProjectRoot,
    expected.allFiles,
    expected.allDirectories,
    scanLimits,
  )

  await publishSourceIdentity(input.destinationProjectRoot, archive.source_data_identity)
  await assertDestinationFiles(
    input.destinationProjectRoot,
    expected.allFiles,
    expected.allDirectories,
    scanLimits,
  )
  await input.ports?.afterIdentity?.()
  await assertDestinationFiles(
    input.destinationProjectRoot,
    expected.allFiles,
    expected.allDirectories,
    scanLimits,
  )

  const activated = await activateWorkspaceAuthority(input.destinationProjectRoot)
  await assertDestinationFiles(
    input.destinationProjectRoot,
    expected.allFiles,
    expected.allDirectories,
    scanLimits,
  )
  await input.ports?.afterAuthority?.()
  await assertDestinationFiles(
    input.destinationProjectRoot,
    expected.allFiles,
    expected.allDirectories,
    scanLimits,
  )
  const completion = createCompletion(intent, archive, activated.authority)
  await writeImmutableProjectJson(input.destinationProjectRoot, COMPLETION_PATH, completion)
  await assertDestinationFiles(
    input.destinationProjectRoot,
    expected.allFiles,
    expected.allDirectories,
    scanLimits,
  )
  return verifyCompletedAdoption(input.destinationProjectRoot, archive, intent, completion)
}

function createIntent(archive: IdentityBearingObservationArchive): ProjectAdoptionIntent {
  const payload = {
    schema: "goppi.project_adoption_intent.v1" as const,
    identity_archive_id: archive.identity_archive_id,
    identity_archive_digest: archive.content_digest,
    portable_archive_id: archive.portable_archive.archive_id,
    portable_archive_digest: archive.portable_archive.content_digest,
    source_data_identity_digest: archive.source_data_identity.content_digest,
    status: "adoption_started" as const,
  }
  return ProjectAdoptionIntentSchema.parse({
    ...payload,
    content_digest: digest(INTENT_DOMAIN, payload),
  })
}

function createCompletion(
  intent: ProjectAdoptionIntent,
  archive: IdentityBearingObservationArchive,
  authority: VerifiedWorkspaceAuthority,
): ProjectAdoptionCompletion {
  const payload = {
    schema: "goppi.project_adoption_completion.v1" as const,
    intent_digest: intent.content_digest,
    identity_archive_id: archive.identity_archive_id,
    identity_archive_digest: archive.content_digest,
    portable_archive_id: archive.portable_archive.archive_id,
    portable_archive_digest: archive.portable_archive.content_digest,
    data_id: archive.source_data_identity.data_id,
    data_identity_digest: archive.source_data_identity.content_digest,
    workspace_authority_id: authority.record.authority_id,
    workspace_authority_epoch: authority.record.epoch,
    workspace_authority_record_digest: authority.record.content_digest,
    workspace_authority_binding_digest: authority.binding_digest,
    authenticity: "content_digest_only" as const,
    source_verification: "archive_closure_verified_at_adoption" as const,
    destination_reauthentication: "not_performed" as const,
    imported_execution_authority: false as const,
    imported_grants_or_aliases: false as const,
    status: "adopted_read_only_evidence_fresh_authority" as const,
  }
  return ProjectAdoptionCompletionSchema.parse({
    ...payload,
    content_digest: digest(COMPLETION_DOMAIN, payload),
  })
}

async function verifyCompletedAdoption(
  root: string,
  archive: IdentityBearingObservationArchive,
  intent: ProjectAdoptionIntent,
  expected: ProjectAdoptionCompletion,
): Promise<ProjectAdoptionCompletion> {
  const [storedIntent, storedCompletion, identity, authority] = await Promise.all([
    readOptional(root, INTENT_PATH, ProjectAdoptionIntentSchema),
    readOptional(root, COMPLETION_PATH, ProjectAdoptionCompletionSchema),
    readProjectDataIdentity(root),
    readWorkspaceAuthority(root),
  ])
  if (
    storedIntent?.content_digest !== intent.content_digest ||
    storedCompletion?.content_digest !== expected.content_digest ||
    identity?.content_digest !== archive.source_data_identity.content_digest ||
    authority === undefined ||
    authority.record.content_digest !== expected.workspace_authority_record_digest ||
    authority.binding_digest !== expected.workspace_authority_binding_digest
  ) {
    throw new ProjectAdoptionError("PROJECT_ADOPTION_INVALID")
  }
  return storedCompletion
}

async function publishSourceIdentity(root: string, source: ProjectDataIdentity): Promise<void> {
  const existing = await readProjectDataIdentity(root)
  if (existing !== undefined && existing.content_digest !== source.content_digest) {
    throw new ProjectAdoptionError("PROJECT_ADOPTION_IDENTITY_CONFLICT")
  }
  await ensurePrivateProjectJsonTemplate(root, PROJECT_DATA_IDENTITY_PATH, source)
  const stored = await readProjectDataIdentity(root)
  if (stored?.content_digest !== source.content_digest) {
    throw new ProjectAdoptionError("PROJECT_ADOPTION_IDENTITY_CONFLICT")
  }
}

async function expectedDestinationClosure(
  archiveRoot: string,
  archive: IdentityBearingObservationArchive,
) {
  const portable = await readPortableObservationArchive(
    archiveRoot,
    archive.portable_archive.archive_id,
  )
  if (portable.content_digest !== archive.portable_archive.content_digest) {
    throw new ProjectAdoptionError("PROJECT_ADOPTION_INVALID")
  }
  const portableHex = portable.archive_id.slice(7)
  const identityHex = archive.identity_archive_id.slice(7)
  const importFiles = new Set<string>([
    GOPPI_IGNORE_FILE.path,
    `.goppi/imported-observations/private/${portableHex}/completion.json`,
    `.goppi/imported-identities/private/${identityHex}/source.json`,
    `.goppi/imported-identities/private/${identityHex}/completion.json`,
  ])
  for (const entry of portable.observations) {
    const manifestPath = `.goppi/observation-archives/private/${portableHex}/baseline/${entry.observation_id.slice(7)}.json`
    const manifest = BaselineObservationManifestSchema.parse(
      JSON.parse(await readProjectFile(archiveRoot, manifestPath, { maxBytes: MAX_CONTROL_BYTES })),
    )
    if (
      manifest.observation_id !== entry.observation_id ||
      manifest.content_digest !== entry.manifest_digest
    ) {
      throw new ProjectAdoptionError("PROJECT_ADOPTION_INVALID")
    }
    importFiles.add(
      `.goppi/imported-observations/private/${portableHex}/baseline/${entry.observation_id.slice(7)}.json`,
    )
    for (const reference of Object.values(manifest.artifacts)) {
      if (reference?.availability === "private_object") {
        importFiles.add(
          `.goppi/imported-observations/private/${portableHex}/objects/sha256/${reference.content_digest.slice(7)}.json`,
        )
      }
    }
  }
  const beforeIdentityFiles = new Set([...importFiles, INTENT_PATH])
  const beforeAuthorityFiles = new Set([...beforeIdentityFiles, PROJECT_DATA_IDENTITY_PATH])
  const beforeCompletionFiles = new Set([
    ...beforeAuthorityFiles,
    ...Object.values(WORKSPACE_AUTHORITY_PATHS),
  ])
  const allFiles = new Set([...beforeCompletionFiles, COMPLETION_PATH])
  return {
    importFiles,
    beforeIdentityFiles,
    beforeAuthorityFiles,
    beforeCompletionFiles,
    allFiles,
    allDirectories: directoryClosure(allFiles),
  }
}

async function assertDestinationFiles(
  root: string,
  allowedFiles: ReadonlySet<string>,
  allowedDirectories: ReadonlySet<string>,
  limits: Readonly<{ maxEntries: number; maxMs: number }>,
): Promise<void> {
  const started = performance.now()
  let entries = 0
  const walk = async (relative: string): Promise<void> => {
    let observed: Awaited<ReturnType<typeof resolveOptionalProjectDirectoryWithIdentity>>
    try {
      if (relative === ".") {
        const path = await canonicalProjectRoot(root)
        observed = {
          path,
          identity: await verifyCanonicalDirectory(path, "project_root"),
        }
      } else {
        observed = await resolveOptionalProjectDirectoryWithIdentity(root, relative)
        if (observed === undefined) {
          if (performance.now() - started > limits.maxMs) {
            throw new ProjectAdoptionError("PROJECT_ADOPTION_SCAN_INCOMPLETE")
          }
          throw new ProjectAdoptionError("PROJECT_ADOPTION_DESTINATION_NOT_FRESH")
        }
      }
      await readObservedProjectDirectory(observed, relative, async (directory) => {
        for await (const entry of directory) {
          entries += 1
          if (entries > limits.maxEntries || performance.now() - started > limits.maxMs) {
            throw new ProjectAdoptionError("PROJECT_ADOPTION_SCAN_INCOMPLETE")
          }
          const child = relative === "." ? entry.name : posix.join(relative, entry.name)
          if (entry.isDirectory()) {
            if (!allowedDirectories.has(child)) {
              throw new ProjectAdoptionError("PROJECT_ADOPTION_DESTINATION_NOT_FRESH")
            }
            await walk(child)
          } else if (!entry.isFile() || !allowedFiles.has(child)) {
            throw new ProjectAdoptionError("PROJECT_ADOPTION_DESTINATION_NOT_FRESH")
          }
        }
      })
    } catch (cause) {
      if (cause instanceof ProjectAdoptionError) throw cause
      throw new ProjectAdoptionError("PROJECT_ADOPTION_DESTINATION_NOT_FRESH")
    }
  }
  await walk(".")
  if (performance.now() - started > limits.maxMs) {
    throw new ProjectAdoptionError("PROJECT_ADOPTION_SCAN_INCOMPLETE")
  }
}

function directoryClosure(files: ReadonlySet<string>): ReadonlySet<string> {
  const directories = new Set<string>([".goppi", ".goppi/adoptions"])
  for (const file of files) {
    let directory = posix.dirname(file)
    while (directory !== ".") {
      directories.add(directory)
      if (directory === ".goppi") break
      directory = posix.dirname(directory)
    }
  }
  return directories
}

async function readOptional<T>(
  root: string,
  path: string,
  schema: z.ZodType<T>,
): Promise<T | undefined> {
  try {
    return schema.parse(
      JSON.parse(await readProjectFile(root, path, { maxBytes: MAX_CONTROL_BYTES })),
    )
  } catch (cause) {
    if (isMissing(cause)) return undefined
    throw new ProjectAdoptionError("PROJECT_ADOPTION_INVALID")
  }
}

async function assertDifferentRoots(left: string, right: string): Promise<void> {
  const canonicalLeft = await canonicalProjectRoot(left)
  const canonicalRight = await canonicalProjectRoot(right)
  if (
    canonicalLeft === canonicalRight ||
    isContained(canonicalLeft, canonicalRight) ||
    isContained(canonicalRight, canonicalLeft)
  ) {
    throw new ProjectAdoptionError("PROJECT_ADOPTION_DESTINATION_NOT_FRESH")
  }
}

function isContained(parent: string, child: string): boolean {
  const nested = relative(parent, child)
  return (
    nested.length > 0 && nested !== ".." && !nested.startsWith(`..${sep}`) && !isAbsolute(nested)
  )
}

function parseScanLimits(
  ports: Readonly<{ scanMaxEntries?: number; scanMaxMs?: number }> | undefined,
) {
  const maxEntries = ports?.scanMaxEntries ?? MAX_SCAN_ENTRIES
  const maxMs = ports?.scanMaxMs ?? MAX_SCAN_MS
  if (
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 1 ||
    maxEntries > MAX_SCAN_ENTRIES ||
    !Number.isSafeInteger(maxMs) ||
    maxMs < 1 ||
    maxMs > MAX_SCAN_MS
  ) {
    throw new ProjectAdoptionError("PROJECT_ADOPTION_INVALID")
  }
  return { maxEntries, maxMs }
}

function digest(domain: string, payload: unknown): string {
  return calculateLengthPrefixedSha256([domain, canonicalJson(payload)])
}
