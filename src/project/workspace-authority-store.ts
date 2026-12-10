import { randomBytes, randomUUID } from "node:crypto"
import type { z } from "zod"

import {
  ensurePrivateProjectJsonTemplate,
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "./artifacts.js"
import { canonicalProjectRoot, isMissing } from "./private-filesystem.js"
import { readProjectDataIdentity } from "./project-identity-store.js"
import {
  calculateWorkspaceAuthorityBindingDigest,
  calculateWorkspaceAuthorityKeyDigest,
  calculateWorkspaceAuthorityRootDigest,
  sealWorkspaceAuthorityRecord,
  sealWorkspaceAuthorityRequiredMarker,
  verifyWorkspaceAuthorityRecord,
  type WorkspaceAuthorityKey,
  WorkspaceAuthorityKeySchema,
  type WorkspaceAuthorityRecord,
  WorkspaceAuthorityRecordSchema,
  type WorkspaceAuthorityRequiredMarker,
  WorkspaceAuthorityRequiredMarkerSchema,
} from "./workspace-authority-contracts.js"

export const WORKSPACE_AUTHORITY_PATHS = Object.freeze({
  required: ".goppi/identity/workspace-authority/required.json",
  key: ".goppi/identity/workspace-authority/key.json",
  record: ".goppi/identity/workspace-authority/record.json",
})

const AUTHORITY_MAX_BYTES = 64 * 1_024
const AUDIT_MAX_ENTRIES = 10_000
const AUDIT_MAX_MS = 5_000
const EXECUTION_STATE_NAMESPACES = [
  ".goppi/runs",
  ".goppi/workspaces",
  ".goppi/baseline-discoveries",
  ".goppi/aa-pairs",
  ".goppi/execution-scopes",
  ".goppi/native-attempts",
  ".goppi/native-study-collections",
  ".goppi/docker-attempts",
  ".goppi/observations/private/pending-baseline",
  ".goppi/control",
  ".goppi/intents",
  ".goppi/staging",
] as const

export type WorkspaceAuthorityErrorCode =
  | "WORKSPACE_AUTHORITY_BACKEND_UNSUPPORTED"
  | "WORKSPACE_AUTHORITY_DATA_IDENTITY_REQUIRED"
  | "WORKSPACE_AUTHORITY_DESTINATION_NOT_CLEAN"
  | "WORKSPACE_AUTHORITY_AUDIT_INCOMPLETE"
  | "WORKSPACE_AUTHORITY_INCOMPLETE"
  | "WORKSPACE_AUTHORITY_INVALID"
  | "WORKSPACE_AUTHORITY_ROOT_MISMATCH"

export class WorkspaceAuthorityError extends Error {
  readonly name = "WorkspaceAuthorityError"

  constructor(readonly code: WorkspaceAuthorityErrorCode) {
    super(code)
  }
}

export type VerifiedWorkspaceAuthority = Readonly<{
  record: WorkspaceAuthorityRecord
  binding_digest: string
}>

export type WorkspaceAuthorityActivation = Readonly<{
  authority: VerifiedWorkspaceAuthority
  disposition: "created" | "existing"
}>

/** Reads and verifies authority state without creating or repairing any file. */
export async function readWorkspaceAuthority(
  root: string,
): Promise<VerifiedWorkspaceAuthority | undefined> {
  const state = await readAuthorityState(root)
  if (state.required === undefined && state.key === undefined && state.record === undefined)
    return undefined
  if (state.required === undefined || state.key === undefined || state.record === undefined) {
    throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_INCOMPLETE")
  }
  return verifyCompleteAuthority(root, state.required, state.key, state.record)
}

/** Explicit activation for a data-enrolled destination with no recorded execution state. */
export async function activateWorkspaceAuthority(
  root: string,
  ports: Readonly<{
    afterKeyIntent?: () => void | Promise<void>
    afterRequiredMarker?: () => void | Promise<void>
  }> = {},
): Promise<WorkspaceAuthorityActivation> {
  const complete = await readWorkspaceAuthority(root).catch((cause) => {
    if (cause instanceof WorkspaceAuthorityError && cause.code === "WORKSPACE_AUTHORITY_INCOMPLETE")
      return undefined
    throw cause
  })
  if (complete !== undefined) return { authority: complete, disposition: "existing" }

  const dataIdentity = await readProjectDataIdentity(root)
  if (dataIdentity === undefined) {
    throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_DATA_IDENTITY_REQUIRED")
  }
  const state = await readAuthorityState(root)
  if (state.key === undefined && (state.required !== undefined || state.record !== undefined)) {
    throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_INCOMPLETE")
  }
  await assertCleanExecutionDestination(root)
  const rootDigest = calculateWorkspaceAuthorityRootDigest(await canonicalProjectRoot(root))
  if (state.key === undefined) {
    await ensurePrivateProjectJsonTemplate(
      root,
      WORKSPACE_AUTHORITY_PATHS.key,
      WorkspaceAuthorityKeySchema.parse({
        schema: "goppi.workspace_authority_key.v1",
        authority_id: randomUUID(),
        epoch: 1,
        data_identity_digest: dataIdentity.content_digest,
        workspace_root_digest: rootDigest,
        key_hex: randomBytes(32).toString("hex"),
      }),
    )
  }
  const key = await readKey(root)
  if (key === undefined) throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_INCOMPLETE")
  if (
    key.data_identity_digest !== dataIdentity.content_digest ||
    key.workspace_root_digest !== rootDigest
  ) {
    throw new WorkspaceAuthorityError(
      key.workspace_root_digest === rootDigest
        ? "WORKSPACE_AUTHORITY_INVALID"
        : "WORKSPACE_AUTHORITY_ROOT_MISMATCH",
    )
  }
  await ports.afterKeyIntent?.()
  await ensurePrivateProjectJsonTemplate(
    root,
    WORKSPACE_AUTHORITY_PATHS.required,
    sealWorkspaceAuthorityRequiredMarker({
      authority_id: key.authority_id,
      epoch: key.epoch,
      data_identity_digest: key.data_identity_digest,
      workspace_root_digest: key.workspace_root_digest,
      key_digest: calculateWorkspaceAuthorityKeyDigest(key.key_hex),
    }),
  )
  const marker = await readRequired(root)
  if (marker === undefined) throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_INCOMPLETE")
  if (
    marker.data_identity_digest !== dataIdentity.content_digest ||
    marker.workspace_root_digest !== rootDigest
  ) {
    throw new WorkspaceAuthorityError(
      marker.workspace_root_digest === rootDigest
        ? "WORKSPACE_AUTHORITY_INVALID"
        : "WORKSPACE_AUTHORITY_ROOT_MISMATCH",
    )
  }
  await ports.afterRequiredMarker?.()
  await assertCleanExecutionDestination(root)
  if (
    key.authority_id !== marker.authority_id ||
    key.epoch !== marker.epoch ||
    key.data_identity_digest !== marker.data_identity_digest ||
    key.workspace_root_digest !== marker.workspace_root_digest ||
    calculateWorkspaceAuthorityKeyDigest(key.key_hex) !== marker.key_digest
  ) {
    throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_INVALID")
  }
  let recordDisposition: "created" | "existing" = "existing"
  if (state.record === undefined) {
    const keyBytes = Uint8Array.from(Buffer.from(key.key_hex, "hex"))
    const record = sealWorkspaceAuthorityRecord(
      {
        schema: "goppi.workspace_authority.v1",
        authority_id: key.authority_id,
        epoch: key.epoch,
        data_identity_digest: dataIdentity.content_digest,
        required_marker_digest: marker.content_digest,
        workspace_root_digest: key.workspace_root_digest,
        key_digest: calculateWorkspaceAuthorityKeyDigest(key.key_hex),
      },
      keyBytes,
    )
    recordDisposition = await ensurePrivateProjectJsonTemplate(
      root,
      WORKSPACE_AUTHORITY_PATHS.record,
      record,
    )
  }
  const authority = await readWorkspaceAuthority(root)
  if (authority === undefined) throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_INCOMPLETE")
  return { authority, disposition: recordDisposition }
}

async function verifyCompleteAuthority(
  root: string,
  marker: WorkspaceAuthorityRequiredMarker,
  key: WorkspaceAuthorityKey,
  record: WorkspaceAuthorityRecord,
): Promise<VerifiedWorkspaceAuthority> {
  const dataIdentity = await readProjectDataIdentity(root)
  if (dataIdentity === undefined) {
    throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_DATA_IDENTITY_REQUIRED")
  }
  const rootDigest = calculateWorkspaceAuthorityRootDigest(await canonicalProjectRoot(root))
  const keyDigest = calculateWorkspaceAuthorityKeyDigest(key.key_hex)
  if (
    key.workspace_root_digest !== rootDigest ||
    marker.workspace_root_digest !== rootDigest ||
    record.workspace_root_digest !== rootDigest
  ) {
    throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_ROOT_MISMATCH")
  }
  if (
    key.authority_id !== marker.authority_id ||
    key.authority_id !== record.authority_id ||
    key.epoch !== marker.epoch ||
    key.epoch !== record.epoch ||
    key.data_identity_digest !== dataIdentity.content_digest ||
    marker.data_identity_digest !== dataIdentity.content_digest ||
    marker.key_digest !== keyDigest ||
    record.data_identity_digest !== dataIdentity.content_digest ||
    record.required_marker_digest !== marker.content_digest ||
    record.key_digest !== keyDigest
  ) {
    throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_INVALID")
  }
  try {
    const verified = verifyWorkspaceAuthorityRecord(
      record,
      Uint8Array.from(Buffer.from(key.key_hex, "hex")),
    )
    return {
      record: verified,
      binding_digest: calculateWorkspaceAuthorityBindingDigest(verified),
    }
  } catch {
    throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_INVALID")
  }
}

async function readAuthorityState(root: string) {
  const [required, key, record] = await Promise.all([
    readRequired(root),
    readKey(root),
    readRecord(root),
  ])
  return { required, key, record }
}

const readRequired = (root: string) =>
  readOptional(root, WORKSPACE_AUTHORITY_PATHS.required, WorkspaceAuthorityRequiredMarkerSchema)
const readKey = (root: string) =>
  readOptional(root, WORKSPACE_AUTHORITY_PATHS.key, WorkspaceAuthorityKeySchema)
const readRecord = (root: string) =>
  readOptional(root, WORKSPACE_AUTHORITY_PATHS.record, WorkspaceAuthorityRecordSchema)

async function readOptional<T>(
  root: string,
  path: string,
  schema: z.ZodType<T>,
): Promise<T | undefined> {
  try {
    return schema.parse(
      JSON.parse(await readProjectFile(root, path, { maxBytes: AUTHORITY_MAX_BYTES })),
    )
  } catch (cause) {
    if (isMissing(cause)) return undefined
    if (cause instanceof WorkspaceAuthorityError) throw cause
    throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_INVALID")
  }
}

async function assertCleanExecutionDestination(root: string): Promise<void> {
  const started = performance.now()
  let entries = 0
  for (const namespace of EXECUTION_STATE_NAMESPACES) {
    try {
      const observed = await resolveOptionalProjectDirectoryWithIdentity(root, namespace)
      if (observed === undefined) continue
      await readObservedProjectDirectory(observed, namespace, async (directory) => {
        for await (const _entry of directory) {
          entries += 1
          if (entries > AUDIT_MAX_ENTRIES || performance.now() - started > AUDIT_MAX_MS) {
            throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_AUDIT_INCOMPLETE")
          }
          throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_DESTINATION_NOT_CLEAN")
        }
      })
    } catch (cause) {
      if (cause instanceof WorkspaceAuthorityError) throw cause
      throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_AUDIT_INCOMPLETE")
    }
  }
  if (performance.now() - started > AUDIT_MAX_MS) {
    throw new WorkspaceAuthorityError("WORKSPACE_AUTHORITY_AUDIT_INCOMPLETE")
  }
}
