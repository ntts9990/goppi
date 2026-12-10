import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"

const PROJECT_DATA_IDENTITY_DOMAIN = "goppi:project-data-identity:v1"

export const ProjectDataIdentityPayloadSchema = z
  .object({
    schema: z.literal("goppi.project_data_identity.v1"),
    data_id: z.string().uuid(),
  })
  .strict()
  .readonly()

export type ProjectDataIdentityPayload = z.infer<typeof ProjectDataIdentityPayloadSchema>

export const ProjectDataIdentitySchema = ProjectDataIdentityPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((identity, context) => {
    const { content_digest: _contentDigest, ...payload } = identity
    if (identity.content_digest !== calculateProjectDataIdentityDigest(payload)) {
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
    }
  })

export type ProjectDataIdentity = z.infer<typeof ProjectDataIdentitySchema>

export function sealProjectDataIdentity(input: unknown): ProjectDataIdentity {
  const payload = ProjectDataIdentityPayloadSchema.parse(input)
  return ProjectDataIdentitySchema.parse({
    ...payload,
    content_digest: calculateProjectDataIdentityDigest(payload),
  })
}

export function calculateProjectDataIdentityDigest(input: ProjectDataIdentityPayload): string {
  return calculateLengthPrefixedSha256([
    PROJECT_DATA_IDENTITY_DOMAIN,
    canonicalJson(ProjectDataIdentityPayloadSchema.parse(input)),
  ])
}
