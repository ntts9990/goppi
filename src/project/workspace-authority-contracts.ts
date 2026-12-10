import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import {
  canonicalContentAuthenticationMatches,
  canonicalContentAuthenticationTag,
} from "./authenticated-content.js"

const MARKER_DOMAIN = "goppi:workspace-authority-required:v1"
const KEY_DOMAIN = "goppi:workspace-authority-key:v1"
const RECORD_DOMAIN = "goppi:workspace-authority-record:v1"
const AUTH_DOMAIN = "goppi:workspace-authority-record-auth:v1\0"
const BINDING_DOMAIN = "goppi:workspace-authority-binding:v1"
const ROOT_DOMAIN = "goppi:workspace-authority-root:v1"
const keyHexSchema = z.string().regex(/^[a-f0-9]{64}$/)

const markerPayloadSchema = z
  .object({
    schema: z.literal("goppi.workspace_authority_required.v1"),
    authority_id: z.string().uuid(),
    epoch: z.literal(1),
    data_identity_digest: DigestSchema,
    workspace_root_digest: DigestSchema,
    key_digest: DigestSchema,
    authority_required: z.literal(true),
  })
  .strict()
  .readonly()

export const WorkspaceAuthorityRequiredMarkerSchema = markerPayloadSchema
  .unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { content_digest: _contentDigest, ...payload } = value
    if (value.content_digest !== digest(MARKER_DOMAIN, payload)) {
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
    }
  })

export type WorkspaceAuthorityRequiredMarker = z.infer<
  typeof WorkspaceAuthorityRequiredMarkerSchema
>

export const WorkspaceAuthorityKeySchema = z
  .object({
    schema: z.literal("goppi.workspace_authority_key.v1"),
    authority_id: z.string().uuid(),
    epoch: z.literal(1),
    data_identity_digest: DigestSchema,
    workspace_root_digest: DigestSchema,
    key_hex: keyHexSchema,
  })
  .strict()
  .readonly()

export type WorkspaceAuthorityKey = z.infer<typeof WorkspaceAuthorityKeySchema>

const recordPayloadSchema = z
  .object({
    schema: z.literal("goppi.workspace_authority.v1"),
    authority_id: z.string().uuid(),
    epoch: z.literal(1),
    data_identity_digest: DigestSchema,
    required_marker_digest: DigestSchema,
    workspace_root_digest: DigestSchema,
    key_digest: DigestSchema,
  })
  .strict()
  .readonly()

export const WorkspaceAuthorityRecordSchema = recordPayloadSchema
  .unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { content_digest: _ContentDigest, authentication_tag: _tag, ...payload } = value
    if (value.content_digest !== digest(RECORD_DOMAIN, payload)) {
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
    }
  })

export type WorkspaceAuthorityRecord = z.infer<typeof WorkspaceAuthorityRecordSchema>

export function sealWorkspaceAuthorityRequiredMarker(
  input: Omit<z.input<typeof markerPayloadSchema>, "schema" | "authority_required">,
): WorkspaceAuthorityRequiredMarker {
  const payload = markerPayloadSchema.parse({
    schema: "goppi.workspace_authority_required.v1",
    ...input,
    authority_required: true,
  })
  return WorkspaceAuthorityRequiredMarkerSchema.parse({
    ...payload,
    content_digest: digest(MARKER_DOMAIN, payload),
  })
}

export function calculateWorkspaceAuthorityKeyDigest(keyHex: string): string {
  return calculateLengthPrefixedSha256([KEY_DOMAIN, keyHexSchema.parse(keyHex)])
}

export function calculateWorkspaceAuthorityRootDigest(canonicalRoot: string): string {
  return calculateLengthPrefixedSha256([ROOT_DOMAIN, canonicalRoot])
}

export function sealWorkspaceAuthorityRecord(
  input: z.input<typeof recordPayloadSchema>,
  key: Uint8Array,
): WorkspaceAuthorityRecord {
  const payload = recordPayloadSchema.parse(input)
  const value = { ...payload, content_digest: digest(RECORD_DOMAIN, payload) }
  return WorkspaceAuthorityRecordSchema.parse({
    ...value,
    authentication_tag: authenticationTag(key, value),
  })
}

export function verifyWorkspaceAuthorityRecord(
  input: unknown,
  key: Uint8Array,
): WorkspaceAuthorityRecord {
  const value = WorkspaceAuthorityRecordSchema.parse(input)
  const { authentication_tag: actual, ...authenticated } = value
  if (!canonicalContentAuthenticationMatches(AUTH_DOMAIN, authenticated, key, actual))
    throw new Error("WORKSPACE_AUTHORITY_AUTHENTICATION_INVALID")
  return value
}

export function calculateWorkspaceAuthorityBindingDigest(record: WorkspaceAuthorityRecord): string {
  const verified = WorkspaceAuthorityRecordSchema.parse(record)
  return calculateLengthPrefixedSha256([
    BINDING_DOMAIN,
    verified.content_digest,
    verified.authentication_tag,
  ])
}

function digest(domain: string, value: unknown): string {
  return calculateLengthPrefixedSha256([domain, canonicalJson(value)])
}

function authenticationTag(key: Uint8Array, value: unknown): string {
  return canonicalContentAuthenticationTag(AUTH_DOMAIN, value, key)
}
